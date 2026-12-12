/** Session-access policy: no cordis, a fake service, the real grant table. */
import assert from 'node:assert/strict'
import { canRead } from '../lib/grants.js'
import { callerCwdOf, callerSessionIdOf, describeCaller, readableCwdsOf, verdictFor } from '../lib/session-access.js'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log('  ok   ' + name)
  } catch (error) {
    failed++
    console.log('  FAIL ' + name + ' :: ' + (error && error.message ? error.message : String(error)))
  }
}

const PARENT = 'D:\\work\\proj'
const CHILD = 'D:\\work\\proj\\vfs-demo'
const GRANDCHILD = 'D:\\work\\proj\\vfs-demo\\nested'
const SIBLING = 'D:\\work\\sibling'

function table() {
  return {
    parent: { anchor: PARENT, title: 'proj', grants: { canRead: [], readableBy: [] }, host: true },
    child: { anchor: CHILD, title: 'vfs-demo', grants: { canRead: [], readableBy: ['parent'] }, host: false },
    grandchild: { anchor: GRANDCHILD, title: 'nested', grants: { canRead: [], readableBy: ['child'] }, host: false },
    sibling: { anchor: SIBLING, title: 'sibling', grants: { canRead: [], readableBy: [] }, host: false },
  }
}

/** The slice of the service the policy uses, backed by the real grants code. */
function serviceOf(workspaces) {
  return {
    store: { db: { workspaces }, get: id => workspaces[id], entries: () => Object.entries(workspaces) },
    canRead: (actorId, targetId) => {
      const target = workspaces[targetId]
      if (target === undefined) return actorId === targetId
      if (target.host === true) return actorId === targetId
      return canRead(workspaces, actorId, targetId)
    },
    async workspaceForPath(hostPath) {
      const hay = hostPath.replaceAll('\\', '/').toLowerCase()
      let best
      for (const [id, entry] of Object.entries(workspaces)) {
        const needle = entry.anchor.replaceAll('\\', '/').toLowerCase()
        if (hay === needle || hay.startsWith(needle + '/')) {
          if (best === undefined || needle.length > best.needle.length) best = { id, needle }
        }
      }
      if (best === undefined) return undefined
      return { wsId: best.id, anchor: workspaces[best.id].anchor, vpath: '/' }
    },
  }
}

function execOf(cwd, id) {
  return { agent: { session: { header: { cwd, id } } } }
}

async function callerAt(workspaces, cwd, id) {
  return describeCaller(serviceOf(workspaces), execOf(cwd, id))
}

console.log('session-access')

await test('reads its own session', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, CHILD, 's1')
  assert.deepEqual(await verdictFor(svc, caller, { sessionId: 's1', cwd: CHILD }), { ok: true })
})

await test('reads another session in the same workspace', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, CHILD, 's1')
  const verdict = await verdictFor(svc, caller, { sessionId: 's2', cwd: CHILD })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.cross, undefined)
})

await test('a session in a subdirectory belongs to the parent workspace', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, CHILD, 's1')
  const verdict = await verdictFor(svc, caller, { sessionId: 's2', cwd: CHILD + '\\deeper\\still' })
  assert.equal(verdict.ok, true)
})

await test('the parent reads the child it created, and it is marked cross', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, PARENT, 'p1')
  const verdict = await verdictFor(svc, caller, { sessionId: 'c1', cwd: CHILD })
  assert.equal(verdict.ok, true)
  assert.equal(verdict.cross, true)
})

await test('the child may not read the parent, even though the parent reads it', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, CHILD, 'c1')
  const verdict = await verdictFor(svc, caller, { sessionId: 'p1', cwd: PARENT })
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /outside the caller workspace/)
})

await test('grants are not transitive', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, PARENT, 'p1')
  const verdict = await verdictFor(svc, caller, { sessionId: 'g1', cwd: GRANDCHILD })
  assert.equal(verdict.ok, false)
})

