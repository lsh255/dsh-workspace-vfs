/** Minimal assertion harness: no framework, no dependency. */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeVPath, toVirtual, toHost, isInsideVPath } from '../lib/paths.js'
import { canRead, grantRead, revokeRead, applyParentDefault, normalizeGrants } from '../lib/grants.js'
import { Overlay, encodeSegment, decodeSegment } from '../lib/overlay.js'
import { Quota } from '../lib/quota.js'
import { mountEnvKeys, normalizeMountEnv, parseMountEnvText } from '../lib/mount-env.js'
import { Store, normalizeTable } from '../lib/store.js'
import { applyPrune, planPrune } from '../lib/registry-prune.js'
import { effectiveAccess, expireSessionFrames, normalizeAccess, planSwitch, rankOf } from '../lib/access.js'
import { applyBlock, BEGIN, buildBlock, currentBlock, detachBlock, END, foreignEntries, sameBlock, withoutForeign } from '../tools/patch-block.mjs'
import { World, VfsError } from '../lib/vfs.js'

let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log('  ok   ' + name)
  } catch (error) {
    failed++
    failures.push({ name, error })
    console.log('  FAIL ' + name + ' :: ' + (error && error.message ? error.message : String(error)))
  }
}

async function rejectsWith(fn, code) {
  let caught
  try { await fn() } catch (error) { caught = error }
  assert.ok(caught, 'expected a rejection with ' + code)
  assert.equal(caught.code, code)
}

const base = await mkdtemp(join(tmpdir(), 'wsvfs-test-'))
const pluginRoot = join(base, 'storage')
await mkdir(pluginRoot, { recursive: true })
const store = new Store(pluginRoot)
await store.load()

console.log('paths')
await test('normalizes and clamps ..', async () => {
  assert.equal(normalizeVPath('/a//b/../c'), '/a/c')
  assert.equal(normalizeVPath('../../x'), '/x')
  assert.equal(normalizeVPath('/'), '/')
})
await test('maps host paths under the anchor', async () => {
  assert.equal(toVirtual('D:\\work\\a\\b', 'D:\\work\\a'), '/b')
  assert.equal(toVirtual('d:\\WORK\\a', 'D:\\work\\a'), '/')
  assert.equal(toVirtual('D:\\other', 'D:\\work\\a'), undefined)
  assert.equal(toHost('/b', 'D:\\work\\a'), 'D:/work/a/b')
})
await test('containment', async () => {
  assert.equal(isInsideVPath('/a/b', '/a'), true)
  assert.equal(isInsideVPath('/ab', '/a'), false)
})

console.log('grants')
await test('parent default grants one direction only', async () => {
  const ws = { child: { grants: { canRead: [], readableBy: [] } }, parent: { grants: { canRead: [], readableBy: [] } } }
  applyParentDefault(ws, 'child', 'parent')
  assert.equal(canRead(ws, 'parent', 'child'), true)
  assert.equal(canRead(ws, 'child', 'parent'), false)
  assert.equal(canRead(ws, 'child', 'child'), true)
})
await test('grant and revoke are symmetric in effect', async () => {
  const ws = { a: { grants: { canRead: [], readableBy: [] } }, b: { grants: { canRead: [], readableBy: [] } } }
  grantRead(ws, 'a', 'b')
  assert.equal(canRead(ws, 'a', 'b'), true)
  assert.equal(canRead(ws, 'b', 'a'), false)
  revokeRead(ws, 'a', 'b')
  assert.equal(canRead(ws, 'a', 'b'), false)
})
await test('readableBy spelling is the same edge', async () => {
  const ws = { a: { grants: { canRead: [], readableBy: [] } }, b: { grants: { canRead: [], readableBy: ['a'] } } }
  assert.equal(canRead(ws, 'a', 'b'), true)
})
await test('no transitivity', async () => {
  const ws = { a: { grants: { canRead: ['b'] } }, b: { grants: { canRead: ['c'] } }, c: {} }
  assert.equal(canRead(ws, 'a', 'b'), true)
  assert.equal(canRead(ws, 'a', 'c'), false)
})
await test('unknown workspaces fail closed', async () => {
  const ws = { a: { grants: { canRead: ['ghost'] } } }
  assert.equal(canRead(ws, 'a', 'ghost'), false)
  assert.equal(canRead(ws, 'nobody', 'a'), false)
})

