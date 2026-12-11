import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { World } from '../lib/vfs.js'
import { Runner, RunnerError } from '../lib/runner.js'

let passed = 0, failed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name) }
  catch (error) { failed++; failures.push({ name, error }); console.log('  FAIL ' + name + ' :: ' + error.message) }
}
const base = await mkdtemp(join(tmpdir(), 'wsvfs-runner-'))
const pluginRoot = join(base, 'storage')
const store = new Store(pluginRoot)
await store.load()
const anchor = join(base, 'anchor')
await mkdir(anchor, { recursive: true })
await store.mutate(db => { db.workspaces.w = { anchor, title: 'w', mounts: [], grants: { canRead: [], readableBy: [] } } })
const notes = []
const runner = new Runner({ pluginRoot, binaries: ['node'], timeoutMs: 10000, audit: { log: async r => { notes.push(r) } } })
const world = new World({ wsId: 'w', entry: store.get('w'), pluginRoot, store })

await test('runs a real binary and writes changes back to the overlay only', async () => {
  await world.writeText('/input.txt', 'seed')
  const result = await runner.run({ world, wsId: 'w', argv: ['node', '-e', "require('fs').writeFileSync('out.txt','made'); require('fs').writeFileSync('input.txt','rewritten')"], cwd: '/' })
  assert.equal(result.exitCode, 0)
  assert.equal(await world.readText('/out.txt'), 'made')
  assert.equal(await world.readText('/input.txt'), 'rewritten')
  assert.deepEqual(await readdir(anchor), [])
  assert.deepEqual(result.changed.sort(), ['/input.txt', '/out.txt'])
})
await test('scratch directory is removed after the run', async () => {
  const scratch = join(pluginRoot, 'scratch', 'w')
  const entries = await readdir(scratch).catch(() => [])
  assert.deepEqual(entries, [])
})
await test('refuses binaries outside the allowlist', async () => {
  let caught
  try { await runner.run({ world, wsId: 'w', argv: ['python', '-c', 'print(1)'], cwd: '/' }) } catch (error) { caught = error }
  assert.ok(caught instanceof RunnerError)
  assert.equal(caught.code, 'ENOTALLOWED')
})
await test('propagates deletions', async () => {
  await world.writeText('/gone.txt', 'x')
  const result = await runner.run({ world, wsId: 'w', argv: ['node', '-e', "require('fs').unlinkSync('gone.txt')"], cwd: '/' })
  assert.equal(result.exitCode, 0)
  assert.equal(await world.stat('/gone.txt'), undefined)
  assert.deepEqual(result.deleted, ['/gone.txt'])
})
await test('timeout kills the child and still cleans up', async () => {
  const result = await runner.run({ world, wsId: 'w', argv: ['node', '-e', 'setTimeout(() => {}, 60000)'], cwd: '/', timeoutMs: 700 })
  assert.equal(result.timedOut, true)
  assert.equal(result.exitCode, 124)
  const scratch = join(pluginRoot, 'scratch', 'w')
  const entries = await readdir(scratch).catch(() => [])
  assert.deepEqual(entries, [])
})
await test('scrubbed env drops secrets', async () => {
  process.env.MY_SECRET_TOKEN = 'leak'
  const result = await runner.run({ world, wsId: 'w', argv: ['node', '-e', "process.stdout.write(String(process.env.MY_SECRET_TOKEN) + '|' + String(process.env.PATH !== undefined))"], cwd: '/' })
  assert.equal(result.stdout.startsWith('undefined|true'), true)
  delete process.env.MY_SECRET_TOKEN
})
await test('audit records the run', async () => {
  assert.ok(notes.some(n => n.kind === 'runner-run'))
  assert.ok(notes.some(n => n.unconfined === true))
})

await rm(base, { recursive: true, force: true })
console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) { for (const f of failures) console.error('FAILED: ' + f.name + '\n' + f.error.stack); process.exitCode = 1 }
