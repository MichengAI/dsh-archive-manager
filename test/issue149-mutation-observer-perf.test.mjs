import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const requireFallback = createRequire(import.meta.url);
const CLIENT_BUNDLE = fileURLToPath(new URL("../lib/client.js", import.meta.url));
const PACKAGE_JSON = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const factories = new Map();
const previousWindow = globalThis.window;
globalThis.window = {
	__ModuleLoader__: {
		load: (handoff) => {
			factories.set(handoff.id, handoff.factory);
		},
	},
	addEventListener() {},
	removeEventListener() {},
	dispatchEvent() { return true; },
	localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
};

const statics = {};
for (const spec of ["react", "react/jsx-runtime", "react-dom", "react-dom/client", "@deepseek-ai/cordis", "@deepseek-ai/dsh-client-ui-slots"]) {
	statics[spec] = await import(pathToFileURL(requireFallback.resolve(spec)).href);
}
statics["@deepseek-ai/dsh-client-ui-primitives"] = new Proxy({}, {
	get: (target, prop) => {
		if (typeof prop === "string") target[prop] = () => null;
		return target[prop];
	},
});
const { loadClientStore } = await import("./helpers/client-store.mjs");
const { exports: { defineStore } } = await loadClientStore();
statics["@deepseek-ai/dsh-client-store"] = { defineStore };
statics["@deepseek-ai/dsh-client-locale"] = { registerLocale: () => {} };

const prevDom = {
	document: globalThis.document,
	MutationObserver: globalThis.MutationObserver,
	getComputedStyle: globalThis.getComputedStyle,
};

globalThis.document = {
	head: { append() {}, appendChild() {} },
	body: { append() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => [] },
	documentElement: { append() {}, appendChild() {} },
	querySelector: () => null,
	querySelectorAll: () => [],
	getElementById: () => null,
	createElement: () => ({ dataset: {}, style: {}, setAttribute() {}, remove() {} }),
	addEventListener() {},
	removeEventListener() {},
};
globalThis.MutationObserver = class {
	observe() {}
	disconnect() {}
};
globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });

await import(pathToFileURL(CLIENT_BUNDLE).href);

if (prevDom.document === undefined) delete globalThis.document;
else globalThis.document = prevDom.document;
if (prevDom.MutationObserver === undefined) delete globalThis.MutationObserver;
else globalThis.MutationObserver = prevDom.MutationObserver;
if (prevDom.getComputedStyle === undefined) delete globalThis.getComputedStyle;
else globalThis.getComputedStyle = prevDom.getComputedStyle;
if (previousWindow === undefined) delete globalThis.window;
else globalThis.window = previousWindow;

const factory = factories.get(PACKAGE_JSON.name);
assert.equal(typeof factory, "function", "必须成功加载客户端 bundle factory");

const bundle = factory(
	(spec) => {
		if (Object.hasOwn(statics, spec)) return statics[spec];
		throw new Error(`unexpected require: ${spec}`);
	},
	{ exports: {} },
	{},
);
const { mutationTouches, observeBodyMutations, installSettingsNavIcon } = bundle.__test ?? {};
assert.equal(typeof mutationTouches, "function");
assert.equal(typeof observeBodyMutations, "function");
assert.equal(typeof installSettingsNavIcon, "function");

