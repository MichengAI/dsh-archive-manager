import type { CandidateFacts } from "./archive-policy.js";
import { ArchiveToolError, isAutomationSessionId } from "./archive-policy.js";

/** 只读采集工作区归属、保护状态与可信会话事实；绝不触发修剪、写入、广播或会话激活。 */

export interface WorkspaceOwnershipEntry {
  readonly workspaceId: string;
  readonly title: string;
  readonly sessionIds: readonly string[];
  readonly hidden: boolean;
}

export interface WorkspaceOwnershipIndex {
  readonly workspaces: ReadonlyMap<string, WorkspaceOwnershipEntry>;
  readonly ownersBySession: ReadonlyMap<string, readonly string[]>;
}

export interface ProtectionSnapshot {
  readonly archivedIds: ReadonlySet<string>;
  readonly pinnedIds: ReadonlySet<string>;
  readonly favoriteIds: ReadonlySet<string>;
  readonly hiddenWorkspaceIds: ReadonlySet<string>;
  readonly cooldownIds: ReadonlySet<string>;
}

export interface StoredHeaderLike {
  readonly id: string;
  readonly createdAt?: number | string;
  readonly updatedAt?: number | string;
  readonly origin?: string;
  readonly cwd?: string;
  readonly delegationDepth?: number;
  readonly parentSession?: string;
  readonly formatStatus?: string;
  readonly [key: string]: unknown;
}

export interface FactsHostContext {
  get(name: string): unknown;
}

interface RegistryReadOnlyLike {
  list?(): readonly { readonly id: string; readonly title?: string; readonly sessionIds?: readonly string[] }[];
  readonly archivedSessionIds?: readonly string[];
  readonly pinnedSessionIds?: readonly string[];
  favoriteSessionsReadOnly?(): Promise<{ favoriteSessionIds: string[] }>;
  archivedWorkspacesReadOnly?(): Promise<{ archivedWorkspaces: { workspaceId: string }[] }>;
}

interface ProjectionsLike {
  getProjectionsFromCache?(
    header: StoredHeaderLike,
    keys?: readonly string[] | ReadonlySet<string>,
    options?: { acceptLowerFormatVersion?: boolean },
  ): { asOfSeq?: number; values?: Record<string, unknown> } | undefined;
}

interface ProjectionCacheLike {
  cachedSnapshot?(header: StoredHeaderLike): { asOfSeq?: number; values?: Record<string, unknown> } | undefined;
  checkpointRowsForHeader?(
    header: StoredHeaderLike,
    options?: { acceptLowerFormatVersion?: boolean },
  ): Record<string, { val?: unknown }> | undefined;
}

interface LiveSessionLike {
  readonly id?: string;
  readonly running?: boolean;
  readonly status?: string;
  readonly runningSubagentCount?: number;
  readonly pendingInteraction?: unknown;
  readonly header?: StoredHeaderLike;
  readonly retainedBy?: { readonly mainView?: number };
  deriveMessages?(): readonly { readonly source?: { readonly kind?: unknown } }[];
}

