import { ArchiveToolError, isExternalImSessionId } from "./archive-policy.js";

/**
 * 4 个归档 Agent 工具按需挂载与卸载。
 *
 * - 不直接强依赖 `@deepseek-ai/dsh-tools`，输出符合 `dsh-tools` `assertToolDefinition` 校验的
 *   标准 JSON Schema ToolDefinition 对象，确保 0.2.2-rc.1～0.4.0-alpha.1 均无新增 peer 阻塞。
 * - 业务逻辑集中在 `ArchiveService`；本模块只做作用域过滤、挂载去重、错误序列化与逆序清理。
 */

interface ToolAgentLike {
  readonly id: string;
  readonly session?: {
    readonly id?: string;
    readonly header?: {
      readonly origin?: unknown;
      readonly delegationDepth?: unknown;
    };
  };
  readonly options?: { readonly subagentDepth?: unknown };
  readonly ctx?: {
    effect?(fn: () => (() => void) | void, label?: string): () => void;
    tools?: { register(definition: unknown): () => void };
  };
}

interface ArchiveToolsServiceLike {
  resolveWorkspaceForSession(sessionId: string): string | undefined;
  list(caller: { sessionId: string; principalRef: string; workspaceId?: string; agent?: unknown }, args: unknown, signal?: AbortSignal): Promise<unknown>;
  archiveSessions(caller: { sessionId: string; principalRef: string; workspaceId?: string; agent?: unknown }, args: unknown, signal?: AbortSignal): Promise<unknown>;
  history(caller: { sessionId: string; principalRef: string; workspaceId?: string; agent?: unknown }, args: unknown, signal?: AbortSignal): Promise<unknown>;
  restore(caller: { sessionId: string; principalRef: string; workspaceId?: string; agent?: unknown }, args: unknown, signal?: AbortSignal): Promise<unknown>;
}

interface ToolsHostContext {
  get?(name: string): unknown;
  on?(event: string, listener: (...args: never[]) => unknown): () => void;
  logger?: { warn?(message: string): void };
}

/** 仅允许普通主会话、合法 rewind 与定时任务主会话；拦截 subagent、side、外部 IM 与未知来源。 */
export function isEligibleArchiveAgent(agent: unknown): agent is ToolAgentLike {
  if (!agent || typeof agent !== "object") return false;
  const candidate = agent as ToolAgentLike;
  const id = String(candidate.id ?? "");
  if (id.length === 0) return false;
  if (isExternalImSessionId(id)) return false;
  const header = candidate.session?.header;
  const origin = header?.origin;
  if (origin !== undefined && origin !== "" && origin !== "rewind") return false;
  if (typeof header?.delegationDepth === "number" && header.delegationDepth > 0) return false;
  if (typeof candidate.options?.subagentDepth === "number" && candidate.options.subagentDepth > 0) return false;
  return true;
}

function renderJson(_args: unknown, value: unknown): { type: "text"; text: string }[] {
  return [{ type: "text", text: JSON.stringify(value) }];
}

function serializeToolError(error: unknown) {
  if (error instanceof ArchiveToolError) {
    return {
      ok: false,
      error: {
        code: error.code,
        retryable: error.retryable,
        message: error.message,
        ...(error.batchId === undefined ? {} : { batchId: error.batchId }),
      },
    };
  }
  return {
    ok: false,
    error: {
      code: "UNSUPPORTED",
      retryable: false,
      message: "归档工具暂时不可用，请前往「设置 → 归档会话」手动操作。",
    },
  };
}

