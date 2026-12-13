import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name) }
  catch (error) { failed++; console.log('  FAIL ' + name + ' :: ' + error.message) }
}

const packageRoot = new URL('..', import.meta.url)
const bundlePath = new URL('client.js', packageRoot)
const source = await readFile(bundlePath, 'utf8')
const registered = []
const slotsRegistered = []
const stubs = {
  'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'Fragment' },
  'react': { useState: (v) => [v, () => {}], useEffect: () => {}, useMemo: (fn) => fn(), useCallback: (fn) => fn, useRef: (v) => ({ current: v }) },
  '@deepseek-ai/dsh-client-ui-primitives': { Button: 'Button', HoverCard: 'HoverCard', Menu: 'Menu', Modal: 'Modal', StateDot: 'StateDot', Tooltip: 'Tooltip' },
  '@deepseek-ai/dsh-client-store': { defineStore: (spec) => Object.assign(() => {}, { __spec: spec, getState: () => spec.init() }) },
}
const loaded = []
const window = {
  __ModuleLoader__: {
    load(spec) {
      loaded.push(spec)
      const exports = spec.factory((name) => {
        if (Object.hasOwn(stubs, name)) return stubs[name]
        throw new Error('unexpected module: ' + name)
      })
      registered.push(exports)
    },
  },
}
globalThis.window = window
globalThis.document = { head: { querySelector: () => null, append() {} }, createElement: () => ({ setAttribute() {}, append() {} }), querySelector: () => null }

await test('the bundle registers a client module', async () => {
  await import(bundlePath.href)
  assert.equal(loaded.length, 1)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'dsh-workspace-vfs')
  assert.deepEqual(registered[0].inject, ['slots', 'workspaces', 'sessions'])
})

await test('apply fills the sidebar slot without throwing', async () => {
  const ctx = {
    get(name) {
      if (name === 'slots') return { inject: (_slot, fn) => fn(), register: (options, component) => { slotsRegistered.push({ options, component }) } }
      if (name === 'workspaces') return { list: () => [], create: async () => ({ workspaceId: 'x' }) }
      if (name === 'sessions') return { list: () => [] }
      return undefined
    },
  }
  await registered[0].apply(ctx)
  assert.equal(slotsRegistered.length, 5)
  const sidebar = slotsRegistered[0]
  assert.equal(sidebar.options.name, 'sidebar.workspaces')
  assert.equal(typeof sidebar.component, 'function')
  // Two sections fill the 0.3 Session panel.
  const sections = slotsRegistered.filter(row => row.options.name === 'conversation.session.panel.section')
  assert.deepEqual(sections.map(row => row.options.id), ['workspace-vfs', 'workspace-vfs-agents'])
  assert.deepEqual(sections.map(row => row.options.label()), ['工作区', '智能体状态'])
  assert.equal(typeof sections[1].component, 'function')
  // Two unoccupied activity detail cells get a workspace line.
  const details = slotsRegistered.filter(row => row.options.name === 'conversation.session.panel.activity.item.details')
  assert.deepEqual(details.map(row => row.options.key), ['subagents', 'sidechat'])
  for (const row of details) assert.equal(typeof row.component, 'function')
})

await test('the bundle carries the mount and grant controls', async () => {
  assert.ok(source.includes('addSubMount'))
  assert.ok(source.includes('subReadableBy'))
  assert.ok(source.includes('permMounts'))
  assert.ok(source.includes('/dsh-workspace-vfs/create'))
  assert.ok(source.includes('/dsh-workspace-vfs/commit'))
})

await test('the tree polls pending changes and badges an uncommitted workspace', async () => {
  assert.ok(source.includes('/dsh-workspace-vfs/pending'))
  assert.ok(source.includes('refreshPending'))
  assert.ok(source.includes('pendingById'))
  assert.ok(source.includes('wst-dirtyBadge'))
  // The badge opens the existing permissions panel, so there is one commit path.
  assert.ok(source.includes('openPermissions'))
  // The panel's diff is a per-file list, not just three counts.
  assert.ok(source.includes('css.diffList'))
  assert.ok(source.includes('wst-diffAdded') && source.includes('wst-diffModified') && source.includes('wst-diffDeleted'))
  // A user action must not wait for the poll.
  assert.ok(source.includes('refreshPending(true)'))
  // Live projections are never cacheable.
  assert.ok(source.includes("cache: 'no-store'"))
})

