// dsh-archive-manager 侧栏正文搜索补足（node:test）。
//
// 官方侧栏搜索走 sessions.search，底层 FTS5 + unicode61 分词：查询被当作一个
// 短语匹配 token，中文不分词，因此「侧边栏」命中不了 token「自带的侧边栏」。
// 本插件把它换成「先取官方结果，再用 searchSessionContent 逐会话字面补足」。
import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const requireFallback = createRequire(import.meta.url);
const statics = {};
for (const spec of ["react", "react/jsx-runtime", "react-dom", "react-dom/client", "@deepseek-ai/cordis", "@deepseek-ai/dsh-client-ui-slots"]) {
	statics[spec] = await import(pathToFileURL(requireFallback.resolve(spec)).href);
}
const primitives = new Proxy({}, {
	get(target, prop) {
		if (typeof prop === "string") target[prop] = () => null;
		return target[prop];
	}
});
statics["@deepseek-ai/dsh-client-ui-primitives"] = primitives;

globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
const styleStub = { dataset: {}, style: {}, setAttribute() {}, appendChild() {}, set textContent(_v) {} };
const headStub = { append() {}, appendChild() {}, removeChild() {}, insertBefore() {}, contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
globalThis.document = {
	head: headStub,
	body: headStub,
	querySelector: (selector) => (selector === "head" || selector === "body" ? headStub : null),
	querySelectorAll: () => [],
	getElementById: () => null,
	createElement: () => styleStub
};
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };

const factories = new Map();
window.__ModuleLoader__ = { load: (handoff) => { factories.set(handoff.id, handoff.factory); } };
await import(pathToFileURL(fileURLToPath(new URL("../lib/client.js", import.meta.url))).href);

function materialize(id, staticModules = statics) {
	const factory = factories.get(id);
	if (factory === void 0) throw new Error("no factory registered for " + id);
	const module = { exports: {} };
	const require = (spec) => {
		if (Object.hasOwn(staticModules, spec)) return staticModules[spec];
		const stripped = spec.endsWith("/client") ? spec.slice(0, -7) : spec;
		if (stripped !== id && factories.has(stripped)) return materialize(stripped, staticModules);
		throw new Error("require miss: " + spec);
	};
	return factory(require, module, module.exports) ?? module.exports;
}

const bundle = materialize("@michengai/dsh-archive-manager");
const t = bundle.__test;

/** 构造最小客户端上下文，模拟官方 sessions 与 registry。 */
function makeContext(options = {}) {
	const calls = { search: 0, batches: [] };
	const official = (options.official ?? [{ sessionId: "native-1", snippet: "native" }]).slice();
	const defaultSnapshot = {
		ids: ["native-1", "extra-1", "arch-1", "blank-1", "sub-1"],
		byId: {
			"native-1": { sessionId: "native-1" },
			"extra-1": { sessionId: "extra-1" },
			"arch-1": { sessionId: "arch-1" },
			"blank-1": { sessionId: "blank-1", blank: true },
			"sub-1": { sessionId: "sub-1", origin: "subagent" }
		}
	};
	const sessions = {
		searchResultLimit: "limit" in options ? options.limit : 20,
		async search() {
			calls.search += 1;
			if (options.officialResult) return options.officialResult;
			return { ok: true, value: { items: official.slice(), hasMore: options.hasMore ?? false } };
		},
		list: {
			getSnapshot: () => ("sessionSnapshot" in options ? options.sessionSnapshot : defaultSnapshot)
		}
	};
	const registry = {
		async searchSessionContent(input) {
			calls.batches.push(input.sessionIds.slice());
			assert.ok(input.sessionIds.length >= 1 && input.sessionIds.length <= 20, "每次检索须含 1~20 个会话");
			if (options.onBatch) return options.onBatch(input, calls.batches.length);
			if (options.failRegistry) throw new Error("registry boom");
			return { ok: true, value: { items: options.hits ?? [], failures: [] } };
		}
	};
	const workspaces = {
		list: {
			getSnapshot: () => ("workspaceSnapshot" in options ? options.workspaceSnapshot : { archivedSessionIds: options.archived ?? [] })
		}
	};
	const ctx = {
		sessions,
		workspaces,
		get: (name) => (name === "remote.workspaceRegistry" && options.noRegistry !== true ? registry : void 0)
	};
	return { ctx, sessions, calls };
}

test("正文补充：官方结果保留，字面命中被追加", async () => {
	const { ctx, sessions } = makeContext({ hits: [{ sessionId: "extra-1", snippet: "substring hit" }] });
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1", "extra-1"]);
	assert.equal(result.value.items[1].snippet, "substring hit");
	dispose();
});

