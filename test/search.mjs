/**
 * glob and grep: registered in the agent scope and served from the virtual world.
 *
 * The regression this file guards is the one in ARCHITECTURE §14: the agent
 * preset registers its ripgrep-backed search in the preset scope, and scoped
 * registrations shadow globals. A plugin that only registers globally is
 * therefore never called. These tests run the plugin's real `apply()` against a
 * real `WorkspaceVfs` + `WorkspaceFileSystem` and assert both the registration
 * path and the `execute()` behaviour.
 */
import assert from 'node:assert/strict'
import { mkdtemp, stat, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceVfs } from '../index.js'
import { WorkspaceFileSystem } from '../plugin/fs.js'
import { apply as applySearch } from '../plugin/tools-search.js'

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

const base = await mkdtemp(join(tmpdir(), 'wsvfs-search-'))
const services = new Map()
const ctx = {
  get(name) { return services.get(name) },
  provide(name, value) { services.set(name, value) },
  logger: { warn() {}, info() {} },
}

const svc = new WorkspaceVfs(ctx, { root: join(base, 'storage') })
ctx.provide('workspaceVfs', svc)
await svc.ready

const parentAnchor = join(base, 'proj')
const childAnchor = join(parentAnchor, 'child')
await svc.register({ id: 'w-parent', anchor: parentAnchor, title: 'proj' })
await svc.register({ id: 'w-child', anchor: childAnchor, title: 'child', parentId: 'w-parent' })

const provider = new WorkspaceFileSystem(ctx, {})
ctx.provide('fs', provider)

/** Write through the seam, so the bytes live in the child's overlay. */
async function writeVirtual(relative, content) {
  const target = await provider.resolve(relative, { cwd: childAnchor })
  await provider.writeText(target, content)
}

await writeVirtual('notes.md', '# hello\nworld\n')
await writeVirtual('src/app.js', "export const greeting = 'hello'\n")
// A physical file INSIDE the child's own anchor subtree: a host-path search
// finds it, a virtual world must not (the anchor is a marker-only directory).
await writeFile(join(childAnchor, 'leak.txt'), 'this file is not part of the world\n')
await writeFile(join(parentAnchor, 'secret.txt'), 'parent-only\n')

/** One plugin installation, with the registration paths recorded. */
function harness() {
  const registered = { global: [], scoped: [] }
  const handlers = new Map()
  const pluginCtx = {
    fs: provider,
    get(name) { return name === 'fs' ? provider : undefined },
    logger: { warn() {} },
    on(event, handler) { handlers.set(event, handler) },
    tools: { register(definition) { registered.global.push(definition) } },
  }
  return { registered, handlers, pluginCtx }
}

/** An Agent-shaped payload whose scoped tools land in `registered`. */
function agentOf(registered, id = 's1') {
  return {
    id,
    ctx: { tools: { register(definition) { registered.scoped.push(definition) } } },
  }
}

function definitionNamed(definitions, name) {
  const found = definitions.find(definition => definition.name === name)
  assert.ok(found, 'expected a "' + name + '" definition, got: ' + definitions.map(d => d.name).join(', '))
  return found
}

function execAt(cwd) {
  return { agent: { id: 's1', session: { header: { cwd } } }, signal: undefined }
}

const { registered, handlers, pluginCtx } = harness()
applySearch(pluginCtx)

await test('apply registers glob and grep globally', async () => {
  assert.deepEqual(registered.global.map(definition => definition.name).sort(), ['glob', 'grep'])
  for (const definition of registered.global) {
    assert.equal(typeof definition.execute, 'function')
    assert.equal(typeof definition.output.render, 'function')
  }
})

await test('an agent is created with the two tools in its own scope', async () => {
  assert.equal(registered.scoped.length, 0)
  await handlers.get('agent/created')({ agent: agentOf(registered), source: 'user' })
  assert.deepEqual(registered.scoped.map(definition => definition.name).sort(), ['glob', 'grep'])
})

