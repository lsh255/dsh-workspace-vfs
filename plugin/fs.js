/**
 * ctx.fs over the workspace world.
 *
 * Every call is resolved against the acting workspace (derived from the cwd the
 * caller passes), so a path is only reachable when the grant matrix allows it.
 * Writes land in the overlay; read-only mounts refuse; peers are read-only and
 * absent unless granted.
 *
 * @module dsh-workspace-vfs/plugin/fs
 */

import { isHostAbsolute, isInsideVPath, joinVPath, normalizeVPath, toHost, toVirtual } from '../lib/paths.js'
import { VfsError } from '../lib/vfs.js'
import { assertFree } from '../lib/handover.js'

const ERROR_CODES = {
  ENOENT: 'FS_NOT_FOUND',
  EACCES: 'FS_PERMISSION_DENIED',
  EROFS: 'FS_PERMISSION_DENIED',
  EISDIR: 'FS_NOT_REGULAR_FILE',
  ENOTDIR: 'FS_NOT_DIRECTORY',
  ENOTEMPTY: 'FS_IO_ERROR',
  EEXIST: 'FS_IO_ERROR',
}

/** A filesystem failure carrying one stable FS_* code. */
export class WorkspaceFsError extends Error {
  /**
   * @param {string} code FS_* code.
   * @param {string} message text.
   */
  constructor(code, message) {
    super(message)
    this.name = 'FsError'
    this.code = code
  }
}

function toFsError(error, path) {
  if (error instanceof WorkspaceFsError) return error
  const code = error && error.code !== undefined ? ERROR_CODES[error.code] ?? 'FS_IO_ERROR' : 'FS_IO_ERROR'
  return new WorkspaceFsError(code, error && error.message ? error.message : String(error))
}

function rootOf(hostPath) {
  const normalized = String(hostPath).replaceAll('\\', '/')
  if (normalized.startsWith('//')) {
    const parts = normalized.slice(2).split('/').filter(Boolean)
    return parts.length === 0 ? '/' : '//' + parts[0] + (parts.length > 1 ? '/' + parts[1] : '')
  }
  const match = /^([A-Za-z]:)\//.exec(normalized)
  return match === null ? '/' : match[1] + '/'
}

function readOnly(policy) {
  return policy !== undefined && policy !== null && policy.mode === 'read-only'
}

function denyReadOnly() {
  return new WorkspaceFsError('FS_PERMISSION_DENIED', 'file access denied under read-only mode')
}

/**
 * Apply ordered hunks to LF text, or report failure.
 * @param {string} text original content.
 * @param {readonly any[]} hunks ordered hunks.
 * @returns {string | null} patched text, or null when a hunk did not match.
 */
export function applyHunks(text, hunks) {
  let lines = text.split('\n')
  let cursor = 0
  for (const hunk of hunks) {
    const oldLines = Array.isArray(hunk.oldLines) ? hunk.oldLines : []
    const newLines = Array.isArray(hunk.newLines) ? hunk.newLines : []
    let from = cursor
    if (typeof hunk.context === 'string' && hunk.context !== '') {
      const anchorLine = lines.findIndex((line, index) => index >= cursor && line.includes(hunk.context))
      if (anchorLine === -1) return null
      from = anchorLine
    }
    let found = -1
    if (oldLines.length === 0) found = from
    else {
      for (let i = from; i + oldLines.length <= lines.length; i++) {
        let hit = true
        for (let j = 0; j < oldLines.length; j++) { if (lines[i + j] !== oldLines[j]) { hit = false; break } }
        if (hit) { found = i; break }
      }
    }
    if (found === -1) return null
    lines = [...lines.slice(0, found), ...newLines, ...lines.slice(found + oldLines.length)]
    cursor = found + newLines.length
  }
  return lines.join('\n')
}

