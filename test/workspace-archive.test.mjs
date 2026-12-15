import test from "node:test";
import assert from "node:assert/strict";
import {
	createArchivedWorkspaceStore,
	partitionWorkspaceRowVisibility,
	shouldHideGroupSection,
	collectWorkspaceActiveSessionIds,
	visibleWorkspaceSessionCount,
} from "../src/workspace-archive-client.ts";

test("createArchivedWorkspaceStore 支持加载、乐观归档/恢复、失败回滚及并发刷新保护", async () => {
	let current = [{ workspaceId: "ws-1", archivedAt: 100 }];
	let failNext = false;
	let resolveSlowRefresh;
	const events = [];
	const api = {
		async archivedWorkspaces() {
			if (resolveSlowRefresh) {
				await new Promise((resolve) => { resolveSlowRefresh = resolve; });
			}
			return { archivedWorkspaces: [...current] };
		},
		async archiveWorkspace({ workspaceId }) {
			if (failNext) {
				failNext = false;
				throw new Error("archive boom");
			}
			current = [...current.filter((e) => e.workspaceId !== workspaceId), { workspaceId, archivedAt: 200 }];
			return { archivedWorkspaces: [...current] };
		},
		async unarchiveWorkspace({ workspaceId }) {
			if (failNext) {
				failNext = false;
				throw new Error("unarchive boom");
			}
			current = current.filter((e) => e.workspaceId !== workspaceId);
			return { archivedWorkspaces: [...current] };
		},
	};

	const store = createArchivedWorkspaceStore(api);
	const off = store.subscribe(() => events.push([...store.getSnapshot().ids]));

	await store.refresh();
	assert.equal(store.getSnapshot().ready, true);
	assert.equal(store.isArchived("ws-1"), true);

	// 乐观更新在 resolve 前就生效；失败则回滚
	failNext = true;
	const archivePromise = store.archive("ws-2");
	assert.equal(store.isArchived("ws-2"), true);
	await assert.rejects(archivePromise, /archive boom/);
	assert.equal(store.isArchived("ws-2"), false);

	// 正常归档并验证旧的慢刷新不会覆盖新变更
	resolveSlowRefresh = true;
	let releaseRefresh;
	const slowApi = {
		...api,
		archivedWorkspaces() {
			return new Promise((resolve) => {
				releaseRefresh = () => resolve({ archivedWorkspaces: [{ workspaceId: "ws-1", archivedAt: 100 }] });
			});
		},
	};
	store.bind(slowApi);
	const staleRefresh = store.refresh();
	store.bind(api);
	await store.archive("ws-2");
	assert.equal(store.isArchived("ws-2"), true);
	releaseRefresh();
	await staleRefresh;
	assert.equal(store.isArchived("ws-2"), true, "陈旧 refresh 不得覆盖之后的归档变更");

	await store.unarchive("ws-1");
	assert.equal(store.isArchived("ws-1"), false);
	assert.ok(events.length > 0);
	off();
});

test("partitionWorkspaceRowVisibility 与 shouldHideGroupSection 在 tree/flat 模式下正确区分父子工作区与普通会话", () => {
	const workspaces = [
		{ workspaceId: "ws-parent", sessionIds: ["s1", "s2"] },
		{ workspaceId: "ws-child", sessionIds: ["s3"] },
	];
	const { hiddenWorkspaceIds, hiddenSessionIds } = partitionWorkspaceRowVisibility(workspaces, ["ws-parent"]);
	assert.deepEqual([...hiddenWorkspaceIds], ["ws-parent"]);
	assert.deepEqual([...hiddenSessionIds].sort(), ["s1", "s2"]);

	// 父工作区已归档、但内部包含未归档子工作区时，外层 groupSection 不能隐藏，否则子工作区也会消失
	assert.equal(shouldHideGroupSection("ws-parent", ["ws-parent", "ws-child"], hiddenWorkspaceIds), false);
	// 所有子工作区也已归档（或无子工作区）时，整个 groupSection 可隐藏
	assert.equal(shouldHideGroupSection("ws-parent", ["ws-parent"], hiddenWorkspaceIds), true);
	assert.equal(shouldHideGroupSection("ws-child", ["ws-child"], hiddenWorkspaceIds), false);
});

