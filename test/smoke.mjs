import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { WorkspaceVfs } from '../index.js'
import { WorkspaceFileSystem } from '../plugin/fs.js'
import { apply as applyFs } from '../plugin/fs.js'
import { WorkspaceShell } from '../plugin/shell.js'
import { apply as applyShell } from '../plugin/shell.js'
import { WorkspaceSpillStore } from '../plugin/spill.js'

let passed = 0, failed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name) }
  catch (error) { failed++; failures.push({ name, error }); console.log('  FAIL ' + name + ' :: ' + error.message) }
}

const base = await mkdtemp(join(tmpdir(), 'wsvfs-smoke-'))
const provided = new Map()
const services = new Map()
const ctx = {
  get(name) { return services.get(name) },
  provide(name, value) { provided.set(name, value); services.set(name, value) },
  logger: { warn() {}, info() {} },
}
services.set('workspaceRegistry', { list() { return registryRows }, create: async () => ({ id: 'x', path: '/' }) })
const registryRows = []

const svc = new WorkspaceVfs(ctx, { root: join(base, 'storage') })
ctx.provide('workspaceVfs', svc)
await svc.ready

const parentAnchor = join(base, 'proj')
const childAnchor = join(base, 'proj', 'sub')
await mkdir(childAnchor, { recursive: true })
registryRows.push({ id: 'w-parent', path: parentAnchor, title: 'proj', createdAt: '2026-01-01T00:00:00.000Z' })
registryRows.push({ id: 'w-child', path: childAnchor, title: 'sub', createdAt: '2026-01-01T00:00:00.000Z' })
svc.installedAt = '2025-01-01T00:00:00.000Z'

await test('registers parent and child with the parent default grant', async () => {
  await svc.register({ id: 'w-parent', anchor: parentAnchor, title: 'proj' })
  await svc.register({ id: 'w-child', anchor: childAnchor, title: 'sub', parentId: 'w-parent' })
  assert.equal(svc.canRead('w-parent', 'w-child'), true)
  assert.equal(svc.canRead('w-child', 'w-parent'), false)
})

const provider = new WorkspaceFileSystem(ctx, {})
ctx.provide('fs', provider)

await test('relative writes land in the child overlay, not on disk', async () => {
  const target = await provider.resolve('notes.md', { cwd: childAnchor })
  await provider.writeText(target, '# hello')
  const read = await provider.resolve('notes.md', { cwd: childAnchor })
  assert.equal(await provider.readText(read), '# hello')
  const { readdir } = await import('node:fs/promises')
  assert.deepEqual(await readdir(childAnchor), ['.dsh-workspace-vfs'])
})

await test('the parent reads the child through a delegated read-only target', async () => {
  const target = await provider.resolve(join(childAnchor, 'notes.md'), { cwd: parentAnchor })
  assert.equal(target.wsId, 'w-child')
  assert.equal(target.vpath, '/notes.md')
  assert.equal(target.readonly, true)
  assert.equal(await provider.readText(target), '# hello')
})

await test('a virtual path keeps the caller spelling, so a mixed-case mount resolves', async () => {
  // Regression: slicing the lower-cased copy of the path handed every consumer
  // "/mnt/_websession/..." and a mount named "_WebSession" stopped resolving
  // ("no such mount") even though the caller typed the right case.
  const { mkdir: mk, writeFile: wf } = await import('node:fs/promises')
  const share = join(base, 'Shared')
  await mk(share, { recursive: true })
  await wf(join(share, 'Doc.md'), '# doc')
  await svc.setMounts('w-child', [{ id: 'm1', name: 'Shared', hostPath: share, mode: 'read' }])
  const target = await provider.resolve(join(childAnchor, 'mnt', 'Shared', 'Doc.md'), { cwd: parentAnchor })
  assert.equal(target.wsId, 'w-child')
  assert.equal(target.vpath, '/mnt/Shared/Doc.md')
  assert.equal(target.readonly, true)
  assert.equal(await provider.readText(target), '# doc')
  await svc.setMounts('w-child', [])
})

await test('the child cannot read the parent', async () => {
  // An unreadable anchor is navigable but not readable: the child sees "not
  // found", never the parent's bytes.
  let caught
  try { await provider.resolve(join(parentAnchor, 'anything'), { cwd: childAnchor }) } catch (error) { caught = error }
  assert.ok(caught)
  assert.equal(caught.code, 'FS_NOT_FOUND')
})

