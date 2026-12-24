import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { SessionId } from "@deepseek-ai/dsh-session";
import {
  ArchiveToolError,
  MAX_PLANS_PER_SESSION,
  PLAN_TTL_MS,
  classifyCandidate,
  decodeCursor,
  encodeCursor,
  isAutomationSessionId,
  parseArchiveHistoryArgs,
  parseArchiveListArgs,
  parseArchiveRestoreArgs,
  parseArchiveSessionsArgs,
  sortIdleCandidates,
  stableSerialize,
  type ArchiveExclusionReason,
} from "./archive-policy.js";
import {
  buildCandidateFacts,
  buildWorkspaceOwnershipIndex,
  lifecycleRefForHeader,
  readProtectionSnapshot,
  resolveUniqueWorkspaceOwner,
  type StoredHeaderLike,
} from "./archive-facts.js";
import {
  ArchiveJournal,
  summarizeBatch,
} from "./archive-journal.js";

/**
 * 统一归档服务：承接 4 个独立 Agent 工具（同时适配普通对话与定时任务会话）。
 *
 * 经 G0 真实宿主探针验证：
 * - `AsyncLocalStorage` 可穿透 `WorkspaceRegistry.enqueueOperation` 与 Cordis traceable proxy；
 * - 在 `workspace/session-activity` waterfall 内做写前串行复核可无副作用中止写入；
 * - 仅当 `workspace/session-archived` 在本服务 ALS 令牌下触发时才计为本批新增成功与代次。
 *
 * 权限模型对齐 DSH 原生权限预设：
 * - `read-only`：仅只读查询/预览，禁止写入；
 * - `workspace-write`：限当前会话唯一归属工作区，写入须经宿主 `approval.request()` 人工确认（无人值守 `never` 下 fail-closed）；
 * - `danger-full-access`（Full access）：支持指定任意未隐藏工作区 ID 并直接执行安全归档/恢复（含已授予 Full access 的定时任务）。
 * 所有模式下均强制执行保护条件、禁止强停与永久删除、单次上限、写前复核、批次落账与恢复冷却。
 */

export interface ArchiveCaller {
  readonly sessionId: string;
  readonly principalRef: string;
  readonly workspaceId?: string;
  readonly agent?: unknown;
  readonly callId?: unknown;
}

type SessionAccessLevel = "read-only" | "workspace-write" | "full-access" | "unknown";

interface PermissionPresetsServiceLike {
  current?(session: unknown): string;
}

interface SandboxPolicyServiceLike {
  resolve?(request?: { session?: unknown }): { mode?: string } | undefined;
  overrideOf?(session: unknown): string | undefined;
}

interface PreviewPlanBase {
  readonly planId: string;
  readonly kind: "archive" | "restore";
  readonly principalRef: string;
  readonly callerSessionId: string;
  readonly workspaceId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  claimedBatchId?: string;
  claimedSubsetKey?: string;
}

interface ArchivePreviewPlan extends PreviewPlanBase {
  readonly kind: "archive";
  readonly days: number;
  readonly asOf: number;
  readonly candidates: readonly { readonly sessionId: string; readonly lifecycleRef: string; readonly updatedAt: number }[];
}

interface RestorePreviewPlan extends PreviewPlanBase {
  readonly kind: "restore";
  readonly sourceBatchId: string | null;
  readonly candidates: readonly { readonly sessionId: string; readonly lifecycleRef: string }[];
}

interface ActiveAttributionToken {
  readonly opId: string;
  readonly kind: "archive" | "restore";
  readonly sessionId: string;
  recheck?: () => Promise<string | undefined>;
  archivedObserved: boolean;
  unarchivingObserved: boolean;
}

interface ApprovalServiceLike {
  readonly config?: { readonly policy?: string };
  overrideOf?(session: unknown): string | undefined;
  request?(req: { agent: unknown; toolName: string; callId?: unknown; reason?: string; signal?: AbortSignal }): Promise<string>;
}

interface RegistryLike {
  list(): readonly { readonly id: string; readonly title?: string; readonly sessionIds?: readonly string[] }[];
  readonly archivedSessionIds: readonly string[];
  readonly pinnedSessionIds: readonly string[];
  archiveSession(id: unknown): Promise<void>;
  unarchiveSession(id: unknown): Promise<unknown>;
  favoriteSessionsReadOnly?(): Promise<{ favoriteSessionIds: string[] }>;
  archivedWorkspacesReadOnly?(): Promise<{ archivedWorkspaces: { workspaceId: string }[] }>;
}

interface HostContextLike {
  get(name: string): unknown;
  on?(event: string, listener: (...args: never[]) => unknown): () => void;
  logger?: { warn?(message: string): void };
}

function hashPayload(value: unknown): string {
  return createHash("sha256").update(stableSerialize(value)).digest("hex").slice(0, 32);
}

function incExcluded(map: Partial<Record<ArchiveExclusionReason, number>>, reason: ArchiveExclusionReason): void {
  map[reason] = (map[reason] ?? 0) + 1;
}

/**
 * 探测宿主 workspaceRegistry 是否发出可靠的归档/恢复事件。
 * 0.2.2-rc.1 的真实实现包含 enqueueOperation，但不触发 workspace/session-archived 与
 * workspace/session-unarchiving，无法在并发下安全归因，须保守降级为只读（fail-closed）。
 */
