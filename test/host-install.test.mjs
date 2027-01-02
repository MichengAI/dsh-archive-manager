// 生产装配路径（cordis.patch.yml 的 archive-manager-host）自测：
// 官方 workspace / sessionProjectionCache 保持运行，归档能力直接装到它们的实例上，
// 并须经真实 typert registry + api-gateway 派发。停用后官方实例必须恢复原样。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Service } from "@deepseek-ai/cordis";
import { TypertRegistry } from "@deepseek-ai/dsh-typert-registry";
import { TypertGatewayService } from "@deepseek-ai/dsh-api-gateway";
import { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { SessionProjectionCache } from "@deepseek-ai/dsh-session-projection-cache";
import { sessionDir } from "@deepseek-ai/dsh-spill-local";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";
import { apply, inject } from "../lib/host-install.js";
import { cleanSessionSpill } from "../lib/workspace.js";
import { gatewayCall } from "./helpers/gateway-peer.mjs";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 归档入口对网关暴露的全部方法；内部删除与索引清理方法不得成为 RPC。 */
const ARCHIVE_ENDPOINTS = [
	"archiveWorkspace",
	"archivedSessionMetadata",
	"archivedWorkspaces",
	"cleanDeletedWorkspaces",
	"cleanOrphanSubagents",
	"deleteArchivedSessions",
	"deleteManagedSession",
	"diagnoseDeletedWorkspaces",
	"diagnoseOrphanSubagents",
	"diagnoseReattachableWorkspaces",
	"diagnoseSessionCaches",
	"favoriteSessions",
	"moveSessionToWorkspace",
	"previewArchivedSession",
	"rebuildSessionCaches",
	"restoreWorkspaceHistory",
	"searchArchivedContent",
	"searchSessionContent",
	"setSessionFavorite",
	"unarchiveSession",
	"unarchiveWorkspace",
];

/** Map 支撑的存储域表 + 全局状态，满足 storage-domain 契约。 */
function fakeDomain() {
	const state = { initialized: true, favoriteSessionIds: [], workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
	const tables = new Map();
	const getTable = (name = "workspaces") => {
		let table = tables.get(name);
		if (!table) {
			const records = new Map();
			table = {
				get size() { return records.size; },
				get: (id) => records.get(id),
				has: (id) => records.has(id),
				entries: () => records.entries(),
				keys: () => records.keys(),
				values: () => records.values(),
				put: async (id, value) => { records.set(id, value); },
				delete: async (id) => records.delete(id),
				deleteMany: async (ids) => {
					for (const id of ids) records.delete(id);
				},
				update: async (id, change) => {
					const next = change(records.get(id));
					records.set(id, next);
					return next;
				},
			};
			tables.set(name, table);
		}
		return table;
	};
	return {
		table: getTable,
		global: { get: () => state, set: async (next) => { Object.assign(state, next); } },
		close() {},
	};
}

/**
 * 装配官方 workspace + 投影缓存 + 真实网关，并给出与宿主一致的插件开关。
 * `enable` 走 `ctx.plugin`，因此 `ctx.effect` 都挂在插件 fiber 上，停用即整体撤回。
 */
async function mountOfficialHost({ fileUploads } = {}) {
	const ctx = new Context();
	ctx.provide("storageDomain", { open: async () => fakeDomain() });
	ctx.provide("sessionPersistence", { list: async () => [], stat: async () => undefined });
	ctx.provide("sessionData", { open: async () => undefined });
	ctx.provide("sessionProjections", {});
	ctx.provide("sessions", { list: () => [], get: () => undefined });
	if (fileUploads !== undefined) ctx.provide("fileUploads", fileUploads);
	const registry = new WorkspaceRegistry(ctx);
	await registry[Service.init]();
	const cache = new SessionProjectionCache(ctx, { writeEveryEvents: 200, writeIntervalMs: 5000 });
	await cache[Service.init]();
	let captured;
	ctx.provide("connection", {
		rpc: {
			intercept(channel, matches, handler, options) {
				captured = { channel, matches, handler, options };
				return () => {};
			},
		},
	});
	new TypertRegistry(ctx);
	new TypertGatewayService(ctx);
	await tick();
	assert.ok(captured, "网关必须在 /api 上注册拦截器");
	/** 经真实网关调用一个端点，返回业务结果或稳定失败码。 */
	const call = async (endpoint, args) => {
		const outcome = await gatewayCall(captured.handler, endpoint, args);
		return outcome.ok ? { ok: true, value: outcome.value } : { ok: false, code: outcome.error?.code };
	};
	const enable = async () => {
		const fiber = ctx.plugin({ name: "archive-manager-host", apply, inject });
		await fiber;
		// cordis@4.3.1-alpha.3 起 Fiber 带 then()，async 函数直接 return fiber 会被 Promise 解包为 undefined。
		return { dispose: () => fiber.dispose() };
	};
	return { ctx, registry, cache, captured, call, enable };
}

test("安装入口不包装官方投影缓存写入方法，也不安装删除墓碑 API", async () => {
	assert.equal(inject.includes("sessionProjectionCache"), false);
	const host = await mountOfficialHost();
	const originalWrite = host.cache.write;
	const originalPut = host.cache.put;
	const originalTable = host.cache.requireTable();
	const fiber = await host.enable();
	try {
		assert.equal(host.cache.write, originalWrite);
		assert.equal(host.cache.put, originalPut);
		assert.equal(host.cache.requireTable(), originalTable);
		assert.equal(host.cache.delete, undefined);
		assert.equal(host.cache.whenIdle, undefined);
		assert.equal(host.cache.clearTombstone, undefined);
	} finally {
		await fiber.dispose();
	}
});


test("启用和重新启用不打开历史缓存域，也不核验会话日志", async () => {
	const host = await mountOfficialHost();
	const officialTable = host.cache.table;
	const originalWrite = host.cache.write;
	const originalPut = host.cache.put;
	const opened = [];
	let reads = 0;
	host.ctx.storageDomain.open = async (spec) => {
		opened.push(spec.name);
		return fakeDomain();
	};
	host.ctx.sessionPersistence.stat = async () => { reads += 1; throw new Error("启用时不应读取会话"); };
	host.ctx.sessionPersistence.open = async () => { reads += 1; throw new Error("启用时不应打开日志"); };
	for (let activation = 0; activation < 2; activation += 1) {
		const fiber = await host.enable();
		try {
			assert.equal(host.cache.table, officialTable);
			assert.equal(host.cache.write, originalWrite);
			assert.equal(host.cache.put, originalPut);
			assert.equal(host.cache.delete, undefined);
			assert.deepEqual(opened, [], "启用不扫描任何历史缓存域");
			assert.equal(reads, 0);
		} finally { await fiber.dispose(); }
		assert.equal(host.cache.write, originalWrite);
		assert.equal(host.cache.put, originalPut);
	}
});

test("归档能力经真实网关从官方 workspace 实例派发", async () => {
	const host = await mountOfficialHost();
	const { registry, cache, captured, call } = host;
	const created = await registry.create(process.cwd());
	const officialTable = cache.table;
	assert.equal(captured.matches("workspaceRegistry/archivedSessionMetadata"), false, "未安装时不得认领归档端点");

	const fiber = await host.enable();
	// 绑定必须落在网关比较的原始实例上，否则派发一律 gateway/binding-invalid。
	const binding = Reflect.get(registry, "typertRemote");
	assert.equal(Reflect.get(binding, "service"), registry);
	assert.equal(Reflect.get(binding, "serviceKey"), "workspaceRegistry");
	assert.equal(Reflect.get(binding, "namespace"), "workspaceRegistry");
	assert.equal(captured.matches("workspaceRegistry/archivedSessionMetadata"), true);
	assert.equal(captured.matches("workspaceRegistry/diagnoseDeletedWorkspaces"), true);
	assert.equal(captured.matches("workspaceRegistry/diagnoseOrphanSubagents"), true);
	// 暴露面必须与子类入口一致：只有归档方法，内部方法不得成为远程端点。
	assert.deepEqual(remoteMethods(registry).map((marker) => marker.method).sort(), ARCHIVE_ENDPOINTS);
	for (const internal of ["removeTranscriptDirectory", "cleanSpill", "deleteDescendants", "indexHeader", "deleteSessionCore"]) {
		assert.equal(captured.matches(`workspaceRegistry/${internal}`), false, `内部方法 ${internal} 不得成为远程端点`);
	}
	assert.deepEqual(await call("workspaceRegistry/archivedSessionMetadata", {}), { ok: true, value: { items: [] } });
	assert.deepEqual(await call("workspaceRegistry/favoriteSessions", {}), { ok: true, value: { favoriteSessionIds: [] } });
	assert.equal((await call("workspaceRegistry/diagnoseDeletedWorkspaces", {})).ok, true);
	assert.equal((await call("workspaceRegistry/diagnoseOrphanSubagents", {})).ok, true);
	assert.deepEqual(await call("workspaceRegistry/diagnoseSessionCaches", {}), { ok: true, value: { count: 0, items: [] } });
	assert.equal((await call("workspaceRegistry/rebuildSessionCaches", { input: { items: "invalid" } })).ok, false);
	assert.deepEqual(await call("workspaceRegistry/rebuildSessionCaches", { input: { items: [{ sessionId: "missing", identity: "stale" }] } }), { ok: true, value: { rebuiltSessionIds: [], skippedSessionIds: ["missing"], failures: [] } });
	assert.deepEqual(await call("workspaceRegistry/cleanDeletedWorkspaces", {}), { ok: true, value: { cleanedCwds: [], cleanedSessionIds: [], skippedCwds: [], failures: [] } });
	assert.equal((await call("workspaceRegistry/cleanDeletedWorkspaces", { target: { cwds: 123 } })).ok, false, "非法参数必须被网关干净拒绝");
	assert.deepEqual(await call("workspaceRegistry/cleanOrphanSubagents", {}), { ok: true, value: { cleanedSessionIds: [], skippedSessionIds: [], failures: [] } });
	assert.equal((await call("workspaceRegistry/cleanOrphanSubagents", { target: { sessionIds: 123 } })).ok, false, "非法参数必须被网关干净拒绝");
	assert.equal(cache.table, officialTable);

	await fiber.dispose();
	assert.equal(Reflect.get(registry, "typertRemote"), undefined, "卸下后不得留下绑定");
	assert.equal(cache.table, officialTable, "卸下后恢复官方投影表");
	assert.equal((await registry.create(process.cwd())).id, created.id, "卸下后官方实例仍能创建工作区");
});

test("停用后重新启用仍能派发归档端点", async () => {
	const host = await mountOfficialHost();
	const first = await host.enable();
	assert.deepEqual(await host.call("workspaceRegistry/archivedSessionMetadata", {}), { ok: true, value: { items: [] } });
	await first.dispose();
	assert.equal((await host.call("workspaceRegistry/archivedSessionMetadata", {})).ok, false);
	const second = await host.enable();
	assert.deepEqual(await host.call("workspaceRegistry/archivedSessionMetadata", {}), { ok: true, value: { items: [] } });
	await second.dispose();
	assert.equal(Reflect.get(host.registry, "typertRemote"), undefined);
});

test("物理删除直接清理官方缓存表，不安装墓碑写入守护", async () => {
	const host = await mountOfficialHost();
	const officialTable = host.cache.table;
	const officialPut = host.cache.put;
	const open = host.ctx.storageDomain.open;
	host.ctx.storageDomain.open = async () => { throw new Error("safe cache domain unavailable"); };
	await officialTable.put("stale", { rows: {} });
	const fiber = await host.enable();
	try {
		assert.equal(host.cache.table, officialTable, "安装不替换官方缓存表");
		assert.equal(typeof host.cache.delete, "undefined", "不添加缓存删除或墓碑 API");
		assert.deepEqual(await host.call("workspaceRegistry/deleteManagedSession", { sessionId: "stale" }), { ok: true, value: { deleted: true } });
		assert.equal(officialTable.has("stale"), false);
		await host.cache.put("deleted", { formatVersion: 4, createdAt: 1 }, {});
		assert.equal(officialTable.has("deleted"), true, "官方缓存写入不再被删除墓碑拦截");
	} finally {
		await fiber.dispose();
		host.ctx.storageDomain.open = open;
	}
	assert.equal(host.cache.put, officialPut);
	assert.equal(host.cache.table, officialTable);
	const reenabled = await host.enable();
	assert.equal(host.cache.table, officialTable, "重新启用仍使用官方域");
	await reenabled.dispose();
});

test("安装入口不改写文件上传服务，普通解析器仍可注册和注销", async () => {
	const uploads = {
		agentResolver: undefined,
		registerAgentResolver(resolve) {
			if (this.agentResolver !== undefined) throw new Error("file-upload: Agent resolver is already registered");
			this.agentResolver = resolve;
			return () => { if (this.agentResolver === resolve) this.agentResolver = undefined; };
		},
	};
	const register = uploads.registerAgentResolver;
	const host = await mountOfficialHost({ fileUploads: uploads });
	const fiber = await host.enable();
	try {
		assert.equal(uploads.registerAgentResolver, register, "归档安装不得包装宿主上传注册器");
		const next = () => "new";
		const dispose = uploads.registerAgentResolver(next);
		assert.equal(uploads.agentResolver, next);
		dispose();
		assert.equal(uploads.agentResolver, undefined);
	} finally {
		await fiber.dispose();
	}
});

test("远程注册失败回滚已安装的工作区与缓存扩展", async () => {
	const host = await mountOfficialHost();
	const table = host.cache.table;
	const path = host.registry.host.sessionPath;
	// 0.4.0-alpha.2 起宿主自带原型 deleteSession，回滚后须还原为安装前状态。
	const originalDeleteSession = host.registry.deleteSession;
	const hadOwnDeleteSession = Object.hasOwn(host.registry, "deleteSession");
	host.ctx.typert.register = () => { throw new Error("register failed"); };
	await assert.rejects(apply(host.ctx), /register failed/);
	assert.equal(host.cache.table, table);
	assert.equal(host.cache.delete, undefined);
	assert.equal(host.registry.deleteSession, originalDeleteSession);
	assert.equal(Object.hasOwn(host.registry, "deleteSession"), hadOwnDeleteSession);
	assert.equal(host.registry.host.sessionPath, path);
	assert.equal(Reflect.get(host.registry, "typertRemote"), undefined);
});

test("远程解绑失败也必须恢复工作区和缓存扩展", async () => {
	const host = await mountOfficialHost();
	const table = host.cache.table;
	const originalDeleteSession = host.registry.deleteSession;
	const hadOwnDeleteSession = Object.hasOwn(host.registry, "deleteSession");
	host.ctx.typert.register = () => () => { throw new Error("unbind failed"); };
	const dispose = await apply(host.ctx);
	await assert.rejects(dispose(), /unbind failed/);
	assert.equal(host.cache.table, table);
	assert.equal(host.cache.delete, undefined);
	assert.equal(host.registry.deleteSession, originalDeleteSession);
	assert.equal(Object.hasOwn(host.registry, "deleteSession"), hadOwnDeleteSession);
	assert.equal(Reflect.get(host.registry, "typertRemote"), undefined);
});

test("安装入口包装官方 create 以在重新添加目录时自动解除归档，停用后完整还原 create", async () => {
	const host = await mountOfficialHost();
	const originalCreate = host.registry.create;
	const created = await host.registry.create(process.cwd());
	const fiber = await host.enable();
	try {
		assert.notEqual(host.registry.create, originalCreate);
		await host.call("workspaceRegistry/archiveWorkspace", { input: { workspaceId: created.id } });
		assert.equal((await host.call("workspaceRegistry/archivedWorkspaces", {})).value.archivedWorkspaces.length, 1);
		const readded = await host.registry.create(process.cwd());
		assert.equal(readded.id, created.id);
		assert.deepEqual((await host.call("workspaceRegistry/archivedWorkspaces", {})).value.archivedWorkspaces, []);
	} finally {
		await fiber.dispose();
	}
	assert.equal(host.registry.create, originalCreate, "停用后必须还原官方 create 方法");
});

test("P2-9 回归: 安装入口按需挂载 4 个归档工具且不提供 archiveManagerV1，支持停用重启用且不重复注册", async () => {
	const host = await mountOfficialHost();
	const registered = new Map();
	const agent = {
		id: "main-session-1",
		session: { id: "main-session-1", header: {} },
		ctx: {
			tools: {
				register(def) {
					if (registered.has(def.name)) throw new Error(`DUPLICATE:${def.name}`);
					registered.set(def.name, def);
					return () => { registered.delete(def.name); };
				},
			},
		},
	};
	host.ctx.provide("agents", { get: (id) => (id === agent.id ? agent : undefined), list: () => [agent] });

	const fiber1 = await host.enable();
	await tick();
	assert.equal(host.ctx.get("archiveManagerV1"), undefined, "不得注册跨插件私有服务 archiveManagerV1");
	assert.deepEqual([...registered.keys()].sort(), ["archive_history", "archive_list", "archive_restore", "archive_sessions"]);
	// 校验工具参数 JSON Schema 不含宿主不支持的关键字（P3-2）
	for (const def of registered.values()) {
		const serialized = JSON.stringify(def.parameters);
		assert.equal(/"(minimum|maximum|minItems|maxItems)"/.test(serialized), false, `${def.name} 不应包含宿主不支持的 schema 约束`);
	}

	await fiber1.dispose();
	await tick();
	assert.equal(registered.size, 0, "停用后必须卸载全部 4 个归档工具");

	// 重新启用不应重复注册或报错
	const fiber2 = await host.enable();
	await tick();
	assert.equal(host.ctx.get("archiveManagerV1"), undefined);
	assert.deepEqual([...registered.keys()].sort(), ["archive_history", "archive_list", "archive_restore", "archive_sessions"]);
	await fiber2.dispose();
	await tick();
	assert.equal(registered.size, 0);
});

test("Issue #158: overlay 不覆盖宿主 deleteSession、不挂插件 deleteSession Remote 标记且卸载完整还原", async () => {
	const host = await mountOfficialHost();
	const originalDeleteSession = host.registry.deleteSession;
	const hadOwnDeleteSession = Object.hasOwn(host.registry, "deleteSession");
	const hostReturn = ["root-s1", "child-s1", "side-s1"];
	const customHostDelete = async (id) => {
		assert.equal(id, "root-s1");
		return hostReturn;
	};
	host.registry.deleteSession = customHostDelete;

	const fiber = await host.enable();
	try {
		assert.equal(host.registry.deleteSession, customHostDelete, "overlay 不得替换宿主 deleteSession 引用");
		assert.deepEqual([...await host.registry.deleteSession("root-s1")], hostReturn, "宿主 deleteSession 返回值必须保持可迭代");
		const methods = remoteMethods(host.registry).map((marker) => marker.method);
		assert.equal(methods.includes("deleteSession"), false, "overlay 不得向宿主原型挂插件 deleteSession Remote 标记");
		assert.equal(methods.includes("deleteManagedSession"), true);
		assert.equal(host.captured.matches("workspaceRegistry/deleteSession"), false);
		assert.equal(host.captured.matches("workspaceRegistry/deleteManagedSession"), true);
	} finally {
		await fiber.dispose();
	}
	assert.equal(host.registry.deleteSession, customHostDelete, "卸载后不得破坏宿主 deleteSession");
	assert.equal(host.registry.deleteManagedSession, undefined);
	assert.equal(Object.hasOwn(host.registry, "deleteSession"), true);
	// 恢复原型引用避免影响其他用例
	if (!hadOwnDeleteSession) delete host.registry.deleteSession;
	assert.equal(host.registry.deleteSession, originalDeleteSession);
});

test("Issue #158 (W5/W6): 安装后篡改 registry.deleteSession 仍委托 WeakMap 中的原始宿主方法，停用重装会刷新缓存", async () => {
	const host = await mountOfficialHost();
	const originalProto = Object.getPrototypeOf(host.registry);
	const hostProto = Object.create(originalProto);
	Object.defineProperty(hostProto, "canDeleteSessions", {
		configurable: true,
		get: () => true,
	});
	Object.setPrototypeOf(host.registry, hostProto);
	host.ctx.sessionPersistence.capabilities = () => ({ delete: true });
	host.ctx.sessionPersistence.reserveDeletion = async () => ({ delete: async () => {}, release: async () => {} });
	host.ctx.sessionPersistence.stat = async () => ({ header: { id: "s-live" } });
	host.ctx.sessionPersistence.list = async () => [{ header: { id: "s-live" } }];

	const savedCalls = [];
	const wrapperCalls = [];
	const hostDeleteV1 = async (id) => {
		savedCalls.push(`v1:${id}`);
		return [id];
	};
	const hostDeleteV2 = async (id) => {
		savedCalls.push(`v2:${id}`);
		return [id];
	};
	host.registry.deleteSession = hostDeleteV1;

	const first = await host.enable();
	try {
		// 安装完成后替换为 wrapper/spy，deleteManagedSession 仍应调安装时保存的 hostDeleteV1
		host.registry.deleteSession = async (id) => {
			wrapperCalls.push(id);
			throw new Error("should not call post-install wrapper");
		};
		assert.deepEqual(await host.registry.deleteManagedSession("s-live"), { deleted: true });
		assert.deepEqual(savedCalls, ["v1:s-live"]);
		assert.deepEqual(wrapperCalls, []);
	} finally {
		await first.dispose();
	}

	// dispose() 清空 WeakMap 后重装，应捕获并使用新的 hostDeleteV2
	host.registry.deleteSession = hostDeleteV2;
	const second = await host.enable();
	try {
		assert.deepEqual(await host.registry.deleteManagedSession("s-live"), { deleted: true });
		assert.deepEqual(savedCalls, ["v1:s-live", "v2:s-live"]);
	} finally {
		await second.dispose();
		delete host.registry.deleteSession;
		Object.setPrototypeOf(host.registry, originalProto);
	}
});

test("Issue #158 (P1-1): workspace/session-deleted 监听器清理原生删除与部分失败的 spill 目录，容忍非法载荷且停用后注销", async (t) => {
	const spillRoot = await mkdtemp(join(tmpdir(), "dsh-am-spill-158-"));
	t.after(async () => {
		await rm(spillRoot, { recursive: true, force: true });
	});
	const createSpillFile = async (sessionId) => {
		const dir = sessionDir(spillRoot, sessionId);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "output.txt"), "spill", "utf8");
		return dir;
	};

	const host = await mountOfficialHost();
	host.ctx.provide("spillStore", { root: spillRoot });

	const rootDir = await createSpillFile("native-root");
	const childDir = await createSpillFile("native-child");
	const sideDir = await createSpillFile("native-side");
	const goneDir = await createSpillFile("partial-gone");
	const survivingDir = await createSpillFile("partial-surviving");
	const validPayloadDir = await createSpillFile("mixed-valid");
	const afterDisposeDir = await createSpillFile("after-dispose");

	const fiber = await host.enable();
	try {
		// 1. 原生删除（不经过 deleteManagedSession RPC）
		await host.ctx.parallel("workspace/session-deleted", {
			sessionIds: ["native-root", "native-child", "native-side"],
		});
		assert.equal(existsSync(rootDir), false);
		assert.equal(existsSync(childDir), false);
		assert.equal(existsSync(sideDir), false);

		// 2. 宿主部分失败：先 announceDeletion(gone) 再抛 WorkspaceSessionDeleteFailedError
		const partialDelete = async () => {
			await host.ctx.parallel("workspace/session-deleted", { sessionIds: ["partial-gone"] });
			const err = new Error("partial failure");
			err.name = "WorkspaceSessionDeleteFailedError";
			throw err;
		};
		await assert.rejects(() => partialDelete(), (err) => err.name === "WorkspaceSessionDeleteFailedError");
		assert.equal(existsSync(goneDir), false, "部分失败中已消失成员的 spill 仍应被清理");
		assert.equal(existsSync(survivingDir), true, "部分失败中仍存活成员的 spill 必须保留");

		// 3. 非法载荷不抛错，混合数组中的合法字符串 ID 仍会被清理
		// 注意：0.4.1-alpha.2 的官方 SessionProjectionCache 自身也监听 workspace/session-deleted 且未判空，
		// 仅忽略来自官方 SessionProjectionCache 的 TypeError，其余异常（含插件监听器）仍严格失败。
		const assertPluginListenerSafe = async (payload, label) => {
			try {
				await host.ctx.parallel("workspace/session-deleted", payload);
			} catch (error) {
				const errors = error instanceof AggregateError ? error.errors : [error];
				const onlyOfficialCacheError = errors.every((e) => {
					if (!(e instanceof TypeError)) return false;
					const msg = String(e.message ?? "");
					const frames = String(e.stack ?? "").split(/\r?\n/).slice(1);
					const officialFrameRe = /[\\/]dsh-session-projection-cache[\\/]lib[\\/]index\.js:/;
					// null/undefined 载荷在官方监听器解构 { sessionIds } 时抛错（顶帧为官方文件）
					if (/Cannot destructure property 'sessionIds'/.test(msg)) {
						return officialFrameRe.test(frames[0] ?? "");
					}
					// {} 载荷把 undefined 传给 deleteMany 迭代抛错（顶帧为 deleteMany，次帧为官方文件）
					if (/not iterable/i.test(msg)) {
						return /deleteMany/.test(frames[0] ?? "") && officialFrameRe.test(frames[1] ?? "");
					}
					return false;
				});
				assert.ok(onlyOfficialCacheError, `${label} 中出现非官方缓存监听器异常: ${String(error)}`);
			}
		};
		for (const badPayload of [null, undefined, { sessionIds: "not-array" }, {}]) {
			await assertPluginListenerSafe(badPayload, `badPayload=${JSON.stringify(badPayload)}`);
		}
		await assertPluginListenerSafe({ sessionIds: [123, "", null, "mixed-valid"] }, "mixed-array");
		assert.equal(existsSync(validPayloadDir), false);
	} finally {
		await fiber.dispose();
	}

	// 4. 停用后监听已注销，不再清理 spill
	await host.ctx.parallel("workspace/session-deleted", { sessionIds: ["after-dispose"] });
	assert.equal(existsSync(afterDisposeDir), true);
});

