import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import React from 'react'
import { Context, resolveConfig } from '@deepseek-ai/cordis'
import {
  ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
  DEFAULT_ENTRY_LOCATION,
  DEFAULT_FAVORITE_STAR_MODE,
  ENTRY_LOCATIONS,
  normalizeArchiveManagerSettings,
  normalizeEntryLocation,
} from '../src/plugin-settings.ts'
import {
  apply as applyPlugin,
  Config as HostConfig,
  OPEN_IN_EXPLORER_ENDPOINT,
} from '../src/index.ts'

test('入口位置配置：原生 Config schema、默认策略与路由精简', async () => {
  assert.equal(ARCHIVE_MANAGER_SETTINGS_NAMESPACE, 'ui-workspace-archive-manager')
  assert.equal(DEFAULT_ENTRY_LOCATION, 'settings')
  assert.equal(DEFAULT_FAVORITE_STAR_MODE, 'all')
  assert.deepEqual(ENTRY_LOCATIONS, ['both', 'sidebar', 'settings'])

  // 1. 纯归一化函数校验
  assert.equal(normalizeEntryLocation('both'), 'both')
  assert.equal(normalizeEntryLocation('sidebar'), 'sidebar')
  assert.equal(normalizeEntryLocation('settings'), 'settings')
  assert.equal(normalizeEntryLocation('none'), 'settings')
  assert.equal(normalizeEntryLocation(undefined), 'settings')
  assert.deepEqual(
    normalizeArchiveManagerSettings({ entryLocation: 'sidebar', sidebarFavoriteStar: 'favorites' }),
    { entryLocation: 'sidebar', sidebarFavoriteStar: 'favorites', archiveToolsEnabled: true },
  )

  // 2. 宿主 Config schema 校验（volatile + 默认值 + 非法枚举拒绝）
  assert.ok(HostConfig, 'src/index.ts 必须导出运行时 Config schema')
  assert.equal(HostConfig.dict.entryLocation.meta.volatile, true, 'entryLocation 必须声明为 volatile')
  assert.equal(HostConfig.dict.sidebarFavoriteStar.meta.volatile, true, 'sidebarFavoriteStar 必须声明为 volatile')

  const defaults = resolveConfig({ Config: HostConfig }, {})
  assert.equal(defaults.entryLocation.get(), 'settings', '默认 entryLocation 为 settings')
  assert.equal(defaults.sidebarFavoriteStar.get(), 'all', '默认 sidebarFavoriteStar 为 all')

  for (const loc of ['both', 'sidebar', 'settings']) {
    const resolved = resolveConfig({ Config: HostConfig }, { entryLocation: loc })
    assert.equal(resolved.entryLocation.get(), loc)
  }
  assert.throws(
    () => resolveConfig({ Config: HostConfig }, { entryLocation: 'none' }),
    '非法 entryLocation 必须被宿主 schema 拒绝',
  )

  // 3. 宿主 apply：不再注册旧设置 HTTP 路由，仅保留 open-in-explorer，并注册 settings auto:false
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-archive-native-settings-'))
  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = temporary
  try {
    const exactRoutes = new Map()
    const configureCalls = []
    const ctx = new Context()
    ctx.provide('webServer', {
      register(val) {
        if (val.kind === 'exact') exactRoutes.set(val.path, val)
        return () => { exactRoutes.delete(val.path) }
      },
    })
    ctx.provide('workspaceRegistry', { list: () => [] })
    ctx.provide('sessionProjectionCache', {
      requireTable: () => ({
        get: () => undefined,
        put: async () => {},
        delete: async () => {},
        entries: () => [].entries(),
      }),
    })
    ctx.provide('sessionPersistence', {})
    ctx.provide('typert', { register() { return () => {} } })
    ctx.provide('settings', {
      configure(policy, owner) {
        configureCalls.push({ policy, owner })
        return () => {}
      },
    })

    const fiber = ctx.plugin({ Config: HostConfig, apply: applyPlugin })
    await fiber
    assert.equal(exactRoutes.has('/api/michengai/dsh-archive-manager/sidebar-entry'), false, '不再注册旧 sidebar-entry HTTP 路由')
    assert.equal(exactRoutes.has('/api/michengai/dsh-archive-manager/sidebar-favorite-star'), false, '不再注册旧 sidebar-favorite-star HTTP 路由')
    assert.equal(exactRoutes.has(OPEN_IN_EXPLORER_ENDPOINT), true, '继续保留 open-in-explorer HTTP 路由')
    assert.equal(configureCalls.length, 1, '必须向 settings 服务声明页面策略')
    assert.deepEqual(configureCalls[0].policy, { auto: false }, '必须设置 auto: false 关闭重复自动生成页面')
    assert.equal(configureCalls[0].owner, fiber.ctx.fiber, '策略归属插件自身 fiber')
    await fiber.dispose()
  } finally {
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    await rm(temporary, { recursive: true, force: true }).catch(() => {})
  }
})

