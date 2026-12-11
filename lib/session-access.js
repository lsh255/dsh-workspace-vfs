/**
 * Session-level access decisions over the workspace matrix.
 *
 * DSH stores one host cwd per session and the stock session-query tools
 * authorize a target by exact cwd equality, so a parent workspace can never
 * read the conversation of a child workspace. This module answers the same
 * question through the grant matrix instead, with one rule:
 *
 *   own session                 -> allowed
 *   same workspace              -> allowed  (this is the stock rule too:
 *                                  one cwd, one workspace)
 *   caller in no workspace      -> exact cwd equality (the stock rule)
 *   different workspace         -> svc.canRead(caller, target)
 *
 * `svc.canRead` is the single authority for that last line: it fails closed,
 * it is one-way, non-transitive, and it refuses to let anything read a
 * host-backed world. Keeping the session decision on the same function as the
 * file decision is the point — a workspace that may read another's files may
 * read its conversation, and one that may not, may not.
 *
 * The policy lives here rather than in the plugin so it can be tested without
 * a cordis context.
 *
 * @module dsh-workspace-vfs/lib/session-access
 */

const DENIED = 'session target is outside the caller workspace'

/**
 * Compare two host paths the way the platform does.
 * @param {string} left one path.
 * @param {string} right the other.
 * @returns {boolean} true when they name the same directory.
 */
export function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const norm = value => value.replaceAll('\\', '/').toLowerCase().replace(/\/+$/, '')
  return norm(left) === norm(right)
}

function sessionOf(exec) {
  if (exec === undefined || exec === null) return undefined
  const agent = exec.agent
  if (agent === undefined || agent === null) return undefined
  const session = agent.session
  if (session === undefined || session === null) return undefined
  return session.header
}

/**
 * The host path a session lives at.
 * @param {any} exec tool execution context.
 * @returns {string | undefined} the cwd, when the session has one.
 */
export function callerCwdOf(exec) {
  const header = sessionOf(exec)
  return header !== undefined && typeof header.cwd === 'string' && header.cwd !== '' ? header.cwd : undefined
}

/**
 * The caller session id.
 * @param {any} exec tool execution context.
 * @returns {string | undefined} the id.
 */
export function callerSessionIdOf(exec) {
  const header = sessionOf(exec)
  return header !== undefined && typeof header.id === 'string' ? header.id : undefined
}

/**
 * Describe the caller: its session id, host cwd and owning workspace.
 * @param {any} svc the workspace-vfs service.
 * @param {any} exec tool execution context.
 * @returns {Promise<{sessionId?: string, cwd?: string, owner?: any}>} the caller.
 */
export async function describeCaller(svc, exec) {
  const cwd = callerCwdOf(exec)
  const sessionId = callerSessionIdOf(exec)
  const owner = cwd === undefined ? undefined : await svc.workspaceForPath(cwd)
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(owner === undefined ? {} : { owner }),
  }
}

/**
 * Whether the caller may read one target session.
 *
 * `target.cwd` is the target session's stored cwd; the target workspace is
 * derived from it, so a session created anywhere inside a workspace anchor
 * resolves to that workspace.
 *
 * @param {any} svc the workspace-vfs service.
 * @param {any} caller result of {@link describeCaller}.
 * @param {{sessionId?: string, cwd?: string}} target the target session.
 * @returns {Promise<{ok: boolean, cross?: boolean, reason?: string}>} the verdict.
 */
export async function verdictFor(svc, caller, target) {
  const targetId = target !== undefined && target !== null ? target.sessionId : undefined
  if (caller.sessionId !== undefined && caller.sessionId === targetId) return { ok: true }
  const targetCwd = target !== undefined && target !== null ? target.cwd : undefined
  if (typeof targetCwd !== 'string' || targetCwd === '') return { ok: false, reason: DENIED }
  // Outside every workspace there is no matrix, so keep the stock rule: the
  // exact cwd is the whole boundary. This is what a session started in a bare
  // directory (or a subdirectory of no registered anchor) has always had.
  if (caller.owner === undefined) {
    return samePath(caller.cwd, targetCwd) ? { ok: true } : { ok: false, reason: DENIED }
  }
  const owner = await svc.workspaceForPath(targetCwd)
  if (owner === undefined) return { ok: false, reason: DENIED }
  if (owner.wsId === caller.owner.wsId) return { ok: true }
  return svc.canRead(caller.owner.wsId, owner.wsId) ? { ok: true, cross: true } : { ok: false, reason: DENIED }
}

/**
 * The host cwds whose sessions the caller may search.
 *
 * Session search in DSH filters by exact cwd, so this is the caller's own cwd
 * plus the anchor of every workspace the matrix lets it read. Sessions created
 * in a subdirectory of a workspace are not covered — the stock tools have the
 * same limitation, and the event and trace tools (which take an explicit id)
 * do not share it.
 *
 * @param {any} svc the workspace-vfs service.
 * @param {any} caller result of {@link describeCaller}.
 * @returns {string[]} readable cwds, caller first, deduplicated.
 */
export function readableCwdsOf(svc, caller) {
  const out = []
  const seen = new Set()
  const push = path => {
    if (typeof path !== 'string' || path === '') return
    const key = path.replaceAll('\\', '/').toLowerCase().replace(/\/+$/, '')
    if (key === '' || seen.has(key)) return
    seen.add(key)
    out.push(path)
  }
  if (caller.cwd !== undefined) push(caller.cwd)
  if (caller.owner === undefined) return out
  const table = svc.store !== undefined && svc.store.db !== undefined && svc.store.db.workspaces !== undefined
    ? svc.store.db.workspaces
    : {}
  const selfId = caller.owner.wsId
  for (const [id, entry] of Object.entries(table)) {
    if (entry === undefined || entry === null || typeof entry.anchor !== 'string') continue
    if (id !== selfId && !svc.canRead(selfId, id)) continue
    push(entry.anchor)
  }
  return out
}
