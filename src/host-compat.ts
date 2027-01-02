import type { Context } from "@deepseek-ai/cordis";
import type { Session, SessionHeader, SessionEvent } from "@deepseek-ai/dsh-session";
import type { WorkspaceRegistry, WorkspaceRecord, WorkspaceDomainState } from "@deepseek-ai/dsh-workspace";
import type { CheckpointRecord } from "@deepseek-ai/dsh-session-projection-cache";
import type { KvTable } from "@deepseek-ai/dsh-storage-domain";
import type { TypertContribution } from "@deepseek-ai/dsh-typert-registry";

/** 旧宿主使用普通字符串 ID；只在经现有 schema 校验的兼容边界消除新版本品牌。 */
export type Header = Omit<SessionHeader, "id"> & { id: string; header?: Header };
export type WorkspaceRow = Omit<WorkspaceRecord, "sessionIds"> & {
  sessionIds: string[];
  path?: string;
  defaultEnvironmentId?: string;
};
export type WorkspaceState = Omit<WorkspaceDomainState, "workspaceIds" | "archivedSessionIds" | "pinnedSessionIds"> & { workspaceIds: string[]; archivedSessionIds: string[]; pinnedSessionIds: string[] };
export interface StoredSource { meta: Header; events: SessionEvent[]; inheritedEventCount?: number }
export interface PersistenceCompat {
  name: string; root?: string; config?: { root?: string }; generationFormat?: unknown;
  locate(header: Header): { kind: string; path: string } | undefined;
  list(): Promise<{ header: Header }[]>;
  stat(id: string): Promise<{ header: Header } | undefined>;
  findLog?(id: string): Promise<unknown>;
  open(id: string, mode: "read"): Promise<{ header: Header; inheritedEventCount: number; read(offset: number): Promise<{ events: SessionEvent[] }>; close(): Promise<void> }>;
  /**
   * 0.2.2-rc.1/rc.5 的持久化后端没有 `prepare`；0.2.3-alpha.4 起（含 0.3.x）的
   * JSONL 后端有 `prepare(id, signal)`，但它是迁移写入接口，返回 `{ commit }`，
   * 不是会话准备接口。这里刻意不声明它：删除流程只依赖 `api-session/removed`，
   * 绝不调用 `prepare` 去伪造冷会话生命周期（#142）。
   */
  readZstdPrefix?(bytes: Buffer): Promise<{ meta: Header; tornTruncateTo?: number }>;
  capabilities?(): { delete?: boolean };
  reserveDeletion?(id: string): Promise<{ delete(): Promise<void>; release(): Promise<void> }>;
  acquireLease(id: string, owner: undefined, directory: string): Promise<{ release(): Promise<void> }>;
}
export interface SessionsCompat {
  get(id: string): Session | undefined;
  list(): Session[];
  flush(session: Session): Promise<void>;
  liveEntryFor(session: Session): unknown;
  detachEntered(entry: unknown): void;
  enter(session: Session): () => void;
  announce(session: Session): void;
}
export interface CacheSnapshot { asOfSeq: number; values: object }
export interface CacheCompat {
  cachedSnapshot?(meta: Header): CacheSnapshot | undefined;
  coldSnapshot?(meta: Header, inheritedEventCount: number, events: SessionEvent[]): CacheSnapshot;
  checkpointRowsForHeader?(header: Header, options?: { acceptLowerFormatVersion?: boolean }): Record<string, { ver?: number; seq?: number; val?: unknown }> | undefined;
  /** 0.3.0+ 的冷写入口：宿主只消费 id / header / inheritedEventCount / readonlyView()。 */
  write?(session: { id: string; header: Header; inheritedEventCount: number; readonlyView(): ReadonlySessionDataCompat }): Promise<void>;
  requireTable(): Pick<KvTable<string, CheckpointRecord>, "delete">;
}
export interface SessionProjectionsCompat {
  getProjectionsFromCache?(
    header: Header,
    keys?: readonly string[] | ReadonlySet<string>,
    options?: { acceptLowerFormatVersion?: boolean },
  ): CacheSnapshot | undefined;
}
export interface ReadonlySessionDataCompat {
  header: Header;
  inheritedEventCount: number;
  persistedEventCount?: number;
  /** 宿主 `cache.write()` 无条件读取状态切面；缺失即装配不完整。 */
  getStates(keys?: readonly string[]): unknown;
}
export interface SessionDataCompat {
  open?(id: string, options: { mode: "read" }): Promise<ReadonlySessionDataCompat>;
}
interface HostServices {
  sessions: SessionsCompat;
  sessionPersistence: PersistenceCompat;
  sessionProjectionCache: CacheCompat;
  sessionProjections: SessionProjectionsCompat | undefined;
  sessionData: SessionDataCompat | undefined;
  spillStore: { root?: string };
  typert: { register(value: TypertContribution): unknown };
}
export interface HostContext extends Omit<Context, "get" | "sessionPersistence" | "emit"> {
  get<K extends keyof HostServices>(name: K): HostServices[K];
  sessionPersistence: PersistenceCompat;
  emit(event: "api-session/removed", sessionId: string): void;
}
/** 已有插件使用的上游内部扩展点；集中声明并由宿主版本矩阵保护。 */
// 插件单条删除 RPC 已改名为 deleteManagedSession，避免覆盖宿主 workspaceRegistry.deleteSession（返回 readonly SessionId[]）。
export interface WorkspaceCompat extends Omit<WorkspaceRegistry, "archiveSession" | "unarchiveSession" | "environments"> {
  readonly canDeleteSessions?: boolean;
  ctx: HostContext;
  host: { sessionPath?(id: string): string | undefined; candidateMatches?(id: string, path: string): boolean };
  headers: Map<string, Header>; sessionPaths?: Map<string, string>; missingSessionPaths?: Set<string>; invalidSessionPaths?: Set<string> | Map<string, string>;
  entities: Map<string, { record: WorkspaceRow; attachSession(id: string): Promise<unknown> }>;
  environments?: { mainDirectory?(environmentId: string): string };
  requireTable(): KvTable<string, WorkspaceRow>;
  requireState(): WorkspaceState;
  setState(state: WorkspaceState): Promise<void>;
  enqueueOperation<T>(operation: () => Promise<T>): Promise<T>;
  readSessionHeader(id: string): Promise<Header>;
  sessionKnown(id: string): Promise<boolean>;
  indexHeader?(header: Header): Promise<void>;
  indexHeaders(items: Header[]): Promise<void>;
  listStoredHeaders(): Promise<Header[]>;
}
export type WorkspaceConstructor = { new(ctx: Context): WorkspaceCompat };
