/** 插件拥有的数据契约；宿主版本差异在适配层处理。 */
export type Translate = (key: string, values?: Record<string, unknown>) => string;
export interface Schema<T> { parse(value: unknown): T }
export interface Failure { sessionId: string; message: string }
export interface ConversationMessage {
  source?: { kind?: string };
  content?: string | { type: string; text?: string }[];
}
export interface ConversationEvent {
  type: string;
  seq: number;
  data?: ConversationMessage & { message?: ConversationMessage };
}
export interface TextMessage { seq: number; role: string; text: string }
export interface SearchHit { sessionId: string; seq: number; snippet: string }
export interface SearchResult { items: SearchHit[]; failures: Failure[] }
export interface SearchInput { sessionIds: string[]; query: string }
export interface SearchProgress extends SearchResult { done: number; total: number }
export interface SessionSummary {
  id: string;
  title?: string;
  cwd?: string;
  origin?: string;
  parentId?: string;
  updatedAt?: string | number;
  createdAt?: string | number;
  retainedBy?: { mainView?: number };
  running?: boolean;
  runningSubagentCount?: number;
  pendingInteraction?: unknown;
}
export interface SessionList { byId: Record<string, SessionSummary | undefined> }
export interface Snapshot<T> { getSnapshot(): T }
export interface ArchiveState { archivedSessionIds: string[] }
export interface BatchProgress { total: number; done: number; succeeded: number; skipped: number; failed: number }
export interface BatchResult {
  requested: string[]; succeeded: string[]; skipped: string[];
  failures: Failure[]; remaining: string[]; refreshError: string | null;
}
export interface BatchOptions { onProgress?: (progress: BatchProgress) => void; refresh?: () => void | Promise<unknown> }
export interface OrganizeOptions extends BatchOptions {
  idleDays?: number; pending?: ReadonlyMap<string, unknown>; getPending?: () => ReadonlyMap<string, unknown>;
}
export type OrganizeKind = "archive" | "restore" | "undo" | "delete";
export interface OrganizerServices {
  workspaces: Snapshot<ArchiveState>; sessions: Snapshot<SessionList>;
  archive(id: string): Promise<unknown>; restore(id: string): Promise<ArchiveState | undefined>;
  deleteOne(id: string): Promise<unknown>; getFavorites(): Promise<{ favoriteSessionIds: string[] }>;
  refresh(): void | Promise<unknown>; currentSessionId(list: SessionList): string | undefined;
}

/** 所有外部对象先缩窄，避免 JSON.parse 或网络结果向业务层传播 any。 */
export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("参数必须为对象");
  return value as Record<string, unknown>;
}
export function errorMessage(error: unknown): string {
  return String(error && typeof error === "object" && "message" in error ? error.message ?? error : error);
}
export function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

export interface WorkspaceDirectoryLike {
  path?: unknown;
  defaultEnvironmentId?: unknown;
  record?: { path?: unknown; defaultEnvironmentId?: unknown };
}

export interface WorkspaceDirectoryRegistryLike {
  environments?: {
    mainDirectory?(environmentId: string): unknown;
  };
}

/**
 * 双代兼容解析工作区主目录：
 * 0.4.0+ 工作区实体与记录移除 `path`，优先读取 `environments.mainDirectory(defaultEnvironmentId)`；
 * 旧宿主或环境读取异常时记录诊断并回退至 `workspace.path`（或 `record.path`）。
 */
export function resolveWorkspaceMainDirectory(
  registry: WorkspaceDirectoryRegistryLike | undefined,
  workspace: WorkspaceDirectoryLike | undefined,
  onError?: (error: unknown, environmentId: string) => void,
): string | undefined {
  if (!workspace || typeof workspace !== "object") return undefined;
  const rawEnvId = typeof workspace.defaultEnvironmentId === "string"
    ? workspace.defaultEnvironmentId
    : typeof workspace.record?.defaultEnvironmentId === "string"
      ? workspace.record.defaultEnvironmentId
      : undefined;
  const envId = rawEnvId !== undefined ? rawEnvId.trim() : "";
  if (envId.length > 0 && typeof registry?.environments?.mainDirectory === "function") {
    try {
      const resolved = registry.environments.mainDirectory(envId);
      if (typeof resolved === "string") {
        const trimmed = resolved.trim();
        if (trimmed.length > 0) return trimmed;
      }
    } catch (error) {
      onError?.(error, envId);
    }
  }
  const legacyPath = typeof workspace.path === "string"
    ? workspace.path
    : typeof workspace.record?.path === "string"
      ? workspace.record.path
      : undefined;
  if (legacyPath !== undefined) {
    const trimmed = legacyPath.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}
