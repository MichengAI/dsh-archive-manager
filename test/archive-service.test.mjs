import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { SessionId } from "@deepseek-ai/dsh-session";
import { installArchiveWorkspace } from "../src/workspace.ts";
import { ArchiveService } from "../src/archive-service.ts";
import { archiveJournalDomainSpec } from "../src/archive-journal.ts";
import { DAY_MS } from "../src/archive-policy.ts";

const AS_OF = Date.parse("2026-12-24T03:00:00Z");
// 0.2.2-rc.1 的 dsh-workspace 缺少 workspace/session-archived 与 workspace/session-unarchiving 事件，
// 仅该宿主版本预期降级为只读；其余版本（0.2.2-rc.5 起及默认测试宿主）必须强断言完整写入能力。
const LEGACY_NO_EVENTS_HOST = process.env.DSH_ARCHIVE_TEST_HOST_VERSION === "0.2.2-rc.1";

async function setupRealHost(options = {}) {
  const ctx = new Context();
  const domains = new Map();
  let domainSetCount = 0;
  let failFavoriteRead = false;
  let failJournalOnNthSet = 0;
  let journalSetCount = 0;

  const makeStorage = () => ({
    async open(spec) {
      if (domains.has(spec.name)) return domains.get(spec.name);
      let state = structuredClone(spec.global?.initial ?? {});
      const tables = new Map();
      const handle = {
        table(name) {
          let t = tables.get(name);
          if (!t) {
            const map = new Map();
            t = {
              get size() { return map.size; },
              get: (k) => map.get(k),
              has: (k) => map.has(k),
              entries: () => map.entries(),
              keys: () => map.keys(),
              values: () => map.values(),
              put: async (k, v) => { map.set(k, structuredClone(v)); },
              delete: async (k) => map.delete(k),
              update: async (k, fn) => {
                const next = fn(map.get(k));
                map.set(k, structuredClone(next));
                return next;
              },
            };
            tables.set(name, t);
          }
          return t;
        },
        global: {
          get: () => {
            if (spec.name === "archive_manager_favorites" && failFavoriteRead) {
              throw new Error("FAV_CORRUPTED");
            }
            return structuredClone(state);
          },
          set: async (next) => {
            domainSetCount++;
            if (spec.name === "archive_manager_journal_v1") {
              journalSetCount++;
              if (failJournalOnNthSet > 0 && journalSetCount === failJournalOnNthSet) {
                throw new Error("JOURNAL_WRITE_FAIL");
              }
            }
            state = structuredClone(next);
          },
        },
        close() {},
      };
      domains.set(spec.name, handle);
      return handle;
    },
  });

  ctx.provide("storageDomain", makeStorage());

  const headers = new Map();
  const metadata = new Map();
  const liveSessions = new Map();
  const liveAgents = new Map();

  // 合成工作区 A/B/C/D/E 与 #152 场景一致，另加一个旧的定时任务会话以证明自身受保护
  const seed = [
    { id: "a1", ws: "A", ageDays: 7, msAdjust: 0 },
    { id: "a2", ws: "A", ageDays: 7, msAdjust: 1 }, // 差 1ms
    { id: "a3", ws: "A", ageDays: 50, fav: true },
    { id: "b1", ws: "B", ageDays: 29 },
    { id: "b2", ws: "B", ageDays: 31 },
    { id: "b3", ws: "B", ageDays: 40, live: { pendingInteraction: { kind: "approval" } } },
    { id: "c1", ws: "C", ageDays: 90 },
    { id: "d1", ws: "D", ageDays: 15 },
    { id: "d2", ws: "D", ageDays: 40, pinned: true },
    { id: "e1", ws: "E", ageDays: 100 },
    { id: "s-rewind", ws: "A", ageDays: 20, origin: "rewind" },
    { id: "s-sub", ws: "A", ageDays: 20, origin: "subagent" },
    { id: "im:123", ws: "A", ageDays: 20 },
    { id: "dsh-automation-session-old", ws: "A", ageDays: 45 },
    ...(options.extraSeed ?? []),
  ];

  // 必须使用 realpathSync.native 以对齐 dsh-workspace 内部的 fs/promises.realpath（否则 Windows 8.3 短路径如 RUNNER~1 不展开会导致失配）
  const synthRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "dsh-am-synth-")));
  const wsPath = (ws) => join(synthRoot, ws);

  const wsSessions = new Map([["A", []], ["B", []], ["C", []], ["D", []], ["E", []]]);
  for (const s of seed) {
    const lastPromptAt = AS_OF - s.ageDays * DAY_MS + (s.msAdjust ?? 0);
    headers.set(s.id, {
      id: s.id,
      createdAt: lastPromptAt - 1000,
      ...(s.updatedAt !== undefined ? { updatedAt: s.updatedAt } : {}),
      cwd: wsPath(s.ws),
      ...(s.origin ? { origin: s.origin } : {}),
    });
    if (!s.noMeta) {
      metadata.set(s.id, { lastPromptAt, blank: false });
    }
    wsSessions.get(s.ws).push(s.id);
    if (s.live) {
      liveSessions.set(s.id, { id: s.id, header: headers.get(s.id), ...s.live });
    }
  }

  ctx.provide("sessions", {
    get: (id) => liveSessions.get(id),
    list: () => [...liveSessions.values()],
  });
  ctx.provide("agents", {
    get: (id) => liveAgents.get(id),
    list: () => [...liveAgents.values()],
  });
  ctx.provide("sessionPersistence", {
    name: "memory",
    list: async () => [...headers.values()].map((header) => ({ header })),
    stat: async (id) => headers.has(id) ? { header: headers.get(id) } : undefined,
  });
  ctx.provide("sessionProjections", {
    getProjectionsFromCache: (header) => {
      const m = metadata.get(header.id);
      return m ? { asOfSeq: 1, values: { sessionListMetadata: m } } : undefined;
    },
  });

  await ctx.plugin(WorkspaceRegistry);
  const registry = ctx.get("workspaceRegistry");
  const uninstallOverlay = installArchiveWorkspace(registry);

  const wsDomain = domains.get("workspace") ?? [...domains.values()][0];
  const wsTable = wsDomain.table("workspaces");
  const envTable = wsDomain.table("environments");
  const seededAt = new Date(AS_OF - 200 * DAY_MS).toISOString();
  for (const [id, sessionIds] of wsSessions) {
    mkdirSync(wsPath(id), { recursive: true });
    await envTable.put(`env-${id}`, {
      resources: [{ kind: "dir", path: wsPath(id) }],
      createdAt: seededAt,
      updatedAt: seededAt,
    });
    await wsTable.put(id, {
      title: `Workspace ${id}`,
      path: wsPath(id),
      defaultEnvironmentId: `env-${id}`,
      sessionIds,
      createdAt: seededAt,
      updatedAt: seededAt,
    });
  }
  const currentState = wsDomain.global.get();
  await wsDomain.global.set({
    ...currentState,
    initialized: true,
    workspaceIds: ["A", "B", "C", "D", "E"],
    archivedSessionIds: [],
    pinnedSessionIds: ["d2"],
  });
  uninstallOverlay();
  await ctx.fiber.dispose();

  const ctx2 = new Context();
  ctx2.provide("storageDomain", makeStorage());
  if (options.withLiveRegistries !== false) {
    ctx2.provide("sessions", {
      get: (id) => liveSessions.get(id),
      list: () => [...liveSessions.values()],
    });
    ctx2.provide("agents", {
      get: (id) => liveAgents.get(id),
      list: () => [...liveAgents.values()],
    });
  }
  ctx2.provide("sessionPersistence", {
    name: "memory",
    list: async () => [...headers.values()].map((header) => ({ header })),
    stat: async (id) => headers.has(id) ? { header: headers.get(id) } : undefined,
  });
  ctx2.provide("sessionProjections", {
    getProjectionsFromCache: (header) => {
      const m = metadata.get(header.id);
      return m ? { asOfSeq: 1, values: { sessionListMetadata: m } } : undefined;
    },
  });

  let approvalOutcome = options.approvalOutcome ?? "allowed-once";
  let approvalPolicy = options.approvalPolicy ?? "ask";
  let approvalCalls = 0;
  let permissionPreset = options.permissionPreset ?? "workspace-write";
  const presetBySession = new Map();

  if (options.withApproval !== false) {
    ctx2.provide("approval", {
      overrideOf: () => approvalPolicy,
      get config() { return { policy: approvalPolicy }; },
      request: async () => {
        approvalCalls++;
        return approvalOutcome;
      },
    });
  }
  if (options.withPermissionPresets !== false) {
    ctx2.provide("permissionPresets", {
      current: (session) => presetBySession.get(session) ?? permissionPreset,
    });
  }

  await ctx2.plugin(WorkspaceRegistry);
  const reg2 = ctx2.get("workspaceRegistry");
  const uninstall2 = installArchiveWorkspace(reg2);
  await reg2.setSessionFavorite({ sessionId: "a3", favorite: true });
  const initialSetCount = domainSetCount;

  const service = await ArchiveService.create(ctx2, {
    now: () => AS_OF,
    profileRef: "test-profile",
  });

  const makeCaller = (id, ws, preset) => {
    const session = { id };
    if (preset) presetBySession.set(session, preset);
    return { sessionId: id, principalRef: "owner", workspaceId: ws, agent: { id, session } };
  };

  return {
    ctx: ctx2,
    registry: reg2,
    service,
    headers,
    metadata,
    liveSessions,
    liveAgents,
    makeCaller,
    get domainSetCount() { return domainSetCount; },
    get initialSetCount() { return initialSetCount; },
    get approvalCalls() { return approvalCalls; },
    setApproval(policy, outcome) {
      approvalPolicy = policy;
      approvalOutcome = outcome;
    },
    setPermissionPreset(preset, session) {
      if (session) presetBySession.set(session, preset);
      else permissionPreset = preset;
    },
    setFailFavoriteRead(v) { failFavoriteRead = v; },
    setFailJournalOnNthSet(n) {
      journalSetCount = 0;
      failJournalOnNthSet = n;
    },
    async cleanup() {
      await service.dispose();
      uninstall2();
      await ctx2.fiber.dispose();
      rmSync(synthRoot, { recursive: true, force: true });
    },
  };
}

