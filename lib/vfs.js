/**
 * One workspace's world: overlay root, read-only host mounts, a ram /tmp, and
 * read-only views of peer workspaces.
 *
 * Namespaces are fixed and small on purpose:
 *   /          the workspace's own tree (overlay only; the anchor directory is
 *              a commit target and is never read back)
 *   /mnt/<n>   a mounted host directory, read-only unless its mode says overlay
 *   /tmp       ram, discarded when the process ends
 *   /peers/<n> another workspace's world, read-only, only when granted
 *
 * Nothing here knows about DSH; the plugin adapters translate.
 *
 * @module dsh-workspace-vfs/vfs
 */

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat as statHost, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Overlay } from './overlay.js'
import { peersOf } from './grants.js'
import { basenameVPath, dirnameVPath, isInsideVPath, joinVPath, normalizeVPath } from './paths.js'

/** Mount, ram and peer namespaces. */
export const NS = { MNT: '/mnt', TMP: '/tmp', PEERS: '/peers' }

/** A typed failure every adapter can map onto its own error vocabulary. */
export class VfsError extends Error {
  /**
   * @param {string} code POSIX-shaped code.
   * @param {string} message human-readable text.
   * @param {string} [path] virtual path the failure names.
   */
  constructor(code, message, path) {
    super(message)
    this.name = 'VfsError'
    this.code = code
    this.path = path
  }
}

function sha1(buf) {
  return createHash('sha1').update(buf).digest('hex')
}

export function mountNameOf(prefix, fallback) {
  const p = typeof prefix === 'string' && prefix !== '' ? prefix : '/mnt/' + fallback
  return basenameVPath(normalizeVPath(p))
}

/** One workspace's resolved world. */
export class World {
  /**
   * @param {{wsId: string, entry: any, pluginRoot: string, store: any,
   *          quota?: any,
   *          options?: {maxScanFiles?: number, readonly?: boolean}}} spec world inputs.
   */
  constructor(spec) {
    this.wsId = spec.wsId
    this.entry = spec.entry
    this.pluginRoot = spec.pluginRoot
    this.store = spec.store
    this.quota = spec.quota
    this.options = spec.options ?? {}
    this.readonly = spec.options?.readonly === true
    this.rootOverlay = new Overlay(spec.pluginRoot, spec.wsId)
    this.mountOverlays = new Map()
    this.ram = new Map()
    this.ramDirs = new Set(['/'])
    this.peerCache = new Map()
    this.ready = false
  }

  /** Load the overlay and its mounts once. */
  async init() {
    if (this.ready) return
    await this.rootOverlay.init()
    for (const mount of this.mounts()) {
      if (mount.mode === 'overlay') {
        const o = new Overlay(this.pluginRoot, this.wsId + '-mount-' + mount.id)
        await o.init()
        this.mountOverlays.set(mount.id, o)
      }
    }
    this.ready = true
  }

  /** The mount records, normalized. */
  mounts() {
    const list = Array.isArray(this.entry.mounts) ? this.entry.mounts : []
    return list.map((m, i) => ({
      id: typeof m.id === 'string' ? m.id : 'm' + i,
      name: typeof m.name === 'string' && m.name !== '' ? m.name : mountNameOf(m.prefix, String(i)),
      hostPath: typeof m.hostPath === 'string' ? m.hostPath : '',
      mode: m.mode === 'overlay' ? 'overlay' : 'read',
      createdAt: m.createdAt,
    }))
  }

  /** The workspaces this one may read, excluding itself. */
  peers() {
    return peersOf(this.store.db.workspaces, this.wsId)
  }

  /**
   * Resolve a virtual path into the provider that owns it.
   * @param {string} vpath any virtual path.
   * @returns {{kind: 'root' | 'ram' | 'mount' | 'peer', rel: string,
   *            mount?: any, overlay?: Overlay, peer?: World}} the owner.
   */
  async resolve(vpath) {
    await this.init()
    const p = normalizeVPath(vpath)
    if (this.readonly) return this.resolveReadonly(p)
    if (p === NS.MNT) return { kind: 'dir', rel: '/', virtualDir: 'mnt' }
    if (p === NS.TMP || p.startsWith(NS.TMP + '/')) return { kind: 'ram', rel: p }
    if (p === NS.PEERS) return { kind: 'dir', rel: '/', virtualDir: 'peers' }
    if (p.startsWith(NS.MNT + '/') || p.startsWith(NS.PEERS + '/')) {
      return this.resolveNamespace(p)
    }
    return { kind: 'root', rel: p, overlay: this.rootOverlay }
  }