/** The ctx.fs provider. */
export class WorkspaceFileSystem {
  /**
   * @param {any} ctx host context.
   * @param {{cwd?: string}} [config] provider config.
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.defaultCwd = config.cwd ?? ''
  }

  /**
   * The sandbox mode this provider honors on mutations, or undefined without a
   * policy service.
   *
   * DSH's file tools read this capability fact to decide whether to resolve a
   * policy at all: when it is undefined they pass no `sandboxPolicy`, so a
   * `read-only` permission preset would never reach the writes below. The
   * deployment default is enough here — a per-session override is resolved by
   * the tool layer and arrives as the per-call policy.
   *
   * @returns {string | undefined} the deployment sandbox mode.
   */
  get sandboxMode() {
    if (typeof this.ctx?.get !== 'function') return undefined
    const policy = this.ctx.get('sandboxPolicy')
    if (policy === undefined || policy === null) return undefined
    if (typeof policy.defaultMode === 'string') return policy.defaultMode
    if (typeof policy.resolve === 'function') {
      try { return policy.resolve({}).mode } catch { /* no default to report */ }
    }
    return undefined
  }

  /** The workspace service, ready. */
  async service() {
    const svc = this.ctx.get('workspaceVfs')
    if (svc === undefined || svc === null) throw new WorkspaceFsError('FS_IO_ERROR', 'workspace-vfs service is not available')
    await svc.ready
    return svc
  }

  /**
   * Resolve one caller path into a target carrying its workspace and virtual path.
   * @param {string} path caller path (host absolute or virtual relative).
   * @param {{cwd?: string, signal?: AbortSignal}} [opts] resolution options.
   * @returns {Promise<any>} the target.
   */
  async resolve(path, opts = {}) {
    const svc = await this.service()
    const cwdHost = opts.cwd !== undefined && opts.cwd !== '' ? opts.cwd : this.defaultCwd
    const actor = cwdHost === '' ? undefined : await svc.workspaceForPath(cwdHost)
    if (actor === undefined) {
      // Outside every workspace: keep the stock behaviour instead of failing
      // outright. The virtual world only claims workspace content.
      const absolute = isHostAbsolute(path) ? path : cwdHost
      const anchor = isHostAbsolute(absolute) ? rootOf(absolute) : cwdHost
      if (anchor === '') throw new WorkspaceFsError('FS_NOT_FOUND', 'no workspace owns this path: ' + String(cwdHost))
      const world = await svc.hostWorldFor(anchor)
      const vpath = isHostAbsolute(path)
        ? (toVirtual(path, anchor) !== undefined ? toVirtual(path, anchor) : normalizeVPath(path.slice(anchor.replaceAll('\\', '/').length) || '/'))
        : normalizeVPath(joinVPath('/', path))
      return this.targetOf('host', vpath, world)
    }
    const base = actor.vpath
    let vpath
    if (isHostAbsolute(path)) {
      // Resolve against the deepest owning workspace: a nested anchor is a
      // workspace in its own right, not a subdirectory of its parent's world.
      const owner = await svc.workspaceForPath(path)
      if (owner === undefined) {
        // Outside every workspace (the harness install, a temp file, a tool's
        // own assets). Keep the stock behaviour: read and write the host.
        const anchor = rootOf(path)
        const world = await svc.hostWorldFor(anchor)
        const inside = toVirtual(path, anchor)
        const hostVpath = inside !== undefined ? inside : normalizeVPath(path)
        return this.targetOf('host', hostVpath, world)
      }
      if (owner.wsId === actor.wsId) {
        vpath = owner.vpath
      } else if (svc.canRead(actor.wsId, owner.wsId)) {
        // A granted cross-workspace read: address the owner's own world directly
        // and mark the target read-only. Going through a "/peers" path only
        // works inside a virtual world, and a legacy host world has none.
        const ownerWorld = await svc.worldFor(owner.wsId)
        return this.targetOf(owner.wsId, owner.vpath, ownerWorld, { readonly: true })
      } else if (owner.vpath === '/') {
        // The anchor itself is navigable even when its content is not readable:
        // a session inside a child workspace must be able to cd back out, and a
        // directory's existence leaks no content.
        const ownerWorld = await svc.worldFor(owner.wsId)
        return this.targetOf(owner.wsId, '/', ownerWorld, { readonly: true, navigateOnly: true })
      } else {
        throw new WorkspaceFsError('FS_NOT_FOUND', 'no such file: ' + path)
      }
    } else {
      vpath = normalizeVPath(joinVPath(base, path))
    }
    const world = await svc.worldFor(actor.wsId)
    const accessLevel = svc.accessOf(actor.wsId)
    return this.targetOf(actor.wsId, vpath, world, accessLevel === 'read' ? { accessReadOnly: true } : {})
  }

