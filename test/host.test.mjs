// dsh-archive-manager host self-tests (node:test).
//
// Tests exercise the generated publish artifacts in lib with installed dependencies.
// Run `pnpm test` for the full suite (build included). For this file alone, run
// `pnpm build && node --test test/host.test.mjs` so source changes are rebuilt first.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	realpathSync,
	existsSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Context, Service } from "@deepseek-ai/cordis";
import { TypertRegistry } from "@deepseek-ai/dsh-typert-registry";
import { TypertGatewayService } from "@deepseek-ai/dsh-api-gateway";
import { gatewayCall } from "./helpers/gateway-peer.mjs";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";
import { DomainFacility } from "@deepseek-ai/dsh-storage-domain";
import { sessionDir } from "@deepseek-ai/dsh-spill-local";
import { ArchiveWorkspaceRegistry } from "../lib/workspace.js";

const SID = (n) =>
	`session-${String(n).padStart(5, "0")}-0000-0000-0000-000000000000`;
const require = createRequire(import.meta.url);

test("剩余宿主不再走早于 0.2.0 的投影、只读和列表回退", () => {
	const source = readFileSync(new URL("../src/workspace.ts", import.meta.url), "utf8");
	assert.equal(source.includes("cache.cachedSnapshot(header, inheritedEventCount)"), false);
	assert.equal(source.includes("persistence.readFrom"), false);
	assert.equal(source.includes("item as Header"), false);
});

/** Map-backed domain table facade matching the storage-domain table contract. */
class FakeTable {
	constructor(initial = {}) {
		this.map = new Map(Object.entries(initial));
		/** 每次 update 的工作区 ID，用于断言批量删除的写入次数。 */
		this.updates = [];
		/** 注入记账写入失败（null 表示正常）。 */
		this.updateError = null;
	}
	get size() {
		return this.map.size;
	}
	get(key) {
		return this.map.get(key);
	}
	has(key) {
		return this.map.has(key);
	}
	keys() {
		return this.map.keys();
	}
	values() {
		return this.map.values();
	}
	entries() {
		return this.map.entries();
	}
	async put(key, value) {
		this.map.set(key, value);
	}
	async delete(key) {
		this.map.delete(key);
	}
	async update(key, fn) {
		if (this.updateError !== null) throw this.updateError;
		this.updates.push(key);
		const next = fn(this.map.get(key));
		this.map.set(key, next);
		return next;
	}
}

/** One fake storage domain: table registry + global state (set mutates in place). */
class FakeDomain {
	constructor(tables, global) {
		this.tables = tables;
		this.globalState = global;
		this.globalSetError = null;
		this.globalSetCount = 0;
	}
	table(name) {
		return this.tables[name];
	}
	get global() {
		return {
			get: () => this.globalState,
			set: async (next) => {
				if (this.globalSetError !== null) throw this.globalSetError;
				this.globalSetCount += 1;
				Object.assign(this.globalState, next);
			},
		};
	}
	close() {}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Build a test root context with the fakes the workspace registry needs.
 * Header cwds and workspace paths are translated to REAL canonical
 * directories under a temp root (the registry's header index realpaths cwds
 * and the entity getter filters membership by canonical-cwd equality).
 * Returns the context plus handles used by the assertions.
 */
function buildRoot({
	headers = [],
	workspaces = {},
	archived = [],
	live = [],
} = {}) {
	const ctx = new Context();
	const root = mkdtempSync(join(tmpdir(), "dsh-am-test-"));
	const canonicalOf = new Map();
	for (const header of headers) {
		if (header.cwd === void 0 || canonicalOf.has(header.cwd)) continue;
		const dir = join(root, `proj-${canonicalOf.size}`);
		mkdirSync(dir, { recursive: true });
		// 宿主以 fs.promises.realpath 建立会话路径索引；Windows 上普通同步
		// realpath 的字符串表示可能不同，需用 native 实现保持同一规范形式。
		canonicalOf.set(header.cwd, realpathSync.native(dir));
	}
	const canonicalHeaders = headers.map((h) =>
		h.cwd === void 0 ? h : { ...h, cwd: canonicalOf.get(h.cwd) },
	);
	const located = new Map();
	for (const header of canonicalHeaders) {
		const dir = join(root, `sessions-${header.id}`);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "session.jsonl.zstd"), "stub");
		located.set(header.id, join(dir, "session.jsonl.zstd"));
	}
	const workspacesCanonical = Object.fromEntries(
		Object.entries(workspaces).map(([id, record]) => [
			id,
			{ ...record, path: canonicalOf.get(record.path) ?? record.path },
		]),
	);
	const table = new FakeTable(
		Object.fromEntries(
			Object.entries(workspacesCanonical).map(([id, record]) => [
				id,
				{
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
					...record,
				},
			]),
		),
	);
	const global = {
		initialized: true,
		workspaceIds: Object.keys(workspacesCanonical),
		archivedSessionIds: [...archived],
		pinnedSessionIds: [],
	};
	const domain = new FakeDomain({ workspaces: table, environments: new FakeTable() }, global);
	const persistence = {
		headers: [...canonicalHeaders],
		list: async () => persistence.headers.map((header) => ({ header })),
		prepared: [],
		released: [],
		prepare: async (id) => {
			persistence.prepared.push(id);
			return {
				session: {
					id,
					header: persistence.headers.find((item) => item.id === id),
					events: [],
				},
				[Symbol.dispose]() {
					persistence.released.push(id);
				},
			};
		},
		locate: (meta) => {
			const path = located.get(meta.id);
			if (path === void 0) throw new Error(`no transcript for ${meta.id}`);
			return { kind: "jsonl", path };
		},
	};
	const cacheCalls = { deleted: [] };
	const projCache = {
		requireTable() {
			return {
				async delete(id) {
					cacheCalls.deleted.push(id);
				},
			};
		},
	};
	const sessions = {
		live,
		get: (id) => sessions.live.find((s) => s.id === id),
		list: () => [...sessions.live],
		enter(session) {
			sessions.live.push(session);
			return () => sessions.detachEntered({ session, id: session.id });
		},
		announce(session) {
			sessions.announced.push(session.id);
		},
		async flush(session) {
			sessions.flushed.push(session.id);
		},
		liveEntryFor(session) {
			return { session, id: session.id };
		},
		detachEntered(entry) {
			sessions.live = sessions.live.filter((s) => s.id !== entry.id);
			sessions.detached.push(entry.id);
			ctx.emit("session/disposed", entry.session);
		},
		flushed: [],
		detached: [],
		announced: [],
	};
	const favoriteDomain = new FakeDomain({}, { favoriteSessionIds: [] });
	const workspaceArchiveDomain = new FakeDomain({}, { archivedWorkspaces: [] });
	ctx.provide("storageDomain", {
		open: async (spec) =>
			spec.name === "archive_manager_favorites"
				? favoriteDomain
				: spec.name === "archive_manager_workspaces"
					? workspaceArchiveDomain
					: domain,
	});
	ctx.provide("sessionPersistence", persistence);
	ctx.provide("sessionProjectionCache", projCache);
	ctx.provide("sessions", sessions);
	ctx.provide("spillStore", { root: join(root, "spill") });
	return {
		ctx,
		root,
		table,
		domain,
		global,
		persistence,
		projCache,
		cacheCalls,
		sessions,
		located,
		favoriteDomain,
	};
}

async function mountWorkspaceRegistry(env) {
	const registry = new ArchiveWorkspaceRegistry(env.ctx);
	await registry[Service.init]();
	return registry;
}

function header(id, cwd, extra = {}) {
	return {
		version: 0,
		id,
		cwd,
		createdAt: 1700000000000,
		isSeeded: false,
		...extra,
	};
}

function workspace(path, sessionIds) {
	return { path, title: path, sessionIds };
}

const A = "ws-a",
	B = "ws-b";
const s1 = SID(1),
	s2 = SID(2),
	s3 = SID(3),
	s4 = SID(4),
	s5 = SID(5),
	sLive = SID(6),
	sUnknown = SID(99);
const cwdA = "D:\\proj-a",
	cwdB = "D:\\proj-b";

test("收藏独立持久化，归档恢复保留收藏，重复设置幂等", async () => {
	const env = buildRoot({ headers: [header(s1, cwdA), header(s2, cwdA)] });
	const registry = await mountWorkspaceRegistry(env);
	await Promise.all([registry.setSessionFavorite({ sessionId: s1, favorite: true }), registry.setSessionFavorite({ sessionId: s2, favorite: true })]);
	await registry.setSessionFavorite({ sessionId: s1, favorite: true });
	await registry.archiveSession(s1);
	await registry.unarchiveSession(s1);
	assert.deepEqual((await registry.favoriteSessions()).favoriteSessionIds, [s1, s2]);
	assert.deepEqual(env.favoriteDomain.global.get().favoriteSessionIds, [s1, s2]);
	await registry.setSessionFavorite({ sessionId: s1, favorite: false });
	assert.deepEqual((await registry.favoriteSessions()).favoriteSessionIds, [s2]);
});

test("收藏拒绝未知会话和非法请求，写入失败不返回假成功", async () => {
	const env = buildRoot({ headers: [header(s1, cwdA)] });
	const registry = await mountWorkspaceRegistry(env);
	await assert.rejects(registry.setSessionFavorite({ sessionId: sUnknown, favorite: true }));
	await assert.rejects(registry.setSessionFavorite({ sessionId: s1, favorite: "true" }));
	env.favoriteDomain.globalSetError = new Error("磁盘写入失败");
	await assert.rejects(registry.setSessionFavorite({ sessionId: s1, favorite: true }), /磁盘写入失败/);
	assert.deepEqual(env.favoriteDomain.global.get().favoriteSessionIds, []);
});

test("收藏读取只清理确证缺失工件，未知索引和权限错误不丢收藏", async () => {
	const env = buildRoot({ headers: [] });
	const registry = await mountWorkspaceRegistry(env);
	await env.favoriteDomain.global.set({ favoriteSessionIds: [s1, s2, s3] });
	env.persistence.stat = async id => {
		if (id === s1) return { size: 1 };
		if (id === s2) throw Object.assign(new Error("权限不足"), { code: "EACCES" });
		return undefined;
	};
	assert.deepEqual((await registry.favoriteSessions()).favoriteSessionIds, [s1, s2]);
	assert.deepEqual(env.favoriteDomain.global.get().favoriteSessionIds, [s1, s2]);
	env.sessions.live.push({ id: s3 });
	await env.favoriteDomain.global.set({ favoriteSessionIds: [s1, s2, s3] });
	assert.deepEqual((await registry.favoriteSessions()).favoriteSessionIds, [s1, s2, s3], "尚未落盘的实时会话也要保留收藏");
	env.sessions.live = [];
	await env.favoriteDomain.global.set({ favoriteSessionIds: [s1, s2] });
	delete env.persistence.stat;
	assert.deepEqual((await registry.favoriteSessions()).favoriteSessionIds, [s1, s2]);
});

test("收藏经真实宿主存储域落盘并关闭重开，含特殊字符 ID", async () => {
	const id = "im:sample:会话";
	const env = buildRoot({ headers: [header(s1, cwdA)] });
	// 会话 ID 保持原值；测试转录目录沿用安全的夹具路径。
	env.persistence.headers[0].id = id;
	const file = join(env.root, "favorites.json");
	const storageContext = new Context();
	storageContext.provide("storage", { backend: { get: () => ({ kv: { open: async descriptor => ({
		loadAll: async () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { version: descriptor.version, tables: {}, global: null },
		setGlobal: async value => writeFileSync(file, JSON.stringify({ version: descriptor.version, tables: {}, global: value }), "utf8"),
		close: async () => {},
	}) } }) } });
	const facility = new DomainFacility(storageContext, { backend: "test" });
	const originalOpen = env.ctx.storageDomain.open;
	env.ctx.storageDomain.open = spec => spec.name === "archive_manager_favorites" ? facility.open(spec) : originalOpen(spec);
	const registry = await mountWorkspaceRegistry(env);
	try {
		await registry.setSessionFavorite({ sessionId: id, favorite: true });
		await facility.closeAll();
		registry.favoriteDomainPromise = undefined;
		assert.deepEqual(await registry.favoriteSessions(), { favoriteSessionIds: [id] });
	} finally { await facility.closeAll(); }
});

test("插件子类入口不改写文件上传服务", async () => {
	const env = buildRoot();
	const uploads = {
		agentResolver: undefined,
		registerAgentResolver(resolve) {
			if (this.agentResolver !== undefined) throw new Error("file-upload: Agent resolver is already registered");
			this.agentResolver = resolve;
			return () => { if (this.agentResolver === resolve) this.agentResolver = undefined; };
		},
	};
	const register = uploads.registerAgentResolver;
	env.ctx.provide("fileUploads", uploads);
	await mountWorkspaceRegistry(env);
	assert.equal(uploads.registerAgentResolver, register);
	const resolver = () => "new";
	const dispose = uploads.registerAgentResolver(resolver);
	assert.equal(uploads.agentResolver, resolver);
	dispose();
	assert.equal(uploads.agentResolver, undefined);
});

test("文件上传服务原有错误保持原样传播", async () => {
	const env = buildRoot();
	const error = new Error("file-upload: Agent resolver is already registered");
	const uploads = {
		registerAgentResolver() { throw error; },
	};
	const register = uploads.registerAgentResolver;
	env.ctx.provide("fileUploads", uploads);
	await mountWorkspaceRegistry(env);
	assert.equal(uploads.registerAgentResolver, register);
	assert.throws(() => uploads.registerAgentResolver(() => "x"), error);
});

test("workspace registry init with the fakes", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: {
			[A]: workspace("D:\\proj-a", [s1, s2]),
			[B]: workspace("D:\\proj-b", [s3]),
		},
	});
	const registry = await mountWorkspaceRegistry(env);
	assert.ok(
		env.ctx.get("workspaceRegistry") !== void 0,
		"registry service is provided",
	);
	assert.deepEqual(
		registry.list().map((w) => w.id),
		[A, B],
	);
	assert.deepEqual(
		registry.get(A).sessionIds,
		[s1, s2],
		"工作区初始会话必须通过路径成员校验",
	);
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("archiveSession + unarchiveSession round trip (idempotent, durable)", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.archiveSession(s1);
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
	await registry.archiveSession(s1); // idempotent
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
	const first = await registry.unarchiveSession(s1);
	assert.deepEqual(first.archivedSessionIds, []);
	assert.deepEqual(env.global.archivedSessionIds, []);
	const second = await registry.unarchiveSession(s1); // idempotent no-op
	assert.deepEqual(second.archivedSessionIds, []);
});

test("官方改工作区时丢掉没有路径索引的归档成员", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.archiveSession(s1);
	if (registry.sessionPaths) registry.sessionPaths.delete(s1);
	else registry.headers.delete(s1);
	await registry.get(A).setTitle("proj-a-renamed");
	assert.deepEqual(env.table.get(A).sessionIds, [s2]);
});

test("恢复只移出归档集合，不把已丢失的工作区记账挂回", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", []) },
		archived: [s1],
	});
	const registry = await mountWorkspaceRegistry(env);
	const restored = await registry.unarchiveSession(s1);
	assert.deepEqual(restored.archivedSessionIds, []);
	assert.deepEqual(env.global.archivedSessionIds, []);
	assert.equal(env.table.get(A).sessionIds.includes(s1), false);
});

test("archive drops a recorded pin and does not invent a missing pin list", async () => {
	const pinned = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
	});
	pinned.global.pinnedSessionIds = [s1, s2];
	const pinnedRegistry = await mountWorkspaceRegistry(pinned);
	await pinnedRegistry.archiveSession(s1);
	assert.deepEqual(pinned.global.archivedSessionIds, [s1]);
	assert.deepEqual(pinned.global.pinnedSessionIds, [s2]);
	const legacy = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
	});
	delete legacy.global.pinnedSessionIds;
	const legacyRegistry = await mountWorkspaceRegistry(legacy);
	await assert.rejects(legacyRegistry.archiveSession(s1), TypeError);
});

test("archive asks the host activity dispatcher instead of skipping when it is missing", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	env.ctx.waterfall = undefined;
	await assert.rejects(registry.archiveSession(s1), TypeError);
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("running sessions use the host activity gate", async () => {
	const workspacePackage = await import("@deepseek-ai/dsh-workspace");
	const env = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	let asked = 0;
	const stopped = [];
	env.ctx.waterfall = async () => {
		asked += 1;
		return [{ kind: "turn" }];
	};
	env.ctx.parallel = async (name, request) => {
		if (name === "workspace/session-stop") {
			// 0.4.0-alpha.2 起载荷改为 { sessionIds }，更早版本为 { sessionId }。
			const ids = Array.isArray(request?.sessionIds) ? request.sessionIds : [request?.sessionId];
			for (const id of ids) stopped.push([name, id]);
		}
	};
	await assert.rejects(
		registry.archiveSession(s1),
		(error) =>
			error instanceof workspacePackage.WorkspaceActiveSessionError ||
			error.name === "WorkspaceActiveSessionError" ||
			error.constructor.name === "WorkspaceActiveSessionError",
	);
	assert.deepEqual(env.global.archivedSessionIds, []);
	assert.equal(asked, 1);
	await registry.archiveSession(s1, { stopActivity: true });
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
	assert.equal(asked, 1);
	assert.deepEqual(stopped, [["workspace/session-stop", s1]]);
	asked = 0;
	await registry.archiveSession(s1);
	assert.equal(asked, 0);
});

test("archiveSession 未知会话交给官方抛错", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	await assert.rejects(registry.archiveSession(sUnknown), (error) =>
		error?.name === "WorkspaceUnknownSessionError" || error?.constructor?.name === "WorkspaceUnknownSessionError");
	assert.deepEqual(env.global.archivedSessionIds, []);
	await registry.archiveSession(s1);
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
});

test("unarchiveSession drops orphan archive markers and ignores unknown ids", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
		archived: [sUnknown],
	});
	const registry = await mountWorkspaceRegistry(env);
	const orphan = await registry.unarchiveSession(sUnknown);
	assert.deepEqual(orphan.archivedSessionIds, []);
	assert.deepEqual(env.global.archivedSessionIds, []);
	const missing = await registry.unarchiveSession(SID(99));
	assert.deepEqual(missing.archivedSessionIds, []);
});

