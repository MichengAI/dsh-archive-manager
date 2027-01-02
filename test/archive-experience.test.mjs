import test from "node:test";
import assert from "node:assert/strict";
import { openArchivedConversation, allowArchivedNavigation, ArchiveNavigationError, formatArchiveNavigationError, currentSessionId, sessionIsCurrent, captureDeleteViewState, clearDeletedSessionView } from "../src/archive-experience.ts";

test("保留信息边界容忍原始值与不可调用的快照字段", () => {
  for (const source of [{ getSnapshot: 42 }, "raw", null, undefined, {}]) {
    const sessions = { list: { getSnapshot: () => ({}) }, retainInfo: () => source };
    assert.equal(sessionIsCurrent({}, "old", sessions), false);
    let cleared = 0;
    const navigation = { clearArchivedCurrent() { cleared++; return true; }, openSession() { navigation.clearArchivedCurrent(); } };
    const guard = allowArchivedNavigation(navigation, sessions, { list: { getSnapshot: () => ({ archivedSessionIds: ["old"] }) } }, { warn() {} });
    assert.throws(() => guard.open("old"), { code: "sessionNotRetained" });
    assert.equal(navigation.clearArchivedCurrent(), true);
    assert.equal(cleared, 2);
    guard.dispose();
  }
  for (const source of [{ retainedBy: { mainView: 1 } }, { getSnapshot() { return { retainedBy: { mainView: 1 } }; } }]) {
    assert.equal(sessionIsCurrent({}, "old", { retainInfo: () => source }), true);
  }
});

test("继续对话不恢复；恢复并打开必须等持久化成功，失败不导航", async () => {
  const calls = [];
  const actions = {
    prepare: id => calls.push(["prepare", id]),
    open: id => calls.push(["open", id]),
    restore: async id => calls.push(["restore", id])
  };
  await openArchivedConversation(actions, "a", false);
  assert.deepEqual(calls, [["open", "a"]]);
  calls.length = 0;
  await openArchivedConversation(actions, "a", true);
  assert.deepEqual(calls, [["prepare", "a"], ["restore", "a"], ["open", "a"]]);
  calls.length = 0;
  await assert.rejects(openArchivedConversation({ ...actions, restore: async () => { throw new Error("磁盘失败"); } }, "a", true), /磁盘失败/);
  assert.deepEqual(calls, [["prepare", "a"]]);
});

test("离开页面后恢复完成不产生迟到导航", async () => {
  let active = true;
  let opened = false;
  await openArchivedConversation({ restore: async () => { active = false; }, open: () => { opened = true; } }, "a", true, () => active);
  assert.equal(opened, false);
});

function navigationFixture() {
  const byId = { old: { id: "old", retainedBy: {} } };
  let panel = "settings";
  let fail = false;
  const sessions = {
    list: { getSnapshot: () => ({ byId }) },
    retain() { return { sessionId: "old", release() {} }; }
  };
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: ["old"] }) } };
  const navigation = {
    clearArchivedCurrent() {
      if ((byId.old.retainedBy.mainView ?? 0) > 0) byId.old = { id: "old", retainedBy: {} };
    },
    openSession(id) {
      if (fail) throw new Error("open failed");
      byId[id] = { id, retainedBy: { mainView: 1 } };
    }
  };
  const warnings = [];
  const options = { onOpened() { panel = null; }, warn: (...args) => warnings.push(args) };
  return { sessions, workspaces, navigation, options, warnings,
    get panel() { return panel; }, set fail(value) { fail = value; } };
}

test("归档打开验证成功后才退出设置；失败清除放行状态并保留设置", () => {
  const env = navigationFixture();
  const guard = allowArchivedNavigation(env.navigation, env.sessions, env.workspaces, env.options);
  env.fail = true;
  assert.throws(() => guard.open("old"), /open failed/);
  assert.equal(env.panel, "settings");
  env.navigation.clearArchivedCurrent();
  assert.equal(currentSessionId(env.sessions.list.getSnapshot()), undefined);
  env.fail = false;
  guard.open("old");
  assert.equal(env.panel, null);
  assert.equal(currentSessionId(env.sessions.list.getSnapshot()), "old");
  guard.dispose();
});

