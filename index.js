/**
 * dsh-workspace-vfs: nested workspaces over a virtual filesystem.
 *
 * The service is the single place that knows the table (grants, mounts,
 * overlays), builds one world per workspace, and answers the read question
 * every other module asks. It is registered as ctx.workspaceVfs through
 * ctx.provide, so this package needs no dependency on any @deepseek-ai module.
 *
 * @module dsh-workspace-vfs
 */

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { AuditLog } from './lib/audit.js'
import { effectiveAccess, expireSessionFrames, normalizeAccess, planSwitch, rankOf } from './lib/access.js'
import { applyParentDefault, canRead, grantRead, normalizeGrants, peersOf, revokeRead } from './lib/grants.js'
import { joinVPath, normalizeVPath } from './lib/paths.js'
import { Overlay } from './lib/overlay.js'
import { effectivePolicy, hiddenRule, isHidden, isPolicyEmpty, mergeEffective, normalizePolicy } from './lib/policy.js'
import { Runner } from './lib/runner.js'
import { Quota } from './lib/quota.js'
import { Store } from './lib/store.js'
import { HostWorld, World, mountNameOf } from './lib/vfs.js'
import { normalizeMountEnv } from './lib/mount-env.js'

/**
 * Publish a value as a cordis service, tolerating both surfaces (ctx.provide is
 * mixed in from reflect; ctx.reflect.provide is the raw form).
 * @param {any} ctx host context.
 * @param {string} name service name.
 * @param {any} value implementation.
 * @returns {void}
 */
export function provide(ctx, name, value) {
  if (typeof ctx.provide === 'function') { ctx.provide(name, value); return }
  if (ctx.reflect !== undefined && typeof ctx.reflect.provide === 'function') { ctx.reflect.provide(name, value); return }
  throw new Error('workspace-vfs: this cordis build exposes neither ctx.provide nor ctx.reflect.provide')
}
export const name = 'workspace-vfs'

const MARKER = '.dsh-workspace-vfs'

function nowIso() { return new Date().toISOString() }

/**
 * Content hash of one file, the token commit and diff compare against.
 * @param {Uint8Array} bytes file content.
 * @returns {string} sha1 hex.
 */
function sha1Hex(bytes) {
  return createHash('sha1').update(bytes).digest('hex')
}

/**
 * Copy one directory tree from a source into the anchor, never deleting.
 * @param {string} source source directory.
 * @param {string} target destination directory.
 * @returns {Promise<number>} files written.
 */
async function copyTree(source, target) {
  let written = 0
  const walk = async (dir, dest) => {
    await mkdir(dest, { recursive: true })
    let items
    try { items = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const item of items) {
      const from = join(dir, item.name)
      const to = join(dest, item.name)
      if (item.isDirectory()) await walk(from, to)
      else { await writeFile(to, await readFile(from)); written++ }
    }
  }
  await walk(source, target)
  return written
}

/**
 * Whether a directory already holds something of its own.
 *
 * The marker is written by register(), so it says nothing about the person's
 * content; everything else means the folder is a real one they picked or have
 * been using, and adopting it as a virtual world would hide what is already
 * there.
 *
 * @param {string} dir absolute directory.
 * @returns {Promise<boolean>} true when the directory is not effectively empty.
 */
async function hasOwnContent(dir) {
  let items
  try { items = await readdir(dir, { withFileTypes: true }) } catch { return false }
  for (const item of items) if (item.name !== MARKER) return true
  return false
}

