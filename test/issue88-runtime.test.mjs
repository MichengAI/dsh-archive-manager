import test from 'node:test';
import assert from 'node:assert/strict';
import { ArchiveWorkspaceRegistry } from '../src/workspace.ts';
import { cacheIdentity } from '../src/cache-rebuild-contract.ts';

const header = (id, extra = {}) => ({ id, version: 4, createdAt: 42, isSeeded: false, ...extra });
function fixture() {
  const rows = [header('archived'), header('workspace'), header('stray'), header('child', { origin: 'subagent', parentSession: 'archived' }), header('live')];
  let tail = Promise.resolve();
  const writes = [], reads = [], snapshots = new Map();
  const state = { workspaceIds: ['w'], archivedSessionIds: ['archived', 'child', 'live'] };
  const ctx = { get: name => name === 'sessions' ? { get: id => id === 'live' ? {} : undefined } : cache,
    sessionPersistence: { stat: async id => { const found = rows.find(h => h.id === id); return found ? { header: found } : undefined; }, open: async (id, mode) => { reads.push([id, mode]); return { header: rows.find(h => h.id === id), inheritedEventCount: 0, read: async () => ({ events: [] }), close: async () => reads.push('closed') }; } },
    waterfall: async (_event, _input, next) => next(), logger: { warn() {} } };
  const cache = { cachedSnapshot: meta => snapshots.get(meta.id), coldSnapshot: meta => { writes.push(meta.id); const value = { asOfSeq: -1, values: { title: null } }; snapshots.set(meta.id, value); return value; } };
  const registry = Object.create(ArchiveWorkspaceRegistry.prototype);
  Object.assign(registry, { ctx, requireState: () => state, requireTable: () => ({ get: () => ({ sessionIds: ['workspace'] }) }),
    listStoredHeaders: async () => [...rows], enqueueOperation: operation => { const result = tail.then(operation); tail = result.catch(() => {}); return result; } });
  return { registry, rows, reads, writes, cache, state, ctx };
}

test('Issue88 diagnosis uses only headers/cache and covers workspaces, archives, and ungrouped ordinary sessions', async () => {
  const f = fixture();
  const value = await f.registry.diagnoseSessionCaches();
  assert.deepEqual(value.items.map(v => v.sessionId), ['archived', 'workspace', 'stray']);
  assert.equal(value.count, 3);
  assert.deepEqual(f.reads, []); assert.deepEqual(f.writes, []);
  const result = await f.registry.rebuildSessionCaches({ items: value.items });
  assert.deepEqual(result.rebuiltSessionIds, ['archived', 'workspace', 'stray']);
  assert.equal(f.reads.filter(v => v === 'closed').length, 3);
  assert.deepEqual(f.reads.filter(Array.isArray), [['archived', 'read'], ['workspace', 'read'], ['stray', 'read']]);
  assert.deepEqual(f.state.archivedSessionIds, ['archived', 'child', 'live']);
  assert.equal((await f.registry.diagnoseSessionCaches()).count, 0);
});

test('Issue88 rebuilding queries authoritative targets without full-library listing', async () => {
  const f = fixture();
  const diagnosis = await f.registry.diagnoseSessionCaches();
  let listings = 0, stats = 0;
  const list = f.registry.listStoredHeaders, stat = f.ctx.sessionPersistence.stat;
  f.registry.listStoredHeaders = async () => { listings++; return list(); };
  f.ctx.sessionPersistence.stat = async id => { stats++; return stat(id); };
  const result = await f.registry.rebuildSessionCaches({ items: diagnosis.items });
  assert.deepEqual(result.rebuiltSessionIds, ['archived', 'workspace', 'stray']);
  assert.equal(listings, 0, 'rebuilding must not scan all stored headers');
  assert.equal(stats, 6, 'check each target before and after reading');
});