  async resolveNamespace(p) {
    if (p.startsWith(NS.PEERS + '/')) {
      const rest = p.slice(NS.PEERS.length + 1)
      const slash = rest.indexOf('/')
      const token = slash === -1 ? rest : rest.slice(0, slash)
      const inner = slash === -1 ? '/' : rest.slice(slash)
      const peerId = this.peerIdFor(token)
      if (peerId === undefined) throw new VfsError('ENOENT', 'no such peer: ' + p, p)
      const peer = await this.peerWorld(peerId)
      return { kind: 'peer', rel: inner, peer, peerId }
    }
    const rest = p.slice(NS.MNT.length + 1)
    const slash = rest.indexOf('/')
    const name = slash === -1 ? rest : rest.slice(0, slash)
    const inner = slash === -1 ? '/' : rest.slice(slash)
    const mount = this.mounts().find(m => m.name === name)
    if (mount === undefined) throw new VfsError('ENOENT', 'no such mount: ' + p, p)
    return {
      kind: 'mount',
      rel: normalizeVPath(inner),
      mount,
      overlay: this.mountOverlays.get(mount.id),
    }
  }

  /** A peer world, memoized, always read-only. */
  async peerWorld(peerId) {
    const cached = this.peerCache.get(peerId)
    if (cached !== undefined) return cached
    const entry = this.store.get(peerId)
    if (entry === undefined) throw new VfsError('ENOENT', 'no such workspace: ' + peerId)
    const world = new World({
      wsId: peerId,
      entry,
      pluginRoot: this.pluginRoot,
      store: this.store,
      options: { readonly: true, maxScanFiles: this.options.maxScanFiles },
    })
    await world.init()
    this.peerCache.set(peerId, world)
    return world
  }

  /**
   * Map a peer token (id or title) to a workspace id, when granted.
   * @param {string} token the path segment.
   * @returns {string | undefined} the id.
   */
  peerIdFor(token) {
    const peers = this.peers()
    for (const id of peers) {
      if (id === token) return id
      const entry = this.store.get(id)
      if (entry !== undefined && entry.title === token) return id
    }
    return undefined
  }

  /** Read-only worlds resolve every namespace the same way, minus peers. */
  async resolveReadonly(p) {
    if (p === NS.MNT || p.startsWith(NS.MNT + '/')) {
      if (p === NS.MNT) return { kind: 'dir', rel: '/', virtualDir: 'mnt' }
      const rest = p.slice(NS.MNT.length + 1)
      const slash = rest.indexOf('/')
      const name = slash === -1 ? rest : rest.slice(0, slash)
      const inner = slash === -1 ? '/' : rest.slice(slash)
      const mount = this.mounts().find(m => m.name === name)
      if (mount === undefined) throw new VfsError('ENOENT', 'no such mount: ' + p, p)
      return { kind: 'mount', rel: normalizeVPath(inner), mount, overlay: this.mountOverlays.get(mount.id), readonlyView: true }
    }
    if (p === NS.TMP || p.startsWith(NS.TMP + '/')) return { kind: 'ram', rel: p, readonlyView: true }
    return { kind: 'root', rel: p, overlay: this.rootOverlay, readonlyView: true }
  }
}

