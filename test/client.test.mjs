// dsh-archive-manager client bundle self-tests (node:test).
//
// 使用当前 DSH 的 client-store 实例化已归档会话管理客户端 bundle。其余 static module table
// (react, cordis, ui-slots,
// ui-primitives, ...) resolved from the dsh flat module fallback through the
// test 目录的 `node_modules` junction。覆盖客户端自身的派生
// functions and store through its `__test` export.
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import semver from "semver";

const FALLBACK = fileURLToPath(new URL("../node_modules", import.meta.url));

// --- real static module table (mirror of dsh-client-web getStaticModules) ---
import { createRequire } from "node:module";
const requireFallback = createRequire(import.meta.url);
const statics = {};
for (const spec of [
	"react",
	"react/jsx-runtime",
	"react-dom",
	"react-dom/client",
	"@deepseek-ai/cordis",
	"@deepseek-ai/dsh-client-ui-slots"
]) {
	statics[spec] = await import(pathToFileURL(requireFallback.resolve(spec)).href);
}
const { loadClientStore } = await import("./helpers/client-store.mjs");
const { exports: { defineStore } } = await loadClientStore();
// The primitives package imports CSS through its bundler pipeline, which
// 纯 Node ESM 无法加载；客户端仅在组件
// bodies, so a no-op facade suffices for materialization + derivation tests.
statics["@deepseek-ai/dsh-client-ui-primitives"] = new Proxy({}, {
	get: (target, prop) => {
		if (typeof prop === "string") target[prop] = () => null;
		return target[prop];
	}
});

// --- browser environment stubs for bundle materialization ---
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.dispatchEvent = () => true;
const styleStub = { dataset: {}, style: {}, setAttribute() {}, appendChild() {}, set textContent(v) {} };
const headStub = { append() {}, appendChild() {}, removeChild() {}, insertBefore() {}, contains: () => false, querySelector: () => null, querySelectorAll: () => [] };
globalThis.document = {
	head: headStub,
	body: headStub,
	querySelector: (selector) => selector === "head" || selector === "body" ? headStub : null,
	querySelectorAll: () => [],
	getElementById: () => null,
	createElement: () => styleStub
};
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };

// --- minimal client module system ---
const factories = new Map();
window.__ModuleLoader__ = { load: (handoff) => { factories.set(handoff.id, handoff.factory); } };

async function loadBundle(absolutePath) {
	await import(pathToFileURL(absolutePath).href);
}

function materialize(id, options = {}) {
	const staticModules = options.staticModules ?? statics;
	const requests = options.requests;
	const factory = factories.get(id);
	if (factory === void 0) throw new Error(`no factory registered for ${id}`);
	const module = { exports: {} };
	const require = (spec) => {
		requests?.push(spec);
		if (Object.hasOwn(staticModules, spec)) return staticModules[spec];
		const stripped = spec.endsWith("/client") ? spec.slice(0, -7) : spec;
		if (stripped !== id && factories.has(stripped)) return materialize(stripped, options);
		throw new Error(`smoke require miss: ${spec}`);
	};
	// The factory owns its own `module`/`exports` closure; its return value is
	// the authoritative exports object (mirrors the real loader).
	return factory(require, module, module.exports) ?? module.exports;
}

const CLIENT_BUNDLE = fileURLToPath(new URL("../lib/client.js", import.meta.url));
const PACKAGE_MANIFEST = JSON.parse(await readFile(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));

await loadBundle(CLIENT_BUNDLE);
const alphaRequests = [];
const bundle = materialize("@michengai/dsh-archive-manager", {
	requests: alphaRequests,
	staticModules: {
		...statics,
		"@deepseek-ai/dsh-client-store": { defineStore }
	}
});

const t = bundle.__test;

test("分叉失败向列表提示回调报告错误，成功时不提示", async () => {
  const messages = [];
  const translate = (key, values) => `${key}: ${values?.detail ?? ""}`;
  await t.forkWithFeedback("session-a", async () => { throw new Error("分叉失败"); }, message => messages.push(message), translate);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /分叉失败/);
  await t.forkWithFeedback("session-a", async () => {}, message => messages.push(message), translate);
  assert.equal(messages.length, 1);
});

test("完整客户端 8 门内置语言词条和占位符严格一致", () => {
  const langs = [t.zh, t.en, t.ja, t.es, t.fr, t.de, t.ru, t.pt];
  const zhKeys = Object.keys(t.zh).sort();
  for (const dict of langs) {
    assert.ok(dict, "词典必须存在");
    assert.deepEqual(Object.keys(dict).sort(), zhKeys);
    for (const key of zhKeys) {
      assert.ok(typeof dict[key] === "string" && dict[key].length > 0, `空值检查: ${key}`);
      assert.deepEqual((t.zh[key].match(/\{\w+\}/g) ?? []).sort(), (dict[key].match(/\{\w+\}/g) ?? []).sort(), key);
    }
  }
});

test("客户端 apply 启动时向 ctx.locale.register 完整注册全部 8 门内置语言", async () => {
  let registeredNamespace = null;
  let registeredDicts = null;
  const mockContext = {
    locale: {
      register: (ns, dicts) => {
        registeredNamespace = ns;
        registeredDicts = dicts;
      },
      bind: () => (k) => k
    },
    workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    slots: { inject: () => () => {}, register: () => () => {}, entries: () => [] },
    effect: (fn) => fn(),
    get: () => undefined,
    on: () => () => {}
  };
  await bundle.apply(mockContext);
  assert.equal(registeredNamespace, "archive-manager-workspace");
  assert.ok(registeredDicts);
  assert.deepEqual(Object.keys(registeredDicts).sort(), ["de", "en", "es", "fr", "ja", "pt", "ru", "zh"]);
  for (const lang of ["zh", "en", "ja", "es", "fr", "de", "ru", "pt"]) {
    assert.equal(typeof registeredDicts[lang], "object", `${lang} 字典必须已注册`);
  }
});

function summary(id, extra = {}) {
	return { id, displayTitle: `Title-${id}`, origin: "root", blank: false, running: false, updatedAt: 1, ...extra };
}

const list = {
	current: void 0,
	ids: ["s1", "s2", "s3"],
	byId: { s1: summary("s1"), s2: summary("s2"), s3: summary("s3") }
};
const workspaces = [
	{ workspaceId: "w1", path: "D:\\proj-a", title: "proj-a", createdAt: "2026-01-01T00:00:00.000Z", sessionIds: ["s1", "s2"] },
	{ workspaceId: "w2", path: "D:\\proj-b", title: "proj-b", createdAt: "2026-01-01T00:00:00.000Z", sessionIds: ["s3"] }
];
const noPendingInteractions = new Map();

test("bundle materializes with apply/inject and the __test surface", () => {
	assert.equal(typeof bundle.apply, "function");
	assert.deepEqual(bundle.inject, ["slots", "sessions", "workspaces", "locale", "remote", "typert"]);
	assert.equal(typeof t.displayTitle, "function");
	assert.equal(typeof t.isUnknownSessionError, "function");
	assert.equal(typeof t.isWorkspaceTaskCandidate, "function");
	assert.equal(typeof t.isWorkspaceDeleteMenuItem, "function");
	assert.equal(typeof t.workspaceMenuTriggerFrom, "function");
	assert.equal(typeof t.applySettingsNavIcon, "function");
	assert.equal(typeof t.restoreSettingsNavIcon, "function");
});

test("设置页批量恢复串行调用官方 unarchiveSession", async () => {
	const archived = ["s1", "s2", "s3"];
	const calls = [];
	const workspaces = {
		list: { getSnapshot: () => ({ archivedSessionIds: [...archived] }) },
		async unarchiveSession(id) {
			calls.push(id);
			const i = archived.indexOf(id);
			if (i !== -1) archived.splice(i, 1);
		}
	};
	const result = await t.unarchiveSessionsViaOfficial(workspaces, ["s1", "s1", "s3"], async () => {});
	assert.deepEqual(calls, ["s1", "s3"]);
	assert.deepEqual(result.unarchivedSessionIds, ["s1", "s3"]);
	assert.deepEqual(result.archivedSessionIds, ["s2"]);
});

test("restore requires the official unarchiveSession", async () => {
	const official = [];
	const unarchive = t.createUnarchiveSession({
		async unarchiveSession(id) {
			official.push(id);
		}
	});
	await unarchive("s1");
	assert.deepEqual(official, ["s1"]);
	await assert.rejects(() => t.createUnarchiveSession({})("s1"), /host unarchiveSession is unavailable/);
});

test("设置页与侧栏批量归档串行调用官方 archiveSession", async () => {
	const archived = [];
	const calls = [];
	const workspaces = {
		list: { getSnapshot: () => ({ archivedSessionIds: [...archived] }) },
		async archiveSession(id) {
			calls.push(id);
			if (!archived.includes(id)) archived.push(id);
		}
	};
	const result = await t.archiveSessionsViaOfficial(workspaces, ["s1", "s1", "s2"], async () => {});
	assert.deepEqual(calls, ["s1", "s2"]);
	assert.deepEqual(result.archivedSessionIdsAdded, ["s1", "s2"]);
	assert.deepEqual(result.archivedSessionIds, ["s1", "s2"]);
});

test("批量归档记下单条失败并继续后续", async () => {
	const archived = [];
	const calls = [];
	const workspaces = {
		list: { getSnapshot: () => ({ archivedSessionIds: [...archived] }) },
		async archiveSession(id) {
			calls.push(id);
			if (id === "s2") throw new Error("host rejected s2");
			if (!archived.includes(id)) archived.push(id);
		}
	};
	const result = await t.archiveSessionsViaOfficial(workspaces, ["s1", "s2", "s3"], async () => {});
	assert.deepEqual(calls, ["s1", "s2", "s3"]);
	assert.deepEqual(archived, ["s1", "s3"]);
	assert.deepEqual(result.archivedSessionIdsAdded, ["s1", "s3"]);
	assert.deepEqual(result.failures, [{ sessionId: "s2", message: "host rejected s2" }]);
});

test("运行中的会话记入失败并保留会话 ID，不中断后续", async () => {
	const archived = [];
	const workspaces = {
		list: { getSnapshot: () => ({ archivedSessionIds: [...archived] }) },
		async archiveSession(id) {
			if (id === "s9") {
				const error = new Error("active");
				error.name = "WorkspaceActiveSessionError";
				error.activity = [{ kind: "turn" }];
				throw error;
			}
			archived.push(id);
		}
	};
	const result = await t.archiveSessionsViaOfficial(workspaces, ["s9", "s1"]);
	assert.deepEqual(result.failures, [{ sessionId: "s9", message: "active" }]);
	assert.deepEqual(result.archivedSessionIdsAdded, ["s1"]);
});

test("active archive refusals expose their activity kinds", () => {
	assert.deepEqual(t.activeSessionRefusal({ name: "WorkspaceActiveSessionError", sessionId: "s2", activity: [{ kind: "turn" }] }), { sessionId: "s2", kinds: ["turn"] });
	assert.deepEqual(t.activeArchiveFromMessage("s2", "cannot archive session 's2': the session is active (turn, job)"), { sessionId: "s2", kinds: ["turn", "job"] });
	assert.deepEqual(t.activeSessionActivity({ name: "WorkspaceActiveSessionError", activity: [{ kind: "turn" }, { kind: "job" }] }), ["turn", "job"]);
	assert.deepEqual(t.activeSessionActivity({
		name: "WorkspaceArchiveError",
		rpcError: { code: "workspace/session-active", details: { activity: [{ kind: "subagent" }] } },
	}), ["subagent"]);
	assert.equal(t.activeSessionActivity(new Error("archive failed")), undefined);
});

test("工作区归档与官方侧栏一致：保留 IM 与定时任务，排除子代理、旁路、空白和已归档会话", () => {
	const archived = new Set(["archived-1"]);
	const sessionMap = {
		"normal-1": { origin: "chat", blank: false },
		"blank-1": { origin: "chat", blank: true },
		"subagent-1": { origin: "subagent", blank: false },
		"side-1": { origin: "side", blank: false },
		"im-origin-1": { origin: "im", blank: false },
		"im:weixin_123": { origin: "chat", blank: false },
		"dsh-automation-session-456": { origin: "chat", blank: false }
	};
	assert.equal(t.isWorkspaceTaskCandidate("normal-1", sessionMap, archived), true);
	assert.equal(t.isWorkspaceTaskCandidate("blank-1", sessionMap, archived), false);
	assert.equal(t.isWorkspaceTaskCandidate("archived-1", sessionMap, archived), false);
	assert.equal(t.isWorkspaceTaskCandidate("subagent-1", sessionMap, archived), false);
	assert.equal(t.isWorkspaceTaskCandidate("side-1", sessionMap, archived), false, "旁路（side）会话不是主侧栏行");
	assert.equal(t.isWorkspaceTaskCandidate("im-origin-1", sessionMap, archived), true, "IM 会话不再排除");
	assert.equal(t.isWorkspaceTaskCandidate("im:weixin_123", sessionMap, archived), true, "IM 渠道会话不再排除");
	assert.equal(t.isWorkspaceTaskCandidate("dsh-automation-session-456", sessionMap, archived), true, "定时任务不再排除");
	assert.equal(t.isWorkspaceTaskCandidate("missing-1", sessionMap, archived), false, "侧栏未渲染的会话不属于所见范围");
});

test("删除工作区菜单项优先按文案识别，文案变化时用 danger 类兜底", () => {
	const item = (textContent, className = "") => ({ textContent, className });
	assert.equal(t.isWorkspaceDeleteMenuItem(item("删除工作区")), true);
	assert.equal(t.isWorkspaceDeleteMenuItem(item("Delete workspace")), true);
	assert.equal(t.isWorkspaceDeleteMenuItem(item("DELETE WORKSPACE")), true);
	assert.equal(t.isWorkspaceDeleteMenuItem(item("Удалить рабочее пространство")), true);
	assert.equal(t.isWorkspaceDeleteMenuItem(item("重命名", "Menu_item__a1")), false);
	assert.equal(t.isWorkspaceDeleteMenuItem(item("Rename", "Menu_item__a1"), false), false);
	assert.equal(t.isWorkspaceDeleteMenuItem(item("Delete", "Menu_danger__a1")), true, "未知语言可由 danger 类兜底");
	assert.equal(t.isWorkspaceDeleteMenuItem(item("Delete", "Menu_danger__a1"), false), false, "禁用兜底时不得误判");
	assert.equal(t.isWorkspaceDeleteMenuItem(item("Delete", "Menu_dangerous__a1")), false, "类名包含 danger 子串不得误判");
});

test("工作区菜单上下文只认工作区行，会话行输入会清空", () => {
	const row = (key, title) => ({
		getAttribute: (name) => name === "data-row-key" ? key : null,
		querySelector: (selector) => selector.includes("title") ? { textContent: title } : null,
	});
	const targetIn = (element) => ({ closest: (selector) => selector === "[data-row-key]" ? element : null });
	assert.deepEqual(t.workspaceMenuTriggerFrom(targetIn(row("workspace:w1", " proj-a "))), { workspaceId: "w1", title: "proj-a" });
	assert.deepEqual(t.workspaceMenuTriggerFrom(targetIn({ getAttribute: () => "workspace:w2", querySelector: () => null })), { workspaceId: "w2", title: "w2" });
	assert.equal(t.workspaceMenuTriggerFrom(targetIn(row("session:s1", "chat"))), null, "会话行不得复用上一个工作区");
	assert.equal(t.workspaceMenuTriggerFrom(targetIn(row("overflow:w1", "more"))), null);
	assert.equal(t.workspaceMenuTriggerFrom(targetIn(row("workspace:", "empty"))), null);
	assert.equal(t.workspaceMenuTriggerFrom({ closest: () => null }), null, "菜单与空白区域必须清空上下文");
	assert.equal(t.workspaceMenuTriggerFrom(null), null);
});

