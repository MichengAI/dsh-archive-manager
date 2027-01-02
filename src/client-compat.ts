import type { ComponentType, ReactNode } from "react";
import type { StoredEntry } from "@deepseek-ai/dsh-client-ui-slots";
import type { ConfigForms } from "@deepseek-ai/dsh-client-ui-settings/client";
import type { ArchiveProps, ClientList, ClientWorkspace, Observable, SearchPage, WorkspaceSnapshot, DeletedWorkspaceDiagnosis, CleanDeletedWorkspacesTarget, CleanDeletedWorkspacesResult, ArchivedWorkspacesState, ReattachableWorkspacesDiagnosis, RestoreWorkspaceHistoryResult } from "./client-types.js";
import type { ArchiveState } from "./contracts.js";
import type { NavigationSource, SessionNavigationSource } from "./archive-experience.js";

/** 跨版本远程结果保持宿主原有的成功/失败判别字段。 */
export type RemoteResult<T> = { ok: true; value: T } | { ok: false; error: { code?: string; message: string } };
export type DiscoveryMethod = "searchArchivedContent" | "searchSessionContent" | "previewArchivedSession" | "diagnoseOrphanSubagents" | "cleanOrphanSubagents" | "diagnoseDeletedWorkspaces" | "cleanDeletedWorkspaces" | "diagnoseReattachableWorkspaces" | "restoreWorkspaceHistory";
export type RegistryCalls = {
  [K in DiscoveryMethod | "favoriteSessions" | "setSessionFavorite" | "diagnoseSessionCaches" | "rebuildSessionCaches"]: NonNullable<ArchiveProps[K]>;
} & {
  archivedWorkspaces(): Promise<ArchivedWorkspacesState>;
  archiveWorkspace(input: { workspaceId: string }): Promise<ArchivedWorkspacesState>;
  unarchiveWorkspace(input: { workspaceId: string }): Promise<ArchivedWorkspacesState>;
};
export type Registry = { [K in keyof RegistryCalls]: (...args: Parameters<RegistryCalls[K]>) => Promise<RemoteResult<Awaited<ReturnType<RegistryCalls[K]>>>> } & {
  unarchiveSession(id: string): Promise<RemoteResult<ArchiveState>>;
  deleteManagedSession(id: string): Promise<RemoteResult<unknown>>;
  deleteArchivedSessions(target: Parameters<ArchiveProps["deleteArchivedSessions"]>[0]): Promise<RemoteResult<Awaited<ReturnType<ArchiveProps["deleteArchivedSessions"]>>>>;
  archivedSessionMetadata(): Promise<RemoteResult<Awaited<ReturnType<ArchiveProps["archivedSessionMetadata"]>>>>;
  diagnoseOrphanSubagents(): Promise<RemoteResult<{ count: number; items: { sessionId: string; parentSessionId: string; createdAt: number; sizeBytes: number }[]; totalSizeBytes: number }>>;
  cleanOrphanSubagents(target?: { sessionIds?: string[] }): Promise<RemoteResult<{ cleanedSessionIds: string[]; skippedSessionIds: string[]; failures: { sessionId: string; message: string }[] }>>;
  diagnoseDeletedWorkspaces(): Promise<RemoteResult<DeletedWorkspaceDiagnosis>>;
  cleanDeletedWorkspaces(target?: CleanDeletedWorkspacesTarget): Promise<RemoteResult<CleanDeletedWorkspacesResult>>;
  diagnoseReattachableWorkspaces(): Promise<RemoteResult<ReattachableWorkspacesDiagnosis>>;
  restoreWorkspaceHistory(input: { cwd: string }): Promise<RemoteResult<RestoreWorkspaceHistoryResult>>;
  archivedWorkspaces(): Promise<RemoteResult<ArchivedWorkspacesState>>;
  archiveWorkspace(input: { workspaceId: string }): Promise<RemoteResult<ArchivedWorkspacesState>>;
  unarchiveWorkspace(input: { workspaceId: string }): Promise<RemoteResult<ArchivedWorkspacesState>>;
  moveSessionToWorkspace(input: { sessionId: string; targetWorkspaceId: string }): Promise<RemoteResult<{ ok: boolean; moved: boolean; toWorkspaceId?: string }>>;
};
export interface Workspaces {
  list: Observable<WorkspaceSnapshot>;
  archiveSession(id: string, options?: { readonly stopActivity?: boolean }): Promise<unknown>;
  archiveAllSessions?(workspaceId: string): Promise<readonly string[]>;
  unarchiveSession?(id: string): Promise<ArchiveState | undefined>;
  startSession(id: string): unknown;
  rename(id: string, title: string): Promise<unknown>;
  delete(id: string): Promise<unknown>;
  insertBefore(id: string, before?: string): Promise<unknown>;
  insertSessionBefore(workspaceId: string, sessionId: string, before?: string): Promise<unknown>;
  create(input: { path: string }): Promise<ClientWorkspace>;
}
export interface SessionBinding { rename(title: string): Promise<RemoteResult<unknown>> }
interface Sessions extends SessionNavigationSource {
  list: Observable<ClientList>;
  search(query: string, signal?: AbortSignal): Promise<RemoteResult<SearchPage>>;
  searchResultLimit: number;
  refresh?(): Promise<unknown>;
  open(id: string): unknown;
  binding(id: string): { session: SessionBinding } | undefined;
  using?(id: string, options: { source: string }, action: (reference: { binding: { session: SessionBinding } }) => Promise<void>): Promise<void>;
  fork(input: { sessionId: string; increaseTitle: boolean }): Promise<string>;
}
interface UiWorkspace extends NavigationSource { startSession(id?: string): unknown; clearMain?(): void; forkSession?(id: string): Promise<unknown> }
export interface ContextMenuEntry {
  id: string;
  label: string;
  icon?: { key: string };
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  afterContent?: boolean;
  run: () => void;
}
export interface ContextMenusService {
  register(definition: {
    id: string;
    target: "workspace";
    order?: number;
    observe?: (target?: { workspaceId: string; path?: string; displayTitle?: string }) => unknown[];
    resolve: (value: { workspaceId: string; path?: string; displayTitle?: string }) => ContextMenuEntry[];
  }): () => void;
  register(definition: {
    id: string;
    target: "session";
    order?: number;
    observe?: (target?: { sessionId: string; displayTitle?: string }) => unknown[];
    resolve: (value: { sessionId: string; displayTitle?: string }) => ContextMenuEntry[];
  }): () => void;
  register(definition: {
    id: string;
    target: string;
    order?: number;
    observe?: (target?: Record<string, unknown>) => unknown[];
    resolve: (value: Record<string, unknown>) => ContextMenuEntry[];
  }): () => void;
}
interface Services {
  "remote": { $mount(contribution: { package: string; descriptors: readonly unknown[] }): Promise<() => void | Promise<void>> };
  "remote.workspaceRegistry": Registry;
  "uiWorkspace": UiWorkspace;
  "layout": { selectPanel(panel: null): void; beginNavigation?(): void };
  "contextMenus": ContextMenusService;
  "configForms": ConfigForms;
}
/** 仅描述实际消费的客户端能力，隔离旧宿主缺失的公开声明。 */
export interface ClientContext {
  effect(effect: () => () => void, label: string): () => void;
  on(event: "slots/changed", listener: (key: string) => void): () => void;
  sessions: Sessions;
  workspaces: Workspaces;
  locale: { register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void; bind(namespace: string): ArchiveProps["t"] };
  get<K extends keyof Services>(name: K): Services[K] | undefined;
  inject?(dependencies: ["uiWorkspace"], effect: (ready: { uiWorkspace?: UiWorkspace }) => () => void): unknown;
  inject?(dependencies: ["configForms"], effect: (ready: { configForms?: ConfigForms }) => (() => void) | void): unknown;
  slots: {
    inject(target: string, effect: () => (() => void) | void): () => void;
    entries(source: string): readonly StoredEntry[];
    subscribe(name: string, listener: () => void): () => void;
    register<P = unknown>(options: { name: string; priority?: number; store?: unknown; inject?: () => unknown; locale: string; children?: Record<string, { kind: string; scope: string }>; id?: string; key?: string; order?: number; label?: () => string; icon?: string }, component: ComponentType<P> | ((props?: unknown) => ReactNode)): () => void;
  };
}
