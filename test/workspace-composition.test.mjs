// 使用真实 Cordis、官方工作区插件和插槽服务验证组合与卸载。
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { loadClientStore } from "./helpers/client-store.mjs";
import { allowArchivedNavigation, currentSessionId } from "../src/archive-experience.ts";
import { createSessionOrganizer } from "../src/archive-organizer.ts";

const require = createRequire(import.meta.url);
const statics = {};
for (const id of ["react", "react/jsx-runtime", "react-dom", "react-dom/client", "@deepseek-ai/cordis"]) statics[id] = await import(id);
const store = await loadClientStore();
statics[store.id] = store.exports;
statics["@deepseek-ai/dsh-client-ui-primitives"] = new Proxy({}, { get: () => () => null });
globalThis.window = globalThis;
if (globalThis.localStorage === undefined) {
	const memory = new Map();
	globalThis.localStorage = {
		getItem: (key) => memory.has(key) ? memory.get(key) : null,
		setItem: (key, value) => { memory.set(String(key), String(value)); },
		removeItem: (key) => { memory.delete(String(key)); },
		clear: () => memory.clear()
	};
}
globalThis.document = { body: null, querySelector: () => ({}), createElement: () => ({ dataset: {}, style: {} }), head: { appendChild() {} } };
const factories = new Map();
window.__ModuleLoader__ = { load: ({ id, factory }) => factories.set(id, factory) };
async function load(id, path = join(dirname(require.resolve(`${id}/package.json`)), "lib", "client.js")) {
	await import(pathToFileURL(path).href);
	return factories.get(id)((name) => {
		if (statics[name]) return statics[name];
		// 0.2.3-alpha.3 起官方客户端包开始从 `<pkg>/client` 引入；仅允许宿主包对齐裸包，防止插件误引入 `/client` 导致老宿主失效。
		if (id.startsWith("@deepseek-ai/") && name.startsWith("@deepseek-ai/") && name.endsWith("/client")) {
			const normalized = name.slice(0, -"/client".length);
			if (statics[normalized]) return statics[normalized];
		}
		throw new Error(`缺少静态模块 ${name}`);
	});
}
// 0.2.3-alpha.3 起 dsh-client-ui-slots 拆出 `./client` 走 __ModuleLoader__，旧版本由包根直接导出。
const slotsManifest = JSON.parse(await readFile(require.resolve("@deepseek-ai/dsh-client-ui-slots/package.json"), "utf8"));
statics["@deepseek-ai/dsh-client-ui-slots"] = slotsManifest.exports?.["./client"] !== undefined
	? await load("@deepseek-ai/dsh-client-ui-slots")
	: await import("@deepseek-ai/dsh-client-ui-slots");
