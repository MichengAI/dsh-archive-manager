import { isDeepStrictEqual } from "node:util";

export type CacheSnapshot = { asOfSeq: number; values: object };
/** 官方缓存存储行：`ver` 是写入该行的状态版本，`seq` 是折叠水位，`val` 是投影状态。 */
export type CacheStoredRow = { ver?: number; seq?: number; val?: unknown };
/** `0.3.0+` `cache.write(session)` 的最小消费面：宿主只读这四项。 */
export interface CacheWriteSession<Meta> {
  id: string;
  header: Meta;
  inheritedEventCount: number;
  readonlyView(): unknown;
}
interface ColdCache<Meta, Events> {
  coldSnapshot?(meta: Meta, inheritedEventCount: number, events: Events): CacheSnapshot;
  cachedSnapshot?(meta: Meta): CacheSnapshot | undefined;
  checkpointRowsForHeader?(header: Meta): Record<string, CacheStoredRow> | undefined;
  write?(session: CacheWriteSession<Meta>): Promise<void>;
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

/** 读取官方域内存中的投影快照：0.3.0+ 优先投影门面，0.2.x 回退缓存服务，最后按存储行合成。 */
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
 * 收集本次写入应落地的行：与宿主 `write()` 同一份状态切面（带 `stateVersion` 的键）。
 * 最小测试桩没有 `getStates()` 时返回 `undefined`，调用方退回存在性确认。
 */
function expectedCheckpointRows(data: unknown): Record<string, { ver: number; val: unknown }> | undefined {
  const getStates = (data as { getStates?: unknown } | undefined)?.getStates;
  if (typeof getStates !== "function") return undefined;
  let snapshot: unknown;
  try {
    snapshot = getStates.call(data);
  } catch {
    return undefined;
  }
  const { states, meta } = (snapshot ?? {}) as {
    states?: Record<string, unknown>;
    meta?: Record<string, { stateVersion?: number } | undefined>;
  };
  if (states === undefined || meta === undefined) return undefined;
  const rows: Record<string, { ver: number; val: unknown }> = {};
  for (const [key, stateMeta] of Object.entries(meta)) {
    const ver = stateMeta?.stateVersion;
    if (typeof ver !== "number") continue;
    if (!Object.hasOwn(states, key)) continue;
    rows[key] = { ver, val: states[key] };
  }
  return rows;
}

/**
 * 回读的存储行是否就是本次写入的内容：逐键比对 `ver` 与 `val`。
 * 只有旧记录（缺目标行或行值不同）时返回 false，等价于 0.2.x 分支的严格对账。
 */
function storedRowsMatch<Meta, Events>(
  cache: ColdCache<Meta, Events>,
  meta: Meta,
  expected: Record<string, { ver: number; val: unknown }> | undefined,
): boolean {
  if (expected === undefined) return true;
  if (typeof cache.checkpointRowsForHeader !== "function") return true;
  const stored = cache.checkpointRowsForHeader(meta);
  if (stored === undefined) return false;
  for (const [key, row] of Object.entries(expected)) {
    const actual = stored[key];
    if (actual === undefined) return false;
    if (actual.ver !== row.ver) return false;
    if (!isDeepStrictEqual(actual.val, row.val)) return false;
  }
  return true;
}

/** 0.3.0+ 的写路径要求只读数据视图能自证状态切面，缺 `getStates()` 时说明装配不完整。 */
function assertWritableSessionData(data: unknown): void {
  if (typeof (data as { getStates?: unknown } | undefined)?.getStates !== "function") {
    throw new Error("Official session projection cache requires read-only session data with getStates() for cold rebuild.");
  }
}

/**
 * 0.2.x 的 coldSnapshot 仅安排容错写入，0.3.0+ 的 write(session) 等待域写入链持久化；
 * 两者均需通过对应的域内存读回（cachedSnapshot / getProjectionsFromCache）确认保存，
 * 且确认必须是内容对账而非仅存在性判断，否则残留的旧记录会被误当成本次写入成功。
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
  assertWritableSessionData(source.data);

  const meta = source.meta as Meta & { id: string };
  const expectedRows = expectedCheckpointRows(source.data);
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
      // 期望行取自写入前的只读视图；这期间若恰好有实时写入把 checkpoint 推到更晚水位，
      // 行值不同会被判成「未确认」。方向是安全的（只会假失败，不会假成功），
      // 调用方重查生命周期后重试即可。
      const persisted = readCacheSnapshot(cache, source.meta, projections);
      if (persisted !== undefined && storedRowsMatch(cache, source.meta, expectedRows)) {
        return persisted;
      }
      if (attempt + 1 < attempts) await wait();
    }
  }
  throw new Error("Official cache persistence could not be confirmed; retry is safe only after lifecycle revalidation.");
}