function hasArchiveAttributionEvents(reg: RegistryLike | undefined): boolean {
  if (!reg) return false;
  let archiveSawReal = false;
  let archiveHasEvent = false;
  let archiveCallsFollowUp = false;
  let followUpHasEvent = false;
  let unarchiveSawReal = false;
  let unarchiveHasEvent = false;
  let cursor: object | null = reg as object;
  while (cursor) {
    const archiveDesc = Object.getOwnPropertyDescriptor(cursor, "archiveSession");
    if (typeof archiveDesc?.value === "function") {
      const src = Function.prototype.toString.call(archiveDesc.value);
      if (src.includes("enqueueOperation")) archiveSawReal = true;
      if (src.includes("workspace/session-archived")) archiveHasEvent = true;
      if (src.includes("admitArchiveFollowUp")) archiveCallsFollowUp = true;
    }
    const followUpDesc = Object.getOwnPropertyDescriptor(cursor, "admitArchiveFollowUp");
    if (typeof followUpDesc?.value === "function") {
      const src = Function.prototype.toString.call(followUpDesc.value);
      if (src.includes("workspace/session-archived")) followUpHasEvent = true;
    }
    const unarchiveDesc = Object.getOwnPropertyDescriptor(cursor, "unarchiveSession");
    if (typeof unarchiveDesc?.value === "function") {
      const src = Function.prototype.toString.call(unarchiveDesc.value);
      if (src.includes("enqueueOperation")) unarchiveSawReal = true;
      if (src.includes("workspace/session-unarchiving")) unarchiveHasEvent = true;
    }
    cursor = Object.getPrototypeOf(cursor);
  }
  const archiveOk = !archiveSawReal || archiveHasEvent || (archiveCallsFollowUp && followUpHasEvent);
  const unarchiveOk = !unarchiveSawReal || unarchiveHasEvent;
  return archiveOk && unarchiveOk;
}

export class ArchiveService {
  private readonly ctx: HostContextLike;
  private journalInstance: ArchiveJournal | undefined;
  private journalPromise: Promise<ArchiveJournal> | undefined;
  private readonly now: () => number;
  private readonly profileRef: string;
  private readonly als = new AsyncLocalStorage<ActiveAttributionToken>();
  private readonly plansBySession = new Map<string, (ArchivePreviewPlan | RestorePreviewPlan)[]>();
  private readonly inFlightRequests = new Map<string, Promise<unknown>>();
  private readonly unsubs: (() => void)[] = [];
  private disposed = false;
  private inFlight = 0;
  private drainResolvers: (() => void)[] = [];

  private constructor(
    ctx: HostContextLike,
    journal: ArchiveJournal | undefined,
    options: { now?: () => number; profileRef?: string },
  ) {
    this.ctx = ctx;
    this.journalInstance = journal;
    this.now = options.now ?? Date.now;
    this.profileRef = options.profileRef ?? "default";
    this.installHooks();
  }

  /** 延迟创建：启用时不打开存储域，首次调用或收到外部归档/恢复事件时再打开并执行崩溃恢复。 */
  static createLazy(
    ctx: HostContextLike,
    options: { now?: () => number; profileRef?: string } = {},
  ): ArchiveService {
    return new ArchiveService(ctx, undefined, options);
  }

  static async create(
    ctx: HostContextLike,
    options: { now?: () => number; profileRef?: string } = {},
  ): Promise<ArchiveService> {
    const journal = await ArchiveJournal.open(ctx as { get(name: string): unknown }, { now: options.now });
    return new ArchiveService(ctx, journal, options);
  }

  private async ensureJournal(): Promise<ArchiveJournal> {
    if (this.journalInstance) return this.journalInstance;
    if (!this.journalPromise) {
      this.journalPromise = ArchiveJournal.open(this.ctx as { get(name: string): unknown }, { now: this.now })
        .then((opened) => {
          this.journalInstance = opened;
          return opened;
        })
        .catch((error) => {
          this.journalPromise = undefined;
          throw error;
        });
    }
    return this.journalPromise;
  }

  private get journal(): ArchiveJournal {
    if (!this.journalInstance) {
      throw new ArchiveToolError("AUDIT_UNAVAILABLE", "归档日志尚未初始化。");
    }
    return this.journalInstance;
  }

  private installHooks(): void {
    if (typeof this.ctx.on !== "function") return;
    const stopActivity = this.ctx.on("workspace/session-activity", async (ev: { sessionId?: string }, next: () => Promise<string[]>) => {
      const store = this.als.getStore();
      if (store && store.kind === "archive" && store.sessionId === String(ev?.sessionId ?? "") && store.recheck) {
        const reason = await store.recheck();
        if (reason !== undefined) {
          return [`archive-recheck:${reason}`];
        }
      }
      return await next();
    });
    const stopArchived = this.ctx.on("workspace/session-archived", (ev: { sessionId?: string }) => {
      const sid = String(ev?.sessionId ?? "");
      const store = this.als.getStore();
      if (store && store.kind === "archive" && store.sessionId === sid) {
        store.archivedObserved = true;
        return;
      }
      // 外部（如原生 UI）归档同一会话：作废先前归档批次代次，防止误撤回
      void this.ensureJournal()
        .then((j) => j.recordExternalArchive(sid))
        .catch((err) => {
          this.ctx.logger?.warn?.(`archive-manager: failed to record external archive: ${String(err)}`);
        });
    });
    const stopUnarchiving = this.ctx.on("workspace/session-unarchiving", (ev: { sessionId?: string }) => {
      const sid = String(ev?.sessionId ?? "");
      const store = this.als.getStore();
      if (store && store.kind === "restore" && store.sessionId === sid) {
        store.unarchivingObserved = true;
        return;
      }
      // 恢复前事件即刻保守记冷却与作废旧批次归属
      void this.ensureJournal()
        .then((j) => j.recordExternalUnarchive(sid, "external_unarchiving"))
        .catch((err) => {
          this.ctx.logger?.warn?.(`archive-manager: failed to record external unarchive: ${String(err)}`);
        });
    });
    if (typeof stopActivity === "function") this.unsubs.push(stopActivity);
    if (typeof stopArchived === "function") this.unsubs.push(stopArchived);
    if (typeof stopUnarchiving === "function") this.unsubs.push(stopUnarchiving);
  }