test("去重与过滤：已归档、空白、子智能体都不参与补充", async () => {
	const { ctx, sessions, calls } = makeContext({
		archived: ["arch-1"],
		hits: [
			{ sessionId: "native-1", snippet: "dup" },
			{ sessionId: "arch-1", snippet: "archived" },
			{ sessionId: "extra-1", snippet: "ok" }
		]
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1", "extra-1"]);
	const scanned = calls.batches.flat();
	assert.ok(!scanned.includes("arch-1"), "已归档会话不应被检索");
	assert.ok(!scanned.includes("blank-1"), "空白会话不应被检索");
	assert.ok(!scanned.includes("sub-1"), "子智能体会话不应被检索");
	dispose();
});

test("每批不超过 20 个会话", async () => {
	const ids = Array.from({ length: 45 }, (_, i) => "s-" + i);
	const { ctx, sessions, calls } = makeContext();
	sessions.list.getSnapshot = () => ({ ids, byId: Object.fromEntries(ids.map((id) => [id, { sessionId: id }])) });
	const dispose = t.extendSidebarContentSearch(ctx);
	await sessions.search("q");
	assert.deepEqual(calls.batches.map((batch) => batch.length), [20, 20, 5], "应按每批 20 完整扫描全部 45 个候选");
	dispose();
});

test("端点失败时回退为官方结果", async () => {
	const { ctx, sessions } = makeContext({ failRegistry: true });
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1"]);
	dispose();
});

test("无 registry 时原样返回，且不触发补充", async () => {
	const { ctx, sessions, calls } = makeContext({ noRegistry: true });
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1"]);
	assert.equal(calls.batches.length, 0);
	dispose();
});

test("官方结果已满一行时不再补充", async () => {
	const full = Array.from({ length: 20 }, (_, i) => ({ sessionId: "n-" + i, snippet: "" }));
	const { ctx, sessions, calls } = makeContext({ official: full });
	sessions.list.getSnapshot = () => ({ ids: ["n-0", "extra-1"], byId: { "n-0": {}, "extra-1": {} } });
	const dispose = t.extendSidebarContentSearch(ctx);
	await sessions.search("q");
	assert.equal(calls.batches.length, 0);
	dispose();
});

test("空查询不触发补充", async () => {
	const { ctx, sessions, calls } = makeContext();
	const dispose = t.extendSidebarContentSearch(ctx);
	await sessions.search("   ");
	assert.equal(calls.batches.length, 0);
	dispose();
});

test("dispose 还原原始 search", async () => {
	const { ctx, sessions } = makeContext();
	const before = sessions.search;
	const dispose = t.extendSidebarContentSearch(ctx);
	assert.notEqual(sessions.search, before, "应替换 search");
	dispose();
	assert.equal(sessions.search, before, "应还原 search");
});

test("白名单过滤：origin 为 side 或未知扩展值不参与补充与合并", async () => {
	const { ctx, sessions, calls } = makeContext({
		sessionSnapshot: {
			ids: ["native-1", "extra-1", "side-1", "custom-1"],
			byId: {
				"native-1": { sessionId: "native-1" },
				"extra-1": { sessionId: "extra-1" },
				"side-1": { sessionId: "side-1", origin: "side" },
				"custom-1": { sessionId: "custom-1", origin: "future-bg" }
			}
		},
		hits: [
			{ sessionId: "side-1", snippet: "side hit" },
			{ sessionId: "custom-1", snippet: "custom hit" },
			{ sessionId: "extra-1", snippet: "extra hit" }
		]
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1", "extra-1"]);
	const scanned = calls.batches.flat();
	assert.ok(!scanned.includes("side-1"), "origin=side 会话不应被检索");
	assert.ok(!scanned.includes("custom-1"), "非主路径 origin 会话不应被检索");
	dispose();
});

test("白名单包含 origin=rewind 的普通分叉会话，仍排除 side", async () => {
	const { ctx, sessions, calls } = makeContext({
		sessionSnapshot: {
			ids: ["native-1", "rewind-1", "side-1"],
			byId: {
				"native-1": { sessionId: "native-1" },
				"rewind-1": { sessionId: "rewind-1", origin: "rewind" },
				"side-1": { sessionId: "side-1", origin: "side" }
			}
		},
		hits: [
			{ sessionId: "rewind-1", snippet: "rewind hit" },
			{ sessionId: "side-1", snippet: "side hit" }
		]
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1", "rewind-1"]);
	const scanned = calls.batches.flat();
	assert.ok(scanned.includes("rewind-1"), "origin=rewind 会话应参与检索");
	assert.ok(!scanned.includes("side-1"), "origin=side 会话不应被检索");
	dispose();
});

test("补充命中超出 limit 时截断并保留 hasMore: true", async () => {
	const { ctx, sessions } = makeContext({
		limit: 3,
		official: [{ sessionId: "native-1", snippet: "n1" }],
		sessionSnapshot: {
			ids: ["native-1", "e1", "e2", "e3", "e4"],
			byId: {
				"native-1": { sessionId: "native-1" },
				e1: { sessionId: "e1" },
				e2: { sessionId: "e2" },
				e3: { sessionId: "e3" },
				e4: { sessionId: "e4" }
			}
		},
		hits: [
			{ sessionId: "e1", snippet: "h1" },
			{ sessionId: "e2", snippet: "h2" },
			{ sessionId: "e3", snippet: "h3" },
			{ sessionId: "e4", snippet: "h4" }
		]
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.equal(result.value.items.length, 3);
	assert.equal(result.value.hasMore, true, "发生截断时应设置 hasMore: true");
	dispose();
});

test("刚凑满 limit 且后续批次仍有命中时，应探测到溢出并置 hasMore: true", async () => {
	const ids = ["n1", ...Array.from({ length: 25 }, (_, i) => "e-" + i)];
	const { ctx, sessions } = makeContext({
		limit: 3,
		official: [{ sessionId: "n1", snippet: "n1" }],
		sessionSnapshot: {
			ids,
			byId: Object.fromEntries(ids.map((id) => [id, { sessionId: id }]))
		},
		onBatch: async (_input, batchNo) => {
			if (batchNo === 1) {
				return {
					ok: true,
					value: {
						items: [
							{ sessionId: "e-0", snippet: "h0" },
							{ sessionId: "e-1", snippet: "h1" }
						],
						failures: []
					}
				};
			}
			return {
				ok: true,
				value: {
					items: [{ sessionId: "e-20", snippet: "h20" }],
					failures: []
				}
			};
		}
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["n1", "e-0", "e-1"]);
	assert.equal(result.value.hasMore, true);
	dispose();
});

test("signal 在批次等待中触发 abort 时立刻退出且不回传半截补充结果", async () => {
	const ac = new AbortController();
	const ids = Array.from({ length: 30 }, (_, i) => "s-" + i);
	const { ctx, sessions, calls } = makeContext({
		official: [{ sessionId: "n1", snippet: "n1" }],
		sessionSnapshot: { ids, byId: Object.fromEntries(ids.map((id) => [id, { sessionId: id }])) },
		onBatch: async (_input, batchNo) => {
			if (batchNo === 1) {
				ac.abort();
				return { ok: true, value: { items: [{ sessionId: "s-0", snippet: "partial" }], failures: [] } };
			}
			return { ok: true, value: { items: [{ sessionId: "s-25", snippet: "later" }], failures: [] } };
		}
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏", ac.signal);
	assert.equal(calls.batches.length, 1);
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["n1"], "已取消请求不得返回半截补充命中");
	dispose();
});

test("单批等待超出预算时立即截断，且迟到批次不污染结果", async () => {
	const ids = Array.from({ length: 25 }, (_, i) => "t-" + i);
	const { ctx, sessions, calls } = makeContext({
		sessionSnapshot: { ids, byId: Object.fromEntries(ids.map((id) => [id, { sessionId: id }])) },
		onBatch: async () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, value: { items: [{ sessionId: "t-0", snippet: "late" }], failures: [] } }), 400))
	});
	const dispose = t.extendSidebarContentSearch(ctx, { budgetMs: 30 });
	const start = Date.now();
	const result = await sessions.search("侧边栏");
	const elapsed = Date.now() - start;
	assert.ok(elapsed < 250, `应在预算附近迅速返回，实际耗时 ${elapsed}ms`);
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1"]);
	assert.equal(calls.batches.length, 1);
	await new Promise((resolve) => setTimeout(resolve, 450));
	assert.equal(calls.batches.length, 1, "超时截断后不得继续发送后续批次");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1"], "迟到批次落地后不得污染已返回结果");
	dispose();
});

test("候选会话按 updatedAt 降序优先扫描最近活跃对话", async () => {
	const { ctx, sessions, calls } = makeContext({
		official: [],
		sessionSnapshot: {
			ids: ["old", "mid", "recent"],
			byId: {
				old: { sessionId: "old", updatedAt: 100 },
				mid: { sessionId: "mid", updatedAt: 200 },
				recent: { sessionId: "recent", updatedAt: 300 }
			}
		}
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	await sessions.search("侧边栏");
	assert.deepEqual(calls.batches[0], ["recent", "mid", "old"]);
	dispose();
});

test("超 200 字符查询跳过补充，且异常快照不破坏官方搜索", async () => {
	const { ctx, sessions, calls } = makeContext({
		workspaceSnapshot: null
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const longRes = await sessions.search("x".repeat(201));
	assert.equal(calls.batches.length, 0, "超 200 字符应跳过 RPC");
	assert.deepEqual(longRes.value.items.map((item) => item.sessionId), ["native-1"]);

	const nullSnapRes = await sessions.search("侧边栏");
	assert.deepEqual(nullSnapRes.value.items.map((item) => item.sessionId), ["native-1"]);
	dispose();
});

test("后装包装器存在时不误覆盖，且原型属性还原不留自有属性", async () => {
	class ProtoSessions {
		searchResultLimit = 20;
		list = { getSnapshot: () => ({ ids: [], byId: {} }) };
		async search() {
			return { ok: true, value: { items: [], hasMore: false } };
		}
	}
	const protoSessions = new ProtoSessions();
	const ctx1 = {
		sessions: protoSessions,
		workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }) } },
		get: () => void 0
	};
	const dispose1 = t.extendSidebarContentSearch(ctx1);
	assert.equal(Object.hasOwn(protoSessions, "search"), true);
	dispose1();
	assert.equal(Object.hasOwn(protoSessions, "search"), false, "原型上的方法还原后不应残留实例自有属性");
	assert.equal(protoSessions.search, ProtoSessions.prototype.search);

	// 交叉卸载顺序：后装 wrapper 不应被先装插件覆盖
	const disposeA = t.extendSidebarContentSearch(ctx1);
	const laterWrapper = async () => ({ ok: true, value: { items: [{ sessionId: "later", snippet: "" }], hasMore: false } });
	protoSessions.search = laterWrapper;
	disposeA();
	assert.equal(protoSessions.search, laterWrapper, "后装包装器不应被先装插件清理覆盖");
});

test("通过真实 Cordis Context apply(ctx) 挂载并正确清理", async () => {
	const { Context } = statics["@deepseek-ai/cordis"];
	const root = new Context();
	class MockClientSessions {
		searchResultLimit = 20;
		list = {
			getSnapshot: () => ({
				ids: ["n1", "e1", "side-1"],
				byId: {
					n1: { sessionId: "n1", updatedAt: 10 },
					e1: { sessionId: "e1", updatedAt: 20 },
					"side-1": { sessionId: "side-1", origin: "side", updatedAt: 30 }
				}
			}),
			subscribe: () => () => {}
		};
		async search() {
			return { ok: true, value: { items: [{ sessionId: "n1", snippet: "native" }], hasMore: false } };
		}
	}
	const sessions = new MockClientSessions();
	const batches = [];
	root.provide("sessions", sessions);
	root.provide("workspaces", { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }), subscribe: () => () => {} } });
	root.provide("locale", { register: () => () => {}, bind: () => (k) => k });
	root.provide("slots", { inject: () => () => {}, entries: () => [], subscribe: () => () => {}, register: () => () => {} });
	root.provide("remote", { $mount: async () => () => {} });
	root.provide("remote.workspaceRegistry", {
		async searchSessionContent(input) {
			batches.push(input.sessionIds.slice());
			return { ok: true, value: { items: [{ sessionId: "e1", seq: 1, snippet: "hit" }], failures: [] } };
		},
		async favoriteSessions() {
			return { ok: true, value: { favoriteSessionIds: [] } };
		}
	});
	root.provide("typert", {});

	const fork = root.plugin(bundle);
	await fork.ready;
	await new Promise((resolve) => setTimeout(resolve, 20));
	const res = await sessions.search("侧边栏");
	assert.deepEqual(batches, [["e1"]]);
	assert.deepEqual(res.value.items.map((item) => item.sessionId), ["n1", "e1"]);
	await fork.dispose();
	assert.equal(Object.hasOwn(sessions, "search"), false);
	assert.equal(sessions.search, MockClientSessions.prototype.search);
});

test("官方检索未启用或失败（ok: false）时仍可用正文补充，无补充命中时保留原失败响应", async () => {
	const disabledError = { ok: false, error: { message: "session search is disabled" } };
	const hitCtx = makeContext({
		officialResult: disabledError,
		hits: [{ sessionId: "extra-1", snippet: "自带的侧边栏" }]
	});
	const dispose1 = t.extendSidebarContentSearch(hitCtx.ctx);
	const okRes = await hitCtx.sessions.search("侧边栏");
	assert.equal(okRes.ok, true, "官方失败时补充有命中应返回补充结果");
	assert.deepEqual(okRes.value.items.map((item) => item.sessionId), ["extra-1"]);
	dispose1();

	const emptyCtx = makeContext({
		officialResult: disabledError,
		hits: []
	});
	const dispose2 = t.extendSidebarContentSearch(emptyCtx.ctx);
	const errRes = await emptyCtx.sessions.search("不存在的词");
	assert.deepEqual(errRes, disabledError, "无补充命中时应原样保留官方失败响应");
	dispose2();
});

test("官方 hasMore 为 true 且结果不足一页时，补充后仍保留 hasMore: true", async () => {
	const { ctx, sessions } = makeContext({
		limit: 5,
		official: [{ sessionId: "native-1", snippet: "n1" }],
		hasMore: true,
		hits: [{ sessionId: "extra-1", snippet: "e1" }]
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result.value.items.map((item) => item.sessionId), ["native-1", "extra-1"]);
	assert.equal(result.value.hasMore, true, "官方已标记 hasMore 时应保持透传");
	dispose();
});

test("官方返回 gateway/cancelled 时直接透传取消错误，不走正文补充", async () => {
	const cancelledError = { ok: false, error: { code: "gateway/cancelled", message: "session search was aborted" } };
	const { ctx, sessions, calls } = makeContext({
		officialResult: cancelledError,
		hits: [{ sessionId: "extra-1", snippet: "should not appear" }]
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const result = await sessions.search("侧边栏");
	assert.deepEqual(result, cancelledError);
	assert.equal(calls.batches.length, 0, "服务端已返回取消时不得继续发正文补充请求");
	dispose();
});

test("候选超过上限时按最近活跃截断，默认仅扫描最近 200 个会话", async () => {
	const ids = Array.from({ length: 230 }, (_, i) => "c-" + i);
	const byId = Object.fromEntries(ids.map((id, i) => [id, { sessionId: id, updatedAt: i + 1 }]));
	const { ctx, sessions, calls } = makeContext({
		official: [],
		sessionSnapshot: { ids, byId },
		hits: []
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	await sessions.search("侧边栏");
	const scanned = calls.batches.flat();
	assert.equal(scanned.length, 200, "默认最多仅扫描最近活跃的 200 个候选会话");
	assert.equal(scanned[0], "c-229");
	assert.equal(scanned[scanned.length - 1], "c-30");
	assert.ok(!scanned.includes("c-29"), "超出最近 200 个的更早会话应被排除在单次窗口之外");
	dispose();
});

test("官方 hasMore 为 true 且补齐到 limit 后立即停手，不再发额外探测批", async () => {
	const ids = Array.from({ length: 25 }, (_, i) => "s-" + i);
	const byId = Object.fromEntries(ids.map((id, i) => [id, { sessionId: id, updatedAt: 100 - i }]));
	const { ctx, sessions, calls } = makeContext({
		limit: 2,
		official: [],
		hasMore: true,
		sessionSnapshot: { ids, byId },
		hits: [
			{ sessionId: "s-0", snippet: "hit-0" },
			{ sessionId: "s-1", snippet: "hit-1" }
		]
	});
	const dispose = t.extendSidebarContentSearch(ctx);
	const res = await sessions.search("侧边栏");
	assert.equal(calls.batches.length, 1, "已知 hasMore 为 true 且凑满 limit 时不应再发第二批探测");
	assert.deepEqual(res.value.items.map((item) => item.sessionId), ["s-0", "s-1"]);
	assert.equal(res.value.hasMore, true);
	dispose();
});

test("非法或缺失 updatedAt 归零排序，不扰乱有效最近活跃顺序", async () => {
	const ids = ["bad-nan", "valid-old", "valid-new"];
	const byId = {
		"bad-nan": { sessionId: "bad-nan", updatedAt: Number.NaN },
		"valid-old": { sessionId: "valid-old", updatedAt: 10 },
		"valid-new": { sessionId: "valid-new", updatedAt: 100 }
	};
	const { ctx, sessions, calls } = makeContext({
		sessionSnapshot: { ids, byId },
		hits: []
	});
	const dispose = t.extendSidebarContentSearch(ctx, { maxCandidates: 2 });
	await sessions.search("侧边栏");
	assert.deepEqual(calls.batches, [["valid-new", "valid-old"]]);
	dispose();
});