test("05 场景 + T04: 只读查询工作区、收藏域损坏整次拒绝、Full access 定时任务跨区按规则归档且保护自身", async () => {
  const h = await setupRealHost();
  try {
    const autoCaller = h.makeCaller("dsh-automation-session-nightly", "A", "danger-full-access");
    h.setApproval("never", "rejected");

    // 1. 列出可见工作区（零写入、不含路径）
    const wsList = await h.service.list(autoCaller, { state: "workspaces" });
    assert.equal(wsList.ok, true);
    assert.equal(wsList.state, "workspaces");
    assert.deepEqual(wsList.items.map((w) => w.workspaceId), ["A", "B", "C", "D", "E"]);
    assert.equal(wsList.items[0].title, "Workspace A");
    assert.equal(h.domainSetCount, h.initialSetCount, "state=workspaces 不得触发任何 domain.set");

    // 2. 按规则试算：A=7 天、B=30 天、D=14 天（C 跳过）
    const idleA = await h.service.list(autoCaller, { state: "idle", workspaceId: "A", days: 7 });
    const idleB = await h.service.list(autoCaller, { state: "idle", workspaceId: "B", days: 30 });
    const idleD = await h.service.list(autoCaller, { state: "idle", workspaceId: "D", days: 14 });
    // s-rewind 允许命中，a1 刚好 7 天命中；a2(差1ms)、a3(收藏)、s-sub、im:123、dsh-automation-session-old 全部排除
    assert.deepEqual(idleA.items.map((i) => i.sessionId), ["s-rewind", "a1"]);
    assert.deepEqual(idleB.items.map((i) => i.sessionId), ["b2"]);
    assert.deepEqual(idleD.items.map((i) => i.sessionId), ["d1"]);
    assert.equal(h.registry.archivedSessionIds.length, 0, "试算零写入");
    assert.equal(h.domainSetCount, h.initialSetCount, "试算不得触发任何 domain.set");

    // 3. 收藏域损坏整次拒绝
    h.setFailFavoriteRead(true);
    await assert.rejects(
      () => h.service.list(autoCaller, { state: "idle", workspaceId: "A", days: 7 }),
      (err) => err.code === "PROTECTION_UNAVAILABLE",
    );
    h.setFailFavoriteRead(false);

    if (LEGACY_NO_EVENTS_HOST) {
      await assert.rejects(
        () => h.service.archiveSessions(autoCaller, { planId: idleA.planId }),
        (err) => err.code === "UNSUPPORTED",
      );
      return;
    }

    // 4. Full access + approval=never（dsh-automation 默认组合）可直接归档并跨工作区执行，source 记为 automation
    const resA = await h.service.archiveSessions(autoCaller, { planId: idleA.planId });
    const resB = await h.service.archiveSessions(autoCaller, { planId: idleB.planId });
    const resD = await h.service.archiveSessions(autoCaller, { planId: idleD.planId });
    assert.equal(h.approvalCalls, 0, "Full access 下无需弹窗确认");
    assert.deepEqual(resA.succeeded, ["s-rewind", "a1"]);
    assert.deepEqual(resB.succeeded, ["b2"]);
    assert.deepEqual(resD.succeeded, ["d1"]);
    assert.equal(h.registry.archivedSessionIds.includes(SessionId("dsh-automation-session-old")), false);
    assert.equal(h.registry.archivedSessionIds.includes(SessionId("c1")), false);

    // 5. Full access 可跨区查询历史并恢复，且 batch.source 为 automation
    const histB = await h.service.history(autoCaller, { workspaceId: "B", batchId: resB.batchId });
    assert.equal(histB.source, "automation");
    assert.deepEqual(histB.restorableIds, ["b2"]);
    const rp = await h.service.restore(autoCaller, { mode: "preview", workspaceId: "B", batchId: resB.batchId });
    const rd = await h.service.restore(autoCaller, { mode: "execute", planId: rp.planId });
    assert.equal(rd.status, "completed");
    assert.deepEqual(rd.succeeded, ["b2"]);
    assert.equal(h.registry.archivedSessionIds.includes(SessionId("b2")), false);
  } finally {
    await h.cleanup();
  }
});

