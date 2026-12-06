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
	const sessions = {
		searchResultLimit: 20,
		async search() {
			calls.search += 1;
			return { ok: true, value: { items: official.slice(), hasMore: false } };
		},
		list: {
			getSnapshot: () => ({
				ids: ["native-1", "extra-1", "arch-1", "blank-1", "sub-1"],
				byId: {
					"native-1": { sessionId: "native-1" },
					"extra-1": { sessionId: "extra-1" },
					"arch-1": { sessionId: "arch-1" },
					"blank-1": { sessionId: "blank-1", blank: true },
					"sub-1": { sessionId: "sub-1", origin: "subagent" }
				}
			})
		}
	};
	const registry = {
		async searchSessionContent(input) {
			calls.batches.push(input.sessionIds.slice());
			assert.ok(input.sessionIds.length >= 1 && input.sessionIds.length <= 20, "每次检索须含 1~20 个会话");
			if (options.failRegistry) throw new Error("registry boom");
			return { ok: true, value: { items: options.hits ?? [] } };
		}
	};
	const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: options.archived ?? [] }) } };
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
	assert.ok(calls.batches.length > 0, "应发生分批检索");
	assert.ok(calls.batches.every((batch) => batch.length <= 20), "批次不得超过 20");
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
