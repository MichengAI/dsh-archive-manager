import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import React from "react";
import { Context, resolveConfig } from "@deepseek-ai/cordis";
import { SettingsForms } from "@deepseek-ai/dsh-settings";
import {
  ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
  ARCHIVE_TOOLS_ENABLED_FIELD,
  DEFAULT_ARCHIVE_TOOLS_ENABLED,
  normalizeArchiveManagerSettings,
  normalizeArchiveToolsEnabled,
} from "../src/plugin-settings.ts";
import { apply as applyPlugin, Config as HostConfig } from "../src/index.ts";
import { apply as applyHost } from "../src/host-install.ts";
import { installArchiveTools } from "../src/archive-tools.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const TOOL_NAMES = [
  "archive_history",
  "archive_list",
  "archive_restore",
  "archive_sessions",
];

function createAgent(id, registered, disposeCounts) {
  return {
    id,
    session: { id, header: {} },
    ctx: {
      tools: {
        register(def) {
          const key = `${id}:${def.name}`;
          if (registered.has(key)) throw new Error(`DUPLICATE:${key}`);
          registered.set(key, def);
          let disposed = false;
          return () => {
            if (disposed) {
              disposeCounts.set(key, (disposeCounts.get(key) ?? 0) + 1);
              throw new Error(`DOUBLE_DISPOSE:${key}`);
            }
            disposed = true;
            disposeCounts.set(key, (disposeCounts.get(key) ?? 0) + 1);
            registered.delete(key);
          };
        },
      },
    },
  };
}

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

function createHostContext({ includeSettings = true, includeStorage = true, typert = { register: () => () => {} } } = {}) {
  const ctx = new Context();
  ctx.provide("webServer", { register: () => () => {} });
  ctx.provide("workspaceRegistry", { list: () => [] });
  ctx.provide("sessionPersistence", {});
  ctx.provide("typert", typert);
  if (includeStorage) {
    ctx.provide("storageDomain", { open: async () => fakeDomain() });
  }
  const configureCalls = [];
  if (includeSettings) {
    ctx.provide("settings", {
      configure(policy, owner) {
        configureCalls.push({ policy, owner });
        return () => {};
      },
    });
  }
  return { ctx, configureCalls };
}

function createMockConfigForm(
  initial = { entryLocation: "settings", sidebarFavoriteStar: "all", archiveToolsEnabled: true },
  options = {},
) {
  let snapshot = {
    status: options.status ?? "ready",
    value: options.status === "unavailable" || options.status === "loading" ? undefined : { ...initial },
    base: undefined,
    user: {},
    revision: 0,
    writable: options.writable ?? true,
  };
  const listeners = new Set();
  const setCalls = [];
  const emit = () => {
    for (const fn of [...listeners]) fn();
  };
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    async set(field, value) {
      setCalls.push({ field, value });
      if (typeof options.onSet === "function") {
        const res = await options.onSet(field, value, snapshot);
        if (res === false) return false;
      }
      snapshot = {
        ...snapshot,
        status: "ready",
        value: {
          ...(snapshot.value ?? { entryLocation: "settings", sidebarFavoriteStar: "all", archiveToolsEnabled: true }),
          [field]: value,
        },
        revision: (snapshot.revision ?? 0) + 1,
      };
      emit();
      return true;
    },
    pushHostUpdate(next) {
      snapshot = { ...snapshot, ...next };
      emit();
    },
    setCalls,
  };
  const forms = {
    get(ns) {
      if (ns !== ARCHIVE_MANAGER_SETTINGS_NAMESPACE) throw new Error(`unexpected namespace: ${ns}`);
      return form;
    },
  };
  return { form, forms };
}

function loadClientBundle(primitivesOverride = {}) {
  return readFile(new URL("../lib/client.js", import.meta.url), "utf8").then((source) => {
    let definition;
    new Function("window", source)({
      __ModuleLoader__: { load(value) { definition = value; } },
    });
    return definition.factory((id) => {
      if (id === "react") return React;
      if (id === "react/jsx-runtime") return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment };
      if (id.startsWith("react-dom")) return { createPortal: (node) => node };
      if (id === "@deepseek-ai/dsh-client-ui-primitives") {
        return {
          Button: (props) => React.createElement("button", props, props.children),
          Input: (props) => React.createElement("input", props),
          Modal: () => null,
          SegmentedControl: (props) => React.createElement("div", { id: props.id, "data-control": "segmented" }, props.label),
          SegmentedTabs: () => null,
          Switch: (props) => React.createElement("button", { role: "switch", "aria-checked": String(props.checked), "aria-label": props.label, disabled: props.disabled, onClick: () => props.onChange(!props.checked) }),
          IconArchiveOutlineMedium: () => null,
          ...primitivesOverride,
        };
      }
      return new Proxy({}, { get: () => function Dummy() { return null; } });
    });
  });
}