test("设置导航图标使用独立 mask 注入，不改写宿主 svg", async () => {
	const source = await readFile(fileURLToPath(new URL("../src/client.ts", import.meta.url)), "utf8");
	const built = await readFile(CLIENT_BUNDLE, "utf8");
	for (const text of [source, built]) {
		assert.match(text, /data-dsham-nav-icon/, "必须带独立标记属性");
		assert.match(text, /::before/, "必须使用 ::before 伪元素渲染图标");
		assert.match(text, />\s*svg\s*\{[^}]*display:\s*none/, "必须隐藏宿主 svg");
	}
	assert.match(source, /--segmented-tabs-inset:2px!important/, "分段指示器必须使用 2px 内边距变量以自适应多页签");
	assert.doesNotMatch(source, /width:calc\(\(100% - 4px\)\/2\)!important/, "3 个页签时不得硬编码 /2 宽度");

	const svg = { tagName: "svg" };
	const button = {
		textContent: "归档会话",
		attributes: new Map(),
		children: [svg],
		getAttribute(name) { return this.attributes.get(name) ?? null; },
		hasAttribute(name) { return this.attributes.has(name); },
		setAttribute(name, value) { this.attributes.set(name, String(value)); },
		removeAttribute(name) { this.attributes.delete(name); },
		querySelector(selector) {
			if (selector === ":scope > svg") return svg;
			if (selector === "svg") return svg;
			return null;
		},
	};
	assert.equal(t.applySettingsNavIcon(button, "归档会话"), true);
	assert.equal(button.getAttribute("data-dsham-nav-icon"), "");
	assert.equal(button.children.length, 1, "禁止向 button 插入任何真实 DOM 节点");
	assert.equal(button.children[0], svg, "宿主 svg 结构保持原样");
	assert.equal(t.applySettingsNavIcon(button, "归档会话"), false, "重复同步必须幂等");
	assert.equal(t.applySettingsNavIcon(button, "其他入口"), true, "切换非本插件入口时应清除标记");
	assert.equal(button.hasAttribute("data-dsham-nav-icon"), false);
	assert.equal(t.applySettingsNavIcon(button, "其他入口"), false, "已无标记时不重复处理");
	t.applySettingsNavIcon(button, "归档会话");
	assert.equal(button.hasAttribute("data-dsham-nav-icon"), true);
	assert.equal(t.restoreSettingsNavIcon(button), true);
	assert.equal(button.getAttribute("data-dsham-nav-icon"), null);
});

