import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import zlib from "node:zlib";
import { moveSessionToWorkspace } from "../src/session-move.js";
import { installSessionLifecycle, lifecycleFor, migrationContext } from "../src/session-lifecycle.js";

const CHECKSUM_OPTS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };

function createZstdLog(header, events = []) {
	const f0 = zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + "\n", "utf8"), CHECKSUM_OPTS);
	const eventFrames = events.map((e) =>
		zlib.zstdCompressSync(Buffer.from(JSON.stringify(e) + "\n", "utf8"), CHECKSUM_OPTS)
	);
	return Buffer.concat([f0, ...eventFrames]);
}

test("生命周期拦截与安全跨工作区迁移：空闲驻留会话释放、物理迁移、恢复与 CWD 对齐", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-lifecycle-move-"));
	try {
		const sourceProject = join(tempDir, "proj-source");
		const targetProject = join(tempDir, "proj-target");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });

		const sessionId = "session-lifecycle-1";
		const sourceLog = join(sessionsRoot, "--proj-source--", sessionId, "session.v2.jsonl.zstd");
		const targetLog = join(sessionsRoot, "--proj-target--", sessionId, "session.v2.jsonl.zstd");
		await mkdir(dirname(sourceLog), { recursive: true });

		const header = { id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header, [{ type: "workspace-root/change", data: { cwd: sourceProject } }]));

		let disposed = false;
		let reloadedId = null;
		let setDirectory = null;
		let injectedNotices = [];
		let hostWarnings = [];

		const mockAgent = {
			id: sessionId,
			busy: false,
			status: "idle",
			session: {
				id: sessionId,
				running: false,
				status: "idle",
				header: { ...header },
			},
			send: () => {},
			inject: (notice) => {
				injectedNotices.push(notice);
			},
		};

		const activeHandles = new Map();
		const agentsStore = new Map([[sessionId, mockAgent]]);

		const agentsService = {
			get: (id) => agentsStore.get(id),
			create: async (opts) => {
				const handle = {
					agent: mockAgent,
					dispose: async () => {
						disposed = true;
						agentsStore.delete(sessionId);
						sessionsStore.delete(sessionId);
					},
				};
				activeHandles.set(sessionId, handle);
				return handle;
			},
			resume: async (opts) => {
				const handle = {
					agent: mockAgent,
					dispose: async () => {
						disposed = true;
						agentsStore.delete(sessionId);
						sessionsStore.delete(sessionId);
					},
				};
				activeHandles.set(sessionId, handle);
				return handle;
			},
		};

		const sessionsStore = new Map([[sessionId, mockAgent.session]]);
		const sessionsService = {
			get: (id) => sessionsStore.get(id),
		};

		const uninstallLifecycle = installSessionLifecycle({ agents: agentsService });

		// 模拟先通过 create/resume 捕获 handle
		await agentsService.resume({ resumeSessionId: sessionId });
		assert.ok(lifecycleFor({ agents: agentsService }, sessionId));

		const wsSource = {
			id: "ws-source",
			title: "Source",
			path: sourceProject,
			sessionIds: [sessionId],
			async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
			async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		};
		const wsTarget = {
			id: "ws-target",
			title: "Target",
			path: targetProject,
			sessionIds: [],
			async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
			async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		};

		const mockRegistry = {
			list: () => [wsSource, wsTarget],
			readSessionHeader: async (id) => (id === sessionId ? header : undefined),
			sessionPaths: new Map([[sessionId, sourceProject]]),
			headers: new Map([[sessionId, header]]),
		};

		const mockPersistence = {
			locate: ({ id, cwd }) => {
				if (cwd === sourceProject) return { path: sourceLog, kind: "file" };
				if (cwd === targetProject) return { path: targetLog, kind: "file" };
				return undefined;
			},
			stat: async () => ({ header }),
			open: async () => ({
				header,
				read: async () => ({ events: [] }),
				close: async () => {},
			}),
		};

		const sessionController = {
			resolveAgent: async (id) => {
				reloadedId = id;
				// 模拟真实宿主 dsh-api-session-controller：通过 agents.resume 重挂会话
				const handle = await agentsService.resume({ resumeSessionId: id });
				agentsStore.set(id, handle.agent);
				sessionsStore.set(id, handle.agent.session);
				return { agent: handle.agent };
			},
		};

		const workingDirectory = {
			set: async (agent, path) => {
				setDirectory = path;
				try {
					agent.inject?.({ type: "notice", text: `已切换工作区: ${path}` });
				} catch (err) {
					ctx.logger?.warn?.(`working-directory commit notice error: ${err instanceof Error ? err.message : String(err)}`);
				}
				return path;
			},
		};

		const ctx = {
			workspaceRegistry: mockRegistry,
			sessionPersistence: mockPersistence,
			sessions: sessionsService,
			agents: agentsService,
			sessionController,
			workingDirectory,
			logger: {
				warn: (msg) => { hostWarnings.push(msg); },
			},
		};

		// 执行移动
		const result = await moveSessionToWorkspace(ctx, sessionId, "ws-target");

		assert.equal(result.ok, true);
		assert.equal(result.moved, true);
		assert.equal(disposed, true, "生命周期句柄应该已被释放");
		assert.equal(reloadedId, sessionId, "迁移完成后应该重新 resolveAgent");
		assert.equal(setDirectory, targetProject, "迁移完成后应该调用 workingDirectory.set 同步有效目录");
		assert.equal(injectedNotices.length, 1, "宿主工作区切换通知必须成功注入到新恢复的 Agent 中");
		assert.equal(hostWarnings.length, 0, "迁移过程与工作区切换不得产生任何告警日志");
		assert.deepEqual(wsSource.sessionIds, []);
		assert.deepEqual(wsTarget.sessionIds, [sessionId]);

		// 检查目标文件第一帧
		const targetBytes = await readFile(targetLog);
		const f0 = zlib.zstdDecompressSync(targetBytes);
		const f0Obj = JSON.parse(f0.toString("utf8").split("\n")[0]);
		assert.equal(f0Obj.cwd, targetProject);

		// 验证迁移完成后 moving 状态已彻底消除，后续外部业务调用畅通无阻
		mockAgent.inject({ type: "notice", text: "post-migration-user-action" });
		assert.equal(injectedNotices.length, 2);

		uninstallLifecycle();
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("生命周期拦截与安全跨工作区迁移：执行中会话拒绝且句柄不被释放", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-lifecycle-busy-"));
	try {
		const sourceProject = join(tempDir, "proj-source");
		const targetProject = join(tempDir, "proj-target");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });

		const sessionId = "session-lifecycle-busy";
		const sourceLog = join(sessionsRoot, "--proj-source--", sessionId, "session.v2.jsonl.zstd");
		await mkdir(dirname(sourceLog), { recursive: true });

		const header = { id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header));

		let disposed = false;
		const mockAgent = {
			id: sessionId,
			busy: true, // 正在执行任务
			status: "running",
			session: {
				id: sessionId,
				running: true,
				status: "running",
				header: { ...header },
			},
		};

		const agentsStore = new Map([[sessionId, mockAgent]]);
		const agentsService = {
			get: (id) => agentsStore.get(id),
			resume: async () => ({
				agent: mockAgent,
				dispose: async () => { disposed = true; },
			}),
		};

		const sessionsStore = new Map([[sessionId, mockAgent.session]]);
		const sessionsService = {
			get: (id) => sessionsStore.get(id),
		};

		const uninstallLifecycle = installSessionLifecycle({ agents: agentsService });
		await agentsService.resume({ resumeSessionId: sessionId });

		const wsSource = {
			id: "ws-source",
			path: sourceProject,
			sessionIds: [sessionId],
			async attachSession() {},
			async detachSession() {},
		};
		const wsTarget = {
			id: "ws-target",
			path: targetProject,
			sessionIds: [],
			async attachSession() {},
			async detachSession() {},
		};

		const ctx = {
			workspaceRegistry: {
				list: () => [wsSource, wsTarget],
				readSessionHeader: async () => header,
			},
			sessionPersistence: {
				locate: () => ({ path: sourceLog, kind: "file" }),
				stat: async () => ({ header }),
			},
			sessions: sessionsService,
			agents: agentsService,
		};

		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-target"),
			/执行或运行状态/
		);
		assert.equal(disposed, false, "正在执行的会话严禁调用 dispose 释放句柄");

		uninstallLifecycle();
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("生命周期拦截与安全跨工作区迁移：挂接失败时完整回滚物理文件并在原位置恢复会话", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-lifecycle-rollback-"));
	try {
		const sourceProject = join(tempDir, "proj-source");
		const targetProject = join(tempDir, "proj-target");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });

		const sessionId = "session-lifecycle-rollback";
		const sourceLog = join(sessionsRoot, "--proj-source--", sessionId, "session.v2.jsonl.zstd");
		const targetLog = join(sessionsRoot, "--proj-target--", sessionId, "session.v2.jsonl.zstd");
		await mkdir(dirname(sourceLog), { recursive: true });

		const header = { id: sessionId, cwd: sourceProject, version: 2 };
		const sourceLogContent = createZstdLog(header);
		await writeFile(sourceLog, sourceLogContent);

		let disposed = false;
		let restoredId = null;

		const mockAgent = {
			id: sessionId,
			busy: false,
			status: "idle",
			session: {
				id: sessionId,
				running: false,
				status: "idle",
				header: { ...header },
			},
		};

		const agentsStore = new Map([[sessionId, mockAgent]]);
		const agentsService = {
			get: (id) => agentsStore.get(id),
			resume: async () => ({
				agent: mockAgent,
				dispose: async () => {
					disposed = true;
					agentsStore.delete(sessionId);
					sessionsStore.delete(sessionId);
				},
			}),
		};

		const sessionsStore = new Map([[sessionId, mockAgent.session]]);
		const sessionsService = {
			get: (id) => sessionsStore.get(id),
		};

		const uninstallLifecycle = installSessionLifecycle({ agents: agentsService });
		await agentsService.resume({ resumeSessionId: sessionId });

		const wsSource = {
			id: "ws-source",
			path: sourceProject,
			sessionIds: [sessionId],
			async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); },
			async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		};
		const wsTarget = {
			id: "ws-target",
			path: targetProject,
			sessionIds: [],
			async attachSession() {
				throw new Error("模拟目标工作区 attachSession 抛错");
			},
			async detachSession() {},
		};

		const mockRegistry = {
			list: () => [wsSource, wsTarget],
			readSessionHeader: async (id) => (id === sessionId ? header : undefined),
			sessionPaths: new Map([[sessionId, sourceProject]]),
			headers: new Map([[sessionId, header]]),
		};

		const mockPersistence = {
			locate: ({ id, cwd }) => {
				if (cwd === sourceProject) return { path: sourceLog, kind: "file" };
				if (cwd === targetProject) return { path: targetLog, kind: "file" };
				return undefined;
			},
			stat: async () => ({ header }),
			open: async () => ({
				header,
				read: async () => ({ events: [] }),
				close: async () => {},
			}),
		};

		const sessionController = {
			resolveAgent: async (id) => {
				restoredId = id;
				agentsStore.set(id, mockAgent);
				sessionsStore.set(id, mockAgent.session);
				return { agent: mockAgent };
			},
		};

		const ctx = {
			workspaceRegistry: mockRegistry,
			sessionPersistence: mockPersistence,
			sessions: sessionsService,
			agents: agentsService,
			sessionController,
		};

		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-target"),
			/模拟目标工作区 attachSession 抛错/
		);

		assert.equal(disposed, true, "句柄已被 dispose");
		assert.equal(restoredId, sessionId, "回滚后应该重新恢复原位置会话");
		assert.deepEqual(wsSource.sessionIds, [sessionId], "原工作区归属已恢复");
		assert.deepEqual(wsTarget.sessionIds, [], "目标工作区不应包含会话");
		assert.deepEqual(await readFile(sourceLog), sourceLogContent, "源文件应该完整恢复");
		await assert.rejects(() => stat(targetLog), { code: "ENOENT" });

		uninstallLifecycle();
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("生命周期拦截与安全跨工作区迁移：物理迁移落盘后重挂失败降级为警告，主流程依然返回成功", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-lifecycle-warn-"));
	try {
		const sourceProject = join(tempDir, "proj-source");
		const targetProject = join(tempDir, "proj-target");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });

		const sessionId = "session-lifecycle-warn";
		const sourceLog = join(sessionsRoot, "--proj-source--", sessionId, "session.v2.jsonl.zstd");
		const targetLog = join(sessionsRoot, "--proj-target--", sessionId, "session.v2.jsonl.zstd");
		await mkdir(dirname(sourceLog), { recursive: true });

		const header = { id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header));

		const mockAgent = {
			id: sessionId,
			busy: false,
			status: "idle",
			session: { id: sessionId, running: false, status: "idle", header: { ...header } },
		};

		const agentsStore = new Map([[sessionId, mockAgent]]);
		const sessionsStore = new Map([[sessionId, mockAgent.session]]);
		const agentsService = {
			get: (id) => agentsStore.get(id),
			resume: async () => ({
				agent: mockAgent,
				dispose: async () => {
					agentsStore.delete(sessionId);
					sessionsStore.delete(sessionId);
				},
			}),
		};

		const uninstallLifecycle = installSessionLifecycle({ agents: agentsService });
		await agentsService.resume({ resumeSessionId: sessionId });

		const wsSource = {
			id: "ws-source",
			path: sourceProject,
			sessionIds: [sessionId],
			async attachSession() {},
			async detachSession(id) { this.sessionIds = this.sessionIds.filter((x) => x !== id); },
		};
		const wsTarget = {
			id: "ws-target",
			path: targetProject,
			sessionIds: [],
			async attachSession(id) { this.sessionIds.push(id); },
			async detachSession() {},
		};

		const warnings = [];
		const ctx = {
			workspaceRegistry: {
				list: () => [wsSource, wsTarget],
				readSessionHeader: async () => header,
			},
			sessionPersistence: {
				locate: ({ cwd }) => (cwd === sourceProject ? { path: sourceLog, kind: "file" } : { path: targetLog, kind: "file" }),
				stat: async () => ({ header }),
				open: async () => ({ header, read: async () => ({ events: [] }), close: async () => {} }),
			},
			sessions: { get: (id) => sessionsStore.get(id) },
			agents: agentsService,
			sessionController: {
				resolveAgent: async () => {
					throw new Error("模拟重挂目标会话失败");
				},
			},
			logger: {
				warn: (msg) => warnings.push(msg),
			},
		};

		const result = await moveSessionToWorkspace(ctx, sessionId, "ws-target");
		assert.equal(result.ok, true, "即使重挂失败，落盘成功也必须返回 ok: true");
		assert.equal(result.moved, true);
		assert.equal(warnings.length > 0, true, "重挂失败应当记录 warning 日志");
		assert.match(warnings[0], /模拟重挂目标会话失败/);
		assert.deepEqual(wsTarget.sessionIds, [sessionId], "目标工作区会话已正确附着");

		uninstallLifecycle();
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("生命周期拦截：lifecycleFor 在宿主已注销 Agent 时必须返回 null，消除陈旧句柄", async () => {
	const sessionId = "session-stale-check";
	const mockAgent = { id: sessionId, status: "idle" };
	const agentsStore = new Map([[sessionId, mockAgent]]);
	const agentsService = {
		get: (id) => agentsStore.get(id),
		resume: async () => ({
			agent: mockAgent,
			dispose: async () => {},
		}),
	};

	const uninstallLifecycle = installSessionLifecycle({ agents: agentsService });
	await agentsService.resume({ resumeSessionId: sessionId });

	assert.ok(lifecycleFor({ agents: agentsService }, sessionId), "活跃态下应该能取到生命周期 entry");

	// 模拟宿主外部非受控注销（直接从 store 移除）
	agentsStore.delete(sessionId);

	assert.equal(
		lifecycleFor({ agents: agentsService }, sessionId),
		null,
		"宿主已无此 Agent 时 lifecycleFor 必须返回 null，不得返回陈旧句柄"
	);

	uninstallLifecycle();
});