console.log('overlay')
await test('encodes unsafe segments', async () => {
  assert.equal(encodeSegment('a:b'), 'a~003Ab')
  assert.equal(decodeSegment(encodeSegment('a:b')), 'a:b')
  assert.equal(encodeSegment('..'), '~002E~002E')
})
await test('writes, lists, reads and tombstones', async () => {
  const o = new Overlay(pluginRoot, 'ws1')
  await o.init()
  await o.write('/a/b.txt', 'hello', { base: null })
  assert.equal(await o.read('/a/b.txt'), 'hello')
  assert.deepEqual((await o.list('/a')).map(e => e.name), ['b.txt'])
  await o.remove('/a/b.txt')
  assert.equal(await o.has('/a/b.txt'), false)
  assert.deepEqual(await o.list('/a'), [])
})

await test('a commit rebase records the published hash and clears applied tombstones', async () => {
  const o = new Overlay(pluginRoot, 'ws-rebase')
  await o.init()
  await o.write('/keep.txt', 'keep')
  await o.write('/gone.txt', 'gone')
  await o.remove('/gone.txt')
  const hash = createHash('sha1').update(Buffer.from('keep')).digest('hex')
  await o.applyCommit([{ vpath: '/keep.txt', base: { hash, size: 4 } }], ['/gone.txt'])
  // The content survives (the overlay is the world's disk); only the pending
  // baseline changed.
  assert.equal(await o.read('/keep.txt'), 'keep')
  assert.equal(o.meta.base['/keep.txt'].hash, hash)
  assert.deepEqual(o.meta.tombstones, [])
  // Persisted, so a fresh instance sees the rebase.
  const reloaded = new Overlay(pluginRoot, 'ws-rebase')
  await reloaded.init()
  assert.equal(reloaded.meta.base['/keep.txt'].hash, hash)
  assert.deepEqual(reloaded.meta.tombstones, [])
})

console.log('vfs')
const mountSource = join(base, 'mounted')
await mkdir(join(mountSource, 'sub'), { recursive: true })
await writeFile(join(mountSource, 'readme.md'), 'from disk')
await writeFile(join(mountSource, 'sub', 'x.txt'), 'x')

await store.mutate(db => {
  db.workspaces.parent = { anchor: join(base, 'anchor-parent'), title: 'parent', mounts: [], grants: { canRead: [], readableBy: [] } }
  db.workspaces.child = {
    anchor: join(base, 'anchor-child'),
    title: 'child',
    mounts: [
      { id: 'm1', name: 'docs', hostPath: mountSource, mode: 'read' },
      { id: 'm2', name: 'work', hostPath: join(base, 'overlay-mount'), mode: 'overlay' },
    ],
    grants: { canRead: [], readableBy: [] },
  }
  db.workspaces.child.grants.readableBy = ['parent']
})
await mkdir(join(base, 'overlay-mount'), { recursive: true })
await writeFile(join(base, 'overlay-mount', 'base.txt'), 'base')

const child = new World({ wsId: 'child', entry: store.get('child'), pluginRoot, store })
const parent = new World({ wsId: 'parent', entry: store.get('parent'), pluginRoot, store })

await test('own root is overlay-only', async () => {
  const rootStat = await child.stat('/')
  assert.equal(rootStat && rootStat.type, 'dir')
  await child.writeText('/notes/a.md', '# hi')
  assert.equal(await child.stat('/missing.txt'), undefined)
  assert.equal(await child.readText('/notes/a.md'), '# hi')
  assert.deepEqual((await child.list('/notes')).map(e => e.name), ['a.md'])
})
await test('read-only mount reads but never writes', async () => {
  assert.equal(await child.readText('/mnt/docs/readme.md'), 'from disk')
  assert.deepEqual((await child.list('/mnt')).map(e => e.name).sort(), ['docs', 'work'])
  await rejectsWith(() => child.writeText('/mnt/docs/new.txt', 'nope'), 'EROFS')
  await rejectsWith(() => child.delete('/mnt/docs/readme.md'), 'EROFS')
})
await test('overlay mount shadows the source', async () => {
  assert.equal(await child.readText('/mnt/work/base.txt'), 'base')
  await child.writeText('/mnt/work/base.txt', 'changed')
  assert.equal(await child.readText('/mnt/work/base.txt'), 'changed')
  assert.equal(await readFile(join(base, 'overlay-mount', 'base.txt'), 'utf8'), 'base')
  await child.writeText('/mnt/work/fresh.txt', 'new')
  assert.deepEqual((await child.list('/mnt/work')).map(e => e.name).sort(), ['base.txt', 'fresh.txt'])
})
await test('deleting an overlay-mount file hides the source', async () => {
  await child.delete('/mnt/work/fresh.txt')
  assert.equal(await child.stat('/mnt/work/fresh.txt'), undefined)
})
await test('ram /tmp works', async () => {
  await child.writeText('/tmp/runs/a.txt', 'x')
  assert.equal(await child.readText('/tmp/runs/a.txt'), 'x')
})
await test('peers are visible only when granted and always read-only', async () => {
  assert.deepEqual((await parent.list('/peers')).map(e => e.name), ['child'])
  assert.equal(await parent.readText('/peers/child/notes/a.md'), '# hi')
  await rejectsWith(() => parent.writeText('/peers/child/notes/a.md', 'x'), 'EROFS')
  assert.deepEqual(await child.list('/peers'), [])
})
await test('revoking hides the peer', async () => {
  await store.mutate(db => revokeRead(db.workspaces, 'parent', 'child'))
  const freshParent = new World({ wsId: 'parent', entry: store.get('parent'), pluginRoot, store })
  assert.deepEqual(await freshParent.list('/peers'), [])
})