test("权限预设矩阵: read-only 禁写，workspace-write 限当前区且 never 拒绝，danger-full-access 直接放行", async () => {
  const h = await setupRealHost();
  try {
    const readOnlyCaller = h.makeCaller("caller-ro", "A", "read-only");
    const wsWriteCaller = h.makeCaller("caller-ww", "A", "workspace-write");
    const fullCaller = h.makeCaller("caller-fa", "A", "danger-full-access");

    // 非 Full access 禁止跨工作区查询或预览
    await assert.rejects(
      () => h.service.list(readOnlyCaller, { state: "idle", workspaceId: "B", days: 7 }),
      (err) => err.code === "SCOPE_DENIED",
    );
    await assert.rejects(
      () => h.service.list(wsWriteCaller, { state: "idle", workspaceId: "B", days: 7 }),
      (err) => err.code === "SCOPE_DENIED",
    );
    // 非 Full access 允许列出工作区清单
    const wsList = await h.service.list(readOnlyCaller, { state: "workspaces" });
    assert.equal(wsList.items.length, 5);

    const previewRo = await h.service.list(readOnlyCaller, { state: "idle", days: 7 });
    const previewWw = await h.service.list(wsWriteCaller, { state: "idle", days: 7 });
    const previewFa = await h.service.list(fullCaller, { state: "idle", workspaceId: "B", days: 30 });
    assert.ok(previewRo.planId && previewWw.planId && previewFa.planId);

    if (LEGACY_NO_EVENTS_HOST) {
      await assert.rejects(
        () => h.service.archiveSessions(fullCaller, { planId: previewFa.planId }),
        (err) => err.code === "UNSUPPORTED",
      );
      return;
    }

    // read-only 无论 ask 还是 never 均拒绝写入
    h.setApproval("ask", "allowed-once");
    await assert.rejects(
      () => h.service.archiveSessions(readOnlyCaller, { planId: previewRo.planId, sessionIds: ["a1"] }),
      (err) => err.code === "SCOPE_DENIED",
    );
    h.setApproval("never", "allowed-once");
    await assert.rejects(
      () => h.service.archiveSessions(readOnlyCaller, { planId: previewRo.planId, sessionIds: ["a1"] }),
      (err) => err.code === "SCOPE_DENIED",
    );

    // workspace-write + never（如定时任务选了 workspace-write）必须拒绝
    h.setApproval("never", "allowed-once");
    await assert.rejects(
      () => h.service.archiveSessions(wsWriteCaller, { planId: previewWw.planId, sessionIds: ["a1"] }),
      (err) => err.code === "CONFIRMATION_REQUIRED",
    );

    // Full access 在同一 never 下可直接执行跨工作区归档
    const doneFa = await h.service.archiveSessions(fullCaller, { planId: previewFa.planId, sessionIds: ["b2"] });
    assert.equal(doneFa.status, "completed");
    assert.deepEqual(doneFa.succeeded, ["b2"]);

    // 权限从 full-access 降级为 workspace-write 后，原跨工作区 planId 不得再执行
    const previewFa2 = await h.service.list(fullCaller, { state: "idle", workspaceId: "D", days: 14 });
    h.setPermissionPreset("workspace-write", fullCaller.agent.session);
    await assert.rejects(
      () => h.service.archiveSessions(fullCaller, { planId: previewFa2.planId }),
      (err) => err.code === "POLICY_CHANGED",
    );
  } finally {
    await h.cleanup();
  }
});

