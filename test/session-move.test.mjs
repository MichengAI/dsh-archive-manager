import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import zlib from "node:zlib";
import { moveSessionToWorkspace } from "../src/session-move.js";

const CHECKSUM_OPTS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };

function createZstdLog(header, events = []) {
	const f0 = zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + "\n", "utf8"), CHECKSUM_OPTS);
	const eventFrames = events.map((e) =>
		zlib.zstdCompressSync(Buffer.from(JSON.stringify(e) + "\n", "utf8"), CHECKSUM_OPTS)
	);
	return Buffer.concat([f0, ...eventFrames]);
}

test("会话跨工作区移动：入参非法与特殊会话类型前置准入校验", async () => {
	await assert.rejects(
		() => moveSessionToWorkspace({}, "", "ws-2"),
		/sessionId/
	);
	await assert.rejects(
		() => moveSessionToWorkspace({}, "s1", ""),
		/targetWorkspaceId/
	);

	// 子代理禁止跨工作区移动
	const mockSubagentRegistry = {
		list: () => [{ id: "ws-2", path: "D:\\ws-2", sessionIds: [] }],
		readSessionHeader: async () => ({ id: "s-sub", origin: "subagent", cwd: "D:\\ws-1" }),
	};
	const subCtx = {
		workspaceRegistry: mockSubagentRegistry,
		sessions: { get: () => undefined },
	};
	await assert.rejects(
		() => moveSessionToWorkspace(subCtx, "s-sub", "ws-2"),
		/子代理.*不支持跨工作区移动/
	);

	// 旁路（side）会话禁止跨工作区移动
	const mockSideRegistry = {
		list: () => [{ id: "ws-2", path: "D:\\ws-2", sessionIds: [] }],
		readSessionHeader: async () => ({ id: "s-side", origin: "side", cwd: "D:\\ws-1" }),
	};
	const sideCtx = {
		workspaceRegistry: mockSideRegistry,
		sessions: { get: () => undefined },
	};
	await assert.rejects(
		() => moveSessionToWorkspace(sideCtx, "s-side", "ws-2"),
		/旁路.*不支持跨工作区移动/
	);

	// 活跃会话拒绝移动（避免写损坏与破坏运行时执行环境）
	const mockLiveRegistry = {
		list: () => [{ id: "ws-2", path: "D:\\ws-2", sessionIds: [] }],
		readSessionHeader: async () => ({ id: "s-live", cwd: "D:\\ws-1" }),
	};
	const liveCtx = {
		workspaceRegistry: mockLiveRegistry,
		sessions: { get: (id) => (id === "s-live" ? { id: "s-live", running: true } : undefined) },
	};
	await assert.rejects(
		() => moveSessionToWorkspace(liveCtx, "s-live", "ws-2"),
		/正处于执行或运行状态/
	);
});

test("会话跨工作区移动：目标路径与当前 cwd 相同时直接归并，不重写物理文件", async () => {
	let detached = [];
	let attached = [];
	const ws1 = {
		id: "ws-1",
		title: "项目1",
		path: "D:\\shared-path",
		sessionIds: ["s-same"],
		async detachSession(id) { detached.push(id); },
	};
	const ws2 = {
		id: "ws-2",
		title: "项目2",
		path: "D:\\shared-path",
		sessionIds: [],
		async attachSession(id) { attached.push(id); this.sessionIds.push(id); },
	};
	const mockRegistry = {
		list: () => [ws1, ws2],
		readSessionHeader: async () => ({ id: "s-same", cwd: "D:\\shared-path" }),
		sessionPaths: new Map([["s-same", "D:\\shared-path"]]),
		headers: new Map(),
	};
	let coldSnapshotId = null;
	const mockCache = {
		coldSnapshot: async (id) => { coldSnapshotId = id; },
	};
	const lifecycle = [];
	const session = { running: false };
	const agent = { busy: false, scope: { dispose: () => lifecycle.push("dispose") } };
	const agents = new Map([["s-same", agent]]);
	const liveEntry = { detach: () => lifecycle.push("detach") };
	const ctx = {
		workspaceRegistry: mockRegistry,
		sessionProjectionCache: mockCache,
		sessions: {
			get: () => session,
			flush: () => lifecycle.push("flush"),
			store: new Map([["s-same", liveEntry]]),
		},
		agents: { get: id => agents.get(id), store: agents },
		sessionPersistence: {
			open: async () => ({ async close() {} }),
		},
	};

	const res = await moveSessionToWorkspace(ctx, "s-same", "ws-2");
	assert.deepEqual(lifecycle, []);
	assert.equal(agents.get("s-same"), agent);
	assert.equal(res.ok, true);
	assert.equal(res.moved, true);
	assert.equal(res.alreadyCwd, true);
	assert.equal(res.toWorkspaceId, "ws-2");
	assert.deepEqual(detached, ["s-same"]);
	assert.deepEqual(attached, ["s-same"]);
	assert.equal(coldSnapshotId, "s-same");
});

function sameCwdMoveFixture() {
	const sessionId = "s-same";
	const cwd = join(tmpdir(), "dsham-same-cwd");
	const workspaces = [];
	const registry = {
		list: () => workspaces,
		readSessionHeader: async () => ({ id: sessionId, cwd }),
		sessionPaths: new Map([[sessionId, cwd]]),
		invalidSessionPaths: new Map(),
		missingSessionPaths: new Set(),
	};
	const workspace = (id, sessionIds) => {
		const ws = {
			id,
			path: cwd,
			record: { sessionIds },
			get sessionIds() { return this.record.sessionIds; },
			async attachSession(id) {
				if (!this.sessionIds.includes(id)) this.record.sessionIds = [id, ...this.sessionIds];
			},
			async detachSession(id) {
				this.record.sessionIds = this.sessionIds.filter((x) => x !== id);
			},
		};
		workspaces.push(ws);
		return ws;
	};
	const move = () => moveSessionToWorkspace({ workspaceRegistry: registry }, sessionId, "target");
	return { sessionId, cwd, registry, workspace, move };
}

for (const priorPath of ["indexed", "unindexed"]) {
	test(`同目录移动：目标接收失败不移除来源（${priorPath}）`, async () => {
		const { sessionId, cwd, registry, workspace, move } = sameCwdMoveFixture();
		const source = workspace("source", ["first", sessionId, "last"]);
		const target = workspace("target", []);
		const failure = new Error("目标写入失败");
		if (priorPath === "unindexed") {
			registry.sessionPaths.delete(sessionId);
			registry.invalidSessionPaths.set(sessionId, "原索引状态");
			registry.missingSessionPaths.add(sessionId);
		}
		// 宿主会先更新路径索引，再提交目标工作区的成员记录。
		target.attachSession = async () => {
			registry.sessionPaths.set(sessionId, join(cwd, "changed-by-host"));
			registry.invalidSessionPaths.set(sessionId, "宿主新标记的无效状态");
			registry.missingSessionPaths.add(sessionId);
			throw failure;
		};

		await assert.rejects(move, (error) => error === failure);
		assert.deepEqual(source.sessionIds, ["first", sessionId, "last"]);
		assert.deepEqual(target.sessionIds, []);
		assert.equal(registry.sessionPaths.get(sessionId), priorPath === "indexed" ? cwd : undefined);
		assert.equal(registry.invalidSessionPaths.get(sessionId), priorPath === "indexed" ? undefined : "原索引状态");
		assert.equal(registry.missingSessionPaths.has(sessionId), priorPath === "unindexed");
	});
}

