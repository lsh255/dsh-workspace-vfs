/**
 * Per-workspace overlay quota.
 *
 * A virtual workspace's writes land in its overlay; without a cap one agent can
 * fill the host disk. The quota counts the overlay content directory (bytes and
 * files) and refuses a write that would cross the cap. Counting is cached for a
 * short interval and invalidated by local writes, so the common path is one
 * walk per workspace, not one per write.
 *
 * @module dsh-workspace-vfs/quota
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** The quota exceeded error code used across the fs/shell seams. */
export const QUOTA_EXCEEDED = 'ENOSPC'

/** Walk one overlay content directory and count it. */
async function scan(dir) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return { bytes: 0, files: 0 } }
  let bytes = 0
  let files = 0
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      const inner = await scan(path)
      bytes += inner.bytes
      files += inner.files
    } else if (entry.isFile()) {
      try { bytes += (await stat(path)).size } catch { /* raced with a delete */ }
      files++
    }
  }
  return { bytes, files }
}

/** Enforces the per-workspace overlay budget. */
export class Quota {
  /**
   * @param {string} pluginRoot the plugin's storage root.
   * @param {{maxBytes?: number, maxFiles?: number, ttlMs?: number}} [options] caps.
   */
  constructor(pluginRoot, options = {}) {
    this.pluginRoot = pluginRoot
    this.maxBytes = options.maxBytes ?? 256 * 1024 * 1024
    this.maxFiles = options.maxFiles ?? 20000
    this.ttlMs = options.ttlMs ?? 2000
    this.cache = new Map()
  }

  /**
   * The overlay content directory of one workspace.
   * @param {string} wsId workspace id.
   * @returns {string} host directory.
   */
  dirOf(wsId) {
    return join(this.pluginRoot, 'overlay', wsId, 'files')
  }

  /**
   * Current usage of one workspace's overlay.
   * @param {string} wsId workspace id.
   * @param {{fresh?: boolean}} [options] bypass the cache.
   * @returns {Promise<{bytes: number, files: number}>} usage.
   */
  async usage(wsId, options = {}) {
    const cached = this.cache.get(wsId)
    if (options.fresh !== true && cached !== undefined && Date.now() - cached.at < this.ttlMs) {
      return { bytes: cached.bytes, files: cached.files }
    }
    const usage = await scan(this.dirOf(wsId))
    this.cache.set(wsId, { ...usage, at: Date.now() })
    return usage
  }

  /**
   * Refuse a write that would cross the byte cap.
   * @param {string} wsId workspace id.
   * @param {number} addBytes bytes the write would add.
   * @returns {Promise<void>} resolves when the write fits.
   * @throws {Error & {code: string}} `ENOSPC` when it does not.
   */
  async check(wsId, addBytes) {
    const usage = await this.usage(wsId)
    if (usage.bytes + addBytes > this.maxBytes) {
      const error = new Error('overlay quota exceeded: ' + usage.bytes + ' + ' + addBytes + ' > ' + this.maxBytes + ' bytes')
      error.code = QUOTA_EXCEEDED
      throw error
    }
  }

  /**
   * Forget the cached count after a write or delete.
   * @param {string} wsId workspace id.
   * @returns {void}
   */
  invalidate(wsId) {
    this.cache.delete(wsId)
  }
}
