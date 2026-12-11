/**
 * Audit trail: one JSON line per decision worth remembering.
 *
 * Records are appended, never rewritten, and the file rotates once it passes
 * its byte budget so a long-lived profile cannot grow it without bound.
 *
 * @module dsh-workspace-vfs/audit
 */

import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

/** Append-only audit log with size-based rotation. */
export class AuditLog {
  /**
   * @param {string} file absolute path of the JSONL file.
   * @param {{maxBytes?: number}} [options] rotation budget.
   */
  constructor(file, options = {}) {
    this.file = file
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.queue = Promise.resolve()
    this.rotated = false
  }

  /**
   * Append one record. Failures are swallowed: auditing must never take a
   * tool call down with it.
   * @param {Record<string, unknown>} record fields to persist.
   * @returns {Promise<void>} resolves after the append settled.
   */
  log(record) {
    const line = JSON.stringify({ time: new Date().toISOString(), ...record }) + '\n'
    this.queue = this.queue.then(async () => {
      try {
        await mkdir(dirname(this.file), { recursive: true })
        await this.maybeRotate()
        await appendFile(this.file, line, 'utf8')
      } catch {
        /* audit is best effort */
      }
    })
    return this.queue
  }

  /** Rotate once per process when the file outgrows its budget. */
  async maybeRotate() {
    if (this.rotated) return
    try {
      const info = await stat(this.file)
      if (info.size < this.maxBytes) return
      await rename(this.file, this.file + '.1')
    } catch {
      /* missing file is the normal first-write case */
    }
    this.rotated = true
  }
}
