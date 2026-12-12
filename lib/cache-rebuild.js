import { isDeepStrictEqual } from "node:util";
function readCacheSnapshot(cache, meta, projections) {
  if (typeof projections?.getProjectionsFromCache === "function") {
    const projected = projections.getProjectionsFromCache(meta);
    if (projected !== void 0) return projected;
  }
  if (typeof cache.cachedSnapshot === "function") {
    return cache.cachedSnapshot(meta);
  }
  if (typeof cache.checkpointRowsForHeader === "function") {
    const rows = cache.checkpointRowsForHeader(meta);
    if (rows !== void 0) {
      let asOfSeq = -1;
      const values = {};
      for (const [key, row] of Object.entries(rows)) {
        if (row && typeof row.seq === "number" && row.seq > asOfSeq) asOfSeq = row.seq;
        values[key] = row?.val;
      }
      return { asOfSeq, values };
    }
  }
  return void 0;
}
function expectedCheckpointRows(data) {
  const getStates = data?.getStates;
  if (typeof getStates !== "function") return void 0;
  let snapshot;
  try {
    snapshot = getStates.call(data);
  } catch {
    return void 0;
  }
  const { states, meta } = snapshot ?? {};
  if (states === void 0 || meta === void 0) return void 0;
  const rows = {};
  for (const [key, stateMeta] of Object.entries(meta)) {
    const ver = stateMeta?.stateVersion;
    if (typeof ver !== "number") continue;
    if (!Object.hasOwn(states, key)) continue;
    rows[key] = { ver, val: states[key] };
  }
  return rows;
}
function storedRowsMatch(cache, meta, expected) {
  if (expected === void 0) return true;
  if (typeof cache.checkpointRowsForHeader !== "function") return true;
  const stored = cache.checkpointRowsForHeader(meta);
  if (stored === void 0) return false;
  for (const [key, row] of Object.entries(expected)) {
    const actual = stored[key];
    if (actual === void 0) return false;
    if (actual.ver !== row.ver) return false;
    if (!isDeepStrictEqual(actual.val, row.val)) return false;
  }
  return true;
}
function assertWritableSessionData(data) {
  if (typeof data?.getStates !== "function") {
    throw new Error("Official session projection cache requires read-only session data with getStates() for cold rebuild.");
  }
}
async function confirmColdCacheWrite(cache, source, {
  attempts = 100,
  wait = () => new Promise((resolve) => setTimeout(resolve, 20)),
  projections
} = {}) {
  if (typeof cache.coldSnapshot === "function") {
    const expected = cache.coldSnapshot(source.meta, source.inheritedEventCount, source.events);
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (isDeepStrictEqual(cache.cachedSnapshot?.(source.meta), expected)) return expected;
      await wait();
    }
    throw new Error("Official cache persistence could not be confirmed; retry is safe only after lifecycle revalidation.");
  }
  if (typeof cache.write !== "function" || source.data === void 0) {
    throw new Error("Official session projection cache does not support cold rebuild.");
  }
  assertWritableSessionData(source.data);
  const meta = source.meta;
  const expectedRows = expectedCheckpointRows(source.data);
  let settled = false;
  let failed = false;
  let failure;
  const writePromise = Promise.resolve(
    cache.write({
      id: meta.id,
      header: source.meta,
      inheritedEventCount: source.inheritedEventCount,
      readonlyView: () => source.data
    })
  ).then(
    () => {
      settled = true;
    },
    (err) => {
      settled = true;
      failed = true;
      failure = err;
    }
  );
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!settled) {
      await Promise.race([writePromise, wait()]);
    }
    if (settled) {
      if (failed) throw failure;
      const persisted = readCacheSnapshot(cache, source.meta, projections);
      if (persisted !== void 0 && storedRowsMatch(cache, source.meta, expectedRows)) {
        return persisted;
      }
      if (attempt + 1 < attempts) await wait();
    }
  }
  throw new Error("Official cache persistence could not be confirmed; retry is safe only after lifecycle revalidation.");
}
export {
  confirmColdCacheWrite
};