test("archivedSessionMetadata returns host header creation times and skips stale archive markers", async () => {
	const env = buildRoot({
		headers: [
			header(s1, cwdA, { createdAt: 100 }),
			header(s2, cwdA, { createdAt: 200 }),
		],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s2, sUnknown, s1, s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	env.persistence.stat = async (id) => {
		const path = env.located.get(id);
		return path === void 0 ? undefined : { path };
	};
	assert.deepEqual(await registry.archivedSessionMetadata(), {
		items: [
			{ sessionId: s2, createdAt: 200 },
			{ sessionId: s1, createdAt: 100 },
		],
	});
	assert.deepEqual(
		env.global.archivedSessionIds,
		[s2, s1],
		"opening the archive list drops only sessions whose artifacts are confirmed missing",
	);
});

test("archivedSessionMetadata keeps unreadable archives when the transcript still exists", async () => {
	const env = buildRoot({
		headers: [
			header(s1, cwdA, { createdAt: 100 }),
			header(s2, cwdA, { createdAt: 200 }),
		],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s1, s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	env.persistence.stat = async (id) => {
		const path = env.located.get(id);
		return path === void 0 ? undefined : { path };
	};
	registry.headers.delete(s2);
	env.persistence.headers = env.persistence.headers.filter((item) => item.id !== s2);
	assert.deepEqual(await registry.archivedSessionMetadata(), {
		items: [{ sessionId: s1, createdAt: 100 }],
	});
	assert.deepEqual(
		env.global.archivedSessionIds,
		[s1, s2],
		"a list/header miss must not persist-drop an archive whose file still exists",
	);
});

test("archivedSessionMetadata lists stored headers once while pruning unknowns", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA, { createdAt: 100 })],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
		archived: [s1, sUnknown, SID(98), SID(97)],
	});
	const registry = await mountWorkspaceRegistry(env);
	env.persistence.stat = async (id) => {
		const path = env.located.get(id);
		return path === void 0 ? undefined : { path };
	};
	let lists = 0;
	env.persistence.list = async () => {
		lists += 1;
		return env.persistence.headers.map((header) => ({ header }));
	};
	await registry.archivedSessionMetadata();
	assert.equal(lists, 1, "prune must not rebuild the full header listing once per unknown id");
});

for (const isSeeded of [false, true]) {
	test(`归档元数据不读取正文或补写缓存（播种=${isSeeded}）`, async () => {
		const env = buildRoot({
			headers: [header(s1, cwdA, { createdAt: 100, isSeeded })],
			workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
			archived: [s1],
		});
		const calls = [];
		env.persistence.open = async () => { calls.push("open"); throw new Error("元数据不应读取正文"); };
		env.projCache.cachedSnapshot = () => { calls.push("cachedSnapshot"); return undefined; };
		env.projCache.put = async () => { calls.push("put"); };
		env.ctx.provide("sessionProjections", {
			restore: () => { calls.push("restore"); return { checkpoint: {} }; },
		});
		const registry = await mountWorkspaceRegistry(env);
		for (let read = 0; read < 2; read += 1) {
			assert.deepEqual(await registry.archivedSessionMetadata(), {
				items: [{ sessionId: s1, createdAt: 100 }],
			});
		}
		assert.deepEqual(calls, [], "归档元数据只使用头部，不能读取或重建投影缓存");
	});
}

test("explicit archived-session batches span projects, deduplicate input, and preserve archive order", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: {
			[A]: workspace("D:\\proj-a", [s1, s2]),
			[B]: workspace("D:\\proj-b", [s3]),
		},
		archived: [s2, sUnknown, s1, s3],
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.unarchiveSession(s3);
	await registry.unarchiveSession(s1);
	assert.deepEqual(env.global.archivedSessionIds, [s2, sUnknown]);

	const deleted = await registry.deleteArchivedSessions({
		scope: "sessions",
		sessionIds: [sUnknown, s2, s2],
	});
	assert.deepEqual(deleted.requestedSessionIds, [s2, sUnknown]);
	assert.deepEqual(deleted.deletedSessionIds, [s2]);
	assert.deepEqual(
		deleted.skippedSessionIds,
		[sUnknown],
		"stale selected markers still use batch cleanup",
	);
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("workspace 扩展不安装物理删除墓碑或索引拦截", async () => {
	const env = buildRoot();
	const registry = await mountWorkspaceRegistry(env);
	assert.equal(Object.hasOwn(registry, "deletedSessionIds"), false);
	assert.equal(Object.hasOwn(registry, "deletedSessionOrder"), false);
	assert.equal(Object.hasOwn(registry, "deletedIdentities"), false);
	assert.equal(Object.hasOwn(ArchiveWorkspaceRegistry.prototype, "sessionKnown"), false);
	assert.equal(Object.hasOwn(ArchiveWorkspaceRegistry.prototype, "indexHeader"), false);
});


test("deleteSession cleans unknown sessions without throwing", async () => {
	const env = buildRoot({
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	assert.deepEqual(await registry.deleteManagedSession(sUnknown), { deleted: true });
});

test("deleteSession removes transcript, archive marker, accounts, and cache row (stray + accounted)", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s4, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	const removed = [];
	env.ctx.on("api-session/removed", (id) => removed.push(id));
	// stray session s4: not accounted anywhere
	await registry.deleteManagedSession(s4);
	assert.equal(
		existsSync(env.located.get(s4)),
		false,
		"stray transcript artifact removed",
	);
	assert.deepEqual(env.cacheCalls.deleted, [s4]);
	assert.deepEqual(env.global.archivedSessionIds, [s2]);
	assert.deepEqual(removed, [s4], "cold deletion publishes a session removal");
	// 冷会话不再伪造生命周期（#142）：旧实现会调 persistence.prepare(id) 并 enter/announce。
	assert.deepEqual(env.persistence.prepared, [], "不再调用持久化后端的 prepare 伪装会话");
	assert.deepEqual(env.sessions.announced, []);
	assert.deepEqual(env.sessions.detached, []);
	// accounted + archived session s2
	await registry.deleteManagedSession(s2);
	assert.deepEqual(env.cacheCalls.deleted, [s4, s2]);
	assert.deepEqual(env.global.archivedSessionIds, []);
	const wsA = registry.get(A);
	assert.deepEqual(wsA.sessionIds, [s1]);
	// entity snapshot was refreshed (not just the table)
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
	assert.equal(
		existsSync(env.located.get(s2)),
		false,
		"archived session transcript artifact removed",
	);
	assert.deepEqual(removed, [s4, s2]);
	assert.deepEqual(env.persistence.prepared, []);
	assert.deepEqual(env.sessions.detached, []);
});

// Official JSONL layout: root/project/encoded-session-id/session.jsonl[.zstd].
function installJsonlLayout(
	env,
	id,
	{ project = "_no-cwd", segment = id, filename = "session.jsonl.zstd" } = {},
) {
	const root = join(env.root, "transcripts");
	const directory = join(root, project, segment);
	mkdirSync(directory, { recursive: true });
	const artifact = join(directory, filename);
	writeFileSync(artifact, "stub");
	env.persistence.name = "session-persistence-jsonl";
	env.persistence.config = { root };
	env.located.set(id, artifact);
	return directory;
}

for (const filename of [
	"session.jsonl.zstd",
	"session.jsonl",
	"session.v1.jsonl",
	"session.v2.jsonl.zstd",
]) {
	test(`deleteSession removes the official JSONL session directory (${filename})`, async () => {
		const env = buildRoot({ headers: [header(s1), header(s2)], archived: [s1] });
		const directory = installJsonlLayout(env, s1, { filename });
		const sibling = installJsonlLayout(env, s2, { filename });
		mkdirSync(join(directory, "attachments"));
		writeFileSync(
			join(directory, "attachments", "output.txt"),
			"session-owned output",
		);
		// 新宿主仍能读取旧代际；不能只移除 locate() 指向的当前代际。
		writeFileSync(join(directory, "session.v3.jsonl"), "older generation");
		const registry = await mountWorkspaceRegistry(env);

		await registry.deleteManagedSession(s1);

		assert.equal(
			existsSync(directory),
			false,
			"remove the directory, not just the log",
		);
		assert.equal(existsSync(sibling), true, "keep other sessions");
		assert.equal(
			existsSync(dirname(directory)),
			true,
			"keep the project container",
		);
		assert.deepEqual(env.global.archivedSessionIds, []);
	});
}

test("deleteSession removes the directory when header read throws the synthetic tool result error", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const directory = installJsonlLayout(env, s1);
	const registry = await mountWorkspaceRegistry(env);
	registry.readSessionHeader = async () => {
		throw new Error("SessionFormatError: format v4 tool/result at seq 1313 requires toolCallId matching its tool source");
	};

	assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
	assert.equal(existsSync(directory), false, "已缓存头部必须足够定位并删除");
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("deleteSession reports transcript corruption without telling the user to delete again", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const directory = installJsonlLayout(env, s1);
	const registry = await mountWorkspaceRegistry(env);
	registry.headers.delete(s1);
	registry.sessionKnown = async () => true;
	registry.readSessionHeader = async () => {
		throw new Error("SessionFormatError: format v4 tool/result at seq 1313 requires toolCallId matching its tool source");
	};

	await assert.rejects(() => registry.deleteManagedSession(s1), /requires toolCallId matching its tool source/);
	await assert.rejects(() => registry.deleteManagedSession(s1), (error) => {
		assert.doesNotMatch(error.message, /可以永久删除|删除未完成|没有权限/);
		return true;
	});
	const batch = await registry.deleteArchivedSessions({ scope: "sessions", sessionIds: [s1] });
	assert.match(batch.failures[0].message, /requires toolCallId matching its tool source/);
	assert.doesNotMatch(batch.failures[0].message, /可以永久删除|删除未完成|没有权限/);
	assert.equal(existsSync(directory), true, "没有头部时不能猜路径删除");
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
});

test("deleteSession still removes a present directory when stat cannot certify a corrupt body", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const directory = installJsonlLayout(env, s1);
	const registry = await mountWorkspaceRegistry(env);
	const corrupt = new Error("SessionFormatError: format v4 tool/result at seq 1313 requires toolCallId matching its tool source");
	env.persistence.stat = async () => {
		throw corrupt;
	};
	env.persistence.prepare = async () => {
		throw corrupt;
	};

	assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
	assert.equal(existsSync(directory), false);
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("deleteSession keeps bookkeeping when post-removal stat throws and the targeted path was never present", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const directory = installJsonlLayout(env, s1);
	const registry = await mountWorkspaceRegistry(env);
	const missing = join(env.root, "not-the-session", "session.v4.jsonl");
	env.persistence.locate = () => ({ kind: "jsonl", path: missing });
	env.persistence.stat = async () => {
		throw new Error("SessionFormatError: format v4 tool/result at seq 1313 requires toolCallId matching its tool source");
	};

	await assert.rejects(() => registry.deleteManagedSession(s1), /cannot verify|cannot delete/);
	const batch = await registry.deleteArchivedSessions({ scope: "sessions", sessionIds: [s1] });
	assert.equal(batch.failures.length, 1);
	assert.doesNotMatch(batch.failures[0].message, /可以永久删除/);
	assert.equal(existsSync(directory), true, "定位错了不能把真实目录记成已删除");
	assert.deepEqual(env.global.archivedSessionIds, [s1], "无法确认删除时必须保留归档标记");
});

test("pruneUnknownArchivedSessionIds removes ghost entries even if headers cache still contains the id", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA, { createdAt: 100 }), header(s2, cwdA, { createdAt: 200 })],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s1, s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	// 磁盘上 s2 文件被手工移除，persistence.stat 返回 undefined
	env.persistence.stat = async (id) => {
		if (id === s2) return undefined;
		const path = env.located.get(id);
		return path === void 0 ? undefined : { path };
	};
	// persistence.list 也已经没有 s2 了
	env.persistence.headers = env.persistence.headers.filter((item) => item.id !== s2);
	// 但是宿主内存里的 registry.headers 仍保留 s2（模拟宿主 headers 内存只增不减）
	assert.equal(registry.headers.has(s2), true);

	// 执行剪枝
	const pruned = await registry.pruneUnknownArchivedSessionIds();
	assert.deepEqual(pruned, [s1], "已不存在于磁盘的幽灵会话必须被剪掉");
	assert.deepEqual(env.global.archivedSessionIds, [s1], "持久化归档标记必须已清除幽灵会话");
	assert.equal(registry.headers.has(s2), false, "剪枝必须清掉宿主内存索引");
	await registry.indexHeaders([header(s2, cwdA, { createdAt: 200 })]);
	assert.equal(registry.headers.has(s2), true, "索引不再安装墓碑拦截");
	env.persistence.headers.push(header(s2, cwdA, { createdAt: 999 }));
	assert.equal(await registry.sessionKnown(s2), true, "官方会话索引按其原有语义处理此 ID");
});

test("#142 批量删除不再调用 0.3.x 的 persistence.prepare(id)，幽灵会话既不抛 TypeError 也不刷警告", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s1, s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	// 0.3.0 JSONL 后端的 prepare(id) 会解码整份日志并返回 { commit }，没有 session 字段。
	// 旧实现把它当成 0.2.x 的 { session } 用，sessions.enter(undefined) 直接抛 TypeError。
	const prepareCalls = [];
	env.persistence.prepare = async (id) => {
		prepareCalls.push(id);
		return { commit: async () => {} };
	};
	const warnings = [];
	const removed = [];
	env.ctx.on("api-session/removed", (id) => removed.push(id));
	const originalWarn = env.ctx.logger.warn.bind(env.ctx.logger);
	env.ctx.logger.warn = (...args) => {
		warnings.push(args.map((arg) => String(arg)).join(" "));
	};
	try {
		const batch = await registry.deleteArchivedSessions({ scope: "all" });
		assert.deepEqual(batch.failures, [], "幽灵会话不应让整批失败");
		assert.deepEqual(
			[...batch.deletedSessionIds].sort(),
			[s1, s2].sort(),
			"幽灵会话的残留记账同样要清掉",
		);
		assert.deepEqual(prepareCalls, [], "删除流程不再为了通知去解码会话日志");
		assert.deepEqual(warnings, [], "不能每读到一个幽灵会话就刷一条 TypeError 警告");
	} finally {
		env.ctx.logger.warn = originalWarn;
	}
	assert.deepEqual(removed, [s1, s2], "每条被删会话只发一条移除事件");
	assert.deepEqual(env.sessions.announced, [], "不再伪造冷会话生命周期");
	assert.deepEqual(env.sessions.detached, []);
	assert.deepEqual(env.global.archivedSessionIds, [], "归档标记必须清掉");
	assert.deepEqual(env.table.get(A).sessionIds, [], "工作区记账必须清掉");
});

test("#142 陈旧索引里的幽灵会话（工件已消失）删除时同样不刷警告", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		archived: [s1, s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	// 工件已物理缺失：stat 拿不到，但陈旧索引里仍认为它存在。
	rmSync(env.located.get(s2), { force: true });
	env.persistence.stat = async (id) => {
		const artifact = env.located.get(id);
		if (id === s2 || artifact === void 0 || !existsSync(artifact)) return undefined;
		return { header: env.persistence.headers.find((item) => item.id === id) };
	};
	const prepareCalls = [];
	env.persistence.prepare = async (id) => {
		prepareCalls.push(id);
		throw new Error(`session "${id}" is not stored`);
	};
	const warnings = [];
	const removed = [];
	env.ctx.on("api-session/removed", (id) => removed.push(id));
	const originalWarn = env.ctx.logger.warn.bind(env.ctx.logger);
	env.ctx.logger.warn = (...args) => {
		warnings.push(args.map((arg) => String(arg)).join(" "));
	};
	try {
		const batch = await registry.deleteArchivedSessions({ scope: "all" });
		assert.deepEqual(batch.failures, []);
		assert.deepEqual(
			[...batch.deletedSessionIds].sort(),
			[s1, s2].sort(),
		);
		assert.deepEqual(prepareCalls, []);
		assert.deepEqual(warnings, [], "工件确证缺失时不该当作待排查错误刷屏");
		assert.deepEqual(removed, [s1, s2]);
	} finally {
		env.ctx.logger.warn = originalWarn;
	}
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("#142 批量记账写入失败时物理删除仍生效，涉及会话如实计入 failures", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s1, s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	const removed = [];
	env.ctx.on("api-session/removed", (id) => removed.push(id));
	env.domain.globalSetError = new Error("磁盘写入失败");
	const batch = await registry.deleteArchivedSessions({ scope: "all" });
	assert.equal(existsSync(env.located.get(s1)), false, "物理删除不受记账失败影响");
	assert.equal(existsSync(env.located.get(s2)), false);
	assert.deepEqual(
		batch.failures.map((failure) => failure.sessionId).sort(),
		[s1, s2].sort(),
		"记账失败必须如实计入 failures，便于重试",
	);
	assert.match(batch.failures[0].message, /磁盘写入失败/);
	assert.deepEqual(removed, [s1, s2], "物理删除已完成，移除通知仍要发出");
	assert.deepEqual(env.global.archivedSessionIds, [s1, s2], "记账失败时保留标记以便重试");
	assert.deepEqual(
		env.table.get(A).sessionIds,
		[],
		"归档集合写失败不能连带跳过工作区记账（#142 复核 P3-1）",
	);
	// 恢复写入后重试必须把残留标记与记账清干净（工件已删，走未知会话清理路径）。
	env.domain.globalSetError = null;
	const retry = await registry.deleteArchivedSessions({ scope: "all" });
	assert.deepEqual(retry.failures, [], "重试不应再失败");
	assert.deepEqual(env.global.archivedSessionIds, [], "重试必须清掉残留归档标记");
	assert.deepEqual(env.table.get(A).sessionIds, [], "重试必须清掉残留工作区记账");
});

test("#142 工作区记账写失败时归档标记仍要被清掉，两个写入互不连带", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s1, s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	env.table.updateError = new Error("工作区表写入失败");
	const batch = await registry.deleteArchivedSessions({ scope: "all" });
	assert.equal(existsSync(env.located.get(s1)), false, "物理删除不受记账失败影响");
	assert.deepEqual(
		batch.failures.map((failure) => failure.sessionId).sort(),
		[s1, s2].sort(),
		"记账失败必须如实计入 failures",
	);
	assert.match(batch.failures[0].message, /工作区表写入失败/);
	assert.deepEqual(
		env.global.archivedSessionIds,
		[],
		"工作区记账写失败不能连带跳过归档集合清理",
	);
	assert.deepEqual(env.table.get(A).sessionIds, [s1, s2], "失败的记账保持原样便于重试");
});