test("T05/T06/T07/T08: workspace-write 审批归档->重放/冲突->批次恢复->冷却拦截与外部并发归档归因", async () => {
  const h = await setupRealHost();
  try {
    const caller = h.makeCaller("caller-a", "A", "workspace-write");
    const preview = await h.service.list(caller, { state: "idle", days: 7, limit: 20 });
    assert.ok(preview.planId);

    if (LEGACY_NO_EVENTS_HOST) {
      await assert.rejects(
        () => h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] }),
        (err) => err.code === "UNSUPPORTED",
      );
      assert.equal(h.registry.archivedSessionIds.length, 0);
      return;
    }

    h.setApproval("ask", "rejected");
    await assert.rejects(
      () => h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] }),
      (err) => err.code === "DECLINED",
    );
    assert.equal(h.registry.archivedSessionIds.length, 0);

    h.setApproval("ask", "allowed-once");
    await assert.rejects(
      () => h.service.archiveSessions(h.makeCaller("other-caller", "A", "workspace-write"), { planId: preview.planId }),
      (err) => err.code === "NOT_FOUND",
    );

    const archived = await h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] });
    assert.equal(archived.status, "completed");
    assert.deepEqual(archived.succeeded, ["a1"]);
    assert.equal(h.registry.archivedSessionIds.includes(SessionId("a1")), true);

    const replay = await h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] });
    assert.equal(replay.batchId, archived.batchId);

    await assert.rejects(
      () => h.service.archiveSessions(caller, { planId: preview.planId }),
      (err) => err.code === "CONFLICT",
    );

    const rPreview = await h.service.restore(caller, { mode: "preview", batchId: archived.batchId });
    assert.deepEqual(rPreview.restorableIds, ["a1"]);
    const rDone = await h.service.restore(caller, { mode: "execute", planId: rPreview.planId });
    assert.equal(rDone.status, "completed");
    assert.deepEqual(rDone.succeeded, ["a1"]);
    assert.equal(h.registry.archivedSessionIds.includes(SessionId("a1")), false);

    const afterRestore = await h.service.list(caller, { state: "idle", days: 7 });
    assert.ok((afterRestore.excluded.cooldown ?? 0) >= 1);
    assert.equal(afterRestore.items.some((x) => x.sessionId === "a1"), false);

    await h.registry.archiveSession(SessionId("a1"));
    const rPreviewAfterReArchive = await h.service.restore(caller, { mode: "preview", batchId: archived.batchId });
    assert.deepEqual(rPreviewAfterReArchive.restorableIds, []);
  } finally {
    await h.cleanup();
  }
});