class InstrumentedElement {
	constructor(tagName, attrs = {}, counters) {
		this.tagName = tagName.toUpperCase();
		this.nodeType = 1;
		this.attributes = new Map(Object.entries(attrs));
		this.parentElement = null;
		this.children = [];
		this.counters = counters;
	}
	get firstElementChild() {
		return this.children[0] ?? null;
	}
	get lastElementChild() {
		return this.children[this.children.length - 1] ?? null;
	}
	appendChild(child) {
		child.parentElement = this;
		if (child.nodeType === 1) this.children.push(child);
		return child;
	}
	hasAttribute(name) {
		return this.attributes.has(name);
	}
	getAttribute(name) {
		return this.attributes.get(name) ?? null;
	}
	setAttribute(name, val) {
		this.attributes.set(name, String(val));
	}
	removeAttribute(name) {
		this.attributes.delete(name);
	}
	matches(sel) {
		this.counters.matches += 1;
		if (sel.includes("[data-row-key]") && this.attributes.has("data-row-key")) return true;
		if (sel.includes('[role="menu"]') && this.attributes.get("role") === "menu") return true;
		if (sel.includes('[role="dialog"] nav') && this.tagName === "NAV") {
			let cur = this.parentElement;
			while (cur) {
				if (cur.attributes?.get("role") === "dialog") return true;
				cur = cur.parentElement;
			}
		}
		return false;
	}
	closest(sel) {
		this.counters.closest += 1;
		let cur = this;
		while (cur && cur.nodeType === 1) {
			if (cur.matches(sel)) return cur;
			cur = cur.parentElement;
		}
		return null;
	}
	querySelector(sel) {
		this.counters.querySelector += 1;
		for (const child of this.children) {
			if (child.matches(sel)) return child;
			const nested = child.querySelector(sel);
			if (nested !== null) return nested;
		}
		return null;
	}
}

test("Issue 149: mutationTouches 必须跳过输入框富文本子树，避免巨型草稿挂载卡死主线程", () => {
	const counters = { matches: 0, closest: 0, querySelector: 0 };
	const body = new InstrumentedElement("body", {}, counters);
	let cur = body;
	for (let i = 0; i < 12; i += 1) {
		cur = cur.appendChild(new InstrumentedElement("div", {}, counters));
	}
	const editorRoot = cur.appendChild(
		new InstrumentedElement("div", { "data-composer-input": "true", contenteditable: "true" }, counters),
	);

	const records = [];
	for (let i = 0; i < 1000; i += 1) {
		const p = new InstrumentedElement("p", {}, counters);
		editorRoot.appendChild(p);
		records.push({ type: "childList", target: editorRoot, addedNodes: [p], removedNodes: [] });
		const s = new InstrumentedElement("span", {}, counters);
		p.appendChild(s);
		records.push({ type: "childList", target: p, addedNodes: [s], removedNodes: [] });
	}

	const touched = mutationTouches(records, '[data-row-key], [role="menu"]');
	assert.equal(touched, false);
	assert.equal(counters.matches, 0, "输入框内部的节点不应调用 matches");
	assert.equal(counters.closest, 0, "输入框内部的节点不应反复攀爬 closest");
	assert.equal(counters.querySelector, 0, "输入框内部的节点不应调用 querySelector");
});

test("Issue 149: 非编辑区批量新增简单节点必须缓存祖先链并跳过无子/单层叶子 querySelector", () => {
	const counters = { matches: 0, closest: 0, querySelector: 0 };
	const body = new InstrumentedElement("body", {}, counters);
	let cur = body;
	for (let i = 0; i < 10; i += 1) {
		cur = cur.appendChild(new InstrumentedElement("div", {}, counters));
	}
	const chatDiv = cur.appendChild(new InstrumentedElement("div", {}, counters));

	const records = [];
	for (let i = 0; i < 1000; i += 1) {
		const p = new InstrumentedElement("p", {}, counters);
		chatDiv.appendChild(p);
		records.push({ type: "childList", target: chatDiv, addedNodes: [p], removedNodes: [] });
		const s = new InstrumentedElement("span", {}, counters);
		p.appendChild(s);
		records.push({ type: "childList", target: p, addedNodes: [s], removedNodes: [] });
	}

	const touched = mutationTouches(records, '[data-row-key], [role="menu"]');
	assert.equal(touched, false);
	assert.ok(counters.closest <= 2, `祖先链应当被缓存，实际 closest 调用次数: ${counters.closest}`);
	assert.equal(counters.querySelector, 0, `无子/单层单叶子节点不应触发 querySelector，实际: ${counters.querySelector}`);
});

