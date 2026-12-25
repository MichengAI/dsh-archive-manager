import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { SettingsForms } from '@deepseek-ai/dsh-settings'
import {
  ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
  normalizeFavoriteStarMode,
} from '../src/plugin-settings.ts'
import { apply as applyPlugin, Config as HostConfig } from '../src/index.ts'

test('Issue 111: 侧栏收藏星标三档模式与真实 dsh-settings 集成（不读写旧 settings.json）', async () => {
  assert.equal(normalizeFavoriteStarMode('all'), 'all')
  assert.equal(normalizeFavoriteStarMode('favorites'), 'favorites')
  assert.equal(normalizeFavoriteStarMode('none'), 'none')
  assert.equal(normalizeFavoriteStarMode(false), 'none')
  assert.equal(normalizeFavoriteStarMode(true), 'all')

  // 准备一个假的旧 settings.json，验证方案 B 不读取、不删除也不写入它
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-archive-star-mode-test-'))
  const previousDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = temporary
  const legacyDir = join(temporary, 'archive-manager')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(legacyDir, { recursive: true })
  const legacyPath = join(legacyDir, 'settings.json')
  const legacyContent = JSON.stringify({ entryLocation: 'sidebar', sidebarFavoriteStar: 'none' })
  await writeFile(legacyPath, legacyContent, 'utf8')

  const ctx = new Context()
  const entry = {
    id: ARCHIVE_MANAGER_SETTINGS_NAMESPACE,
    options: { id: ARCHIVE_MANAGER_SETTINGS_NAMESPACE, name: '@michengai/dsh-archive-manager', config: {} },
    fiber: undefined,
  }
  const editorMock = {
    documentPath: join(temporary, 'cordis.patch.yml'),
    configuration() {
      return [{ entry, inherited: {}, override: entry.options.config, inserted: false }]
    },
    entries() {
      return [entry]
    },
    async edit(targetEntry, change) {
      const next = change(targetEntry.options.config, {})
      targetEntry.options.config = next
      if (targetEntry.fiber) {
        targetEntry.fiber.resolveConfig(next)
        await targetEntry.fiber.update(next)
      }
    },
  }
  ctx.provide('configEditor', editorMock)
  ctx.provide('profileContext', { home: temporary, name: 'test-profile' })
  ctx.provide('loader', { await: async () => {} })
  ctx.provide('webServer', { register: () => () => {} })
  ctx.provide('workspaceRegistry', { list: () => [] })
  ctx.provide('sessionProjectionCache', {
    requireTable: () => ({ get: () => undefined, put: async () => {}, delete: async () => {}, entries: () => [].entries() }),
  })
  ctx.provide('sessionPersistence', {})
  ctx.provide('typert', { register: () => () => {} })

  try {
    const settingsService = new SettingsForms(ctx)
    const fiber = ctx.plugin({ Config: HostConfig, apply: applyPlugin }, entry.options.config)
    entry.fiber = fiber.ctx.fiber
    await fiber

    const descriptors = settingsService.describe()
    const desc = descriptors.find((row) => row.ns === ARCHIVE_MANAGER_SETTINGS_NAMESPACE)
    assert.ok(desc, 'dsh-settings 必须投影出 ui-workspace-archive-manager 表单')
    assert.equal(desc.autoGenerate, false, '已声明 auto: false')
    assert.deepEqual(desc.value, { entryLocation: 'settings', sidebarFavoriteStar: 'all', archiveToolsEnabled: true }, '方案 B 使用原生默认值，不迁移旧 JSON')

    await settingsService.mutate(ARCHIVE_MANAGER_SETTINGS_NAMESPACE, [
      { op: 'set', path: ['sidebarFavoriteStar'], value: 'favorites' },
      { op: 'set', path: ['entryLocation'], value: 'both' },
    ], desc.revision)

    const updated = settingsService.describe().find((row) => row.ns === ARCHIVE_MANAGER_SETTINGS_NAMESPACE)
    assert.deepEqual(updated.value, { entryLocation: 'both', sidebarFavoriteStar: 'favorites', archiveToolsEnabled: true })
    assert.equal(await readFile(legacyPath, 'utf8'), legacyContent, '旧 settings.json 原样保留且未被修改')

    await assert.rejects(
      () => settingsService.mutate(ARCHIVE_MANAGER_SETTINGS_NAMESPACE, [
        { op: 'set', path: ['sidebarFavoriteStar'], value: 'invalid' },
      ]),
      '非法枚举值必须被 dsh-settings 拒绝',
    )

    await fiber.dispose()
  } finally {
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    await rm(temporary, { recursive: true, force: true }).catch(() => {})
  }
})

