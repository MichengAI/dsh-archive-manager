import test from "node:test";
import assert from "node:assert/strict";
import {
  IDLE_DAYS_MIN,
  IDLE_DAYS_MAX,
  LIMIT_MIN,
  LIMIT_MAX,
  parseArchiveListArgs,
  parseArchiveSessionsArgs,
  parseArchiveHistoryArgs,
  parseArchiveRestoreArgs,
  classifyCandidate,
  sortIdleCandidates,
  encodeCursor,
  decodeCursor,
  deriveBatchStatus,
} from "../src/archive-policy.ts";

const DAY_MS = 86_400_000;
const AS_OF = Date.parse("2026-12-24T03:00:00Z");

test("T01: 闲置天数与数量边界、严格参数校验拒绝未知字段/字符串数字/小数/null/空白ID", () => {
  assert.equal(IDLE_DAYS_MIN, 1);
  assert.equal(IDLE_DAYS_MAX, 36500);
  assert.equal(LIMIT_MIN, 1);
  assert.equal(LIMIT_MAX, 50);

  // 合法入参
  assert.deepEqual(parseArchiveListArgs({}), { state: "idle", days: 30, limit: 20 });
  assert.deepEqual(parseArchiveListArgs({ state: "idle", days: 1, limit: 1 }), { state: "idle", days: 1, limit: 1 });
  assert.deepEqual(parseArchiveListArgs({ state: "idle", days: 36500, limit: 50 }), { state: "idle", days: 36500, limit: 50 });
  assert.deepEqual(parseArchiveListArgs({ state: "archived", limit: 10, cursor: "c1" }), { state: "archived", limit: 10, cursor: "c1" });
  assert.deepEqual(parseArchiveListArgs({ state: "workspaces" }), { state: "workspaces", limit: 20 });
  assert.deepEqual(parseArchiveListArgs({ state: "workspaces", limit: 5, cursor: "c1" }), { state: "workspaces", limit: 5, cursor: "c1" });

  // 非法入参
  for (const bad of [
    null,
    [],
    { unknownKey: 1 },
    { state: "idle", days: 0 },
    { state: "idle", days: 36501 },
    { state: "idle", days: "14" },
    { state: "idle", days: 14.5 },
    { state: "idle", days: null },
    { state: "idle", cursor: "abc" },
    { state: "archived", days: 14 },
    { state: "workspaces", days: 14 },
    { state: "workspaces", workspaceId: "A" },
    { limit: 0 },
    { limit: 51 },
    { limit: "20" },
    { workspaceId: "" },
    { workspaceId: "   " },
    { workspaceId: "all" },
    { workspaceId: "x".repeat(1025) },
  ]) {
    assert.throws(() => parseArchiveListArgs(bad), `expected invalid: ${JSON.stringify(bad)}`);
  }

  // archive_sessions
  assert.deepEqual(parseArchiveSessionsArgs({ planId: "p1" }), { planId: "p1" });
  assert.deepEqual(parseArchiveSessionsArgs({ planId: "p1", sessionIds: ["s1", "s2"] }), { planId: "p1", sessionIds: ["s1", "s2"] });
  for (const bad of [
    {},
    { planId: "" },
    { planId: "p1", approved: true },
    { planId: "p1", force: true },
    { planId: "p1", stopActivity: true },
    { planId: "p1", sessionIds: [] },
    { planId: "p1", sessionIds: ["s1", "s1"] },
    { planId: "p1", sessionIds: Array.from({ length: 51 }, (_, i) => `s${i}`) },
  ]) {
    assert.throws(() => parseArchiveSessionsArgs(bad), `expected invalid sessions args: ${JSON.stringify(bad)}`);
  }

  // archive_history
  assert.deepEqual(parseArchiveHistoryArgs({}), { limit: 10 });
  assert.deepEqual(parseArchiveHistoryArgs({ workspaceId: "A", limit: 5 }), { workspaceId: "A", limit: 5 });
  assert.deepEqual(parseArchiveHistoryArgs({ batchId: "b1" }), { batchId: "b1" });
  assert.deepEqual(parseArchiveHistoryArgs({ workspaceId: "A", batchId: "b1" }), { workspaceId: "A", batchId: "b1" });
  assert.throws(() => parseArchiveHistoryArgs({ workspaceId: "all" }));
  assert.throws(() => parseArchiveHistoryArgs({ batchId: "b1", limit: 5 }));
  assert.throws(() => parseArchiveHistoryArgs({ batchId: "b1", cursor: "c" }));

  // archive_restore
  assert.deepEqual(parseArchiveRestoreArgs({ batchId: "b1" }), { mode: "preview", batchId: "b1" });
  assert.deepEqual(parseArchiveRestoreArgs({ mode: "preview", workspaceId: "A", batchId: "b1" }), { mode: "preview", workspaceId: "A", batchId: "b1" });
  assert.deepEqual(parseArchiveRestoreArgs({ mode: "preview", sessionIds: ["s1"] }), { mode: "preview", sessionIds: ["s1"] });
  assert.deepEqual(parseArchiveRestoreArgs({ mode: "execute", planId: "rp1" }), { mode: "execute", planId: "rp1" });
  assert.throws(() => parseArchiveRestoreArgs({ mode: "preview", workspaceId: "all", batchId: "b1" }));
  assert.throws(() => parseArchiveRestoreArgs({ mode: "preview" }));
  assert.throws(() => parseArchiveRestoreArgs({ mode: "execute", planId: "rp1", sessionIds: ["s1"] }));
  assert.throws(() => parseArchiveRestoreArgs({ mode: "execute" }));
});

