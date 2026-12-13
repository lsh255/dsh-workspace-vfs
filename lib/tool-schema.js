/**
 * The wire contract for a tool's `parameters`.
 *
 * `ctx.tools.register()` validates `output.schema` and nothing else, then the
 * request serializer forwards `parameters` to the model API untouched. A
 * hand-written schema must therefore already be a JSON Schema object root:
 *
 * ~~~js
 * parameters: {
 *   type: 'object',
 *   properties: { query: { type: 'string', description: '…' } },
 *   required: ['query'],
 * }
 * ~~~
 *
 * The bare property table `{ query: { type: 'string', required: true } }` is
 * the shorthand only `defineTool()` accepts, because it compiles the table with
 * `parameterSchemaSpecToJsonSchema()` first. Pass that shorthand to a raw
 * register and every later request fails upstream:
 *
 *   Invalid schema for function 'glob': schema must be a JSON Schema of
 *   'type: "object"', got 'type: null'.
 *
 * A property whose name collides with a JSON Schema keyword makes it worse —
 * a tool parameter named `description` or `pattern` is read as the keyword and
 * the API answers `… is not of type "string"`. See docs/AGENT-GUIDE.md (R3).
 *
 * @module dsh-workspace-vfs/lib/tool-schema
 */

/** JSON Schema type names a parameter leaf may declare. */
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])

/**
 * Whether `value` is a non-array object.
 * @param {unknown} value candidate.
 * @returns {boolean} true for a plain object.
 */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Assert one tool's `parameters` is a JSON Schema object root.
 *
 * Called at registration time so a malformed schema disables this plugin's row
 * loudly at load instead of poisoning every model request of the session. The
 * diagnostics quote the offending tool name because that is all the API error
 * ever names.
 *
 * @param {string} toolName the tool being registered.
 * @param {unknown} parameters the declared parameter schema.
 * @returns {void}
 * @throws {Error} when the schema is not an object root, or a property is malformed.
 */
export function assertObjectParameters(toolName, parameters) {
  const fail = (detail) => {
    throw new Error(
      'tool "' + String(toolName) + '" has invalid parameters: ' + detail
      + '. Raw ctx.tools.register() needs a JSON Schema object root: { type: "object", '
      + 'properties: { … }, required: [ … ] }; the bare property table belongs to defineTool().',
    )
  }
  if (!isObject(parameters)) fail('parameters is not an object')
  if (parameters.type !== 'object') fail('parameters.type must be "object", got ' + JSON.stringify(parameters.type))
  if (!isObject(parameters.properties)) fail('parameters.properties must be an object')
  if (parameters.required !== undefined) {
    if (!Array.isArray(parameters.required)) fail('parameters.required must be an array of property names')
    const names = new Set(Object.keys(parameters.properties))
    for (const required of parameters.required) {
      if (typeof required !== 'string') fail('parameters.required contains a non-string entry')
      if (!names.has(required)) fail('parameters.required names "' + required + '", which is not in properties')
    }
  }
  for (const [name, property] of Object.entries(parameters.properties)) {
    if (!isObject(property)) fail('property "' + name + '" is not a schema object')
    if (Object.hasOwn(property, 'required')) {
      fail('property "' + name + '" declares "required"; move it into the root required array')
    }
    if (typeof property.type !== 'string' || !TYPES.has(property.type)) {
      fail('property "' + name + '" must declare a JSON Schema type')
    }
    if (property.description !== undefined && typeof property.description !== 'string') {
      fail('property "' + name + '" description must be a string')
    }
    if (property.items !== undefined && !isObject(property.items)) {
      fail('property "' + name + '" items must be a schema object')
    }
  }
}
