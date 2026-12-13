/**
 * `ctx.shell` over the workspace world.
 *
 * bash/pwsh commands resolve through the same seam as files: builtins run
 * in-process against the world's overlay, anything on the runner allowlist
 * runs in the controlled runner (scratch directory, scrubbed environment,
 * changes written back to the overlay only), and anything else reports
 * command not found.
 *
 * This provider deliberately stays **foreground-shaped**: the command runs to
 * completion before `execute` resolves and the handle is already settled, so
 * the background path of the tools degrades to "finished immediately" rather
 * than pretending to stream. The handle still carries an incremental
 * `readOutput` cursor, `observed` offset readers, and `result()`, because the
 * job surface reads those on both paths.
 *
 * The environment is a policy, not an inheritance: the runner starts from
 * `scrubbedEnv()` (a short allowlist of host variables, no secrets) and merges
 * only the request's explicit `env` and the harness-owned `dshEnv`. Builtins
 * see the same merge.
 *
 * @module dsh-workspace-vfs/plugin/shell
 */

import { VirtualShell } from '../lib/shell.js'
import { commandVerdict } from '../lib/policy.js'
import { HiddenWorld } from '../lib/hidden-world.js'
import { RunnerError } from '../lib/runner.js'
import { assertFree } from '../lib/handover.js'

const DEFAULT_TIMEOUT = 120000
const MAX_TIMEOUT = 600000
const DEFAULT_STDOUT = 200000
const STDERR_CAP = 64000

/**
 * Truncate one captured stream, keeping its tail.
 * @param {string} text captured text.
 * @param {number} cap maximum bytes.
 * @returns {{text: string, truncated: boolean}} the collected output.
 */
function collected(text, cap) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= cap) return { text, truncated: false }
  return { text: buffer.subarray(buffer.length - cap).toString('utf8'), truncated: true }
}

/**
 * A non-consuming offset reader over one captured stream.
 * @param {string} text captured text.
 * @returns {{readFrom: (fromByte: number) => {text: string, nextOffset: number, lossy: boolean}}} the reader.
 */
function offsetReader(text) {
  let sent = false
  return {
    readFrom(fromByte) {
      if (sent) return { text: '', nextOffset: Buffer.byteLength(text, 'utf8'), lossy: false }
      sent = true
      return { text, nextOffset: Buffer.byteLength(text, 'utf8'), lossy: false }
    },
  }
}

/**
 * The environment one command runs with: the request's ordinary entries first,
 * then the harness-owned DSH_* snapshot (so a caller cannot displace a managed
 * fact). Undefined values are dropped.
 * @param {Record<string, string> | undefined} env caller entries.
 * @param {Record<string, string> | undefined} dshEnv managed entries.
 * @returns {Record<string, string>} the merged environment.
 */
function mergedEnv(env, dshEnv) {
  const out = {}
  for (const source of [env, dshEnv]) {
    if (source === undefined || source === null) continue
    for (const [key, value] of Object.entries(source)) if (typeof value === 'string') out[key] = value
  }
  return out
}

/** Sandbox mode ranks, narrowest first; used to intersect with the DSH preset. */
const MODE_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }

/**
 * The narrower of two sandbox modes. A workspace may narrow the DSH preset but
 * never widen it.
 * @param {string | undefined} a first mode.
 * @param {string | undefined} b second mode.
 * @returns {string | undefined} the narrower mode.
 */
function narrowestMode(a, b) {
  const valid = value => value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access'
  if (!valid(a)) return valid(b) ? b : undefined
  if (!valid(b)) return a
  return MODE_RANK[a] <= MODE_RANK[b] ? a : b
}

/** The `ctx.shell` provider. */
export class WorkspaceShell {
  /**
   * @param {any} ctx host context.
   * @param {{workdir?: string, timeoutMs?: number, maxTimeoutMs?: number, stdoutMaxBytes?: number}} [config] defaults.
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.workdir = config.workdir ?? ''
    this.defaultTimeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT
    this.maxTimeoutMs = config.maxTimeoutMs ?? MAX_TIMEOUT
    this.stdoutMaxBytes = config.stdoutMaxBytes ?? DEFAULT_STDOUT
  }

  /**
   * The sandbox mode this executor applies by default. `undefined` is honest:
   * without a host sandbox provider commands run in the controlled runner
   * (scratch + scrubbed env) but are not confined by the OS, and the audit
   * records `unconfined: true`. With a provider, workspace commands default to
   * `workspace-write` (a virtual workspace narrows the DSH preset); a
   * passthrough workspace inherits the preset instead.
   * @returns {'workspace-write' | undefined} the default mode.
   */
  get sandboxMode() {
    const sandbox = typeof this.ctx?.get === 'function' ? this.ctx.get('sandbox') : undefined
    if (sandbox === undefined || sandbox === null || typeof sandbox.confine !== 'function') return undefined
    return 'workspace-write'
  }

