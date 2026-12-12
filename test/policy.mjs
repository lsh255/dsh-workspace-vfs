/**
 * Workspace policy: matching, hiding, inheritance and impact preview.
 *
 * The policy can only narrow. These tests pin that property directly: a child
 * never removes an ancestor rule, an allow-list never widens, and a hidden
 * directory hides what is below it.
 */
import assert from 'node:assert/strict'
import { HiddenWorld } from '../lib/hidden-world.js'
import {
  commandImpact,
  commandVerdict,
  effectivePolicy,
  emptyPolicy,
  globToRegExp,
  hiddenRule,
  isHidden,
  isPolicyEmpty,
  mergeEffective,
  normalizePolicy,
  ruleToRegExp,
} from '../lib/policy.js'

let passed = 0
const failures = []
let failed = 0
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

console.log('policy rules')

await test('a rule matches as a prefix and a * wildcard', async () => {
  assert.equal(ruleToRegExp('git push*').test('git push --force'), true)
  assert.equal(ruleToRegExp('git push*').test('git push'), true)
  assert.equal(ruleToRegExp('git push*').test('git pull'), false)
  assert.equal(ruleToRegExp('rm*').test('rmdir x'), true)
  assert.equal(ruleToRegExp('rm*').test('echo rm'), false)
})

await test('a deny rule blocks the line before anything runs', async () => {
  const policy = normalizePolicy({ denyCommands: ['git push*', 'rm*'] })
  assert.deepEqual(commandVerdict(policy, 'rm -rf x'), { denied: true, reason: 'deny', rule: 'rm*' })
  assert.deepEqual(commandVerdict(policy, 'git push origin main'), { denied: true, reason: 'deny', rule: 'git push*' })
  assert.deepEqual(commandVerdict(policy, 'git status'), { denied: false, reason: null, rule: null })
})

await test('an allow-list narrows to its rules and an empty one allows everything', async () => {
  const restricted = normalizePolicy({ allowCommands: ['git *', 'cat *'] })
  assert.equal(commandVerdict(restricted, 'git status').denied, false)
  assert.deepEqual(commandVerdict(restricted, 'rm -rf x'), { denied: true, reason: 'not-allowed', rule: null })
  assert.equal(commandVerdict(emptyPolicy(), 'anything').denied, false)
})

await test('rules are trimmed, de-duplicated and bounded', async () => {
  const policy = normalizePolicy({ denyCommands: [' rm ', 'RM', '', 'a'.repeat(500)], hidePaths: ['*.env', '*.env'] })
  assert.deepEqual(policy.denyCommands, ['rm'])
  assert.deepEqual(policy.hidePaths, ['*.env'])
})

console.log('hidden paths')

await test('a double-star glob spans directories and a plain star does not', async () => {
  assert.equal(globToRegExp('/secrets/**').re.test('/secrets/a/b.txt'), true)
  assert.equal(globToRegExp('/secrets/*').re.test('/secrets/a/b.txt'), false)
  assert.equal(globToRegExp('*.env').baseOnly, true)
})

await test('a hidden directory hides everything below it', async () => {
  const policy = normalizePolicy({ hidePaths: ['/secrets'] })
  assert.equal(isHidden(policy, '/secrets'), true)
  assert.equal(isHidden(policy, '/secrets/key.txt'), true)
  assert.equal(isHidden(policy, '/public/readme.md'), false)
  assert.equal(hiddenRule(policy, '/secrets/key.txt'), '/secrets')
})

await test('a basename glob matches at any depth', async () => {
  const policy = normalizePolicy({ hidePaths: ['*.env'] })
  assert.equal(isHidden(policy, '/.env'), true)
  assert.equal(isHidden(policy, '/app/config/.env'), true)
  assert.equal(isHidden(policy, '/app/config/.env.example'), false)
})

console.log('inheritance')

