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
import { World, VfsError } from '../lib/vfs.js'
import { assertFree, serviceHolder } from '../lib/handover.js'
import { countSessionsByWorkspace } from '../lib/session-counts.js'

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

console.log('service handover')

await test('a free service key passes the handover guard', async () => {
  const ctx = { get() { return undefined } }
  assert.equal(serviceHolder(ctx, 'fs'), undefined)
  assertFree(ctx, 'fs')
})

await test('a held service key refuses with the holder and a restart hint', async () => {
  class SandboxedFileSystem {}
  const ctx = { get(name) { return name === 'fs' ? new SandboxedFileSystem() : undefined } }
  assert.equal(serviceHolder(ctx, 'fs'), 'SandboxedFileSystem')
  let caught
  try { assertFree(ctx, 'fs') } catch (error) { caught = error }
  assert.ok(caught, 'a held key must refuse')
  assert.match(caught.message, /SandboxedFileSystem/)
  assert.match(caught.message, /Restart DSH/)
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

console.log('session counts')

await test('a nested workspace owns its sessions and a sibling prefix does not', async () => {
  const table = [
    { id: 'parent', anchor: 'D:/work' },
    { id: 'child', anchor: 'D:/work/proj' },
  ]
  const records = [
    { header: { id: 's-child', cwd: 'D:/work/proj/sub', createdAt: 2 } },
    { header: { id: 's-parent', cwd: 'D:/work/other', createdAt: 1 } },
    // `D:/workbook` shares the string but not the directory boundary.
    { header: { id: 's-other', cwd: 'D:/workbook', createdAt: 3 } },
  ]
  const counts = countSessionsByWorkspace(records, table)
  assert.equal(counts.get('child').count, 1)
  assert.equal(counts.get('parent').count, 1)
  assert.deepEqual(counts.get('child').recent.map(row => row.id), ['s-child'])
  assert.equal(counts.has('other'), false)
})

await test('counts are case-insensitive and keep the newest sessions', async () => {
  const table = [{ id: 'w', anchor: 'D:\\Work\\Proj' }]
  const records = [
    { header: { id: 'old', cwd: 'd:/work/proj/a', createdAt: 10 } },
    { header: { id: 'new', cwd: 'D:/WORK/PROJ', createdAt: 30 } },
    { header: { id: 'mid', cwd: 'D:/work/proj/b', createdAt: 20 } },
    { header: { id: 'newest', cwd: 'D:/work/proj/c', createdAt: 40 } },
  ]
  const entry = countSessionsByWorkspace(records, table).get('w')
  assert.equal(entry.count, 4)
  // Default sample keeps three, newest first.
  assert.deepEqual(entry.recent.map(row => row.id), ['newest', 'new', 'mid'])
  // A custom sample size is honoured.
  assert.deepEqual(countSessionsByWorkspace(records, table, { sample: 1 }).get('w').recent.map(row => row.id), ['newest'])
})

await test('records without a usable header or cwd are skipped', async () => {
  const table = [{ id: 'w', anchor: 'D:/w' }]
  const counts = countSessionsByWorkspace([
    null,
    {},
    { header: {} },
    { header: { id: 'no-cwd', createdAt: 1 } },
    { header: { id: 'ok', cwd: 'D:/w', createdAt: 2 } },
  ], table)
  assert.deepEqual([...counts.keys()], ['w'])
  assert.equal(counts.get('w').count, 1)
})

await rm(base, { recursive: true, force: true })
console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) {
  for (const f of failures) console.error('FAILED: ' + f.name + '\n' + (f.error && f.error.stack ? f.error.stack : String(f.error)))
  process.exitCode = 1
}