test("不可写导航方法不使插件挂载失败，归档打开报错且记录诊断", () => {
  const env = navigationFixture();
  Object.freeze(env.navigation);
  const guard = allowArchivedNavigation(env.navigation, env.sessions, env.workspaces, env.options);
  assert.throws(() => guard.open("old"), { code: "navigationUnavailable" });
  assert.equal(env.panel, "settings");
  assert.ok(env.warnings.length > 0);
  guard.dispose();
});

test("他人覆盖导航后拒绝不可靠的归档打开，卸载不覆盖他人方法", () => {
  const env = navigationFixture();
  const guard = allowArchivedNavigation(env.navigation, env.sessions, env.workspaces, env.options);
  const replacement = () => {};
  env.navigation.clearArchivedCurrent = replacement;
  assert.throws(() => guard.open("old"), { code: "navigationUnavailable" });
  guard.dispose();
  assert.equal(env.navigation.clearArchivedCurrent, replacement);
  assert.equal(env.panel, "settings");
});

test("没有 openSession 时拒绝打开，未保留目标时不退出设置", () => {
  const env = navigationFixture();
  const sessions = { ...env.sessions };
  const guard = allowArchivedNavigation(undefined, sessions, env.workspaces, env.options);
  assert.equal(env.warnings.length, 0, "挂载不警告");
  assert.throws(() => guard.open("old"), { code: "navigationUnavailable" });
  assert.equal(env.panel, "settings");
  assert.ok(env.warnings.length > 0);
  guard.dispose();
});

test("目标会话未保留时不退出设置", () => {
  const env = navigationFixture();
  env.navigation.openSession = () => {};
  const guard = allowArchivedNavigation(env.navigation, env.sessions, env.workspaces, env.options);
  assert.equal(env.warnings.length, 0, "挂载不警告");
  assert.throws(() => guard.open("old"), { code: "sessionNotRetained" });
  assert.equal(env.panel, "settings");
  guard.dispose();
});

test("打开前中止进行中的工作区导航，避免其他工作区抢走会话", () => {
  const env = navigationFixture();
  const navigations = [];
  const guard = allowArchivedNavigation(env.navigation, env.sessions, env.workspaces, {
    ...env.options,
    beginNavigation: () => { navigations.push("begin"); }
  });
  guard.open("old");
  assert.deepEqual(navigations, ["begin"]);
  assert.equal(currentSessionId(env.sessions.list.getSnapshot()), "old");
  assert.equal(env.panel, null);
  guard.dispose();
});

test("没有 openSession 时不把 sessions.open 当成打开接口", () => {
  const warnings = [];
  const sessions = { list: { getSnapshot: () => ({ byId: { old: { id: "old", retainedBy: { mainView: 1 } } } }) }, open() { throw new Error("不应调用 sessions.open"); } };
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: ["old"] }) } };
  const guard = allowArchivedNavigation(undefined, sessions, workspaces, { warn: (...args) => warnings.push(args) });
  assert.throws(() => guard.open("old"), { code: "navigationUnavailable" });
  assert.equal(warnings.length > 0, true);
  guard.dispose();
});

test("当前会话优先 retainedBy.mainView，没有再读 list.current", () => {
  assert.equal(currentSessionId({ current: "legacy", byId: { other: { id: "other", retainedBy: { mainView: 1 } } } }), "other");
  assert.equal(currentSessionId({ current: "legacy", byId: { idle: { id: "idle", retainedBy: {} } } }), undefined);
  assert.equal(currentSessionId({
    byId: {
      idle: { id: "idle", retainedBy: {} },
      open: { id: "open", retainedBy: { mainView: 1 } }
    }
  }), "open");
  assert.equal(currentSessionId({ byId: { idle: { id: "idle", retainedBy: {} } } }), undefined);
  assert.equal(currentSessionId(undefined), undefined);
  assert.equal(sessionIsCurrent({ current: "legacy", byId: { old: { id: "old", retainedBy: { mainView: 1 } } } }, "old"), true);
  assert.equal(sessionIsCurrent({ current: "legacy" }, "legacy"), false);
});