  private assertAlive(): void {
    if (this.disposed) {
      throw new ArchiveToolError("UNSUPPORTED", "归档服务已卸载，请稍后重试。");
    }
  }

  private registry(): RegistryLike {
    const reg = this.ctx.get("workspaceRegistry") as RegistryLike | undefined;
    if (!reg || typeof reg.list !== "function") {
      throw new ArchiveToolError("UNSUPPORTED", "宿主工作区注册表不可用。");
    }
    return reg;
  }

  /** 按工作区成员关系解析某个会话的唯一归属；无归属或多归属返回 undefined。 */
  resolveWorkspaceForSession(sessionId: string): string | undefined {
    const reg = this.ctx.get("workspaceRegistry") as RegistryLike | undefined;
    if (!reg || typeof reg.list !== "function") return undefined;
    const index = buildWorkspaceOwnershipIndex(reg, new Set());
    const owner = resolveUniqueWorkspaceOwner(index, sessionId);
    return owner.unique ? owner.workspaceId : undefined;
  }

  /** 解析调用会话在宿主权限预设/沙箱策略下的有效访问级别。 */
  private resolveSessionAccess(caller: ArchiveCaller): SessionAccessLevel {
    const session = (caller.agent as { session?: unknown } | undefined)?.session;
    const presets = this.ctx.get("permissionPresets") as PermissionPresetsServiceLike | undefined;
    if (session && typeof presets?.current === "function") {
      try {
        const current = presets.current(session);
        if (current === "danger-full-access") return "full-access";
        if (current === "read-only") return "read-only";
        if (current === "workspace-write" || current === "auto") return "workspace-write";
      } catch {
        // 无法读取预设时继续回退到 sandboxPolicy
      }
    }
    const sandboxPolicy = this.ctx.get("sandboxPolicy") as SandboxPolicyServiceLike | undefined;
    if (sandboxPolicy) {
      try {
        const mode = typeof sandboxPolicy.resolve === "function"
          ? sandboxPolicy.resolve(session ? { session } : {})?.mode
          : session && typeof sandboxPolicy.overrideOf === "function"
            ? sandboxPolicy.overrideOf(session)
            : undefined;
        if (mode === "danger-full-access") return "full-access";
        if (mode === "read-only") return "read-only";
        if (mode === "workspace-write") return "workspace-write";
      } catch {
        // fail-closed
      }
    }
    return "unknown";
  }

  private resolveTargetWorkspace(caller: ArchiveCaller, requestedWorkspaceId?: string): string {
    const access = this.resolveSessionAccess(caller);
    if (access === "full-access" && requestedWorkspaceId !== undefined) {
      return requestedWorkspaceId;
    }
    const trustedWs = caller.workspaceId ?? this.resolveWorkspaceForSession(caller.sessionId);
    if (!trustedWs) {
      throw new ArchiveToolError("SCOPE_DENIED", "当前会话没有唯一的工作区归属，请指定 workspaceId（需 Full access）或在工作区会话中调用。");
    }
    if (requestedWorkspaceId !== undefined && requestedWorkspaceId !== trustedWs) {
      throw new ArchiveToolError("SCOPE_DENIED", "当前权限仅允许操作会话所属的工作区；如需跨工作区操作，请切换到 Full access。");
    }
    return trustedWs;
  }

