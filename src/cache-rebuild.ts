import { isDeepStrictEqual } from "node:util";

export type CacheSnapshot = { asOfSeq: number; values: object };
interface ColdCache<Meta, Events> {
  coldSnapshot?(meta: Meta, inheritedEventCount: number, events: Events): CacheSnapshot;
  cachedSnapshot?(meta: Meta): CacheSnapshot | undefined;
  checkpointRowsForHeader?(header: Meta): Record<string, { ver?: number; seq?: number; val?: unknown }> | undefined;
  write?(session: { id: string; header: Meta; inheritedEventCount: number; readonlyView(): unknown }): Promise<void>;
}
interface CacheProjections<Meta> {
  getProjectionsFromCache?(meta: Meta): CacheSnapshot | undefined;
}
export type ColdCacheSource<Meta, Events> = {
  meta: Meta;
  inheritedEventCount: number;
  events?: Events;
  data?: unknown;
};

function readCacheSnapshot<Meta, Events>(
  cache: ColdCache<Meta, Events>,
  meta: Meta,
  projections?: CacheProjections<Meta>,
): CacheSnapshot | undefined {
  if (typeof projections?.getProjectionsFromCache === "function") {
    const projected = projections.getProjectionsFromCache(meta);
    if (projected !== undefined) return projected;
  }
  if (typeof cache.cachedSnapshot === "function") {
    return cache.cachedSnapshot(meta);
  }
  if (typeof cache.checkpointRowsForHeader === "function") {
    const rows = cache.checkpointRowsForHeader(meta);
    if (rows !== undefined) {
      let asOfSeq = -1;
      const values: Record<string, unknown> = {};
      for (const [key, row] of Object.entries(rows)) {
        if (row && typeof row.seq === "number" && row.seq > asOfSeq) asOfSeq = row.seq;
        values[key] = row?.val;
      }
      return { asOfSeq, values };
    }
  }
  return undefined;
}

/**
 * 0.2.x 的 coldSnapshot 仅安排容错写入，0.3.0+ 的 write(session) 等待域写入链持久化；
 * 两者均需通过对应的域内存读回（cachedSnapshot / getProjectionsFromCache）确认保存。
 * 超时表示未确认，既不是成功也不是取消；调用方还须单独串行化生命周期变更，尤其是删除操作。
 */
export async function confirmColdCacheWrite<Meta, Events>(
  cache: ColdCache<Meta, Events>,
  source: ColdCacheSource<Meta, Events>,
  {
    attempts = 100,
    wait = () => new Promise<void>(resolve => setTimeout(resolve, 20)),
    projections,
  }: {
    attempts?: number;
    wait?: () => Promise<void>;
    projections?: CacheProjections<Meta>;
  } = {},
): Promise<CacheSnapshot> {
  if (typeof cache.coldSnapshot === "function") {
    const expected = cache.coldSnapshot(source.meta, source.inheritedEventCount, source.events as Events);
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (isDeepStrictEqual(cache.cachedSnapshot?.(source.meta), expected)) return expected;
      await wait();
    }
    throw new Error("Official cache persistence could not be confirmed; retry is safe only after lifecycle revalidation.");
  }

  if (typeof cache.write !== "function" || source.data === undefined) {
    throw new Error("Official session projection cache does not support cold rebuild.");
  }

  const meta = source.meta as Meta & { id: string };
  let settled = false;
  let failed = false;
  let failure: unknown;
  const writePromise = Promise.resolve(
    cache.write({
      id: meta.id,
      header: source.meta,
      inheritedEventCount: source.inheritedEventCount,
      readonlyView: () => source.data,
    }),
  ).then(
    () => {
      settled = true;
    },
    (err) => {
      settled = true;
      failed = true;
      failure = err;
    },
  );

  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!settled) {
      await Promise.race([writePromise, wait()]);
    }
    if (settled) {
      if (failed) throw failure;
      const persisted = readCacheSnapshot(cache, source.meta, projections);
      if (persisted !== undefined) return persisted;
      if (attempt + 1 < attempts) await wait();
    }
  }
  throw new Error("Official cache persistence could not be confirmed; retry is safe only after lifecycle revalidation.");
}