/**
 * Lift the one-line state renderer out of the bundle by its signature, the same
 * way describeGrants is exercised.
 */
function liftedDescribeAccess() {
  const match = /function describeAccess\(access, temporary\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(match !== null, 'describeAccess(access, temporary) is in the bundle')
  return new Function(match[0] + '\nreturn describeAccess')()
}

await test('the state line spells out the temporary switch and the base', async () => {
  const describeAccess = liftedDescribeAccess()
  assert.equal(describeAccess('write', []), '\u5F53\u524D\u72B6\u6001\uFF1A\u53EF\u5199')
  assert.equal(describeAccess('read', []), '\u5F53\u524D\u72B6\u6001\uFF1A\u53EA\u8BFB')
  assert.equal(
    describeAccess('write', [{ to: 'read', reason: 'probe' }]),
    '\u5F53\u524D\u72B6\u6001\uFF1A\u53EA\u8BFB\uFF08\u4E34\u65F6\uFF1Aprobe\uFF0C\u672C\u56DE\u5408\u7ED3\u675F\u56DE\u843D\uFF09\u00B7 \u57FA\u7840\uFF1A\u53EF\u5199',
  )
  assert.equal(
    describeAccess('write', [{ to: 'read' }]),
    '\u5F53\u524D\u72B6\u6001\uFF1A\u53EA\u8BFB\uFF08\u4E34\u65F6\uFF0C\u672C\u56DE\u5408\u7ED3\u675F\u56DE\u843D\uFF09\u00B7 \u57FA\u7840\uFF1A\u53EF\u5199',
  )
  // An approved elevation above a read-only base reads the same way.
  assert.equal(
    describeAccess('read', [{ to: 'write' }]),
    '\u5F53\u524D\u72B6\u6001\uFF1A\u53EF\u5199\uFF08\u4E34\u65F6\uFF0C\u672C\u56DE\u5408\u7ED3\u675F\u56DE\u843D\uFF09\u00B7 \u57FA\u7840\uFF1A\u53EA\u8BFB',
  )
})

await test('the physical-disk button is labelled and human-only', async () => {
  const LABEL = String.raw`\u7269\u7406\u78C1\u76D8\u521B\u5EFA`
  assert.ok(source.includes('subPick: "' + LABEL + '"'), 'the create-dialog picker button is renamed')
  assert.ok(source.includes('addPick: "' + LABEL + '"'), 'the add-workspace picker button is renamed too')
  assert.ok(source.includes('title: TEXT.addHint'), 'that button carries the same explanation')
  assert.ok(source.includes('subPickHint'), 'the dialog explains what physical-disk creation does')
  assert.ok(source.includes('title: TEXT.subPickHint'), 'the button carries that explanation as a tooltip')
  assert.ok(source.includes('HUMAN ONLY'), 'the handler is marked as a human-only capability')
  assert.ok(source.includes('createWorkspace({ path: picked })'), 'it uses the host workspace gateway, never the plugin route')
})

/**
 * Lift tailBelow + workspaceLabel out of the bundle and exercise the label rule.
 */
function liftedWorkspaceLabel() {
  const tail = /function tailBelow\(ancestorPath, childPath\) \{[\s\S]*?\n    \}/.exec(source)
  const label = /function workspaceLabel\(view, trail\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(tail !== null, 'tailBelow is in the bundle')
  assert.ok(label !== null, 'workspaceLabel is in the bundle')
  return new Function(tail[0] + '\n' + label[0] + '\nreturn workspaceLabel')()
}

await test('a nested row shows the workspace title, not its folder name', async () => {
  const workspaceLabel = liftedWorkspaceLabel()
  // Regression: the row was rendered from the path segment below the parent, so
  // a workspace named demo2 over the folder test2 kept reading "test2".
  assert.equal(workspaceLabel({ title: 'demo2', path: 'D:/work/proj/test2' }, 'D:/work/proj'), 'demo2')
  // The path segment is only the fallback, for a workspace with no title.
  assert.equal(workspaceLabel({ title: '', path: 'D:/work/proj/test2' }, 'D:/work/proj'), 'test2')
  assert.equal(workspaceLabel({ title: '   ', path: 'D:/work/proj/a/b' }, 'D:/work/proj'), 'a/b')
  // A root row never had a trail to fall back to.
  assert.equal(workspaceLabel({ title: 'root', path: 'D:/p' }, undefined), 'root')
  assert.equal(workspaceLabel({ path: 'D:/p' }, undefined), 'D:/p')
})

await test('a picked folder takes the name typed in the dialog', async () => {
  // Regression: the host creates the workspace under the folder's basename, so
  // typing demo2 and picking ...\test2 produced a workspace called test2.
  assert.ok(source.includes('renameWorkspace(created.workspaceId'), 'the picked workspace is renamed to the typed name')
  assert.ok(source.includes('const typed = subName.trim()'), 'the typed name is what it is renamed to')
  // and the rename has to land before the session opens, which is what adopts it
  const renameAt = source.indexOf('renameWorkspace(created.workspaceId')
  const settleAt = source.indexOf('settleSub(parent, created.workspaceId)', renameAt)
  assert.ok(renameAt !== -1 && settleAt > renameAt, 'the rename precedes the session that adopts the workspace')
})

await test('the permissions panel carries the access switch and its chain', async () => {
  assert.ok(source.includes('/dsh-workspace-vfs/access'))
  assert.ok(source.includes('/dsh-workspace-vfs/access/pop'))
  assert.ok(source.includes('setPermAccessLevel'))
  assert.ok(source.includes('permTemporary'))
  assert.ok(source.includes('popPermTemporary'))
  assert.ok(source.includes('describeAccess(permAccess, permTemporary)'))
})

/**
 * The bundle is a single generated file, so the summary renderer is lifted out
 * of it by its own signature and exercised directly. A rename or a shape change
 * fails the assertion below rather than silently skipping the test.
 */
function liftedDescribeGrants() {
  const match = /function describeGrants\(names, canRead, readableBy\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(match !== null, 'describeGrants(names, canRead, readableBy) is in the bundle')
  return new Function(match[0] + '\nreturn describeGrants')()
}

const NAMES = {
  'd99424bf-5ed8-4551-8630-ad0323ebdce6': 'DSH_workspace',
  '398153c6-5bc6-4014-8b71-86c66506f9c8': 'vfs-demo',
}

await test('the grant summary prints workspace names, not ids', async () => {
  const describeGrants = liftedDescribeGrants()
  assert.equal(
    describeGrants(NAMES, [], ['d99424bf-5ed8-4551-8630-ad0323ebdce6']),
    '\u672C\u5DE5\u4F5C\u533A\u53EF\u8BFB\uFF1A\u65E0\uFF1B\u5141\u8BB8\u8BFB\u672C\u5DE5\u4F5C\u533A\uFF1ADSH_workspace',
  )
  assert.equal(
    describeGrants(NAMES, ['398153c6-5bc6-4014-8b71-86c66506f9c8'], []),
    '\u672C\u5DE5\u4F5C\u533A\u53EF\u8BFB\uFF1Avfs-demo\uFF1B\u5141\u8BB8\u8BFB\u672C\u5DE5\u4F5C\u533A\uFF1A\u65E0',
  )
})

await test('an unknown id falls back to its short form instead of throwing', async () => {
  const describeGrants = liftedDescribeGrants()
  assert.equal(
    describeGrants({}, [], ['deadbeef-0000-4000-8000-000000000000']),
    '\u672C\u5DE5\u4F5C\u533A\u53EF\u8BFB\uFF1A\u65E0\uFF1B\u5141\u8BB8\u8BFB\u672C\u5DE5\u4F5C\u533A\uFF1Adeadbeef',
  )
})

await test('both summaries are fed every workspace name the host reported', async () => {
  assert.ok(source.includes('describeGrants(peerNames,'))
  assert.equal(source.includes('describeGrants(peerChoices,'), false)
  assert.equal(source.match(/setPeerNames\(namesOf\(body\.workspaces\)\)/g).length, 2)
})

/**
 * Lift the current-workspace label out of the bundle and exercise the status rules.
 */
function liftedWorkspaceStatus() {
  const match = /function describeWorkspaceStatus\(status\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(match !== null, 'describeWorkspaceStatus(status) is in the bundle')
  return new Function(match[0] + '\nreturn describeWorkspaceStatus')()
}

await test('the current-workspace chip states kind, access and a temporary frame', async () => {
  const label = liftedWorkspaceStatus()
  assert.equal(label({ kind: 'passthrough', access: 'write', temporary: 0 }), '物理 · 可写')
  assert.equal(label({ kind: 'virtual', access: 'read', temporary: 0 }), '虚拟 · 只读')
  assert.equal(label({ kind: 'virtual', access: 'read', temporary: 2 }), '虚拟 · 只读 · 临时')
  assert.equal(label(undefined), undefined)
})

await test('the chip is drawn only for the workspace that owns the open conversation', async () => {
  assert.ok(source.includes('wst-currentBadge'))
  assert.ok(source.includes('currentStatus === void 0 ? null'))
  // It follows the conversation: the owner is derived from the current session.
  assert.ok(source.includes('view.sessionIds.includes(current)'))
  // Status comes from /state, refreshed when the access switch or the chain changes.
  assert.ok(source.includes('refreshStatus'))
  assert.ok(source.includes("cache: 'no-store'"))
  assert.ok(source.includes('refreshStatus();'))
})

/**
 * Lift the two pure panel helpers out of the bundle.
 */
function liftedPanelNames() {
  const match = /function panelNames\(list\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(match !== null, 'panelNames(list) is in the bundle')
  return new Function(match[0] + '\nreturn panelNames')()
}

await test('the panel names list reads 无 when empty and joins with 、', async () => {
  const panelNames = liftedPanelNames()
  assert.equal(panelNames([]), '无')
  assert.equal(panelNames(undefined), '无')
  assert.equal(panelNames([{ title: 'vfs-demo' }, { title: 'demo2' }]), 'vfs-demo、demo2')
})

/**
 * Lift the readable-workspace label out of the bundle.
 */
function liftedVisibilityLabel() {
  const match = /function visibilityLabel\(row\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(match !== null, 'visibilityLabel(row) is in the bundle')
  return new Function(match[0] + '\nreturn visibilityLabel')()
}

await test('a readable workspace shows its session count when the host reported one', async () => {
  const label = liftedVisibilityLabel()
  assert.equal(label({ title: 'vfs-demo', sessions: { count: 3, recent: [] } }), 'vfs-demo（3 个会话）')
  // No count (missing service, or a workspace with no sessions) keeps the bare name.
  assert.equal(label({ title: 'vfs-demo', sessions: { count: 0, recent: [] } }), 'vfs-demo')
  assert.equal(label({ title: 'vfs-demo' }), 'vfs-demo')
  assert.equal(label(undefined), '')
})

/**
 * Lift the live-status labeller out of the bundle.
 */
function liftedPanelStatus() {
  const match = /function panelStatusOf\(status\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(match !== null, 'panelStatusOf(status) is in the bundle')
  return new Function(match[0] + '\nreturn panelStatusOf')()
}

await test('a session status maps to 等审批 / 运行中 / 完成 / 失败', async () => {
  const label = liftedPanelStatus()
  assert.deepEqual(label({ running: false, pendingInteraction: {} }), { key: 'waiting', label: '等审批' })
  assert.deepEqual(label({ running: true }), { key: 'running', label: '运行中' })
  assert.deepEqual(label({ running: false, completionUnread: true }), { key: 'done', label: '完成' })
  assert.deepEqual(label({ running: false, completionUnread: true, completionFailed: true }), { key: 'failed', label: '失败' })
  assert.equal(label({ running: false }), null)
  assert.equal(label(undefined), null)
})

/**
 * Lift the dot-class renderer; it only reads `css`, which the harness supplies.
 */
function liftedPanelDotClass() {
  const match = /function panelDotClass\(status\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(match !== null, 'panelDotClass(status) is in the bundle')
  const css = {
    panelDot: 'wst-panelDot',
    panelDotRunning: 'wst-panelDotRunning',
    panelDotWaiting: 'wst-panelDotWaiting',
    panelDotFailed: 'wst-panelDotFailed',
  }
  return new Function('css', match[0] + '\nreturn panelDotClass')(css)
}

await test('the dot colour follows waiting / running / failed', async () => {
  const dot = liftedPanelDotClass()
  assert.equal(dot({ key: 'waiting' }), 'wst-panelDot wst-panelDotWaiting')
  assert.equal(dot({ key: 'running' }), 'wst-panelDot wst-panelDotRunning')
  assert.equal(dot({ key: 'failed' }), 'wst-panelDot wst-panelDotFailed')
  // An unknown key must still produce a dot, never an undefined class.
  assert.equal(dot({ key: 'other' }), 'wst-panelDot wst-panelDotFailed')
})

await test(
  'a completed turn keeps its star after the read mark clears',
  async () => {
    // Lift the status mapping, the memory and the lamp decision together.
    const status = /function panelStatusOf\(status\) \{[\s\S]*?\n    \}/.exec(source)
    const lamp = /function panelLampOf\(id, status\) \{[\s\S]*?\n    \}/.exec(source)
    assert.ok(status !== null && lamp !== null, 'panelStatusOf and panelLampOf are in the bundle')
    assert.ok(source.includes('const panelOutcome = (() => {'))
    const lifted = new Function(
      status[0]
      + '\nconst panelOutcome = new Map();\nfunction rememberPanelOutcome(id, value) { if (value === void 0) panelOutcome.delete(id); else panelOutcome.set(id, value) }\n'
      + lamp[0]
      + '\nreturn { panelLampOf, panelOutcome }',
    )()
    const finished = { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: false }
    const read = { running: false, pendingInteraction: undefined, completionUnread: false, completionFailed: false }
    assert.deepEqual(lifted.panelLampOf('s1', finished), { key: 'done', label: '完成' })
    // The host stops reporting the unread completion once the view is read;
    // the remembered outcome keeps the star lit.
    assert.deepEqual(lifted.panelLampOf('s1', read), { key: 'done', label: '完成' })
    // A failed turn is remembered the same way, then cleared by new activity.
    const failed = { running: false, pendingInteraction: undefined, completionUnread: true, completionFailed: true }
    assert.deepEqual(lifted.panelLampOf('s2', failed), { key: 'failed', label: '失败' })
    assert.deepEqual(lifted.panelLampOf('s2', read), { key: 'failed', label: '失败' })
    assert.deepEqual(lifted.panelLampOf('s1', { running: true }), { key: 'running', label: '运行中' })
    assert.equal(lifted.panelLampOf('s1', read), null)
  },
)

await test('every conversation row reads the same status lookup', async () => {
  // One lookup feeds every row; the dot helper is the only renderer.
  assert.ok(source.includes('const statusOf = (id) =>'))
  const lookups = (source.match(/statusOf\(row\.id\)/g) ?? []).length
  assert.equal(lookups >= 1, true, 'the session rows read the status table')
  assert.ok(source.includes('panelDotClass(lamp)'))
  const renderers = (source.match(/panelDotClass\(/g) ?? []).length
  assert.equal(renderers >= 2, true, 'definition plus the session-list call site')
})

/**
 * Lift the capped, workspace-grouped session list out of the bundle.
 */
function liftedPanelSessionGroups() {
  const match = /function panelSessionGroups\(known, self, statusOf, limit\) \{[\s\S]*?\n    \}/.exec(source)
  assert.ok(match !== null, 'panelSessionGroups(known, self, statusOf, limit) is in the bundle')
  return new Function(match[0] + '\nreturn panelSessionGroups')()
}

await test('the 会话 list keeps seven rows, live agents first, grouped by workspace', async () => {
  const group = liftedPanelSessionGroups()
  const live = new Set(['live-1', 'live-2'])
  const statusOf = (id) => live.has(id) ? { key: 'running', label: '运行中' } : null
  const known = [
    { id: 'idle-new', title: '空闲新', workspace: 'demo2', createdAt: 90 },
    { id: 'live-1', title: '运行中的子会话', workspace: 'vfs-demo', createdAt: 10 },
    { id: 'idle-old', title: '空闲旧', workspace: 'demo2', createdAt: 1 },
    { id: 'live-2', title: '运行中的本区会话', workspace: 'demo2', createdAt: 5 },
    // No title yet, and a title that is just the host's short-id fallback:
    // both are empty conversations and must not become rows.
    { id: 'untitled-abc', workspace: 'demo2', createdAt: 999 },
    { id: 'abcdef123456', title: 'abcdef123456', workspace: 'demo2', createdAt: 998 },
    ...Array.from({ length: 8 }, (_, i) => ({ id: 'bulk-' + i, title: '批量 ' + i, workspace: 'demo2', createdAt: 100 + i })),
  ]
  const self = { id: 'self', title: '当前会话', workspace: 'demo2' }
  const groups = group(known, self, statusOf, 7)
  const rows = groups.flatMap((entry) => entry.rows)
  // Seven rows at most, with the current session pinned on top.
  assert.equal(rows.length, 7)
  assert.equal(rows[0].id, 'self')
  // Groups follow first-seen order, and each group keeps the active-first order.
  assert.deepEqual(groups.map((entry) => entry.name), ['demo2', 'vfs-demo'])
  assert.deepEqual(groups[0].rows.map((row) => row.id), ['self', 'live-2', 'bulk-7', 'bulk-6', 'bulk-5', 'bulk-4'])
  assert.deepEqual(groups[1].rows.map((row) => row.id), ['live-1'])
  // Untitled conversations are filtered out instead of rendering a session id.
  assert.equal(rows.every((row) => row.id !== 'untitled-abc' && row.id !== 'abcdef123456'), true)

  // The lamp is driven by live state only: an idle row has no active flag.
  assert.equal(rows.find((row) => row.id === 'idle-new') ?? null, null)
  assert.equal(rows.filter((row) => row.active).length, 2)
})

await test('a row without a live agent renders no lamp at all', async () => {
  // The lamp helper returns null for every state without a live agent, so an
  // idle conversation gets no grey placeholder.
  assert.ok(source.includes('if (lamp === null) return null'))
  assert.ok(source.includes('"session:" + row.id'))
  assert.ok(source.includes('panelOpenSession(row.id)'))
})

await test('the Session panel sections read /panel and open a session on click', async () => {
  // One host read feeds both sections; the route carries the session id.
  assert.ok(source.includes('/dsh-workspace-vfs/panel?sessionId='))
  assert.ok(source.includes("cache: \"no-store\""))
  // The section renders conversations only: the agent tree is not mounted.
  assert.ok(source.includes('panelOpenSession'))
  assert.equal(source.includes('kind: "ancestor"'), false)
  assert.equal(source.includes("children: '代理'"), false)
  // Rows show the session title, not the raw id.
  assert.ok(source.includes('labelOf(row)'))
  assert.ok(source.includes('agents.title'))
  // One capped, workspace-grouped list: live agents first, seven rows.
  assert.ok(source.includes('panelSessionGroups(known,'))
  assert.ok(source.includes('agents.sessions'))
  assert.ok(source.includes('useSessionStatuses'))
  assert.ok(source.includes('statusOf, 7)'))
  assert.ok(source.includes('css.panelGroupName'))
  assert.ok(source.includes("label: () => '智能体状态'"))
  assert.ok(source.includes('WorkspacePanelSection') && source.includes('AgentsPanelSection'))
})

await test('the workspace section mirrors the sidebar chip and lists readable workspaces', async () => {
  // The line is 名称 + 「当前 · 物理/虚拟 · 可写/只读」, exactly like the sidebar row.
  assert.ok(source.includes("'当前 · '"))
  assert.ok(source.includes('wst-panelChip'))
  // Each readable workspace is its own row, with a session count and a jump target.
  assert.ok(source.includes("children: '本区可读'"))
  assert.ok(source.includes('VisibilityLine'))
  assert.ok(source.includes('panelOpenSession(recent[0].id)'))
  assert.ok(source.includes('css.panelLine + " " + css.panelLink'))
  // Status is a coloured dot or a star, never a word in the row.
  assert.ok(source.includes('panelDotRunning') && source.includes('panelDotWaiting') && source.includes('panelDotFailed') && source.includes('panelStar'))
  assert.ok(source.includes('title: lamp.label'))
  assert.equal(source.includes('children: lamp.label'), false)
  // The status hook must stay above the early return: a conditional hook drops the section.
  const hookAt = source.indexOf('const statuses = useSessionStatuses()')
  const returnAt = source.indexOf('if (agents === null || agents === void 0) return null;', hookAt - 400)
  assert.ok(hookAt !== -1 && returnAt !== -1 && hookAt < returnAt, 'useSessionStatuses runs before the early return')
})

await test('activity hovers name the workspace without shadowing shipped cells', async () => {
  assert.ok(source.includes('ActivityWorkspaceLine'))
  assert.ok(source.includes('conversation.session.panel.activity.item.details'))
  // Only the unoccupied cells: subagents and sidechat decorate, background-jobs ships its own.
  assert.ok(source.includes('for (const activityId of ["subagents", "sidechat"])'))
  assert.equal(source.includes('key: "background-jobs"'), false)
  // A subagent item names a child session, so the tree's attribution wins when it matches.
  assert.ok(source.includes("'工作区：' + matchedName"))
  assert.ok(source.includes("'本会话工作区：'"))
})

console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) process.exitCode = 1