test("生命周期拦截：迁移期拦截 steer/inject 等写入动作与外部 resume，ALS 放行恢复流程", async () => {
	const sessionId = "session-action-guard";
	let steerCalled = false;
	let injectCalled = false;

	const mockAgent = {
		id: sessionId,
		status: "idle",
		steer: () => { steerCalled = true; },
		inject: () => { injectCalled = true; },
		send: () => {},
	};

	const agentsStore = new Map([[sessionId, mockAgent]]);
	const agentsService = {
		get: (id) => agentsStore.get(id),
		resume: async () => ({
			agent: mockAgent,
			dispose: async () => {},
		}),
	};

	const uninstall = installSessionLifecycle({ agents: agentsService });
	await agentsService.resume({ resumeSessionId: sessionId });

	const owned = lifecycleFor({ agents: agentsService }, sessionId);
	assert.ok(owned);

	// 模拟进入迁移中状态
	owned.runtime.moving.add(sessionId);
	try {
		// 外部调用：拦截 steer, inject, resume
		assert.throws(() => mockAgent.steer(), /正在跨工作区移动中/);
		assert.throws(() => mockAgent.inject("external-payload"), /正在跨工作区移动中/);
		assert.equal(steerCalled, false);
		assert.equal(injectCalled, false);

		await assert.rejects(
			() => agentsService.resume({ resumeSessionId: sessionId }),
			/正在跨工作区移动中/
		);

		// ALS 上下文内部：放行 resume 与动作注入，杜绝误伤宿主内部通知
		await migrationContext.run(owned.runtime, async () => {
			const resumed = await agentsService.resume({ resumeSessionId: sessionId });
			assert.ok(resumed?.agent);

			mockAgent.inject("als-allowed-notice");
			assert.equal(injectCalled, true);
		});
	} finally {
		owned.runtime.moving.delete(sessionId);
		uninstall();
	}
});