test('Issue 111: setupSidebarEntry 控制器支持 FavoriteStarMode 三档及设置卡片 SegmentedControl', async () => {
  const { readFile } = await import('node:fs/promises')
  const React = (await import('react')).default
  let definition
  new Function('window', await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'))({
    __ModuleLoader__: { load(value) { definition = value } },
  })
  let renderedComponent = null
  const client = definition.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
    if (id.startsWith('react-dom')) return { createPortal: (node) => node }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return {
        Button: (props) => React.createElement('button', props, props.children),
        Input: (props) => React.createElement('input', props),
        Modal: () => null,
        SegmentedControl: (props) => {
          renderedComponent = props
          return React.createElement('div', { id: props.id }, props.label)
        },
        IconArchiveOutlineMedium: () => null,
      }
    }
    return new Proxy({}, { get: () => function Dummy() { return null } })
  })

  const { setupSidebarEntry, ArchiveBundleConfigCard } = client.__test
  assert.equal(typeof setupSidebarEntry, 'function')

  let snapshot = {
    status: 'ready',
    value: { entryLocation: 'settings', sidebarFavoriteStar: 'all' },
    base: undefined,
    user: {},
    revision: 0,
    writable: true,
  }
  const listeners = new Set()
  const mockForm = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    async set(field, value) {
      snapshot = {
        ...snapshot,
        value: { ...snapshot.value, [field]: value },
        revision: snapshot.revision + 1,
      }
      for (const fn of [...listeners]) fn()
      return true
    },
  }

  const slotRegistrations = new Map()
  const mockCtx = {
    locale: { bind: () => (key) => key },
    get: (name) => name === 'configForms' ? { get: () => mockForm } : undefined,
    slots: {
      inject() { return () => {} },
      register(meta, component) {
        slotRegistrations.set(meta.name, { meta, component })
        return () => slotRegistrations.delete(meta.name)
      },
    },
  }

  const modeChanges = []
  const boolChanges = []
  const controller = setupSidebarEntry(mockCtx, {
    renderPanel: () => null,
    ns: 'dsh-archive-manager',
    onSidebarFavoriteStarModeChange: (val) => {
      modeChanges.push(val)
    },
    onSidebarFavoriteStarChange: (val) => {
      boolChanges.push(val)
    },
  })

  // 1. 默认状态为 "all"
  assert.equal(controller.getSidebarFavoriteStarMode(), 'all')
  assert.equal(controller.isSidebarFavoriteStarEnabled(), true)

  // 2. 切换为 "favorites"（优先触发 mode 回调，不得被布尔回调冲掉）
  await controller.setSidebarFavoriteStarMode('favorites')
  assert.equal(controller.getSidebarFavoriteStarMode(), 'favorites')
  assert.equal(controller.isSidebarFavoriteStarEnabled(), true)
  assert.equal(snapshot.value.sidebarFavoriteStar, 'favorites')
  assert.deepEqual(modeChanges, ['favorites'])
  assert.equal(boolChanges.length, 0, '提供 mode 回调时不应调用布尔回调')

  // 3. 切换为 "none"
  await controller.setSidebarFavoriteStarMode('none')
  assert.equal(controller.getSidebarFavoriteStarMode(), 'none')
  assert.equal(controller.isSidebarFavoriteStarEnabled(), false)
  assert.equal(snapshot.value.sidebarFavoriteStar, 'none')
  assert.deepEqual(modeChanges, ['favorites', 'none'])

  // 4. 验证 ArchiveBundleConfigCard 渲染 SegmentedControl 且包含 3 个选项
  const cardElement = ArchiveBundleConfigCard({
    t: (k) => k,
    sidebarFavoriteStarMode: 'favorites',
    onSidebarFavoriteStarModeChange: () => {},
  })
  assert.ok(cardElement)
  const nodes = (node) => Array.isArray(node) ? node.flatMap(nodes) : node?.props ? [node, ...nodes(node.props.children)] : []
  const starControl = nodes(cardElement).find((n) => n.props?.id === 'dsham-bundle-favorite-star-mode')
  assert.ok(starControl, '必须渲染 dsham-bundle-favorite-star-mode 分段控件')
  assert.equal(starControl.props.value, 'favorites')
  assert.deepEqual(starControl.props.options.map((opt) => opt.value), ['all', 'favorites', 'none'])

  controller.destroy()
})