await test('the scoped glob lists overlay files relative to the caller', async () => {
  const glob = definitionNamed(registered.scoped, 'glob')
  const output = await glob.execute({ pattern: '**/*.md' }, execAt(childAnchor))
  assert.deepEqual(output.split('\n'), ['notes.md'])
})

await test('the scoped glob never names a host path or a file outside the world', async () => {
  // THE regression: the preset's ripgrep walks the anchor on disk and returns
  // absolute host paths, which both leaks sibling files and cannot be fed back
  // to ctx.fs. A virtual walk sees only overlay bytes and relative paths, so
  // even a file that physically sits in the anchor subtree stays invisible.
  const glob = definitionNamed(registered.scoped, 'glob')
  const output = await glob.execute({ pattern: '**/*.txt' }, execAt(childAnchor))
  const hits = output === 'No files matched.' ? [] : output.split('\n')
  assert.deepEqual(hits, [])
  assert.equal((await stat(join(childAnchor, 'leak.txt'))).isFile(), true, 'the disk file exists; the world just does not project it')
  assert.ok(!/[A-Za-z]:[\\/]/.test(output), 'no drive-letter paths: ' + output)
  assert.ok(!output.includes(base), 'no absolute host path: ' + output)
})

await test('path ".." stays inside the workspace', async () => {
  const glob = definitionNamed(registered.scoped, 'glob')
  const output = await glob.execute({ pattern: '**/*.txt', path: '..' }, execAt(childAnchor))
  assert.ok(!output.includes('secret.txt'), 'the parent anchor file leaked: ' + output)
})

await test('the scoped grep reports file:line: text hits', async () => {
  const grep = definitionNamed(registered.scoped, 'grep')
  const output = await grep.execute({ pattern: 'hello' }, execAt(childAnchor))
  const hits = output.split('\n')
  assert.ok(hits.includes('notes.md:1: # hello'), output)
  assert.ok(hits.includes('src/app.js:1: export const greeting = \'hello\''), output)
})

await test('grep include filters by file name', async () => {
  const grep = definitionNamed(registered.scoped, 'grep')
  const output = await grep.execute({ pattern: 'hello', include: '*.md' }, execAt(childAnchor))
  assert.deepEqual(output.split('\n'), ['notes.md:1: # hello'])
})

await test('grep reports an invalid regular expression instead of throwing raw', async () => {
  const grep = definitionNamed(registered.scoped, 'grep')
  await assert.rejects(grep.execute({ pattern: '(' }, execAt(childAnchor)), /invalid regular expression/)
})

await test('a global collision keeps the other tool and still registers per agent', async () => {
  const collided = { global: [], scoped: [] }
  const handlers2 = new Map()
  const took = new Set()
  const pluginCtx2 = {
    fs: provider,
    get() { return undefined },
    logger: { warn() {} },
    on(event, handler) { handlers2.set(event, handler) },
    tools: {
      register(definition) {
        if (took.has(definition.name)) throw new Error('tool "' + definition.name + '" is already registered in this scope')
        took.add(definition.name)
        collided.global.push(definition)
      },
    },
  }
  // Pretend somebody already took `glob` in our layer.
  took.add('glob')
  applySearch(pluginCtx2)
  assert.deepEqual(collided.global.map(definition => definition.name), ['grep'])
  await handlers2.get('agent/created')({ agent: agentOf(collided), source: 'resume' })
  assert.deepEqual(collided.scoped.map(definition => definition.name).sort(), ['glob', 'grep'])
})

await test('an agent payload without a scoped context is ignored', async () => {
  const quiet = harness()
  applySearch(quiet.pluginCtx)
  assert.equal(quiet.registered.scoped.length, 0)
  await quiet.handlers.get('agent/created')({ agent: { id: 'no-ctx' }, source: 'user' })
  assert.equal(quiet.registered.scoped.length, 0)
  await quiet.handlers.get('agent/created')(undefined)
  assert.equal(quiet.registered.scoped.length, 0)
})

await rm(base, { recursive: true, force: true })
console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) {
  for (const failure of failures) console.error('FAILED: ' + failure.name + '\n' + (failure.error && failure.error.stack ? failure.error.stack : String(failure.error)))
  process.exitCode = 1
}