function createMockConfigForm(initial = { entryLocation: 'settings', sidebarFavoriteStar: 'all', archiveToolsEnabled: true }, options = {}) {
  let snapshot = {
    status: options.status ?? 'ready',
    value: options.status === 'unavailable' || options.status === 'loading' ? undefined : { ...initial },
    base: undefined,
    user: {},
    revision: 0,
    writable: options.writable ?? true,
  }
  const listeners = new Set()
  const setCalls = []
  const emit = () => {
    for (const fn of [...listeners]) fn()
  }
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    async set(field, value) {
      setCalls.push({ field, value })
      if (typeof options.onSet === 'function') {
        const res = await options.onSet(field, value, snapshot)
        if (res === false) return false
      }
      snapshot = {
        ...snapshot,
        status: 'ready',
        value: { ...(snapshot.value ?? { entryLocation: 'settings', sidebarFavoriteStar: 'all', archiveToolsEnabled: true }), [field]: value },
        revision: (snapshot.revision ?? 0) + 1,
      }
      emit()
      return true
    },
    async unset(field) {
      const defaults = { entryLocation: 'settings', sidebarFavoriteStar: 'all', archiveToolsEnabled: true }
      return form.set(field, defaults[field])
    },
    async mutate(ops) {
      for (const op of ops) {
        if (op.op === 'set' && op.path.length === 1) {
          const ok = await form.set(op.path[0], op.value)
          if (!ok) return false
        }
      }
      return true
    },
    pushHostUpdate(next) {
      snapshot = { ...snapshot, ...next }
      emit()
    },
    setCalls,
  }
  const forms = {
    get(ns) {
      if (ns !== 'ui-workspace-archive-manager') throw new Error(`unexpected namespace: ${ns}`)
      return form
    },
  }
  return { form, forms }
}