test("#142 批量删除把持久化域写入收敛为每次批量各一次", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2, s3]) },
		archived: [s1, s2, s3],
	});
	const registry = await mountWorkspaceRegistry(env);
	const setsBefore = env.domain.globalSetCount;
	const updatesBefore = env.table.updates.length;
	const batch = await registry.deleteArchivedSessions({ scope: "all" });
	assert.deepEqual(batch.failures, []);
	assert.equal(batch.deletedSessionIds.length, 3);
	assert.equal(
		env.domain.globalSetCount - setsBefore,
		1,
		"整批只提交一次归档集合写入，避免每条会话都广播一次工作区状态",
	);
	assert.equal(
		env.table.updates.length - updatesBefore,
		1,
		"整批每个工作区只提交一次记账写入",
	);
	assert.deepEqual(env.global.archivedSessionIds, []);
	assert.deepEqual(env.table.get(A).sessionIds, []);
});

test("新版快照列表中的冷子会话仍被级联删除，fork 保留", async () => {
	const env = buildRoot({
		headers: [
			header(s1),
			header(s2, void 0, { parentSession: s1, origin: "subagent" }),
			header(s3, void 0, { parentSession: s1, origin: "fork" }),
		],
		archived: [s1],
	});
	const registry = await mountWorkspaceRegistry(env);
	env.persistence.list = async () =>
		env.persistence.headers.map((header) => ({ header, revision: "r1" }));
	delete env.persistence.prepare;
	const removed = [];
	env.ctx.on("api-session/removed", (id) => {
		assert.equal(
			existsSync(env.located.get(id)),
			false,
			"只在物理删除后发送完成通知",
		);
		removed.push(id);
	});
	await registry.deleteManagedSession(s1);
	assert.equal(existsSync(env.located.get(s2)), false);
	assert.equal(existsSync(env.located.get(s3)), true);
	assert.deepEqual(removed, [s2, s1]);
});

test("新版快照列表允许已删除 id 的新冷生命周期复用", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteManagedSession(s1);
	env.persistence.headers[0] = {
		...env.persistence.headers[0],
		createdAt: 1800000000000,
	};
	env.persistence.list = async () =>
		env.persistence.headers.map((header) => ({ header, revision: "r2" }));
	assert.equal(await registry.sessionKnown(s1), true);
});

test("持久化仍能观察到会话时不得提交删除记账或完成通知", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const registry = await mountWorkspaceRegistry(env);
	env.persistence.stat = async () => ({
		header: env.persistence.headers[0],
		revision: "still-readable",
	});
	const removed = [];
	env.ctx.on("api-session/removed", (id) => removed.push(id));
	await assert.rejects(
		registry.deleteManagedSession(s1),
		/still present in persistence/,
	);
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
	assert.deepEqual(removed, []);
});

test("batch delete failure keeps the host detail instead of a Chinese diagnosis", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	installJsonlLayout(env, s1);
	const registry = await mountWorkspaceRegistry(env);
	const denied = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
	env.persistence.locate = () => {
		throw denied;
	};
	const batch = await registry.deleteArchivedSessions({ scope: "sessions", sessionIds: [s1] });
	assert.match(batch.failures[0].message, /EPERM: operation not permitted/);
	assert.doesNotMatch(batch.failures[0].message, /没有权限|检查目录访问权限/);
	await assert.rejects(() => registry.deleteManagedSession(s1), /EPERM: operation not permitted/);
	await assert.rejects(() => registry.deleteManagedSession(s1), (error) => {
		assert.doesNotMatch(error.message, /没有权限|检查目录访问权限/);
		return true;
	});
});

test("stat text that mentions still present does not override a confirmed removal", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const directory = installJsonlLayout(env, s1);
	const registry = await mountWorkspaceRegistry(env);
	env.persistence.stat = async () => {
		throw new Error("session is still present in persistence after artifact removal");
	};
	assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
	assert.equal(existsSync(directory), false);
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("新版投影读取失败仍关闭只读句柄", async () => {
	let closed = false;
	await assert.rejects(
		ArchiveWorkspaceRegistry.prototype.readStoredProjectionSource.call(
			{},
			{
				open: async (_id, access) => {
					assert.equal(access, "read");
					return {
						read: async () => {
							throw new Error("read failed");
						},
						close: async () => {
							closed = true;
						},
					};
				},
			},
			s1,
		),
		/read failed/,
	);
	assert.equal(closed, true);
});

test("deleteSession uses the initialized JSONL root after cwd changes", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const directory = installJsonlLayout(env, s1);
	const initialCwd = process.cwd();
	try {
		process.chdir(env.root);
		env.persistence.config.root = "transcripts";
		// The official backend resolves and stores root once in its constructor.
		env.persistence.root = resolve(env.persistence.config.root);
		const registry = await mountWorkspaceRegistry(env);
		process.chdir(initialCwd);
		await registry.deleteManagedSession(s1);
		assert.equal(
			existsSync(directory),
			false,
			"cwd changes must not leave a session directory",
		);
		assert.equal(existsSync(dirname(directory)), true);
		assert.deepEqual(env.global.archivedSessionIds, []);
	} finally {
		process.chdir(initialCwd);
	}
});

for (const [id, segment] of [
	[".", "~002E"],
	["..", "~002E~002E"],
	["a/b:中~😀", "a~002Fb~003A~4E2D~007E~D83D~DE00"],
]) {
	test(`deleteSession handles official JSONL encoded id ${segment}`, async () => {
		const env = buildRoot({ headers: [header(s1)] });
		// Change metadata only after the generic fixture has created its safe path.
		env.persistence.headers[0].id = id;
		const directory = installJsonlLayout(env, id, { segment });
		const registry = await mountWorkspaceRegistry(env);
		await registry.deleteManagedSession(id);
		assert.equal(existsSync(directory), false);
		assert.equal(existsSync(dirname(directory)), true);
	});
}

for (const [cwd, project] of [
	["/work/项目", "--work-~9879~76EE--"],
	["C:\\work\\project", "--C-work-project--"],
	["/", "--root--"],
	["/" + "a".repeat(260), `--${"a".repeat(251)}--`],
]) {
	test(`deleteSession handles official JSONL project key ${project}`, async () => {
		const env = buildRoot({ headers: [header(s1)] });
		env.persistence.headers[0].cwd = cwd;
		const directory = installJsonlLayout(env, s1, { project });
		const registry = await mountWorkspaceRegistry(env);
		await registry.deleteManagedSession(s1);
		assert.equal(existsSync(directory), false);
		assert.equal(existsSync(dirname(directory)), true);
	});
}

for (const scenario of [
	"unknown backend",
	"missing root",
	"wrong root",
	"wrong initialized root",
	"relative initialized root",
	"wrong kind",
	"wrong filename",
	"wrong session",
	"wrong project",
	"storage root",
]) {
	test(`deleteSession preserves the parent for ${scenario}`, async () => {
		const env = buildRoot({ headers: [header(s1)] });
		let directory = installJsonlLayout(env, s1, {
			...(scenario === "wrong filename" ? { filename: "custom.jsonl" } : {}),
			...(scenario === "wrong session" ? { segment: s2 } : {}),
			...(scenario === "wrong project" ? { project: "shared" } : {}),
		});
		if (scenario === "unknown backend")
			env.persistence.name = "custom-persistence";
		if (scenario === "missing root") delete env.persistence.config.root;
		if (scenario === "wrong root") env.persistence.config.root = env.root;
		if (scenario === "wrong initialized root") env.persistence.root = env.root;
		if (scenario === "relative initialized root")
			env.persistence.root = "transcripts";
		if (scenario === "wrong kind")
			env.persistence.locate = () => ({
				kind: "custom",
				path: env.located.get(s1),
			});
		if (scenario === "storage root") {
			directory = env.persistence.config.root;
			env.located.set(s1, join(directory, "session.jsonl.zstd"));
			writeFileSync(env.located.get(s1), "stub");
		}
		const retained = join(directory, "keep.txt");
		writeFileSync(retained, "not proven to belong to this session");
		const registry = await mountWorkspaceRegistry(env);
		await registry.deleteManagedSession(s1);
		assert.equal(existsSync(env.located.get(s1)), false);
		assert.equal(existsSync(retained), true);
		assert.equal(existsSync(directory), true);
	});
}

test("JSONL relative config without an initialized root warns and retains the parent", async () => {
	const env = buildRoot({ headers: [header(s1)] });
	const directory = installJsonlLayout(env, s1);
	env.persistence.config.root = "transcripts";
	const warnings = [];
	const initialCwd = process.cwd();
	try {
		// Even when current cwd happens to match, there is no captured root identity.
		process.chdir(env.root);
		await ArchiveWorkspaceRegistry.prototype.removeTranscriptDirectory.call(
			{
				ctx: {
					get: () => env.persistence,
					logger: { warn: (message) => warnings.push(message) },
				},
				readSessionHeader: async () => env.persistence.headers[0],
			},
			s1,
		);
		assert.equal(existsSync(env.located.get(s1)), false);
		assert.equal(existsSync(directory), true);
		assert.equal(warnings.length, 1, "official-backend fallback must be visible");
		assert.match(
			warnings[0],
			/directory ownership could not be verified.*artifact-only deletion/,
		);
		assert.ok(warnings[0].includes(s1));
		assert.ok(warnings[0].includes(env.located.get(s1)));
	} finally {
		process.chdir(initialCwd);
	}
});

test("deleteSession does not follow links inside an owned JSONL directory", async () => {
	const env = buildRoot({ headers: [header(s1)] });
	const directory = installJsonlLayout(env, s1);
	const external = join(env.root, "external");
	mkdirSync(external);
	const retained = join(external, "keep.txt");
	writeFileSync(retained, "external data");
	symlinkSync(
		external,
		join(directory, "attachment-link"),
		process.platform === "win32" ? "junction" : "dir",
	);
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteManagedSession(s1);
	assert.equal(existsSync(directory), false);
	assert.equal(existsSync(retained), true);
});

test("deleteArchivedSessions retries a partially removed official JSONL directory", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const directory = installJsonlLayout(env, s1);
	const retained = join(directory, "attachment.txt");
	writeFileSync(retained, "retry me");
	const registry = await mountWorkspaceRegistry(env);
	const fsPromises = require("node:fs/promises");
	const originalRm = fsPromises.rm;
	fsPromises.rm = async (path, options) => {
		if (path === directory) {
			await originalRm(env.located.get(s1), { force: true });
			throw new Error("directory cleanup failed");
		}
		return originalRm(path, options);
	};
	syncBuiltinESMExports();
	try {
		const failed = await registry.deleteArchivedSessions({ scope: "all" });
		assert.equal(failed.failures.length, 1);
		assert.match(
			failed.failures[0].message,
			/cleanup of session directory .* failed; bookkeeping retained for retry/,
		);
		assert.ok(
			failed.failures[0].message.includes(`"${directory}"`),
			"report the actual directory target",
		);
		assert.doesNotMatch(
			failed.failures[0].message,
			/remains before bookkeeping cleanup/,
		);
		assert.equal(existsSync(env.located.get(s1)), false);
		assert.equal(existsSync(retained), true);
		assert.deepEqual(env.global.archivedSessionIds, [s1]);
		assert.equal(await registry.sessionKnown(s1), true);
	} finally {
		fsPromises.rm = originalRm;
		syncBuiltinESMExports();
	}
	const retried = await registry.deleteArchivedSessions({ scope: "all" });
	assert.deepEqual(retried.deletedSessionIds, [s1]);
	assert.equal(existsSync(directory), false);
	assert.deepEqual(env.global.archivedSessionIds, []);
});

test("deleteSession retries bookkeeping after the official JSONL directory is gone", async () => {
	const env = buildRoot({ headers: [header(s1)], archived: [s1] });
	const directory = installJsonlLayout(env, s1);
	const registry = await mountWorkspaceRegistry(env);
	env.domain.globalSetError = new Error("state write failed");
	await assert.rejects(() => registry.deleteManagedSession(s1), /state write failed/);
	assert.equal(existsSync(directory), false);
	env.domain.globalSetError = null;
	await registry.deleteManagedSession(s1);
	assert.deepEqual(env.global.archivedSessionIds, []);
});

for (const level of ["project", "session"]) {
	test(`deleteSession refuses a symlinked JSONL ${level} directory`, async () => {
		const env = buildRoot({ headers: [header(s1)], archived: [s1] });
		const directory = installJsonlLayout(env, s1);
		const target = level === "project" ? dirname(directory) : directory;
		const external = join(env.root, "external");
		renameSync(target, external);
		symlinkSync(
			external,
			target,
			process.platform === "win32" ? "junction" : "dir",
		);
		const retainedLog = join(
			external,
			...(level === "project" ? [s1] : []),
			"session.jsonl.zstd",
		);
		const registry = await mountWorkspaceRegistry(env);

		await assert.rejects(() => registry.deleteManagedSession(s1), /symbolic link/);

		assert.equal(
			existsSync(retainedLog),
			true,
			"never follow directory links during deletion",
		);
		assert.deepEqual(
			env.global.archivedSessionIds,
			[s1],
			"leave the operation retryable",
		);
		assert.equal(await registry.sessionKnown(s1), true);
	});
}

test("deleteSession deletes only the backend-owned transcript artifact", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
	});
	const sharedDirectory = join(env.root, "shared-transcripts");
	const firstArtifact = join(sharedDirectory, "first.jsonl");
	const secondArtifact = join(sharedDirectory, "second.jsonl");
	mkdirSync(sharedDirectory, { recursive: true });
	writeFileSync(firstArtifact, "first");
	writeFileSync(secondArtifact, "second");
	env.located.set(s1, firstArtifact);
	env.located.set(s2, secondArtifact);
	const registry = await mountWorkspaceRegistry(env);

	await registry.deleteManagedSession(s1);

	assert.equal(existsSync(firstArtifact), false, "目标会话工件必须被删除");
	assert.equal(
		existsSync(secondArtifact),
		true,
		"同目录的其他会话工件不得被删除",
	);
});

test("deleteArchivedSessions snapshots a workspace scope, continues after failures, and reports partial success", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: {
			[A]: workspace("D:\\proj-a", [s1, s2]),
			[B]: workspace("D:\\proj-b", [s3]),
		},
		archived: [s1, s2, s3],
	});
	const registry = await mountWorkspaceRegistry(env);
	const originalTable = env.projCache.requireTable.bind(env.projCache);
	env.projCache.requireTable = () => ({
		...originalTable(),
		async delete(id) {
			if (id === s1) throw new Error("cache write failed");
			return originalTable().delete(id);
		},
	});
	const result = await registry.deleteArchivedSessions({
		scope: "workspace",
		workspaceId: A,
	});
	assert.deepEqual(result.requestedSessionIds, [s1, s2]);
	assert.deepEqual(result.deletedSessionIds, [s2]);
	assert.deepEqual(result.skippedSessionIds, []);
	assert.equal(result.failures.length, 1);
	assert.equal(result.failures[0].sessionId, s1);
	assert.match(result.failures[0].message, /cache write failed/);
	assert.deepEqual(
		env.global.archivedSessionIds,
		[s1, s3],
		"失败会话保留归档标记，后续批量删除可重试",
	);
	assert.equal(
		existsSync(env.located.get(s1)),
		true,
		"failed target keeps its transcript for diagnosis",
	);
	assert.equal(
		existsSync(env.located.get(s2)),
		false,
		"later targets still complete",
	);
});

test("批量删除只为级联预取一次存储列举并清除已删索引", async () => {
	const env = buildRoot({
		headers: [
			header(s1, cwdA),
			header(s2, cwdA),
			header(s3, cwdB),
			header(s4, cwdB, { parentSession: s1, origin: "subagent" }),
		],
		workspaces: {
			[A]: workspace("D:\\proj-a", [s1, s2]),
			[B]: workspace("D:\\proj-b", [s3]),
		},
		archived: [s1, s2, s3],
	});
	const registry = await mountWorkspaceRegistry(env);
	let lists = 0;
	const indexedDuring = [];
	env.persistence.list = async () => {
		lists += 1;
		return env.persistence.headers
			.filter((item) => existsSync(env.located.get(item.id)))
			.map((header) => ({ header }));
	};
	if (typeof registry.indexHeader === "function") {
		const originalIndex = registry.indexHeader.bind(registry);
		registry.indexHeader = async (header) => {
			indexedDuring.push(header.id);
			return originalIndex(header);
		};
	} else if (typeof registry.indexHeaders === "function") {
		const originalIndexHeaders = registry.indexHeaders.bind(registry);
		registry.indexHeaders = (headers) => {
			for (const h of headers) indexedDuring.push(h.id);
			return originalIndexHeaders(headers);
		};
	}

	const result = await registry.deleteArchivedSessions({ scope: "all" });
	assert.deepEqual(result.deletedSessionIds, [s1, s2, s3]);
	assert.deepEqual(result.failures, []);
	assert.equal(lists, 1, "整批只允许一次级联预取；索引重建不得再读这份列表");
	assert.deepEqual(indexedDuring, [], "批次期间不得把存储列表送进 indexHeader");
	assert.equal(registry.headers.has(s1), false);
	assert.equal(registry.headers.has(s4), false, "子会话仍要级联删除");
	assert.equal(existsSync(env.located.get(s4)), false);
	assert.equal(registry.archivedBatchHeaders, undefined);

	const before = lists;
	await registry.listStoredHeaders();
	assert.equal(lists, before + 1, "批后列举必须重新读存储，不能留下批次快照");
});

test("批量级联预取失败后按会话重试列举，不缓存失败结果", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s1, s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	let lists = 0;
	env.persistence.list = async () => {
		lists += 1;
		if (lists === 1) throw new Error("list failed");
		return env.persistence.headers
			.filter((item) => existsSync(env.located.get(item.id)))
			.map((header) => ({ header }));
	};

	const result = await registry.deleteArchivedSessions({ scope: "all" });
	assert.deepEqual(result.deletedSessionIds, [s1, s2]);
	assert.deepEqual(result.failures, []);
	assert.equal(lists, 3, "预取失败一次后，每个会话的级联枚举必须各自重试");
});