test("Issue 153: plugin-settings 归一化与 Config schema 校验", () => {
  assert.equal(ARCHIVE_TOOLS_ENABLED_FIELD, "archiveToolsEnabled");
  assert.equal(DEFAULT_ARCHIVE_TOOLS_ENABLED, true);

  assert.equal(normalizeArchiveToolsEnabled(true), true);
  assert.equal(normalizeArchiveToolsEnabled(false), false);
  assert.equal(normalizeArchiveToolsEnabled(undefined), true);
  assert.equal(normalizeArchiveToolsEnabled(null), true);
  assert.equal(normalizeArchiveToolsEnabled("false"), true);
  assert.equal(normalizeArchiveToolsEnabled(0), true);

  assert.deepEqual(normalizeArchiveManagerSettings(null), {
    entryLocation: "settings",
    sidebarFavoriteStar: "all",
    archiveToolsEnabled: true,
  });
  assert.deepEqual(
    normalizeArchiveManagerSettings({ entryLocation: "sidebar", sidebarFavoriteStar: "favorites", archiveToolsEnabled: false }),
    { entryLocation: "sidebar", sidebarFavoriteStar: "favorites", archiveToolsEnabled: false },
  );
  assert.deepEqual(
    normalizeArchiveManagerSettings({ entryLocation: "both", sidebarFavoriteStar: "none", archiveToolsEnabled: "invalid" }),
    { entryLocation: "both", sidebarFavoriteStar: "none", archiveToolsEnabled: true },
  );

  assert.equal(HostConfig.dict.archiveToolsEnabled.meta.volatile, true, "archiveToolsEnabled 必须声明为 volatile");
  const defaults = resolveConfig({ Config: HostConfig }, {});
  assert.equal(defaults.archiveToolsEnabled.get(), true, "默认开启 4 个归档对话工具");
  assert.equal(resolveConfig({ Config: HostConfig }, { archiveToolsEnabled: false }).archiveToolsEnabled.get(), false);
  assert.equal(resolveConfig({ Config: HostConfig }, { archiveToolsEnabled: true }).archiveToolsEnabled.get(), true);
  assert.throws(() => resolveConfig({ Config: HostConfig }, { archiveToolsEnabled: "false" }), "非布尔值必须被 schema 拒绝");
  assert.throws(() => resolveConfig({ Config: HostConfig }, { archiveToolsEnabled: 0 }), "数字必须被 schema 拒绝");
});

test("Issue 153: host-install 无参默认启用，启动即为 false 时零挂载", async () => {
  // 1. 无参调用向后兼容：默认挂载 4 个工具
  {
    const { ctx } = createHostContext();
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    ctx.provide("agents", { list: () => [a1] });
    const dispose = await applyHost(ctx);
    await tick();
    assert.deepEqual([...registered.keys()].sort(), TOOL_NAMES.map((n) => `a1:${n}`));
    await dispose();
    await tick();
    assert.equal(registered.size, 0);
  }

  // 2. 启动即为 false：零工具挂载，新建主会话也不挂载
  {
    const { ctx } = createHostContext();
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    const a2 = createAgent("a2", registered, disposeCounts);
    const agentsList = [a1];
    ctx.provide("agents", { list: () => agentsList });
    const dispose = await applyHost(ctx, { isArchiveToolsEnabled: () => false });
    await tick();
    assert.equal(registered.size, 0, "启动即为 false 时不得挂载任何工具");

    agentsList.push(a2);
    ctx.emit("agent/created", { agent: a2 });
    await tick();
    assert.equal(registered.size, 0, "关闭期间新建主会话不得挂载工具");

    await dispose();
    await tick();
    assert.equal(registered.size, 0);
  }
});

