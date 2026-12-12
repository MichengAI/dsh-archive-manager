// Issue #88: synthetic data only; exercise the real host cache, not user logs.
import test from "node:test";
import assert from "node:assert/strict";
import { Context, Service } from "@deepseek-ai/cordis";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { SessionProjectionCache } from "@deepseek-ai/dsh-session-projection-cache";
import * as sessionPkg from "@deepseek-ai/dsh-session";

const { SESSION_FORMAT_VERSION } = sessionPkg;
const hasProjectionV2 = typeof SessionProjectionCache.prototype.coldSnapshot !== "function";
const sessionDataPkg = hasProjectionV2 ? await import("@deepseek-ai/dsh-session-data") : null;
const persistedDataPkg = hasProjectionV2 ? await import("@deepseek-ai/dsh-session-data-persisted") : null;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function fixture() {
  const ctx = new Context();
  const records = new Map();
  const pending = [];
  const table = {
    get: id => records.get(id),
    put(id, record) {
      const gate = deferred();
      const completion = gate.promise.then(() => { records.set(id, record); });
      pending.push({ ...gate, completion });
      return completion;
    },
    async delete(id) { return records.delete(id); },
  };
  ctx.provide("storageDomain", { open: async () => ({ table: () => table, close: async () => {} }) });
  ctx.provide("sessions", { get: () => undefined });
  const sessionData = persistedDataPkg ? new persistedDataPkg.PersistedSessionDataService(ctx) : undefined;
  const projections = new SessionProjectionRegistry(ctx);
  const schema = { parse: data => data, safeParse: data => ({ success: true, data }) };
  projections.register({
    key: "issue88", stateSchema: schema, stateVersion: 1,
    init: () => "synthetic", apply: state => state,
    wire: { viewSchema: schema, view: state => state },
  });
  const cache = new SessionProjectionCache(ctx, { writeEveryEvents: 200, writeIntervalMs: 5000 });
  await cache[Service.init]();
  const header = { id: "issue88-synthetic", version: SESSION_FORMAT_VERSION, createdAt: 42, isSeeded: false };
  const source = sessionDataPkg && sessionData
    ? {
        meta: header,
        inheritedEventCount: 0,
        data: new sessionDataPkg.ArraySessionData(sessionPkg.checkSessionLog(header.id, header, [], 0, "snapshot"), sessionData),
      }
    : { meta: header, inheritedEventCount: 0, events: [] };
  const readSnapshot = () => typeof cache.cachedSnapshot === "function"
    ? cache.cachedSnapshot(header)
    : projections.getProjectionsFromCache(header);
  return { cache, projections, header, source, records, pending, readSnapshot };
}

test("只有官方 durable 读回可见后才确认冷缓存保存成功", async () => {
  const { confirmColdCacheWrite } = await import("../src/cache-rebuild.ts");
  const { cache, projections, source, pending, readSnapshot } = await fixture();
  const polled = deferred();
  const resume = deferred();
  let completed = false;
  const writing = confirmColdCacheWrite(cache, source, {
    wait: async () => { polled.resolve(); await resume.promise; },
    projections,
  }).then(value => { completed = true; return value; });
  await polled.promise;
  assert.equal(completed, false, "投影已经折叠，但后端保存尚未完成");
  assert.equal(readSnapshot(), undefined);
  pending[0].resolve();
  await pending[0].completion;
  resume.resolve();
  const snapshot = await writing;
  assert.equal(completed, true);
  assert.deepEqual(readSnapshot(), snapshot);
});

test("官方拒绝或吞掉写入失败时确认路径仍失败，重试后才可成功", async () => {
  const { confirmColdCacheWrite } = await import("../src/cache-rebuild.ts");
  const { cache, projections, source, pending, readSnapshot } = await fixture();
  await assert.rejects(confirmColdCacheWrite(cache, source, {
    attempts: 1,
    wait: async () => {
      pending[0].reject(new Error("synthetic backend failure"));
      await assert.rejects(pending[0].completion);
    },
    projections,
  }), hasProjectionV2 ? /synthetic backend failure|persistence could not be confirmed/ : /persistence could not be confirmed/);
  assert.equal(readSnapshot(), undefined);
  const snapshot = await confirmColdCacheWrite(cache, source, {
    wait: async () => { pending[1].resolve(); await pending[1].completion; },
    projections,
  });
  assert.deepEqual(readSnapshot(), snapshot);

  // 显式保留对 0.2.x coldSnapshot/cachedSnapshot 回退路径的契约验证，防止老宿主回归。
  const legacyPending = [];
  const legacyRecords = new Map();
  const legacyCache = {
    cachedSnapshot: meta => legacyRecords.get(meta.id),
    coldSnapshot(meta) {
      const gate = deferred();
      const value = { asOfSeq: -1, values: { issue88: "synthetic" } };
      const completion = gate.promise.then(() => { legacyRecords.set(meta.id, value); });
      completion.catch(() => {});
      legacyPending.push({ ...gate, completion });
      return value;
    },
  };
  await assert.rejects(confirmColdCacheWrite(legacyCache, { meta: source.meta, inheritedEventCount: 0, events: [] }, {
    attempts: 1,
    wait: async () => {
      legacyPending[0].reject(new Error("legacy swallowed failure"));
      await assert.rejects(legacyPending[0].completion);
    },
  }), /persistence could not be confirmed/);
  assert.equal(legacyCache.cachedSnapshot(source.meta), undefined);
  const legacySnapshot = await confirmColdCacheWrite(legacyCache, { meta: source.meta, inheritedEventCount: 0, events: [] }, {
    wait: async () => { legacyPending[1].resolve(); await legacyPending[1].completion; },
  });
  assert.deepEqual(legacyCache.cachedSnapshot(source.meta), legacySnapshot);
});

test("超时不伪报保存成功，也不能声称取消尚在途的原生写入", async () => {
  const { confirmColdCacheWrite } = await import("../src/cache-rebuild.ts");
  const { cache, projections, source, pending, readSnapshot } = await fixture();
  await assert.rejects(confirmColdCacheWrite(cache, source, {
    attempts: 1, wait: async () => {}, projections,
  }), /persistence could not be confirmed/);
  assert.equal(readSnapshot(), undefined);
  pending[0].resolve();
  await pending[0].completion;
  assert.equal(readSnapshot().values.issue88, "synthetic", "超时之后原生写入仍可落盘，调用方必须持有删除/生命周期屏障");
});