test('客户端侧边栏入口与 bundle.config 原生 ConfigForm 生命周期', async () => {
  let definition
  new Function('window', await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'))({
    __ModuleLoader__: { load(value) { definition = value } },
  })
  const client = definition.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
    if (id.startsWith('react-dom')) return { createPortal: (node) => node }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Button: (props) => React.createElement('button', props, props.children),
        Input: (props) => React.createElement('input', props),
        Modal: () => null,
        SegmentedTabs: () => null,
        Switch: (props) => React.createElement('input', { type: 'checkbox', checked: props.checked, onChange: (e) => props.onChange(e.target.checked) }),
        IconArchiveOutlineMedium: () => null,
      }
    }
    return new Proxy({}, { get: () => function Dummy() { return null } })
  })

  const { setupSidebarEntry } = client.__test
  assert.equal(typeof setupSidebarEntry, 'function', 'client 导出 setupSidebarEntry')

  const slotRegistrations = new Map()
  const slotInjections = new Map()
  let selectedPanel = 'archived-sessions'

  let sidebarPanellistDisposer = () => {}
  let mainDisposer = () => {}
  const { form, forms } = createMockConfigForm({ entryLocation: 'settings', sidebarFavoriteStar: 'all' })
  const mockCtx = {
    locale: {
      bind: () => (key) => key,
    },
    get(name) {
      if (name === 'configForms') return forms
      return undefined
    },
    slots: {
      inject(name, fn) {
        slotInjections.set(name, () => {
          const res = fn()
          if (name === 'sidebar.panellist') sidebarPanellistDisposer = typeof res === 'function' ? res : () => {}
          if (name === 'main') mainDisposer = typeof res === 'function' ? res : () => {}
          return res
        })
      },
      register(meta, component) {
        slotRegistrations.set(meta.name, { meta, component })
        return () => {
          slotRegistrations.delete(meta.name)
        }
      },
    },
    inject(deps, fn) {
      if (deps.includes('layout')) {
        fn({
          layout: {
            panelInfo: { getSnapshot: () => ({ activePanelId: selectedPanel }) },
            selectPanel: (id) => { selectedPanel = id },
          },
        })
      }
      if (deps.includes('configForms')) {
        return fn({ configForms: forms })
      }
    },
  }

  const controller = setupSidebarEntry(mockCtx, {
    renderPanel: () => 'panel-element',
    injectProps: () => ({
      archiveSessions: () => {},
      unarchiveSession: () => {},
      deleteSession: () => {},
    }),
    ns: 'dsh-archive-manager',
  })

  assert.equal(controller.isEnabled(), false)
  assert.equal(controller.isSupported(), false)

  assert.ok(slotInjections.has('sidebar.panellist'), '必须监听 sidebar.panellist 槽位')
  assert.ok(slotInjections.has('main'), '必须监听 main 槽位')
  slotInjections.get('sidebar.panellist')()
  slotInjections.get('main')()
  assert.equal(controller.isSupported(), true, '支持侧边栏')
  assert.equal(slotRegistrations.has('sidebar.panellist'), false, '默认关闭时不注册侧栏图标')
  assert.equal(slotRegistrations.has('main'), false, '默认关闭时不注册主工作区面板')

  assert.ok(slotInjections.has('plugins.bundle.config'), '必须监听 plugins.bundle.config 槽位')
  slotInjections.get('plugins.bundle.config')()
  assert.ok(slotRegistrations.has('plugins.bundle.config'), '注册 plugins.bundle.config 槽位')
  assert.equal(slotRegistrations.get('plugins.bundle.config').meta.key, '@michengai/dsh-archive-manager')

  // 1. 开启侧边栏入口 -> 写入原生 ConfigForm
  await controller.setEnabled(true)
  assert.equal(controller.isEnabled(), true)
  assert.equal(controller.getLocation(), 'both')
  assert.equal(controller.isSettingsSectionEnabled(), true)
  assert.deepEqual(form.setCalls.at(-1), { field: 'entryLocation', value: 'both' })
  assert.equal(form.getSnapshot().value.entryLocation, 'both')
  assert.ok(slotRegistrations.has('main'), '开启后注册 main 槽位')
  assert.equal(slotRegistrations.get('main').meta.key, 'archived-sessions')

  const mainMeta = slotRegistrations.get('main').meta
  assert.equal(typeof mainMeta.inject, 'function', 'main 必须包含 inject 函数')
  const injected = mainMeta.inject()
  assert.equal(typeof injected.archiveSessions, 'function', 'main 注入 archiveSessions')
  assert.equal(typeof injected.unarchiveSession, 'function', 'main 注入 unarchiveSession')
  assert.equal(typeof injected.deleteSession, 'function', 'main 注入 deleteSession')

  assert.ok(slotRegistrations.has('sidebar.panellist'), '开启后注册 sidebar.panellist 槽位')
  assert.equal(slotRegistrations.get('sidebar.panellist').meta.id, 'archived-sessions')
  assert.equal(slotRegistrations.get('sidebar.panellist').meta.order, 4)

  // 1.1 切换为仅侧边栏 (sidebar)
  await controller.setLocation('sidebar')
  assert.equal(controller.getLocation(), 'sidebar')
  assert.equal(controller.isEnabled(), true, '仅侧边栏模式下侧栏处于开启状态')
  assert.equal(controller.isSettingsSectionEnabled(), false, '仅侧边栏模式下设置菜单不显示')
  assert.equal(form.getSnapshot().value.entryLocation, 'sidebar')
  assert.ok(slotRegistrations.has('sidebar.panellist'), '保留侧边栏图标')

  // 1.2 切换为仅设置 (settings) 并验证关闭正在查看的面板时切回 null
  selectedPanel = 'archived-sessions'
  await controller.setLocation('settings')
  assert.equal(controller.getLocation(), 'settings')
  assert.equal(controller.isEnabled(), false, '仅设置模式下侧栏关闭')
  assert.equal(controller.isSettingsSectionEnabled(), true, '仅设置模式下设置菜单显示')
  assert.equal(slotRegistrations.has('main'), false, '关闭后注销 main 槽位')
  assert.equal(slotRegistrations.has('sidebar.panellist'), false, '关闭后注销 sidebar.panellist 槽位')
  assert.equal(selectedPanel, null, '关闭正在查看的面板时安全切回 null')

  // 2. 宿主外部更新通知 -> 无需重载热更新入口
  form.pushHostUpdate({
    status: 'ready',
    value: { entryLocation: 'both', sidebarFavoriteStar: 'favorites' },
    revision: 9,
  })
  assert.equal(controller.getLocation(), 'both', '订阅到宿主更新后自动同步 entryLocation')
  assert.equal(controller.getSidebarFavoriteStarMode(), 'favorites', '订阅到宿主更新后自动同步 star mode')
  assert.equal(slotRegistrations.has('sidebar.panellist'), true)
  assert.equal(slotRegistrations.has('main'), true)

  // 3. 槽位撤销与重建生命周期
  sidebarPanellistDisposer()
  mainDisposer()
  assert.equal(slotRegistrations.has('sidebar.panellist'), false)
  assert.equal(slotRegistrations.has('main'), false)
  slotInjections.get('sidebar.panellist')()
  slotInjections.get('main')()
  assert.equal(slotRegistrations.has('sidebar.panellist'), true)
  assert.equal(slotRegistrations.has('main'), true)

  controller.destroy()
})

