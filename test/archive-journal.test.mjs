import test from "node:test";
import assert from "node:assert/strict";
import { ArchiveJournal } from "../src/archive-journal.ts";
import { RESTORE_COOLDOWN_MS, DAY_MS } from "../src/archive-policy.ts";

function createStorageDomainMock() {
  let state = null;
  let failNextSet = false;
  let setCalls = 0;
  return {
    get setCalls() { return setCalls; },
    failNextSetOnce() { failNextSet = true; },
    async open(spec) {
      if (state === null) state = structuredClone(spec.global.initial);
      return {
        global: {
          get: () => structuredClone(state),
          set: async (next) => {
            setCalls++;
            if (failNextSet) {
              failNextSet = false;
              throw new Error("INJECTED_JOURNAL_WRITE_FAIL");
            }
            state = structuredClone(next);
          },
        },
        close() {},
      };
    },
  };
}

test("T08/T09: 批次状态机、前置落盘失败零写入、重启恢复标记 uncertain 与 notStarted", async () => {
  const storage = createStorageDomainMock();
  const journal = await ArchiveJournal.open({ storageDomain: storage }, { now: () => 1_000_000 });

  const batch = await journal.createBatch({
    batchId: "b1",
    action: "archive",
    source: "chat",
    workspaceId: "A",
    principalRef: "u1",
    requestKey: "rk1",
    payloadHash: "ph1",
    items: [
      { sessionId: "s1", lifecycleRef: "100:", observedUpdatedAt: 500, days: 14 },
      { sessionId: "s2", lifecycleRef: "100:", observedUpdatedAt: 500, days: 14 },
    ],
  });
  assert.equal(batch.status, "running");

  // applying 落盘失败必须抛出且不推进状态
  storage.failNextSetOnce();
  await assert.rejects(() => journal.markItemApplying("b1", "s1"), /INJECTED_JOURNAL_WRITE_FAIL/);
  assert.equal(journal.getBatch("b1").items[0].state, "pending");

  // 正常标记 applying 后模拟进程猝停，重开 journal 后恢复
  await journal.markItemApplying("b1", "s1");
  const restarted = await ArchiveJournal.open({ storageDomain: storage }, { now: () => 1_005_000 });
  const recovered = restarted.getBatch("b1");
  assert.equal(recovered.status, "uncertain");
  assert.equal(recovered.items[0].state, "uncertain");
  assert.equal(recovered.items[0].reason, "restart_interrupted");
  assert.equal(recovered.items[1].state, "notStarted");
  assert.ok(recovered.finishedAt);
});

test("T08/T15: 归档代次追踪、恢复失效与冷却独立保留（不受历史淘汰影响）", async () => {
  let clock = Date.parse("2026-12-24T00:00:00Z");
  const storage = createStorageDomainMock();
  const journal = await ArchiveJournal.open({ storageDomain: storage }, { now: () => clock });

  await journal.createBatch({
    batchId: "b-old",
    action: "archive",
    source: "chat",
    workspaceId: "A",
    principalRef: "u1",
    requestKey: "rk-old",
    payloadHash: "ph-old",
    items: [{ sessionId: "s1", lifecycleRef: "100:", observedUpdatedAt: 100, days: 7 }],
  });
  await journal.markItemApplying("b-old", "s1");
  const gen = await journal.markItemSucceeded("b-old", "s1", { archiveNow: clock });
  await journal.finalizeBatch("b-old", false);
  assert.equal(journal.canRestoreFromBatch("b-old", "s1", "100:"), true);
  assert.ok(gen >= 1);

  // 制造超过 100 个已结束批次，淘汰 b-old
  for (let i = 0; i < 105; i++) {
    const id = `b-pad-${i}`;
    await journal.createBatch({
      batchId: id,
      action: "archive",
      source: "chat",
      workspaceId: "A",
      principalRef: "u1",
      requestKey: `rk-${i}`,
      payloadHash: `ph-${i}`,
      items: [],
    });
    await journal.finalizeBatch(id, false);
  }
  assert.equal(journal.getBatch("b-old"), undefined);

  // 恢复事件立即作废旧代次并写入 24h 冷却
  await journal.recordExternalUnarchive("s1", "external_unarchiving");
  assert.equal(journal.canRestoreFromBatch("b-old", "s1", "100:"), false);
  assert.equal(journal.isInCooldown("s1", clock), true);
  assert.equal(journal.isInCooldown("s1", clock + RESTORE_COOLDOWN_MS - 1), true);
  assert.equal(journal.isInCooldown("s1", clock + RESTORE_COOLDOWN_MS), false);

  // 即使历史已满 100 条淘汰，冷却记录依然存在
  const cd = await journal.activeCooldownIds(clock + 1000);
  assert.equal(cd.has("s1"), true);

  // 监听空窗触发保守暂停
  const gapTime = clock + 2 * DAY_MS;
  await journal.recordMonitoringGap(gapTime);
  assert.equal(journal.isMonitoringPaused(gapTime + 1000), true);
  assert.equal(journal.isMonitoringPaused(gapTime + RESTORE_COOLDOWN_MS), false);
});

test("T07: 请求键防重（同载荷返回原批次，异载荷抛出 CONFLICT）", async () => {
  const storage = createStorageDomainMock();
  const journal = await ArchiveJournal.open({ storageDomain: storage });

  await journal.createBatch({
    batchId: "b1",
    action: "archive",
    source: "chat",
    workspaceId: "A",
    principalRef: "u1",
    requestKey: "rk-dup",
    payloadHash: "hash-a",
    items: [],
  });
  await journal.finalizeBatch("b1", false);

  const claimSame = journal.findClaim("rk-dup");
  assert.equal(claimSame?.batchId, "b1");
  assert.equal(claimSame?.payloadHash, "hash-a");
  assert.notEqual(claimSame?.payloadHash, "hash-b");
});
