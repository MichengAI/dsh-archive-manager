import { isDeepStrictEqual } from "node:util";
import { Session } from "@deepseek-ai/dsh-session-store";
async function confirmColdCacheWrite(host, source, { attempts = 100, wait = () => new Promise((resolve) => setTimeout(resolve, 20)) } = {}) {
  const failure = () => new Error(
    "Official cache persistence could not be confirmed; retry is safe only after lifecycle revalidation."
  );
  const cache = host.sessionProjectionCache;
  const hasNew = typeof cache.write === "function" && typeof cache.checkpointRowsForHeader === "function" && host.sessionData !== void 0 && typeof host.sessionData.open === "function";
  if (hasNew) {
    try {
      const data = await host.sessionData.open(source.meta.id, { mode: "write" });
      try {
        const session = Session.fromData(data, { mode: "restore" });
        await data.flush();
        await cache.write(session);
      } finally {
        await data.close();
      }
    } catch (error) {
      throw new Error(failure().message, { cause: error });
    }
    for (let attempt = 0; attempt < attempts; attempt++) {
      const states = host.sessionData.getStatesFromCache?.(source.meta);
      if (states !== void 0) return { asOfSeq: states.asOfSeq ?? 0, values: states.values };
      const rows = cache.checkpointRowsForHeader(source.meta);
      if (rows !== void 0) return { asOfSeq: 0, values: rows };
      await wait();
    }
    throw failure();
  }
  if (typeof cache.coldSnapshot !== "function") throw failure();
  const expected = await cache.coldSnapshot(source.meta, source.inheritedEventCount, source.events);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const actual = cache.cachedSnapshot?.(source.meta);
    if (isDeepStrictEqual(actual, expected) && actual !== void 0) return { asOfSeq: 0, values: actual.values };
    await wait();
  }
  throw failure();
}
export {
  confirmColdCacheWrite
};