test('Issue 111: DOM 行为：favorites 模式下仅已收藏行保留星标且无 hover 规则', async () => {
  const { readFile } = await import('node:fs/promises')
  const React = (await import('react')).default
  let definition
  const listeners = new Map()
  const fakeWindow = {
    __ModuleLoader__: { load(value) { definition = value } },
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
    },
    removeEventListener(name, fn) {
      if (listeners.has(name)) {
        listeners.set(name, listeners.get(name).filter(f => f !== fn))
      }
    },
    dispatchEvent(ev) {
      const list = listeners.get(ev.type) ?? []
      for (const fn of list) fn(ev)
      return true
    },
    requestAnimationFrame(fn) {
      fn()
      return 1
    },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem: () => {} },
  }

  new Function('window', await readFile(new URL('../lib/client.js', import.meta.url), 'utf8'))(fakeWindow)
  const client = definition.factory((id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: React.Fragment }
    if (id.startsWith('react-dom')) return { createPortal: (node) => node }
    return new Proxy({}, { get: () => function Dummy() { return null } })
  })

  const { setupWorkspaceFavoritesOnly, createFavoriteRowStore } = client.__test

  const styles = new Map()
  const headElements = []

  const fakeDocument = {
    head: {
      appendChild(child) {
        headElements.push(child)
        if (child.dataset?.pluginCss) styles.set(child.dataset.pluginCss, child)
      },
    },
    body: {},
    documentElement: { dataset: {} },
    querySelector(selector) {
      if (selector.startsWith('style[data-plugin-css=')) {
        const match = selector.match(/data-plugin-css=\"([^\"]+)\"/)
        if (match) return styles.get(match[1]) ?? null
      }
      return null
    },
    querySelectorAll() { return [] },
    createElement(tag) {
      let _className = ''
      const classes = new Set()
      const el = {
        tagName: tag.toUpperCase(),
        dataset: {},
        classList: {
          contains(cls) { return classes.has(cls) },
          add(cls) { classes.add(cls); _className = [...classes].join(' ') },
          remove(cls) { classes.delete(cls); _className = [...classes].join(' ') },
          [Symbol.iterator]() { return classes[Symbol.iterator]() },
        },
        children: [],
        parentElement: null,
        nextElementSibling: null,
        attributes: new Map(),
        setAttribute(k, v) { this.attributes.set(k, String(v)) },
        getAttribute(k) { return this.attributes.get(k) ?? null },
        removeAttribute(k) { this.attributes.delete(k) },
        hasAttribute(k) { return this.attributes.has(k) },
        addEventListener() {},
        removeEventListener() {},
        appendChild(child) {
          child.parentElement = this
          this.children.push(child)
          return child
        },
        remove() {
          if (this.parentElement) {
            this.parentElement.children = this.parentElement.children.filter(c => c !== this)
            this.parentElement = null
          }
          if (this.dataset?.pluginCss) {
            styles.delete(this.dataset.pluginCss)
          }
        },
        querySelector(sel) {
          if (sel.startsWith('.')) {
            const cls = sel.slice(1)
            return this.children.find(c => c.classList?.contains(cls) || c.className === cls) ?? null
          }
          return null
        },
        querySelectorAll() { return [] },
      }
      Object.defineProperty(el, 'className', {
        get() { return _className },
        set(val) {
          _className = String(val ?? '')
          classes.clear()
          for (const c of _className.split(/\s+/).filter(Boolean)) classes.add(c)
        },
        configurable: true,
      })
      return el
    },
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
    },
    removeEventListener(name, fn) {
      if (listeners.has(name)) {
        listeners.set(name, listeners.get(name).filter(f => f !== fn))
      }
    },
  }

  const origDocument = globalThis.document
  const origWindow = globalThis.window
  const origMutationObserver = globalThis.MutationObserver
  const origRaf = globalThis.requestAnimationFrame
  const origCaf = globalThis.cancelAnimationFrame

  globalThis.document = fakeDocument
  globalThis.window = fakeWindow
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; }
  globalThis.cancelAnimationFrame = () => {}
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }

  try {
    const favoriteStore = createFavoriteRowStore()
    favoriteStore.bind({
      favoriteSessions: async () => ({ favoriteSessionIds: ['fav-1'] }),
      setSessionFavorite: async () => ({ favoriteSessionIds: ['fav-1'] }),
    })
    await favoriteStore.ensure()

    const mockCtx = {
      workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
      sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    }

    const favRow = fakeDocument.createElement('div')
    favRow.setAttribute('data-row-key', 'session:fav-1')
    const favSlot = fakeDocument.createElement('span')
    favSlot.className = 'dsh_slot'
    favRow.appendChild(favSlot)

    const unfavRow = fakeDocument.createElement('div')
    unfavRow.setAttribute('data-row-key', 'session:unfav-2')
    const unfavSlot = fakeDocument.createElement('span')
    unfavSlot.className = 'dsh_slot'
    unfavRow.appendChild(unfavSlot)

    fakeDocument.querySelectorAll = (sel) => {
      if (sel === '[data-row-key]') return [favRow, unfavRow]
      return []
    }

    const favoritesOnly = setupWorkspaceFavoritesOnly(mockCtx, favoriteStore, () => (k) => k)

    // 1. 默认模式为 all：RowFavorite.css 包含 :hover 规则，两行均真实挂载了 starSlot
    const allStyle = styles.get('dsh-archive-manager/RowFavorite.css')
    assert.ok(allStyle)
    assert.ok(allStyle.textContent.includes(':hover .dsham_starSlot'), 'all 模式必须包含 hover 样式')
    assert.ok(favRow.querySelector('.dsham_starSlot'), 'all 模式下已收藏行必须挂载 starSlot')
    assert.ok(unfavRow.querySelector('.dsham_starSlot'), 'all 模式下未收藏行也必须挂载 starSlot（以支持 hover 触发）')

    // 2. 切换至 favorites 模式：未收藏行 starSlot 必须被摘除，已收藏行保留，且去除 :hover 规则
    favoritesOnly.setFavoriteStarMode('favorites')
    const favStyle = styles.get('dsh-archive-manager/RowFavorite.css')
    assert.ok(favStyle)
    assert.equal(favStyle.textContent.includes(':hover .dsham_starSlot'), false, 'favorites 模式下绝不能包含 hover 样式')
    assert.ok(favStyle.textContent.includes(".dsham_starSlot[data-favorited='true']"), 'favorites 模式保留已收藏样式')
    assert.ok(favRow.querySelector('.dsham_starSlot'), 'favorites 模式下已收藏行依然保留 starSlot')
    assert.equal(unfavRow.querySelector('.dsham_starSlot'), null, 'favorites 模式下未收藏行 starSlot 必须已被摘除')

    // 3. 切换至 none 模式：样式彻底卸载，两行星标均被摘除
    favoritesOnly.setFavoriteStarMode('none')
    assert.equal(styles.has('dsh-archive-manager/RowFavorite.css'), false, 'none 模式彻底移除样式')
    assert.equal(favRow.querySelector('.dsham_starSlot'), null, 'none 模式下已收藏行 starSlot 也被摘除')
    assert.equal(unfavRow.querySelector('.dsham_starSlot'), null, 'none 模式下未收藏行 starSlot 保持为 null')

    // 4. 回切为 all 模式：两行星标重新挂载恢复，样式重新注入 hover 规则
    favoritesOnly.setFavoriteStarMode('all')
    assert.ok(styles.get('dsh-archive-manager/RowFavorite.css')?.textContent.includes(':hover .dsham_starSlot'), '回切 all 模式后 hover 样式重新注入')
    assert.ok(favRow.querySelector('.dsham_starSlot'), '回切 all 模式后已收藏行星标恢复')
    assert.ok(unfavRow.querySelector('.dsham_starSlot'), '回切 all 模式后未收藏行星标恢复')

    favoritesOnly.dispose()
  } finally {
    globalThis.document = origDocument
    globalThis.window = origWindow
    globalThis.MutationObserver = origMutationObserver
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCaf
  }
})