test("设置导航图标样式在安装时全局注入，卸载时清理", () => {
	const previous = {
		getElementById: document.getElementById,
		createElement: document.createElement,
		head: document.head,
		observer: globalThis.MutationObserver,
		raf: globalThis.requestAnimationFrame,
	};
	const style = { id: "", textContent: "", removed: false, remove() { this.removed = true; } };
	let appended = false;
	document.getElementById = () => null;
	document.createElement = (tag) => (tag === "style" ? style : { id: "" });
	document.head = { append(node) { assert.equal(node, style); appended = true; } };
	globalThis.MutationObserver = class {
		constructor(callback) { this.callback = callback; }
		observe() {}
		disconnect() { this.disconnected = true; }
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
	let disposer;
	try {
		t.installSettingsNavIcon({
			effect: (run) => { disposer = run(); },
			locale: { bind: () => () => "归档会话" },
		});
		assert.equal(appended, true, "样式必须在插件安装时就注入，而不是等归档页渲染");
		assert.equal(style.id, "dsham-nav-icon-style");
		assert.match(style.textContent, /data-dsham-nav-icon/);
		assert.match(style.textContent, /::before/);
		assert.match(style.textContent, />\s*svg\s*\{[^}]*display:\s*none/);
		disposer();
		assert.equal(style.removed, true, "卸载时必须移除注入样式");
	} finally {
		document.getElementById = previous.getElementById;
		document.createElement = previous.createElement;
		document.head = previous.head;
		if (previous.observer === undefined) delete globalThis.MutationObserver;
		else globalThis.MutationObserver = previous.observer;
		if (previous.raf === undefined) delete globalThis.requestAnimationFrame;
		else globalThis.requestAnimationFrame = previous.raf;
	}
});

test("DOM 监听只处理触及目标选择器的变更批次", () => {
	const menu = {};
	const element = ({ matches = () => false, descendant = () => null, ancestor = () => null }) => ({
		nodeType: 1,
		matches,
		querySelector: descendant,
		closest: ancestor,
	});
	assert.equal(t.mutationTouches([{ type: "childList", addedNodes: [element({ matches: () => true })] }], '[role="menu"]'), true);
	assert.equal(t.mutationTouches([{ type: "childList", addedNodes: [element({ descendant: () => ({}) })] }], '[role="menu"]'), true);
	assert.equal(t.mutationTouches([{ type: "childList", addedNodes: [element({ ancestor: () => menu })] }], '[role="menu"]'), true);
	assert.equal(t.mutationTouches([{ type: "childList", addedNodes: [element({})] }], '[role="menu"]'), false, "无关节点不应触发扫描");
	assert.equal(t.mutationTouches([{ type: "childList", addedNodes: [{ nodeType: 3 }] }], '[role="menu"]'), false, "文本节点无需扫描");
	assert.equal(t.mutationTouches([{ type: "characterData", target: { parentElement: { closest: () => menu } } }], '[role="menu"]'), true);
	assert.equal(t.mutationTouches([{ type: "characterData", target: { parentElement: { closest: () => null } } }], '[role="menu"]'), false);
	assert.equal(t.mutationTouches([{ type: "characterData", target: { parentElement: null } }], '[role="menu"]'), false);
});

test("legacy forked row stylesheet is completely removed from source and build", async () => {
	const source = await readFile(fileURLToPath(new URL("../src/client.ts", import.meta.url)), "utf8");
	const built = await readFile(CLIENT_BUNDLE, "utf8");
	for (const text of [source, built]) {
		assert.equal(text.includes("YDXeBa_"), false);
		assert.equal(text.includes(".dshamRow_projectRow"), false);
		assert.equal(source.includes("ctx.sessions.open("), false);
	}
	const injected = [];
	const previous = document.createElement;
	const previousQuery = document.querySelector;
	const previousAppend = document.head.appendChild;
	document.querySelector = () => null;
	document.createElement = (name) => {
		const tag = { dataset: {}, textContent: "" };
		return name === "style" ? tag : previous(name);
	};
	document.head.appendChild = (tag) => { injected.push(tag.dataset.pluginCss); };
	try {
		materialize("@michengai/dsh-archive-manager", { staticModules: { ...statics, "@deepseek-ai/dsh-client-store": { defineStore } } });
	} finally {
		document.createElement = previous;
		document.querySelector = previousQuery;
		document.head.appendChild = previousAppend;
	}
	assert.equal(injected.includes("@michengai/dsh-archive-manager/Rows.module.css"), false);
	assert.equal(injected.includes("@michengai/dsh-archive-manager/WorkspaceBrowser.module.css"), false);
	assert.equal(injected.includes("@michengai/dsh-archive-manager/WorkspacePicker.module.css"), false);
});

test("bundle does not require obsolete client-store or client-runtime", () => {
	assert.equal(alphaRequests.includes("@deepseek-ai/dsh-client-store"), false);
	assert.equal(alphaRequests.includes("@deepseek-ai/dsh-client-runtime/client"), false);
});

test("manifest keeps one DSH peer range; obsolete client-store and client-runtime removed", () => {
	assert.equal(PACKAGE_MANIFEST.engines?.node, "^22.19.0 || >=24.0.0");
	assert.equal(PACKAGE_MANIFEST.engines?.dsh, ">=0.2.2-rc.1 <0.5.0-0");
	assert.equal(PACKAGE_MANIFEST.packageManager, "pnpm@11.22.0");
	const dshPeerRanges = Object.entries(PACKAGE_MANIFEST.peerDependencies ?? {})
		.filter(([name]) => name.startsWith("@deepseek-ai/dsh-"))
		.map(([, range]) => range);
	const dshDevelopmentVersions = Object.entries(PACKAGE_MANIFEST.devDependencies ?? {})
		.filter(([name]) => name.startsWith("@deepseek-ai/dsh-"))
		.map(([, version]) => version);
	assert.ok(dshPeerRanges.length > 0);
	assert.equal(new Set(dshPeerRanges).size, 1);
	assert.equal(dshPeerRanges[0], ">=0.2.2-rc.1 <0.5.0-0");
	for (const version of ["0.2.2-rc.1", "0.2.2-rc.2", "0.2.2-rc.3", "0.2.2-rc.4", "0.2.2-rc.5", "0.2.3-alpha.1", "0.2.3-alpha.2", "0.2.3-alpha.3", "0.2.3-alpha.4", "0.2.9", "0.3.0-alpha.1", "0.3.0-rc.1", "0.3.0-rc.2", "0.3.0-rc.3", "0.3.0-rc.4", "0.3.0-rc.5", "0.3.0", "0.3.9", "0.4.0-alpha.1", "0.4.0-alpha.2", "0.4.0-rc.1", "0.4.0-rc.2", "0.4.0", "0.4.9"]) {
		assert.ok(semver.satisfies(version, dshPeerRanges[0], { includePrerelease: true }), `peer 范围必须接纳兼容版本 ${version}`);
	}
	for (const version of ["0.1.0-rc.8", "0.1.1-rc.2", "0.1.2-rc.1", "0.1.5-rc.1", "0.1.5-rc.2", "0.1.5-rc.3", "0.1.6-alpha.1", "0.1.6-alpha.2", "0.1.7-alpha.1", "0.1.7-rc.1", "0.1.7-rc.2", "0.2.0-rc.1", "0.2.0-rc.2", "0.2.1-rc.1", "0.2.1-rc.5", "0.2.0-alpha.1", "0.5.0-alpha.1", "0.5.0-rc.1", "0.5.0", "1.0.0"]) {
		assert.equal(semver.satisfies(version, dshPeerRanges[0], { includePrerelease: true }), false, `不接纳超出 0.2~0.4 代际版本 ${version}`);
	}
	assert.ok(dshDevelopmentVersions.length > 0);
	assert.deepEqual([...new Set(dshDevelopmentVersions)], ["0.4.0-rc.2"]);
	assert.equal(PACKAGE_MANIFEST.peerDependencies?.["@deepseek-ai/dsh-client-store"], undefined);
	assert.equal(PACKAGE_MANIFEST.peerDependenciesMeta?.["@deepseek-ai/dsh-client-store"], undefined);
	assert.equal(PACKAGE_MANIFEST.peerDependenciesMeta?.["@deepseek-ai/dsh-client-runtime"], undefined);
	assert.equal(PACKAGE_MANIFEST.peerDependencies?.["@deepseek-ai/dsh-client-runtime"], undefined);
	assert.equal(PACKAGE_MANIFEST.dsh.client.inject.includes("@deepseek-ai/dsh-client-runtime"), false);
});

test("bindObservable preserves receiver-sensitive alpha store methods", () => {
	const source = {
		value: 42,
		getSnapshot() {
			return this.value;
		},
		subscribe(listener) {
			assert.equal(this, source);
			listener(this.value);
			return () => {};
		}
	};
	const bound = t.bindObservable(source);
	assert.equal(bound.getSnapshot(), 42);
	let observed;
	bound.subscribe((value) => { observed = value; });
	assert.equal(observed, 42);
});

test("归档导航绑定走 effect，即使上下文带 inject 也不调用它", async () => {
	let injected = 0;
	const effects = [];
	const ctx = {
		get: () => undefined,
		sessions: {},
		workspaces: {},
		slots: { inject: () => () => {}, register: () => () => {} },
		effect(_fn, label) { effects.push(label); return () => {}; },
		inject() { injected += 1; return () => {}; },
	};
	const dispose = await bundle.apply(ctx);
	assert.equal(injected, 0);
	assert.ok(effects.includes("archive-manager: explicit archived navigation"));
	await dispose();
});

test("侧栏不再替换官方列表，打开和分叉交给宿主导航", async () => {
	const registrations = new Map();
	const ctx = {
		get: () => undefined,
		sessions: { open() {}, fork: async () => "fork" },
		workspaces: {},
		slots: {
			inject: (_name, callback) => callback(),
			register: (options) => registrations.set(options.name, options)
		},
		effect() {}
	};
	const dispose = await bundle.apply(ctx);
	assert.equal(registrations.has("sidebar.workspaces"), false);
	await dispose();
});

test("Typert remotes 同时带 create 和 schema", () => {
	for (const descriptor of t.ARCHIVE_MANAGER_REMOTE.descriptors) {
		assert.equal(typeof descriptor.result.create, "function");
		assert.equal(descriptor.result.create(), descriptor.result.schema);
		for (const parameter of descriptor.parameters) {
			assert.equal(typeof parameter.codec.create, "function");
			assert.equal(parameter.codec.create(), parameter.codec.schema);
		}
	}
});

test("displayTitle: SessionSummary 使用 displayTitle，包括未命名会话", () => {
	assert.equal(t.displayTitle(summary("s1"), (key) => key), "Title-s1");
	assert.equal(t.displayTitle(summary("s2", { displayTitle: "" }), (key) => key), "");
	assert.equal(t.displayTitle({ id: "s3", blank: false }, (key) => key), "");
});

test("isUnknownSessionError recognizes the stable delete token", () => {
	assert.equal(t.isUnknownSessionError(new Error("UNKNOWN_SESSION:session-1")), true);
	assert.equal(t.isUnknownSessionError(new Error("cannot archive session 'x': live sessions and session persistence hold no such session")), true);
	assert.equal(t.isUnknownSessionError(new Error("transcript directory remains")), false);
});

test("deriveArchivedGroups: 按工作区分组，重名工作区使用不同 key，未归入者进未分组", () => {
	const byId = {
		s1: summary("s1"),
		s2: summary("s2"),
		s3: summary("s3"),
		sub: summary("sub", { origin: "subagent", parentId: "s1" }),
		side: summary("side", { origin: "side", parentId: "s1" })
	};
	// 两个工作区同名 proj-a：title 相同但 workspaceId 不同。
	const items = [
		{ workspaceId: "w1", title: "proj-a", sessionIds: ["s1"] },
		{ workspaceId: "w2", title: "proj-a", sessionIds: ["s2"] }
	];
	const groups = t.deriveArchivedGroups(byId, items, ["s1", "s2", "s3", "sub", "side"], "未分组");
	assert.deepEqual(groups.map((g) => g.key), ["w1", "w2", "__ungrouped__"]);
	assert.deepEqual(groups.map((g) => g.title), ["proj-a", "proj-a", "未分组"]);
	assert.deepEqual(groups[0].sessions.map((s) => s.id), ["s1"]);
	assert.deepEqual(groups[2].sessions.map((s) => s.id), ["s3"], "subagent 与 side 不进设置页列表");
	const keys = new Set(groups.map((g) => g.key));
	assert.equal(keys.size, groups.length, "分组 key 不得重复");
});

test("deriveArchivedGroups: 无归档会话的工作区不产出空分组", () => {
	const items = [
		{ workspaceId: "w1", title: "proj-a", sessionIds: ["s1"] },
		{ workspaceId: "w2", title: "proj-b", sessionIds: [] }
	];
	const groups = t.deriveArchivedGroups({ s1: summary("s1") }, items, ["s1"], "未分组");
	assert.deepEqual(groups.map((g) => g.key), ["w1"]);
});

test("deriveArchivedGroups: 过滤已归档的 blank 空白会话（含已设置 title 的后台会话）", () => {
	const byId = {
		s1: summary("s1"),
		"w1-blank": summary("w1-blank", { blank: true, title: "Mnemon · Idle review" }),
		"w2-blank": summary("w2-blank", { blank: true, title: "" }),
		"mnemon-ungrouped": summary("mnemon-ungrouped", { blank: true, title: "Mnemon · Idle review" }),
		s3: summary("s3")
	};
	const items = [
		{ workspaceId: "w1", title: "proj-a", sessionIds: ["s1", "w1-blank"] },
		{ workspaceId: "w2", title: "proj-b", sessionIds: ["w2-blank"] }
	];
	const onlyBlankUngrouped = t.deriveArchivedGroups(byId, items, ["s1", "w1-blank", "w2-blank", "mnemon-ungrouped"], "未分组");
	assert.deepEqual(onlyBlankUngrouped.map((g) => g.key), ["w1"], "仅含 blank 会话的工作区与未分组不得产出空分组");
	assert.deepEqual(onlyBlankUngrouped[0].sessions.map((s) => s.id), ["s1"]);

	const withRealUngrouped = t.deriveArchivedGroups(byId, items, ["s1", "w1-blank", "mnemon-ungrouped", "s3"], "未分组");
	assert.deepEqual(withRealUngrouped.map((g) => g.key), ["w1", "__ungrouped__"]);
	assert.deepEqual(withRealUngrouped[1].sessions.map((s) => s.id), ["s3"], "未分组仅保留真实非空会话");
});

test("sortArchivedGroups: 按更新、创建或字母顺序排列项目与组内会话且不改写输入", () => {
	const groups = [
		{ key: "w1", title: "zeta", sessions: [summary("a", { displayTitle: "Alpha", updatedAt: 10 }), summary("b", { displayTitle: "Beta", updatedAt: 30 })] },
		{ key: "w2", title: "alpha", sessions: [summary("c", { displayTitle: "Charlie", updatedAt: 20 })] }
	];
	const createdAtById = { a: 40, b: 10, c: 50 };
	const translate = (key) => key;

	const updated = t.sortArchivedGroups(groups, "updated", createdAtById, translate);
	assert.deepEqual(updated.map((group) => group.key), ["w1", "w2"]);
	assert.deepEqual(updated[0].sessions.map((session) => session.id), ["b", "a"]);

	const created = t.sortArchivedGroups(groups, "created", createdAtById, translate);
	assert.deepEqual(created.map((group) => group.key), ["w2", "w1"]);
	assert.deepEqual(created[1].sessions.map((session) => session.id), ["a", "b"]);

	const alphabetical = t.sortArchivedGroups(groups, "alphabetical", createdAtById, translate);
	assert.deepEqual(alphabetical.map((group) => group.key), ["w2", "w1"]);
	assert.deepEqual(alphabetical[1].sessions.map((session) => session.id), ["a", "b"]);
	assert.deepEqual(groups[0].sessions.map((session) => session.id), ["a", "b"], "原分组顺序保持不变");
});

test("sortArchivedGroups: 按最近归档顺序（archivedSessionIds 倒序）排列项目与组内会话", () => {
	const groups = [
		{ key: "w1", title: "zeta", sessions: [summary("a", { displayTitle: "Alpha", updatedAt: 100 }), summary("b", { displayTitle: "Beta", updatedAt: 10 })] },
		{ key: "w2", title: "alpha", sessions: [summary("c", { displayTitle: "Charlie", updatedAt: 50 })] }
	];
	// 归档顺序是 a 先归档，c 接着归档，b 最后归档（最新归档）
	const archivedOrder = ["a", "c", "b"];
	const translate = (key) => key;

	const sorted = t.sortArchivedGroups(groups, "archived", {}, translate, archivedOrder);
	// b 是最新归档（索引最大），包含 b 的 w1 排在最前；组内 b 排在 a 前面
	assert.deepEqual(sorted.map((group) => group.key), ["w1", "w2"]);
	assert.deepEqual(sorted[0].sessions.map((session) => session.id), ["b", "a"]);
	assert.deepEqual(sorted[1].sessions.map((session) => session.id), ["c"]);
});

test("deriveArchivedBatchIds: 按完整归档集合派生全部、项目和未分组批次", () => {
	const items = [
		{ workspaceId: "w1", title: "proj-a", sessionIds: ["s1", "s-missing"] },
		{ workspaceId: "w2", title: "proj-b", sessionIds: ["s2"] }
	];
	const archived = ["s1", "s-missing", "s2", "s3", "s1", ""];
	assert.deepEqual(t.deriveArchivedBatchIds(archived, items, { scope: "all" }), ["s1", "s-missing", "s2", "s3", ""], "客户端计数与宿主权威归档集合保持一致");
	assert.deepEqual(t.deriveArchivedBatchIds(archived, items, { scope: "workspace", workspaceId: "w1" }), ["s1", "s-missing"], "摘要未加载的项目会话仍计入批次");
	assert.deepEqual(t.deriveArchivedBatchIds(archived, items, { scope: "ungrouped" }), ["s3", ""], "异常空 ID 也由宿主批量清理路径处理");
	assert.deepEqual(t.deriveArchivedBatchIds(archived, items, { scope: "sessions", sessionIds: ["s3", "s1", "s1", "missing"] }), ["s1", "s3"], "显式多选仍按权威归档顺序派生");
});

test("deriveArchivedBatchIds: 传入会话摘要表时排除已知 blank 与隐藏来源会话并保留未加载 ID", () => {
	const items = [
		{ workspaceId: "w1", title: "proj-a", sessionIds: ["s1", "s-blank", "s-missing"] }
	];
	const archived = ["s1", "s-blank", "s-missing", "m-blank", "s-sub", "s-side", "s3", ""];
	const byId = {
		s1: summary("s1"),
		"s-blank": summary("s-blank", { blank: true, title: "Mnemon · Idle review" }),
		"m-blank": summary("m-blank", { blank: true, title: "Mnemon · Idle review" }),
		"s-sub": summary("s-sub", { origin: "subagent", parentId: "s1" }),
		"s-side": summary("s-side", { origin: "side", parentId: "s1" }),
		s3: summary("s3")
	};
	assert.deepEqual(t.deriveArchivedBatchIds(archived, items, { scope: "all" }, byId), ["s1", "s-missing", "s3", ""]);
	assert.deepEqual(t.deriveArchivedBatchIds(archived, items, { scope: "workspace", workspaceId: "w1" }, byId), ["s1", "s-missing"]);
	assert.deepEqual(t.deriveArchivedBatchIds(archived, items, { scope: "ungrouped" }, byId), ["s3", ""]);
});

test("archived selection helpers preserve cross-filter choices and prune stale sessions", () => {
	const groups = [
		{ sessions: [{ id: "s1" }, { id: "s2" }] },
		{ sessions: [{ id: "s2" }, { id: "s3" }] }
	];
	assert.deepEqual(t.archivedSessionIdsInGroups(groups), ["s1", "s2", "s3"]);
	assert.deepEqual(t.toggleArchivedSelection(["s1"], ["s2", "s3"], true), ["s1", "s2", "s3"]);
	assert.deepEqual(t.toggleArchivedSelection(["s1", "s2", "s3"], ["s2"], false), ["s1", "s3"]);
	assert.deepEqual(t.pruneArchivedSelection(["s3", "s1", "stale", "s1"], ["s1", "s2", "s3"]), ["s3", "s1"]);
});

test("archivedDeleteFeedback: skipped 会话不会计入删除成功数", () => {
	const translate = (key, params) => ({ key, params });
	const skippedOnly = t.archivedDeleteFeedback({
		deletedSessionIds: [],
		skippedSessionIds: ["stale"],
		failures: []
	}, translate);
	assert.deepEqual(skippedOnly, {
		kind: "notice",
		message: { key: "archives.deleteSkipped", params: { n: 1 } }
	});
	const mixed = t.archivedDeleteFeedback({
		deletedSessionIds: ["deleted"],
		skippedSessionIds: ["stale"],
		failures: [{ sessionId: "failed", message: "boom" }]
	}, translate);
	assert.deepEqual(mixed, {
		kind: "error",
		message: {
			key: "archives.deletePartial",
			params: { deleted: 1, skipped: 1, failed: 1, detail: "boom" }
		}
	});
});

function selectionToolbarProps(overrides = {}) {
	return { selectedCount: 5, hiddenCount: 3, allVisibleSelected: false, selectedVisibleCount: 2, visibleCount: 3, busy: false,
		t: (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll("{" + name + "}", String(value)), t.zh[key]),
		onToggle() {}, onClear() {}, onRestore() {}, onDelete() {}, ...overrides };
}

function toolbarElements(element) {
	if (!element || typeof element !== "object") return [];
	return [element, ...[element.props?.children].flat().flatMap(toolbarElements)];
}

test("选择栏仅在有选择时显示操作，跨筛选范围始终完整提示", () => {
	const empty = renderToStaticMarkup(t.ArchiveSelectionToolbar(selectionToolbarProps({ selectedCount: 0, hiddenCount: 0, selectedVisibleCount: 0 })));
	assert.match(empty, /全选当前筛选结果/);
	assert.doesNotMatch(empty, /<button|也将参与操作/);
	const selected = renderToStaticMarkup(t.ArchiveSelectionToolbar(selectionToolbarProps()));
	assert.match(selected, /已选 5 条/);
	assert.match(selected, /含当前未显示的 3 条，也将参与操作/);
	assert.doesNotMatch(selected, /恢复所选<|删除所选</);
	const visibleOnly = renderToStaticMarkup(t.ArchiveSelectionToolbar(selectionToolbarProps({ hiddenCount: 0 })));
	assert.doesNotMatch(visibleOnly, /也将参与操作/);
});

test("选择栏保留全选语义和操作回调，忙碌时禁用所有操作", () => {
	const calls = [];
	const props = selectionToolbarProps({ onToggle: value => calls.push(value), onClear: () => calls.push("clear"), onRestore: () => calls.push("restore"), onDelete: () => calls.push("delete") });
	const elements = toolbarElements(t.ArchiveSelectionToolbar(props));
	const checkbox = elements.find(el => typeof el.type === "function");
	assert.equal(checkbox.props.label, "全选当前筛选结果");
	assert.equal(checkbox.props.indeterminate, true);
	checkbox.props.onChange({ target: { checked: true } });
	for (const button of elements.filter(el => typeof el.props?.onClick === "function")) button.props.onClick();
	assert.deepEqual(calls, [true, "clear", "restore", "delete"]);
	const busy = toolbarElements(t.ArchiveSelectionToolbar({ ...props, busy: true }));
	assert.ok(busy.filter(el => el.type === "button" || typeof el.type === "function").every(el => el.props.disabled));
});

test("未归档列表排除已归档、子代理、旁路和空白占位，保留跨项目与未分组会话", () => {
	const byId = Object.fromEntries([
		summary("a"), summary("b"), summary("loose"), summary("old"), summary("child", {origin:"subagent"}), summary("side-conv", {origin:"side"}), summary("blank", {blank:true})
	].map(item => [item.id, item]));
	assert.deepEqual(t.unarchivedSessionIds(byId, ["old"]), ["a", "b", "loose"]);
});

test("DSH 0.2.2-rc.1 上下文菜单体系：会话菜单插槽就绪判定与工作区原生注册", async () => {
	const sessionMenuSlot = "sidebar.workspaces.session.menu.item";
	const injectedSlots = [];
	const registeredSlots = [];
	const registeredMenus = [];

	const fakeContext = {
		workspaces: {
			list: {
				getSnapshot: () => ({
					items: [
						{ workspaceId: "w1", path: "/test/w1", sessionIds: ["s1", "s2"] }
					],
					archivedSessionIds: []
				}),
				archiveSession: async () => {},
				unarchiveSession: async () => {}
			}
		},
		sessions: {
			list: {
				getSnapshot: () => ({
					byId: {
						s1: { id: "s1", title: "Task 1" },
						s2: { id: "s2", title: "Task 2" }
					}
				})
			}
		},
		locale: {
			register: () => () => {},
			bind: () => (key) => key
		},
		slots: {
			inject: (target, effect) => {
				injectedSlots.push(target);
				effect?.();
				return () => {};
			},
			register: (spec, comp) => {
				registeredSlots.push(spec);
				return () => {};
			},
			entries: (name) => {
				if (name === "contextMenu.content") {
					return [{ children: { [sessionMenuSlot]: { kind: "list" } } }];
				}
				if (name === "sidebar.workspaces") {
					return [{ children: {} }]; // 0.2.2-rc.1 中 sidebar.workspaces 不含该 slot
				}
				return [];
			}
		},
		effect: (fn) => fn(),
		get: (name) => {
			if (name === "contextMenus") {
				return {
					register: (definition) => {
						registeredMenus.push(definition);
						return () => {};
					}
				};
			}
			return undefined;
		}
	};

	await bundle.apply(fakeContext);

	// 1. 验证会话菜单与弹窗在 0.2.2-rc.1 contextMenu 架构下正常 inject 并 register
	assert.ok(injectedSlots.includes(sessionMenuSlot), "0.2.2-rc.1 下会话菜单插槽必须被成功 inject");
	assert.ok(registeredSlots.some(s => s.name === sessionMenuSlot && s.id === "archive-manager.delete-session"), "删除会话项必须注册");
	assert.ok(registeredSlots.some(s => s.name === sessionMenuSlot && s.id === "archive-manager.favorite"), "收藏会话项必须注册");
	assert.ok(registeredSlots.some(s => s.name === sessionMenuSlot && s.id === "archive-manager.move-session"), "移动工作区项必须注册");
	assert.ok(registeredSlots.some(s => s.name === "shell.overlay" && s.id === "archive-manager.archive-workspace"), "归档工作区弹窗必须注册");

	// 2. 验证原生上下文菜单被注册（工作区与会话）
	const wsContribution = registeredMenus.find(m => m.id === "archive-manager.workspace-actions");
	assert.ok(wsContribution, "工作区原生菜单项必须注册到 contextMenus");
	assert.equal(wsContribution.target, "workspace");
	assert.equal(wsContribution.order, 250);

	const favContribution = registeredMenus.find(m => m.id === "archive-manager.session-favorite");
	assert.ok(favContribution, "会话收藏项必须原生注册到 contextMenus");
	assert.equal(favContribution.target, "session");
	assert.equal(favContribution.order, 1);

	const delContribution = registeredMenus.find(m => m.id === "archive-manager.session-delete");
	assert.ok(delContribution, "会话删除项必须原生注册到 contextMenus");
	assert.equal(delContribution.target, "session");
	assert.equal(delContribution.order, 9999);

	// 3. 验证 resolve 解析候选与菜单项
	const menuEntries = wsContribution.resolve({ workspaceId: "w1", path: "/test/w1", displayTitle: "Test WS" });
	assert.equal(menuEntries.length, 3);
	assert.equal(menuEntries[0].id, "copy-workspace-path");
	assert.equal(menuEntries[1].id, "open-in-explorer");
	assert.equal(menuEntries[2].id, "archive-workspace");
	assert.equal(menuEntries[2].disabled, false);
	assert.deepEqual(menuEntries[2].icon, { key: "archive-manager.workspace-archive" });
});

test("DSH 0.2.2-rc.1 上下文菜单：宿主仅声明原生 contextMenus 与未嵌套插槽时的就绪判定", async () => {
	const sessionMenuSlot = "sidebar.workspaces.session.menu.item";
	const registeredSlots = [];
	const injectedSlots = [];
	const fakeContext = {
		workspaces: {
			list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) },
		},
		sessions: {
			list: { getSnapshot: () => ({ byId: {} }) },
		},
		locale: {
			register: () => {},
			bind: () => (key) => key,
		},
		slots: {
			inject: (target, effect) => {
				injectedSlots.push(target);
				effect?.();
				return () => {};
			},
			register: (spec) => {
				registeredSlots.push(spec);
				return () => {};
			},
			entries: (name) => {
				// 模拟新版宿主：不声明旧版 children[sessionMenuSlot]
				if (name === "contextMenu.content") {
					return [{ children: {} }]; // length > 0 但不含 children[sessionMenuSlot]
				}
				return [];
			}
		},
		effect: (fn) => fn(),
		get: (name) => (name === "contextMenus" ? { register: () => () => {} } : undefined),
	};

	await bundle.apply(fakeContext);

	assert.ok(injectedSlots.includes(sessionMenuSlot), "基于 contextMenus 与 contextMenu.content 判定就绪");
});

