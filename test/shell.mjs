import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { World } from '../lib/vfs.js'
import { VirtualShell } from '../lib/shell.js'

let passed = 0, failed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ok   ' + name) }
  catch (error) { failed++; failures.push({ name, error }); console.log('  FAIL ' + name + ' :: ' + error.message) }
}

const base = await mkdtemp(join(tmpdir(), 'wsvfs-shell-'))
const store = new Store(join(base, 'storage'))
await store.load()
await store.mutate(db => { db.workspaces.w = { anchor: join(base, 'anchor'), title: 'w', mounts: [], grants: { canRead: [], readableBy: [] } } })
const world = new World({ wsId: 'w', entry: store.get('w'), pluginRoot: join(base, 'storage'), store })
const shell = new VirtualShell(world, { runnerBinaries: ['git', 'node'] })

await test('echo and pwd', async () => {
  assert.equal((await shell.run('echo hi')).stdout, 'hi\n')
  assert.equal((await shell.run('pwd')).stdout, '/\n')
})
await test('mkdir, cd and ls', async () => {
  await shell.run('mkdir -p proj/src')
  assert.equal((await shell.run('cd proj')).cwd, '/proj')
  assert.deepEqual((await shell.run('ls', { cwd: '/proj' })).stdout.trim().split('\n'), ['src/'])
})
await test('redirection writes into the overlay', async () => {
  await shell.run('echo first > a.txt')
  assert.equal(await world.readText('/a.txt'), 'first\n')
  await shell.run('echo second >> a.txt')
  assert.equal(await world.readText('/a.txt'), 'first\nsecond\n')
})
await test('cat and pipes', async () => {
  assert.equal((await shell.run('cat a.txt')).stdout, 'first\nsecond\n')
  assert.equal((await shell.run('cat a.txt | wc -l')).stdout.trim(), '2')
  assert.equal((await shell.run('cat a.txt | grep second')).stdout, 'second\n')
})
await test('grep exit code reflects no match', async () => {
  const hit = await shell.run('grep nope a.txt')
  assert.equal(hit.exitCode, 1)
  const miss = await shell.run('grep second a.txt')
  assert.equal(miss.exitCode, 0)
})
await test('find by name', async () => {
  await shell.run('mkdir -p proj/src/deep')
  await shell.run('touch proj/src/deep/x.js')
  assert.deepEqual((await shell.run('find /proj -name x.js')).stdout.trim(), '/proj/src/deep/x.js')
})
await test('mv, cp and rm -r', async () => {
  await shell.run('cp a.txt copy.txt')
  assert.equal(await world.readText('/copy.txt'), 'first\nsecond\n')
  await shell.run('mv copy.txt moved.txt')
  assert.equal(await world.stat('/copy.txt'), undefined)
  assert.equal(await world.readText('/moved.txt'), 'first\nsecond\n')
  await shell.run('rm -rf proj')
  assert.equal(await world.stat('/proj'), undefined)
})
await test('unknown commands surface their argv', async () => {
  const result = await shell.run('git status')
  assert.deepEqual(result.unknown, ['git', 'status'])
})
await test('operator short circuiting', async () => {
  assert.equal((await shell.run('false && echo no')).stdout, '')
  assert.equal((await shell.run('false || echo yes')).stdout, 'yes\n')
  assert.equal((await shell.run('echo a; echo b')).stdout, 'a\nb\n')
})
await test('stderr redirection', async () => {
  await shell.run('cat missing.txt 2> err.log')
  const text = await world.readText('/err.log')
  assert.match(text, /[Nn]o such file/)
})
await test('which knows builtins and runner binaries', async () => {
  assert.equal((await shell.run('which cat')).stdout.trim(), '/bin/cat')
  assert.equal((await shell.run('which git')).stdout.trim(), '/opt/runner/git')
})

await rm(base, { recursive: true, force: true })
console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) { for (const f of failures) console.error('FAILED: ' + f.name + '\n' + f.error.stack); process.exitCode = 1 }