test("alpha.2 无 sessions.open 时走 openSession，并用 mainView 判断保留", () => {
  const byId = { old: { id: "old", retainedBy: {} } };
  const sessions = { list: { getSnapshot: () => ({ byId }) } };
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: ["old"] }) } };
  let panel = "settings";
  const navigation = {
    clearArchivedCurrent() {
      const current = currentSessionId(sessions.list.getSnapshot());
      if (current === "old") byId.old = { id: "old", retainedBy: {} };
      return current === "old";
    },
    openSession(id) {
      byId[id] = { id, retainedBy: { mainView: 1 } };
      navigation.clearArchivedCurrent();
    }
  };
  const warnings = [];
  const guard = allowArchivedNavigation(navigation, sessions, workspaces, {
    onOpened() { panel = null; },
    warn: (...args) => warnings.push(args)
  });
  guard.open("old");
  assert.equal(currentSessionId(sessions.list.getSnapshot()), "old");
  assert.equal(panel, null);
  assert.equal(warnings.length, 0);
  navigation.clearArchivedCurrent();
  assert.equal(currentSessionId(sessions.list.getSnapshot()), "old", "显式打开的归档不被官方清理清掉");
  guard.dispose();
});

test("list.current 仍指向别人时，mainView 归档也算已保留", () => {
  const byId = {
    live: { id: "live", retainedBy: { mainView: 1 } },
    old: { id: "old", retainedBy: {} }
  };
  const sessions = {
    list: { getSnapshot: () => ({ current: "live", byId }) },
    retain() { return { sessionId: "old", release() {} }; }
  };
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: ["old"] }) } };
  let panel = "settings";
  const navigation = {
    clearArchivedCurrent() {
      if (byId.old.retainedBy.mainView > 0) byId.old = { id: "old", retainedBy: {} };
      return true;
    },
    openSession(id) {
      byId[id] = { id, retainedBy: { mainView: 1 } };
      navigation.clearArchivedCurrent();
    }
  };
  const guard = allowArchivedNavigation(navigation, sessions, workspaces, {
    onOpened() { panel = null; }
  });
  guard.open("old");
  assert.equal(sessionIsCurrent(sessions.list.getSnapshot(), "old", sessions), true);
  assert.equal(panel, null);
  navigation.clearArchivedCurrent();
  assert.equal(sessionIsCurrent(sessions.list.getSnapshot(), "old", sessions), true, "显式打开的归档不被官方清理清掉");
  guard.dispose();
});

test("有 retain 时即使还有 sessions.open 也走 openSession", () => {
  const opened = [];
  const sessions = {
    list: { getSnapshot: () => ({ byId: { old: { id: "old", retainedBy: { mainView: 1 } } } }) },
    open() { throw new Error("alpha.2 不应再调用 sessions.open"); },
    retain() { return { sessionId: "old", release() {} }; }
  };
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: ["old"] }) } };
  const navigation = { openSession(id) { opened.push(id); } };
  const guard = allowArchivedNavigation(navigation, sessions, workspaces);
  guard.open("old");
  assert.deepEqual(opened, ["old"]);
  guard.dispose();
});

test("没有 sessions.open 也没有 openSession 时拒绝打开", () => {
  const sessions = { list: { getSnapshot: () => ({}) } };
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: ["old"] }) } };
  const warnings = [];
  const guard = allowArchivedNavigation(undefined, sessions, workspaces, { warn: (...args) => warnings.push(args) });
  assert.throws(() => guard.open("old"), { code: "navigationUnavailable" });
  assert.ok(warnings.length > 0);
  guard.dispose();
});

