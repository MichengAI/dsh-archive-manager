import type { ArchivedWorkspaceEntry, ArchivedWorkspacesState } from "./workspace-archive-contract.js";

export interface WorkspaceArchiveClientApi {
	archivedWorkspaces(): Promise<ArchivedWorkspacesState>;
	archiveWorkspace(input: { workspaceId: string }): Promise<ArchivedWorkspacesState>;
	unarchiveWorkspace(input: { workspaceId: string }): Promise<ArchivedWorkspacesState>;
}

export interface ArchivedWorkspaceSnapshot {
	ready: boolean;
	ids: ReadonlySet<string>;
	entries: ReadonlyMap<string, number>;
	list: readonly ArchivedWorkspaceEntry[];
}

export interface ArchivedWorkspaceStore {
	bind(api: WorkspaceArchiveClientApi | undefined): void;
	getSnapshot(): ArchivedWorkspaceSnapshot;
	isArchived(workspaceId: string): boolean;
	subscribe(listener: () => void): () => void;
	adopt(entries: readonly ArchivedWorkspaceEntry[]): void;
	refresh(): Promise<ArchivedWorkspaceSnapshot>;
	archive(workspaceId: string): Promise<ArchivedWorkspaceSnapshot>;
	unarchive(workspaceId: string): Promise<ArchivedWorkspaceSnapshot>;
}

function buildSnapshot(ready: boolean, list: readonly ArchivedWorkspaceEntry[]): ArchivedWorkspaceSnapshot {
	const deduped: ArchivedWorkspaceEntry[] = [];
	const entries = new Map<string, number>();
	for (const item of list) {
		if (!item || typeof item.workspaceId !== "string" || item.workspaceId.length === 0) continue;
		if (entries.has(item.workspaceId)) continue;
		const at = typeof item.archivedAt === "number" && Number.isFinite(item.archivedAt) ? item.archivedAt : 0;
		entries.set(item.workspaceId, at);
		deduped.push({ workspaceId: item.workspaceId, archivedAt: at });
	}
	return {
		ready,
		ids: new Set(entries.keys()),
		entries,
		list: deduped,
	};
}

function sameSnapshot(a: ArchivedWorkspaceSnapshot, b: ArchivedWorkspaceSnapshot): boolean {
	if (a.ready !== b.ready || a.list.length !== b.list.length) return false;
	for (let i = 0; i < a.list.length; i += 1) {
		if (a.list[i].workspaceId !== b.list[i].workspaceId || a.list[i].archivedAt !== b.list[i].archivedAt) {
			return false;
		}
	}
	return true;
}

/**
 * 客户端已归档工作区状态仓：支持乐观更新、失败回滚，以及用版本号屏蔽慢速 refresh 的过期响应。
 */