test("DSH 0.2.2-rc.1 上下文菜单：content 插槽存在但为空时不得放行会话菜单", async () => {
	const sessionMenuSlot = "sidebar.workspaces.session.menu.item";
	const registeredSlots = [];
	const injectedSlots = [];
	const fakeContext = {
		workspaces: {
			list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) },
		},
		sessions: {
			list: { getSnapshot: () => ({ byId: {} }) },
		},
		locale: {
			register: () => {},
			bind: () => (key) => key,
		},
		slots: {
			inject: (target, effect) => {
				injectedSlots.push(target);
				effect?.();
				return () => {};
			},
			register: (spec) => {
				registeredSlots.push(spec);
				return () => {};
			},
			// 无界面宿主：contextMenus 服务在，但宿主没有挂载 contextMenu.content
			entries: () => [],
		},
		effect: (fn) => fn(),
		get: (name) => (name === "contextMenus" ? { register: () => () => {} } : undefined),
	};

	await bundle.apply(fakeContext);

	assert.ok(!injectedSlots.includes(sessionMenuSlot), "contextMenu.content 为空时不得注入会话菜单插槽");
	assert.ok(
		!registeredSlots.some((spec) => spec.name === sessionMenuSlot),
		"插槽未就绪时不得注册任何会话菜单项"
	);
});

test("原生上下文菜单判定：服务缺失 / register 非函数 / get 抛错都必须降级为旧宿主路径", () => {
	const check = t.hasNativeContextMenuService;
	assert.equal(typeof check, "function", "判定函数必须暴露到 __test 供自测");
	assert.equal(check(() => ({ register: () => () => {} })), true, "提供了可用的 register 才算原生可用");
	assert.equal(check(() => ({ register: "not-a-function" })), false, "register 非函数不得当成原生可用");
	assert.equal(check(() => ({})), false);
	assert.equal(check(() => undefined), false);
	assert.equal(check(() => null), false);
	assert.equal(
		check(() => {
			throw new Error("cannot get property \"contextMenus\" without inject");
		}),
		false,
		"服务未 provide 导致 get 抛错时必须按没有原生菜单处理"
	);
});

test("双模会话菜单组件行为级测试：原生环境渲染 null，旧宿主环境渲染菜单项", async () => {
	const sessionMenuSlot = "sidebar.workspaces.session.menu.item";
	let deleteComp = null;
	let favoriteComp = null;
	let moveComp = null;
	let hasNative = true;

	const fakeContext = {
		workspaces: {
			list: {
				getSnapshot: () => ({
					items: [],
					archivedSessionIds: []
				})
			}
		},
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale: { register: () => {}, bind: () => (k) => k },
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: (spec, comp) => {
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.delete-session") deleteComp = comp;
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.favorite") favoriteComp = comp;
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.move-session") moveComp = comp;
				return () => {};
			},
			entries: () => [{ children: { [sessionMenuSlot]: {} } }]
		},
		effect: (fn) => fn(),
		get: (name) => (hasNative && name === "contextMenus" ? { register: () => () => {} } : undefined),
	};

	await bundle.apply(fakeContext);

	assert.ok(deleteComp, "DeleteSessionMenuItem 必须被传入 register");
	assert.ok(favoriteComp, "FavoriteMenuItem 必须被传入 register");
	assert.ok(moveComp, "MoveSessionMenuItem 必须被传入 register");

	// 1. 原生环境生效时，两个 slot 组件都必须返回 null（只漏一处就会出现同一操作两条菜单）
	hasNative = true;
	const favoriteRowStub = {
		subscribe: () => () => {},
		getSnapshot: () => ({ ready: true, ids: new Set(), pending: new Set() }),
		toggle: async () => {},
	};
	const nativeResults = [
		["DeleteSessionMenuItem", deleteComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k })],
		["FavoriteMenuItem", favoriteComp({ sessionId: "s1", favoriteRow: favoriteRowStub, useMenuOpenState: () => [false, () => {}], t: (k) => k })],
	];
	for (const [name, result] of nativeResults) assert.equal(result, null, `原生环境 ${name} 必须返回 null 避免双菜单`);

	// 移动会话在原生菜单里没有对等项，两种模式下都必须由 slot 渲染（宿主原语存在时）。
	// 该组件带 hooks，必须交给 renderer，不能像无 hooks 的行组件那样直接调用。
	const moveMarkup = renderToStaticMarkup(createElement(moveComp, {
		sessionId: "s1",
		displayTitle: "S1",
		useMenuOpenState: () => [false, () => {}],
		t: (k) => k
	}));
	assert.match(moveMarkup, /dsham_moveSessionWrap/, "移动会话入口必须由 slot 渲染，否则原生宿主上会缺失该操作");

	// 2. 旧宿主环境（无原生 contextMenus）时，slot 组件返回实际菜单项 JSX（非 null）
	hasNative = false;
	const delResLegacy = deleteComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k });
	assert.notEqual(delResLegacy, null, "旧宿主环境 DeleteSessionMenuItem 必须返回菜单元素");
	assert.equal(typeof delResLegacy, "object");
});

test("双模防御：原生注册未挂载时，即使宿主存在 contextMenus，slot 组件也坚决兜底不返回 null", async () => {
	const sessionMenuSlot = "sidebar.workspaces.session.menu.item";
	let deleteComp = null;
	let favoriteComp = null;
	let hasNative = false;

	const fakeContext = {
		workspaces: {
			list: {
				getSnapshot: () => ({
					items: [],
					archivedSessionIds: []
				})
			}
		},
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale: { register: () => {}, bind: () => (k) => k },
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: (spec, comp) => {
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.delete-session") deleteComp = comp;
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.favorite") favoriteComp = comp;
				return () => {};
			},
			entries: () => [{ children: { [sessionMenuSlot]: {} } }]
		},
		effect: (fn) => fn(),
		get: (name) => (hasNative && name === "contextMenus" ? { register: () => () => {} } : undefined),
	};

	await bundle.apply(fakeContext);

	assert.ok(deleteComp, "DeleteSessionMenuItem 必须被注册");

	// 运行时宿主延迟出现了 contextMenus 服务，但原生注册并未挂载
	hasNative = true;
	const delRes = deleteComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k });
	assert.notEqual(delRes, null, "原生注册未就绪时，slot 组件必须兜底渲染删除项，不得返回 null 导致两头落空");
});

test("原生会话菜单注册契约守护：删除会话与归档会话合并同栏，绝不能带有 separatorBefore", async () => {
	const capturedDefinitions = [];
	const fakeContext = {
		workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } },
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale: { register: () => {}, bind: () => (k) => k },
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: () => () => {},
			entries: () => []
		},
		effect: (fn) => fn(),
		get: (name) => (name === "contextMenus" ? {
			register: (def) => {
				capturedDefinitions.push(def);
				return () => {};
			}
		} : undefined),
	};

	await bundle.apply(fakeContext);

	const deleteDef = capturedDefinitions.find((d) => d.id === "archive-manager.session-delete");
	assert.ok(deleteDef, "原生删除会话必须注册");
	assert.equal(deleteDef.target, "session");
	const items = deleteDef.resolve({ sessionId: "test-s1", displayTitle: "Test Session" });
	assert.equal(items.length, 1);
	const item = items[0];
	assert.equal(item.id, "delete-session");
	assert.equal(item.danger, true);
	assert.equal(item.afterContent, true);
	assert.equal(item.separatorBefore, undefined, "删除会话与归档会话必须处于同一操作栏内，绝不能带有 separatorBefore");
});

test("HMR/Provider重载防御：contextMenus 服务实例发生替换时自动清理旧注册并挂载新实例", async () => {
	let unregCallCount = 0;
	let newRegisterCount = 0;

	const serviceA = {
		register: () => () => { unregCallCount += 1; }
	};
	const serviceB = {
		register: () => {
			newRegisterCount += 1;
			return () => {};
		}
	};

	let currentService = serviceA;
	let slotChangedCallback = null;

	const fakeContext = {
		workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } },
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale: { register: () => {}, bind: () => (k) => k },
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: () => () => {},
			entries: () => []
		},
		effect: (fn) => fn(),
		get: (name) => (name === "contextMenus" ? currentService : undefined),
		on: (event, cb) => {
			if (event === "slots/changed") slotChangedCallback = cb;
			return () => {};
		}
	};

	await bundle.apply(fakeContext);
	assert.equal(newRegisterCount, 0); // 首轮挂载走的是 serviceA

	// 模拟宿主 HMR 或热替换 provider：服务对象变为 serviceB，并触发 slots/changed 事件
	currentService = serviceB;
	slotChangedCallback?.("contextMenu");

	assert.ok(unregCallCount > 0, "旧服务的注册必须被成功注销");
	assert.ok(newRegisterCount > 0, "新服务上必须成功重新挂载原生菜单项");
});

test("deleteSession 与 deleteArchivedSessions 在宿主删除返回后立即完成，不等待全库列表刷新且后台透传刷新失败", async () => {
	let sectionInject;
	let releaseRefresh;
	let refreshCalls = 0;
	let refreshMode = "resolve";
	const fakeRegistry = {
		deleteManagedSession: async (sessionId) => ({ ok: true, value: { deleted: true, sessionId } }),
		deleteArchivedSessions: async (target) => ({
			ok: true,
			value: {
				requestedSessionIds: target.scope === "sessions" ? target.sessionIds : ["s1"],
				deletedSessionIds: target.scope === "sessions" ? target.sessionIds : ["s1"],
				skippedSessionIds: [],
				failures: [],
			},
		}),
	};
	const fakeContext = {
		workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }), subscribe: () => () => {} } },
		sessions: {
			list: { getSnapshot: () => ({ byId: {}, state: "idle", error: null }), subscribe: () => () => {} },
			refresh: () => {
				refreshCalls += 1;
				return new Promise((resolve, reject) => {
					releaseRefresh = () => {
						if (refreshMode === "reject") reject(new Error("background refresh failed"));
						else resolve({ ok: true });
					};
				});
			},
		},
		locale: { register: () => {}, bind: () => (k) => k },
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: (spec) => {
				if (spec.name === "settings.section" && spec.id === "archive-manager") sectionInject = spec.inject;
				return () => {};
			},
			entries: () => [],
		},
		effect: (fn) => fn(),
		get: (name) => (name === "remote.workspaceRegistry" ? fakeRegistry : undefined),
	};

	await bundle.apply(fakeContext);
	assert.equal(typeof sectionInject, "function", "必须注册 settings.section 并暴露 inject");
	const props = sectionInject();

	// 1. 单条删除：必须在后台 refresh 结束前就 resolve（正常刷新对照）
	refreshMode = "resolve";
	let singleResolved = false;
	const singlePromise = props.deleteSession("s1").then(() => { singleResolved = true; });
	await Promise.race([singlePromise, new Promise((r) => setTimeout(r, 30))]);
	assert.equal(singleResolved, true, "deleteSession 必须不等 sessions.refresh() 完成就返回");
	assert.equal(refreshCalls, 1, "单条删除仍需触发一次后台刷新");
	releaseRefresh();
	await new Promise((r) => setTimeout(r, 10));

	// 2. 批量删除：必须在后台 refresh 结束前就 resolve，且刷新失败后异步通知回调
	refreshMode = "reject";
	let batchResolved = false;
	let reportedRefreshError = null;
	const batchPromise = props.deleteArchivedSessions(
		{ scope: "sessions", sessionIds: ["s1", "s2"] },
		{ onRefreshError: (detail) => { reportedRefreshError = detail; } },
	).then((value) => {
		batchResolved = true;
		return value;
	});
	const batchOutcome = await Promise.race([batchPromise, new Promise((r) => setTimeout(() => r("timed-out"), 30))]);
	assert.equal(batchResolved, true, "deleteArchivedSessions 必须不等 sessions.refresh() 完成就返回");
	assert.notEqual(batchOutcome, "timed-out");
	assert.deepEqual(batchOutcome.deletedSessionIds, ["s1", "s2"]);
	assert.equal("refreshError" in batchOutcome, false, "deleteArchivedSessions 返回值不应再冗余携带 refreshError");
	assert.equal(refreshCalls, 2, "批量删除仍需触发一次后台刷新");
	assert.equal(reportedRefreshError, null, "后台刷新尚未失败前不应提前报错");

	releaseRefresh();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(reportedRefreshError, "background refresh failed", "后台刷新失败后必须通过回调补报");
});

test("settings.section.icon 在 settings/describe 异步就绪晚于 settings.section 声明时仍能注册，且旧宿主不阻塞 settings.section", async () => {
	const declared = new Set(["settings.section"]);
	const injectCallbacks = new Map();
	const registered = [];

	const fakeContext = {
		locale: { register: () => {}, bind: () => (k) => k },
		workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) }, on: () => () => {} },
		sessions: { list: { getSnapshot: () => ({ ids: [], byId: {} }) } },
		slots: {
			inject: (slotName, cb) => {
				injectCallbacks.set(slotName, cb);
				if (declared.has(slotName)) {
					return cb();
				}
				return () => {};
			},
			register: (opts, comp) => {
				if (!declared.has(opts.name)) {
					throw new Error(`slot "${opts.name}" is not declared`);
				}
				registered.push({ opts, comp });
				return () => {};
			},
			entries: () => [],
		},
		effect: (fn) => fn(),
		get: () => undefined,
		on: () => () => {},
	};

	await bundle.apply(fakeContext);

	// 此时仅 settings.section 已声明，settings.section.icon 尚未声明
	assert.equal(
		registered.some((item) => item.opts.name === "settings.section" && item.opts.id === "archive-manager"),
		true,
		"settings.section.icon 未声明时 settings.section 必须照常注册",
	);

	// 模拟 0.2.3-alpha.4 中 whenAccess('settings/describe') 异步完成并声明 settings.section.icon
	declared.add("settings.section.icon");
	const iconCb = injectCallbacks.get("settings.section.icon");
	assert.equal(typeof iconCb, "function", "必须通过 ctx.slots.inject('settings.section.icon', ...) 订阅异步声明");
	iconCb();

	const iconEntry = registered.find((item) => item.opts.name === "settings.section.icon" && item.opts.id === "archive-manager");
	assert.ok(iconEntry, "延迟声明 settings.section.icon 后必须注册 ArchiveNavIcon");
	assert.equal(typeof iconEntry.comp, "function");
});

