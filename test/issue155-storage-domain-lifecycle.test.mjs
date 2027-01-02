import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { DomainFacility } from "@deepseek-ai/dsh-storage-domain";
import { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { apply, inject } from "../lib/host-install.js";
import { ArchiveWorkspaceRegistry, installArchiveWorkspace } from "../lib/workspace.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function createDeferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** 构造基于内存快照、支持观测 open/close/setGlobal 生命周期与延迟或失败 close 的存储后端。 */
function createStorageHarness({ closeGateFor, openGateFor, closeErrorFor } = {}) {
	const store = new Map();
	const events = [];
	const setGlobalCounts = new Map();
	let seq = 0;

	const makeBackend = () => ({
		kv: {
			open: async (descriptor) => {
				const name = descriptor.name;
				const handleId = ++seq;
				events.push({ type: "open-start", name, handleId });
				if (openGateFor) {
					const gate = openGateFor(name, handleId);
					if (gate) await gate;
				}
				events.push({ type: "open-done", name, handleId });
				let closed = false;
				return {
					loadAll: async () => {
						const saved = store.get(name);
						if (!saved) return { version: descriptor.version, tables: {}, global: null };
						return structuredClone(saved);
					},
					setGlobal: async (value) => {
						if (closed) throw new Error(`unit '${name}' already closed`);
						setGlobalCounts.set(name, (setGlobalCounts.get(name) ?? 0) + 1);
						const prev = store.get(name) ?? { version: descriptor.version, tables: {}, global: null };
						store.set(name, { ...prev, global: structuredClone(value) });
					},
					putRecord: async (table, key, value) => {
						if (closed) throw new Error(`unit '${name}' already closed`);
						const prev = store.get(name) ?? { version: descriptor.version, tables: {}, global: null };
						const tables = { ...prev.tables, [table]: { ...(prev.tables[table] ?? {}), [key]: structuredClone(value) } };
						store.set(name, { ...prev, tables });
					},
					deleteRecord: async (table, key) => {
						if (closed) throw new Error(`unit '${name}' already closed`);
						const prev = store.get(name);
						if (!prev?.tables?.[table]) return;
						const nextTable = { ...prev.tables[table] };
						delete nextTable[key];
						store.set(name, { ...prev, tables: { ...prev.tables, [table]: nextTable } });
					},
					deleteRecords: async (table, keys) => {
						if (closed) throw new Error(`unit '${name}' already closed`);
						const prev = store.get(name);
						if (!prev?.tables?.[table]) return;
						const nextTable = { ...prev.tables[table] };
						for (const key of keys) delete nextTable[key];
						store.set(name, { ...prev, tables: { ...prev.tables, [table]: nextTable } });
					},
					close: async () => {
						events.push({ type: "close-start", name, handleId });
						if (closeGateFor) {
							const gate = closeGateFor(name, handleId);
							if (gate) await gate;
						}
						if (closeErrorFor) {
							const error = closeErrorFor(name, handleId);
							if (error) {
								events.push({ type: "close-error", name, handleId });
								throw error;
							}
						}
						closed = true;
						events.push({ type: "close-done", name, handleId });
					},
				};
			},
		},
	});

	const createFacility = () => {
		const storageCtx = new Context();
		const backend = makeBackend();
		storageCtx.provide("storage", { backend: { get: () => backend } });
		return new DomainFacility(storageCtx, { backend: "test" });
	};

	return { store, events, setGlobalCounts, createFacility };
}

async function setupHostEnv(options = {}) {
	const root = await mkdtemp(join(tmpdir(), "dsh-am-issue155-"));
	const projectDir = join(root, "proj");
	await mkdir(projectDir);
	const harness = createStorageHarness(options);
	const ctx = new Context();
	let facility = harness.createFacility();
	ctx.provide("storageDomain", facility);
	const sessionHeader = { version: 0, id: "s1", cwd: projectDir, createdAt: 1, isSeeded: false };
	const liveSession = { id: "s1", header: sessionHeader };
	ctx.provide("sessionPersistence", {
		list: async () => [{ header: sessionHeader }],
		stat: async (id) => (id === "s1" ? { size: 1 } : undefined),
	});
	ctx.provide("sessions", { list: () => [liveSession], get: (id) => (id === "s1" ? liveSession : undefined) });
	ctx.provide("typert", { register: () => () => {} });
	const registry = new WorkspaceRegistry(ctx);
	await registry[Service.init]();
	const created = await registry.create(projectDir);

	const enableArchiveManager = async () => {
		const fiber = ctx.plugin({ name: "archive-manager-host", apply, inject });
		await fiber;
		await tick();
		// cordis@4.3.1-alpha.3 起 Fiber 带 then()，async 函数直接 return fiber 会被 Promise 解包为 undefined。
		return { dispose: () => fiber.dispose() };
	};

	return {
		root,
		projectDir,
		ctx,
		registry,
		created,
		harness,
		getFacility: () => facility,
		setFacility: (next) => { facility = next; },
		enableArchiveManager,
		cleanup: async () => {
			await facility.closeAll();
			await rm(root, { recursive: true, force: true });
		},
	};
}

test("场景 A: overlay 卸载重挂后，两个域正常重开且数据不丢", async () => {
	const env = await setupHostEnv();
	try {
		const fiber1 = await env.enableArchiveManager();
		await env.registry.archiveWorkspace({ workspaceId: env.created.id });
		await env.registry.setSessionFavorite({ sessionId: "s1", favorite: true });
		assert.deepEqual(
			(await env.registry.archivedWorkspaces()).archivedWorkspaces.map((item) => item.workspaceId),
			[env.created.id],
		);
		assert.deepEqual(await env.registry.favoriteSessions(), { favoriteSessionIds: ["s1"] });

		await fiber1.dispose();
		await tick();

		assert.equal(
			env.harness.events.some((e) => e.type === "close-done" && e.name === "archive_manager_workspaces"),
			true,
			"卸载 overlay 后应关闭 workspaces 域",
		);
		assert.equal(
			env.harness.events.some((e) => e.type === "close-done" && e.name === "archive_manager_favorites"),
			true,
			"卸载 overlay 后应关闭 favorites 域",
		);

		const fiber2 = await env.enableArchiveManager();
		try {
			assert.deepEqual(
				(await env.registry.archivedWorkspaces()).archivedWorkspaces.map((item) => item.workspaceId),
				[env.created.id],
				"重挂后已归档工作区数据应保留",
			);
			assert.deepEqual(
				await env.registry.favoriteSessions(),
				{ favoriteSessionIds: ["s1"] },
				"重挂后收藏数据应保留",
			);
			const readded = await env.registry.create(env.projectDir);
			assert.equal(readded.id, env.created.id);
			assert.deepEqual((await env.registry.archivedWorkspaces()).archivedWorkspaces, []);
		} finally {
			await fiber2.dispose();
		}
	} finally {
		await env.cleanup();
	}
});

test("场景 B: 独立第三方调用方率先调用后被停用，Archive Manager 两个域仍持续正常", async () => {
	const env = await setupHostEnv();
	try {
		const amFiber = await env.enableArchiveManager();
		try {
			// 模拟真实 DSH Web：第三方插件率先通过 traceable proxy 调用 create() 与 favoriteSessions()
			let callerError;
			const dummyFiber = env.ctx.plugin({
				name: "repro-dummy-reload-plugin",
				inject: ["workspaceRegistry"],
				async apply(callerCtx) {
					try {
						await callerCtx.workspaceRegistry.create(env.projectDir);
						await callerCtx.workspaceRegistry.favoriteSessions();
					} catch (error) {
						callerError = error;
					}
				},
			});
			await dummyFiber;
			await tick();
			assert.equal(callerError, undefined);

			const isPluginDomain = (name) => name === "archive_manager_workspaces" || name === "archive_manager_favorites";
			const closeCountBefore = env.harness.events.filter((e) => (e.type === "close-start" || e.type === "close-done") && isPluginDomain(e.name)).length;
			const wsOpenBefore = env.harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_workspaces").length;
			const favOpenBefore = env.harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_favorites").length;
			assert.equal(wsOpenBefore, 1);
			assert.equal(favOpenBefore, 1);

			// 仅停用第三方调用方，Archive Manager 全程保持运行
			await dummyFiber.dispose();
			await tick();

			const closeCountAfter = env.harness.events.filter((e) => (e.type === "close-start" || e.type === "close-done") && isPluginDomain(e.name)).length;
			assert.equal(closeCountAfter, closeCountBefore, "停用第三方调用方不得关闭插件存储域");

			// Archive Manager 必须持续正常且未触发重开，不得报 domain '...' is closed
			const archived = await env.registry.archiveWorkspace({ workspaceId: env.created.id });
			assert.deepEqual(archived.archivedWorkspaces.map((item) => item.workspaceId), [env.created.id]);
			assert.deepEqual(
				(await env.registry.archivedWorkspaces()).archivedWorkspaces.map((item) => item.workspaceId),
				[env.created.id],
			);
			await env.registry.setSessionFavorite({ sessionId: "s1", favorite: true });
			assert.deepEqual(await env.registry.favoriteSessions(), { favoriteSessionIds: ["s1"] });
			const readded = await env.registry.create(env.projectDir);
			assert.equal(readded.id, env.created.id);
			assert.deepEqual((await env.registry.archivedWorkspaces()).archivedWorkspaces, []);

			assert.equal(
				env.harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_workspaces").length,
				wsOpenBefore,
				"停用第三方调用方后 workspaces 域不得被重开",
			);
			assert.equal(
				env.harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_favorites").length,
				favOpenBefore,
				"停用第三方调用方后 favorites 域不得被重开",
			);
		} finally {
			await amFiber.dispose();
		}
	} finally {
		await env.cleanup();
	}
});

test("场景 C1: storageDomain 服务卸载并重挂新实例后，两个域正常重建且数据不丢", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-am-issue155-sd-"));
	const projectDir = join(root, "proj");
	await mkdir(projectDir);
	const workspaceHarness = createStorageHarness();
	const pluginHarness = createStorageHarness();
	const ctx = new Context();
	const workspaceFacility = workspaceHarness.createFacility();
	let pluginFacility = pluginHarness.createFacility();

	const createRoutedStorage = (targetPluginFacility) => ({
		open: (spec) => (
			spec.name === "archive_manager_workspaces" || spec.name === "archive_manager_favorites"
				? targetPluginFacility.open(spec)
				: workspaceFacility.open(spec)
		),
	});

	const mountStorage = (targetPluginFacility) => ctx.plugin({
		name: "storage-domain-provider",
		apply(sCtx) {
			sCtx.provide("storageDomain", createRoutedStorage(targetPluginFacility));
			return async () => {
				await targetPluginFacility.closeAll();
			};
		},
	});

	let storageFiber = mountStorage(pluginFacility);
	await storageFiber;
	const sessionHeader = { version: 0, id: "s1", cwd: projectDir, createdAt: 1, isSeeded: false };
	const liveSession = { id: "s1", header: sessionHeader };
	ctx.provide("sessionPersistence", {
		list: async () => [{ header: sessionHeader }],
		stat: async (id) => (id === "s1" ? { size: 1 } : undefined),
	});
	ctx.provide("sessions", { list: () => [liveSession], get: (id) => (id === "s1" ? liveSession : undefined) });
	ctx.provide("typert", { register: () => () => {} });

	const registry = new WorkspaceRegistry(ctx);
	await registry[Service.init]();
	const created = await registry.create(projectDir);
	const amFiber = ctx.plugin({ name: "archive-manager-host", apply, inject });
	await amFiber;
	await tick();

	try {
		await registry.archiveWorkspace({ workspaceId: created.id });
		await registry.setSessionFavorite({ sessionId: "s1", favorite: true });

		// 卸载插件域对应的 storageDomain 并重新挂载一个全新实例（官方 workspace 域保持打开）
		await storageFiber.dispose();
		await tick();
		pluginFacility = pluginHarness.createFacility();
		storageFiber = mountStorage(pluginFacility);
		await storageFiber;
		await tick();

		assert.deepEqual(
			(await registry.archivedWorkspaces()).archivedWorkspaces.map((item) => item.workspaceId),
			[created.id],
		);
		assert.deepEqual(await registry.favoriteSessions(), { favoriteSessionIds: ["s1"] });
		const readded = await registry.create(projectDir);
		assert.equal(readded.id, created.id);
		assert.deepEqual((await registry.archivedWorkspaces()).archivedWorkspaces, []);
	} finally {
		await amFiber.dispose();
		await storageFiber.dispose();
		await workspaceFacility.closeAll();
		await rm(root, { recursive: true, force: true });
	}
});