test("同目录移动：目标没有保留成员时不移除来源", async () => {
	const { sessionId, workspace, move } = sameCwdMoveFixture();
	const source = workspace("source", [sessionId]);
	const target = workspace("target", []);
	target.attachSession = async () => {};

	await assert.rejects(move, /目标工作区未保留会话/);
	assert.deepEqual(source.sessionIds, [sessionId]);
});

for (const priorTarget of [false, true]) {
	test(`同目录移动：移除来源失败时恢复成员关系（目标原有成员=${priorTarget}）`, async () => {
		const { sessionId, workspace, move } = sameCwdMoveFixture();
		const source = workspace("source", [sessionId]);
		const blocked = workspace("blocked-source", [sessionId]);
		const target = workspace("target", priorTarget ? [sessionId] : []);
		const failure = new Error("来源写入失败");
		blocked.detachSession = async () => { throw failure; };

		await assert.rejects(move, (error) => error === failure);
		assert.deepEqual(source.sessionIds, [sessionId]);
		assert.deepEqual(blocked.sessionIds, [sessionId]);
		assert.deepEqual(target.sessionIds, priorTarget ? [sessionId] : []);
	});
}

test("同目录移动：来源恢复也失败时保留已确认的目标关联", async () => {
	const { sessionId, workspace, move } = sameCwdMoveFixture();
	const source = workspace("source", [sessionId]);
	const blocked = workspace("blocked-source", [sessionId]);
	const target = workspace("target", []);
	const failure = new Error("来源写入失败");
	const restoreFailure = new Error("恢复写入失败");
	blocked.detachSession = async () => { throw failure; };
	source.attachSession = async () => { throw restoreFailure; };

	await assert.rejects(move, (error) => {
		assert.ok(error instanceof AggregateError);
		assert.deepEqual(error.errors, [failure, restoreFailure]);
		return true;
	});
	assert.deepEqual(source.sessionIds, []);
	assert.deepEqual(blocked.sessionIds, [sessionId]);
	assert.deepEqual(target.sessionIds, [sessionId]);
});