test("Issue 149: apply(ctx) 只在 document.body 上挂 1 个共享观察器且不启用全局 characterData", async () => {
	const prev = {
		window: globalThis.window,
		document: globalThis.document,
		MutationObserver: globalThis.MutationObserver,
		requestAnimationFrame: globalThis.requestAnimationFrame,
		cancelAnimationFrame: globalThis.cancelAnimationFrame,
	};

	const observedCalls = [];
	const effectCleanups = [];
	const bodyNode = {
		nodeType: 1,
		tagName: "BODY",
		attributes: new Map(),
		hasAttribute: () => false,
		getAttribute: () => null,
		matches: () => false,
		closest: () => null,
		querySelector: () => null,
		querySelectorAll: () => [],
	};
	const styleNode = {
		id: "",
		dataset: {},
		textContent: "",
		remove() {},
	};

	let currentNav = null;
	const doc = {
		head: { append() {}, appendChild() {} },
		body: bodyNode,
		documentElement: { append() {}, appendChild() {} },
		addEventListener() {},
		removeEventListener() {},
		getElementById: () => null,
		createElement: (tag) => (tag === "style" ? { ...styleNode } : { style: {}, dataset: {}, setAttribute() {} }),
		querySelector: (sel) => {
			if (sel === '[role="dialog"] nav') return currentNav;
			return null;
		},
		querySelectorAll: (sel) => {
			if (sel === '[role="dialog"] nav button' && currentNav) return currentNav.buttons;
			return [];
		},
	};

	globalThis.document = doc;
	globalThis.window = {
		addEventListener() {},
		removeEventListener() {},
		dispatchEvent() { return true; },
		localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
	};
	globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.MutationObserver = class {
		constructor(cb) {
			this.cb = cb;
			this.disconnected = false;
		}
		observe(target, options) {
			observedCalls.push({ instance: this, target, options });
		}
		disconnect() {
			this.disconnected = true;
		}
	};

	try {
		let rowQueryCount = 0;
		const origQueryAll = doc.querySelectorAll;
		doc.querySelectorAll = (sel) => {
			if (sel === "[data-row-key]") rowQueryCount += 1;
			return origQueryAll(sel);
		};

		const fakeContext = {
			workspaces: {
				list: {
					getSnapshot: () => ({ items: [{ workspaceId: "w1", path: "/w1", sessionIds: ["s1"] }], archivedSessionIds: [], phase: "ready" }),
					subscribe: () => () => {},
				},
				archiveSession: async () => {},
				unarchiveSession: async () => {},
			},
			sessions: {
				list: {
					getSnapshot: () => ({ ids: ["s1"], byId: { s1: { id: "s1", title: "T1" } }, phase: "ready" }),
					subscribe: () => () => {},
				},
			},
			locale: { register: () => () => {}, bind: () => (k) => (k === "archived.badge" ? "归档会话" : k) },
			slots: { inject: () => () => {}, register: () => () => {}, entries: () => [] },
			effect: (fn) => {
				const cleanup = fn();
				if (typeof cleanup === "function") effectCleanups.push(cleanup);
			},
			get: () => undefined,
			on: () => () => {},
		};

		await bundle.apply(fakeContext);

		const bodyObservers = observedCalls.filter((c) => c.target === bodyNode);
		assert.equal(bodyObservers.length, 1, `document.body 上只能挂载 1 个共享 MutationObserver，实际: ${bodyObservers.length}`);
		assert.notEqual(bodyObservers[0].options?.characterData, true, "document.body 不得全局开启 characterData 监听");

		// 验证正常分支仍被准确唤醒：向共享 observer 推送 [data-row-key] 节点增加事件
		const beforeRows = rowQueryCount;
		const rowEl = {
			nodeType: 1,
			hasAttribute: (a) => a === "data-row-key",
			getAttribute: (a) => (a === "data-row-key" ? "session:s1" : null),
			matches: (s) => s.includes("[data-row-key]"),
			closest: (s) => (s.includes("[data-row-key]") ? rowEl : null),
			firstElementChild: null,
			parentElement: bodyNode,
		};
		bodyObservers[0].instance.cb([{ type: "childList", target: bodyNode, addedNodes: [rowEl], removedNodes: [] }]);
		assert.ok(rowQueryCount > beforeRows, "命中 [data-row-key] 时仍必须触发侧栏更新");

		// 验证设置弹层打开后，仅对 [role="dialog"] nav 局部挂 characterData 监听
		const navAttr = new Map();
		const navButton = {
			textContent: "归档会话",
			children: [],
			querySelector: () => null,
			hasAttribute: (k) => navAttr.has(k),
			getAttribute: (k) => navAttr.get(k) ?? null,
			setAttribute: (k, v) => navAttr.set(k, String(v)),
			removeAttribute: (k) => navAttr.delete(k),
		};
		currentNav = {
			nodeType: 1,
			tagName: "NAV",
			isConnected: true,
			buttons: [navButton],
			hasAttribute: () => false,
			getAttribute: () => null,
			matches: (s) => s.includes('[role="dialog"] nav'),
			closest: (s) => (s.includes('[role="dialog"] nav') ? currentNav : null),
			firstElementChild: null,
			parentElement: bodyNode,
		};
		bodyObservers[0].instance.cb([{ type: "childList", target: bodyNode, addedNodes: [currentNav], removedNodes: [] }]);
		assert.equal(navAttr.get("data-dsham-nav-icon"), "", "设置弹窗打开后应注入导航图标属性");
		const navObservers = observedCalls.filter((c) => c.target === currentNav);
		assert.equal(navObservers.length, 1, "设置弹窗打开时应在局部 <nav> 上挂 characterData 监听");
		assert.equal(navObservers[0].options?.characterData, true);

		// 语言变更模拟：characterData 更新文本后触发局部回调
		navButton.textContent = "Archived";
		navObservers[0].instance.cb([{ type: "characterData", target: { parentElement: navButton } }]);
		assert.equal(navAttr.has("data-dsham-nav-icon"), false, "语言改变不匹配后应移除图标属性");

		for (const cleanup of effectCleanups) cleanup();
		assert.equal(observedCalls.every((c) => c.instance.disconnected), true, "卸载后所有 MutationObserver 必须断开");
	} finally {
		if (prev.window === undefined) delete globalThis.window;
		else globalThis.window = prev.window;
		if (prev.document === undefined) delete globalThis.document;
		else globalThis.document = prev.document;
		if (prev.MutationObserver === undefined) delete globalThis.MutationObserver;
		else globalThis.MutationObserver = prev.MutationObserver;
		if (prev.requestAnimationFrame === undefined) delete globalThis.requestAnimationFrame;
		else globalThis.requestAnimationFrame = prev.requestAnimationFrame;
		if (prev.cancelAnimationFrame === undefined) delete globalThis.cancelAnimationFrame;
		else globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
	}
});

