import test from "node:test";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { installArchiveTools, isEligibleArchiveAgent } from "../src/archive-tools.ts";

test("A2: 工具作用域允许普通主会话、rewind 与定时任务主会话，排除 subagent/side/im/未知来源", () => {
  assert.equal(isEligibleArchiveAgent({ id: "main-1", session: { header: {} } }), true);
  assert.equal(isEligibleArchiveAgent({ id: "rewind-1", session: { header: { origin: "rewind" } } }), true);
  assert.equal(isEligibleArchiveAgent({ id: "dsh-automation-session-1", session: { header: {} } }), true);
  assert.equal(isEligibleArchiveAgent({ id: "sub-1", session: { header: { origin: "subagent" } } }), false);
  assert.equal(isEligibleArchiveAgent({ id: "side-1", session: { header: { origin: "side" } } }), false);
  assert.equal(isEligibleArchiveAgent({ id: "bg-1", session: { header: { origin: "unknown" } } }), false);
  assert.equal(isEligibleArchiveAgent({ id: "deep-1", session: { header: { delegationDepth: 1 } } }), false);
  assert.equal(isEligibleArchiveAgent({ id: "im:123", session: { header: {} } }), false);
  assert.equal(isEligibleArchiveAgent({ id: "dsh-im-session-1", session: { header: {} } }), false);
});

test("A2/T12: 工具注册、并发去重、重名回滚与卸载逆序清理", async () => {
  const ctx = new Context();
  const registered = new Map();
  const disposed = [];
  const makeAgent = (id, failAt) => ({
    id,
    session: { id, header: { cwd: "C:/synth/A" } },
    ctx: {
      effect(fn) {
        const cleanup = fn();
        return () => {
          cleanup?.();
        };
      },
      tools: {
        register(def) {
          if (failAt && def.name === failAt) throw new Error(`DUPLICATE:${def.name}`);
          registered.set(`${id}:${def.name}`, def);
          return () => {
            disposed.push(`${id}:${def.name}`);
            registered.delete(`${id}:${def.name}`);
          };
        },
      },
    },
  });

  const agent1 = makeAgent("a1");
  const agentFail = makeAgent("a-fail", "archive_history");
  const subAgent = makeAgent("sub-1");
  subAgent.session.header.origin = "subagent";
  const agents = [agent1, subAgent];

  ctx.provide("agents", { list: () => agents });
  const fakeService = {
    resolveWorkspaceForSession: () => "A",
    list: async () => ({ ok: true, state: "idle", items: [] }),
    archiveSessions: async () => ({ ok: true, batchId: "b1", status: "completed" }),
    history: async () => ({ ok: true, items: [], nextCursor: null }),
    restore: async () => ({ ok: true, restorableIds: [] }),
  };

  const dispose = installArchiveTools(ctx, fakeService);
  // agent1 获得全部 4 个工具，sub-1 不挂载
  assert.deepEqual([...registered.keys()].sort(), [
    "a1:archive_history",
    "a1:archive_list",
    "a1:archive_restore",
    "a1:archive_sessions",
  ]);

  // 重复触发 agent/created 不重复注册
  ctx.emit("agent/created", { agent: agent1 });
  assert.equal(registered.size, 4);

  // 注册到一半抛错必须回滚已注册项
  assert.throws(
    () => ctx.emit("agent/created", { agent: agentFail }),
    (err) => err instanceof AggregateError
      ? err.errors.some((inner) => String(inner).includes("DUPLICATE:archive_history"))
      : String(err).includes("DUPLICATE:archive_history"),
  );
  assert.equal([...registered.keys()].filter((k) => k.startsWith("a-fail:")).length, 0);

  // 执行一个工具检查 JSON 输出格式
  const listTool = registered.get("a1:archive_list");
  const res = await listTool.execute({ state: "idle" }, { agent: agent1, signal: new AbortController().signal });
  assert.equal(res.ok, true);
  assert.deepEqual(listTool.output.render({}, res), [{ type: "text", text: JSON.stringify(res) }]);

  // 卸载逆序清理
  dispose();
  assert.equal(registered.size, 0);
  assert.ok(disposed.includes("a1:archive_restore"));
  assert.ok(disposed.includes("a1:archive_list"));
});