test('客户端 setLocation 传输异常或宿主拒写（返回 false）时均回滚', async () => {
  let definition
  new Function('window', await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'))({
    __ModuleLoader__: { load(value) { definition = value } },
  })
  const client = definition.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
    return new Proxy({}, { get: () => function Dummy() { return null } })
  })
  const { setupSidebarEntry } = client.__test

  // 1. 传输异常抛错 -> 回滚
  const throwingMock = createMockConfigForm({ entryLocation: 'settings', sidebarFavoriteStar: 'all' }, {
    onSet: async () => { throw new Error('Network error') },
  })
  const throwingCtx = {
    locale: { bind: () => (key) => key },
    get: (name) => name === 'configForms' ? throwingMock.forms : undefined,
    slots: { inject() {}, register() { return () => {} } },
  }
  const throwingCtrl = setupSidebarEntry(throwingCtx, { renderPanel: () => null, ns: 'dsh-archive-manager' })
  assert.equal(throwingCtrl.getLocation(), 'settings')
  await assert.rejects(() => throwingCtrl.setLocation('sidebar'), /Network error/)
  assert.equal(throwingCtrl.getLocation(), 'settings', '传输异常后回滚原状态')
  throwingCtrl.destroy()

  // 2. 宿主拒写（form.set 返回 false）-> 必须视为失败并回滚
  const refusedMock = createMockConfigForm({ entryLocation: 'settings', sidebarFavoriteStar: 'all' }, {
    onSet: async () => false,
  })
  const refusedCtx = {
    locale: { bind: () => (key) => key },
    get: (name) => name === 'configForms' ? refusedMock.forms : undefined,
    slots: { inject() {}, register() { return () => {} } },
  }
  const refusedCtrl = setupSidebarEntry(refusedCtx, { renderPanel: () => null, ns: 'dsh-archive-manager' })
  await assert.rejects(() => refusedCtrl.setLocation('both'), /rejected|refused|read-only|保存|失败/i)
  assert.equal(refusedCtrl.getLocation(), 'settings', '宿主返回 false 拒写后回滚原状态')
  refusedCtrl.destroy()

  // 3. 只读状态（writable: false）禁止写入
  const readonlyMock = createMockConfigForm({ entryLocation: 'settings', sidebarFavoriteStar: 'all' }, { writable: false })
  const readonlyCtx = {
    locale: { bind: () => (key) => key },
    get: (name) => name === 'configForms' ? readonlyMock.forms : undefined,
    slots: { inject() {}, register() { return () => {} } },
  }
  const readonlyCtrl = setupSidebarEntry(readonlyCtx, { renderPanel: () => null, ns: 'dsh-archive-manager' })
  await assert.rejects(() => readonlyCtrl.setLocation('sidebar'))
  await assert.rejects(() => readonlyCtrl.setSidebarFavoriteStarMode('none'))
  assert.equal(readonlyMock.form.setCalls.length, 0, '不可写时不得发起写入')
  assert.equal(readonlyCtrl.getLocation(), 'settings')
  assert.equal(readonlyCtrl.getSidebarFavoriteStarMode(), 'all')
  readonlyCtrl.destroy()

  // 4. 收藏星标保存失败（返回 false）同样回滚
  const starRefusedMock = createMockConfigForm({ entryLocation: 'settings', sidebarFavoriteStar: 'all' }, {
    onSet: async () => false,
  })
  const starRefusedCtx = {
    locale: { bind: () => (key) => key },
    get: (name) => name === 'configForms' ? starRefusedMock.forms : undefined,
    slots: { inject() {}, register() { return () => {} } },
  }
  const starRefusedCtrl = setupSidebarEntry(starRefusedCtx, { renderPanel: () => null, ns: 'dsh-archive-manager' })
  await assert.rejects(() => starRefusedCtrl.setSidebarFavoriteStarMode('none'))
  assert.equal(starRefusedCtrl.getSidebarFavoriteStarMode(), 'all', '星标拒写后回滚为 all')
  starRefusedCtrl.destroy()

  // 5. configForms 延迟挂载与卸载恢复（HMR 场景）
  const lateMock = createMockConfigForm({ entryLocation: 'sidebar', sidebarFavoriteStar: 'favorites' })
  let lateInjectCallback = null
  const lateCtx = {
    locale: { bind: () => (key) => key },
    get: () => undefined,
    inject(deps, fn) {
      if (deps.includes('configForms')) lateInjectCallback = fn
    },
    slots: { inject() {}, register() { return () => {} } },
  }
  const lateCtrl = setupSidebarEntry(lateCtx, { renderPanel: () => null, ns: 'dsh-archive-manager' })
  assert.equal(lateCtrl.getLocation(), 'settings')
  assert.equal(lateCtrl.getSidebarFavoriteStarMode(), 'all')
  const detachLate = lateInjectCallback({ configForms: lateMock.forms })
  assert.equal(lateCtrl.getLocation(), 'sidebar', '延迟注入 configForms 后自动同步 entryLocation')
  assert.equal(lateCtrl.getSidebarFavoriteStarMode(), 'favorites', '延迟注入 configForms 后自动同步 star mode')
  detachLate()
  await assert.rejects(() => lateCtrl.setLocation('both'), 'configForms 卸载后写操作必须拒绝')
  lateCtrl.destroy()
})