test("T06: 写前状态变化（排队后被加星）由 workspace/session-activity 拦截跳过", async () => {
  const h = await setupRealHost();
  try {
    const caller = h.makeCaller("caller-a", "A", "workspace-write");
    const preview = await h.service.list(caller, { state: "idle", days: 7 });
    if (LEGACY_NO_EVENTS_HOST) {
      await assert.rejects(
        () => h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] }),
        (err) => err.code === "UNSUPPORTED",
      );
      return;
    }
    await h.registry.setSessionFavorite({ sessionId: "a1", favorite: true });
    const res = await h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] });
    assert.equal(res.status, "completed");
    assert.deepEqual(res.succeeded, []);
    assert.equal(res.skipped[0]?.sessionId, "a1");
    assert.equal(res.skipped[0]?.reason, "favorite");
    assert.equal(h.registry.archivedSessionIds.includes(SessionId("a1")), false);
  } finally {
    await h.cleanup();
  }
});

test("T04: workspace-write 跨工作区反查批次详情返回 NOT_FOUND 不泄露信息", async () => {
  const h = await setupRealHost();
  try {
    const callerA = h.makeCaller("caller-a", "A", "workspace-write");
    const callerB = h.makeCaller("caller-b", "B", "workspace-write");
    const preview = await h.service.list(callerA, { state: "idle", days: 7 });
    if (LEGACY_NO_EVENTS_HOST) return;
    const archived = await h.service.archiveSessions(callerA, { planId: preview.planId, sessionIds: ["a1"] });
    await assert.rejects(
      () => h.service.history(callerB, { batchId: archived.batchId }),
      (err) => err.code === "NOT_FOUND",
    );
    await assert.rejects(
      () => h.service.history(callerB, { workspaceId: "A", batchId: archived.batchId }),
      (err) => err.code === "SCOPE_DENIED",
    );
  } finally {
    await h.cleanup();
  }
});