  private async readHeaders(): Promise<Map<string, StoredHeaderLike>> {
    const persistence = this.ctx.get("sessionPersistence") as {
      list?: () => Promise<{ header: StoredHeaderLike }[]>;
    } | undefined;
    if (!persistence || typeof persistence.list !== "function") {
      throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "宿主会话持久化列表不可用，已阻止扫描。");
    }
    const items = await persistence.list();
    const map = new Map<string, StoredHeaderLike>();
    for (const entry of items) {
      if (entry?.header?.id) map.set(String(entry.header.id), entry.header);
    }
    // 补全仅在内存中存在但尚未落盘的活跃会话
    const sessions = this.ctx.get("sessions") as { list?: () => { id?: string; header?: StoredHeaderLike }[] } | undefined;
    if (typeof sessions?.list === "function") {
      for (const s of sessions.list()) {
        if (s?.id && s.header && !map.has(String(s.id))) {
          map.set(String(s.id), s.header);
        }
      }
    }
    return map;
  }

  private savePlan(plan: ArchivePreviewPlan | RestorePreviewPlan): void {
    const list = this.plansBySession.get(plan.callerSessionId) ?? [];
    list.push(plan);
    while (list.length > MAX_PLANS_PER_SESSION) list.shift();
    this.plansBySession.set(plan.callerSessionId, list);
  }

  private findPlan(caller: ArchiveCaller, planId: string, kind: "archive" | "restore"): ArchivePreviewPlan | RestorePreviewPlan {
    const list = this.plansBySession.get(caller.sessionId);
    const plan = list?.find((p) => p.planId === planId && p.kind === kind);
    if (!plan || plan.principalRef !== caller.principalRef) {
      throw new ArchiveToolError("NOT_FOUND", "预览计划不存在或已失效，请重新预览。");
    }
    const access = this.resolveSessionAccess(caller);
    if (access === "full-access") {
      // Full access 会话允许跨工作区执行自己创建的预览计划
    } else {
      const trustedWs = caller.workspaceId ?? this.resolveWorkspaceForSession(caller.sessionId);
      if (!trustedWs || plan.workspaceId !== trustedWs) {
        throw new ArchiveToolError("POLICY_CHANGED", "工作区已切换或当前权限不再允许操作该工作区，请重新预览。");
      }
    }
    if (this.now() >= plan.expiresAt && !plan.claimedBatchId) {
      throw new ArchiveToolError("PLAN_EXPIRED", "预览已过期，请重新预览。");
    }
    return plan;
  }

  /** 按 DSH 权限预设鉴权写入：read-only 拒绝、full-access 直接放行、其余须经宿主 `approval.request()` 确认。 */
  private async authorizeWrite(caller: ArchiveCaller, toolName: string, reason: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "操作已取消。");
    const access = this.resolveSessionAccess(caller);
    if (access === "read-only") {
      throw new ArchiveToolError("SCOPE_DENIED", "当前会话为只读权限，禁止执行归档或恢复操作。");
    }
    if (access === "full-access") {
      return;
    }
    const approval = this.ctx.get("approval") as ApprovalServiceLike | undefined;
    if (!approval || typeof approval.request !== "function") {
      throw new ArchiveToolError("CONFIRMATION_REQUIRED", "当前宿主无法提供可信确认弹窗，请前往「设置 → 归档会话」手动操作。");
    }
    const session = (caller.agent as { session?: unknown } | undefined)?.session;
    const policy = (session ? approval.overrideOf?.(session) : undefined) ?? approval.config?.policy;
    if (policy !== "ask") {
      throw new ArchiveToolError(
        "CONFIRMATION_REQUIRED",
        "当前会话处于非交互审批模式（never）且非 Full access 权限，无法代为批准写入；如需定时自动归档，请将任务权限设为 danger-full-access 或改为仅查询报告。",
      );
    }
    let outcome: string;
    try {
      outcome = await approval.request({
        agent: caller.agent ?? { id: caller.sessionId, session },
        toolName,
        ...(caller.callId === undefined ? {} : { callId: caller.callId }),
        reason,
        ...(signal ? { signal } : {}),
      });
    } catch {
      // 宿主 approval.request 在无打开 turn 或审计写入失败时会抛错，必须 fail-closed
      throw new ArchiveToolError("CONFIRMATION_REQUIRED", "当前无可用的交互确认窗口，请前往「设置 → 归档会话」手动操作。");
    }
    if (outcome === "allowed-once") return;
    if (outcome === "cancelled") throw new ArchiveToolError("CANCELLED", "用户已取消操作。");
    if (outcome === "rejected") throw new ArchiveToolError("DECLINED", "用户已拒绝本次操作。");
    throw new ArchiveToolError("CONFIRMATION_REQUIRED", "当前无可用的交互确认窗口，请前往「设置 → 归档会话」手动操作。");
  }

  /** 对同一 requestKey 串行化「查重 → 确认 → 认领 → 执行」，防止并发重放造成假跳过或双弹窗。 */
  private async runSerializedClaim<T>(requestKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.inFlightRequests.get(requestKey) ?? Promise.resolve();
    const task = prev.then(
      () => fn(),
      () => fn(),
    );
    const tail = task.then(() => undefined, () => undefined);
    this.inFlightRequests.set(requestKey, tail);
    try {
      return await task;
    } finally {
      if (this.inFlightRequests.get(requestKey) === tail) {
        this.inFlightRequests.delete(requestKey);
      }
    }
  }

  private async runWithInFlight<T>(fn: () => Promise<T>): Promise<T> {
    this.assertAlive();
    this.inFlight++;
    try {
      return await fn();
    } finally {
      this.inFlight--;
      if (this.inFlight === 0 && this.drainResolvers.length > 0) {
        const pending = this.drainResolvers.splice(0);
        for (const r of pending) r();
      }
    }
  }

  /** `archive_list` · 查询与试算（零持久化、零广播）。 */
  async list(caller: ArchiveCaller, rawArgs: unknown, signal?: AbortSignal) {
    this.assertAlive();
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "操作已取消。");
    const args = parseArchiveListArgs(rawArgs);
    const reg = this.registry();
    const asOf = this.now();

    if (args.state === "workspaces") {
      // 工作区清单不依赖日志冷却状态，直接跳过 ensureJournal 以保证崩溃后首次调用同样零写入
      const protection = await readProtectionSnapshot(reg, async () => new Set<string>());
      const ownership = buildWorkspaceOwnershipIndex(reg, protection.hiddenWorkspaceIds);
      const workspaces = [...ownership.workspaces.values()]
        .filter((ws) => !ws.hidden)
        .sort((a, b) => (a.workspaceId < b.workspaceId ? -1 : a.workspaceId > b.workspaceId ? 1 : 0))
        .map((ws) => {
          let archivedCount = 0;
          let unarchivedCount = 0;
          for (const sid of ws.sessionIds) {
            const owner = resolveUniqueWorkspaceOwner(ownership, sid);
            if (!owner.unique || owner.workspaceId !== ws.workspaceId) continue;
            if (protection.archivedIds.has(sid)) archivedCount++;
            else unarchivedCount++;
          }
          return {
            workspaceId: ws.workspaceId,
            title: ws.title,
            unarchivedCount,
            archivedCount,
          };
        });
      const binding = `${caller.principalRef}:${caller.sessionId}:workspaces`;
      const offset = args.cursor ? (decodeCursor(args.cursor, binding) ?? 0) : 0;
      const page = workspaces.slice(offset, offset + args.limit);
      const nextOffset = offset + page.length;
      return {
        ok: true,
        state: "workspaces" as const,
        asOf: new Date(asOf).toISOString(),
        items: page,
        nextCursor: nextOffset < workspaces.length ? encodeCursor({ offset: nextOffset, binding }) : null,
      };
    }
    await this.ensureJournal();
    const protection = await readProtectionSnapshot(reg, () => this.journal.activeCooldownIds(asOf));
    const ownership = buildWorkspaceOwnershipIndex(reg, protection.hiddenWorkspaceIds);
    const workspaceId = this.resolveTargetWorkspace(caller, args.workspaceId);
    const wsEntry = ownership.workspaces.get(workspaceId);
    if (!wsEntry || wsEntry.hidden) {
      throw new ArchiveToolError("NOT_FOUND", "当前工作区不可用或已隐藏归档。");
    }
    const headers = await this.readHeaders();
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "操作已取消。");

    if (args.state === "idle") {
      const days = args.days!;
      const excluded: Partial<Record<ArchiveExclusionReason, number>> = {};
      const eligibleItems: { sessionId: string; workspaceId: string; updatedAt: number; lifecycleRef: string }[] = [];
      const authorized = new Set([workspaceId]);

      for (const sid of wsEntry.sessionIds) {
        const header = headers.get(sid);
        const facts = buildCandidateFacts(this.ctx, sid, header, ownership, protection, {
          authorizedWorkspaceIds: authorized,
          callerSessionId: caller.sessionId,
        });
        const res = classifyCandidate(facts, { asOf, days });
        if (res.eligible && facts.updatedAt !== undefined) {
          eligibleItems.push({
            sessionId: sid,
            workspaceId,
            updatedAt: facts.updatedAt,
            lifecycleRef: lifecycleRefForHeader(header),
          });
        } else if (!res.eligible) {
          incExcluded(excluded, res.reason);
        }
      }

      const sorted = sortIdleCandidates(eligibleItems);
      const selected = sorted.slice(0, args.limit);
      const deferred = Math.max(0, sorted.length - selected.length);
      let planId: string | null = null;
      let expiresAt: string | null = null;
      let writeBlockedReason: string | undefined;

      if (selected.length > 0) {
        if (this.journal.isMonitoringPaused(asOf)) {
          writeBlockedReason = "监测曾中断，当前处于保守暂停冷却期，暂不创建写入计划。";
        } else {
          planId = `p_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
          const exp = asOf + PLAN_TTL_MS;
          expiresAt = new Date(exp).toISOString();
          this.savePlan({
            planId,
            kind: "archive",
            principalRef: caller.principalRef,
            callerSessionId: caller.sessionId,
            workspaceId,
            days,
            asOf,
            createdAt: asOf,
            expiresAt: exp,
            candidates: selected.map((i) => ({ sessionId: i.sessionId, lifecycleRef: i.lifecycleRef, updatedAt: i.updatedAt })),
          });
        }
      }

      return {
        ok: true,
        state: "idle" as const,
        workspaceId,
        asOf: new Date(asOf).toISOString(),
        days,
        eligible: sorted.length,
        deferred,
        excluded,
        items: selected.map((i) => ({ sessionId: i.sessionId, updatedAt: new Date(i.updatedAt).toISOString() })),
        planId,
        expiresAt,
        ...(writeBlockedReason ? { writeBlockedReason } : {}),
      };
    }

    // 普通列表：unarchived 或 archived，按最后活动倒序、ID 升序
    const wantArchived = args.state === "archived";
    const rows: { sessionId: string; updatedAt: number }[] = [];
    for (const sid of wsEntry.sessionIds) {
      const owner = resolveUniqueWorkspaceOwner(ownership, sid);
      if (!owner.unique || owner.workspaceId !== workspaceId) continue;
      if (protection.archivedIds.has(sid) !== wantArchived) continue;
      const header = headers.get(sid);
      const rawUpdated = typeof header?.updatedAt === "number" ? header.updatedAt : typeof header?.createdAt === "number" ? header.createdAt : 0;
      rows.push({ sessionId: sid, updatedAt: rawUpdated });
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));

    const binding = `${caller.principalRef}:${caller.sessionId}:${workspaceId}:${args.state}`;
    const offset = args.cursor ? (decodeCursor(args.cursor, binding) ?? 0) : 0;
    const page = rows.slice(offset, offset + args.limit);
    const nextOffset = offset + page.length;
    const nextCursor = nextOffset < rows.length ? encodeCursor({ offset: nextOffset, binding }) : null;
    return {
      ok: true,
      state: args.state,
      workspaceId,
      asOf: new Date(asOf).toISOString(),
      items: page.map((r) => ({ sessionId: r.sessionId, updatedAt: new Date(r.updatedAt).toISOString() })),
      nextCursor,
    };
  }

  private assertWriteEventsSupported(): void {
    const reg = this.ctx.get("workspaceRegistry") as RegistryLike | undefined;
    if (!hasArchiveAttributionEvents(reg)) {
      throw new ArchiveToolError(
        "UNSUPPORTED",
        "当前宿主版本缺少归档/恢复事件契约，无法安全归因写入；只读预览仍可用，写入请升级宿主或前往「设置 → 归档会话」手动操作。",
      );
    }
  }

  /** `archive_sessions` · 提交已预览的闲置候选。 */
  async archiveSessions(caller: ArchiveCaller, rawArgs: unknown, signal?: AbortSignal) {
    return this.runWithInFlight(async () => {
      await this.ensureJournal();
      this.assertWriteEventsSupported();
      const args = parseArchiveSessionsArgs(rawArgs);
      const plan = this.findPlan(caller, args.planId, "archive") as ArchivePreviewPlan;
      const candidateMap = new Map(plan.candidates.map((c) => [c.sessionId, c]));
      const chosenIds = args.sessionIds ?? plan.candidates.map((c) => c.sessionId);
      for (const sid of chosenIds) {
        if (!candidateMap.has(sid)) {
          throw new ArchiveToolError("INVALID_INPUT", "sessionIds 必须是本次预览候选的子集。");
        }
      }
      const subsetKey = [...chosenIds].sort().join(",");
      const requestKey = `chat:${this.profileRef}:${caller.principalRef}:archive:${plan.planId}`;
      const payloadHash = hashPayload({ planId: plan.planId, sessionIds: [...chosenIds].sort() });

      return this.runSerializedClaim(requestKey, async () => {
        // 同计划重放判定
        const existingClaim = this.journal.findClaim(requestKey);
        if (existingClaim) {
          if (existingClaim.payloadHash !== payloadHash) {
            throw new ArchiveToolError("CONFLICT", "该预览计划已被其他子集认领，请重新预览。");
          }
          const batch = this.journal.getBatch(existingClaim.batchId);
          if (!batch) {
            throw new ArchiveToolError("CONFLICT", "原批次已完成且历史已淘汰，禁止重复归档。");
          }
          return { ok: true, ...summarizeBatch(batch) };
        }

        if (this.journal.isMonitoringPaused(this.now())) {
          throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "监测曾中断，当前处于保守暂停冷却期，已阻止归档。");
        }

        await this.authorizeWrite(
          caller,
          "archive_sessions",
          `将归档工作区 ${plan.workspaceId} 中闲置满 ${plan.days} 天的 ${chosenIds.length} 条会话（可按批次恢复，不永久删除）。`,
          signal,
        );

        if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "操作已取消。");

        const batchId = `b_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
        const items = chosenIds.map((sid) => {
          const c = candidateMap.get(sid)!;
          return { sessionId: sid, lifecycleRef: c.lifecycleRef, observedUpdatedAt: c.updatedAt, days: plan.days };
        });
        const created = await this.journal.createBatch({
          batchId,
          action: "archive",
          source: isAutomationSessionId(caller.sessionId) ? "automation" : "chat",
          workspaceId: plan.workspaceId,
          principalRef: caller.principalRef,
          requestKey,
          payloadHash,
          items,
        });
        if (created.batchId !== batchId) {
          // 已有先前请求认领并创建了同计划批次，禁止重复执行宿主写入
          return { ok: true, ...summarizeBatch(created) };
        }
        plan.claimedBatchId = batchId;
        plan.claimedSubsetKey = subsetKey;

        const authorized = new Set([plan.workspaceId]);
        const cancelled = await this.executeArchiveItems(batchId, items, {
          asOf: plan.asOf,
          authorizedWorkspaceIds: authorized,
          callerSessionId: caller.sessionId,
          signal,
        });

        const finalized = await this.journal.finalizeBatch(batchId, cancelled);
        return { ok: true, ...summarizeBatch(finalized) };
      });
    });
  }

  private async executeArchiveItems(
    batchId: string,
    items: readonly { readonly sessionId: string; readonly lifecycleRef: string; readonly observedUpdatedAt?: number; readonly days?: number }[],
    options: {
      readonly asOf: number;
      readonly authorizedWorkspaceIds: ReadonlySet<string>;
      readonly callerSessionId?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<boolean> {
    const reg = this.registry();
    let cancelled = false;

    for (const item of items) {
      if (this.disposed || options.signal?.aborted) {
        cancelled = true;
        break;
      }

      // 前置写 applying 失败 => 禁止调用宿主，直接中止后续
      try {
        await this.journal.markItemApplying(batchId, item.sessionId);
      } catch {
        throw new ArchiveToolError("AUDIT_UNAVAILABLE", "无法写入批次执行记录，已停止操作。", { batchId });
      }

      const token: ActiveAttributionToken = {
        opId: randomUUID(),
        kind: "archive",
        sessionId: item.sessionId,
        archivedObserved: false,
        unarchivingObserved: false,
      };
      let skipReason: string | undefined;
      token.recheck = async () => {
        if (this.disposed || options.signal?.aborted) {
          skipReason = "cancelled";
          return "cancelled";
        }
        try {
          const protection = await readProtectionSnapshot(reg, () => this.journal.activeCooldownIds(this.now()));
          const ownership = buildWorkspaceOwnershipIndex(reg, protection.hiddenWorkspaceIds);
          const headers = await this.readHeaders();
          const header = headers.get(item.sessionId);
          if (!header) {
            skipReason = "missing";
            return "missing";
          }
          if (lifecycleRefForHeader(header) !== item.lifecycleRef) {
            skipReason = "lifecycle_changed";
            return "lifecycle_changed";
          }
          const facts = buildCandidateFacts(this.ctx, item.sessionId, header, ownership, protection, {
            authorizedWorkspaceIds: options.authorizedWorkspaceIds,
            callerSessionId: options.callerSessionId,
          });
          const res = classifyCandidate(facts, { asOf: options.asOf, days: item.days ?? 1 });
          if (!res.eligible) {
            skipReason = res.reason;
            return res.reason;
          }
          if (item.observedUpdatedAt !== undefined && facts.updatedAt !== item.observedUpdatedAt) {
            skipReason = "recent";
            return "recent";
          }
          return undefined;
        } catch {
          skipReason = "protection_unavailable";
          return "protection_unavailable";
        }
      };

      const safeSkip = async (reason: string) => {
        try {
          await this.journal.markItemSkipped(batchId, item.sessionId, reason);
        } catch {
          throw new ArchiveToolError("AUDIT_UNAVAILABLE", "批次跳过状态落账失败，已停止操作。", { batchId });
        }
      };
      const safeFail = async (reason: string) => {
        try {
          await this.journal.markItemFailed(batchId, item.sessionId, reason);
        } catch {
          throw new ArchiveToolError("AUDIT_UNAVAILABLE", "批次失败状态落账失败，已停止操作。", { batchId });
        }
      };

      // 契约依赖：宿主 archiveSession 在 workspace/session-activity waterfall 返回非空数组时必须抛错拒写
      // （0.2.2-rc.1～0.4.0-alpha.1 均如此）；升级宿主时须复核，避免 skipReason/cancelled 在 catch 内失效。
      try {
        await this.als.run(token, () => reg.archiveSession(SessionId(item.sessionId)));
      } catch (error) {
        if (skipReason === "cancelled") {
          await safeSkip("cancelled");
          cancelled = true;
          break;
        }
        if (skipReason !== undefined) {
          await safeSkip(skipReason);
          if (skipReason === "protection_unavailable") {
            // 公共保护基础设施读失败时停止后续项，剩余项将在 finalizeBatch 标记为 notStarted
            break;
          }
          continue;
        }
        const errName = error instanceof Error ? error.name : "";
        if (errName === "WorkspaceActiveSessionError") {
          await safeSkip("running");
          continue;
        }
        await safeFail("host_rejected");
        continue;
      }

      // 仅当本调用 ALS 令牌下观察到新增归档事件才允许记 succeeded
      if (token.archivedObserved) {
        try {
          await this.journal.markItemSucceeded(batchId, item.sessionId, { archiveNow: this.now() });
        } catch {
          // 宿主已写入但落账失败 => 立即停止后续项，返回 RESULT_UNKNOWN
          throw new ArchiveToolError("RESULT_UNKNOWN", "宿主已归档但批次落账失败，请先核对历史。", { batchId });
        }
      } else {
        await safeSkip("already_archived");
      }
    }

    return cancelled;
  }

  /** `archive_history` · 查看实际批次（按当前工作区可见性过滤）。 */
  async history(caller: ArchiveCaller, rawArgs: unknown, signal?: AbortSignal) {
    this.assertAlive();
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "操作已取消。");
    await this.ensureJournal();
    const args = parseArchiveHistoryArgs(rawArgs);
    const workspaceId = this.resolveTargetWorkspace(caller, args.workspaceId);

    if (args.batchId !== undefined) {
      const batch = this.journal.getBatch(args.batchId);
      if (!batch || batch.workspaceId !== workspaceId) {
        throw new ArchiveToolError("NOT_FOUND", "未找到当前工作区可见的该批次记录。");
      }
      const reg = this.registry();
      const headers = await this.readHeaders();
      const archivedIds = new Set(reg.archivedSessionIds.map(String));
      const restorableIds = batch.action === "archive"
        ? this.journal.restorableIdsForBatch(batch.batchId, (id) => headers.has(id) ? lifecycleRefForHeader(headers.get(id)) : undefined, archivedIds)
        : [];
      return {
        ok: true,
        ...summarizeBatch(batch),
        workspaceId: batch.workspaceId,
        source: batch.source,
        startedAt: batch.startedAt,
        finishedAt: batch.finishedAt,
        restorableIds,
        ...(this.journal.historyEvicted ? { historyIncomplete: true } : {}),
      };
    }

    const batches = this.journal.listBatches(workspaceId);
    const binding = `${caller.principalRef}:${caller.sessionId}:${workspaceId}:history`;
    const offset = args.cursor ? (decodeCursor(args.cursor, binding) ?? 0) : 0;
    const limit = args.limit ?? 10;
    const page = batches.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const reg = this.registry();
    const headers = await this.readHeaders();
    const archivedIds = new Set(reg.archivedSessionIds.map(String));

    return {
      ok: true,
      items: page.map((b) => {
        const s = summarizeBatch(b);
        const restorableIds = b.action === "archive"
          ? this.journal.restorableIdsForBatch(b.batchId, (id) => headers.has(id) ? lifecycleRefForHeader(headers.get(id)) : undefined, archivedIds)
          : [];
        return {
          batchId: b.batchId,
          workspaceId: b.workspaceId,
          action: b.action,
          source: b.source,
          startedAt: b.startedAt,
          status: b.status,
          succeededCount: s.succeeded.length,
          restorableCount: restorableIds.length,
        };
      }),
      nextCursor: nextOffset < batches.length ? encodeCursor({ offset: nextOffset, binding }) : null,
      ...(this.journal.historyEvicted ? { historyIncomplete: true } : {}),
    };
  }

  /** `archive_restore` · 预览或执行恢复（独立于归档计划）。 */
  async restore(caller: ArchiveCaller, rawArgs: unknown, signal?: AbortSignal) {
    this.assertAlive();
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "操作已取消。");
    await this.ensureJournal();
    const args = parseArchiveRestoreArgs(rawArgs);

    if (args.mode === "preview") {
      const workspaceId = this.resolveTargetWorkspace(caller, args.workspaceId);
      const reg = this.registry();
      const headers = await this.readHeaders();
      const archivedIds = new Set(reg.archivedSessionIds.map(String));
      const ownership = buildWorkspaceOwnershipIndex(reg, new Set());
      const restorable: { sessionId: string; lifecycleRef: string }[] = [];
      const skipped: { sessionId: string; reason: string }[] = [];
      let sourceBatchId: string | null = null;

      if (args.batchId !== undefined) {
        const batch = this.journal.getBatch(args.batchId);
        if (!batch || batch.workspaceId !== workspaceId || batch.action !== "archive") {
          throw new ArchiveToolError("NOT_FOUND", "未找到当前工作区可恢复的归档批次。");
        }
        sourceBatchId = batch.batchId;
        const confirmedSucceeded = batch.items.filter((i) => i.state === "succeeded").map((i) => i.sessionId);
        const targetIds = args.sessionIds ?? confirmedSucceeded;
        const confirmedSet = new Set(confirmedSucceeded);
        for (const sid of targetIds) {
          if (!confirmedSet.has(sid)) {
            skipped.push({ sessionId: sid, reason: "not_in_batch" });
            continue;
          }
          if (!archivedIds.has(sid)) {
            skipped.push({ sessionId: sid, reason: "not_archived" });
            continue;
          }
          const owner = resolveUniqueWorkspaceOwner(ownership, sid);
          if (!owner.unique || owner.workspaceId !== workspaceId) {
            skipped.push({ sessionId: sid, reason: "scope" });
            continue;
          }
          const ref = headers.has(sid) ? lifecycleRefForHeader(headers.get(sid)) : "missing";
          if (!this.journal.canRestoreFromBatch(batch.batchId, sid, ref)) {
            skipped.push({ sessionId: sid, reason: "generation_invalidated" });
            continue;
          }
          restorable.push({ sessionId: sid, lifecycleRef: ref });
        }
      } else {
        for (const sid of args.sessionIds ?? []) {
          const owner = resolveUniqueWorkspaceOwner(ownership, sid);
          if (!owner.unique || owner.workspaceId !== workspaceId) {
            skipped.push({ sessionId: sid, reason: "scope" });
            continue;
          }
          if (!archivedIds.has(sid)) {
            skipped.push({ sessionId: sid, reason: "not_archived" });
            continue;
          }
          const ref = headers.has(sid) ? lifecycleRefForHeader(headers.get(sid)) : "missing";
          restorable.push({ sessionId: sid, lifecycleRef: ref });
        }
      }

      const nowMs = this.now();
      let planId: string | null = null;
      let expiresAt: string | null = null;
      if (restorable.length > 0) {
        planId = `rp_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
        const exp = nowMs + PLAN_TTL_MS;
        expiresAt = new Date(exp).toISOString();
        this.savePlan({
          planId,
          kind: "restore",
          principalRef: caller.principalRef,
          callerSessionId: caller.sessionId,
          workspaceId,
          sourceBatchId,
          createdAt: nowMs,
          expiresAt: exp,
          candidates: restorable,
        });
      }
      return {
        ok: true,
        planId,
        expiresAt,
        sourceBatchId,
        restorableIds: restorable.map((r) => r.sessionId),
        skipped,
      };
    }

    // execute 模式
    // 恢复属于安全撤回方向，特意不受 monitoringPaused 限制（暂停仅阻止新增归档写入）
    return this.runWithInFlight(async () => {
      this.assertWriteEventsSupported();
      const plan = this.findPlan(caller, args.planId, "restore") as RestorePreviewPlan;
      const requestKey = `chat:${this.profileRef}:${caller.principalRef}:restore:${plan.planId}`;
      const payloadHash = hashPayload({ planId: plan.planId });
      return this.runSerializedClaim(requestKey, async () => {
        const existingClaim = this.journal.findClaim(requestKey);
        if (existingClaim) {
          const batch = this.journal.getBatch(existingClaim.batchId);
          if (!batch) throw new ArchiveToolError("CONFLICT", "原恢复请求已完成但历史已淘汰。");
          return { ok: true, ...summarizeBatch(batch) };
        }

        await this.authorizeWrite(
          caller,
          "archive_restore",
          `将恢复工作区 ${plan.workspaceId} 中的 ${plan.candidates.length} 条已归档会话（不打开会话、不移动目录）。`,
          signal,
        );
        if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "操作已取消。");

        const batchId = `b_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
        const created = await this.journal.createBatch({
          batchId,
          action: "restore",
          source: isAutomationSessionId(caller.sessionId) ? "automation" : "chat",
          workspaceId: plan.workspaceId,
          principalRef: caller.principalRef,
          requestKey,
          payloadHash,
          ...(plan.sourceBatchId === null ? {} : { sourceBatchId: plan.sourceBatchId }),
          items: plan.candidates.map((c) => ({ sessionId: c.sessionId, lifecycleRef: c.lifecycleRef })),
        });
        if (created.batchId !== batchId) {
          return { ok: true, ...summarizeBatch(created) };
        }
        plan.claimedBatchId = batchId;

        const reg = this.registry();
        let cancelled = false;
        for (const c of plan.candidates) {
          if (this.disposed || signal?.aborted) {
            cancelled = true;
            break;
          }
          try {
            await this.journal.markItemApplying(batchId, c.sessionId);
          } catch {
            throw new ArchiveToolError("AUDIT_UNAVAILABLE", "无法写入恢复记录，已停止操作。", { batchId });
          }
          const headers = await this.readHeaders();
          const archivedIds = new Set(reg.archivedSessionIds.map(String));
          if (!archivedIds.has(c.sessionId)) {
            await this.journal.markItemSkipped(batchId, c.sessionId, "not_archived");
            continue;
          }
          if (plan.sourceBatchId !== null) {
            const ref = headers.has(c.sessionId) ? lifecycleRefForHeader(headers.get(c.sessionId)) : "missing";
            if (!this.journal.canRestoreFromBatch(plan.sourceBatchId, c.sessionId, ref)) {
              await this.journal.markItemSkipped(batchId, c.sessionId, "generation_invalidated");
              continue;
            }
          }
          const token: ActiveAttributionToken = {
            opId: randomUUID(),
            kind: "restore",
            sessionId: c.sessionId,
            archivedObserved: false,
            unarchivingObserved: false,
          };
          try {
            await this.als.run(token, () => reg.unarchiveSession(SessionId(c.sessionId)));
          } catch {
            try {
              await this.journal.markItemFailed(batchId, c.sessionId, "host_rejected");
            } catch {
              throw new ArchiveToolError("AUDIT_UNAVAILABLE", "恢复失败状态落账失败，已停止操作。", { batchId });
            }
            continue;
          }
          if (token.unarchivingObserved && !reg.archivedSessionIds.map(String).includes(c.sessionId)) {
            try {
              await this.journal.markItemSucceeded(batchId, c.sessionId, { archiveNow: this.now(), isRestore: true });
            } catch {
              throw new ArchiveToolError("RESULT_UNKNOWN", "宿主已恢复但批次落账失败，请先核对历史。", { batchId });
            }
          } else {
            try {
              await this.journal.markItemSkipped(batchId, c.sessionId, "not_archived");
            } catch {
              throw new ArchiveToolError("AUDIT_UNAVAILABLE", "恢复跳过状态落账失败，已停止操作。", { batchId });
            }
          }
        }

        const finalized = await this.journal.finalizeBatch(batchId, cancelled);
        return { ok: true, ...summarizeBatch(finalized) };
      });
    });
  }

  /** 卸载：拒绝新请求、等待在途结算、解绑监听、关闭存储。 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.plansBySession.clear();
    if (this.inFlight > 0) {
      await new Promise<void>((resolve) => this.drainResolvers.push(resolve));
    }
    for (const stop of this.unsubs.splice(0).reverse()) {
      try { stop(); } catch {}
    }
    if (this.journalInstance) {
      await this.journalInstance.close();
    }
  }
}
