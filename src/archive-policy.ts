import { idleArchiveCandidate } from "./archive-organizer.js";

/** I029 · 自然语言与定时归档共享规则、校验器与错误定义（纯函数，无宿主副作用）。 */

export const DAY_MS = 86_400_000;
export const IDLE_DAYS_MIN = 1;
export const IDLE_DAYS_MAX = 36_500;
export const DEFAULT_IDLE_DAYS = 30;
export const LIMIT_MIN = 1;
export const LIMIT_MAX = 50;
export const DEFAULT_LIST_LIMIT = 20;
export const DEFAULT_HISTORY_LIMIT = 10;
export const MAX_PLANS_PER_SESSION = 5;
export const PLAN_TTL_MS = 5 * 60_000;
export const RESTORE_COOLDOWN_MS = 24 * 60 * 60_000;
export const MAX_BATCH_HISTORY = 100;
export const BATCH_HISTORY_TTL_MS = 30 * DAY_MS;
export const MAX_ID_LENGTH = 1024;
export const MAX_OPAQUE_ID_LENGTH = 128;

export type ArchiveErrorCode =
  | "INVALID_INPUT"
  | "CONFLICT"
  | "SCOPE_DENIED"
  | "NOT_FOUND"
  | "CONFIRMATION_REQUIRED"
  | "DECLINED"
  | "PLAN_EXPIRED"
  | "POLICY_CHANGED"
  | "UNSUPPORTED"
  | "PROTECTION_UNAVAILABLE"
  | "BUSY"
  | "CANCELLED"
  | "TIMEOUT"
  | "AUDIT_UNAVAILABLE"
  | "RESULT_UNKNOWN";

export type ArchiveExclusionReason =
  | "scope"
  | "unsupported_origin"
  | "archived"
  | "favorite"
  | "pinned"
  | "open"
  | "running"
  | "subagent_active"
  | "pending"
  | "cooldown"
  | "unknown"
  | "recent";

export type ArchiveBatchStatus =
  | "running"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "uncertain";

export type ArchiveListState = "idle" | "unarchived" | "archived" | "workspaces";

export interface ArchiveListArgs {
  readonly state: ArchiveListState;
  readonly workspaceId?: string;
  readonly days?: number;
  readonly limit: number;
  readonly cursor?: string;
}

export interface ArchiveSessionsArgs {
  readonly planId: string;
  readonly sessionIds?: readonly string[];
}

export interface ArchiveHistoryArgs {
  readonly workspaceId?: string;
  readonly batchId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export type ArchiveRestoreArgs =
  | { readonly mode: "preview"; readonly workspaceId?: string; readonly batchId?: string; readonly sessionIds?: readonly string[] }
  | { readonly mode: "execute"; readonly planId: string };

export interface CandidateFacts {
  readonly sessionId: string;
  readonly workspaceId: string | undefined;
  readonly inScope: boolean;
  readonly ownershipUnique: boolean;
  readonly workspaceHidden: boolean;
  readonly origin: string | undefined;
  readonly isCurrent: boolean;
  readonly isAutomation: boolean;
  readonly delegationDepth: number;
  readonly blank: boolean;
  readonly archived: boolean;
  readonly favorite: boolean;
  readonly pinned: boolean;
  readonly open: boolean;
  readonly running: boolean;
  readonly runningSubagentCount: number;
  readonly pendingInteraction: boolean;
  readonly cooldown: boolean;
  readonly updatedAt: number | undefined;
  readonly updatedAtTrusted: boolean;
  readonly protectionTrusted: boolean;
}

export type CandidateClassification =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: ArchiveExclusionReason };

export class ArchiveToolError extends Error {
  readonly code: ArchiveErrorCode;
  readonly retryable: boolean;
  readonly batchId?: string;

  constructor(code: ArchiveErrorCode, message: string, options: { retryable?: boolean; batchId?: string } = {}) {
    super(message);
    this.name = "ArchiveToolError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.batchId !== undefined) this.batchId = options.batchId;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new ArchiveToolError("INVALID_INPUT", `${label}包含不支持的参数：${key}。`);
    }
  }
}