test("deleteArchivedSessions clears every remaining trace for unknown sessions", async () => {
	const env = buildRoot({
		workspaces: { [A]: workspace("D:\\proj-a", [sUnknown]) },
		archived: [sUnknown, sUnknown],
	});
	const spillPath = sessionDir(join(env.root, "spill"), sUnknown);
	mkdirSync(spillPath, { recursive: true });
	writeFileSync(join(spillPath, "stale.txt"), "stale");
	const registry = await mountWorkspaceRegistry(env);
	const result = await registry.deleteArchivedSessions({ scope: "all" });
	assert.deepEqual(result.requestedSessionIds, [sUnknown]);
	assert.deepEqual(result.deletedSessionIds, []);
	assert.deepEqual(result.skippedSessionIds, [sUnknown]);
	assert.deepEqual(result.failures, []);
	assert.deepEqual(
		env.global.archivedSessionIds,
		[],
		"unknown targets must not leave permanent archive markers",
	);
	assert.deepEqual(
		env.table.get(A).sessionIds,
		[],
		"unknown targets must be removed from workspace accounting",
	);
	assert.deepEqual(
		env.cacheCalls.deleted,
		[sUnknown],
		"unknown targets must purge stale projection rows",
	);
	assert.equal(
		existsSync(spillPath),
		false,
		"unknown targets must remove stale spill data",
	);
});

test("deleteArchivedSessions keeps the marker retryable when unknown-session cleanup fails", async () => {
	const env = buildRoot({
		workspaces: { [A]: workspace("D:\\proj-a", [sUnknown]) },
		archived: [sUnknown],
	});
	env.projCache.requireTable = () => ({ delete: async () => { throw new Error("cache cleanup failed"); } });
	const registry = await mountWorkspaceRegistry(env);
	const result = await registry.deleteArchivedSessions({ scope: "all" });
	assert.deepEqual(result.skippedSessionIds, []);
	assert.equal(result.failures.length, 1);
	assert.match(result.failures[0].message, /cache cleanup failed/);
	assert.deepEqual(
		env.global.archivedSessionIds,
		[sUnknown],
		"failed cleanup must preserve the archive marker for retry",
	);
	assert.deepEqual(
		env.table.get(A).sessionIds,
		[sUnknown],
		"cache cleanup runs before workspace bookkeeping changes",
	);
});

test("deleteSession keeps retryable state when archive bookkeeping fails after physical deletion", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	env.domain.globalSetError = new Error("state write failed");
	await assert.rejects(() => registry.deleteManagedSession(s2), /state write failed/);
	assert.equal(
		existsSync(env.located.get(s2)),
		false,
		"物理删除成功后不得回滚已删除工件",
	);
	assert.deepEqual(
		env.global.archivedSessionIds,
		[s2],
		"失败记账必须保留归档标记供重试",
	);
	assert.deepEqual(
		env.table.get(A).sessionIds,
		[s1, s2],
		"失败记账必须保留工作区引用供重试",
	);
	env.domain.globalSetError = null;
	await registry.deleteManagedSession(s2);
	assert.deepEqual(env.global.archivedSessionIds, []);
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
});

test("deleteSession retains the transcript after a physical failure and succeeds on retry", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s2],
	});
	const fsPromises = require("node:fs/promises");
	const originalRm = fsPromises.rm;
	const registry = await mountWorkspaceRegistry(env);
	// 进程级补丁：本文件测试按顺序执行，且 finally 会在退出前恢复内置绑定。
	fsPromises.rm = async () => {
		throw new Error("rm failed");
	};
	syncBuiltinESMExports();
	try {
		await assert.rejects(
			() => registry.deleteManagedSession(s2),
			(error) => {
				assert.match(
					error.message,
					/cleanup of transcript artifact .* failed; bookkeeping retained for retry/,
				);
				assert.ok(
					error.message.includes(`"${env.located.get(s2)}"`),
					"report the actual artifact target",
				);
				assert.equal(error.cause.message, "rm failed");
				return true;
			},
		);
		assert.deepEqual(
			env.global.archivedSessionIds,
			[s2],
			"物理删除失败时必须保留归档标记",
		);
		assert.deepEqual(
			env.table.get(A).sessionIds,
			[s1, s2],
			"物理删除失败时必须保留工作区记账",
		);
		assert.equal(
			existsSync(env.located.get(s2)),
			true,
			"physical deletion failure leaves the transcript for recovery",
		);
		assert.equal(
			await registry.sessionKnown(s2),
			true,
			"failed physical delete must keep the header index for retry",
		);
	} finally {
		fsPromises.rm = originalRm;
		syncBuiltinESMExports();
	}
	await registry.deleteManagedSession(s2);
	assert.equal(
		existsSync(env.located.get(s2)),
		false,
		"retry removes the retained transcript",
	);
	assert.equal(registry.headers.has(s2), false, "成功重试后移除当前内存索引");
});

test("deleteArchivedSessions keeps a physical failure in its retryable target", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s2],
	});
	const fsPromises = require("node:fs/promises");
	const originalRm = fsPromises.rm;
	const registry = await mountWorkspaceRegistry(env);
	fsPromises.rm = async () => {
		throw new Error("rm failed");
	};
	syncBuiltinESMExports();
	try {
		const failed = await registry.deleteArchivedSessions({
			scope: "workspace",
			workspaceId: A,
		});
		assert.deepEqual(failed.requestedSessionIds, [s2]);
		assert.equal(failed.failures.length, 1);
		assert.deepEqual(env.global.archivedSessionIds, [s2]);
		assert.deepEqual(env.table.get(A).sessionIds, [s1, s2]);
	} finally {
		fsPromises.rm = originalRm;
		syncBuiltinESMExports();
	}
	const retried = await registry.deleteArchivedSessions({
		scope: "workspace",
		workspaceId: A,
	});
	assert.deepEqual(
		retried.requestedSessionIds,
		[s2],
		"同一批量目标必须仍能选中失败会话",
	);
	assert.deepEqual(retried.deletedSessionIds, [s2]);
	assert.deepEqual(env.global.archivedSessionIds, []);
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
});

test("deleteSession on a live session flushes and detaches before deleting the cache row", async () => {
	const liveSession = { id: sLive, header: header(sLive, cwdA), events: [] };
	const env = buildRoot({
		headers: [header(s1, cwdA), header(sLive, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, sLive]) },
		live: [liveSession],
	});
	const order = [];
	const originalFlush = env.sessions.flush;
	env.sessions.flush = async (session) => { order.push("flush"); await originalFlush(session); };
	env.ctx.on("session/disposed", () => order.push("disposed"));
	const originalTable = env.projCache.requireTable.bind(env.projCache);
	env.projCache.requireTable = () => ({
		...originalTable(),
		async delete(id) { order.push(`delete:${id}`); return originalTable().delete(id); },
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteManagedSession(sLive);
	assert.deepEqual(env.sessions.flushed, [sLive]);
	assert.deepEqual(env.sessions.detached, [sLive]);
	assert.deepEqual(order, ["flush", "disposed", `delete:${sLive}`]);
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
	assert.equal(registry.get(A).sessionIds.length, 1);
	assert.equal(
		existsSync(env.located.get(sLive)),
		false,
		"live session transcript artifact removed",
	);
});

test("deleteSession on a live session succeeds even if flush throws SessionFormatError", async () => {
	const corruptError = new Error("SessionFormatError: format v4 tool/result at seq 24 requires toolCallId matching its tool source");
	const liveSession = { id: sLive, header: header(sLive, cwdA), events: [] };
	const env = buildRoot({
		headers: [header(s1, cwdA), header(sLive, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, sLive]) },
		live: [liveSession],
	});
	env.sessions.flush = async () => {
		throw corruptError;
	};
	const registry = await mountWorkspaceRegistry(env);
	const res = await registry.deleteManagedSession(sLive);
	assert.deepEqual(res, { deleted: true });
	assert.deepEqual(env.sessions.detached, [sLive]);
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
	assert.equal(
		existsSync(env.located.get(sLive)),
		false,
		"live session transcript artifact removed even after flush failure",
	);
});

test("deleteSession on a dynamically created live session caches header and succeeds even if flush throws", async () => {
	const corruptError = new Error("SessionFormatError: format v4 tool/result at seq 24 requires toolCallId matching its tool source");
	const env = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, sLive]) },
	});
	const dir = join(env.root, `sessions-${sLive}`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "session.jsonl.zstd"), "stub");
	env.located.set(sLive, join(dir, "session.jsonl.zstd"));

	const registry = await mountWorkspaceRegistry(env);
	// 模拟启动后新建的活跃会话加入 store，此时 registry.headers 尚未对其索引
	const liveSession = { id: sLive, header: header(sLive, cwdA), events: [] };
	env.sessions.enter(liveSession);
	env.sessions.flush = async () => {
		throw corruptError;
	};

	assert.equal(registry.headers.has(sLive), false, "headers initially does not have sLive");
	const res = await registry.deleteManagedSession(sLive);
	assert.deepEqual(res, { deleted: true });
	assert.deepEqual(env.sessions.detached, [sLive]);
	assert.deepEqual(env.table.get(A).sessionIds, [s1]);
	assert.equal(
		existsSync(env.located.get(sLive)),
		false,
		"unindexed live session transcript artifact removed",
	);
});