await test('peer writes are refused', async () => {
  const target = await provider.resolve(join(childAnchor, 'notes.md'), { cwd: parentAnchor })
  let caught
  try { await provider.writeText(target, 'nope') } catch (error) { caught = error }
  assert.equal(caught.code, 'FS_PERMISSION_DENIED')
})

await test('commit publishes the overlay, rebases the diff and bumps the epoch', async () => {
  const result = await svc.commit('w-child')
  assert.equal(result.written, 1)
  assert.equal(result.skipped, 0)
  assert.equal(result.deleted, 0)
  assert.equal(result.epoch, 2)
  const { readFile } = await import('node:fs/promises')
  assert.equal(await readFile(join(childAnchor, 'notes.md'), 'utf8'), '# hello')
  // The overlay is the world's disk, not staging: the file stays readable.
  const read = await provider.resolve('notes.md', { cwd: childAnchor })
  assert.equal(await provider.readText(read), '# hello')
  // Nothing is pending any more, and committing again writes nothing.
  assert.deepEqual(await svc.diff('w-child'), { added: [], modified: [], deleted: [] })
  const again = await svc.commit('w-child')
  assert.equal(again.written, 0)
  assert.equal(again.skipped, 1)
  assert.equal(again.epoch, 3)
})

await test('pendingCounts lists the workspaces with uncommitted overlay changes', async () => {
  const created = await provider.resolve('pending.md', { cwd: childAnchor })
  await provider.writeText(created, 'p')
  const pending = await svc.pendingCounts()
  const row = pending.find(entry => entry.id === 'w-child')
  assert.ok(row, 'the dirty workspace is listed')
  assert.equal(row.added, 1)
  assert.equal(row.modified, 0)
  assert.equal(row.deleted, 0)
  assert.equal(row.total, 1)
  assert.equal(row.title, 'sub')
  await svc.commit('w-child')
  assert.equal((await svc.pendingCounts()).some(entry => entry.id === 'w-child'), false)
})

await test('commit applies a deletion to the anchor and clears its tombstone', async () => {
  const created = await provider.resolve('temp.txt', { cwd: childAnchor })
  await provider.writeText(created, 'temp')
  await svc.commit('w-child')
  const doomed = await provider.resolve('temp.txt', { cwd: childAnchor })
  await provider.deleteFile(doomed)
  assert.deepEqual((await svc.diff('w-child')).deleted, ['/temp.txt'])
  const result = await svc.commit('w-child')
  assert.equal(result.deleted, 1)
  const { readFile } = await import('node:fs/promises')
  let missing
  try { await readFile(join(childAnchor, 'temp.txt'), 'utf8') } catch (error) { missing = error.code }
  assert.equal(missing, 'ENOENT')
  assert.deepEqual((await svc.diff('w-child')).deleted, [])
})

await test('read-only sandbox policy refuses writes', async () => {
  const target = await provider.resolve('blocked.md', { cwd: childAnchor })
  let caught
  try { await provider.writeText(target, 'x', undefined, undefined, { mode: 'read-only' }) } catch (error) { caught = error }
  assert.equal(caught.code, 'FS_PERMISSION_DENIED')
})

