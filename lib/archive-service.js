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
  stableSerialize
} from "./archive-policy.js";
import {
  buildCandidateFacts,
  buildWorkspaceOwnershipIndex,
  lifecycleRefForHeader,
  readProtectionSnapshot,
  resolveUniqueWorkspaceOwner
} from "./archive-facts.js";
import {
  ArchiveJournal,
  summarizeBatch
} from "./archive-journal.js";
function hashPayload(value) {
  return createHash("sha256").update(stableSerialize(value)).digest("hex").slice(0, 32);
}
function incExcluded(map, reason) {
  map[reason] = (map[reason] ?? 0) + 1;
}
function hasArchiveAttributionEvents(reg) {
  if (!reg) return false;
  let archiveSawReal = false;
  let archiveHasEvent = false;
  let archiveCallsFollowUp = false;
  let followUpHasEvent = false;
  let unarchiveSawReal = false;
  let unarchiveHasEvent = false;
  let cursor = reg;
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
  const archiveOk = !archiveSawReal || archiveHasEvent || archiveCallsFollowUp && followUpHasEvent;
  const unarchiveOk = !unarchiveSawReal || unarchiveHasEvent;
  return archiveOk && unarchiveOk;
}
class ArchiveService {
  ctx;
  journalInstance;
  journalPromise;
  now;
  profileRef;
  als = new AsyncLocalStorage();
  plansBySession = /* @__PURE__ */ new Map();
  inFlightRequests = /* @__PURE__ */ new Map();
  unsubs = [];
  disposed = false;
  inFlight = 0;
  drainResolvers = [];
  constructor(ctx, journal, options) {
    this.ctx = ctx;
    this.journalInstance = journal;
    this.now = options.now ?? Date.now;
    this.profileRef = options.profileRef ?? "default";
    this.installHooks();
  }
  /** 延迟创建：启用时不打开存储域，首次调用或收到外部归档/恢复事件时再打开并执行崩溃恢复。 */
  static createLazy(ctx, options = {}) {
    return new ArchiveService(ctx, void 0, options);
  }
  static async create(ctx, options = {}) {
    const journal = await ArchiveJournal.open(ctx, { now: options.now });
    return new ArchiveService(ctx, journal, options);
  }
  async ensureJournal() {
    if (this.journalInstance) return this.journalInstance;
    if (!this.journalPromise) {
      this.journalPromise = ArchiveJournal.open(this.ctx, { now: this.now }).then((opened) => {
        this.journalInstance = opened;
        return opened;
      }).catch((error) => {
        this.journalPromise = void 0;
        throw error;
      });
    }
    return this.journalPromise;
  }
  get journal() {
    if (!this.journalInstance) {
      throw new ArchiveToolError("AUDIT_UNAVAILABLE", "\u5F52\u6863\u65E5\u5FD7\u5C1A\u672A\u521D\u59CB\u5316\u3002");
    }
    return this.journalInstance;
  }
  installHooks() {
    if (typeof this.ctx.on !== "function") return;
    const stopActivity = this.ctx.on("workspace/session-activity", async (ev, next) => {
      const store = this.als.getStore();
      if (store && store.kind === "archive" && store.sessionId === String(ev?.sessionId ?? "") && store.recheck) {
        const reason = await store.recheck();
        if (reason !== void 0) {
          return [`archive-recheck:${reason}`];
        }
      }
      return await next();
    });
    const stopArchived = this.ctx.on("workspace/session-archived", (ev) => {
      const sid = String(ev?.sessionId ?? "");
      const store = this.als.getStore();
      if (store && store.kind === "archive" && store.sessionId === sid) {
        store.archivedObserved = true;
        return;
      }
      void this.ensureJournal().then((j) => j.recordExternalArchive(sid)).catch((err) => {
        this.ctx.logger?.warn?.(`archive-manager: failed to record external archive: ${String(err)}`);
      });
    });
    const stopUnarchiving = this.ctx.on("workspace/session-unarchiving", (ev) => {
      const sid = String(ev?.sessionId ?? "");
      const store = this.als.getStore();
      if (store && store.kind === "restore" && store.sessionId === sid) {
        store.unarchivingObserved = true;
        return;
      }
      void this.ensureJournal().then((j) => j.recordExternalUnarchive(sid, "external_unarchiving")).catch((err) => {
        this.ctx.logger?.warn?.(`archive-manager: failed to record external unarchive: ${String(err)}`);
      });
    });
    if (typeof stopActivity === "function") this.unsubs.push(stopActivity);
    if (typeof stopArchived === "function") this.unsubs.push(stopArchived);
    if (typeof stopUnarchiving === "function") this.unsubs.push(stopUnarchiving);
  }
  assertAlive() {
    if (this.disposed) {
      throw new ArchiveToolError("UNSUPPORTED", "\u5F52\u6863\u670D\u52A1\u5DF2\u5378\u8F7D\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5\u3002");
    }
  }
  registry() {
    const reg = this.ctx.get("workspaceRegistry");
    if (!reg || typeof reg.list !== "function") {
      throw new ArchiveToolError("UNSUPPORTED", "\u5BBF\u4E3B\u5DE5\u4F5C\u533A\u6CE8\u518C\u8868\u4E0D\u53EF\u7528\u3002");
    }
    return reg;
  }
  /** 按工作区成员关系解析某个会话的唯一归属；无归属或多归属返回 undefined。 */
  resolveWorkspaceForSession(sessionId) {
    const reg = this.ctx.get("workspaceRegistry");
    if (!reg || typeof reg.list !== "function") return void 0;
    const index = buildWorkspaceOwnershipIndex(reg, /* @__PURE__ */ new Set());
    const owner = resolveUniqueWorkspaceOwner(index, sessionId);
    return owner.unique ? owner.workspaceId : void 0;
  }
  /** 解析调用会话在宿主权限预设/沙箱策略下的有效访问级别。 */
  resolveSessionAccess(caller) {
    const session = caller.agent?.session;
    const presets = this.ctx.get("permissionPresets");
    if (session && typeof presets?.current === "function") {
      try {
        const current = presets.current(session);
        if (current === "danger-full-access") return "full-access";
        if (current === "read-only") return "read-only";
        if (current === "workspace-write" || current === "auto") return "workspace-write";
      } catch {
      }
    }
    const sandboxPolicy = this.ctx.get("sandboxPolicy");
    if (sandboxPolicy) {
      try {
        const mode = typeof sandboxPolicy.resolve === "function" ? sandboxPolicy.resolve(session ? { session } : {})?.mode : session && typeof sandboxPolicy.overrideOf === "function" ? sandboxPolicy.overrideOf(session) : void 0;
        if (mode === "danger-full-access") return "full-access";
        if (mode === "read-only") return "read-only";
        if (mode === "workspace-write") return "workspace-write";
      } catch {
      }
    }
    return "unknown";
  }
  resolveTargetWorkspace(caller, requestedWorkspaceId) {
    const access = this.resolveSessionAccess(caller);
    if (access === "full-access" && requestedWorkspaceId !== void 0) {
      return requestedWorkspaceId;
    }
    const trustedWs = caller.workspaceId ?? this.resolveWorkspaceForSession(caller.sessionId);
    if (!trustedWs) {
      throw new ArchiveToolError("SCOPE_DENIED", "\u5F53\u524D\u4F1A\u8BDD\u6CA1\u6709\u552F\u4E00\u7684\u5DE5\u4F5C\u533A\u5F52\u5C5E\uFF0C\u8BF7\u6307\u5B9A workspaceId\uFF08\u9700 Full access\uFF09\u6216\u5728\u5DE5\u4F5C\u533A\u4F1A\u8BDD\u4E2D\u8C03\u7528\u3002");
    }
    if (requestedWorkspaceId !== void 0 && requestedWorkspaceId !== trustedWs) {
      throw new ArchiveToolError("SCOPE_DENIED", "\u5F53\u524D\u6743\u9650\u4EC5\u5141\u8BB8\u64CD\u4F5C\u4F1A\u8BDD\u6240\u5C5E\u7684\u5DE5\u4F5C\u533A\uFF1B\u5982\u9700\u8DE8\u5DE5\u4F5C\u533A\u64CD\u4F5C\uFF0C\u8BF7\u5207\u6362\u5230 Full access\u3002");
    }
    return trustedWs;
  }
  async readHeaders() {
    const persistence = this.ctx.get("sessionPersistence");
    if (!persistence || typeof persistence.list !== "function") {
      throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "\u5BBF\u4E3B\u4F1A\u8BDD\u6301\u4E45\u5316\u5217\u8868\u4E0D\u53EF\u7528\uFF0C\u5DF2\u963B\u6B62\u626B\u63CF\u3002");
    }
    const items = await persistence.list();
    const map = /* @__PURE__ */ new Map();
    for (const entry of items) {
      if (entry?.header?.id) map.set(String(entry.header.id), entry.header);
    }
    const sessions = this.ctx.get("sessions");
    if (typeof sessions?.list === "function") {
      for (const s of sessions.list()) {
        if (s?.id && s.header && !map.has(String(s.id))) {
          map.set(String(s.id), s.header);
        }
      }
    }
    return map;
  }
  savePlan(plan) {
    const list = this.plansBySession.get(plan.callerSessionId) ?? [];
    list.push(plan);
    while (list.length > MAX_PLANS_PER_SESSION) list.shift();
    this.plansBySession.set(plan.callerSessionId, list);
  }
  findPlan(caller, planId, kind) {
    const list = this.plansBySession.get(caller.sessionId);
    const plan = list?.find((p) => p.planId === planId && p.kind === kind);
    if (!plan || plan.principalRef !== caller.principalRef) {
      throw new ArchiveToolError("NOT_FOUND", "\u9884\u89C8\u8BA1\u5212\u4E0D\u5B58\u5728\u6216\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u9884\u89C8\u3002");
    }
    const access = this.resolveSessionAccess(caller);
    if (access === "full-access") {
    } else {
      const trustedWs = caller.workspaceId ?? this.resolveWorkspaceForSession(caller.sessionId);
      if (!trustedWs || plan.workspaceId !== trustedWs) {
        throw new ArchiveToolError("POLICY_CHANGED", "\u5DE5\u4F5C\u533A\u5DF2\u5207\u6362\u6216\u5F53\u524D\u6743\u9650\u4E0D\u518D\u5141\u8BB8\u64CD\u4F5C\u8BE5\u5DE5\u4F5C\u533A\uFF0C\u8BF7\u91CD\u65B0\u9884\u89C8\u3002");
      }
    }
    if (this.now() >= plan.expiresAt && !plan.claimedBatchId) {
      throw new ArchiveToolError("PLAN_EXPIRED", "\u9884\u89C8\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u9884\u89C8\u3002");
    }
    return plan;
  }
  /** 按 DSH 权限预设鉴权写入：read-only 拒绝、full-access 直接放行、其余须经宿主 `approval.request()` 确认。 */
  async authorizeWrite(caller, toolName, reason, signal) {
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002");
    const access = this.resolveSessionAccess(caller);
    if (access === "read-only") {
      throw new ArchiveToolError("SCOPE_DENIED", "\u5F53\u524D\u4F1A\u8BDD\u4E3A\u53EA\u8BFB\u6743\u9650\uFF0C\u7981\u6B62\u6267\u884C\u5F52\u6863\u6216\u6062\u590D\u64CD\u4F5C\u3002");
    }
    if (access === "full-access") {
      return;
    }
    const approval = this.ctx.get("approval");
    if (!approval || typeof approval.request !== "function") {
      throw new ArchiveToolError("CONFIRMATION_REQUIRED", "\u5F53\u524D\u5BBF\u4E3B\u65E0\u6CD5\u63D0\u4F9B\u53EF\u4FE1\u786E\u8BA4\u5F39\u7A97\uFF0C\u8BF7\u524D\u5F80\u300C\u8BBE\u7F6E \u2192 \u5F52\u6863\u4F1A\u8BDD\u300D\u624B\u52A8\u64CD\u4F5C\u3002");
    }
    const session = caller.agent?.session;
    const policy = (session ? approval.overrideOf?.(session) : void 0) ?? approval.config?.policy;
    if (policy !== "ask") {
      throw new ArchiveToolError(
        "CONFIRMATION_REQUIRED",
        "\u5F53\u524D\u4F1A\u8BDD\u5904\u4E8E\u975E\u4EA4\u4E92\u5BA1\u6279\u6A21\u5F0F\uFF08never\uFF09\u4E14\u975E Full access \u6743\u9650\uFF0C\u65E0\u6CD5\u4EE3\u4E3A\u6279\u51C6\u5199\u5165\uFF1B\u5982\u9700\u5B9A\u65F6\u81EA\u52A8\u5F52\u6863\uFF0C\u8BF7\u5C06\u4EFB\u52A1\u6743\u9650\u8BBE\u4E3A danger-full-access \u6216\u6539\u4E3A\u4EC5\u67E5\u8BE2\u62A5\u544A\u3002"
      );
    }
    let outcome;
    try {
      outcome = await approval.request({
        agent: caller.agent ?? { id: caller.sessionId, session },
        toolName,
        ...caller.callId === void 0 ? {} : { callId: caller.callId },
        reason,
        ...signal ? { signal } : {}
      });
    } catch {
      throw new ArchiveToolError("CONFIRMATION_REQUIRED", "\u5F53\u524D\u65E0\u53EF\u7528\u7684\u4EA4\u4E92\u786E\u8BA4\u7A97\u53E3\uFF0C\u8BF7\u524D\u5F80\u300C\u8BBE\u7F6E \u2192 \u5F52\u6863\u4F1A\u8BDD\u300D\u624B\u52A8\u64CD\u4F5C\u3002");
    }
    if (outcome === "allowed-once") return;
    if (outcome === "cancelled") throw new ArchiveToolError("CANCELLED", "\u7528\u6237\u5DF2\u53D6\u6D88\u64CD\u4F5C\u3002");
    if (outcome === "rejected") throw new ArchiveToolError("DECLINED", "\u7528\u6237\u5DF2\u62D2\u7EDD\u672C\u6B21\u64CD\u4F5C\u3002");
    throw new ArchiveToolError("CONFIRMATION_REQUIRED", "\u5F53\u524D\u65E0\u53EF\u7528\u7684\u4EA4\u4E92\u786E\u8BA4\u7A97\u53E3\uFF0C\u8BF7\u524D\u5F80\u300C\u8BBE\u7F6E \u2192 \u5F52\u6863\u4F1A\u8BDD\u300D\u624B\u52A8\u64CD\u4F5C\u3002");
  }
  /** 对同一 requestKey 串行化「查重 → 确认 → 认领 → 执行」，防止并发重放造成假跳过或双弹窗。 */
  async runSerializedClaim(requestKey, fn) {
    const prev = this.inFlightRequests.get(requestKey) ?? Promise.resolve();
    const task = prev.then(
      () => fn(),
      () => fn()
    );
    const tail = task.then(() => void 0, () => void 0);
    this.inFlightRequests.set(requestKey, tail);
    try {
      return await task;
    } finally {
      if (this.inFlightRequests.get(requestKey) === tail) {
        this.inFlightRequests.delete(requestKey);
      }
    }
  }
  async runWithInFlight(fn) {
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
  async list(caller, rawArgs, signal) {
    this.assertAlive();
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002");
    const args = parseArchiveListArgs(rawArgs);
    const reg = this.registry();
    const asOf = this.now();
    if (args.state === "workspaces") {
      const protection2 = await readProtectionSnapshot(reg, async () => /* @__PURE__ */ new Set());
      const ownership2 = buildWorkspaceOwnershipIndex(reg, protection2.hiddenWorkspaceIds);
      const workspaces = [...ownership2.workspaces.values()].filter((ws) => !ws.hidden).sort((a, b) => a.workspaceId < b.workspaceId ? -1 : a.workspaceId > b.workspaceId ? 1 : 0).map((ws) => {
        let archivedCount = 0;
        let unarchivedCount = 0;
        for (const sid of ws.sessionIds) {
          const owner = resolveUniqueWorkspaceOwner(ownership2, sid);
          if (!owner.unique || owner.workspaceId !== ws.workspaceId) continue;
          if (protection2.archivedIds.has(sid)) archivedCount++;
          else unarchivedCount++;
        }
        return {
          workspaceId: ws.workspaceId,
          title: ws.title,
          unarchivedCount,
          archivedCount
        };
      });
      const binding2 = `${caller.principalRef}:${caller.sessionId}:workspaces`;
      const offset2 = args.cursor ? decodeCursor(args.cursor, binding2) ?? 0 : 0;
      const page2 = workspaces.slice(offset2, offset2 + args.limit);
      const nextOffset2 = offset2 + page2.length;
      return {
        ok: true,
        state: "workspaces",
        asOf: new Date(asOf).toISOString(),
        items: page2,
        nextCursor: nextOffset2 < workspaces.length ? encodeCursor({ offset: nextOffset2, binding: binding2 }) : null
      };
    }
    await this.ensureJournal();
    const protection = await readProtectionSnapshot(reg, () => this.journal.activeCooldownIds(asOf));
    const ownership = buildWorkspaceOwnershipIndex(reg, protection.hiddenWorkspaceIds);
    const workspaceId = this.resolveTargetWorkspace(caller, args.workspaceId);
    const wsEntry = ownership.workspaces.get(workspaceId);
    if (!wsEntry || wsEntry.hidden) {
      throw new ArchiveToolError("NOT_FOUND", "\u5F53\u524D\u5DE5\u4F5C\u533A\u4E0D\u53EF\u7528\u6216\u5DF2\u9690\u85CF\u5F52\u6863\u3002");
    }
    const headers = await this.readHeaders();
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002");
    if (args.state === "idle") {
      const days = args.days;
      const excluded = {};
      const eligibleItems = [];
      const authorized = /* @__PURE__ */ new Set([workspaceId]);
      for (const sid of wsEntry.sessionIds) {
        const header = headers.get(sid);
        const facts = buildCandidateFacts(this.ctx, sid, header, ownership, protection, {
          authorizedWorkspaceIds: authorized,
          callerSessionId: caller.sessionId
        });
        const res = classifyCandidate(facts, { asOf, days });
        if (res.eligible && facts.updatedAt !== void 0) {
          eligibleItems.push({
            sessionId: sid,
            workspaceId,
            updatedAt: facts.updatedAt,
            lifecycleRef: lifecycleRefForHeader(header)
          });
        } else if (!res.eligible) {
          incExcluded(excluded, res.reason);
        }
      }
      const sorted = sortIdleCandidates(eligibleItems);
      const selected = sorted.slice(0, args.limit);
      const deferred = Math.max(0, sorted.length - selected.length);
      let planId = null;
      let expiresAt = null;
      let writeBlockedReason;
      if (selected.length > 0) {
        if (this.journal.isMonitoringPaused(asOf)) {
          writeBlockedReason = "\u76D1\u6D4B\u66FE\u4E2D\u65AD\uFF0C\u5F53\u524D\u5904\u4E8E\u4FDD\u5B88\u6682\u505C\u51B7\u5374\u671F\uFF0C\u6682\u4E0D\u521B\u5EFA\u5199\u5165\u8BA1\u5212\u3002";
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
            candidates: selected.map((i) => ({ sessionId: i.sessionId, lifecycleRef: i.lifecycleRef, updatedAt: i.updatedAt }))
          });
        }
      }
      return {
        ok: true,
        state: "idle",
        workspaceId,
        asOf: new Date(asOf).toISOString(),
        days,
        eligible: sorted.length,
        deferred,
        excluded,
        items: selected.map((i) => ({ sessionId: i.sessionId, updatedAt: new Date(i.updatedAt).toISOString() })),
        planId,
        expiresAt,
        ...writeBlockedReason ? { writeBlockedReason } : {}
      };
    }
    const wantArchived = args.state === "archived";
    const rows = [];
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
    const offset = args.cursor ? decodeCursor(args.cursor, binding) ?? 0 : 0;
    const page = rows.slice(offset, offset + args.limit);
    const nextOffset = offset + page.length;
    const nextCursor = nextOffset < rows.length ? encodeCursor({ offset: nextOffset, binding }) : null;
    return {
      ok: true,
      state: args.state,
      workspaceId,
      asOf: new Date(asOf).toISOString(),
      items: page.map((r) => ({ sessionId: r.sessionId, updatedAt: new Date(r.updatedAt).toISOString() })),
      nextCursor
    };
  }
  assertWriteEventsSupported() {
    const reg = this.ctx.get("workspaceRegistry");
    if (!hasArchiveAttributionEvents(reg)) {
      throw new ArchiveToolError(
        "UNSUPPORTED",
        "\u5F53\u524D\u5BBF\u4E3B\u7248\u672C\u7F3A\u5C11\u5F52\u6863/\u6062\u590D\u4E8B\u4EF6\u5951\u7EA6\uFF0C\u65E0\u6CD5\u5B89\u5168\u5F52\u56E0\u5199\u5165\uFF1B\u53EA\u8BFB\u9884\u89C8\u4ECD\u53EF\u7528\uFF0C\u5199\u5165\u8BF7\u5347\u7EA7\u5BBF\u4E3B\u6216\u524D\u5F80\u300C\u8BBE\u7F6E \u2192 \u5F52\u6863\u4F1A\u8BDD\u300D\u624B\u52A8\u64CD\u4F5C\u3002"
      );
    }
  }
  /** `archive_sessions` · 提交已预览的闲置候选。 */
  async archiveSessions(caller, rawArgs, signal) {
    return this.runWithInFlight(async () => {
      await this.ensureJournal();
      this.assertWriteEventsSupported();
      const args = parseArchiveSessionsArgs(rawArgs);
      const plan = this.findPlan(caller, args.planId, "archive");
      const candidateMap = new Map(plan.candidates.map((c) => [c.sessionId, c]));
      const chosenIds = args.sessionIds ?? plan.candidates.map((c) => c.sessionId);
      for (const sid of chosenIds) {
        if (!candidateMap.has(sid)) {
          throw new ArchiveToolError("INVALID_INPUT", "sessionIds \u5FC5\u987B\u662F\u672C\u6B21\u9884\u89C8\u5019\u9009\u7684\u5B50\u96C6\u3002");
        }
      }
      const subsetKey = [...chosenIds].sort().join(",");
      const requestKey = `chat:${this.profileRef}:${caller.principalRef}:archive:${plan.planId}`;
      const payloadHash = hashPayload({ planId: plan.planId, sessionIds: [...chosenIds].sort() });
      return this.runSerializedClaim(requestKey, async () => {
        const existingClaim = this.journal.findClaim(requestKey);
        if (existingClaim) {
          if (existingClaim.payloadHash !== payloadHash) {
            throw new ArchiveToolError("CONFLICT", "\u8BE5\u9884\u89C8\u8BA1\u5212\u5DF2\u88AB\u5176\u4ED6\u5B50\u96C6\u8BA4\u9886\uFF0C\u8BF7\u91CD\u65B0\u9884\u89C8\u3002");
          }
          const batch = this.journal.getBatch(existingClaim.batchId);
          if (!batch) {
            throw new ArchiveToolError("CONFLICT", "\u539F\u6279\u6B21\u5DF2\u5B8C\u6210\u4E14\u5386\u53F2\u5DF2\u6DD8\u6C70\uFF0C\u7981\u6B62\u91CD\u590D\u5F52\u6863\u3002");
          }
          return { ok: true, ...summarizeBatch(batch) };
        }
        if (this.journal.isMonitoringPaused(this.now())) {
          throw new ArchiveToolError("PROTECTION_UNAVAILABLE", "\u76D1\u6D4B\u66FE\u4E2D\u65AD\uFF0C\u5F53\u524D\u5904\u4E8E\u4FDD\u5B88\u6682\u505C\u51B7\u5374\u671F\uFF0C\u5DF2\u963B\u6B62\u5F52\u6863\u3002");
        }
        await this.authorizeWrite(
          caller,
          "archive_sessions",
          `\u5C06\u5F52\u6863\u5DE5\u4F5C\u533A ${plan.workspaceId} \u4E2D\u95F2\u7F6E\u6EE1 ${plan.days} \u5929\u7684 ${chosenIds.length} \u6761\u4F1A\u8BDD\uFF08\u53EF\u6309\u6279\u6B21\u6062\u590D\uFF0C\u4E0D\u6C38\u4E45\u5220\u9664\uFF09\u3002`,
          signal
        );
        if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002");
        const batchId = `b_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
        const items = chosenIds.map((sid) => {
          const c = candidateMap.get(sid);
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
          items
        });
        if (created.batchId !== batchId) {
          return { ok: true, ...summarizeBatch(created) };
        }
        plan.claimedBatchId = batchId;
        plan.claimedSubsetKey = subsetKey;
        const authorized = /* @__PURE__ */ new Set([plan.workspaceId]);
        const cancelled = await this.executeArchiveItems(batchId, items, {
          asOf: plan.asOf,
          authorizedWorkspaceIds: authorized,
          callerSessionId: caller.sessionId,
          signal
        });
        const finalized = await this.journal.finalizeBatch(batchId, cancelled);
        return { ok: true, ...summarizeBatch(finalized) };
      });
    });
  }
  async executeArchiveItems(batchId, items, options) {
    const reg = this.registry();
    let cancelled = false;
    for (const item of items) {
      if (this.disposed || options.signal?.aborted) {
        cancelled = true;
        break;
      }
      try {
        await this.journal.markItemApplying(batchId, item.sessionId);
      } catch {
        throw new ArchiveToolError("AUDIT_UNAVAILABLE", "\u65E0\u6CD5\u5199\u5165\u6279\u6B21\u6267\u884C\u8BB0\u5F55\uFF0C\u5DF2\u505C\u6B62\u64CD\u4F5C\u3002", { batchId });
      }
      const token = {
        opId: randomUUID(),
        kind: "archive",
        sessionId: item.sessionId,
        archivedObserved: false,
        unarchivingObserved: false
      };
      let skipReason;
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
            callerSessionId: options.callerSessionId
          });
          const res = classifyCandidate(facts, { asOf: options.asOf, days: item.days ?? 1 });
          if (!res.eligible) {
            skipReason = res.reason;
            return res.reason;
          }
          if (item.observedUpdatedAt !== void 0 && facts.updatedAt !== item.observedUpdatedAt) {
            skipReason = "recent";
            return "recent";
          }
          return void 0;
        } catch {
          skipReason = "protection_unavailable";
          return "protection_unavailable";
        }
      };
      const safeSkip = async (reason) => {
        try {
          await this.journal.markItemSkipped(batchId, item.sessionId, reason);
        } catch {
          throw new ArchiveToolError("AUDIT_UNAVAILABLE", "\u6279\u6B21\u8DF3\u8FC7\u72B6\u6001\u843D\u8D26\u5931\u8D25\uFF0C\u5DF2\u505C\u6B62\u64CD\u4F5C\u3002", { batchId });
        }
      };
      const safeFail = async (reason) => {
        try {
          await this.journal.markItemFailed(batchId, item.sessionId, reason);
        } catch {
          throw new ArchiveToolError("AUDIT_UNAVAILABLE", "\u6279\u6B21\u5931\u8D25\u72B6\u6001\u843D\u8D26\u5931\u8D25\uFF0C\u5DF2\u505C\u6B62\u64CD\u4F5C\u3002", { batchId });
        }
      };
      try {
        await this.als.run(token, () => reg.archiveSession(SessionId(item.sessionId)));
      } catch (error) {
        if (skipReason === "cancelled") {
          await safeSkip("cancelled");
          cancelled = true;
          break;
        }
        if (skipReason !== void 0) {
          await safeSkip(skipReason);
          if (skipReason === "protection_unavailable") {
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
      if (token.archivedObserved) {
        try {
          await this.journal.markItemSucceeded(batchId, item.sessionId, { archiveNow: this.now() });
        } catch {
          throw new ArchiveToolError("RESULT_UNKNOWN", "\u5BBF\u4E3B\u5DF2\u5F52\u6863\u4F46\u6279\u6B21\u843D\u8D26\u5931\u8D25\uFF0C\u8BF7\u5148\u6838\u5BF9\u5386\u53F2\u3002", { batchId });
        }
      } else {
        await safeSkip("already_archived");
      }
    }
    return cancelled;
  }
  /** `archive_history` · 查看实际批次（按当前工作区可见性过滤）。 */
  async history(caller, rawArgs, signal) {
    this.assertAlive();
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002");
    await this.ensureJournal();
    const args = parseArchiveHistoryArgs(rawArgs);
    const workspaceId = this.resolveTargetWorkspace(caller, args.workspaceId);
    if (args.batchId !== void 0) {
      const batch = this.journal.getBatch(args.batchId);
      if (!batch || batch.workspaceId !== workspaceId) {
        throw new ArchiveToolError("NOT_FOUND", "\u672A\u627E\u5230\u5F53\u524D\u5DE5\u4F5C\u533A\u53EF\u89C1\u7684\u8BE5\u6279\u6B21\u8BB0\u5F55\u3002");
      }
      const reg2 = this.registry();
      const headers2 = await this.readHeaders();
      const archivedIds2 = new Set(reg2.archivedSessionIds.map(String));
      const restorableIds = batch.action === "archive" ? this.journal.restorableIdsForBatch(batch.batchId, (id) => headers2.has(id) ? lifecycleRefForHeader(headers2.get(id)) : void 0, archivedIds2) : [];
      return {
        ok: true,
        ...summarizeBatch(batch),
        workspaceId: batch.workspaceId,
        source: batch.source,
        startedAt: batch.startedAt,
        finishedAt: batch.finishedAt,
        restorableIds,
        ...this.journal.historyEvicted ? { historyIncomplete: true } : {}
      };
    }
    const batches = this.journal.listBatches(workspaceId);
    const binding = `${caller.principalRef}:${caller.sessionId}:${workspaceId}:history`;
    const offset = args.cursor ? decodeCursor(args.cursor, binding) ?? 0 : 0;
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
        const restorableIds = b.action === "archive" ? this.journal.restorableIdsForBatch(b.batchId, (id) => headers.has(id) ? lifecycleRefForHeader(headers.get(id)) : void 0, archivedIds) : [];
        return {
          batchId: b.batchId,
          workspaceId: b.workspaceId,
          action: b.action,
          source: b.source,
          startedAt: b.startedAt,
          status: b.status,
          succeededCount: s.succeeded.length,
          restorableCount: restorableIds.length
        };
      }),
      nextCursor: nextOffset < batches.length ? encodeCursor({ offset: nextOffset, binding }) : null,
      ...this.journal.historyEvicted ? { historyIncomplete: true } : {}
    };
  }
  /** `archive_restore` · 预览或执行恢复（独立于归档计划）。 */
  async restore(caller, rawArgs, signal) {
    this.assertAlive();
    if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002");
    await this.ensureJournal();
    const args = parseArchiveRestoreArgs(rawArgs);
    if (args.mode === "preview") {
      const workspaceId = this.resolveTargetWorkspace(caller, args.workspaceId);
      const reg = this.registry();
      const headers = await this.readHeaders();
      const archivedIds = new Set(reg.archivedSessionIds.map(String));
      const ownership = buildWorkspaceOwnershipIndex(reg, /* @__PURE__ */ new Set());
      const restorable = [];
      const skipped = [];
      let sourceBatchId = null;
      if (args.batchId !== void 0) {
        const batch = this.journal.getBatch(args.batchId);
        if (!batch || batch.workspaceId !== workspaceId || batch.action !== "archive") {
          throw new ArchiveToolError("NOT_FOUND", "\u672A\u627E\u5230\u5F53\u524D\u5DE5\u4F5C\u533A\u53EF\u6062\u590D\u7684\u5F52\u6863\u6279\u6B21\u3002");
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
      let planId = null;
      let expiresAt = null;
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
          candidates: restorable
        });
      }
      return {
        ok: true,
        planId,
        expiresAt,
        sourceBatchId,
        restorableIds: restorable.map((r) => r.sessionId),
        skipped
      };
    }
    return this.runWithInFlight(async () => {
      this.assertWriteEventsSupported();
      const plan = this.findPlan(caller, args.planId, "restore");
      const requestKey = `chat:${this.profileRef}:${caller.principalRef}:restore:${plan.planId}`;
      const payloadHash = hashPayload({ planId: plan.planId });
      return this.runSerializedClaim(requestKey, async () => {
        const existingClaim = this.journal.findClaim(requestKey);
        if (existingClaim) {
          const batch = this.journal.getBatch(existingClaim.batchId);
          if (!batch) throw new ArchiveToolError("CONFLICT", "\u539F\u6062\u590D\u8BF7\u6C42\u5DF2\u5B8C\u6210\u4F46\u5386\u53F2\u5DF2\u6DD8\u6C70\u3002");
          return { ok: true, ...summarizeBatch(batch) };
        }
        await this.authorizeWrite(
          caller,
          "archive_restore",
          `\u5C06\u6062\u590D\u5DE5\u4F5C\u533A ${plan.workspaceId} \u4E2D\u7684 ${plan.candidates.length} \u6761\u5DF2\u5F52\u6863\u4F1A\u8BDD\uFF08\u4E0D\u6253\u5F00\u4F1A\u8BDD\u3001\u4E0D\u79FB\u52A8\u76EE\u5F55\uFF09\u3002`,
          signal
        );
        if (signal?.aborted) throw new ArchiveToolError("CANCELLED", "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002");
        const batchId = `b_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
        const created = await this.journal.createBatch({
          batchId,
          action: "restore",
          source: isAutomationSessionId(caller.sessionId) ? "automation" : "chat",
          workspaceId: plan.workspaceId,
          principalRef: caller.principalRef,
          requestKey,
          payloadHash,
          ...plan.sourceBatchId === null ? {} : { sourceBatchId: plan.sourceBatchId },
          items: plan.candidates.map((c) => ({ sessionId: c.sessionId, lifecycleRef: c.lifecycleRef }))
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
            throw new ArchiveToolError("AUDIT_UNAVAILABLE", "\u65E0\u6CD5\u5199\u5165\u6062\u590D\u8BB0\u5F55\uFF0C\u5DF2\u505C\u6B62\u64CD\u4F5C\u3002", { batchId });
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
          const token = {
            opId: randomUUID(),
            kind: "restore",
            sessionId: c.sessionId,
            archivedObserved: false,
            unarchivingObserved: false
          };
          try {
            await this.als.run(token, () => reg.unarchiveSession(SessionId(c.sessionId)));
          } catch {
            try {
              await this.journal.markItemFailed(batchId, c.sessionId, "host_rejected");
            } catch {
              throw new ArchiveToolError("AUDIT_UNAVAILABLE", "\u6062\u590D\u5931\u8D25\u72B6\u6001\u843D\u8D26\u5931\u8D25\uFF0C\u5DF2\u505C\u6B62\u64CD\u4F5C\u3002", { batchId });
            }
            continue;
          }
          if (token.unarchivingObserved && !reg.archivedSessionIds.map(String).includes(c.sessionId)) {
            try {
              await this.journal.markItemSucceeded(batchId, c.sessionId, { archiveNow: this.now(), isRestore: true });
            } catch {
              throw new ArchiveToolError("RESULT_UNKNOWN", "\u5BBF\u4E3B\u5DF2\u6062\u590D\u4F46\u6279\u6B21\u843D\u8D26\u5931\u8D25\uFF0C\u8BF7\u5148\u6838\u5BF9\u5386\u53F2\u3002", { batchId });
            }
          } else {
            try {
              await this.journal.markItemSkipped(batchId, c.sessionId, "not_archived");
            } catch {
              throw new ArchiveToolError("AUDIT_UNAVAILABLE", "\u6062\u590D\u8DF3\u8FC7\u72B6\u6001\u843D\u8D26\u5931\u8D25\uFF0C\u5DF2\u505C\u6B62\u64CD\u4F5C\u3002", { batchId });
            }
          }
        }
        const finalized = await this.journal.finalizeBatch(batchId, cancelled);
        return { ok: true, ...summarizeBatch(finalized) };
      });
    });
  }
  /** 卸载：拒绝新请求、等待在途结算、解绑监听、关闭存储。 */
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.plansBySession.clear();
    if (this.inFlight > 0) {
      await new Promise((resolve) => this.drainResolvers.push(resolve));
    }
    for (const stop of this.unsubs.splice(0).reverse()) {
      try {
        stop();
      } catch {
      }
    }
    if (this.journalInstance) {
      await this.journalInstance.close();
    }
  }
}
export {
  ArchiveService
};