function registerToolsForAgent(service: ArchiveToolsServiceLike, agent: ToolAgentLike): () => void {
  const tools = agent.ctx?.tools;
  if (!tools || typeof tools.register !== "function") return () => {};
  const disposers: (() => void)[] = [];
  const register = (definition: unknown) => {
    const dispose = tools.register(definition);
    if (typeof dispose === "function") disposers.push(dispose);
  };
  const callerOf = (exec: { agent?: unknown; callId?: unknown }) => {
    const sessionId = String(agent.session?.id ?? agent.id);
    const workspaceId = service.resolveWorkspaceForSession(sessionId);
    return {
      sessionId,
      principalRef: "owner",
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(exec.callId === undefined ? {} : { callId: exec.callId }),
      agent: exec.agent ?? agent,
    };
  };
  const output = {
    schema: { type: "object", additionalProperties: true },
    render: renderJson,
  };
  const run = async (
    exec: { agent?: unknown; callId?: unknown; signal?: AbortSignal },
    fn: (caller: ReturnType<typeof callerOf>) => Promise<unknown>,
  ) => {
    if (exec.agent !== agent || exec.signal?.aborted) {
      return { ok: false, error: { code: "CANCELLED", retryable: false, message: "操作已取消。" } };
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
      description: "只读查询工作区清单（state='workspaces'）、会话列表（unarchived | archived）或试算闲置归档候选（idle，默认）。idle 试算返回临时 planId（5 分钟有效），不会写入或归档任何会话。Full access 会话可通过 workspaceId 指定任意未隐藏工作区；其他权限仅限当前会话所属工作区。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          state: { type: "string", enum: ["idle", "unarchived", "archived", "workspaces"] },
          workspaceId: { type: "string" },
          days: { type: "integer" },
          limit: { type: "integer" },
          cursor: { type: "string" },
        },
      },
      output,
      isConcurrencySafe: () => true,
      execute: (args: unknown, exec: { agent?: unknown; callId?: unknown; signal?: AbortSignal }) =>
        run(exec, (caller) => service.list(caller, args, exec.signal)),
    });

    register({
      name: "archive_sessions",
      description: "提交 archive_list(state='idle') 返回的 planId 进行安全批量归档（自动保护收藏、置顶、运行中、等待交互、活跃子代理、冷却期与定时任务会话，禁止强停和永久删除）。若因保护读取异常中止并返回 partial/notStarted，同 planId 重放仅返回原批次结果，需重新调用 archive_list(state='idle') 获取新 planId 后再执行。read-only 禁止写入；workspace-write 需人工审批确认；Full access（含已授予 Full access 的定时任务）可直接执行。",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["planId"],
        properties: {
          planId: { type: "string" },
          sessionIds: { type: "array", items: { type: "string" } },
        },
      },
      output,
      isConcurrencySafe: () => false,
      execute: (args: unknown, exec: { agent?: unknown; callId?: unknown; signal?: AbortSignal }) =>
        run(exec, (caller) => service.archiveSessions(caller, args, exec.signal)),
    });

    register({
      name: "archive_history",
      description: "查看由工具或定时任务创建的归档/恢复批次记录。传 batchId 可查看详情及仍可恢复的会话 ID（与 limit/cursor 互斥）。Full access 可传 workspaceId 查询指定工作区；其他权限仅限当前会话所属工作区。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          workspaceId: { type: "string" },
          batchId: { type: "string" },
          limit: { type: "integer" },
          cursor: { type: "string" },
        },
      },
      output,
      isConcurrencySafe: () => true,
      execute: (args: unknown, exec: { agent?: unknown; callId?: unknown; signal?: AbortSignal }) =>
        run(exec, (caller) => service.history(caller, args, exec.signal)),
    });

    register({
      name: "archive_restore",
      description: "预览或执行会话恢复（mode: preview | execute）。preview 需 batchId 或 sessionIds（Full access 可传 workspaceId）；execute 仅接受 preview 返回的 planId。read-only 禁止写入；workspace-write 需人工审批确认；Full access 可直接执行。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          mode: { type: "string", enum: ["preview", "execute"] },
          workspaceId: { type: "string" },
          batchId: { type: "string" },
          sessionIds: { type: "array", items: { type: "string" } },
          planId: { type: "string" },
        },
      },
      output,
      isConcurrencySafe: () => false,
      execute: (args: unknown, exec: { agent?: unknown; callId?: unknown; signal?: AbortSignal }) =>
        run(exec, (caller) => service.restore(caller, args, exec.signal)),
    });
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch {}
    }
    throw error;
  }

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch {}
    }
  };
}

/** 挂载工具到现存及新建的合格 Agent，卸载时逆序清理。 */
export function installArchiveTools(ctx: ToolsHostContext, service: ArchiveToolsServiceLike): () => void {
  const mounted = new Map<object, () => void>();
  let alive = true;
  let stopCreated: (() => void) | undefined;
  let stopDisposed: (() => void) | undefined;

  const cleanup = () => {
    if (!alive) return;
    alive = false;
    try { stopCreated?.(); } catch {}
    stopCreated = undefined;
    try { stopDisposed?.(); } catch {}
    stopDisposed = undefined;
    for (const dispose of [...mounted.values()].reverse()) {
      try { dispose(); } catch {}
    }
    mounted.clear();
  };

  const mountAgent = (agent: unknown) => {
    if (!alive || !agent || typeof agent !== "object") return;
    if (mounted.has(agent)) return;
    if (!isEligibleArchiveAgent(agent)) return;
    const register = () => registerToolsForAgent(service, agent);
    const dispose = typeof agent.ctx?.effect === "function"
      ? agent.ctx.effect(register, "dsh-archive-manager: archive tools")
      : register();
    mounted.set(agent, typeof dispose === "function" ? dispose : () => {});
  };

  try {
    const agents = ctx.get?.("agents") as { list?: () => readonly unknown[]; roots?: () => readonly unknown[] } | undefined;
    const existing = typeof agents?.roots === "function"
      ? agents.roots()
      : typeof agents?.list === "function"
        ? agents.list()
        : [];
    for (const agent of existing) mountAgent(agent);

    if (typeof ctx.on === "function") {
      stopCreated = ctx.on("agent/created", (ev: { agent?: unknown }) => { mountAgent(ev?.agent); });
      stopDisposed = ctx.on("agent/disposed", (ev: { agent?: unknown }) => {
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