  /** The workspace service, ready. */
  async service() {
    const svc = this.ctx.get('workspaceVfs')
    if (svc === undefined || svc === null) throw new Error('workspace-vfs service is not available')
    await svc.ready
    return svc
  }

  /**
   * Fill defaults for one request.
   * @param {any} request caller request.
   * @returns {any} the resolved spec.
   */
  resolve(request) {
    const timeoutMs = Math.min(request.timeoutMs ?? this.defaultTimeoutMs, this.maxTimeoutMs)
    return {
      command: request.command,
      workdir: request.workdir ?? this.workdir,
      timeoutMs,
      onExpiry: request.onExpiry ?? 'kill',
      stdoutMaxBytes: request.stdoutMaxBytes ?? this.stdoutMaxBytes,
      signal: request.signal,
      stdin: request.stdin,
      env: request.env,
      dshEnv: request.dshEnv,
      sandboxPolicy: request.sandboxPolicy,
      sessionId: request.sessionId,
    }
  }

  /**
   * Run one command and return a settled foreground handle.
   * @param {any} spec resolved spec.
   * @returns {Promise<any>} the execution handle.
   */
  async execute(spec) {
    const svc = await this.service()
    const owner = spec.workdir === '' ? undefined : await svc.workspaceForPath(spec.workdir)
    const env = mergedEnv(spec.env, spec.dshEnv)
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let exitCode = 0
    let timedOut = false
    let aborted = false
    let unconfined = false
    let sandbox
    if (owner === undefined || owner === null) {
      stderr = 'bash: no workspace owns the working directory: ' + String(spec.workdir) + '\n'
      exitCode = 2
    } else {
      const policy = svc.effectivePolicyOf(owner.wsId)
      const verdict = commandVerdict(policy, spec.command)
      if (verdict.denied) {
        // A policy denial is final: it never becomes an approval prompt, and
        // the agent cannot widen its own workspace.
        stderr = 'bash: command denied by workspace policy'
          + (verdict.rule !== null ? ' (' + verdict.rule + ')' : '')
          + ': ' + spec.command + '\n'
        exitCode = 126
        try {
          await svc.audit.log({ kind: 'policy-denied', wsId: owner.wsId, command: spec.command, reason: verdict.reason, rule: verdict.rule })
        } catch { /* auditing is best effort */ }
        try {
          svc.recordDecision({
            kind: 'command-denied',
            wsId: owner.wsId,
            status: 'denied',
            detail: { command: spec.command, rule: verdict.rule, reason: verdict.reason },
          })
        } catch { /* the ledger is advisory */ }
      } else {
        const world = await svc.worldFor(owner.wsId)
        // Hidden paths must read as absent everywhere, not only through
        // ctx.fs: the builtins and the runner materializer share this view.
        const view = new HiddenWorld(world, policy, {
          onHidden: vpath => {
            try {
              Promise.resolve(svc.audit.log({ kind: 'policy-hidden', wsId: owner.wsId, vpath, rule: svc.hiddenRuleFor(owner.wsId, vpath), source: 'shell' })).catch(() => {})
            } catch { /* audit is best effort */ }
          },
        })
        const shell = new VirtualShell(view, { runnerBinaries: svc.runner.binaries })
        const result = await shell.run(spec.command, { cwd: owner.vpath, stdin: spec.stdin, env })
        stdout += result.stdout
        stderr += result.stderr
        exitCode = result.exitCode
        if (result.unknown !== undefined && result.unknown !== null) {
          // `onExpiry: 'none'` arms no timer: the caller bounds its own wait.
          const timeoutMs = spec.onExpiry === 'none' ? 0 : spec.timeoutMs
          const entry = svc.store.get(owner.wsId)
          const passthrough = entry !== undefined && entry.host === true
          const requestedMode = spec.sandboxPolicy !== undefined && spec.sandboxPolicy !== null ? spec.sandboxPolicy.mode : undefined
          // A virtual workspace narrows the DSH preset to at most
          // `workspace-write`; a passthrough workspace inherits the preset.
          const callMode = passthrough ? requestedMode : narrowestMode(requestedMode, 'workspace-write')
          const runnerCwd = typeof result.cwd === 'string' && result.cwd !== '' ? result.cwd : owner.vpath
          // Mount credentials are injected only when the command runs inside
          // that mount's subtree; the audit gets the keys, never the values.
          const mountEnv = svc.mountEnvFor(owner.wsId, runnerCwd)
          const runnerEnv = mountEnv === undefined ? env : { ...env, ...mountEnv.env }
          try {
            const outcome = await svc.runner.run({
              world: view,
              wsId: owner.wsId,
              argv: result.unknown,
              // The line may have `cd`-ed before this stage; run there, not at
              // the request's original working directory.
              cwd: runnerCwd,
              signal: spec.signal,
              timeoutMs,
              extraEnv: runnerEnv,
              stdin: spec.stdin,
              sandboxMode: callMode,
              ...(mountEnv === undefined ? {} : { credentialKeys: mountEnv.keys }),
              ...(mountEnv === undefined ? {} : { credentialValues: Object.values(mountEnv.env) }),
              ...(mountEnv === undefined ? {} : { mountId: mountEnv.mountId }),
              sessionId: spec.sandboxPolicy !== undefined && spec.sandboxPolicy !== null && typeof spec.sandboxPolicy.sessionId === 'string'
                ? spec.sandboxPolicy.sessionId
                : spec.sessionId,
            })
            stdout += outcome.stdout
            stderr += outcome.stderr
            exitCode = outcome.exitCode
            timedOut = outcome.timedOut === true
            unconfined = outcome.unconfined === true
            sandbox = outcome.sandbox
          } catch (error) {
            if (error instanceof RunnerError && error.code === 'ENOTALLOWED') {
              stderr += result.unknown[0] + ': command not found\n'
              exitCode = 127
            } else {
              stderr += String(error && error.message ? error.message : error) + '\n'
              exitCode = 1
            }
          }
        }
      }
    }
    aborted = timedOut !== true && spec.signal !== undefined && spec.signal.aborted === true
    if (aborted) exitCode = 130
    const elapsed = Date.now() - started
    const out = collected(stdout, spec.stdoutMaxBytes)
    const err = collected(stderr, STDERR_CAP)
    const runResult = {
      exitCode,
      signal: null,
      timedOut,
      aborted,
      timeoutMs: spec.timeoutMs,
      stdout: out,
      stderr: err,
      ...(sandbox === undefined ? {} : { sandbox }),
    }
    // A background reader drains this cursor once; the foreground reader uses
    // result(). stderr is marked so a combined delta stays parseable.
    const combinedText = stdout + (stderr === '' ? '' : '\n[stderr]\n' + stderr)
    let cursor = 0
    const handle = {
      status: 'completed',
      exitCode,
      signal: null,
      done: Promise.resolve(),
      elapsedMs: elapsed,
      unconfined,
      readOutput() {
        const delta = combinedText.slice(cursor)
        cursor = combinedText.length
        return { delta, lossy: false }
      },
      observed: { stdout: offsetReader(out.text), stderr: offsetReader(err.text) },
      kill() { return false },
      result: async () => runResult,
    }
    return handle
  }
}