console.log('store table')

await test('the install instant survives a load', async () => {
  // A dropped installedAt is re-stamped on the next boot, which slowly turns
  // older workspaces into "legacy" host passthroughs.
  const table = normalizeTable({ version: 1, installedAt: '2025-01-01T00:00:00.000Z', workspaces: { a: { anchor: 'D:\\a' } } })
  assert.equal(table.installedAt, '2025-01-01T00:00:00.000Z')
  assert.deepEqual(Object.keys(table.workspaces), ['a'])
})

await test('a missing or junk install instant is left absent', async () => {
  assert.equal(normalizeTable({ version: 1, workspaces: {} }).installedAt, undefined)
  assert.equal(normalizeTable({ version: 1, installedAt: 42, workspaces: {} }).installedAt, undefined)
  assert.equal(normalizeTable({ version: 1, installedAt: '', workspaces: {} }).installedAt, undefined)
})

await test('kind is derived from the host flag, so old tables migrate', async () => {
  // A table written before `kind` existed only carries `host`; the two must
  // never disagree, and a stale kind on disk must not survive a load.
  const table = normalizeTable({
    version: 1,
    workspaces: {
      disk: { anchor: 'D:\\disk', host: true, kind: 'virtual' },
      virtual: { anchor: 'D:\\virtual', host: false, kind: 'passthrough' },
      missing: { anchor: 'D:\\missing' },
    },
  })
  assert.equal(table.workspaces.disk.kind, 'passthrough')
  assert.equal(table.workspaces.virtual.kind, 'virtual')
  assert.equal(table.workspaces.missing.kind, 'virtual')
})

console.log('overlay quota')

await test('the quota counts overlay bytes and refuses a write that would cross it', async () => {
  const qRoot = join(base, 'quota-root')
  const dir = join(qRoot, 'overlay', 'q', 'files')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'a.txt'), 'abc')
  const quota = new Quota(qRoot, { maxBytes: 5 })
  const usage = await quota.usage('q', { fresh: true })
  assert.deepEqual({ bytes: usage.bytes, files: usage.files }, { bytes: 3, files: 1 })
  await quota.check('q', 2)
  let caught
  try { await quota.check('q', 3) } catch (error) { caught = error }
  assert.equal(caught.code, 'ENOSPC')
  assert.match(caught.message, /overlay quota exceeded/)
})

console.log('mount credentials')

await test('mount credentials are validated and only their keys are exportable', async () => {
  const env = normalizeMountEnv({ TOKEN: ' abc ', BAD: 1, '1X': 'v', EMPTY: '  ', LONG: 'x'.repeat(5000) })
  assert.deepEqual(env, { TOKEN: 'abc' })
  assert.deepEqual(mountEnvKeys({ B: '1', A: '2' }), ['A', 'B'])
  const parsed = parseMountEnvText('A=1; B=2\n# comment\nbadline')
  assert.deepEqual(parsed.env, { A: '1', B: '2' })
  assert.deepEqual(parsed.invalid, ['badline'])
})

console.log('access chain')

await test('the base is the ceiling and switches move one level', async () => {
  // write base: lowering is a push, no approval
  const down = planSwitch('write', [], 'read')
  assert.equal(down.kind, 'push')
  assert.equal(down.needsApproval, undefined)
  // read base: raising is a push that needs approval
  const up = planSwitch('read', [], 'write')
  assert.equal(up.kind, 'push')
  assert.equal(up.needsApproval, true)
  // returning to the base unwinds instead of stacking
  assert.equal(planSwitch('write', [{ to: 'read' }], 'write').kind, 'pop')
  // asking for what is already in force changes nothing
  assert.equal(planSwitch('write', [], 'write').kind, 'noop')
  assert.equal(planSwitch('write', [{ to: 'read' }], 'read').kind, 'noop')
  // a base of read with nothing pushed cannot pop
  assert.equal(planSwitch('read', [], 'read').kind, 'noop')
})

