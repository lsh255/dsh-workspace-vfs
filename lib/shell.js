/**
 * The virtual shell: a real command language over one world, no host process.
 *
 * Supported: quoting, $VAR and ${VAR} expansion, pipelines, '<', '>', '>>',
 * '2>', '2>>', ';', '&&' and '||'. Builtins are a closed set; anything else is
 * reported as unknown so the plugin can route it to the controlled runner
 * (or refuse it).
 *
 * @module dsh-workspace-vfs/shell
 */

import { VfsError } from './vfs.js'
import { basenameVPath, dirnameVPath, isInsideVPath, joinVPath, normalizeVPath } from './paths.js'

const REGEX_META = /[.*+?^${}()|[\]\\]/g

function escapeRegExp(text) {
  return text.replace(REGEX_META, '\\$&')
}

/**
 * Split one command line into raw tokens, honoring quotes and escapes.
 * @param {string} line the line.
 * @returns {string[]} tokens with quote markers preserved as plain characters.
 */
export function tokenize(line) {
  const tokens = []
  let current = ''
  let quote = ''
  let has = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote === '') {
      if (ch === "'") { quote = "'"; has = true; continue }
      if (ch === '"') { quote = '"'; has = true; continue }
      if (ch === '\\' && i + 1 < line.length) { current += line[++i]; has = true; continue }
      if (ch === ' ' || ch === '\t') {
        if (has) { tokens.push(current); current = ''; has = false }
        continue
      }
      if (ch === '>' || ch === '<' || ch === '|' || ch === ';' || ch === '&') {
        const isFd = has && current === '2' && (ch === '>')
        if (has && !isFd) { tokens.push(current); current = ''; has = false }
        if (isFd) { current = ''; has = false }
        if (ch === '|') {
          if (line[i + 1] === '|') { tokens.push('||'); i++; continue }
          tokens.push('|'); continue
        }
        if (ch === '&') {
          if (line[i + 1] === '&') { tokens.push('&&'); i++; continue }
          tokens.push('&'); continue
        }
        if (ch === ';') { tokens.push(';'); continue }
        if (ch === '<') { tokens.push('<'); continue }
        const append = line[i + 1] === '>'
        if (append) i++
        tokens.push((isFd ? '2' : '') + (append ? '>>' : '>'))
        continue
      }
      current += ch; has = true; continue
    }
    if (ch === quote) { quote = ''; continue }
    if (quote === '"' && ch === '\\' && i + 1 < line.length) { current += line[++i]; continue }
    current += ch
  }
  if (has) tokens.push(current)
  return tokens
}

/**
 * Expand $VAR and ${VAR} inside one word.
 * @param {string} word raw word.
 * @param {Record<string, string>} env variables.
 * @returns {string} expanded word.
 */
export function expandWord(word, env) {
  let out = ''
  for (let i = 0; i < word.length; i++) {
    const ch = word[i]
    if (ch !== '$') { out += ch; continue }
    if (word[i + 1] === '{') {
      const end = word.indexOf('}', i + 2)
      if (end === -1) { out += ch; continue }
      const name = word.slice(i + 2, end)
      out += name === '?' ? String(env['?'] ?? '0') : (env[name] ?? '')
      i = end
      continue
    }
    let j = i + 1
    let name = ''
    while (j < word.length && /[A-Za-z0-9_]/.test(word[j])) { name += word[j]; j++ }
    if (name === '') { out += ch; continue }
    out += name === '?' ? String(env['?'] ?? '0') : (env[name] ?? '')
    i = j - 1
  }
  return out
}

function ok(stdout = '', exitCode = 0) { return { stdout, stderr: '', exitCode } }
function fail(stderr, exitCode = 1) { return { stdout: '', stderr, exitCode } }

/**
 * Split tokens into statements at ';', '&&', '||'.
 * @param {string[]} tokens tokens.
 * @returns {Array<{op: string, tokens: string[]}>} statements.
 */
function statements(tokens) {
  const out = []
  let current = []
  let op = ''
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === ';' || token === '&&' || token === '||') {
      out.push({ op, tokens: current }); current = []; op = token; continue
    }
    if (token === '&') continue
    current.push(token)
  }
  out.push({ op, tokens: current })
  return out.filter(s => s.tokens.length > 0)
}

/**
 * Split one statement into pipeline stages, pulling redirections out.
 * @param {string[]} tokens statement tokens.
 * @returns {{stages: Array<{argv: string[], stdin: string | null, stdout: string | null, stdoutAppend: boolean,
 *            stderr: string | null, stderrAppend: boolean}>}} parsed pipeline.
 */