export function createArchivedWorkspaceStore(initialApi?: WorkspaceArchiveClientApi): ArchivedWorkspaceStore {
	let api = initialApi;
	let snapshot = buildSnapshot(false, []);
	let mutationVersion = 0;
	const listeners = new Set<() => void>();

	const publish = (next: ArchivedWorkspaceSnapshot) => {
		if (sameSnapshot(snapshot, next)) return;
		snapshot = next;
		for (const listener of [...listeners]) {
			try { listener(); } catch {}
		}
	};

	const setEntries = (entries: readonly ArchivedWorkspaceEntry[]) => {
		publish(buildSnapshot(true, entries));
	};

	return {
		bind(next) {
			api = next;
		},
		getSnapshot() {
			return snapshot;
		},
		isArchived(workspaceId) {
			return snapshot.ids.has(workspaceId);
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		adopt(entries) {
			mutationVersion += 1;
			setEntries(entries);
		},
		async refresh() {
			if (api === undefined) return snapshot;
			const startVersion = mutationVersion;
			const result = await api.archivedWorkspaces();
			if (mutationVersion === startVersion) {
				setEntries(result.archivedWorkspaces);
			}
			return snapshot;
		},
		async archive(workspaceId) {
			if (api === undefined) throw new Error("archiveWorkspace API 尚未就绪");
			const previous = snapshot;
			mutationVersion += 1;
			const opVersion = mutationVersion;
			if (!snapshot.ids.has(workspaceId)) {
				setEntries([...snapshot.list, { workspaceId, archivedAt: Date.now() }]);
			}
			try {
				const result = await api.archiveWorkspace({ workspaceId });
				if (mutationVersion === opVersion) {
					setEntries(result.archivedWorkspaces);
				}
				return snapshot;
			} catch (error) {
				if (mutationVersion === opVersion) {
					publish(previous);
				}
				throw error;
			}
		},
		async unarchive(workspaceId) {
			if (api === undefined) throw new Error("unarchiveWorkspace API 尚未就绪");
			const previous = snapshot;
			mutationVersion += 1;
			const opVersion = mutationVersion;
			if (snapshot.ids.has(workspaceId)) {
				setEntries(snapshot.list.filter((entry) => entry.workspaceId !== workspaceId));
			}
			try {
				const result = await api.unarchiveWorkspace({ workspaceId });
				if (mutationVersion === opVersion) {
					setEntries(result.archivedWorkspaces);
				}
				return snapshot;
			} catch (error) {
				if (mutationVersion === opVersion) {
					publish(previous);
				}
				throw error;
			}
		},
	};
}

export function partitionWorkspaceRowVisibility(
	workspaces: readonly { workspaceId: string; sessionIds: readonly string[] }[],
	archivedWorkspaceIds: Iterable<string>,
): { hiddenWorkspaceIds: Set<string>; hiddenSessionIds: Set<string> } {
	const hiddenWorkspaceIds = new Set(archivedWorkspaceIds);
	const hiddenSessionIds = new Set<string>();
	for (const workspace of workspaces) {
		if (!hiddenWorkspaceIds.has(workspace.workspaceId)) continue;
		for (const sessionId of workspace.sessionIds) {
			hiddenSessionIds.add(sessionId);
		}
	}
	return { hiddenWorkspaceIds, hiddenSessionIds };
}

/**
 * 在嵌套目录（workspace-tree）模式下，仅当父工作区及其子树内全部子工作区均已归档时才隐藏整块 groupSection，
 * 避免父级归档把内部未归档子目录一并藏掉。
 */
export function shouldHideGroupSection(
	ownWorkspaceId: string,
	subtreeWorkspaceIds: readonly string[],
	hiddenWorkspaceIds: ReadonlySet<string>,
): boolean {
	if (!hiddenWorkspaceIds.has(ownWorkspaceId)) return false;
	return subtreeWorkspaceIds.every((id) => hiddenWorkspaceIds.has(id));
}

export interface SessionActivityCandidate {
	running?: boolean;
	runningSubagentCount?: number;
	pendingInteraction?: unknown;
	origin?: string;
	blank?: boolean;
}

export function collectWorkspaceActiveSessionIds(
	workspace: { sessionIds: readonly string[] } | undefined,
	byId: Readonly<Record<string, SessionActivityCandidate | undefined>>,
	pendingMap?: ReadonlyMap<string, unknown>,
): string[] {
	if (workspace === undefined) return [];
	const active: string[] = [];
	for (const sessionId of workspace.sessionIds) {
		const session = byId[sessionId];
		const busy = Boolean(
			session?.running
			|| (session?.runningSubagentCount ?? 0) > 0
			|| session?.pendingInteraction != null
			|| pendingMap?.has(sessionId),
		);
		if (busy) active.push(sessionId);
	}
	return active;
}

export function visibleWorkspaceSessionCount(
	workspace: { sessionIds: readonly string[] },
	byId: Readonly<Record<string, SessionActivityCandidate | undefined>>,
	archivedSessionIds: ReadonlySet<string> = new Set(),
): number {
	let count = 0;
	for (const sessionId of workspace.sessionIds) {
		if (archivedSessionIds.has(sessionId)) continue;
		const session = byId[sessionId];
		if (session?.origin === "subagent" || session?.origin === "side" || session?.blank === true) continue;
		count += 1;
	}
	return count;
}
