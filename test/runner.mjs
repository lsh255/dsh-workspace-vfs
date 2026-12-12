import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { World } from '../lib/vfs.js'
import { Runner, RunnerError, scrubbedEnv } from '../lib/runner.js'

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

await test('the host environment is an allowlist, not a denylist', async () => {
  // A credential does not have to be named KEY/TOKEN/SECRET to be a secret;
  // anything outside the allowlist must be denied by omission.
  process.env.DSH_TEST_LEAK = 'leak'
  try {
    const result = await runner.run({ world, wsId: 'w', argv: ['node', '-e', "process.stdout.write(String(process.env.DSH_TEST_LEAK))"], cwd: '/' })
    assert.equal(result.stdout, 'undefined')
    assert.equal(scrubbedEnv({ PATH: 'p', DSH_TEST_LEAK: 'x' }).DSH_TEST_LEAK, undefined)
    assert.equal(scrubbedEnv({ PATH: 'p', DSH_ALLOWED_X: 'ok' }, ['DSH_ALLOWED_X']).DSH_ALLOWED_X, 'ok')
  } finally {
    delete process.env.DSH_TEST_LEAK
  }
})

await test('a per-run extraEnv entry is the explicit way in', async () => {
  const result = await runner.run({
    world,
    wsId: 'w',
    argv: ['node', '-e', "process.stdout.write(String(process.env.DSH_EXTRA_X))"],
    cwd: '/',
    extraEnv: { DSH_EXTRA_X: 'injected' },
  })
  assert.equal(result.stdout, 'injected')
})

await test('a sandbox wrapper replaces the argv and the run is audited as confined', async () => {
  const calls = []
  const records = []
  const contained = new Runner({
    pluginRoot,
    binaries: ['node'],
    timeoutMs: 10000,
    confine: async (argv, policy) => {
      calls.push({ argv, policy })
      // A stand-in for the ACL restricted-token runner: a new program that
      // proves the wrapper replaced the original argv.
      return {
        argv: [process.execPath, '-e', 'process.stdout.write("wrapped")', ...argv],
        enforcement: 'partial',
        denialSignatures: ['access is denied'],
        runnerFailureRules: [],
      }
    },
    audit: { log: async record => { records.push(record) } },
  })
  const result = await contained.run({ world, wsId: 'w', argv: ['node', '--version'], cwd: '/' })
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'wrapped')
  assert.equal(result.unconfined, false)
  assert.equal(result.sandbox.denied, false)
  assert.equal(result.sandbox.mode, 'workspace-write')
  assert.equal(result.sandbox.enforcement, 'partial')
  assert.deepEqual(calls[0].argv, ['node', '--version'])
  assert.equal(calls[0].policy.mode, 'workspace-write')
  assert.ok(calls[0].policy.workspaceRoot.includes('run-'), 'the scratch work dir is the writable root')
  assert.ok(records.some(record => record.kind === 'runner-run' && record.sandbox !== undefined && record.sandbox.denied === false))
})

await test('a confinement denial is reported as denied, not as a runner failure', async () => {
  const denied = new Runner({
    pluginRoot,
    binaries: ['node'],
    timeoutMs: 10000,
    confine: async () => ({
      argv: [process.execPath, '-e', 'process.stderr.write("Access is denied.");process.exit(1)'],
      enforcement: 'partial',
      denialSignatures: ['access is denied'],
      runnerFailureRules: [{ allowedExitCodes: [127], fatalSignatures: ['windows-acl-run: '] }],
    }),
  })
  const result = await denied.run({ world, wsId: 'w', argv: ['node', '--version'], cwd: '/' })
  assert.equal(result.exitCode, 1)
  assert.equal(result.sandbox.denied, true)
  assert.equal(result.sandbox.runnerFailed, undefined)
})

await test('a failed sandbox runner is reported as runnerFailed', async () => {
  const broken = new Runner({
    pluginRoot,
    binaries: ['node'],
    timeoutMs: 10000,
    confine: async () => ({
      argv: [process.execPath, '-e', 'process.stderr.write("windows-acl-run: cannot start\\n");process.exit(127)'],
      enforcement: 'partial',
      denialSignatures: ['access is denied'],
      runnerFailureRules: [{ allowedExitCodes: [127], fatalSignatures: ['windows-acl-run: '] }],
    }),
  })
  const result = await broken.run({ world, wsId: 'w', argv: ['node', '--version'], cwd: '/' })
  assert.equal(result.exitCode, 127)
  assert.equal(result.sandbox.runnerFailed, true)
  assert.equal(result.sandbox.denied, false)
})

await test('an unavailable sandbox falls back to an unconfined run and says so', async () => {
  const records = []
  const broken = new Runner({
    pluginRoot,
    binaries: ['node'],
    timeoutMs: 10000,
    confine: async () => { throw new Error('runner cannot start') },
    audit: { log: async record => { records.push(record) } },
  })
  const result = await broken.run({ world, wsId: 'w', argv: ['node', '--version'], cwd: '/' })
  assert.equal(result.exitCode, 0)
  assert.equal(result.unconfined, true)
  assert.equal(result.sandbox, undefined)
  assert.ok(records.some(record => record.kind === 'sandbox-unavailable'))
})

await test('requireSandbox fails closed instead of running unconfined', async () => {
  const strict = new Runner({
    pluginRoot,
    binaries: ['node'],
    timeoutMs: 10000,
    confine: async () => { throw new Error('runner cannot start') },
    requireSandbox: true,
  })
  let caught
  try { await strict.run({ world, wsId: 'w', argv: ['node', '--version'], cwd: '/' }) } catch (error) { caught = error }
  assert.ok(caught, 'a required sandbox must reject the run')
  assert.equal(caught.code, 'SANDBOX_UNAVAILABLE')
})

await test('danger-full-access skips the wrapper by design', async () => {
  let calls = 0
  const open = new Runner({
    pluginRoot,
    binaries: ['node'],
    timeoutMs: 10000,
    confine: async () => { calls++; return undefined },
  })
  const result = await open.run({ world, wsId: 'w', argv: ['node', '--version'], cwd: '/', sandboxMode: 'danger-full-access' })
  assert.equal(result.exitCode, 0)
  assert.equal(calls, 0)
  assert.equal(result.unconfined, true)
})
await test('concurrent runs queue behind maxConcurrent', async () => {
  const limited = new Runner({ pluginRoot, binaries: ['node'], timeoutMs: 20000, maxConcurrent: 1 })
  const started = Date.now()
  const [first, second] = await Promise.all([
    limited.run({ world, wsId: 'w', argv: ['node', '-e', 'setTimeout(() => {}, 200)'], cwd: '/' }),
    limited.run({ world, wsId: 'w', argv: ['node', '-e', 'setTimeout(() => {}, 200)'], cwd: '/' }),
  ])
  assert.equal(first.exitCode, 0)
  assert.equal(second.exitCode, 0)
  assert.ok(Date.now() - started >= 350, 'two 200ms runs on one slot cannot overlap')
})

await test('audit records the run', async () => {
  assert.ok(notes.some(n => n.kind === 'runner-run'))
  assert.ok(notes.some(n => n.unconfined === true))
})

await rm(base, { recursive: true, force: true })
console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) { for (const f of failures) console.error('FAILED: ' + f.name + '\n' + f.error.stack); process.exitCode = 1 }