test("没有 mainView 时不把 list.current 当成当前会话", () => {
  assert.equal(currentSessionId({ current: "legacy", byId: { idle: { id: "idle", retainedBy: {} } } }), undefined);
  assert.equal(sessionIsCurrent({ current: "legacy" }, "legacy"), false);
});

test("没有 openSession 时不调用 sessions.open", () => {
  const sessions = {
    list: { getSnapshot: () => ({ byId: { old: { id: "old", retainedBy: { mainView: 1 } } } }) },
    open() { throw new Error("不应调用 sessions.open"); }
  };
  const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds: ["old"] }) } };
  const guard = allowArchivedNavigation(undefined, sessions, workspaces);
  assert.throws(() => guard.open("old"), { code: "navigationUnavailable" });
  guard.dispose();
});
test("导航错误按界面语言翻译，宿主错误保留原始消息", () => {
  const dictionaries = {
    zh: { "archives.navigationUnavailable": "请恢复后打开", "archives.sessionNotRetained": "会话未保留" },
    en: { "archives.navigationUnavailable": "Restore and open", "archives.sessionNotRetained": "Session was not retained" }
  };
  for (const dictionary of Object.values(dictionaries)) {
    const t = key => { assert.ok(Object.hasOwn(dictionary, key)); return dictionary[key]; };
    for (const code of ["navigationUnavailable", "sessionNotRetained"]) {
      assert.equal(formatArchiveNavigationError(new ArchiveNavigationError(code), t), dictionary[`archives.${code}`]);
    }
    assert.equal(formatArchiveNavigationError(new Error("remote disconnected"), t), "remote disconnected");
    assert.equal(formatArchiveNavigationError("connection lost", t), "connection lost");
    assert.equal(formatArchiveNavigationError(null, t), "null");
  }
});