test("Issue 149: 已断连的 removedNodes 跳过 closest 且 observeBodyMutations 支持 body 替换迁移与回调异常隔离", () => {
	const counters = { matches: 0, closest: 0, querySelector: 0 };
	const detachedLeaf = new InstrumentedElement("p", {}, counters);
	assert.equal(
		mutationTouches(
			[{ type: "childList", target: null, addedNodes: [], removedNodes: [detachedLeaf] }],
			"[data-row-key]",
		),
		false,
	);
	assert.equal(counters.closest, 0, "parentElement 为 null 的已断连节点不得调用 closest");
	assert.equal(counters.querySelector, 0, "无子节点的已断连 removedNodes 不得调用 querySelector");

	const prev = {
		document: globalThis.document,
		MutationObserver: globalThis.MutationObserver,
		warn: console.warn,
	};
	const body1 = { nodeType: 1, tagName: "BODY" };
	const body2 = { nodeType: 1, tagName: "BODY" };
	const doc = { body: body1 };
	const observers = [];
	globalThis.document = doc;
	globalThis.MutationObserver = class {
		constructor(cb) {
			this.cb = cb;
			this.target = null;
			this.disconnected = false;
			observers.push(this);
		}
		observe(target) {
			this.target = target;
		}
		disconnect() {
			this.disconnected = true;
		}
	};
	const warns = [];
	console.warn = (...args) => warns.push(args);

	try {
		let sub1Hits = 0;
		let sub2Hits = 0;
		const h1 = observeBodyMutations("[data-row-key]", () => {
			sub1Hits += 1;
			throw new Error("boom");
		});
		const h2 = observeBodyMutations('[role="menu"]', () => {
			sub2Hits += 1;
		});
		assert.equal(observers.length, 1);

		// 替换 document.body 后再新增订阅，应断开旧 observer 并迁移既有订阅，同时隔离回调异常。
		doc.body = body2;
		let sub3Hits = 0;
		const h3 = observeBodyMutations("[data-row-key]", () => {
			sub3Hits += 1;
		});
		assert.equal(observers.length, 2);
		assert.equal(observers[0].disconnected, true, "body 替换后必须断开旧 body 上的 observer");
		assert.equal(observers[1].target, body2);

		const rowNode = {
			nodeType: 1,
			hasAttribute: (a) => a === "data-row-key",
			getAttribute: (a) => (a === "data-row-key" ? "session:s1" : null),
			matches: (s) => s === "[data-row-key]",
			closest: () => null,
			firstElementChild: null,
			parentElement: body2,
		};
		const menuNode = {
			nodeType: 1,
			hasAttribute: () => false,
			getAttribute: () => null,
			matches: (s) => s === '[role="menu"]',
			closest: () => null,
			firstElementChild: null,
			parentElement: body2,
		};
		observers[1].cb([
			{ type: "childList", target: body2, addedNodes: [rowNode, menuNode], removedNodes: [] },
		]);
		assert.equal(sub1Hits, 1);
		assert.equal(sub2Hits, 1, "前一个回调抛错不得阻断同批其他订阅方");
		assert.equal(sub3Hits, 1);
		assert.equal(warns.length, 1);

		// 旧句柄调用 disconnect 仍必须准确退订迁移到新 hub 的条目
		h1.disconnect();
		observers[1].cb([{ type: "childList", target: body2, addedNodes: [rowNode], removedNodes: [] }]);
		assert.equal(sub1Hits, 1);
		assert.equal(sub3Hits, 2);

		h2.disconnect();
		h3.disconnect();
		assert.equal(observers[1].disconnected, true, "全部订阅断开后新 hub 的 observer 也必须断开");
	} finally {
		console.warn = prev.warn;
		if (prev.document === undefined) delete globalThis.document;
		else globalThis.document = prev.document;
		if (prev.MutationObserver === undefined) delete globalThis.MutationObserver;
		else globalThis.MutationObserver = prev.MutationObserver;
	}
});