test("T02/T03: 候选分类按固定优先级拦截，时间边界含等号，允许 rewind 排除 subagent/side/im", () => {
  const base = {
    sessionId: "a1",
    workspaceId: "A",
    inScope: true,
    ownershipUnique: true,
    workspaceHidden: false,
    origin: undefined,
    isCurrent: false,
    isAutomation: false,
    delegationDepth: 0,
    blank: false,
    archived: false,
    favorite: false,
    pinned: false,
    open: false,
    running: false,
    runningSubagentCount: 0,
    pendingInteraction: false,
    cooldown: false,
    updatedAt: AS_OF - 7 * DAY_MS,
    updatedAtTrusted: true,
    protectionTrusted: true,
  };

  // 正好 7 天含等号 => eligible
  assert.deepEqual(classifyCandidate(base, { asOf: AS_OF, days: 7 }), { eligible: true });
  // rewind 主会话允许
  assert.deepEqual(classifyCandidate({ ...base, origin: "rewind" }, { asOf: AS_OF, days: 7 }), { eligible: true });
  // 差 1 毫秒 => recent
  assert.deepEqual(classifyCandidate({ ...base, updatedAt: AS_OF - 7 * DAY_MS + 1 }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "recent" });

  // 逐项保护原因
  assert.deepEqual(classifyCandidate({ ...base, inScope: false }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "scope" });
  assert.deepEqual(classifyCandidate({ ...base, ownershipUnique: false }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "scope" });
  assert.deepEqual(classifyCandidate({ ...base, workspaceHidden: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "scope" });
  assert.deepEqual(classifyCandidate({ ...base, origin: "subagent" }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, origin: "side" }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, origin: "unknown_bg" }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, sessionId: "im:abc" }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, sessionId: "dsh-im-session-1" }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, delegationDepth: 1 }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, isCurrent: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, isAutomation: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, blank: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unsupported_origin" });
  assert.deepEqual(classifyCandidate({ ...base, archived: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "archived" });
  assert.deepEqual(classifyCandidate({ ...base, favorite: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "favorite" });
  assert.deepEqual(classifyCandidate({ ...base, pinned: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "pinned" });
  assert.deepEqual(classifyCandidate({ ...base, open: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "open" });
  assert.deepEqual(classifyCandidate({ ...base, running: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "running" });
  assert.deepEqual(classifyCandidate({ ...base, runningSubagentCount: 1 }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "subagent_active" });
  assert.deepEqual(classifyCandidate({ ...base, pendingInteraction: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "pending" });
  // P3-14: 活跃状态（运行/子代理/待交互）优先级高于 open，确保诊断原因粒度准确
  assert.deepEqual(classifyCandidate({ ...base, open: true, running: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "running" });
  assert.deepEqual(classifyCandidate({ ...base, open: true, runningSubagentCount: 1 }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "subagent_active" });
  assert.deepEqual(classifyCandidate({ ...base, open: true, pendingInteraction: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "pending" });
  assert.deepEqual(classifyCandidate({ ...base, cooldown: true }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "cooldown" });
  assert.deepEqual(classifyCandidate({ ...base, updatedAtTrusted: false }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unknown" });
  assert.deepEqual(classifyCandidate({ ...base, protectionTrusted: false }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unknown" });
  assert.deepEqual(classifyCandidate({ ...base, updatedAt: undefined }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unknown" });
  assert.deepEqual(classifyCandidate({ ...base, updatedAt: Number.NaN }, { asOf: AS_OF, days: 7 }), { eligible: false, reason: "unknown" });
});

test("05 验收场景排序与游标绑定：b2, d1, a1 顺序确定，游标绑定过滤与调用方", () => {
  const sorted = sortIdleCandidates([
    { sessionId: "a1", workspaceId: "A", updatedAt: AS_OF - 7 * DAY_MS },
    { sessionId: "d1", workspaceId: "D", updatedAt: AS_OF - 15 * DAY_MS },
    { sessionId: "b2", workspaceId: "B", updatedAt: AS_OF - 31 * DAY_MS },
    { sessionId: "a0", workspaceId: "A", updatedAt: AS_OF - 15 * DAY_MS },
  ]);
  assert.deepEqual(sorted.map((x) => x.sessionId), ["b2", "a0", "d1", "a1"]);

  const cursor = encodeCursor({ offset: 20, binding: "caller1:w-a:archived" });
  assert.equal(decodeCursor(cursor, "caller1:w-a:archived"), 20);
  assert.equal(decodeCursor(cursor, "caller2:w-a:archived"), null);
  assert.equal(decodeCursor("not-valid", "caller1:w-a:archived"), null);
});

test("批次终态优先级：uncertain > cancelled > partial > failed > completed", () => {
  assert.equal(deriveBatchStatus({ requested: 2, succeeded: 1, skipped: 0, failed: 0, uncertain: 1, notStarted: 0 }, false), "uncertain");
  assert.equal(deriveBatchStatus({ requested: 2, succeeded: 1, skipped: 0, failed: 0, uncertain: 0, notStarted: 1 }, true), "cancelled");
  assert.equal(deriveBatchStatus({ requested: 2, succeeded: 1, skipped: 0, failed: 1, uncertain: 0, notStarted: 0 }, false), "partial");
  assert.equal(deriveBatchStatus({ requested: 2, succeeded: 0, skipped: 0, failed: 2, uncertain: 0, notStarted: 0 }, false), "failed");
  assert.equal(deriveBatchStatus({ requested: 2, succeeded: 1, skipped: 1, failed: 0, uncertain: 0, notStarted: 0 }, false), "completed");
  assert.equal(deriveBatchStatus({ requested: 0, succeeded: 0, skipped: 0, failed: 0, uncertain: 0, notStarted: 0 }, false), "completed");
});
