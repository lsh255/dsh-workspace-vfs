/**
 * The controlled runner: real binaries, temporary host scratch, no persistence.
 *
 * A command that is not a shell builtin is handled here. The runner materializes
 * the virtual working directory into a private scratch directory, runs the
 * binary there with a scrubbed environment, collects what changed, writes those
 * changes back into the workspace overlay, and destroys the scratch directory.
 *
 * Two invariants:
 *   * the scratch directory is removed on every path (success, failure, abort,
 *     timeout), and a startup sweep clears anything a crash left behind;
 *   * changed files are written back to the overlay only. Mount sources and the
 *     anchor directory are never touched by a run.
 *
 * The runner is honest about its weakest link: unless a sandbox is available,
 * the child process can write outside its scratch directory. That is recorded
 * in the audit log as unconfined, and surfaced in the UI.
 *
 * @module dsh-workspace-vfs/runner
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { joinVPath } from './paths.js'

/**
 * Host variables every child receives. This is an allowlist, not a keep-list:
 * anything else in the host environment (cloud keys, API tokens, arbitrary
 * deployment config) is simply not passed. Callers that need another variable
 * add it per run through `extraEnv`, or extend the deployment allowlist through
 * the runner's `envAllow` option.
 */
const KEEP_ENV = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC',
  'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'LANG', 'LC_ALL', 'SHELL',
  // Needed when the harness runtime is an Electron binary: the sandbox runner
  // entry is spawned with the same executable and would otherwise boot a window.
  'ELECTRON_RUN_AS_NODE',
]

/**
 * The environment a child receives: only the allowlisted host variables.
 *
 * The previous shape was a denylist (copy everything whose name does not match
 * `KEY|TOKEN|SECRET|...`), which silently leaked any credential whose name did
 * not advertise itself. Permission isolation needs the opposite default: deny
 * by omission, allow explicitly.
 *
 * @param {Record<string, string | undefined>} [source] defaults to process.env.
 * @param {readonly string[]} [extraAllow] deployment-specific variable names.
 * @returns {Record<string, string>} scrubbed environment.
 */
export function scrubbedEnv(source = process.env, extraAllow = []) {
  const allowed = new Set([...KEEP_ENV, ...extraAllow])
  const out = {}
  for (const key of allowed) {
    const value = source[key]
    if (typeof value === 'string' && value !== '') out[key] = value
  }
  return out
}

function sha1(buffer) {
  return createHash('sha1').update(buffer).digest('hex')
}

/** A refusal the caller can surface verbatim. */
export class RunnerError extends Error {
  /**
   * @param {string} code stable code.
   * @param {string} message text.
   */
  constructor(code, message) {
    super(message)
    this.name = 'RunnerError'
    this.code = code
  }
}

/**
 * Replace literal credential values inside an argv copy, for audit records.
 * A command may quote an injected secret; the audit keeps the shape but never
 * the value.
 * @param {readonly string[]} argv the executed argv.
 * @param {readonly string[]} values credential values to redact.
 * @returns {string[]} the redacted copy.
 */
export function redactArgv(argv, values) {
  const secrets = Array.isArray(values) ? values.filter(value => typeof value === 'string' && value !== '') : []
  if (secrets.length === 0) return [...argv]
  return argv.map(arg => secrets.reduce((text, value) => text.split(value).join('***'), arg))
}

/** Runs allowlisted binaries in a disposable host scratch directory. */
export class Runner {
  /**
   * @param {{pluginRoot: string, binaries?: string[], timeoutMs?: number,
   *          maxBytes?: number, maxFiles?: number, ttlMs?: number,
   *          envAllow?: string[],
   *          confine?: (argv: string[], policy: any, signal?: AbortSignal) => Promise<any>,
   *          requireSandbox?: boolean,
   *          sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access',
   *          audit?: {log: (record: Record<string, unknown>) => Promise<void>},
   *          log?: (line: string) => void}} options runner policy.
   */
  constructor(options) {
    this.pluginRoot = options.pluginRoot
    this.binaries = options.binaries ?? []
    this.timeoutMs = options.timeoutMs ?? 120000
    this.maxBytes = options.maxBytes ?? 200 * 1024 * 1024
    this.maxFiles = options.maxFiles ?? 20000
    this.ttlMs = options.ttlMs ?? 2 * 60 * 60 * 1000
    this.envAllow = options.envAllow ?? []
    this.confine = typeof options.confine === 'function' ? options.confine : null
    this.requireSandbox = options.requireSandbox === true
    this.sandboxMode = options.sandboxMode ?? 'workspace-write'
    this.maxConcurrent = options.maxConcurrent ?? 4
    this.active = 0
    this.waiters = []
    this.audit = options.audit
    this.log = options.log ?? (() => {})
    this.scratchRoot = join(options.pluginRoot, 'scratch')
  }