test("Issue 153: 运行期热启停（settings/document-updated、ns 过滤、重复切换、卸载不重挂、缺 settings 降级）", async () => {
  const { ctx } = createHostContext({ includeSettings: true });
  const registered = new Map();
  const disposeCounts = new Map();
  const a1 = createAgent("a1", registered, disposeCounts);
  const a2 = createAgent("a2", registered, disposeCounts);
  const a3 = createAgent("a3", registered, disposeCounts);
  const agentsList = [a1];
  ctx.provide("agents", { list: () => agentsList });

  let flag = true;
  const fiber = ctx.plugin(
    { Config: HostConfig, apply: applyPlugin },
    { archiveToolsEnabled: true },
  );
  await fiber;
  await tick();

  // 使用内部可变的 Volatile 替换 effectiveConfig，模拟宿主原地更新配置（不重启插件）
  const setEffectiveFlag = (next) => {
    flag = next;
    const current = fiber.ctx.fiber.effectiveConfig;
    const nextConfig = {
      ...current,
      archiveToolsEnabled: { get: () => flag },
    };
    Object.defineProperty(fiber.ctx.fiber, "_effectiveConfig", {
      value: nextConfig,
      configurable: true,
      writable: true,
    });
  };

  assert.deepEqual([...registered.keys()].sort(), TOOL_NAMES.map((n) => `a1:${n}`), "初始默认挂载 4 个工具");

  // 1. 其他 ns 的 settings/document-updated 不误触发
  setEffectiveFlag(false);
  ctx.emit("settings/document-updated", "other-plugin-ns", 1);
  await tick();
  assert.equal(registered.size, 4, "其他命名空间事件不得卸载本插件工具");

  // 2. 本 ns 的 settings/document-updated 触发 true -> false
  ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 2);
  await tick();
  assert.equal(registered.size, 0, "关闭后必须立即从现存主会话卸载 4 个工具");

  // 重复发射 false 不得重复 dispose
  ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 3);
  await tick();
  assert.equal(registered.size, 0);

  // 关闭期间新建会话不挂载
  agentsList.push(a2);
  ctx.emit("agent/created", { agent: a2 });
  await tick();
  assert.equal(registered.size, 0, "关闭期间新建主会话不得挂载工具");

  // 3. false -> true 重新挂载到现存 a1 与 a2
  setEffectiveFlag(true);
  ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 4);
  await tick();
  assert.deepEqual(
    [...registered.keys()].sort(),
    [...TOOL_NAMES.map((n) => `a1:${n}`), ...TOOL_NAMES.map((n) => `a2:${n}`)].sort(),
    "重新开启后必须挂载到所有现存主会话",
  );

  // 重复发射 true 不得重复注册
  ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 5);
  await tick();
  assert.equal(registered.size, 8);

  // 重新开启后新建主会话 a3 也正常挂载
  agentsList.push(a3);
  ctx.emit("agent/created", { agent: a3 });
  await tick();
  assert.equal(registered.size, 12, "重新开启后新建主会话必须挂载 4 个工具");

  // 连续切换验证无重复注册或重复 dispose
  setEffectiveFlag(false);
  ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 6);
  setEffectiveFlag(true);
  ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 7);
  setEffectiveFlag(false);
  ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 8);
  await tick();
  assert.equal(registered.size, 0);

  // 4. 插件卸载后触发事件不得重挂载
  await fiber.dispose();
  await tick();
  setEffectiveFlag(true);
  ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 9);
  ctx.emit("app-boot/config-reload");
  await tick();
  assert.equal(registered.size, 0, "插件卸载后收到事件不得重新挂载工具");
});

test("Issue 153: storageDomain 与 agents 不同顺序就绪及缺失 settings 服务无报错", async () => {
  // 1. storageDomain 先到，agents 后到
  {
    const { ctx } = createHostContext({ includeSettings: false, includeStorage: true });
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    const fiber = ctx.plugin({ Config: HostConfig, apply: applyPlugin }, { archiveToolsEnabled: true });
    await fiber;
    await tick();
    assert.equal(registered.size, 0);

    const disposeAgents = ctx.provide("agents", { list: () => [a1] });
    await tick();
    assert.deepEqual([...registered.keys()].sort(), TOOL_NAMES.map((n) => `a1:${n}`));

    // 缺失 settings 服务时，app-boot/config-reload 仍可触发热切换
    let flag = false;
    Object.defineProperty(fiber.ctx.fiber, "_effectiveConfig", {
      value: {
        ...fiber.ctx.fiber.effectiveConfig,
        archiveToolsEnabled: { get: () => flag },
      },
      configurable: true,
      writable: true,
    });
    ctx.emit("app-boot/config-reload");
    await tick();
    assert.equal(registered.size, 0, "缺失 settings 服务时 config-reload 应能卸载工具");

    flag = true;
    ctx.emit("app-boot/config-reload");
    await tick();
    assert.equal(registered.size, 4, "缺失 settings 服务时 config-reload 应能重新挂载工具");

    // 读配置抛错时应安全隔离不破坏宿主，并保守保持启用
    Object.defineProperty(fiber.ctx.fiber, "_effectiveConfig", {
      value: {
        ...fiber.ctx.fiber.effectiveConfig,
        archiveToolsEnabled: { get: () => { throw new Error("volatile read boom"); } },
      },
      configurable: true,
      writable: true,
    });
    ctx.emit("app-boot/config-reload");
    await tick();
    assert.equal(registered.size, 4, "读配置异常时应安全隔离并回退默认启用");

    // agents 卸载时必须清理已挂载工具
    await disposeAgents();
    await tick();
    assert.equal(registered.size, 0, "agents 卸载后必须清理已挂载工具");

    await fiber.dispose();
  }

  // 2. agents 先到，storageDomain 后到
  {
    const { ctx } = createHostContext({ includeSettings: false, includeStorage: false });
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    ctx.provide("agents", { list: () => [a1] });
    const fiber = ctx.plugin({ Config: HostConfig, apply: applyPlugin }, { archiveToolsEnabled: true });
    await fiber;
    await tick();
    assert.equal(registered.size, 0);

    const disposeStorage = ctx.provide("storageDomain", { open: async () => fakeDomain() });
    await tick();
    assert.deepEqual([...registered.keys()].sort(), TOOL_NAMES.map((n) => `a1:${n}`));

    await disposeStorage();
    await tick();
    assert.equal(registered.size, 0, "storageDomain 卸载后必须清理已挂载工具");

    await fiber.dispose();
  }
});