test("P1-1 回归: 仅提供旧 ask 方法而不提供真实 approval.request 时 fail-closed 拒绝写入", async () => {
  const h = await setupRealHost({ withApproval: false });
  try {
    h.ctx.provide("approval", {
      overrideOf: () => "ask",
      config: { policy: "ask" },
      ask: async () => "allowed-once",
    });
    const caller = h.makeCaller("caller-a", "A", "workspace-write");
    const preview = await h.service.list(caller, { state: "idle", days: 7 });
    const expectedCode = LEGACY_NO_EVENTS_HOST ? "UNSUPPORTED" : "CONFIRMATION_REQUIRED";
    await assert.rejects(
      () => h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] }),
      (err) => err.code === expectedCode,
    );
    assert.equal(h.registry.archivedSessionIds.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("P2-2 回归: 同计划并发提交串行认领，只弹窗一次、只执行一次且批次可恢复", async () => {
  const h = await setupRealHost();
  try {
    const caller = h.makeCaller("caller-a", "A", "workspace-write");
    const preview = await h.service.list(caller, { state: "idle", days: 7 });
    if (LEGACY_NO_EVENTS_HOST) {
      await assert.rejects(
        () => h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] }),
        (err) => err.code === "UNSUPPORTED",
      );
      return;
    }
    const [r1, r2] = await Promise.all([
      h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] }),
      h.service.archiveSessions(caller, { planId: preview.planId, sessionIds: ["a1"] }),
    ]);
    assert.equal(r1.batchId, r2.batchId);
    assert.equal(r1.status, "completed");
    assert.deepEqual(r1.succeeded, ["a1"]);
    assert.deepEqual(r2.succeeded, ["a1"]);
    assert.equal(h.approvalCalls, 1, "并发提交同计划只能弹出一次确认");
    const hist = await h.service.history(caller, { batchId: r1.batchId });
    assert.deepEqual(hist.restorableIds, ["a1"]);
  } finally {
    await h.cleanup();
  }
});