test("场景 C2: 外部 facility.closeAll() 后无需手工清缓存即可自动重开且数据不丢", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-am-issue155-c2-"));
	const projectDir = join(root, "proj");
	await mkdir(projectDir);
	const workspaceHarness = createStorageHarness();
	const pluginHarness = createStorageHarness();
	const workspaceFacility = workspaceHarness.createFacility();
	const pluginFacility = pluginHarness.createFacility();
	const ctx = new Context();
	ctx.provide("storageDomain", {
		open: (spec) => (
			spec.name === "archive_manager_workspaces" || spec.name === "archive_manager_favorites"
				? pluginFacility.open(spec)
				: workspaceFacility.open(spec)
		),
	});
	const sessionHeader = { version: 0, id: "s1", cwd: projectDir, createdAt: 1, isSeeded: false };
	const liveSession = { id: "s1", header: sessionHeader };
	ctx.provide("sessionPersistence", {
		list: async () => [{ header: sessionHeader }],
		stat: async (id) => (id === "s1" ? { size: 1 } : undefined),
	});
	ctx.provide("sessions", { list: () => [liveSession], get: (id) => (id === "s1" ? liveSession : undefined) });
	ctx.provide("typert", { register: () => () => {} });
	const registry = new WorkspaceRegistry(ctx);
	await registry[Service.init]();
	const created = await registry.create(projectDir);
	const amFiber = ctx.plugin({ name: "archive-manager-host", apply, inject });
	await amFiber;
	await tick();
	try {
		await registry.archiveWorkspace({ workspaceId: created.id });
		await registry.setSessionFavorite({ sessionId: "s1", favorite: true });

		await pluginFacility.closeAll();

		assert.deepEqual(
			(await registry.archivedWorkspaces()).archivedWorkspaces.map((item) => item.workspaceId),
			[created.id],
		);
		assert.deepEqual(await registry.favoriteSessions(), { favoriteSessionIds: ["s1"] });
		const readded = await registry.create(projectDir);
		assert.equal(readded.id, created.id);
		assert.deepEqual((await registry.archivedWorkspaces()).archivedWorkspaces, []);
	} finally {
		await amFiber.dispose();
		await pluginFacility.closeAll();
		await workspaceFacility.closeAll();
		await rm(root, { recursive: true, force: true });
	}
});