await test('the filesystem advertises the deployment sandbox mode so the preset policy reaches writes', async () => {
  // Without the capability fact DSH's file tools pass no sandboxPolicy at all,
  // so a read-only permission preset would never fence a write.
  assert.equal(provider.sandboxMode, undefined)
  services.set('sandboxPolicy', { defaultMode: 'read-only' })
  assert.equal(provider.sandboxMode, 'read-only')
  const fenced = await provider.resolve('fenced.md', { cwd: childAnchor })
  let caught
  try { await provider.writeText(fenced, 'x', undefined, undefined, { mode: 'read-only' }) } catch (error) { caught = error }
  assert.equal(caught.code, 'FS_PERMISSION_DENIED')
  // A resolving service (the 0.3.0 shape) reports the same default, and a
  // writable default lets the tool layer's policy through.
  services.set('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  assert.equal(provider.sandboxMode, 'workspace-write')
  await provider.writeText(fenced, 'ok', undefined, undefined, { mode: 'workspace-write' })
  assert.equal(await provider.readText(fenced), 'ok')
  services.delete('sandboxPolicy')
  assert.equal(provider.sandboxMode, undefined)
})


await test('processPathFromHostPath maps absolute host paths into the execution world', async () => {
  const mapped = provider.processPathFromHostPath('D:\\Program Files\\DeepseekHarnessInstallDIR\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-ptc-runtime-node\\lib\\process.js')
  assert.equal(mapped, 'D:/Program Files/DeepseekHarnessInstallDIR/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js')
  assert.equal(provider.processPathFromHostPath('relative/path'), undefined)
})

await test('a host-backed target exposes its host path to subprocesses', async () => {
  const target = await provider.resolve('D:\\Windows\\win.ini', { cwd: parentAnchor })
  assert.ok(target.hostPath !== undefined)
  assert.equal(provider.processPath(target).replaceAll('\\', '/').toLowerCase(), 'd:/windows/win.ini')
  assert.equal(provider.fileUrl(target).toLowerCase(), 'file:///d:/windows/win.ini')
  assert.equal(provider.contains(target, target), true)
})

await test('a virtual target keeps its virtual process path', async () => {
  const target = await provider.resolve('fresh.md', { cwd: childAnchor })
  assert.equal(target.hostPath, undefined)
  assert.equal(provider.processPath(target).split(String.fromCharCode(92)).join('/').toLowerCase().endsWith('/proj/sub/fresh.md'), true)
})

await test('host-backed writes reach the disk', async () => {
  // Outside every workspace: the temp parent, so the probe does not depend on
  // any particular machine's layout.
  const outside = join(dirname(base), 'wsvfs-host-write-probe-' + String(process.pid) + '.txt')
  const target = await provider.resolve(outside, { cwd: parentAnchor })
  await provider.writeText(target, 'host write')
  const { readFile } = await import('node:fs/promises')
  assert.equal(await readFile(outside, 'utf8'), 'host write')
  await provider.deleteFile(target)
  await rm(outside, { force: true })
})

await test('a host-backed parent may read its virtual child when granted', async () => {
  await svc.store.mutate(db => { db.workspaces.legacy = { anchor: join(base, 'legacy'), host: true, title: 'legacy', mounts: [], grants: { canRead: [], readableBy: [] } } })
  assert.equal(svc.canRead('legacy', 'w-child'), false)
  await svc.grant('legacy', 'w-child')
  assert.equal(svc.canRead('legacy', 'w-child'), true)
  assert.equal(svc.canRead('w-child', 'legacy'), false)
})


await test('a workspace anchor is navigable but not readable', async () => {
  const anchorTarget = await provider.resolve(parentAnchor, { cwd: childAnchor })
  const info = await provider.stat(anchorTarget)
  assert.equal(info.type, 'directory')
  let caught
  try { await provider.listDir(anchorTarget) } catch (error) { caught = error }
  assert.equal(caught.code, 'FS_PERMISSION_DENIED')
})
await test('an adopted folder that already has files stays on the physical disk', async () => {
  // The sidebar's "physical disk create" picks an existing folder. Adopting it
  // as a virtual world would show an empty workspace and hide everything in it,
  // so content on disk wins over the "created after install" rule.
  const { mkdir: mk, writeFile: wf, readFile } = await import('node:fs/promises')
  const physical = join(base, 'picked-physical')
  await mk(physical, { recursive: true })
  await wf(join(physical, 'existing.md'), '# from disk')
  registryRows.push({ id: 'w-picked', path: physical, title: 'picked', createdAt: '2026-06-01T00:00:00.000Z' })
  const owner = await svc.workspaceForPath(physical)
  assert.equal(owner.wsId, 'w-picked')
  assert.equal(svc.store.get('w-picked').host, true)
  assert.equal(svc.store.get('w-picked').kind, 'passthrough')
  const target = await provider.resolve(join(physical, 'existing.md'), { cwd: physical })
  assert.ok(target.hostPath !== undefined, 'a host target exposes its host path')
  assert.equal(await provider.readText(target), '# from disk')
  await provider.writeText(target, '# changed on disk')
  assert.equal(await readFile(join(physical, 'existing.md'), 'utf8'), '# changed on disk')
})

await test('an adopted folder with nothing in it becomes a virtual world', async () => {
  const { mkdir: mk } = await import('node:fs/promises')
  const empty = join(base, 'picked-empty')
  await mk(empty, { recursive: true })
  registryRows.push({ id: 'w-empty', path: empty, title: 'empty', createdAt: '2026-06-01T00:00:00.000Z' })
  const owner = await svc.workspaceForPath(empty)
  assert.equal(owner.wsId, 'w-empty')
  assert.equal(svc.store.get('w-empty').host, false)
  assert.equal(svc.store.get('w-empty').kind, 'virtual')
  const target = await provider.resolve(join(empty, 'fresh.md'), { cwd: empty })
  assert.equal(target.hostPath, undefined)
})

await test('a read-only workspace refuses writes and keeps reading', async () => {
  await svc.setBaseAccess('w-child', 'read')
  assert.equal(svc.baseAccessOf('w-child'), 'read')
  assert.equal(svc.accessOf('w-child'), 'read')
  const readTarget = await provider.resolve('notes.md', { cwd: childAnchor })
  assert.equal(await provider.readText(readTarget), '# hello')
  const writeTarget = await provider.resolve('blocked-by-access.md', { cwd: childAnchor })
  let caught
  try { await provider.writeText(writeTarget, 'nope') } catch (error) { caught = error }
  assert.equal(caught.code, 'FS_PERMISSION_DENIED')
  assert.match(caught.message, /workspace access is read-only/)
  await svc.setBaseAccess('w-child', 'write')
  assert.equal(svc.accessOf('w-child'), 'write')
})

await test('a temporary deviation unwinds in order and expires with its session', async () => {
  // Lowering is free and pushes a frame.
  const down = await svc.switchAccess('w-child', 'read', { by: 'agent', sessionId: 's-turn-1', reason: 'testing' })
  assert.equal(down.kind, 'push')
  assert.equal(svc.accessOf('w-child'), 'read')
  assert.equal(svc.accessFramesOf('w-child').length, 1)
  // Asking for the base again pops the frame rather than stacking another.
  const back = await svc.switchAccess('w-child', 'write', { by: 'agent', sessionId: 's-turn-1' })
  assert.equal(back.kind, 'pop')
  assert.equal(svc.accessOf('w-child'), 'write')
  assert.equal(svc.accessFramesOf('w-child').length, 0)
  // A frame left over when its session's turn ends disappears.
  await svc.switchAccess('w-child', 'read', { by: 'agent', sessionId: 's-turn-2' })
  assert.equal(svc.accessOf('w-child'), 'read')
  const changed = await svc.expireSessionAccess('s-turn-2')
  assert.deepEqual(changed, ['w-child'])
  assert.equal(svc.accessOf('w-child'), 'write')
})

await test('raising above the base needs approval', async () => {
  await svc.setBaseAccess('w-child', 'read')
  const denied = await svc.switchAccess('w-child', 'write', { by: 'agent', sessionId: 's-turn-3' })
  assert.equal(denied.ok, false)
  assert.equal(denied.needsApproval, true)
  assert.equal(svc.accessOf('w-child'), 'read')
  const approved = await svc.switchAccess('w-child', 'write', { by: 'agent', sessionId: 's-turn-3', approved: true })
  assert.equal(approved.ok, true)
  assert.equal(approved.kind, 'push')
  assert.equal(svc.accessOf('w-child'), 'write')
  // ... and still ends with the turn.
  await svc.expireSessionAccess('s-turn-3')
  assert.equal(svc.accessOf('w-child'), 'read')
  await svc.setBaseAccess('w-child', 'write')
  assert.equal(svc.accessOf('w-child'), 'write')
})

console.log('service handover')

await test('a live handover refuses with a restart hint instead of a duplicate service', async () => {
  class SandboxedFileSystem {}
  class SandboxPwshExecutor {}
  const occupied = {
    get(name) {
      if (name === 'fs') return new SandboxedFileSystem()
      if (name === 'shell') return new SandboxPwshExecutor()
      return undefined
    },
    provide() {},
    logger: { warn() {} },
  }
  const wantsRestart = holder => (error) => error.message.includes(holder) && error.message.includes('Restart DSH')
  // Hot enable: the stock provider still holds the key, so publishing would be a
  // duplicate service. The guard names the holder and the remedy.
  assert.throws(() => applyFs(occupied), wantsRestart('SandboxedFileSystem'))
  assert.throws(() => applyShell(occupied), wantsRestart('SandboxPwshExecutor'))
  // A free key publishes normally.
  const free = { get() { return undefined }, provide() {}, logger: { warn() {} } }
  applyFs(free)
  applyShell(free)
})

console.log('workspace policy')

await test('a hidden path reads as absent and disappears from listings', async () => {
  const target = await provider.resolve('secret.md', { cwd: childAnchor })
  await provider.writeText(target, 'top secret')
  await svc.setPolicy('w-child', { hidePaths: ['/secret*'] })
  let caught
  try { await provider.resolve('secret.md', { cwd: childAnchor }) } catch (error) { caught = error }
  assert.ok(caught, 'a hidden path must fail to resolve')
  assert.equal(caught.code, 'FS_NOT_FOUND')
  const root = await provider.resolve('.', { cwd: childAnchor })
  const names = (await provider.listDir(root)).map(entry => entry.name)
  assert.ok(!names.includes('secret.md'), 'a hidden name must not be listed')
  assert.ok(names.includes('notes.md'))
  // A hidden access leaves an audit record, without changing the answer.
  const { readFile } = await import('node:fs/promises')
  await new Promise(resolve => setTimeout(resolve, 50))
  const auditText = await readFile(svc.audit.file, 'utf8')
  assert.ok(auditText.includes('policy-hidden'), 'a hidden access is audited')
  await svc.setPolicy('w-child', {})
})

await test('a child workspace inherits the parent policy and cannot widen it', async () => {
  await svc.setPolicy('w-parent', { denyCommands: ['rm*'] })
  assert.deepEqual(svc.effectivePolicyOf('w-child').denyCommands, ['rm*'])
  assert.deepEqual(svc.effectivePolicyOf('w-parent').denyCommands, ['rm*'])
  await svc.setPolicy('w-parent', {})
  assert.deepEqual(svc.effectivePolicyOf('w-child').denyCommands, [])
})

await test('a denied command fails before running and is audited', async () => {
  await svc.setPolicy('w-child', { denyCommands: ['cat*'] })
  const shell = new WorkspaceShell(ctx)
  const execution = await shell.execute(shell.resolve({ command: 'cat notes.md', workdir: childAnchor }))
  const result = await execution.result()
  assert.equal(result.exitCode, 126)
  assert.match(result.stderr.text, /denied by workspace policy/)
  assert.equal(result.stdout.text, '')
  await svc.setPolicy('w-child', {})
})

await test('the shell hides policy-hidden paths too', async () => {
  await svc.setPolicy('w-child', { hidePaths: ['*.env'] })
  const visible = await provider.resolve('visible.txt', { cwd: childAnchor })
  await provider.writeText(visible, 'visible')
  const world = await svc.worldFor('w-child')
  await world.writeText('/hidden.env', 'secret')
  const shell = new WorkspaceShell(ctx)
  const listing = await (await shell.execute(shell.resolve({ command: 'ls', workdir: childAnchor }))).result()
  assert.equal(listing.stdout.text.includes('hidden.env'), false)
  assert.ok(listing.stdout.text.includes('visible.txt'))
  const cat = await (await shell.execute(shell.resolve({ command: 'cat hidden.env', workdir: childAnchor }))).result()
  assert.notEqual(cat.exitCode, 0)
  assert.equal(cat.stdout.text, '')
  await svc.setPolicy('w-child', {})
})

await test('a session policy frame narrows only until the turn ends', async () => {
  await svc.narrowPolicy('w-child', { denyCommands: ['rm*'] }, { sessionId: 's-narrow', reason: 'testing' })
  assert.deepEqual(svc.effectivePolicyOf('w-child').denyCommands, ['rm*'])
  assert.equal(svc.policyFramesOf('w-child').length, 1)
  // A second frame can add restrictions but never remove the first one.
  await svc.narrowPolicy('w-child', { hidePaths: ['*.env'] }, { sessionId: 's-narrow' })
  assert.deepEqual(svc.effectivePolicyOf('w-child').denyCommands, ['rm*'])
  const changed = await svc.expireSessionPolicy('s-narrow')
  assert.deepEqual(changed, ['w-child'])
  assert.deepEqual(svc.effectivePolicyOf('w-child').denyCommands, [])
  assert.equal(svc.policyFramesOf('w-child').length, 0)
})

await test('a command denial and an approval request enter the ledger', async () => {
  await svc.setPolicy('w-child', { denyCommands: ['cat*'] })
  const shell = new WorkspaceShell(ctx)
  await (await shell.execute(shell.resolve({ command: 'cat notes.md', workdir: childAnchor }))).result()
  const denied = svc.listDecisions({ wsId: 'w-child', status: 'denied' })
  assert.ok(denied.some(entry => entry.kind === 'command-denied' && entry.detail.command === 'cat notes.md'))
  const pending = svc.recordDecision({ kind: 'access-raise', wsId: 'w-child', sessionId: 's-ledger', status: 'pending', detail: { mode: 'write' } })
  assert.equal(svc.listDecisions({ status: 'pending' }).length, 1)
  const answered = await svc.answerDecision(pending.id, true, { by: 'user' })
  assert.equal(answered.status, 'approved')
  await svc.setPolicy('w-child', {})
})

await test('a mount injects its credentials only inside that mount', async () => {
  const { mkdir: mk, writeFile: wf, readFile } = await import('node:fs/promises')
  const mountDir = join(base, 'mounted-cred')
  await mk(mountDir, { recursive: true })
  await wf(join(mountDir, 'readme.txt'), 'm')
  await svc.setMounts('w-child', [{ id: 'm-cred', name: 'credentials', hostPath: mountDir, mode: 'read', env: { DSH_MOUNT_TOKEN: 'tok-123' } }])
  const shell = new WorkspaceShell(ctx)
  const inside = await (await shell.execute(shell.resolve({ command: 'cd /mnt/credentials; node -e "process.stdout.write(String(process.env.DSH_MOUNT_TOKEN))"', workdir: childAnchor }))).result()
  assert.equal(inside.exitCode, 0, inside.stderr.text)
  assert.equal(inside.stdout.text, 'tok-123')
  const outside = await (await shell.execute(shell.resolve({ command: 'node -e "process.stdout.write(String(process.env.DSH_MOUNT_TOKEN))"', workdir: childAnchor }))).result()
  assert.equal(outside.stdout.text, 'undefined')
  // A command that quotes the value still runs, but the audit redacts it.
  const quoted = await (await shell.execute(shell.resolve({ command: 'cd /mnt/credentials; node -e "process.stdout.write(String(\'tok-123\'))"', workdir: childAnchor }))).result()
  assert.equal(quoted.stdout.text, 'tok-123')
  // The audit records the key, never the value.
  const auditText = await readFile(svc.audit.file, 'utf8')
  assert.ok(auditText.includes('"credentialKeys":["DSH_MOUNT_TOKEN"]'))
  assert.ok(!auditText.includes('tok-123'), 'credential values must not reach the audit log')
  await svc.setMounts('w-child', [])
})

console.log('shell executor')

await test('a builtin runs against the workspace world', async () => {
  const shell = new WorkspaceShell(ctx)
  assert.equal(shell.sandboxMode, undefined)
  const execution = await shell.execute(shell.resolve({ command: 'echo hello', workdir: childAnchor }))
  assert.equal(execution.status, 'completed')
  assert.equal(execution.exitCode, 0)
  const result = await execution.result()
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout.text, 'hello\n')
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
})