test("deleteSession cascades to SUBAGENT children (origin = subagent) but never to fork branches", async () => {
	// s5: subagent child of s4 (cascade-deleted); s2: fork branch of s4
	// (parentSession set, no subagent origin — an independent user session)
	const env = buildRoot({
		headers: [
			header(s4, cwdA),
			header(s5, cwdA, { parentSession: s4, origin: "subagent" }),
			header(s2, cwdA, { parentSession: s4 }),
		],
		workspaces: { [A]: workspace("D:\\proj-a", [s4, s5, s2]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteManagedSession(s4);
	assert.deepEqual(
		env.cacheCalls.deleted.sort(),
		[s4, s5].sort(),
		"only the subagent child is cascade-deleted",
	);
	assert.deepEqual(
		env.table.get(A).sessionIds,
		[s2],
		"the fork branch survives",
	);
	assert.equal(
		existsSync(env.located.get(s5)),
		false,
		"cascade child transcript artifact removed",
	);
	assert.equal(
		existsSync(env.located.get(s2)),
		true,
		"fork branch transcript dir kept",
	);
	assert.equal(registry.headers.has(s4), false);
	assert.equal(registry.headers.has(s5), false, "级联删除后子会话离开当前头部索引");
	assert.equal(registry.headers.has(s2), true);
});

test("diagnoseOrphanSubagents 识别外部删除导致的孤儿子代理并由 cleanOrphanSubagents 清理", async () => {
	// s4 母会话未在存储中列出（模拟外部已删除）
	// s5 是 s4 的子代理（origin: subagent，成为孤儿）
	// s2 是 s4 的 fork 会话（isSeeded: true，属于独立用户会话，非孤儿）
	const env = buildRoot({
		headers: [
			header(s5, cwdA, { parentSession: s4, origin: "subagent" }),
			header(s2, cwdA, { parentSession: s4, isSeeded: true }),
		],
		workspaces: { [A]: workspace("D:\\\\proj-a", [s5, s2]) },
	});
	env.persistence.stat = async (id) => {
		if (id === s4) return undefined;
		const path = env.located.get(id);
		return path && existsSync(path) ? { mtimeMs: 1 } : undefined;
	};
	const registry = await mountWorkspaceRegistry(env);

	const diagnosis = await registry.diagnoseOrphanSubagents();
	assert.equal(diagnosis.count, 1, "准确识别母会话已被删除的孤儿子代理");
	assert.equal(diagnosis.items[0].sessionId, s5);
	assert.equal(diagnosis.items[0].parentSessionId, s4);

	const cleanResult = await registry.cleanOrphanSubagents();
	assert.deepEqual(cleanResult.cleanedSessionIds, [s5]);
	assert.equal(existsSync(env.located.get(s5)), false, "孤儿子代理转录目录已被物理清理");
	assert.equal(existsSync(env.located.get(s2)), true, "fork 分支会话被完整保留");
	env.persistence.headers = env.persistence.headers.filter((item) => item.id !== s5);

	const after = await registry.diagnoseOrphanSubagents();
	assert.equal(after.count, 0, "清理后孤儿计数清零");
});

test("deleteSession cascades to side chats (origin = side, isSeeded = true, delegationDepth = 0) and nested subagents, never to fork or rewind", async () => {
	// sSideCold: 冷存储中的官方 side 会话（isSeeded: true, delegationDepth: 0, agentPreset: "ptc"）
	// sSideLive: 仅出现在内存 sessions.list() 中的官方 side 会话
	// sSideSub: side 会话下的嵌套 subagent
	// sFork: 普通 fork（origin: undefined, isSeeded: true）
	// sRewind: rewind 分支（origin: "rewind", isSeeded: true）
	const sMain = "session-main-side";
	const sSideCold = "session-side-cold";
	const sSideLive = "session-side-live";
	const sSideSub = "session-side-sub";
	const sFork = "session-fork-seeded";
	const sRewind = "session-rewind-seeded";
	const env = buildRoot({
		headers: [
			header(sMain, cwdA),
			header(sSideCold, cwdA, { parentSession: sMain, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
			header(sSideSub, cwdA, { parentSession: sSideCold, origin: "subagent" }),
			header(sFork, cwdA, { parentSession: sMain, isSeeded: true }),
			header(sRewind, cwdA, { parentSession: sMain, isSeeded: true, origin: "rewind" }),
		],
		workspaces: { [A]: workspace("D:\\proj-a", [sMain, sFork, sRewind]) },
	});
	// sSideLive 放在独立磁盘工件与内存 sessions.list() 中，覆盖内存枚举路径
	const liveSideHeader = header(sSideLive, cwdA, { parentSession: sMain, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" });
	const liveSideDir = join(env.root, "live-side-dir");
	mkdirSync(liveSideDir, { recursive: true });
	env.located.set(sSideLive, liveSideDir);
	env.sessions.live.push({ id: sSideLive, header: liveSideHeader });
	const origStat = env.persistence.stat;
	env.persistence.stat = async (id) => {
		if (id === sSideLive) return existsSync(liveSideDir) ? { mtimeMs: 1 } : undefined;
		return origStat(id);
	};

	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteManagedSession(sMain);

	assert.deepEqual(
		env.cacheCalls.deleted.sort(),
		[sMain, sSideCold, sSideLive, sSideSub].sort(),
		"主会话、冷/热 side 会话及 side 下嵌套 subagent 均被级联删除",
	);
	assert.deepEqual(
		env.table.get(A).sessionIds.sort(),
		[sFork, sRewind].sort(),
		"普通 fork 与 rewind 分支必须保留",
	);
	assert.equal(existsSync(env.located.get(sSideCold)), false, "冷 side 目录已清理");
	assert.equal(existsSync(liveSideDir), false, "内存 side 目录已清理");
	assert.equal(existsSync(env.located.get(sSideSub)), false, "side 下嵌套 subagent 目录已清理");
	assert.equal(existsSync(env.located.get(sFork)), true, "普通 fork 目录必须保留");
	assert.equal(existsSync(env.located.get(sRewind)), true, "rewind 目录必须保留");
	assert.equal(registry.headers.has(sSideCold), false);
	assert.equal(registry.headers.has(sSideSub), false);
	assert.equal(registry.headers.has(sFork), true);
	assert.equal(registry.headers.has(sRewind), true);
});

test("diagnoseOrphanSubagents 与 cleanOrphanSubagents 覆盖孤儿 side 会话并严防误删", async () => {
	// sParentGone: 外部已删除母会话（不在 headers 且磁盘工件缺失）
	// sParentAlive: 正常存活的母会话
	// sParentUnlisted: 不在 headers 但磁盘工件仍在的母会话
	const sParentGone = "session-parent-gone";
	const sParentAlive = "session-parent-alive";
	const sParentUnlisted = "session-parent-unlisted";
	const sSideOrphan = "session-side-orphan";
	const sSideAlive = "session-side-alive";
	const sSideUnlistedParent = "session-side-unlisted-parent";
	const sForkOrphan = "session-fork-orphan";
	const sRewindOrphan = "session-rewind-orphan";

	const env = buildRoot({
		headers: [
			header(sParentAlive, cwdA),
			header(sSideOrphan, cwdA, { parentSession: sParentGone, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
			header(sSideAlive, cwdA, { parentSession: sParentAlive, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
			header(sSideUnlistedParent, cwdA, { parentSession: sParentUnlisted, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
			header(sForkOrphan, cwdA, { parentSession: sParentGone, isSeeded: true }),
			header(sRewindOrphan, cwdA, { parentSession: sParentGone, isSeeded: true, origin: "rewind" }),
		],
		workspaces: { [A]: workspace(cwdA, [sParentAlive, sForkOrphan, sRewindOrphan]) },
	});
	const unlistedParentDir = join(env.root, "unlisted-parent-dir");
	mkdirSync(unlistedParentDir, { recursive: true });
	env.located.set(sParentUnlisted, unlistedParentDir);
	env.persistence.stat = async (id) => {
		if (id === sParentGone) return undefined;
		const path = env.located.get(id);
		return path && existsSync(path) ? { mtimeMs: 1 } : undefined;
	};

	const registry = await mountWorkspaceRegistry(env);
	const diagnosis = await registry.diagnoseOrphanSubagents();
	assert.deepEqual(
		diagnosis.items.map((item) => item.sessionId),
		[sSideOrphan],
		"仅检出母会话确证缺失的孤儿 side 会话（即使 isSeeded: true 且 delegationDepth: 0）",
	);
	assert.equal(diagnosis.items[0].parentSessionId, sParentGone);

	// 显式传入混合 ID：仅真孤儿 side 被清理，活母会话 side / 工件尚存母会话 side / fork / rewind 全部跳过
	const explicitClean = await registry.cleanOrphanSubagents({
		sessionIds: [sSideAlive, sSideUnlistedParent, sForkOrphan, sRewindOrphan, sSideOrphan],
	});
	assert.deepEqual(explicitClean.cleanedSessionIds, [sSideOrphan]);
	assert.deepEqual(
		explicitClean.skippedSessionIds.sort(),
		[sSideAlive, sSideUnlistedParent, sForkOrphan, sRewindOrphan].sort(),
	);
	assert.equal(existsSync(env.located.get(sSideOrphan)), false, "孤儿 side 磁盘工件已清理");
	assert.equal(existsSync(env.located.get(sSideAlive)), true, "活母会话的 side 未被删除");
	assert.equal(existsSync(env.located.get(sSideUnlistedParent)), true, "母会话磁盘工件仍在的 side 未被删除");
	assert.equal(existsSync(env.located.get(sForkOrphan)), true, "普通 fork 未被删除");
	assert.equal(existsSync(env.located.get(sRewindOrphan)), true, "rewind 分支未被删除");
});

test("cleanDeletedWorkspaces 删除排序将 side 与 subagent 会话排在主会话之后", async () => {
	const cwdLoose = "D:\\\\side-order\\\\gone";
	const sMain = SID(1301);
	const sSide = SID(1302);
	const sSub = SID(1303);
	const env = buildRoot({
		headers: [
			// 3 元素夹具：主会话居于中间，保证双侧退回或遗漏 dependent origin 会破坏排序
			header(sSide, cwdLoose, { parentSession: sMain, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
			header(sMain, cwdLoose),
			header(sSub, cwdLoose, { parentSession: sMain, origin: "subagent" }),
		],
		workspaces: {},
	});
	const byId = new Map(env.persistence.headers.map((h) => [h.id, h]));
	rmSync(byId.get(sMain).cwd, { recursive: true, force: true });

	const registry = await mountWorkspaceRegistry(env);
	// 模拟真实持久化层：工件删除后 list() 不再返回该会话，使 sessionKnown 如实返回 false
	env.persistence.list = async () => env.persistence.headers.filter((h) => {
		const p = env.located.get(h.id);
		return p !== undefined && existsSync(p);
	}).map((header) => ({ header }));
	const calls = [];
	const origDeleteCore = registry.deleteSessionCore.bind(registry);
	registry.deleteSessionCore = async (...args) => {
		calls.push(args[0]);
		return origDeleteCore(...args);
	};

	const cleaned = await registry.cleanDeletedWorkspaces();
	assert.deepEqual(cleaned.cleanedCwds, [byId.get(sMain).cwd]);
	assert.deepEqual([...cleaned.cleanedSessionIds].sort(), [sMain, sSide, sSub].sort());
	assert.equal(cleaned.failures.length, 0);
	assert.equal(calls[0], sMain, "主会话必须先于 side 与 subagent 会话删除，以便走级联删除顺序");
	assert.deepEqual(calls, [sMain, sSide, sSub], "side 与 subagent 均由主会话级联触发，而非作为首个顶层目标删除");
});

test("deleteSession 对自环与互环 parentSession 头保持有限步完成且不卡死队列", async () => {
	const sSelf = "session-self-cycle";
	const sA = "session-cycle-a";
	const sB = "session-cycle-b";
	const sAfter = "session-after-cycle";
	const env = buildRoot({
		headers: [
			header(sSelf, cwdA, { parentSession: sSelf, origin: "side", isSeeded: true, delegationDepth: 0 }),
			header(sA, cwdA, { parentSession: sB, origin: "side", isSeeded: true, delegationDepth: 0 }),
			header(sB, cwdA, { parentSession: sA, origin: "subagent" }),
			header(sAfter, cwdA),
		],
		workspaces: { [A]: workspace(cwdA, [sSelf, sA, sB, sAfter]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	// 防护：若未做环防卫导致无限递归，快速抛错而不是挂死测试进程
	let coreCalls = 0;
	const origDeleteCore = registry.deleteSessionCore.bind(registry);
	registry.deleteSessionCore = async (...args) => {
		coreCalls += 1;
		if (coreCalls > 16) {
			throw new Error(`cycle guard missing: deleteSessionCore exceeded 16 calls at ${args[0]}`);
		}
		return origDeleteCore(...args);
	};

	await registry.deleteManagedSession(sSelf);
	assert.equal(existsSync(env.located.get(sSelf)), false, "自环会话应正常删除");
	assert.equal(coreCalls, 1, "自环只应执行一次 deleteSessionCore");

	coreCalls = 0;
	await registry.deleteManagedSession(sA);
	assert.equal(existsSync(env.located.get(sA)), false, "互环 A 应正常删除");
	assert.equal(existsSync(env.located.get(sB)), false, "互环 B 应正常级联删除");
	assert.equal(coreCalls, 2, "互环 A↔B 只应各自执行一次 deleteSessionCore");

	// 确认 enqueueOperation 操作队列未卡死，后续删除仍可正常执行
	await registry.deleteManagedSession(sAfter);
	assert.equal(existsSync(env.located.get(sAfter)), false, "环删除后队列后续操作应正常执行");
});

test("cleanOrphanSubagents 合并孤儿 side 的嵌套 subagent 计数、保护仅在内存中的母会话并去重显式 ID", async () => {
	const sGoneParent = "session-gone-parent-nested";
	const sOrphanSide = "session-orphan-side-nested";
	const sNestedSub = "session-nested-sub-under-side";
	const sMemOnlyParent = "session-memory-only-parent";
	const sSideOfMemParent = "session-side-of-memory-parent";

	const env = buildRoot({
		headers: [
			header(sOrphanSide, cwdA, { parentSession: sGoneParent, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
			header(sNestedSub, cwdA, { parentSession: sOrphanSide, origin: "subagent" }),
			header(sSideOfMemParent, cwdA, { parentSession: sMemOnlyParent, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
		],
		workspaces: { [A]: workspace(cwdA, [sOrphanSide, sSideOfMemParent]) },
	});
	// 母会话仅存在于内存 sessions.get(parentId)，无 header 且无磁盘工件
	env.sessions.live.push({ id: sMemOnlyParent, header: header(sMemOnlyParent, cwdA) });
	env.persistence.stat = async (id) => {
		if (id === sGoneParent || id === sMemOnlyParent) return undefined;
		const path = env.located.get(id);
		return path && existsSync(path) ? { mtimeMs: 1 } : undefined;
	};
	env.persistence.list = async () => env.persistence.headers.filter((h) => {
		const path = env.located.get(h.id);
		return path !== undefined && existsSync(path);
	}).map((header) => ({ header }));

	const registry = await mountWorkspaceRegistry(env);

	// 1. 诊断仅列出孤儿 side（嵌套 subagent 的母会话 side 仍在，仅内存母会话的 side 也受保护）
	const diagnosis = await registry.diagnoseOrphanSubagents();
	assert.deepEqual(
		diagnosis.items.map((item) => item.sessionId),
		[sOrphanSide],
		"诊断应仅列出孤儿 side，排除嵌套 subagent 与内存母会话的 side",
	);

	// 2. 显式传入仅在内存母会话的 side，必须跳过且不删除
	const memClean = await registry.cleanOrphanSubagents({ sessionIds: [sSideOfMemParent] });
	assert.deepEqual(memClean.cleanedSessionIds, []);
	assert.deepEqual(memClean.skippedSessionIds, [sSideOfMemParent]);
	assert.equal(existsSync(env.located.get(sSideOfMemParent)), true, "仅在内存母会话下的 side 不得删除");

	// 3. 显式清理传入重复孤儿 side ID 与不存在 ID，验证级联并入与去重语义
	const cleanRes = await registry.cleanOrphanSubagents({
		sessionIds: [sOrphanSide, sOrphanSide, "non-existent"],
	});
	assert.deepEqual(
		[...cleanRes.cleanedSessionIds].sort(),
		[sOrphanSide, sNestedSub].sort(),
		"cleanedSessionIds 应同时包含孤儿 side 与级联删除的嵌套 subagent 且不重复",
	);
	assert.equal(cleanRes.cleanedSessionIds.length, 2, "重复传入的孤儿 ID 不得重复计入 cleanedSessionIds");
	assert.deepEqual(cleanRes.skippedSessionIds, ["non-existent"], "重复的已删 ID 不得误入 skippedSessionIds");
	assert.deepEqual(cleanRes.failures, []);
	assert.equal(existsSync(env.located.get(sOrphanSide)), false, "孤儿 side 目录应已物理删除");
	assert.equal(existsSync(env.located.get(sNestedSub)), false, "嵌套 subagent 目录应已级联物理删除");
});

test("cleanOrphanSubagents 无参清理孤儿 side 时将级联删除的嵌套 subagent 一并计入且无 skipped", async () => {
	const sGoneParent = "session-gone-parent-auto";
	const sOrphanSide = "session-orphan-side-auto";
	const sNestedSub = "session-nested-sub-auto";
	const env = buildRoot({
		headers: [
			header(sOrphanSide, cwdA, { parentSession: sGoneParent, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
			header(sNestedSub, cwdA, { parentSession: sOrphanSide, origin: "subagent" }),
		],
		workspaces: { [A]: workspace(cwdA, [sOrphanSide]) },
	});
	env.persistence.stat = async (id) => {
		if (id === sGoneParent) return undefined;
		const path = env.located.get(id);
		return path && existsSync(path) ? { mtimeMs: 1 } : undefined;
	};
	env.persistence.list = async () => env.persistence.headers.filter((h) => {
		const path = env.located.get(h.id);
		return path !== undefined && existsSync(path);
	}).map((header) => ({ header }));

	const registry = await mountWorkspaceRegistry(env);
	const cleanRes = await registry.cleanOrphanSubagents();
	assert.deepEqual(
		[...cleanRes.cleanedSessionIds].sort(),
		[sOrphanSide, sNestedSub].sort(),
		"无参清理应合并 side 与级联删除的嵌套 subagent",
	);
	assert.deepEqual(cleanRes.skippedSessionIds, [], "级联已删的嵌套 subagent 不得计入 skippedSessionIds");
	assert.deepEqual(cleanRes.failures, []);
	assert.equal(existsSync(env.located.get(sOrphanSide)), false);
	assert.equal(existsSync(env.located.get(sNestedSub)), false);
});

test("cleanOrphanSubagents 显式反向顺序 [子, 父] 时 cleanedSessionIds 与 skippedSessionIds 不重叠", async () => {
	const sGoneParent = "session-gone-parent-rev";
	const sOrphanSide = "session-orphan-side-rev";
	const sNestedSub = "session-nested-sub-rev";
	const env = buildRoot({
		headers: [
			header(sOrphanSide, cwdA, { parentSession: sGoneParent, isSeeded: true, delegationDepth: 0, agentPreset: "ptc", origin: "side" }),
			header(sNestedSub, cwdA, { parentSession: sOrphanSide, origin: "subagent" }),
		],
		workspaces: { [A]: workspace(cwdA, [sOrphanSide]) },
	});
	env.persistence.stat = async (id) => {
		if (id === sGoneParent) return undefined;
		const path = env.located.get(id);
		return path && existsSync(path) ? { mtimeMs: 1 } : undefined;
	};
	env.persistence.list = async () => env.persistence.headers.filter((h) => {
		const path = env.located.get(h.id);
		return path !== undefined && existsSync(path);
	}).map((header) => ({ header }));

	const registry = await mountWorkspaceRegistry(env);
	const cleanRes = await registry.cleanOrphanSubagents({
		sessionIds: [sNestedSub, sOrphanSide],
	});
	assert.deepEqual(
		[...cleanRes.cleanedSessionIds].sort(),
		[sOrphanSide, sNestedSub].sort(),
		"反向顺序下仍应合并 side 与级联删除的嵌套 subagent",
	);
	assert.deepEqual(cleanRes.skippedSessionIds, [], "随后被级联删除的嵌套 subagent 不得残留于 skippedSessionIds");
	assert.deepEqual(cleanRes.failures, []);
	assert.equal(existsSync(env.located.get(sOrphanSide)), false);
	assert.equal(existsSync(env.located.get(sNestedSub)), false);
});

test("diagnoseOrphanSubagents 防误删、支持播种型子代理且显式清理校验母会话", async () => {
	// s1: 活着且在 headers 里的普通母会话
	// s2: s1 的子代理（母会话活着，绝不能判定为孤儿）
	// s4: 外部已删除的母会话（headers 中缺失且磁盘工件也缺失）
	// s5: s4 的普通子代理（origin: "subagent"，孤儿）
	// s6: s4 的播种型子代理（origin: "subagent", isSeeded: true，孤儿，不可漏检）
	// s7: s8 的子代理；s8 不在 headers 里（模拟读头失败），但磁盘上 s8 工件存在（绝不能误删 s7）
	const s7 = "session-7-child-of-unlisted";
	const s8 = "session-8-unlisted-parent";
	const s6 = "session-6-seeded-subagent";
	const env = buildRoot({
		headers: [
			header(s1, cwdA),
			header(s2, cwdA, { parentSession: s1, origin: "subagent" }),
			header(s5, cwdA, { parentSession: s4, origin: "subagent" }),
			header(s6, cwdA, { parentSession: s4, origin: "subagent", isSeeded: true }),
			header(s7, cwdA, { parentSession: s8, origin: "subagent" }),
		],
		workspaces: { [A]: workspace("D:\\\\proj-a", [s1, s2, s5, s6, s7]) },
	});
	// 模拟 s8 磁盘工件依然存在，而 s4 磁盘工件彻底不存在
	env.located.set(s8, join(env.root, "s8-directory"));
	env.located.set(s6, join(env.root, "s6-directory"));
	env.located.set(s7, join(env.root, "s7-directory"));
	mkdirSync(env.located.get(s8), { recursive: true });
	mkdirSync(env.located.get(s6), { recursive: true });
	mkdirSync(env.located.get(s7), { recursive: true });
	env.persistence.stat = async (id) => {
		if (id === s4) return undefined;
		const path = env.located.get(id);
		return path && existsSync(path) ? { mtimeMs: 1 } : undefined;
	};

	const registry = await mountWorkspaceRegistry(env);

	const diagnosis = await registry.diagnoseOrphanSubagents();
	const orphanIds = diagnosis.items.map((i) => i.sessionId).sort();
	assert.deepEqual(orphanIds, [s5, s6].sort(), "包含普通子代理与播种型子代理，排除母会话工件尚存的 s7 和活着的 s2");

	// 显式传入存活子代理 s2，必须被安全跳过，不能删除
	const explicitClean = await registry.cleanOrphanSubagents({ sessionIds: [s2, s5] });
	assert.deepEqual(explicitClean.skippedSessionIds, [s2], "母会话尚存的子代理必须被跳过");
	assert.deepEqual(explicitClean.cleanedSessionIds, [s5], "真孤儿被清理");
	assert.equal(existsSync(env.located.get(s2)), true, "活着母会话的子代理未被删除");
});

test("diagnoseOrphanSubagents: 母会话文件存在但 stat 返回 undefined 时（如空文件或头部坏 JSON），绝不误判孤儿", async () => {
	const s10 = "parent-with-broken-json";
	const s11 = "child-of-broken-parent";
	const env = buildRoot({
		headers: [
			header(s11, cwdA, { parentSession: s10, origin: "subagent" }),
		],
		workspaces: { [A]: workspace("D:\\\\proj-a", [s11]) },
	});
	const projectDir = join(env.root, "proj-0");
	const s10Dir = join(projectDir, s10);
	mkdirSync(s10Dir, { recursive: true });
	writeFileSync(join(s10Dir, "session.v4.jsonl.zstd"), "{broken-json-corrupt");

	env.persistence.root = env.root;
	env.persistence.stat = async (id) => {
		if (id === s10) return undefined;
		const path = env.located.get(id);
		return path && existsSync(path) ? { mtimeMs: 1 } : undefined;
	};

	const registry = await mountWorkspaceRegistry(env);
	const diagnosis = await registry.diagnoseOrphanSubagents();
	assert.equal(diagnosis.count, 0, "母会话物理文件依然在磁盘，子代理绝不能被误判为孤儿");

	const clean = await registry.cleanOrphanSubagents();
	assert.deepEqual(clean.cleanedSessionIds, [], "绝不执行清理");
	assert.equal(existsSync(env.located.get(s11)), true, "子代理日志完整保留");
});

test("deleteSession removes current index entries without blocking later host re-indexing", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2]) },
		archived: [s2],
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteManagedSession(s2);
	env.persistence.headers = env.persistence.headers.filter((item) => item.id !== s2);
	assert.equal(registry.headers.has(s2), false, "成功删除后移除当前头部索引");
	await assert.rejects(registry.archiveSession(s2), (error) =>
		error?.name === "WorkspaceUnknownSessionError" || error?.constructor?.name === "WorkspaceUnknownSessionError");
	assert.equal(
		env.global.archivedSessionIds.includes(s2),
		false,
		"deleted session must not re-enter the archive set",
	);
	assert.deepEqual(await registry.deleteManagedSession(s2), { deleted: true });
	// deletion forgets the current in-memory header; later host indexing is not blocked.
	assert.equal(await registry.sessionKnown(sUnknown), false);
	await registry.indexHeaders([header(s2, cwdA)]);
	assert.equal(await registry.sessionKnown(s2), true, "无墓碑拦截，官方索引逻辑可重新收录该 ID");
	assert.equal(await registry.sessionKnown(s1), true);
});

test("markRemoteMethod registers single and batch archive methods on the service prototype", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	const methods = remoteMethods(registry).map((item) => item.method);
	assert.ok(
		methods.includes("unarchiveSession"),
		"unarchiveSession must be marked Remote",
	);
	assert.equal(
		methods.includes("deleteSession"),
		false,
		"deleteSession must not be marked Remote by plugin",
	);
	assert.ok(
		methods.includes("deleteManagedSession"),
		"deleteManagedSession must be marked Remote",
	);
	assert.ok(
		methods.includes("deleteArchivedSessions"),
		"deleteArchivedSessions must be marked Remote",
	);
	assert.ok(
		methods.includes("archivedSessionMetadata"),
		"archivedSessionMetadata must be marked Remote",
	);
});

test("级联删除对已删除的子代理工件保持幂等", async () => {
	const env = buildRoot({
		headers: [
			header(s4, cwdA),
			header(s5, cwdA, { parentSession: s4, origin: "subagent" }),
		],
		workspaces: { [A]: workspace("D:\\proj-a", [s4, s5]) },
	});
	const registry = await mountWorkspaceRegistry(env);
	await registry.deleteManagedSession(s5);
	await registry.deleteManagedSession(s4);
	assert.equal(existsSync(env.located.get(s4)), false);
	assert.equal(existsSync(env.located.get(s5)), false);
	assert.equal(registry.headers.has(s4), false);
	assert.equal(registry.headers.has(s5), false);
});

test("typert gateway SRC: claims + dispatch single and batch archive methods end to end", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: {
			[A]: workspace("D:\\proj-a", [s1, s2]),
			[B]: workspace("D:\\proj-b", [s3]),
		},
	});
	const registry = await mountWorkspaceRegistry(env);
	new TypertRegistry(env.ctx);
	let captured;
	env.ctx.provide("connection", {
		rpc: {
			intercept(channel, matches, handler, options) {
				captured = { channel, matches, handler, options };
				return () => {};
			},
		},
	});
	new TypertGatewayService(env.ctx);
	await tick(); // ctx.inject registers the interceptor asynchronously
	assert.ok(captured, "gateway must register a /api interceptor");
	assert.ok(
		env.ctx.get("typert").local.get("workspaceRegistry/deleteManagedSession") !==
			undefined,
		"late typert still receives the host contribution",
	);
	assert.equal(captured.channel, "/api");
	assert.equal(captured.matches("workspaceRegistry/setSessionFavorite"), true);
	const favorite = await gatewayCall(captured.handler, "workspaceRegistry/setSessionFavorite", { input: { sessionId: s1, favorite: true } });
	assert.equal(favorite.ok, true);
	assert.deepEqual(favorite.value.favoriteSessionIds, [s1]);
	const favorites = await gatewayCall(captured.handler, "workspaceRegistry/favoriteSessions", {});
	assert.deepEqual(favorites.value.favoriteSessionIds, [s1]);
	const malformedFavorite = await gatewayCall(captured.handler, "workspaceRegistry/setSessionFavorite", { input: { sessionId: s1, favorite: "true" } });
	assert.equal(malformedFavorite.ok, false);
	// 通过真实网关验证新描述符的参数解析、只读调用及返回编解码。
    await registry.archiveSession(s1);
    env.persistence.open = async () => ({
      header: env.persistence.headers.find((item) => item.id === s1),
      inheritedEventCount: 0,
      read: async () => ({ events: [{ seq: 1, type: "user/message", data: { content: "检索测试正文" } }] }),
      close: async () => {},
    });
    const searched = await gatewayCall(captured.handler, "workspaceRegistry/searchArchivedContent", { input: { sessionIds: [s1], query: "正文" } });
    assert.equal(searched.ok, true);
    assert.equal(searched.value.items[0].sessionId, s1);
    const previewed = await gatewayCall(captured.handler, "workspaceRegistry/previewArchivedSession", { input: { sessionId: s1 } });
    assert.equal(previewed.ok, true);
    assert.equal(previewed.value.messages[0].text, "检索测试正文");
    const invalidSearch = await gatewayCall(captured.handler, "workspaceRegistry/searchArchivedContent", { input: { sessionIds: [s1], query: "" } });
    assert.equal(invalidSearch.ok, false);
    // SRC claims for the new endpoints
	assert.equal(captured.matches("workspaceRegistry/unarchiveSession"), true);
	assert.equal(captured.matches("workspaceRegistry/deleteManagedSession"), true);
	assert.equal(captured.matches("workspaceRegistry/deleteSession"), false);
	assert.equal(
		captured.matches("workspaceRegistry/deleteArchivedSessions"),
		true,
	);
	assert.equal(
		captured.matches("workspaceRegistry/archivedSessionMetadata"),
		true,
	);
	// legacy endpoints stay with the apiproxy (not claimed)
	assert.equal(captured.matches("workspace.archiveSession"), false);
	assert.equal(captured.matches("workspace.list"), false);
	// dispatch: unarchiveSession
	const unarchive = await gatewayCall(captured.handler, "workspaceRegistry/unarchiveSession", { sessionId: s1 });
	assert.equal(unarchive.ok, true);
	assert.deepEqual(unarchive.value, { archivedSessionIds: [] });
	await registry.archiveSession(s1);
	const metadata = await gatewayCall(captured.handler, "workspaceRegistry/archivedSessionMetadata", {});
	assert.equal(metadata.ok, true);
	assert.deepEqual(metadata.value, {
		items: [{ sessionId: s1, createdAt: 1700000000000 }],
	});
	await registry.unarchiveSession(s1);
	await registry.archiveSession(s1);
	await registry.archiveSession(s2);
	const deleteBatch = await gatewayCall(captured.handler, "workspaceRegistry/deleteArchivedSessions", { target: { scope: "workspace", workspaceId: A } });
	assert.equal(deleteBatch.ok, true);
	assert.deepEqual(deleteBatch.value.requestedSessionIds, [s1, s2]);
	assert.deepEqual(deleteBatch.value.deletedSessionIds, [s1, s2]);
	assert.deepEqual(deleteBatch.value.failures, []);
	// dispatch: deleteManagedSession
	const del = await gatewayCall(captured.handler, "workspaceRegistry/deleteManagedSession", { sessionId: s3 });
	assert.equal(del.ok, true);
	assert.deepEqual(del.value, { deleted: true });
	assert.deepEqual(env.table.get(B).sessionIds, []);
	assert.equal(
		existsSync(env.located.get(s3)),
		false,
		"transcript dir removed via gateway dispatch",
	);
	// dispatch: unknown session is cleaned without failing the rpc
	const unknown = await gatewayCall(captured.handler, "workspaceRegistry/deleteManagedSession", { sessionId: sUnknown });
	assert.equal(unknown.ok, true);
	assert.deepEqual(unknown.value, { deleted: true });
	// dispatch: missing args is rejected
	const bad = await gatewayCall(captured.handler, "workspaceRegistry/unarchiveSession", {});
	assert.equal(bad.ok, false);
});

// 生产环境 404：网关优先认 typert.local。Host 必须在 typert 就绪后写入严格描述符。
test("typert local contribution registers deleteManagedSession before SRC discovery", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: {
			[A]: workspace("D:\\proj-a", [s1, s2]),
			[B]: workspace("D:\\proj-b", [s3]),
		},
	});
	new TypertRegistry(env.ctx);
	await mountWorkspaceRegistry(env);
	const local = env.ctx.get("typert").local;
	assert.ok(
		local.get("workspaceRegistry/deleteManagedSession") !== undefined,
		"host must register workspaceRegistry/deleteManagedSession on typert.local",
	);
	assert.equal(
		local.get("workspaceRegistry/deleteSession"),
		undefined,
		"host must not register workspaceRegistry/deleteSession on typert.local",
	);
	assert.ok(
		local.get("workspaceRegistry/unarchiveSession") !== undefined,
		"host must register workspaceRegistry/unarchiveSession on typert.local",
	);
	assert.ok(
		local.get("workspaceRegistry/deleteArchivedSessions") !== undefined,
		"host must register workspaceRegistry/deleteArchivedSessions on typert.local",
	);
	assert.ok(
		local.get("workspaceRegistry/archivedSessionMetadata") !== undefined,
		"host must register workspaceRegistry/archivedSessionMetadata on typert.local",
	);
	assert.equal(
		local.get("workspaceRegistry/deleteManagedSession").service,
		"workspaceRegistry",
	);
	assert.equal(
		local.get("workspaceRegistry/deleteManagedSession").method,
		"deleteManagedSession",
	);
	const deleteManagedSession = local.get("workspaceRegistry/deleteManagedSession");
	assert.equal(typeof deleteManagedSession.parameters[0].codec.create, "function");
	assert.equal(typeof deleteManagedSession.result.create, "function");
	assert.equal(deleteManagedSession.parameters[0].codec.create(), deleteManagedSession.parameters[0].codec.schema);
});
test("legacy workspaceRegistry API surface is intact", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA), header(s3, cwdB)],
		workspaces: {
			[A]: workspace("D:\\proj-a", [s1, s2]),
			[B]: workspace("D:\\proj-b", [s3]),
		},
	});
	const registry = await mountWorkspaceRegistry(env);
	const wsA = registry.get(A);
	await wsA.insertSessionBefore(s2, s1);
	assert.deepEqual(registry.get(A).sessionIds, [s2, s1]);
	assert.equal(await registry.delete(A), true);
	assert.deepEqual(
		registry.list().map((w) => w.id),
		[B],
	);
	await registry.archiveSession(s3);
	assert.deepEqual(env.global.archivedSessionIds, [s3]);
});

test("归档检索与预览只读日志，不激活会话、不修改归档或工作区", async () => {
  const env = buildRoot({ headers: [header(s1), header(s2)], archived: [s1, s2] });
  const registry = await mountWorkspaceRegistry(env);
  const events = [{ type: "user/message", seq: 0, data: { content: [{ type: "text", text: "订单退款" }] } }];
  env.persistence.open = async id => {
    if (id === s2) throw new Error("读取失败");
    return { header: env.persistence.headers.find((item) => item.id === id), inheritedEventCount: 0, read: async () => ({ events }), close: async () => {} };
  };
  const found = await registry.searchArchivedContent({ sessionIds: [s1, s2], query: "退款" });
  assert.equal(found.items[0].sessionId, s1);
  assert.equal(found.failures[0].sessionId, s2);
  const preview = await registry.previewArchivedSession({ sessionId: s1 });
  assert.equal(preview.messages[0].text, "订单退款");
  assert.deepEqual(env.global.archivedSessionIds, [s1, s2]);
  assert.deepEqual(env.persistence.prepared, []);
  await assert.rejects(registry.previewArchivedSession({ sessionId: s3 }), /归档/);
});

test("新版预览关闭只读句柄，失败也关闭，期间恢复的会话不返回旧内容", async () => {
  const env = buildRoot({ headers: [header(s1)], archived: [s1] });
  const registry = await mountWorkspaceRegistry(env);
  let closed = 0;
  env.persistence.open = async (_id, mode) => {
    assert.equal(mode, "read");
    return { header: header(s1), read: async () => { throw new Error("损坏日志"); }, close: async () => { closed++; } };
  };
  await assert.rejects(registry.previewArchivedSession({ sessionId: s1 }), /损坏日志/);
  assert.equal(closed, 1);
  env.persistence.open = async () => ({ header: header(s1), read: async () => { env.global.archivedSessionIds = []; return { events: [] }; }, close: async () => { closed++; } });
  await assert.rejects(registry.previewArchivedSession({ sessionId: s1 }), /归档/);
  assert.equal(closed, 2);
});

test('未归档正文搜索读取已知会话且不改变归档状态', async()=>{
 const env=buildRoot({headers:[header(s1)],archived:[]});
 const registry=await mountWorkspaceRegistry(env);
 env.persistence.open=async()=>({header:header(s1),inheritedEventCount:0,read:async()=>({events:[{seq:0,type:'user/message',data:{source:{kind:'user'},content:'审查订单'}}]}),close:async()=>{}});
 const result=await registry.searchSessionContent({sessionIds:[s1],query:'审查'});
 assert.equal(result.items[0].sessionId,s1);
 assert.deepEqual(env.global.archivedSessionIds,[]);
 assert.deepEqual(env.persistence.prepared,[]);
});

test('并发正文批量检索保持命中与失败列表的输入顺序', async()=>{
 const env=buildRoot({headers:[header(s1),header(s2),header(s3)],archived:[]});
 const registry=await mountWorkspaceRegistry(env);
 env.persistence.open=async(id)=>({
  header:header(id),
  inheritedEventCount:0,
  read:async()=>{
   if(id===s1) await new Promise((r)=>setTimeout(r,20));
   if(id===s2) throw new Error('读取损坏');
   return {events:[{seq:0,type:'user/message',data:{source:{kind:'user'},content:`关键词-${id}`}}]};
  },
  close:async()=>{}
 });
 const result=await registry.searchSessionContent({sessionIds:[s1,s2,s3,sUnknown],query:'关键词'});
 assert.deepEqual(result.items.map((item)=>item.sessionId),[s1,s3]);
 assert.deepEqual(result.failures.map((row)=>row.sessionId),[s2,sUnknown]);
});

test("批量正文检索以最多 4 路并发读取且不退化为串行", async () => {
	const ids = Array.from({ length: 6 }, (_, index) => SID(index + 10));
	const env = buildRoot({ headers: ids.map((id) => header(id)), archived: ids });
	const registry = await mountWorkspaceRegistry(env);
	let inFlight = 0;
	let maxInFlight = 0;
	let releaseFirstWave;
	const firstWaveReady = new Promise((resolve) => {
		releaseFirstWave = resolve;
	});
	let released = false;
	const safetyTimer = setTimeout(() => {
		if (!released) {
			released = true;
			releaseFirstWave();
		}
	}, 40);
	env.persistence.open = async (id) => ({
		header: header(id),
		inheritedEventCount: 0,
		read: async () => {
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			if (inFlight >= 4 && !released) {
				released = true;
				clearTimeout(safetyTimer);
				releaseFirstWave();
			}
			await firstWaveReady;
			inFlight--;
			return { events: [{ seq: 0, type: "user/message", data: { source: { kind: "user" }, content: `并发-${id}` } }] };
		},
		close: async () => {},
	});
	const result = await registry.searchArchivedContent({ sessionIds: ids, query: "并发" });
	clearTimeout(safetyTimer);
	assert.equal(result.items.length, 6);
	assert.equal(result.failures.length, 0);
	assert.ok(maxInFlight > 1 && maxInFlight <= 4, `expected 2..4 concurrent reads, got ${maxInFlight}`);
	assert.equal(maxInFlight, 4);
});

test("deleteSession and unknown archived cleanup remove sessionId from pinnedSessionIds", async () => {
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1, s2, sUnknown]) },
		archived: [sUnknown],
	});
	env.global.pinnedSessionIds = [s1, sUnknown, s2];
	const registry = await mountWorkspaceRegistry(env);

	await registry.deleteManagedSession(s1);
	assert.deepEqual(env.global.pinnedSessionIds, [sUnknown, s2], "删除未归档置顶会话时必须移除 pinnedSessionIds");

	await registry.deleteArchivedSessions({ scope: "all" });
	assert.deepEqual(env.global.archivedSessionIds, []);
	assert.deepEqual(env.global.pinnedSessionIds, [s2], "清理未知已归档会话时也必须移除残留的 pinnedSessionIds");

	const legacy = buildRoot({
		headers: [header(s2, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s2]) },
	});
	delete legacy.global.pinnedSessionIds;
	const legacyRegistry = await mountWorkspaceRegistry(legacy);
	assert.deepEqual(await legacyRegistry.deleteManagedSession(s2), { deleted: true });
	assert.equal("pinnedSessionIds" in legacy.global, false, "旧状态缺少 pinnedSessionIds 时不得破坏兼容");
});

test("diagnoseDeletedWorkspaces 准确区分失效工作区、仍在本地工作区、已注册工作区与真未分组会话", async () => {
	const cwdMissing = "D:\\deleted-missing-proj";
	const cwdPresent = "D:\\deleted-present-proj";
	const cwdActive = "D:\\registered-proj";
	const sReg = SID(101);
	const sRegOrphan = SID(102);
	const sMissUnarchived = SID(103);
	const sMissArchived = SID(104);
	const sMissBlank = SID(105);
	const sMissSub = SID(106);
	const sPresArchived = SID(107);
	const sPresRunning = SID(108);
	const sNoCwd = SID(109);
	const sIm = "im:dingtalk:chat1";

	const env = buildRoot({
		headers: [
			header(sReg, cwdActive),
			header(sRegOrphan, cwdActive),
			header(sMissUnarchived, cwdMissing),
			header(sMissArchived, cwdMissing),
			header(sMissBlank, cwdMissing),
			header(sMissSub, cwdMissing, { parentSession: sMissUnarchived, origin: "subagent" }),
			header(sPresArchived, cwdPresent),
			header(sPresRunning, cwdPresent),
			header(sNoCwd, undefined),
		],
		workspaces: { [A]: workspace(cwdActive, [sReg]) },
		archived: [sMissArchived, sPresArchived],
	});
	// 让 cwdMissing 对应的临时目录在磁盘上被删除（模拟项目文件夹已被用户删掉）
	const realMissingDir = env.persistence.headers.find((h) => h.id === sMissUnarchived).cwd;
	const realPresentDir = env.persistence.headers.find((h) => h.id === sPresArchived).cwd;
	rmSync(realMissingDir, { recursive: true, force: true });
	// im: 会话含 Windows 非法路径冒号，直接追加到持久化列表避免 buildRoot 建目录失败
	env.persistence.headers.push(header(sIm, realMissingDir));
	env.projCache.cachedSnapshot = (h) => (h.id === sMissBlank ? { values: { sessionListMetadata: { blank: true } } } : undefined);

	// 模拟 sPresRunning 存在运行中活动
	env.ctx.on("workspace/session-activity", ({ sessionId }, next) => (sessionId === sPresRunning ? [{ kind: "turn" }] : next()));

	const registry = await mountWorkspaceRegistry(env);
	const diagnosis = await registry.diagnoseDeletedWorkspaces();

	assert.equal(diagnosis.count, 2, "仅识别未注册的两个工作区路径，忽略已注册 cwdActive、无 cwd 和 im: 会话");
	assert.equal(diagnosis.totalSessions, 6, "缺失目录 4 条 + 本地仍在 2 条");
	assert.equal(diagnosis.items[0].cwd, realMissingDir, "失效目录应优先排在前面");
	assert.deepEqual(
		{
			directoryExists: diagnosis.items[0].directoryExists,
			unarchivedCount: diagnosis.items[0].unarchivedCount,
			archivedCount: diagnosis.items[0].archivedCount,
			hiddenCount: diagnosis.items[0].hiddenCount,
			totalCount: diagnosis.items[0].totalCount,
			hasActive: diagnosis.items[0].hasActive,
		},
		{
			directoryExists: false,
			unarchivedCount: 1,
			archivedCount: 1,
			hiddenCount: 2,
			totalCount: 4,
			hasActive: false,
		},
	);
	assert.deepEqual(
		{
			cwd: diagnosis.items[1].cwd,
			directoryExists: diagnosis.items[1].directoryExists,
			unarchivedCount: diagnosis.items[1].unarchivedCount,
			archivedCount: diagnosis.items[1].archivedCount,
			hiddenCount: diagnosis.items[1].hiddenCount,
			totalCount: diagnosis.items[1].totalCount,
			hasActive: diagnosis.items[1].hasActive,
		},
		{
			cwd: realPresentDir,
			directoryExists: true,
			unarchivedCount: 1,
			archivedCount: 1,
			hiddenCount: 0,
			totalCount: 2,
			hasActive: true,
		},
	);
});

test("diagnoseDeletedWorkspaces 不把已登记主会话的子代理当作旧目录残留，清理也不误删它们", async () => {
	const cwdNew = "D:\\\\moved-ws\\\\new-location";
	const cwdOldGone = "D:\\\\moved-ws\\\\old-location";
	const cwdOldPresent = "D:\\\\moved-ws\\\\unregistered-but-present";
	const cwdLoose = "D:\\\\moved-ws\\\\really-unlinked";
	const sMain = SID(1101);
	const sChild = SID(1102);
	const sGrandchild = SID(1103);
	const sChildPresent = SID(1104);
	const sLooseParent = SID(1105);
	const sLooseChild = SID(1106);

	const env = buildRoot({
		headers: [
			header(sMain, cwdNew),
			header(sChild, cwdOldGone, { parentSession: sMain, origin: "subagent" }),
			header(sGrandchild, cwdOldGone, { parentSession: sChild, origin: "subagent" }),
			header(sChildPresent, cwdOldPresent, { parentSession: sMain, origin: "subagent" }),
			header(sLooseParent, cwdLoose),
			header(sLooseChild, cwdLoose, { parentSession: sLooseParent, origin: "subagent" }),
		],
		workspaces: { [A]: workspace(cwdNew, [sMain]) },
	});
	const byId = new Map(env.persistence.headers.map((h) => [h.id, h]));
	rmSync(byId.get(sChild).cwd, { recursive: true, force: true });
	rmSync(byId.get(sLooseParent).cwd, { recursive: true, force: true });

	const registry = await mountWorkspaceRegistry(env);
	const diagnosis = await registry.diagnoseDeletedWorkspaces();
	assert.equal(diagnosis.count, 1, "主会话仍在工作区时，它的子代理/孙代理会话即使 cwd 是旧路径也不得生成残留分组");
	assert.equal(diagnosis.totalSessions, 2);
	assert.deepEqual(
		diagnosis.items.map((item) => ({
			cwd: item.cwd,
			directoryExists: item.directoryExists,
			unarchivedCount: item.unarchivedCount,
			archivedCount: item.archivedCount,
			hiddenCount: item.hiddenCount,
			totalCount: item.totalCount,
		})),
		[{
			cwd: byId.get(sLooseParent).cwd,
			directoryExists: false,
			unarchivedCount: 1,
			archivedCount: 0,
			hiddenCount: 1,
			totalCount: 2,
		}],
	);

	const cleaned = await registry.cleanDeletedWorkspaces();
	assert.deepEqual(cleaned.cleanedCwds, [byId.get(sLooseParent).cwd]);
	assert.deepEqual([...cleaned.cleanedSessionIds].sort(), [sLooseParent, sLooseChild].sort());
	assert.equal(cleaned.failures.length, 0);
	assert.equal(existsSync(env.located.get(sChild)), true, "已登记主会话的子代理日志不得被默认清理");
	assert.equal(existsSync(env.located.get(sGrandchild)), true, "多级子代理日志不得被默认清理");
	assert.equal(existsSync(env.located.get(sChildPresent)), true, "旧目录仍在时也不得被当作可恢复的未关联工作区");
	assert.equal(existsSync(env.located.get(sMain)), true, "主会话日志保持不动");
});

test("hasAccountedAncestor 仅沿 subagent/side 追溯：普通 fork 与 rewind 不误随源会话归属，side 与环状链路行为正确", async () => {
	const cwdWsA = "D:\\\\origin-check\\\\ws-a";
	const cwdWsB = "D:\\\\origin-check\\\\ws-b";
	const cwdOldGone = "D:\\\\origin-check\\\\old-gone";
	const cwdForkGone = "D:\\\\origin-check\\\\fork-gone";
	const cwdCyclePresent = "D:\\\\origin-check\\\\cycle-present";

	const sMain = SID(1201);
	const sSide = SID(1202);
	const sSideSub = SID(1203);
	const sRewindAccounted = SID(1204);
	const sRewindSub = SID(1205);
	const sForkDetached = SID(1206);
	const sForkSub = SID(1207);
	const sRewindDetached = SID(1208);
	const sRewindDetachedSub = SID(1213);
	const sAccountedMissing = SID(1214);
	const sChildOfMissingAccounted = SID(1215);
	const sForkReattach = SID(1209);
	const sRewindReattach = SID(1210);
	const sCyc1 = SID(1211);
	const sCyc2 = SID(1212);

	const env = buildRoot({
		headers: [
			header(sMain, cwdWsA),
			header(sSide, cwdOldGone, { parentSession: sMain, origin: "side", isSeeded: true }),
			header(sSideSub, cwdOldGone, { parentSession: sSide, origin: "subagent" }),
			header(sRewindAccounted, cwdWsA, { parentSession: sMain, origin: "rewind", isSeeded: true }),
			header(sRewindSub, cwdOldGone, { parentSession: sRewindAccounted, origin: "subagent" }),
			header(sChildOfMissingAccounted, cwdOldGone, { parentSession: sAccountedMissing, origin: "subagent" }),
			header(sForkDetached, cwdForkGone, { parentSession: sMain, isSeeded: true }),
			header(sForkSub, cwdForkGone, { parentSession: sForkDetached, origin: "subagent" }),
			header(sRewindDetached, cwdForkGone, { parentSession: sMain, origin: "rewind", isSeeded: true }),
			header(sRewindDetachedSub, cwdForkGone, { parentSession: sRewindDetached, origin: "subagent" }),
			header(sForkReattach, cwdWsB, { parentSession: sMain, isSeeded: true }),
			header(sRewindReattach, cwdWsB, { parentSession: sMain, origin: "rewind", isSeeded: true }),
			header(sCyc1, cwdCyclePresent, { parentSession: sCyc2, origin: "subagent" }),
			header(sCyc2, cwdCyclePresent, { parentSession: sCyc1, origin: "subagent" }),
		],
		workspaces: {
			[A]: workspace(cwdWsA, [sMain, sRewindAccounted, sAccountedMissing]),
			[B]: workspace(cwdWsB, []),
		},
	});
	const byId = new Map(env.persistence.headers.map((h) => [h.id, h]));
	rmSync(byId.get(sSide).cwd, { recursive: true, force: true });
	rmSync(byId.get(sForkDetached).cwd, { recursive: true, force: true });

	const registry = await mountWorkspaceRegistry(env);

	const diagnosis = await registry.diagnoseDeletedWorkspaces();
	assert.equal(diagnosis.count, 2, "side/rewind 下子代理及缺失父头但已登记的祖先均不误报，未登记 fork/rewind 及成环组仍应检出");
	assert.deepEqual(
		diagnosis.items.map((item) => ({ cwd: item.cwd, directoryExists: item.directoryExists, totalCount: item.totalCount, hiddenCount: item.hiddenCount })),
		[
			{ cwd: byId.get(sForkDetached).cwd, directoryExists: false, totalCount: 4, hiddenCount: 2 },
			{ cwd: byId.get(sCyc1).cwd, directoryExists: true, totalCount: 2, hiddenCount: 2 },
		],
	);

	const reattachable = await registry.diagnoseReattachableWorkspaces();
	assert.equal(reattachable.count, 1, "未关联的历史 fork 与 rewind 会话仍应识别为可重新关联");
	assert.equal(reattachable.totalSessions, 2);
	assert.equal(reattachable.items[0].hiddenCount, 0);

	const restored = await registry.restoreWorkspaceHistory({ cwd: byId.get(sForkReattach).cwd });
	assert.deepEqual([...restored.restoredSessionIds].sort(), [sForkReattach, sRewindReattach].sort());

	const cleaned = await registry.cleanDeletedWorkspaces();
	assert.deepEqual([...cleaned.cleanedSessionIds].sort(), [sForkDetached, sForkSub, sRewindDetached, sRewindDetachedSub].sort());
	assert.equal(existsSync(env.located.get(sSide)), true, "已登记主会话的 side 会话不得被默认清理");
	assert.equal(existsSync(env.located.get(sSideSub)), true, "side 下的子代理不得被默认清理");
	assert.equal(existsSync(env.located.get(sRewindSub)), true, "已登记 rewind 会话的子代理不得被默认清理");
	assert.equal(existsSync(env.located.get(sChildOfMissingAccounted)), true, "父头缺失但 parentSession 已登记在工作区的子代理不得被误清");
});

test("cleanDeletedWorkspaces 默认只清失效目录并清理空桶与标记，显式清理绝不删除本地项目文件夹", async () => {
	const cwdMissing = "D:\\clean-missing";
	const cwdPresent = "D:\\clean-present";
	const m1 = SID(201);
	const m2 = SID(202);
	const p1 = SID(203);

	const env = buildRoot({
		headers: [
			header(m1, cwdMissing),
			header(m2, cwdMissing, { isBlank: true }),
			header(p1, cwdPresent),
		],
		archived: [m1, p1],
	});
	env.global.pinnedSessionIds.push(m1, p1);
	const realMissingDir = env.persistence.headers.find((h) => h.id === m1).cwd;
	const realPresentDir = env.persistence.headers.find((h) => h.id === p1).cwd;
	rmSync(realMissingDir, { recursive: true, force: true });
	writeFileSync(join(realPresentDir, "README.md"), "# keep me");

	// 将 m1/m2 放到标准官方 JSONL --*-- 桶目录结构下，验证删除所有会话后空桶也会一并清理
	const bucketName = `--${realMissingDir.replace(/[\\/:]+/g, "-").replace(/^-+/, "")}--`;
	const dirM1 = installJsonlLayout(env, m1, { project: bucketName });
	installJsonlLayout(env, m2, { project: bucketName });
	const bucketDir = dirname(dirM1);

	const registry = await mountWorkspaceRegistry(env);

	// 1) 无参默认仅清理失效目录
	const defaultRes = await registry.cleanDeletedWorkspaces();
	assert.deepEqual(defaultRes.cleanedCwds, [realMissingDir]);
	assert.deepEqual([...defaultRes.cleanedSessionIds].sort(), [m1, m2].sort());
	assert.equal(defaultRes.failures.length, 0);
	assert.equal(existsSync(bucketDir), false, "会话全删后空的 --*-- 桶目录应一并移除");
	assert.equal(env.global.archivedSessionIds.includes(m1), false, "归档标记同步清理");
	assert.equal(env.global.pinnedSessionIds.includes(m1), false, "置顶标记同步清理");
	assert.equal(existsSync(env.located.get(p1)), true, "本地仍存在目录的残留会话在默认模式下保留");
	env.persistence.headers = env.persistence.headers.filter((h) => h.id !== m1 && h.id !== m2);

	// 2) 显式传入本地仍在的目录路径时仅清理 DSH 会话日志，绝不删除本地项目目录或源码文件
	const explicitRes = await registry.cleanDeletedWorkspaces({ cwds: [realPresentDir] });
	assert.deepEqual(explicitRes.cleanedCwds, [realPresentDir]);
	assert.deepEqual(explicitRes.cleanedSessionIds, [p1]);
	assert.equal(existsSync(env.located.get(p1)), false, "DSH 会话日志已被物理移除");
	assert.equal(existsSync(realPresentDir), true, "绝不能删除用户本地项目目录");
	assert.equal(readFileSync(join(realPresentDir, "README.md"), "utf8"), "# keep me", "本地文件必须完好无损");
	env.persistence.headers = env.persistence.headers.filter((h) => h.id !== p1);

	const after = await registry.diagnoseDeletedWorkspaces();
	assert.equal(after.count, 0);
});

test("cleanDeletedWorkspaces 阻止清理存在运行中会话的工作区，并在活动结束后允许清理", async () => {
	const cwdBusy = "D:\\busy-deleted";
	const sBusy = SID(301);
	const sIdle = SID(302);
	const env = buildRoot({
		headers: [header(sBusy, cwdBusy), header(sIdle, cwdBusy)],
	});
	const realBusyDir = env.persistence.headers.find((h) => h.id === sBusy).cwd;
	rmSync(realBusyDir, { recursive: true, force: true });

	let isRunning = true;
	env.ctx.on("workspace/session-activity", ({ sessionId }, next) => (isRunning && sessionId === sBusy ? [{ kind: "subagent" }] : next()));

	const registry = await mountWorkspaceRegistry(env);
	const blocked = await registry.cleanDeletedWorkspaces({ cwds: [realBusyDir] });
	assert.deepEqual(blocked.cleanedCwds, []);
	assert.deepEqual(blocked.cleanedSessionIds, []);
	assert.equal(blocked.failures.length, 1, "存在活跃会话时整个工作区应被拦截并记入 failures");
	assert.equal(blocked.failures[0].code, "ACTIVE_SESSION");
	assert.equal(blocked.failures[0].activeCount, 1);
	assert.equal(existsSync(env.located.get(sIdle)), true, "同一工作区下的其它会话也不得被误删");

	isRunning = false;
	const retried = await registry.cleanDeletedWorkspaces({ cwds: [realBusyDir] });
	assert.deepEqual(retried.cleanedCwds, [realBusyDir]);
	assert.deepEqual([...retried.cleanedSessionIds].sort(), [sBusy, sIdle].sort());
	assert.equal(retried.failures.length, 0);
});

test("diagnoseDeletedWorkspaces/cleanDeletedWorkspaces 排除 dsh-im-session- 并在真盘级联删除子代理时完整计入 cleanedSessionIds", async () => {
	const cwdImOnly = "D:\\\\im-only-cwd";
	const cwdCascade = "D:\\\\cascade-deleted";
	const sImModern = "dsh-im-session-11111111-1111-4111-8111-111111111111";
	const sParent = SID(401);
	const sChild = SID(402);

	const env = buildRoot({
		headers: [
			header(sImModern, cwdImOnly),
			header(sParent, cwdCascade),
			header(sChild, cwdCascade, { parentSession: sParent, origin: "subagent" }),
		],
	});
	const realCascadeDir = env.persistence.headers.find((h) => h.id === sParent).cwd;
	rmSync(realCascadeDir, { recursive: true, force: true });

	// 模拟真实磁盘列表与 stat：目录一旦被 removeTranscriptDirectory 删掉，persistence.list 与 stat 就不再返回它
	const allHeaders = [...env.persistence.headers];
	env.persistence.list = async () =>
		allHeaders.filter((h) => existsSync(env.located.get(h.id))).map((header) => ({ header }));
	env.persistence.stat = async (id) => {
		const path = env.located.get(id);
		const found = allHeaders.find((h) => h.id === id);
		return path && found && existsSync(path) ? { header: found } : undefined;
	};

	const registry = await mountWorkspaceRegistry(env);

	// 1) dsh-im-session-* 既不被缓存重建选中，也不被诊断或误删为已删除工作区残留
	assert.equal(await registry.cacheRebuildEligible(allHeaders[0]), false, "dsh-im-session- 不应进入缓存重建候选");
	const diagnosis = await registry.diagnoseDeletedWorkspaces();
	assert.equal(diagnosis.count, 1, "仅应命中 cwdCascade，完全排除仅含 dsh-im-session- 的目录");
	assert.equal(diagnosis.items[0].cwd, realCascadeDir);
	assert.equal(diagnosis.items[0].totalCount, 2);

	// 2) 清理 cwdCascade 时 sParent 先删并级联 sChild，cleanedSessionIds 仍须完整包含二者
	const res = await registry.cleanDeletedWorkspaces({ cwds: [realCascadeDir] });
	assert.deepEqual(res.cleanedCwds, [realCascadeDir]);
	assert.deepEqual([...res.cleanedSessionIds].sort(), [sParent, sChild].sort());
	assert.equal(res.failures.length, 0);
	assert.equal(existsSync(env.located.get(sParent)), false);
	assert.equal(existsSync(env.located.get(sChild)), false);
	assert.equal(existsSync(env.located.get(sImModern)), true, "dsh-im-session- 日志文件必须保留不受影响");
});

test("archivedWorkspaces/archiveWorkspace/unarchiveWorkspace 支持幂等持久化、删除修剪及 create 自动恢复", async () => {
	const cwdA = "D:\\\\ws-archive-a";
	const cwdB = "D:\\\\ws-archive-b";
	const s1 = SID(501);
	const s2 = SID(502);
	const env = buildRoot({
		headers: [header(s1, cwdA), header(s2, cwdB)],
		workspaces: {
			[A]: workspace(cwdA, [s1]),
			[B]: workspace(cwdB, [s2]),
		},
		archived: [s1],
	});
	const registry = await mountWorkspaceRegistry(env);

	assert.deepEqual(await registry.archivedWorkspaces(), { archivedWorkspaces: [] });
	await assert.rejects(registry.archiveWorkspace({ workspaceId: "missing-ws" }), /工作区不存在|unknown|not found/i);
	await assert.rejects(registry.archiveWorkspace({ workspaceId: "" }), /workspaceId/);

	const archived1 = await registry.archiveWorkspace({ workspaceId: A });
	assert.equal(archived1.archivedWorkspaces.length, 1);
	assert.equal(archived1.archivedWorkspaces[0].workspaceId, A);
	const firstTs = archived1.archivedWorkspaces[0].archivedAt;
	assert.equal(typeof firstTs, "number");

	// 幂等：重复归档保留原 archivedAt，也不修改会话归档状态或工作区成员
	const archived2 = await registry.archiveWorkspace({ workspaceId: A });
	assert.deepEqual(archived2.archivedWorkspaces, [{ workspaceId: A, archivedAt: firstTs }]);
	assert.deepEqual(env.global.archivedSessionIds, [s1]);
	assert.deepEqual(registry.get(A).sessionIds, [s1]);

	// 对同一目录再次调用 create（模拟用户「添加工作区」）应自动解除归档
	const realDirA = env.persistence.headers.find((h) => h.id === s1).cwd;
	const createdA = await registry.create(realDirA);
	assert.equal(createdA.id, A);
	assert.deepEqual(await registry.archivedWorkspaces(), { archivedWorkspaces: [] });

	// 官方删除工作区后，读取 archivedWorkspaces 会自动修剪已不存在的 workspaceId
	await registry.archiveWorkspace({ workspaceId: B });
	assert.equal((await registry.archivedWorkspaces()).archivedWorkspaces.length, 1);
	await registry.delete(B);
	assert.deepEqual(await registry.archivedWorkspaces(), { archivedWorkspaces: [] });

	// 显式 unarchiveWorkspace 恢复
	await registry.archiveWorkspace({ workspaceId: A });
	const unarchived = await registry.unarchiveWorkspace({ workspaceId: A });
	assert.deepEqual(unarchived, { archivedWorkspaces: [] });
});

test("diagnoseReattachableWorkspaces 与 restoreWorkspaceHistory 支持新建恢复和已有工作区重连会话", async () => {
	const cwdDeleted = "D:\\\\restore-deleted-ws";
	const cwdReadded = "D:\\\\restore-readded-ws";
	const cwdBlankOnly = "D:\\\\restore-blank-only";
	const sDelOrd = SID(601);
	const sDelArch = SID(602);
	const sDelSub = SID(603);
	const sDelBlank = SID(604);
	const sReLinked = SID(605);
	const sReUnlinked = SID(606);
	const sReUnlinkedArch = SID(607);
	const sBlankOnly = SID(608);
	const sIm = "dsh-im-session-22222222-2222-4222-8222-222222222222";

	const env = buildRoot({
		headers: [
			header(sDelOrd, cwdDeleted, { createdAt: 100 }),
			header(sDelArch, cwdDeleted, { createdAt: 200 }),
			header(sDelSub, cwdDeleted, { parentSession: sDelOrd, origin: "subagent", createdAt: 300 }),
			header(sDelBlank, cwdDeleted, { createdAt: 400 }),
			header(sReLinked, cwdReadded, { createdAt: 100 }),
			header(sReUnlinked, cwdReadded, { createdAt: 200 }),
			header(sReUnlinkedArch, cwdReadded, { createdAt: 300 }),
			header(sBlankOnly, cwdBlankOnly, { createdAt: 100 }),
		],
		workspaces: {
			[A]: workspace(cwdReadded, [sReLinked]),
			[B]: workspace(cwdBlankOnly, []),
		},
		archived: [sDelArch, sReUnlinkedArch],
	});
	const realDeletedDir = env.persistence.headers.find((h) => h.id === sDelOrd).cwd;
	const realReaddedDir = env.persistence.headers.find((h) => h.id === sReLinked).cwd;
	env.persistence.headers.push(header(sIm, realDeletedDir, { createdAt: 500 }));
	env.projCache.cachedSnapshot = (h) =>
		h.id === sDelBlank || h.id === sBlankOnly
			? { values: { sessionListMetadata: { blank: true } } }
			: undefined;

	const registry = await mountWorkspaceRegistry(env);
	// 归档已有工作区 A，验证后续恢复历史能同步解除归档
	await registry.archiveWorkspace({ workspaceId: A });

	// 1) diagnoseReattachableWorkspaces 只命中存在未关联普通/归档会话的已注册工作区（排除仅 blank 的 B）
	const reattachable = await registry.diagnoseReattachableWorkspaces();
	assert.equal(reattachable.count, 1);
	assert.equal(reattachable.totalSessions, 2);
	assert.equal(reattachable.items[0].workspaceId, A);
	assert.equal(reattachable.items[0].cwd, realReaddedDir);
	assert.equal(reattachable.items[0].unarchivedCount, 1);
	assert.equal(reattachable.items[0].archivedCount, 1);

	// 2) 对未登记且本地仍在的目录执行 restoreWorkspaceHistory：创建工作区并挂入普通+归档会话，排除 subagent/blank/IM
	const resDeleted = await registry.restoreWorkspaceHistory({ cwd: realDeletedDir });
	assert.equal(resDeleted.created, true);
	assert.deepEqual([...resDeleted.restoredSessionIds].sort(), [sDelOrd, sDelArch].sort());
	const createdWs = registry.get(resDeleted.workspaceId);
	assert.ok(createdWs);
	assert.deepEqual([...createdWs.sessionIds].sort(), [sDelOrd, sDelArch].sort());
	assert.equal(env.global.archivedSessionIds.includes(sDelArch), true, "恢复归属必须保留原有归档状态");

	// 3) 对已登记工作区执行 restoreWorkspaceHistory：复用工作区、解除归档并补挂未关联会话
	const resReadded = await registry.restoreWorkspaceHistory({ cwd: realReaddedDir });
	assert.equal(resReadded.created, false);
	assert.equal(resReadded.workspaceId, A);
	assert.equal(resReadded.unarchivedWorkspace, true);
	assert.deepEqual([...resReadded.restoredSessionIds].sort(), [sReUnlinked, sReUnlinkedArch].sort());
	assert.deepEqual([...registry.get(A).sessionIds].sort(), [sReLinked, sReUnlinked, sReUnlinkedArch].sort());
	assert.deepEqual(await registry.archivedWorkspaces(), { archivedWorkspaces: [] });
	assert.equal((await registry.diagnoseReattachableWorkspaces()).count, 0);

	// 4) 本地目录不存在时拒绝恢复
	await assert.rejects(registry.restoreWorkspaceHistory({ cwd: join(env.root, "not-exists-dir") }), /目录不存在|not.*exist|directory/i);

	// 5) restoreWorkspaceHistory 将隐藏会话计入 skippedSessionIds，将 attachSession 异常计入 failedSessionIds
	const failDir = "D:\\\\restore-attach-fail";
	const sFailVis1 = SID(609);
	const sFailVis2 = SID(610);
	const sFailHidden = SID(611);
	const envFail = buildRoot({
		headers: [
			header(sFailVis1, failDir, { createdAt: 100 }),
			header(sFailVis2, failDir, { createdAt: 200 }),
			header(sFailHidden, failDir, { parentSession: sFailVis1, origin: "subagent", createdAt: 300 }),
		],
		workspaces: {
			[A]: workspace(failDir, []),
		},
	});
	const realFailDir = envFail.persistence.headers.find((h) => h.id === sFailVis1).cwd;
	const regFail = await mountWorkspaceRegistry(envFail);
	const entityA = regFail.get(A);
	const origAttach = entityA.attachSession.bind(entityA);
	entityA.attachSession = async (sid) => {
		if (sid === sFailVis2) throw new Error("attach boom");
		return origAttach(sid);
	};
	const resPartial = await regFail.restoreWorkspaceHistory({ cwd: realFailDir });
	assert.deepEqual(resPartial.restoredSessionIds, [sFailVis1]);
	assert.deepEqual(resPartial.skippedSessionIds, [sFailHidden]);
	assert.deepEqual(resPartial.failedSessionIds, [sFailVis2]);
});

test("工作区主目录解析与索引清理：0.4.0-alpha.1 v3 记录无 path、缺失 sessionPaths/invalidSessionPaths 时仍正常恢复历史与清理索引", async () => {
	const dir = "D:\\\\v4-env-proj";
	const s1 = SID(701);
	const A = "ws-v4-a";
	const env = buildRoot({
		headers: [header(s1, dir, { createdAt: 100 })],
		workspaces: { [A]: workspace(dir, []) },
	});
	const realDir = env.persistence.headers.find((h) => h.id === s1).cwd;
	const registry = await mountWorkspaceRegistry(env);
	if (typeof registry.environments?.mainDirectory === "function") {
		const row = env.table.get(A);
		assert.equal("path" in row, false, "0.4.0+ 启动重写后工作区记录不应再包含 path");
		assert.ok(typeof row.defaultEnvironmentId === "string" && row.defaultEnvironmentId.length > 0);
	}
	// 确认已移除 path 的 v3 记录在 environments.mainDirectory 下正常参与恢复
	const res = await registry.restoreWorkspaceHistory({ cwd: realDir });
	assert.equal(res.created, false);
	assert.equal(res.workspaceId, A);
	assert.deepEqual(res.restoredSessionIds, [s1]);
	// 确认 forgetIndexedSession 在 sessionPaths / invalidSessionPaths 缺失时不抛错
	registry.sessionPaths = undefined;
	registry.invalidSessionPaths = undefined;
	registry.missingSessionPaths = undefined;
	assert.doesNotThrow(() => registry.forgetIndexedSession(s1));
});

test("多工作区共享同一主目录时 restoreWorkspaceHistory 与 collectWorkspaceHistoryGroups 保持选取首个工作区", async (t) => {
	const wsVersion = require("@deepseek-ai/dsh-workspace/package.json").version;
	const [maj, min] = wsVersion.split(".").map((part) => Number.parseInt(part, 10));
	if (maj === 0 && min < 4) {
		t.skip(`DSH ${wsVersion} 禁止多工作区共享同一主目录`);
		return;
	}
	const dir = "D:\\\\shared-multi-ws";
	const s1 = SID(702);
	const A = "ws-shared-1";
	const B = "ws-shared-2";
	const env = buildRoot({
		headers: [header(s1, dir, { createdAt: 200 })],
		workspaces: {
			[A]: workspace(dir, []),
			[B]: workspace(dir, []),
		},
	});
	const realDir = env.persistence.headers.find((h) => h.id === s1).cwd;
	const registry = await mountWorkspaceRegistry(env);
	const res = await registry.restoreWorkspaceHistory({ cwd: realDir });
	assert.equal(res.created, false);
	assert.equal(res.workspaceId, A);
	assert.deepEqual(res.restoredSessionIds, [s1]);
});

test("Issue #158: deleteManagedSession 在具备完整新版契约时委托宿主 deleteSession（原型 getter、无死锁、补清 spill、不重复发事件、非数组防崩、透传错误）", async () => {
	const s1 = SID(711);
	const child1 = SID(712);
	const side1 = SID(713);
	const sUnknown = SID(714);
	const env = buildRoot({
		headers: [header(s1, cwdA), header(child1, cwdA), header(side1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
		archived: [s1, sUnknown],
	});
	env.persistence.capabilities = () => ({ delete: true });
	env.persistence.reserveDeletion = async () => ({ delete: async () => {}, release: async () => {} });
	const registry = await mountWorkspaceRegistry(env);
	// 验证子类没有覆盖父类 deleteSession
	assert.equal(Object.hasOwn(ArchiveWorkspaceRegistry.prototype, "deleteSession"), false);
	// W6：将 canDeleteSessions 定义在原型链上（与真实 dsh-workspace@0.4.1-alpha.2 一致）
	const hostProto = Object.create(Object.getPrototypeOf(registry));
	Object.defineProperty(hostProto, "canDeleteSessions", {
		configurable: true,
		get() {
			return env.persistence.capabilities().delete;
		},
	});
	Object.setPrototypeOf(registry, hostProto);
	assert.equal(Object.hasOwn(registry, "canDeleteSessions"), false);
	const delegatedCalls = [];
	const cleanedSpills = [];
	const removedEvents = [];
	const warnings = [];
	env.ctx.logger.warn = (msg) => warnings.push(String(msg));
	env.ctx.on("api-session/removed", (id) => removedEvents.push(id));
	registry.cleanSpill = async (id) => {
		cleanedSpills.push(id);
	};
	registry.deleteSession = async function (id) {
		delegatedCalls.push(id);
		// 关键防死锁断言：宿主内部会调用 this.enqueueOperation，若外层已套锁必定死锁
		return this.enqueueOperation(async () => [id, child1, side1]);
	};

	const result = await registry.deleteManagedSession(s1);
	assert.deepEqual(result, { deleted: true });
	assert.deepEqual(delegatedCalls, [s1]);
	assert.deepEqual(cleanedSpills, [s1, child1, side1], "必须对宿主返回的每个级联 ID 补做 cleanSpill");
	assert.deepEqual(env.cacheCalls.deleted, [s1, child1, side1], "委托宿主删除后必须同步 await 删除投影缓存行");
	assert.deepEqual(removedEvents, [], "委托宿主删除时不得自行重复 emit api-session/removed");

	// P3-1：宿主物理删除成功后，若读取 sessionProjectionCache 抛出代理异常，仍须完成 spill 清理并返回成功
	cleanedSpills.length = 0;
	warnings.length = 0;
	const origCtxDesc = Object.getOwnPropertyDescriptor(registry, "ctx");
	const origCtx = registry.ctx;
	const throwingCtx = new Proxy(origCtx, {
		get(target, prop, receiver) {
			if (prop === "get") {
				return (name) => {
					if (name === "sessionProjectionCache") throw new Error("cordis proxy disposed");
					return target.get(name);
				};
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	Object.defineProperty(registry, "ctx", { configurable: true, writable: true, value: throwingCtx });
	try {
		assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
		assert.deepEqual(cleanedSpills, [s1, child1, side1], "projCache 读取抛错时不得跳过 spill 清理");
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /projection cache/i);
	} finally {
		if (origCtxDesc) Object.defineProperty(registry, "ctx", origCtxDesc);
		else delete registry.ctx;
	}

	// P3-2：宿主返回空数组（如 precondition 拒绝）时不清理 spill、不告警
	cleanedSpills.length = 0;
	warnings.length = 0;
	registry.deleteSession = async () => [];
	assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
	assert.deepEqual(cleanedSpills, []);
	assert.deepEqual(warnings, []);

	// P3-2：宿主返回字符串或普通对象时不按字符迭代、不抛 TypeError，记警告并按 [sessionId] 兜底清理
	for (const badReturn of ["abc", { deleted: true }]) {
		cleanedSpills.length = 0;
		warnings.length = 0;
		registry.deleteSession = async () => badReturn;
		assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
		assert.deepEqual(cleanedSpills, [s1]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /non-array/);
	}

	// 未知会话：直接清残留并返回 { deleted: true }，不调宿主 deleteSession
	delegatedCalls.length = 0;
	cleanedSpills.length = 0;
	const unknownRes = await registry.deleteManagedSession(sUnknown);
	assert.deepEqual(unknownRes, { deleted: true });
	assert.deepEqual(delegatedCalls, []);
	assert.deepEqual(cleanedSpills, [sUnknown]);
	assert.equal(env.global.archivedSessionIds.includes(sUnknown), false);

	// 释放期间变为未知（宿主抛 WorkspaceUnknownSessionError）：清残留并返回 { deleted: true }
	registry.deleteSession = async () => {
		const err = new Error("gone during release");
		err.name = "WorkspaceUnknownSessionError";
		throw err;
	};
	assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
	assert.equal(env.global.archivedSessionIds.includes(s1), false);

	// 宿主拒绝错误原样透传
	env.global.archivedSessionIds = [s1];
	for (const errName of [
		"WorkspaceSessionDeleteOriginError",
		"WorkspaceSessionDeleteUnsupportedError",
		"WorkspaceSessionReleaseTimeoutError",
		"SessionAlreadyOwnedError",
	]) {
		const expected = new Error(`denied by ${errName}`);
		expected.name = errName;
		registry.deleteSession = async () => { throw expected; };
		await assert.rejects(() => registry.deleteManagedSession(s1), (err) => err === expected);
	}
});

test("Issue #158: 原型有 canDeleteSessions 但缺少 persistence.capabilities 或 reserveDeletion 时回退 deleteSessionCore", async () => {
	for (const missing of ["capabilities", "reserveDeletion"]) {
		const s1 = SID(missing === "capabilities" ? 731 : 732);
		const env = buildRoot({
			headers: [header(s1, cwdA)],
			workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
			archived: [s1],
		});
		if (missing === "capabilities") {
			delete env.persistence.capabilities;
			env.persistence.reserveDeletion = async () => ({ delete: async () => {}, release: async () => {} });
		} else {
			env.persistence.capabilities = () => ({ delete: true });
			delete env.persistence.reserveDeletion;
		}
		const registry = await mountWorkspaceRegistry(env);
		const hostProto = Object.create(Object.getPrototypeOf(registry));
		Object.defineProperty(hostProto, "canDeleteSessions", {
			configurable: true,
			get: () => true,
		});
		Object.setPrototypeOf(registry, hostProto);
		let hostCalled = false;
		registry.deleteSession = async () => { hostCalled = true; return [s1]; };
		const removedEvents = [];
		env.ctx.on("api-session/removed", (id) => removedEvents.push(id));

		assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
		assert.equal(hostCalled, false, `缺少 persistence.${missing} 时不得委托宿主 deleteSession`);
		assert.equal(existsSync(env.located.get(s1)), false);
		assert.deepEqual(removedEvents, [s1]);
	}
});

test("Issue #158: 0.4.0-rc.2/0.4.1-alpha.1（有 deleteSession 但无 canDeleteSessions）回退 deleteSessionCore 并遵守 capabilities().delete === false", async () => {
	const s1 = SID(721);
	const sUnknown = SID(722);
	const env = buildRoot({
		headers: [header(s1, cwdA)],
		workspaces: { [A]: workspace("D:\\proj-a", [s1]) },
		archived: [s1, sUnknown],
	});
	let canDelete = true;
	env.persistence.capabilities = () => ({ delete: canDelete });
	env.persistence.reserveDeletion = async () => ({ delete: async () => {}, release: async () => {} });
	const registry = await mountWorkspaceRegistry(env);
	// 确保无 canDeleteSessions 属性（模拟 0.4.0-rc.2 / 0.4.1-alpha.1；在 0.4.1-alpha.2 宿主上临时摘除原型 getter）
	const hostProto = Object.getPrototypeOf(Object.getPrototypeOf(registry));
	const originalCanDeleteDesc = Object.getOwnPropertyDescriptor(hostProto, "canDeleteSessions");
	const registryProto = Object.getPrototypeOf(registry);
	const ownProtoCanDeleteDesc = Object.getOwnPropertyDescriptor(registryProto, "canDeleteSessions");
	try {
		if (originalCanDeleteDesc) delete hostProto.canDeleteSessions;
		if (ownProtoCanDeleteDesc) delete registryProto.canDeleteSessions;
		assert.equal("canDeleteSessions" in registry, false);
		let hostCalled = false;
		registry.deleteSession = async () => { hostCalled = true; return [s1]; };
		const removedEvents = [];
		env.ctx.on("api-session/removed", (id) => removedEvents.push(id));

		// 当 backend 明确声明不支持删除时，未知会话仍清残留，已知会话拒绝且不绕过强删
		canDelete = false;
		assert.deepEqual(await registry.deleteManagedSession(sUnknown), { deleted: true });
		assert.equal(env.global.archivedSessionIds.includes(sUnknown), false);
		await assert.rejects(
			() => registry.deleteManagedSession(s1),
			(err) => err.name === "WorkspaceSessionDeleteUnsupportedError",
		);
		assert.equal(existsSync(env.located.get(s1)), true, "不支持删除时不得删除磁盘转录");

		// 允许删除但缺少 canDeleteSessions：不委托宿主（防止旧 projcache 漏删），走 deleteSessionCore 并 emit api-session/removed
		canDelete = true;
		assert.deepEqual(await registry.deleteManagedSession(s1), { deleted: true });
		assert.equal(hostCalled, false);
		assert.equal(existsSync(env.located.get(s1)), false);
		assert.deepEqual(env.cacheCalls.deleted, [sUnknown, s1]);
		assert.deepEqual(removedEvents, [s1]);
	} finally {
		if (ownProtoCanDeleteDesc) Object.defineProperty(registryProto, "canDeleteSessions", ownProtoCanDeleteDesc);
		if (originalCanDeleteDesc) Object.defineProperty(hostProto, "canDeleteSessions", originalCanDeleteDesc);
	}
});