test('Issue118 a confirmed missing log is skipped and not advertised again, but reappears when restored', async () => {
  const f = fixture();
  const stored = f.rows[0];
  f.registry.headers = new Map(f.rows.map(row => [row.id, row]));
  let probes = 0;
  f.ctx.sessionPersistence.findLog = async id => { probes++; return f.rows.find(row => row.id === id); };
  const diagnosis = await f.registry.diagnoseSessionCaches();
  assert.equal(probes, 0, 'initial diagnosis must not look up every cold log');
  f.rows.shift();
  const result = await f.registry.rebuildSessionCaches({ items: [diagnosis.items[0]] });
  assert.deepEqual(result, { rebuiltSessionIds: [], skippedSessionIds: ['archived'], missingSourceSessionIds: ['archived'], failures: [] });
  assert.deepEqual((await f.registry.diagnoseSessionCaches()).items.map(item => item.sessionId), ['workspace', 'stray']);
  assert.deepEqual(f.reads, []); assert.deepEqual(f.writes, []);
  assert.equal(f.registry.headers.get('archived'), stored, 'do not alter the shared index or archive state');
  f.rows.unshift(stored);
  assert.deepEqual((await f.registry.diagnoseSessionCaches()).items.map(item => item.sessionId), ['archived', 'workspace', 'stray']);
});

test('Issue118 missing log suppression works without populated in-memory headers index', async () => {
  const f = fixture();
  f.registry.headers = undefined;
  f.ctx.sessionPersistence.findLog = async id => f.rows.find(row => row.id === id);
  const diagnosis = await f.registry.diagnoseSessionCaches();
  assert.equal(diagnosis.count, 3);
  const originalStat = f.ctx.sessionPersistence.stat;
  f.ctx.sessionPersistence.stat = async id => id === 'archived' ? undefined : originalStat(id);
  f.ctx.sessionPersistence.findLog = async id => id === 'archived' ? undefined : f.rows.find(row => row.id === id);
  const result = await f.registry.rebuildSessionCaches({ items: [diagnosis.items[0]] });
  assert.deepEqual(result, { rebuiltSessionIds: [], skippedSessionIds: ['archived'], missingSourceSessionIds: ['archived'], failures: [] });
  assert.deepEqual((await f.registry.diagnoseSessionCaches()).items.map(item => item.sessionId), ['workspace', 'stray']);
  f.ctx.sessionPersistence.stat = originalStat;
  f.ctx.sessionPersistence.findLog = async id => f.rows.find(row => row.id === id);
  assert.deepEqual((await f.registry.diagnoseSessionCaches()).items.map(item => item.sessionId), ['archived', 'workspace', 'stray']);
});

test('Issue118 SessionPersistenceNotFoundError during read is suppressed as missing log instead of failure', async () => {
  const f = fixture();
  f.registry.headers = new Map(f.rows.map(row => [row.id, row]));
  f.ctx.sessionPersistence.findLog = async id => id === 'archived' ? undefined : f.rows.find(row => row.id === id);
  const diagnosis = await f.registry.diagnoseSessionCaches();
  assert.equal(diagnosis.count, 3);
  const originalOpen = f.ctx.sessionPersistence.open;
  f.ctx.sessionPersistence.open = async (id, ...args) => {
    if (id === 'archived') {
      const err = new Error(`session "${id}" not found`);
      err.name = 'SessionPersistenceNotFoundError';
      throw err;
    }
    return originalOpen(id, ...args);
  };
  const result = await f.registry.rebuildSessionCaches({ items: [diagnosis.items[0]] });
  assert.deepEqual(result, {
    rebuiltSessionIds: [],
    skippedSessionIds: ['archived'],
    missingSourceSessionIds: ['archived'],
    failures: []
  });
  assert.deepEqual((await f.registry.diagnoseSessionCaches()).items.map(item => item.sessionId), ['workspace', 'stray']);
});

test('Issue118 residual stat header does not break missing log suppression when findLog confirms missing', async () => {
  const f = fixture();
  f.registry.headers = new Map(f.rows.map(row => [row.id, row]));
  const diagnosis = await f.registry.diagnoseSessionCaches();
  f.ctx.sessionPersistence.findLog = async id => id === 'archived' ? undefined : f.rows.find(row => row.id === id);
  f.ctx.sessionPersistence.stat = async () => undefined;
  await f.registry.rebuildSessionCaches({ items: [diagnosis.items[0]] });
  // stat 能读出残余 header，但 findLog 依然确认为缺失
  f.ctx.sessionPersistence.stat = async id => {
    const found = f.rows.find(row => row.id === id);
    return found ? { header: found } : undefined;
  };
  const reDiag = await f.registry.diagnoseSessionCaches();
  assert.deepEqual(reDiag.items.map(item => item.sessionId), ['workspace', 'stray'], 'residual stat header must not cancel suppression if findLog confirms missing');
});