await test('an allowlisted binary runs in the controlled runner', async () => {
  const shell = new WorkspaceShell(ctx)
  const execution = await shell.execute(shell.resolve({ command: 'node -e "console.log(\'from-node\')"', workdir: childAnchor }))
  const result = await execution.result()
  assert.equal(result.exitCode, 0, result.stderr.text)
  assert.match(result.stdout.text, /from-node/)
  // No OS sandbox yet: the runner reports the workspace as unconfined.
  assert.equal(execution.unconfined, true)
})

await test('the environment is a policy: a host secret is not inherited', async () => {
  const previous = process.env.DSH_TEST_LEAK
  process.env.DSH_TEST_LEAK = 'leak'
  try {
    const shell = new WorkspaceShell(ctx)
    const execution = await shell.execute(shell.resolve({
      command: 'node -e "console.log(process.env.DSH_TEST_LEAK ?? \'scrubbed\')"',
      workdir: childAnchor,
    }))
    const result = await execution.result()
    assert.equal(result.stdout.text.trim(), 'scrubbed')
  } finally {
    if (previous === undefined) delete process.env.DSH_TEST_LEAK
    else process.env.DSH_TEST_LEAK = previous
  }
})

await test('the handle drains its output once for background readers', async () => {
  const shell = new WorkspaceShell(ctx)
  const execution = await shell.execute(shell.resolve({ command: 'echo drain', workdir: childAnchor }))
  const first = execution.readOutput()
  assert.match(first.delta, /drain/)
  assert.equal(execution.readOutput().delta, '')
})