test("settings.section.icon 同批声明（旧宿主）与撤销再声明（重挂载）均能正常注册与复位", async () => {
	const declared = new Set(["settings.section", "settings.section.icon"]);
	const injectCallbacks = new Map();
	const injectCleanups = new Map();
	const registered = [];
	let iconUnregisterCalls = 0;

	const fakeContext = {
		locale: { register: () => {}, bind: () => (k) => k },
		workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) }, on: () => () => {} },
		sessions: { list: { getSnapshot: () => ({ ids: [], byId: {} }) } },
		slots: {
			inject: (slotName, cb) => {
				injectCallbacks.set(slotName, cb);
				if (declared.has(slotName)) {
					const cleanup = cb();
					injectCleanups.set(slotName, cleanup);
					return cleanup;
				}
				return () => {};
			},
			register: (opts, comp) => {
				if (!declared.has(opts.name)) {
					throw new Error(`slot "${opts.name}" is not declared`);
				}
				registered.push({ opts, comp });
				return () => {
					if (opts.name === "settings.section.icon") {
						iconUnregisterCalls += 1;
					}
				};
			},
			entries: () => [],
		},
		effect: (fn) => fn(),
		get: () => undefined,
		on: () => () => {},
	};

	await bundle.apply(fakeContext);

	// 1. 同批声明时两者都应立即注册
	assert.equal(
		registered.filter((item) => item.opts.name === "settings.section" && item.opts.id === "archive-manager").length,
		1,
		"同批声明时 settings.section 必须立即注册",
	);
	assert.equal(
		registered.filter((item) => item.opts.name === "settings.section.icon" && item.opts.id === "archive-manager").length,
		1,
		"同批声明时 settings.section.icon 必须立即注册",
	);

	// 2. 撤销 settings.section.icon 声明：必须卸载已注册图标并复位状态
	const iconCleanup = injectCleanups.get("settings.section.icon");
	assert.equal(typeof iconCleanup, "function");
	iconCleanup();
	assert.equal(iconUnregisterCalls, 1, "撤销 settings.section.icon 时必须调用对应的注销回调");

	// 3. 重新声明 settings.section.icon：必须允许重新挂载
	const iconCb = injectCallbacks.get("settings.section.icon");
	assert.equal(typeof iconCb, "function");
	iconCb();
	assert.equal(
		registered.filter((item) => item.opts.name === "settings.section.icon" && item.opts.id === "archive-manager").length,
		2,
		"撤销后重新声明 settings.section.icon 必须能够再次注册",
	);
});

test("DSH 0.2.3-alpha.4+ 工作区原生提供 archiveAllSessions 时，隐藏插件右键工作区归档项并保留路径操作", async () => {
	assert.equal(typeof t.hasNativeWorkspaceArchive, "function", "hasNativeWorkspaceArchive 必须暴露到 __test");
	assert.equal(t.hasNativeWorkspaceArchive({ archiveAllSessions: async () => [] }), true);
	assert.equal(t.hasNativeWorkspaceArchive({ archiveAllSessions: "not-a-function" }), false);
	assert.equal(t.hasNativeWorkspaceArchive({}), false);
	assert.equal(t.hasNativeWorkspaceArchive(null), false);
	assert.equal(t.hasNativeWorkspaceArchive(undefined), false);

	const registeredMenus = [];
	const fakeContext = {
		workspaces: {
			list: {
				getSnapshot: () => ({
					items: [
						{ workspaceId: "w1", path: "/test/w1", sessionIds: ["s1", "s2"] },
						{ workspaceId: "w2", sessionIds: ["s3"] },
					],
					archivedSessionIds: [],
				}),
			},
			archiveSession: async () => {},
			archiveAllSessions: async () => [],
			unarchiveSession: async () => {},
		},
		sessions: {
			list: {
				getSnapshot: () => ({
					byId: {
						s1: { id: "s1", title: "Task 1" },
						s2: { id: "s2", title: "Task 2" },
						s3: { id: "s3", title: "Task 3" },
					},
				}),
			},
		},
		locale: {
			register: () => () => {},
			bind: () => (key) => key,
		},
		slots: {
			inject: () => () => {},
			register: () => () => {},
			entries: (name) => (name === "contextMenu.content" ? [{ children: {} }] : []),
		},
		effect: (fn) => fn(),
		get: (name) => {
			if (name === "contextMenus") {
				return {
					register: (definition) => {
						registeredMenus.push(definition);
						return () => {};
					},
				};
			}
			return undefined;
		},
	};

	await bundle.apply(fakeContext);

	const wsContribution = registeredMenus.find((m) => m.id === "archive-manager.workspace-actions");
	assert.ok(wsContribution, "工作区原生菜单贡献项必须注册");

	const withPath = wsContribution.resolve({ workspaceId: "w1", path: "/test/w1", displayTitle: "Test WS" });
	assert.deepEqual(
		withPath.map((entry) => entry.id),
		["copy-workspace-path", "open-in-explorer"],
		"宿主原生提供 archiveAllSessions 时不得再输出插件 archive-workspace 菜单项",
	);

	const withoutPath = wsContribution.resolve({ workspaceId: "w2", displayTitle: "No Path WS" });
	assert.deepEqual(withoutPath, [], "无工作区路径且原生接管批量归档时，插件工作区菜单应为空");
});

test("DOM 兜底工作区右键菜单注入：旧宿主保留 [copy, explorer, archive, delete] 顺序，原生提供 archiveAllSessions 时隐藏归档项", async () => {
	const runDomFallbackCase = async ({ withNativeArchive }) => {
		const previous = {
			document: globalThis.document,
			observer: globalThis.MutationObserver,
			raf: globalThis.requestAnimationFrame,
		};
		const listeners = new Map();
		const observers = [];
		const effectCleanups = [];

		const makeNode = (tagName) => {
			const node = {
				nodeType: 1,
				tagName: tagName.toUpperCase(),
				className: "",
				textContent: "",
				innerHTML: "",
				role: "",
				type: "",
				disabled: false,
				style: {},
				dataset: {},
				attributes: new Map(),
				children: [],
				parentElement: null,
				parentNode: null,
				isConnected: true,
				setAttribute(k, v) {
					this.attributes.set(k, String(v));
					if (k === "role") this.role = String(v);
				},
				getAttribute(k) {
					if (k === "role") return this.role || this.attributes.get(k) || null;
					return this.attributes.get(k) ?? null;
				},
				append(...items) {
					for (const child of items) {
						child.parentElement = this;
						child.parentNode = this;
						this.children.push(child);
					}
				},
				appendChild(child) {
					this.append(child);
					return child;
				},
				insertBefore(newNode, refNode) {
					newNode.parentElement = this;
					newNode.parentNode = this;
					const idx = this.children.indexOf(refNode);
					if (idx === -1) this.children.push(newNode);
					else this.children.splice(idx, 0, newNode);
					return newNode;
				},
				remove() {
					const p = this.parentNode;
					if (p && Array.isArray(p.children)) {
						const idx = p.children.indexOf(this);
						if (idx !== -1) p.children.splice(idx, 1);
					}
					this.isConnected = false;
				},
				addEventListener() {},
				matches(sel) {
					if (sel === '[role="menu"]') return this.getAttribute("role") === "menu";
					if (sel === "[data-row-key]") return this.attributes.has("data-row-key");
					return false;
				},
				closest(sel) {
					let cur = this;
					while (cur) {
						if (cur.matches?.(sel)) return cur;
						cur = cur.parentElement;
					}
					return null;
				},
				querySelector(sel) {
					return this.querySelectorAll(sel)[0] ?? null;
				},
				querySelectorAll(sel) {
					const out = [];
					const walk = (root) => {
						for (const child of root.children) {
							if (sel === 'button[role="menuitem"]' && child.tagName === "BUTTON" && child.getAttribute("role") === "menuitem") out.push(child);
							else if (sel === "span" && child.tagName === "SPAN") out.push(child);
							else if (sel === ".title" && child.className.split(/\s+/).includes("title")) out.push(child);
							else if (sel.includes("data-dsham-archive-workspace") && child.dataset?.dshamArchiveWorkspace === "true") out.push(child);
							else if (sel.includes("data-dsham-copy-workspace-path") && child.dataset?.dshamCopyWorkspacePath === "true") out.push(child);
							else if (sel.includes("data-dsham-open-explorer") && child.dataset?.dshamOpenExplorer === "true") out.push(child);
							walk(child);
						}
					};
					walk(this);
					return out;
				},
			};
			return node;
		};

		const body = makeNode("body");
		const wsRow = makeNode("div");
		wsRow.setAttribute("data-row-key", "workspace:w1");
		const wsTitle = makeNode("span");
		wsTitle.className = "title";
		wsTitle.textContent = "WS One";
		wsRow.append(wsTitle);
		body.append(wsRow);

		const menu = makeNode("div");
		menu.setAttribute("role", "menu");
		const makeMenuRow = (label, cls) => {
			const wrap = makeNode("div");
			wrap.className = "menu-wrap";
			const btn = makeNode("button");
			btn.setAttribute("role", "menuitem");
			btn.className = cls;
			btn.textContent = label;
			const icon = makeNode("span");
			icon.className = "menu-icon";
			const text = makeNode("span");
			text.className = "menu-label";
			text.textContent = label;
			btn.append(icon, text);
			wrap.append(btn);
			return wrap;
		};
		menu.append(makeMenuRow("重命名", "menu-item"), makeMenuRow("删除工作区", "menu-item danger"));

		let menuMounted = false;
		globalThis.document = {
			body,
			head: makeNode("head"),
			baseURI: "http://127.0.0.1/",
			getElementById: () => null,
			createElement: (tag) => makeNode(tag),
			addEventListener: (ev, fn) => {
				const arr = listeners.get(ev) ?? [];
				arr.push(fn);
				listeners.set(ev, arr);
			},
			removeEventListener: (ev, fn) => {
				const arr = listeners.get(ev) ?? [];
				listeners.set(ev, arr.filter((f) => f !== fn));
			},
			querySelector: (sel) => {
				if (sel === '[role="menu"]') return menuMounted ? menu : null;
				return null;
			},
			querySelectorAll: (sel) => {
				if (sel === '[role="menu"]') return menuMounted ? [menu] : [];
				if (sel.includes("data-dsham-archive-workspace")) {
					return menuMounted ? menu.querySelectorAll(sel) : [];
				}
				return [];
			},
		};
		globalThis.MutationObserver = class {
			constructor(cb) {
				this.cb = cb;
				this.disconnected = false;
				observers.push(this);
			}
			observe() {}
			disconnect() {
				this.disconnected = true;
			}
		};
		globalThis.requestAnimationFrame = (fn) => {
			fn();
			return 1;
		};

		try {
			const fakeContext = {
				workspaces: {
					list: {
						getSnapshot: () => ({
							items: [{ workspaceId: "w1", path: "/test/w1", sessionIds: ["s1"] }],
							archivedSessionIds: [],
						}),
					},
					archiveSession: async () => {},
					...(withNativeArchive ? { archiveAllSessions: async () => [] } : {}),
				},
				sessions: {
					list: {
						getSnapshot: () => ({
							byId: { s1: { id: "s1", title: "Task 1" } },
						}),
					},
				},
				locale: { register: () => {}, bind: () => (k) => k },
				slots: { inject: () => () => {}, register: () => () => {}, entries: () => [] },
				effect: (fn) => {
					const d = fn();
					if (typeof d === "function") effectCleanups.push(d);
				},
				get: () => undefined,
			};

			await bundle.apply(fakeContext);

			// 模拟用户在侧栏工作区行按下右键，随后宿主渲染出 [role="menu"]
			for (const fn of listeners.get("pointerdown") ?? []) {
				fn({ target: wsTitle });
			}
			menuMounted = true;
			body.append(menu);
			for (const obs of observers) {
				obs.cb([{ type: "childList", addedNodes: [menu] }]);
			}

			const buttons = menu.querySelectorAll('button[role="menuitem"]');
			const order = buttons.map((btn) => {
				if (btn.dataset.dshamCopyWorkspacePath === "true") return "copy";
				if (btn.dataset.dshamOpenExplorer === "true") return "explorer";
				if (btn.dataset.dshamArchiveWorkspace === "true") return "archive";
				if (btn.dataset.dshamHideWorkspace === "true") return "hide";
				return btn.textContent;
			});

			for (const cleanup of effectCleanups) cleanup();
			const remainingInjected = menu.querySelectorAll('[data-dsham-archive-workspace="true"], [data-dsham-hide-workspace="true"], [data-dsham-copy-workspace-path="true"], [data-dsham-open-explorer="true"]').length;
			return { order, remainingInjected, allDisconnected: observers.every((o) => o.disconnected) };
		} finally {
			globalThis.document = previous.document;
			if (previous.observer === undefined) delete globalThis.MutationObserver;
			else globalThis.MutationObserver = previous.observer;
			if (previous.raf === undefined) delete globalThis.requestAnimationFrame;
			else globalThis.requestAnimationFrame = previous.raf;
		}
	};

	const legacy = await runDomFallbackCase({ withNativeArchive: false });
	assert.deepEqual(legacy.order, ["重命名", "copy", "explorer", "archive", "hide", "删除工作区"]);
	assert.equal(legacy.remainingInjected, 0, "卸载后 DOM 注入的工作区菜单项必须全部清理");
	assert.equal(legacy.allDisconnected, true);

	const native = await runDomFallbackCase({ withNativeArchive: true });
	assert.deepEqual(native.order, ["重命名", "copy", "explorer", "hide", "删除工作区"], "原生存在 archiveAllSessions 时 DOM 兜底路径不得注入 archive-workspace");
	assert.equal(native.remainingInjected, 0);
	assert.equal(native.allDisconnected, true);
});

