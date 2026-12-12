// Issue #88: synthetic data only; verify the 0.3 cold-write confirmation contract.
import test from "node:test";
import assert from "node:assert/strict";
import { checkSessionLog, SESSION_FORMAT_VERSION } from "@deepseek-ai/dsh-session";
import { ArraySessionData } from "@deepseek-ai/dsh-session-data";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/**
 * A 0.3-shaped host: the official cold-write surface (open → Session.fromData →
 * write → checkpointRowsForHeader) exercised against a gated table write, so the
 * confirmation boundary is observable without a real persistence backend.
 * Integration with the real SessionProjectionCache lives in native fixture tests;
 * this file checks confirmColdCacheWrite's own semantics only.
 */
function fixture() {
  const header = { id: "issue88-synthetic", version: SESSION_FORMAT_VERSION, createdAt: 42, isSeeded: false };
  const log = checkSessionLog(header.id, header, [], 0, "snapshot");
  // getStates() feeds write(); only the row shape matters here.
  const service = { getStates: () => ({ asOfSeq: -1, states: {}, meta: {} }) };
  const data = new ArraySessionData(log, service);
  const records = new Map();
  const pending = [];
  const entered = [];
  let hideRows = false;
  const cache = {
    async write() {
      const index = pending.length;
      const signal = deferred();
      entered[index] = signal;
      const gate = deferred();
      const completion = gate.promise.then(() => {
        records.set(header.id, {
          identity: { formatVersion: header.version, createdAt: header.createdAt, isSeeded: false },
          rows: { issue88: { ver: 1, seq: 0, val: "synthetic" } },
        });
      });
      pending.push({ ...gate, completion });
      signal.resolve();
      await completion;
    },
    checkpointRowsForHeader(h) {
      if (hideRows) return undefined;
      const record = records.get(h.id);
      return record && record.identity.formatVersion === h.version
        && record.identity.createdAt === h.createdAt ? record.rows : undefined;
    },
  };
  const host = {
    sessionProjectionCache: cache,
    sessionData: { open: async () => data },
  };
  const waitForWrite = async (index = 0) => {
    // The write is reached after two awaits (open, flush); yield until it starts.
    while (!entered[index]) await new Promise(resolve => setImmediate(resolve));
    await entered[index].promise;
  };
  return { host, cache, header, pending, records, waitForWrite, setHideRows: value => { hideRows = value; } };
}

test("only after the durable table write completes is the cold cache save confirmed", async () => {
  const { confirmColdCacheWrite } = await import("../src/cache-rebuild.ts");
  const { host, cache, header, pending, waitForWrite } = fixture();
  let completed = false;
  const writing = confirmColdCacheWrite(host, { meta: header, inheritedEventCount: 0, events: [] })
    .then(value => { completed = true; return value; });
  await waitForWrite();
  assert.equal(completed, false, "write is still gated at the durability boundary");
  assert.equal(cache.checkpointRowsForHeader(header), undefined);
  pending[0].resolve();
  await pending[0].completion;
  const snapshot = await writing;
  assert.equal(completed, true);
  assert.deepEqual(cache.checkpointRowsForHeader(header), snapshot.values);
  assert.equal(snapshot.values.issue88.val, "synthetic");
});

test("a swallowed durable write rejection fails confirmation; retry succeeds", async () => {
  const { confirmColdCacheWrite } = await import("../src/cache-rebuild.ts");
  const { host, cache, header, pending, waitForWrite } = fixture();
  const source = { meta: header, inheritedEventCount: 0, events: [] };
  const first = confirmColdCacheWrite(host, source, { attempts: 1 });
  await waitForWrite();
  pending[0].reject(new Error("synthetic backend failure"));
  await assert.rejects(first, /persistence could not be confirmed/);
  assert.equal(cache.checkpointRowsForHeader(header), undefined);
  const retry = confirmColdCacheWrite(host, source);
  await waitForWrite(1);
  pending[1].resolve();
  const snapshot = await retry;
  assert.deepEqual(cache.checkpointRowsForHeader(header), snapshot.values);
});

test("a read-back timeout never falsely reports success or claims cancellation", async () => {
  const { confirmColdCacheWrite } = await import("../src/cache-rebuild.ts");
  const { host, cache, header, pending, waitForWrite, setHideRows } = fixture();
  setHideRows(true); // Simulate a cache read that cannot see the freshly written row.
  const confirming = confirmColdCacheWrite(host, { meta: header, inheritedEventCount: 0, events: [] }, {
    attempts: 1, wait: async () => {},
  });
  await waitForWrite();
  pending[0].resolve();
  await pending[0].completion;
  await assert.rejects(confirming, /persistence could not be confirmed/);
  setHideRows(false);
  assert.equal(cache.checkpointRowsForHeader(header).issue88.val, "synthetic",
    "the native write is durable even when confirmation timed out — the caller must keep the deletion/lifecycle barrier");
});