test('Issue118 read error is not masked as missing source when findLog confirms log exists', async () => {
  const f = fixture();
  f.registry.headers = new Map(f.rows.map(row => [row.id, row]));
  const diagnosis = await f.registry.diagnoseSessionCaches();
  f.ctx.sessionPersistence.findLog = async id => ({ sourcePath: `${id}.jsonl` });
  const originalOpen = f.ctx.sessionPersistence.open;
  f.ctx.sessionPersistence.open = async (id, ...args) => {
    if (id === 'archived') {
      const err = new Error(`session "${id}" not found`);
      err.code = 'ENOENT';
      err.name = 'SessionPersistenceNotFoundError';
      throw err;
    }
    return originalOpen(id, ...args);
  };
  const result = await f.registry.rebuildSessionCaches({ items: [diagnosis.items[0]] });
  assert.deepEqual(result.skippedSessionIds, []);
  assert.equal(result.missingSourceSessionIds?.length ?? 0, 0);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].sessionId, 'archived');
  assert.equal(result.failures[0].stage, 'read');
  assert.match(result.failures[0].message, /session "archived" not found/);
});

test('Issue118 an unreadable header is not mistaken for a missing log', async () => {
  const f = fixture();
  f.registry.headers = new Map(f.rows.map(row => [row.id, row]));
  const diagnosis = await f.registry.diagnoseSessionCaches();
  f.ctx.sessionPersistence.stat = async () => undefined;
  f.ctx.sessionPersistence.findLog = async () => ({ sourcePath: 'synthetic.jsonl' });
  const result = await f.registry.rebuildSessionCaches({ items: [diagnosis.items[0]] });
  assert.deepEqual(result.skippedSessionIds, []);
  assert.equal(result.failures[0].sessionId, 'archived');
  assert.match(result.failures[0].message, /header/i);
  assert.deepEqual(f.reads, []); assert.deepEqual(f.writes, []);
  assert.equal((await f.registry.diagnoseSessionCaches()).count, 3);
});

test('Issue118 a previously missing log returns to the list when its lookup starts failing', async () => {
  const f = fixture();
  f.registry.headers = new Map(f.rows.map(row => [row.id, row]));
  const diagnosis = await f.registry.diagnoseSessionCaches();
  f.rows.shift();
  f.ctx.sessionPersistence.findLog = async () => undefined;
  const input = { items: [diagnosis.items[0]] };
  await f.registry.rebuildSessionCaches(input);
  assert.equal((await f.registry.diagnoseSessionCaches()).count, 2);
  f.ctx.sessionPersistence.findLog = async () => { throw Error('log location failed'); };
  assert.equal((await f.registry.diagnoseSessionCaches()).count, 3);
  const result = await f.registry.rebuildSessionCaches(input);
  assert.deepEqual(result.skippedSessionIds, []);
  assert.equal(result.failures[0].message, 'log location failed');
});

test('Issue88 IM channel sessions stay out of diagnosis and rebuild even with a matching identity', async () => {
  const f = fixture();
  // 真实 IM 适配器会话：官方 session_projcache 的 JSON 后端无法承载含冒号的键。
  const imHeader = header('im:qq_abc:dm:1790785563900:1554874335943065600');
  f.rows.push(imHeader);
  const value = await f.registry.diagnoseSessionCaches();
  assert.deepEqual(value.items.map(v => v.sessionId), ['archived', 'workspace', 'stray'], 'IM 渠道会话不得进入候选');
  const result = await f.registry.rebuildSessionCaches({ items: [{ sessionId: imHeader.id, identity: cacheIdentity(imHeader) }] });
  assert.deepEqual(result.rebuiltSessionIds, []);
  assert.deepEqual(result.skippedSessionIds, [imHeader.id]);
  assert.equal(f.reads.some(v => Array.isArray(v) && v[0] === imHeader.id), false, 'IM 渠道会话不得被读取');
  assert.equal(f.writes.includes(imHeader.id), false, 'IM 渠道会话不得写入官方缓存');
});

