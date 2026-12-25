import z from "@deepseek-ai/schemastery";
import {
  ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
  DEFAULT_ARCHIVE_TOOLS_ENABLED,
  DEFAULT_ENTRY_LOCATION,
  DEFAULT_FAVORITE_STAR_MODE,
  ENTRY_LOCATIONS,
  FAVORITE_STAR_MODES,
  normalizeArchiveToolsEnabled
} from "./plugin-settings.js";
import { symbols } from "@deepseek-ai/cordis";
import { apply as installHost, inject as hostInject } from "./host-install.js";
import { authorizeExplorerPath } from "./explorer-path-policy.js";
import { revealPathInSystem } from "./native-explorer.js";
import { resolveWorkspaceMainDirectory } from "./contracts.js";
const Config = z.object({
  entryLocation: z.union([...ENTRY_LOCATIONS]).default(DEFAULT_ENTRY_LOCATION).volatile(),
  sidebarFavoriteStar: z.union([...FAVORITE_STAR_MODES]).default(DEFAULT_FAVORITE_STAR_MODE).volatile(),
  archiveToolsEnabled: z.boolean().default(DEFAULT_ARCHIVE_TOOLS_ENABLED).volatile()
});
const inject = ["webServer", ...hostInject];
const OPEN_IN_EXPLORER_ENDPOINT = "/api/michengai/dsh-archive-manager/open-in-explorer";
const TRUSTED_MUTATION_HEADER = "x-michengai-archive-settings";
function header(request, name) {
  const value = request.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}
