/**
 * Decide what to forget when the host workspace registry no longer lists a
 * workspace we still hold.
 *
 * DSH's own workspace list is the authority on which workspaces exist. A
 * workspace deleted there sends us no event, so our table keeps the row and
 * every grant list keeps offering it. Rather than trust an event we never get,
 * the route table reconciles on read: this module turns "our table" plus "the
 * registry's ids" into a plan, and the route applies it. Staying pure keeps the
 * decision testable without a cordis context.
 *
 * Two rules keep the reconcile from ever being destructive by accident:
 *
 *   1. Nothing is planned when the registry looks unusable: no registry, a
 *      non-array answer, an empty list, or a list that shares no id with our
 *      table. A partially loaded or reformatted registry therefore costs a
 *      stale row, never a deleted workspace.
 *   2. Only ids that are absent from the registry are removed, and only grant
 *      references to ids that are absent from BOTH the registry and our table
 *      are stripped, so a grant to a workspace we merely have not adopted yet
 *      survives.
 *
 * @module dsh-workspace-vfs/lib/registry-prune
 */

import { normalizeGrants } from './grants.js'

/** Whether the registry answer is trustworthy enough to delete anything. */
function usableLiveIds(liveIds, knownIds) {
  if (!(liveIds instanceof Set) || liveIds.size === 0) return false
  for (const id of knownIds) if (liveIds.has(id)) return true
  return false
}

/**
 * Work out what a reconcile should remove.
 *
 * @param {Record<string, any>} workspaces our table.
 * @param {Set<string>} liveIds ids the host registry currently lists.
 * @returns {{prune: boolean, removed: string[], grantFixes: Array<{id: string, canRead: string[], readableBy: string[]}>}} the plan.
 */
export function planPrune(workspaces, liveIds) {
  const table = workspaces !== null && typeof workspaces === 'object' ? workspaces : {}
  const knownIds = Object.keys(table)
  if (!usableLiveIds(liveIds, knownIds)) return { prune: false, removed: [], grantFixes: [] }

  const removed = knownIds.filter(id => !liveIds.has(id))
  const surviving = new Set(knownIds.filter(id => liveIds.has(id)))
  // A reference survives when the registry still lists it (it is a workspace we
  // have not adopted yet) or when we still hold it. A reference to a workspace
  // that just got pruned fails both tests and is dropped.
  const keep = id => liveIds.has(id) || surviving.has(id)
  const grantFixes = []
  for (const id of surviving) {
    const entry = table[id]
    if (entry === null || typeof entry !== 'object') continue
    const grants = normalizeGrants(entry.grants, id)
    const canRead = grants.canRead.filter(keep)
    const readableBy = grants.readableBy.filter(keep)
    if (canRead.length === grants.canRead.length && readableBy.length === grants.readableBy.length) continue
    grantFixes.push({ id, canRead, readableBy })
  }
  return { prune: true, removed, grantFixes }
}

/**
 * Apply a plan to one table in place.
 *
 * @param {Record<string, any>} workspaces our table, mutated.
 * @param {{removed: string[], grantFixes: Array<{id: string, canRead: string[], readableBy: string[]}>}} plan from {@link planPrune}.
 * @returns {void}
 */
export function applyPrune(workspaces, plan) {
  for (const id of plan.removed) delete workspaces[id]
  for (const fix of plan.grantFixes) {
    const entry = workspaces[fix.id]
    if (entry === undefined) continue
    entry.grants = { canRead: fix.canRead, readableBy: fix.readableBy }
  }
}