export const name = 'workspace-vfs-shell'
export const inject = ['workspaceVfs']

/**
 * Publish the provider as ctx.shell, and keep the PowerShell tool out of every
 * agent.
 *
 * The stock `pwsh-sandbox` (the Windows `ctx.shell` provider) is disabled by
 * this package's bundle patch while the bundle is selected; providing `shell`
 * without that would be a duplicate-service error (see the handover guard at
 * the top of `apply`). The **agent preset** also registers its own
 * `tool-pwsh` inside the preset scope, which a profile patch cannot reach (the
 * preset is a separate loader subtree). The workspace shell speaks a POSIX
 * command language, so that tool is denied in each agent's own scope instead:
 * a scoped restriction hides ancestor tools for that agent only.
 *
 * @param {any} ctx host context.
 * @param {any} [config] provider config.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  assertFree(ctx, 'shell')
  const provider = new WorkspaceShell(ctx, config)
  if (typeof ctx.provide === 'function') ctx.provide('shell', provider)
  else ctx.reflect.provide('shell', provider)
  if (typeof ctx.on !== 'function') return
  ctx.on('agent/created', (payload) => {
    const agent = payload !== undefined && payload !== null ? payload.agent : undefined
    const scoped = agent !== undefined && agent !== null ? agent.ctx : undefined
    const tools = scoped !== undefined && scoped !== null ? scoped.tools : undefined
    if (tools === undefined || tools === null || typeof tools.restrict !== 'function') return
    try {
      // A restriction is intersected with inherited ones; an agent cannot
      // re-add a denied tool, and our own scoped registrations stay visible.
      tools.restrict({ deny: ['pwsh'] })
    } catch (error) {
      // A build without the preset's pwsh row answers "unknown tool"; the tool
      // is already absent, so this is not a failure.
      try {
        ctx.logger?.warn?.('[workspace-vfs] pwsh restriction skipped: ' + String(error && error.message || error))
      } catch { /* logging is best effort */ }
    }
  })
}