test("Issue 149: installSettingsNavIcon 支持多 nav 并及时清理断连的 nav 局部观察器", () => {
	const prev = {
		document: globalThis.document,
		MutationObserver: globalThis.MutationObserver,
		requestAnimationFrame: globalThis.requestAnimationFrame,
		cancelAnimationFrame: globalThis.cancelAnimationFrame,
	};
	const bodyNode = { nodeType: 1, tagName: "BODY" };
	const dialogNode = { nodeType: 1, tagName: "DIV", parentElement: bodyNode };
	const makeNav = (labelText) => {
		const attrs = new Map();
		const button = {
			textContent: labelText,
			children: [],
			querySelector: () => null,
			hasAttribute: (k) => attrs.has(k),
			getAttribute: (k) => attrs.get(k) ?? null,
			setAttribute: (k, v) => attrs.set(k, String(v)),
			removeAttribute: (k) => attrs.delete(k),
		};
		const nav = {
			nodeType: 1,
			tagName: "NAV",
			isConnected: true,
			parentElement: dialogNode,
			button,
			attrs,
			hasAttribute: () => false,
			getAttribute: () => null,
			matches: (s) => s === '[role="dialog"] nav',
			closest: (s) => (s === '[role="dialog"] nav' ? nav : null),
			firstElementChild: null,
		};
		return nav;
	};
	let navList = [];
	const doc = {
		head: { append() {}, appendChild() {} },
		body: bodyNode,
		getElementById: () => null,
		createElement: () => ({ id: "", dataset: {}, textContent: "", remove() {} }),
		querySelector: (sel) => (sel === '[role="dialog"] nav' ? (navList[0] ?? null) : null),
		querySelectorAll: (sel) => {
			if (sel === '[role="dialog"] nav') return navList;
			if (sel === '[role="dialog"] nav button') return navList.map((n) => n.button);
			return [];
		},
	};
	const observed = [];
	globalThis.document = doc;
	globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
	globalThis.cancelAnimationFrame = () => {};
	globalThis.MutationObserver = class {
		constructor(cb) {
			this.cb = cb;
			this.target = null;
			this.options = null;
			this.disconnected = false;
		}
		observe(target, options) {
			this.target = target;
			this.options = options;
			observed.push(this);
		}
		disconnect() {
			this.disconnected = true;
		}
	};

	try {
		const nav1 = makeNav("归档会话");
		const nav2 = makeNav("归档会话");
		navList = [nav1, nav2];

		const effectCleanups = [];
		installSettingsNavIcon({
			locale: { bind: () => (k) => (k === "archived.badge" ? "归档会话" : k) },
			effect: (fn) => {
				const cleanup = fn();
				if (typeof cleanup === "function") effectCleanups.push(cleanup);
			},
		});
		const dispose = () => {
			for (const cleanup of effectCleanups) cleanup();
		};

		assert.equal(nav1.attrs.get("data-dsham-nav-icon"), "");
		assert.equal(nav2.attrs.get("data-dsham-nav-icon"), "");
		const nav1Obs = observed.filter((o) => o.target === nav1);
		const nav2Obs = observed.filter((o) => o.target === nav2);
		assert.equal(nav1Obs.length, 1);
		assert.equal(nav2Obs.length, 1);
		assert.equal(nav1Obs[0].options?.characterData, true);
		assert.equal(nav2Obs[0].options?.characterData, true);

		// 仅 nav1 从 dialog 中移除：通过父级 childList 触发刷新，断开 nav1 局部监听，保留 nav2
		const parentObs = observed.find((o) => o.target === dialogNode);
		assert.ok(parentObs, "非 body 的 nav 父级应挂轻量子节点监听以捕获脱离");
		nav1.isConnected = false;
		navList = [nav2];
		parentObs.cb([{ type: "childList", target: dialogNode, addedNodes: [], removedNodes: [nav1] }]);
		assert.equal(nav1Obs[0].disconnected, true, "已脱离的 nav 局部观察器必须及时断开");
		assert.equal(nav2Obs[0].disconnected, false, "仍在场内的 nav2 局部观察器应保持启用");

		dispose();
		assert.equal(observed.every((o) => o.disconnected), true, "dispose 后所有局部和父级观察器必须断开");
	} finally {
		if (prev.document === undefined) delete globalThis.document;
		else globalThis.document = prev.document;
		if (prev.MutationObserver === undefined) delete globalThis.MutationObserver;
		else globalThis.MutationObserver = prev.MutationObserver;
		if (prev.requestAnimationFrame === undefined) delete globalThis.requestAnimationFrame;
		else globalThis.requestAnimationFrame = prev.requestAnimationFrame;
		if (prev.cancelAnimationFrame === undefined) delete globalThis.cancelAnimationFrame;
		else globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
	}
});