await test('an unowned working directory is refused, not run on the host', async () => {
  const shell = new WorkspaceShell(ctx)
  const execution = await shell.execute(shell.resolve({ command: 'echo escaped', workdir: join(base, 'outside') }))
  const result = await execution.result()
  assert.equal(result.exitCode, 2)
  assert.match(result.stderr.text, /no workspace owns the working directory/)
  assert.equal(result.stdout.text, '')
})

await test('the preset PowerShell tool is denied in every agent scope', async () => {
  // The agent preset registers tool-pwsh in the preset scope, which a profile
  // patch cannot disable; the POSIX workspace shell therefore denies it per
  // agent. That scope-local restriction hides the ancestor tool only.
  const restricitions = []
  const events = new Map()
  const pluginCtx = {
    get: () => undefined,
    provide: () => {},
    logger: { warn() {} },
    on(event, handler) { events.set(event, handler) },
  }
  applyShell(pluginCtx)
  await events.get('agent/created')({ agent: { id: 'a1', ctx: { tools: { restrict(filter) { restricitions.push(filter) } } } } })
  assert.deepEqual(restricitions, [{ deny: ['pwsh'] }])
  // A composition without that tool answers "unknown tool": tolerated.
  await events.get('agent/created')({ agent: { id: 'a2', ctx: { tools: { restrict() { throw new Error('tool "pwsh" is not known') } } } } })
  assert.equal(restricitions.length, 1)
})