test("生命周期拦截：TOCTOU 守护——跨 Await 期间 Agent 转为 running 时触发复检拒绝且不调用 dispose", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-lifecycle-toctou-"));
	try {
		const sourceProject = join(tempDir, "proj-source");
		const targetProject = join(tempDir, "proj-target");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });

		const sessionId = "session-toctou-guard";
		const sourceLog = join(sessionsRoot, "--proj-source--", sessionId, "session.v2.jsonl.zstd");
		await mkdir(dirname(sourceLog), { recursive: true });

		const header = { id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header));

		let disposed = false;
		const mockAgent = {
			id: sessionId,
			busy: false,
			status: "idle", // 前置检查时是 idle
			session: { id: sessionId, running: false, status: "idle", header: { ...header } },
		};

		const agentsStore = new Map([[sessionId, mockAgent]]);
		const agentsService = {
			get: (id) => agentsStore.get(id),
			resume: async () => ({
				agent: mockAgent,
				dispose: async () => { disposed = true; },
			}),
		};

		const uninstallLifecycle = installSessionLifecycle({ agents: agentsService });
		await agentsService.resume({ resumeSessionId: sessionId });

		const wsSource = {
			id: "ws-source",
			path: sourceProject,
			sessionIds: [sessionId],
			async attachSession() {},
			async detachSession() {},
		};
		const wsTarget = {
			id: "ws-target",
			path: targetProject,
			sessionIds: [],
			async attachSession() {},
			async detachSession() {},
		};

		const ctx = {
			workspaceRegistry: {
				list: () => [wsSource, wsTarget],
				readSessionHeader: async () => {
					// 模拟在读 Header 的异步间隙，Agent 开始执行后台任务
					mockAgent.busy = true;
					mockAgent.status = "running";
					mockAgent.session.running = true;
					mockAgent.session.status = "running";
					return header;
				},
			},
			sessionPersistence: {
				locate: () => ({ path: sourceLog, kind: "file" }),
				stat: async () => ({ header }),
			},
			sessions: { get: () => mockAgent.session },
			agents: agentsService,
			sessionController: {
				resolveAgent: async () => ({ agent: mockAgent }),
			},
		};

		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-target"),
			/执行或运行状态/
		);

		assert.equal(disposed, false, "TOCTOU 复检生效：并发转为 running 的会话严禁被 dispose 释放");

		uninstallLifecycle();
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("生命周期拦截：宿主缺少 sessionController.resolveAgent 时不擅自 dispose 会话，退回安全拒绝", async () => {
	const tempDir = await mkdtemp(join(tmpdir(), "dsham-lifecycle-no-ctrl-"));
	try {
		const sourceProject = join(tempDir, "proj-source");
		const targetProject = join(tempDir, "proj-target");
		const sessionsRoot = join(tempDir, "sessions");
		await mkdir(sourceProject, { recursive: true });
		await mkdir(targetProject, { recursive: true });

		const sessionId = "session-no-ctrl";
		const sourceLog = join(sessionsRoot, "--proj-source--", sessionId, "session.v2.jsonl.zstd");
		await mkdir(dirname(sourceLog), { recursive: true });

		const header = { id: sessionId, cwd: sourceProject, version: 2 };
		await writeFile(sourceLog, createZstdLog(header));

		let disposed = false;
		const mockAgent = {
			id: sessionId,
			busy: false,
			status: "idle",
			session: { id: sessionId, running: false, status: "idle", header: { ...header } },
		};

		const agentsStore = new Map([[sessionId, mockAgent]]);
		const agentsService = {
			get: (id) => agentsStore.get(id),
			resume: async () => ({
				agent: mockAgent,
				dispose: async () => { disposed = true; },
			}),
		};

		const uninstallLifecycle = installSessionLifecycle({ agents: agentsService });
		await agentsService.resume({ resumeSessionId: sessionId });

		const wsSource = {
			id: "ws-source",
			path: sourceProject,
			sessionIds: [sessionId],
			async attachSession() {},
			async detachSession() {},
		};
		const wsTarget = {
			id: "ws-target",
			path: targetProject,
			sessionIds: [],
			async attachSession() {},
			async detachSession() {},
		};

		const ctx = {
			workspaceRegistry: {
				list: () => [wsSource, wsTarget],
				readSessionHeader: async () => header,
			},
			sessionPersistence: {
				locate: () => ({ path: sourceLog, kind: "file" }),
				stat: async () => ({ header }),
			},
			sessions: { get: () => mockAgent.session },
			agents: agentsService,
			// 注意：ctx 中不提供 sessionController，模拟不支持重挂的宿主环境
		};

		await assert.rejects(
			() => moveSessionToWorkspace(ctx, sessionId, "ws-target"),
			/仍被宿主持有，无法跨目录移动/
		);

		assert.equal(disposed, false, "缺少 resolveAgent 能力时不擅自 dispose 会话，避免孤儿状态");

		uninstallLifecycle();
	} finally {
		await rm(tempDir, { recursive: true, force: true }).catch(() => {});
	}
});

