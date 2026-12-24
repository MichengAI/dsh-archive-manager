import { idleArchiveCandidate } from "./archive-organizer.js";
const DAY_MS = 864e5;
const IDLE_DAYS_MIN = 1;
const IDLE_DAYS_MAX = 36500;
const DEFAULT_IDLE_DAYS = 30;
const LIMIT_MIN = 1;
const LIMIT_MAX = 50;
const DEFAULT_LIST_LIMIT = 20;
const DEFAULT_HISTORY_LIMIT = 10;
const MAX_PLANS_PER_SESSION = 5;
const PLAN_TTL_MS = 5 * 6e4;
const RESTORE_COOLDOWN_MS = 24 * 60 * 6e4;
const MAX_BATCH_HISTORY = 100;
const BATCH_HISTORY_TTL_MS = 30 * DAY_MS;
const MAX_ID_LENGTH = 1024;
const MAX_OPAQUE_ID_LENGTH = 128;
class ArchiveToolError extends Error {
  code;
  retryable;
  batchId;
  constructor(code, message, options = {}) {
    super(message);
    this.name = "ArchiveToolError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.batchId !== void 0) this.batchId = options.batchId;
  }
}
function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function rejectUnknownKeys(obj, allowed, label) {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new ArchiveToolError("INVALID_INPUT", `${label}\u5305\u542B\u4E0D\u652F\u6301\u7684\u53C2\u6570\uFF1A${key}\u3002`);
    }
  }
}
function assertExternalId(value, label) {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_ID_LENGTH || value.trim().length === 0) {
    throw new ArchiveToolError("INVALID_INPUT", `${label}\u987B\u4E3A 1\uFF5E${MAX_ID_LENGTH} \u4E2A\u975E\u7A7A\u767D\u5B57\u7B26\u3002`);
  }
  return value;
}
function assertOpaqueId(value, label) {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_OPAQUE_ID_LENGTH || value.trim().length === 0) {
    throw new ArchiveToolError("INVALID_INPUT", `${label}\u65E0\u6548\u3002`);
  }
  return value;
}
function assertStrictInt(value, min, max, label) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new ArchiveToolError("INVALID_INPUT", `${label}\u987B\u4E3A ${min}\uFF5E${max} \u7684\u6574\u6570\u3002`);
  }
  return value;
}
function assertUniqueIdArray(value, maxLen, label) {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxLen) {
    throw new ArchiveToolError("INVALID_INPUT", `${label}\u987B\u4E3A 1\uFF5E${maxLen} \u9879\u7684\u975E\u7A7A\u6570\u7EC4\u3002`);
  }
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of value) {
    const id = assertExternalId(item, label);
    if (seen.has(id)) {
      throw new ArchiveToolError("INVALID_INPUT", `${label}\u5305\u542B\u91CD\u590D\u9879\u3002`);
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}
function assertOptionalWorkspaceId(value) {
  if (value === void 0) return void 0;
  const id = assertExternalId(value, "workspaceId");
  if (id === "all") {
    throw new ArchiveToolError("INVALID_INPUT", "\u4E0D\u652F\u6301 workspaceId='all' \u901A\u914D\u7B26\u3002");
  }
  return id;
}
function parseArchiveListArgs(input) {
  if (!isPlainObject(input)) {
    throw new ArchiveToolError("INVALID_INPUT", "\u53C2\u6570\u5FC5\u987B\u4E3A JSON \u5BF9\u8C61\u3002");
  }
  rejectUnknownKeys(input, ["state", "workspaceId", "days", "limit", "cursor"], "archive_list ");
  const rawState = input.state === void 0 ? "idle" : input.state;
  if (rawState !== "idle" && rawState !== "unarchived" && rawState !== "archived" && rawState !== "workspaces") {
    throw new ArchiveToolError("INVALID_INPUT", "state \u4EC5\u652F\u6301 idle\u3001unarchived\u3001archived \u6216 workspaces\u3002");
  }
  if (rawState === "workspaces") {
    if (input.workspaceId !== void 0 || input.days !== void 0) {
      throw new ArchiveToolError("INVALID_INPUT", "state=workspaces \u4E0D\u652F\u6301 workspaceId \u6216 days \u53C2\u6570\u3002");
    }
    const limit2 = input.limit === void 0 ? DEFAULT_LIST_LIMIT : assertStrictInt(input.limit, LIMIT_MIN, LIMIT_MAX, "limit");
    const cursor2 = input.cursor === void 0 ? void 0 : assertOpaqueId(input.cursor, "cursor");
    return {
      state: "workspaces",
      limit: limit2,
      ...cursor2 === void 0 ? {} : { cursor: cursor2 }
    };
  }
  const workspaceId = assertOptionalWorkspaceId(input.workspaceId);
  const limit = input.limit === void 0 ? DEFAULT_LIST_LIMIT : assertStrictInt(input.limit, LIMIT_MIN, LIMIT_MAX, "limit");
  if (rawState === "idle") {
    if (input.cursor !== void 0) {
      throw new ArchiveToolError("INVALID_INPUT", "idle \u8BD5\u7B97\u4E0D\u652F\u6301 cursor \u5206\u9875\u53C2\u6570\u3002");
    }
    const days = input.days === void 0 ? DEFAULT_IDLE_DAYS : assertStrictInt(input.days, IDLE_DAYS_MIN, IDLE_DAYS_MAX, "days");
    return {
      state: "idle",
      ...workspaceId === void 0 ? {} : { workspaceId },
      days,
      limit
    };
  }
  if (input.days !== void 0) {
    throw new ArchiveToolError("INVALID_INPUT", "days \u4EC5\u7528\u4E8E state=idle \u67E5\u8BE2\u3002");
  }
  const cursor = input.cursor === void 0 ? void 0 : assertOpaqueId(input.cursor, "cursor");
  return {
    state: rawState,
    ...workspaceId === void 0 ? {} : { workspaceId },
    limit,
    ...cursor === void 0 ? {} : { cursor }
  };
}
function parseArchiveSessionsArgs(input) {
  if (!isPlainObject(input)) {
    throw new ArchiveToolError("INVALID_INPUT", "\u53C2\u6570\u5FC5\u987B\u4E3A JSON \u5BF9\u8C61\u3002");
  }
  rejectUnknownKeys(input, ["planId", "sessionIds"], "archive_sessions ");
  const planId = assertOpaqueId(input.planId, "planId");
  const sessionIds = input.sessionIds === void 0 ? void 0 : assertUniqueIdArray(input.sessionIds, LIMIT_MAX, "sessionIds");
  return {
    planId,
    ...sessionIds === void 0 ? {} : { sessionIds }
  };
}
function parseArchiveHistoryArgs(input) {
  if (!isPlainObject(input)) {
    throw new ArchiveToolError("INVALID_INPUT", "\u53C2\u6570\u5FC5\u987B\u4E3A JSON \u5BF9\u8C61\u3002");
  }
  rejectUnknownKeys(input, ["workspaceId", "batchId", "limit", "cursor"], "archive_history ");
  const workspaceId = assertOptionalWorkspaceId(input.workspaceId);
  if (input.batchId !== void 0) {
    if (input.limit !== void 0 || input.cursor !== void 0) {
      throw new ArchiveToolError("INVALID_INPUT", "batchId \u4E0E limit/cursor \u5206\u9875\u53C2\u6570\u4E92\u65A5\u3002");
    }
    return {
      ...workspaceId === void 0 ? {} : { workspaceId },
      batchId: assertOpaqueId(input.batchId, "batchId")
    };
  }
  const limit = input.limit === void 0 ? DEFAULT_HISTORY_LIMIT : assertStrictInt(input.limit, LIMIT_MIN, LIMIT_MAX, "limit");
  const cursor = input.cursor === void 0 ? void 0 : assertOpaqueId(input.cursor, "cursor");
  return {
    ...workspaceId === void 0 ? {} : { workspaceId },
    limit,
    ...cursor === void 0 ? {} : { cursor }
  };
}
function parseArchiveRestoreArgs(input) {
  if (!isPlainObject(input)) {
    throw new ArchiveToolError("INVALID_INPUT", "\u53C2\u6570\u5FC5\u987B\u4E3A JSON \u5BF9\u8C61\u3002");
  }
  const mode = input.mode === void 0 ? "preview" : input.mode;
  if (mode === "execute") {
    rejectUnknownKeys(input, ["mode", "planId"], "archive_restore(execute) ");
    return { mode: "execute", planId: assertOpaqueId(input.planId, "planId") };
  }
  if (mode !== "preview") {
    throw new ArchiveToolError("INVALID_INPUT", "mode \u4EC5\u652F\u6301 preview \u6216 execute\u3002");
  }
  rejectUnknownKeys(input, ["mode", "workspaceId", "batchId", "sessionIds"], "archive_restore(preview) ");
  const workspaceId = assertOptionalWorkspaceId(input.workspaceId);
  const batchId = input.batchId === void 0 ? void 0 : assertOpaqueId(input.batchId, "batchId");
  const sessionIds = input.sessionIds === void 0 ? void 0 : assertUniqueIdArray(input.sessionIds, LIMIT_MAX, "sessionIds");
  if (batchId === void 0 && sessionIds === void 0) {
    throw new ArchiveToolError("INVALID_INPUT", "preview \u6A21\u5F0F\u81F3\u5C11\u9700\u63D0\u4F9B batchId \u6216 sessionIds \u4E4B\u4E00\u3002");
  }
  return {
    mode: "preview",
    ...workspaceId === void 0 ? {} : { workspaceId },
    ...batchId === void 0 ? {} : { batchId },
    ...sessionIds === void 0 ? {} : { sessionIds }
  };
}
function isExternalImSessionId(sessionId) {
  return sessionId.startsWith("im:") || sessionId.startsWith("dsh-im-session-");
}
function isAutomationSessionId(sessionId) {
  return sessionId.startsWith("dsh-automation-session-");
}
function classifyCandidate(facts, rule) {
  if (!facts.inScope || !facts.ownershipUnique || facts.workspaceHidden || facts.workspaceId === void 0) {
    return { eligible: false, reason: "scope" };
  }
  const allowedOrigin = facts.origin === void 0 || facts.origin === "" || facts.origin === "rewind";
  if (!allowedOrigin || isExternalImSessionId(facts.sessionId) || isAutomationSessionId(facts.sessionId) || facts.isCurrent || facts.isAutomation || facts.delegationDepth > 0 || facts.blank) {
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
  if (!facts.updatedAtTrusted || facts.updatedAt === void 0 || !Number.isFinite(facts.updatedAt)) {
    return { eligible: false, reason: "unknown" };
  }
  const passes = idleArchiveCandidate(
    {
      id: facts.sessionId,
      updatedAt: facts.updatedAt,
      running: facts.running,
      runningSubagentCount: facts.runningSubagentCount,
      pendingInteraction: facts.pendingInteraction ? "pending" : void 0,
      retainedBy: facts.open ? { mainView: 1 } : void 0
    },
    { days: rule.days, now: rule.asOf }
  );
  if (!passes) return { eligible: false, reason: "recent" };
  return { eligible: true };
}
function sortIdleCandidates(items) {
  return [...items].sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return left.updatedAt - right.updatedAt;
    if (left.workspaceId !== right.workspaceId) return left.workspaceId < right.workspaceId ? -1 : 1;
    if (left.sessionId !== right.sessionId) return left.sessionId < right.sessionId ? -1 : 1;
    return 0;
  });
}
function encodeCursor(payload) {
  const raw = JSON.stringify({ o: payload.offset, b: payload.binding });
  return Buffer.from(raw, "utf8").toString("base64url");
}
function decodeCursor(cursor, expectedBinding) {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || parsed.b !== expectedBinding || typeof parsed.o !== "number" || !Number.isInteger(parsed.o) || parsed.o < 0) {
      return null;
    }
    return parsed.o;
  } catch {
    return null;
  }
}
function deriveBatchStatus(counts, cancelled) {
  if (counts.uncertain > 0) return "uncertain";
  if (cancelled) return "cancelled";
  const hasUnfinishedOrFailed = counts.failed > 0 || counts.notStarted > 0;
  const hasProcessed = counts.succeeded > 0 || counts.skipped > 0;
  if (hasUnfinishedOrFailed && (hasProcessed || counts.failed > 0 && counts.notStarted > 0)) {
    return "partial";
  }
  if (counts.failed > 0 || counts.requested > 0 && counts.notStarted === counts.requested) {
    return "failed";
  }
  return "completed";
}
function stableSerialize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  const entries = Object.entries(value).filter(([, v]) => v !== void 0).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(",")}}`;
}
export {
  ArchiveToolError,
  BATCH_HISTORY_TTL_MS,
  DAY_MS,
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_IDLE_DAYS,
  DEFAULT_LIST_LIMIT,
  IDLE_DAYS_MAX,
  IDLE_DAYS_MIN,
  LIMIT_MAX,
  LIMIT_MIN,
  MAX_BATCH_HISTORY,
  MAX_ID_LENGTH,
  MAX_OPAQUE_ID_LENGTH,
  MAX_PLANS_PER_SESSION,
  PLAN_TTL_MS,
  RESTORE_COOLDOWN_MS,
  assertExternalId,
  assertOpaqueId,
  classifyCandidate,
  decodeCursor,
  deriveBatchStatus,
  encodeCursor,
  isAutomationSessionId,
  isExternalImSessionId,
  isPlainObject,
  parseArchiveHistoryArgs,
  parseArchiveListArgs,
  parseArchiveRestoreArgs,
  parseArchiveSessionsArgs,
  sortIdleCandidates,
  stableSerialize
};
