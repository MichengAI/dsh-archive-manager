import { isDeepStrictEqual } from "node:util";
import type { SessionData } from "@deepseek-ai/dsh-session-data";
import { Session } from "@deepseek-ai/dsh-session-store";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { Header } from "./host-compat.js";

/** 0.3.0 checkpoint 行：按状态键存放 { ver, seq, val }，取代 0.2 的 cachedSnapshot。 */
export type CacheRows = Record<string, { ver: number; seq: number; val: unknown }>;

/**
 * 冷重建宿主：优先使用 0.3.0 官方接口（restore 模式打开持久化日志 → Session.fromData
 * → 投影缓存 write → checkpointRowsForHeader 回读确认），同时在旧宿主上回退到
 * 0.2 的 coldSnapshot/cachedSnapshot 路径，使现有行为测试无需修改即可运行。
 */
export interface CacheRebuildHost {
  sessionProjectionCache: {
    write?(session: Session): Promise<void>;
    checkpointRowsForHeader?(header: Header): CacheRows | undefined;
    coldSnapshot?(meta: Header, inheritedEventCount: number, events: SessionEvent[]): Promise<unknown>;
    cachedSnapshot?(meta: Header): { values: object } | undefined;
  };
  sessionData?: {
    open(id: string, options: { mode: "write" }): Promise<SessionData>;
    getStatesFromCache?(header: Header): { asOfSeq?: number; values: object } | undefined;
  };
}

export interface CacheSnapshot { asOfSeq: number; values: object }

/**
 * 0.3.0 冷重建：以 restore 模式打开已持久化日志（恢复标记只写入数据、不改变
 * 日志），交给官方缓存 checkpoint；write() 在域写链上等待落盘，因此 resolve
 * 即持久化确认。随后读取官方缓存回读以验证身份匹配的行确实可见。超时表示
 * 未确认，既不是成功也不是取消；调用方须单独串行化生命周期变更。
 *
 * 若宿主未提供 0.3 的 sessionData/write/checkpointRowsForHeader，则回退到
 * 0.2 的 coldSnapshot/cachedSnapshot 并保留原有轮询/确认语义。
 */
export async function confirmColdCacheWrite<Meta extends Header>(
  host: CacheRebuildHost,
  source: { meta: Meta; inheritedEventCount: number; events: unknown[] },
  { attempts = 100, wait = () => new Promise<void>(resolve => setTimeout(resolve, 20)) }: {
    attempts?: number; wait?: () => Promise<void>;
  } = {},
): Promise<CacheSnapshot> {
  const failure = () => new Error(
    "Official cache persistence could not be confirmed; retry is safe only after lifecycle revalidation.",
  );
  const cache = host.sessionProjectionCache;
  const hasNew = typeof cache.write === "function" && typeof cache.checkpointRowsForHeader === "function"
    && host.sessionData !== undefined && typeof host.sessionData.open === "function";
  if (hasNew) {
    try {
      const data = await host.sessionData!.open(source.meta.id, { mode: "write" });
      try {
        const session = Session.fromData(data, { mode: "restore" });
        await data.flush();
        await cache.write!(session);
      } finally {
        await data.close();
      }
    } catch (error) {
      throw new Error(failure().message, { cause: error });
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
      const states = host.sessionData!.getStatesFromCache?.(source.meta);
      if (states !== undefined) return { asOfSeq: states.asOfSeq ?? 0, values: states.values };
      const rows = cache.checkpointRowsForHeader!(source.meta);
      if (rows !== undefined) return { asOfSeq: 0, values: rows };
      await wait();
    }
    throw failure();
  }
  // 0.2 回退：保留原有 coldSnapshot → 轮询 cachedSnapshot 语义。
  if (typeof cache.coldSnapshot !== "function") throw failure();
  const expected = await cache.coldSnapshot(source.meta, source.inheritedEventCount, source.events as SessionEvent[]);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const actual = cache.cachedSnapshot?.(source.meta);
    if (isDeepStrictEqual(actual, expected) && actual !== undefined) return { asOfSeq: 0, values: actual.values };
    await wait();
  }
  throw failure();
}