test("deleteSession 与 deleteArchivedSessions 仅在删掉当前正在查看的会话（含已归档/子代理祖先）时复位主视图", async () => {
	const setupDeleteHarness = async (options = {}) => {
		let sectionInject;
		const uiCalls = [];
		const layoutCalls = [];
		let refreshCalls = 0;
		let byId = structuredClone(options.byId ?? {});
		let archivedSessionIds = [...(options.archivedSessionIds ?? [])];
		let retainMainView = new Set(options.retainMainView ?? []);
		const uiWorkspace = options.noClearMain
			? {
				startSession: (...args) => { uiCalls.push({ method: "startSession", args }); },
			}
			: {
				clearMain: (...args) => {
					uiCalls.push({ method: "clearMain", args });
					if (options.clearMainThrows) throw new Error("clearMain boom");
				},
				startSession: (...args) => { uiCalls.push({ method: "startSession", args }); },
			};
		const layout = {
			selectPanel: (...args) => { layoutCalls.push({ method: "selectPanel", args }); },
		};
		const fakeRegistry = {
			deleteManagedSession: async (sessionId) => {
				if (options.failSingle) return { ok: false, error: { message: "delete failed" } };
				if (options.onSingleRpc) options.onSingleRpc({ sessionId, byId, archivedSessionIds, retainMainView });
				else {
					delete byId[sessionId];
					archivedSessionIds = archivedSessionIds.filter((id) => id !== sessionId);
				}
				return { ok: true, value: { deleted: true, sessionId } };
			},
			deleteArchivedSessions: async (target) => {
				const result = options.batchResult ?? {
					requestedSessionIds: target.scope === "sessions" ? target.sessionIds : [...archivedSessionIds],
					deletedSessionIds: target.scope === "sessions" ? target.sessionIds : [...archivedSessionIds],
					skippedSessionIds: [],
					failures: [],
				};
				if (options.onBatchRpc) options.onBatchRpc({ target, result, byId, archivedSessionIds, retainMainView });
				else {
					for (const id of [...result.deletedSessionIds, ...result.skippedSessionIds]) {
						delete byId[id];
						archivedSessionIds = archivedSessionIds.filter((value) => value !== id);
					}
				}
				return { ok: true, value: result };
			},
			cleanOrphanSubagents: async (target) => {
				const result = options.orphanResult ?? {
					cleanedSessionIds: [],
					skippedSessionIds: [],
					failures: [],
				};
				if (options.onOrphanRpc) options.onOrphanRpc({ target, result, byId, archivedSessionIds, retainMainView });
				else {
					for (const id of result.cleanedSessionIds) {
						delete byId[id];
						archivedSessionIds = archivedSessionIds.filter((value) => value !== id);
					}
				}
				return { ok: true, value: result };
			},
			cleanDeletedWorkspaces: async (target) => {
				const result = options.deletedWorkspaceResult ?? {
					cleanedCwds: [],
					skippedCwds: [],
					cleanedSessionIds: [],
					failures: [],
				};
				if (options.onDeletedWorkspaceRpc) options.onDeletedWorkspaceRpc({ target, result, byId, archivedSessionIds, retainMainView });
				else {
					for (const id of result.cleanedSessionIds) {
						delete byId[id];
						archivedSessionIds = archivedSessionIds.filter((value) => value !== id);
					}
				}
				return { ok: true, value: result };
			},
		};
		const fakeContext = {
			workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds }), subscribe: () => () => {} } },
			sessions: {
				list: { getSnapshot: () => ({ byId, state: "idle", error: null }), subscribe: () => () => {} },
				retainInfo: (id) => ({ retainedBy: { mainView: retainMainView.has(id) ? 1 : 0 } }),
				refresh: async () => { refreshCalls += 1; return { ok: true }; },
			},
			locale: { register: () => {}, bind: () => (k) => k },
			slots: {
				inject: (_, eff) => { eff?.(); return () => {}; },
				register: (spec) => {
					if (spec.name === "settings.section" && spec.id === "archive-manager") sectionInject = spec.inject;
					return () => {};
				},
				entries: () => [],
			},
			effect: (fn) => fn(),
			get: (name) => {
				if (name === "remote.workspaceRegistry") return fakeRegistry;
				if (name === "uiWorkspace") return uiWorkspace;
				if (name === "layout") return layout;
				return undefined;
			},
		};
		await bundle.apply(fakeContext);
		return {
			props: sectionInject(),
			uiCalls,
			layoutCalls,
			getRefreshCalls: () => refreshCalls,
		};
	};

	// 1. 删除当前打开的未归档会话（RPC 后 byId 已被 api-session/removed 删除，但 retainInfo.mainView 仍为 1）
	{
		const h = await setupDeleteHarness({
			byId: { s1: { id: "s1", retainedBy: { mainView: 1 } }, s2: { id: "s2", retainedBy: { mainView: 0 } } },
			retainMainView: ["s1"],
		});
		await h.props.deleteSession("s1");
		assert.deepEqual(h.uiCalls, [{ method: "clearMain", args: [] }]);
		assert.deepEqual(h.layoutCalls, []);
	}

	// 2. 删除非当前会话或删除失败，不得清空当前主视图
	{
		const h = await setupDeleteHarness({
			byId: { s1: { id: "s1", retainedBy: { mainView: 1 } }, s2: { id: "s2", retainedBy: { mainView: 0 } } },
			retainMainView: ["s1"],
		});
		await h.props.deleteSession("s2");
		assert.deepEqual(h.uiCalls, []);
	}
	{
		const h = await setupDeleteHarness({
			byId: { s1: { id: "s1", retainedBy: { mainView: 1 } } },
			retainMainView: ["s1"],
			failSingle: true,
		});
		await assert.rejects(() => h.props.deleteSession("s1"), /delete failed/);
		assert.deepEqual(h.uiCalls, []);
	}

	// 3. 删除正在查看的已归档会话（可能不在 list.byId 中，仅凭 retainInfo 识别），单条与批量均须清主视图
	{
		const h = await setupDeleteHarness({
			byId: {},
			archivedSessionIds: ["sArch"],
			retainMainView: ["sArch"],
		});
		await h.props.deleteSession("sArch");
		assert.deepEqual(h.uiCalls, [{ method: "clearMain", args: [] }]);
	}
	{
		const h = await setupDeleteHarness({
			byId: {},
			archivedSessionIds: ["sArch", "sOther"],
			retainMainView: ["sArch"],
			batchResult: {
				requestedSessionIds: ["sArch"],
				deletedSessionIds: [],
				skippedSessionIds: ["sArch"],
				failures: [],
			},
		});
		await h.props.deleteArchivedSessions({ scope: "all" });
		assert.deepEqual(h.uiCalls, [{ method: "clearMain", args: [] }]);
	}
	{
		const h = await setupDeleteHarness({
			byId: {},
			archivedSessionIds: ["sArch", "sOther"],
			retainMainView: ["sArch"],
		});
		await h.props.deleteArchivedSessions({ scope: "sessions", sessionIds: ["sOther"] });
		assert.deepEqual(h.uiCalls, []);
	}

	// 4. 级联删除父会话时若当前正停在 subagent 后代，清主视图；若停在用户 fork 则不清
	{
		const h = await setupDeleteHarness({
			byId: {
				p1: { id: "p1", retainedBy: { mainView: 0 } },
				c1: { id: "c1", origin: "subagent", parentId: "p1", retainedBy: { mainView: 0 } },
				c2: { id: "c2", origin: "subagent", parentId: "c1", retainedBy: { mainView: 1 } },
			},
			retainMainView: ["c2"],
		});
		await h.props.deleteSession("p1");
		assert.deepEqual(h.uiCalls, [{ method: "clearMain", args: [] }]);
	}
	{
		const h = await setupDeleteHarness({
			byId: {
				p1: { id: "p1", retainedBy: { mainView: 0 } },
				f1: { id: "f1", origin: "user", parentId: "p1", retainedBy: { mainView: 1 } },
			},
			retainMainView: ["f1"],
		});
		await h.props.deleteSession("p1");
		assert.deepEqual(h.uiCalls, []);
	}

	// 5. RPC 途中用户切到了别的会话，不得误清空新会话
	{
		const h = await setupDeleteHarness({
			byId: { s1: { id: "s1", retainedBy: { mainView: 1 } }, s2: { id: "s2", retainedBy: { mainView: 0 } } },
			retainMainView: ["s1"],
			onSingleRpc: ({ sessionId, byId, retainMainView }) => {
				delete byId[sessionId];
				retainMainView.delete("s1");
				retainMainView.add("s2");
				byId.s2.retainedBy.mainView = 1;
			},
		});
		await h.props.deleteSession("s1");
		assert.deepEqual(h.uiCalls, []);
	}

	// 6. 无 clearMain 的兜底路径：调用公开无参 startSession()，绝不误用 layout.selectPanel(null)
	{
		const h = await setupDeleteHarness({
			byId: { s1: { id: "s1", retainedBy: { mainView: 1 } } },
			retainMainView: ["s1"],
			noClearMain: true,
		});
		await h.props.deleteSession("s1");
		assert.deepEqual(h.uiCalls, [{ method: "startSession", args: [] }]);
		assert.deepEqual(h.layoutCalls, []);
	}

	// 7. clearMain 抛错不得把已删除成功误报为失败，也不得跳过 refreshSessionList
	{
		const h = await setupDeleteHarness({
			byId: { s1: { id: "s1", retainedBy: { mainView: 1 } } },
			retainMainView: ["s1"],
			clearMainThrows: true,
		});
		await h.props.deleteSession("s1");
		assert.deepEqual(h.uiCalls, [
			{ method: "clearMain", args: [] },
			{ method: "startSession", args: [] },
		]);
		assert.equal(h.getRefreshCalls(), 1);
	}

	// 8. cleanOrphanSubagents 仅在 cleanedSessionIds 命中当前会话时复位主视图，skippedSessionIds 绝不误清
	{
		const h = await setupDeleteHarness({
			byId: { orphan1: { id: "orphan1", origin: "subagent", parentId: "missing", retainedBy: { mainView: 1 } } },
			retainMainView: ["orphan1"],
			orphanResult: { cleanedSessionIds: ["orphan1"], skippedSessionIds: [], failures: [] },
		});
		await h.props.cleanOrphanSubagents({});
		assert.deepEqual(h.uiCalls, [{ method: "clearMain", args: [] }]);
	}
	{
		const h = await setupDeleteHarness({
			byId: { activeSub: { id: "activeSub", origin: "subagent", parentId: "aliveParent", retainedBy: { mainView: 1 } } },
			retainMainView: ["activeSub"],
			orphanResult: { cleanedSessionIds: [], skippedSessionIds: ["activeSub"], failures: [] },
		});
		await h.props.cleanOrphanSubagents({ sessionIds: ["activeSub"] });
		assert.deepEqual(h.uiCalls, []);
	}

	// 9. 批删归档会话期间切到不在 byId 中的另一已归档会话，不得误清新会话
	{
		const h = await setupDeleteHarness({
			byId: {},
			archivedSessionIds: ["sArch1", "sArch2"],
			retainMainView: ["sArch1"],
			batchResult: {
				requestedSessionIds: ["sArch1"],
				deletedSessionIds: ["sArch1"],
				skippedSessionIds: [],
				failures: [],
			},
			onBatchRpc: ({ retainMainView }) => {
				retainMainView.delete("sArch1");
				retainMainView.add("sArch2");
			},
		});
		await h.props.deleteArchivedSessions({ scope: "sessions", sessionIds: ["sArch1"] });
		assert.deepEqual(h.uiCalls, []);
	}

	// 10. P3-a: 删除 byId 中的当前未归档会话 s1 期间切到不在 byId 中的已归档会话 sArch，不得误清
	{
		const h = await setupDeleteHarness({
			byId: { s1: { id: "s1", retainedBy: { mainView: 1 } } },
			archivedSessionIds: ["sArch"],
			retainMainView: ["s1"],
			onSingleRpc: ({ sessionId, byId, retainMainView }) => {
				delete byId[sessionId];
				retainMainView.delete("s1");
				retainMainView.add("sArch");
			},
		});
		await h.props.deleteSession("s1");
		assert.deepEqual(h.uiCalls, []);
	}

	// 11. cleanDeletedWorkspaces 仅在 cleanedSessionIds 命中当前会话（含未投影归档会话）时复位主视图，空清理/被拦截时不误清
	{
		const h = await setupDeleteHarness({
			byId: { sDetached: { id: "sDetached", retainedBy: { mainView: 1 } } },
			retainMainView: ["sDetached"],
			deletedWorkspaceResult: {
				cleanedCwds: ["D:\\deleted-proj"],
				skippedCwds: [],
				cleanedSessionIds: ["sDetached"],
				failures: [],
			},
		});
		await h.props.cleanDeletedWorkspaces({ cwds: ["D:\\deleted-proj"] });
		assert.deepEqual(h.uiCalls, [{ method: "clearMain", args: [] }]);
	}
	{
		const h = await setupDeleteHarness({
			byId: {},
			archivedSessionIds: ["sDetachedArch"],
			retainMainView: ["sDetachedArch"],
			deletedWorkspaceResult: {
				cleanedCwds: ["D:\\deleted-proj"],
				skippedCwds: [],
				cleanedSessionIds: ["sDetachedArch"],
				failures: [],
			},
		});
		await h.props.cleanDeletedWorkspaces({ cwds: ["D:\\deleted-proj"] });
		assert.deepEqual(h.uiCalls, [{ method: "clearMain", args: [] }]);
	}
	{
		const h = await setupDeleteHarness({
			byId: { sBlocked: { id: "sBlocked", retainedBy: { mainView: 1 } } },
			retainMainView: ["sBlocked"],
			deletedWorkspaceResult: {
				cleanedCwds: [],
				skippedCwds: [],
				cleanedSessionIds: [],
				failures: [{ cwd: "D:\\deleted-busy", message: "active", code: "ACTIVE_SESSION", activeCount: 1 }],
			},
		});
		await h.props.cleanDeletedWorkspaces({ cwds: ["D:\\deleted-busy"] });
		assert.deepEqual(h.uiCalls, []);
	}

	// 12. cleanDeletedWorkspaces 清理期间用户切到另一会话，不得误清新会话
	{
		const h = await setupDeleteHarness({
			byId: {},
			archivedSessionIds: ["sOldArch", "sNewArch"],
			retainMainView: ["sOldArch"],
			deletedWorkspaceResult: {
				cleanedCwds: ["D:\\deleted-proj"],
				skippedCwds: [],
				cleanedSessionIds: ["sOldArch"],
				failures: [],
			},
			onDeletedWorkspaceRpc: ({ retainMainView }) => {
				retainMainView.delete("sOldArch");
				retainMainView.add("sNewArch");
			},
		});
		await h.props.cleanDeletedWorkspaces({ cwds: ["D:\\deleted-proj"] });
		assert.deepEqual(h.uiCalls, []);
	}
});