test('Issue88 partial cache without compatible title is a repair candidate', async () => {
  const f = fixture();
  f.cache.cachedSnapshot = () => ({ asOfSeq: -1, values: { unrelated: true } });
  assert.equal((await f.registry.diagnoseSessionCaches()).count, 3);
});

test('Issue88 stale diagnostic token cannot rebuild deleted/recreated ID', async () => {
  const f = fixture(); const value = await f.registry.diagnoseSessionCaches();
  f.rows[0] = header('archived', { createdAt: 99 });
  const result = await f.registry.rebuildSessionCaches({ items: [value.items[0]] });
  assert.deepEqual(result.skippedSessionIds, ['archived']); assert.deepEqual(f.reads, []);
});

test('Issue88 activity appearing during read skips cold write and closes handle', async () => {
  const f = fixture(); const value = await f.registry.diagnoseSessionCaches();
  const open = f.ctx.sessionPersistence.open;
  f.ctx.sessionPersistence.open = async (...args) => { const handle = await open(...args); handle.read = async () => { f.ctx.waterfall = async () => [{ kind: 'running' }]; return { events: [] }; }; return handle; };
  const result = await f.registry.rebuildSessionCaches({ items: [value.items[0]] });
  assert.deepEqual(result.skippedSessionIds, ['archived']); assert.deepEqual(f.writes, []); assert.ok(f.reads.includes('closed'));
});

for (const change of ['deleted', 'recreated', 'source-mismatch', 'stat-failure']) {
  test(`Issue88 target ${change} during read cannot write from a stale index`, async () => {
    const f = fixture(); const value = await f.registry.diagnoseSessionCaches();
    const oldHeader = { ...f.rows[0] };
    f.registry.headers = new Map([['archived', oldHeader]]);
    const open = f.ctx.sessionPersistence.open;
    f.ctx.sessionPersistence.open = async (...args) => {
      const handle = await open(...args);
      if (change === 'source-mismatch') handle.header = header('archived', { createdAt: 99 });
      handle.read = async () => {
        if (change === 'deleted') f.rows.splice(0, 1);
        if (change === 'recreated') f.rows[0] = header('archived', { createdAt: 99 });
        if (change === 'stat-failure') f.ctx.sessionPersistence.stat = async () => { throw new Error('target stat failed'); };
        return { events: [] };
      };
      return handle;
    };
    const result = await f.registry.rebuildSessionCaches({ items: [value.items[0]] });
    if (change === 'stat-failure') assert.match(result.failures[0].message, /target stat failed/);
    else assert.deepEqual(result.skippedSessionIds, ['archived']);
    assert.deepEqual(f.writes, []); assert.ok(f.reads.includes('closed'));
  });
}

for (const stage of ['lookup', 'read', 'save']) {
  test(`Issue118 ${stage} failure preserves its stage and raw error`, async () => {
    const f = fixture();
    const { items } = await f.registry.diagnoseSessionCaches();
    const message = 'raw ' + stage + ' error';
    const fail = () => { throw Error(message); };
    if (stage === 'lookup') f.ctx.sessionPersistence.stat = fail;
    if (stage === 'read') {
      const open = f.ctx.sessionPersistence.open;
      f.ctx.sessionPersistence.open = async (...args) => ({ ...await open(...args), read: fail });
    }
    if (stage === 'save') f.cache.coldSnapshot = fail;
    const result = await f.registry.rebuildSessionCaches({ items: items.slice(0, 1) });
    assert.deepEqual(result, { rebuiltSessionIds: [], skippedSessionIds: [], failures: [{ sessionId: 'archived', stage, message }] });
    if (stage === 'read') assert.ok(f.reads.includes('closed'));
  });
}

