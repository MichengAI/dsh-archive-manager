import { defineDomain } from "@deepseek-ai/dsh-storage-domain";
import {
  BATCH_HISTORY_TTL_MS,
  MAX_BATCH_HISTORY,
  RESTORE_COOLDOWN_MS,
  deriveBatchStatus
} from "./archive-policy.js";
const INITIAL_JOURNAL_STATE = {
  schemaVersion: 1,
  nextGen: 1,
  monitoringPausedUntil: 0,
  historyEvicted: false,
  batches: [],
  claims: [],
  cooldowns: [],
  generations: []
};
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const archiveJournalStateSchema = {
  parse(input) {
    if (!isRecord(input)) throw new TypeError("\u5F52\u6863\u65E5\u5FD7\u5B58\u50A8\u635F\u574F\uFF1A\u6839\u5BF9\u8C61\u65E0\u6548");
    if (input.schemaVersion !== 1) throw new TypeError(`\u4E0D\u652F\u6301\u7684\u5F52\u6863\u65E5\u5FD7\u7248\u672C\uFF1A${String(input.schemaVersion)}`);
    if (typeof input.nextGen !== "number" || !Number.isInteger(input.nextGen) || input.nextGen < 1) {
      throw new TypeError("\u5F52\u6863\u65E5\u5FD7 nextGen \u65E0\u6548");
    }
    if (typeof input.monitoringPausedUntil !== "number" || !Number.isFinite(input.monitoringPausedUntil)) {
      throw new TypeError("\u5F52\u6863\u65E5\u5FD7 monitoringPausedUntil \u65E0\u6548");
    }
    if (!Array.isArray(input.batches) || !Array.isArray(input.claims) || !Array.isArray(input.cooldowns) || !Array.isArray(input.generations)) {
      throw new TypeError("\u5F52\u6863\u65E5\u5FD7\u96C6\u5408\u5B57\u6BB5\u635F\u574F");
    }
    return {
      schemaVersion: 1,
      nextGen: input.nextGen,
      monitoringPausedUntil: input.monitoringPausedUntil,
      historyEvicted: input.historyEvicted === true,
      batches: input.batches,
      claims: input.claims,
      cooldowns: input.cooldowns,
      generations: input.generations
    };
  },
  safeParse(value) {
    try {
      return { success: true, data: this.parse(value) };
    } catch (error) {
      return { success: false, error };
    }
  }
};
const archiveJournalDomainSpec = defineDomain({
  name: "archive_manager_journal_v1",
  version: 1,
  tables: {},
  global: {
    schema: archiveJournalStateSchema,
    initial: INITIAL_JOURNAL_STATE
  }
});
function summarizeBatch(batch) {
  const succeeded = [];
  const skipped = [];
  const failed = [];
  const uncertain = [];
  const notStarted = [];
  for (const item of batch.items) {
    switch (item.state) {
      case "succeeded":
        succeeded.push(item.sessionId);
        break;
      case "skipped":
        skipped.push({ sessionId: item.sessionId, reason: item.reason ?? "skipped" });
        break;
      case "failed":
        failed.push({ sessionId: item.sessionId, reason: item.reason ?? "failed" });
        break;
      case "uncertain":
      case "applying":
      case "pending":
        uncertain.push({ sessionId: item.sessionId, reason: item.reason ?? "pending_verification" });
        break;
      case "notStarted":
        notStarted.push(item.sessionId);
        break;
    }
  }
  return {
    batchId: batch.batchId,
    action: batch.action,
    status: batch.status,
    requested: batch.items.length,
    succeeded,
    skipped,
    failed,
    uncertain,
    notStarted,
    ...batch.sourceBatchId === void 0 ? {} : { sourceBatchId: batch.sourceBatchId }
  };
}
class JournalAuditError extends Error {
  code;
  batchId;
  constructor(code, message, batchId) {
    super(message);
    this.name = "JournalAuditError";
    this.code = code;
    if (batchId !== void 0) this.batchId = batchId;
  }
}
class ArchiveJournal {
  domain;
  now;
  state;
  tail = Promise.resolve();
  closed = false;
  constructor(domain, initialState, now) {
    this.domain = domain;
    this.state = initialState;
    this.now = now;
  }
  static async open(host, options = {}) {
    const storageDomain = (typeof host.get === "function" ? host.get("storageDomain") : void 0) ?? host.storageDomain;
    if (!storageDomain || typeof storageDomain.open !== "function") {
      throw new JournalAuditError("AUDIT_UNAVAILABLE", "\u5BBF\u4E3B\u5B58\u50A8\u57DF\u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u8BB0\u5F55\u5F52\u6863\u6279\u6B21\u5BA1\u8BA1\u3002");
    }
    const domain = await storageDomain.open(archiveJournalDomainSpec);
    let parsed;
    try {
      parsed = archiveJournalStateSchema.parse(domain.global.get());
    } catch {
      throw new JournalAuditError("AUDIT_UNAVAILABLE", "\u5F52\u6863\u65E5\u5FD7\u5B58\u50A8\u635F\u574F\u6216\u683C\u5F0F\u4E0D\u53D7\u652F\u6301\uFF0C\u5DF2\u963B\u6B62\u5199\u5165\u3002");
    }
    const now = options.now ?? Date.now;
    const journal = new ArchiveJournal(domain, parsed, now);
    await journal.recoverOnStart();
    return journal;
  }
  enqueue(fn) {
    const result = this.tail.then(async () => {
      if (this.closed) {
        throw new JournalAuditError("AUDIT_UNAVAILABLE", "\u5F52\u6863\u65E5\u5FD7\u5DF2\u5173\u95ED\u3002");
      }
      return await fn();
    });
    this.tail = result.then(() => void 0, () => void 0);
    return result;
  }
  async commit(next) {
    await this.domain.global.set(next);
    this.state = next;
  }
  prune(state, nowMs) {
    const cutoff = nowMs - BATCH_HISTORY_TTL_MS;
    const runningBatches = [];
    const finishedBatches = [];
    for (const b of state.batches) {
      if (b.status === "running") runningBatches.push(b);
      else finishedBatches.push(b);
    }
    finishedBatches.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const keptFinished = [];
    let evicted = state.historyEvicted;
    for (const b of finishedBatches) {
      const ts = Date.parse(b.finishedAt ?? b.startedAt);
      if (keptFinished.length < MAX_BATCH_HISTORY && Number.isFinite(ts) && ts >= cutoff) {
        keptFinished.push(b);
      } else {
        evicted = true;
      }
    }
    const keptCooldowns = state.cooldowns.filter((c) => c.until > nowMs);
    return {
      ...state,
      historyEvicted: evicted,
      batches: [...runningBatches, ...keptFinished],
      cooldowns: keptCooldowns
    };
  }
  /** 启动恢复：中断的 applying 标为 uncertain，未提交项标为 notStarted，绝不自动续跑。 */
  async recoverOnStart() {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let dirty = false;
    const nextBatches = this.state.batches.map((batch) => {
      if (batch.status !== "running") return batch;
      dirty = true;
      const items = batch.items.map((item) => {
        if (item.state === "applying") {
          return { ...item, state: "uncertain", reason: "restart_interrupted", changedAt: nowMs };
        }
        if (item.state === "pending") {
          return { ...item, state: "notStarted", reason: "restart_interrupted", changedAt: nowMs };
        }
        return item;
      });
      const status = deriveBatchStatus(countItems(items), false);
      return { ...batch, items, status, finishedAt: nowIso };
    });
    if (dirty) {
      const monitoringPausedUntil = Math.max(this.state.monitoringPausedUntil, nowMs + RESTORE_COOLDOWN_MS);
      await this.commit(this.prune({ ...this.state, batches: nextBatches, monitoringPausedUntil }, nowMs));
    }
  }
  get historyEvicted() {
    return this.state.historyEvicted;
  }
  findClaim(requestKey) {
    return this.state.claims.find((c) => c.requestKey === requestKey);
  }
  getBatch(batchId) {
    return this.state.batches.find((b) => b.batchId === batchId);
  }
  listBatches(workspaceId) {
    const list = workspaceId === void 0 ? [...this.state.batches] : this.state.batches.filter((b) => b.workspaceId === workspaceId);
    return list.sort((a, b) => {
      const ta = Date.parse(a.startedAt);
      const tb = Date.parse(b.startedAt);
      if (ta !== tb) return tb - ta;
      return a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0;
    });
  }
  async createBatch(input) {
    return this.enqueue(async () => {
      const existing = this.state.claims.find((c) => c.requestKey === input.requestKey);
      if (existing) {
        if (existing.payloadHash !== input.payloadHash) {
          throw new JournalAuditError("CONFLICT", "\u8BF7\u6C42\u952E\u5DF2\u5B58\u5728\u4E14\u53C2\u6570\u4E0D\u4E00\u81F4\u3002", existing.batchId);
        }
        const batch2 = this.state.batches.find((b) => b.batchId === existing.batchId);
        if (batch2) return batch2;
        throw new JournalAuditError("CONFLICT", "\u539F\u8BF7\u6C42\u5DF2\u5B8C\u6210\u4F46\u5386\u53F2\u5DF2\u6DD8\u6C70\uFF0C\u7981\u6B62\u91CD\u590D\u6267\u884C\u3002", existing.batchId);
      }
      const nowMs = this.now();
      const batch = {
        schemaVersion: 1,
        batchId: input.batchId,
        action: input.action,
        source: input.source,
        workspaceId: input.workspaceId,
        principalRef: input.principalRef,
        requestKey: input.requestKey,
        startedAt: new Date(nowMs).toISOString(),
        finishedAt: null,
        status: "running",
        ...input.sourceBatchId === void 0 ? {} : { sourceBatchId: input.sourceBatchId },
        ...input.automationId === void 0 ? {} : { automationId: input.automationId },
        ...input.runId === void 0 ? {} : { runId: input.runId },
        ...input.policyRevision === void 0 ? {} : { policyRevision: input.policyRevision },
        items: input.items.map((item) => ({
          sessionId: item.sessionId,
          lifecycleRef: item.lifecycleRef,
          ...item.observedUpdatedAt === void 0 ? {} : { observedUpdatedAt: item.observedUpdatedAt },
          ...item.days === void 0 ? {} : { days: item.days },
          state: "pending"
        }))
      };
      const claim = {
        requestKey: input.requestKey,
        batchId: input.batchId,
        payloadHash: input.payloadHash,
        createdAt: nowMs
      };
      await this.commit({
        ...this.state,
        batches: [batch, ...this.state.batches],
        claims: [...this.state.claims, claim]
      });
      return batch;
    });
  }
  mutateItem(batchId, sessionId, update) {
    return this.enqueue(async () => {
      const nowMs = this.now();
      const idx = this.state.batches.findIndex((b) => b.batchId === batchId);
      if (idx < 0) throw new JournalAuditError("NOT_FOUND", "\u6279\u6B21\u4E0D\u5B58\u5728\u3002");
      const batch = this.state.batches[idx];
      const itemIdx = batch.items.findIndex((i) => i.sessionId === sessionId);
      if (itemIdx < 0) throw new JournalAuditError("NOT_FOUND", "\u6279\u6B21\u6761\u76EE\u4E0D\u5B58\u5728\u3002");
      const outcome = update(batch.items[itemIdx], this.state, nowMs);
      const nextItems = [...batch.items];
      nextItems[itemIdx] = outcome.item;
      const nextBatches = [...this.state.batches];
      nextBatches[idx] = { ...batch, items: nextItems };
      await this.commit({
        ...this.state,
        ...outcome.statePatch,
        batches: nextBatches
      });
      return outcome.returnValue;
    });
  }
  async markItemApplying(batchId, sessionId) {
    await this.mutateItem(batchId, sessionId, (item, _state, nowMs) => ({
      item: { ...item, state: "applying", changedAt: nowMs }
    }));
  }
  async markItemSucceeded(batchId, sessionId, options = {}) {
    return await this.mutateItem(batchId, sessionId, (item, state, nowMs) => {
      const ts = options.archiveNow ?? nowMs;
      if (options.isRestore) {
        const nextGenerations2 = state.generations.map(
          (g) => g.sessionId === sessionId && g.active ? { ...g, active: false, invalidatedAt: ts, invalidationReason: "restored" } : g
        );
        const nextCooldowns = [
          ...state.cooldowns.filter((c) => c.sessionId !== sessionId),
          { sessionId, until: ts + RESTORE_COOLDOWN_MS, reason: "restored", recordedAt: ts }
        ];
        return {
          item: { ...item, state: "succeeded", changedAt: ts },
          statePatch: { generations: nextGenerations2, cooldowns: nextCooldowns }
        };
      }
      const gen = state.nextGen;
      const nextGenerations = [
        ...state.generations.map(
          (g) => g.sessionId === sessionId && g.active ? { ...g, active: false, invalidatedAt: ts, invalidationReason: "superseded" } : g
        ),
        {
          sessionId,
          lifecycleRef: item.lifecycleRef,
          archiveGeneration: gen,
          active: true,
          sourceBatchId: batchId,
          archivedAt: ts
        }
      ];
      return {
        item: { ...item, state: "succeeded", archiveGeneration: gen, changedAt: ts },
        statePatch: { nextGen: gen + 1, generations: nextGenerations },
        returnValue: gen
      };
    });
  }
  async markItemSkipped(batchId, sessionId, reason) {
    await this.mutateItem(batchId, sessionId, (item, _state, nowMs) => ({
      item: { ...item, state: "skipped", reason, changedAt: nowMs }
    }));
  }
  async markItemFailed(batchId, sessionId, reason) {
    await this.mutateItem(batchId, sessionId, (item, _state, nowMs) => ({
      item: { ...item, state: "failed", reason, changedAt: nowMs }
    }));
  }
  async markItemUncertain(batchId, sessionId, reason) {
    await this.mutateItem(batchId, sessionId, (item, _state, nowMs) => ({
      item: { ...item, state: "uncertain", reason, changedAt: nowMs }
    }));
  }
  async finalizeBatch(batchId, cancelled, cancelReason = "cancelled") {
    return this.enqueue(async () => {
      const nowMs = this.now();
      const idx = this.state.batches.findIndex((b) => b.batchId === batchId);
      if (idx < 0) throw new JournalAuditError("NOT_FOUND", "\u6279\u6B21\u4E0D\u5B58\u5728\u3002");
      const batch = this.state.batches[idx];
      const items = batch.items.map(
        (item) => item.state === "pending" ? { ...item, state: "notStarted", reason: cancelled ? cancelReason : "stopped", changedAt: nowMs } : item
      );
      const status = deriveBatchStatus(countItems(items), cancelled);
      const finalized = {
        ...batch,
        items,
        status,
        finishedAt: new Date(nowMs).toISOString()
      };
      const nextBatches = [...this.state.batches];
      nextBatches[idx] = finalized;
      await this.commit(this.prune({ ...this.state, batches: nextBatches }, nowMs));
      return finalized;
    });
  }
  /** 任何外部或原生恢复意图：立即作废旧归档代次并记录保守 24h 冷却。 */
  async recordExternalUnarchive(sessionId, reason) {
    await this.enqueue(async () => {
      const nowMs = this.now();
      const nextGenerations = this.state.generations.map(
        (g) => g.sessionId === sessionId && g.active ? { ...g, active: false, invalidatedAt: nowMs, invalidationReason: reason } : g
      );
      const nextCooldowns = [
        ...stateFilterOut(this.state.cooldowns, sessionId),
        { sessionId, until: nowMs + RESTORE_COOLDOWN_MS, reason, recordedAt: nowMs }
      ];
      await this.commit({ ...this.state, generations: nextGenerations, cooldowns: nextCooldowns });
    });
  }
  /** 原生界面或外部插件归档同一会话时，立即作废之前的归档批次代次，防止误撤回。 */
  async recordExternalArchive(sessionId) {
    await this.enqueue(async () => {
      const hasActive = this.state.generations.some((g) => g.sessionId === sessionId && g.active);
      if (!hasActive) return;
      const nowMs = this.now();
      const nextGenerations = this.state.generations.map(
        (g) => g.sessionId === sessionId && g.active ? { ...g, active: false, invalidatedAt: nowMs, invalidationReason: "external_archive" } : g
      );
      await this.commit({ ...this.state, generations: nextGenerations });
    });
  }
  /** 监听空窗或异常后，保守暂停自动写满一个冷却期。 */
  async recordMonitoringGap(atMs = this.now()) {
    await this.enqueue(async () => {
      const until = Math.max(this.state.monitoringPausedUntil, atMs + RESTORE_COOLDOWN_MS);
      await this.commit({ ...this.state, monitoringPausedUntil: until });
    });
  }
  canRestoreFromBatch(batchId, sessionId, currentLifecycleRef) {
    const gen = this.state.generations.find(
      (g) => g.sessionId === sessionId && g.sourceBatchId === batchId && g.active
    );
    if (!gen) return false;
    return gen.lifecycleRef === currentLifecycleRef;
  }
  restorableIdsForBatch(batchId, lifecycleOf, archivedIds) {
    const out = [];
    for (const g of this.state.generations) {
      if (g.sourceBatchId !== batchId || !g.active) continue;
      if (!archivedIds.has(g.sessionId)) continue;
      const currentRef = lifecycleOf(g.sessionId);
      if (currentRef === void 0 || currentRef !== g.lifecycleRef) continue;
      out.push(g.sessionId);
    }
    return out;
  }
  isInCooldown(sessionId, nowMs = this.now()) {
    const entry = this.state.cooldowns.find((c) => c.sessionId === sessionId);
    return entry !== void 0 && entry.until > nowMs;
  }
  async activeCooldownIds(nowMs = this.now()) {
    const out = /* @__PURE__ */ new Set();
    for (const c of this.state.cooldowns) {
      if (c.until > nowMs) out.add(c.sessionId);
    }
    return out;
  }
  isMonitoringPaused(nowMs = this.now()) {
    return this.state.monitoringPausedUntil > nowMs;
  }
  async close() {
    await this.tail;
    this.closed = true;
    try {
      this.domain.close?.();
    } catch {
    }
  }
}
function stateFilterOut(items, sessionId) {
  return items.filter((c) => c.sessionId !== sessionId);
}
function countItems(items) {
  let succeeded = 0;
  let skipped = 0;
  let failed = 0;
  let uncertain = 0;
  let notStarted = 0;
  for (const item of items) {
    if (item.state === "succeeded") succeeded++;
    else if (item.state === "skipped") skipped++;
    else if (item.state === "failed") failed++;
    else if (item.state === "uncertain" || item.state === "applying" || item.state === "pending") uncertain++;
    else if (item.state === "notStarted") notStarted++;
  }
  return { requested: items.length, succeeded, skipped, failed, uncertain, notStarted };
}
export {
  ArchiveJournal,
  JournalAuditError,
  archiveJournalDomainSpec,
  archiveJournalStateSchema,
  summarizeBatch
};