test("archive-manager.workspace-archive: 归档空闲工作区立即生效并清空当前视图，切换未归档会话时自动恢复", async () => {
	const registeredMenus = [];
	const registeredSlots = [];
	const sessionSubscribers = new Set();
	const workspaceSubscribers = new Set();
	const archivedWorkspacesList = [];
	const rpcCalls = [];
	const uiCalls = [];
	let sessionSnapshot = {
		ids: ["s1", "s2"],
		byId: {
			s1: { id: "s1", title: "S1", running: false, retainedBy: { mainView: 1 } },
			s2: { id: "s2", title: "S2", running: false },
		},
		phase: "ready",
	};
	let workspaceSnapshot = {
		items: [
			{ workspaceId: "w1", title: "Proj 1", path: "/tmp/proj1", sessionIds: ["s1", "s2"] },
		],
		archivedSessionIds: ["s2"],
		phase: "ready",
	};
	const fakeRegistry = {
		archivedWorkspaces: async () => ({ ok: true, value: { archivedWorkspaces: [...archivedWorkspacesList] } }),
		archiveWorkspace: async ({ workspaceId }) => {
			rpcCalls.push({ method: "archiveWorkspace", workspaceId });
			const next = { workspaceId, archivedAt: 1700000000000 };
			if (!archivedWorkspacesList.some((item) => item.workspaceId === workspaceId)) archivedWorkspacesList.push(next);
			return { ok: true, value: { archivedWorkspaces: [...archivedWorkspacesList] } };
		},
		unarchiveWorkspace: async ({ workspaceId }) => {
			rpcCalls.push({ method: "unarchiveWorkspace", workspaceId });
			const idx = archivedWorkspacesList.findIndex((item) => item.workspaceId === workspaceId);
			if (idx >= 0) archivedWorkspacesList.splice(idx, 1);
			return { ok: true, value: { archivedWorkspaces: [...archivedWorkspacesList] } };
		},
	};
	const cleanups = [];
	const fakeContext = {
		workspaces: {
			create: async () => ({ ok: true, value: { workspace: { workspaceId: "w1", path: "/tmp/proj1" } } }),
			list: {
				getSnapshot: () => workspaceSnapshot,
				subscribe: (fn) => { workspaceSubscribers.add(fn); return () => workspaceSubscribers.delete(fn); },
			},
			archiveSession: async () => {},
			unarchiveSession: async () => {},
		},
		sessions: {
			list: {
				getSnapshot: () => sessionSnapshot,
				subscribe: (fn) => { sessionSubscribers.add(fn); return () => sessionSubscribers.delete(fn); },
			},
		},
		locale: { register: () => () => {}, bind: () => (k) => k },
		slots: {
			inject: (_t, eff) => { eff?.(); return () => {}; },
			register: (spec, comp) => { registeredSlots.push({ spec, comp }); return () => {}; },
			entries: (name) => name === "contextMenu.content" ? [{ children: {} }] : [],
		},
		effect: (fn) => {
			const d = fn();
			if (typeof d === "function") cleanups.push(d);
		},
		get: (name) => {
			if (name === "remote.workspaceRegistry") return fakeRegistry;
			if (name === "uiWorkspace") return { clearMain: () => { uiCalls.push("clearMain"); } };
			if (name === "contextMenus") return { register: (def) => { registeredMenus.push(def); return () => {}; } };
			return undefined;
		},
	};
	await bundle.apply(fakeContext);
	await new Promise((r) => setTimeout(r, 10));

	const hideMenu = registeredMenus.find((m) => m.id === "archive-manager.workspace-archive");
	assert.ok(hideMenu, "应注册独立归档工作区菜单项");
	assert.equal(hideMenu.target, "workspace");
	assert.equal(hideMenu.order, 260);
	const items = hideMenu.resolve({ workspaceId: "w1", path: "/tmp/proj1", displayTitle: "Proj 1" });
	assert.equal(items.length, 1);
	assert.equal(items[0].disabled, false);

	// 1) 无运行中任务时点击直接归档，且当前查看 s1 属于 w1，触发 clearMain
	await items[0].run();
	assert.deepEqual(rpcCalls, [{ method: "archiveWorkspace", workspaceId: "w1" }]);
	assert.deepEqual(uiCalls, ["clearMain"]);

	// 2) 切换到已归档会话 s2 不应自动取消工作区归档
	sessionSnapshot = {
		...sessionSnapshot,
		byId: {
			s1: { id: "s1", title: "S1", running: false },
			s2: { id: "s2", title: "S2", running: false, retainedBy: { mainView: 1 } },
		},
	};
	for (const fn of sessionSubscribers) fn();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(rpcCalls.length, 1);

	// 3) 切换到未归档会话 s1 时自动恢复工作区
	sessionSnapshot = {
		...sessionSnapshot,
		byId: {
			s1: { id: "s1", title: "S1", running: false, retainedBy: { mainView: 1 } },
			s2: { id: "s2", title: "S2", running: false },
		},
	};
	for (const fn of sessionSubscribers) fn();
	await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(rpcCalls, [
			{ method: "archiveWorkspace", workspaceId: "w1" },
			{ method: "unarchiveWorkspace", workspaceId: "w1" },
		]);

		// 4) workspaces.create 返回已归档工作区（无论直出或 value.workspace 包装）均自动解除归档，并在卸载后还原 create
		await items[0].run();
		assert.equal(rpcCalls.length, 3);
		const createRes = await fakeContext.workspaces.create({ path: "/tmp/proj1" });
		assert.equal(createRes.value.workspace.workspaceId, "w1");
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(rpcCalls[3], { method: "unarchiveWorkspace", workspaceId: "w1" });

		for (const c of cleanups) c();
		assert.equal(typeof fakeContext.workspaces.create, "function");
	});

	test("archive-manager.workspace-archive: 含运行中任务时走确认提示而非直接归档，卸载还原 workspaces.create", async () => {
		const registeredMenus = [];
		const rpcCalls = [];
		const archivedWorkspacesList = [];
		const sessionSnapshot = {
			ids: ["s1"],
			byId: { s1: { id: "s1", title: "S1", running: true, retainedBy: { mainView: 1 } } },
			phase: "ready",
		};
		const workspaceSnapshot = {
			items: [{ workspaceId: "w1", title: "Proj 1", path: "/tmp/proj1", sessionIds: ["s1"] }],
			archivedSessionIds: [],
			phase: "ready",
		};
		const origCreate = async () => ({ workspaceId: "w1", path: "/tmp/proj1" });
		const cleanups = [];
		const fakeContext = {
			workspaces: {
				create: origCreate,
				list: { getSnapshot: () => workspaceSnapshot, subscribe: () => () => {} },
				archiveSession: async () => {},
				unarchiveSession: async () => {},
			},
			sessions: { list: { getSnapshot: () => sessionSnapshot, subscribe: () => () => {} } },
			locale: { register: () => () => {}, bind: () => (k) => k },
			slots: { inject: (_t, eff) => { eff?.(); return () => {}; }, register: () => () => {}, entries: () => [{ children: {} }] },
			effect: (fn) => { const d = fn(); if (typeof d === "function") cleanups.push(d); },
			get: (name) => {
				if (name === "remote.workspaceRegistry") {
					return {
						archivedWorkspaces: async () => ({ ok: true, value: { archivedWorkspaces: [...archivedWorkspacesList] } }),
						archiveWorkspace: async ({ workspaceId }) => {
							rpcCalls.push({ method: "archiveWorkspace", workspaceId });
							return { ok: true, value: { archivedWorkspaces: [{ workspaceId, archivedAt: 1700000000000 }] } };
						},
						unarchiveWorkspace: async ({ workspaceId }) => {
							rpcCalls.push({ method: "unarchiveWorkspace", workspaceId });
							return { ok: true, value: { archivedWorkspaces: [] } };
						},
					};
				}
				if (name === "contextMenus") return { register: (def) => { registeredMenus.push(def); return () => {}; } };
				return undefined;
			},
		};
		await bundle.apply(fakeContext);
		await new Promise((r) => setTimeout(r, 10));
		assert.notEqual(fakeContext.workspaces.create, origCreate);

		const hideMenu = registeredMenus.find((m) => m.id === "archive-manager.workspace-archive");
		const items = hideMenu.resolve({ workspaceId: "w1", path: "/tmp/proj1", displayTitle: "Proj 1" });
		// 有运行中任务时点击只弹出确认框，不直接发 archiveWorkspace RPC
		await items[0].run();
		assert.deepEqual(rpcCalls, []);

		for (const c of cleanups) c();
		assert.equal(fakeContext.workspaces.create, origCreate, "停用清理必须还原原始 workspaces.create");
	});

	test("archive-manager.workspace-archive: 真实宿主口径下检测待交互/运行中子代理，且清空主视图后重开同会话仍自动解除归档", async () => {
		const registeredMenus = [];
		const rpcCalls = [];
		const archivedWorkspacesList = [];
		let currentSessionSnap = {
			ids: ["s1", "sub1"],
			byId: {
				s1: { id: "s1", title: "S1", running: false, retainedBy: { mainView: 1 } },
				sub1: { id: "sub1", parentId: "s1", origin: "subagent", running: false },
			},
			projectionsBySession: {
				s1: { values: { subagentCatalog: [{ id: "sub1", mode: "local" }] } },
			},
			phase: "ready",
		};
		const sessionListeners = new Set();
		const workspaceSnapshot = {
			items: [{ workspaceId: "w1", title: "Proj 1", path: "/tmp/proj1", sessionIds: ["s1"] }],
			archivedSessionIds: [],
			phase: "ready",
		};
		const pendingMap = new Map([["s1", { kind: "approval" }]]);
		const statusMap = new Map([["sub1", { running: true }]]);
		const cleanups = [];
		let clearMainCalls = 0;
		const fakeContext = {
			workspaces: {
				list: { getSnapshot: () => workspaceSnapshot, subscribe: () => () => {} },
				archiveSession: async () => {},
				unarchiveSession: async () => {},
			},
			sessions: {
				list: {
					getSnapshot: () => currentSessionSnap,
					subscribe: (fn) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn); },
				},
			},
			locale: { register: () => () => {}, bind: () => (k) => k },
			slots: { inject: (_t, eff) => { eff?.(); return () => {}; }, register: () => () => {}, entries: () => [{ children: {} }] },
			effect: (fn) => { const d = fn(); if (typeof d === "function") cleanups.push(d); },
			get: (name) => {
				if (name === "remote.workspaceRegistry") {
					return {
						archivedWorkspaces: async () => ({ ok: true, value: { archivedWorkspaces: [...archivedWorkspacesList] } }),
						archiveWorkspace: async ({ workspaceId }) => {
							rpcCalls.push({ method: "archiveWorkspace", workspaceId });
							archivedWorkspacesList.push({ workspaceId, archivedAt: 1700000000000 });
							return { ok: true, value: { archivedWorkspaces: [...archivedWorkspacesList] } };
						},
						unarchiveWorkspace: async ({ workspaceId }) => {
							rpcCalls.push({ method: "unarchiveWorkspace", workspaceId });
							archivedWorkspacesList.length = 0;
							return { ok: true, value: { archivedWorkspaces: [] } };
						},
					};
				}
				if (name === "uiSession") {
					return {
						pendingInteractions: { getSnapshot: () => pendingMap, subscribe: () => () => {} },
						sessionStatus: { getSnapshot: () => statusMap, subscribe: () => () => {} },
					};
				}
				if (name === "uiWorkspace") {
					return {
						clearMain: () => {
							clearMainCalls += 1;
							currentSessionSnap = {
								...currentSessionSnap,
								byId: {
									...currentSessionSnap.byId,
									s1: { ...currentSessionSnap.byId.s1, retainedBy: { mainView: 0 } },
								},
							};
							for (const fn of sessionListeners) fn();
						},
					};
				}
				if (name === "contextMenus") return { register: (def) => { registeredMenus.push(def); return () => {}; } };
				return undefined;
			},
		};
		await bundle.apply(fakeContext);
		await new Promise((r) => setTimeout(r, 10));

		// 1) s1.running === false，但 pendingInteractions 与 sub1.running === true -> 必须拦截走确认，不可直接 archiveWorkspace
		const hideMenu = registeredMenus.find((m) => m.id === "archive-manager.workspace-archive");
		const items = hideMenu.resolve({ workspaceId: "w1", path: "/tmp/proj1", displayTitle: "Proj 1" });
		await items[0].run();
		assert.deepEqual(rpcCalls, [], "含待交互或运行中子代理时必须拦截走确认弹窗");

		// 2) 空闲后归档并清空主视图，随后重新打开同一会话 s1 -> 必须自动触发 unarchiveWorkspace
		pendingMap.clear();
		statusMap.clear();
		await items[0].run();
		assert.equal(rpcCalls.length, 1);
		assert.equal(rpcCalls[0].method, "archiveWorkspace");
		assert.equal(clearMainCalls, 1);

		// 模拟用户再次打开同一个未归档会话 s1
		currentSessionSnap = {
			...currentSessionSnap,
			byId: {
				...currentSessionSnap.byId,
				s1: { ...currentSessionSnap.byId.s1, retainedBy: { mainView: 1 } },
			},
		};
		for (const fn of sessionListeners) fn();
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(rpcCalls.map((c) => c.method), ["archiveWorkspace", "unarchiveWorkspace"]);

		for (const c of cleanups) c();
	});

	test("archive-manager.workspace-archive: 真实 Cordis Context 下未 inject uiSession.sessionStatus 时通过 ctx.get 安全读取并响应运行状态", async () => {
		const { Context, Service } = statics["@deepseek-ai/cordis"];
		const root = new Context();
		const registeredMenus = [];
		const rpcCalls = [];
		const pendingMap = new Map();
		const statusMap = new Map([["s1", { running: true }]]);
		const sessionSnapshot = {
			ids: ["s1"],
			byId: { s1: { id: "s1", title: "S1", running: false, retainedBy: { mainView: 1 } } },
			phase: "ready",
		};
		const workspaceSnapshot = {
			items: [{ workspaceId: "w1", title: "Proj 1", path: "/tmp/proj1", sessionIds: ["s1"] }],
			archivedSessionIds: [],
			phase: "ready",
		};
		root.provide("slots", { inject: () => () => {}, register: () => () => {}, entries: () => [{ children: {} }] });
		root.provide("sessions", {
			list: { getSnapshot: () => sessionSnapshot, subscribe: () => () => {} },
			search: async () => ({ ok: true, value: { results: [], hasMore: false } }),
		});
		root.provide("workspaces", {
			create: async () => ({ workspaceId: "w1", path: "/tmp/proj1" }),
			list: { getSnapshot: () => workspaceSnapshot, subscribe: () => () => {} },
			archiveSession: async () => {},
			unarchiveSession: async () => {},
		});
		root.provide("locale", { register: () => () => {}, bind: () => (k) => k });
		root.provide("remote", { $mount: async () => () => {} });
		root.provide("typert", {});
		root.provide("uiWorkspace", { clearMain: () => {} });
		root.provide("contextMenus", { register: (def) => { registeredMenus.push(def); return () => {}; } });
		root.provide("remote.workspaceRegistry", {
			favoriteSessions: async () => ({ ok: true, value: { favoriteSessionIds: [] } }),
			archivedWorkspaces: async () => ({ ok: true, value: { archivedWorkspaces: [] } }),
			archiveWorkspace: async ({ workspaceId }) => {
				rpcCalls.push({ method: "archiveWorkspace", workspaceId });
				return { ok: true, value: { archivedWorkspaces: [{ workspaceId, archivedAt: 1700000000000 }] } };
			},
			unarchiveWorkspace: async () => ({ ok: true, value: { archivedWorkspaces: [] } }),
		});
		class FakeUiSession extends Service {
			constructor(ctx) {
				super(ctx, "uiSession");
				this.pendingInteractions = { getSnapshot: () => pendingMap, subscribe: () => () => {} };
			}
		}
		class FakeUiSessionStatus extends Service {
			constructor(ctx) {
				super(ctx, "uiSession.sessionStatus");
			}
			getSnapshot() { return statusMap; }
		}
		const uiSessionFork = root.plugin(FakeUiSession);
		const uiStatusFork = root.plugin(FakeUiSessionStatus);
		await uiSessionFork.ready;
		await uiStatusFork.ready;
		const pluginFork = root.plugin(bundle);
		await pluginFork.ready;
		await new Promise((r) => setTimeout(r, 30));

		try {
			const hideMenu = registeredMenus.find((m) => m.id === "archive-manager.workspace-archive");
			assert.ok(hideMenu, "真实 Cordis Context 下应挂载 workspace-archive 菜单");
			const items = hideMenu.resolve({ workspaceId: "w1", path: "/tmp/proj1", displayTitle: "Proj 1" });

			// 1) 未声明 inject uiSession.sessionStatus 时，点击不得因 Cordis proxy 抛 inject 错，且能准确读到 statusMap 中的 running=true
			await items[0].run();
			assert.deepEqual(rpcCalls, [], "statusMap 存在 running=true 时必须拦截走确认弹窗");

			// 2) 清空运行状态后应顺利发出 archiveWorkspace RPC
			statusMap.clear();
			await items[0].run();
			assert.deepEqual(rpcCalls, [{ method: "archiveWorkspace", workspaceId: "w1" }]);
		} finally {
			await pluginFork.dispose();
			await uiStatusFork.dispose();
			await uiSessionFork.dispose();
		}
	});

	test("applyWorkspaceHiding: DOM 属性隐藏工作区/溢出/会话行，tree 嵌套仅当子树全归档才隐藏外层 section，卸载清理样式与属性", async () => {
		const previous = {
			document: globalThis.document,
			observer: globalThis.MutationObserver,
			raf: globalThis.requestAnimationFrame,
			cancelRaf: globalThis.cancelAnimationFrame,
		};
		const makeEl = (tag, attrs = {}, className = "") => {
			const attrMap = new Map(Object.entries(attrs));
			const dataset = new Proxy({}, {
				get: (_t, prop) => {
					const attr = "data-" + String(prop).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
					return attrMap.get(attr);
				},
				set: (_t, prop, value) => {
					const attr = "data-" + String(prop).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase());
					attrMap.set(attr, String(value));
					return true;
				},
			});
			const el = {
				tagName: tag.toUpperCase(),
				className,
				dataset,
				style: {},
				children: [],
				parentElement: null,
				textContent: "",
				setAttribute: (k, v) => attrMap.set(String(k), String(v)),
				getAttribute: (k) => attrMap.get(String(k)) ?? null,
				hasAttribute: (k) => attrMap.has(String(k)),
				removeAttribute: (k) => { attrMap.delete(String(k)); },
				append: (...nodes) => {
					for (const n of nodes) {
						if (n && typeof n === "object") {
							n.parentElement = el;
							el.children.push(n);
						}
					}
				},
				appendChild: (n) => { el.append(n); return n; },
				remove: () => {
					if (el.parentElement) {
						el.parentElement.children = el.parentElement.children.filter((c) => c !== el);
						el.parentElement = null;
					}
				},
				closest: (sel) => {
					let cur = el;
					while (cur) {
						if (sel.includes("groupSection") && String(cur.className).includes("groupSection")) return cur;
						cur = cur.parentElement;
					}
					return null;
				},
				querySelectorAll: (sel) => {
					const out = [];
					const walk = (node) => {
						for (const ch of node.children ?? []) {
							const rk = ch.getAttribute?.("data-row-key");
							if (sel === "[data-row-key]" && rk != null) out.push(ch);
							else if (sel === '[data-row-key^="workspace:"]' && rk?.startsWith("workspace:")) out.push(ch);
							else if (sel === "[data-dsham-workspace-hidden]" && ch.hasAttribute?.("data-dsham-workspace-hidden")) out.push(ch);
							walk(ch);
						}
					};
					walk(el);
					return out;
				},
			};
			return el;
		};

		const head = makeEl("head");
		const body = makeEl("body");
		const treeSection = makeEl("section", {}, "Rows_groupSection_1");
		const wsParentRow = makeEl("div", { "data-row-key": "workspace:w-parent" });
		const sParentRow = makeEl("div", { "data-row-key": "session:s-parent" });
		const ovParentRow = makeEl("div", { "data-row-key": "overflow:w-parent" });
		const wsChildRow = makeEl("div", { "data-row-key": "workspace:w-child" });
		const sChildRow = makeEl("div", { "data-row-key": "session:s-child" });
		treeSection.append(wsParentRow, sParentRow, ovParentRow, wsChildRow, sChildRow);
		const flatSection = makeEl("section", {}, "Rows_groupSection_2");
		const wsFlatRow = makeEl("div", { "data-row-key": "workspace:w-flat" });
		const sFlatRow = makeEl("div", { "data-row-key": "session:s-flat" });
		flatSection.append(wsFlatRow, sFlatRow);
		body.append(treeSection, flatSection);

		const styleNodes = [];
		globalThis.document = {
			head,
			body,
			baseURI: "http://127.0.0.1/",
			getElementById: () => null,
			addEventListener: () => {},
			removeEventListener: () => {},
			createElement: (tag) => {
				const node = makeEl(tag);
				if (tag === "style") styleNodes.push(node);
				return node;
			},
			querySelector: (sel) => {
				if (sel.includes("WorkspaceHidden.css")) {
					return head.children.find((c) => c.getAttribute("data-plugin-css") === "dsh-archive-manager/WorkspaceHidden.css") ?? null;
				}
				return null;
			},
			querySelectorAll: (sel) => body.querySelectorAll(sel),
		};
		globalThis.MutationObserver = class {
			observe() {}
			disconnect() {}
		};
		globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
		globalThis.cancelAnimationFrame = () => {};

		const archivedWorkspacesList = [
			{ workspaceId: "w-parent", archivedAt: 100 },
			{ workspaceId: "w-flat", archivedAt: 200 },
		];
		const registeredMenus = [];
		const cleanups = [];
		try {
			const fakeContext = {
				workspaces: {
					list: {
						getSnapshot: () => ({
							items: [
								{ workspaceId: "w-parent", title: "Parent", path: "/tmp/p", sessionIds: ["s-parent"] },
								{ workspaceId: "w-child", title: "Child", path: "/tmp/p/sub", sessionIds: ["s-child"] },
								{ workspaceId: "w-flat", title: "Flat", path: "/tmp/f", sessionIds: ["s-flat"] },
							],
							archivedSessionIds: [],
							phase: "ready",
						}),
						subscribe: () => () => {},
					},
					archiveSession: async () => {},
					unarchiveSession: async () => {},
				},
				sessions: {
					list: {
						getSnapshot: () => ({ ids: ["s-parent", "s-child", "s-flat"], byId: {}, phase: "ready" }),
						subscribe: () => () => {},
					},
				},
				locale: { register: () => () => {}, bind: () => (k) => k },
				slots: { inject: (_t, eff) => { eff?.(); return () => {}; }, register: () => () => {}, entries: () => [{ children: {} }] },
				effect: (fn) => { const d = fn(); if (typeof d === "function") cleanups.push(d); },
				get: (name) => {
					if (name === "remote.workspaceRegistry") {
						return {
							archivedWorkspaces: async () => ({ ok: true, value: { archivedWorkspaces: [...archivedWorkspacesList] } }),
							archiveWorkspace: async ({ workspaceId }) => {
								archivedWorkspacesList.push({ workspaceId, archivedAt: 300 });
								return { ok: true, value: { archivedWorkspaces: [...archivedWorkspacesList] } };
							},
							unarchiveWorkspace: async ({ workspaceId }) => ({ ok: true, value: { archivedWorkspaces: archivedWorkspacesList.filter((e) => e.workspaceId !== workspaceId) } }),
						};
					}
					if (name === "contextMenus") return { register: (def) => { registeredMenus.push(def); return () => {}; } };
					return undefined;
				},
			};
			await bundle.apply(fakeContext);
			await new Promise((r) => setTimeout(r, 20));

			assert.ok(globalThis.document.querySelector('style[data-plugin-css="dsh-archive-manager/WorkspaceHidden.css"]'));
			assert.equal(wsParentRow.getAttribute("data-dsham-workspace-hidden"), "true");
			assert.equal(sParentRow.getAttribute("data-dsham-workspace-hidden"), "true");
			assert.equal(ovParentRow.getAttribute("data-dsham-workspace-hidden"), "true");
			assert.equal(wsChildRow.getAttribute("data-dsham-workspace-hidden"), null);
			assert.equal(sChildRow.getAttribute("data-dsham-workspace-hidden"), null);
			// treeSection 内含未归档子工作区 w-child，不得隐藏整块 section
			assert.equal(treeSection.getAttribute("data-dsham-workspace-hidden"), null);
			// flatSection 仅含已归档工作区 w-flat，整块 section 同步隐藏
			assert.equal(flatSection.getAttribute("data-dsham-workspace-hidden"), "true");
			assert.equal(wsFlatRow.getAttribute("data-dsham-workspace-hidden"), "true");
			assert.equal(sFlatRow.getAttribute("data-dsham-workspace-hidden"), "true");

			// 通过菜单归档子工作区 w-child 后，整棵树均已归档，treeSection 随之隐藏
			const hideMenu = registeredMenus.find((m) => m.id === "archive-manager.workspace-archive");
			await hideMenu.resolve({ workspaceId: "w-child", path: "/tmp/p/sub", displayTitle: "Child" })[0].run();
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(wsChildRow.getAttribute("data-dsham-workspace-hidden"), "true");
			assert.equal(treeSection.getAttribute("data-dsham-workspace-hidden"), "true");

			for (const c of cleanups) c();
			assert.equal(wsParentRow.getAttribute("data-dsham-workspace-hidden"), null);
			assert.equal(treeSection.getAttribute("data-dsham-workspace-hidden"), null);
			assert.equal(globalThis.document.querySelector('style[data-plugin-css="dsh-archive-manager/WorkspaceHidden.css"]'), null);
		} finally {
			globalThis.document = previous.document;
			globalThis.MutationObserver = previous.observer;
			globalThis.requestAnimationFrame = previous.raf;
			globalThis.cancelAnimationFrame = previous.cancelRaf;
		}
	});

