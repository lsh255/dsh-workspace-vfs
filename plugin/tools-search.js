/**
 * glob and grep over the caller's workspace world.
 *
 * The stock tools spawn the packaged ripgrep by a host path, which names no
 * program inside a virtual world. These replacements walk the filesystem seam
 * instead (ctx.fs), so they inherit exactly the resolution, grants and
 * working-directory rules every other file tool uses.
 *
 * @module dsh-workspace-vfs/plugin/tools-search
 */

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
 * Register glob and grep.
 * @param {any} ctx host context.
 * @returns {void}
 */
export function apply(ctx) {
  const register = (definition) => {
    try {
      ctx.tools.register(definition)
    } catch (error) {
      // The web-app preset registers glob/grep per session, and scoped tools
      // shadow globals; a collision here is expected, not fatal.
      try { ctx.logger?.warn?.('[workspace-vfs] keeping the preset search tool: ' + String(error && error.message || error)) } catch { /* logging is best effort */ }
    }
  }

  register({
    name: 'glob',
    description: 'Find files by glob pattern in the workspace world.',
    parameters: {
      pattern: { type: 'string', required: true, description: 'Glob pattern, e.g. **/*.ts.' },
      path: { type: 'string', description: 'Directory to search from; defaults to the working directory.' },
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
  })

  register({
    name: 'grep',
    description: 'Search file contents by regular expression in the workspace world.',
    parameters: {
      pattern: { type: 'string', required: true, description: 'Regular expression to search for.' },
      path: { type: 'string', description: 'Directory to search from; defaults to the working directory.' },
      include: { type: 'string', description: 'Only search files whose name matches this glob.' },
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
  })
}