test("场景 C3: 插件卸载期间存在 in-flight open()，迟到 resolve 后立即关闭不泄漏且不污染新挂载", async () => {
	const firstWsOpenGate = createDeferred();
	const firstFavOpenGate = createDeferred();
	const wsOpenStarted = createDeferred();
	const favOpenStarted = createDeferred();
	let wsOpenCount = 0;
	let favOpenCount = 0;
	const env = await setupHostEnv({
		openGateFor(name) {
			if (name === "archive_manager_workspaces") {
				wsOpenCount += 1;
				if (wsOpenCount === 1) {
					wsOpenStarted.resolve();
					return firstWsOpenGate.promise;
				}
			}
			if (name === "archive_manager_favorites") {
				favOpenCount += 1;
				if (favOpenCount === 1) {
					favOpenStarted.resolve();
					return firstFavOpenGate.promise;
				}
			}
			return undefined;
		},
	});
	try {
		const fiber1 = await env.enableArchiveManager();
		// 使用 ReadOnly 入口并发发起两个 open()，避免被 enqueueOperation 串行化挡住第二个 open()
		const wsCall = env.registry.archivedWorkspacesReadOnly();
		const favCall = env.registry.favoriteSessionsReadOnly();
		await Promise.all([wsOpenStarted.promise, favOpenStarted.promise]);

		// 确保两个 open 均已进入 in-flight
		assert.equal(wsOpenCount, 1);
		assert.equal(favOpenCount, 1);

		// 在 open 尚未 resolve 时触发卸载，再立刻重新挂载并调用
		const disposePromise = fiber1.dispose();
		await tick();
		const fiber2 = await env.enableArchiveManager();
		const nextWsCall = env.registry.archivedWorkspaces();
		const nextFavCall = env.registry.favoriteSessions();

		// 先挂上断言监听再放行第一代迟到的 open，避免产生瞬时 unhandled warning
		const wsRejected = assert.rejects(wsCall, (error) => error?.code === "closed");
		const favRejected = assert.rejects(favCall, (error) => error?.code === "closed");
		firstWsOpenGate.resolve();
		firstFavOpenGate.resolve();

		await disposePromise;
		await wsRejected;
		await favRejected;

		// 新挂载等待迟到句柄关闭后成功打开，不撞 already-open
		assert.deepEqual(await nextWsCall, { archivedWorkspaces: [] });
		assert.deepEqual(await nextFavCall, { favoriteSessionIds: [] });

		const wsCloses = env.harness.events.filter((e) => e.type === "close-done" && e.name === "archive_manager_workspaces");
		const favCloses = env.harness.events.filter((e) => e.type === "close-done" && e.name === "archive_manager_favorites");
		assert.equal(wsCloses.length >= 1, true, "迟到的 workspaces 句柄必须被关闭");
		assert.equal(favCloses.length >= 1, true, "迟到的 favorites 句柄必须被关闭");

		await fiber2.dispose();
	} finally {
		await env.cleanup();
	}
});