test('ArchiveBundleConfigCard: 错误提示与不可写禁用状态', async () => {
  let definition
  new Function('window', await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'))({
    __ModuleLoader__: { load(value) { definition = value } },
  })
  const client = definition.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
    return new Proxy({}, { get: () => function Dummy() { return null } })
  })
  const { ArchiveBundleConfigCard } = client.__test
  assert.equal(typeof ArchiveBundleConfigCard, 'function')

  const okEl = ArchiveBundleConfigCard({
    t: (key) => key,
    location: 'both',
  })
  const okBox = okEl.props.children[0].props.children[0]
  assert.equal(okBox.props.children[2], null, '无错误时不渲染 error')

  const errEl = ArchiveBundleConfigCard({
    t: (key) => key,
    location: 'both',
    errorMessage: '保存失败测试',
    favoriteStarErrorMessage: '星标保存失败测试',
    onSidebarFavoriteStarModeChange: () => {},
  })
  const errBox = errEl.props.children[0].props.children[0]
  const errorSpan = errBox.props.children[2]
  assert.ok(errorSpan, '有错误时渲染错误节点')
  assert.equal(errorSpan.props.className, 'dsham_bundle_error')
  assert.equal(errorSpan.props.children, '保存失败测试')

  const starBox = errEl.props.children[1].props.children[0]
  const starErrSpan = starBox.props.children[2]
  assert.ok(starErrSpan, '星标保存失败时渲染错误节点')
  assert.equal(starErrSpan.props.className, 'dsham_bundle_error')
  assert.equal(starErrSpan.props.children, '星标保存失败测试')
})