test("P3-1/P3-11/P3-13 回归: 缺投影元数据不回退 header.updatedAt、workspaces 过滤隐藏项且零写入、sandboxPolicy 兜底与 unknown 鉴权、restore 降级拦截", async () => {
  const h = await setupRealHost({
    withPermissionPresets: false,
    extraSeed: [
      { id: "a-no-meta", ws: "A", ageDays: 120, updatedAt: AS_OF - 90 * DAY_MS, noMeta: true },
    ],
  });
  try {
    // 1. P3-1: 无 sessionListMetadata 时即使 header.updatedAt 很旧也标为 unknown，禁止自动归档
    const callerFallback = h.makeCaller("caller-fb", "A");
    const idleCheck = await h.service.list(callerFallback, { state: "idle", days: 7 });
    assert.equal(idleCheck.items.some((i) => i.sessionId === "a-no-meta"), false);
    assert.ok((idleCheck.excluded.unknown ?? 0) >= 1, "缺投影元数据的会话应计入 excluded.unknown");

    // 2. P3-11: 预置 status="running" 中断批次后，createLazy 调 state=workspaces 不得打开/恢复日志，且零写入并过滤隐藏工作区 C
    const journalDomain = await h.ctx.get("storageDomain").open(archiveJournalDomainSpec);
    await journalDomain.global.set({
      schemaVersion: 1,
      nextGen: 1,
      monitoringPausedUntil: 0,
      historyEvicted: false,
      batches: [{
        schemaVersion: 1,
        batchId: "b_crash_seed",
        action: "archive",
        source: "chat",
        workspaceId: "A",
        principalRef: "owner",
        requestKey: "chat:lazy-r4:owner:archive:p_seed",
        startedAt: new Date(AS_OF - 60_000).toISOString(),
        finishedAt: null,
        status: "running",
        items: [{ sessionId: "a1", lifecycleRef: "ref-a1", state: "applying" }],
      }],
      claims: [],
      cooldowns: [],
      generations: [],
    });
    await h.registry.archiveWorkspace({ workspaceId: "C" });
    const lazySvc = ArchiveService.createLazy(h.ctx, { now: () => AS_OF, profileRef: "lazy-r4" });
    try {
      const beforeSets = h.domainSetCount;
      const wsList = await lazySvc.list(callerFallback, { state: "workspaces" });
      assert.equal(h.domainSetCount, beforeSets, "存在中断批次时 state=workspaces 不得触发任何存储写入或崩溃恢复");
      assert.equal(journalDomain.global.get().batches[0].status, "running", "中断批次应保持未被提前改写");
      assert.equal(wsList.items.some((w) => w.workspaceId === "C"), false, "隐藏工作区 C 不得出现在清单");
      assert.deepEqual(wsList.items.map((w) => w.workspaceId), ["A", "B", "D", "E"]);
    } finally {
      await lazySvc.dispose();
    }

    // 3. P3-13: permissionPresets 与 sandboxPolicy 皆缺（unknown）时：never 拒、ask 需审批
    h.setApproval("never", "allowed-once");
    await assert.rejects(
      () => h.service.archiveSessions(callerFallback, { planId: idleCheck.planId, sessionIds: ["a1"] }),
      (err) => err.code === (LEGACY_NO_EVENTS_HOST ? "UNSUPPORTED" : "CONFIRMATION_REQUIRED"),
    );
    if (!LEGACY_NO_EVENTS_HOST) {
      h.setApproval("ask", "allowed-once");
      const okUnknown = await h.service.archiveSessions(callerFallback, { planId: idleCheck.planId, sessionIds: ["a1"] });
      assert.equal(okUnknown.status, "completed");
    }

    // 4. P3-13: 仅 sandboxPolicy（resolve 与 overrideOf 两形态）兜底生效
    let sandboxMode = "read-only";
    h.ctx.provide("sandboxPolicy", {
      resolve: () => ({ mode: sandboxMode }),
    });
    const roPlan = await h.service.list(callerFallback, { state: "idle", days: 7 });
    h.setApproval("ask", "allowed-once");
    await assert.rejects(
      () => h.service.archiveSessions(callerFallback, { planId: roPlan.planId }),
      (err) => err.code === (LEGACY_NO_EVENTS_HOST ? "UNSUPPORTED" : "SCOPE_DENIED"),
    );

    if (!LEGACY_NO_EVENTS_HOST) {
      sandboxMode = "danger-full-access";
      const bPlan = await h.service.list(callerFallback, { state: "idle", workspaceId: "B", days: 30 });
      h.setApproval("never", "rejected");
      const bDone = await h.service.archiveSessions(callerFallback, { planId: bPlan.planId, sessionIds: ["b2"] });
      assert.equal(bDone.status, "completed");
      assert.deepEqual(bDone.succeeded, ["b2"]);

      // 5. P3-13: full-access 下生成的跨区 restore 计划降回 workspace-write 后必须报 POLICY_CHANGED
      const rPlan = await h.service.restore(callerFallback, { mode: "preview", workspaceId: "B", batchId: bDone.batchId });
      assert.ok(rPlan.planId);
      sandboxMode = "workspace-write";
      await assert.rejects(
        () => h.service.restore(callerFallback, { mode: "execute", planId: rPlan.planId }),
        (err) => err.code === "POLICY_CHANGED",
      );
    }
  } finally {
    await h.cleanup();
  }
});