test("会话跨工作区物理迁移：影子改写、回读自检、原子切换与冷缓存自愈", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-move-test-"));
	try {
		const sourceProject = join(tempDir, "proj-a");
		const targetProject = join(tempDir, "proj-b");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });
		await mkdir(sessionsRoot, { recursive: true });

		const sessionId = "session-move-1";
		// 创建源会话工件
		const sourceSessionDir = join(sessionsRoot, "--proj-a--", sessionId);
		await mkdir(sourceSessionDir, { recursive: true });
		const sourceLog = join(sourceSessionDir, "session.v2.jsonl.zstd");

		const header = { type: "session", id: sessionId, cwd: sourceProject, version: 2 };
		const events = [
			{ type: "user/message", seq: 0, text: "你好" },
			{ type: "assistant/message", seq: 1, text: "世界" },
		];
		await writeFile(sourceLog, createZstdLog(header, events));

		const wsA = {
			id: "ws-a",
			title: "项目A",
			path: sourceProject,
			sessionIds: [sessionId],
			async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		};
		const wsB = {
			id: "ws-b",
			title: "项目B",
			path: targetProject,
			sessionIds: [],
			async attachSession(id) { this.sessionIds.push(id); },
		};

		const mockRegistry = {
			list: () => [wsA, wsB],
			readSessionHeader: async (id) => (id === sessionId ? header : undefined),
			sessionPaths: new Map([[sessionId, sourceProject]]),
			headers: new Map([[sessionId, header]]),
			invalidSessionPaths: new Map(),
		};

		let coldSnapshotId = null;
		const mockCache = {
			coldSnapshot: async (id) => { coldSnapshotId = id; },
		};

		const mockPersistence = {
			name: "session-persistence-jsonl",
			root: sessionsRoot,
			async open(id, access) {
				if (access === "write") return { async close() {} };
				return {
					header,
					inheritedEventCount: 0,
					async read() { return { events }; },
					async close() {},
				};
			},
			locate(h) {
				const projKey = h.cwd === targetProject ? "--proj-b--" : "--proj-a--";
				return { kind: "jsonl", path: join(sessionsRoot, projKey, sessionId, "session.v2.jsonl.zstd") };
			},
		};

		const ctx = {
			workspaceRegistry: mockRegistry,
			sessionProjectionCache: mockCache,
			sessionPersistence: mockPersistence,
			sessions: { get: () => undefined },
		};

		const targetLog = join(sessionsRoot, "--proj-b--", sessionId, "session.v2.jsonl.zstd");
		const sourceBytes = await readFile(sourceLog);
		const liveSession = { running: false, header: { ...header } };
		const liveAgent = { busy: false };
		const locate = mockPersistence.locate;
		for (const retained of ["session", "agent", "reopened during header lookup", "reopened during file preflight"]) {
			let reopened = false;
			ctx.sessions.get = () => retained === "session" || reopened ? liveSession : undefined;
			ctx.agents = { get: () => retained === "agent" ? liveAgent : undefined };
			mockRegistry.readSessionHeader = async () => {
				reopened = retained === "reopened during header lookup";
				return header;
			};
			mockPersistence.locate = (h) => {
				if (retained === "reopened during file preflight") reopened = true;
				return locate(h);
			};
			await assert.rejects(() => moveSessionToWorkspace(ctx, sessionId, "ws-b"), /关闭该会话/, retained);
			assert.deepEqual(await readFile(sourceLog), sourceBytes);
			await assert.rejects(() => stat(targetLog), { code: "ENOENT" });
			if (retained !== "reopened during file preflight") {
				await assert.rejects(() => stat(join(tempDir, "dsham-move-backup")), { code: "ENOENT" });
			}
			assert.deepEqual(wsA.sessionIds, [sessionId]);
			assert.deepEqual(wsB.sessionIds, []);
			assert.equal(mockRegistry.headers.get(sessionId), header);
			assert.equal(mockRegistry.sessionPaths.get(sessionId), sourceProject);
			assert.equal(coldSnapshotId, null);
		}
		ctx.sessions.get = () => undefined;
		ctx.agents.get = () => undefined;
		mockRegistry.readSessionHeader = async () => header;

		const result = await moveSessionToWorkspace(ctx, sessionId, "ws-b");
		assert.equal(result.ok, true);
		assert.equal(result.moved, true);
		assert.equal(result.toWorkspaceId, "ws-b");
		assert.equal(wsA.sessionIds.includes(sessionId), false);
		assert.equal(wsB.sessionIds.includes(sessionId), true);
		assert.equal(coldSnapshotId, sessionId);

		// 检查物理文件：源会话目录应已移除
		let sourceExists = true;
		try { await stat(sourceLog); } catch { sourceExists = false; }
		assert.equal(sourceExists, false, "源日志应该已经移出");

		// 目标会话文件应已生成并拥有改写后的 Header
		const targetContent = await readFile(targetLog);
		// 解压第一帧
		const f0 = zlib.zstdDecompressSync(targetContent);
		const f0Json = JSON.parse(f0.toString("utf8").split("\n")[0]);
		assert.equal(f0Json.id, sessionId);
		assert.equal(f0Json.cwd, targetProject, "Header cwd 必须更新为目标路径");
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("会话跨工作区物理迁移：目标冲突拒绝且中途失败自动原子回滚", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-move-conflict-"));
	try {
		const sourceProject = join(tempDir, "proj-a");
		const targetProject = join(tempDir, "proj-b");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });
		await mkdir(sessionsRoot, { recursive: true });

		const sessionId = "session-conflict-1";
		const sourceSessionDir = join(sessionsRoot, "--proj-a--", sessionId);
		await mkdir(sourceSessionDir, { recursive: true });
		const sourceLog = join(sourceSessionDir, "session.v2.jsonl.zstd");
		const header = { type: "session", id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header, []));

		// 预先在目标位置放置一个同名冲突文件
		const targetSessionDir = join(sessionsRoot, "--proj-b--", sessionId);
		await mkdir(targetSessionDir, { recursive: true });
		const targetLog = join(targetSessionDir, "session.v2.jsonl.zstd");
		await writeFile(targetLog, "conflict");

		const wsA = { id: "ws-a", path: sourceProject, sessionIds: [sessionId], async detachSession() {} };
		const wsB = { id: "ws-b", path: targetProject, sessionIds: [], async attachSession() {} };

		const ctx = {
			workspaceRegistry: {
				list: () => [wsA, wsB],
				readSessionHeader: async () => header,
			},
			sessionPersistence: {
				name: "session-persistence-jsonl",
				root: sessionsRoot,
				async open() { return { async close() {} }; },
				locate(h) {
					const projKey = h.cwd === targetProject ? "--proj-b--" : "--proj-a--";
					return { kind: "jsonl", path: join(sessionsRoot, projKey, sessionId, "session.v2.jsonl.zstd") };
				},
			},
			sessions: { get: () => undefined },
		};

		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-b"),
			/目标工作区已存在同名会话工件/
		);

		// 原文件应完好无损
		const stillSource = await readFile(sourceLog);
		assert.ok(stillSource.length > 0);
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("moveSessionToWorkspace moves IM session containing colons and special characters on Windows filesystem", async () => {
	const tempDir = join(tmpdir(), `dsham-test-im-${Date.now()}`);
	const sessionsRoot = join(tempDir, "sessions");
	const sourceProject = join(tempDir, "workspace-a");
	const targetProject = join(tempDir, "workspace-b");

	const imSessionId = "im:weixin_34a2f05efca4:dm:1792039378725:o9cq802KqrxiODVTN9zoEjur3Ayw@im.wechat";
	const encodedFolder = encodeURIComponent(imSessionId).replace(/%/g, "~");
	const sourceLog = join(sessionsRoot, "--proj-a--", encodedFolder, "session.v2.jsonl.zstd");
	const targetLog = join(sessionsRoot, "--proj-b--", encodedFolder, "session.v2.jsonl.zstd");

	await mkdir(dirname(sourceLog), { recursive: true });
	const line0 = JSON.stringify({ type: "session", version: 2, id: imSessionId, createdAt: Date.now(), cwd: sourceProject });
	const line1 = JSON.stringify({ type: "user_message", text: "hello from wechat" });
	const rawPayload = Buffer.from(`${line0}\n${line1}\n`, "utf8");
	const compressed = zlib.zstdCompressSync(rawPayload);
	await writeFile(sourceLog, compressed);

	try {
		const wsA = {
			id: "ws-a",
			title: "Workspace A",
			path: sourceProject,
			record: { path: sourceProject, sessionIds: [imSessionId] },
			async detachSession(id) { wsA.record.sessionIds = wsA.record.sessionIds.filter(x => x !== id); },
			async attachSession(id) { wsA.record.sessionIds.push(id); },
		};
		const wsB = {
			id: "ws-b",
			title: "Workspace B",
			path: targetProject,
			record: { path: targetProject, sessionIds: [] },
			async detachSession(id) { wsB.record.sessionIds = wsB.record.sessionIds.filter(x => x !== id); },
			async attachSession(id) { wsB.record.sessionIds.push(id); },
		};

		const ctx = {
			workspaceRegistry: {
				workspaces: [wsA, wsB],
				list() { return this.workspaces; },
				sessionPaths: new Map([[imSessionId, sourceProject]]),
				headers: new Map([[imSessionId, { id: imSessionId, cwd: sourceProject }]]),
				invalidSessionPaths: new Set(),
				async readSessionHeader(id) { return this.headers.get(id); },
			},
			sessionPersistence: {
				root: sessionsRoot,
				async stat(id) { return { header: { id, cwd: sourceProject } }; },
				locate(h) {
					const projKey = h.cwd === targetProject ? "--proj-b--" : "--proj-a--";
					return { kind: "jsonl", path: join(sessionsRoot, projKey, encodedFolder, "session.v2.jsonl.zstd") };
				},
			},
			sessions: { get: () => undefined },
		};

		const res = await moveSessionToWorkspace(ctx, imSessionId, "ws-b");
		assert.strictEqual(res.ok, true);
		assert.strictEqual(res.moved, true);
		assert.strictEqual(res.toWorkspaceId, "ws-b");

		// Target log should exist and have cwd rewritten to targetProject
		const targetBytes = await readFile(targetLog);
		const targetDecomp = zlib.zstdDecompressSync(targetBytes);
		const f0 = JSON.parse(targetDecomp.toString("utf8").split("\n")[0]);
		assert.strictEqual(f0.id, imSessionId);
		assert.strictEqual(f0.cwd, targetProject);

		// Source log should be moved away
		await assert.rejects(() => readFile(sourceLog));

		// Workspaces updated
		assert.deepStrictEqual(wsA.record.sessionIds, []);
		assert.deepStrictEqual(wsB.record.sessionIds, [imSessionId]);
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("会话跨工作区物理迁移：目标挂接崩溃或未保留会话时安全回滚工件与关联", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-move-attach-fail-"));
	try {
		const sourceProject = join(tempDir, "proj-a");
		const targetProject = join(tempDir, "proj-b");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });
		await mkdir(sessionsRoot, { recursive: true });

		const sessionId = "session-rollback-1";
		const sourceSessionDir = join(sessionsRoot, "--proj-a--", sessionId);
		await mkdir(sourceSessionDir, { recursive: true });
		const sourceLog = join(sourceSessionDir, "session.v2.jsonl.zstd");
		const targetLog = join(sessionsRoot, "--proj-b--", sessionId, "session.v2.jsonl.zstd");
		const header = { type: "session", id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header, []));

		const wsA = {
			id: "ws-a",
			path: sourceProject,
			record: { sessionIds: [sessionId] },
			get sessionIds() { return this.record.sessionIds; },
			async detachSession(id) { this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id); },
			async attachSession(id) { if (!this.record.sessionIds.includes(id)) this.record.sessionIds.push(id); },
		};
		const wsB = {
			id: "ws-b",
			path: targetProject,
			record: { sessionIds: [] },
			get sessionIds() { return this.record.sessionIds; },
			async attachSession() { throw new Error("目标挂接崩溃"); },
			async detachSession(id) { this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id); },
		};

		const ctx = {
			workspaceRegistry: {
				list: () => [wsA, wsB],
				readSessionHeader: async () => header,
				sessionPaths: new Map([[sessionId, sourceProject]]),
				headers: new Map([[sessionId, header]]),
				invalidSessionPaths: new Map(),
				missingSessionPaths: new Set(),
			},
			sessionPersistence: {
				root: sessionsRoot,
				async stat(id) { return { header: { id, cwd: sourceProject } }; },
				locate(h) {
					const projKey = h.cwd === targetProject ? "--proj-b--" : "--proj-a--";
					return { kind: "jsonl", path: join(sessionsRoot, projKey, sessionId, "session.v2.jsonl.zstd") };
				},
			},
			sessions: { get: () => undefined },
		};

		// 1. 目标 attach 抛错场景
		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-b"),
			/目标挂接崩溃/
		);
		// 原工件已恢复，目标工件不存在
		const sourceAfterCrash = await readFile(sourceLog);
		assert.ok(sourceAfterCrash.length > 0);
		await assert.rejects(() => readFile(targetLog));
		assert.deepEqual(wsA.sessionIds, [sessionId]);
		assert.deepEqual(wsB.sessionIds, []);
		assert.equal(ctx.workspaceRegistry.sessionPaths.get(sessionId), sourceProject);

		// 2. 目标 attach 成功但未保留会话记录场景
		wsB.attachSession = async () => {}; // 不往 wsB.record.sessionIds 写
		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-b"),
			/目标工作区未保留会话关联/
		);
		const sourceAfterNoRetain = await readFile(sourceLog);
		assert.ok(sourceAfterNoRetain.length > 0);
		await assert.rejects(() => readFile(targetLog));
		assert.deepEqual(wsA.sessionIds, [sessionId]);
		assert.deepEqual(wsB.sessionIds, []);
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("会话跨工作区物理迁移：来源解绑后恢复失败抛出 AggregateError 且原工件仍安全恢复", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-move-detach-fail-"));
	try {
		const sourceProject = join(tempDir, "proj-a");
		const targetProject = join(tempDir, "proj-b");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });
		await mkdir(sessionsRoot, { recursive: true });

		const sessionId = "session-rollback-2";
		const sourceSessionDir = join(sessionsRoot, "--proj-a--", sessionId);
		await mkdir(sourceSessionDir, { recursive: true });
		const sourceLog = join(sourceSessionDir, "session.v2.jsonl.zstd");
		const targetLog = join(sessionsRoot, "--proj-b--", sessionId, "session.v2.jsonl.zstd");
		const header = { type: "session", id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header, []));

		const detachFailure = new Error("来源解绑失败");
		const restoreFailure = new Error("来源重挂失败");

		const wsA = {
			id: "ws-a",
			path: sourceProject,
			record: { sessionIds: [sessionId] },
			get sessionIds() { return this.record.sessionIds; },
			async detachSession(id) {
				this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id);
				throw detachFailure;
			},
			async attachSession() { throw restoreFailure; },
		};
		const wsB = {
			id: "ws-b",
			path: targetProject,
			record: { sessionIds: [] },
			get sessionIds() { return this.record.sessionIds; },
			async attachSession(id) { this.record.sessionIds.push(id); },
			async detachSession(id) { this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id); },
		};

		const ctx = {
			workspaceRegistry: {
				list: () => [wsA, wsB],
				readSessionHeader: async () => header,
				sessionPaths: new Map([[sessionId, sourceProject]]),
				headers: new Map([[sessionId, header]]),
				invalidSessionPaths: new Map(),
				missingSessionPaths: new Set(),
			},
			sessionPersistence: {
				root: sessionsRoot,
				async stat(id) { return { header: { id, cwd: sourceProject } }; },
				locate(h) {
					const projKey = h.cwd === targetProject ? "--proj-b--" : "--proj-a--";
					return { kind: "jsonl", path: join(sessionsRoot, projKey, sessionId, "session.v2.jsonl.zstd") };
				},
			},
			sessions: { get: () => undefined },
		};

		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-b"),
			(error) => {
				assert.ok(error instanceof AggregateError, "必须抛出 AggregateError 而非吞错");
				assert.ok(error.errors.includes(detachFailure));
				assert.ok(error.errors.includes(restoreFailure));
				return true;
			}
		);
		// 原工件在备份中被完整还原，目标工件已被清理
		const sourceAfterAgg = await readFile(sourceLog);
		assert.ok(sourceAfterAgg.length > 0);
		await assert.rejects(() => readFile(targetLog));
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("会话跨工作区物理迁移：目标挂接失败且来源重挂受阻时原工作区依然保留会话（守护 attach 优先顺序）", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-move-attach-order-"));
	try {
		const sourceProject = join(tempDir, "proj-a");
		const targetProject = join(tempDir, "proj-b");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });
		await mkdir(sessionsRoot, { recursive: true });

		const sessionId = "session-order-probe";
		const sourceSessionDir = join(sessionsRoot, "--proj-a--", sessionId);
		await mkdir(sourceSessionDir, { recursive: true });
		const sourceLog = join(sourceSessionDir, "session.v2.jsonl.zstd");
		const targetLog = join(sessionsRoot, "--proj-b--", sessionId, "session.v2.jsonl.zstd");
		const header = { type: "session", id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header, []));

		const wsA = {
			id: "ws-a",
			path: sourceProject,
			record: { sessionIds: [sessionId] },
			get sessionIds() { return this.record.sessionIds; },
			async detachSession(id) {
				this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id);
			},
			async attachSession() {
				throw new Error("灾难重挂失败");
			},
		};
		const wsB = {
			id: "ws-b",
			path: targetProject,
			record: { sessionIds: [] },
			get sessionIds() { return this.record.sessionIds; },
			async attachSession() {
				throw new Error("目标挂接崩溃");
			},
			async detachSession(id) {
				this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id);
			},
		};

		const ctx = {
			workspaceRegistry: {
				list: () => [wsA, wsB],
				readSessionHeader: async () => header,
				sessionPaths: new Map([[sessionId, sourceProject]]),
				headers: new Map([[sessionId, header]]),
				invalidSessionPaths: new Map(),
				missingSessionPaths: new Set(),
			},
			sessionPersistence: {
				root: sessionsRoot,
				async stat(id) { return { header: { id, cwd: sourceProject } }; },
				locate(h) {
					const projKey = h.cwd === targetProject ? "--proj-b--" : "--proj-a--";
					return { kind: "jsonl", path: join(sessionsRoot, projKey, sessionId, "session.v2.jsonl.zstd") };
				},
			},
			sessions: { get: () => undefined },
		};

		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-b"),
			/目标挂接崩溃/
		);
		// 守护「先 attach 目标后 detach 来源」：目标挂接崩溃时，来源尚未解绑，来源依然安全保留会话
		assert.deepEqual(wsA.sessionIds, [sessionId]);
		assert.deepEqual(wsB.sessionIds, []);
		const sourceAfter = await readFile(sourceLog);
		assert.ok(sourceAfter.length > 0);
		await assert.rejects(() => readFile(targetLog));
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("moveSessionToWorkspace 在 0.3.0+ 无 coldSnapshot 时经 sessionData.open + cache.write 刷新官方投影缓存", async () => {
	const attached = [];
	const detached = [];
	const ws1 = {
		id: "ws-1",
		path: "D:\\shared-path",
		sessionIds: ["s-v3"],
		async detachSession(id) { detached.push(id); this.sessionIds = this.sessionIds.filter(x => x !== id); },
	};
	const ws2 = {
		id: "ws-2",
		path: "D:\\shared-path",
		sessionIds: [],
		async attachSession(id) { attached.push(id); this.sessionIds.push(id); },
	};
	const header = { id: "s-v3", cwd: "D:\\shared-path", version: 4, createdAt: 42, isSeeded: false };
	const openCalls = [];
	const writeCalls = [];
	const fakeData = { header, inheritedEventCount: 0, readEvents: async () => [] };
	const ctx = {
		workspaceRegistry: {
			list: () => [ws1, ws2],
			readSessionHeader: async () => header,
			sessionPaths: new Map([["s-v3", "D:\\shared-path"]]),
			headers: new Map([["s-v3", header]]),
		},
		sessionData: {
			async open(id, options) {
				openCalls.push([id, options]);
				return fakeData;
			},
		},
		sessionProjectionCache: {
			async write(sessionLike) {
				writeCalls.push(sessionLike);
				assert.equal(sessionLike.id, "s-v3");
				assert.equal(sessionLike.header, header);
				assert.equal(sessionLike.inheritedEventCount, 0);
				assert.equal(sessionLike.readonlyView(), fakeData);
			},
		},
		sessions: { get: () => undefined },
		sessionPersistence: {
			open: async () => ({ async close() {} }),
		},
	};

	const res = await moveSessionToWorkspace(ctx, "s-v3", "ws-2");
	assert.equal(res.ok, true);
	assert.equal(res.moved, true);
	assert.deepEqual(detached, ["s-v3"]);
	assert.deepEqual(attached, ["s-v3"]);
	assert.deepEqual(openCalls, [["s-v3", { mode: "read" }]]);
	assert.equal(writeCalls.length, 1);
});