test('ArchiveBundleConfigCardWrapper 错误提示接线与 CSS Token 规范性（N1 & N2）', async () => {
  const sidebarEntryJs = await readFile(new URL('../lib/sidebar-entry.js', import.meta.url), 'utf8')

  assert.match(sidebarEntryJs, /\.dsham_bundle_error\{[^}]*color:var\(--dsw-alias-state-error-primary/, '必须使用官方 state-error-primary token')
  assert.doesNotMatch(sidebarEntryJs, /dsw-alias-status-danger/, '绝不能使用不存在的 status-danger token')

  const catchBlockMatch = sidebarEntryJs.match(/props\.setLocation\(next\)\.catch\(\(err\)\s*=>\s*\{([\s\S]*?)\}\)\.finally/)
  assert.ok(catchBlockMatch, '必须包含 setLocation.catch 错误拦截块')
  const catchBody = catchBlockMatch[1]
  assert.match(catchBody, /setSaveError\(\s*props\.t\(\s*["']entry\.location\.saveFailed["']\s*\)/, 'catch 块内部必须切实调用 setSaveError 赋予国际化错误状态')
  assert.doesNotMatch(catchBody, /0\s*&&/, '禁止任何短路拦截')
  assert.doesNotMatch(sidebarEntryJs, /syncState\s*=\s*\(\)\s*=>\s*\{[^}]*setSaveError\(null\)/, 'syncState 不得无条件清空 saveError')
  assert.doesNotMatch(sidebarEntryJs, /syncState\s*=\s*\(\)\s*=>\s*\{[^}]*setFavoriteStarError\(null\)/, 'syncState 不得无条件清空 favoriteStarError')
})

test('setupSidebarEntry 兼容真实 Cordis Context 延迟提供、缺失 inject 门面、forms.get 异常与并发写快照防抖动', async () => {
  let definition
  new Function('window', await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'))({
    __ModuleLoader__: { load(value) { definition = value } },
  })
  const client = definition.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
    return new Proxy({}, { get: () => function Dummy() { return null } })
  })
  const { setupSidebarEntry } = client.__test

  const slotHarness = {
    inject() { return () => {} },
    register() { return () => {} },
  }

  // 1. 真实 Cordis Context：延迟 provide configForms 与卸载
  const rootCtx = new Context()
  rootCtx.provide('locale', { bind: () => (k) => k })
  rootCtx.provide('slots', slotHarness)
  const cordisCtrl = setupSidebarEntry(rootCtx, { renderPanel: () => null, ns: 'dsh-archive-manager' })
  assert.equal(cordisCtrl.getLocation(), 'settings')
  await assert.rejects(() => cordisCtrl.setLocation('both'), '未提供 configForms 时写操作应拒绝')

  const realMock = createMockConfigForm({ entryLocation: 'sidebar', sidebarFavoriteStar: 'favorites' })
  const disposeProvide = rootCtx.provide('configForms', realMock.forms)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(cordisCtrl.getLocation(), 'sidebar', '真实 Cordis Context 延迟 provide 后自动同步 entryLocation')
  assert.equal(cordisCtrl.getSidebarFavoriteStarMode(), 'favorites', '真实 Cordis Context 延迟 provide 后自动同步 star mode')

  await cordisCtrl.setLocation('both')
  assert.equal(realMock.form.setCalls.length, 1)
  disposeProvide()
  await new Promise((r) => setTimeout(r, 20))
  await assert.rejects(() => cordisCtrl.setLocation('settings'), '真实 Cordis Context 卸载 configForms 后应恢复不可写')
  cordisCtrl.destroy()

  // 2. 无 ctx.inject 的最小门面通过 internal/service 事件恢复
  let currentForms
  const listeners = new Set()
  const noInjectCtx = {
    locale: { bind: () => (k) => k },
    slots: slotHarness,
    get(name) { return name === 'configForms' ? currentForms : undefined },
    on(event, fn) {
      if (event === 'internal/service') listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  const fallbackCtrl = setupSidebarEntry(noInjectCtx, { renderPanel: () => null, ns: 'dsh-archive-manager' })
  assert.equal(fallbackCtrl.getLocation(), 'settings')
  currentForms = createMockConfigForm({ entryLocation: 'both', sidebarFavoriteStar: 'none' }).forms
  for (const fn of listeners) fn('configForms')
  assert.equal(fallbackCtrl.getLocation(), 'both', '缺失 ctx.inject 时通过 internal/service 同步延迟注入')
  assert.equal(fallbackCtrl.getSidebarFavoriteStarMode(), 'none')
  fallbackCtrl.destroy()
  assert.equal(listeners.size, 0, 'destroy 时移除 internal/service 监听')

  // 3. forms.get 抛错与 ctx.get 抛错安全降级而不崩溃
  const brokenCtrl = setupSidebarEntry({
    locale: { bind: () => (k) => k },
    slots: slotHarness,
    get() { throw new Error('boom get') },
    inject(deps, fn) {
      if (deps.includes('configForms')) {
        return fn({ configForms: { get() { throw new Error('boom forms.get') } } })
      }
    },
  }, { renderPanel: () => null, ns: 'dsh-archive-manager' })
  assert.equal(brokenCtrl.getLocation(), 'settings')
  await assert.rejects(() => brokenCtrl.setLocation('both'))
  brokenCtrl.destroy()

  // 4. 在途写期间收到旧值快照不短暂回弹，写完成后对账最终快照
  const observedLocations = []
  let releaseWrite
  const delayedMock = createMockConfigForm({ entryLocation: 'settings', sidebarFavoriteStar: 'all' }, {
    onSet: async () => {
      await new Promise((resolve) => { releaseWrite = resolve })
      return true
    },
  })
  const debounceCtrl = setupSidebarEntry({
    locale: { bind: () => (k) => k },
    slots: slotHarness,
    get: (name) => (name === 'configForms' ? delayedMock.forms : undefined),
  }, {
    renderPanel: () => null,
    ns: 'dsh-archive-manager',
    onLocationChange: (loc) => observedLocations.push(loc),
  })

  const writePromise = debounceCtrl.setLocation('both')
  assert.equal(debounceCtrl.getLocation(), 'both')
  // 在途期间注入滞后的旧值快照（模拟并发中间态）
  delayedMock.form.pushHostUpdate({ status: 'ready', value: { entryLocation: 'settings', sidebarFavoriteStar: 'all' } })
  assert.equal(debounceCtrl.getLocation(), 'both', '在途写期间滞后快照不得把乐观状态拉回旧值')
  releaseWrite()
  await writePromise
  assert.equal(debounceCtrl.getLocation(), 'both')
  assert.deepEqual(observedLocations, ['both'])
  debounceCtrl.destroy()
})
