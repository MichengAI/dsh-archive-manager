import { ArchiveToolError, isAutomationSessionId } from "./archive-policy.js";
function buildWorkspaceOwnershipIndex(registry, hiddenWorkspaceIds) {
  const workspaces = /* @__PURE__ */ new Map();
  const ownersBySession = /* @__PURE__ */ new Map();
  const list = typeof registry.list === "function" ? registry.list() : [];
  for (const ws of list) {
    const id = String(ws.id);
    const title = typeof ws.title === "string" && ws.title.trim().length > 0 ? ws.title : id;
    const sessionIds = Array.isArray(ws.sessionIds) ? ws.sessionIds.map(String) : [];
    const hidden = hiddenWorkspaceIds.has(id);
    workspaces.set(id, { workspaceId: id, title, sessionIds, hidden });
    for (const sid of sessionIds) {
      const owners = ownersBySession.get(sid);
      if (owners) {
        if (!owners.includes(id)) owners.push(id);
      } else {
        ownersBySession.set(sid, [id]);
      }
    }
  }
  return { workspaces, ownersBySession };
}
function resolveUniqueWorkspaceOwner(index, sessionId) {
  const owners = index.ownersBySession.get(sessionId);
  if (!owners || owners.length !== 1) {
    return { unique: false, hidden: false };
  }
  const workspaceId = owners[0];
  const entry = index.workspaces.get(workspaceId);
  return { workspaceId, unique: true, hidden: entry?.hidden ?? true };
}
async function readProtectionSnapshot(registry, getCooldownIds) {
  if (!Array.isArray(registry.archivedSessionIds) || !Array.isArray(registry.pinnedSessionIds) || typeof registry.favoriteSessionsReadOnly !== "function" || typeof registry.archivedWorkspacesReadOnly !== "function") {
    throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "\u5BBF\u4E3B\u4FDD\u62A4\u72B6\u6001\u53EA\u8BFB\u63A5\u53E3\u4E0D\u53EF\u7528\uFF0C\u5DF2\u963B\u6B62\u672C\u6B21\u64CD\u4F5C\u3002");
  }
  let favorites;
  let hiddenWorkspaces;
  let cooldownIds;
  try {
    [favorites, hiddenWorkspaces, cooldownIds] = await Promise.all([
      registry.favoriteSessionsReadOnly(),
      registry.archivedWorkspacesReadOnly(),
      getCooldownIds()
    ]);
  } catch (error) {
    if (error instanceof ArchiveToolError) throw error;
    throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "\u8BFB\u53D6\u6536\u85CF\u3001\u9690\u85CF\u5DE5\u4F5C\u533A\u6216\u51B7\u5374\u72B6\u6001\u5931\u8D25\uFF0C\u5DF2\u963B\u6B62\u672C\u6B21\u626B\u63CF\u3002");
  }
  if (!Array.isArray(favorites?.favoriteSessionIds) || !Array.isArray(hiddenWorkspaces?.archivedWorkspaces)) {
    throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "\u4FDD\u62A4\u72B6\u6001\u6570\u636E\u635F\u574F\uFF0C\u5DF2\u963B\u6B62\u672C\u6B21\u626B\u63CF\u3002");
  }
  return {
    archivedIds: new Set(registry.archivedSessionIds.map(String)),
    pinnedIds: new Set(registry.pinnedSessionIds.map(String)),
    favoriteIds: new Set(favorites.favoriteSessionIds.map(String)),
    hiddenWorkspaceIds: new Set(hiddenWorkspaces.archivedWorkspaces.map((entry) => String(entry.workspaceId))),
    cooldownIds
  };
}
function parseFiniteTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return void 0;
}
function readColdListMetadata(ctx, header) {
  const projections = ctx.get("sessionProjections");
  const cache = ctx.get("sessionProjectionCache");
  try {
    if (typeof projections?.getProjectionsFromCache === "function") {
      const snap = projections.getProjectionsFromCache(header, ["sessionListMetadata"]);
      const meta = snap?.values?.sessionListMetadata;
      if (meta && typeof meta === "object") {
        const lastPromptAt = parseFiniteTimestamp(meta.lastPromptAt);
        const blank = typeof meta.blank === "boolean" ? meta.blank : void 0;
        return { lastPromptAt, blank, trusted: lastPromptAt !== void 0 || blank === true };
      }
    }
    if (typeof cache?.cachedSnapshot === "function") {
      const snap = cache.cachedSnapshot(header);
      const meta = snap?.values?.sessionListMetadata;
      if (meta && typeof meta === "object") {
        const lastPromptAt = parseFiniteTimestamp(meta.lastPromptAt);
        const blank = typeof meta.blank === "boolean" ? meta.blank : void 0;
        return { lastPromptAt, blank, trusted: lastPromptAt !== void 0 || blank === true };
      }
    }
    if (typeof cache?.checkpointRowsForHeader === "function") {
      const rows = cache.checkpointRowsForHeader(header);
      const meta = rows?.sessionListMetadata?.val;
      if (meta && typeof meta === "object") {
        const lastPromptAt = parseFiniteTimestamp(meta.lastPromptAt);
        const blank = typeof meta.blank === "boolean" ? meta.blank : void 0;
        return { lastPromptAt, blank, trusted: lastPromptAt !== void 0 || blank === true };
      }
    }
  } catch {
    return { trusted: false };
  }
  return { trusted: false };
}
function hasAutomationSource(live) {
  if (!live || typeof live.deriveMessages !== "function") return false;
  try {
    return live.deriveMessages().some((msg) => msg?.source?.kind === "automation");
  } catch {
    return true;
  }
}
function buildCandidateFacts(ctx, sessionId, header, ownership, protection, options) {
  const owner = resolveUniqueWorkspaceOwner(ownership, sessionId);
  const inScope = owner.workspaceId !== void 0 && options.authorizedWorkspaceIds.has(owner.workspaceId);
  const sessions = ctx.get("sessions");
  const agents = ctx.get("agents");
  const live = typeof sessions?.get === "function" ? sessions.get(sessionId) : void 0;
  const liveAgent = typeof agents?.get === "function" ? agents.get(sessionId) : void 0;
  const effectiveHeader = live?.header ?? liveAgent?.session?.header ?? header;
  const origin = typeof effectiveHeader?.origin === "string" ? effectiveHeader.origin : void 0;
  const delegationDepth = typeof effectiveHeader?.delegationDepth === "number" ? effectiveHeader.delegationDepth : 0;
  const open = live !== void 0 || liveAgent !== void 0;
  const running = Boolean(
    live?.running === true || live?.status === "running" || live?.status === "ongoing" || liveAgent?.busy === true || liveAgent?.status === "running"
  );
  const runningSubagentCount = typeof live?.runningSubagentCount === "number" ? live.runningSubagentCount : 0;
  const pendingInteraction = live?.pendingInteraction != null;
  const isAutomation = Boolean(
    isAutomationSessionId(sessionId) || hasAutomationSource(live) || options.isAutomationSession?.(sessionId, live)
  );
  const migrationRequired = effectiveHeader?.formatStatus === "migration-required";
  let updatedAt;
  let updatedAtTrusted = false;
  let blank = false;
  if (!migrationRequired && effectiveHeader) {
    const meta = readColdListMetadata(ctx, effectiveHeader);
    if (meta.blank === true) blank = true;
    const createdAt = parseFiniteTimestamp(effectiveHeader.createdAt);
    if (meta.trusted && meta.lastPromptAt !== void 0) {
      updatedAt = createdAt !== void 0 ? Math.max(createdAt, meta.lastPromptAt) : meta.lastPromptAt;
      updatedAtTrusted = true;
    }
  }
  return {
    sessionId,
    workspaceId: owner.workspaceId,
    inScope,
    ownershipUnique: owner.unique,
    workspaceHidden: owner.hidden,
    origin,
    isCurrent: options.callerSessionId !== void 0 && sessionId === options.callerSessionId,
    isAutomation,
    delegationDepth,
    blank,
    archived: protection.archivedIds.has(sessionId),
    favorite: protection.favoriteIds.has(sessionId),
    pinned: protection.pinnedIds.has(sessionId),
    open,
    running,
    runningSubagentCount,
    pendingInteraction,
    cooldown: protection.cooldownIds.has(sessionId),
    updatedAt,
    updatedAtTrusted,
    // 若宿主的 live 会话与 Agent 注册表均缺失，则无法证明目标未运行或未打开，保守标为不可信
    protectionTrusted: typeof sessions?.get === "function" || typeof agents?.get === "function"
  };
}
function lifecycleRefForHeader(header) {
  const createdAt = parseFiniteTimestamp(header?.createdAt);
  const origin = typeof header?.origin === "string" ? header.origin : "";
  if (createdAt === void 0) return `unknown`;
  return `${createdAt}:${origin}`;
}
export {
  buildCandidateFacts,
  buildWorkspaceOwnershipIndex,
  lifecycleRefForHeader,
  readProtectionSnapshot,
  resolveUniqueWorkspaceOwner
};