await test('the advertised sandbox mode follows the provider, not the preset', async () => {
  const bare = new WorkspaceShell(ctx)
  assert.equal(bare.sandboxMode, undefined)
  services.set('sandbox', { confine: async () => undefined })
  services.set('sandboxPolicy', { defaultMode: 'danger-full-access' })
  const confined = new WorkspaceShell(ctx)
  assert.equal(confined.sandboxMode, 'workspace-write')
  services.delete('sandbox')
  assert.equal(new WorkspaceShell(ctx).sandboxMode, undefined)
  services.delete('sandboxPolicy')
})

await test('spill finds the producing workspace through sessions.get on both host shapes', async () => {
  const store = new WorkspaceSpillStore(ctx)
  // 0.3.0: sessions.get() answers the Session itself, so the header is `.header`.
  services.set('sessions', { get: () => ({ header: { id: 's-spill', cwd: childAnchor } }) })
  const persisted = await store.saveText({ owner: { sessionId: 's-spill' }, source: {}, suggestedName: 'big-result.txt', content: 'x'.repeat(64) })
  assert.doesNotMatch(persisted.retrievalHint, /not persisted/)
  const world = await svc.worldFor('w-child')
  assert.equal(await world.readText(persisted.locator), 'x'.repeat(64))
  // Earlier builds wrapped the Session as `.session`; the same lookup must work.
  services.set('sessions', { get: () => ({ session: { header: { id: 's-spill', cwd: childAnchor } } }) })
  const legacy = await store.saveText({ owner: { sessionId: 's-spill' }, source: {}, suggestedName: 'legacy.txt', content: 'y' })
  assert.doesNotMatch(legacy.retrievalHint, /not persisted/)
  // No sessions service at all keeps the honest fallback.
  services.delete('sessions')
  const unowned = await store.saveText({ owner: { sessionId: 's-none' }, source: {}, suggestedName: 'u.txt', content: 'z' })
  assert.match(unowned.retrievalHint, /not persisted/)
})

await test('the overlay quota refuses a write that would cross the cap and reports usage', async () => {
  const quietCtx = { get() { return undefined }, provide() {}, logger: { warn() {}, info() {} } }
  const tight = new WorkspaceVfs(quietCtx, { root: join(base, 'storage-tight'), quota: { maxBytes: 8 } })
  await tight.ready
  const id = await tight.register({ anchor: join(base, 'tight-anchor') })
  const world = await tight.worldFor(id)
  await world.writeText('/small.txt', 'abc')
  const usage = await tight.usageOf(id)
  assert.equal(usage.bytes, 3)
  assert.equal(usage.maxBytes, 8)
  let caught
  try { await world.writeText('/big.txt', 'x'.repeat(10)) } catch (error) { caught = error }
  assert.ok(caught, 'a write over the cap must fail')
  assert.equal(caught.code, 'ENOSPC')
})

await rm(base, { recursive: true, force: true })
console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) { for (const f of failures) console.error('FAILED: ' + f.name + '\n' + f.error.stack); process.exitCode = 1 }