test("场景 D: 异步 close() 排空窗口内立即重挂并调用，等待旧代关闭后重开且不撞 already-open", async () => {
	const wsCloseGate = createDeferred();
	const favCloseGate = createDeferred();
	const wsCloseStarted = createDeferred();
	const favCloseStarted = createDeferred();
	let wsCloseHit = false;
	let favCloseHit = false;
	const env = await setupHostEnv({
		closeGateFor(name) {
			if (name === "archive_manager_workspaces" && !wsCloseHit) {
				wsCloseHit = true;
				wsCloseStarted.resolve();
				return wsCloseGate.promise;
			}
			if (name === "archive_manager_favorites" && !favCloseHit) {
				favCloseHit = true;
				favCloseStarted.resolve();
				return favCloseGate.promise;
			}
			return undefined;
		},
	});
	try {
		const fiber1 = await env.enableArchiveManager();
		await env.registry.archiveWorkspace({ workspaceId: env.created.id });
		await env.registry.setSessionFavorite({ sessionId: "s1", favorite: true });

		// 开始卸载，但让 close() 卡在异步排空阶段（此时 disposing=true, closed=false）
		const disposePromise = fiber1.dispose();
		await Promise.race([
			Promise.all([wsCloseStarted.promise, favCloseStarted.promise]),
			new Promise((_, reject) => setTimeout(() => reject(new Error("卸载插件后未触发域 close()")), 300)),
		]);

		// 立即重新挂载并发起调用，此时旧代尚未 close-done，新代必须等待旧代排空后才 open
		const fiber2 = await env.enableArchiveManager();
		const wsPromise = env.registry.archivedWorkspaces();
		const favPromise = env.registry.favoriteSessions();
		await tick();

		const wsOpenCountBeforeRelease = env.harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_workspaces").length;
		const favOpenCountBeforeRelease = env.harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_favorites").length;
		assert.equal(wsOpenCountBeforeRelease, 1, "旧代 close 未完成前不得提前重开 workspaces 域");
		assert.equal(favOpenCountBeforeRelease, 1, "旧代 close 未完成前不得提前重开 favorites 域");

		// 释放第一代的 close() 排空门控
		wsCloseGate.resolve();
		favCloseGate.resolve();
		await disposePromise;

		assert.deepEqual(
			(await wsPromise).archivedWorkspaces.map((item) => item.workspaceId),
			[env.created.id],
		);
		assert.deepEqual(await favPromise, { favoriteSessionIds: ["s1"] });
		await fiber2.dispose();
	} finally {
		wsCloseGate.resolve();
		favCloseGate.resolve();
		await env.cleanup();
	}
});

