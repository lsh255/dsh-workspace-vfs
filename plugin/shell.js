/**
 * ctx.shell over the workspace world.
 *
 * Builtins run in-process against the overlay; anything on the runner
 * allowlist runs in the controlled runner; anything else reports command not
 * found. The seam is foreground-only: every call completes before execute
 * returns, which is the bash tool's default shape.
 *
 * @module dsh-workspace-vfs/plugin/shell
 */

import { VirtualShell } from '../lib/shell.js'
import { RunnerError } from '../lib/runner.js'

const DEFAULT_TIMEOUT = 120000
const MAX_TIMEOUT = 600000
const DEFAULT_STDOUT = 200000

function collected(text, cap) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= cap) return { text, truncated: false }
  return { text: buffer.subarray(buffer.length - cap).toString('utf8'), truncated: true }
}

function offsetReader(text) {
  let sent = false
  return {
    readFrom(fromByte) {
      if (sent) return { text: '', nextOffset: Buffer.byteLength(text, 'utf8'), lossy: false }
      sent = true
      const bytes = Buffer.from(text, 'utf8')
      return { text, nextOffset: bytes.length, lossy: false }
    },
  }
}

/** The ctx.shell provider. */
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
    this.shellCache = new Map()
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
      onExpiry: 'kill',
      stdoutMaxBytes: request.stdoutMaxBytes ?? this.stdoutMaxBytes,
      signal: request.signal,
      stdin: request.stdin,
      env: request.env,
      dshEnv: request.dshEnv,
      sandboxPolicy: request.sandboxPolicy,
    }
  }

  /**
   * Run one command and return a completed handle.
   * @param {any} spec resolved spec.
   * @returns {Promise<any>} the execution handle.
   */
  async execute(spec) {
    const svc = await this.service()
    const owner = spec.workdir === '' ? undefined : await svc.workspaceForPath(spec.workdir)
    const started = Date.now()
    let stdout = ''
    let stderr = ''
    let exitCode = 0
    let timedOut = false
    if (owner === undefined) {
      stderr = 'bash: no workspace owns the working directory: ' + String(spec.workdir) + '\n'
      exitCode = 2
    } else {
      const world = await svc.worldFor(owner.wsId)
      const shell = new VirtualShell(world, { runnerBinaries: svc.runner.binaries })
      const result = await shell.run(spec.command, { cwd: owner.vpath, stdin: spec.stdin, env: spec.env })
      stdout += result.stdout
      stderr += result.stderr
      exitCode = result.exitCode
      if (result.unknown !== undefined && result.unknown !== null) {
        try {
          const outcome = await svc.runner.run({
            world,
            wsId: owner.wsId,
            argv: result.unknown,
            cwd: owner.vpath,
            signal: spec.signal,
            timeoutMs: spec.timeoutMs,
            extraEnv: spec.env,
          })
          stdout += outcome.stdout
          stderr += outcome.stderr
          exitCode = outcome.exitCode
          timedOut = outcome.timedOut === true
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
    const elapsed = Date.now() - started
    const out = collected(stdout, spec.stdoutMaxBytes)
    const err = collected(stderr, 64000)
    const runResult = {
      exitCode,
      signal: null,
      timedOut,
      aborted: false,
      timeoutMs: spec.timeoutMs,
      stdout: out,
      stderr: err,
    }
    const handle = {
      status: 'completed',
      exitCode,
      signal: null,
      done: Promise.resolve(),
      readOutput() { return { delta: '', lossy: false } },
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
 * Publish the provider as ctx.shell.
 * @param {any} ctx host context.
 * @param {any} [config] provider config.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  if (typeof ctx.provide === 'function') ctx.provide('shell', new WorkspaceShell(ctx, config))
  else ctx.reflect.provide('shell', new WorkspaceShell(ctx, config))
}
