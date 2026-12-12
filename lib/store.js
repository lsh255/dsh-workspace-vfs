/**
 * The plugin's own durable table: which workspaces exist here, what they mount,
 * what they grant, and where their overlay lives.
 *
 * DSH's workspace registry stays the source of truth for identity and path;
 * this table only adds the facts DSH has no field for. Writes are atomic
 * (temp file + rename) and serialized, so two tool calls cannot interleave a
 * read-modify-write.
 *
 * @module dsh-workspace-vfs/store
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { canonicalHostPath } from './paths.js'
import { normalizePolicy } from './policy.js'
import { normalizeMountEnv } from './mount-env.js'

const TABLE_VERSION = 1

function emptyTable() {
  return { version: TABLE_VERSION, workspaces: {} }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate a parsed table, repairing what can be repaired and refusing what
 * cannot. A corrupt file is renamed aside rather than silently overwritten.
 * @param {unknown} raw parsed JSON.
 * @returns {{version: number, workspaces: Record<string, any>, installedAt?: string}} the table.
 */
export function normalizeTable(raw) {
  if (!isRecord(raw)) return emptyTable()
  const workspaces = isRecord(raw.workspaces) ? raw.workspaces : {}
  for (const [id, entry] of Object.entries(workspaces)) {
    if (!isRecord(entry)) { delete workspaces[id]; continue }
    entry.anchor = typeof entry.anchor === 'string' ? entry.anchor : ''
    entry.title = typeof entry.title === 'string' ? entry.title : ''
    entry.mounts = Array.isArray(entry.mounts)
      ? entry.mounts.filter(m => isRecord(m) && typeof m.hostPath === 'string').map(m => ({ ...m, env: normalizeMountEnv(m.env) }))
      : []
    entry.grants = isRecord(entry.grants) ? entry.grants : { canRead: [], readableBy: [] }
    entry.overlay = isRecord(entry.overlay) ? entry.overlay : { epoch: 1 }
    entry.policy = normalizePolicy(entry.policy)
    // `kind` is derived, never trusted from disk: an older table only has the
    // boolean `host` flag, and the two must not disagree.
    entry.kind = entry.host === true ? 'passthrough' : 'virtual'
  }
  // `installedAt` is what decides whether an adopted workspace is legacy
  // (host passthrough) or one of ours, so dropping it here would re-stamp the
  // install instant on every boot and slowly reclassify older workspaces.
  return {
    version: TABLE_VERSION,
    workspaces,
    ...(typeof raw.installedAt === 'string' && raw.installedAt !== '' ? { installedAt: raw.installedAt } : {}),
  }
}

/** The persisted workspace table, with serialized read-modify-write. */
export class Store {
  /**
   * @param {string} root the plugin's storage root.
   * @param {{file?: string, log?: (line: string) => void}} [options] overrides.
   */
  constructor(root, options = {}) {
    this.root = root
    this.file = options.file ?? join(root, 'workspaces.json')
    this.log = options.log ?? (() => {})
    this.db = emptyTable()
    this.loaded = false
    this.queue = Promise.resolve()
  }

  /**
   * Load the table from disk once. A corrupt file is preserved beside the new
   * one so an operator can inspect it.
   * @returns {Promise<void>} resolves once loaded.
   */
  async load() {
    if (this.loaded) return
    await mkdir(this.root, { recursive: true })
    try {
      const text = await readFile(this.file, 'utf8')
      this.db = normalizeTable(JSON.parse(text))
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        this.log('workspace table unreadable, starting empty: ' + String(error && error.message || error))
        try { await rename(this.file, this.file + '.corrupt-' + Date.now()) } catch { /* best effort */ }
      }
      this.db = emptyTable()
    }
    this.loaded = true
  }

  /**
   * The workspace record, if this plugin knows it.
   * @param {string} id workspace id.
   * @returns {any | undefined} the record.
   */
  get(id) {
    return Object.hasOwn(this.db.workspaces, id) ? this.db.workspaces[id] : undefined
  }

  /**
   * All records.
   * @returns {Array<[string, any]>} id and record pairs.
   */
  entries() {
    return Object.entries(this.db.workspaces)
  }

  /**
   * The workspace whose anchor is this host path, case-insensitively.
   * @param {string} hostPath absolute host path.
   * @returns {string | undefined} the workspace id.
   */
  findByAnchor(hostPath) {
    const target = canonicalHostPath(hostPath).toLowerCase()
    if (target === '') return undefined
    for (const [id, entry] of this.entries()) {
      if (canonicalHostPath(entry.anchor).toLowerCase() === target) return id
    }
    return undefined
  }

  /**
   * Create or replace one record.
   * @param {string} id workspace id.
   * @param {Record<string, unknown>} patch fields to merge.
   * @returns {any} the stored record.
   */
  upsert(id, patch) {
    const current = this.get(id) ?? {}
    const next = { ...current, ...patch }
    this.db.workspaces[id] = next
    return next
  }

  /**
   * Drop one record.
   * @param {string} id workspace id.
   * @returns {boolean} whether anything was removed.
   */
  remove(id) {
    if (!Object.hasOwn(this.db.workspaces, id)) return false
    delete this.db.workspaces[id]
    return true
  }

  /**
   * Run one mutation and persist it, serialized against every other writer.
   * @param {(db: {version: number, workspaces: Record<string, any>}) => any} fn mutation.
   * @returns {Promise<any>} whatever the mutation returned.
   */
  mutate(fn) {
    const run = async () => {
      await this.load()
      const result = await fn(this.db)
      await this.save()
      return result
    }
    const next = this.queue.then(run, run)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Persist the current table atomically.
   * @returns {Promise<void>} resolves after the rename.
   */
  async save() {
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp-' + process.pid + '-' + Date.now()
    await writeFile(tmp, JSON.stringify(this.db, null, 2) + '\n', 'utf8')
    await rename(tmp, this.file)
  }
}