/** 反向索引所有工作区成员关系，保留多归属用于拦截歧义会话。 */
export function buildWorkspaceOwnershipIndex(
  registry: RegistryReadOnlyLike,
  hiddenWorkspaceIds: ReadonlySet<string>,
): WorkspaceOwnershipIndex {
  const workspaces = new Map<string, WorkspaceOwnershipEntry>();
  const ownersBySession = new Map<string, string[]>();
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

/** 查询唯一归属的工作区 ID；无归属、多归属或已隐藏均按失败返回。 */
export function resolveUniqueWorkspaceOwner(
  index: WorkspaceOwnershipIndex,
  sessionId: string,
): { workspaceId?: string; unique: boolean; hidden: boolean } {
  const owners = index.ownersBySession.get(sessionId);
  if (!owners || owners.length !== 1) {
    return { unique: false, hidden: false };
  }
  const workspaceId = owners[0];
  const entry = index.workspaces.get(workspaceId);
  return { workspaceId, unique: true, hidden: entry?.hidden ?? true };
}

/** 只读读取收藏、置顶、已归档会话、已隐藏工作区与冷却集合；任一公共状态失败整次抛错。 */
export async function readProtectionSnapshot(
  registry: RegistryReadOnlyLike,
  getCooldownIds: () => Promise<ReadonlySet<string>>,
): Promise<ProtectionSnapshot> {
  if (
    !Array.isArray(registry.archivedSessionIds) ||
    !Array.isArray(registry.pinnedSessionIds) ||
    typeof registry.favoriteSessionsReadOnly !== "function" ||
    typeof registry.archivedWorkspacesReadOnly !== "function"
  ) {
    throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "宿主保护状态只读接口不可用，已阻止本次操作。");
  }
  let favorites: { favoriteSessionIds: string[] };
  let hiddenWorkspaces: { archivedWorkspaces: { workspaceId: string }[] };
  let cooldownIds: ReadonlySet<string>;
  try {
    [favorites, hiddenWorkspaces, cooldownIds] = await Promise.all([
      registry.favoriteSessionsReadOnly(),
      registry.archivedWorkspacesReadOnly(),
      getCooldownIds(),
    ]);
  } catch (error) {
    if (error instanceof ArchiveToolError) throw error;
    throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "读取收藏、隐藏工作区或冷却状态失败，已阻止本次扫描。");
  }
  if (!Array.isArray(favorites?.favoriteSessionIds) || !Array.isArray(hiddenWorkspaces?.archivedWorkspaces)) {
    throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "保护状态数据损坏，已阻止本次扫描。");
  }
  return {
    archivedIds: new Set(registry.archivedSessionIds.map(String)),
    pinnedIds: new Set(registry.pinnedSessionIds.map(String)),
    favoriteIds: new Set(favorites.favoriteSessionIds.map(String)),
    hiddenWorkspaceIds: new Set(hiddenWorkspaces.archivedWorkspaces.map((entry) => String(entry.workspaceId))),
    cooldownIds,
  };
}

function parseFiniteTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

/**
 * 仅从可信投影缓存读取 `sessionListMetadata`（包含 `lastPromptAt` 与 `blank`），
 * 避免 `dsh-api-session-controller` 在冷会话缺失元数据时静默回退为 `createdAt` 和 `blank=false`。
 */
function readColdListMetadata(
  ctx: FactsHostContext,
  header: StoredHeaderLike,
): { lastPromptAt?: number; blank?: boolean; trusted: boolean } {
  const projections = ctx.get("sessionProjections") as ProjectionsLike | undefined;
  const cache = ctx.get("sessionProjectionCache") as ProjectionCacheLike | undefined;
  try {
    if (typeof projections?.getProjectionsFromCache === "function") {
      const snap = projections.getProjectionsFromCache(header, ["sessionListMetadata"]);
      const meta = snap?.values?.sessionListMetadata as { lastPromptAt?: unknown; blank?: unknown } | undefined;
      if (meta && typeof meta === "object") {
        const lastPromptAt = parseFiniteTimestamp(meta.lastPromptAt);
        const blank = typeof meta.blank === "boolean" ? meta.blank : undefined;
        return { lastPromptAt, blank, trusted: lastPromptAt !== undefined || blank === true };
      }
    }
    if (typeof cache?.cachedSnapshot === "function") {
      const snap = cache.cachedSnapshot(header);
      const meta = snap?.values?.sessionListMetadata as { lastPromptAt?: unknown; blank?: unknown } | undefined;
      if (meta && typeof meta === "object") {
        const lastPromptAt = parseFiniteTimestamp(meta.lastPromptAt);
        const blank = typeof meta.blank === "boolean" ? meta.blank : undefined;
        return { lastPromptAt, blank, trusted: lastPromptAt !== undefined || blank === true };
      }
    }
    if (typeof cache?.checkpointRowsForHeader === "function") {
      const rows = cache.checkpointRowsForHeader(header);
      const meta = rows?.sessionListMetadata?.val as { lastPromptAt?: unknown; blank?: unknown } | undefined;
      if (meta && typeof meta === "object") {
        const lastPromptAt = parseFiniteTimestamp(meta.lastPromptAt);
        const blank = typeof meta.blank === "boolean" ? meta.blank : undefined;
        return { lastPromptAt, blank, trusted: lastPromptAt !== undefined || blank === true };
      }
    }
  } catch {
    return { trusted: false };
  }
  return { trusted: false };
}

