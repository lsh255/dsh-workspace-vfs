/**
 * The workspace access chain: a base level plus a stack of temporary
 * deviations from it.
 *
 * Two levels, ordered by permissiveness: `read` (0) then `write` (1). A
 * workspace with a virtual world is writable by default; `read` makes every
 * write through `ctx.fs` fail while reads keep working.
 *
 * The chain has three properties that make it safe to hand to an agent:
 *
 *   1. **The base is the ceiling.** No switch may leave the effective level
 *      above the base without an approval, so an agent can never grant itself
 *      more than the workspace already had. Raising the base is a user action.
 *   2. **Deviations stack, and only unwind in order.** A switch away from the
 *      base pushes a frame; a switch back towards the base pops one. Reverting
 *      is therefore LIFO and every frame knows who pushed it and why.
 *   3. **One level per step.** A switch moves exactly one rung, so a future
 *      three-level chain cannot be jumped.
 *
 * Keeping the policy here, pure and separate from the service, is what lets the
 * tests cover it without a cordis context.
 *
 * @module dsh-workspace-vfs/lib/access
 */

/** Access levels, least permissive first. The index is the level. */
export const ACCESS_LEVELS = ['read', 'write']

/**
 * Coerce a stored value into an access level.
 * @param {unknown} value raw value.
 * @returns {'read' | 'write'} the level; anything unrecognized is `write`, the
 *   behaviour every workspace had before this feature existed.
 */
export function normalizeAccess(value) {
  return value === 'read' ? 'read' : 'write'
}

/**
 * Permissiveness rank of one level.
 * @param {string} access access level.
 * @returns {number} the rank.
 */
export function rankOf(access) {
  return ACCESS_LEVELS.indexOf(normalizeAccess(access))
}

/**
 * The level currently in force: the newest temporary frame, else the base.
 * @param {string} base the base level.
 * @param {ReadonlyArray<{to: string}>} frames the temporary frames, oldest first.
 * @returns {'read' | 'write'} the effective level.
 */
export function effectiveAccess(base, frames) {
  const list = Array.isArray(frames) ? frames : []
  const top = list.length === 0 ? undefined : list[list.length - 1]
  return normalizeAccess(top === undefined ? base : top.to)
}

/**
 * Decide what one requested switch does to the chain.
 *
 * @param {string} base the base level.
 * @param {ReadonlyArray<{to: string}>} frames the temporary frames, oldest first.
 * @param {string} to the requested level.
 * @returns {{kind: 'noop' | 'push' | 'pop' | 'refuse', to: 'read' | 'write',
 *            needsApproval?: boolean, reason?: string, effective: 'read' | 'write'}} the plan.
 */
export function planSwitch(base, frames, to) {
  const list = Array.isArray(frames) ? frames : []
  const baseLevel = normalizeAccess(base)
  const target = normalizeAccess(to)
  const effective = effectiveAccess(baseLevel, list)
  if (target === effective) return { kind: 'noop', to: target, effective, reason: 'the workspace is already ' + target + '-only' }
  // Moving back to the base unwinds one link; it never pushes a frame that a
  // later revert would have to walk over.
  if (target === baseLevel) {
    if (list.length === 0) return { kind: 'noop', to: target, effective, reason: 'no temporary switch to unwind' }
    return { kind: 'pop', to: target, effective }
  }
  if (Math.abs(rankOf(target) - rankOf(effective)) !== 1) {
    return { kind: 'refuse', to: target, effective, reason: 'a switch moves exactly one level' }
  }
  // Anything above the base is a grant the workspace did not have.
  const needsApproval = rankOf(target) > rankOf(baseLevel)
  return { kind: 'push', to: target, effective, ...(needsApproval ? { needsApproval: true } : {}) }
}

/**
 * Drop every frame a session pushed, newest first, and report what went.
 * @param {ReadonlyArray<{sessionId?: string}>} frames the temporary frames, oldest first.
 * @param {string} sessionId the session whose turn ended.
 * @returns {{kept: any[], removed: any[]}} the surviving frames and the removed ones.
 */
export function expireSessionFrames(frames, sessionId) {
  const list = Array.isArray(frames) ? frames : []
  if (typeof sessionId !== 'string' || sessionId === '') return { kept: [...list], removed: [] }
  const kept = []
  const removed = []
  for (const frame of list) {
    if (frame !== null && typeof frame === 'object' && frame.sessionId === sessionId) removed.push(frame)
    else kept.push(frame)
  }
  return { kept, removed }
}