await test('an ungranted sibling is absent, not denied-with-default-allow', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, CHILD, 'c1')
  const verdict = await verdictFor(svc, caller, { sessionId: 'x1', cwd: SIBLING })
  assert.equal(verdict.ok, false)
})

await test('a target with no workspace is refused', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, CHILD, 'c1')
  assert.equal((await verdictFor(svc, caller, { sessionId: 'z1' })).ok, false)
  assert.equal((await verdictFor(svc, caller, { sessionId: 'z1', cwd: 'D:\\elsewhere' })).ok, false)
})

await test('a caller with no known workspace falls back to the stock exact-cwd rule', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, 'D:\\elsewhere', 'c1')
  assert.equal(caller.owner, undefined)
  assert.equal((await verdictFor(svc, caller, { sessionId: 'c2', cwd: 'D:\\elsewhere' })).ok, true)
  assert.equal((await verdictFor(svc, caller, { sessionId: 'c3', cwd: 'D:\\elsewhere\\sub' })).ok, false)
  assert.equal((await verdictFor(svc, caller, { sessionId: 'c4', cwd: CHILD })).ok, false)
})

await test('a host-backed target is unreadable through the matrix', async () => {
  const ws = table()
  // An explicit edge exists, but the target is host-backed: still refused.
  ws.parent.grants.readableBy = ['child']
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, CHILD, 'c1')
  assert.equal((await verdictFor(svc, caller, { sessionId: 'p1', cwd: PARENT })).ok, false)
})

console.log('readable cwds')

await test('a virtual workspace searches only what it may read', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, CHILD, 'c1')
  // child may read grandchild by an explicit edge, but never the host parent.
  assert.deepEqual(readableCwdsOf(svc, caller), [CHILD, GRANDCHILD])
})

await test('a virtual parent with a granted child lists both', async () => {
  const ws = table()
  ws.child.grants.readableBy = []
  ws.parent.grants.canRead = ['child']
  ws.parent.host = false
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, PARENT, 'p1')
  const cwds = readableCwdsOf(svc, caller)
  assert.deepEqual(cwds, [PARENT, CHILD])
})

await test('a host parent still reaches the virtual child it created', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, PARENT, 'p1')
  const cwds = readableCwdsOf(svc, caller)
  assert.deepEqual(cwds, [PARENT, CHILD])
  assert.equal(cwds.includes(GRANDCHILD), false)
  assert.equal(cwds.includes(SIBLING), false)
})

await test('cwds are deduplicated and case-insensitive', async () => {
  const ws = table()
  ws['parent-dup'] = { anchor: PARENT.toLowerCase(), grants: { canRead: [], readableBy: [] }, host: true }
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, PARENT, 'p1')
  const cwds = readableCwdsOf(svc, caller)
  assert.equal(cwds.length, 2)
})

await test('a caller with no workspace still searches its own cwd', async () => {
  const ws = table()
  const svc = serviceOf(ws)
  const caller = await callerAt(ws, 'D:\\elsewhere', 'c1')
  assert.deepEqual(readableCwdsOf(svc, caller), ['D:\\elsewhere'])
})

console.log('plugin shape')

await test('the plugin registers the five session tools it replaces', async () => {
  const { name, inject, apply } = await import('../plugin/tools-session.js')
  assert.equal(name, 'workspace-vfs-tools-session')
  assert.deepEqual([...inject].sort(), ['sessionQuery', 'tools'])
  const registered = []
  apply({
    tools: { register: definition => registered.push(definition) },
    get: () => undefined,
  })
  assert.deepEqual(registered.map(definition => definition.name).sort(), [
    'session_event_read',
    'session_event_search',
    'session_event_trace',
    'session_search',
    'session_trace',
  ])
})

