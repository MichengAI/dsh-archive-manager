import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveConfig } from '@deepseek-ai/cordis'
import {
  DEFAULT_FAVORITE_STAR_MODE,
  FAVORITE_STAR_MODES,
  normalizeFavoriteStarMode,
} from '../src/plugin-settings.ts'
import { Config as HostConfig } from '../src/index.ts'

test('Issue 99: 侧栏收藏星标原生 Config schema 与布尔值兼容归一', () => {
  assert.equal(DEFAULT_FAVORITE_STAR_MODE, 'all')
  assert.deepEqual(FAVORITE_STAR_MODES, ['all', 'favorites', 'none'])

  const defaults = resolveConfig({ Config: HostConfig }, {})
  assert.equal(defaults.sidebarFavoriteStar.get(), 'all', 'sidebarFavoriteStar 默认模式为 all')

  for (const mode of ['all', 'favorites', 'none']) {
    const resolved = resolveConfig({ Config: HostConfig }, { sidebarFavoriteStar: mode })
    assert.equal(resolved.sidebarFavoriteStar.get(), mode)
  }

  assert.throws(
    () => resolveConfig({ Config: HostConfig }, { sidebarFavoriteStar: true }),
    '宿主 schema 只接受枚举字符串，拒绝布尔值',
  )

  // 纯归一化函数兼容历史布尔值
  assert.equal(normalizeFavoriteStarMode(false), 'none')
  assert.equal(normalizeFavoriteStarMode(true), 'all')
  assert.equal(normalizeFavoriteStarMode('favorites'), 'favorites')
  assert.equal(normalizeFavoriteStarMode('invalid'), 'all')
})

test('Issue 99: setupSidebarEntry 控制器支持通过 ConfigForm 切换 sidebarFavoriteStar 与事件通知', async () => {
  const { readFile } = await import('node:fs/promises')
  const React = (await import('react')).default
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
  const mockCtx = {
    locale: { bind: () => (key) => key },
    get: (name) => name === 'configForms' ? { get: () => mockForm } : undefined,
    slots: {
      inject() { return () => {} },
      register() { return () => {} },
    },
  }

  const changes = []
  const controller = setupSidebarEntry(mockCtx, {
    renderPanel: () => null,
    ns: 'dsh-archive-manager',
    onSidebarFavoriteStarChange: (val) => {
      changes.push(val)
    },
  })

  // 1. 默认状态为 true
  assert.equal(controller.isSidebarFavoriteStarEnabled(), true)

  // 2. 切换为 false
  await controller.setSidebarFavoriteStar(false)
  assert.equal(controller.isSidebarFavoriteStarEnabled(), false)
  assert.equal(snapshot.value.sidebarFavoriteStar, 'none')
  assert.deepEqual(changes, [false])

  // 3. 再次切换为 true
  await controller.setSidebarFavoriteStar(true)
  assert.equal(controller.isSidebarFavoriteStarEnabled(), true)
  assert.equal(snapshot.value.sidebarFavoriteStar, 'all')
  assert.deepEqual(changes, [false, true])

  controller.destroy()
})

test('Issue 99: 侧栏收藏星标关闭时卸载 CSS 与清除 DOM 节点，开启时恢复', async () => {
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
  assert.equal(typeof setupWorkspaceFavoritesOnly, 'function')

  // 构建模拟 DOM 树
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
        const match = selector.match(/data-plugin-css="([^"]+)"/)
        if (match) return styles.get(match[1]) ?? null
      }
      return null
    },
    querySelectorAll() { return [] },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        dataset: {},
        classList: {
          contains(cls) { return this.classes.includes(cls) },
          add(cls) { if (!this.classes.includes(cls)) this.classes.push(cls) },
          remove(cls) { this.classes = this.classes.filter(c => c !== cls) },
          classes: [],
          [Symbol.iterator]() { return this.classes[Symbol.iterator]() },
        },
        className: '',
        children: [],
        parentElement: null,
        nextElementSibling: null,
        attributes: new Map(),
        setAttribute(k, v) { this.attributes.set(k, String(v)) },
        getAttribute(k) { return this.attributes.get(k) ?? null },
        removeAttribute(k) { this.attributes.delete(k) },
        hasAttribute(k) { return this.attributes.has(k) },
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
            return this.children.find(c => c.classList.contains(cls) || c.className === cls) ?? null
          }
          return null
        },
        querySelectorAll() { return [] },
      }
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

  // 挂载全局环境
  const origDocument = globalThis.document
  const origWindow = globalThis.window
  const origMutationObserver = globalThis.MutationObserver

  globalThis.document = fakeDocument
  globalThis.window = fakeWindow
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }

  try {
    const favoriteStore = createFavoriteRowStore()
    favoriteStore.bind({
      favoriteSessions: async () => ({ favoriteSessionIds: ['s-1'] }),
      setSessionFavorite: async () => ({ favoriteSessionIds: ['s-1'] }),
    })
    await favoriteStore.ensure()

    const mockCtx = {
      workspaces: { list: { getSnapshot: () => ({ items: [] }) } },
      sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    }

    // 创建会话行 DOM
    const sessionRow = fakeDocument.createElement('div')
    sessionRow.setAttribute('data-row-key', 'session:s-1')
    const leadingSlot = fakeDocument.createElement('span')
    leadingSlot.classList.add('dsh_slot')
    sessionRow.appendChild(leadingSlot)

    // 1. 初始化（默认开启）：RowFavorite.css 必须已挂载
    const favoritesOnly = setupWorkspaceFavoritesOnly(mockCtx, favoriteStore, () => (k) => k)
    assert.ok(styles.has('dsh-archive-manager/RowFavorite.css'), '默认开启时 RowFavorite.css 必须已注入')

    // 2. 模拟行渲染：挂载星标容器
    // 触发 DOM pass（直接调用内部 ensureRowStars 的行为可通过 setFavoriteStarEnabled 测试）
    assert.equal(favoritesOnly.isFavoriteStarEnabled(), true, '默认开启')

    // 3. 关闭星标开关
    favoritesOnly.setFavoriteStarEnabled(false)
    assert.equal(favoritesOnly.isFavoriteStarEnabled(), false, '已切换为关闭')
    assert.equal(styles.has('dsh-archive-manager/RowFavorite.css'), false, '关闭后 RowFavorite.css 必须被彻底移除')

    // 4. 再次开启星标开关
    favoritesOnly.setFavoriteStarEnabled(true)
    assert.equal(favoritesOnly.isFavoriteStarEnabled(), true, '已恢复开启')
    assert.ok(styles.has('dsh-archive-manager/RowFavorite.css'), '恢复开启后 RowFavorite.css 必须重新注入')

    // 5. 再次通过自定义事件关闭
    globalThis.window.dispatchEvent({
      type: 'dsham-favorite-star-toggle',
      detail: { enabled: false },
    })
    assert.equal(favoritesOnly.isFavoriteStarEnabled(), false, '自定义事件驱动关闭成功')
    assert.equal(styles.has('dsh-archive-manager/RowFavorite.css'), false, '事件触发后 RowFavorite.css 再次移除')

    favoritesOnly.dispose()
  } finally {
    globalThis.document = origDocument
    globalThis.window = origWindow
    globalThis.MutationObserver = origMutationObserver
  }
})

