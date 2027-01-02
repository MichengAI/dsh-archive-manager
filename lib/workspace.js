import { confirmColdCacheWrite } from "./cache-rebuild.js";
import { cacheIdentity, cacheRebuildInput, cacheRebuildInvocations } from "./cache-rebuild-contract.js";
import { symbols } from "@deepseek-ai/cordis";
import { record, errorMessage, errorCode, resolveWorkspaceMainDirectory } from "./contracts.js";
import { discoveryInvocations, searchInputSchema, previewInputSchema, extractConversation, findContentMatch, previewConversation } from "./archive-discovery.js";
import { lstat, readdir, realpath, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, parse, resolve } from "node:path";
import { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { bindTypertRemote, Remote } from "@deepseek-ai/dsh-typert-protocol";
import { sessionDir } from "@deepseek-ai/dsh-spill-local";
import { defineDomain } from "@deepseek-ai/dsh-storage-domain";
import { favoriteInputSchema, favoriteStateSchema, favoriteInvocations } from "./archive-organizer.js";
import { cleanDeletedWorkspacesTargetSchema, deletedWorkspaceInvocations } from "./deleted-workspace-contract.js";
import { archivedWorkspacesStateSchema, restoreWorkspaceHistoryInputSchema, workspaceArchiveInputSchema, workspaceArchiveInvocations } from "./workspace-archive-contract.js";
import { moveSessionToWorkspace } from "./session-move.js";
const favoriteDomainSpec = defineDomain({
  name: "archive_manager_favorites",
  version: 1,
  tables: {},
  // 宿主运行时仅调用 parse/safeParse；兼容早期同构 schema，不新增 Zod 运行依赖。
  global: { schema: favoriteStateSchema, initial: { favoriteSessionIds: [] } }
});
const archivedWorkspacesDomainSpec = defineDomain({
  name: "archive_manager_workspaces",
  version: 1,
  tables: {},
  global: { schema: archivedWorkspacesStateSchema, initial: { archivedWorkspaces: [] } }
});
function rawRegistryObject(value) {
  const original = Reflect.get(value, symbols.original);
  return original !== null && typeof original === "object" ? original : value;
}
function isDependentOrigin(origin) {
  return origin === "subagent" || origin === "side";
}
async function cleanSessionSpill(ctx, sessionId) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return;
  try {
    const get = ctx?.get;
    const spill = typeof get === "function" ? get.call(ctx, "spillStore") : void 0;
    if (spill === void 0 || typeof spill.root !== "string" || spill.root.length === 0) return;
    await rm(sessionDir(spill.root, sessionId), {
      recursive: true,
      force: true
    });
  } catch (error) {
    warnSafely(
      [ctx],
      `archive-manager: spill cleanup for deleted session "${sessionId}" failed: ${String(error)}`
    );
  }
}
function createDomainClosedError(name) {
  return Object.assign(new Error(`domain '${name}' is closed`), { code: "closed" });
}
function resolveStorageDomain(candidate) {
  if (!candidate || typeof candidate !== "object") return void 0;
  const ctx = candidate;
  let service;
  if (typeof ctx.get === "function") {
    try {
      service = ctx.get("storageDomain");
    } catch {
    }
  }
  if (!service && "storageDomain" in ctx) {
    try {
      service = ctx.storageDomain;
    } catch {
      return void 0;
    }
  }
  if (service && typeof service === "object" && typeof service.open === "function") {
    return service;
  }
  return void 0;
}
function warnSafely(candidates, message) {
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    try {
      const logger = candidate.logger;
      if (typeof logger?.warn === "function") {
        logger.warn(message);
        return;
      }
    } catch {
    }
  }
}
async function closeDomainSafely(domain, domainName, warn) {
  if (!domain || typeof domain.close !== "function") return;
  try {
    await domain.close();
  } catch (error) {
    warn?.(`archive-manager: failed to close storage domain '${domainName}': ${errorMessage(error)}`);
  }
}
const domainDrainChains = /* @__PURE__ */ new WeakMap();
function getDrainChain(raw, name) {
  return domainDrainChains.get(raw)?.get(name) ?? Promise.resolve();
}
function recordDrain(raw, name, work) {
  let byName = domainDrainChains.get(raw);
  if (!byName) {
    byName = /* @__PURE__ */ new Map();
    domainDrainChains.set(raw, byName);
  }
  const previous = byName.get(name) ?? Promise.resolve();
  const settled = previous.then(() => work, () => work).then(() => void 0, () => void 0);
  byName.set(name, settled);
  void settled.then(() => {
    if (byName?.get(name) === settled) byName.delete(name);
  });
  return settled;
}
class ManagedDomainSlot {
  constructor(raw, spec, field, resolveStorage, warn) {
    this.raw = raw;
    this.spec = spec;
    this.field = field;
    this.resolveStorage = resolveStorage;
    this.warn = warn;
  }
  generation = 0;
  disposed = false;
  active;
  rawRecord() {
    return this.raw;
  }
  clearPromiseMirror(expected) {
    const target = this.rawRecord();
    if (expected === void 0 || target[this.field] === expected) {
      delete target[this.field];
    }
  }
  open() {
    if (this.disposed) {
      return Promise.reject(createDomainClosedError(this.spec.name));
    }
    const storage = this.resolveStorage();
    if (!storage) {
      void this.invalidateActive();
      return Promise.reject(new Error(`storageDomain service is unavailable for '${this.spec.name}'`));
    }
    const storageIdentity = rawRegistryObject(storage);
    if (this.active) {
      const mirrorChanged = this.rawRecord()[this.field] !== this.active.promise;
      const storageChanged = this.active.storageIdentity !== storageIdentity;
      if (!this.active.invalidated && !mirrorChanged && !storageChanged) {
        return this.active.promise;
      }
      void this.invalidateActive();
    }
    const drainBeforeOpen = getDrainChain(this.raw, this.spec.name);
    const myGen = ++this.generation;
    let resolveDrain;
    const settledForDrain = new Promise((resolve2) => {
      resolveDrain = resolve2;
    });
    let entry;
    const promise = (async () => {
      try {
        await drainBeforeOpen;
        if (this.disposed || this.generation !== myGen || entry.invalidated) {
          throw createDomainClosedError(this.spec.name);
        }
        const domain = await storage.open(this.spec);
        if (this.disposed || this.generation !== myGen || entry.invalidated) {
          await closeDomainSafely(domain, this.spec.name, this.warn);
          throw createDomainClosedError(this.spec.name);
        }
        entry.domain = domain;
        return domain;
      } catch (error) {
        if (this.active === entry) {
          this.active = void 0;
          this.clearPromiseMirror(entry.promise);
        }
        throw error;
      } finally {
        resolveDrain();
      }
    })();
    entry = {
      storageIdentity,
      promise,
      settledForDrain,
      invalidated: false
    };
    this.active = entry;
    this.rawRecord()[this.field] = promise;
    return promise;
  }
  invalidateActive(onlyIfDomain) {
    const entry = this.active;
    if (!entry) return getDrainChain(this.raw, this.spec.name);
    if (onlyIfDomain !== void 0 && entry.domain !== onlyIfDomain) {
      return getDrainChain(this.raw, this.spec.name);
    }
    entry.invalidated = true;
    this.generation += 1;
    this.active = void 0;
    this.clearPromiseMirror(entry.promise);
    const work = entry.domain ? closeDomainSafely(entry.domain, this.spec.name, this.warn) : entry.settledForDrain;
    return recordDrain(this.raw, this.spec.name, work);
  }
  invalidateIfStorageChanged(nextStorage) {
    const entry = this.active;
    if (!entry) return getDrainChain(this.raw, this.spec.name);
    if (!nextStorage || entry.storageIdentity !== rawRegistryObject(nextStorage)) {
      return this.invalidateActive();
    }
    return Promise.resolve();
  }
  dispose() {
    this.disposed = true;
    return this.invalidateActive();
  }
}
const registryDomainControllers = /* @__PURE__ */ new WeakMap();
function createWorkspaceDomainController(registry, options) {
  const raw = rawRegistryObject(registry);
  const ownerCtx = options?.ownerCtx;
  const explicitLoggerHolder = options?.logger ? { logger: options.logger } : void 0;
  let attachedStorageCtx;
  let lastStorageCtx;
  let everAttachedStorageCtx = false;
  let disposed = false;
  const warn = (message) => {
    let rawCtx;
    try {
      rawCtx = Reflect.get(raw, "ctx");
    } catch {
      rawCtx = void 0;
    }
    warnSafely([explicitLoggerHolder, ownerCtx, attachedStorageCtx, lastStorageCtx, rawCtx], message);
  };
  const resolveStorage = () => {
    if (attachedStorageCtx !== void 0) return resolveStorageDomain(attachedStorageCtx);
    if (everAttachedStorageCtx) return void 0;
    return resolveStorageDomain(ownerCtx) ?? resolveStorageDomain(Reflect.get(raw, "ctx"));
  };
  const archivedWorkspacesSlot = new ManagedDomainSlot(
    raw,
    archivedWorkspacesDomainSpec,
    "archivedWorkspacesDomainPromise",
    resolveStorage,
    warn
  );
  const favoritesSlot = new ManagedDomainSlot(
    raw,
    favoriteDomainSpec,
    "favoriteDomainPromise",
    resolveStorage,
    warn
  );
  const controller = {
    get disposed() {
      return disposed;
    },
    openArchivedWorkspaces: () => archivedWorkspacesSlot.open(),
    openFavorites: () => favoritesSlot.open(),
    invalidateArchivedWorkspacesIfMatches: (domain) => archivedWorkspacesSlot.invalidateActive(domain),
    invalidateFavoritesIfMatches: (domain) => favoritesSlot.invalidateActive(domain),
    attachStorageContext(storageCtx) {
      if (disposed) return () => Promise.resolve();
      attachedStorageCtx = storageCtx;
      lastStorageCtx = storageCtx;
      everAttachedStorageCtx = true;
      const nextStorage = resolveStorageDomain(storageCtx);
      void archivedWorkspacesSlot.invalidateIfStorageChanged(nextStorage);
      void favoritesSlot.invalidateIfStorageChanged(nextStorage);
      let detached;
      return () => {
        if (detached) return detached;
        if (attachedStorageCtx === storageCtx) {
          attachedStorageCtx = void 0;
        }
        detached = Promise.all([
          archivedWorkspacesSlot.invalidateActive(),
          favoritesSlot.invalidateActive()
        ]).then(() => void 0);
        return detached;
      };
    },
    dispose() {
      disposed = true;
      attachedStorageCtx = void 0;
      if (registryDomainControllers.get(raw) === controller) {
        registryDomainControllers.delete(raw);
      }
      return Promise.all([
        archivedWorkspacesSlot.dispose(),
        favoritesSlot.dispose()
      ]).then(() => void 0);
    }
  };
  return controller;
}
function requireActiveDomainController(registry, specName) {
  const controller = registryDomainControllers.get(rawRegistryObject(registry));
  if (!controller || controller.disposed) throw createDomainClosedError(specName);
  return controller;
}
async function runWithManagedDomain(registry, specName, open, invalidateIfMatches, operation) {
  const raw = rawRegistryObject(registry);
  const controller = requireActiveDomainController(raw, specName);
  let retried = false;
  while (true) {
    if (controller.disposed || registryDomainControllers.get(raw) !== controller) {
      throw createDomainClosedError(specName);
    }
    let domain;
    try {
      domain = await open(controller);
      return await operation(domain);
    } catch (error) {
      if (retried || errorCode(error) !== "closed" || controller.disposed || registryDomainControllers.get(raw) !== controller) {
        throw error;
      }
      retried = true;
      if (domain !== void 0) {
        await invalidateIfMatches(controller, domain);
      }
    }
  }
}
function readArchivedWorkspacesRaw(domain) {
  const raw = domain.global.get();
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw) && raw.archivedWorkspaces === void 0) {
    return { archivedWorkspaces: [] };
  }
  return archivedWorkspacesStateSchema.parse(raw);
}
function pruneArchivedWorkspaces(registry, entries) {
  const validIds = new Set(registry.requireState().workspaceIds);
  return entries.filter((entry) => validIds.has(entry.workspaceId));
}
function runWithArchivedWorkspacesDomain(registry, operation) {
  return runWithManagedDomain(
    registry,
    archivedWorkspacesDomainSpec.name,
    (controller) => controller.openArchivedWorkspaces(),
    (controller, domain) => controller.invalidateArchivedWorkspacesIfMatches(domain),
    operation
  );
}
function runWithFavoriteDomain(registry, operation) {
  return runWithManagedDomain(
    registry,
    favoriteDomainSpec.name,
    (controller) => controller.openFavorites(),
    (controller, domain) => controller.invalidateFavoritesIfMatches(domain),
    operation
  );
}
function isJsonlPersistence(persistence) {
  return persistence.name === "session-persistence-jsonl" || persistence.name === "sessionPersistence" || persistence.constructor?.name === "JsonlSessionPersistence";
}
function jsonlSessionDirectory(persistence, header, location) {
  if (!isJsonlPersistence(persistence) || location.kind !== "jsonl")
    return;
  const root = persistence.root ?? persistence.config?.root;
  if (typeof root !== "string" || !isAbsolute(root) || !isAbsolute(location.path))
    return;
  if (!/^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/.test(
    basename(location.path)
  ))
    return;
  if (typeof header.id !== "string" || header.id.length === 0) return;
  const encode = (text) => text.replace(
    /[^A-Za-z0-9._-]/g,
    (ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`
  );
  const segment = header.id === "." ? "~002E" : header.id === ".." ? "~002E~002E" : encode(header.id);
  let project = "_no-cwd";
  if (header.cwd !== void 0) {
    if (typeof header.cwd !== "string" || header.cwd.length === 0) return;
    const readable = encode(header.cwd.replace(/[\\/:]+/g, "-")).replace(/^-+/, "") || "root";
    project = `--${readable.slice(0, 251)}--`;
  }
  const directory = join(resolve(root), project, segment);
  if (location.path !== join(directory, basename(location.path))) return;
  return directory;
}
async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}
async function estimatePathSize(path) {
  try {
    const s = await lstat(path);
    if (s.isFile()) return s.size;
    if (s.isDirectory()) {
      const entries = await readdir(path, { withFileTypes: true });
      let total = 0;
      for (const entry of entries) {
        if (entry.isFile()) {
          try {
            const fileStat = await lstat(join(path, entry.name));
            total += fileStat.size;
          } catch {
          }
        }
      }
      return total;
    }
  } catch {
    return 0;
  }
  return 0;
}
class PersistenceStillPresentError extends Error {
  constructor(sessionId) {
    super(`session "${sessionId}" is still present in persistence after artifact removal`);
    this.name = "PersistenceStillPresentError";
  }
}
function deletionFailureMessage(error) {
  return errorMessage(error).slice(0, 400);
}
function strictCodec(typeSymbol, schema) {
  return {
    mode: "strict",
    typeSymbol,
    create: () => schema,
    schema
  };
}
function isImSessionId(sessionId) {
  return sessionId.startsWith("im:") || sessionId.startsWith("dsh-im-session-");
}
const ARCHIVE_REMOTE_METHODS = [
  "unarchiveSession",
  "deleteManagedSession",
  "deleteArchivedSessions",
  "archivedSessionMetadata",
  "favoriteSessions",
  "setSessionFavorite",
  "searchArchivedContent",
  "searchSessionContent",
  "previewArchivedSession",
  "diagnoseOrphanSubagents",
  "diagnoseSessionCaches",
  "rebuildSessionCaches",
  "cleanOrphanSubagents",
  "diagnoseDeletedWorkspaces",
  "cleanDeletedWorkspaces",
  "archivedWorkspaces",
  "archiveWorkspace",
  "unarchiveWorkspace",
  "diagnoseReattachableWorkspaces",
  "restoreWorkspaceHistory",
  "moveSessionToWorkspace"
];
function markRemoteMethod(instance, method) {
  const context = {
    private: false,
    static: false,
    name: method,
    addInitializer(fn) {
      fn.call(instance);
    }
  };
  Remote(method)(function() {
  }, { ...context, kind: "method", access: { has: (value) => method in value, get: (value) => Reflect.get(value, method) }, metadata: void 0 });
}
const sessionIdSchema = {
  parse(value) {
    if (typeof value !== "string" || value.length === 0)
      throw new TypeError(
        `sessionId must be a non-empty string, got ${String(value)}`
      );
    return value;
  }
};
const archivedSetSchema = {
  parse(input) {
    const value = record(input);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new TypeError("result must be an object");
    const ids = value.archivedSessionIds;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))
      throw new TypeError("archivedSessionIds must be a string array");
    return value;
  }
};
const deletedSchema = {
  parse(input) {
    const value = record(input);
    if (typeof value !== "object" || value === null || Array.isArray(value) || value.deleted !== true)
      throw new TypeError("deleted must be true");
    return value;
  }
};
const archivedBatchTargetSchema = {
  parse(input) {
    const value = record(input);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new TypeError("target must be an object");
    if (value.scope === "all" || value.scope === "ungrouped") return value;
    if (value.scope === "workspace" && typeof value.workspaceId === "string" && value.workspaceId.length > 0)
      return value;
    if (value.scope === "sessions" && Array.isArray(value.sessionIds) && value.sessionIds.length > 0 && value.sessionIds.every((id) => typeof id === "string" && id.length > 0))
      return value;
    throw new TypeError(
      "target.scope must be all, ungrouped, workspace with a non-empty workspaceId, or sessions with non-empty sessionIds"
    );
  }
};
const deletedBatchSchema = {
  parse(input) {
    const value = record(input);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new TypeError("result must be an object");
    for (const key of [
      "requestedSessionIds",
      "deletedSessionIds",
      "skippedSessionIds"
    ]) {
      if (!Array.isArray(value[key]) || value[key].some((id) => typeof id !== "string"))
        throw new TypeError(`${key} must be a string array`);
    }
    if (!Array.isArray(value.failures) || value.failures.some(
      (failure) => typeof failure !== "object" || failure === null || typeof failure.sessionId !== "string" || typeof failure.message !== "string"
    ))
      throw new TypeError("failures must contain sessionId/message objects");
    return value;
  }
};
const archivedSessionMetadataSchema = {
  parse(input) {
    const value = record(input);
    if (typeof value !== "object" || value === null || Array.isArray(value) || !Array.isArray(value.items))
      throw new TypeError("result.items must be an array");
    if (value.items.some(
      (item) => typeof item !== "object" || item === null || typeof item.sessionId !== "string" || typeof item.createdAt !== "number" || !Number.isFinite(item.createdAt)
    ))
      throw new TypeError("items must contain sessionId/createdAt objects");
    return value;
  }
};
const orphanDiagnosisSchema = {
  parse(value) {
    const val = record(value);
    if (!val || typeof val.count !== "number" || !Array.isArray(val.items) || typeof val.totalSizeBytes !== "number") {
      throw new TypeError("invalid orphan subagent diagnosis");
    }
    return val;
  }
};
const orphanCleanResultSchema = {
  parse(value) {
    const val = record(value);
    if (!val || !Array.isArray(val.cleanedSessionIds) || !Array.isArray(val.skippedSessionIds) || !Array.isArray(val.failures)) {
      throw new TypeError("invalid orphan subagent clean result");
    }
    return val;
  }
};
const sessionMoveInputSchema = {
  parse(value) {
    const val = record(value);
    if (!val || typeof val.sessionId !== "string" || !val.sessionId || typeof val.targetWorkspaceId !== "string" || !val.targetWorkspaceId) {
      throw new TypeError("sessionId and targetWorkspaceId must be non-empty strings");
    }
    return { sessionId: val.sessionId, targetWorkspaceId: val.targetWorkspaceId };
  }
};
const sessionMoveResultSchema = {
  parse(value) {
    const val = record(value);
    if (!val || val.ok !== true) throw new TypeError("session move result must be ok: true");
    return val;
  }
};
const ARCHIVE_MANAGER_INVOCATIONS = [
  ...cacheRebuildInvocations(),
  ...favoriteInvocations(),
  ...discoveryInvocations(),
  ...deletedWorkspaceInvocations(),
  ...workspaceArchiveInvocations(),
  {
    id: "@michengai/dsh-archive-manager#workspaceRegistry/unarchiveSession",
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method: "unarchiveSession",
    invocation: { kind: "direct" },
    parameters: [
      {
        name: "sessionId",
        wire: "sessionId",
        source: "json",
        codec: strictCodec("@deepseek-ai/dsh-session/types#SessionId", sessionIdSchema)
      }
    ],
    result: strictCodec("@michengai/dsh-archive-manager/types#ArchivedSessionIds", archivedSetSchema),
    sourceLocation: {
      file: "@michengai/dsh-archive-manager/lib/workspace.js",
      line: 1,
      column: 1
    }
  },
  {
    id: "@michengai/dsh-archive-manager#workspaceRegistry/deleteManagedSession",
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method: "deleteManagedSession",
    invocation: { kind: "direct" },
    parameters: [
      {
        name: "sessionId",
        wire: "sessionId",
        source: "json",
        codec: strictCodec("@deepseek-ai/dsh-session/types#SessionId", sessionIdSchema)
      }
    ],
    result: strictCodec("@michengai/dsh-archive-manager/types#Deleted", deletedSchema),
    sourceLocation: {
      file: "@michengai/dsh-archive-manager/lib/workspace.js",
      line: 1,
      column: 1
    }
  },
  {
    id: "@michengai/dsh-archive-manager#workspaceRegistry/deleteArchivedSessions",
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method: "deleteArchivedSessions",
    invocation: { kind: "direct" },
    parameters: [
      {
        name: "target",
        wire: "target",
        source: "json",
        codec: strictCodec("@michengai/dsh-archive-manager/types#ArchivedBatchTarget", archivedBatchTargetSchema)
      }
    ],
    result: strictCodec("@michengai/dsh-archive-manager/types#DeletedBatch", deletedBatchSchema),
    sourceLocation: {
      file: "@michengai/dsh-archive-manager/lib/workspace.js",
      line: 1,
      column: 1
    }
  },
  {
    id: "@michengai/dsh-archive-manager#workspaceRegistry/archivedSessionMetadata",
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method: "archivedSessionMetadata",
    invocation: { kind: "direct" },
    parameters: [],
    result: strictCodec("@michengai/dsh-archive-manager/types#ArchivedSessionMetadata", archivedSessionMetadataSchema),
    sourceLocation: {
      file: "@michengai/dsh-archive-manager/lib/workspace.js",
      line: 1,
      column: 1
    }
  },
  {
    id: "@michengai/dsh-archive-manager#workspaceRegistry/diagnoseOrphanSubagents",
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method: "diagnoseOrphanSubagents",
    invocation: { kind: "direct" },
    parameters: [],
    result: strictCodec("@michengai/dsh-archive-manager/types#OrphanSubagentDiagnosis", orphanDiagnosisSchema),
    sourceLocation: {
      file: "@michengai/dsh-archive-manager/lib/workspace.js",
      line: 1,
      column: 1
    }
  },
  {
    id: "@michengai/dsh-archive-manager#workspaceRegistry/cleanOrphanSubagents",
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method: "cleanOrphanSubagents",
    invocation: { kind: "direct" },
    parameters: [
      {
        name: "target",
        wire: "target",
        source: "json",
        acceptsUndefined: true,
        codec: strictCodec("@michengai/dsh-archive-manager/types#CleanOrphanTarget", {
          parse(v) {
            if (v === void 0 || v === null) return {};
            const val = record(v);
            if (!val) throw new TypeError("target must be an object");
            if (val.sessionIds !== void 0 && (!Array.isArray(val.sessionIds) || val.sessionIds.some((id) => typeof id !== "string"))) {
              throw new TypeError("sessionIds must be an array of strings");
            }
            return val;
          }
        })
      }
    ],
    result: strictCodec("@michengai/dsh-archive-manager/types#CleanOrphanResult", orphanCleanResultSchema),
    sourceLocation: {
      file: "@michengai/dsh-archive-manager/lib/workspace.js",
      line: 1,
      column: 1
    }
  },
  {
    id: "@michengai/dsh-archive-manager#workspaceRegistry/moveSessionToWorkspace",
    service: "workspaceRegistry",
    namespace: "workspaceRegistry",
    method: "moveSessionToWorkspace",
    invocation: { kind: "direct" },
    parameters: [
      {
        name: "input",
        wire: "input",
        source: "json",
        codec: strictCodec("@michengai/dsh-archive-manager/types#SessionMoveInput", sessionMoveInputSchema)
      }
    ],
    result: strictCodec("@michengai/dsh-archive-manager/types#SessionMoveResult", sessionMoveResultSchema),
    sourceLocation: {
      file: "@michengai/dsh-archive-manager/lib/workspace.js",
      line: 1,
      column: 1
    }
  }
];
const ARCHIVE_MANAGER_TYPERT = {
  package: "@michengai/dsh-archive-manager",
  face: "host",
  schemas: [],
  model: { services: [], events: [], objects: [] },
  invocations: ARCHIVE_MANAGER_INVOCATIONS
};
function registerHostRemote(ctx) {
  const existing = ctx.get("typert");
  if (existing !== void 0) {
    existing.register(ARCHIVE_MANAGER_TYPERT);
    return;
  }
  ctx.inject(["typert"], (typertCtx) => {
    typertCtx.typert.register(ARCHIVE_MANAGER_TYPERT);
  });
}
function bindArchiveManagerRemote(ctx) {
  const typert = ctx.get("typert");
  if (typert === void 0 || typeof typert.register !== "function") {
    throw new Error("archive-manager: typert is unavailable");
  }
  try {
    const dispose = typert.register(ARCHIVE_MANAGER_TYPERT);
    return typeof dispose === "function" ? () => {
      dispose();
    } : () => {
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("already registered")) throw error;
    return () => {
    };
  }
}
const missingCacheSources = /* @__PURE__ */ new WeakMap();
function isSessionNotFoundError(error, sessionId) {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String(error.name) : "";
  if (name === "SessionPersistenceNotFoundError") return true;
  const code = "code" in error ? String(error.code) : "";
  if (code === "ENOENT") return true;
  const message = "message" in error ? String(error.message) : "";
  if (sessionId && message.includes(`session "${sessionId}" not found`)) return true;
  if (message.endsWith("not found") && message.includes("session")) return true;
  return false;
}
var ArchiveWorkspaceRegistry = class extends WorkspaceRegistry {
  static inject = [
    "storageDomain",
    "sessionPersistence",
    "sessionProjectionCache",
    "typert"
  ];
  constructor(ctx) {
    super(ctx);
    this.typertRemote = bindTypertRemote(this, this.name);
    for (const method of ARCHIVE_REMOTE_METHODS) markRemoteMethod(this, method);
    registerHostRemote(this.ctx);
    const domainController = createWorkspaceDomainController(this, { ownerCtx: this.ctx });
    registryDomainControllers.set(this, domainController);
    if (typeof this.ctx.effect === "function") {
      this.ctx.effect(() => () => domainController.dispose(), "archive-manager: \u57DF\u5B58\u50A8\u5173\u95ED");
    }
  }
  /** 独立工作区归档域：只保存插件隐藏的工作区 ID 与归档时间，不改写官方工作区数据结构。 */
  async archivedWorkspacesDomain() {
    return requireActiveDomainController(this, archivedWorkspacesDomainSpec.name).openArchivedWorkspaces();
  }
  async archivedWorkspaces() {
    return this.enqueueOperation(async () => {
      return runWithArchivedWorkspacesDomain(this, async (domain) => {
        const state = readArchivedWorkspacesRaw(domain);
        const kept = pruneArchivedWorkspaces(this, state.archivedWorkspaces);
        if (kept.length !== state.archivedWorkspaces.length) {
          await domain.global.set({ archivedWorkspaces: kept });
        }
        return { archivedWorkspaces: kept };
      });
    });
  }
  /** 内部只读快照：不修剪、不写回、不广播；读取失败直接抛错。 */
  async archivedWorkspacesReadOnly() {
    return runWithArchivedWorkspacesDomain(this, async (domain) => {
      const state = readArchivedWorkspacesRaw(domain);
      return { archivedWorkspaces: state.archivedWorkspaces.map((entry) => ({ ...entry })) };
    });
  }
  async archiveWorkspace(input) {
    const { workspaceId } = workspaceArchiveInputSchema.parse(input);
    return this.enqueueOperation(async () => {
      requireActiveDomainController(this, archivedWorkspacesDomainSpec.name);
      if (!this.requireState().workspaceIds.includes(workspaceId) || this.get(workspaceId) === void 0) {
        throw new Error(`\u5DE5\u4F5C\u533A\u4E0D\u5B58\u5728: ${workspaceId}`);
      }
      return runWithArchivedWorkspacesDomain(this, async (domain) => {
        const state = readArchivedWorkspacesRaw(domain);
        const kept = pruneArchivedWorkspaces(this, state.archivedWorkspaces);
        if (!kept.some((entry) => entry.workspaceId === workspaceId)) {
          kept.push({ workspaceId, archivedAt: Date.now() });
        }
        const next = archivedWorkspacesStateSchema.parse({ archivedWorkspaces: kept });
        await domain.global.set(next);
        return next;
      });
    });
  }
  async unarchiveWorkspace(input) {
    const { workspaceId } = workspaceArchiveInputSchema.parse(input);
    return this.enqueueOperation(async () => {
      return runWithArchivedWorkspacesDomain(this, async (domain) => {
        const state = readArchivedWorkspacesRaw(domain);
        const kept = pruneArchivedWorkspaces(this, state.archivedWorkspaces);
        const filtered = kept.filter((entry) => entry.workspaceId !== workspaceId);
        const next = archivedWorkspacesStateSchema.parse({ archivedWorkspaces: filtered });
        if (filtered.length !== state.archivedWorkspaces.length) {
          await domain.global.set(next);
        }
        return next;
      });
    });
  }
  async unarchiveWorkspaceIfArchived(workspaceId) {
    return this.enqueueOperation(async () => {
      return runWithArchivedWorkspacesDomain(this, async (domain) => {
        const state = readArchivedWorkspacesRaw(domain);
        if (!state.archivedWorkspaces.some((entry) => entry.workspaceId === workspaceId)) {
          return false;
        }
        const kept = pruneArchivedWorkspaces(this, state.archivedWorkspaces).filter((entry) => entry.workspaceId !== workspaceId);
        await domain.global.set(archivedWorkspacesStateSchema.parse({ archivedWorkspaces: kept }));
        return true;
      });
    });
  }
  async create(path, title) {
    const entity = await super.create(path, title);
    if (entity?.id) {
      await this.unarchiveWorkspaceIfArchived(entity.id);
    }
    return entity;
  }
  /** 只读取归档日志；已有实时实例读取快照，不调用 prepare、enter 或恢复接口。 */
  async readArchivedConversation(sessionId) {
    const ensureArchived = () => {
      if (!this.requireState().archivedSessionIds.includes(sessionId)) throw new Error("\u4F1A\u8BDD\u5DF2\u4E0D\u5728\u5F52\u6863\u4E2D\uFF0C\u8BF7\u5237\u65B0\u5217\u8868");
    };
    ensureArchived();
    const events = await this.readConversationEvents(sessionId);
    ensureArchived();
    return extractConversation(events);
  }
  /** 复用宿主只读接口读取事件，不激活会话。 */
  async readConversationEvents(sessionId) {
    const live = this.ctx.get("sessions")?.get(sessionId);
    if (typeof live?.snapshotEvents === "function") return live.snapshotEvents();
    const persistence = this.ctx.get("sessionPersistence");
    if (!persistence || typeof persistence.open !== "function") throw new Error("\u5F53\u524D\u5BBF\u4E3B\u4E0D\u652F\u6301\u53EA\u8BFB\u4F1A\u8BDD\uFF0C\u8BF7\u6253\u5F00\u5B8C\u6574\u4F1A\u8BDD\u67E5\u770B");
    return (await this.readStoredProjectionSource(persistence, sessionId)).events;
  }
  /** 有界并发检索限定批次会话，保持返回条目与失败列表顺序与输入一致。 */
  async searchContentBatch(input, readMessages, verifyKnown = false) {
    const { sessionIds, query } = searchInputSchema.parse(input);
    const outcomes = new Array(sessionIds.length);
    let cursor = 0;
    const workerCount = Math.min(4, sessionIds.length);
    const runWorker = async () => {
      while (cursor < sessionIds.length) {
        const index = cursor++;
        const sessionId = sessionIds[index];
        try {
          if (verifyKnown && !await this.sessionKnown(sessionId)) throw new Error("\u4F1A\u8BDD\u4E0D\u5B58\u5728\uFF0C\u8BF7\u5237\u65B0\u5217\u8868");
          const messages = await readMessages(sessionId);
          if (verifyKnown && !await this.sessionKnown(sessionId)) throw new Error("\u4F1A\u8BDD\u5DF2\u79FB\u9664\uFF0C\u8BF7\u5237\u65B0\u5217\u8868");
          const match = findContentMatch(messages, query);
          outcomes[index] = match ? { ok: true, item: { sessionId, ...match } } : { ok: true };
        } catch (error) {
          outcomes[index] = { ok: false, failure: { sessionId, message: errorMessage(error).slice(0, 500) } };
        }
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    const items = [];
    const failures = [];
    for (const outcome of outcomes) {
      if (outcome.ok) {
        if (outcome.item) items.push(outcome.item);
      } else {
        failures.push(outcome.failure);
      }
    }
    return { items, failures };
  }
  /** 已归档与未归档共用正文检索；只读已知会话，不激活或改变归档状态。 */
  async searchSessionContent(input) {
    return this.searchContentBatch(
      input,
      async (sessionId) => extractConversation(await this.readConversationEvents(sessionId)),
      true
    );
  }
  /** 输入为限定批次的归档 ID 和关键词，逐条返回命中或失败。 */
  async searchArchivedContent(input) {
    return this.searchContentBatch(input, (sessionId) => this.readArchivedConversation(sessionId));
  }
  /** 返回最近八条对话或关键词附近的八条，单条最多 2000 字，不写入宿主数据。 */
  async previewArchivedSession(input) {
    const { sessionId, query } = previewInputSchema.parse(input);
    return { sessionId, ...previewConversation(await this.readArchivedConversation(sessionId), query) };
  }
  /** 独立收藏域不改变官方工作区数据结构；旧版本回退时可保留收藏。 */
  async favoriteDomain() {
    return requireActiveDomainController(this, favoriteDomainSpec.name).openFavorites();
  }
  /** 返回宿主保存的收藏；读取时清理已确认不存在的会话。 */
  async favoriteSessions() {
    const checkArtifactMissing = this.sessionArtifactMissing;
    return this.enqueueOperation(async () => {
      return runWithFavoriteDomain(this, async (domain) => {
        const state = favoriteStateSchema.parse(domain.global.get());
        const kept = [];
        for (const id of state.favoriteSessionIds) {
          if (this.ctx.get("sessions")?.get(id) !== void 0 || !await checkArtifactMissing.call(this, id)) kept.push(id);
        }
        if (kept.length !== state.favoriteSessionIds.length) await domain.global.set({ favoriteSessionIds: kept });
        return { favoriteSessionIds: kept };
      });
    });
  }
  /** 内部只读快照：不修剪、不写回、不广播；收藏域损坏或读取失败直接抛错。 */
  async favoriteSessionsReadOnly() {
    return runWithFavoriteDomain(this, async (domain) => {
      const state = favoriteStateSchema.parse(domain.global.get());
      return { favoriteSessionIds: [...state.favoriteSessionIds] };
    });
  }
  /** 设置单条收藏，串行写入避免不同浏览器相互覆盖。 */
  async setSessionFavorite(input) {
    const { sessionId, favorite } = favoriteInputSchema.parse(input);
    return this.enqueueOperation(async () => {
      requireActiveDomainController(this, favoriteDomainSpec.name);
      if (favorite && !await this.sessionKnown(sessionId)) throw new Error("\u4F1A\u8BDD\u4E0D\u5B58\u5728\uFF0C\u65E0\u6CD5\u6536\u85CF");
      return runWithFavoriteDomain(this, async (domain) => {
        const state = favoriteStateSchema.parse(domain.global.get());
        const ids = new Set(state.favoriteSessionIds);
        if (favorite) ids.add(sessionId);
        else ids.delete(sessionId);
        const next = favoriteStateSchema.parse({ favoriteSessionIds: [...ids] });
        await domain.global.set(next);
        return next;
      });
    });
  }
  /**
   * 确证会话工件在物理上是否已经彻底缺失。
   * 注意：官方 jsonl 的 stat() 在日志第一行 JSON 损坏、为空或格式异常时也会返回 undefined，
   * 不能单凭 stat() === undefined 断定文件不存在；
   * 必须结合 findLog(sessionId) 以及物理存储根目录扫描，确证磁盘上没有任何工件或目录残留。
   */
  async sessionArtifactMissing(sessionId) {
    const persistence = this.ctx.get("sessionPersistence");
    if (!persistence) return false;
    if (typeof persistence.findLog === "function") {
      try {
        const found = await persistence.findLog(sessionId);
        if (found !== void 0) return false;
      } catch {
        return false;
      }
    }
    const root = persistence.root ?? persistence.config?.root;
    if (typeof root === "string" && isAbsolute(root)) {
      try {
        const encode = (text) => text.replace(/[^A-Za-z0-9._-]/g, (ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
        const segment = sessionId === "." ? "~002E" : sessionId === ".." ? "~002E~002E" : encode(sessionId);
        const projects = await readdir(root);
        for (const proj of projects) {
          if (await pathExists(join(root, proj, segment))) {
            return false;
          }
        }
      } catch {
      }
    }
    if (typeof persistence?.stat !== "function") return false;
    try {
      return await persistence.stat(sessionId) === void 0;
    } catch (error) {
      this.ctx.logger.warn(
        `archive-manager: could not stat archived session "${sessionId}": ${String(error)}`
      );
      return false;
    }
  }
  /**
   * 从归档集合摘掉已经确认不存在的会话。打开归档列表时调用。
   * 读不出头部的标记留在持久集合里，只从本次元数据结果里隐藏。
   */
  async pruneUnknownArchivedSessionIds() {
    return this.enqueueOperation(async () => {
      const state = this.requireState();
      const listed = /* @__PURE__ */ new Set();
      for (const item of await this.listStoredHeaders()) {
        const header = item.header ?? item;
        if (typeof header?.id === "string") listed.add(header.id);
      }
      const sessions = this.ctx.get("sessions");
      const kept = [];
      const seen = /* @__PURE__ */ new Set();
      for (const sessionId of state.archivedSessionIds) {
        if (seen.has(sessionId)) continue;
        seen.add(sessionId);
        if (sessions?.get(sessionId) !== void 0) {
          kept.push(sessionId);
          continue;
        }
        if (listed.has(sessionId)) {
          kept.push(sessionId);
          continue;
        }
        if (await this.sessionArtifactMissing(sessionId)) {
          this.forgetIndexedSession(sessionId);
          const projCache = this.ctx.get("sessionProjectionCache");
          if (projCache !== void 0) {
            try {
              await projCache.requireTable().delete(sessionId);
            } catch (e) {
              this.ctx.logger.warn(`archive-manager: cleanup projection cache for missing session "${sessionId}" failed: ${String(e)}`);
            }
          }
          continue;
        }
        kept.push(sessionId);
      }
      if (kept.length === state.archivedSessionIds.length && kept.every((id, index) => id === state.archivedSessionIds[index]))
        return kept;
      await this.setState({ ...state, archivedSessionIds: kept });
      return kept;
    });
  }
  /** 仅返回归档头部元数据；不读取正文、不重建或补写投影缓存。 */
  async archivedSessionMetadata() {
    await this.pruneUnknownArchivedSessionIds();
    const items = [];
    for (const sessionId of this.requireState().archivedSessionIds) {
      try {
        const header = await this.readSessionHeader(sessionId);
        if (typeof header.createdAt === "number" && Number.isFinite(header.createdAt))
          items.push({ sessionId, createdAt: header.createdAt });
      } catch (error) {
        this.ctx.logger.warn(
          `archive-manager: could not read creation time for archived session "${sessionId}": ${String(error)}`
        );
      }
    }
    return { items };
  }
  /** 普通冷会话（含 rewind，不含子代理、支线对话、未知起源、IM 通道、活跃及活动中会话）均支持重建。 */
  async cacheRebuildEligible(header) {
    if (header.origin !== void 0 && header.origin !== "rewind" || isImSessionId(header.id) || this.ctx.get("sessions")?.get(header.id) !== void 0) return false;
    const activity = await this.ctx.waterfall("workspace/session-activity", { sessionId: header.id }, () => Promise.resolve([]));
    return activity.length === 0 && this.ctx.get("sessions")?.get(header.id) === void 0;
  }
  /** 零 I/O 读取官方投影缓存：0.3.0+ 使用 sessionProjections.getProjectionsFromCache，0.2.x 回退 cachedSnapshot。 */
  readCachedProjections(header, keys) {
    const projections = this.ctx.get("sessionProjections");
    if (typeof projections?.getProjectionsFromCache === "function") {
      try {
        return projections.getProjectionsFromCache(header, keys);
      } catch (error) {
        this.ctx.logger?.warn?.(`archive-manager: \u8BFB\u53D6\u5B98\u65B9\u6295\u5F71\u7F13\u5B58\u5931\u8D25\uFF0C\u56DE\u9000\u65E7\u7F13\u5B58\u63A5\u53E3: ${String(error)}`);
      }
    }
    const cache = this.ctx.get("sessionProjectionCache");
    return typeof cache?.cachedSnapshot === "function" ? cache.cachedSnapshot(header) : void 0;
  }
  /** 检测仅读取头部与官方缓存，不读取会话正文。 */
  usableSessionListCache(header) {
    const snapshot = this.readCachedProjections(header, ["title"]);
    return snapshot !== void 0 && Object.hasOwn(snapshot.values, "title");
  }
  async diagnoseSessionCaches() {
    const cache = this.ctx.get("sessionProjectionCache");
    if (!cache) throw new Error("Official session projection cache is unavailable");
    const items = [];
    const index = this.headers;
    const headers = index?.size ? Array.from(index.values()) : await this.listStoredHeaders();
    const missing = missingCacheSources.get(Reflect.get(this, symbols.original) ?? this);
    for (const header of headers) {
      if (!await this.cacheRebuildEligible(header) || this.usableSessionListCache(header)) continue;
      const identity = cacheIdentity(header);
      if (missing?.get(header.id) === identity) {
        let shouldContinue = false;
        try {
          const sourceMissing = await this.cacheSourceMissing(header.id, identity);
          if (sourceMissing === true) shouldContinue = true;
          else if (sourceMissing === void 0 && !await this.readSessionHeaderDirect(header.id)) shouldContinue = true;
        } catch {
        }
        if (shouldContinue) continue;
        missing.delete(header.id);
      }
      items.push({ sessionId: header.id, identity });
    }
    return { count: items.length, items };
  }
  markMissingCacheSource(sessionId, identity) {
    const registry = Reflect.get(this, symbols.original) ?? this;
    const previous = missingCacheSources.get(registry) ?? /* @__PURE__ */ new Map();
    previous.set(sessionId, identity);
    missingCacheSources.set(registry, previous);
  }
  /** stat 也会对坏头部返回空；仅在宿主工件查找明确返回空时才算缺源。 */
  async cacheSourceMissing(sessionId, identity) {
    const persistence = this.ctx.sessionPersistence;
    if (typeof persistence?.findLog !== "function") return void 0;
    const missing = await persistence.findLog(sessionId) === void 0;
    const expectedIdentity = identity ?? (this.headers?.get(sessionId) ? cacheIdentity(this.headers.get(sessionId)) : void 0);
    if (missing && expectedIdentity) {
      this.markMissingCacheSource(sessionId, expectedIdentity);
    }
    return missing;
  }
  /** 定向读取持久化头部，优先单会话 stat 避免全量枚举，无 stat 时安全回退。 */
  async readSessionHeaderDirect(sessionId) {
    const persistence = this.ctx.sessionPersistence;
    if (typeof persistence?.stat === "function") {
      const snapshot = await persistence.stat(sessionId);
      return snapshot?.header;
    }
    return (await this.listStoredHeaders()).find((h) => h.id === sessionId);
  }
  /** 与删除共用官方工作区队列；冷写入会同步加入官方域写入链，
   * 回读超时也不会取消已入队的写入，因此后续删除会排在该写入之后。 */
  async rebuildSessionCaches(input) {
    const { items } = cacheRebuildInput.parse(input);
    const result = { rebuiltSessionIds: [], skippedSessionIds: [], failures: [] };
    for (const item of [...new Map(items.map((row) => [row.sessionId, row])).values()]) {
      await this.enqueueOperation(async () => {
        let stage = "lookup";
        try {
          const cache = this.ctx.get("sessionProjectionCache");
          const sessionData = this.ctx.get("sessionData");
          const projections = this.ctx.get("sessionProjections");
          const hasColdSnapshot = typeof cache?.coldSnapshot === "function";
          const hasWritePath = typeof cache?.write === "function" && typeof sessionData?.open === "function";
          const readHeader = async () => {
            const header2 = await this.readSessionHeaderDirect(item.sessionId);
            if (header2) return header2;
            const missing = await this.cacheSourceMissing(item.sessionId, item.identity);
            if (missing === false) throw new Error("The source log exists, but its session header could not be read.");
            if (missing) (result.missingSourceSessionIds ??= []).push(item.sessionId);
            return void 0;
          };
          if (!cache || !hasColdSnapshot && !hasWritePath) {
            stage = "save";
            throw new Error("Official session projection cache is unavailable");
          }
          const header = await readHeader();
          if (!header || cacheIdentity(header) !== item.identity || !await this.cacheRebuildEligible(header) || this.usableSessionListCache(header)) {
            result.skippedSessionIds.push(item.sessionId);
            return;
          }
          stage = "read";
          let source;
          try {
            source = hasColdSnapshot ? await this.readStoredProjectionSource(this.ctx.sessionPersistence, item.sessionId) : await this.readColdProjectionData(sessionData, item.sessionId);
          } catch (readError) {
            const confirmed = await this.cacheSourceMissing(item.sessionId, item.identity);
            if (confirmed === true || confirmed !== false && isSessionNotFoundError(readError, item.sessionId)) {
              this.markMissingCacheSource(item.sessionId, item.identity);
              (result.missingSourceSessionIds ??= []).push(item.sessionId);
              result.skippedSessionIds.push(item.sessionId);
              return;
            }
            throw readError;
          }
          stage = "lookup";
          const current = await readHeader();
          if (!current || cacheIdentity(current) !== item.identity || cacheIdentity(source.meta) !== item.identity || !await this.cacheRebuildEligible(current)) {
            result.skippedSessionIds.push(item.sessionId);
            return;
          }
          stage = "save";
          await confirmColdCacheWrite(cache, source, { projections });
          result.rebuiltSessionIds.push(item.sessionId);
        } catch (error) {
          result.failures.push({ sessionId: item.sessionId, stage, message: errorMessage(error).slice(0, 500) });
        }
      });
    }
    return result;
  }
  /** 0.3.0+ 只读打开会话数据视图供 cache.write 使用：底层立即关闭只读句柄，绝不写入日志或激活会话。 */
  async readColdProjectionData(sessionData, sessionId) {
    const data = await sessionData.open(sessionId, { mode: "read" });
    return {
      meta: data.header,
      inheritedEventCount: data.inheritedEventCount,
      data
    };
  }
  /** 0.2.x 冷读来源：只读句柄用完必须关闭，避免激活 Agent 或写入会话日志。 */
  async readStoredProjectionSource(persistence, sessionId) {
    const handle = await persistence.open(sessionId, "read");
    try {
      const { events } = await handle.read(0);
      return {
        meta: handle.header,
        inheritedEventCount: handle.inheritedEventCount,
        events
      };
    } finally {
      await handle.close();
    }
  }
  /** 官方负责移出归档集合。这里只补远程接口需要的当前集合，不补工作区记账。 */
  async unarchiveSession(sessionId) {
    await super.unarchiveSession(sessionId);
    return { archivedSessionIds: [...this.requireState().archivedSessionIds] };
  }
  /**
   * 按作用域永久删除归档会话。跨会话文件删除无法组成事务，因此继续处理
   * 后续目标并把成功、并发消失和失败分别返回给客户端。
   */
  async deleteArchivedSessions(target) {
    return this.enqueueOperation(async () => {
      const requestedSessionIds = this.archivedSessionIdsForTarget(target);
      const deletedSessionIds = [];
      const skippedSessionIds = [];
      const failures = [];
      const deferred = { bookkeeping: [], notifications: [] };
      let descendantHeaders;
      try {
        descendantHeaders = await this.listStoredHeaders();
      } catch (error) {
        this.ctx.logger.warn(
          `archive-manager: batch descendant listing failed; each cascade will retry: ${String(error)}`
        );
      }
      for (const sessionId of requestedSessionIds) {
        try {
          const result = await this.deleteSessionCore(sessionId, descendantHeaders, deferred);
          if (result?.skipped) skippedSessionIds.push(sessionId);
          else deletedSessionIds.push(sessionId);
        } catch (error) {
          failures.push({ sessionId, message: deletionFailureMessage(error) });
        }
      }
      failures.push(...await this.flushDeferredSessionCleanup(deferred));
      return {
        requestedSessionIds,
        deletedSessionIds,
        skippedSessionIds,
        failures
      };
    });
  }
  /**
   * 提交批量删除缓冲的记账与通知。
   * 归档集合与每个工作区各写一次，移除通知按删除顺序逐条发出（宿主没有批量移除事件）。
   * 两个写入各自隔离：归档集合写失败不能连带跳过工作区记账（单条路径原本也是
   * 各会话独立）；任一失败都把涉及的会话如实计入 failures，保留痕迹便于重试。
   * 物理删除已经完成，通知仍要发出，否则客户端会一直显示已删掉的会话。
   */
  async flushDeferredSessionCleanup(deferred) {
    const failures = [];
    if (deferred.bookkeeping.length > 0) {
      let markersError;
      try {
        await this.removeSessionMarkersFor(deferred.bookkeeping);
      } catch (error2) {
        markersError = error2;
      }
      let accountsError;
      try {
        await this.removeFromWorkspaceAccountsFor(deferred.bookkeeping);
      } catch (error2) {
        accountsError = error2;
      }
      const error = markersError ?? accountsError;
      if (error !== void 0) {
        const message = deletionFailureMessage(error);
        for (const sessionId of deferred.bookkeeping) failures.push({ sessionId, message });
      }
    }
    for (const sessionId of deferred.notifications) this.publishDeletedSession(sessionId);
    return failures;
  }
  /** 从全局状态中移除已删除会话的归档与置顶标记；兼容缺少 pinnedSessionIds 的旧状态。 */
  async removeSessionMarkers(sessionId) {
    await this.removeSessionMarkersFor([sessionId]);
  }
  /** 批量版本：整批只写一次归档集合，避免每条会话各广播一次全局状态。 */
  async removeSessionMarkersFor(sessionIds) {
    const drop = new Set(sessionIds);
    const state = this.requireState();
    const archivedSessionIds = state.archivedSessionIds.filter((id) => !drop.has(id));
    const pinnedList = Array.isArray(state.pinnedSessionIds) ? state.pinnedSessionIds : void 0;
    const pinnedSessionIds = pinnedList === void 0 ? void 0 : pinnedList.filter((id) => !drop.has(id));
    const archivedChanged = archivedSessionIds.length !== state.archivedSessionIds.length;
    const pinnedChanged = pinnedList?.some((id) => drop.has(id)) ?? false;
    if (!archivedChanged && !pinnedChanged) return;
    await this.setState({
      ...state,
      archivedSessionIds,
      ...pinnedSessionIds !== void 0 ? { pinnedSessionIds } : {}
    });
  }
  /** 删除未知会话遗留的投影行、spill、工作区记账和归档标记。 */
  async cleanupUnknownArchivedSession(sessionId, deferred) {
    const projCache = this.ctx.get("sessionProjectionCache");
    if (projCache !== void 0) await projCache.requireTable().delete(sessionId);
    await this.cleanSpill(sessionId);
    if (deferred !== void 0) {
      deferred.bookkeeping.push(sessionId);
      return;
    }
    await this.removeFromWorkspaceAccounts(sessionId);
    await this.removeSessionMarkers(sessionId);
  }
  /** 以归档集合顺序解析批量目标，避免依赖浏览器尚未加载完整的摘要投影。 */
  archivedSessionIdsForTarget(input) {
    const target = archivedBatchTargetSchema.parse(input);
    const state = this.requireState();
    const archivedSessionIds = [...new Set(state.archivedSessionIds)];
    if (target.scope === "all") return archivedSessionIds;
    if (target.scope === "sessions") {
      const selected = new Set(target.sessionIds);
      return archivedSessionIds.filter((id) => selected.has(id));
    }
    if (target.scope === "workspace") {
      const workspace = this.requireTable().get(target.workspaceId);
      if (workspace === void 0)
        throw new Error(`unknown workspace "${target.workspaceId}"`);
      const accounted2 = new Set(workspace.sessionIds);
      return archivedSessionIds.filter((id) => accounted2.has(id));
    }
    const accounted = /* @__PURE__ */ new Set();
    const table = this.requireTable();
    for (const workspaceId of state.workspaceIds) {
      for (const sessionId of table.get(workspaceId)?.sessionIds ?? [])
        accounted.add(sessionId);
    }
    return archivedSessionIds.filter((id) => !accounted.has(id));
  }
  /**
   * 永久删除一个会话及其全部痕迹（转录目录、工作区记账、归档标记、
   * 投影缓存行）。方法名与宿主 `workspaceRegistry.deleteSession` 解耦，
   * 避免覆盖宿主返回值契约（`readonly SessionId[]`）。
   * @param sessionId - 要删除的会话。
   * @returns 持久化完成后的 `{ deleted: true }`。未知会话清掉残留痕迹后同样返回成功，不抛错。
   */
  async deleteManagedSession(sessionId) {
    const hostDeleteSession = resolveHostDeleteSession(this);
    if (hostDeleteSession !== void 0) {
      if (!await this.sessionKnown(sessionId)) {
        await this.enqueueOperation(() => this.cleanupUnknownArchivedSession(sessionId));
        return { deleted: true };
      }
      let deletedIds;
      try {
        deletedIds = await hostDeleteSession.call(rawRegistryObject(this), sessionId);
      } catch (error) {
        if (isWorkspaceUnknownSessionError(error)) {
          await this.enqueueOperation(() => this.cleanupUnknownArchivedSession(sessionId));
          return { deleted: true };
        }
        throw error;
      }
      let projCache;
      try {
        projCache = this.ctx.get("sessionProjectionCache");
      } catch (error) {
        warnSafely(
          [this.ctx],
          `archive-manager: failed to access projection cache after deleting "${sessionId}": ${String(error)}`
        );
      }
      const cleanupIds = [];
      if (Array.isArray(deletedIds)) {
        for (const id of deletedIds) {
          if (typeof id === "string" && id.length > 0) cleanupIds.push(id);
        }
      } else {
        warnSafely(
          [this.ctx],
          `archive-manager: host deleteSession for "${sessionId}" returned a non-array result; cleaning requested session spill as fallback`
        );
        cleanupIds.push(sessionId);
      }
      for (const id of cleanupIds) {
        await this.cleanSpill(id);
        if (projCache !== void 0) {
          try {
            await projCache.requireTable().delete(id);
          } catch (error) {
            warnSafely(
              [this.ctx],
              `archive-manager: projection cache cleanup for deleted session "${id}" failed: ${String(error)}`
            );
          }
        }
      }
      return { deleted: true };
    }
    const persistence = this.ctx.get("sessionPersistence");
    if (typeof persistence?.capabilities === "function" && persistence.capabilities()?.delete === false) {
      if (!await this.sessionKnown(sessionId)) {
        await this.enqueueOperation(() => this.cleanupUnknownArchivedSession(sessionId));
        return { deleted: true };
      }
      const error = new Error(`cannot delete session '${sessionId}': the session persistence backend does not support deletion`);
      error.name = "WorkspaceSessionDeleteUnsupportedError";
      throw error;
    }
    return this.enqueueOperation(async () => {
      await this.deleteSessionCore(sessionId);
      return { deleted: true };
    });
  }
  /** 串行化后的删除主体（级联路径复用：它已持有操作链，绝不能再入队）。 */
  async deleteSessionCore(sessionId, descendantHeaders, deferred, visited = /* @__PURE__ */ new Set([sessionId])) {
    visited.add(sessionId);
    if (!await this.sessionKnown(sessionId)) {
      await this.cleanupUnknownArchivedSession(sessionId, deferred);
      return { deleted: true, skipped: true, deletedDescendantIds: [] };
    }
    const sessions = this.ctx.get("sessions");
    const live = sessions?.get(sessionId);
    if (live !== void 0) {
      if (live.header !== void 0) {
        this.headers?.set(sessionId, live.header);
      }
      try {
        await sessions.flush(live);
      } catch (error) {
        this.ctx.logger.warn(
          `archive-manager: could not flush live session "${sessionId}" before deletion: ${String(error)}`
        );
      }
      try {
        const entry = sessions.liveEntryFor(live);
        sessions.detachEntered(entry);
      } catch (error) {
        this.ctx.logger.warn(
          `archive-manager: could not detach live session "${sessionId}" before deletion: ${String(error)}`
        );
      }
    }
    const projCache = this.ctx.get("sessionProjectionCache");
    if (projCache !== void 0) await projCache.requireTable().delete(sessionId);
    const deletedDescendantIds = await this.deleteDescendants(sessionId, descendantHeaders, deferred, visited);
    await this.cleanSpill(sessionId);
    await this.removeTranscriptDirectory(sessionId);
    if (deferred !== void 0) {
      deferred.bookkeeping.push(sessionId);
    } else {
      await this.removeSessionMarkers(sessionId);
      await this.removeFromWorkspaceAccounts(sessionId);
    }
    this.forgetIndexedSession(sessionId);
    if (deferred !== void 0) deferred.notifications.push(sessionId);
    else this.publishDeletedSession(sessionId);
    return { deleted: true, deletedDescendantIds };
  }
  /** 删除完成后通知全部客户端；新版不再通过伪造冷会话生命周期触发通知。 */
  publishDeletedSession(sessionId) {
    try {
      this.ctx.emit("api-session/removed", sessionId);
    } catch (error) {
      this.ctx.logger.warn(
        `archive-manager: session "${sessionId}" deleted but removal notification failed: ${String(error)}`
      );
    }
  }
  /** 物理删除成功后移除父类的会话头部和路径索引。 */
  forgetIndexedSession(sessionId) {
    this.headers?.delete(sessionId);
    this.sessionPaths?.delete(sessionId);
    this.invalidSessionPaths?.delete(sessionId);
    this.missingSessionPaths?.delete(sessionId);
  }
  /** 官方 JSONL 已知布局清理会话专属目录；其他后端只删除定位到的工件。 */
  async removeTranscriptDirectory(sessionId) {
    const persistence = this.ctx.get("sessionPersistence");
    if (persistence === void 0 || typeof persistence.locate !== "function") {
      throw new Error(
        `cannot delete session "${sessionId}": the session persistence backend does not expose locate() to resolve its transcript artifact`
      );
    }
    const header = this.headers?.get(sessionId) ?? await this.readSessionHeader(sessionId);
    const location = persistence.locate(header);
    if (location === void 0 || typeof location.path !== "string") {
      throw new Error(
        `cannot delete session "${sessionId}": the session persistence backend could not resolve its transcript artifact`
      );
    }
    let target = { path: location.path, kind: "transcript artifact" };
    try {
      const directory = jsonlSessionDirectory(persistence, header, location);
      if (directory !== void 0) {
        target = { path: directory, kind: "session directory" };
        for (const path of [dirname(directory), directory]) {
          let stat2;
          try {
            stat2 = await lstat(path);
          } catch (error) {
            if (errorCode(error) === "ENOENT") continue;
            throw error;
          }
          if (stat2.isSymbolicLink())
            throw new Error(`refusing to delete through symbolic link "${path}"`);
          if (!stat2.isDirectory())
            throw new Error(`expected session storage directory "${path}"`);
        }
      } else if (isJsonlPersistence(persistence)) {
        this.ctx.logger.warn(
          `archive-manager: session "${sessionId}": JSONL directory ownership could not be verified; falling back to artifact-only deletion at "${location.path}" (parent directory retained)`
        );
      }
      const existed = await pathExists(target.path);
      await rm(target.path, { recursive: true, force: true });
      if (typeof persistence.stat === "function") {
        try {
          const postStat = await persistence.stat(sessionId);
          if (postStat !== void 0) {
            throw new PersistenceStillPresentError(sessionId);
          }
        } catch (error) {
          if (error instanceof PersistenceStillPresentError) throw error;
          const gone = !await pathExists(target.path);
          if (!existed || !gone) {
            throw new Error(
              `cannot verify removal of session "${sessionId}": stat failed and "${target.path}" was not a present artifact removed by this deletion`
            );
          }
          this.ctx.logger.warn(
            `archive-manager: session "${sessionId}" stat check after artifact removal failed; removal confirmed because "${target.path}" existed before rm and is gone now: ${String(error)}`
          );
        }
      }
    } catch (error) {
      const message = `cannot delete session "${sessionId}": cleanup of ${target.kind} "${target.path}" failed; bookkeeping retained for retry`;
      const detail = `${message}: ${String(error)}`;
      this.ctx.logger.warn(`archive-manager: ${detail}`);
      throw new Error(detail, { cause: error });
    }
  }
  /** 把 id 从每个工作区记录中移除，并刷新实体快照。 */
  async removeFromWorkspaceAccounts(sessionId) {
    await this.removeFromWorkspaceAccountsFor([sessionId]);
  }
  /** 批量版本：整批每个工作区只写一次记账。 */
  async removeFromWorkspaceAccountsFor(sessionIds) {
    const drop = new Set(sessionIds);
    const table = this.requireTable();
    const state = this.requireState();
    for (const workspaceId of state.workspaceIds) {
      const record2 = table.get(workspaceId);
      if (record2 === void 0 || !record2.sessionIds.some((id) => drop.has(id))) continue;
      const next = await table.update(workspaceId, (current) => ({
        ...current,
        sessionIds: current.sessionIds.filter((id) => !drop.has(id)),
        updatedAt: /* @__PURE__ */ (/* @__PURE__ */ new Date()).toISOString()
      }));
      const entity = this.entities.get(workspaceId);
      if (entity !== void 0) entity.record = next;
    }
  }
  /** 尽力而为的级联删除：删除 `sessionId` 的子代理与官方 Side Chat 侧边对话。
   * 仅头部标记 `origin: "subagent" | "side"` 的会话参与：单凭 `parentSession` 有歧义
   *（普通 fork 与 rewind 分支也携带它），而独立用户会话绝不能被级联删除。 */
  async deleteDescendants(sessionId, storedHeaders, deferred, visited = /* @__PURE__ */ new Set([sessionId])) {
    visited.add(sessionId);
    const deletedIds = [];
    try {
      const descendants = [];
      const collected = /* @__PURE__ */ new Set();
      const sessions = this.ctx.get("sessions");
      if (sessions !== void 0)
        for (const session of sessions.list()) {
          if (session.header.parentSession === sessionId && isDependentOrigin(session.header.origin) && !visited.has(session.id)) {
            descendants.push(session.id);
            collected.add(session.id);
          }
        }
      for (const header of storedHeaders ?? await this.listStoredHeaders()) {
        if (header.parentSession === sessionId && isDependentOrigin(header.origin) && !collected.has(header.id) && !visited.has(header.id)) {
          descendants.push(header.id);
          collected.add(header.id);
        }
      }
      for (const childId of descendants) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        try {
          if (!await this.sessionKnown(childId)) continue;
          const result = await this.deleteSessionCore(childId, storedHeaders, deferred, visited);
          if (!result.skipped) {
            deletedIds.push(childId);
            if (result.deletedDescendantIds.length > 0) {
              deletedIds.push(...result.deletedDescendantIds);
            }
          }
        } catch (error) {
          this.ctx.logger.warn(
            `archive-manager: cascade delete of dependent session "${childId}" (child of "${sessionId}") failed: ${String(error)}`
          );
        }
      }
    } catch (error) {
      this.ctx.logger.warn(
        `archive-manager: descendant enumeration for deleted session "${sessionId}" failed: ${String(error)}`
      );
    }
    return deletedIds;
  }
  /** 尽力而为的 spill 清理：移除该会话作用域的 spill 目录。 */
  async cleanSpill(sessionId) {
    await cleanSessionSpill(this.ctx, sessionId);
  }
  /**
   * 判断一个会话是否是真正的母会话已缺失的孤儿衍生会话（子代理或侧边对话）：
   * 1. 必须是子代理或侧边对话：origin === "subagent" | "side"（天然排除了普通会话、fork 分支与 rewind 分支）
   *    注：官方 Side Chat 会话的 isSeeded === true 且 delegationDepth === 0，不可用这两个字段排除
   * 2. 拥有合法的 parentSession 标识
   * 3. 自身不是正在内存中运行的活跃会话
   * 4. 母会话在当前列表和内存会话中均不存在，且在磁盘上确证工件已缺失（防止母会话因读取故障被误判为已删）
   */
  async isOrphanSubagent(header, knownIds) {
    if (!isDependentOrigin(header.origin)) return false;
    const parentId = header.parentSession;
    if (typeof parentId !== "string" || parentId.length === 0) return false;
    if (this.ctx.get("sessions")?.get?.(header.id) !== void 0) return false;
    if (knownIds.has(parentId) || this.ctx.get("sessions")?.get?.(parentId) !== void 0) return false;
    if (!await this.sessionArtifactMissing(parentId)) return false;
    if (await this.sessionArtifactMissing(header.id)) return false;
    return true;
  }
  /**
   * 扫描存储中所有母会话已被外部删除的孤儿衍生会话（子代理与侧边对话）。
   * 必须满足 origin === "subagent" | "side"（包含普通与播种型，排除用户 fork 与 rewind），
   * 拥有 parentSession，且该母会话在内存与磁盘工件中均确证已不存在。
   */
  async diagnoseOrphanSubagents() {
    const persistence = this.ctx.get("sessionPersistence");
    if (persistence === void 0 || typeof persistence.list !== "function") {
      return { count: 0, items: [], totalSizeBytes: 0 };
    }
    const storedHeaders = await this.listStoredHeaders();
    const liveSessions = this.ctx.get("sessions")?.list?.() ?? [];
    const knownIds = /* @__PURE__ */ new Set();
    for (const s of liveSessions) knownIds.add(s.id);
    for (const h of storedHeaders) knownIds.add(h.id);
    const orphans = [];
    let totalSizeBytes = 0;
    for (const header of storedHeaders) {
      if (await this.isOrphanSubagent(header, knownIds)) {
        let sizeBytes = 0;
        try {
          if (typeof persistence.locate === "function") {
            const location = persistence.locate(header);
            if (location !== void 0 && typeof location.path === "string") {
              const directory = jsonlSessionDirectory(persistence, header, location);
              const targetPath = directory ?? location.path;
              sizeBytes = await estimatePathSize(targetPath);
            }
          }
        } catch {
          sizeBytes = 0;
        }
        totalSizeBytes += sizeBytes;
        orphans.push({
          sessionId: header.id,
          parentSessionId: header.parentSession,
          createdAt: typeof header.createdAt === "number" ? header.createdAt : 0,
          sizeBytes
        });
      }
    }
    return {
      count: orphans.length,
      items: orphans,
      totalSizeBytes
    };
  }
  /**
   * 物理清理孤儿衍生会话（子代理与侧边对话）。
   * 支持传入指定的 sessionIds，若未传则清理当前诊断出的全部孤儿衍生会话。
   * 显式传入 ID 也会严格校验是否符合孤儿特征，母会话尚存的会话或独立分支将被安全跳过；
   * 本轮已通过级联删除或重复出现的 ID 会去重并入 cleanedSessionIds，不重复删除也不误计入 skippedSessionIds。
   */
  async cleanOrphanSubagents(target) {
    return this.enqueueOperation(async () => {
      const candidateIds = target?.sessionIds ?? (await this.diagnoseOrphanSubagents()).items.map((item) => item.sessionId);
      const cleanedSessionIds = [];
      const cleanedSessionIdSet = /* @__PURE__ */ new Set();
      const skippedSessionIds = [];
      const failures = [];
      const storedHeaders = await this.listStoredHeaders();
      const liveSessions = this.ctx.get("sessions")?.list?.() ?? [];
      const knownIds = /* @__PURE__ */ new Set();
      for (const s of liveSessions) knownIds.add(s.id);
      for (const h of storedHeaders) knownIds.add(h.id);
      for (const sessionId of candidateIds) {
        if (cleanedSessionIdSet.has(sessionId)) continue;
        try {
          const header = this.headers?.get(sessionId) ?? storedHeaders.find((h) => h.id === sessionId);
          if (!header || !await this.isOrphanSubagent(header, knownIds)) {
            skippedSessionIds.push(sessionId);
            continue;
          }
          const result = await this.deleteSessionCore(sessionId, storedHeaders);
          if (!result.skipped) {
            for (const deletedId of [sessionId, ...result.deletedDescendantIds]) {
              if (!cleanedSessionIdSet.has(deletedId)) {
                cleanedSessionIdSet.add(deletedId);
                cleanedSessionIds.push(deletedId);
              }
            }
          } else {
            skippedSessionIds.push(sessionId);
          }
        } catch (error) {
          failures.push({ sessionId, message: errorMessage(error) });
        }
      }
      return {
        cleanedSessionIds,
        // 若调用方按 [子, 父] 顺序传入，子级联删除前可能曾先被记为 skipped，返回前剔除以保持集合不相交。
        skippedSessionIds: skippedSessionIds.filter((id) => !cleanedSessionIdSet.has(id)),
        failures
      };
    });
  }
  /**
   * 诊断已被官方「删除工作区」移除登记、但会话日志与缓存仍残留在 DSH 中的原工作区路径。
   * 按规范化 cwd 聚合，包含未归档、已归档与隐藏占位/旁路/子代理会话；永不涉及本地目录删除。
   */
  async diagnoseDeletedWorkspaces() {
    const { groups } = await this.collectDetachedWorkspaceGroups();
    const items = groups.map((group) => ({
      cwd: group.cwd,
      title: group.title,
      directoryExists: group.directoryExists,
      unarchivedCount: group.unarchivedCount,
      archivedCount: group.archivedCount,
      hiddenCount: group.hiddenCount,
      totalCount: group.headers.length,
      hasActive: group.activeDetails.length > 0,
      totalSizeBytes: group.totalSizeBytes
    }));
    return {
      count: items.length,
      totalSessions: items.reduce((sum, item) => sum + item.totalCount, 0),
      totalSizeBytes: items.reduce((sum, item) => sum + item.totalSizeBytes, 0),
      items
    };
  }
  /**
   * 清理指定已删除工作区路径（cwd）下在 DSH 内的全部残留会话与缓存。
   * 未传 cwds 时仅清理“原目录已不存在”的失效工作区，防止误清仍在本地的目录。
   */
  async cleanDeletedWorkspaces(input) {
    const target = cleanDeletedWorkspacesTargetSchema.parse(input);
    return this.enqueueOperation(async () => {
      const { groups, storedHeaders, pathCache, resolvePath } = await this.collectDetachedWorkspaceGroups();
      const byKey = new Map(groups.map((group) => [group.canonicalKey, group]));
      const byRaw = new Map(groups.map((group) => [group.cwd, group]));
      const selected = [];
      const seenKeys = /* @__PURE__ */ new Set();
      const skippedCwds = [];
      if (target.cwds !== void 0) {
        for (const rawCwd of [...new Set(target.cwds)]) {
          let matched = byRaw.get(rawCwd);
          if (matched === void 0) {
            const info = await resolvePath(rawCwd, pathCache);
            matched = byKey.get(info.canonicalKey) ?? byKey.get(info.lexicalKey);
          }
          if (matched === void 0) {
            skippedCwds.push(rawCwd);
            continue;
          }
          if (!seenKeys.has(matched.canonicalKey)) {
            seenKeys.add(matched.canonicalKey);
            selected.push(matched);
          }
        }
      } else {
        for (const group of groups) {
          if (!group.directoryExists) {
            seenKeys.add(group.canonicalKey);
            selected.push(group);
          }
        }
      }
      const persistence = this.ctx.get("sessionPersistence");
      const cleanedCwds = [];
      const cleanedSessionIds = [];
      const cleanedSessionIdSet = /* @__PURE__ */ new Set();
      const failures = [];
      for (const group of selected) {
        if (group.activeDetails.length > 0) {
          failures.push({
            cwd: group.cwd,
            message: group.activeDetails.join("; ").slice(0, 400),
            code: "ACTIVE_SESSION",
            activeCount: group.activeDetails.length
          });
          continue;
        }
        const bucketDirs = /* @__PURE__ */ new Set();
        if (persistence !== void 0 && typeof persistence.locate === "function") {
          for (const header of group.headers) {
            try {
              const location = persistence.locate(header);
              if (location !== void 0 && typeof location.path === "string") {
                const directory = jsonlSessionDirectory(persistence, header, location);
                if (directory !== void 0) {
                  const bucket = dirname(directory);
                  const bucketName = basename(bucket);
                  if (bucketName.startsWith("--") && bucketName.endsWith("--")) {
                    bucketDirs.add(bucket);
                  }
                }
              }
            } catch {
            }
          }
        }
        const ordered = [...group.headers].sort((a, b) => {
          const aDep = isDependentOrigin(a.origin) ? 1 : 0;
          const bDep = isDependentOrigin(b.origin) ? 1 : 0;
          return aDep - bDep;
        });
        let groupFailed = false;
        for (const header of ordered) {
          try {
            if (!await this.sessionKnown(header.id)) continue;
            const deleted = await this.deleteSessionCore(header.id, storedHeaders);
            if (!deleted.skipped) {
              for (const deletedId of [header.id, ...deleted.deletedDescendantIds]) {
                if (!cleanedSessionIdSet.has(deletedId)) {
                  cleanedSessionIdSet.add(deletedId);
                  cleanedSessionIds.push(deletedId);
                }
              }
            }
          } catch (error) {
            failures.push({ cwd: group.cwd, message: deletionFailureMessage(error) });
            groupFailed = true;
            break;
          }
        }
        if (!groupFailed) {
          for (const bucketDir of bucketDirs) {
            try {
              const rest = await readdir(bucketDir);
              if (rest.length === 0) await rmdir(bucketDir);
            } catch {
            }
          }
          cleanedCwds.push(group.cwd);
        }
      }
      return { cleanedCwds, cleanedSessionIds, skippedCwds, failures };
    });
  }
  async diagnoseReattachableWorkspaces() {
    const { groups } = await this.collectWorkspaceHistoryGroups("reattachable");
    const items = groups.filter((group) => group.workspaceId !== void 0 && group.unarchivedCount + group.archivedCount > 0).map((group) => ({
      workspaceId: group.workspaceId,
      cwd: group.cwd,
      title: group.title,
      unarchivedCount: group.unarchivedCount,
      archivedCount: group.archivedCount,
      hiddenCount: group.hiddenCount,
      totalCount: group.headers.length,
      hasActive: group.activeDetails.length > 0,
      totalSizeBytes: group.totalSizeBytes
    }));
    return {
      count: items.length,
      totalSessions: items.reduce((sum, item) => sum + item.unarchivedCount + item.archivedCount, 0),
      items
    };
  }
  /**
   * 恢复或创建工作区并重新关联历史可见会话。
   * `skippedSessionIds` 仅记录该工作区下无已登记祖先的隐藏会话（如独立会话的子代理、旁路或空白占位）。
   */
  async restoreWorkspaceHistory(input) {
    const { cwd } = restoreWorkspaceHistoryInputSchema.parse(input);
    let infoStat;
    try {
      infoStat = await stat(cwd);
    } catch {
      throw new Error(`\u76EE\u5F55\u4E0D\u5B58\u5728\uFF0C\u65E0\u6CD5\u6062\u590D\u5DE5\u4F5C\u533A: ${cwd}`);
    }
    if (!infoStat.isDirectory()) {
      throw new Error(`\u76EE\u5F55\u4E0D\u5B58\u5728\uFF0C\u65E0\u6CD5\u6062\u590D\u5DE5\u4F5C\u533A: ${cwd}`);
    }
    let canonicalPath = cwd;
    try {
      canonicalPath = await realpath(cwd);
    } catch {
    }
    const normalizeKey = (rawPath) => {
      const resolved = normalize(resolve(rawPath));
      const root = parse(resolved).root;
      const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, "");
      return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    };
    const targetLexicalKey = normalizeKey(cwd);
    const targetCanonicalKey = normalizeKey(canonicalPath);
    const state = this.requireState();
    const table = this.requireTable();
    let existingWorkspaceId;
    for (const workspaceId of state.workspaceIds) {
      const ws = table.get(workspaceId);
      const wsPath = resolveWorkspaceMainDirectory(this, ws, (error, envId) => {
        this.ctx.logger?.warn?.(`archive-manager: failed to resolve workspace "${workspaceId}" environment "${envId}": ${String(error)}`);
      });
      if (wsPath === void 0) continue;
      const wsLex = normalizeKey(wsPath);
      let wsCan = wsLex;
      try {
        wsCan = normalizeKey(await realpath(wsPath));
      } catch {
      }
      if (wsLex === targetLexicalKey || wsCan === targetCanonicalKey || wsLex === targetCanonicalKey || wsCan === targetLexicalKey) {
        existingWorkspaceId = workspaceId;
        break;
      }
    }
    let created = false;
    let unarchivedWorkspace = false;
    let entity = existingWorkspaceId !== void 0 ? this.get(existingWorkspaceId) : void 0;
    if (entity === void 0) {
      entity = await this.create(canonicalPath);
      created = true;
    } else {
      unarchivedWorkspace = await this.unarchiveWorkspaceIfArchived(entity.id);
    }
    const { groups: reattachableGroups } = await this.collectWorkspaceHistoryGroups("reattachable");
    const matchedGroup = reattachableGroups.find((group) => group.workspaceId === entity.id);
    const restoredSessionIds = [];
    const skippedSessionIds = [];
    const failedSessionIds = [];
    if (matchedGroup !== void 0) {
      const visibleHeaders = [];
      for (const header of matchedGroup.headers) {
        const snapshot = this.readCachedProjections(header, ["sessionListMetadata"]);
        const rawMeta = snapshot?.values?.sessionListMetadata;
        const isBlank = typeof rawMeta === "object" && rawMeta !== null && !Array.isArray(rawMeta) && rawMeta.blank === true;
        const isHidden = isDependentOrigin(header.origin) || isBlank;
        if (isHidden) skippedSessionIds.push(header.id);
        else visibleHeaders.push(header);
      }
      visibleHeaders.sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0));
      for (const header of visibleHeaders) {
        try {
          await entity.attachSession(header.id);
          restoredSessionIds.push(header.id);
        } catch {
          failedSessionIds.push(header.id);
        }
      }
    }
    return {
      workspaceId: entity.id,
      created,
      unarchivedWorkspace,
      restoredSessionIds,
      skippedSessionIds,
      failedSessionIds
    };
  }
  async collectDetachedWorkspaceGroups() {
    return this.collectWorkspaceHistoryGroups("detached");
  }
  async collectWorkspaceHistoryGroups(mode = "detached") {
    const lexicalNormalizePath = (rawPath) => {
      const resolved = normalize(resolve(rawPath));
      const root = parse(resolved).root;
      const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, "");
      return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
    };
    const trimDisplayPath = (rawPath) => {
      const resolved = normalize(resolve(rawPath));
      const root = parse(resolved).root;
      return resolved === root ? resolved : resolved.replace(/[\\/]+$/, "");
    };
    const pathCache = /* @__PURE__ */ new Map();
    const resolvePath = async (rawPath, cache) => {
      const cached = cache.get(rawPath);
      if (cached !== void 0) return cached;
      const lexicalKey = lexicalNormalizePath(rawPath);
      let canonicalKey = lexicalKey;
      let displayPath = trimDisplayPath(rawPath);
      let directoryExists = false;
      try {
        const info = await stat(rawPath);
        if (info.isDirectory()) {
          directoryExists = true;
          try {
            const real = await realpath(rawPath);
            canonicalKey = lexicalNormalizePath(real);
            displayPath = trimDisplayPath(real);
          } catch {
          }
        }
      } catch {
        directoryExists = false;
      }
      const entry = { canonicalKey, lexicalKey, displayPath, directoryExists };
      cache.set(rawPath, entry);
      return entry;
    };
    const state = this.requireState();
    const table = this.requireTable();
    const accountedSessionIds = /* @__PURE__ */ new Set();
    const registeredByKey = /* @__PURE__ */ new Map();
    for (const workspaceId of state.workspaceIds) {
      const ws = table.get(workspaceId);
      if (ws === void 0) continue;
      for (const sessionId of ws.sessionIds) accountedSessionIds.add(sessionId);
      const wsPath = resolveWorkspaceMainDirectory(this, ws, (error, envId) => {
        this.ctx.logger?.warn?.(`archive-manager: failed to resolve workspace "${workspaceId}" environment "${envId}": ${String(error)}`);
      });
      if (wsPath !== void 0) {
        const lexKey = lexicalNormalizePath(wsPath);
        const resolved = await resolvePath(wsPath, pathCache);
        const meta = {
          workspaceId,
          path: resolved.displayPath,
          title: (typeof ws.title === "string" && ws.title.length > 0 ? ws.title : basename(resolved.displayPath)) || resolved.displayPath
        };
        if (!registeredByKey.has(lexKey)) registeredByKey.set(lexKey, meta);
        if (!registeredByKey.has(resolved.canonicalKey)) registeredByKey.set(resolved.canonicalKey, meta);
      }
    }
    const persistence = this.ctx.get("sessionPersistence");
    const storedHeaders = persistence !== void 0 && typeof persistence.list === "function" ? await this.listStoredHeaders() : [];
    const headersById = /* @__PURE__ */ new Map();
    for (const header of storedHeaders) {
      if (typeof header?.id === "string" && header.id.length > 0) {
        headersById.set(header.id, header);
      }
    }
    for (const session of this.ctx.get("sessions")?.list?.() ?? []) {
      if (session?.header && typeof session.header.id === "string" && session.header.id.length > 0) {
        headersById.set(session.header.id, session.header);
      }
    }
    const accountedAncestryCache = /* @__PURE__ */ new Map();
    const hasAccountedAncestor = (header) => {
      if (!isDependentOrigin(header.origin)) return false;
      const trail = [];
      const visited = /* @__PURE__ */ new Set();
      let parentId = typeof header.parentSession === "string" ? header.parentSession : "";
      while (parentId.length > 0 && !visited.has(parentId)) {
        const cached = accountedAncestryCache.get(parentId);
        if (cached !== void 0) {
          for (const id of trail) accountedAncestryCache.set(id, cached);
          return cached;
        }
        visited.add(parentId);
        if (accountedSessionIds.has(parentId)) {
          accountedAncestryCache.set(parentId, true);
          for (const id of trail) accountedAncestryCache.set(id, true);
          return true;
        }
        trail.push(parentId);
        const parent = headersById.get(parentId);
        if (parent === void 0 || !isDependentOrigin(parent.origin)) break;
        parentId = typeof parent.parentSession === "string" ? parent.parentSession : "";
      }
      for (const id of trail) accountedAncestryCache.set(id, false);
      return false;
    };
    const archivedSet = new Set(state.archivedSessionIds);
    const groupsMap = /* @__PURE__ */ new Map();
    for (const header of headersById.values()) {
      if (accountedSessionIds.has(header.id) || isImSessionId(header.id)) continue;
      if (hasAccountedAncestor(header)) continue;
      if (typeof header.cwd !== "string" || header.cwd.length === 0 || !isAbsolute(header.cwd)) continue;
      const info = await resolvePath(header.cwd, pathCache);
      const registered = registeredByKey.get(info.canonicalKey) ?? registeredByKey.get(info.lexicalKey);
      if (mode === "detached" && registered !== void 0) continue;
      if (mode === "reattachable" && registered === void 0) continue;
      const groupKey = mode === "reattachable" ? registered.workspaceId : info.canonicalKey;
      let group = groupsMap.get(groupKey);
      if (group === void 0) {
        const title = registered?.title ?? (basename(info.displayPath) || info.displayPath);
        group = {
          workspaceId: registered?.workspaceId,
          canonicalKey: info.canonicalKey,
          cwd: registered?.path ?? info.displayPath,
          title,
          directoryExists: info.directoryExists,
          unarchivedCount: 0,
          archivedCount: 0,
          hiddenCount: 0,
          activeDetails: [],
          totalSizeBytes: 0,
          headers: []
        };
        groupsMap.set(groupKey, group);
      }
      const snapshot = this.readCachedProjections(header, ["sessionListMetadata"]);
      const rawMeta = snapshot?.values?.sessionListMetadata;
      const isBlank = typeof rawMeta === "object" && rawMeta !== null && !Array.isArray(rawMeta) && rawMeta.blank === true;
      const isHidden = isDependentOrigin(header.origin) || isBlank;
      if (isHidden) group.hiddenCount += 1;
      else if (archivedSet.has(header.id)) group.archivedCount += 1;
      else group.unarchivedCount += 1;
      if (typeof this.ctx.waterfall === "function") {
        const activity = await this.ctx.waterfall(
          "workspace/session-activity",
          { sessionId: header.id },
          () => Promise.resolve([])
        );
        if (Array.isArray(activity) && activity.length > 0) {
          const kinds = activity.map((entry) => entry?.kind).filter((k) => typeof k === "string" && k.length > 0);
          group.activeDetails.push(`session "${header.id}" is active (${kinds.join(", ") || "running"})`);
        }
      }
      let sizeBytes = 0;
      try {
        if (persistence !== void 0 && typeof persistence.locate === "function") {
          const location = persistence.locate(header);
          if (location !== void 0 && typeof location.path === "string") {
            const directory = jsonlSessionDirectory(persistence, header, location);
            sizeBytes = await estimatePathSize(directory ?? location.path);
          }
        }
      } catch {
        sizeBytes = 0;
      }
      group.totalSizeBytes += sizeBytes;
      group.headers.push(header);
    }
    const groups = [...groupsMap.values()].sort((a, b) => {
      if (a.directoryExists !== b.directoryExists) return a.directoryExists ? 1 : -1;
      if (a.totalSizeBytes !== b.totalSizeBytes) return b.totalSizeBytes - a.totalSizeBytes;
      if (a.headers.length !== b.headers.length) return b.headers.length - a.headers.length;
      return a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0;
    });
    return { groups, storedHeaders, pathCache, resolvePath };
  }
  /**
   * 安全跨工作区会话移动：支持未分组归并及带备份的跨目录物理迁移。
   */
  async moveSessionToWorkspace(input) {
    const { sessionId, targetWorkspaceId } = sessionMoveInputSchema.parse(input);
    return this.enqueueOperation(async () => {
      return moveSessionToWorkspace(
        {
          workspaceRegistry: this,
          sessionPersistence: this.ctx.get("sessionPersistence"),
          sessionProjectionCache: this.ctx.get("sessionProjectionCache"),
          sessionData: this.ctx.get("sessionData"),
          sessions: this.ctx.get("sessions"),
          agents: this.ctx.get("agents"),
          sessionController: this.ctx.get("sessionController"),
          workingDirectory: this.ctx.get("workingDirectory"),
          logger: this.ctx.logger
        },
        sessionId,
        targetWorkspaceId
      );
    });
  }
};
const workspaceOverlay = Symbol.for("dsh-archive-manager.workspace-overlay");
const hostDeleteSessions = /* @__PURE__ */ new WeakMap();
function hasCanDeleteSessionsMember(target) {
  let current = target;
  while (current !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, "canDeleteSessions");
    if (descriptor !== void 0) {
      return typeof descriptor.get === "function" || typeof descriptor.value === "boolean";
    }
    current = Object.getPrototypeOf(current);
  }
  return false;
}
function resolveHostDeleteSession(registry) {
  const raw = rawRegistryObject(registry);
  if (!hasCanDeleteSessionsMember(raw)) return void 0;
  const persistence = registry.ctx?.get?.("sessionPersistence");
  if (typeof persistence?.capabilities !== "function" || typeof persistence?.reserveDeletion !== "function") {
    return void 0;
  }
  const saved = hostDeleteSessions.get(raw);
  if (typeof saved === "function") return saved;
  const ownOrProto = Reflect.get(raw, "deleteSession");
  return typeof ownOrProto === "function" ? ownOrProto : void 0;
}
function isWorkspaceUnknownSessionError(error) {
  return error instanceof Error && error.name === "WorkspaceUnknownSessionError";
}
const remoteMethodDescriptor = "@deepseek-ai/dsh-typert-protocol/remote-methods";
function markOverlayMethods(registry, methods) {
  const raw = Reflect.get(registry, symbols.original) ?? registry;
  const prototype = Object.getPrototypeOf(raw);
  if (prototype === null) return () => {
  };
  const before = Object.getOwnPropertyDescriptor(prototype, remoteMethodDescriptor);
  const marked = /* @__PURE__ */ new Set();
  for (const marker of Reflect.get(before?.value ?? {}, "methods") ?? []) {
    if (typeof marker.method === "string") marked.add(marker.method);
  }
  for (const method of methods) {
    if (marked.has(method)) continue;
    markRemoteMethod(raw, method);
  }
  return () => {
    if (before === void 0) delete prototype[remoteMethodDescriptor];
    else Object.defineProperty(prototype, remoteMethodDescriptor, before);
  };
}
function bindOverlayRemote(registry) {
  const raw = Reflect.get(registry, symbols.original) ?? registry;
  if (Reflect.get(raw, "typertRemote") !== void 0) return () => {
  };
  const name = Reflect.get(raw, "name");
  const serviceKey = typeof name === "string" ? name : "workspaceRegistry";
  Reflect.set(raw, "typertRemote", bindTypertRemote(raw, serviceKey));
  return () => {
    Reflect.deleteProperty(raw, "typertRemote");
  };
}
function installArchiveWorkspace(registry, options) {
  const overlay = registry;
  if (overlay[workspaceOverlay] === true) return () => Promise.resolve();
  if (registry instanceof ArchiveWorkspaceRegistry) return () => Promise.resolve();
  const raw = rawRegistryObject(registry);
  const target = overlay;
  const rawTarget = raw;
  const beforeWsPromise = Object.getOwnPropertyDescriptor(rawTarget, "archivedWorkspacesDomainPromise");
  const beforeFavPromise = Object.getOwnPropertyDescriptor(rawTarget, "favoriteDomainPromise");
  if (typeof rawTarget.deleteSession === "function") {
    hostDeleteSessions.set(raw, rawTarget.deleteSession);
  }
  const restoreRemote = bindOverlayRemote(registry);
  const originalUnarchive = target.unarchiveSession;
  const unarchiveDescriptor = Object.getOwnPropertyDescriptor(target, "unarchiveSession");
  const originalCreate = target.create;
  const createDescriptor = Object.getOwnPropertyDescriptor(target, "create");
  const unarchiveIfArchived = ArchiveWorkspaceRegistry.prototype.unarchiveWorkspaceIfArchived;
  const restoredMethods = [];
  const copiedMethods = [];
  for (const name of Object.getOwnPropertyNames(ArchiveWorkspaceRegistry.prototype)) {
    if (name === "constructor" || name === "deleteSession") continue;
    const method = Reflect.get(ArchiveWorkspaceRegistry.prototype, name);
    if (typeof method !== "function") continue;
    restoredMethods.push({ name, hadOwn: Object.hasOwn(target, name), previous: target[name] });
    if (name === "unarchiveSession") {
      Object.defineProperty(target, name, {
        configurable: unarchiveDescriptor?.configurable ?? true,
        enumerable: unarchiveDescriptor?.enumerable ?? true,
        writable: true,
        value: async function(sessionId) {
          await originalUnarchive.call(this, sessionId);
          return { archivedSessionIds: [...this.requireState().archivedSessionIds] };
        }
      });
    } else if (name === "create") {
      Object.defineProperty(target, name, {
        configurable: createDescriptor?.configurable ?? true,
        enumerable: createDescriptor?.enumerable ?? true,
        writable: true,
        value: async function(path, title) {
          const entity = await originalCreate.call(this, path, title);
          if (entity && typeof entity === "object" && "id" in entity && typeof entity.id === "string") {
            await unarchiveIfArchived.call(this, entity.id);
          }
          return entity;
        }
      });
    } else target[name] = method;
    copiedMethods.push(name);
  }
  const restoreMarkers = markOverlayMethods(registry, ARCHIVE_REMOTE_METHODS.filter((method) => copiedMethods.includes(method)));
  const domainController = options?.domainController ?? createWorkspaceDomainController(raw, { ownerCtx: options?.ownerCtx });
  registryDomainControllers.set(raw, domainController);
  target[workspaceOverlay] = true;
  let disposePromise;
  return () => {
    if (disposePromise) return disposePromise;
    if (target[workspaceOverlay] !== true) return Promise.resolve();
    restoreMarkers();
    restoreRemote();
    hostDeleteSessions.delete(raw);
    for (const item of restoredMethods.reverse()) {
      if (item.name === "unarchiveSession" && unarchiveDescriptor !== void 0) Object.defineProperty(target, item.name, unarchiveDescriptor);
      else if (item.name === "create" && createDescriptor !== void 0) Object.defineProperty(target, item.name, createDescriptor);
      else if (item.hadOwn) target[item.name] = item.previous;
      else delete target[item.name];
    }
    delete target[workspaceOverlay];
    disposePromise = domainController.dispose();
    if (beforeWsPromise === void 0) delete rawTarget.archivedWorkspacesDomainPromise;
    else Object.defineProperty(rawTarget, "archivedWorkspacesDomainPromise", beforeWsPromise);
    if (beforeFavPromise === void 0) delete rawTarget.favoriteDomainPromise;
    else Object.defineProperty(rawTarget, "favoriteDomainPromise", beforeFavPromise);
    return disposePromise;
  };
}
export {
  ArchiveWorkspaceRegistry,
  bindArchiveManagerRemote,
  cleanSessionSpill,
  createWorkspaceDomainController,
  ArchiveWorkspaceRegistry as default,
  installArchiveWorkspace
};