function isLoopbackAddress(value) {
  const address = value?.toLowerCase().replace(/^\[|\]$/g, "");
  return address === "localhost" || address === "localhost." || address === "::1" || address?.startsWith("127.") === true || address?.startsWith("::ffff:127.") === true;
}
function isTrustedLocalRequest(request) {
  if (header(request, TRUSTED_MUTATION_HEADER) !== "1") return false;
  if (!isLoopbackAddress(request.socket?.remoteAddress)) return false;
  const site = header(request, "sec-fetch-site");
  if (site !== void 0 && site !== "same-origin") return false;
  const host = header(request, "host");
  if (host === void 0 || host === "") return false;
  const origin = header(request, "origin");
  if (origin === void 0 || origin === "") {
    try {
      return isLoopbackAddress(new URL(`http://${host}`).hostname);
    } catch {
      return false;
    }
  }
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && isLoopbackAddress(url.hostname) && url.host === host;
  } catch {
    return false;
  }
}
const managedRoutes = Symbol.for("dsh-archive-manager.managed-routes");
function managedRouteBag(server) {
  const owner = server;
  return owner[managedRoutes] ?? (owner[managedRoutes] = /* @__PURE__ */ new Map());
}
function rawService(service) {
  const original = Reflect.get(service, symbols.original);
  return original !== null && typeof original === "object" ? original : service;
}
function releaseManagedRoute(server, path) {
  const raw = rawService(server);
  const bag = managedRouteBag(raw);
  const owned = bag.get(path);
  if (owned !== void 0) {
    bag.delete(path);
    owned();
  }
  for (const key of ["exact", "prefixes"]) {
    const table = Reflect.get(raw, key);
    if (table instanceof Map && table.has(path)) table.delete(path);
  }
}
function sendJson(response, statusCode, value) {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}
function readJsonBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    request.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > 64 * 1024) return;
      chunks.push(buffer);
    });
    request.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(raw);
        resolve(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null);
      } catch {
        resolve(null);
      }
    });
    request.on("error", () => resolve(null));
  });
}
function registerSettingsRoutes(ctx) {
  const server = rawService(ctx.webServer);
  releaseManagedRoute(server, OPEN_IN_EXPLORER_ENDPOINT);
  const disposeOpenExplorer = ctx.webServer.register({
    kind: "exact",
    path: OPEN_IN_EXPLORER_ENDPOINT,
    handler: async (request, response) => {
      if (request.method !== "POST") {
        response.writeHead(405, { allow: "POST" });
        response.end();
        return;
      }
      if (!isTrustedLocalRequest(request)) {
        sendJson(response, 403, { ok: false, error: "\u5DF2\u62D2\u7EDD\u975E\u672C\u673A\u540C\u6E90\u8BF7\u6C42\u3002" });
        return;
      }
      const body = await readJsonBody(request);
      const path = typeof body?.path === "string" ? body.path : "";
      const registry = ctx.get("workspaceRegistry");
      const registeredPaths = typeof registry?.list === "function" ? registry.list().map((w) => resolveWorkspaceMainDirectory(registry, w, (error, envId) => {
        ctx.logger?.warn?.(`archive-manager: failed to resolve workspace environment "${envId}": ${String(error)}`);
      })).filter((p) => p !== void 0) : [];
      const authorizedPath = authorizeExplorerPath(path, registeredPaths);
      if (authorizedPath === void 0) {
        sendJson(response, 403, { ok: false, error: "\u4EC5\u5141\u8BB8\u6253\u5F00\u5DF2\u6CE8\u518C\u7684\u5DE5\u4F5C\u533A\u76EE\u5F55\u3002" });
        return;
      }
      try {
        const result = await revealPathInSystem(authorizedPath);
        sendJson(response, 200, { ok: true, opened: true, via: result.via });
      } catch (error) {
        ctx.logger?.warn?.(`open in explorer failed: ${String(error)}`);
        sendJson(response, 500, { ok: false, error: "\u6253\u5F00\u7CFB\u7EDF\u8D44\u6E90\u7BA1\u7406\u5668\u5931\u8D25\u3002" });
      }
    }
  });
  return () => {
    try {
      disposeOpenExplorer();
    } catch {
    }
  };
}
function readVolatileBoolean(candidate) {
  if (typeof candidate === "boolean") return candidate;
  if (candidate !== null && typeof candidate === "object" && "get" in candidate) {
    const getter = candidate.get;
    if (typeof getter === "function") {
      try {
        return normalizeArchiveToolsEnabled(getter.call(candidate));
      } catch {
        return DEFAULT_ARCHIVE_TOOLS_ENABLED;
      }
    }
  }
  return normalizeArchiveToolsEnabled(candidate);
}
function readArchiveToolsEnabled(ctx, config) {
  const effective = ctx.fiber?.effectiveConfig;
  if (effective !== null && typeof effective === "object" && "archiveToolsEnabled" in effective) {
    return readVolatileBoolean(effective.archiveToolsEnabled);
  }
  return readVolatileBoolean(config?.archiveToolsEnabled);
}
async function apply(ctx, config) {
  const archiveToolsListeners = /* @__PURE__ */ new Set();
  const notifyArchiveToolsChange = () => {
    for (const listener of [...archiveToolsListeners]) {
      try {
        listener();
      } catch (error) {
        ctx.logger?.warn?.(`archive-manager: archive tools sync failed: ${String(error)}`);
      }
    }
  };
  const subscribeArchiveToolsEnabled = (listener) => {
    archiveToolsListeners.add(listener);
    return () => {
      archiveToolsListeners.delete(listener);
    };
  };
  let disposeSettingsPolicy;
  if (typeof ctx.inject === "function") {
    const policyFiber = ctx.inject(["settings"], (child) => {
      child.effect(() => ctx.fiber ? child.settings.configure({ auto: false }, ctx.fiber) : () => {
      });
      const entryId = ctx.fiber?.entry?.options?.id;
      const targetNamespace = typeof entryId === "string" && entryId.length > 0 ? entryId : ARCHIVE_MANAGER_SETTINGS_NAMESPACE;
      if (typeof child.on === "function") {
        const stopDocUpdated = child.on("settings/document-updated", (ns) => {
          if (ns === targetNamespace) {
            notifyArchiveToolsChange();
          }
        });
        child.effect(() => () => {
          try {
            stopDocUpdated?.();
          } catch {
          }
        });
      }
    });
    disposeSettingsPolicy = () => {
      try {
        policyFiber?.dispose?.();
      } catch {
      }
    };
  }
  let disposeConfigReload;
  const eventHost = ctx;
  if (typeof eventHost.on === "function") {
    const stopReload = eventHost.on("app-boot/config-reload", () => {
      notifyArchiveToolsChange();
    });
    disposeConfigReload = () => {
      try {
        stopReload?.();
      } catch {
      }
    };
  }
  let disposeSettingsRoutes = () => {
  };
  try {
    disposeSettingsRoutes = registerSettingsRoutes(ctx);
  } catch (error) {
    ctx.logger?.warn?.(`archive-manager: settings routes skipped: ${String(error)}`);
  }
  let disposeHost;
  try {
    disposeHost = await installHost(ctx, {
      isArchiveToolsEnabled: () => readArchiveToolsEnabled(ctx, config),
      subscribeArchiveToolsEnabled
    });
  } catch (error) {
    disposeSettingsRoutes();
    disposeConfigReload?.();
    disposeSettingsPolicy?.();
    archiveToolsListeners.clear();
    throw error;
  }
  return async () => {
    try {
      disposeSettingsRoutes();
    } finally {
      try {
        disposeConfigReload?.();
      } finally {
        try {
          disposeSettingsPolicy?.();
        } finally {
          archiveToolsListeners.clear();
          await disposeHost();
        }
      }
    }
  };
}
export {
  Config,
  OPEN_IN_EXPLORER_ENDPOINT,
  apply,
  inject,
  isTrustedLocalRequest,
  registerSettingsRoutes
};