await test('a child inherits deny and hide rules and cannot remove them', async () => {
  const table = {
    parent: { anchor: 'D:\\w\\parent', policy: { denyCommands: ['rm*'], hidePaths: ['/secrets'], allowCommands: [] } },
    child: { anchor: 'D:\\w\\parent\\child', policy: { denyCommands: ['git push*'], hidePaths: ['*.env'], allowCommands: [] } },
  }
  const effective = effectivePolicy(table, 'child')
  assert.deepEqual(effective.denyCommands, ['rm*', 'git push*'])
  assert.deepEqual(effective.hidePaths, ['/secrets', '*.env'])
})

await test('allow-lists intersect, so a child cannot widen a parent allow-list', async () => {
  const parent = { denyCommands: [], allowCommands: ['git *', 'cat *'], hidePaths: [] }
  const child = { denyCommands: [], allowCommands: ['cat *', 'rm *'], hidePaths: [] }
  assert.deepEqual(mergeEffective(parent, child).allowCommands, ['cat *'])
  assert.deepEqual(mergeEffective(parent, emptyPolicy()).allowCommands, ['git *', 'cat *'])
  assert.deepEqual(mergeEffective(emptyPolicy(), child).allowCommands, ['cat *', 'rm *'])
})

await test('an empty policy is recognized', async () => {
  assert.equal(isPolicyEmpty(emptyPolicy()), true)
  assert.equal(isPolicyEmpty(normalizePolicy({ denyCommands: ['x'] })), false)
})

console.log('hidden world view')

await test('the hidden world view makes hidden paths absent for listings, stat and reads', async () => {
  const files = new Map([['/a.env', 'A'], ['/b.txt', 'B'], ['/dir/c.env', 'C']])
  const world = {
    async list(v) {
      const prefix = v === '/' ? '/' : v + '/'
      const names = new Map()
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue
        const name = key.slice(prefix.length).split('/')[0]
        names.set(name, files.has(prefix + name) ? 'file' : 'dir')
      }
      return [...names].map(([name, type]) => ({ name, type }))
    },
    async stat(v) {
      if (files.has(v)) return { type: 'file' }
      const prefix = v === '/' ? '/' : v + '/'
      if ([...files.keys()].some(key => key.startsWith(prefix))) return { type: 'dir' }
      return undefined
    },
    async readText(v) { if (!files.has(v)) throw new Error('missing: ' + v); return files.get(v) },
    async writeText(v, content) { files.set(v, content) },
    async mkdir() {},
    async delete(v) { files.delete(v) },
    async move(from, to) { files.set(to, files.get(from)); files.delete(from) },
  }
  const hits = []
  const view = new HiddenWorld(world, normalizePolicy({ hidePaths: ['*.env'] }), { onHidden: vpath => hits.push(vpath) })
  assert.deepEqual((await view.list('/')).map(entry => entry.name), ['b.txt', 'dir'])
  assert.deepEqual(await view.list('/dir'), [])
  assert.equal(await view.stat('/a.env'), undefined)
  assert.deepEqual(hits, ['/a.env'])
  assert.equal(await view.stat('/dir/c.env'), undefined)
  assert.equal((await view.stat('/dir')).type, 'dir')
  let caught
  try { await view.readText('/a.env') } catch (error) { caught = error }
  assert.equal(caught.code, 'ENOENT')
  try { await view.writeText('/a.env', 'x') } catch (error) { caught = error }
  assert.equal(caught.code, 'ENOENT')
})

console.log('impact preview')

await test('impact counts blocked runs and attributes them to a rule', async () => {
  const policy = normalizePolicy({ denyCommands: ['rm*'] })
  const records = [
    { argv: ['rm', '-rf', 'x'] },
    { argv: ['git', 'status'] },
    { argv: ['rmdir', 'y'] },
  ]
  const impact = commandImpact(records, policy)
  assert.equal(impact.total, 3)
  assert.equal(impact.blocked.length, 2)
  assert.deepEqual(impact.rules, [{ rule: 'rm*', count: 2 }])
})

console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) {
  for (const failure of failures) console.error('FAILED: ' + failure.name + '\n' + (failure.error && failure.error.stack ? failure.error.stack : String(failure.error)))
  process.exitCode = 1
}