  /** Wait for a concurrency slot. */
  async acquire() {
    if (this.active < this.maxConcurrent) { this.active++; return }
    await new Promise(resolve => this.waiters.push(resolve))
    this.active++
  }

  /** Release a concurrency slot and hand it to the oldest waiter. */
  release() {
    this.active--
    const next = this.waiters.shift()
    if (next !== undefined) next()
  }

  /**
   * Whether a binary is allowed.
   * @param {string} name program name as typed.
   * @returns {boolean} true when allowlisted.
   */
  allows(name) {
    return this.binaries.includes(name)
  }

  /**
   * Delete scratch directories left behind by a crash or an older process.
   * @returns {Promise<number>} directories removed.
   */
  async gc() {
    let removed = 0
    let workspaces
    try { workspaces = await readdir(this.scratchRoot, { withFileTypes: true }) } catch { return 0 }
    for (const workspace of workspaces) {
      if (!workspace.isDirectory()) continue
      const dir = join(this.scratchRoot, workspace.name)
      let runs
      try { runs = await readdir(dir, { withFileTypes: true }) } catch { continue }
      for (const run of runs) {
        if (!run.isDirectory()) continue
        const path = join(dir, run.name)
        const match = /^run-(\d+)-(\d+)-/.exec(run.name)
        const age = Date.now() - (match === null ? 0 : Number(match[2]))
        const alive = match !== null && match[1] === String(process.pid)
        if (alive && age < this.ttlMs) continue
        if (!alive || age >= this.ttlMs) {
          try { await rm(path, { recursive: true, force: true }); removed++ } catch { /* next sweep */ }
        }
      }
    }
    return removed
  }

  /**
   * Run one command line's argv in the world's current directory.
   * @param {{world: any, wsId: string, argv: string[], cwd: string,
   *          signal?: AbortSignal, timeoutMs?: number, extraEnv?: Record<string, string>,
   *          stdin?: string, sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access',
   *          sessionId?: string}} spec run inputs; `timeoutMs <= 0` arms no timer.
   * @returns {Promise<{stdout: string, stderr: string, exitCode: number, changed: string[],
   *            deleted: string[], unconfined: boolean, sandbox?: {mode: string, enforcement: string, confined: boolean}}>} the outcome.
   */
  async run(spec) {
    const name = spec.argv[0]
    if (!this.allows(name)) throw new RunnerError('ENOTALLOWED', 'command not found: ' + name)
    const runId = 'run-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
    const root = join(this.scratchRoot, spec.wsId, runId)
    const work = join(root, 'work')
    await mkdir(work, { recursive: true })
    const timeoutMs = spec.timeoutMs ?? this.timeoutMs
    const snapshot = new Map()
    let unconfined = true
    let sandbox
    // A command may quote an injected credential. The audit keeps the command
    // shape but must not persist the value: replace known credential values
    // with `***` before the record is written.
    const credentialValues = Array.isArray(spec.credentialValues) ? spec.credentialValues.filter(value => typeof value === 'string' && value !== '') : []
    const auditArgv = redactArgv(spec.argv, credentialValues)
    await this.acquire()
    try {
      await this.materialize(spec.world, spec.cwd, work, snapshot)
      const confined = await this.confineFor(spec, work)
      const argv = confined !== undefined ? confined.argv : spec.argv
      const outcome = await this.spawn(argv, work, spec, timeoutMs)
      const diff = await this.collect(work, snapshot)
      const changed = []
      const deleted = []
      for (const [rel, entry] of diff.changed) {
        try {
          const bytes = await readFile(join(work, ...rel.split('/')))
          await spec.world.writeText(joinVPath(spec.cwd, rel), bytes)
          changed.push(joinVPath(spec.cwd, rel))
        } catch (error) {
          await this.note({ kind: 'runner-write-skipped', wsId: spec.wsId, path: rel, reason: error && error.message ? error.message : String(error) })
        }
      }
      for (const rel of diff.deleted) {
        try {
          await spec.world.delete(joinVPath(spec.cwd, rel))
          deleted.push(joinVPath(spec.cwd, rel))
        } catch (error) {
          await this.note({ kind: 'runner-delete-skipped', wsId: spec.wsId, path: rel, reason: error && error.message ? error.message : String(error) })
        }
      }
      const runnerFailed = confined !== undefined && matchesRunnerFailure(outcome.stderr, outcome.exitCode, confined.runnerFailureRules)
      sandbox = confined !== undefined
        ? {
          mode: spec.sandboxMode ?? this.sandboxMode,
          denied: !runnerFailed && matchesDenial(outcome.stderr, outcome.exitCode, confined.denialSignatures),
          ...(typeof confined.enforcement === 'string' ? { enforcement: confined.enforcement } : {}),
          ...(runnerFailed ? { runnerFailed: true } : {}),
        }
        : undefined
      unconfined = confined === undefined
      await this.note({
        kind: 'runner-run',
        wsId: spec.wsId,
        argv: auditArgv,
        cwd: spec.cwd,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        changed: changed.length,
        deleted: deleted.length,
        unconfined,
        ...(sandbox === undefined ? {} : { sandbox }),
        // Credential values never reach the audit log; the keys are enough to
        // prove which mount injected what.
        ...(Array.isArray(spec.credentialKeys) && spec.credentialKeys.length > 0 ? { credentialKeys: spec.credentialKeys } : {}),
        ...(typeof spec.mountId === 'string' && spec.mountId !== '' ? { mountId: spec.mountId } : {}),
      })
      return { ...outcome, changed, deleted, unconfined, ...(sandbox === undefined ? {} : { sandbox }) }
    } finally {
      try { await rm(root, { recursive: true, force: true }) } catch (error) {
        this.log('runner scratch not removed: ' + root + ' :: ' + String(error && error.message || error))
      }
      this.release()
    }
  }