const renderer = await load("@deepseek-ai/dsh-client-ui-renderer");
const SlotRegistry = renderer.SlotRegistry ?? store.exports.SlotRegistry;
const official = await load("@deepseek-ai/dsh-client-ui-workspace");
const clientBundleCode = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
assert.equal(/@deepseek-ai\/[^"'\s]+\/client/.test(clientBundleCode), false, "插件客户端产物不得引用 @deepseek-ai/*/client 子路径以保持老宿主兼容");
const archive = await load("@michengai/dsh-archive-manager", fileURLToPath(new URL("../lib/client.js", import.meta.url)));
const tick = () => new Promise((resolve) => setImmediate(resolve));
const source = (state) => ({ getSnapshot: () => state, subscribe: () => () => {} });
// 0.1.7-rc.2 起官方工作区与侧栏客户端在 cordis inject 里要求 shortcuts 服务；
// 0.2.1-alpha.3 起还要求 remoteAccess（侧栏权限钩子），缺一则官方 apply 不跑。
// 0.2.3 起还要求 uiSession / uiSession.sessionStatus 状态监听。
const provideShortcuts = (root) => {
	root.provide("shortcuts", { register: () => () => {}, catalog: source([]) });
	if (root.get("remoteAccess") === undefined) {
		root.provide("remoteAccess", { source: () => undefined });
	}
	if (root.get("contextMenus") === undefined) {
		root.provide("contextMenus", { register: () => () => {}, open: () => {}, close: () => {} });
	}
	if (root.get("uiSession") === undefined) {
		const status = source(new Map());
		root.provide("uiSession", { sessionStatus: status });
		root.provide("uiSession.sessionStatus", status);
	}
};

test("真实官方导航监听器：显式查看归档不再被清空，切换和卸载恢复默认策略", async (t) => {
  const observable = (state) => {
    const listeners = new Set();
    return { getSnapshot: () => state, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); }, update(next) { state = next; for (const fn of listeners) fn(); } };
  };
  const retainOn = (list, id, source) => {
    const snapshot = list.getSnapshot();
    const previous = snapshot.byId[id] ?? { id };
    list.update({
      ...snapshot,
      current: id,
      byId: { ...snapshot.byId, [id]: { ...previous, id, retainedBy: { ...(previous.retainedBy ?? {}), [source]: 1 } } }
    });
    return {
      sessionId: id,
      binding: { session: { subscribe: () => () => {} } },
      release() {
        const next = list.getSnapshot();
        const row = next.byId[id];
        const retainedBy = { ...(row?.retainedBy ?? {}) };
        delete retainedBy[source];
        list.update({
          ...next,
          current: next.current === id ? undefined : next.current,
          byId: { ...next.byId, [id]: { ...row, id, retainedBy } }
        });
      }
    };
  };
  const root = new Context();
  const slots = new SlotRegistry(root);
  root.provide("locale", { register: () => () => {}, bind: () => key => key });
  const list = observable({
    phase: "ready",
    ids: ["old", "normal"],
    byId: { old: { id: "old", retainedBy: {} }, normal: { id: "normal", retainedBy: {} } },
    current: "normal"
  });
  const sessions = {
    list,
    open(id) { list.update({ ...list.getSnapshot(), current: id }); },
    clear() { list.update({ ...list.getSnapshot(), current: undefined }); },
    retain(id, options) { return retainOn(list, typeof id === "string" ? id : id.sessionId, options.source); },
    subagentAddress() {},
    refreshSubagents() {}
  };
  const workspaces = { list: observable({ phase: "ready", items: [], archivedSessionIds: ["old"], deletingSessionIds: [] }) };
  root.provide("sessions", sessions); root.provide("workspaces", workspaces);
  root.provide("remote", {});
  root.provide("remote.directoryPicker", {}); root.provide("connection", {}); root.provide("typert", {});
  root.provide("layout", { beginNavigation: () => new AbortController().signal, selectPanel() {} });
  provideShortcuts(root);
  const stock = root.plugin(official, { recentViewLimit: source(10) });
  await stock;
  const navigation = root.get("uiWorkspace");
  if (typeof navigation.openSession !== "function") { await stock.dispose(); t.skip("此宿主无会话打开接口"); return; }
  const selected = () => currentSessionId(list.getSnapshot());
  const selectWithoutGuard = (id) => {
    navigation.openSession(id);
    // alpha.2 在 retain 之后才写入 mainReference；官方清理看随后的列表刷新。
    list.update({ ...list.getSnapshot() });
  };
  let guard;
  try {
    selectWithoutGuard("old");
    assert.equal(selected(), undefined, "复现：官方监听器清空归档选择");
    guard = allowArchivedNavigation(navigation, sessions, workspaces);
    guard.open("old");
    assert.equal(selected(), "old");
    list.update({ ...list.getSnapshot() });
    assert.equal(selected(), "old", "后续列表刷新不清空");
    selectWithoutGuard("normal"); selectWithoutGuard("old");
    assert.equal(selected(), undefined, "离开后取消本次放行");
    guard.open("old"); guard.dispose(); guard = undefined;
    if (typeof navigation.openSession === "function") selectWithoutGuard("old");
    else list.update({ ...list.getSnapshot() });
    assert.equal(selected(), undefined, "卸载恢复官方策略");
  } finally { guard?.dispose(); await stock.dispose(); }
});

test("已废弃的旧侧栏样式与注入函数已被彻底清理", () => {
	const client = factories.get("@michengai/dsh-archive-manager")((id) => {
		if (statics[id]) return statics[id];
		throw new Error(`缺少静态模块 ${id}`);
	});
	assert.equal(typeof client.__test.ensureLegacyWorkspaceCss, "undefined", "新版不再暴露 ensureLegacyWorkspaceCss");
});

test("安装补丁保持官方 ui-workspace 启用", async () => {
	const patch = await readFile(new URL("../cordis.patch.yml", import.meta.url), "utf8");
	assert.doesNotMatch(patch, /id: ui-workspace\s+disabled: true/);
});

test("安装补丁不再禁用已消失的官方已归档设置页，也不关掉宿主 workspace", async () => {
	const patch = await readFile(new URL("../cordis.patch.yml", import.meta.url), "utf8");
	assert.doesNotMatch(patch, /id: ui-settings-unarchive-sessions/);
	assert.doesNotMatch(patch, /id: workspace\s+disabled: true/);
	assert.doesNotMatch(patch, /id: session-projection-cache\s+disabled: true/);
	assert.doesNotMatch(patch, /id: archive-manager-host/);
	assert.match(patch, /id: ui-workspace-archive-manager/);
});

for (const archiveFirst of [false, true]) test(`官方选择器和导航保持唯一，侧栏覆盖可恢复（归档先加载=${archiveFirst}）`, async () => {
	const root = new Context();
	const slots = new SlotRegistry(root);
	const dictionaries = new Set();
	root.provide("locale", {
		register(ns) { assert.ok(!dictionaries.has(ns), `字典重复 ${ns}`); dictionaries.add(ns); return () => dictionaries.delete(ns); },
		bind: () => (key) => key
	});
	const opened = [];
	root.provide("sessions", {
		list: source({ phase: "ready", ids: [], byId: {}, current: "existing" }),
		open: (id) => opened.push(id),
		create: async () => "new-session",
		retain(id) {
			const sessionId = typeof id === "string" ? id : id.sessionId;
			opened.push(sessionId);
			return { sessionId, binding: { session: { subscribe: () => () => {} } }, release() {} };
		},
		subagentAddress() {},
		refreshSubagents() {}
	});
	root.provide("workspaces", {
		list: source({ phase: "ready", items: [{ workspaceId: "w1", defaultEnvironmentId: "env1", path: "C:\\project", sessionIds: [] }], archivedSessionIds: [] }),
		environments: source([{ environmentId: "env1", resources: [{ kind: "dir", path: "C:\\project" }], createdAt: "", updatedAt: "" }]),
	});
	root.provide("remote", { $mount: async () => () => {} });
	root.provide("remote.directoryPicker", {});
	root.provide("connection", {});
	root.provide("typert", {});
	root.provide("layout", { beginNavigation: () => new AbortController().signal, selectPanel() {} });
	provideShortcuts(root);
	const declare = () => slots.register({ name: "root", children: {
		"sidebar.workspaces": { kind: "single", scope: "root" },
		"conversation.hero.workspace": { kind: "single", scope: "root" },
		"settings.section": { kind: "list", scope: "root" }
	} }, () => null);
	let disposeRoot = declare();
	let stock, custom;
	try {
		if (archiveFirst) custom = root.plugin(archive);
		stock = root.plugin(official, { recentViewLimit: source(10) });
		await stock;
		const navigation = root.get("uiWorkspace");
		if (navigation) navigation.archiveCompositionMarker = "official-instance";
		const picker = slots.entries("conversation.hero.workspace")[0];
		const stockSidebar = slots.entries("sidebar.workspaces").find((entry) => (entry.options.priority ?? 0) === 0);
		if (!custom) custom = root.plugin(archive);
		await custom;
		await tick();
		const sessionMenu = "sidebar.workspaces.session.menu.item";
		const extensible = slots.entries("sidebar.workspaces").some((entry) => entry.children?.[sessionMenu] !== undefined);
		if (extensible) {
			assert.equal(slots.entries("sidebar.workspaces").length, 1);
			assert.equal(slots.entries("sidebar.workspaces")[0].component, stockSidebar.component);
			const deletion = slots.entries(sessionMenu).find((entry) => entry.options.id === "archive-manager.delete-session");
			assert.equal(deletion.options.order, 9999);
		} else {
			assert.equal(slots.entries("sidebar.workspaces").length, 1);
			assert.equal(slots.entries("sidebar.workspaces")[0].component, stockSidebar.component);
		}
		assert.deepEqual(slots.entries("conversation.hero.workspace"), [picker]);
		assert.equal(root.get("uiWorkspace")?.archiveCompositionMarker, navigation ? "official-instance" : undefined);
		if (typeof navigation?.openWorkspace === "function") {
			const draft = [];
			await navigation.openWorkspace("w1", (id) => draft.push(id));
			assert.deepEqual(draft, ["new-session"]);
			assert.ok(opened.includes("new-session"));
		}
		if (!extensible) {
			assert.equal(slots.entries("archiveManager.sidebar.directoryFlow").length, 0);
		}
		// 父插槽消失后重建，两个插件必须重新注册，且目录声明不能残留。
		disposeRoot();
		disposeRoot = declare();
		await tick();
		assert.equal(slots.entries("sidebar.workspaces").length, 1);
		assert.equal(slots.entries("conversation.hero.workspace").length, 1);
		await custom.dispose();
		assert.equal(slots.entries("sidebar.workspaces").length, 1);
		assert.equal(slots.entries("sidebar.workspaces")[0].component, stockSidebar.component);
		assert.equal(root.get("uiWorkspace")?.archiveCompositionMarker, navigation ? "official-instance" : undefined);
		assert.ok(dictionaries.has("workspace"));
		await stock.dispose();
		assert.equal(root.get("uiWorkspace"), undefined);
	} finally {
		await custom?.dispose();
		await stock?.dispose();
		disposeRoot();
	}
});

for (const codexFirst of [false, true]) test(`Codex 侧栏保留组件与交互，卸载后恢复归档侧栏（Codex 先加载=${codexFirst}）`, async () => {
	const root = new Context();
	const slots = new SlotRegistry(root);
	root.provide("locale", { register: () => () => {}, bind: () => (key) => key });
	root.provide("sessions", { list: source({ phase: "ready", ids: [], byId: {} }) });
	root.provide("workspaces", { list: source({ phase: "ready", items: [], archivedSessionIds: [] }) });
	root.provide("remote", { $mount: async () => () => {} });
	root.provide("remote.directoryPicker", {});
	root.provide("connection", {});
	root.provide("typert", {});
	root.provide("layout", { beginNavigation: () => new AbortController().signal, selectPanel() {} });
	provideShortcuts(root);
	const disposeRoot = slots.register({ name: "root", children: {
		"sidebar.workspaces": { kind: "single", scope: "root" },
		"conversation.hero.workspace": { kind: "single", scope: "root" },
		"settings.section": { kind: "list", scope: "root" }
	} }, () => null);
	const CodexSidebar = () => null;
	const opened = [];
	// Codex UI 1.1.2 的公开插槽契约；验证渲染获胜者保留原有注入回调。
	const inject = () => ({ openSession: (id) => opened.push(id) });
	const mountCodex = () => slots.register({ name: "sidebar.workspaces", priority: -1, inject }, CodexSidebar);
	let disposeCodex, stock, custom;
	try {
		stock = root.plugin(official, { recentViewLimit: source(10) });
		await stock;
		if (codexFirst) disposeCodex = mountCodex();
		custom = root.plugin(archive);
		await custom;
		await tick();
		if (!disposeCodex) disposeCodex = mountCodex();
		const winner = slots.entries("sidebar.workspaces")[0];
		assert.equal(winner.component, CodexSidebar, "归档插件不能抢占 Codex 工作区列表");
		assert.equal(winner.inject, inject);
				winner.inject().openSession("existing-session");
				assert.deepEqual(opened, ["existing-session"]);
				assert.ok(slots.entries("settings.section").some((entry) => entry.options.id === "archive-manager"));
				disposeCodex();
		disposeCodex = undefined;
		assert.equal(slots.entries("sidebar.workspaces")[0].component.name, "WorkspaceBrowser");
		disposeCodex = mountCodex();
		await custom.dispose();
		assert.equal(slots.entries("sidebar.workspaces")[0].component, CodexSidebar);
	} finally {
		disposeCodex?.();
		await custom?.dispose();
		await stock?.dispose();
		disposeRoot();
	}
});

// 加载完整客户端工厂并执行实际设置页按钮；不切片或复制组件实现。
for (const restore of [false, true]) {
  for (const failure of [false, true]) {
    test(`设置页插槽关闭回调：恢复=${restore}，打开失败=${failure}`, async () => {
      const writes = [];
      const hooks = {
        ...statics.react,
        useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
        useState: initial => [typeof initial === "function" ? initial() : initial, value => writes.push(value)],
        useRef: initial => ({ current: initial }),
        useMemo: fn => fn(),
        useEffect: () => {}
      };
      const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
      const calls = [];
      let finish;
      const opened = new Promise(resolve => { finish = resolve; });
      const tree = client.__test.ArchivedSessionsSection({
        sessionStore: source({ byId: { old: { id: "old", title: "历史会话", updatedAt: 1 } } }),
        workspaceStore: source({ items: [], archivedSessionIds: ["old"] }),
        archivedSessionMetadata: async () => ({ items: [] }),
        unarchiveSession: async id => calls.push(["restore", id]),
        openConversation: async id => { calls.push(["open", id]); await opened; if (failure) throw new Error("open rejected"); },
        close: () => calls.push(["close"]),
        t: key => key
      });
      function find(node) {
        if (Array.isArray(node)) return node.map(find).find(Boolean);
        if (!node?.props) return;
        if (restore ? node.type?.name === "ArchivedSessionMenu" : node.props.className === "dsham_settingsTitleLink") return node;
        return find(node.props.children);
      }
      const button = find(tree);
      assert.ok(button, "真实组件应提供标题打开或菜单恢复打开入口");
      const pending = restore ? button.props.onRestoreOpen() : button.props.onClick();
      await tick();
      assert.equal(calls.some(([action]) => action === "close"), false, "打开完成前不能关闭设置");
      finish();
      await pending;
      assert.deepEqual(calls, [...(restore ? [["restore", "old"]] : []), ["open", "old"], ...(failure ? [] : [["close"]])]);
      if (failure) assert.ok(writes.includes("open rejected"), "打开失败应显示错误");
      if (restore && failure) assert.ok(writes.includes("unarchived"), "恢复成功但打开失败应切到未归档，避免会话从列表消失");
    });
  }
}

test("归档 TAB 默认与切换、多项目选择、确认提交和状态刷新", async () => {
 const values = []; let cursor = 0;
 const hooks = { ...statics.react,
  useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  useState: initial => { const i=cursor++; if (!(i in values)) values[i]=typeof initial === "function" ? initial() : initial; return [values[i], value => {values[i]=typeof value === "function" ? value(values[i]) : value;}]; },
  useRef: initial => { const i=cursor++; return values[i] ??= {current:initial}; },
  useMemo: fn => fn(), useEffect: () => {}
 };
 const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
 const state = {items:[{workspaceId:"a",title:"项目 A",sessionIds:["one"]},{workspaceId:"b",title:"项目 B",sessionIds:["two"]}],archivedSessionIds:["old"]};
 const calls=[]; let failNext=true;
 const props = {sessionStore:source({byId:Object.fromEntries(["one","two","old"].map(id => [id,{id,title:id,updatedAt:1}]))}),workspaceStore:source(state),archivedSessionMetadata:async()=>({items:[]}),archiveSessions:async ids=>{calls.push(ids);if(failNext){failNext=false;throw new Error("写入失败");}state.archivedSessionIds=[...state.archivedSessionIds,...ids];return {archivedSessionIds:state.archivedSessionIds,archivedSessionIdsAdded:ids};},t:key=>key};
 const render=()=>{cursor=0;return client.__test.ArchivedSessionsSection(props);};
 const nodes=(node)=>Array.isArray(node)?node.flatMap(nodes):node?.props?[node,...nodes(node.props.children)]:[];
 let tree=render();
 const tabs=()=>nodes(tree).find(n=> (n.props?.label==="archives.title" || n.props?.["aria-label"]==="archives.title") && typeof n.props.onChange==="function" && (n.props.items || n.props.options));
 const tab=(name)=>({ props: { onClick: () => tabs().props.onChange(name), "aria-selected": tabs().props.value===name } });
 assert.equal(tab("archived").props["aria-selected"],true);
 assert.equal(nodes(tree).some(n=>n.type==="header" && nodes(n.props.children).some(child=>child.props.role==="tablist")),false,"归档页签不得被 Codex UI 的 header [role=tablist] 会话顶栏适配器命中");
 assert.equal(nodes(tree).some(n=>n.props.children==="archives.restoreAll"),false);
 tab("unarchived").props.onClick();tree=render();
 assert.equal(tab("unarchived").props["aria-selected"],true);
 assert.equal(nodes(tree).some(n=>n.props.children==="archives.restoreAll"),false);
 for(const row of nodes(tree).filter(n=>n.props?.className==="dsham_settingsRow")) nodes(row).find(n=>n.props.label && n.props.onChange).props.onChange({target:{checked:true}});
 tree=render();
 let toolbar=nodes(tree).find(n=>n.props.onToggle);
 assert.equal(toolbar.props.selectedCount,2);
 const search=nodes(tree).find(n=>n.props.type==="search");
 search.props.onChange({target:{value:"one"}});tree=render();
 toolbar=nodes(tree).find(n=>n.props.onToggle);
 assert.equal(toolbar.props.hiddenCount,1);
 toolbar.props.onArchive();tree=render();
 const dialog=nodes(tree).find(n=>n.props.open===true && n.props.description==="archives.archiveSelectedDesc");
 assert.ok(dialog);
 const confirmButton=nodes(dialog.props.footer).find(n=>n.props.children==="archives.archiveSelected");
 assert.equal(typeof confirmButton.props.onClick,"function","归档确认按钮可以提交");
 const submit=confirmButton.props.onClick;
 await Promise.all([submit(),submit()]);
 tree=render(); assert.equal(calls.length,1,"重复提交只发送一次请求");
 toolbar=nodes(tree).find(n=>n.props.onToggle);
 assert.equal(toolbar.props.selectedCount,2,"失败后保留跨筛选选择");
 assert.ok(nodes(tree).some(n=>n.props.role==="alert"));
 const retry=nodes(tree).find(n=>n.props.open===true && n.props.description==="archives.archiveSelectedDesc");
 assert.ok(retry,"失败后保留原确认框，可直接重试");
 assert.ok(nodes(retry.props.children).some(n=>n.props.role==="alert"),"错误在弹窗内显示");
 await nodes(retry.props.footer).find(n=>n.props.children==="archives.archiveSelected").props.onClick();
 tree=render();assert.deepEqual(calls,[["one","two"],["one","two"]]);
 assert.equal(tab("archived").props["aria-selected"],true,"批量归档成功后切到已归档页");
 assert.equal(nodes(tree).filter(n=>n.props?.className==="dsham_settingsRow").length,3);
 assert.ok(nodes(tree).some(n=>n.props.role==="status" && n.props.children==="archives.archiveSuccess"));
 state.archivedSessionIds=["old"];
 tab("unarchived").props.onClick();tree=render();
 assert.equal(nodes(tree).some(n=>n.props.role==="status" && n.props.children==="archives.archiveSuccess"),false,"切换页签清除上次成功提示");
 await nodes(tree).find(n=>n.props["aria-label"]==="archives.archiveSelected").props.onClick();tree=render();
 assert.equal(nodes(tree).some(n=>n.props.open===true),false,"单条归档直接提交，无需确认");
 assert.deepEqual(calls.at(-1),["one"]);
 state.archivedSessionIds=["old","one","two"];tree=render();
 tab("archived").props.onClick();tree=render();
 assert.equal(nodes(tree).find(n=>n.props.onToggle).props.selectedCount,0);
 assert.equal(nodes(tree).filter(n=>n.props?.className==="dsham_settingsRow").length,3);
 // 项目菜单作用于整个项目，不被标题搜索缩小；未分组采用相同规则。
 for (const ungrouped of [false,true]) {
  state.archivedSessionIds=["old"];
  state.items=ungrouped?[]:[{workspaceId:"a",title:"项目 A",sessionIds:["one","two"]}];
  tab("unarchived").props.onClick();tree=render();
  nodes(tree).find(n=>n.props.type==="search").props.onChange({target:{value:"one"}});tree=render();
  const actions=nodes(tree).find(n=>n.props.group && n.props.onArchive);
  assert.ok(actions,"未归档项目与未分组均提供更多菜单");
  const menu=actions.type(actions.props);
  assert.deepEqual(menu.props.items.map(item=>item.id),["archive"]);
  assert.equal(menu.props.items[0].danger,true);
  menu.props.onSelect("archive");tree=render();
  const groupDialog=nodes(tree).find(n=>n.props.open===true && n.props.description===(ungrouped?"archives.archiveUngroupedDesc":"archives.archiveProjectDesc"));
  assert.ok(groupDialog,"确认框说明整个分组的范围");
  await nodes(groupDialog.props.footer).find(n=>n.props.children==="archives.archiveSelected").props.onClick();
  assert.deepEqual(calls.at(-1),["one","two"],"搜索隐藏的项目会话也应归档");
  tree=render();tab("archived").props.onClick();tree=render();
 }

});

test("归档处理完成后不等列表刷新就关闭确认框", async () => {
	const values = []; let cursor = 0;
	const hooks = { ...statics.react,
		useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
		useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], value => { values[i] = typeof value === "function" ? value(values[i]) : value; }]; },
		useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; },
		useMemo: fn => fn(), useEffect: () => {}
	};
	const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
	let releaseRefresh;
	const props = {
		sessionStore: source({ byId: { one: { id: "one", title: "one", updatedAt: 1 } } }),
		workspaceStore: source({ items: [{ workspaceId: "a", title: "项目 A", sessionIds: ["one"] }], archivedSessionIds: [] }),
		archivedSessionMetadata: async () => ({ items: [] }),
		organizeBatch: async (_kind, _ids, options) => {
			options.onProgress({ total: 1, done: 1, succeeded: 1, skipped: 0, failed: 0 });
			await new Promise(resolve => { releaseRefresh = resolve; });
			return { succeeded: ["one"], skipped: [], failures: [], remaining: [], refreshError: null };
		},
		t: key => key
	};
	const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
	let tree;
	const render = () => { cursor = 0; tree = client.__test.ArchivedSessionsSection(props); };
	render();
	const tabs = () => nodes(tree).find(node => (node.props?.label === "archives.title" || node.props?.["aria-label"] === "archives.title") && typeof node.props.onChange === "function" && (node.props.items || node.props.options));
	tabs().props.onChange("unarchived");
	render();
	nodes(tree).find(node => typeof node.props?.onChange === "function" && typeof node.props.checked === "boolean").props.onChange({ target: { checked: true } });
	render();
	nodes(tree).find(node => node.props.onArchive).props.onArchive();
	render();
	const dialog = () => nodes(tree).find(node => node.props.open === true && node.props.description === "archives.archiveSelectedDesc");
	assert.ok(dialog(), "确认前应打开归档确认框");
	const pending = nodes(dialog().props.footer).find(node => node.props.children === "archives.archiveSelected").props.onClick();
	await Promise.resolve();
	render();
	assert.equal(dialog(), undefined, "处理完成后必须关闭确认框，不能等列表刷新");
	releaseRefresh();
	await pending;
});

test("整理页收藏、闲置预览、部分失败重试及撤回形成完整闭环", async () => {
  const values = []; let cursor = 0;
  const hooks = { ...statics.react,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], next => { values[i] = typeof next === "function" ? next(values[i]) : next; }]; },
    useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; },
    useMemo: fn => fn(), useEffect: () => {}
  };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  const state = { items: [], archivedSessionIds: ["previous"] };
  const sessionState = { byId: Object.fromEntries(["a", "b", "c", "protected", "previous"].map(id => [id, { id, title: id, updatedAt: 1 }])) };
  const favorites = new Set(["protected"]), calls = [];
  let failOnce = true;
  const favoriteSessions = async () => ({ favoriteSessionIds: [...favorites] });
  const props = {
    sessionStore: source(sessionState), workspaceStore: source(state), archivedSessionMetadata: async () => ({ items: [] }),
    favoriteSessions, setSessionFavorite: async ({ sessionId, favorite }) => { if (favorite) favorites.add(sessionId); else favorites.delete(sessionId); return favoriteSessions(); },
    organizeBatch: createSessionOrganizer({
      workspaces: source(state), sessions: source(sessionState), getFavorites: favoriteSessions, currentSessionId,
      archive: async id => { calls.push(id); if (id === "b" && failOnce) { failOnce = false; throw new Error("测试写入失败"); } state.archivedSessionIds = [...state.archivedSessionIds, id]; },
      restore: async id => { state.archivedSessionIds = state.archivedSessionIds.filter(value => value !== id); return state; }
    }), t: key => key
  };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  let tree;
  const render = () => { cursor = 0; tree = client.__test.ArchivedSessionsSection(props); };
  const panel = () => nodes(tree).find(node => node.type?.name === "OrganizerPanel");
  const tab = name => { const control = nodes(tree).find(node => (node.props?.items || node.props?.options)?.some?.(option => option.value === "archived") && typeof node.props.onChange === "function"); return { props: { onClick: () => control.props.onChange(name) } }; };
  render();
  await panel().props.onReload(); render();
  assert.equal(panel().props.ready, true);
  const filter = nodes(tree).find(node => node.props.id === "dsham-favorite-filter");
  assert.deepEqual(filter.props.options.map(option => option.value), ["all", "favorites"]);
  const searchNodes = nodes(nodes(tree).find(node => node.props.className === "dsham_settingsSearch"));
  assert.ok(searchNodes.findIndex(node => node.props?.id === "dsham-favorite-filter") < searchNodes.findIndex(node => node.props?.id === "dsham-search-scope"), "只看收藏在仅标题前面");
  const menuNode = nodes(tree).find(node => node.type?.name === "ArchivedSessionMenu");
  assert.ok(menuNode, "已归档行通过更多菜单提供恢复打开和删除");
  const menu = menuNode.type(menuNode.props);
  assert.deepEqual(menu.props.items.map(item => item.id), ["restoreOpen", "copyId", "delete"]);
  assert.equal(menu.props.items.at(-1).danger, true);
  menu.props.onSelect("delete"); render();
  const deleteDialog = nodes(tree).find(node => node.props.open === true);
  assert.ok(deleteDialog, "删除菜单先打开确认框");
  deleteDialog.props.onClose(); render();
  const groupToggle = () => nodes(tree).find(node => node.props.className === "dsham_groupToggle");
  groupToggle().props.onClick(); render();
  assert.equal(nodes(tree).filter(node => node.props?.className === "dsham_settingsRow").length, 0);
  assert.equal(groupToggle().props["aria-expanded"], false);
  groupToggle().props.onClick(); render();
  assert.equal(nodes(tree).filter(node => node.props?.className === "dsham_settingsRow").length, 1);
  tab("unarchived").props.onClick(); render();
  assert.equal(panel().props.count, 3, "收藏不参与闲置归档");
  const rowActions = nodes(tree).find(node => node.props.className === "dsham_settingsActions").props.children;
  assert.deepEqual(rowActions.filter(Boolean).map(node => node.props.title), ["organizer.favorite", "archives.archiveSelected"]);
  assert.ok(rowActions.filter(Boolean).every(node => typeof node.props.children !== "string"), "右侧只显示图标");
  const favorite = nodes(tree).find(node => node.props["aria-label"] === "organizer.favoritecommon.separatora");
  await favorite.props.onClick(); render();
  assert.equal(panel().props.count, 2);
  nodes(tree).find(node => node.props.id === "dsham-favorite-filter").props.onChange("favorites"); render();
  assert.equal(nodes(tree).filter(node => node.props?.className === "dsham_settingsRow").length, 2);
  nodes(tree).find(node => node.props.id === "dsham-favorite-filter").props.onChange("all"); render();
  await nodes(tree).find(node => node.props["aria-label"] === "organizer.unfavoritecommon.separatora").props.onClick(); render();
  panel().props.onPreview(); render();
  const dialog = nodes(tree).find(node => node.props.open === true);
  assert.equal(nodes(dialog.props.children).filter(node => node.props?.checked === true).length, 3);
  const confirm = nodes(dialog.props.footer).find(node => node.props.children === "archives.archiveSelected");
  await Promise.all([confirm.props.onClick(), confirm.props.onClick()]); render();
  assert.deepEqual(calls, ["a", "b", "c"]);
  assert.deepEqual(panel().props.result.succeeded, ["a", "c"]);
  assert.deepEqual(panel().props.result.remaining, ["b"]);
  nodes(tree).find(node => (node.props?.items || node.props?.options)?.some?.(option => option.value === "archived")).props.onChange("archived"); render();
  assert.equal(panel().props.result, null, "归档结果不得出现在另一页签");
  nodes(tree).find(node => (node.props?.items || node.props?.options)?.some?.(option => option.value === "archived")).props.onChange("unarchived"); render();
  assert.deepEqual(panel().props.result.remaining, ["b"], "返回原页签仍可重试失败项");
  assert.equal(panel().props.undoCount, 2);
  await panel().props.onRetry(); await tick(); render();
  assert.deepEqual(calls, ["a", "b", "c", "b"]);
  assert.equal(panel().props.undoCount, 3);
  await panel().props.onUndo(); render();
  assert.deepEqual(state.archivedSessionIds, ["previous"]);
  assert.equal(panel().props.undoCount, 0);
  assert.deepEqual([...favorites], ["protected"]);
  // 撤回后可连续一键归档，保留结果及撤回，不打开普通确认框。
  const rowClick = nodes(tree).find(node => node.props["aria-label"] === "archives.archiveSelected").props.onClick;
  await Promise.all([rowClick(), rowClick()]); render();
  assert.equal(nodes(tree).some(node => node.props.open === true), false);
  assert.deepEqual(panel().props.result.succeeded, ["a"]);
  assert.equal(panel().props.undoCount, 1);
  await nodes(tree).find(node => node.props["aria-label"] === "archives.archiveSelected").props.onClick(); render();
  assert.deepEqual(panel().props.result.succeeded, ["b"]);
  assert.equal(nodes(tree).some(node => node.props.open === true), false);
  await panel().props.onUndo(); render();
  assert.equal(state.archivedSessionIds.includes("b"), false);
  let stopped = 0;
  props.organizeBatch = async (_kind, ids) => ({ succeeded: [], skipped: [], failures: [{ sessionId: ids[0], message: `cannot archive session '${ids[0]}': the session is active (turn)` }], remaining: ids });
  props.archiveSession = async (_id, options) => { assert.equal(options.stopActivity, true); stopped++; };
  render();
  await nodes(tree).find(node => node.props["aria-label"] === "archives.archiveSelected").props.onClick(); render();
  const stopDialog = nodes(tree).find(node => node.props.open === true && node.props.title === "archiveActive.title");
  assert.ok(stopDialog, "运行中的会话仍须确认停止活动");
  assert.equal(stopped, 0, "确认前不能停止运行");
  await nodes(stopDialog.props.footer).find(node => node.props.children === "archiveActive.confirm").props.onClick();
  assert.equal(stopped, 1);

});

test("Issue88 built settings page detects after mount, connects rebuild/retry/refresh and disposes pending work", async () => {
  const values = []; let cursor = 0, writes = 0; const effects = [], cleanups = [];
  const hooks = { ...statics.react,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], next => { writes++; values[i] = typeof next === "function" ? next(values[i]) : next; }]; },
    useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; },
    useMemo: fn => fn(),
    useEffect: (fn, deps) => { const i = cursor++; if (!values[i] || !deps || deps.some((v, n) => v !== values[i][n])) { values[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } }
  };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  const candidates = ['a', 'b'].map(sessionId => ({ sessionId, identity: sessionId }));
  let fail = true, refreshes = 0, diagnoses = 0; const calls = [];
  const props = { sessionStore: source({ byId: {} }), workspaceStore: source({ items: [], archivedSessionIds: [] }),
    archivedSessionMetadata: async () => ({ items: [] }), t: key => key, organizeBatch: async () => ({ succeeded: [], skipped: [], failures: [], remaining: [] }),
    diagnoseSessionCaches: async () => { diagnoses++; return { count: candidates.length, items: [...candidates] }; },
    rebuildSessionCaches: async ({ items }) => { const id = items[0].sessionId; calls.push(id); if (id === 'b' && fail) return { rebuiltSessionIds: [], skippedSessionIds: [], failures: [{ sessionId: id, message: 'synthetic error' }] }; candidates.splice(candidates.findIndex(c => c.sessionId === id), 1); return { rebuiltSessionIds: [id], skippedSessionIds: [], failures: [] }; },
    refreshCacheLists: async () => { refreshes++; }
  };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  let tree; const render = () => { cursor = 0; tree = client.__test.ArchivedSessionsSection(props); while (effects.length) effects.shift()(); };
  const panel = () => nodes(tree).find(node => node.type?.name === 'OrganizerPanel');
  render(); await tick(); render(); assert.equal(panel().props.cacheCount, 2); assert.equal(calls.length, 0);
  await panel().props.onRebuildCaches(); render(); assert.deepEqual(calls, ['a', 'b']); assert.equal(refreshes, 1); assert.equal(panel().props.cacheCount, 1);
  assert.equal(panel().props.cacheRepair.result.failures.length, 1);
  fail = false; await panel().props.onRetryCaches(); render(); assert.deepEqual(calls, ['a', 'b', 'b']); assert.equal(panel().props.cacheCount, 0);
  await panel().props.onReloadCaches(); render(); assert.equal(refreshes, 3); assert.ok(diagnoses >= 3);
  let rejectRefresh;
  props.refreshCacheLists = () => new Promise((_resolve, reject) => { rejectRefresh = reject; });
  render(); await tick(); render();
  const refreshing = panel().props.onReloadCaches();
  for (const cleanup of cleanups) cleanup?.();
  const beforeCleanup = writes; rejectRefresh(new Error('late refresh failure')); await refreshing;
  assert.equal(writes, beforeCleanup, 'unmounted refresh failure must not update state');
});

test("删除确认框显示失败原因、允许重试，并阻止重复提交", async () => {
  const values = []; let cursor = 0;
  const hooks = { ...statics.react,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], next => { values[i] = typeof next === "function" ? next(values[i]) : next; }]; },
    useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; },
    useMemo: fn => fn(), useEffect: () => {}
  };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  let calls = 0, rejectDelete, resolveDelete;
  const props = {
    sessionStore: source({ byId: { a: { id: "a", title: "a" } } }),
    workspaceStore: source({ items: [], archivedSessionIds: ["a"] }),
    archivedSessionMetadata: async () => ({ items: [] }),
    deleteSession: () => { calls++; return new Promise((resolve, reject) => { resolveDelete = resolve; rejectDelete = reject; }); },
    deleteArchivedSessions: async () => { throw new Error("batch backend failed"); },
    t: (key, args) => args?.detail ? `${key}: ${args.detail}` : key
  };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  let tree;
  const render = () => { cursor = 0; tree = client.__test.ArchivedSessionsSection(props); };
  const dialog = () => nodes(tree).find(node => node.props.open === true && node.props.title === "deleteSession.title");
  const confirm = () => nodes(dialog().props.footer).find(node => node.props.className === "dsham_btnDanger");
  const alerts = () => nodes(dialog().props.children).filter(node => node.props.role === "alert");
  const open = () => { nodes(tree).find(node => node.type?.name === "ArchivedSessionMenu").props.onDelete(); render(); };
  render(); open();
  const click = confirm().props.onClick;
  const pending = click(); await click(); render();
  assert.equal(calls, 1, "同一帧连续点击只发出一次删除请求");
  assert.equal(confirm().props.disabled, true);
  assert.ok(nodes(dialog().props.children).some(node => node.props.role === "status"));
  dialog().props.onClose(); render(); assert.ok(dialog(), "处理中不能关闭确认框");
  rejectDelete(new Error("backend unavailable")); await pending; render();
  assert.equal(alerts()[0].props.children, "deleteSession.failed: backend unavailable");
  assert.equal(confirm().props.disabled, false);
  const retry = confirm().props.onClick(); render();
  assert.equal(alerts().length, 0, "重试清除旧错误");
  resolveDelete(); await retry; render();
  assert.equal(dialog(), undefined, "成功后关闭确认框");
  open(); assert.equal(alerts().length, 0, "再次打开不带上次错误");
  dialog().props.onClose(); render();
  nodes(tree).find(node => node.type?.name === "ArchivedGroupActions").props.onDelete(); render();
  const batchDialog = nodes(tree).find(node => node.props.open === true);
  await nodes(batchDialog.props.footer).find(node => node.props.className === "dsham_btnDanger").props.onClick(); render();
  const failedBatch = nodes(tree).find(node => node.props.open === true);
  assert.equal(nodes(failedBatch.props.children).find(node => node.props.role === "alert").props.children, "deleteSession.failed: batch backend failed");
});

test("归档确认框挂在所属设置页内，普通独立弹窗仍回退到 body", () => {
  const values = []; let cursor = 0;
  const hooks = { ...statics.react,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], next => { values[i] = typeof next === "function" ? next(values[i]) : next; }]; },
    useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; },
    useMemo: fn => fn(), useEffect: () => {}, useCallback: fn => fn,
  };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  const tree = client.__test.ArchivedSessionsSection({ sessionStore: source({ byId: {} }), workspaceStore: source({ items: [], archivedSessionIds: [] }), archivedSessionMetadata: async () => ({ items: [] }), t: key => key });
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  const modal = nodes(tree).find(node => node.type?.name === "SettingsModal");
  const rendered = modal.type(modal.props);
  const anchor = rendered.props.children[0];
  const settings = { className: "dsham_settings" };
  anchor.props.refObject.current = { closest: selector => selector === ".dsham_settings" ? settings : null };
  assert.equal(anchor.props.getContainer(), settings, "弹窗须留在当前设置页受保护的分支内");
  assert.equal(rendered.props.children[1], null, "关闭后不保留可能被设置壳隔离的旧内容");
  anchor.props.refObject.current = { closest: () => null };
  assert.equal(anchor.props.getContainer(), document.body, "没有归档页的独立弹窗保留 body 入口");
});

test("归档发现入口提供组合日期筛选及只读预览", async () => {
  const values = []; let cursor = 0;
  const hooks = { ...statics.react, useSyncExternalStore: (_s, get) => get(), useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], next => { values[i] = typeof next === "function" ? next(values[i]) : next; }]; }, useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; }, useMemo: fn => fn(), useEffect: () => {} };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  const props = { sessionStore: source({ byId: { a: { id: "a", title: "九月", updatedAt: new Date(2026, 8, 20).getTime() }, b: { id: "b", title: "八月", updatedAt: new Date(2026, 7, 20).getTime() } } }), workspaceStore: source({ items: [], archivedSessionIds: ["a", "b"] }), archivedSessionMetadata: async () => ({ items: [] }), previewArchivedSession: async () => ({}), searchArchivedContent: async () => ({ items: [], failures: [] }), t: (key, args) => key === "archives.sessionCount" ? String(args.n) : key };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  const render = () => { cursor = 0; return client.__test.ArchivedSessionsSection(props); };
  let tree = render();
  const filters = nodes(tree).find(n => n.type?.name === "DiscoveryFilters");
  assert.ok(filters, "日期筛选应接入真实设置页");
  const searchRow = nodes(tree).find(n => n.props.className === "dsham_settingsSearch");
  assert.ok(nodes(searchRow).some(n => n.type?.name === "ArchiveProjectSelect" && n.props["aria-label"] === "discovery.scope"), "搜索框左侧常驻查找范围切换");
  assert.ok(nodes(searchRow).includes(filters), "日期筛选整合进单行工具栏");
  assert.ok(nodes(searchRow).some(n => n.props.id === "dsham-sort-filter"), "排序图标按钮整合进单行工具栏");
  filters.props.onFrom("2026-09-01"); tree = render();
  assert.equal(nodes(tree).filter(n => n.props?.className === "dsham_settingsRow").length, 1);
  assert.equal(nodes(tree).find(n => n.props.className === "dsham_settingsCount").props.children, "1", "日期筛选后的数量必须与可见会话一致");
  const menuNode = nodes(tree).find(n => n.type?.name === "ArchivedSessionMenu");
  const menu = menuNode.type(menuNode.props);
  assert.deepEqual(menu.props.items.map(i => i.id), ["preview", "restoreOpen", "copyId", "delete"]);
  await menuNode.props.onCopyId(); tree = render();
  assert.equal(nodes(tree).find(n => n.props.role === "alert").props.children, "copy.unavailable");
  menu.props.onSelect("preview"); tree = render();
  assert.ok(nodes(tree).some(n => n.props.open && n.props.title === "九月"), "预览弹窗应打开且仍保持归档列表");
  nodes(tree).find(n => (n.props?.items || n.props?.options)?.some?.(option => option.value === "archived")).props.onChange("unarchived"); tree = render();
  assert.equal(nodes(tree).some(n => n.props.open), false, "未主动关闭预览，切页签也应关闭");
  nodes(tree).find(n => (n.props?.items || n.props?.options)?.some?.(option => option.value === "archived")).props.onChange("archived"); tree = render();
  assert.equal(nodes(tree).some(n => n.props.open), false, "切回已归档不能重新打开预览");
  const reopenedMenu = nodes(tree).find(n => n.type?.name === "ArchivedSessionMenu");
  reopenedMenu.type(reopenedMenu.props).props.onSelect("preview"); tree = render();
  assert.ok(nodes(tree).some(n => n.props.open), "用户主动打开仍然可用");
  nodes(tree).find(n => n.props.open).props.onClose(); tree = render();
  assert.equal(nodes(tree).some(n => n.props.open), false);
  nodes(tree).find(n => n.type?.name === "DiscoveryFilters").props.onClear(); tree = render();
  assert.equal(nodes(tree).filter(n => n.props?.className === "dsham_settingsRow").length, 2);
  nodes(tree).find(n => (n.props?.items || n.props?.options)?.some?.(option => option.value === "archived")).props.onChange("unarchived"); tree = render();
  assert.ok(nodes(tree).some(n => n.props.id === 'dsham-search-scope'), '未归档同样提供标题与正文范围');
  assert.ok(nodes(tree).find(n => n.props.id === 'dsham-sort-filter').props.options.some(option => option.value === 'created'), '未归档同样支持创建时间排序');
});

test("批量删除进行中不再重读剩余会话的详情和创建时间", async () => {
  const slots = [];
  let cursor = 0;
  let effects = [];
  const hooks = {
    ...statics.react,
    useSyncExternalStore: (_subscribe, get) => get(),
    useState: initial => { const i = cursor++; if (!(i in slots)) slots[i] = { value: typeof initial === "function" ? initial() : initial }; return [slots[i].value, next => { slots[i].value = typeof next === "function" ? next(slots[i].value) : next; }]; },
    useRef: initial => { const i = cursor++; return slots[i] ??= { current: initial }; },
    useMemo: fn => fn(),
    useEffect(fn, deps) {
      const i = cursor++;
      const previous = slots[i];
      const changed = !previous || deps == null || previous.deps == null || deps.length !== previous.deps.length || deps.some((value, index) => !Object.is(value, previous.deps[index]));
      if (changed) effects.push(() => { previous?.cleanup?.(); const cleanup = fn(); slots[i] = { deps, cleanup: typeof cleanup === "function" ? cleanup : undefined }; });
    }
  };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  const ids = ["a", "b", "c"];
  const state = { items: [], archivedSessionIds: [...ids] };
  const sessionState = { byId: Object.fromEntries(ids.map(id => [id, { id, title: id, updatedAt: 1 }])) };
  let metadataCalls = 0;
  let deleting = false;
  let metadataDuring = 0;
  let deleteCalls = 0;
  const props = {
    sessionStore: source(sessionState),
    workspaceStore: source(state),
    archivedSessionMetadata: async () => { metadataCalls += 1; if (deleting) metadataDuring += 1; return { items: [] }; },
    organizeBatch: async kind => {
      throw new Error(`批量删除必须走宿主作用域接口，不得再经过 organizeBatch：${kind}`);
    },
    deleteArchivedSessions: async target => {
      deleteCalls += 1;
      const deletedSessionIds = [];
      for (const id of target.sessionIds) {
        state.archivedSessionIds = state.archivedSessionIds.filter(value => value !== id);
        delete sessionState.byId[id];
        deletedSessionIds.push(id);
        render();
      }
      return {
        requestedSessionIds: [...target.sessionIds],
        deletedSessionIds,
        skippedSessionIds: [],
        failures: [],
      };
    },
    t: key => key
  };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  let tree;
  const render = () => {
    cursor = 0;
    tree = client.__test.ArchivedSessionsSection(props);
    const pending = effects;
    effects = [];
    pending.forEach(run => run());
  };
  const previousWindow = globalThis.window;
  const listeners = new EventTarget();
  globalThis.window = { addEventListener: listeners.addEventListener.bind(listeners), removeEventListener: listeners.removeEventListener.bind(listeners) };
  try {
    render();
    assert.equal(metadataCalls, 1);
    const boxes = () => nodes(tree).filter(node => node.props.label === "archives.selectSession");
    boxes()[0].props.onChange({ target: { checked: true } });
    render();
    boxes()[1].props.onChange({ target: { checked: true } });
    render();
    const toolbar = () => nodes(tree).find(node => typeof node.props.onToggle === "function" && typeof node.props.onDelete === "function");
    toolbar().props.onDelete();
    render();
    const dialog = nodes(tree).find(node => node.props.open === true && node.props.title === "archives.deleteSelectedTitle");
    assert.ok(dialog, "确认删除后才开始清理");
    deleting = true;
    await nodes(dialog.props.footer).find(node => node.props.children === "archives.deleteSelectedConfirm").props.onClick();
    assert.equal(deleteCalls, 1, "两个会话的批量删除只允许一次宿主调用");
    assert.equal(metadataDuring, 0, "删除过程中不能按剩余归档名单重读创建时间");
    deleting = false;
    render();
    assert.equal(metadataCalls, 2, "删除结束后只补读一次创建时间");
  } finally {
    globalThis.window = previousWindow;
  }
});

test("已归档设置页忽略 blank 空白会话且分组恢复与删除不波及同组隐藏会话", async () => {
  const slots = [];
  let cursor = 0;
  const hooks = {
    ...statics.react,
    useSyncExternalStore: (_subscribe, get) => get(),
    useState: initial => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], next => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
    useRef: initial => {
      const i = cursor++;
      return slots[i] ??= { current: initial };
    },
    useMemo: fn => fn(),
    useEffect: () => {}
  };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  const restoreBatches = [];
  const deleteTargets = [];
  const props = {
    sessionStore: source({
      byId: {
        keep: { id: "keep", title: "真实会话", updatedAt: 10 },
        blankInGroup: { id: "blankInGroup", title: "Mnemon · Idle review", blank: true, updatedAt: 20 },
        blankUngrouped: { id: "blankUngrouped", title: "Mnemon · Idle review", blank: true, updatedAt: 30 }
      }
    }),
    workspaceStore: source({
      items: [{ workspaceId: "w1", title: "proj-a", sessionIds: ["keep", "blankInGroup"] }],
      archivedSessionIds: ["keep", "blankInGroup", "blankUngrouped"]
    }),
    archivedSessionMetadata: async () => ({ items: [] }),
    organizeBatch: async (kind, ids) => {
      restoreBatches.push({ kind, ids });
      return { succeeded: [...ids], skipped: [], failures: [], remaining: [], refreshError: null };
    },
    deleteArchivedSessions: async target => {
      deleteTargets.push(target);
      const ids = target.scope === "sessions" ? target.sessionIds : [];
      return { requestedSessionIds: ids, deletedSessionIds: ids, skippedSessionIds: [], failures: [] };
    },
    t: (key, args) => args?.n !== undefined ? `${key}:${args.n}` : key
  };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  let tree;
  const render = () => {
    cursor = 0;
    tree = client.__test.ArchivedSessionsSection(props);
  };
  render();

  assert.equal(nodes(tree).filter(node => node.props?.className === "dsham_settingsRow").length, 1, "已归档页签只渲染真实非空会话");
  assert.deepEqual(nodes(tree).filter(node => node.props?.className === "dsham_settingsGroupTitle").map(node => nodes(node).filter(n => typeof n.props?.children === "string").map(n => n.props.children).join("")), ["proj-a"], "仅含 blank 会话的未分组不得显示");
  assert.equal(nodes(tree).find(node => node.props?.className === "dsham_settingsCount")?.props.children, "archives.sessionCount:1");

  const actions = nodes(tree).find(node => node.type?.name === "ArchivedGroupActions");
  await actions.props.onRestore();
  render();
  assert.deepEqual(restoreBatches, [{ kind: "restore", ids: ["keep"] }], "分组恢复不得附带同组 blank 空白会话");

  actions.props.onDelete();
  render();
  const dialog = nodes(tree).find(node => node.props?.open === true);
  assert.ok(dialog, "点击分组删除应弹出确认框");
  assert.equal(dialog.props.title, "archives.deleteProjectTitle", "分组存在隐藏会话时仍保留项目级确认标题");
  assert.equal(dialog.props.description, "archives.deleteProjectDesc:1", "删除确认人数须与可见归档会话数一致并保留项目语义");
  await nodes(dialog.props.footer).find(node => node.props?.className === "dsham_btnDanger").props.onClick();
  assert.deepEqual(deleteTargets, [{ scope: "sessions", sessionIds: ["keep"] }], "分组包含隐藏 blank 会话时，删除目标须限定在可见/未加载会话 ID 内");
});

test("批量删除进行中不重复触发缓存与孤儿诊断，显示进度并在删除返回后立即关闭弹窗、后台补报刷新错误", async () => {
  const slots = [];
  let cursor = 0;
  let effects = [];
  const cleanups = [];
  let writes = 0;
  const hooks = {
    ...statics.react,
    useSyncExternalStore: (_subscribe, get) => get(),
    useState: initial => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { value: typeof initial === "function" ? initial() : initial };
      return [slots[i].value, next => { writes += 1; slots[i].value = typeof next === "function" ? next(slots[i].value) : next; }];
    },
    useRef: initial => {
      const i = cursor++;
      return slots[i] ??= { current: initial };
    },
    useMemo: fn => fn(),
    useEffect(fn, deps) {
      const i = cursor++;
      const previous = slots[i];
      const changed = !previous || deps == null || previous.deps == null || deps.length !== previous.deps.length || deps.some((value, index) => !Object.is(value, previous.deps[index]));
      if (changed) effects.push(() => { previous?.cleanup?.(); const cleanup = fn(); cleanups[i] = typeof cleanup === "function" ? cleanup : undefined; slots[i] = { deps, cleanup: cleanups[i] }; });
    }
  };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  const ids = ["a", "b", "c"];
  const state = { items: [], archivedSessionIds: [...ids] };
  const sessionState = { byId: Object.fromEntries(ids.map(id => [id, { id, title: id, updatedAt: 1 }])) };
  let deleting = false;
  let cacheCalls = 0;
  let cacheCallsDuring = 0;
  let orphanCalls = 0;
  let orphanCallsDuring = 0;
  let releaseDelete;
  let capturedOptions;
  const props = {
    sessionStore: source(sessionState),
    workspaceStore: source(state),
    archivedSessionMetadata: async () => ({ items: [] }),
    organizeBatch: async () => ({ succeeded: [], skipped: [], failures: [], remaining: [] }),
    diagnoseSessionCaches: async () => {
      cacheCalls += 1;
      if (deleting) cacheCallsDuring += 1;
      return { count: 0, items: [] };
    },
    rebuildSessionCaches: async () => ({ rebuiltSessionIds: [], skippedSessionIds: [], failures: [] }),
    refreshCacheLists: async () => {},
    diagnoseOrphanSubagents: async () => {
      orphanCalls += 1;
      if (deleting) orphanCallsDuring += 1;
      return { count: 0, items: [], totalSizeBytes: 0 };
    },
    deleteArchivedSessions: async (target, options) => {
      capturedOptions = options;
      await new Promise(resolve => { releaseDelete = resolve; });
      return {
        requestedSessionIds: [...target.sessionIds],
        deletedSessionIds: [...target.sessionIds],
        skippedSessionIds: [],
        failures: [],
      };
    },
    t: key => key
  };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  let tree;
  const render = () => {
    cursor = 0;
    tree = client.__test.ArchivedSessionsSection(props);
    const pending = effects;
    effects = [];
    pending.forEach(run => run());
  };
  const previousWindow = globalThis.window;
  const listeners = new EventTarget();
  globalThis.window = { addEventListener: listeners.addEventListener.bind(listeners), removeEventListener: listeners.removeEventListener.bind(listeners) };
  try {
    render();
    await tick();
    render();
    const boxes = () => nodes(tree).filter(node => node.props.label === "archives.selectSession");
    boxes()[0].props.onChange({ target: { checked: true } });
    render();
    boxes()[1].props.onChange({ target: { checked: true } });
    render();
    const toolbar = () => nodes(tree).find(node => typeof node.props.onToggle === "function" && typeof node.props.onDelete === "function");
    toolbar().props.onDelete();
    render();
    const dialog = () => nodes(tree).find(node => node.props.open === true && node.props.title === "archives.deleteSelectedTitle");
    assert.ok(dialog(), "确认前应打开批量删除确认框");
    deleting = true;
    const pendingDelete = nodes(dialog().props.footer).find(node => node.props.children === "archives.deleteSelectedConfirm").props.onClick();
    render();

    const busyDialog = dialog();
    assert.ok(busyDialog, "删除 RPC 尚未完成时确认框仍保持打开");
    const status = nodes(busyDialog.props.children).find(node => node.props?.role === "status");
    assert.ok(status, "删除中应显示状态区");
    assert.ok(nodes(status).some(node => node.type === "progress" && node.props.value === undefined), "批量删除等待期间应显示不确定进度条");

    // 模拟宿主在批量删除中逐条推送 archivedSessionIds 变更
    for (const removedId of ["a", "b"]) {
      state.archivedSessionIds = state.archivedSessionIds.filter(value => value !== removedId);
      delete sessionState.byId[removedId];
      render();
      await tick();
    }
    assert.equal(cacheCallsDuring, 0, "批量删除进行中不得反复触发缓存诊断");
    assert.equal(orphanCallsDuring, 0, "批量删除进行中不得反复触发孤儿子代理诊断");

    const cacheBeforeEnd = cacheCalls;
    const orphanBeforeEnd = orphanCalls;
    deleting = false;
    releaseDelete();
    await pendingDelete;
    render();

    assert.equal(dialog(), undefined, "删除 RPC 返回后必须立即关闭确认框，不能等后台列表刷新");
    assert.equal(toolbar().props.busy, false, "弹窗关闭后界面忙碌状态必须立即复位");
    await tick();
    assert.equal(cacheCalls, cacheBeforeEnd + 1, "删除结束后只补跑一次缓存诊断");
    assert.equal(orphanCalls, orphanBeforeEnd + 1, "删除结束后只补跑一次孤儿子代理诊断");

    assert.equal(typeof capturedOptions?.onRefreshError, "function", "confirmDelete 必须透传后台刷新错误回调");
    capturedOptions.onRefreshError("list refresh timed out");
    render();
    const panel = nodes(tree).find(node => node.type?.name === "OrganizerPanel");
    assert.equal(panel.props.result?.refreshError, "list refresh timed out", "后台列表刷新失败后应非阻断补报刷新错误");

    for (const cleanup of cleanups) cleanup?.();
    const writesAfterUnmount = writes;
    capturedOptions.onRefreshError("late refresh error after unmount");
    assert.equal(writes, writesAfterUnmount, "页面卸载后的迟到刷新错误不得更新状态");
  } finally {
    globalThis.window = previousWindow;
  }
});

test("缓存重建结束使 busy 复位时，归档列表未变不再多跑缓存诊断或孤儿诊断", async () => {
  const values = []; let cursor = 0; let effects = []; const cleanups = [];
  const hooks = { ...statics.react,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], next => { values[i] = typeof next === "function" ? next(values[i]) : next; }]; },
    useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; },
    useMemo: fn => fn(),
    useEffect: (fn, deps) => { const i = cursor++; const prev = values[i]; const changed = !prev || !deps || deps.some((d, j) => !Object.is(d, prev[j])); if (changed) { values[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } }
  };
  const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
  const tick = () => new Promise(resolve => setTimeout(resolve, 10));
  let cacheCalls = 0, orphanCalls = 0;
  const props = {
    sessionStore: source({ byId: { a: { id: "a", title: "a", updatedAt: 1 } } }),
    workspaceStore: source({ items: [], archivedSessionIds: ["a"] }),
    archivedSessionMetadata: async () => ({ items: [] }),
    organizeBatch: async () => ({ succeeded: [], skipped: [], failures: [], remaining: [] }),
    diagnoseSessionCaches: async () => { cacheCalls += 1; return { count: 1, items: [{ sessionId: "a", identity: "a" }] }; },
    rebuildSessionCaches: async () => ({ rebuiltSessionIds: ["a"], skippedSessionIds: [], failures: [] }),
    refreshCacheLists: async () => {},
    diagnoseOrphanSubagents: async () => { orphanCalls += 1; return { count: 0, items: [], totalSizeBytes: 0 }; },
    t: key => key,
  };
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
  let tree;
  const render = () => {
    cursor = 0;
    tree = client.__test.ArchivedSessionsSection(props);
    const pending = effects;
    effects = [];
    pending.forEach(run => run());
  };
  render();
  await tick();
  render();
  assert.equal(cacheCalls, 1, "首次挂载只应执行一次缓存诊断");
  assert.equal(orphanCalls, 1, "首次挂载只应执行一次孤儿诊断");

  const panel = () => nodes(tree).find(node => node.type?.name === "OrganizerPanel");
  const rebuilding = panel().props.onRebuildCaches();
  render(); // 让 effect 观测到 busy=true
  await rebuilding;
  render(); // 触发 busy=false 的复位分支
  await tick();
  assert.equal(cacheCalls, 2, "缓存重建结束后只应由 controller.run() 内部诊断一次，不应再被 busy 复位重复触发");
  assert.equal(orphanCalls, 1, "缓存重建不改变归档名单，busy 复位后不应重复触发孤儿诊断");
  for (const cleanup of cleanups) cleanup?.();
});

test("ArchivedSessionsSection: 点击清理已删除工作区弹窗确认并刷新诊断与缓存", async () => {
  const previousWindow = globalThis.window;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const values = []; let cursor = 0; let effects = []; const cleanups = [];
    const hooks = { ...statics.react,
      useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
      useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], next => { values[i] = typeof next === "function" ? next(values[i]) : next; }]; },
      useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; },
      useMemo: fn => fn(),
      useEffect: (fn, deps) => { const i = cursor++; const prev = values[i]; const changed = !prev || !deps || deps.some((d, j) => !Object.is(d, prev[j])); if (changed) { values[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } }
    };
    const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
    const tick = () => new Promise(resolve => setTimeout(resolve, 10));
    let deletedItems = [
      { cwd: "D:\\gone-proj", title: "gone-proj", directoryExists: false, unarchivedCount: 1, archivedCount: 1, hiddenCount: 1, totalCount: 3, hasActive: false, totalSizeBytes: 2048 },
      { cwd: "D:\\local-proj", title: "local-proj", directoryExists: true, unarchivedCount: 1, archivedCount: 0, hiddenCount: 0, totalCount: 1, hasActive: false, totalSizeBytes: 512 },
    ];
    const archivedIds = [];
    let workspaceSnapshot = { items: [{ workspaceId: "w1", title: "w1", path: "D:\\active", sessionIds: [], createdAt: "2026-01-01" }], archivedSessionIds: archivedIds, phase: "ready" };
    let diagnoseCalls = 0, orphanCalls = 0, cacheCalls = 0;
    const cleanedCalls = [];
    let allowActiveFailure = false;
    const props = {
      sessionStore: source({ byId: {} }),
      workspaceStore: { subscribe: () => () => {}, getSnapshot: () => workspaceSnapshot },
      archivedSessionMetadata: async () => ({ items: [] }),
      organizeBatch: async () => ({ succeeded: [], skipped: [], failures: [], remaining: [] }),
      diagnoseSessionCaches: async () => { cacheCalls += 1; return { count: 0, items: [] }; },
      rebuildSessionCaches: async () => ({ rebuiltSessionIds: [], skippedSessionIds: [], failures: [] }),
      refreshCacheLists: async () => {},
      diagnoseOrphanSubagents: async () => { orphanCalls += 1; return { count: 0, items: [], totalSizeBytes: 0 }; },
      diagnoseDeletedWorkspaces: async () => {
        diagnoseCalls += 1;
        return {
          count: deletedItems.length,
          totalSessions: deletedItems.reduce((sum, i) => sum + i.totalCount, 0),
          totalSizeBytes: deletedItems.reduce((sum, i) => sum + i.totalSizeBytes, 0),
          items: deletedItems,
        };
      },
      cleanDeletedWorkspaces: async (input) => {
        cleanedCalls.push(input);
        if (allowActiveFailure) {
          return {
            cleanedCwds: [],
            cleanedSessionIds: [],
            skippedCwds: [],
            failures: [{ cwd: input.cwds[0], message: "raw active text", code: "ACTIVE_SESSION", activeCount: 2 }],
          };
        }
        deletedItems = deletedItems.filter(item => !input.cwds.includes(item.cwd));
        return { cleanedCwds: input.cwds, cleanedSessionIds: ["s1", "s2", "s3"], skippedCwds: [], failures: [] };
      },
      t: (key, values) => values ? `${key}:${JSON.stringify(values)}` : key,
    };
    const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
    let tree;
    const render = () => {
      cursor = 0;
      tree = client.__test.ArchivedSessionsSection(props);
      const pending = effects;
      effects = [];
      pending.forEach(run => run());
    };
    render();
    await tick();
    render();
    assert.equal(diagnoseCalls, 1, "首次挂载诊断一次已删除工作区");

    const panel = nodes(tree).find(node => node.type?.name === "OrganizerPanel");
    assert.equal(panel.props.deletedWorkspaces.count, 2);

    // 先触发批量清理失效目录确认弹窗，验证弹窗正文显式列出全部待清理 cwd 路径
    panel.props.onCleanMissingDeletedWorkspaces([deletedItems[0], { ...deletedItems[1], directoryExists: false }]);
    render();
    const batchModal = nodes(tree).find(node => node.type?.name === "SettingsModal" && node.props.open === true);
    assert.ok(batchModal, "应打开批量清理已失效目录确认弹窗");
    assert.equal(batchModal.props.title, "organizer.deletedWorkspaceConfirmMissingTitle");
    const batchPathContainer = nodes(batchModal.props.children).find(node => node.props?.["data-dsham-deleted-workspace-batch-paths"] === "true");
    assert.ok(batchPathContainer, "批量确认弹窗应显式渲染待清理目录路径列表");
    const renderedPaths = nodes(batchPathContainer).filter(node => node.props?.className === "dsham_deletedWorkspacePath").map(node => node.props.children);
    assert.deepEqual(renderedPaths, ["D:\\gone-proj", "D:\\local-proj"]);
    batchModal.props.onClose();
    render();

    // 触发单条清理先验证 ACTIVE_SESSION 错误按前端文案本地化渲染
    allowActiveFailure = true;
    panel.props.onCleanDeletedWorkspace(deletedItems[0]);
    render();
    const confirmBlockedModal = nodes(tree).find(node => node.type?.name === "SettingsModal" && node.props.open === true);
    assert.ok(confirmBlockedModal);
    await nodes(confirmBlockedModal.props.footer).filter(node => typeof node.props?.onClick === "function").at(-1).props.onClick();
    await tick();
    render();
    const alertNode = nodes(tree).find(node => node.props?.role === "alert");
    assert.ok(alertNode && String(alertNode.props.children).includes("organizer.deletedWorkspaceActiveFailure"), "ACTIVE_SESSION 失败应使用本地化提示键");
    confirmBlockedModal.props.onClose();
    render();

    // 触发单条正常清理打开确认弹窗
    allowActiveFailure = false;
    panel.props.onCleanDeletedWorkspace(deletedItems[0]);
    render();
    const confirmModal = nodes(tree).find(node => node.type?.name === "SettingsModal" && node.props.open === true);
    assert.ok(confirmModal, "应打开已删除工作区清理确认弹窗");
    assert.ok(String(confirmModal.props.title).startsWith("organizer.deletedWorkspaceConfirmTitle"));

    const footerButtons = nodes(confirmModal.props.footer).filter(node => typeof node.props?.onClick === "function");
    const confirmBtn = footerButtons.at(-1);
    await confirmBtn.props.onClick();
    await tick();
    render();

    assert.deepEqual(cleanedCalls, [{ cwds: ["D:\\gone-proj"] }, { cwds: ["D:\\gone-proj"] }]);
    assert.equal(diagnoseCalls, 3, "清理后应重新诊断已删除工作区");
    assert.equal(orphanCalls, 3, "清理后应同步刷新孤儿诊断");
    assert.equal(cacheCalls, 3, "清理后应同步刷新缓存诊断");

    // 仅工作区列表引用变化（模拟官方「删除工作区」移除项目）时，自动重新诊断
    workspaceSnapshot = { ...workspaceSnapshot, items: [] };
    render();
    await tick();
    assert.equal(diagnoseCalls, 4, "工作区列表变化时应自动触发重新诊断");

    for (const cleanup of cleanups) cleanup?.();
  } finally {
    globalThis.window = previousWindow;
  }
});

test("ArchivedSessionsSection: 工作区页签支持筛选恢复已归档工作区及关联/恢复历史目录", async () => {
  const previousWindow = globalThis.window;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const values = []; let cursor = 0; let effects = []; const cleanups = [];
    const hooks = { ...statics.react,
      useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
      useState: initial => { const i = cursor++; if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial; return [values[i], next => { values[i] = typeof next === "function" ? next(values[i]) : next; }]; },
      useRef: initial => { const i = cursor++; return values[i] ??= { current: initial }; },
      useMemo: fn => fn(),
      useEffect: (fn, deps) => { const i = cursor++; const prev = values[i]; const changed = !prev || !deps || deps.some((d, j) => !Object.is(d, prev[j])); if (changed) { values[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } }
    };
    const client = factories.get("@michengai/dsh-archive-manager")(name => name === "react" ? hooks : statics[name]);
    const tick = () => new Promise(resolve => setTimeout(resolve, 10));
    let archivedWsSnapshot = {
      ready: true,
      ids: new Set(["ws-arch"]),
      entries: new Map([["ws-arch", 1700000000000]]),
      list: [{ workspaceId: "ws-arch", archivedAt: 1700000000000 }],
    };
    const unarchivedCalls = [];
    const restoreHistoryCalls = [];
    const props = {
      sessionStore: source({ byId: { s1: { id: "s1", updatedAt: 10, title: "T1", displayTitle: "T1", running: false }, s2: { id: "s2", updatedAt: 20, title: "T2", displayTitle: "T2", running: false } } }),
      workspaceStore: source({
        items: [
          { workspaceId: "ws-arch", title: "Archived Proj", path: "D:\\\\archived-proj", sessionIds: ["s1"], createdAt: "2026-01-01" },
          { workspaceId: "ws-reattach", title: "Readded Proj", path: "D:\\\\readded-proj", sessionIds: ["s2"], createdAt: "2026-01-02" },
        ],
        archivedSessionIds: [],
        phase: "ready",
      }),
      archivedSessionMetadata: async () => ({ items: [] }),
      organizeBatch: async () => ({ succeeded: [], skipped: [], failures: [], remaining: [] }),
      archivedWorkspaceSync: {
        subscribe: () => () => {},
        getSnapshot: () => archivedWsSnapshot,
        unarchive: async (workspaceId) => {
          unarchivedCalls.push(workspaceId);
          archivedWsSnapshot = { ready: true, ids: new Set(), entries: new Map(), list: [] };
          return { archivedWorkspaces: [] };
        },
      },
      diagnoseReattachableWorkspaces: async () => ({
        count: 1,
        totalSessions: 2,
        items: [{ workspaceId: "ws-reattach", cwd: "D:\\\\readded-proj", title: "Readded Proj", unarchivedCount: 2, archivedCount: 0, hiddenCount: 0, totalCount: 2, hasActive: false, totalSizeBytes: 256 }],
      }),
      diagnoseDeletedWorkspaces: async () => ({
        count: 1,
        totalSessions: 1,
        totalSizeBytes: 128,
        items: [{ cwd: "D:\\\\old-proj", title: "old-proj", directoryExists: true, unarchivedCount: 1, archivedCount: 0, hiddenCount: 0, totalCount: 1, hasActive: false, totalSizeBytes: 128 }],
      }),
      cleanDeletedWorkspaces: async () => ({ cleanedCwds: [], cleanedSessionIds: [], skippedCwds: [], failures: [] }),
      restoreWorkspaceHistory: async (input) => {
        restoreHistoryCalls.push(input);
        return { workspaceId: "ws-restored", created: input.cwd === "D:\\\\old-proj", unarchivedWorkspace: false, restoredSessionIds: ["s9"], skippedSessionIds: [] };
      },
      t: (key, values) => values ? `${key}:${JSON.stringify(values)}` : key,
    };
    const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : [];
    let tree;
    const render = () => {
      cursor = 0;
      tree = client.__test.ArchivedSessionsSection(props);
      const pending = effects;
      effects = [];
      pending.forEach(run => run());
    };
    render();
    await tick();
    render();

    const tabs = nodes(tree).find(node => node.props?.items?.some?.(item => item.value === "workspaces"));
    assert.ok(tabs, "SegmentedTabs 必须包含 workspaces 页签");
    assert.equal(tabs.props.items.length, 3);
    tabs.props.onChange("workspaces");
    render();
    await tick();
    render();

    const unarchiveBtn = nodes(tree).find(node => node.props?.["data-dsham-unarchive-workspace"] === "ws-arch");
    assert.ok(unarchiveBtn, "工作区页签应渲染已归档工作区的恢复按钮");
    await unarchiveBtn.props.onClick();
    assert.deepEqual(unarchivedCalls, ["ws-arch"]);

    const reattachBtn = nodes(tree).find(node => node.props?.["data-dsham-reattach-workspace"] === "ws-reattach");
    assert.ok(reattachBtn, "工作区页签应渲染未关联历史会话的重连按钮");
    await reattachBtn.props.onClick();

    const restoreHistBtn = nodes(tree).find(node => node.props?.["data-dsham-restore-history-cwd"] === "D:\\\\old-proj");
    assert.ok(restoreHistBtn, "工作区页签应渲染本地仍在目录的恢复工作区按钮");
    await restoreHistBtn.props.onClick();

    assert.deepEqual(restoreHistoryCalls, [{ cwd: "D:\\\\readded-proj" }, { cwd: "D:\\\\old-proj" }]);

    // 当 restoreWorkspaceHistory 全部附加失败时必须展示错误提示而非“0 条成功”通知
    const failProps = {
      ...props,
      restoreWorkspaceHistory: async (input) => {
        restoreHistoryCalls.push(input);
        return { workspaceId: "ws-reattach", created: false, unarchivedWorkspace: false, restoredSessionIds: [], skippedSessionIds: [], failedSessionIds: ["s9"] };
      },
    };
    render();
    // 用 failProps 重新渲染一次检查失败文案路径
    cursor = 0;
    tree = client.__test.ArchivedSessionsSection(failProps);
    const reattachFailBtn = nodes(tree).find(node => node.props?.["data-dsham-reattach-workspace"] === "ws-reattach");
    assert.ok(reattachFailBtn);
    await reattachFailBtn.props.onClick();
    cursor = 0;
    tree = client.__test.ArchivedSessionsSection(failProps);
    const textDump = JSON.stringify(tree);
    assert.equal(textDump.includes("archives.workspacesReattachSuccess"), false, "全部附加失败时不得显示成功提示");
    assert.equal(textDump.includes("archives.workspacesReattachFailed"), true, "全部附加失败时必须显示失败错误提示");

    for (const cleanup of cleanups) cleanup?.();
  } finally {
    globalThis.window = previousWindow;
  }
});