test("生命周期拦截：旁路（side）活跃会话拒绝跨工作区移动且不释放句柄", async () => {
	const sessionId = "session-side-1";
	let disposed = false;
	const header = { id: sessionId, origin: "side", cwd: "D:\\ws-source", version: 4 };
	const mockAgent = {
		id: sessionId,
		busy: false,
		status: "idle",
		session: { id: sessionId, running: false, status: "idle", header },
	};
	const agentsStore = new Map([[sessionId, mockAgent]]);
	const agentsService = {
		get: (id) => agentsStore.get(id),
		resume: async () => ({
			agent: mockAgent,
			dispose: async () => { disposed = true; },
		}),
	};
	const uninstallLifecycle = installSessionLifecycle({ agents: agentsService });
	try {
		await agentsService.resume({ resumeSessionId: sessionId });
		const { withReleasedSession } = await import("../src/session-lifecycle.js");
		let moved = false;
		await assert.rejects(
			() => withReleasedSession(
				{
					agents: agentsService,
					sessions: { get: () => mockAgent.session },
					sessionController: { resolveAgent: async () => ({ agent: mockAgent }) },
				},
				sessionId,
				async () => {
					moved = true;
				}
			),
			/旁路.*不支持跨工作区移动/
		);
		assert.equal(moved, false);
		assert.equal(disposed, false, "旁路会话被拒时不得调用 handle.dispose()");
	} finally {
		uninstallLifecycle();
	}
});
