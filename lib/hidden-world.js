/**
 * A world view that makes policy-hidden paths *absent*.
 *
 * The filesystem seam (`ctx.fs`) hides paths in its own resolver, but the shell
 * builtins and the controlled runner read the world directly. Without this
 * view, `cat .env` and `node script.js` would still see a path that `read`
 * reports as nonexistent. Wrapping the world keeps one answer across all three:
 * hidden means the listing omits it, `stat` says undefined, reads fail `ENOENT`,
 * and writes/deletes cannot create or destroy it.
 *
 * @module dsh-workspace-vfs/hidden-world
 */

import { joinVPath, normalizeVPath } from './paths.js'
import { isHidden } from './policy.js'
import { VfsError } from './vfs.js'

/** The wrapped-world view. */
export class HiddenWorld {
  /**
   * @param {any} world the real workspace world.
   * @param {{hidePaths: string[]}} policy the effective policy.
   * @param {{onHidden?: (vpath: string) => void}} [options] audit hook.
   */
  constructor(world, policy, options = {}) {
    this.world = world
    this.policy = policy
    this.onHidden = typeof options.onHidden === 'function' ? options.onHidden : null
  }

  /**
   * Report one hidden access to the audit hook, best effort.
   * @param {string} vpath virtual path.
   * @returns {boolean} true when the path is hidden.
   */
  notify(vpath) {
    if (this.onHidden === null) return false
    try { this.onHidden(vpath) } catch { /* audit must not change the answer */ }
    return true
  }

  /**
   * Whether a path is hidden by this view's policy.
   * @param {string} vpath virtual path.
   * @returns {boolean} true when the path reads as absent.
   */
  hidden(vpath) {
    return isHidden(this.policy, vpath)
  }

  /**
   * Fail the way a missing file fails.
   * @param {string} vpath virtual path.
   * @returns {never} always throws.
   */
  missing(vpath) {
    throw new VfsError('ENOENT', 'no such file: ' + vpath, vpath)
  }

  /**
   * List a directory without hidden names.
   * @param {string} vpath virtual path.
   * @returns {Promise<Array<{name: string, type: string}>>} visible entries.
   */
  async list(vpath) {
    const dir = normalizeVPath(vpath)
    const entries = await this.world.list(dir)
    return entries.filter(entry => !this.hidden(joinVPath(dir, entry.name)))
  }

  /**
   * Stat a path, treating hidden as absent.
   * @param {string} vpath virtual path.
   * @returns {Promise<any>} the info, or undefined.
   */
  async stat(vpath) {
    const path = normalizeVPath(vpath)
    if (this.hidden(path)) { this.notify(path); return undefined }
    return this.world.stat(path)
  }

  /** @param {string} vpath virtual path. @returns {Promise<string>} text. */
  async readText(vpath) {
    const path = normalizeVPath(vpath)
    if (this.hidden(path)) { this.notify(path); this.missing(path) }
    return this.world.readText(path)
  }

  /** @param {string} vpath virtual path. @returns {Promise<Uint8Array>} bytes. */
  async readBytes(vpath) {
    const path = normalizeVPath(vpath)
    if (this.hidden(path)) { this.notify(path); this.missing(path) }
    return this.world.readBytes(path)
  }

  /**
   * Write text, refusing a hidden target.
   * @param {string} vpath virtual path.
   * @param {string | Uint8Array} content new content.
   * @returns {Promise<void>} resolves after the write.
   */
  async writeText(vpath, content) {
    const path = normalizeVPath(vpath)
    if (this.hidden(path)) { this.notify(path); this.missing(path) }
    return this.world.writeText(path, content)
  }

  /** @param {string} vpath virtual path. @returns {Promise<void>} resolves after mkdir. */
  async mkdir(vpath) {
    const path = normalizeVPath(vpath)
    if (this.hidden(path)) { this.notify(path); this.missing(path) }
    return this.world.mkdir(path)
  }

  /** @param {string} vpath virtual path. @returns {Promise<void>} resolves after removal. */
  async delete(vpath) {
    const path = normalizeVPath(vpath)
    if (this.hidden(path)) { this.notify(path); this.missing(path) }
    return this.world.delete(path)
  }

  /**
   * Move, refusing a hidden source or destination.
   * @param {string} from source path.
   * @param {string} to destination path.
   * @returns {Promise<void>} resolves after the move.
   */
  async move(from, to) {
    const source = normalizeVPath(from)
    const target = normalizeVPath(to)
    if (this.hidden(source)) this.missing(source)
    if (this.hidden(target)) this.missing(target)
    return this.world.move(source, target)
  }

  /** Host-backed world? Forwarded so display code keeps working. */
  get hostMode() { return this.world.hostMode === true }

  /** @param {string} vpath virtual path. @returns {string | undefined} host path. */
  hostPath(vpath) { return typeof this.world.hostPath === 'function' ? this.world.hostPath(vpath) : undefined }

  /** The anchor of the wrapped world, when it has one. */
  get anchor() { return this.world.anchor }

  /** The stored workspace entry of the wrapped world, when it has one. */
  get entry() { return this.world.entry }
}