test("clearDeletedSessionView 容忍 clearMain 异常、降级 startSession 仅告警一次，且不误清中途切走的新归档会话", () => {
  // 1. clearMain 抛错时记录告警并尝试回退 startSession，不向外抛错
  {
    const warnings = [];
    const calls = [];
    const sessions = {
      list: { getSnapshot: () => ({ byId: { s1: { id: "s1", retainedBy: { mainView: 1 } } } }) },
      retainInfo: (id) => ({ retainedBy: { mainView: id === "s1" ? 1 : 0 } }),
    };
    const before = captureDeleteViewState(sessions, ["s1"]);
    const nav = {
      clearMain() { calls.push("clearMain"); throw new Error("clearMain boom"); },
      startSession() { calls.push("startSession"); },
    };
    const cleared = clearDeletedSessionView(nav, sessions, before, ["s1"], { warn: (...args) => warnings.push(args) });
    assert.equal(cleared, true);
    assert.deepEqual(calls, ["clearMain", "startSession"]);
    assert.equal(warnings.length, 1);
  }

  // 2. 缺失 clearMain 回退 startSession 时只打一次一次性 warn
  {
    const warnings = [];
    const calls = [];
    const warn = (...args) => warnings.push(args);
    const sessions = {
      list: { getSnapshot: () => ({ byId: { s1: { id: "s1", retainedBy: { mainView: 1 } } } }) },
      retainInfo: (id) => ({ retainedBy: { mainView: id === "s1" ? 1 : 0 } }),
    };
    const before = captureDeleteViewState(sessions, ["s1"]);
    const nav = { startSession() { calls.push("startSession"); } };
    assert.equal(clearDeletedSessionView(nav, sessions, before, ["s1"], { warn }), true);
    assert.equal(clearDeletedSessionView(nav, sessions, before, ["s1"], { warn }), true);
    assert.deepEqual(calls, ["startSession", "startSession"]);
    assert.equal(warnings.length, 1);
  }

  // 3. 删除前正查看不在 byId 的已归档会话 sArch1，RPC 期间用户切到不在 byId 的另一已归档会话 sArch2，不得误清且不扫描其余归档 ID
  {
    let activeId = "sArch1";
    const calls = [];
    const retainLookups = [];
    const sessions = {
      list: { getSnapshot: () => ({ byId: {} }) },
      retainInfo: (id) => {
        retainLookups.push(id);
        return { retainedBy: { mainView: id === activeId ? 1 : 0 } };
      },
    };
    const before = captureDeleteViewState(sessions, ["sArch1", "sOther"]);
    retainLookups.length = 0;
    activeId = "sArch2";
    const cleared = clearDeletedSessionView(
      { clearMain() { calls.push("clearMain"); } },
      sessions,
      before,
      ["sArch1"],
      { archivedSessionIds: ["sArchOther", "sArch2"] },
    );
    assert.equal(cleared, false);
    assert.deepEqual(calls, []);
    assert.equal(retainLookups.includes("sArchOther"), false);
  }

  // 4. P3-a: 删除前正在查看 byId 内的 s1，RPC 期间切到不在 byId 内的已归档会话 sArch，不得误清（仅靠 switchedArchived 拦截）
  {
    let activeId = "s1";
    const byId = { s1: { id: "s1", retainedBy: { mainView: 1 } } };
    const calls = [];
    const sessions = {
      list: { getSnapshot: () => ({ byId }) },
      retainInfo: (id) => ({ retainedBy: { mainView: id === activeId ? 1 : 0 } }),
    };
    const before = captureDeleteViewState(sessions, ["s1"]);
    delete byId.s1;
    activeId = "sArch";
    const cleared = clearDeletedSessionView(
      { clearMain() { calls.push("clearMain"); } },
      sessions,
      before,
      ["s1"],
      { archivedSessionIds: ["sArch"] },
    );
    assert.equal(cleared, false);
    assert.deepEqual(calls, []);
  }

  // 5. P3-c: 级联删除父会话时若当前仍停在 byId 内的子代理 c2，不扫描无关归档会话的 retainInfo
  {
    const byId = {
      p1: { id: "p1", retainedBy: { mainView: 0 } },
      c2: { id: "c2", origin: "subagent", parentId: "p1", retainedBy: { mainView: 1 } },
    };
    const calls = [];
    const retainLookups = [];
    const sessions = {
      list: { getSnapshot: () => ({ byId }) },
      retainInfo: (id) => {
        retainLookups.push(id);
        return { retainedBy: { mainView: id === "c2" ? 1 : 0 } };
      },
    };
    const before = captureDeleteViewState(sessions, ["p1"]);
    retainLookups.length = 0;
    delete byId.p1;
    const cleared = clearDeletedSessionView(
      { clearMain() { calls.push("clearMain"); } },
      sessions,
      before,
      ["p1"],
      { archivedSessionIds: ["sArchOther"] },
    );
    assert.equal(cleared, true);
    assert.deepEqual(calls, ["clearMain"]);
    assert.equal(retainLookups.includes("sArchOther"), false);
  }

  // 6. captureDeleteViewState 在 byId 已命中当前会话时直接短路，不扫描无关候选会话的 retainInfo
  {
    const retainLookups = [];
    const sessions = {
      list: { getSnapshot: () => ({ byId: { s1: { id: "s1", retainedBy: { mainView: 1 } } } }) },
      retainInfo: (id) => {
        retainLookups.push(id);
        return { retainedBy: { mainView: id === "s1" ? 1 : 0 } };
      },
    };
    const before = captureDeleteViewState(sessions, ["sArchOther1", "sArchOther2"]);
    assert.equal(before.viewedBeforeId, "s1");
    assert.equal(before.viewedInListBefore, true);
    assert.deepEqual([...before.affectedTargets], ["s1"]);
    assert.deepEqual(retainLookups, []);
  }
});