test("Issue 153: 真实 SettingsForms 投影包含 archiveToolsEnabled 且支持热变更", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "dsh-archive-issue153-"));
  const previousDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = temporary;
  const ctx = new Context();
  const entry = {
    id: ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
    options: { id: ARCHIVE_MANAGER_SETTINGS_NAMESPACE, name: "@michengai/dsh-archive-manager", config: {} },
    fiber: undefined,
  };
  const editorMock = {
    documentPath: join(temporary, "cordis.patch.yml"),
    configuration() {
      return [{ entry, inherited: {}, override: entry.options.config, inserted: false }];
    },
    entries() {
      return [entry];
    },
    async edit(targetEntry, change) {
      const next = change(targetEntry.options.config, {});
      targetEntry.options.config = next;
      if (targetEntry.fiber) {
        targetEntry.fiber.resolveConfig(next);
        await targetEntry.fiber.update(next);
      }
    },
  };
  ctx.provide("configEditor", editorMock);
  ctx.provide("profileContext", { home: temporary, name: "test-profile" });
  ctx.provide("loader", { await: async () => {} });
  ctx.provide("webServer", { register: () => () => {} });
  ctx.provide("workspaceRegistry", { list: () => [] });
  ctx.provide("storageDomain", { open: async () => fakeDomain() });
  ctx.provide("sessionPersistence", {});
  ctx.provide("typert", { register: () => () => {} });
  const registered = new Map();
  const disposeCounts = new Map();
  const a1 = createAgent("a1", registered, disposeCounts);
  ctx.provide("agents", { list: () => [a1] });

  try {
    const settingsService = new SettingsForms(ctx);
    const fiber = ctx.plugin({ Config: HostConfig, apply: applyPlugin }, entry.options.config);
    entry.fiber = fiber.ctx.fiber;
    await fiber;
    await tick();

    const desc = settingsService.describe().find((row) => row.ns === ARCHIVE_MANAGER_SETTINGS_NAMESPACE);
    assert.ok(desc);
    assert.deepEqual(desc.value, {
      entryLocation: "settings",
      sidebarFavoriteStar: "all",
      archiveToolsEnabled: true,
    });
    assert.equal(registered.size, 4);

    await settingsService.mutate(ARCHIVE_MANAGER_SETTINGS_NAMESPACE, [
      { op: "set", path: [ARCHIVE_TOOLS_ENABLED_FIELD], value: false },
    ], desc.revision);
    await tick();

    const updated = settingsService.describe().find((row) => row.ns === ARCHIVE_MANAGER_SETTINGS_NAMESPACE);
    assert.equal(updated.value.archiveToolsEnabled, false);
    assert.equal(registered.size, 0, "通过 SettingsForms 关闭后必须卸载 4 个工具");

    await settingsService.mutate(ARCHIVE_MANAGER_SETTINGS_NAMESPACE, [
      { op: "set", path: [ARCHIVE_TOOLS_ENABLED_FIELD], value: true },
    ], updated.revision);
    await tick();
    assert.equal(registered.size, 4, "通过 SettingsForms 开启后必须重新挂载 4 个工具");

    await assert.rejects(
      () => settingsService.mutate(ARCHIVE_MANAGER_SETTINGS_NAMESPACE, [
        { op: "set", path: [ARCHIVE_TOOLS_ENABLED_FIELD], value: "invalid" },
      ]),
      "非法类型必须被 dsh-settings 拒绝",
    );

    await fiber.dispose();
  } finally {
    if (previousDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousDshHome;
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
});

