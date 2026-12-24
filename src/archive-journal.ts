import { defineDomain, type DomainGlobalSpec } from "@deepseek-ai/dsh-storage-domain";
import {
  BATCH_HISTORY_TTL_MS,
  MAX_BATCH_HISTORY,
  RESTORE_COOLDOWN_MS,
  deriveBatchStatus,
  type ArchiveBatchStatus,
  type ArchiveErrorCode,
} from "./archive-policy.js";

/**
 * 持久化批次日志、防重认领、归档代次与恢复冷却。
 * 复用宿主 `storageDomain` 按 profile 隔离；单次状态跃迁原子写入。
 */

export type ArchiveAction = "archive" | "restore";
export type ArchiveSource = "chat" | "automation";
export type JournalItemState = "pending" | "applying" | "succeeded" | "skipped" | "failed" | "uncertain" | "notStarted";

export interface JournalItem {
  readonly sessionId: string;
  readonly lifecycleRef: string;
  readonly observedUpdatedAt?: number;
  readonly days?: number;
  readonly state: JournalItemState;
  readonly reason?: string;
  readonly archiveGeneration?: number;
  readonly changedAt?: number;
}

export interface JournalBatch {
  readonly schemaVersion: 1;
  readonly batchId: string;
  readonly action: ArchiveAction;
  readonly source: ArchiveSource;
  readonly workspaceId: string;
  readonly principalRef: string;
  readonly requestKey: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly status: ArchiveBatchStatus;
  readonly sourceBatchId?: string;
  readonly automationId?: string;
  readonly runId?: string;
  readonly policyRevision?: number;
  readonly items: readonly JournalItem[];
}

export interface JournalClaim {
  readonly requestKey: string;
  readonly batchId: string;
  readonly payloadHash: string;
  readonly createdAt: number;
}

export interface JournalCooldown {
  readonly sessionId: string;
  readonly until: number;
  readonly reason: string;
  readonly recordedAt: number;
}

export interface JournalGeneration {
  readonly sessionId: string;
  readonly lifecycleRef: string;
  readonly archiveGeneration: number;
  readonly active: boolean;
  readonly sourceBatchId: string;
  readonly archivedAt: number;
  readonly invalidatedAt?: number;
  readonly invalidationReason?: string;
}

export interface JournalState {
  readonly schemaVersion: 1;
  readonly nextGen: number;
  readonly monitoringPausedUntil: number;
  readonly historyEvicted: boolean;
  readonly batches: readonly JournalBatch[];
  readonly claims: readonly JournalClaim[];
  readonly cooldowns: readonly JournalCooldown[];
  readonly generations: readonly JournalGeneration[];
}