/** Operations shared by every namespace: stat, list, read, write, delete, move. */
Object.assign(World.prototype, {
  /**
   * Metadata of one virtual path.
   * @param {string} vpath virtual path.
   * @returns {Promise<{type: 'file' | 'dir', size: number, mtime: number} | undefined>} metadata.
   */
  async stat(vpath) {
    const target = await this.resolve(vpath)
    if (target.kind === 'dir') return { type: 'dir', size: 0, mtime: 0 }
    if (target.kind === 'ram') return this.ramStat(target.rel, vpath)
    if (target.kind === 'root') return target.overlay.stat(target.rel)
    if (target.kind === 'peer') return target.peer.stat(target.rel)
    return this.mountStat(target, vpath)
  },

  async mountStat(target, original) {
    const { mount, overlay, rel } = target
    if (overlay !== undefined) {
      const own = await overlay.stat(rel)
      if (own !== undefined) return own
      if (overlay.isTombstone(rel)) return undefined
    }
    const hostPath = this.hostJoin(mount.hostPath, rel)
    if (hostPath === undefined) return undefined
    try {
      const info = await statHost(hostPath)
      return { type: info.isDirectory() ? 'dir' : 'file', size: info.size, mtime: info.mtimeMs }
    } catch {
      return undefined
    }
  },

  ramStat(rel, original) {
    if (rel === NS.TMP) return { type: 'dir', size: 0, mtime: 0 }
    const file = this.ram.get(rel)
    if (file !== undefined) return { type: 'file', size: file.content.length, mtime: file.mtime }
    for (const key of this.ram.keys()) if (key.startsWith(rel + '/')) return { type: 'dir', size: 0, mtime: 0 }
    for (const dir of this.ramDirs) if (dir === rel) return { type: 'dir', size: 0, mtime: 0 }
    return undefined
  },

  /**
   * List one directory.
   * @param {string} vpath virtual directory path.
   * @returns {Promise<Array<{name: string, type: 'file' | 'dir', size: number}>>} entries.
   */
  async list(vpath) {
    const target = await this.resolve(vpath)
    if (target.kind === 'dir') {
      if (target.virtualDir === 'mnt') {
        return this.mounts().map(m => ({ name: m.name, type: 'dir', size: 0 }))
      }
      return this.peers().map(id => {
        const entry = this.store.get(id)
        const title = entry !== undefined && typeof entry.title === 'string' && entry.title !== '' ? entry.title : id
        const token = this.peerIdFor(title) === id ? title : id
        return { name: token, type: 'dir', size: 0 }
      })
    }
    if (target.kind === 'ram') return this.ramList(target.rel)
    if (target.kind === 'root') return target.overlay.list(target.rel)
    if (target.kind === 'peer') return target.peer.list(target.rel)
    return this.mountList(target)
  },

  async mountList(target) {
    const { mount, overlay, rel } = target
    const seen = new Map()
    const hostPath = this.hostJoin(mount.hostPath, rel)
    if (hostPath !== undefined) {
      try {
        for (const item of await readdir(hostPath, { withFileTypes: true })) {
          const child = joinVPath(rel, item.name)
          if (overlay !== undefined && overlay.isTombstone(child)) continue
          seen.set(item.name, { name: item.name, type: item.isDirectory() ? 'dir' : 'file', size: 0 })
        }
      } catch { /* missing mount source lists as empty */ }
    }
    if (overlay !== undefined) {
      for (const item of await overlay.list(rel)) {
        const previous = seen.get(item.name)
        seen.set(item.name, { name: item.name, type: item.type, size: previous?.size ?? 0 })
      }
    }
    return [...seen.values()]
  },

  ramList(rel) {
    const out = new Map()
    for (const dir of this.ramDirs) {
      if (dirnameVPath(dir) === rel && dir !== rel) out.set(basenameVPath(dir), { name: basenameVPath(dir), type: 'dir', size: 0 })
    }
    for (const [key, file] of this.ram) {
      if (dirnameVPath(key) === rel) out.set(basenameVPath(key), { name: basenameVPath(key), type: 'file', size: file.content.length })
      else if (key.startsWith(rel + '/')) out.set(basenameVPath(key.slice(rel.length)).split('/')[0], { name: basenameVPath(key.slice(rel.length)).split('/')[0], type: 'dir', size: 0 })
    }
    return [...out.values()]
  },

  /**
   * Read one file as bytes.
   * @param {string} vpath virtual path.
   * @returns {Promise<Buffer>} bytes.
   */
  async readBytes(vpath) {
    const target = await this.resolveRead(vpath)
    if (target.kind === 'ram') {
      const file = this.ram.get(target.rel)
      if (file === undefined) throw new VfsError('ENOENT', 'no such file: ' + vpath, vpath)
      return file.content
    }
    if (target.kind === 'root') {
      try { return await target.overlay.readBytes(target.rel) } catch { throw new VfsError('ENOENT', 'no such file: ' + vpath, vpath) }
    }
    if (target.kind === 'peer') return target.peer.readBytes(target.rel)
    if (target.overlay !== undefined) {
      try { return await target.overlay.readBytes(target.rel) } catch { /* fall through to the source */ }
    }
    const hostPath = this.hostJoin(target.mount.hostPath, target.rel)
    if (hostPath === undefined) throw new VfsError('ENOENT', 'no such file: ' + vpath, vpath)
    try { return await readFile(hostPath) } catch { throw new VfsError('ENOENT', 'no such file: ' + vpath, vpath) }
  },

  /**
   * Read one file as UTF-8 text.
   * @param {string} vpath virtual path.
   * @returns {Promise<string>} text.
   */
  async readText(vpath) {
    return (await this.readBytes(vpath)).toString('utf8')
  },

  /** Resolve, refusing to read a directory as a file. */
  async resolveRead(vpath) {
    const info = await this.stat(vpath)
    if (info === undefined) throw new VfsError('ENOENT', 'no such file: ' + vpath, vpath)
    if (info.type === 'dir') throw new VfsError('EISDIR', 'is a directory: ' + vpath, vpath)
    return this.resolve(vpath)
  },

  /**
   * Write one file. Writes only ever land in the overlay or in ram.
   * @param {string} vpath virtual path.
   * @param {string | Uint8Array} content bytes.
   * @returns {Promise<void>} resolves after the write.
   */
  async writeText(vpath, content) {
    const p = normalizeVPath(vpath)
    const target = await this.resolve(p)
    if (this.readonly || target.readonlyView === true) throw new VfsError('EROFS', 'read-only view: ' + p, p)
    if (target.kind === 'dir') throw new VfsError('EISDIR', 'is a directory: ' + p, p)
    if (target.kind === 'ram') {
      const parent = dirnameVPath(p)
      this.ramDirs.add(parent)
      this.ram.set(p, { content: Buffer.from(content), mtime: Date.now() })
      return
    }
    if (target.kind === 'peer') throw new VfsError('EROFS', 'peer workspaces are read-only: ' + p, p)
    if (target.kind === 'mount' && target.mount.mode === 'read') {
      throw new VfsError('EROFS', 'read-only mount ' + target.mount.name + ': ' + p, p)
    }
    const overlay = target.kind === 'root' ? target.overlay : target.overlay
    const rel = target.kind === 'root' ? target.rel : target.rel
    if (this.quota !== undefined && this.quota !== null) {
      const bytes = typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : (content.byteLength ?? content.length ?? 0)
      try { await this.quota.check(this.wsId, bytes) } catch (error) {
        throw new VfsError(error.code ?? 'ENOSPC', error.message, p)
      }
    }
    const base = await this.baseFingerprint(target)
    await overlay.write(rel, content, { base })
    if (this.quota !== undefined && this.quota !== null) this.quota.invalidate(this.wsId)
  },

  /** The fingerprint a write shadows, so a diff against the source stays possible. */
  async baseFingerprint(target) {
    if (target.kind !== 'mount') return null
    const hostPath = this.hostJoin(target.mount.hostPath, target.rel)
    if (hostPath === undefined) return null
    try {
      const info = await statHost(hostPath)
      return { size: info.size, mtime: info.mtimeMs }
    } catch {
      return null
    }
  },

  /**
   * Create a directory.
   * @param {string} vpath virtual path.
   * @returns {Promise<void>} resolves after mkdir.
   */
  async mkdir(vpath) {
    const p = normalizeVPath(vpath)
    const target = await this.resolve(p)
    if (this.readonly || target.readonlyView === true) throw new VfsError('EROFS', 'read-only view: ' + p, p)
    if (target.kind === 'ram') { this.ramDirs.add(p); return }
    if (target.kind === 'mount') {
      if (target.mount.mode === 'read') throw new VfsError('EROFS', 'read-only mount ' + target.mount.name + ': ' + p, p)
      await target.overlay.mkdir(target.rel)
      return
    }
    if (target.kind === 'peer') throw new VfsError('EROFS', 'peer workspaces are read-only: ' + p, p)
    await target.overlay.mkdir(target.rel)
  },

  /**
   * Delete one file or directory tree.
   * @param {string} vpath virtual path.
   * @returns {Promise<void>} resolves after the delete.
   */
  async delete(vpath) {
    const p = normalizeVPath(vpath)
    const target = await this.resolve(p)
    if (this.readonly || target.readonlyView === true) throw new VfsError('EROFS', 'read-only view: ' + p, p)
    if (target.kind === 'ram') {
      for (const key of [...this.ram.keys()]) if (key === p || key.startsWith(p + '/')) this.ram.delete(key)
      this.ramDirs.delete(p)
      return
    }
    if (target.kind === 'peer') throw new VfsError('EROFS', 'peer workspaces are read-only: ' + p, p)
    if (target.kind === 'mount' && target.mount.mode === 'read') throw new VfsError('EROFS', 'read-only mount ' + target.mount.name + ': ' + p, p)
    await target.overlay.remove(target.rel)
    if (this.quota !== undefined && this.quota !== null) this.quota.invalidate(this.wsId)
  },

  /**
   * Move or rename one path inside this world.
   * @param {string} from source virtual path.
   * @param {string} to destination virtual path.
   * @returns {Promise<void>} resolves after the move.
   */
  async move(from, to) {
    const src = await this.stat(from)
    if (src === undefined) throw new VfsError('ENOENT', 'no such file: ' + from, from)
    if (src.type === 'file') {
      const bytes = await this.readBytes(from)
      await this.writeText(to, bytes)
      await this.delete(from)
      return
    }
    await this.mkdir(to)
    for (const item of await this.list(from)) {
      await this.move(joinVPath(from, item.name), joinVPath(to, item.name))
    }
    await this.delete(from)
  },

  /**
   * A staleness token for one file.
   * @param {string} vpath virtual path.
   * @returns {Promise<string>} opaque token.
   */
  async version(vpath) {
    const info = await this.stat(vpath)
    if (info === undefined) return 'absent'
    if (info.type === 'dir') return 'dir'
    let bytes
    try { bytes = await this.readBytes(vpath) } catch { return 'unreadable' }
    return 'v1:' + info.size + ':' + info.mtime + ':' + sha1(bytes).slice(0, 12)
  },

  /**
   * Every readable file path, bounded by maxScanFiles.
   * @returns {Promise<string[]>} virtual paths.
   */
  async files() {
    const cap = this.options.maxScanFiles ?? 20000
    const out = []
    for (const f of await this.rootOverlay.files()) {
      if (out.length >= cap) return out
      out.push(f)
    }
    for (const [key, file] of this.ram) {
      if (out.length >= cap) return out
      if (file !== undefined) out.push(key)
    }
    for (const mount of this.mounts()) {
      const walk = async (dir, prefix) => {
        if (out.length >= cap) return
        let items
        try { items = await readdir(dir, { withFileTypes: true }) } catch { return }
        for (const item of items) {
          if (out.length >= cap) return
          const vp = joinVPath(prefix, item.name)
          const overlay = this.mountOverlays.get(mount.id)
          if (overlay !== undefined && overlay.isTombstone(vp)) continue
          if (item.isDirectory()) await walk(join(dir, item.name), vp)
          else out.push(vp)
        }
      }
      await walk(mount.hostPath, joinVPath(NS.MNT, mount.name))
    }
    return out
  },

  /**
   * Join a host root with a virtual relative path, refusing escapes.
   * @param {string} hostRoot mount root.
   * @param {string} rel normalized virtual path.
   * @returns {string | undefined} host path, or undefined when unsafe.
   */
  hostJoin(hostRoot, rel) {
    const r = normalizeVPath(rel)
    if (r === '/') return hostRoot
    const parts = r.slice(1).split('/')
    if (parts.some(part => part === '' || part === '.' || part === '..')) return undefined
    return join(hostRoot, ...parts)
  },
})