function pipeline(tokens) {
  const stages = []
  let argv = []
  let stage = null
  const flush = () => {
    if (stage === null) stage = { argv: [], stdin: null, stdout: null, stdoutAppend: false, stderr: null, stderrAppend: false }
    stage.argv = argv
    stages.push(stage)
    argv = []
    stage = null
  }
  const ensure = () => {
    if (stage === null) stage = { argv: [], stdin: null, stdout: null, stdoutAppend: false, stderr: null, stderrAppend: false }
    return stage
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === '|') { flush(); continue }
    if (token === '>' || token === '>>' || token === '<' || token === '2>' || token === '2>>') {
      const target = tokens[++i]
      const s = ensure()
      if (token === '<') s.stdin = target
      else if (token === '2>') s.stderr = target
      else if (token === '2>>') { s.stderr = target; s.stderrAppend = true }
      else if (token === '>') s.stdout = target
      else { s.stdout = target; s.stdoutAppend = true }
      continue
    }
    argv.push(token)
  }
  flush()
  return { stages }
}

function argList(argv, start = 1) { return argv.slice(start) }

function parseFlags(argv) {
  const out = new Set()
  const rest = []
  for (const token of argv) {
    if (/^-[A-Za-z]+$/.test(token)) for (const ch of token.slice(1)) out.add(ch)
    else rest.push(token)
  }
  return { flags: out, rest }
}

/** Resolve a user-supplied path against the virtual cwd. */
function at(cwd, p) { return normalizeVPath(isInsideVPath(p, '/') && p.startsWith('/') ? p : joinVPath(cwd, p)) }