test("场景 E: 正常对照与 ArchiveWorkspaceRegistry 子类入口隔离调用方 fiber", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-am-issue155-sub-"));
	const projectDir = join(root, "proj");
	await mkdir(projectDir);
	const harness = createStorageHarness();
	const ctx = new Context();
	const facility = harness.createFacility();
	ctx.provide("storageDomain", facility);
	const sessionHeader = { version: 0, id: "s1", cwd: projectDir, createdAt: 1, isSeeded: false };
	const liveSession = { id: "s1", header: sessionHeader };
	ctx.provide("sessionPersistence", {
		list: async () => [{ header: sessionHeader }],
		stat: async (id) => (id === "s1" ? { size: 1 } : undefined),
	});
	ctx.provide("sessions", { list: () => [liveSession], get: (id) => (id === "s1" ? liveSession : undefined) });
	ctx.provide("typert", { register: () => () => {} });

	const registry = new ArchiveWorkspaceRegistry(ctx);
	await registry[Service.init]();
	const created = await registry.create(projectDir);

	try {
		const callerFiber = ctx.plugin({
			name: "subclass-caller-plugin",
			inject: ["workspaceRegistry"],
			async apply(callerCtx) {
				await callerCtx.workspaceRegistry.archiveWorkspace({ workspaceId: created.id });
				await callerCtx.workspaceRegistry.setSessionFavorite({ sessionId: "s1", favorite: true });
			},
		});
		await callerFiber;
		await tick();

		const isPluginDomain = (name) => name === "archive_manager_workspaces" || name === "archive_manager_favorites";
		const closeCountBefore = harness.events.filter((e) => (e.type === "close-start" || e.type === "close-done") && isPluginDomain(e.name)).length;
		const wsOpenBefore = harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_workspaces").length;
		const favOpenBefore = harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_favorites").length;
		assert.equal(wsOpenBefore, 1);
		assert.equal(favOpenBefore, 1);

		await callerFiber.dispose();
		await tick();

		assert.equal(
			harness.events.filter((e) => (e.type === "close-start" || e.type === "close-done") && isPluginDomain(e.name)).length,
			closeCountBefore,
			"子类入口停用调用方 fiber 不得关闭插件存储域",
		);

		assert.deepEqual(
			(await registry.archivedWorkspaces()).archivedWorkspaces.map((item) => item.workspaceId),
			[created.id],
		);
		assert.deepEqual(await registry.favoriteSessions(), { favoriteSessionIds: ["s1"] });

		assert.equal(
			harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_workspaces").length,
			wsOpenBefore,
			"子类入口停用调用方 fiber 后 workspaces 域不得被重开",
		);
		assert.equal(
			harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_favorites").length,
			favOpenBefore,
			"子类入口停用调用方 fiber 后 favorites 域不得被重开",
		);

		// 兼容 direct closeAll + manual clear favoriteDomainPromise
		await facility.closeAll();
		registry.favoriteDomainPromise = undefined;
		assert.deepEqual(await registry.favoriteSessions(), { favoriteSessionIds: ["s1"] });
		assert.deepEqual(
			(await registry.archivedWorkspaces()).archivedWorkspaces.map((item) => item.workspaceId),
			[created.id],
		);
	} finally {
		await facility.closeAll();
		await rm(root, { recursive: true, force: true });
	}
});