function hasAutomationSource(live: LiveSessionLike | undefined): boolean {
  if (!live || typeof live.deriveMessages !== "function") return false;
  try {
    return live.deriveMessages().some((msg) => msg?.source?.kind === "automation");
  } catch {
    return true;
  }
}

/** 组装单条会话的只读判定事实；不打开会话日志，不激活 Agent。 */
export function buildCandidateFacts(
  ctx: FactsHostContext,
  sessionId: string,
  header: StoredHeaderLike | undefined,
  ownership: WorkspaceOwnershipIndex,
  protection: ProtectionSnapshot,
  options: {
    readonly authorizedWorkspaceIds: ReadonlySet<string>;
    readonly callerSessionId?: string;
    readonly isAutomationSession?: (id: string, live: unknown) => boolean;
  },
): CandidateFacts {
  const owner = resolveUniqueWorkspaceOwner(ownership, sessionId);
  const inScope = owner.workspaceId !== undefined && options.authorizedWorkspaceIds.has(owner.workspaceId);
  const sessions = ctx.get("sessions") as { get?(id: string): LiveSessionLike | undefined } | undefined;
  const agents = ctx.get("agents") as { get?(id: string): { busy?: boolean; status?: string; session?: LiveSessionLike } | undefined } | undefined;
  const live = typeof sessions?.get === "function" ? sessions.get(sessionId) : undefined;
  const liveAgent = typeof agents?.get === "function" ? agents.get(sessionId) : undefined;
  const effectiveHeader = live?.header ?? liveAgent?.session?.header ?? header;
  const origin = typeof effectiveHeader?.origin === "string" ? effectiveHeader.origin : undefined;
  const delegationDepth = typeof effectiveHeader?.delegationDepth === "number" ? effectiveHeader.delegationDepth : 0;
  const open = live !== undefined || liveAgent !== undefined;
  const running = Boolean(
    live?.running === true ||
    live?.status === "running" ||
    live?.status === "ongoing" ||
    liveAgent?.busy === true ||
    liveAgent?.status === "running",
  );
  const runningSubagentCount = typeof live?.runningSubagentCount === "number" ? live.runningSubagentCount : 0;
  const pendingInteraction = live?.pendingInteraction != null;
  const isAutomation = Boolean(
    isAutomationSessionId(sessionId) ||
    hasAutomationSource(live) ||
    options.isAutomationSession?.(sessionId, live),
  );
  const migrationRequired = effectiveHeader?.formatStatus === "migration-required";

  let updatedAt: number | undefined;
  let updatedAtTrusted = false;
  let blank = false;
  if (!migrationRequired && effectiveHeader) {
    const meta = readColdListMetadata(ctx, effectiveHeader);
    if (meta.blank === true) blank = true;
    const createdAt = parseFiniteTimestamp(effectiveHeader.createdAt);
    if (meta.trusted && meta.lastPromptAt !== undefined) {
      updatedAt = createdAt !== undefined ? Math.max(createdAt, meta.lastPromptAt) : meta.lastPromptAt;
      updatedAtTrusted = true;
    }
    // 缺少可信 sessionListMetadata 时不再回退 header.updatedAt，避免在 Full access 下误归档近期会话
  }

  return {
    sessionId,
    workspaceId: owner.workspaceId,
    inScope,
    ownershipUnique: owner.unique,
    workspaceHidden: owner.hidden,
    origin,
    isCurrent: options.callerSessionId !== undefined && sessionId === options.callerSessionId,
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
    protectionTrusted: typeof sessions?.get === "function" || typeof agents?.get === "function",
  };
}

/** 构造可信任的生命周期引用，避免仅靠会话 ID 误恢复同名新建会话。 */
export function lifecycleRefForHeader(header: StoredHeaderLike | undefined): string {
  const createdAt = parseFiniteTimestamp(header?.createdAt);
  const origin = typeof header?.origin === "string" ? header.origin : "";
  if (createdAt === undefined) return `unknown`;
  return `${createdAt}:${origin}`;
}