const INITIAL_JOURNAL_STATE: JournalState = {
  schemaVersion: 1,
  nextGen: 1,
  monitoringPausedUntil: 0,
  historyEvicted: false,
  batches: [],
  claims: [],
  cooldowns: [],
  generations: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const archiveJournalStateSchema = {
  parse(input: unknown): JournalState {
    if (!isRecord(input)) throw new TypeError("归档日志存储损坏：根对象无效");
    if (input.schemaVersion !== 1) throw new TypeError(`不支持的归档日志版本：${String(input.schemaVersion)}`);
    if (typeof input.nextGen !== "number" || !Number.isInteger(input.nextGen) || input.nextGen < 1) {
      throw new TypeError("归档日志 nextGen 无效");
    }
    if (typeof input.monitoringPausedUntil !== "number" || !Number.isFinite(input.monitoringPausedUntil)) {
      throw new TypeError("归档日志 monitoringPausedUntil 无效");
    }
    if (
      !Array.isArray(input.batches) ||
      !Array.isArray(input.claims) ||
      !Array.isArray(input.cooldowns) ||
      !Array.isArray(input.generations)
    ) {
      throw new TypeError("归档日志集合字段损坏");
    }
    return {
      schemaVersion: 1,
      nextGen: input.nextGen,
      monitoringPausedUntil: input.monitoringPausedUntil,
      historyEvicted: input.historyEvicted === true,
      batches: input.batches as JournalBatch[],
      claims: input.claims as JournalClaim[],
      cooldowns: input.cooldowns as JournalCooldown[],
      generations: input.generations as JournalGeneration[],
    };
  },
  safeParse(value: unknown) {
    try { return { success: true as const, data: this.parse(value) }; }
    catch (error) { return { success: false as const, error }; }
  },
};

export const archiveJournalDomainSpec = defineDomain({
  name: "archive_manager_journal_v1",
  version: 1,
  tables: {},
  global: {
    schema: archiveJournalStateSchema as unknown as DomainGlobalSpec<JournalState>["schema"],
    initial: INITIAL_JOURNAL_STATE,
  },
});

export interface JournalHost {
  storageDomain?: {
    open(spec: typeof archiveJournalDomainSpec): Promise<{
      global: { get(): unknown; set(next: JournalState): Promise<void> };
      close?(): void;
    }>;
  };
  get?(name: string): unknown;
}

export interface CreateBatchInput {
  readonly batchId: string;
  readonly action: ArchiveAction;
  readonly source: ArchiveSource;
  readonly workspaceId: string;
  readonly principalRef: string;
  readonly requestKey: string;
  readonly payloadHash: string;
  readonly sourceBatchId?: string;
  readonly automationId?: string;
  readonly runId?: string;
  readonly policyRevision?: number;
  readonly items: readonly {
    readonly sessionId: string;
    readonly lifecycleRef: string;
    readonly observedUpdatedAt?: number;
    readonly days?: number;
  }[];
}

export interface BatchResultSummary {
  readonly batchId: string;
  readonly action: ArchiveAction;
  readonly status: ArchiveBatchStatus;
  readonly requested: number;
  readonly succeeded: string[];
  readonly skipped: { sessionId: string; reason: string }[];
  readonly failed: { sessionId: string; reason: string }[];
  readonly uncertain: { sessionId: string; reason: string }[];
  readonly notStarted: string[];
  readonly sourceBatchId?: string;
}

export function summarizeBatch(batch: JournalBatch): BatchResultSummary {
  const succeeded: string[] = [];
  const skipped: { sessionId: string; reason: string }[] = [];
  const failed: { sessionId: string; reason: string }[] = [];
  const uncertain: { sessionId: string; reason: string }[] = [];
  const notStarted: string[] = [];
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
    ...(batch.sourceBatchId === undefined ? {} : { sourceBatchId: batch.sourceBatchId }),
  };
}

export class JournalAuditError extends Error {
  readonly code: ArchiveErrorCode;
  readonly batchId?: string;
  constructor(code: ArchiveErrorCode, message: string, batchId?: string) {
    super(message);
    this.name = "JournalAuditError";
    this.code = code;
    if (batchId !== undefined) this.batchId = batchId;
  }
}

export class ArchiveJournal {
  private readonly domain: { global: { get(): unknown; set(next: JournalState): Promise<void> }; close?(): void };
  private readonly now: () => number;
  private state: JournalState;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;

  private constructor(
    domain: { global: { get(): unknown; set(next: JournalState): Promise<void> }; close?(): void },
    initialState: JournalState,
    now: () => number,
  ) {
    this.domain = domain;
    this.state = initialState;
    this.now = now;
  }