test("写操作遇 closed 后单次重试且不丢不重（setSessionFavorite / archiveWorkspace）", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-am-issue155-write-retry-"));
	const projectDir = join(root, "proj");
	await mkdir(projectDir);
	const workspaceHarness = createStorageHarness();
	const pluginHarness = createStorageHarness();
	const workspaceFacility = workspaceHarness.createFacility();
	const pluginFacility = pluginHarness.createFacility();
	const ctx = new Context();
	ctx.provide("storageDomain", {
		open: (spec) => (
			spec.name === "archive_manager_workspaces" || spec.name === "archive_manager_favorites"
				? pluginFacility.open(spec)
				: workspaceFacility.open(spec)
		),
	});
	const sessionHeader = { version: 0, id: "s1", cwd: projectDir, createdAt: 1, isSeeded: false };
	const liveSession = { id: "s1", header: sessionHeader };
	ctx.provide("sessionPersistence", {
		list: async () => [{ header: sessionHeader }],
		stat: async (id) => (id === "s1" ? { size: 1 } : undefined),
	});
	ctx.provide("sessions", { list: () => [liveSession], get: (id) => (id === "s1" ? liveSession : undefined) });
	ctx.provide("typert", { register: () => () => {} });
	const registry = new WorkspaceRegistry(ctx);
	await registry[Service.init]();
	const created = await registry.create(projectDir);
	const amFiber = ctx.plugin({ name: "archive-manager-host", apply, inject });
	await amFiber;
	await tick();
	try {
		// 预热打开两个域句柄
		assert.deepEqual((await registry.archivedWorkspaces()).archivedWorkspaces, []);
		assert.deepEqual((await registry.favoriteSessions()).favoriteSessionIds, []);

		const favWrite = registry.setSessionFavorite({ sessionId: "s1", favorite: true });
		await pluginFacility.closeAll();
		assert.deepEqual(await favWrite, { favoriteSessionIds: ["s1"] });
		assert.equal(pluginHarness.setGlobalCounts.get("archive_manager_favorites"), 1);
		assert.equal(
			pluginHarness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_favorites").length,
			2,
		);

		const wsWrite = registry.archiveWorkspace({ workspaceId: created.id });
		await pluginFacility.closeAll();
		const wsResult = await wsWrite;
		assert.deepEqual(wsResult.archivedWorkspaces.map((item) => item.workspaceId), [created.id]);
		assert.equal(pluginHarness.setGlobalCounts.get("archive_manager_workspaces"), 1);
		assert.equal(
			pluginHarness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_workspaces").length,
			2,
		);
	} finally {
		await amFiber.dispose();
		await pluginFacility.closeAll();
		await workspaceFacility.closeAll();
		await rm(root, { recursive: true, force: true });
	}
});

test("重试上限: 持续抛 closed 仅重试一次并抛出，非 closed 错误不重试", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-am-issue155-retry-cap-"));
	const projectDir = join(root, "proj");
	await mkdir(projectDir);
	const workspaceHarness = createStorageHarness();
	const workspaceFacility = workspaceHarness.createFacility();
	const counts = {
		wsOpen: 0,
		wsGet: 0,
		favOpen: 0,
		favGet: 0,
	};
	let mode = "closed";
	const makeFailingDomain = (name, incGet) => ({
		name,
		global: {
			get() {
				incGet();
				if (mode === "closed") {
					throw Object.assign(new Error(`domain '${name}' is closed`), { code: "closed" });
				}
				throw new Error("boom non-closed");
			},
			set: async () => {},
		},
		table: () => { throw new Error("unexpected table access"); },
		close: async () => {},
	});
	const ctx = new Context();
	ctx.provide("storageDomain", {
		open: async (spec) => {
			if (spec.name === "archive_manager_workspaces") {
				counts.wsOpen += 1;
				return makeFailingDomain(spec.name, () => { counts.wsGet += 1; });
			}
			if (spec.name === "archive_manager_favorites") {
				counts.favOpen += 1;
				return makeFailingDomain(spec.name, () => { counts.favGet += 1; });
			}
			return workspaceFacility.open(spec);
		},
	});
	ctx.provide("sessionPersistence", { list: async () => [], stat: async () => undefined });
	ctx.provide("sessions", { list: () => [], get: () => undefined });
	ctx.provide("typert", { register: () => () => {} });
	const registry = new WorkspaceRegistry(ctx);
	await registry[Service.init]();
	const amFiber = ctx.plugin({ name: "archive-manager-host", apply, inject });
	await amFiber;
	await tick();
	try {
		await assert.rejects(() => registry.archivedWorkspaces(), (error) => error?.code === "closed");
		assert.equal(counts.wsOpen, 2);
		assert.equal(counts.wsGet, 2);

		await assert.rejects(() => registry.favoriteSessions(), (error) => error?.code === "closed");
		assert.equal(counts.favOpen, 2);
		assert.equal(counts.favGet, 2);

		mode = "other";
		// 清除前一个用例缓存的句柄，确保非 closed 子用例独立触发一次新的 open()
		registry.archivedWorkspacesDomainPromise = undefined;
		registry.favoriteDomainPromise = undefined;
		counts.wsOpen = 0;
		counts.wsGet = 0;
		counts.favOpen = 0;
		counts.favGet = 0;
		await assert.rejects(() => registry.archivedWorkspaces(), /boom non-closed/);
		assert.equal(counts.wsOpen, 1);
		assert.equal(counts.wsGet, 1);

		await assert.rejects(() => registry.favoriteSessions(), /boom non-closed/);
		assert.equal(counts.favOpen, 1);
		assert.equal(counts.favGet, 1);
	} finally {
		await amFiber.dispose();
		await workspaceFacility.closeAll();
		await rm(root, { recursive: true, force: true });
	}
});