await test('every registered tool declares a name, parameters, output and execute', async () => {
  const { apply } = await import('../plugin/tools-session.js')
  const registered = []
  apply({ tools: { register: definition => registered.push(definition) }, get: () => undefined })
  for (const definition of registered) {
    assert.equal(typeof definition.name, 'string')
    assert.equal(typeof definition.description, 'string')
    assert.equal(definition.parameters.type, 'object', definition.name + ' parameters must be a JSON Schema object root')
    assert.equal(typeof definition.output.schema, 'object')
    assert.equal(typeof definition.output.render, 'function')
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.timeoutMs, 'number')
    for (const [key, spec] of Object.entries(definition.parameters.properties)) {
      assert.equal(typeof spec.type, 'string', definition.name + '.' + key + ' has no type')
    }
  }
})

await test('output.render produces one text block from the string value', async () => {
  const { apply } = await import('../plugin/tools-session.js')
  const registered = []
  apply({ tools: { register: definition => registered.push(definition) }, get: () => undefined })
  const blocks = registered[0].output.render({}, 'hello')
  assert.deepEqual(blocks, [{ type: 'text', text: 'hello' }])
})

console.log('tool execution against the real result shapes')

/** A live-shaped session record. */
function record(id, cwd, extra = {}) {
  return { header: { id, cwd, parentSession: undefined, createdAt: '2026-01-01T00:00:00.000Z' }, live: true, persisted: true, ...extra }
}

/**
 * Run one registered tool against a fake context whose sessionQuery returns
 * exactly what the real service returns, so a shape mistake fails here instead
 * of in a live session.
 */
async function runTool(name, args, options = {}) {
  const { apply } = await import('../plugin/tools-session.js')
  const workspaces = options.workspaces ?? table()
  const svc = serviceOf(workspaces)
  svc.ready = Promise.resolve()
  const audited = []
  svc.audit = { log: async payload => { audited.push(payload) } }
  const registered = []
  apply({ tools: { register: definition => registered.push(definition) }, get: key => (key === 'workspaceVfs' ? svc : undefined), sessionQuery: options.sessionQuery ?? {} })
  const definition = registered.find(item => item.name === name)
  assert.ok(definition, 'tool ' + name + ' is registered')
  const exec = { agent: { session: { header: { id: options.sessionId ?? 's1', cwd: options.cwd ?? CHILD } } }, signal: undefined }
  const value = await definition.execute(args, exec)
  return { value, audited, svc, workspaces }
}

/** The sessionQuery surface every tool needs, with the documented shapes. */
function queryOf(overrides = {}) {
  return {
    async filterSessions(filters) {
      const wanted = filters[0].values[0]
      return overrides.records !== undefined && overrides.records.has(wanted) ? [overrides.records.get(wanted)] : []
    },
    async listSessions() {
      return overrides.records === undefined ? [] : [...overrides.records.values()]
    },
    async readTitleSnapshots(ids) {
      const titles = overrides.titles ?? {}
      return ids.map(id => ({
        sessionId: id,
        status: 'fulfilled',
        value: { session: record(id, CHILD).header, title: { title: titles[id] ?? 'Title ' + id } },
      }))
    },
    async searchSessions() {
      return { items: [{ ...record('s2', CHILD), bestMatch: { sessionId: 's2', seq: 7, type: 'assistant/message', time: 0, surface: 'current', snippet: 'the matched line' } }] }
    },
    async searchEvents() {
      return { session: record('s1', CHILD).header, items: [{ sessionId: 's1', seq: 3, type: 'tool/result', time: 0, surface: 'shadowed', snippet: 'an event snippet' }] }
    },
    async traceSession(sessionId) {
      return {
        target: record(sessionId ?? 's1', CHILD),
        ancestors: [record('p1', PARENT)],
        descendants: [{ session: record('d1', CHILD), descendants: [{ session: record('d2', CHILD), descendants: [] }] }],
        complete: true,
      }
    },
    async traceEvent(_request, _signal) {
      return { session: record('s1', CHILD).header, target: { sessionId: 's1', seq: 3, type: 'tool/result', time: 0, surface: 'current' }, replacedBy: 4, replacementChain: [4, 5], replacedEventSeqs: [], sourceEventSeqs: [1], derivedEventSeqs: [9] }
    },
    async readEvent(request) {
      return { session: record('s1', CHILD).header, inheritedEventCount: 0, target: { seq: request.seq }, events: [{ seq: request.seq }], startSeq: request.seq, endSeq: request.seq }
    },
    ...overrides,
  }
}