  /**
   * Build one target, attaching the host path whenever the world is host-backed.
   * @param {string} wsId workspace id, or 'host' for the passthrough world.
   * @param {string} vpath normalized virtual path.
   * @param {any} world the world that will answer operations.
   * @returns {any} the target.
   */
  targetOf(wsId, vpath, world, extra = {}) {
    if (wsId !== 'host') {
      const svc = typeof this.ctx?.get === 'function' ? this.ctx.get('workspaceVfs') : undefined
      const rule = svc !== undefined && svc !== null && typeof svc.hiddenRuleFor === 'function' ? svc.hiddenRuleFor(wsId, vpath) : null
      if (rule !== null) {
        // A hidden path is absent, not denied: the caller must not be able to
        // tell a policy-protected file from a nonexistent one. The audit record
        // is best effort and must not change the answer.
        if (svc !== undefined && svc !== null && svc.audit !== undefined) {
          try { Promise.resolve(svc.audit.log({ kind: 'policy-hidden', wsId, vpath, rule, source: 'fs' })).catch(() => {}) } catch { /* audit is best effort */ }
        }
        throw new WorkspaceFsError('FS_NOT_FOUND', 'no such file: ' + vpath)
      }
    }
    const hostPath = world.hostMode === true ? world.hostPath(vpath) : undefined
    const anchor = typeof world.anchor === 'string' ? world.anchor : (world.entry !== undefined && typeof world.entry.anchor === 'string' ? world.entry.anchor : undefined)
    return {
      targetKey: wsId + ':' + vpath,
      displayPath: vpath,
      wsId,
      vpath,
      world,
      ...(hostPath !== undefined ? { hostPath } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
      ...extra,
    }
  }
  /**
   * The path a subprocess in this execution world can open. The host is the
   * execution world here, so a host-backed target answers its host path; a
   * purely virtual target has no host path and answers its virtual one.
   * @param {any} target resolved target.
   * @returns {string} process path.
   */
  processPath(target) {
    if (target.hostPath !== undefined) return target.hostPath
    // Host paths are the only addressing scheme DSH stores (a session cwd, a
    // working directory). A virtual target therefore answers the host path
    // that maps back into its world, never a bare virtual path.
    if (typeof target.anchor === 'string' && target.anchor !== '') return toHost(target.vpath, target.anchor)
    return target.vpath
  }

  /**
   * Map an absolute host path into this filesystem's execution world.
   *
   * The execution world of this provider is the host itself: bash and the
   * subprocess providers spawn on the host, so the same absolute path names
   * the same file there. Returning undefined would tell consumers (the PTC
   * runtime, the office kit, attachment mapping) that no such file exists in
   * this world, which is how a virtual filesystem can break the tool executor.
   *
   * @param {string} hostPath absolute host path.
   * @returns {string | undefined} the process path, or undefined when the input
   *   is not an absolute host path.
   */
  processPathFromHostPath(hostPath) {
    return isHostAbsolute(hostPath) ? hostPath.replaceAll('\\', '/') : undefined
  }

  /**
   * Canonical file URI for one target.
   * @param {any} target resolved target.
   * @returns {string} the URI.
   */
  fileUrl(target) {
    const path = this.processPath(target).replaceAll('\\', '/')
    const normalized = path.startsWith('/') ? path : '/' + path
    return 'file://' + normalized.split('/').map(part => /[ "#%?]/.test(part) ? encodeURIComponent(part) : part).join('/')
  }

  /**
   * Whether one target contains another.
   * @param {any} parent parent target.
   * @param {any} child child target.
   * @returns {boolean} containment.
   */
  contains(parent, child) {
    if (parent.hostPath !== undefined && child.hostPath !== undefined) {
      const p = parent.hostPath.replaceAll('\\', '/').toLowerCase()
      const c = child.hostPath.replaceAll('\\', '/').toLowerCase()
      return c === p || c.startsWith(p + '/')
    }
    return parent.wsId === child.wsId && isInsideVPath(child.vpath, parent.vpath)
  }

  /** @param {any} target resolved target. @param {AbortSignal} [signal] cancellation. */
  async stat(target, signal) {
    try {
      const info = await target.world.stat(target.vpath)
      if (info === undefined) return undefined
      return {
        version: await target.world.version(target.vpath),
        type: info.type === 'dir' ? 'directory' : info.type === 'file' ? 'file' : 'other',
        size: info.type === 'file' ? info.size : undefined,
      }
    } catch (error) { throw toFsError(error, target.vpath) }
  }

  /**
   * Path-shaped metadata (no symlink following involved in a virtual world).
   * @param {string} path caller path.
   * @param {{cwd?: string}} [opts] resolution options.
   * @param {AbortSignal} [signal] cancellation.
   */
  async lstat(path, opts = {}, signal) {
    const target = await this.resolve(path, opts)
    const info = await this.stat(target, signal)
    if (info === undefined) return undefined
    return { version: info.version, type: info.type, size: info.size }
  }

  /** @param {any} target resolved target. */
  async readText(target, signal) {
    if (target.navigateOnly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'cross-workspace read: ' + target.vpath + ' is not readable')
    try { return await target.world.readText(target.vpath) } catch (error) { throw toFsError(error, target.vpath) }
  }

  /** @param {any} target resolved target. */
  async streamText(target, signal) {
    const text = await this.readText(target, signal)
    return (async function* () { yield text })()
  }

  /**
   * Raw bytes, bounded.
   * @param {any} target resolved target.
   * @param {AbortSignal} [signal] cancellation.
   * @param {number} maxBytes inclusive cap.
   */
  async readBytes(target, signal, maxBytes) {
    const bytes = await this.readBytesUnbounded(target)
    if (maxBytes !== undefined && bytes.length > maxBytes) {
      throw new WorkspaceFsError('FS_TOO_LARGE', 'cannot read "' + target.vpath + '": ' + String(bytes.length) + ' bytes exceeds the ' + String(maxBytes) + ' byte cap')
    }
    return bytes
  }

  async readBytesUnbounded(target) {
    try { return new Uint8Array(await target.world.readBytes(target.vpath)) } catch (error) { throw toFsError(error, target.vpath) }
  }

  /**
   * One byte window.
   * @param {any} target resolved target.
   * @param {{offset: number, length: number}} range window.
   * @param {AbortSignal} [signal] cancellation.
   */
  async readByteRange(target, range, signal) {
    const bytes = await this.readBytesUnbounded(target)
    return bytes.subarray(range.offset, range.offset + range.length)
  }

  /** @param {any} target resolved directory. */
  async listDir(target, signal) {
    if (target.navigateOnly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'cross-workspace read: ' + target.vpath + ' is not readable')
    let entries
    try { entries = await target.world.list(target.vpath) } catch (error) { throw toFsError(error, target.vpath) }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    return entries
      .filter(entry => target.wsId === 'host' || !this.hidden(target.wsId, joinVPath(target.vpath, entry.name)))
      .map(entry => ({
        name: entry.name,
        type: entry.type === 'dir' ? 'directory' : entry.type === 'file' ? 'file' : 'other',
        target: { targetKey: target.wsId + ':' + joinVPath(target.vpath, entry.name), displayPath: joinVPath(target.vpath, entry.name), wsId: target.wsId, vpath: joinVPath(target.vpath, entry.name), world: target.world },
        size: entry.type === 'file' ? entry.size : undefined,
      }))
  }

  /**
   * Whether a workspace policy hides a virtual path. Host passthrough targets
   * are outside the policy: they are not a workspace's virtual world.
   * @param {string} wsId workspace id.
   * @param {string} vpath virtual path.
   * @returns {boolean} true when the path reads as absent.
   */
  hidden(wsId, vpath) {
    const svc = typeof this.ctx?.get === 'function' ? this.ctx.get('workspaceVfs') : undefined
    if (svc === undefined || svc === null || typeof svc.hidesPath !== 'function') return false
    return svc.hidesPath(wsId, vpath)
  }

  /**
   * Guarded full-file write.
   * @param {any} target resolved target.
   * @param {string} content new text.
   * @param {any} [expected] write intent.
   * @param {AbortSignal} [signal] cancellation.
   * @param {any} [sandboxPolicy] per-call policy.
   */
  async writeText(target, content, expected, signal, sandboxPolicy) {
    if (target.accessReadOnly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'workspace access is read-only: ' + target.vpath + ' (switch it back with the workspace_access tool or the permissions panel)')
    if (target.readonly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'cross-workspace read: ' + target.vpath + ' is read-only')
    if (readOnly(sandboxPolicy)) throw denyReadOnly()
    const current = await target.world.stat(target.vpath)
    if (expected !== undefined && expected !== null) {
      if (expected.kind === 'createIfAbsent' && current !== undefined) {
        throw new WorkspaceFsError('FS_NOT_OBSERVED', 'target already exists: ' + target.vpath)
      }
      if (expected.kind === 'replaceIfVersion') {
        if (current === undefined) throw new WorkspaceFsError('FS_STALE_VERSION', 'target is absent: ' + target.vpath)
        const version = await target.world.version(target.vpath)
        if (version !== expected.version) throw new WorkspaceFsError('FS_STALE_VERSION', 'target changed since it was read: ' + target.vpath)
      }
    }
    const before = current !== undefined && current.type === 'file' ? await target.world.readText(target.vpath).catch(() => null) : null
    try { await target.world.writeText(target.vpath, content) } catch (error) { throw toFsError(error, target.vpath) }
    return {
      operation: current === undefined ? 'create' : 'update',
      version: await target.world.version(target.vpath),
      before,
      after: content,
    }
  }

  /**
   * Guarded literal edit.
   * @param {any} target resolved target.
   * @param {{oldString: string, newString: string, replaceAll: boolean}} edit request.
   * @param {{version: string}} [expected] version guard.
   * @param {AbortSignal} [signal] cancellation.
   * @param {any} [sandboxPolicy] per-call policy.
   */
  async editText(target, edit, expected, signal, sandboxPolicy) {
    if (target.accessReadOnly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'workspace access is read-only: ' + target.vpath + ' (switch it back with the workspace_access tool or the permissions panel)')
    if (target.readonly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'cross-workspace read: ' + target.vpath + ' is read-only')
    if (readOnly(sandboxPolicy)) throw denyReadOnly()
    if (expected !== undefined && expected !== null) {
      const version = await target.world.version(target.vpath)
      if (version !== expected.version) throw new WorkspaceFsError('FS_STALE_VERSION', 'target changed since it was read: ' + target.vpath)
    }
    const before = await this.readText(target, signal)
    const { oldString, newString, replaceAll } = edit
    if (oldString === '') throw new WorkspaceFsError('FS_AMBIGUOUS_EDIT', 'edit pattern must not be empty')
    const first = before.indexOf(oldString)
    if (first === -1) throw new WorkspaceFsError('FS_EDIT_NOT_FOUND', 'edit pattern not found in ' + target.vpath)
    const second = before.indexOf(oldString, first + oldString.length)
    if (!replaceAll && second !== -1) throw new WorkspaceFsError('FS_AMBIGUOUS_EDIT', 'edit pattern matches more than once in ' + target.vpath)
    const after = replaceAll ? before.split(oldString).join(newString) : before.slice(0, first) + newString + before.slice(first + oldString.length)
    await target.world.writeText(target.vpath, after)
    return { version: await target.world.version(target.vpath), before, after }
  }

  /**
   * Guarded patch.
   * @param {any} target resolved target.
   * @param {readonly any[]} hunks ordered hunks.
   * @param {{version: string}} [expected] version guard.
   * @param {AbortSignal} [signal] cancellation.
   * @param {any} [sandboxPolicy] per-call policy.
   */
  async patchText(target, hunks, expected, signal, sandboxPolicy) {
    if (target.accessReadOnly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'workspace access is read-only: ' + target.vpath + ' (switch it back with the workspace_access tool or the permissions panel)')
    if (target.readonly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'cross-workspace read: ' + target.vpath + ' is read-only')
    if (readOnly(sandboxPolicy)) throw denyReadOnly()
    const info = await target.world.stat(target.vpath)
    if (info === undefined) throw new WorkspaceFsError('FS_STALE_VERSION', 'target is absent: ' + target.vpath)
    if (expected !== undefined && expected !== null) {
      const version = await target.world.version(target.vpath)
      if (version !== expected.version) throw new WorkspaceFsError('FS_STALE_VERSION', 'target changed since it was read: ' + target.vpath)
    }
    const before = await this.readText(target, signal)
    const after = applyHunks(before, hunks)
    if (after === null) throw new WorkspaceFsError('FS_PATCH_MISMATCH', 'patch did not match ' + target.vpath)
    await target.world.writeText(target.vpath, after)
    return { version: await target.world.version(target.vpath), before, after }
  }

  /**
   * Guarded delete.
   * @param {any} target resolved target.
   * @param {{version: string}} [expected] version guard.
   * @param {AbortSignal} [signal] cancellation.
   * @param {any} [sandboxPolicy] per-call policy.
   */
  async deleteFile(target, expected, signal, sandboxPolicy) {
    if (target.accessReadOnly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'workspace access is read-only: ' + target.vpath + ' (switch it back with the workspace_access tool or the permissions panel)')
    if (target.readonly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'cross-workspace read: ' + target.vpath + ' is read-only')
    if (readOnly(sandboxPolicy)) throw denyReadOnly()
    const info = await target.world.stat(target.vpath)
    if (info === undefined) throw new WorkspaceFsError('FS_STALE_VERSION', 'target is absent: ' + target.vpath)
    if (info.type === 'dir') throw new WorkspaceFsError('FS_NOT_REGULAR_FILE', 'not a regular file: ' + target.vpath)
    if (expected !== undefined && expected !== null) {
      const version = await target.world.version(target.vpath)
      if (version !== expected.version) throw new WorkspaceFsError('FS_STALE_VERSION', 'target changed since it was read: ' + target.vpath)
    }
    const before = await this.readText(target, signal).catch(() => null)
    try { await target.world.delete(target.vpath) } catch (error) { throw toFsError(error, target.vpath) }
    return { before }
  }

  /**
   * Publish the source (optionally patched) at the destination, then remove it.
   * @param {any} source source target.
   * @param {any} destination destination target.
   * @param {{hunks?: readonly any[], expectedSource?: {version: string}, expectedDestination?: any}} [options] guards.
   * @param {AbortSignal} [signal] cancellation.
   * @param {any} [sandboxPolicy] per-call policy.
   */
  async moveFile(source, destination, options = {}, signal, sandboxPolicy) {
    if (readOnly(sandboxPolicy)) throw denyReadOnly()
    if (source.accessReadOnly === true) throw new WorkspaceFsError('FS_PERMISSION_DENIED', 'workspace access is read-only: ' + source.vpath + ' (switch it back with the workspace_access tool or the permissions panel)')
    if (source.vpath === destination.vpath) throw new WorkspaceFsError('FS_SAME_TARGET', 'source and destination are the same: ' + source.vpath)
    const sourceBefore = await this.readText(source, signal).catch(() => null)
    const content = sourceBefore === null ? '' : (options.hunks === undefined ? sourceBefore : applyHunks(sourceBefore, options.hunks))
    if (content === null) throw new WorkspaceFsError('FS_PATCH_MISMATCH', 'patch did not match ' + source.vpath)
    const destinationOutcome = await this.writeText(destination, content, options.expectedDestination, signal, sandboxPolicy)
    try {
      await source.world.delete(source.vpath)
      return { sourceBefore, destination: destinationOutcome, sourceDeleted: true }
    } catch (error) {
      return {
        sourceBefore,
        destination: destinationOutcome,
        sourceDeleted: false,
        sourceFailure: { code: toFsError(error, source.vpath).code, message: String(error && error.message || error) },
      }
    }
  }

  /**
   * Watch one target. The virtual world has no inotify equivalent, so the
   * callback is never invoked and the returned disposer is a no-op.
   * @param {any} target resolved target.
   * @param {(error?: Error) => void} changed change callback.
   * @param {AbortSignal} signal cancellation.
   * @returns {Promise<() => Promise<void>>} disposer.
   */
  async watch(target, changed, signal) {
    return async () => {}
  }
}

export const name = 'workspace-vfs-fs'
export const inject = ['workspaceVfs']

/**
 * Publish the provider as ctx.fs.
 * @param {any} ctx host context.
 * @param {{cwd?: string}} [config] provider config.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  assertFree(ctx, 'fs')
  if (typeof ctx.provide === 'function') ctx.provide('fs', new WorkspaceFileSystem(ctx, config))
  else ctx.reflect.provide('fs', new WorkspaceFileSystem(ctx, config))
}