/**
 * A workspace this plugin was never told about: the host directory, as it is.
 *
 * Q7 scopes the virtual world to workspaces created after the plugin was
 * installed, so every pre-existing workspace keeps the plain behaviour it had:
 * reads and writes land on the anchor directory itself. The class shares the
 * World surface so adapters never branch on which kind they hold.
 */
export class HostWorld {
  /**
   * @param {{wsId: string, entry: any, pluginRoot: string, store: any, options?: any}} spec inputs.
   */
  constructor(spec) {
    this.wsId = spec.wsId
    this.entry = spec.entry
    this.anchor = spec.entry.anchor
    this.pluginRoot = spec.pluginRoot
    this.store = spec.store
    this.options = spec.options ?? {}
    this.hostMode = true
  }

  /** Nothing to load. */
  async init() {}

  /** No mounts in a plain workspace. */
  mounts() { return [] }

  /** No peers: plain workspaces keep exact-path semantics. */
  peers() { return [] }

  /**
   * Host path for one virtual path, refusing traversal.
   * @param {string} vpath virtual path.
   * @returns {string} host path.
   */
  hostPath(vpath) {
    const parts = normalizeVPath(vpath).slice(1).split('/').filter(Boolean)
    if (parts.some(part => part === '..')) throw new VfsError('EACCES', 'path escapes the workspace', vpath)
    return parts.length === 0 ? this.anchor : join(this.anchor, ...parts)
  }