test("captureDeleteViewState 沿 side/subagent 链向上追溯且不吞 fork/rewind", () => {
  const byId = {
    main: { id: "main", retainedBy: { mainView: 0 } },
    side: { id: "side", origin: "side", parentId: "main", retainedBy: { mainView: 1 } },
  };
  const sessions = { list: { getSnapshot: () => ({ byId }) } };
  const before = captureDeleteViewState(sessions, ["main"]);
  assert.equal(before.viewedBeforeId, "side");
  assert.deepEqual([...before.affectedTargets], ["side", "main"]);

  const nestedById = {
    main: { id: "main", retainedBy: { mainView: 0 } },
    side: { id: "side", origin: "side", parentId: "main", retainedBy: { mainView: 0 } },
    sub: { id: "sub", origin: "subagent", parentId: "side", retainedBy: { mainView: 1 } },
  };
  const nestedBefore = captureDeleteViewState({ list: { getSnapshot: () => ({ byId: nestedById }) } }, ["main"]);
  assert.equal(nestedBefore.viewedBeforeId, "sub");
  assert.deepEqual([...nestedBefore.affectedTargets], ["sub", "side", "main"]);

  const forkById = {
    main: { id: "main", retainedBy: { mainView: 0 } },
    fork: { id: "fork", parentId: "main", retainedBy: { mainView: 1 } },
  };
  const forkBefore = captureDeleteViewState({ list: { getSnapshot: () => ({ byId: forkById }) } }, ["main"]);
  assert.equal(forkBefore.viewedBeforeId, "fork");
  assert.deepEqual([...forkBefore.affectedTargets], ["fork"]);

  const rewindById = {
    main: { id: "main", retainedBy: { mainView: 0 } },
    rewind: { id: "rewind", origin: "rewind", parentId: "main", retainedBy: { mainView: 1 } },
  };
  const rewindBefore = captureDeleteViewState({ list: { getSnapshot: () => ({ byId: rewindById }) } }, ["main"]);
  assert.equal(rewindBefore.viewedBeforeId, "rewind");
  assert.deepEqual([...rewindBefore.affectedTargets], ["rewind"]);
});

test("allowArchivedNavigation: 0.4.1-alpha.2 clearHiddenCurrent 适配、恢复与 deletingSessionIds 边界", () => {
  const byId = { old: { id: "old", retainedBy: {} } };
  let cleared = 0;
  let deletingSessionIds;
  const sessions = {
    list: { getSnapshot: () => ({ byId }) },
    retain() { return { sessionId: "old", release() {} }; },
  };
  const workspaces = {
    list: { getSnapshot: () => ({ archivedSessionIds: ["old"], deletingSessionIds }) },
  };
  const originalClear = function () {
    cleared++;
    byId.old = { id: "old", retainedBy: {} };
    return true;
  };
  const navigation = {
    clearHiddenCurrent: originalClear,
    openSession(id) {
      byId[id] = { id, retainedBy: { mainView: 1 } };
      this.clearHiddenCurrent();
    },
  };

  const guard = allowArchivedNavigation(navigation, sessions, workspaces, { warn() {} });
  // 显式打开归档会话：clearHiddenCurrent 被拦截，保留 mainView
  guard.open("old");
  assert.equal(cleared, 0);
  assert.equal(byId.old.retainedBy.mainView, 1);

  // 非数组 deletingSessionIds（字符串/对象/数字）不得误放行或抛 TypeError
  for (const badDeleting of ["old", "old-2", { includes: () => true }, 42, null, undefined]) {
    deletingSessionIds = badDeleting;
    assert.equal(navigation.clearHiddenCurrent(), false, `非数组 deletingSessionIds=${String(badDeleting)} 不得放行清理`);
    assert.equal(cleared, 0);
  }

  // 数组 deletingSessionIds 包含当前会话时放行宿主清理
  deletingSessionIds = ["old"];
  assert.equal(navigation.clearHiddenCurrent(), true);
  assert.equal(cleared, 1);

  // dispose 必须精确恢复原始 clearHiddenCurrent 描述符并执行一次清理
  guard.dispose();
  assert.equal(navigation.clearHiddenCurrent, originalClear);
  assert.equal(cleared, 2);
});
