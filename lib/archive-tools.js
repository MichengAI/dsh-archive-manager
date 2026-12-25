import { ArchiveToolError, isExternalImSessionId } from "./archive-policy.js";
function isEligibleArchiveAgent(agent) {
  if (!agent || typeof agent !== "object") return false;
  const candidate = agent;
  const id = String(candidate.id ?? "");
  if (id.length === 0) return false;
  if (isExternalImSessionId(id)) return false;
  const header = candidate.session?.header;
  const origin = header?.origin;
  if (origin !== void 0 && origin !== "" && origin !== "rewind") return false;
  if (typeof header?.delegationDepth === "number" && header.delegationDepth > 0) return false;
  if (typeof candidate.options?.subagentDepth === "number" && candidate.options.subagentDepth > 0) return false;
  return true;
}
function renderJson(_args, value) {
  return [{ type: "text", text: JSON.stringify(value) }];
}
function serializeToolError(error) {
  if (error instanceof ArchiveToolError) {
    return {
      ok: false,
      error: {
        code: error.code,
        retryable: error.retryable,
        message: error.message,
        ...error.batchId === void 0 ? {} : { batchId: error.batchId }
      }
    };
  }
  return {
    ok: false,
    error: {
      code: "UNSUPPORTED",
      retryable: false,
      message: "\u5F52\u6863\u5DE5\u5177\u6682\u65F6\u4E0D\u53EF\u7528\uFF0C\u8BF7\u524D\u5F80\u300C\u8BBE\u7F6E \u2192 \u5F52\u6863\u4F1A\u8BDD\u300D\u624B\u52A8\u64CD\u4F5C\u3002"
    }
  };
}
function registerToolsForAgent(service, agent) {
  const tools = agent.ctx?.tools;
  if (!tools || typeof tools.register !== "function") return () => {
  };
  const disposers = [];
  const register = (definition) => {
    const dispose = tools.register(definition);
    if (typeof dispose === "function") disposers.push(dispose);
  };
  const callerOf = (exec) => {
    const sessionId = String(agent.session?.id ?? agent.id);
    const workspaceId = service.resolveWorkspaceForSession(sessionId);
    return {
      sessionId,
      principalRef: "owner",
      ...workspaceId === void 0 ? {} : { workspaceId },
      ...exec.callId === void 0 ? {} : { callId: exec.callId },
      agent: exec.agent ?? agent
    };
  };
  const output = {
    schema: { type: "object", additionalProperties: true },
    render: renderJson
  };
  const run = async (exec, fn) => {
    if (exec.agent !== agent || exec.signal?.aborted) {
      return { ok: false, error: { code: "CANCELLED", retryable: false, message: "\u64CD\u4F5C\u5DF2\u53D6\u6D88\u3002" } };
    }
    try {
      return await fn(callerOf(exec));
    } catch (error) {
      return serializeToolError(error);
    }
  };
  try {
    register({
      name: "archive_list",
      description: "\u53EA\u8BFB\u67E5\u8BE2\u5DE5\u4F5C\u533A\u6E05\u5355\uFF08state='workspaces'\uFF09\u3001\u4F1A\u8BDD\u5217\u8868\uFF08unarchived | archived\uFF09\u6216\u8BD5\u7B97\u95F2\u7F6E\u5F52\u6863\u5019\u9009\uFF08idle\uFF0C\u9ED8\u8BA4\uFF09\u3002idle \u8BD5\u7B97\u8FD4\u56DE\u4E34\u65F6 planId\uFF085 \u5206\u949F\u6709\u6548\uFF09\uFF0C\u4E0D\u4F1A\u5199\u5165\u6216\u5F52\u6863\u4EFB\u4F55\u4F1A\u8BDD\u3002Full access \u4F1A\u8BDD\u53EF\u901A\u8FC7 workspaceId \u6307\u5B9A\u4EFB\u610F\u672A\u9690\u85CF\u5DE5\u4F5C\u533A\uFF1B\u5176\u4ED6\u6743\u9650\u4EC5\u9650\u5F53\u524D\u4F1A\u8BDD\u6240\u5C5E\u5DE5\u4F5C\u533A\u3002",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          state: { type: "string", enum: ["idle", "unarchived", "archived", "workspaces"] },
          workspaceId: { type: "string" },
          days: { type: "integer" },
          limit: { type: "integer" },
          cursor: { type: "string" }
        }
      },
      output,
      isConcurrencySafe: () => true,
      execute: (args, exec) => run(exec, (caller) => service.list(caller, args, exec.signal))
    });
    register({
      name: "archive_sessions",
      description: "\u63D0\u4EA4 archive_list(state='idle') \u8FD4\u56DE\u7684 planId \u8FDB\u884C\u5B89\u5168\u6279\u91CF\u5F52\u6863\uFF08\u81EA\u52A8\u4FDD\u62A4\u6536\u85CF\u3001\u7F6E\u9876\u3001\u8FD0\u884C\u4E2D\u3001\u7B49\u5F85\u4EA4\u4E92\u3001\u6D3B\u8DC3\u5B50\u4EE3\u7406\u3001\u51B7\u5374\u671F\u4E0E\u5B9A\u65F6\u4EFB\u52A1\u4F1A\u8BDD\uFF0C\u7981\u6B62\u5F3A\u505C\u548C\u6C38\u4E45\u5220\u9664\uFF09\u3002\u82E5\u56E0\u4FDD\u62A4\u8BFB\u53D6\u5F02\u5E38\u4E2D\u6B62\u5E76\u8FD4\u56DE partial/notStarted\uFF0C\u540C planId \u91CD\u653E\u4EC5\u8FD4\u56DE\u539F\u6279\u6B21\u7ED3\u679C\uFF0C\u9700\u91CD\u65B0\u8C03\u7528 archive_list(state='idle') \u83B7\u53D6\u65B0 planId \u540E\u518D\u6267\u884C\u3002read-only \u7981\u6B62\u5199\u5165\uFF1Bworkspace-write \u9700\u4EBA\u5DE5\u5BA1\u6279\u786E\u8BA4\uFF1BFull access\uFF08\u542B\u5DF2\u6388\u4E88 Full access \u7684\u5B9A\u65F6\u4EFB\u52A1\uFF09\u53EF\u76F4\u63A5\u6267\u884C\u3002",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["planId"],
        properties: {
          planId: { type: "string" },
          sessionIds: { type: "array", items: { type: "string" } }
        }
      },
      output,
      isConcurrencySafe: () => false,
      execute: (args, exec) => run(exec, (caller) => service.archiveSessions(caller, args, exec.signal))
    });
    register({
      name: "archive_history",
      description: "\u67E5\u770B\u7531\u5DE5\u5177\u6216\u5B9A\u65F6\u4EFB\u52A1\u521B\u5EFA\u7684\u5F52\u6863/\u6062\u590D\u6279\u6B21\u8BB0\u5F55\u3002\u4F20 batchId \u53EF\u67E5\u770B\u8BE6\u60C5\u53CA\u4ECD\u53EF\u6062\u590D\u7684\u4F1A\u8BDD ID\uFF08\u4E0E limit/cursor \u4E92\u65A5\uFF09\u3002Full access \u53EF\u4F20 workspaceId \u67E5\u8BE2\u6307\u5B9A\u5DE5\u4F5C\u533A\uFF1B\u5176\u4ED6\u6743\u9650\u4EC5\u9650\u5F53\u524D\u4F1A\u8BDD\u6240\u5C5E\u5DE5\u4F5C\u533A\u3002",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          workspaceId: { type: "string" },
          batchId: { type: "string" },
          limit: { type: "integer" },
          cursor: { type: "string" }
        }
      },
      output,
      isConcurrencySafe: () => true,
      execute: (args, exec) => run(exec, (caller) => service.history(caller, args, exec.signal))
    });
    register({
      name: "archive_restore",
      description: "\u9884\u89C8\u6216\u6267\u884C\u4F1A\u8BDD\u6062\u590D\uFF08mode: preview | execute\uFF09\u3002preview \u9700 batchId \u6216 sessionIds\uFF08Full access \u53EF\u4F20 workspaceId\uFF09\uFF1Bexecute \u4EC5\u63A5\u53D7 preview \u8FD4\u56DE\u7684 planId\u3002read-only \u7981\u6B62\u5199\u5165\uFF1Bworkspace-write \u9700\u4EBA\u5DE5\u5BA1\u6279\u786E\u8BA4\uFF1BFull access \u53EF\u76F4\u63A5\u6267\u884C\u3002",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: { type: "string", enum: ["preview", "execute"] },
          workspaceId: { type: "string" },
          batchId: { type: "string" },
          sessionIds: { type: "array", items: { type: "string" } },
          planId: { type: "string" }
        }
      },
      output,
      isConcurrencySafe: () => false,
      execute: (args, exec) => run(exec, (caller) => service.restore(caller, args, exec.signal))
    });
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
      }
    }
    throw error;
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
      }
    }
  };
}
function installArchiveTools(ctx, service) {
  const mounted = /* @__PURE__ */ new Map();
  let alive = true;
  let stopCreated;
  let stopDisposed;
  const cleanup = () => {
    if (!alive) return;
    alive = false;
    try {
      stopCreated?.();
    } catch {
    }
    stopCreated = void 0;
    try {
      stopDisposed?.();
    } catch {
    }
    stopDisposed = void 0;
    for (const dispose of [...mounted.values()].reverse()) {
      try {
        dispose();
      } catch {
      }
    }
    mounted.clear();
  };
  const mountAgent = (agent) => {
    if (!alive || !agent || typeof agent !== "object") return;
    if (mounted.has(agent)) return;
    if (!isEligibleArchiveAgent(agent)) return;
    const register = () => registerToolsForAgent(service, agent);
    const dispose = typeof agent.ctx?.effect === "function" ? agent.ctx.effect(register, "dsh-archive-manager: archive tools") : register();
    mounted.set(agent, typeof dispose === "function" ? dispose : () => {
    });
  };
  try {
    const agents = ctx.get?.("agents");
    const existing = typeof agents?.roots === "function" ? agents.roots() : typeof agents?.list === "function" ? agents.list() : [];
    for (const agent of existing) mountAgent(agent);
    if (typeof ctx.on === "function") {
      stopCreated = ctx.on("agent/created", (ev) => {
        mountAgent(ev?.agent);
      });
      stopDisposed = ctx.on("agent/disposed", (ev) => {
        if (ev?.agent && typeof ev.agent === "object") {
          mounted.delete(ev.agent);
        }
      });
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
export {
  installArchiveTools,
  isEligibleArchiveAgent
};
