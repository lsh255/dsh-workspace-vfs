/**
 * The overlay layer: where every virtual write lands.
 *
 * Content lives under <root>/overlay/<wsId>/files, one directory per virtual
 * path segment, each segment encoded so no virtual name can escape the layer
 * or collide with a Windows reserved device name. Deletions are tombstones in
 * <root>/state/<wsId>/overlay.json, which also records the fingerprint of the
 * read-only file a write shadowed, so a diff against the mount source stays
 * possible.
 *
 * @module dsh-workspace-vfs/overlay
 */

import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { basenameVPath, dirnameVPath, joinVPath, normalizeVPath, segmentsVPath } from './paths.js'

const SAFE = /^[A-Za-z0-9._-]$/

/**
 * Encode one virtual path segment into a filesystem-safe directory name.
 * @param {string} raw segment.
 * @returns {string} encoded segment.
 */
export function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    out += SAFE.test(ch) ? ch : '~' + raw.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')
  }
  return out === '' ? '~0000' : out
}

/**
 * Decode one directory name back into its virtual segment.
 * @param {string} raw encoded name.
 * @returns {string} the virtual segment.
 */
export function decodeSegment(raw) {
  return raw.replace(/~([0-9A-Fa-f]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
}

function emptyMeta() {
  return { tombstones: [], base: {} }
}

/** The per-workspace overlay: content plus tombstones. */
export class Overlay {
  /**
   * @param {string} pluginRoot the plugin's storage root.
   * @param {string} wsId the workspace id.
   */
  constructor(pluginRoot, wsId) {
    this.wsId = wsId
    this.contentDir = join(pluginRoot, 'overlay', wsId, 'files')
    this.stateFile = join(pluginRoot, 'state', wsId, 'overlay.json')
    this.meta = emptyMeta()
    this.loaded = false
    this.queue = Promise.resolve()
  }

  /** Create the content directory and load metadata. */
  async init() {
    await mkdir(this.contentDir, { recursive: true })
    await mkdir(dirname(this.stateFile), { recursive: true })
    if (!this.loaded) {
      try {
        const raw = JSON.parse(await readFile(this.stateFile, 'utf8'))
        this.meta = {
          tombstones: Array.isArray(raw.tombstones) ? raw.tombstones.filter(v => typeof v === 'string') : [],
          base: raw.base !== null && typeof raw.base === 'object' ? raw.base : {}
        }
      } catch {
        this.meta = emptyMeta()
      }
      this.loaded = true
    }
  }

  /**
   * Host path holding one virtual file's overlay content.
   * @param {string} vpath normalized virtual path.
   * @returns {string} host path.
   */
  hostPath(vpath) {
    const segs = segmentsVPath(vpath).map(encodeSegment)
    return join(this.contentDir, ...segs)
  }

  /**
   * Persist metadata after a mutation, serialized.
   * @returns {Promise<void>} resolves after the write.
   */
  saveMeta() {
    const write = async () => {
      await mkdir(dirname(this.stateFile), { recursive: true })
      const tmp = this.stateFile + '.tmp-' + process.pid + '-' + Date.now()
      await writeFile(tmp, JSON.stringify(this.meta), 'utf8')
      await rename(tmp, this.stateFile)
    }
    const next = this.queue.then(write, write)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Whether a virtual path has overlay content.
   * @param {string} vpath normalized path.
   * @returns {Promise<boolean>} true when content exists.
   */
  async has(vpath) {
    const p = normalizeVPath(vpath)
    if (this.isTombstone(p)) return false
    try {
      const info = await stat(this.hostPath(p))
      return info.isFile()
    } catch {
      return false
    }
  }

  /**
   * Whether a deleted-path tombstone covers this path.
   * @param {string} vpath normalized path.
   * @returns {boolean} true when deleted.
   */
  isTombstone(vpath) {
    const p = normalizeVPath(vpath)
    return this.meta.tombstones.includes(p)
  }

  /**
   * Read overlay content.
   * @param {string} vpath normalized path.
   * @returns {Promise<string>} UTF-8 content.
   */
  async read(vpath) {
    return readFile(this.hostPath(vpath), 'utf8')
  }

  /**
   * Read the raw bytes of an overlay file.
   * @param {string} vpath normalized path.
   * @returns {Promise<Buffer>} bytes.
   */
  async readBytes(vpath) {
    return readFile(this.hostPath(vpath))
  }

  /**
   * Write overlay content, recording what it shadowed.
   * @param {string} vpath normalized path.
   * @param {string | Uint8Array} content bytes to persist.
   * @param {{base?: {hash?: string, size?: number, mtime?: number} | null}} [options] shadow record.
   * @returns {Promise<void>} resolves after the write.
   */
  async write(vpath, content, options = {}) {
    const p = normalizeVPath(vpath)
    const target = this.hostPath(p)
    await mkdir(dirname(target), { recursive: true })
    const tmp = target + '.tmp-' + process.pid + '-' + Date.now()
    await writeFile(tmp, content)
    await rename(tmp, target)
    this.meta.tombstones = this.meta.tombstones.filter(t => t !== p && !t.startsWith(p + '/'))
    if (options.base !== undefined && options.base !== null) this.meta.base[p] = options.base
    await this.saveMeta()
  }

  /**
   * Rebase the pending-change baseline after a commit.
   *
   * A commit publishes overlay content into the anchor; the overlay itself is
   * the virtual world's disk, so its files stay. What changes is what counts as
   * "pending": every committed file now matches the anchor copy whose hash is
   * recorded here, and the tombstones that were applied to the anchor are
   * dropped. The files' own bytes and the read path are untouched.
   *
   * @param {ReadonlyArray<{vpath: string, base: {hash: string, size: number}}>} records files published by this commit.
   * @param {readonly string[]} tombstones deletions applied to the anchor.
   * @returns {Promise<void>} resolves after metadata is persisted.
   */
  async applyCommit(records, tombstones) {
    for (const record of records) this.meta.base[normalizeVPath(record.vpath)] = record.base
    const settled = new Set((tombstones ?? []).map(entry => normalizeVPath(entry)))
    this.meta.tombstones = this.meta.tombstones.filter(entry => !settled.has(entry))
    await this.saveMeta()
  }

  /**
   * Delete overlay content and record a tombstone.
   * @param {string} vpath normalized path.
   * @returns {Promise<void>} resolves after the delete.
   */
  async remove(vpath) {
    const p = normalizeVPath(vpath)
    try { await rm(this.hostPath(p), { recursive: true, force: true }) } catch { /* already gone */ }
    if (!this.meta.tombstones.includes(p)) this.meta.tombstones.push(p)
    delete this.meta.base[p]
    await this.saveMeta()
  }

  /**
   * Create an overlay directory.
   * @param {string} vpath normalized path.
   * @returns {Promise<void>} resolves after mkdir.
   */
  async mkdir(vpath) {
    const p = normalizeVPath(vpath)
    await mkdir(this.hostPath(p), { recursive: true })
    this.meta.tombstones = this.meta.tombstones.filter(t => t !== p)
    await this.saveMeta()
  }

  /**
   * List one overlay directory.
   * @param {string} vpath normalized directory path.
   * @returns {Promise<Array<{name: string, type: 'file' | 'dir'}>>} entries.
   */
  async list(vpath) {
    const p = normalizeVPath(vpath)
    let items
    try {
      items = await readdir(this.hostPath(p), { withFileTypes: true })
    } catch {
      return []
    }
    const out = []
    for (const item of items) {
      if (item.name.includes('.tmp-')) continue
      const name = decodeSegment(item.name)
      const child = joinVPath(p, name)
      if (this.isTombstone(child)) continue
      out.push({ name, type: item.isDirectory() ? 'dir' : 'file' })
    }
    return out
  }

  /**
   * Metadata of one overlay entry.
   * @param {string} vpath normalized path.
   * @returns {Promise<{type: 'file' | 'dir', size: number, mtime: number} | undefined>} metadata.
   */
  async stat(vpath) {
    const p = normalizeVPath(vpath)
    if (this.isTombstone(p)) return undefined
    try {
      const info = await stat(this.hostPath(p))
      return { type: info.isDirectory() ? 'dir' : 'file', size: info.size, mtime: info.mtimeMs }
    } catch {
      return undefined
    }
  }

  /**
   * Every file path the overlay holds, tombstones excluded.
   * @returns {Promise<string[]>} virtual paths of files.
   */
  async files() {
    const out = []
    const walk = async (dir, prefix) => {
      let items
      try { items = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const item of items) {
        if (item.name.includes('.tmp-')) continue
        const name = decodeSegment(item.name)
        const vp = prefix === '/' ? '/' + name : prefix + '/' + name
        if (this.isTombstone(vp)) continue
        if (item.isDirectory()) await walk(join(dir, item.name), vp)
        else out.push(vp)
      }
    }
    await walk(this.contentDir, '/')
    return out
  }
}

/**
 * Drop a whole workspace overlay directory. Used when a workspace record goes away.
 * @param {string} pluginRoot storage root.
 * @param {string} wsId workspace id.
 * @returns {Promise<void>} resolves after removal.
 */
export async function removeOverlay(pluginRoot, wsId) {
  await rm(join(pluginRoot, 'overlay', wsId), { recursive: true, force: true })
  await rm(join(pluginRoot, 'state', wsId), { recursive: true, force: true })
}