export function assertExternalId(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_ID_LENGTH || value.trim().length === 0) {
    throw new ArchiveToolError("INVALID_INPUT", `${label}须为 1～${MAX_ID_LENGTH} 个非空白字符。`);
  }
  return value;
}

export function assertOpaqueId(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_OPAQUE_ID_LENGTH || value.trim().length === 0) {
    throw new ArchiveToolError("INVALID_INPUT", `${label}无效。`);
  }
  return value;
}

function assertStrictInt(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ArchiveToolError("INVALID_INPUT", `${label}须为 ${min}～${max} 的整数。`);
  }
  return value;
}

function assertUniqueIdArray(value: unknown, maxLen: number, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxLen) {
    throw new ArchiveToolError("INVALID_INPUT", `${label}须为 1～${maxLen} 项的非空数组。`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const id = assertExternalId(item, label);
    if (seen.has(id)) {
      throw new ArchiveToolError("INVALID_INPUT", `${label}包含重复项。`);
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function assertOptionalWorkspaceId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const id = assertExternalId(value, "workspaceId");
  if (id === "all") {
    throw new ArchiveToolError("INVALID_INPUT", "不支持 workspaceId='all' 通配符。");
  }
  return id;
}

/** 校验 `archive_list` 参数。 */
export function parseArchiveListArgs(input: unknown): ArchiveListArgs {
  if (!isPlainObject(input)) {
    throw new ArchiveToolError("INVALID_INPUT", "参数必须为 JSON 对象。");
  }
  rejectUnknownKeys(input, ["state", "workspaceId", "days", "limit", "cursor"], "archive_list ");
  const rawState = input.state === undefined ? "idle" : input.state;
  if (rawState !== "idle" && rawState !== "unarchived" && rawState !== "archived" && rawState !== "workspaces") {
    throw new ArchiveToolError("INVALID_INPUT", "state 仅支持 idle、unarchived、archived 或 workspaces。");
  }
  if (rawState === "workspaces") {
    if (input.workspaceId !== undefined || input.days !== undefined) {
      throw new ArchiveToolError("INVALID_INPUT", "state=workspaces 不支持 workspaceId 或 days 参数。");
    }
    const limit = input.limit === undefined ? DEFAULT_LIST_LIMIT : assertStrictInt(input.limit, LIMIT_MIN, LIMIT_MAX, "limit");
    const cursor = input.cursor === undefined ? undefined : assertOpaqueId(input.cursor, "cursor");
    return {
      state: "workspaces",
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    };
  }
  const workspaceId = assertOptionalWorkspaceId(input.workspaceId);
  const limit = input.limit === undefined ? DEFAULT_LIST_LIMIT : assertStrictInt(input.limit, LIMIT_MIN, LIMIT_MAX, "limit");
  if (rawState === "idle") {
    if (input.cursor !== undefined) {
      throw new ArchiveToolError("INVALID_INPUT", "idle 试算不支持 cursor 分页参数。");
    }
    const days = input.days === undefined ? DEFAULT_IDLE_DAYS : assertStrictInt(input.days, IDLE_DAYS_MIN, IDLE_DAYS_MAX, "days");
    return {
      state: "idle",
      ...(workspaceId === undefined ? {} : { workspaceId }),
      days,
      limit,
    };
  }
  if (input.days !== undefined) {
    throw new ArchiveToolError("INVALID_INPUT", "days 仅用于 state=idle 查询。");
  }
  const cursor = input.cursor === undefined ? undefined : assertOpaqueId(input.cursor, "cursor");
  return {
    state: rawState,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** 校验 `archive_sessions` 参数。 */
export function parseArchiveSessionsArgs(input: unknown): ArchiveSessionsArgs {
  if (!isPlainObject(input)) {
    throw new ArchiveToolError("INVALID_INPUT", "参数必须为 JSON 对象。");
  }
  rejectUnknownKeys(input, ["planId", "sessionIds"], "archive_sessions ");
  const planId = assertOpaqueId(input.planId, "planId");
  const sessionIds = input.sessionIds === undefined
    ? undefined
    : assertUniqueIdArray(input.sessionIds, LIMIT_MAX, "sessionIds");
  return {
    planId,
    ...(sessionIds === undefined ? {} : { sessionIds }),
  };
}

/** 校验 `archive_history` 参数。 */
export function parseArchiveHistoryArgs(input: unknown): ArchiveHistoryArgs {
  if (!isPlainObject(input)) {
    throw new ArchiveToolError("INVALID_INPUT", "参数必须为 JSON 对象。");
  }
  rejectUnknownKeys(input, ["workspaceId", "batchId", "limit", "cursor"], "archive_history ");
  const workspaceId = assertOptionalWorkspaceId(input.workspaceId);
  if (input.batchId !== undefined) {
    if (input.limit !== undefined || input.cursor !== undefined) {
      throw new ArchiveToolError("INVALID_INPUT", "batchId 与 limit/cursor 分页参数互斥。");
    }
    return {
      ...(workspaceId === undefined ? {} : { workspaceId }),
      batchId: assertOpaqueId(input.batchId, "batchId"),
    };
  }
  const limit = input.limit === undefined ? DEFAULT_HISTORY_LIMIT : assertStrictInt(input.limit, LIMIT_MIN, LIMIT_MAX, "limit");
  const cursor = input.cursor === undefined ? undefined : assertOpaqueId(input.cursor, "cursor");
  return {
    ...(workspaceId === undefined ? {} : { workspaceId }),
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

/** 校验 `archive_restore` 参数。 */
export function parseArchiveRestoreArgs(input: unknown): ArchiveRestoreArgs {
  if (!isPlainObject(input)) {
    throw new ArchiveToolError("INVALID_INPUT", "参数必须为 JSON 对象。");
  }
  const mode = input.mode === undefined ? "preview" : input.mode;
  if (mode === "execute") {
    rejectUnknownKeys(input, ["mode", "planId"], "archive_restore(execute) ");
    return { mode: "execute", planId: assertOpaqueId(input.planId, "planId") };
  }
  if (mode !== "preview") {
    throw new ArchiveToolError("INVALID_INPUT", "mode 仅支持 preview 或 execute。");
  }
  rejectUnknownKeys(input, ["mode", "workspaceId", "batchId", "sessionIds"], "archive_restore(preview) ");
  const workspaceId = assertOptionalWorkspaceId(input.workspaceId);
  const batchId = input.batchId === undefined ? undefined : assertOpaqueId(input.batchId, "batchId");
  const sessionIds = input.sessionIds === undefined
    ? undefined
    : assertUniqueIdArray(input.sessionIds, LIMIT_MAX, "sessionIds");
  if (batchId === undefined && sessionIds === undefined) {
    throw new ArchiveToolError("INVALID_INPUT", "preview 模式至少需提供 batchId 或 sessionIds 之一。");
  }
  return {
    mode: "preview",
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(batchId === undefined ? {} : { batchId }),
    ...(sessionIds === undefined ? {} : { sessionIds }),
  };
}

/** 判断会话 ID 是否属于外部 IM 通道。 */
export function isExternalImSessionId(sessionId: string): boolean {
  return sessionId.startsWith("im:") || sessionId.startsWith("dsh-im-session-");
}

/** 判断会话 ID 是否属于 Automation 管理的无人值守会话。 */
export function isAutomationSessionId(sessionId: string): boolean {
  return sessionId.startsWith("dsh-automation-session-");
}

/** 按 I029 固定优先级分类候选会话；首个命中原因即返回，绝不静默跳过保护条件。 */
export function classifyCandidate(
  facts: CandidateFacts,
  rule: { readonly asOf: number; readonly days: number },
): CandidateClassification {
  if (!facts.inScope || !facts.ownershipUnique || facts.workspaceHidden || facts.workspaceId === undefined) {
    return { eligible: false, reason: "scope" };
  }
  const allowedOrigin = facts.origin === undefined || facts.origin === "" || facts.origin === "rewind";
  if (
    !allowedOrigin ||
    isExternalImSessionId(facts.sessionId) ||
    isAutomationSessionId(facts.sessionId) ||
    facts.isCurrent ||
    facts.isAutomation ||
    facts.delegationDepth > 0 ||
    facts.blank
  ) {
    return { eligible: false, reason: "unsupported_origin" };
  }
  if (facts.archived) return { eligible: false, reason: "archived" };
  if (!facts.protectionTrusted) return { eligible: false, reason: "unknown" };
  if (facts.favorite) return { eligible: false, reason: "favorite" };
  if (facts.pinned) return { eligible: false, reason: "pinned" };
  if (facts.running) return { eligible: false, reason: "running" };
  if (facts.runningSubagentCount > 0) return { eligible: false, reason: "subagent_active" };
  if (facts.pendingInteraction) return { eligible: false, reason: "pending" };
  if (facts.open) return { eligible: false, reason: "open" };
  if (facts.cooldown) return { eligible: false, reason: "cooldown" };
  if (!facts.updatedAtTrusted || facts.updatedAt === undefined || !Number.isFinite(facts.updatedAt)) {
    return { eligible: false, reason: "unknown" };
  }
  const passes = idleArchiveCandidate(
    {
      id: facts.sessionId,
      updatedAt: facts.updatedAt,
      running: facts.running,
      runningSubagentCount: facts.runningSubagentCount,
      pendingInteraction: facts.pendingInteraction ? "pending" : undefined,
      retainedBy: facts.open ? { mainView: 1 } : undefined,
    },
    { days: rule.days, now: rule.asOf },
  );
  if (!passes) return { eligible: false, reason: "recent" };
  return { eligible: true };
}

/** 闲置候选排序：最久未活动优先，时间相同按 workspaceId、sessionId 升序。 */
export function sortIdleCandidates<T extends { readonly sessionId: string; readonly workspaceId: string; readonly updatedAt: number }>(
  items: readonly T[],
): T[] {
  return [...items].sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return left.updatedAt - right.updatedAt;
    if (left.workspaceId !== right.workspaceId) return left.workspaceId < right.workspaceId ? -1 : 1;
    if (left.sessionId !== right.sessionId) return left.sessionId < right.sessionId ? -1 : 1;
    return 0;
  });
}

/** 编码绑定到调用方与过滤条件的分页游标。 */
export function encodeCursor(payload: { readonly offset: number; readonly binding: string }): string {
  const raw = JSON.stringify({ o: payload.offset, b: payload.binding });
  return Buffer.from(raw, "utf8").toString("base64url");
}

/** 解码游标并校验绑定键；不匹配或损坏返回 null。 */
export function decodeCursor(cursor: string, expectedBinding: string): number | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { o?: unknown; b?: unknown };
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      parsed.b !== expectedBinding ||
      typeof parsed.o !== "number" ||
      !Number.isInteger(parsed.o) ||
      parsed.o < 0
    ) {
      return null;
    }
    return parsed.o;
  } catch {
    return null;
  }
}

/** 按 I029 终态优先级汇总批次状态：uncertain > cancelled > partial > failed > completed。 */
export function deriveBatchStatus(
  counts: {
    readonly requested: number;
    readonly succeeded: number;
    readonly skipped: number;
    readonly failed: number;
    readonly uncertain: number;
    readonly notStarted: number;
  },
  cancelled: boolean,
): ArchiveBatchStatus {
  if (counts.uncertain > 0) return "uncertain";
  if (cancelled) return "cancelled";
  const hasUnfinishedOrFailed = counts.failed > 0 || counts.notStarted > 0;
  const hasProcessed = counts.succeeded > 0 || counts.skipped > 0;
  if (hasUnfinishedOrFailed && (hasProcessed || (counts.failed > 0 && counts.notStarted > 0))) {
    return "partial";
  }
  if (counts.failed > 0 || (counts.requested > 0 && counts.notStarted === counts.requested)) {
    return "failed";
  }
  return "completed";
}

export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(",")}}`;
}