test("Issue #158 (Round 2 P3-1): workspace/session-deleted 在 dispose 与初始化失败路径都会显式调用 unsub", async () => {
	const createFakeCtx = ({ failRegister = false } = {}) => {
		const calls = [];
		let unsubCount = 0;
		const registry = {};
		const ctx = {
			workspaceRegistry: registry,
			sessionPersistence: {},
			typert: {
				register() {
					if (failRegister) throw new Error("register boom");
					return () => {};
				},
			},
			logger: { warn() {} },
			get(name) {
				if (name === "workspaceRegistry") return registry;
				if (name === "typert") return ctx.typert;
				return undefined;
			},
			on(event, listener) {
				calls.push({ event, listener });
				return () => {
					unsubCount += 1;
				};
			},
		};
		return { ctx, calls, getUnsubCount: () => unsubCount };
	};

	// 正常卸载路径：不销毁 ctx 也必须显式调用返回 disposer 里的 unsub
	const normal = createFakeCtx();
	const dispose = await apply(normal.ctx);
	assert.equal(normal.calls.length, 1);
	assert.equal(normal.calls[0].event, "workspace/session-deleted");
	assert.equal(normal.getUnsubCount(), 0);
	await dispose();
	assert.equal(normal.getUnsubCount(), 1, "dispose() 必须显式注销 workspace/session-deleted 监听");

	// 中途失败路径：bindArchiveManagerRemote 抛错时 catch -> dispose() 也必须显式注销
	const failing = createFakeCtx({ failRegister: true });
	await assert.rejects(() => apply(failing.ctx), /register boom/);
	assert.equal(failing.calls.length, 1);
	assert.equal(failing.getUnsubCount(), 1, "apply() 中途抛错时必须显式注销 workspace/session-deleted 监听");
});