test('Issue118 stat failure during recheck after reading source is reported as lookup stage', async () => {
  const f = fixture();
  const { items } = await f.registry.diagnoseSessionCaches();
  let calls = 0;
  const originalStat = f.ctx.sessionPersistence.stat;
  f.ctx.sessionPersistence.stat = async (id) => {
    calls++;
    if (calls > 1) throw new Error('recheck lookup failed');
    return originalStat(id);
  };
  const result = await f.registry.rebuildSessionCaches({ items: items.slice(0, 1) });
  assert.deepEqual(result, { rebuiltSessionIds: [], skippedSessionIds: [], failures: [{ sessionId: 'archived', stage: 'lookup', message: 'recheck lookup failed' }] });
  assert.ok(f.reads.includes('closed'));
});

test('Issue88 malformed and oversized batches are rejected before reading', async () => {
  const f = fixture();
  for (const input of [{}, { items: 'x' }, { items: Array(21).fill({ sessionId: 'x', identity: 'x' }) }, { items: [{ sessionId: '', identity: 'x' }] }]) {
    await assert.rejects(f.registry.rebuildSessionCaches(input), /invalid cache rebuild/);
  }
  assert.deepEqual(f.reads, []);
});

test('Issue88 0.3.0+ sessionProjections/sessionData/cache.write 路径与 rewind 资格校验', async () => {
  const rows = [
    header('rewind-1', { origin: 'rewind' }),
    header('side-1', { origin: 'side' }),
    header('sub-1', { origin: 'subagent', parentSession: 'rewind-1' }),
  ];
  let tail = Promise.resolve();
  const opened = [];
  const written = [];
  const cacheRows = new Map();
  const cacheSnapshots = new Map();
  const state = { workspaceIds: ['w'], archivedSessionIds: ['rewind-1', 'side-1', 'sub-1'] };
  const projections = {
    getProjectionsFromCache: meta => cacheSnapshots.get(meta.id),
  };
  const cache = {
    checkpointRowsForHeader: meta => cacheRows.get(meta.id),
    async write(sessionLike) {
      written.push(sessionLike.id);
      const data = sessionLike.readonlyView();
      assert.equal(typeof data.readEvents, 'function');
      cacheRows.set(sessionLike.id, { title: { ver: 1, seq: -1, val: 'Rewind title' } });
      cacheSnapshots.set(sessionLike.id, { asOfSeq: -1, values: { title: 'Rewind title' } });
    },
  };
  const sessionData = {
    async open(id, opts) {
      opened.push([id, opts.mode]);
      const found = rows.find(h => h.id === id);
      return {
        header: found,
        inheritedEventCount: 0,
        async readEvents() { return []; },
        // 宿主 cache.write 无条件读取状态切面；0.3.0+ 装配必须有 getStates()。
        getStates() { return { asOfSeq: -1, states: { title: 'Rewind title' }, meta: { title: { seq: -1, stateVersion: 1, registered: true, error: false } } }; },
      };
    },
  };
  const services = {
    sessions: { get: () => undefined },
    sessionProjectionCache: cache,
    sessionProjections: projections,
    sessionData,
  };
  const ctx = {
    get: name => services[name],
    sessionPersistence: {
      stat: async id => { const found = rows.find(h => h.id === id); return found ? { header: found } : undefined; },
    },
    waterfall: async (_event, _input, next) => next(),
    logger: { warn() {} },
  };
  const registry = Object.create(ArchiveWorkspaceRegistry.prototype);
  Object.assign(registry, {
    ctx,
    requireState: () => state,
    requireTable: () => ({ get: () => ({ sessionIds: [] }) }),
    listStoredHeaders: async () => [...rows],
    enqueueOperation: operation => { const result = tail.then(operation); tail = result.catch(() => {}); return result; },
  });

  const diagnosis = await registry.diagnoseSessionCaches();
  assert.deepEqual(diagnosis.items.map(v => v.sessionId), ['rewind-1']);
  assert.deepEqual(opened, []);
  const result = await registry.rebuildSessionCaches({ items: diagnosis.items });
  assert.deepEqual(result, { rebuiltSessionIds: ['rewind-1'], skippedSessionIds: [], failures: [] });
  assert.deepEqual(opened, [['rewind-1', 'read']]);
  assert.deepEqual(written, ['rewind-1']);
  assert.equal((await registry.diagnoseSessionCaches()).count, 0);
});