test("Issue 153: setupSidebarEntry、ArchiveBundleConfigCard Switch 与 8 门语言文案", async () => {
  const capturedSwitches = [];
  const client = await loadClientBundle({
    Switch: (props) => {
      capturedSwitches.push(props);
      return React.createElement("button", {
        role: "switch",
        "aria-checked": String(props.checked),
        "aria-label": props.label,
        disabled: props.disabled,
      });
    },
  });

  const { setupSidebarEntry, ArchiveBundleConfigCard, ArchiveBundleConfigCardWrapper, zh, en, ja, es, fr, de, ru, pt } = client.__test;
  const requiredKeys = [
    "archiveTools.enabled.title",
    "archiveTools.enabled.desc",
    "archiveTools.enabled.saveFailed",
  ];
  for (const [name, dict] of Object.entries({ zh, en, ja, es, fr, de, ru, pt })) {
    for (const key of requiredKeys) {
      assert.equal(typeof dict[key], "string", `${name} 缺少文案 ${key}`);
      assert.ok(dict[key].trim().length > 0, `${name} 文案 ${key} 不能为空`);
    }
  }

  // 1. setupSidebarEntry 读取、切换、推送同步
  const { form, forms } = createMockConfigForm({
    entryLocation: "settings",
    sidebarFavoriteStar: "all",
    archiveToolsEnabled: true,
  });
  const slotHarness = { inject() {}, register() { return () => {}; } };
  const ctrl = setupSidebarEntry(
    { locale: { bind: () => (k) => k }, get: (n) => (n === "configForms" ? forms : undefined), slots: slotHarness },
    { renderPanel: () => null, ns: "dsh-archive-manager" },
  );
  assert.equal(ctrl.getArchiveToolsEnabled(), true);

  await ctrl.setArchiveToolsEnabled(false);
  assert.equal(ctrl.getArchiveToolsEnabled(), false);
  assert.deepEqual(form.setCalls.at(-1), { field: "archiveToolsEnabled", value: false });
  assert.equal(form.getSnapshot().value.archiveToolsEnabled, false);

  form.pushHostUpdate({
    status: "ready",
    value: { entryLocation: "settings", sidebarFavoriteStar: "all", archiveToolsEnabled: true },
    revision: 5,
  });
  assert.equal(ctrl.getArchiveToolsEnabled(), true, "宿主推送更新后同步状态");
  ctrl.destroy();

  // 2. 拒写（返回 false）与抛错回滚
  const refusedMock = createMockConfigForm(
    { entryLocation: "settings", sidebarFavoriteStar: "all", archiveToolsEnabled: true },
    { onSet: async () => false },
  );
  const refusedCtrl = setupSidebarEntry(
    { locale: { bind: () => (k) => k }, get: (n) => (n === "configForms" ? refusedMock.forms : undefined), slots: slotHarness },
    { renderPanel: () => null, ns: "dsh-archive-manager" },
  );
  await assert.rejects(() => refusedCtrl.setArchiveToolsEnabled(false), /rejected/i);
  assert.equal(refusedCtrl.getArchiveToolsEnabled(), true, "宿主拒写后回滚");
  refusedCtrl.destroy();

  const throwingMock = createMockConfigForm(
    { entryLocation: "settings", sidebarFavoriteStar: "all", archiveToolsEnabled: false },
    { onSet: async () => { throw new Error("boom"); } },
  );
  const throwingCtrl = setupSidebarEntry(
    { locale: { bind: () => (k) => k }, get: (n) => (n === "configForms" ? throwingMock.forms : undefined), slots: slotHarness },
    { renderPanel: () => null, ns: "dsh-archive-manager" },
  );
  assert.equal(throwingCtrl.getArchiveToolsEnabled(), false);
  await assert.rejects(() => throwingCtrl.setArchiveToolsEnabled(true), /boom/);
  assert.equal(throwingCtrl.getArchiveToolsEnabled(), false, "传输异常后回滚");
  throwingCtrl.destroy();

  // 3. 只读禁止写入
  const readonlyMock = createMockConfigForm(
    { entryLocation: "settings", sidebarFavoriteStar: "all", archiveToolsEnabled: true },
    { writable: false },
  );
  const readonlyCtrl = setupSidebarEntry(
    { locale: { bind: () => (k) => k }, get: (n) => (n === "configForms" ? readonlyMock.forms : undefined), slots: slotHarness },
    { renderPanel: () => null, ns: "dsh-archive-manager" },
  );
  await assert.rejects(() => readonlyCtrl.setArchiveToolsEnabled(false));
  assert.equal(readonlyMock.form.setCalls.length, 0);
  readonlyCtrl.destroy();

  // 4. 在途写期间收到滞后旧值不回弹
  let releaseWrite;
  const delayedMock = createMockConfigForm(
    { entryLocation: "settings", sidebarFavoriteStar: "all", archiveToolsEnabled: true },
    { onSet: async () => { await new Promise((r) => { releaseWrite = r; }); return true; } },
  );
  const delayedCtrl = setupSidebarEntry(
    { locale: { bind: () => (k) => k }, get: (n) => (n === "configForms" ? delayedMock.forms : undefined), slots: slotHarness },
    { renderPanel: () => null, ns: "dsh-archive-manager" },
  );
  const pending = delayedCtrl.setArchiveToolsEnabled(false);
  assert.equal(delayedCtrl.getArchiveToolsEnabled(), false);
  delayedMock.form.pushHostUpdate({
    status: "ready",
    value: { entryLocation: "settings", sidebarFavoriteStar: "all", archiveToolsEnabled: true },
  });
  assert.equal(delayedCtrl.getArchiveToolsEnabled(), false, "在途写期间滞后快照不得拉回旧值");
  releaseWrite();
  await pending;
  assert.equal(delayedCtrl.getArchiveToolsEnabled(), false);
  delayedCtrl.destroy();

  // 5. ArchiveBundleConfigCard 渲染原生 Switch、错误提示与禁用态
  const toggled = [];
  const cardEl = ArchiveBundleConfigCard({
    t: (k) => k,
    location: "settings",
    archiveToolsEnabled: false,
    archiveToolsDisabled: true,
    archiveToolsErrorMessage: "保存工具开关失败",
    onToggleArchiveTools: (next) => toggled.push(next),
  });
  const flatten = (node) => Array.isArray(node) ? node.flatMap(flatten) : node?.props ? [node, ...flatten(node.props.children)] : [];
  const allNodes = flatten(cardEl);
  const switchNode = allNodes.find((n) => typeof n?.type === "function" && n.props?.label === "archiveTools.enabled.title");
  assert.ok(switchNode, "必须渲染原生 Switch 控件");
  assert.equal(switchNode.props.checked, false);
  assert.equal(switchNode.props.disabled, true);
  switchNode.props.onChange(true);
  assert.deepEqual(toggled, [true]);

  const errSpan = allNodes.find((n) => n?.props?.role === "alert" && n?.props?.children === "保存工具开关失败");
  assert.ok(errSpan, "有错误时必须渲染 role=alert 错误节点");

  // 6. 未传入 onToggleArchiveTools 时不渲染该行（向后兼容）
  const minimalEl = ArchiveBundleConfigCard({ t: (k) => k, location: "settings" });
  const minimalNodes = flatten(minimalEl);
  assert.equal(minimalNodes.some((n) => n?.key === "archive-tools-enabled"), false);

  // 7. 运行时驱动 ArchiveBundleConfigCardWrapper 验证禁用态、失败回滚、错误提示与 syncState 不清错
  const internals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
  const prevDispatcher = internals.current;
  const hookStates = [];
  const hookEffects = [];
  let hookIdx = 0;
  const pendingEffects = [];
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  internals.current = {
    useState(initial) {
      const idx = hookIdx++;
      if (!(idx in hookStates)) {
        hookStates[idx] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next) => {
        hookStates[idx] = typeof next === "function" ? next(hookStates[idx]) : next;
      };
      return [hookStates[idx], setState];
    },
    useEffect(fn, deps) {
      const idx = hookIdx++;
      const prev = hookEffects[idx];
      if (!prev || !sameDeps(prev.deps, deps)) {
        pendingEffects.push({ idx, fn, deps, cleanup: prev?.cleanup });
      }
    },
  };
  const expandTree = (node) => {
    if (Array.isArray(node)) return node.flatMap(expandTree);
    if (!node || typeof node !== "object") return [];
    if (node.type === ArchiveBundleConfigCard) {
      return expandTree(ArchiveBundleConfigCard(node.props));
    }
    if (node.props) return [node, ...expandTree(node.props.children)];
    return [node];
  };
  const subscribers = new Set();
  let rejectSave;
  const wrapperProps = {
    t: (k) => (k === "archiveTools.enabled.saveFailed" ? "保存失败运行时提示" : k),
    getLocation: () => "settings",
    setLocation: async () => {},
    getArchiveToolsEnabled: () => true,
    setArchiveToolsEnabled: () => new Promise((_resolve, reject) => { rejectSave = reject; }),
    isWritable: () => true,
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => { subscribers.delete(fn); };
    },
  };
  const renderWrapper = () => {
    hookIdx = 0;
    pendingEffects.length = 0;
    const out = ArchiveBundleConfigCardWrapper(wrapperProps);
    while (pendingEffects.length > 0) {
      const eff = pendingEffects.shift();
      if (typeof eff.cleanup === "function") eff.cleanup();
      const cleanup = eff.fn();
      hookEffects[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined };
    }
    return expandTree(out);
  };
  try {
    let nodes = renderWrapper();
    let sw = nodes.find((n) => typeof n?.type === "function" && n.props?.label === "archiveTools.enabled.title");
    assert.ok(sw, "Wrapper 必须渲染原生 Switch");
    assert.equal(sw.props.checked, true);
    assert.equal(sw.props.disabled, false);

    // 触发关闭并保持 Promise 挂起，断言保存中 disabled === true 且乐观切为 false
    sw.props.onChange(false);
    nodes = renderWrapper();
    sw = nodes.find((n) => typeof n?.type === "function" && n.props?.label === "archiveTools.enabled.title");
    assert.equal(sw.props.disabled, true, "保存期间 Switch 必须处于禁用态");
    assert.equal(sw.props.checked, false);

    // 让保存 Promise reject，断言回退为 true、解除禁用且渲染 role="alert" 错误节点
    rejectSave(new Error("save boom"));
    await tick();
    await tick();
    nodes = renderWrapper();
    sw = nodes.find((n) => typeof n?.type === "function" && n.props?.label === "archiveTools.enabled.title");
    assert.equal(sw.props.disabled, false, "保存失败后 Switch 应解除禁用");
    assert.equal(sw.props.checked, true, "保存失败后 Switch 必须回滚到 true");
    let alertNode = nodes.find((n) => n?.props?.role === "alert" && n?.props?.children === "保存失败运行时提示");
    assert.ok(alertNode, "保存失败后必须渲染 role=alert 错误文案");

    // 触发宿主订阅 syncState 不得清空错误提示
    for (const fn of [...subscribers]) fn();
    nodes = renderWrapper();
    alertNode = nodes.find((n) => n?.props?.role === "alert" && n?.props?.children === "保存失败运行时提示");
    assert.ok(alertNode, "syncState 触发后不得无条件清空错误提示");
  } finally {
    for (const eff of hookEffects) {
      if (typeof eff?.cleanup === "function") eff.cleanup();
    }
    internals.current = prevDispatcher;
  }
  assert.equal(es["archiveTools.enabled.desc"].includes("acciones manuales del panel"), true, "西语文案拼写必须为 manuales");
  assert.equal(es["archiveTools.enabled.desc"].includes("manuelles"), false);
  assert.equal(capturedSwitches.length, 0); // Switch 以元素形式直接检验
});