  /**
   * Wrap one argv under the host's sandbox, when a provider is available and
   * the call is not explicitly `danger-full-access`. A provider that fails
   * falls back to an unconfined run unless `requireSandbox` makes the run fail
   * closed; either way the outcome is audited honestly.
   * @param {{argv: string[], wsId: string, signal?: AbortSignal,
   *          sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access',
   *          sessionId?: string}} spec run inputs.
   * @param {string} work scratch work directory (the confined writable root).
   * @returns {Promise<any | undefined>} the confined argv description, or undefined.
   */
  async confineFor(spec, work) {
    if (this.confine === null) return undefined
    const mode = spec.sandboxMode ?? this.sandboxMode
    if (mode === 'danger-full-access') return undefined
    const policy = {
      mode,
      workspaceRoot: work,
      additionalWritableRoots: [],
      ...(typeof spec.sessionId === 'string' && spec.sessionId !== '' ? { sessionId: spec.sessionId } : {}),
    }
    try {
      const result = await this.confine(spec.argv, policy, spec.signal)
      if (result === undefined || result === null || !Array.isArray(result.argv) || result.argv.length === 0) return undefined
      return result
    } catch (error) {
      const message = error && error.message ? String(error.message) : String(error)
      if (this.requireSandbox) throw new RunnerError('SANDBOX_UNAVAILABLE', 'sandbox is required but unavailable for ' + spec.argv[0] + ': ' + message)
      await this.note({ kind: 'sandbox-unavailable', wsId: spec.wsId, argv: redactArgv(spec.argv, spec.credentialValues), mode, reason: message })
      return undefined
    }
  }

  /** Copy the virtual subtree at one virtual directory into the scratch work dir. */
  async materialize(world, vpath, work, snapshot) {
    let files = 0
    let bytes = 0
    const walk = async (dir, rel) => {
      const entries = await world.list(dir)
      for (const entry of entries) {
        const child = joinVPath(dir, entry.name)
        const childRel = rel === '' ? entry.name : rel + '/' + entry.name
        if (entry.type === 'dir') {
          await mkdir(join(work, ...childRel.split('/')), { recursive: true })
          await walk(child, childRel)
          continue
        }
        const content = await world.readBytes(child)
        files++
        bytes += content.length
        if (files > this.maxFiles) throw new RunnerError('ETOOBIG', 'working directory exceeds ' + String(this.maxFiles) + ' files')
        if (bytes > this.maxBytes) throw new RunnerError('ETOOBIG', 'working directory exceeds ' + String(this.maxBytes) + ' bytes')
        const target = join(work, ...childRel.split('/'))
        const parent = target.slice(0, Math.max(target.lastIndexOf('\\'), target.lastIndexOf('/')))
        await mkdir(parent, { recursive: true })
        await writeFile(target, content)
        snapshot.set(childRel, sha1(content))
      }
    }
    const info = await world.stat(vpath)
    if (info === undefined) throw new RunnerError('ENOENT', 'working directory does not exist: ' + vpath)
    if (info.type !== 'dir') throw new RunnerError('ENOTDIR', 'not a directory: ' + vpath)
    await walk(vpath, '')
  }