const BUILTINS = {
  async pwd(ctx) { return ok(ctx.cwd + '\n') },

  async cd(ctx, argv) {
    const target = argv[1] === undefined || argv[1] === '~' ? '/' : at(ctx.cwd, argv[1])
    const info = await ctx.world.stat(target)
    if (info === undefined) return fail('cd: ' + argv[1] + ': No such file or directory\n')
    if (info.type !== 'dir') return fail('cd: ' + argv[1] + ': Not a directory\n')
    ctx.cwd = target
    return ok('')
  },

  async ls(ctx, argv) {
    const { flags, rest } = parseFlags(argv.slice(1))
    const targets = rest.length === 0 ? [ctx.cwd] : rest.map(p => at(ctx.cwd, p))
    const lines = []
    for (const target of targets) {
      const info = await ctx.world.stat(target)
      if (info === undefined) return fail('ls: ' + target + ': No such file or directory\n', 2)
      if (info.type === 'file') { lines.push(flags.has('l') ? describe(target, info) : target); continue }
      let entries = await ctx.world.list(target)
      if (!flags.has('a')) entries = entries.filter(e => !e.name.startsWith('.'))
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        const path = joinVPath(target, entry.name)
        lines.push(flags.has('l') ? describe(path, entry) : entry.name + (entry.type === 'dir' ? '/' : ''))
      }
    }
    return ok(lines.length === 0 ? '' : lines.join('\n') + '\n')
  },

  async cat(ctx, argv) {
    if (argv.length === 1) return ok(ctx.stdin ?? '')
    let out = ''
    for (const arg of argv.slice(1)) {
      try { out += await ctx.world.readText(at(ctx.cwd, arg)) }
      catch (error) { return fail('cat: ' + arg + ': ' + error.message + '\n') }
    }
    return ok(out)
  },

  async echo(ctx, argv) {
    return ok(argv.slice(1).join(' ') + '\n')
  },

  async printf(ctx, argv) {
    const format = argv[1] ?? ''
    const args = argv.slice(2)
    let index = 0
    const text = format.replace(/\\(n|t)|%[sd]/g, (match) => {
      if (match === '\\n') return '\n'
      if (match === '\\t') return '\t'
      return args[index++] ?? ''
    })
    return ok(text)
  },

  async mkdir(ctx, argv) {
    const { rest } = parseFlags(argv.slice(1))
    for (const arg of rest) {
      try { await ctx.world.mkdir(at(ctx.cwd, arg)) }
      catch (error) { return fail('mkdir: ' + arg + ': ' + error.message + '\n') }
    }
    return ok('')
  },

  async rm(ctx, argv) {
    const { flags: f, rest } = parseFlags(argv.slice(1))
    for (const arg of rest) {
      const target = at(ctx.cwd, arg)
      const info = await ctx.world.stat(target)
      if (info === undefined) { if (f.has('f')) continue; return fail('rm: ' + arg + ': No such file or directory\n') }
      if (info.type === 'dir' && !f.has('r')) return fail('rm: ' + arg + ': Is a directory\n')
      try { await ctx.world.delete(target) }
      catch (error) { return fail('rm: ' + arg + ': ' + error.message + '\n') }
    }
    return ok('')
  },

  async mv(ctx, argv) {
    if (argv.length < 3) return fail('mv: missing operand\n')
    try { await ctx.world.move(at(ctx.cwd, argv[1]), at(ctx.cwd, argv[2])) }
    catch (error) { return fail('mv: ' + error.message + '\n') }
    return ok('')
  },

  async cp(ctx, argv) {
    if (argv.length < 3) return fail('cp: missing operand\n')
    try {
      const bytes = await ctx.world.readBytes(at(ctx.cwd, argv[1]))
      await ctx.world.writeText(at(ctx.cwd, argv[2]), bytes)
    } catch (error) { return fail('cp: ' + error.message + '\n') }
    return ok('')
  },

  async touch(ctx, argv) {
    for (const arg of argv.slice(1)) {
      const target = at(ctx.cwd, arg)
      const info = await ctx.world.stat(target)
      try { await ctx.world.writeText(target, info === undefined ? '' : await ctx.world.readBytes(target)) }
      catch (error) { return fail('touch: ' + arg + ': ' + error.message + '\n') }
    }
    return ok('')
  },

  async grep(ctx, argv) {
    const { flags: f, rest } = parseFlags(argv.slice(1))
    const pattern = rest[0]
    if (pattern === undefined) return fail('grep: missing pattern\n', 2)
    const files = rest.slice(1)
    let nameRegex
    try { nameRegex = new RegExp(pattern, f.has('i') ? 'i' : '') }
    catch { return fail('grep: invalid pattern\n', 2) }
    const sources = []
    if (files.length === 0) sources.push({ label: '', text: ctx.stdin ?? '' })
    else {
      for (const file of files) {
        try { sources.push({ label: files.length > 1 ? file + ':' : '', text: await ctx.world.readText(at(ctx.cwd, file)) }) }
        catch (error) { return fail('grep: ' + file + ': ' + error.message + '\n', 2) }
      }
    }
    const lines = []
    for (const source of sources) {
      const rows = source.text.split('\n')
      for (let i = 0; i < rows.length; i++) {
        if (rows[i] === '' && i === rows.length - 1) continue
        const hit = nameRegex.test(rows[i])
        if (hit === f.has('v')) continue
        lines.push(source.label + (f.has('n') ? String(i + 1) + ':' : '') + rows[i])
      }
    }
    return { stdout: lines.length === 0 ? '' : lines.join('\n') + '\n', stderr: '', exitCode: lines.length === 0 && files.length > 0 ? 1 : 0 }
  },

  async wc(ctx, argv) {
    const { flags: f, rest } = parseFlags(argv.slice(1))
    const texts = []
    if (rest.length === 0) texts.push(['', ctx.stdin ?? ''])
    else for (const file of rest) {
      try { texts.push([file + ' ', await ctx.world.readText(at(ctx.cwd, file))]) }
      catch (error) { return fail('wc: ' + file + ': ' + error.message + '\n') }
    }
    const out = []
    for (const [label, text] of texts) {
      const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
      const words = text.trim() === '' ? 0 : text.trim().split(/\s+/).length
      const bytes = Buffer.byteLength(text)
      const parts = []
      if (f.has('l')) parts.push(String(lines))
      if (f.has('w')) parts.push(String(words))
      if (f.has('c')) parts.push(String(bytes))
      if (parts.length === 0) parts.push(String(lines), String(words), String(bytes))
      out.push(label + parts.join(' '))
    }
    return ok(out.join('\n') + '\n')
  },

  async head(ctx, argv) { return sliceLines(ctx, argv, 'head') },
  async tail(ctx, argv) { return sliceLines(ctx, argv, 'tail') },

  async sort(ctx, argv) {
    const { flags: f, rest } = parseFlags(argv.slice(1))
    let text = ctx.stdin ?? ''
    if (rest.length > 0) text = await ctx.world.readText(at(ctx.cwd, rest[0]))
    const rows = text.split('\n').filter((row, i, all) => !(row === '' && i === all.length - 1))
    rows.sort()
    if (f.has('r')) rows.reverse()
    return ok(rows.join('\n') + (rows.length > 0 ? '\n' : ''))
  },

  async uniq(ctx, argv) {
    const text = ctx.stdin ?? ''
    const rows = text.split('\n').filter((row, i, all) => !(row === '' && i === all.length - 1))
    const out = []
    for (const row of rows) if (out.length === 0 || out[out.length - 1] !== row) out.push(row)
    return ok(out.join('\n') + (out.length > 0 ? '\n' : ''))
  },

  async sed(ctx, argv) {
    const expression = argv[1] ?? ''
    const match = /^s(.)(.*?)\1(.*?)\1([gi]*)$/.exec(expression)
    if (match === null) return fail('sed: only s/// supported\n', 2)
    let regex
    try { regex = new RegExp(match[2], match[4].includes('g') ? 'g' + (match[4].includes('i') ? 'i' : '') : (match[4].includes('i') ? 'i' : '')) }
    catch { return fail('sed: invalid pattern\n', 2) }
    let text = ctx.stdin ?? ''
    if (argv[2] !== undefined) text = await ctx.world.readText(at(ctx.cwd, argv[2]))
    return ok(text.split('\n').map(row => row.replace(regex, match[3])).join('\n'))
  },

  async find(ctx, argv) {
    const start = argv[1] !== undefined && !argv[1].startsWith('-') ? at(ctx.cwd, argv[1]) : ctx.cwd
    const nameIndex = argv.indexOf('-name')
    const typeIndex = argv.indexOf('-type')
    const pattern = nameIndex === -1 ? null : new RegExp('^' + escapeRegExp(argv[nameIndex + 1] ?? '').replaceAll('\\*', '.*') + '$')
    const wantType = typeIndex === -1 ? null : argv[typeIndex + 1]
    const out = []
    const walk = async (dir) => {
      let entries
      try { entries = await ctx.world.list(dir) } catch { return }
      for (const entry of entries) {
        const path = joinVPath(dir, entry.name)
        const matchesName = pattern === null || pattern.test(entry.name)
        const matchesType = wantType === null || (wantType === 'd' ? entry.type === 'dir' : entry.type === 'file')
        if (matchesName && matchesType) out.push(path)
        if (entry.type === 'dir') await walk(path)
      }
    }
    await walk(start)
    return ok(out.length === 0 ? '' : out.join('\n') + '\n')
  },

  async stat(ctx, argv) {
    if (argv[1] === undefined) return fail('stat: missing operand\n')
    const target = at(ctx.cwd, argv[1])
    const info = await ctx.world.stat(target)
    if (info === undefined) return fail('stat: ' + argv[1] + ': No such file or directory\n')
    return ok('  File: ' + target + '\n  Size: ' + info.size + '\n  Type: ' + (info.type === 'dir' ? 'directory' : 'regular file') + '\n')
  },

  async true() { return ok('') },
  async false() { return fail('', 1) },

  async test(ctx, argv) {
    const args = argv[0] === '[' ? argv.slice(1, argv.length - 1) : argv.slice(1)
    if (args[0] === '-e' || args[0] === '-f' || args[0] === '-d') {
      const info = await ctx.world.stat(at(ctx.cwd, args[1] ?? ''))
      const hit = info !== undefined && (args[0] === '-e' || (args[0] === '-f' ? info.type === 'file' : info.type === 'dir'))
      return hit ? ok('') : fail('', 1)
    }
    if (args.length === 2 && args[0] === '!') return fail('', 1)
    return args.length > 0 && args[0] !== '' ? ok('') : fail('', 1)
  },

  async which(ctx, argv) {
    const out = []
    for (const name of argv.slice(1)) {
      if (Object.hasOwn(BUILTINS, name)) out.push('/bin/' + name)
      else if (ctx.runnerBinaries && ctx.runnerBinaries.includes(name)) out.push('/opt/runner/' + name)
    }
    return out.length === 0 ? fail('', 1) : ok(out.join('\n') + '\n')
  },

  async man(ctx, argv) {
    const name = argv[1]
    if (name === undefined) return fail('man: what manual page do you want?\n')
    if (!Object.hasOwn(BUILTINS, name)) return fail('No manual entry for ' + name + '\n')
    return ok(name.toUpperCase() + '(1)  virtual command built into the workspace shell\n')
  },

  async env(ctx) {
    const rows = Object.keys(ctx.env).sort().map(key => key + '=' + ctx.env[key])
    return ok(rows.join('\n') + (rows.length > 0 ? '\n' : ''))
  },

  async date() { return ok(new Date().toISOString() + '\n') },
  async basename(ctx, argv) { return argv[1] === undefined ? fail('basename: missing operand\n') : ok(basenameVPath(argv[1]) + '\n') },
  async dirname(ctx, argv) { return argv[1] === undefined ? fail('dirname: missing operand\n') : ok(dirnameVPath(normalizeVPath(argv[1])) + '\n') },
}