test("Issue #158: hasNativeSessionDelete 判定边界（布尔即接管、非布尔拒绝）与原生/slot 菜单异常隔离", async () => {
	const { hasNativeSessionDelete } = bundle.__test;
	assert.equal(hasNativeSessionDelete(undefined), false);
	assert.equal(hasNativeSessionDelete({}), false);
	assert.equal(hasNativeSessionDelete({ list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } }), false);
	assert.equal(hasNativeSessionDelete({ list: { getSnapshot: () => ({ capabilities: { sessionDelete: false } }) } }), true, "false 表示宿主持久化不支持删除（或首帧未到达），由宿主接管并隐藏插件项");
	assert.equal(hasNativeSessionDelete({ list: { getSnapshot: () => ({ capabilities: { sessionDelete: true } }) } }), true);
	for (const nonBool of ["yes", 1, {}, null, undefined]) {
		assert.equal(hasNativeSessionDelete({ list: { getSnapshot: () => ({ capabilities: { sessionDelete: nonBool } }) } }), false, `非布尔值 ${String(nonBool)} 不得误判为宿主接管`);
	}
	assert.equal(hasNativeSessionDelete({ list: { getSnapshot: () => { throw new Error("boom"); } } }), false);

	// 1. 原生菜单：observe 含 workspaces.list 与 locale，capabilities.sessionDelete 为布尔时均隐藏、缺失时显示
	const sessionMenuSlot = "sidebar.workspaces.session.menu.item";
	let capabilities = { sessionDelete: false };
	const workspacesList = { getSnapshot: () => ({ items: [], archivedSessionIds: [], capabilities }) };
	const locale = { register: () => {}, bind: () => (k) => k };
	const registeredMenus = [];
	let deleteComp = null;
	const fakeContext = {
		workspaces: { list: workspacesList },
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale,
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: (spec, comp) => {
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.delete-session") deleteComp = comp;
				return () => {};
			},
			entries: () => [{ children: { [sessionMenuSlot]: {} } }],
		},
		effect: (fn) => fn(),
		get: (name) => (name === "contextMenus" ? {
			register: (def) => { registeredMenus.push(def); return () => {}; },
		} : undefined),
	};
	await bundle.apply(fakeContext);
	const deleteDef = registeredMenus.find((d) => d.id === "archive-manager.session-delete");
	assert.ok(deleteDef, "archive-manager.session-delete 必须注册");
	assert.deepEqual(deleteDef.observe(), [workspacesList, locale], "observe 必须同时包含 workspaces.list 与 locale");
	assert.deepEqual(deleteDef.resolve({ sessionId: "s1", displayTitle: "S1" }), [], "sessionDelete 为 false 时由宿主接管并隐藏插件删除项");

	capabilities = { sessionDelete: true };
	assert.deepEqual(deleteDef.resolve({ sessionId: "s1", displayTitle: "S1" }), [], "sessionDelete 为 true 时隐藏插件删除项");
	assert.equal(deleteComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k }), null, "sessionDelete 为 true 时 slot 兜底也必须返回 null");

	capabilities = undefined;
	assert.equal(deleteDef.resolve({ sessionId: "s1", displayTitle: "S1" }).length, 1, "capabilities 缺失时显示插件删除项");

	capabilities = { sessionDelete: "yes" };
	assert.equal(deleteDef.resolve({ sessionId: "s1", displayTitle: "S1" }).length, 1, "非布尔 sessionDelete 时显示插件删除项");

	// 2. 最小 mock：ctx.workspaces.list 缺失时 observe 不抛错且安全退化为 [ctx.locale]
	const minimalMenus = [];
	let minimalDeleteComp = null;
	await bundle.apply({
		workspaces: {},
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale,
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: (spec, comp) => {
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.delete-session") minimalDeleteComp = comp;
				return () => {};
			},
			entries: () => [{ children: { [sessionMenuSlot]: {} } }],
		},
		effect: (fn) => fn(),
		get: (name) => (name === "contextMenus" ? {
			register: (def) => { minimalMenus.push(def); return () => {}; },
		} : undefined),
	});
	const minimalDeleteDef = minimalMenus.find((d) => d.id === "archive-manager.session-delete");
	assert.deepEqual(minimalDeleteDef.observe(), [locale]);
	assert.equal(minimalDeleteDef.resolve({ sessionId: "s1", displayTitle: "S1" }).length, 1);
	// 原生菜单已挂载时 slot 项按预期让位返回 null
	assert.equal(minimalDeleteComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k }), null);

	// 3. 原生菜单未挂载（shouldSlotYieldToNative() 为 false）时：布尔 sessionDelete 均隐藏，缺失或非布尔则渲染
	let slotCap = { sessionDelete: true };
	let slotOnlyComp = null;
	await bundle.apply({
		workspaces: { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [], capabilities: slotCap }) } },
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale,
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: (spec, comp) => {
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.delete-session") slotOnlyComp = comp;
				return () => {};
			},
			entries: () => [{ children: { [sessionMenuSlot]: {} } }],
		},
		effect: (fn) => fn(),
		get: () => undefined,
	});
	assert.equal(slotOnlyComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k }), null);
	slotCap = { sessionDelete: false };
	assert.equal(slotOnlyComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k }), null);
	slotCap = { sessionDelete: 1 };
	assert.notEqual(slotOnlyComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k }), null);
	slotCap = undefined;
	assert.notEqual(slotOnlyComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k }), null);

	// 4. P3-1：apply 后 ctx.workspaces getter 抛错时，原生菜单 observe/resolve 与 slot 兜底均不崩且正常降级显示
	let throwWorkspaces = false;
	const safeWorkspaces = { list: { getSnapshot: () => ({ items: [], archivedSessionIds: [] }) } };
	let throwMenus = [];
	const throwingCtx = {
		get workspaces() {
			if (throwWorkspaces) throw new Error("workspaces proxy unavailable");
			return safeWorkspaces;
		},
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale,
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: () => () => {},
			entries: () => [],
		},
		effect: (fn) => fn(),
		get: (name) => (name === "contextMenus" ? {
			register: (def) => { throwMenus.push(def); return () => {}; },
		} : undefined),
	};
	await bundle.apply(throwingCtx);
	throwWorkspaces = true;
	try {
		const throwDeleteDef = throwMenus.find((d) => d.id === "archive-manager.session-delete");
		assert.ok(throwDeleteDef);
		assert.deepEqual(throwDeleteDef.observe(), [locale]);
		assert.equal(throwDeleteDef.resolve({ sessionId: "s1", displayTitle: "S1" }).length, 1);
	} finally {
		throwWorkspaces = false;
	}

	let throwSlotWorkspaces = false;
	let throwSlotComp = null;
	const throwingSlotCtx = {
		get workspaces() {
			if (throwSlotWorkspaces) throw new Error("workspaces proxy unavailable");
			return safeWorkspaces;
		},
		sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
		locale,
		slots: {
			inject: (_, eff) => { eff?.(); return () => {}; },
			register: (spec, comp) => {
				if (spec.name === sessionMenuSlot && spec.id === "archive-manager.delete-session") throwSlotComp = comp;
				return () => {};
			},
			entries: () => [{ children: { [sessionMenuSlot]: {} } }],
		},
		effect: (fn) => fn(),
		get: () => undefined,
	};
	await bundle.apply(throwingSlotCtx);
	throwSlotWorkspaces = true;
	try {
		assert.notEqual(throwSlotComp({ sessionId: "s1", displayTitle: "S1", useMenuOpenState: () => [false, () => {}], t: (k) => k }), null);
	} finally {
		throwSlotWorkspaces = false;
	}
});
