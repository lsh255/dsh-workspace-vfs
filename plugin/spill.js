/**
 * ctx.spillStore over the workspace world.
 *
 * Oversized results are written to /tmp/spill inside the producing session's
 * workspace, so the locator the model receives is a path it can open with its
 * own read tool.
 *
 * @module dsh-workspace-vfs/plugin/spill
 */

import { joinVPath } from '../lib/paths.js'
import { assertFree } from '../lib/handover.js'

function safeName(name) {
  const raw = typeof name === 'string' && name !== '' ? name : 'spill.txt'
  const base = raw.split(/[\\/]/).pop() ?? 'spill.txt'
  return base.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'spill.txt'
}

/** The ctx.spillStore provider. */
export class WorkspaceSpillStore {
  /** @param {any} ctx host context. */
  constructor(ctx) {
    this.ctx = ctx
    this.counter = 0
  }

  async service() {
    const svc = this.ctx.get('workspaceVfs')
    if (svc === undefined || svc === null) throw new Error('workspace-vfs service is not available')
    await svc.ready
    return svc
  }

  /** The workspace owning one session, when the host exposes sessions. */
  async workspaceOfSession(sessionId) {
    const svc = await this.service()
    try {
      const sessions = this.ctx.get('sessions')
      const entry = sessions?.get?.(sessionId)
      // DSH 0.3 returns the Session itself from `sessions.get()`; earlier
      // builds returned a record wrapping one as `.session`. Both spellings are
      // read so the owner is found on either side of the upgrade.
      const cwd = (entry?.header ?? entry?.session?.header)?.cwd
      if (typeof cwd === 'string' && cwd !== '') {
        const owner = await svc.workspaceForPath(cwd)
        if (owner !== undefined) return owner
      }
    } catch { /* the fallback below is honest about being a fallback */ }
    return undefined
  }

  /**
   * Persist one oversized text into the virtual world.
   * @param {{owner: {sessionId: string}, source: any, suggestedName: string, content: string}} input request.
   * @returns {Promise<{locator: string, bytes: number, retrievalHint: string}>} the reference.
   */
  async saveText(input) {
    const svc = await this.service()
    const owner = await this.workspaceOfSession(input.owner.sessionId)
    const name = safeName(input.suggestedName)
    this.counter++
    const bytes = Buffer.byteLength(input.content, 'utf8')
    if (owner === undefined) {
      const fallback = 'spill-' + input.owner.sessionId + '-' + this.counter + '-' + name
      await svc.audit.log({ kind: 'spill-unowned', sessionId: input.owner.sessionId, name })
      return { locator: joinVPath('/tmp/spill', fallback), bytes, retrievalHint: 'the producing session had no workspace; the text was not persisted' }
    }
    const world = await svc.worldFor(owner.wsId)
    const dir = joinVPath(owner.vpath === '/' ? '/tmp/spill' : joinVPath(owner.vpath, '/tmp/spill'))
    const locator = joinVPath(dir, String(this.counter) + '-' + name)
    await world.writeText(locator, input.content)
    return { locator, bytes, retrievalHint: 'read ' + locator + ' with the read tool (or cat/grep it in bash)' }
  }
}

export const name = 'workspace-vfs-spill'
export const inject = ['workspaceVfs']

/**
 * Publish the provider as ctx.spillStore.
 * @param {any} ctx host context.
 * @returns {void}
 */
export function apply(ctx) {
  assertFree(ctx, 'spillStore')
  if (typeof ctx.provide === 'function') ctx.provide('spillStore', new WorkspaceSpillStore(ctx))
  else ctx.reflect.provide('spillStore', new WorkspaceSpillStore(ctx))
}