function describe(path, info) {
  const kind = info.type === 'dir' ? 'd' : '-'
  return kind + 'rw-r--r--  1 user user ' + String(info.size).padStart(8) + ' ' + path
}

async function sliceLines(ctx, argv, name) {
  const { flags: f, rest } = parseFlags(argv.slice(1))
  let count = 10
  if (f.has('n')) count = Number(rest.shift() ?? 10)
  const source = rest[0]
  const text = source === undefined ? (ctx.stdin ?? '') : await ctx.world.readText(at(ctx.cwd, source))
  const rows = text.split('\n')
  if (rows.length > 0 && rows[rows.length - 1] === '') rows.pop()
  const picked = name === 'head' ? rows.slice(0, count) : rows.slice(Math.max(0, rows.length - count))
  return ok(picked.length === 0 ? '' : picked.join('\n') + '\n')
}

/**
 * One virtual shell session: cwd plus environment plus the world it reads.
 */
export class VirtualShell {
  /**
   * @param {import('./vfs.js').World} world the workspace world.
   * @param {{env?: Record<string, string>, runnerBinaries?: string[]}} [options] defaults.
   */
  constructor(world, options = {}) {
    this.world = world
    this.env = { PATH: '/bin:/opt/runner', HOME: '/', USER: 'agent', SHELL: '/bin/sh', ...options.env }
    this.runnerBinaries = options.runnerBinaries ?? []
  }

