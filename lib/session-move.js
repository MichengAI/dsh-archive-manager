import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, normalize, resolve } from "node:path";
import zlib from "node:zlib";
import { withReleasedSession } from "./session-lifecycle.js";
import { resolveWorkspaceMainDirectory } from "./contracts.js";
const ZSTD_MAGIC = 4247762216;
const CHECKSUM_OPTS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
function normalizePath(p) {
  if (typeof p !== "string" || p.trim() === "") return void 0;
  const norm = normalize(resolve(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}
function rawWorkspaceSessionIds(ws) {
  const raw = ws.record?.sessionIds;
  return Array.isArray(raw) ? raw : Array.isArray(ws.sessionIds) ? ws.sessionIds : [];
}
function getInvalidSessionState(entry, id) {
  if (!entry || !id || typeof entry !== "object") return void 0;
  const e = entry;
  if (typeof e.get === "function") return e.get(id);
  if (typeof e.has === "function" && e.has(id)) return true;
  return void 0;
}
function restoreInvalidSessionState(entry, id, state) {
  if (!entry || !id || typeof entry !== "object") return;
  const e = entry;
  if (state === void 0) {
    e.delete?.(id);
  } else if (typeof e.set === "function") {
    e.set(id, state);
  } else if (typeof e.add === "function") {
    e.add(id);
  }
}
async function refreshMovedSessionCache(ctx, sessionId, fallbackHeader) {
  const cache = ctx.sessionProjectionCache;
  if (!cache) return;
  const persistence = ctx.sessionPersistence;
  try {
    if (typeof cache.coldSnapshot === "function") {
      if (cache.coldSnapshot.length === 1) {
        await cache.coldSnapshot(sessionId);
      } else if (persistence && typeof persistence.open === "function") {
        const readHandle = await persistence.open(sessionId, "read");
        try {
          const { events } = typeof readHandle.read === "function" ? await readHandle.read(0) : { events: [] };
          const coldMeta = readHandle.header ?? fallbackHeader;
          const inherited = readHandle.inheritedEventCount ?? 0;
          await cache.coldSnapshot(
            coldMeta,
            inherited,
            events ?? []
          );
        } finally {
          await readHandle.close();
        }
      }
      return;
    }
    if (typeof cache.write === "function" && typeof ctx.sessionData?.open === "function") {
      const data = await ctx.sessionData.open(sessionId, { mode: "read" });
      const coldMeta = data.header ?? fallbackHeader;
      await cache.write({
        id: sessionId,
        header: coldMeta,
        inheritedEventCount: data.inheritedEventCount ?? 0,
        readonlyView: () => data
      });
    }
  } catch (err) {
    ctx.logger?.warn?.(`archive-manager: post-move projection cache refresh failed: ${String(err)}`);
  }
}
function scanFirstZstdFrame(buf) {
  if (buf.length < 4) throw new Error("\u4F1A\u8BDD\u5DE5\u4EF6\u6570\u636E\u8FC7\u77ED\uFF0C\u65E0\u6CD5\u8BFB\u53D6 zstd \u5934\u90E8");
  if (buf.readUInt32LE(0) !== ZSTD_MAGIC) throw new Error("\u4F1A\u8BDD\u5DE5\u4EF6\u4E0D\u662F\u5408\u6CD5\u7684 zstd \u683C\u5F0F");
  let offset = 4;
  if (offset >= buf.length) throw new Error("\u4F1A\u8BDD\u5DE5\u4EF6 zstd \u5E27\u4E0D\u5B8C\u6574");
  const descriptor = buf.readUInt8(offset++);
  if ((descriptor & 24) !== 0) throw new Error("zstd \u5E27\u5305\u542B\u4FDD\u7559\u4F4D");
  const contentSizeFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 32) !== 0;
  const checksum = (descriptor & 4) !== 0;
  const dictionaryFlag = descriptor & 3;
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
  const contentSizeBytes = contentSizeFlag === 0 ? singleSegment ? 1 : 0 : 1 << contentSizeFlag;
  const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
  if (buf.length - offset < remainingHeaderBytes) throw new Error("zstd \u5934\u90E8\u88AB\u622A\u65AD");
  offset += remainingHeaderBytes;
  for (; ; ) {
    if (buf.length - offset < 3) throw new Error("zstd \u5757\u7ED3\u6784\u622A\u65AD");
    const blockHeader = buf.readUIntLE(offset, 3);
    offset += 3;
    const lastBlock = (blockHeader & 1) !== 0;
    const blockType = blockHeader >>> 1 & 3;
    const blockSize = blockHeader >>> 3;
    if (blockType === 3) throw new Error("zstd \u5305\u542B\u672A\u77E5\u4FDD\u7559\u5757\u7C7B\u578B");
    const payloadBytes = blockType === 1 ? 1 : blockSize;
    if (buf.length - offset < payloadBytes) throw new Error("zstd \u5757\u8D1F\u8F7D\u88AB\u622A\u65AD");
    offset += payloadBytes;
    if (lastBlock) break;
  }
  if (checksum) {
    if (buf.length - offset < 4) throw new Error("zstd \u6821\u9A8C\u548C\u88AB\u622A\u65AD");
    offset += 4;
  }
  return { start: 0, end: offset };
}
function rewriteSessionArtifactCwd(sourceBuffer, targetCwd, isZstd) {
  if (isZstd) {
    const frame0Boundary = scanFirstZstdFrame(sourceBuffer);
    const frame0Bytes = sourceBuffer.subarray(0, frame0Boundary.end);
    const decompressedHeader = zlib.zstdDecompressSync(frame0Bytes).toString("utf8");
    const nlIndex = decompressedHeader.indexOf("\n");
    const headerLine = nlIndex >= 0 ? decompressedHeader.slice(0, nlIndex) : decompressedHeader;
    const headerObj = JSON.parse(headerLine);
    headerObj.cwd = targetCwd;
    const newFrame0 = zlib.zstdCompressSync(Buffer.from(JSON.stringify(headerObj) + "\n", "utf8"), CHECKSUM_OPTS);
    const rest = sourceBuffer.subarray(frame0Boundary.end);
    return Buffer.concat([newFrame0, rest]);
  } else {
    const text = sourceBuffer.toString("utf8");
    const nlIndex = text.indexOf("\n");
    const headerLine = nlIndex >= 0 ? text.slice(0, nlIndex) : text;
    const headerObj = JSON.parse(headerLine);
    headerObj.cwd = targetCwd;
    const rest = nlIndex >= 0 ? text.slice(nlIndex + 1) : "";
    return Buffer.from(JSON.stringify(headerObj) + "\n" + rest, "utf8");
  }
}
function isWorkspaceSessionOwnedError(error) {
  if (!error || typeof error !== "object") return { owned: false };
  const code = "code" in error ? error.code : void 0;
  const name = "name" in error ? error.name : void 0;
  if (code === "WORKSPACE_SESSION_OWNED" || name === "WorkspaceSessionOwnedError") {
    const ownerId = "ownerId" in error && typeof error.ownerId === "string" ? error.ownerId : void 0;
    return { owned: true, ownerId };
  }
  return { owned: false };
}
async function transferWorkspaceOwnership(targetWorkspace, sourceWorkspaces, cleanSessionId, attemptedSources, onTargetAttached) {
  try {
    await targetWorkspace.attachSession(cleanSessionId);
  } catch (error) {
    const owned = isWorkspaceSessionOwnedError(error);
    if (!owned.owned || sourceWorkspaces.length === 0) throw error;
    if (!owned.ownerId || !sourceWorkspaces.some((ws) => ws.id === owned.ownerId)) {
      throw error;
    }
    for (const ws of sourceWorkspaces) {
      attemptedSources.push(ws);
      await ws.detachSession(cleanSessionId);
    }
    await targetWorkspace.attachSession(cleanSessionId);
  }
  if (!rawWorkspaceSessionIds(targetWorkspace).includes(cleanSessionId)) {
    throw new Error("\u76EE\u6807\u5DE5\u4F5C\u533A\u672A\u4FDD\u7559\u4F1A\u8BDD\u5173\u8054\uFF0C\u5DF2\u53D6\u6D88\u79FB\u52A8\u3002");
  }
  onTargetAttached();
  for (const ws of sourceWorkspaces) {
    if (attemptedSources.includes(ws)) continue;
    attemptedSources.push(ws);
    await ws.detachSession(cleanSessionId);
  }
}
async function rollbackWorkspaceOwnership(targetWorkspace, attemptedSources, cleanSessionId, targetAttached, targetHadSession, rollbackErrors) {
  let targetDetached = false;
  const tryDetachTarget = async () => {
    if (targetDetached || !targetAttached || targetHadSession || !rawWorkspaceSessionIds(targetWorkspace).includes(cleanSessionId)) {
      return true;
    }
    try {
      await targetWorkspace.detachSession(cleanSessionId);
      if (rawWorkspaceSessionIds(targetWorkspace).includes(cleanSessionId)) {
        rollbackErrors.push(new Error(`\u76EE\u6807\u5DE5\u4F5C\u533A\u672A\u89E3\u9664\u4F1A\u8BDD\u5173\u8054\uFF1A${targetWorkspace.id}`));
        return false;
      }
      targetDetached = true;
      return true;
    } catch (restoreError) {
      rollbackErrors.push(restoreError);
      return false;
    }
  };
  const pendingSources = [];
  for (const ws of attemptedSources) {
    if (rawWorkspaceSessionIds(ws).includes(cleanSessionId)) continue;
    try {
      await ws.attachSession(cleanSessionId);
      if (!rawWorkspaceSessionIds(ws).includes(cleanSessionId)) {
        throw new Error(`\u539F\u5DE5\u4F5C\u533A\u672A\u6062\u590D\u4F1A\u8BDD\u5173\u8054\uFF1A${ws.id}`);
      }
    } catch (restoreError) {
      const owned = isWorkspaceSessionOwnedError(restoreError);
      if (owned.owned && typeof owned.ownerId === "string" && owned.ownerId.trim().length > 0 && owned.ownerId === targetWorkspace.id && targetAttached && !targetHadSession) {
        pendingSources.push(ws);
        continue;
      }
      rollbackErrors.push(restoreError);
    }
  }
  if (pendingSources.length > 0) {
    if (rollbackErrors.length > 0) {
      rollbackErrors.push(new Error(`\u5B58\u5728\u5176\u5B83\u672A\u6062\u590D\u9519\u8BEF\uFF0C\u4FDD\u7559\u76EE\u6807\u5DE5\u4F5C\u533A\u5173\u8054\u4EE5\u514D\u4E22\u5931\uFF0C\u672A\u80FD\u6062\u590D\u539F\u5DE5\u4F5C\u533A\uFF1A${pendingSources.map((ws) => ws.id).join(", ")}`));
      return;
    }
    const detached = await tryDetachTarget();
    if (!detached) {
      rollbackErrors.push(new Error(`\u76EE\u6807\u5DE5\u4F5C\u533A\u672A\u89E3\u7ED1\uFF0C\u672A\u80FD\u6062\u590D\u539F\u5DE5\u4F5C\u533A\u5173\u8054\uFF1A${pendingSources.map((ws) => ws.id).join(", ")}`));
      return;
    }
    for (const ws of pendingSources) {
      if (rawWorkspaceSessionIds(ws).includes(cleanSessionId)) continue;
      try {
        await ws.attachSession(cleanSessionId);
        if (!rawWorkspaceSessionIds(ws).includes(cleanSessionId)) {
          throw new Error(`\u539F\u5DE5\u4F5C\u533A\u672A\u6062\u590D\u4F1A\u8BDD\u5173\u8054\uFF1A${ws.id}`);
        }
      } catch (restoreError) {
        rollbackErrors.push(restoreError);
      }
    }
    return;
  }
  if (!rollbackErrors.length) {
    await tryDetachTarget();
  }
}
async function moveSessionToWorkspace(ctx, sessionId, targetWorkspaceId) {
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new TypeError("sessionId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
  if (typeof targetWorkspaceId !== "string" || targetWorkspaceId.trim() === "") {
    throw new TypeError("targetWorkspaceId \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
  const cleanSessionId = sessionId.trim();
  const cleanTargetWsId = targetWorkspaceId.trim();
  const registry = ctx.workspaceRegistry;
  if (!registry || typeof registry.list !== "function") {
    throw new Error("\u5DE5\u4F5C\u533A\u6CE8\u518C\u8868\u670D\u52A1\u4E0D\u53EF\u7528");
  }
  const wsPathCache = /* @__PURE__ */ new Map();
  const resolveWsPath = (ws) => {
    if (wsPathCache.has(ws)) return wsPathCache.get(ws);
    const resolved = resolveWorkspaceMainDirectory(registry, ws, (error, envId) => {
      ctx.logger?.warn?.(`archive-manager: \u65E0\u6CD5\u89E3\u6790\u5DE5\u4F5C\u533A "${ws.id}" \u7684\u73AF\u5883\u4E3B\u76EE\u5F55 "${envId}": ${String(error)}`);
    });
    wsPathCache.set(ws, resolved);
    return resolved;
  };
  const workspaceList = registry.list();
  const targetWorkspace = workspaceList.find((w) => w.id === cleanTargetWsId || w.workspaceId === cleanTargetWsId) ?? workspaceList.find((w) => resolveWsPath(w) === cleanTargetWsId);
  if (!targetWorkspace) {
    throw new Error(`\u76EE\u6807\u5DE5\u4F5C\u533A\u4E0D\u5B58\u5728: ${cleanTargetWsId}`);
  }
  const targetPath = resolveWsPath(targetWorkspace);
  if (!targetPath) {
    throw new Error(`\u76EE\u6807\u5DE5\u4F5C\u533A\u8DEF\u5F84\u4E0D\u53EF\u7528: ${cleanTargetWsId}`);
  }
  const liveSession = ctx.sessions?.get?.(cleanSessionId);
  const agent = ctx.agents?.get?.(cleanSessionId);
  const isExecuting = liveSession?.running === true || liveSession?.status === "running" || liveSession?.status === "ongoing" || agent?.busy === true || agent?.status === "running";
  if (isExecuting) {
    throw new Error("\u8BE5\u4F1A\u8BDD\u6B63\u5904\u4E8E\u6267\u884C\u6216\u8FD0\u884C\u72B6\u6001\uFF0C\u8BF7\u7B49\u5F85\u5B8C\u6210\u540E\u518D\u79FB\u52A8\u3002");
  }
  const persistence = ctx.sessionPersistence;
  let header;
  if (typeof registry.readSessionHeader === "function") {
    header = await registry.readSessionHeader(cleanSessionId);
  }
  if (!header && persistence && typeof persistence.stat === "function") {
    header = (await persistence.stat(cleanSessionId))?.header;
  }
  if (!header && persistence && typeof persistence.open === "function") {
    try {
      const readHandle = await persistence.open(cleanSessionId, "read");
      header = readHandle.header;
      await readHandle.close();
    } catch {
    }
  }
  if (!header) {
    throw new Error(`\u65E0\u6CD5\u83B7\u53D6\u4F1A\u8BDD ${cleanSessionId} \u7684\u5143\u6570\u636E\uFF0C\u8BF7\u5237\u65B0\u540E\u91CD\u8BD5\u3002`);
  }
  if (header.origin === "subagent") {
    throw new Error("\u5B50\u4EE3\u7406\uFF08subagent\uFF09\u4F1A\u8BDD\u4E0D\u652F\u6301\u8DE8\u5DE5\u4F5C\u533A\u79FB\u52A8\u3002");
  }
  if (header.origin === "side") {
    throw new Error("\u65C1\u8DEF\uFF08side\uFF09\u4F1A\u8BDD\u4E0D\u652F\u6301\u8DE8\u5DE5\u4F5C\u533A\u79FB\u52A8\u3002");
  }
  const currentNormalizedCwd = normalizePath(header.cwd);
  const targetNormalizedCwd = normalizePath(targetPath);
  const targetNorm = targetNormalizedCwd;
  const sourceWorkspaces = registry.list().filter((ws) => {
    const isOther = ws.id && targetWorkspace.id ? ws.id !== targetWorkspace.id : normalizePath(resolveWsPath(ws)) !== targetNorm;
    return isOther && rawWorkspaceSessionIds(ws).includes(cleanSessionId);
  });
  if (currentNormalizedCwd && targetNormalizedCwd && currentNormalizedCwd === targetNormalizedCwd) {
    const targetHadSession = rawWorkspaceSessionIds(targetWorkspace).includes(cleanSessionId);
    const previousPath = registry.sessionPaths?.get(cleanSessionId);
    const previousInvalidPath = getInvalidSessionState(registry.invalidSessionPaths, cleanSessionId);
    const wasMissing = registry.missingSessionPaths?.has(cleanSessionId);
    const attemptedSources = [];
    let targetAttached = false;
    try {
      await transferWorkspaceOwnership(targetWorkspace, sourceWorkspaces, cleanSessionId, attemptedSources, () => {
        targetAttached = true;
      });
    } catch (error) {
      const rollbackErrors = [];
      await rollbackWorkspaceOwnership(targetWorkspace, attemptedSources, cleanSessionId, targetAttached, targetHadSession, rollbackErrors);
      if (rollbackErrors.length) {
        throw new AggregateError([error, ...rollbackErrors], `\u79FB\u52A8\u5931\u8D25\uFF0C\u4E14\u672A\u80FD\u5B8C\u6574\u6062\u590D\u5DE5\u4F5C\u533A\u5173\u8054\uFF1A${String(error)}`);
      }
      if (previousPath === void 0) registry.sessionPaths?.delete(cleanSessionId);
      else registry.sessionPaths?.set(cleanSessionId, previousPath);
      restoreInvalidSessionState(registry.invalidSessionPaths, cleanSessionId, previousInvalidPath);
      if (!wasMissing) registry.missingSessionPaths?.delete(cleanSessionId);
      else registry.missingSessionPaths?.add(cleanSessionId);
      throw error;
    }
    registry.sessionPaths?.set(cleanSessionId, targetPath);
    await refreshMovedSessionCache(ctx, cleanSessionId, header);
    return {
      ok: true,
      moved: true,
      alreadyCwd: true,
      sessionId: cleanSessionId,
      toWorkspaceId: cleanTargetWsId,
      toWorkspaceTitle: targetWorkspace.title || cleanTargetWsId,
      toWorkspacePath: targetPath
    };
  }
  return withReleasedSession(
    ctx,
    cleanSessionId,
    async () => {
      const requireReleasedSession = () => {
        if (ctx.sessions?.get?.(cleanSessionId) || ctx.agents?.get?.(cleanSessionId)) {
          throw new Error("\u8BE5\u4F1A\u8BDD\u4ECD\u88AB\u5BBF\u4E3B\u6301\u6709\uFF0C\u65E0\u6CD5\u8DE8\u76EE\u5F55\u79FB\u52A8\u3002\u8BF7\u5148\u5173\u95ED\u8BE5\u4F1A\u8BDD\u518D\u91CD\u8BD5\u3002");
        }
      };
      requireReleasedSession();
      if (!persistence || typeof persistence.locate !== "function") {
        throw new Error("\u5F53\u524D\u6301\u4E45\u5316\u540E\u7AEF\u4E0D\u652F\u6301\u7269\u7406\u5B9A\u4F4D\uFF0C\u65E0\u6CD5\u8DE8\u5DE5\u4F5C\u533A\u79FB\u52A8\u4F1A\u8BDD\u3002");
      }
      const sourceLoc = persistence.locate({ id: cleanSessionId, cwd: header.cwd });
      const targetLoc = persistence.locate({ id: cleanSessionId, cwd: targetPath });
      if (!sourceLoc || !targetLoc || !sourceLoc.path || !targetLoc.path) {
        throw new Error("\u6301\u4E45\u5316\u540E\u7AEF\u65E0\u6CD5\u5B9A\u4F4D\u4F1A\u8BDD\u5DE5\u4EF6\u8DEF\u5F84\u3002");
      }
      const sourceLogPath = sourceLoc.path;
      const targetLogPath = targetLoc.path;
      const sourceSessionDir = dirname(sourceLogPath);
      const targetSessionDir = dirname(targetLogPath);
      let targetOccupied = false;
      try {
        await stat(targetLogPath);
        targetOccupied = true;
      } catch {
      }
      if (targetOccupied) {
        throw new Error(`\u76EE\u6807\u5DE5\u4F5C\u533A\u5DF2\u5B58\u5728\u540C\u540D\u4F1A\u8BDD\u5DE5\u4EF6\uFF0C\u62D2\u7EDD\u8986\u76D6: ${targetLogPath}`);
      }
      const persistenceRoot = persistence.root ?? persistence.config?.root;
      const backupRoot = persistenceRoot ? join(dirname(resolve(persistenceRoot)), "dsham-move-backup") : join(dirname(sourceSessionDir), ".dsham-move-backup");
      await mkdir(backupRoot, { recursive: true });
      const safeSessionName = encodeURIComponent(cleanSessionId).replace(/%/g, "~");
      const backupDir = join(backupRoot, `${safeSessionName}-${process.pid}-${Date.now()}`);
      const isZstd = sourceLogPath.endsWith(".zstd");
      const sourceBytes = await readFile(sourceLogPath);
      const newBytes = rewriteSessionArtifactCwd(sourceBytes, targetPath, isZstd);
      if (isZstd) {
        const f0 = zlib.zstdDecompressSync(newBytes);
        const f0Obj = JSON.parse(f0.toString("utf8").split("\n")[0]);
        if (f0Obj.id !== cleanSessionId || f0Obj.cwd !== targetPath) {
          throw new Error("\u8FC1\u79FB\u524D\u6821\u9A8C\u5931\u8D25\uFF1A\u6570\u636E\u6539\u5199\u9A8C\u8BC1\u672A\u901A\u8FC7\u3002");
        }
      }
      requireReleasedSession();
      const targetHadSession = rawWorkspaceSessionIds(targetWorkspace).includes(cleanSessionId);
      const previousPath = registry.sessionPaths?.get(cleanSessionId);
      const previousInvalidPath = getInvalidSessionState(registry.invalidSessionPaths, cleanSessionId);
      const wasMissing = registry.missingSessionPaths?.has(cleanSessionId) ?? false;
      const attemptedSources = [];
      let targetAttached = false;
      let stageFile = null;
      let sourceDirMoved = false;
      try {
        await rename(sourceSessionDir, backupDir);
        sourceDirMoved = true;
        await mkdir(targetSessionDir, { recursive: true });
        stageFile = join(targetSessionDir, `.stage-${process.pid}-${Date.now()}`);
        await writeFile(stageFile, newBytes);
        await rename(stageFile, targetLogPath);
        stageFile = null;
        const readbackBytes = await readFile(targetLogPath);
        if (readbackBytes.length === 0) throw new Error("\u76EE\u6807\u5199\u5165\u5DE5\u4EF6\u4E3A\u7A7A");
        const targetHeader = { ...header, cwd: targetPath };
        registry.sessionPaths?.set(cleanSessionId, targetPath);
        registry.headers?.set(cleanSessionId, targetHeader);
        registry.invalidSessionPaths?.delete(cleanSessionId);
        await transferWorkspaceOwnership(targetWorkspace, sourceWorkspaces, cleanSessionId, attemptedSources, () => {
          targetAttached = true;
        });
        await refreshMovedSessionCache(ctx, cleanSessionId, targetHeader);
      } catch (error) {
        const rollbackErrors = [];
        if (stageFile) await rm(stageFile, { force: true }).catch(() => {
        });
        await rm(targetSessionDir, { recursive: true, force: true }).catch(() => {
        });
        if (sourceDirMoved) {
          try {
            await mkdir(dirname(sourceSessionDir), { recursive: true });
            await rename(backupDir, sourceSessionDir);
          } catch (restoreErr) {
            rollbackErrors.push(restoreErr);
          }
        }
        if (header) {
          registry.headers?.set(cleanSessionId, header);
        }
        if (previousPath === void 0) registry.sessionPaths?.delete(cleanSessionId);
        else registry.sessionPaths?.set(cleanSessionId, previousPath);
        restoreInvalidSessionState(registry.invalidSessionPaths, cleanSessionId, previousInvalidPath);
        if (!wasMissing) registry.missingSessionPaths?.delete(cleanSessionId);
        else registry.missingSessionPaths?.add(cleanSessionId);
        await rollbackWorkspaceOwnership(targetWorkspace, attemptedSources, cleanSessionId, targetAttached, targetHadSession, rollbackErrors);
        if (rollbackErrors.length) {
          throw new AggregateError([error, ...rollbackErrors], `\u7269\u7406\u79FB\u52A8\u5931\u8D25\uFF0C\u4E14\u672A\u80FD\u5B8C\u6574\u6062\u590D\u5DE5\u4EF6\u6216\u5DE5\u4F5C\u533A\u5173\u8054\uFF1A${String(error)}`);
        }
        throw error;
      }
      await rm(backupDir, { recursive: true, force: true }).catch(() => {
      });
      return {
        ok: true,
        moved: true,
        alreadyCwd: false,
        sessionId: cleanSessionId,
        toWorkspaceId: cleanTargetWsId,
        toWorkspaceTitle: targetWorkspace.title || cleanTargetWsId,
        toWorkspacePath: targetPath
      };
    },
    { targetPath }
  );
}
export {
  moveSessionToWorkspace,
  rewriteSessionArtifactCwd
};
