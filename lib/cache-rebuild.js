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
  const meta = source.meta;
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
      if (persisted !== void 0) return persisted;
      if (attempt + 1 < attempts) await wait();
    }
  }
  throw new Error("Official cache persistence could not be confirmed; retry is safe only after lifecycle revalidation.");
}
export {
  confirmColdCacheWrite
};