  /**
   * Run one command line.
   * @param {string} line the line.
   * @param {{cwd?: string, stdin?: string, env?: Record<string, string>}} [spec] per-call state.
   * @returns {Promise<{stdout: string, stderr: string, exitCode: number, cwd: string,
   *            unknown?: string[] | null}>} the outcome.
   */
  async run(line, spec = {}) {
    let cwd = normalizeVPath(spec.cwd ?? '/')
    const env = { ...this.env, ...(spec.env ?? {}) }
    let stdin = spec.stdin ?? ''
    let stdout = ''
    let stderr = ''
    let exitCode = 0
    const parts = statements(tokenize(line))
    for (const statement of parts) {
      if (statement.op === '&&' && exitCode !== 0) continue
      if (statement.op === '||' && exitCode === 0) continue
      const { stages } = pipeline(statement.tokens)
      if (stages.length > 1 && stages.some(stage => !Object.hasOwn(BUILTINS, stage.argv[0] ?? ''))) {
        return { stdout, stderr: 'pipelines may only combine builtin commands\n', exitCode: 2, cwd }
      }
      if (stages.length === 1 && !Object.hasOwn(BUILTINS, stages[0].argv[0] ?? '')) {
        return { stdout, stderr, exitCode, cwd, unknown: stages[0].argv }
      }
      let stageStdin = stdin
      for (let si = 0; si < stages.length; si++) {
        const stage = stages[si]
        const [name, ...rest] = stage.argv
        const ctx = { world: this.world, cwd, env, stdin: stageStdin, runnerBinaries: this.runnerBinaries }
        let result
        if (name === 'cd' || name === 'test' || name === '[' || name === 'pwd') result = await BUILTINS[name](ctx, [name, ...rest])
        else result = await BUILTINS[name](ctx, [name, ...rest])
        cwd = ctx.cwd
        env['?'] = String(result.exitCode)
        if (stage.stdin !== null) {
          try { stageStdin = await this.world.readText(at(cwd, stage.stdin)) }
          catch { return { stdout, stderr: name + ': ' + stage.stdin + ': No such file or directory\n', exitCode: 2, cwd } }
        }
        let outText = result.stdout
        if (stage.stdout !== null) {
          try {
            const target = at(cwd, stage.stdout)
            const previous = stage.stdoutAppend ? (await this.world.stat(target)) === undefined ? '' : await this.world.readText(target) : ''
            await this.world.writeText(target, previous + outText)
          } catch (error) { return { stdout, stderr: 'redirection: ' + error.message + '\n', exitCode: 2, cwd } }
          outText = ''
        }
        if (stage.stderr !== null) {
          try {
            const target = at(cwd, stage.stderr)
            const previous = stage.stderrAppend ? (await this.world.stat(target)) === undefined ? '' : await this.world.readText(target) : ''
            await this.world.writeText(target, previous + result.stderr)
          } catch { /* a failed stderr redirect must not mask the command */ }
        } else {
          stderr += result.stderr
        }
        if (si === stages.length - 1) stdout += outText
        stageStdin = outText
        exitCode = result.exitCode
      }
    }
    return { stdout, stderr, exitCode, cwd }
  }
}