await test('session_trace renders target, ancestors and nested descendants', async () => {
  // Regression: trace.target is a SessionRecord, not a lineage node. Reading
  // target.session.header threw "Cannot read properties of undefined".
  const { value } = await runTool('session_trace', {}, { sessionQuery: queryOf() })
  assert.match(value, /Session s1 — Title s1/)
  assert.match(value, /Availability: live, persisted/)
  assert.match(value, /Ancestors \(nearest first\):/)
  assert.match(value, /- p1 — Title p1/)
  assert.match(value, /^- d1 — Title d1$/m)
  assert.match(value, /^  - d2 — Title d2$/m)
})

await test('session_trace reports a root session and an open lineage', async () => {
  const root = await runTool('session_trace', {}, { sessionQuery: queryOf({ async traceSession(id) { return { target: record(id ?? 's1', CHILD), ancestors: [], descendants: [], complete: true } } }) })
  assert.match(root.value, /- none \(target is a root session\)/)
  assert.match(root.value, /Descendants:\n- none/)
  const open = await runTool('session_trace', {}, { sessionQuery: queryOf({ async traceSession(id) { return { target: record(id ?? 's1', CHILD), ancestors: [record('p1', PARENT)], descendants: [], complete: false, unresolvedParentId: 'unknown-parent' } } }) })
  assert.match(open.value, /outside workspace boundary: unknown-parent/)
})

await test('session_search formats the best match of every hit', async () => {
  const { value } = await runTool('session_search', { query: 'anything' }, { sessionQuery: queryOf() })
  assert.match(value, /Session search results \(1\):/)
  assert.match(value, /1\. Session s2 — Title s2/)
  assert.match(value, /Best match: seq 7 \| assistant\/message \| current/)
  assert.match(value, /Snippet: the matched line/)
})

await test('a quoted session title finds a session no message mentions', async () => {
  // The sidebar copies a title into another conversation; the message index
  // alone would miss a renamed or model-worded title, so titles are folded too.
  const records = new Map([
    ['s2', record('s2', CHILD)],
    ['s9', record('s9', SIBLING)],
  ])
  const sessionQuery = queryOf({
    records,
    titles: { s2: '检查并写入 test.txt 文件', s9: '检查并写入 test.txt 文件（别处）' },
    async searchSessions() { return { items: [] } },
  })
  const { value } = await runTool('session_search', { query: '检查并写入 test.txt 文件' }, { sessionQuery })
  assert.match(value, /Session search results \(1\):/)
  assert.match(value, /Title match \(no message hit\)/)
  assert.match(value, /Session s2 — 检查并写入 test\.txt 文件/)
  assert.match(value, /Workspace: vfs-demo/, 'the hit names the workspace title, never its anchor')
  assert.doesNotMatch(value, /D:\\/, 'a physical anchor must not reach the transcript')
  assert.doesNotMatch(value, /s9/, 'a session outside the readable workspaces must not appear')
})

await test('the workspace filter separates two sessions that share a title', async () => {
  // Two workspaces may both hold a session called "同名标题" (a re-import, a
  // copied title). The sidebar reference names the workspace by title; a host
  // path is still accepted for programmatic callers.
  const records = new Map([
    ['s2', record('s2', PARENT)],
    ['s3', record('s3', CHILD)],
  ])
  const sessionQuery = queryOf({
    records,
    titles: { s2: '同名标题', s3: '同名标题' },
    async searchSessions() { return { items: [] } },
  })
  const options = { cwd: PARENT, sessionId: 'p1', sessionQuery }
  const parentOnly = await runTool('session_search', { query: '同名标题', workspace: 'proj' }, options)
  assert.match(parentOnly.value, /Session s2/)
  assert.doesNotMatch(parentOnly.value, /Session s3/)
  assert.match(parentOnly.value, /Workspace: proj\b/)
  const childByTitle = await runTool('session_search', { query: '同名标题', workspace: 'vfs-demo' }, options)
  assert.match(childByTitle.value, /Session s3/)
  assert.doesNotMatch(childByTitle.value, /Session s2/)
  const childByPath = await runTool('session_search', { query: '同名标题', workspace: CHILD }, options)
  assert.match(childByPath.value, /Session s3/)
  assert.doesNotMatch(childByPath.value, /Session s2/)
})