test("Issue 153 P2 回归: installArchiveTools 与 host-install 挂载中途抛错时事务性回滚", async () => {
  const createEventBusHost = (agentsList, { failEvent, warnList } = {}) => {
    const listeners = new Map();
    return {
      listeners,
      ctx: {
        get: (name) => (name === "agents" ? { list: () => agentsList } : undefined),
        on(event, fn) {
          if (event === failEvent) throw new Error(`ON_FAIL:${event}`);
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(fn);
          return () => { set.delete(fn); };
        },
        logger: warnList ? { warn: (m) => warnList.push(String(m)) } : undefined,
      },
    };
  };
  const createThrowingAgent = (id, registered, disposeCounts, failAtCall = 2) => {
    let calls = 0;
    return {
      id,
      session: { id, header: {} },
      ctx: {
        tools: {
          register(def) {
            calls += 1;
            if (calls === failAtCall) throw new Error(`REGISTER_FAIL:${id}:${def.name}`);
            const key = `${id}:${def.name}`;
            registered.set(key, def);
            let disposed = false;
            return () => {
              if (disposed) throw new Error(`DOUBLE_DISPOSE:${key}`);
              disposed = true;
              disposeCounts.set(key, (disposeCounts.get(key) ?? 0) + 1);
              registered.delete(key);
            };
          },
        },
      },
    };
  };
  const stubService = {
    resolveWorkspaceForSession: () => undefined,
    list: async () => ({ ok: true }),
    archiveSessions: async () => ({ ok: true }),
    history: async () => ({ ok: true }),
    restore: async () => ({ ok: true }),
  };

  // 1. 直接调用 installArchiveTools：a1 正常，a2 第二次 tools.register 抛错
  {
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    const a2 = createThrowingAgent("a2", registered, disposeCounts, 2);
    const a3 = createAgent("a3", registered, disposeCounts);
    const { ctx, listeners } = createEventBusHost([a1, a2]);

    assert.throws(() => installArchiveTools(ctx, stubService), /REGISTER_FAIL:a2:/);
    assert.equal(registered.size, 0, "a2 抛错后 a1 的 4 个工具与 a2 已挂工具必须全部回滚");
    assert.equal(listeners.get("agent/created")?.size ?? 0, 0, "失败时不得残留 agent/created 监听");
    assert.equal(listeners.get("agent/disposed")?.size ?? 0, 0, "失败时不得残留 agent/disposed 监听");
    assert.equal(TOOL_NAMES.every((n) => disposeCounts.get(`a1:${n}`) === 1), true);
    // 确认无半残留监听挂载 a3
    for (const fn of [...(listeners.get("agent/created") ?? [])]) fn({ agent: a3 });
    assert.equal(registered.size, 0);
  }

  // 2. 直接调用 installArchiveTools：agent/disposed 监听注册抛错时回滚 a1 与 agent/created
  {
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    const { ctx, listeners } = createEventBusHost([a1], { failEvent: "agent/disposed" });

    assert.throws(() => installArchiveTools(ctx, stubService), /ON_FAIL:agent\/disposed/);
    assert.equal(registered.size, 0, "agent/disposed 监听失败后必须回滚 a1 工具");
    assert.equal(listeners.get("agent/created")?.size ?? 0, 0, "agent/disposed 失败后必须注销 agent/created");
  }

  // 3. 经 host-install 调用：a1 正常，a2 抛错，不抛破宿主且无残留工具/监听，不影响其他能力
  {
    let typertCalls = 0;
    const { ctx } = createHostContext({
      typert: { register: () => { typertCalls += 1; return () => {}; } },
    });
    const warnings = [];
    const logger = { warn: (m) => warnings.push(String(m)) };
    Object.defineProperty(ctx, "logger", { value: logger, configurable: true, writable: true });
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    const a2 = createThrowingAgent("a2", registered, disposeCounts, 2);
    const a3 = createAgent("a3", registered, disposeCounts);
    const agentsList = [a1, a2];
    ctx.provide("agents", { list: () => agentsList });

    const countListeners = (event) => {
      const hooks = ctx.events?._hooks?.[event];
      return Array.isArray(hooks) ? hooks.length : 0;
    };
    const beforeCreated = countListeners("agent/created");
    const beforeDisposed = countListeners("agent/disposed");

    let enabled = true;
    let notifyToggle;
    const dispose = await applyHost(ctx, {
      isArchiveToolsEnabled: () => enabled,
      subscribeArchiveToolsEnabled: (fn) => {
        notifyToggle = fn;
        return () => {};
      },
    });
    await tick();

    assert.equal(registered.size, 0, "host-install 中 a2 抛错后不得残留 a1 工具");
    assert.equal(countListeners("agent/created"), beforeCreated, "不得泄漏 agent/created 监听");
    // installSessionLifecycle 自身会保留 1 个 agent/disposed 监听；archive-tools 不得额外泄漏。
    assert.equal(countListeners("agent/disposed"), beforeDisposed + 1, "archive-tools 不得额外泄漏 agent/disposed 监听");
    assert.ok(typertCalls > 0, "工具挂载失败不得影响其他归档面板能力注册");
    assert.ok(warnings.some((m) => m.includes("archive tools skipped")), "应记录告警日志");

    agentsList.push(a3);
    ctx.emit("agent/created", { agent: a3 });
    await tick();
    assert.equal(registered.size, 0);

    // 随后关闭开关并卸载插件，确保无异常且注册数仍为 0
    enabled = false;
    notifyToggle();
    await tick();
    assert.equal(registered.size, 0);

    await dispose();
    await tick();
    assert.equal(registered.size, 0);
    assert.equal(countListeners("agent/disposed"), beforeDisposed, "卸载后所有 agent/disposed 监听应全部清理");
  }
});

