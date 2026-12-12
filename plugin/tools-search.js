/**
 * glob and grep over the caller's workspace world.
 *
 * The stock tools spawn the packaged ripgrep by a host path, which names no
 * program inside a virtual world. These replacements walk the filesystem seam
 * instead (ctx.fs), so they inherit exactly the resolution, grants and
 * working-directory rules every other file tool uses.
 *
 * Registration must happen in the agent's own scope, not just globally: the
 * agent preset registers its own `glob`/`grep` in the preset scope, and scoped
 * names shadow globals (ARCHITECTURE §14). `apply()` therefore registers on
 * `agent/created` through `agent.ctx.tools` so the virtual implementation is
 * what the model actually calls.
 *
 * @module dsh-workspace-vfs/plugin/tools-search
 */

import { assertObjectParameters } from '../lib/tool-schema.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const MAX_FILES = 5000
const MAX_FILE_BYTES = 2 * 1024 * 1024

/**
 * The caller's effective working directory: the shared service first, the
 * session header as a fallback.
 * @param {any} ctx host context.
 * @param {any} exec tool execution context.
 * @returns {string} an absolute directory, or '' when unknown.
 */
async function cwdOf(ctx, exec) {
  // The stock fs tools call workingDirectory.ensure(agent, signal): it validates
  // the recorded directory and restores the project when it disappeared. Using
  // get(session) instead returned the default directory and let a child
  // workspace search its parent.
  if (exec !== undefined && exec.agent !== undefined) {
    try {
      const service = ctx.get('workingDirectory')
      if (service !== undefined && service !== null && typeof service.ensure === 'function') {
        const current = await service.ensure(exec.agent, exec.signal)
        if (typeof current === 'string' && current !== '') return current
      }
    } catch { /* fall through to the header */ }
  }
  const session = exec !== undefined && exec.agent !== undefined ? exec.agent.session : undefined
  const header = session !== undefined ? session.header : undefined
  return header !== undefined && typeof header.cwd === 'string' ? header.cwd : ''
}

function globToRegExp(pattern) {
  let out = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') { out += '.*'; i++; if (pattern[i + 1] === '/') i++ }
      else out += '[^/]*'
    } else if (ch === '?') out += '[^/]'
    else if ('\\^$.|+()[]{}'.includes(ch)) out += '\\' + ch
    else out += ch
  }
  return new RegExp(out + '$')
}

/**
 * Walk one directory target, yielding file entries with their relative path.
 * @param {any} fs the filesystem seam.
 * @param {any} target directory target.
 * @param {string} rel relative prefix.
 * @param {(rel: string, entry: any) => Promise<boolean>} visit visitor; false stops.
 * @returns {Promise<void>}
 */
async function walk(fs, target, rel, visit) {
  let entries
  try { entries = await fs.listDir(target) } catch (error) {
    if (rel === '') throw error
    return
  }
  for (const entry of entries) {
    const childRel = rel === '' ? entry.name : rel + '/' + entry.name
    if (entry.type === 'directory') {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      await walk(fs, entry.target, childRel, visit)
      continue
    }
    const keepGoing = await visit(childRel, entry)
    if (keepGoing === false) return
  }
}

export const name = 'workspace-vfs-tools-search'
export const inject = ['tools', 'fs', 'workspaceVfs']

/**
 * Build the two tool definitions over one filesystem seam.
 *
 * They close over `ctx` for `ctx.fs` only; the caller's working directory comes
 * from the execution context, so one definition object serves every scope.
 *
 * @param {any} ctx host context.
 * @returns {any[]} the glob and grep definitions.
 */