test("moveSessionToWorkspace 在 0.4.0+ 无 ws.path 时读取 environments.mainDirectory 并处理 WORKSPACE_SESSION_OWNED", async () => {
	const order = [];
	const ws1 = {
		id: "ws-1",
		defaultEnvironmentId: "env-1",
		sessionIds: ["s-v4"],
		async detachSession(id) {
			order.push(["detach", "ws-1", id]);
			this.sessionIds = this.sessionIds.filter((x) => x !== id);
		},
	};
	const ws2 = {
		id: "ws-2",
		defaultEnvironmentId: "env-2",
		sessionIds: [],
		async attachSession(id) {
			order.push(["attach", "ws-2", id]);
			if (ws1.sessionIds.includes(id)) {
				const err = new Error(`cannot attach session '${id}': workspace 'ws-1' already accounts it`);
				err.name = "WorkspaceSessionOwnedError";
				err.code = "WORKSPACE_SESSION_OWNED";
				err.ownerId = "ws-1";
				throw err;
			}
			this.sessionIds.push(id);
		},
	};
	const header = { id: "s-v4", cwd: "D:\\shared-v4", version: 4, createdAt: 42, isSeeded: false };
	const ctx = {
		workspaceRegistry: {
			list: () => [ws1, ws2],
			environments: {
				mainDirectory: (envId) => (envId === "env-1" || envId === "env-2" ? " D:\\shared-v4 " : ""),
			},
			readSessionHeader: async () => header,
			headers: new Map([["s-v4", header]]),
		},
		sessions: { get: () => undefined },
		sessionPersistence: { open: async () => ({ async close() {} }) },
	};

	const res = await moveSessionToWorkspace(ctx, "s-v4", "ws-2");
	assert.equal(res.ok, true);
	assert.equal(res.moved, true);
	assert.equal(res.toWorkspacePath, "D:\\shared-v4");
	assert.deepEqual(ws1.sessionIds, []);
	assert.deepEqual(ws2.sessionIds, ["s-v4"]);
	assert.deepEqual(order, [
		["attach", "ws-2", "s-v4"],
		["detach", "ws-1", "s-v4"],
		["attach", "ws-2", "s-v4"],
	]);

	// 若 WORKSPACE_SESSION_OWNED 指向无关工作区，不得擅自解绑来源工作区
	const ws3 = {
		id: "ws-3",
		defaultEnvironmentId: "env-3",
		sessionIds: ["s-other"],
		async detachSession() {
			throw new Error("should not detach ws-3");
		},
	};
	const ws4 = {
		id: "ws-4",
		defaultEnvironmentId: "env-4",
		sessionIds: [],
		async attachSession(id) {
			const err = new Error(`cannot attach session '${id}': workspace 'ws-unrelated' already accounts it`);
			err.name = "WorkspaceSessionOwnedError";
			err.code = "WORKSPACE_SESSION_OWNED";
			err.ownerId = "ws-unrelated";
			throw err;
		},
	};
	const otherHeader = { id: "s-other", cwd: "D:\\shared-v4", version: 4, createdAt: 42, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [ws3, ws4],
				environments: { mainDirectory: () => "D:\\shared-v4" },
				readSessionHeader: async () => otherHeader,
				headers: new Map([["s-other", otherHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-other", "ws-4"),
		/ws-unrelated/
	);
	assert.deepEqual(ws3.sessionIds, ["s-other"]);

	// 若解绑来源后重试目标仍失败，必须回滚重挂来源工作区
	const ws5 = {
		id: "ws-5",
		defaultEnvironmentId: "env-5",
		sessionIds: ["s-rb"],
		async detachSession(id) {
			this.sessionIds = this.sessionIds.filter((x) => x !== id);
		},
		async attachSession(id) {
			if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
		},
	};
	let ws6Calls = 0;
	const ws6 = {
		id: "ws-6",
		defaultEnvironmentId: "env-6",
		sessionIds: [],
		async attachSession(id) {
			ws6Calls += 1;
			if (ws6Calls === 1) {
				const err = new Error(`cannot attach session '${id}': workspace 'ws-5' already accounts it`);
				err.name = "WorkspaceSessionOwnedError";
				err.code = "WORKSPACE_SESSION_OWNED";
				err.ownerId = "ws-5";
				throw err;
			}
			throw new Error("模拟重试目标 attach 失败");
		},
	};
	const rbHeader = { id: "s-rb", cwd: "D:\\shared-v4", version: 4, createdAt: 42, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [ws5, ws6],
				environments: { mainDirectory: () => "D:\\shared-v4" },
				readSessionHeader: async () => rbHeader,
				headers: new Map([["s-rb", rbHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-rb", "ws-6"),
		/模拟重试目标 attach 失败/
	);
	assert.deepEqual(ws5.sessionIds, ["s-rb"]);
	assert.deepEqual(ws6.sessionIds, []);

	// 若 environments.mainDirectory 抛错且无旧 path 字段，必须报错拒绝并记录诊断日志
	const warnings = [];
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [{ id: "ws-bad", defaultEnvironmentId: "env-bad", sessionIds: [] }],
				environments: { mainDirectory: () => { throw new Error("missing env"); } },
				readSessionHeader: async () => rbHeader,
			},
			sessions: { get: () => undefined },
			logger: { warn: (msg) => warnings.push(msg) },
		}, "s-rb", "ws-bad"),
		/路径不可用|path/i
	);
	assert.ok(warnings.some((m) => m.includes("env-bad")));

	// 若 WORKSPACE_SESSION_OWNED 缺失 ownerId，必须 fail-closed 拒绝且不得解绑来源工作区
	const wsNoOwnerSrc = {
		id: "ws-no-owner-src",
		defaultEnvironmentId: "env-no-owner-src",
		sessionIds: ["s-no-owner"],
		async detachSession() {
			throw new Error("should not detach ws-no-owner-src");
		},
	};
	const wsNoOwnerDst = {
		id: "ws-no-owner-dst",
		defaultEnvironmentId: "env-no-owner-dst",
		sessionIds: [],
		async attachSession() {
			const err = new Error("owned without ownerId");
			err.name = "WorkspaceSessionOwnedError";
			err.code = "WORKSPACE_SESSION_OWNED";
			throw err;
		},
	};
	const noOwnerHeader = { id: "s-no-owner", cwd: "D:\\shared-v4", version: 4, createdAt: 42, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [wsNoOwnerSrc, wsNoOwnerDst],
				environments: { mainDirectory: () => "D:\\shared-v4" },
				readSessionHeader: async () => noOwnerHeader,
				headers: new Map([["s-no-owner", noOwnerHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-no-owner", "ws-no-owner-dst"),
		/owned without ownerId/
	);
	assert.deepEqual(wsNoOwnerSrc.sessionIds, ["s-no-owner"]);

	// 按 ID 移动时，排在目标之前的无关坏环境工作区不应被反复解析与重复告警
	const badEnvWarnings = [];
	const wsBadBefore = {
		id: "ws-bad-before",
		defaultEnvironmentId: "env-bad-before",
		sessionIds: [],
		async detachSession() {},
	};
	const wsOkDst = {
		id: "ws-ok-dst",
		defaultEnvironmentId: "env-ok-dst",
		sessionIds: [],
		async attachSession(id) { this.sessionIds.push(id); },
	};
	const cacheHeader = { id: "s-cache", cwd: "D:\\shared-v4", version: 4, createdAt: 42, isSeeded: false };
	const moveRes = await moveSessionToWorkspace({
		workspaceRegistry: {
			list: () => [wsBadBefore, wsOkDst],
			environments: {
				mainDirectory: (envId) => {
					if (envId === "env-bad-before") throw new Error("bad env");
					return "D:\\shared-v4";
				},
			},
			readSessionHeader: async () => cacheHeader,
			headers: new Map([["s-cache", cacheHeader]]),
		},
		sessions: { get: () => undefined },
		sessionPersistence: { open: async () => ({ async close() {} }) },
		logger: { warn: (msg) => badEnvWarnings.push(msg) },
	}, "s-cache", "ws-ok-dst");
	assert.equal(moveRes.ok, true);
	assert.equal(badEnvWarnings.length, 0);
});

test("0.4.0+ 单一归属回滚：目标挂接后解绑其他来源失败时先解绑目标再恢复来源", async () => {
	// 场景 1：同目录（alreadyCwd）分支
	const orderSame = [];
	const makeOwnedError = (sessionId, ownerId) => {
		const err = new Error(`cannot attach session '${sessionId}': workspace '${ownerId}' already accounts it`);
		err.name = "WorkspaceSessionOwnedError";
		err.code = "WORKSPACE_SESSION_OWNED";
		err.ownerId = ownerId;
		return err;
	};
	const wsDstSame = {
		id: "ws-dst-same",
		defaultEnvironmentId: "env-dst",
		sessionIds: [],
		async attachSession(id) {
			orderSame.push(["attach", this.id, id]);
			this.sessionIds.push(id);
		},
		async detachSession(id) {
			orderSame.push(["detach", this.id, id]);
			this.sessionIds = this.sessionIds.filter((x) => x !== id);
		},
	};
	const wsSrc1Same = {
		id: "ws-src-1",
		defaultEnvironmentId: "env-1",
		sessionIds: ["s-same-rb"],
		async detachSession(id) {
			orderSame.push(["detach", this.id, id]);
			this.sessionIds = this.sessionIds.filter((x) => x !== id);
		},
		async attachSession(id) {
			orderSame.push(["attach", this.id, id]);
			if (wsDstSame.sessionIds.includes(id)) throw makeOwnedError(id, wsDstSame.id);
			if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
		},
	};
	const wsSrc2Same = {
		id: "ws-src-2",
		defaultEnvironmentId: "env-2",
		sessionIds: ["s-same-rb"],
		async detachSession(id) {
			orderSame.push(["detach", this.id, id]);
			throw new Error("模拟第二个来源解绑失败");
		},
		async attachSession(id) {
			orderSame.push(["attach", this.id, id]);
			if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
		},
	};
	const sameHeader = { id: "s-same-rb", cwd: "D:\\shared-rb", version: 4, createdAt: 1, isSeeded: false };
	let sameCaught;
	try {
		await moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [wsSrc1Same, wsSrc2Same, wsDstSame],
				environments: { mainDirectory: () => "D:\\shared-rb" },
				readSessionHeader: async () => sameHeader,
				headers: new Map([["s-same-rb", sameHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-same-rb", "ws-dst-same");
	} catch (error) {
		sameCaught = error;
	}
	assert.ok(sameCaught instanceof Error && !(sameCaught instanceof AggregateError), `预期原样抛出解绑错误，实际为: ${sameCaught}`);
	assert.match(sameCaught.message, /模拟第二个来源解绑失败/);
	assert.deepEqual(wsDstSame.sessionIds, []);
	assert.deepEqual(wsSrc1Same.sessionIds, ["s-same-rb"]);
	assert.deepEqual(wsSrc2Same.sessionIds, ["s-same-rb"]);
	assert.ok(
		orderSame.findIndex(([op, id]) => op === "detach" && id === "ws-dst-same") <
		orderSame.findLastIndex(([op, id]) => op === "attach" && id === "ws-src-1"),
		"应先解绑目标工作区，再成功重挂来源工作区",
	);

	// 场景 2：跨目录物理移动分支（同时校验索引恢复与 detach(dst) < attach(src1) 顺序）
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-rb-order-"));
	try {
		const srcCwd = join(tempDir, "src");
		const dstCwd = join(tempDir, "dst");
		const sessionId = "s-cross-rb";
		const srcLogPath = join(tempDir, "store", "src-proj", sessionId, "session.jsonl");
		const dstLogPath = join(tempDir, "store", "dst-proj", sessionId, "session.jsonl");
		await mkdir(dirname(srcLogPath), { recursive: true });
		await mkdir(srcCwd, { recursive: true });
		await mkdir(dstCwd, { recursive: true });
		const crossHeader = { id: sessionId, cwd: srcCwd, version: 4, createdAt: 1, isSeeded: false };
		const origBytes = Buffer.from(JSON.stringify(crossHeader) + "\n" + JSON.stringify({ type: "message", text: "hi" }) + "\n", "utf8");
		await writeFile(srcLogPath, origBytes);
		const orderCross = [];
		const sessionPathsCross = new Map([[sessionId, srcCwd]]);

		const wsDstCross = {
			id: "ws-dst-cross",
			defaultEnvironmentId: "env-dst-cross",
			sessionIds: [],
			async attachSession(id) {
				orderCross.push(["attach", this.id, id]);
				this.sessionIds.push(id);
			},
			async detachSession(id) {
				orderCross.push(["detach", this.id, id]);
				this.sessionIds = this.sessionIds.filter((x) => x !== id);
			},
		};
		const wsSrc1Cross = {
			id: "ws-src-1-cross",
			defaultEnvironmentId: "env-1-cross",
			sessionIds: [sessionId],
			async detachSession(id) {
				orderCross.push(["detach", this.id, id]);
				this.sessionIds = this.sessionIds.filter((x) => x !== id);
			},
			async attachSession(id) {
				orderCross.push(["attach", this.id, id]);
				if (wsDstCross.sessionIds.includes(id)) throw makeOwnedError(id, wsDstCross.id);
				if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
			},
		};
		const wsSrc2Cross = {
			id: "ws-src-2-cross",
			defaultEnvironmentId: "env-2-cross",
			sessionIds: [sessionId],
			async detachSession() { throw new Error("跨目录第二个来源解绑失败"); },
			async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
		};
		const envMap = {
			"env-dst-cross": dstCwd,
			"env-1-cross": srcCwd,
			"env-2-cross": srcCwd,
		};
		let crossCaught;
		try {
			await moveSessionToWorkspace({
				workspaceRegistry: {
					list: () => [wsSrc1Cross, wsSrc2Cross, wsDstCross],
					environments: { mainDirectory: (envId) => envMap[envId] ?? "" },
					readSessionHeader: async () => crossHeader,
					headers: new Map([[sessionId, crossHeader]]),
					sessionPaths: sessionPathsCross,
				},
				sessions: { get: () => undefined },
				sessionPersistence: {
					locate: (h) => ({ kind: "jsonl", path: h.cwd === srcCwd ? srcLogPath : dstLogPath }),
					open: async () => ({ async close() {} }),
				},
			}, sessionId, "ws-dst-cross");
		} catch (error) {
			crossCaught = error;
		}
		assert.ok(crossCaught instanceof Error && !(crossCaught instanceof AggregateError), `预期原样抛出解绑错误，实际为: ${crossCaught}`);
		assert.match(crossCaught.message, /跨目录第二个来源解绑失败/);
		assert.deepEqual(wsDstCross.sessionIds, []);
		assert.deepEqual(wsSrc1Cross.sessionIds, [sessionId]);
		assert.deepEqual(wsSrc2Cross.sessionIds, [sessionId]);
		assert.equal(sessionPathsCross.get(sessionId), srcCwd);
		assert.ok(
			orderCross.findIndex(([op, id]) => op === "detach" && id === "ws-dst-cross") <
			orderCross.findLastIndex(([op, id]) => op === "attach" && id === "ws-src-1-cross"),
			"跨目录回滚应先解绑目标工作区，再成功重挂来源工作区",
		);
		const restoredBytes = await readFile(srcLogPath);
		assert.deepEqual(restoredBytes, origBytes);
		await assert.rejects(() => stat(dstLogPath));
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}

	// 场景 3：保护边界 —— 若同时存在不可恢复的来源错误，不得解绑目标以免两边都丢（spy 断言未调用 detachSession）
	let dstKeepDetachCalled = false;
	const wsDstKeep = {
		id: "ws-dst-keep",
		defaultEnvironmentId: "env-dst-keep",
		sessionIds: [],
		async attachSession(id) { this.sessionIds.push(id); },
		async detachSession() {
			dstKeepDetachCalled = true;
			throw new Error("should not detach target when another source failed");
		},
	};
	const wsSrcOwned = {
		id: "ws-src-owned",
		defaultEnvironmentId: "env-s1",
		sessionIds: ["s-keep"],
		async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		async attachSession(id) {
			if (wsDstKeep.sessionIds.includes(id)) throw makeOwnedError(id, wsDstKeep.id);
			this.sessionIds.push(id);
		},
	};
	const wsSrcBroken = {
		id: "ws-src-broken",
		defaultEnvironmentId: "env-s2",
		sessionIds: ["s-keep"],
		async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		async attachSession() { throw new Error("不可恢复的存储故障"); },
	};
	const wsSrcFail = {
		id: "ws-src-fail",
		defaultEnvironmentId: "env-s3",
		sessionIds: ["s-keep"],
		async detachSession() { throw new Error("第三个来源解绑失败"); },
	};
	const keepHeader = { id: "s-keep", cwd: "D:\\shared-keep", version: 4, createdAt: 1, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [wsSrcOwned, wsSrcBroken, wsSrcFail, wsDstKeep],
				environments: { mainDirectory: () => "D:\\shared-keep" },
				readSessionHeader: async () => keepHeader,
				headers: new Map([["s-keep", keepHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-keep", "ws-dst-keep"),
		(err) => err instanceof AggregateError
			&& err.errors.some((e) => /不可恢复的存储故障/.test(String(e)))
			&& err.errors.some((e) => /保留目标工作区关联以免丢失/.test(String(e))),
	);
	assert.equal(dstKeepDetachCalled, false, "存在不可恢复错误时不得调用目标 detachSession");
	assert.deepEqual(wsDstKeep.sessionIds, ["s-keep"]);

	// 场景 4：保护边界 —— 若目标解绑抛错或静默未移除，必须抛 AggregateError 保留原错误并明确报告未能恢复来源
	const wsDstCantDetach = {
		id: "ws-dst-cant-detach",
		defaultEnvironmentId: "env-dst-cd",
		sessionIds: [],
		async attachSession(id) { this.sessionIds.push(id); },
		async detachSession() { throw new Error("目标解绑失败"); },
	};
	const wsSrcCd1 = {
		id: "ws-src-cd-1",
		defaultEnvironmentId: "env-cd-1",
		sessionIds: ["s-cd"],
		async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		async attachSession(id) {
			if (wsDstCantDetach.sessionIds.includes(id)) throw makeOwnedError(id, wsDstCantDetach.id);
			this.sessionIds.push(id);
		},
	};
	const wsSrcCd2 = {
		id: "ws-src-cd-2",
		defaultEnvironmentId: "env-cd-2",
		sessionIds: ["s-cd"],
		async detachSession() { throw new Error("第二个来源解绑失败-cd"); },
	};
	const cdHeader = { id: "s-cd", cwd: "D:\\shared-cd", version: 4, createdAt: 1, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [wsSrcCd1, wsSrcCd2, wsDstCantDetach],
				environments: { mainDirectory: () => "D:\\shared-cd" },
				readSessionHeader: async () => cdHeader,
				headers: new Map([["s-cd", cdHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-cd", "ws-dst-cant-detach"),
		(err) => err instanceof AggregateError
			&& err.errors.some((e) => /第二个来源解绑失败-cd/.test(String(e)))
			&& err.errors.some((e) => /目标解绑失败/.test(String(e)))
			&& err.errors.some((e) => /ws-src-cd-1/.test(String(e))),
	);
	assert.deepEqual(wsDstCantDetach.sessionIds, ["s-cd"]);

	// 场景 5：目标 detachSession resolve 但静默未移除会话（杀死 M2）
	const wsDstSilentDetach = {
		id: "ws-dst-silent-detach",
		defaultEnvironmentId: "env-dst-sd",
		sessionIds: [],
		async attachSession(id) { this.sessionIds.push(id); },
		async detachSession() {},
	};
	const wsSrcSd1 = {
		id: "ws-src-sd-1",
		defaultEnvironmentId: "env-sd-1",
		sessionIds: ["s-sd"],
		async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		async attachSession(id) {
			if (wsDstSilentDetach.sessionIds.includes(id)) throw makeOwnedError(id, wsDstSilentDetach.id);
			this.sessionIds.push(id);
		},
	};
	const wsSrcSd2 = {
		id: "ws-src-sd-2",
		defaultEnvironmentId: "env-sd-2",
		sessionIds: ["s-sd"],
		async detachSession() { throw new Error("静默未移除-触发失败"); },
	};
	const sdHeader = { id: "s-sd", cwd: "D:\\shared-sd", version: 4, createdAt: 1, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [wsSrcSd1, wsSrcSd2, wsDstSilentDetach],
				environments: { mainDirectory: () => "D:\\shared-sd" },
				readSessionHeader: async () => sdHeader,
				headers: new Map([["s-sd", sdHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-sd", "ws-dst-silent-detach"),
		(err) => err instanceof AggregateError
			&& err.errors.some((e) => /静默未移除-触发失败/.test(String(e)))
			&& err.errors.some((e) => /目标工作区未解除会话关联/.test(String(e)))
			&& err.errors.some((e) => /ws-src-sd-1/.test(String(e))),
	);
	assert.deepEqual(wsDstSilentDetach.sessionIds, ["s-sd"]);

	// 场景 6：ownerId 指向无关第三工作区时不得解绑目标（杀死 M1）
	let dstOtherOwnerDetachCalled = false;
	const wsDstOtherOwner = {
		id: "ws-dst-other-owner",
		defaultEnvironmentId: "env-dst-oo",
		sessionIds: [],
		async attachSession(id) { this.sessionIds.push(id); },
		async detachSession() {
			dstOtherOwnerDetachCalled = true;
			this.sessionIds = [];
		},
	};
	const wsSrcOo1 = {
		id: "ws-src-oo-1",
		defaultEnvironmentId: "env-oo-1",
		sessionIds: ["s-oo"],
		async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		async attachSession(id) { throw makeOwnedError(id, "ws-third-party"); },
	};
	const wsSrcOo2 = {
		id: "ws-src-oo-2",
		defaultEnvironmentId: "env-oo-2",
		sessionIds: ["s-oo"],
		async detachSession() { throw new Error("无关ownerId-触发失败"); },
	};
	const ooHeader = { id: "s-oo", cwd: "D:\\shared-oo", version: 4, createdAt: 1, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [wsSrcOo1, wsSrcOo2, wsDstOtherOwner],
				environments: { mainDirectory: () => "D:\\shared-oo" },
				readSessionHeader: async () => ooHeader,
				headers: new Map([["s-oo", ooHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-oo", "ws-dst-other-owner"),
		(err) => err instanceof AggregateError && err.errors.some((e) => /ws-third-party/.test(String(e))),
	);
	assert.equal(dstOtherOwnerDetachCalled, false, "ownerId 非目标工作区时不得解绑目标");
	assert.deepEqual(wsDstOtherOwner.sessionIds, ["s-oo"]);

	// 场景 7：targetHadSession === true 时不得因回滚解绑原本已包含会话的目标（杀死 M6）
	let dstHadDetachCalled = false;
	const wsDstHad = {
		id: "ws-dst-had",
		defaultEnvironmentId: "env-dst-had",
		sessionIds: ["s-had"],
		async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
		async detachSession() {
			dstHadDetachCalled = true;
			this.sessionIds = [];
		},
	};
	const wsSrcHad1 = {
		id: "ws-src-had-1",
		defaultEnvironmentId: "env-had-1",
		sessionIds: ["s-had"],
		async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		async attachSession(id) { throw makeOwnedError(id, wsDstHad.id); },
	};
	const wsSrcHad2 = {
		id: "ws-src-had-2",
		defaultEnvironmentId: "env-had-2",
		sessionIds: ["s-had"],
		async detachSession() { throw new Error("targetHadSession-触发失败"); },
	};
	const hadHeader = { id: "s-had", cwd: "D:\\shared-had", version: 4, createdAt: 1, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [wsSrcHad1, wsSrcHad2, wsDstHad],
				environments: { mainDirectory: () => "D:\\shared-had" },
				readSessionHeader: async () => hadHeader,
				headers: new Map([["s-had", hadHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-had", "ws-dst-had"),
		(err) => err instanceof AggregateError && err.errors.some((e) => /ws-dst-had/.test(String(e))),
	);
	assert.equal(dstHadDetachCalled, false, "目标原本已包含会话时不得解绑目标");
	assert.deepEqual(wsDstHad.sessionIds, ["s-had"]);

	// 场景 8：pendingSources 二次重挂 resolve 但静默未保留会话（杀死 M8）
	const wsDstReattachSilent = {
		id: "ws-dst-rs",
		defaultEnvironmentId: "env-dst-rs",
		sessionIds: [],
		async attachSession(id) { this.sessionIds.push(id); },
		async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
	};
	const wsSrcRs1 = {
		id: "ws-src-rs-1",
		defaultEnvironmentId: "env-rs-1",
		sessionIds: ["s-rs"],
		async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		async attachSession(id) {
			if (wsDstReattachSilent.sessionIds.includes(id)) throw makeOwnedError(id, wsDstReattachSilent.id);
			// 第二次静默 resolve 但不加入 sessionIds
		},
	};
	const wsSrcRs2 = {
		id: "ws-src-rs-2",
		defaultEnvironmentId: "env-rs-2",
		sessionIds: ["s-rs"],
		async detachSession() { throw new Error("二次重挂静默未保留-触发失败"); },
	};
	const rsHeader = { id: "s-rs", cwd: "D:\\shared-rs", version: 4, createdAt: 1, isSeeded: false };
	await assert.rejects(
		() => moveSessionToWorkspace({
			workspaceRegistry: {
				list: () => [wsSrcRs1, wsSrcRs2, wsDstReattachSilent],
				environments: { mainDirectory: () => "D:\\shared-rs" },
				readSessionHeader: async () => rsHeader,
				headers: new Map([["s-rs", rsHeader]]),
			},
			sessions: { get: () => undefined },
			sessionPersistence: { open: async () => ({ async close() {} }) },
		}, "s-rs", "ws-dst-rs"),
		(err) => err instanceof AggregateError
			&& err.errors.some((e) => /二次重挂静默未保留-触发失败/.test(String(e)))
			&& err.errors.some((e) => /原工作区未恢复会话关联：ws-src-rs-1/.test(String(e))),
	);
	assert.deepEqual(wsDstReattachSilent.sessionIds, []);
	assert.deepEqual(wsSrcRs1.sessionIds, []);

	// 场景 9：遗留无 id 工作区遇到缺失 ownerId 的 WORKSPACE_SESSION_OWNED 时必须 fail-closed（守护 P2-2）
	const tempDir9 = await mkdtemp(join(tmpdir(), "dsham-rb-noid-"));
	try {
		const srcCwd9 = join(tempDir9, "src");
		const dstCwd9 = join(tempDir9, "dst");
		const sessionId9 = "s-nid";
		const srcLogPath9 = join(tempDir9, "store", "src-proj", sessionId9, "session.jsonl");
		const dstLogPath9 = join(tempDir9, "store", "dst-proj", sessionId9, "session.jsonl");
		await mkdir(dirname(srcLogPath9), { recursive: true });
		await mkdir(srcCwd9, { recursive: true });
		await mkdir(dstCwd9, { recursive: true });
		const nidHeader = { id: sessionId9, cwd: srcCwd9, version: 4, createdAt: 1, isSeeded: false };
		const nidBytes = Buffer.from(JSON.stringify(nidHeader) + "\n" + JSON.stringify({ type: "message", text: "hi" }) + "\n", "utf8");
		await writeFile(srcLogPath9, nidBytes);

		let dstNoIdDetachCalled = false;
		const wsDstNoId = {
			defaultEnvironmentId: "env-dst-nid",
			sessionIds: [],
			async attachSession(id) { this.sessionIds.push(id); },
			async detachSession() {
				dstNoIdDetachCalled = true;
				this.sessionIds = [];
			},
		};
		const wsSrcNid1 = {
			id: "ws-src-nid-1",
			defaultEnvironmentId: "env-nid-1",
			sessionIds: [sessionId9],
			async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
			async attachSession() {
				const err = new Error("owned without ownerId");
				err.name = "WorkspaceSessionOwnedError";
				err.code = "WORKSPACE_SESSION_OWNED";
				throw err;
			},
		};
		const wsSrcNid2 = {
			id: "ws-src-nid-2",
			defaultEnvironmentId: "env-nid-2",
			sessionIds: [sessionId9],
			async detachSession() { throw new Error("缺失id与ownerId-触发失败"); },
		};
		const envMap9 = {
			"env-dst-nid": dstCwd9,
			"env-nid-1": srcCwd9,
			"env-nid-2": srcCwd9,
		};
		await assert.rejects(
			() => moveSessionToWorkspace({
				workspaceRegistry: {
					list: () => [wsDstNoId, wsSrcNid1, wsSrcNid2],
					environments: { mainDirectory: (envId) => envMap9[envId] ?? "" },
					readSessionHeader: async () => nidHeader,
					headers: new Map([[sessionId9, nidHeader]]),
				},
				sessions: { get: () => undefined },
				sessionPersistence: {
					locate: (h) => ({ kind: "jsonl", path: h.cwd === srcCwd9 ? srcLogPath9 : dstLogPath9 }),
					open: async () => ({ async close() {} }),
				},
			}, sessionId9, dstCwd9),
			(err) => err instanceof AggregateError
				&& err.errors.some((e) => /缺失id与ownerId-触发失败/.test(String(e)))
				&& err.errors.some((e) => /owned without ownerId/.test(String(e))),
		);
		assert.equal(dstNoIdDetachCalled, false, "目标 id 与 ownerId 均缺失时必须 fail-closed 不得解绑目标");
		assert.deepEqual(wsDstNoId.sessionIds, [sessionId9]);
	} finally {
		await rm(tempDir9, { recursive: true, force: true });
	}
});