test("P3-1 回归: 卸载时已排队的业务调用稳定抛 code=closed 而非 TypeError", async () => {
	const wsOpenGate = createDeferred();
	const wsOpenStarted = createDeferred();
	let wsOpenCount = 0;
	const env = await setupHostEnv({
		openGateFor(name) {
			if (name === "archive_manager_workspaces") {
				wsOpenCount += 1;
				if (wsOpenCount === 1) {
					wsOpenStarted.resolve();
					return wsOpenGate.promise;
				}
			}
			return undefined;
		},
	});
	try {
		const fiber = await env.enableArchiveManager();
		const first = env.registry.archivedWorkspaces();
		await wsOpenStarted.promise;

		const queuedCalls = [
			env.registry.archivedWorkspaces(),
			env.registry.archiveWorkspace({ workspaceId: env.created.id }),
			env.registry.unarchiveWorkspace({ workspaceId: env.created.id }),
			env.registry.unarchiveWorkspaceIfArchived(env.created.id),
			env.registry.favoriteSessions(),
			env.registry.setSessionFavorite({ sessionId: "s1", favorite: true }),
		];

		// 在排队回调尚未执行前触发卸载
		const disposePromise = fiber.dispose();
		wsOpenGate.resolve();
		await disposePromise;

		const firstRejected = assert.rejects(first, (error) => error?.code === "closed");
		await firstRejected;
		for (const call of queuedCalls) {
			await assert.rejects(call, (error) => !(error instanceof TypeError) && error?.code === "closed");
		}
	} finally {
		wsOpenGate.resolve();
		await env.cleanup();
	}
});

test("P3-2 回归: close() 拒绝时 dispose 不 reject、无 unhandledRejection 且记录警告日志", async () => {
	const warnings = [];
	const unhandled = [];
	const onUnhandled = (reason) => { unhandled.push(reason); };
	process.on("unhandledRejection", onUnhandled);
	const env = await setupHostEnv({
		closeErrorFor(name) {
			if (name === "archive_manager_workspaces") return new Error("ws close disk boom");
			if (name === "archive_manager_favorites") return new Error("fav close disk boom");
			return undefined;
		},
	});
	const originalWarn = env.ctx.logger.warn.bind(env.ctx.logger);
	env.ctx.logger.warn = (...args) => {
		warnings.push(args.map(String).join(" "));
	};
	try {
		const fiber = await env.enableArchiveManager();
		await env.registry.archivedWorkspaces();
		await env.registry.favoriteSessions();

		await assert.doesNotReject(() => fiber.dispose());
		await tick();

		assert.equal(unhandled.length, 0, "close 拒绝不得产生 unhandledRejection");
		assert.equal(
			warnings.some((w) => w.includes("archive_manager_workspaces") && w.includes("ws close disk boom")),
			true,
			`应记录 workspaces close 警告，实际: ${JSON.stringify(warnings)}`,
		);
		assert.equal(
			warnings.some((w) => w.includes("archive_manager_favorites") && w.includes("fav close disk boom")),
			true,
			`应记录 favorites close 警告，实际: ${JSON.stringify(warnings)}`,
		);
	} finally {
		env.ctx.logger.warn = originalWarn;
		process.off("unhandledRejection", onUnhandled);
		// DomainImpl.close() 会缓存失败的 disposal，清理阶段吞掉预期的 close 拒绝以避免遮蔽断言结果。
		await env.cleanup().catch(() => {});
		await rm(env.root, { recursive: true, force: true });
	}
});

test("延迟 storageDomain 就绪窗口: await fiber 后立即可用，服务暂缺期间报错且恢复后可用", async () => {
	const root = await mkdtemp(join(tmpdir(), "dsh-am-issue155-delayed-sd-"));
	const projectDir = join(root, "proj");
	await mkdir(projectDir);
	const workspaceHarness = createStorageHarness();
	const pluginHarness = createStorageHarness();
	const workspaceFacility = workspaceHarness.createFacility();
	let pluginFacility = pluginHarness.createFacility();
	const ctx = new Context();

	const mountStorage = (targetPluginFacility) => ctx.plugin({
		name: "storage-domain-delayed-provider",
		apply(sCtx) {
			sCtx.provide("storageDomain", {
				open: (spec) => (
					spec.name === "archive_manager_workspaces" || spec.name === "archive_manager_favorites"
						? targetPluginFacility.open(spec)
						: workspaceFacility.open(spec)
				),
			});
			return async () => {
				await targetPluginFacility.closeAll();
			};
		},
	});

	let storageFiber = mountStorage(pluginFacility);
	await storageFiber;
	const sessionHeader = { version: 0, id: "s1", cwd: projectDir, createdAt: 1, isSeeded: false };
	const liveSession = { id: "s1", header: sessionHeader };
	ctx.provide("sessionPersistence", {
		list: async () => [{ header: sessionHeader }],
		stat: async (id) => (id === "s1" ? { size: 1 } : undefined),
	});
	ctx.provide("sessions", { list: () => [liveSession], get: (id) => (id === "s1" ? liveSession : undefined) });
	ctx.provide("typert", { register: () => () => {} });

	const registry = new WorkspaceRegistry(ctx);
	await registry[Service.init]();
	const created = await registry.create(projectDir);

	// 故意不在 await fiber 后等待 tick()，验证延迟 inject 窗口内业务立即可用
	const amFiber = ctx.plugin({ name: "archive-manager-host", apply, inject });
	await amFiber;
	try {
		await registry.archiveWorkspace({ workspaceId: created.id });
		await registry.setSessionFavorite({ sessionId: "s1", favorite: true });
		await tick();

		// 暂时卸载 storageDomain 服务
		await storageFiber.dispose();
		await tick();
		await assert.rejects(() => registry.archivedWorkspaces(), /storageDomain service is unavailable/);
		await assert.rejects(() => registry.favoriteSessions(), /storageDomain service is unavailable/);

		// 恢复 storageDomain 后正常重开且数据不丢
		pluginFacility = pluginHarness.createFacility();
		storageFiber = mountStorage(pluginFacility);
		await storageFiber;
		await tick();

		assert.deepEqual(
			(await registry.archivedWorkspaces()).archivedWorkspaces.map((item) => item.workspaceId),
			[created.id],
		);
		assert.deepEqual(await registry.favoriteSessions(), { favoriteSessionIds: ["s1"] });
	} finally {
		await amFiber.dispose();
		await storageFiber.dispose();
		await workspaceFacility.closeAll();
		await rm(root, { recursive: true, force: true });
	}
});