await test('the effective level is the newest frame', async () => {
  assert.equal(effectiveAccess('write', []), 'write')
  assert.equal(effectiveAccess('write', [{ to: 'read' }]), 'read')
  assert.equal(effectiveAccess('write', [{ to: 'read' }, { to: 'write' }]), 'write')
  assert.equal(effectiveAccess('read', [{ to: 'write' }]), 'write')
  assert.equal(effectiveAccess(undefined, undefined), 'write')
  assert.equal(normalizeAccess('nonsense'), 'write')
})

await test('frames from one session expire and the others stay', async () => {
  const frames = [
    { to: 'read', sessionId: 'a' },
    { to: 'write', sessionId: 'b' },
    { to: 'read', sessionId: 'a' },
  ]
  const { kept, removed } = expireSessionFrames(frames, 'a')
  assert.equal(removed.length, 2)
  assert.deepEqual(kept, [{ to: 'write', sessionId: 'b' }])
  const none = expireSessionFrames(frames, 'missing')
  assert.equal(none.removed.length, 0)
  assert.equal(none.kept.length, 3)
})

await test('an unknown level ranks as write and a step cannot skip', async () => {
  assert.equal(rankOf('read'), 0)
  assert.equal(rankOf('write'), 1)
  assert.equal(rankOf('garbage'), 1)
})

console.log('managed block comparison')

await test('a re-serialized block still counts as current', async () => {
  const fresh = buildBlock('C:\\Users\\x\\.dsh\\profiles\\desktop')
  // dsh-windows-mcp rewrites the whole document through a YAML emitter, which
  // pads flow collections; that must not look like a stale block.
  const reformatted = fresh.replace('[git, node', '[ git, node').replace('jq]', 'jq ]')
  assert.notEqual(reformatted, fresh)
  assert.equal(sameBlock(reformatted, fresh), true)
})

await test('a block with a different probe path is stale', async () => {
  const a = buildBlock('C:\\a')
  const b = buildBlock('C:\\b')
  assert.equal(sameBlock(a, b), false)
})

await test('a missing block is never current', async () => {
  assert.equal(sameBlock(undefined, buildBlock('C:\\a')), false)
  assert.equal(sameBlock(buildBlock('C:\\a'), undefined), false)
})

await test('a row a settings save appended inside the block is carried above it', async () => {
  const dir = 'C:\\Users\\x\\.dsh\\profiles\\desktop'
  const block = buildBlock(dir)
  const guest = '- id: ui-sidebar-documentpreview\n  name: "@deepseek-ai/dsh-client-ui-sidebar-documentpreview"\n  config:\n    newFilePreview: true'
  // DSH's settings writer appends a new row at the end of the array, which is
  // exactly where END sits: the row lands inside the managed block.
  const inside = block.replace(END, guest + '\n\n' + END)
  assert.deepEqual(foreignEntries(inside), [guest], 'the guest row must be recognised')
  assert.equal(sameBlock(withoutForeign(inside), block), true, 'a guest row must not read as staleness')
  const doc = '- id: agent-default-model\n  config:\n    provider: deepseek\n\n' + inside + '\n'
  const next = applyBlock(doc, block)
  assert.match(next, /- id: agent-default-model/, 'the rest of the document survives')
  assert.equal(next.indexOf('ui-sidebar-documentpreview') < next.indexOf(BEGIN), true, 'the guest row must move above the block')
  assert.equal(foreignEntries(currentBlock(next)).length, 0, 'no guest row is left inside')
  assert.equal(sameBlock(currentBlock(next), block), true)
})

await test('disabling the block keeps a guest row that lived inside it', async () => {
  const block = buildBlock('C:\\Users\\x\\.dsh\\profiles\\desktop')
  const guest = '- id: ui-sidebar-documentpreview\n  config:\n    newFilePreview: true'
  const inside = block.replace(END, guest + '\n' + END)
  const { body, foreign } = detachBlock(inside + '\n')
  assert.deepEqual(foreign, [guest])
  assert.equal(body.includes(BEGIN), false)
  const out = body.replace(/\s*$/, '\n') + foreign.join('\n') + '\n'
  assert.match(out, /ui-sidebar-documentpreview/)
})

await test('a folded !!js probe still counts as current', async () => {
  const fresh = buildBlock('C:\\Users\\x\\.dsh\\profiles\\desktop')
  // A YAML emitter folds the long tool-bash probe at its own width.
  const lines = fresh.split('\n')
  const at = lines.findIndex(line => line.includes('process.platform === "win32"'))
  const [head, tail] = lines[at].split(' && ')
  lines.splice(at, 1, head + ' &&', '    ' + tail)
  const folded = lines.join('\n')
  assert.notEqual(folded, fresh)
  assert.equal(sameBlock(folded, fresh), true)
})