  /** @param {string} vpath virtual path. */
  async stat(vpath) {
    try {
      const info = await statHost(this.hostPath(vpath))
      return { type: info.isDirectory() ? 'dir' : 'file', size: info.size, mtime: info.mtimeMs }
    } catch { return undefined }
  }

  /** @param {string} vpath virtual path. */
  async list(vpath) {
    let items
    try { items = await readdir(this.hostPath(vpath), { withFileTypes: true }) } catch { return [] }
    return items.map(item => ({ name: item.name, type: item.isDirectory() ? 'dir' : 'file', size: 0 }))
  }

  /** @param {string} vpath virtual path. */
  async readBytes(vpath) {
    try { return await readFile(this.hostPath(vpath)) } catch { throw new VfsError('ENOENT', 'no such file: ' + vpath, vpath) }
  }

  /** @param {string} vpath virtual path. */
  async readText(vpath) { return (await this.readBytes(vpath)).toString('utf8') }

  /** @param {string} vpath virtual path. @param {string | Uint8Array} content bytes. */
  async writeText(vpath, content) {
    const target = this.hostPath(vpath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
  }

  /** @param {string} vpath virtual path. */
  async mkdir(vpath) { await mkdir(this.hostPath(vpath), { recursive: true }) }

  /** @param {string} vpath virtual path. */
  async delete(vpath) { await rm(this.hostPath(vpath), { recursive: true, force: true }) }

  /** @param {string} from source. @param {string} to destination. */
  async move(from, to) { await rename(this.hostPath(from), this.hostPath(to)) }

  /** @param {string} vpath virtual path. */
  async version(vpath) {
    const info = await this.stat(vpath)
    if (info === undefined) return 'absent'
    return 'host:' + info.size + ':' + info.mtime
  }

  /** Every file under the anchor, bounded. */
  async files() {
    const cap = this.options.maxScanFiles ?? 20000
    const out = []
    const walk = async (dir, prefix) => {
      if (out.length >= cap) return
      let items
      try { items = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const item of items) {
        if (out.length >= cap) return
        if (item.name === '.git' || item.name === 'node_modules') continue
        const vp = prefix === '/' ? '/' + item.name : prefix + '/' + item.name
        if (item.isDirectory()) await walk(join(dir, item.name), vp)
        else out.push(vp)
      }
    }
    await walk(this.anchor, '/')
    return out
  }
}