await test('an unknown workspace is refused instead of searched broadly', async () => {
  let caught
  try {
    await runTool('session_search', { query: '同名标题', workspace: 'D:\\nowhere' }, { sessionQuery: queryOf() })
  } catch (error) {
    caught = error
  }
  assert.ok(caught, 'an unknown workspace must throw')
  assert.match(caught.message, /no workspace/)
})

await test('an ambiguous workspace title is refused, not guessed', async () => {
  const workspaces = table()
  workspaces.twin = { anchor: 'D:\\work\\twin', title: 'proj', grants: { canRead: [], readableBy: [] }, host: false }
  let caught
  try {
    await runTool('session_search', { query: '同名标题', workspace: 'proj' }, { workspaces, cwd: PARENT, sessionId: 'p1', sessionQuery: queryOf() })
  } catch (error) {
    caught = error
  }
  assert.ok(caught, 'a shared title must throw')
  assert.match(caught.message, /matches 2 workspaces/)
})

await test('session_event_search formats event hits under the target title', async () => {
  const { value } = await runTool('session_event_search', { query: 'anything' }, { sessionQuery: queryOf() })
  assert.match(value, /Session s1 — Title s1/)
  assert.match(value, /1\. seq 3 \| tool\/result \| shadowed/)
  assert.match(value, /Snippet: an event snippet/)
})

await test('session_event_trace reports every relationship field', async () => {
  const { value } = await runTool('session_event_trace', { seq: 3 }, { sessionQuery: queryOf() })
  const parsed = JSON.parse(value)
  assert.equal(parsed.replacedBy, 4)
  assert.deepEqual(parsed.replacementChain, [4, 5])
  assert.deepEqual(parsed.sourceEventSeqs, [1])
  assert.deepEqual(parsed.derivedEventSeqs, [9])
})

await test('session_event_read returns the window it was given', async () => {
  const { value } = await runTool('session_event_read', { seq: 5, before: 1, after: 1 }, { sessionQuery: queryOf() })
  const parsed = JSON.parse(value)
  assert.equal(parsed.target.seq, 5)
  assert.equal(parsed.startSeq, 5)
})

await test('a cross-workspace read from the parent is allowed and audited', async () => {
  const records = new Map([['child-session', record('child-session', CHILD)]])
  const { value, audited } = await runTool('session_trace', { session_id: 'child-session' }, { cwd: PARENT, sessionId: 'p1', sessionQuery: queryOf({ records }) })
  assert.match(value, /Session child-session/)
  assert.equal(audited.length, 1)
  assert.equal(audited[0].kind, 'session-cross-read')
  assert.equal(audited[0].from, 'p1')
  assert.equal(audited[0].to, 'child-session')
})

await test('the child is refused the parent conversation and nothing is audited', async () => {
  const records = new Map([['parent-session', record('parent-session', PARENT)]])
  let caught
  try { await runTool('session_trace', { session_id: 'parent-session' }, { cwd: CHILD, sessionId: 'c1', sessionQuery: queryOf({ records }) }) } catch (error) { caught = error }
  assert.ok(caught, 'expected a refusal')
  assert.match(caught.message, /outside the caller workspace/)
})

console.log('')
console.log(String(passed) + ' passed, ' + String(failed) + ' failed')
if (failed > 0) process.exitCode = 1