test("Issue 153: 端到端启动零挂载、Volatile 原地更新、动态条目 namespace 与 host-install 退订防护", async () => {
  const VOLATILE_WRITE = Symbol.for("cosmokit.volatile.write");

  // 1. 端到端启动即为 false 时零挂载，切回 true 后挂载成功
  {
    const { ctx } = createHostContext({ includeSettings: true });
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    ctx.provide("agents", { list: () => [a1] });

    const fiber = ctx.plugin({ Config: HostConfig, apply: applyPlugin }, { archiveToolsEnabled: false });
    await fiber;
    await tick();
    assert.equal(registered.size, 0, "启动 archiveToolsEnabled=false 时 4 个工具必须零挂载");

    const ec = fiber.ctx.fiber.effectiveConfig;
    const vol = ec.archiveToolsEnabled;
    vol[VOLATILE_WRITE](true);
    assert.equal(fiber.ctx.fiber.effectiveConfig, ec, "Volatile 原地更新不得替换 effectiveConfig 引用");
    ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 1);
    await tick();
    assert.deepEqual([...registered.keys()].sort(), TOOL_NAMES.map((n) => `a1:${n}`), "切回 true 后必须成功挂载 4 个工具");

    await fiber.dispose();
  }

  // 2. Volatile 原地写同一个引用并验证重开后新会话挂载 + 动态 entry.options.id 过滤
  {
    const { ctx } = createHostContext({ includeSettings: true });
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    const a2 = createAgent("a2", registered, disposeCounts);
    const agentsList = [a1];
    ctx.provide("agents", { list: () => agentsList });

    const customNs = "custom-archive-manager-entry";
    const fiber = ctx.plugin({
      Config: HostConfig,
      apply: async (innerCtx, cfg) => {
        Object.defineProperty(innerCtx.fiber, "entry", {
          value: { options: { id: customNs } },
          configurable: true,
        });
        return applyPlugin(innerCtx, cfg);
      },
    }, { archiveToolsEnabled: true });
    await fiber;
    await tick();
    assert.equal(registered.size, 4);

    const ec = fiber.ctx.fiber.effectiveConfig;
    const vol = ec.archiveToolsEnabled;

    // 默认 ns 不应触发自定义条目 id 的更新
    vol[VOLATILE_WRITE](false);
    assert.equal(fiber.ctx.fiber.effectiveConfig, ec);
    assert.equal(fiber.ctx.fiber.effectiveConfig.archiveToolsEnabled, vol);
    ctx.emit("settings/document-updated", ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 1);
    await tick();
    assert.equal(registered.size, 4, "自定义 entry.options.id 时默认 ns 事件不得误触发");

    // 匹配自定义 ns 后应原地卸载
    ctx.emit("settings/document-updated", customNs, 2);
    await tick();
    assert.equal(registered.size, 0, "Volatile 原地更新为 false 后必须卸载全部工具");

    // 原地重开后应重挂并支持 agent/created 新会话
    vol[VOLATILE_WRITE](true);
    assert.equal(fiber.ctx.fiber.effectiveConfig, ec);
    assert.equal(fiber.ctx.fiber.effectiveConfig.archiveToolsEnabled, vol);
    ctx.emit("settings/document-updated", customNs, 3);
    await tick();
    assert.deepEqual([...registered.keys()].sort(), TOOL_NAMES.map((n) => `a1:${n}`));

    agentsList.push(a2);
    ctx.emit("agent/created", { agent: a2 });
    await tick();
    assert.equal(registered.size, 8, "重开后新建主会话应正常挂载 4 个工具");

    await fiber.dispose();
  }

  // 3. 直接验证 host-install 退订函数与 alive 防护
  {
    const { ctx } = createHostContext();
    const registered = new Map();
    const disposeCounts = new Map();
    const a1 = createAgent("a1", registered, disposeCounts);
    ctx.provide("agents", { list: () => [a1] });

    let enabled = true;
    let capturedListener;
    let unsubCount = 0;
    const dispose = await applyHost(ctx, {
      isArchiveToolsEnabled: () => enabled,
      subscribeArchiveToolsEnabled: (listener) => {
        capturedListener = listener;
        return () => { unsubCount += 1; };
      },
    });
    await tick();
    assert.equal(registered.size, 4);

    await dispose();
    await tick();
    assert.equal(unsubCount, 1, "卸载时必须调用 subscribeArchiveToolsEnabled 返回的退订函数");
    assert.equal(registered.size, 0);

    // 模拟退订后仍收到陈旧回调，alive 防护必须阻止重挂
    enabled = true;
    capturedListener();
    await tick();
    assert.equal(registered.size, 0, "卸载后陈旧回调不得触发重挂");
  }
});