test("collectWorkspaceActiveSessionIds 与 visibleWorkspaceSessionCount 识别运行中任务并统计可见会话数", () => {
	const workspace = { workspaceId: "ws-a", sessionIds: ["s-run", "s-sub", "s-pending", "s-arch", "s-subagent", "s-blank", "s-ok"] };
	const byId = {
		"s-run": { id: "s-run", running: true },
		"s-sub": { id: "s-sub", running: false, runningSubagentCount: 1 },
		"s-pending": { id: "s-pending", running: false, pendingInteraction: "approval" },
		"s-arch": { id: "s-arch", running: false },
		"s-subagent": { id: "s-subagent", running: false, origin: "subagent" },
		"s-blank": { id: "s-blank", running: false, blank: true },
		"s-ok": { id: "s-ok", running: false },
	};
	const active = collectWorkspaceActiveSessionIds(workspace, byId);
	assert.deepEqual(active.sort(), ["s-pending", "s-run", "s-sub"]);
	assert.equal(visibleWorkspaceSessionCount(workspace, byId, new Set(["s-arch"])), 4);
});

test("collectWorkspaceActiveSessionIds 能通过 statusMap、pendingMap 与 subagentCatalog/parentId 识别宿主真实活动态", () => {
	const workspace = { workspaceId: "ws-b", sessionIds: ["s-parent-cat", "s-parent-pid", "s-status-run", "s-ui-pend", "s-idle", "s-ext-parent"] };
	// 宿主真实 SessionSummary 不携带 runningSubagentCount / pendingInteraction
	const byId = {
		"s-parent-cat": { id: "s-parent-cat", running: false },
		"s-parent-pid": { id: "s-parent-pid", running: false },
		"s-status-run": { id: "s-status-run", running: false },
		"s-ui-pend": { id: "s-ui-pend", running: false },
		"s-idle": { id: "s-idle", running: false },
		"s-ext-parent": { id: "s-ext-parent", running: false },
		// 子代理不在 workspace.sessionIds 中
		"sub-cat-run": { id: "sub-cat-run", parentId: "s-parent-cat", origin: "subagent", running: false },
		"sub-pid-run": { id: "sub-pid-run", parentId: "s-parent-pid", origin: "subagent", running: true },
		"sub-idle": { id: "sub-idle", parentId: "s-idle", origin: "subagent", running: false },
		// fork/rewind 与 side 会话虽有 parentId，但不是 subagent，不应误判为父会话子代理任务
		"fork-of-idle": { id: "fork-of-idle", parentId: "s-idle", origin: "rewind", running: true },
		"side-of-idle": { id: "side-of-idle", parentId: "s-idle", origin: "side", running: true },
	};
	const statusMap = new Map([
		["s-status-run", { running: true }],
		["sub-cat-run", { running: true }],
		["sub-ext", { running: true }],
	]);
	const pendingMap = new Map([
		["s-ui-pend", { kind: "approval" }],
	]);
	const projectionsBySession = {
		"s-parent-cat": { values: { subagentCatalog: [{ id: "sub-cat-run", mode: "local" }] } },
		"s-ext-parent": { values: { subagentCatalog: [{ id: "sub-ext", mode: "external" }] } },
	};
	const active = collectWorkspaceActiveSessionIds(workspace, byId, {
		statusMap,
		pendingMap,
		projectionsBySession,
	});
	assert.deepEqual(
		active.sort(),
		["s-ext-parent", "s-parent-cat", "s-parent-pid", "s-status-run", "s-ui-pend"],
	);
	assert.equal(active.includes("s-idle"), false);
});