/** The provided service: one per host context. */
export class WorkspaceVfs {
  /**
   * @param {any} ctx cordis context.
   * @param {{root?: string, defaultMountMode?: 'read' | 'overlay',
   *          runner?: {binaries?: string[], timeoutMs?: number, maxBytes?: number, maxFiles?: number,
   *                    maxConcurrent?: number, requireSandbox?: boolean},
   *          quota?: {maxBytes?: number, maxFiles?: number},
   *          maxScanFiles?: number, log?: (line: string) => void}} [config] plugin config.
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = config
    this.root = config.root !== undefined ? config.root : join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh', 'storages', 'dsh-workspace-vfs')
    this.log = config.log ?? (line => { try { ctx.logger?.warn?.('[workspace-vfs] ' + line) } catch { /* logging is best effort */ } })
    this.audit = new AuditLog(join(this.root, 'audit.log'))
    this.store = new Store(this.root, { log: this.log })
    this.quota = new Quota(this.root, {
      maxBytes: config.quota?.maxBytes ?? 256 * 1024 * 1024,
      maxFiles: config.quota?.maxFiles ?? 20000,
    })
    this.runner = new Runner({
      pluginRoot: this.root,
      binaries: config.runner?.binaries ?? ['git', 'node', 'npm', 'npx', 'python', 'python3', 'pip', 'rg', 'jq'],
      timeoutMs: config.runner?.timeoutMs ?? 120000,
      maxBytes: config.runner?.maxBytes ?? 200 * 1024 * 1024,
      maxFiles: config.runner?.maxFiles ?? 20000,
      maxConcurrent: config.runner?.maxConcurrent ?? 4,
      // Host variables (beyond the built-in allowlist) that child processes may
      // inherit. Empty by default: permission isolation denies by omission.
      envAllow: Array.isArray(config.runner?.envAllow) ? config.runner.envAllow.map(String) : [],
      // Delegate confinement to the DSH sandbox provider (Windows: the ACL
      // restricted-token runner). Absent service = unconfined, audited as such.
      confine: async (argv, policy, signal) => {
        const sandbox = this.ctx.get?.('sandbox')
        if (sandbox === undefined || sandbox === null || typeof sandbox.confine !== 'function') return undefined
        return sandbox.confine(argv, policy, signal)
      },
      requireSandbox: config.runner?.requireSandbox === true,
      audit: this.audit,
      log: this.log,
    })
    this.worlds = new Map()
    // Temporary access deviations, per workspace, oldest first. Memory only:
    // they expire at the end of the turn that pushed them, so persisting them
    // would only resurrect stale grants after a crash.
    this.accessFrames = new Map()
    // Session-scoped policy narrowing: each frame can only add deny/hide rules
    // or intersect the allow-list, and it expires when the session's turn ends.
    this.policyFrames = new Map()
    // Decision ledger: recent policy/approval decisions, newest last. Memory
    // only — the durable record is the audit log.
    this.ledger = new Map()
    this.ledgerSeq = 0
    this.installedAt = undefined
    this.ready = this.init()
  }

  /** Load the table, record the installation instant, sweep old scratch dirs. */
  async init() {
    await this.store.load()
    const db = this.store.db
    if (typeof db.installedAt !== 'string') {
      db.installedAt = nowIso()
      await this.store.save()
    }
    this.installedAt = db.installedAt
    try { const removed = await this.runner.gc(); if (removed > 0) this.log('reclaimed ' + String(removed) + ' stale scratch directories') } catch { /* best effort */ }
  }

  /**
   * The workspace id owning one host path, auto-registering a plain workspace
   * when the plugin had never seen it.
   * @param {string} hostPath absolute host path (usually the session cwd).
   * @returns {Promise<string | undefined>} the workspace id.
   */
  async ensureForCwd(hostPath) {
    await this.ready
    if (typeof hostPath !== 'string' || hostPath === '') return undefined
    const known = this.store.findByAnchor(hostPath)
    if (known !== undefined) return known
    const registry = this.ctx.get?.('workspaceRegistry')
    if (registry === undefined || registry === null) return undefined
    let record
    try {
      const match = registry.list().find(ws => typeof ws.path === 'string' && ws.path.toLowerCase() === hostPath.toLowerCase())
      if (match === undefined) return undefined
      record = match
    } catch { return undefined }
    const createdAt = typeof record.createdAt === 'string' ? record.createdAt : ''
    const isNew = createdAt !== '' && this.installedAt !== undefined && createdAt > this.installedAt
    // A folder that already holds files is somebody's real directory - the
    // sidebar's "physical disk create" picked it, or it predates the plugin.
    // Adopting it as a virtual world would show an empty workspace and hide
    // every file in it, so it stays a host passthrough: reads and writes are
    // the disk's own. Our own creations are empty at this point, so they stay
    // virtual.
    const physical = await hasOwnContent(record.path)
    const host = !isNew || physical
    const entry = {
      anchor: record.path,
      title: typeof record.title === 'string' ? record.title : record.path,
      mounts: [],
      grants: { canRead: [], readableBy: [] },
      overlay: { epoch: 1, createdAt: nowIso() },
      host,
      kind: host ? 'passthrough' : 'virtual',
    }
    await this.store.mutate(db => { db.workspaces[record.id] = entry })
    await this.audit.log({ kind: 'workspace-adopted', wsId: record.id, path: record.path, host, physical })
    return record.id
  }

  /**
   * A host-passthrough world for a path no workspace owns, so the providers
   * behave like the stock ones outside every workspace instead of failing.
   * @param {string} anchor absolute directory the world is rooted at.
   * @returns {Promise<HostWorld>} the world.
   */
  async hostWorldFor(anchor) {
    await this.ready
    const key = 'host:' + anchor.toLowerCase()
    const cached = this.worlds.get(key)
    if (cached !== undefined) return cached
    const world = new HostWorld({
      wsId: key,
      entry: { anchor, host: true, title: '' },
      pluginRoot: this.root,
      store: this.store,
      options: { maxScanFiles: this.config.maxScanFiles },
    })
    await world.init()
    this.worlds.set(key, world)
    return world
  }
  /**
   * The world for one workspace, cached.
   * @param {string} wsId workspace id.
   * @returns {Promise<World | HostWorld | undefined>} the world.
   */
  async worldFor(wsId) {
    await this.ready
    const cached = this.worlds.get(wsId)
    if (cached !== undefined) return cached
    const entry = this.store.get(wsId)
    if (entry === undefined) return undefined
    const world = entry.host === true
      ? new HostWorld({ wsId, entry, pluginRoot: this.root, store: this.store, options: { maxScanFiles: this.config.maxScanFiles } })
      : new World({ wsId, entry, pluginRoot: this.root, store: this.store, quota: this.quota, options: { maxScanFiles: this.config.maxScanFiles } })
    await world.init()
    this.worlds.set(wsId, world)
    return world
  }

  /**
   * Which workspace owns one host path, adopting it on first sight.
   * @param {string} hostPath absolute host path (a session cwd, or a path inside one).
   * @returns {Promise<{wsId: string, anchor: string, vpath: string} | undefined>} the owner.
   */
  async workspaceForPath(hostPath) {
    await this.ready
    if (typeof hostPath !== 'string' || hostPath === '') return undefined
    const candidates = new Map()
    const registry = this.ctx.get?.('workspaceRegistry')
    if (registry !== undefined && registry !== null) {
      try { for (const ws of registry.list()) if (typeof ws.path === 'string') candidates.set(ws.path, ws.id) } catch { /* registry optional */ }
    }
    for (const [id, entry] of this.store.entries()) if (typeof entry.anchor === 'string') candidates.set(entry.anchor, id)
    // Match case-insensitively (Windows), but derive the virtual path from the
    // caller's own spelling: slicing the lower-cased copy would hand every
    // consumer a lower-cased path, so "/mnt/_WebSession/x" became
    // "/mnt/_websession/x" and stopped resolving to the mount at all.
    const normalized = hostPath.replaceAll('\\', '/')
    const haystack = normalized.toLowerCase()
    let best
    for (const [path, id] of candidates) {
      const needle = path.replaceAll('\\', '/').toLowerCase()
      if (needle === '') continue
      if (haystack === needle || haystack.startsWith(needle + '/')) {
        if (best === undefined || needle.length > best.path.length) best = { path, id, needle }
      }
    }
    if (best === undefined) return undefined
    const wsId = await this.ensureForCwd(best.path)
    if (wsId === undefined) return undefined
    const rel = haystack === best.needle ? '/' : normalized.slice(best.needle.length)
    return { wsId, anchor: best.path, vpath: normalizeVPath(rel) }
  }
  /** Drop a cached world after its mounts or grants changed. */
  invalidate(wsId) {
    if (wsId === undefined) this.worlds.clear()
    else this.worlds.delete(wsId)
  }

  /**
   * Whether one workspace may read another.
   * @param {string} actorId reader.
   * @param {string} targetId workspace being read.
   * @returns {boolean} true when granted.
   */
  canRead(actorId, targetId) {
    const actor = this.store.get(actorId)
    const target = this.store.get(targetId)
    if (actor === undefined || target === undefined) return actorId === targetId
    // A host-backed world has no peer view of its own, so nothing may read it
    // through the matrix. A host-backed *reader* is different: an explicit
    // grant on a virtual target still applies to it (a legacy parent reading
    // the child it just created).
    if (target.host === true) return actorId === targetId
    return canRead(this.store.db.workspaces, actorId, targetId)
  }

  /**
   * The workspace's own access level, ignoring temporary switches.
   * @param {string} wsId workspace id.
   * @returns {'read' | 'write'} the base level.
   */
  baseAccessOf(wsId) {
    const entry = this.store.get(wsId)
    return entry === undefined ? 'write' : normalizeAccess(entry.access)
  }

  /**
   * The temporary frames currently stacked on one workspace, oldest first.
   * @param {string} wsId workspace id.
   * @returns {Array<any>} a copy, so callers cannot mutate the chain.
   */
  accessFramesOf(wsId) {
    const frames = this.accessFrames.get(wsId)
    return frames === undefined ? [] : frames.map(frame => ({ ...frame }))
  }

  /**
   * The level in force right now: the newest temporary frame, else the base.
   * @param {string} wsId workspace id.
   * @returns {'read' | 'write'} the effective level.
   */
  accessOf(wsId) {
    return effectiveAccess(this.baseAccessOf(wsId), this.accessFrames.get(wsId) ?? [])
  }

  /**
   * Set the base level. A user action: it also clears the temporary chain,
   * because the chain is a deviation from a base that just changed.
   * @param {string} wsId workspace id.
   * @param {'read' | 'write'} access the new base level.
   * @returns {Promise<{ok: boolean, access: string}>} the result.
   */
  async setBaseAccess(wsId, access) {
    await this.ready
    if (this.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
    const level = normalizeAccess(access)
    await this.store.mutate(db => { db.workspaces[wsId].access = level })
    this.accessFrames.delete(wsId)
    this.invalidate(wsId)
    await this.audit.log({ kind: 'access-set', wsId, access: level })
    return { ok: true, access: level }
  }

  /**
   * Move one workspace one level along the chain.
   *
   * A switch above the base is a grant the workspace did not have, and the
   * caller must have obtained an approval first; this method trusts
   * `approved` rather than asking, so the approval stays where the agent and
   * the tool call live.
   *
   * @param {string} wsId workspace id.
   * @param {'read' | 'write'} to requested level.
   * @param {{by?: string, sessionId?: string, reason?: string, approved?: boolean}} [context] who and why.
   * @returns {Promise<{ok: boolean, kind: string, effective: string, frames: any[], needsApproval?: boolean, reason?: string}>} the outcome.
   */
  async switchAccess(wsId, to, context = {}) {
    await this.ready
    if (this.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
    const base = this.baseAccessOf(wsId)
    const frames = this.accessFrames.get(wsId) ?? []
    const plan = planSwitch(base, frames, to)
    if (plan.kind === 'noop') return { ok: true, kind: 'noop', effective: plan.effective, frames: this.accessFramesOf(wsId), ...(plan.reason === undefined ? {} : { reason: plan.reason }) }
    if (plan.kind === 'refuse') return { ok: false, kind: 'refuse', effective: plan.effective, frames: this.accessFramesOf(wsId), reason: plan.reason }
    if (plan.needsApproval === true && context.approved !== true) {
      return { ok: false, kind: 'approval', effective: plan.effective, needsApproval: true, frames: this.accessFramesOf(wsId), reason: 'raising access above the base needs approval' }
    }
    const frame = {
      to: plan.to,
      from: plan.effective,
      by: typeof context.by === 'string' ? context.by : 'agent',
      sessionId: typeof context.sessionId === 'string' ? context.sessionId : undefined,
      reason: typeof context.reason === 'string' ? context.reason : '',
      createdAt: new Date().toISOString(),
      approved: plan.needsApproval === true,
    }
    if (plan.kind === 'push') frames.push(frame)
    else frames.pop()
    this.accessFrames.set(wsId, frames)
    this.invalidate(wsId)
    await this.audit.log({ kind: plan.kind === 'push' ? 'access-temporary' : 'access-popped', wsId, to: plan.to, by: frame.by, sessionId: frame.sessionId ?? null, reason: frame.reason })
    return { ok: true, kind: plan.kind, effective: this.accessOf(wsId), frames: this.accessFramesOf(wsId) }
  }

  /**
   * Unwind the newest temporary frame, whatever it was.
   * @param {string} wsId workspace id.
   * @param {{by?: string}} [context] who undid it.
   * @returns {Promise<{ok: boolean, effective: string, frames: any[], reason?: string}>} the outcome.
   */
  async popAccess(wsId, context = {}) {
    await this.ready
    const frames = this.accessFrames.get(wsId) ?? []
    if (frames.length === 0) return { ok: false, effective: this.accessOf(wsId), frames: [], reason: 'no temporary switch to undo' }
    const removed = frames.pop()
    if (frames.length === 0) this.accessFrames.delete(wsId)
    this.invalidate(wsId)
    await this.audit.log({ kind: 'access-popped', wsId, to: removed.to, by: typeof context.by === 'string' ? context.by : 'user' })
    return { ok: true, effective: this.accessOf(wsId), frames: this.accessFramesOf(wsId) }
  }

  /**
   * Drop every frame one session pushed. Called when that session's turn ends,
   * which is what makes an agent's temporary grant temporary.
   * @param {string} sessionId the session whose turn ended.
   * @returns {Promise<string[]>} the ids of the workspaces that changed.
   */
  async expireSessionAccess(sessionId) {
    const changed = []
    for (const [wsId, frames] of [...this.accessFrames.entries()]) {
      const { kept, removed } = expireSessionFrames(frames, sessionId)
      if (removed.length === 0) continue
      if (kept.length === 0) this.accessFrames.delete(wsId)
      else this.accessFrames.set(wsId, kept)
      this.invalidate(wsId)
      changed.push(wsId)
      await this.audit.log({ kind: 'access-expired', wsId, sessionId, frames: removed.length, effective: this.accessOf(wsId) })
    }
    return changed
  }

  /**
   * The workspaces this one may read.
   * @param {string} wsId actor.
   * @returns {string[]} peer ids.
   */
  peersOf(wsId) {
    const entry = this.store.get(wsId)
    if (entry === undefined || entry.host === true) return []
    return peersOf(this.store.db.workspaces, wsId)
  }

  /**
   * The credentials carried by the mount whose virtual subtree contains one
   * command's working directory. Only the mount that owns the path injects;
   * the caller must never merge these into the host allowlist.
   * @param {string} wsId workspace id.
   * @param {string} vpath virtual path of the runner's working directory.
   * @returns {{mountId?: string, name: string, env: Record<string, string>, keys: string[]} | undefined} the injection.
   */
  mountEnvFor(wsId, vpath) {
    const entry = this.store.get(wsId)
    if (entry === undefined || entry === null) return undefined
    const mounts = Array.isArray(entry.mounts) ? entry.mounts : []
    const path = typeof vpath === 'string' ? vpath : ''
    let best
    mounts.forEach((mount, index) => {
      if (mount === null || typeof mount !== 'object') return
      const name = typeof mount.name === 'string' && mount.name !== '' ? mount.name : mountNameOf(mount.prefix, String(index))
      const root = '/mnt/' + name
      if (path !== root && !path.startsWith(root + '/')) return
      const env = normalizeMountEnv(mount.env)
      const keys = Object.keys(env).sort()
      if (keys.length === 0) return
      if (best === undefined || root.length > ('/mnt/' + best.name).length) {
        best = { ...(typeof mount.id === 'string' ? { mountId: mount.id } : {}), name, env, keys }
      }
    })
    return best
  }

  /**
   * Register a workspace this plugin owns: create the anchor, store the record.
   * @param {{anchor: string, title?: string, parentId?: string,
   *          mounts?: any[], grants?: {canRead?: string[], readableBy?: string[]},
   *          policy?: any}} spec inputs.
   * @returns {Promise<string>} the new workspace id.
   */
  async register(spec) {
    await this.ready
    const { randomUUID } = await import('node:crypto')
    const id = spec.id ?? randomUUID()
    const anchor = spec.anchor
    await mkdir(anchor, { recursive: true })
    try { await writeFile(join(anchor, MARKER), '', { flag: 'a' }) } catch { /* marker is cosmetic */ }
    await this.store.mutate(db => {
      db.workspaces[id] = {
        anchor,
        title: spec.title ?? anchor,
        mounts: Array.isArray(spec.mounts) ? spec.mounts : [],
        grants: normalizeGrants(spec.grants, id),
        policy: normalizePolicy(spec.policy),
        overlay: { epoch: 1, createdAt: nowIso() },
        host: false,
        kind: 'virtual',
      }
      if (typeof spec.parentId === 'string' && spec.parentId !== '') applyParentDefault(db.workspaces, id, spec.parentId)
    })
    await this.audit.log({ kind: 'workspace-created', wsId: id, anchor, parentId: spec.parentId ?? null })
    return id
  }

  /**
   * Update the mount list of one workspace.
   * @param {string} wsId workspace id.
   * @param {any[]} mounts the new list.
   * @returns {Promise<void>} resolves after the write.
   */
  async setMounts(wsId, mounts) {
    await this.store.mutate(db => {
      const entry = db.workspaces[wsId]
      if (entry === undefined) return
      entry.mounts = Array.isArray(mounts) ? mounts : []
    })
    this.invalidate(wsId)
    await this.audit.log({ kind: 'mounts-updated', wsId, count: Array.isArray(mounts) ? mounts.length : 0 })
  }

  /**
   * One workspace's own policy, without inheritance.
   * @param {string} wsId workspace id.
   * @returns {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} the policy.
   */
  policyOf(wsId) {
    const entry = this.store.get(wsId)
    return normalizePolicy(entry === undefined ? undefined : entry.policy)
  }

  /**
   * The effective policy: every ancestor folded in, so a child can only add
   * restrictions (`deny`/`hide` union, `allow` intersection).
   * @param {string} wsId workspace id.
   * @returns {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} the effective policy.
   */
  effectivePolicyOf(wsId) {
    let result = effectivePolicy(this.store.db.workspaces, wsId)
    for (const frame of this.policyFrames.get(wsId) ?? []) {
      result = mergeEffective(result, normalizePolicy(frame.policy))
    }
    return result
  }

  /**
   * The session-scoped narrowing frames of one workspace, oldest first.
   * @param {string} wsId workspace id.
   * @returns {any[]} the frames.
   */
  policyFramesOf(wsId) {
    return [...(this.policyFrames.get(wsId) ?? [])]
  }

  /**
   * Push one session-scoped narrowing frame. The frame can only add deny/hide
   * rules or intersect the allow-list; it expires at the end of the session's
   * turn.
   * @param {string} wsId workspace id.
   * @param {any} input policy document to narrow with.
   * @param {{by?: string, sessionId?: string, reason?: string}} [context] who and why.
   * @returns {Promise<{ok: boolean, frames: any[], effective: any}>} the outcome.
   */
  async narrowPolicy(wsId, input, context = {}) {
    await this.ready
    if (this.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
    const policy = normalizePolicy(input)
    if (isPolicyEmpty(policy)) throw new Error('nothing to narrow: pass denyCommands, allowCommands or hidePaths')
    const frame = {
      policy,
      by: typeof context.by === 'string' ? context.by : 'agent',
      sessionId: typeof context.sessionId === 'string' ? context.sessionId : undefined,
      reason: typeof context.reason === 'string' ? context.reason : '',
      createdAt: new Date().toISOString(),
    }
    const frames = this.policyFrames.get(wsId) ?? []
    frames.push(frame)
    this.policyFrames.set(wsId, frames)
    await this.audit.log({
      kind: 'policy-narrowed',
      wsId,
      by: frame.by,
      sessionId: frame.sessionId ?? null,
      reason: frame.reason,
      denyCommands: policy.denyCommands,
      allowCommands: policy.allowCommands,
      hidePaths: policy.hidePaths,
    })
    return { ok: true, frames: this.policyFramesOf(wsId), effective: this.effectivePolicyOf(wsId) }
  }

  /**
   * Unwind the newest narrowing frame of one workspace.
   * @param {string} wsId workspace id.
   * @param {{by?: string}} [context] who undid it.
   * @returns {Promise<{ok: boolean, frames: any[], effective: any, reason?: string}>} the outcome.
   */
  async popPolicy(wsId, context = {}) {
    await this.ready
    const frames = this.policyFrames.get(wsId) ?? []
    if (frames.length === 0) return { ok: false, frames: [], effective: this.effectivePolicyOf(wsId), reason: 'no temporary policy to undo' }
    const removed = frames.pop()
    if (frames.length === 0) this.policyFrames.delete(wsId)
    await this.audit.log({ kind: 'policy-popped', wsId, by: typeof context.by === 'string' ? context.by : 'user', reason: removed.reason })
    return { ok: true, frames: this.policyFramesOf(wsId), effective: this.effectivePolicyOf(wsId) }
  }

  /**
   * Drop every narrowing frame one session pushed (end of its turn).
   * @param {string} sessionId the session whose turn ended.
   * @returns {Promise<string[]>} the ids of the workspaces that changed.
   */
  async expireSessionPolicy(sessionId) {
    const changed = []
    for (const [wsId, frames] of [...this.policyFrames.entries()]) {
      const kept = frames.filter(frame => frame.sessionId !== sessionId)
      if (kept.length === frames.length) continue
      if (kept.length === 0) this.policyFrames.delete(wsId)
      else this.policyFrames.set(wsId, kept)
      changed.push(wsId)
      await this.audit.log({ kind: 'policy-expired', wsId, sessionId, frames: frames.length - kept.length })
    }
    return changed
  }

  /**
   * Record one decision in the in-memory ledger (bounded, newest kept).
   * @param {{kind: string, wsId?: string, sessionId?: string, status?: string, detail?: any}} entry the decision.
   * @returns {any} the stored entry with its id.
   */
  recordDecision(entry) {
    const id = 'd' + (++this.ledgerSeq)
    const record = {
      id,
      kind: entry.kind,
      wsId: entry.wsId,
      sessionId: entry.sessionId,
      status: typeof entry.status === 'string' ? entry.status : 'recorded',
      detail: entry.detail ?? {},
      createdAt: new Date().toISOString(),
      answeredAt: undefined,
      by: undefined,
    }
    this.ledger.set(id, record)
    while (this.ledger.size > 200) {
      const oldest = this.ledger.keys().next().value
      this.ledger.delete(oldest)
    }
    void this.audit.log({ kind: 'ledger-recorded', id, decisionKind: record.kind, wsId: record.wsId, sessionId: record.sessionId, status: record.status }).catch(() => {})
    return record
  }

  /**
   * List decisions, newest first.
   * @param {{wsId?: string, sessionId?: string, status?: string, limit?: number}} [filter] filters.
   * @returns {any[]} the entries.
   */
  listDecisions(filter = {}) {
    const limit = typeof filter.limit === 'number' && filter.limit > 0 ? Math.min(filter.limit, 200) : 50
    const entries = [...this.ledger.values()].reverse().filter(entry => {
      if (typeof filter.wsId === 'string' && filter.wsId !== '' && entry.wsId !== filter.wsId) return false
      if (typeof filter.sessionId === 'string' && filter.sessionId !== '' && entry.sessionId !== filter.sessionId) return false
      if (typeof filter.status === 'string' && filter.status !== '' && entry.status !== filter.status) return false
      return true
    })
    return entries.slice(0, limit)
  }

  /**
   * Mark one pending decision's outcome without side effects (the caller that
   * asked already applied or abandoned it).
   * @param {string} id decision id.
   * @param {boolean} approved the outcome.
   * @param {{by?: string}} [context] who answered.
   * @returns {any} the updated entry.
   */
  resolveDecision(id, approved, context = {}) {
    const entry = this.ledger.get(id)
    if (entry === undefined) throw new Error('unknown decision: ' + id)
    if (entry.status !== 'pending') return entry
    entry.status = approved === true ? 'approved' : 'rejected'
    entry.answeredAt = new Date().toISOString()
    entry.by = typeof context.by === 'string' ? context.by : 'user'
    return entry
  }

  /**
   * Answer one pending decision from the human side. Approving an
   * `access-raise` also applies the grant for the rest of that session's turn.
   * @param {string} id decision id.
   * @param {boolean} approved the outcome.
   * @param {{by?: string}} [context] who answered.
   * @returns {Promise<any>} the updated entry.
   */
  async answerDecision(id, approved, context = {}) {
    const entry = this.ledger.get(id)
    if (entry === undefined) throw new Error('unknown decision: ' + id)
    if (entry.status !== 'pending') throw new Error('decision is not pending: ' + entry.status)
    this.resolveDecision(id, approved, context)
    if (approved === true && entry.kind === 'access-raise' && typeof entry.wsId === 'string') {
      try {
        await this.switchAccess(entry.wsId, 'write', {
          approved: true,
          by: 'user',
          sessionId: entry.sessionId,
          reason: 'approved in the decision ledger',
        })
      } catch { /* the grant may be moot (unknown workspace); the ledger still records the answer */ }
    }
    await this.audit.log({ kind: 'ledger-answered', id, approved: approved === true, wsId: entry.wsId, sessionId: entry.sessionId })
    return entry
  }

  /**
   * Whether a virtual path currently reads as absent in this workspace.
   * @param {string} wsId workspace id.
   * @param {string} vpath virtual path.
   * @returns {boolean} true when a hide rule matches.
   */
  hidesPath(wsId, vpath) {
    return isHidden(this.effectivePolicyOf(wsId), vpath)
  }

  /**
   * The hide rule that applies to a path, for the audit trail.
   * @param {string} wsId workspace id.
   * @param {string} vpath virtual path.
   * @returns {string | null} the rule, or null when visible.
   */
  hiddenRuleFor(wsId, vpath) {
    return hiddenRule(this.effectivePolicyOf(wsId), vpath)
  }

  /**
   * Replace one workspace's own policy. The effective result can only narrow:
   * ancestor rules are folded in at read time and cannot be removed here.
   * @param {string} wsId workspace id.
   * @param {any} policy the policy document.
   * @returns {Promise<{denyCommands: string[], allowCommands: string[], hidePaths: string[]}>} the stored policy.
   */
  async setPolicy(wsId, policy) {
    if (this.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
    const normalized = normalizePolicy(policy)
    await this.store.mutate(db => {
      const entry = db.workspaces[wsId]
      if (entry !== undefined) entry.policy = normalized
    })
    await this.audit.log({
      kind: 'policy-set',
      wsId,
      denyCommands: normalized.denyCommands,
      allowCommands: normalized.allowCommands,
      hidePaths: normalized.hidePaths,
    })
    return normalized
  }

  /**
   * Grant one workspace read access to another.
   * @param {string} actorId reader.
   * @param {string} targetId workspace being read.
   * @returns {Promise<boolean>} whether the table changed.
   */
  async grant(actorId, targetId) {
    const changed = await this.store.mutate(db => grantRead(db.workspaces, actorId, targetId))
    this.invalidate()
    await this.audit.log({ kind: 'grant', actor: actorId, target: targetId, changed })
    return changed
  }

  /**
   * Revoke one workspace's read access to another.
   * @param {string} actorId reader.
   * @param {string} targetId workspace being read.
   * @returns {Promise<boolean>} whether the table changed.
   */
  async revoke(actorId, targetId) {
    const changed = await this.store.mutate(db => revokeRead(db.workspaces, actorId, targetId))
    this.invalidate()
    await this.audit.log({ kind: 'revoke', actor: actorId, target: targetId, changed })
    return changed
  }

  /**
   * Overlay usage of one workspace, for `/state` and quota diagnostics.
   * @param {string} wsId workspace id.
   * @returns {Promise<{bytes: number, files: number, maxBytes: number, maxFiles: number}>} usage and caps.
   */
  async usageOf(wsId) {
    const usage = await this.quota.usage(wsId)
    return { ...usage, maxBytes: this.quota.maxBytes, maxFiles: this.quota.maxFiles }
  }

  /**
   * The overlay's pending changes for one workspace.
   * @param {string} wsId workspace id.
   * @returns {Promise<{added: string[], modified: string[], deleted: string[]}>} the diff.
   */
  async diff(wsId) {
    const entry = this.store.get(wsId)
    if (entry === undefined) return { added: [], modified: [], deleted: [] }
    const overlay = new Overlay(this.root, wsId)
    await overlay.init()
    const files = await overlay.files()
    const added = []
    const modified = []
    const deleted = []
    for (const file of files) {
      const base = overlay.meta.base[file]
      if (base === undefined) {
        added.push(file)
        continue
      }
      // A committed file keeps its overlay content (that IS the world's disk),
      // so "pending" is decided by comparing it with the fingerprint commit
      // recorded for the anchor copy.
      let hash
      try { hash = sha1Hex(await overlay.readBytes(file)) } catch { hash = undefined }
      if (hash !== base.hash) modified.push(file)
    }
    for (const tombstone of overlay.meta.tombstones) deleted.push(tombstone)
    return { added, modified, deleted }
  }

  /**
   * Every virtual workspace with uncommitted overlay changes.
   *
   * Read-only: a workspace whose overlay directory was never created has
   * nothing pending and is skipped without creating it, and a passthrough
   * workspace has no overlay at all.
   *
   * @returns {Promise<Array<{id: string, title: string, anchor: string,
   *   added: number, modified: number, deleted: number, total: number}>>} the
   *   dirty workspaces, in table order.
   */
  async pendingCounts() {
    const out = []
    for (const [id, entry] of this.store.entries()) {
      if (entry === undefined || entry === null || entry.host === true) continue
      const overlay = new Overlay(this.root, id)
      try {
        const info = await stat(overlay.contentDir)
        if (!info.isDirectory()) continue
      } catch { continue }
      await overlay.init()
      const diff = await this.diff(id)
      const total = diff.added.length + diff.modified.length + diff.deleted.length
      if (total === 0) continue
      out.push({
        id,
        title: typeof entry.title === 'string' && entry.title !== '' ? entry.title : entry.anchor,
        anchor: entry.anchor,
        added: diff.added.length,
        modified: diff.modified.length,
        deleted: diff.deleted.length,
        total,
      })
    }
    return out
  }

  /**
   * Write the overlay into the anchor directory (the explicit commit action).
   *
   * The overlay is the virtual world's disk, so a commit does not delete its
   * content: it publishes each pending file to the anchor and then *rebases*
   * the pending-change baseline onto the bytes it just wrote. That is what the
   * epoch bump records. Consequences: the diff is empty immediately after a
   * commit, committing twice writes nothing, and the workspace still reads the
   * file (from the overlay, which now equals the anchor). Tombstones are
   * applied to the anchor and then dropped.
   *
   * @param {string} wsId workspace id.
   * @returns {Promise<{written: number, skipped: number, deleted: number,
   *   epoch: number, target: string}>} what happened.
   */
  async commit(wsId) {
    const entry = this.store.get(wsId)
    if (entry === undefined) throw new Error('unknown workspace: ' + wsId)
    const overlay = new Overlay(this.root, wsId)
    await overlay.init()
    const files = await overlay.files()
    const tombstones = [...overlay.meta.tombstones]
    let written = 0
    let skipped = 0
    let deleted = 0
    const committed = []
    for (const file of files) {
      const bytes = await overlay.readBytes(file)
      const hash = sha1Hex(bytes)
      const base = overlay.meta.base[file]
      // Already on the anchor with these exact bytes (a previous commit, or a
      // file only read since): nothing to write.
      if (base !== undefined && base.hash === hash) { skipped++; continue }
      const target = join(entry.anchor, ...normalizeVPath(file).slice(1).split('/'))
      await mkdir(join(target, '..'), { recursive: true })
      await writeFile(target, bytes)
      committed.push({ vpath: file, base: { hash, size: bytes.length } })
      written++
    }
    for (const tombstone of tombstones) {
      const target = join(entry.anchor, ...normalizeVPath(tombstone).slice(1).split('/'))
      try {
        const info = await stat(target)
        if (info.isFile()) {
          const { rm } = await import('node:fs/promises')
          await rm(target, { force: true })
          deleted++
        }
      } catch { /* nothing to delete */ }
    }
    await overlay.applyCommit(committed, tombstones)
    const epoch = await this.store.mutate(db => {
      const row = db.workspaces[wsId]
      const previous = Number(row.overlay?.epoch ?? 0)
      row.overlay = { ...(row.overlay ?? {}), epoch: previous + 1, committedAt: nowIso() }
      return row.overlay.epoch
    })
    // The cached world holds the pre-commit in-memory metadata; drop it so the
    // rebased fingerprints and the cleared tombstones take effect.
    this.invalidate(wsId)
    await this.audit.log({ kind: 'commit', wsId, written, skipped, deleted, epoch, target: entry.anchor })
    return { written, skipped, deleted, epoch, target: entry.anchor }
  }

  /**
   * Drop the overlay (and its tombstones) without touching the anchor.
   * @param {string} wsId workspace id.
   * @returns {Promise<void>} resolves after the reset.
   */
  async discard(wsId) {
    const { removeOverlay } = await import('./lib/overlay.js')
    await removeOverlay(this.root, wsId)
    this.invalidate(wsId)
    // A discard starts a new overlay generation just like a commit does.
    const epoch = await this.store.mutate(db => {
      const row = db.workspaces[wsId]
      if (row === undefined) return undefined
      row.overlay = { ...(row.overlay ?? {}), epoch: Number(row.overlay?.epoch ?? 0) + 1, discardedAt: nowIso() }
      return row.overlay.epoch
    })
    await this.audit.log({ kind: 'discard', wsId, ...(epoch === undefined ? {} : { epoch }) })
  }
}

/**
 * Cordis entry point: build the service and publish it as ctx.workspaceVfs.
 * @param {any} ctx host context.
 * @param {any} [config] plugin config.
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  const service = new WorkspaceVfs(ctx, config)
  ctx.provide === undefined ? ctx.reflect.provide('workspaceVfs', service) : ctx.provide('workspaceVfs', service)
  // A temporary access switch lasts one turn. When the session that pushed it
  // finishes a turn, unwind its frames; the event is an observation only, so a
  // failing listener must never disturb the session.
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (event === null || event === undefined || event.type !== 'turn/end') return
        const id = session === null || session === undefined ? undefined : session.id
        if (typeof id !== 'string' || id === '') return
        void service.expireSessionAccess(id).catch(() => {})
        void service.expireSessionPolicy(id).catch(() => {})
      } catch { /* never disturb the session */ }
    })
  }
}

export { World, HostWorld }