  /** Spawn the binary (or the sandbox wrapper around it), bounded by timeout and abort signal. */
  async spawn(argv, work, spec, timeoutMs) {
    const [name, ...args] = argv
    const env = { ...scrubbedEnv(process.env, this.envAllow), ...(spec.extraEnv ?? {}) }
    const wantsStdin = typeof spec.stdin === 'string'
    return await new Promise((resolve, reject) => {
      const child = spawn(name, args, { cwd: work, env, shell: false, windowsHide: true, stdio: [wantsStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const cap = 200000
      // `timeoutMs <= 0` means the caller bounds its own wait (`onExpiry: 'none'`).
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          timedOut = true
          killTree(child.pid)
        }, timeoutMs)
        : undefined
      if (wantsStdin && child.stdin !== null) {
        child.stdin.on('error', () => { /* the child may exit before reading its stdin */ })
        child.stdin.end(spec.stdin)
      }
      const onAbort = () => killTree(child.pid)
      if (spec.signal !== undefined) spec.signal.addEventListener('abort', onAbort, { once: true })
      child.stdout.on('data', (chunk) => { if (stdout.length < cap) stdout += chunk.toString('utf8') })
      child.stderr.on('data', (chunk) => { if (stderr.length < cap) stderr += chunk.toString('utf8') })
      child.on('error', (error) => {
        if (timer !== undefined) clearTimeout(timer)
        if (spec.signal !== undefined) spec.signal.removeEventListener('abort', onAbort)
        reject(new RunnerError('ESPAWN', 'cannot run ' + name + ': ' + error.message))
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (spec.signal !== undefined) spec.signal.removeEventListener('abort', onAbort)
        resolve({ stdout, stderr, timedOut, exitCode: timedOut ? 124 : (code ?? 0) })
      })
    })
  }

  /** Compare the scratch tree with the materialized snapshot. */
  async collect(work, snapshot) {
    const changed = new Map()
    const seen = new Set()
    const walk = async (dir, rel) => {
      const entries = await readdir(dir, { withFileTypes: true })
      for (const entry of entries) {
        const childRel = rel === '' ? entry.name : rel + '/' + entry.name
        const path = join(dir, entry.name)
        if (entry.isDirectory()) { await walk(path, childRel); continue }
        seen.add(childRel)
        const content = await readFile(path)
        const hash = sha1(content)
        if (snapshot.get(childRel) !== hash) changed.set(childRel, { size: content.length })
      }
    }
    await walk(work, '')
    const deleted = [...snapshot.keys()].filter(rel => !seen.has(rel))
    return { changed, deleted }
  }

  /** Record one audit line, tolerating a missing log. */
  async note(record) {
    if (this.audit === undefined) return
    await this.audit.log(record)
  }
}

/**
 * Kill a process and its children on either platform.
 * @param {number | undefined} pid the child pid.
 * @returns {void}
 */
export function killTree(pid) {
  if (typeof pid !== 'number') return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.on('error', () => {})
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch { /* the process is already gone */ }
}

/**
 * Whether a failed run's stderr names one of the backend's denial signatures.
 * A denial means confinement worked; it is not a runner failure.
 * @param {string} stderr child stderr.
 * @param {number} exitCode child exit code.
 * @param {readonly string[]} signatures backend denial dialect.
 * @returns {boolean} true when the failure is a confinement denial.
 */
export function matchesDenial(stderr, exitCode, signatures) {
  if (typeof exitCode !== 'number' || exitCode === 0) return false
  if (!Array.isArray(signatures) || signatures.length === 0) return false
  const text = String(stderr ?? '').toLowerCase()
  return signatures.some(signature => typeof signature === 'string' && signature !== '' && text.includes(signature.toLowerCase()))
}

/**
 * Whether the sandbox runner itself failed before the command could run.
 * @param {string} stderr child stderr.
 * @param {number} exitCode child exit code.
 * @param {readonly any[]} rules backend runner-failure rules.
 * @returns {boolean} true when a fatal runner line matched its rule.
 */
export function matchesRunnerFailure(stderr, exitCode, rules) {
  if (!Array.isArray(rules) || rules.length === 0) return false
  const lines = String(stderr ?? '').split('\n')
  for (const rule of rules) {
    if (rule === null || typeof rule !== 'object' || !Array.isArray(rule.fatalSignatures)) continue
    if (Array.isArray(rule.allowedExitCodes) && !rule.allowedExitCodes.includes(exitCode)) continue
    const informational = Array.isArray(rule.informationalLines) ? rule.informationalLines.map(line => String(line).toLowerCase()) : []
    for (const line of lines) {
      if (informational.includes(line.toLowerCase())) continue
      for (const signature of rule.fatalSignatures) {
        if (typeof signature === 'string' && signature !== '' && line.toLowerCase().includes(signature.toLowerCase())) return true
      }
    }
  }
  return false
}