test("P3-2 回归: 写前复核抛出保护Store异常时停止整批并把剩余项标记为 notStarted", async () => {
  const h = await setupRealHost();
  try {
    const caller = h.makeCaller("caller-fa", "A", "danger-full-access");
    const preview = await h.service.list(caller, { state: "idle", workspaceId: "A", days: 7 });
    assert.deepEqual(preview.items.map((i) => i.sessionId), ["s-rewind", "a1"]);
    if (LEGACY_NO_EVENTS_HOST) {
      await assert.rejects(
        () => h.service.archiveSessions(caller, { planId: preview.planId }),
        (err) => err.code === "UNSUPPORTED",
      );
      return;
    }
    h.setFailFavoriteRead(true);
    const res = await h.service.archiveSessions(caller, { planId: preview.planId });
    assert.equal(res.succeeded.length, 0);
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].reason, "protection_unavailable");
    assert.equal(res.notStarted.length, 1, "剩余项不得继续尝试，应标记为 notStarted");
    assert.equal(res.status, "partial");
    assert.equal(h.registry.archivedSessionIds.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("R4-P3-2 回归: sessions 与 agents 服务均缺失时 protectionTrusted=false，list(idle) 全量归入 excluded.unknown", async () => {
  const h = await setupRealHost({ withLiveRegistries: false });
  try {
    const caller = h.makeCaller("caller-no-live", "A", "danger-full-access");
    const idle = await h.service.list(caller, { state: "idle", workspaceId: "A", days: 7 });
    assert.equal(idle.items.length, 0, "缺少 live 注册表时不得放行任何归档候选");
    assert.ok((idle.excluded.unknown ?? 0) >= 2, "本应符合天数的会话应计入 excluded.unknown");
  } finally {
    await h.cleanup();
  }
});

test("R4-P3-4 回归: 仅提供 sandboxPolicy.overrideOf（无 resolve）时 read-only 拒写、danger-full-access 允许跨区", async () => {
  const h = await setupRealHost({ withPermissionPresets: false });
  try {
    let overrideMode = "read-only";
    h.ctx.provide("sandboxPolicy", {
      overrideOf: () => overrideMode,
    });
    const caller = h.makeCaller("caller-ov", "A");
    const roPlan = await h.service.list(caller, { state: "idle", days: 7 });
    h.setApproval("ask", "allowed-once");
    await assert.rejects(
      () => h.service.archiveSessions(caller, { planId: roPlan.planId }),
      (err) => err.code === (LEGACY_NO_EVENTS_HOST ? "UNSUPPORTED" : "SCOPE_DENIED"),
    );

    overrideMode = "danger-full-access";
    const bPlan = await h.service.list(caller, { state: "idle", workspaceId: "B", days: 30 });
    assert.deepEqual(bPlan.items.map((i) => i.sessionId), ["b2"]);
    if (!LEGACY_NO_EVENTS_HOST) {
      h.setApproval("never", "rejected");
      const done = await h.service.archiveSessions(caller, { planId: bPlan.planId, sessionIds: ["b2"] });
      assert.equal(done.status, "completed");
      assert.deepEqual(done.succeeded, ["b2"]);
    }
  } finally {
    await h.cleanup();
  }
});