  static async open(host: JournalHost, options: { now?: () => number } = {}): Promise<ArchiveJournal> {
    const storageDomain = ((typeof host.get === "function" ? host.get("storageDomain") : undefined) ?? host.storageDomain) as JournalHost["storageDomain"];
    if (!storageDomain || typeof storageDomain.open !== "function") {
      throw new JournalAuditError("AUDIT_UNAVAILABLE", "宿主存储域不可用，无法记录归档批次审计。");
    }
    const domain = await storageDomain.open(archiveJournalDomainSpec);
    let parsed: JournalState;
    try {
      parsed = archiveJournalStateSchema.parse(domain.global.get());
    } catch {
      throw new JournalAuditError("AUDIT_UNAVAILABLE", "归档日志存储损坏或格式不受支持，已阻止写入。");
    }
    const now = options.now ?? Date.now;
    const journal = new ArchiveJournal(domain, parsed, now);
    await journal.recoverOnStart();
    return journal;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(async () => {
      if (this.closed) {
        throw new JournalAuditError("AUDIT_UNAVAILABLE", "归档日志已关闭。");
      }
      return await fn();
    });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async commit(next: JournalState): Promise<void> {
    await this.domain.global.set(next);
    this.state = next;
  }

  private prune(state: JournalState, nowMs: number): JournalState {
    const cutoff = nowMs - BATCH_HISTORY_TTL_MS;
    const runningBatches: JournalBatch[] = [];
    const finishedBatches: JournalBatch[] = [];
    for (const b of state.batches) {
      if (b.status === "running") runningBatches.push(b);
      else finishedBatches.push(b);
    }
    // 保留仍在有效期且总数不超过上限的已结束批次
    finishedBatches.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    const keptFinished: JournalBatch[] = [];
    let evicted = state.historyEvicted;
    for (const b of finishedBatches) {
      const ts = Date.parse(b.finishedAt ?? b.startedAt);
      if (keptFinished.length < MAX_BATCH_HISTORY && Number.isFinite(ts) && ts >= cutoff) {
        keptFinished.push(b);
      } else {
        evicted = true;
      }
    }
    // 冷却与防重独立保留：仅清理已过期的冷却项
    const keptCooldowns = state.cooldowns.filter((c) => c.until > nowMs);
    return {
      ...state,
      historyEvicted: evicted,
      batches: [...runningBatches, ...keptFinished],
      cooldowns: keptCooldowns,
    };
  }

  /** 启动恢复：中断的 applying 标为 uncertain，未提交项标为 notStarted，绝不自动续跑。 */
  private async recoverOnStart(): Promise<void> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let dirty = false;
    const nextBatches = this.state.batches.map((batch) => {
      if (batch.status !== "running") return batch;
      dirty = true;
      const items = batch.items.map((item): JournalItem => {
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
      // 检测到异常中断的运行批次时，同时保守暂停无人值守写入满一个冷却期
      const monitoringPausedUntil = Math.max(this.state.monitoringPausedUntil, nowMs + RESTORE_COOLDOWN_MS);
      await this.commit(this.prune({ ...this.state, batches: nextBatches, monitoringPausedUntil }, nowMs));
    }
  }

  get historyEvicted(): boolean {
    return this.state.historyEvicted;
  }

  findClaim(requestKey: string): JournalClaim | undefined {
    return this.state.claims.find((c) => c.requestKey === requestKey);
  }

  getBatch(batchId: string): JournalBatch | undefined {
    return this.state.batches.find((b) => b.batchId === batchId);
  }

  listBatches(workspaceId?: string): JournalBatch[] {
    const list = workspaceId === undefined
      ? [...this.state.batches]
      : this.state.batches.filter((b) => b.workspaceId === workspaceId);
    return list.sort((a, b) => {
      const ta = Date.parse(a.startedAt);
      const tb = Date.parse(b.startedAt);
      if (ta !== tb) return tb - ta;
      return a.batchId < b.batchId ? -1 : a.batchId > b.batchId ? 1 : 0;
    });
  }

  async createBatch(input: CreateBatchInput): Promise<JournalBatch> {
    return this.enqueue(async () => {
      const existing = this.state.claims.find((c) => c.requestKey === input.requestKey);
      if (existing) {
        if (existing.payloadHash !== input.payloadHash) {
          throw new JournalAuditError("CONFLICT", "请求键已存在且参数不一致。", existing.batchId);
        }
        const batch = this.state.batches.find((b) => b.batchId === existing.batchId);
        if (batch) return batch;
        throw new JournalAuditError("CONFLICT", "原请求已完成但历史已淘汰，禁止重复执行。", existing.batchId);
      }
      const nowMs = this.now();
      const batch: JournalBatch = {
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
        ...(input.sourceBatchId === undefined ? {} : { sourceBatchId: input.sourceBatchId }),
        ...(input.automationId === undefined ? {} : { automationId: input.automationId }),
        ...(input.runId === undefined ? {} : { runId: input.runId }),
        ...(input.policyRevision === undefined ? {} : { policyRevision: input.policyRevision }),
        items: input.items.map((item) => ({
          sessionId: item.sessionId,
          lifecycleRef: item.lifecycleRef,
          ...(item.observedUpdatedAt === undefined ? {} : { observedUpdatedAt: item.observedUpdatedAt }),
          ...(item.days === undefined ? {} : { days: item.days }),
          state: "pending" as const,
        })),
      };
      const claim: JournalClaim = {
        requestKey: input.requestKey,
        batchId: input.batchId,
        payloadHash: input.payloadHash,
        createdAt: nowMs,
      };
      await this.commit({
        ...this.state,
        batches: [batch, ...this.state.batches],
        claims: [...this.state.claims, claim],
      });
      return batch;
    });
  }

  private mutateItem(
    batchId: string,
    sessionId: string,
    update: (item: JournalItem, state: JournalState, nowMs: number) => { item: JournalItem; statePatch?: Partial<JournalState>; returnValue?: unknown },
  ): Promise<unknown> {
    return this.enqueue(async () => {
      const nowMs = this.now();
      const idx = this.state.batches.findIndex((b) => b.batchId === batchId);
      if (idx < 0) throw new JournalAuditError("NOT_FOUND", "批次不存在。");
      const batch = this.state.batches[idx];
      const itemIdx = batch.items.findIndex((i) => i.sessionId === sessionId);
      if (itemIdx < 0) throw new JournalAuditError("NOT_FOUND", "批次条目不存在。");
      const outcome = update(batch.items[itemIdx], this.state, nowMs);
      const nextItems = [...batch.items];
      nextItems[itemIdx] = outcome.item;
      const nextBatches = [...this.state.batches];
      nextBatches[idx] = { ...batch, items: nextItems };
      await this.commit({
        ...this.state,
        ...outcome.statePatch,
        batches: nextBatches,
      });
      return outcome.returnValue;
    });
  }

  async markItemApplying(batchId: string, sessionId: string): Promise<void> {
    await this.mutateItem(batchId, sessionId, (item, _state, nowMs) => ({
      item: { ...item, state: "applying", changedAt: nowMs },
    }));
  }

  async markItemSucceeded(
    batchId: string,
    sessionId: string,
    options: { archiveNow?: number; isRestore?: boolean } = {},
  ): Promise<number | undefined> {
    return (await this.mutateItem(batchId, sessionId, (item, state, nowMs) => {
      const ts = options.archiveNow ?? nowMs;
      if (options.isRestore) {
        const nextGenerations = state.generations.map((g) =>
          g.sessionId === sessionId && g.active
            ? { ...g, active: false, invalidatedAt: ts, invalidationReason: "restored" }
            : g,
        );
        const nextCooldowns = [
          ...state.cooldowns.filter((c) => c.sessionId !== sessionId),
          { sessionId, until: ts + RESTORE_COOLDOWN_MS, reason: "restored", recordedAt: ts },
        ];
        return {
          item: { ...item, state: "succeeded", changedAt: ts },
          statePatch: { generations: nextGenerations, cooldowns: nextCooldowns },
        };
      }
      const gen = state.nextGen;
      const nextGenerations = [
        ...state.generations.map((g) =>
          g.sessionId === sessionId && g.active
            ? { ...g, active: false, invalidatedAt: ts, invalidationReason: "superseded" }
            : g,
        ),
        {
          sessionId,
          lifecycleRef: item.lifecycleRef,
          archiveGeneration: gen,
          active: true,
          sourceBatchId: batchId,
          archivedAt: ts,
        },
      ];
      return {
        item: { ...item, state: "succeeded", archiveGeneration: gen, changedAt: ts },
        statePatch: { nextGen: gen + 1, generations: nextGenerations },
        returnValue: gen,
      };
    })) as number | undefined;
  }

  async markItemSkipped(batchId: string, sessionId: string, reason: string): Promise<void> {
    await this.mutateItem(batchId, sessionId, (item, _state, nowMs) => ({
      item: { ...item, state: "skipped", reason, changedAt: nowMs },
    }));
  }

  async markItemFailed(batchId: string, sessionId: string, reason: string): Promise<void> {
    await this.mutateItem(batchId, sessionId, (item, _state, nowMs) => ({
      item: { ...item, state: "failed", reason, changedAt: nowMs },
    }));
  }

  async markItemUncertain(batchId: string, sessionId: string, reason: string): Promise<void> {
    await this.mutateItem(batchId, sessionId, (item, _state, nowMs) => ({
      item: { ...item, state: "uncertain", reason, changedAt: nowMs },
    }));
  }

  async finalizeBatch(batchId: string, cancelled: boolean, cancelReason = "cancelled"): Promise<JournalBatch> {
    return this.enqueue(async () => {
      const nowMs = this.now();
      const idx = this.state.batches.findIndex((b) => b.batchId === batchId);
      if (idx < 0) throw new JournalAuditError("NOT_FOUND", "批次不存在。");
      const batch = this.state.batches[idx];
      const items = batch.items.map((item): JournalItem =>
        item.state === "pending"
          ? { ...item, state: "notStarted", reason: cancelled ? cancelReason : "stopped", changedAt: nowMs }
          : item,
      );
      const status = deriveBatchStatus(countItems(items), cancelled);
      const finalized: JournalBatch = {
        ...batch,
        items,
        status,
        finishedAt: new Date(nowMs).toISOString(),
      };
      const nextBatches = [...this.state.batches];
      nextBatches[idx] = finalized;
      await this.commit(this.prune({ ...this.state, batches: nextBatches }, nowMs));
      return finalized;
    });
  }

  /** 任何外部或原生恢复意图：立即作废旧归档代次并记录保守 24h 冷却。 */
  async recordExternalUnarchive(sessionId: string, reason: string): Promise<void> {
    await this.enqueue(async () => {
      const nowMs = this.now();
      const nextGenerations = this.state.generations.map((g) =>
        g.sessionId === sessionId && g.active
          ? { ...g, active: false, invalidatedAt: nowMs, invalidationReason: reason }
          : g,
      );
      const nextCooldowns = [
        ...stateFilterOut(this.state.cooldowns, sessionId),
        { sessionId, until: nowMs + RESTORE_COOLDOWN_MS, reason, recordedAt: nowMs },
      ];
      await this.commit({ ...this.state, generations: nextGenerations, cooldowns: nextCooldowns });
    });
  }

  /** 原生界面或外部插件归档同一会话时，立即作废之前的归档批次代次，防止误撤回。 */
  async recordExternalArchive(sessionId: string): Promise<void> {
    await this.enqueue(async () => {
      const hasActive = this.state.generations.some((g) => g.sessionId === sessionId && g.active);
      if (!hasActive) return;
      const nowMs = this.now();
      const nextGenerations = this.state.generations.map((g) =>
        g.sessionId === sessionId && g.active
          ? { ...g, active: false, invalidatedAt: nowMs, invalidationReason: "external_archive" }
          : g,
      );
      await this.commit({ ...this.state, generations: nextGenerations });
    });
  }

  /** 监听空窗或异常后，保守暂停自动写满一个冷却期。 */
  async recordMonitoringGap(atMs = this.now()): Promise<void> {
    await this.enqueue(async () => {
      const until = Math.max(this.state.monitoringPausedUntil, atMs + RESTORE_COOLDOWN_MS);
      await this.commit({ ...this.state, monitoringPausedUntil: until });
    });
  }

  canRestoreFromBatch(batchId: string, sessionId: string, currentLifecycleRef: string): boolean {
    const gen = this.state.generations.find(
      (g) => g.sessionId === sessionId && g.sourceBatchId === batchId && g.active,
    );
    if (!gen) return false;
    return gen.lifecycleRef === currentLifecycleRef;
  }

  restorableIdsForBatch(batchId: string, lifecycleOf: (sessionId: string) => string | undefined, archivedIds: ReadonlySet<string>): string[] {
    const out: string[] = [];
    for (const g of this.state.generations) {
      if (g.sourceBatchId !== batchId || !g.active) continue;
      if (!archivedIds.has(g.sessionId)) continue;
      const currentRef = lifecycleOf(g.sessionId);
      if (currentRef === undefined || currentRef !== g.lifecycleRef) continue;
      out.push(g.sessionId);
    }
    return out;
  }

  isInCooldown(sessionId: string, nowMs = this.now()): boolean {
    const entry = this.state.cooldowns.find((c) => c.sessionId === sessionId);
    return entry !== undefined && entry.until > nowMs;
  }

  async activeCooldownIds(nowMs = this.now()): Promise<ReadonlySet<string>> {
    const out = new Set<string>();
    for (const c of this.state.cooldowns) {
      if (c.until > nowMs) out.add(c.sessionId);
    }
    return out;
  }

  isMonitoringPaused(nowMs = this.now()): boolean {
    return this.state.monitoringPausedUntil > nowMs;
  }

  async close(): Promise<void> {
    await this.tail;
    this.closed = true;
    try { this.domain.close?.(); } catch {}
  }
}

function stateFilterOut(items: readonly JournalCooldown[], sessionId: string): JournalCooldown[] {
  return items.filter((c) => c.sessionId !== sessionId);
}

function countItems(items: readonly JournalItem[]) {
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
