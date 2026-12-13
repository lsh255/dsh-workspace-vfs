/**
 * The model-facing contract of every tool this package registers.
 *
 * `ctx.tools.register()` validates `output.schema` and forwards `parameters`
 * untouched, so a bare property table reaches the DeepSeek API as-is and the
 * API rejects the *whole request*:
 *
 *   Invalid schema for function 'glob': at '/pattern': {"type":"string",
 *   "required":true,…} is not of type "string"
 *
 * A bare property table reaches the wire unchecked and fails every request. These checks
 * pin the fixed shape: a JSON Schema object root, per-property `required`
 * hoisted into the root array, and a description the model can read.
 */
import assert from 'node:assert/strict'
import { assertObjectParameters } from '../lib/tool-schema.js'
import { apply as applySearch } from '../plugin/tools-search.js'
import { apply as applySession } from '../plugin/tools-session.js'
import { apply as applyAccess } from '../plugin/tools-access.js'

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

/** Capture what one plugin entry registers, with a context that has no host. */
function capture(apply) {
  const tools = []
  const context = {
    fs: {},
    get() { return undefined },
    on() {},
    logger: { warn() {} },
    tools: { register(definition) { tools.push(definition) } },
  }
  apply(context)
  return tools
}

const search = capture(applySearch)
const session = capture(applySession)
const access = capture(applyAccess)
const all = [...search, ...session, ...access]

console.log('tool schemas')

await test('every entry registers the tools it is responsible for', async () => {
  assert.deepEqual(search.map(tool => tool.name).sort(), ['glob', 'grep'])
  assert.deepEqual(session.map(tool => tool.name).sort(), ['session_event_read', 'session_event_search', 'session_event_trace', 'session_search', 'session_trace'])
  assert.deepEqual(access.map(tool => tool.name).sort(), ['workspace_access', 'workspace_ledger', 'workspace_policy'])
})

await test('every tool name is unique across the package', async () => {
  const names = all.map(tool => tool.name)
  assert.equal(new Set(names).size, names.length, 'duplicate tool name in ' + names.join(', '))
})

await test('every parameters declaration is a JSON Schema object root', async () => {
  for (const tool of all) {
    assert.equal(tool.parameters.type, 'object', tool.name + ' has no object root')
    assert.equal(typeof tool.parameters.properties, 'object', tool.name + ' has no properties')
    assertObjectParameters(tool.name, tool.parameters)
  }
})

await test('per-property required flags are hoisted into the root array', async () => {
  for (const tool of all) {
    for (const [property, schema] of Object.entries(tool.parameters.properties)) {
      assert.equal(Object.hasOwn(schema, 'required'), false, tool.name + '.' + property + ' still carries required')
    }
    if (tool.parameters.required !== undefined) {
      assert.ok(Array.isArray(tool.parameters.required), tool.name + ' required is not an array')
      for (const name of tool.parameters.required) {
        assert.ok(Object.hasOwn(tool.parameters.properties, name), tool.name + ' requires undeclared ' + name)
      }
    }
  }
})

await test('the schemas survive a JSON round trip, so the wire copy equals the declared one', async () => {
  for (const tool of all) {
    const wire = JSON.parse(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }))
    assert.deepEqual(wire.parameters, tool.parameters, tool.name + ' parameters are not plain JSON')
  }
})

await test('glob takes a required pattern and an optional path', async () => {
  const glob = search.find(tool => tool.name === 'glob')
  assert.deepEqual(Object.keys(glob.parameters.properties), ['pattern', 'path'])
  assert.deepEqual(glob.parameters.required, ['pattern'])
  assert.equal(glob.parameters.properties.pattern.type, 'string')
  assert.ok(typeof glob.parameters.properties.pattern.description === 'string' && glob.parameters.properties.pattern.description !== '')
})

await test('grep takes pattern, path and include, requiring only pattern', async () => {
  const grep = search.find(tool => tool.name === 'grep')
  assert.deepEqual(Object.keys(grep.parameters.properties), ['pattern', 'path', 'include'])
  assert.deepEqual(grep.parameters.required, ['pattern'])
})

await test('workspace_access declares its three optional switches without a required array', async () => {
  const tool = access[0]
  assert.deepEqual(Object.keys(tool.parameters.properties), ['mode', 'action', 'reason'])
  assert.equal(tool.parameters.required, undefined)
  assert.deepEqual(tool.parameters.properties.mode.enum, ['read', 'write'])
})

await test('workspace_policy narrows with optional arrays and workspace_ledger filters by status', async () => {
  const policy = access.find(tool => tool.name === 'workspace_policy')
  assert.deepEqual(Object.keys(policy.parameters.properties), ['denyCommands', 'allowCommands', 'hidePaths', 'action', 'reason'])
  assert.equal(policy.parameters.required, undefined)
  assert.deepEqual(policy.parameters.properties.denyCommands.items, { type: 'string' })
  assert.deepEqual(policy.parameters.properties.action.enum, ['narrow', 'revert'])
  const ledger = access.find(tool => tool.name === 'workspace_ledger')
  assert.deepEqual(ledger.parameters.properties.status.enum, ['pending', 'approved', 'rejected', 'denied', 'recorded'])
})

await test('each tool declares a model-facing description and a string output', async () => {
  for (const tool of all) {
    assert.ok(typeof tool.description === 'string' && tool.description.length > 10, tool.name + ' description')
    assert.deepEqual(tool.output.schema, { type: 'string' }, tool.name + ' output schema')
    assert.equal(typeof tool.output.render, 'function', tool.name + ' output render')
  }
})

await test('the bare property table is rejected with the tool name in the message', async () => {
  assert.throws(
    () => assertObjectParameters('glob', {
      pattern: { type: 'string', required: true, description: 'Glob pattern, e.g. **/*.ts.' },
      path: { type: 'string', description: 'Directory.' },
    }),
    /tool "glob" has invalid parameters.*type must be "object"/s,
  )
})

await test('a stray property-level required is rejected even under a valid root', async () => {
  assert.throws(
    () => assertObjectParameters('glob', {
      type: 'object',
      properties: { pattern: { type: 'string', required: true } },
      required: ['pattern'],
    }),
    /"pattern" declares "required"/,
  )
})

await test('a JSON Schema keyword used as a property name is fine once the root is right', async () => {
  assert.doesNotThrow(() => assertObjectParameters('glob', {
    type: 'object',
    properties: { pattern: { type: 'string' }, description: { type: 'string' } },
    required: ['pattern'],
  }))
})

console.log('')
console.log('passed=' + passed + ' failed=' + failed)
if (failed > 0) {
  for (const failure of failures) console.error('FAILED: ' + failure.name + '\n' + (failure.error && failure.error.stack ? failure.error.stack : String(failure.error)))
  process.exitCode = 1
}