test("Issue #158 (Round 2 P3-2): cleanSessionSpill 拒绝空/非字符串 root 与 sessionId，并吞掉 get/rm 异常且记警告", async (t) => {
	const tmpCwd = await mkdtemp(join(tmpdir(), "dsh-am-spill-cwd-"));
	t.after(async () => {
		await rm(tmpCwd, { recursive: true, force: true });
	});
	const relDir = sessionDir("", "s-empty-root");
	const absRelDir = join(tmpCwd, relDir);
	await mkdir(absRelDir, { recursive: true });
	await writeFile(join(absRelDir, "keep.txt"), "keep", "utf8");

	const prevCwd = process.cwd();
	process.chdir(tmpCwd);
	try {
		const warnings = [];
		// 1. 空 root 与非字符串 root 不得退化为相对 cwd 删除
		await cleanSessionSpill({ get: () => ({ root: "" }), logger: { warn: (m) => warnings.push(String(m)) } }, "s-empty-root");
		await cleanSessionSpill({ get: () => ({ root: 123 }), logger: { warn: (m) => warnings.push(String(m)) } }, "s-empty-root");
		assert.equal(existsSync(absRelDir), true, "空或非字符串 spill.root 绝不能删除 cwd 下同名目录");
		assert.equal(warnings.length, 0);

		// 2. 空/非字符串 sessionId 直接跳过，不调用 ctx.get
		let getCalls = 0;
		const countingCtx = { get: () => { getCalls += 1; return { root: tmpCwd }; } };
		await cleanSessionSpill(countingCtx, "");
		await cleanSessionSpill(countingCtx, /** @type {any} */ (null));
		assert.equal(getCalls, 0);

		// 3. ctx.get("spillStore") 抛错被吞掉并记录警告
		await assert.doesNotReject(() =>
			cleanSessionSpill(
				{
					get() { throw new Error("proxy disposed"); },
					logger: { warn: (m) => warnings.push(String(m)) },
				},
				"s-get-throw",
			),
		);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /proxy disposed/);

		// 4. rm 失败（含 NUL 字节的路径在 Windows/POSIX 均会稳定触发 ERR_INVALID_ARG_VALUE）被吞掉并记录警告
		const warnBeforeRm = warnings.length;
		await assert.doesNotReject(() =>
			cleanSessionSpill(
				{
					get: () => ({ root: "invalid\0root" }),
					logger: { warn: (m) => warnings.push(String(m)) },
				},
				"s-rm-fail",
			),
		);
		assert.equal(warnings.length, warnBeforeRm + 1);
		assert.match(warnings[warnBeforeRm], /spill cleanup/);
	} finally {
		process.chdir(prevCwd);
	}
});