function definitionsOf(ctx) {
  return [
    {
      name: 'glob',
      description: 'Find files by glob pattern in the workspace world.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern, e.g. **/*.ts.' },
          path: { type: 'string', description: 'Directory to search from; defaults to the working directory.' },
        },
        required: ['pattern'],
      },
      output: TEXT_OUTPUT,
      timeoutMs: 30000,
      async execute(args, exec) {
        const cwd = await cwdOf(ctx, exec)
        const base = await ctx.fs.resolve(typeof args.path === 'string' && args.path !== '' ? args.path : '.', { cwd, signal: exec.signal })
        const test = globToRegExp(String(args.pattern))
        const hits = []
        await walk(ctx.fs, base, '', async (rel) => {
          if (test.test(rel)) hits.push(rel)
          return hits.length < MAX_FILES
        })
        if (hits.length === 0) return 'No files matched.'
        hits.sort()
        return hits.join('\n')
      },
    },
    {
      name: 'grep',
      description: 'Search file contents by regular expression in the workspace world.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for.' },
          path: { type: 'string', description: 'Directory to search from; defaults to the working directory.' },
          include: { type: 'string', description: 'Only search files whose name matches this glob.' },
        },
        required: ['pattern'],
      },
      output: TEXT_OUTPUT,
      timeoutMs: 30000,
      async execute(args, exec) {
        const cwd = await cwdOf(ctx, exec)
        const base = await ctx.fs.resolve(typeof args.path === 'string' && args.path !== '' ? args.path : '.', { cwd, signal: exec.signal })
        let pattern
        try { pattern = new RegExp(String(args.pattern)) } catch (error) { throw new Error('invalid regular expression: ' + String(error && error.message || error)) }
        const include = typeof args.include === 'string' && args.include !== '' ? globToRegExp(args.include) : null
        const hits = []
        await walk(ctx.fs, base, '', async (rel, entry) => {
          if (include !== null && !include.test(entry.name)) return true
          const info = await ctx.fs.stat(entry.target)
          if (info === undefined || info.type !== 'file' || (info.size ?? 0) > MAX_FILE_BYTES) return true
          let text
          try { text = await ctx.fs.readText(entry.target) } catch { return true }
          const lines = text.split('\n')
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].length > 4000) continue
            if (!pattern.test(lines[i])) continue
            hits.push(rel + ':' + String(i + 1) + ': ' + lines[i].trim().slice(0, 300))
            if (hits.length >= 200) return false
          }
          return true
        })
        if (hits.length === 0) return 'No matches found.'
        return hits.join('\n')
      },
    },
  ]
}

/**
 * Register both tools on one context, keeping a collision non-fatal.
 *
 * A name is unique per layer, and the layers that matter here are the agent
 * preset's own (stock ripgrep) and ours. A collision means somebody else
 * already owns that name in the layer we are writing; report it once and keep
 * the other layer's tool rather than failing plugin activation.
 *
 * @param {any} ctx context that owns the registration (global or `agent.ctx`).
 * @param {any} label host context, used only for logging.
 * @param {any[]} definitions the tools to register.
 * @returns {void}
 */
function registerTools(ctx, label, definitions) {
  const target = ctx !== undefined && ctx !== null ? ctx.tools : undefined
  if (target === undefined || target === null) return
  for (const definition of definitions) {
    // A malformed parameter schema poisons every later model request, so it
    // fails here (loudly, this plugin's row only) instead of on the wire.
    assertObjectParameters(definition.name, definition.parameters)
    try {
      target.register(definition)
    } catch (error) {
      try {
        label.logger?.warn?.('[workspace-vfs] search tool "' + definition.name + '" left to the existing registration: ' + String(error && error.message || error))
      } catch { /* logging is best effort */ }
    }
  }
}

/**
 * Register glob and grep globally and, per agent, in the agent's own scope.
 *
 * The global registration alone is not enough: the web-app agent preset
 * registers its ripgrep-backed `glob`/`grep` in the preset scope, and scoped
 * names shadow globals, so the preset's host-path search won every call
 * (ARCHITECTURE §14). Registering through `agent.ctx.tools` puts our
 * definitions in the agent's own layer, which shadows the preset layer for
 * that agent, and the registration unwinds with the agent.
 *
 * Agents created before this plugin loaded keep the global fallback, which the
 * preset shadows — plugin load precedes every agent in a normal start, so that
 * case is a reload edge, not a steady state.
 *
 * @param {any} ctx host context.
 * @returns {void}
 */
export function apply(ctx) {
  const definitions = definitionsOf(ctx)
  registerTools(ctx, ctx, definitions)
  if (typeof ctx.on !== 'function') return
  ctx.on('agent/created', (payload) => {
    const agent = payload !== undefined && payload !== null ? payload.agent : undefined
    const scoped = agent !== undefined && agent !== null ? agent.ctx : undefined
    registerTools(scoped, ctx, definitions)
  })
}