await test('the block takes over the shell providers and keeps run_code on subprocess', async () => {
  const block = buildBlock('C:\\Users\\x\\.dsh\\profiles\\desktop')
  // The two stock ctx.shell providers step aside while the workspace shell exists.
  assert.match(block, /- id: bash-sandbox\n  disabled: !!js 'process\.getBuiltinModule\("node:fs"\)\.existsSync\(/
)
  assert.match(block, /- id: pwsh-sandbox\n  disabled: !!js 'process\.getBuiltinModule\("node:fs"\)\.existsSync\(/)
  // PowerShell syntax cannot run on the POSIX command language, so that tool goes.
  assert.match(block, /- id: tool-pwsh\n  disabled: !!js 'process\.getBuiltinModule\("node:fs"\)\.existsSync\(/)
  // bash stays available on Windows once the workspace shell is installed.
  assert.match(block, /- id: tool-bash\n  disabled: !!js 'process\.platform === "win32" && !process\.getBuiltinModule\("node:fs"\)\.existsSync\(/)
  // The provider itself is inserted, and subprocess is deliberately not touched.
  assert.match(block, /- id: workspace-vfs-shell\n      name: dsh-workspace-vfs\/shell/)
  assert.doesNotMatch(block, /- id: subprocess\n/)
})

console.log('registry reconcile')

/** A table of bare rows for the reconcile tests. */
function tableOf(rows) {
  const table = {}
  for (const [id, grants] of Object.entries(rows)) table[id] = { anchor: 'D:\\w\\' + id, grants, host: false }
  return table
}

await test('a workspace the host deleted is forgotten', async () => {
  const table = tableOf({
    parent: { canRead: [], readableBy: [] },
    kept: { canRead: [], readableBy: ['parent'] },
    gone: { canRead: [], readableBy: ['parent'] },
  })
  const plan = planPrune(table, new Set(['parent', 'kept']))
  assert.equal(plan.prune, true)
  assert.deepEqual(plan.removed, ['gone'])
  applyPrune(table, plan)
  assert.deepEqual(Object.keys(table).sort(), ['kept', 'parent'])
})

await test('grant references to the deleted workspace are stripped', async () => {
  const table = tableOf({
    parent: { canRead: ['gone', 'kept'], readableBy: [] },
    kept: { canRead: [], readableBy: ['parent', 'gone'] },
    gone: { canRead: [], readableBy: [] },
  })
  const plan = planPrune(table, new Set(['parent', 'kept']))
  assert.deepEqual(plan.grantFixes.map(fix => fix.id).sort(), ['kept', 'parent'])
  applyPrune(table, plan)
  assert.deepEqual(table.parent.grants.canRead, ['kept'])
  assert.deepEqual(table.kept.grants.readableBy, ['parent'])
})

await test('nothing is pruned when the registry is unusable', async () => {
  const table = tableOf({ a: { canRead: [], readableBy: [] } })
  for (const live of [undefined, new Set(), new Set(['someone-else']), ['a']]) {
    const plan = planPrune(table, live)
    assert.equal(plan.prune, false, 'pruned for ' + String(live))
    assert.deepEqual(plan.removed, [])
    assert.deepEqual(plan.grantFixes, [])
  }
})

await test('a grant to a registry workspace this table has not adopted survives', async () => {
  const table = tableOf({ a: { canRead: ['not-yet-adopted'], readableBy: [] } })
  const plan = planPrune(table, new Set(['a', 'not-yet-adopted']))
  assert.equal(plan.prune, true)
  assert.deepEqual(plan.removed, [])
  assert.deepEqual(plan.grantFixes, [])
})

await test('an unchanged table plans no work', async () => {
  const table = tableOf({ a: { canRead: [], readableBy: [] }, b: { canRead: ['a'], readableBy: [] } })
  const plan = planPrune(table, new Set(['a', 'b']))
  assert.equal(plan.prune, true)
  assert.deepEqual(plan.removed, [])
  assert.deepEqual(plan.grantFixes, [])
  applyPrune(table, plan)
  assert.deepEqual(Object.keys(table).sort(), ['a', 'b'])
})

await rm(base, { recursive: true, force: true })
console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) {
  for (const f of failures) console.error('FAILED: ' + f.name + '\n' + (f.error && f.error.stack ? f.error.stack : String(f.error)))
  process.exitCode = 1
}