test("P3-3 回归: 外部清空 favoriteDomainPromise 镜像遇并发在途 open() 时两侧均正常完成且串行关闭重开", async () => {
	const firstFavOpenGate = createDeferred();
	const firstFavOpenStarted = createDeferred();
	let favOpenCount = 0;
	const env = await setupHostEnv({
		openGateFor(name) {
			if (name === "archive_manager_favorites") {
				favOpenCount += 1;
				if (favOpenCount === 1) {
					firstFavOpenStarted.resolve();
					return firstFavOpenGate.promise;
				}
			}
			return undefined;
		},
	});
	try {
		const fiber = await env.enableArchiveManager();
		const call1 = env.registry.favoriteSessionsReadOnly();
		await firstFavOpenStarted.promise;

		// 模拟外部测试/代码清空缓存镜像，并同时发起第二个并发调用
		env.registry.favoriteDomainPromise = undefined;
		const call2 = env.registry.favoriteSessionsReadOnly();
		await tick();

		const favOpensBeforeRelease = env.harness.events.filter((e) => e.type === "open-start" && e.name === "archive_manager_favorites").length;
		assert.equal(favOpensBeforeRelease, 1, "旧在途 open 尚未释放前不得提前发起第二次 open");

		firstFavOpenGate.resolve();
		assert.deepEqual(await call1, { favoriteSessionIds: [] });
		assert.deepEqual(await call2, { favoriteSessionIds: [] });

		const firstOpenIdx = env.harness.events.findIndex((e) => e.type === "open-start" && e.name === "archive_manager_favorites");
		const firstCloseIdx = env.harness.events.findIndex((e) => e.type === "close-done" && e.name === "archive_manager_favorites");
		const secondOpenIdx = env.harness.events.findIndex((e, idx) => idx > firstOpenIdx && e.type === "open-start" && e.name === "archive_manager_favorites");
		assert.ok(firstOpenIdx >= 0 && firstCloseIdx > firstOpenIdx && secondOpenIdx > firstCloseIdx, "旧句柄必须先 close-done 再重开第二个句柄");

		await fiber.dispose();
	} finally {
		firstFavOpenGate.resolve();
		await env.cleanup();
	}
});

test("installArchiveWorkspace 卸载时按原描述符还原预存的域 Promise 属性", async () => {
	const env = await setupHostEnv();
	const preWsPromise = Promise.resolve("sentinel-ws");
	const preFavPromise = Promise.resolve("sentinel-fav");
	Object.defineProperty(env.registry, "archivedWorkspacesDomainPromise", {
		value: preWsPromise,
		writable: true,
		enumerable: false,
		configurable: true,
	});
	Object.defineProperty(env.registry, "favoriteDomainPromise", {
		value: preFavPromise,
		writable: true,
		enumerable: true,
		configurable: true,
	});
	const beforeWs = Object.getOwnPropertyDescriptor(env.registry, "archivedWorkspacesDomainPromise");
	const beforeFav = Object.getOwnPropertyDescriptor(env.registry, "favoriteDomainPromise");
	try {
		const uninstall = installArchiveWorkspace(env.registry, { ownerCtx: env.ctx });
		assert.deepEqual((await env.registry.archivedWorkspaces()).archivedWorkspaces, []);
		assert.deepEqual((await env.registry.favoriteSessions()).favoriteSessionIds, []);
		assert.notEqual(env.registry.archivedWorkspacesDomainPromise, preWsPromise);
		assert.notEqual(env.registry.favoriteDomainPromise, preFavPromise);

		await uninstall();
		assert.deepEqual(Object.getOwnPropertyDescriptor(env.registry, "archivedWorkspacesDomainPromise"), beforeWs);
		assert.deepEqual(Object.getOwnPropertyDescriptor(env.registry, "favoriteDomainPromise"), beforeFav);
	} finally {
		await env.cleanup();
	}
});
