/**
 * Read grants: one explicit matrix, two spellings.
 *
 * Each workspace may declare what it can read (canRead) and who may read it
 * (readableBy). Both are stored so the UI can edit either side, but they are
 * normalized into one directed edge set before any decision, so the two views
 * can never disagree.
 *
 * The matrix is explicit and non-transitive: A reading B and B reading C does
 * not let A read C. Self access is always allowed and is not stored.
 *
 * @module dsh-workspace-vfs/grants
 */

function list(value) {
  return Array.isArray(value) ? value.filter(v => typeof v === 'string' && v !== '') : []
}

function uniq(values) {
  return [...new Set(values)]
}

/**
 * Normalize one workspace's grants, dropping self edges and duplicates.
 * @param {{canRead?: string[], readableBy?: string[]} | undefined} raw stored value.
 * @param {string} selfId the workspace those grants belong to.
 * @returns {{canRead: string[], readableBy: string[]}} normalized grants.
 */
export function normalizeGrants(raw, selfId) {
  const canRead = uniq(list(raw && raw.canRead)).filter(id => id !== selfId)
  const readableBy = uniq(list(raw && raw.readableBy)).filter(id => id !== selfId)
  return { canRead, readableBy }
}

/**
 * Every directed read edge the database implies.
 *
 * @param {Record<string, any>} workspaces the workspace table.
 * @returns {Map<string, Set<string>>} actor id to the ids it may read.
 */
export function edgeMap(workspaces) {
  const edges = new Map()
  const add = (from, to) => {
    if (typeof from !== 'string' || typeof to !== 'string' || from === to) return
    let set = edges.get(from)
    if (set === undefined) { set = new Set(); edges.set(from, set) }
    set.add(to)
  }
  for (const [id, ws] of Object.entries(workspaces || {})) {
    const g = normalizeGrants(ws && ws.grants, id)
    for (const target of g.canRead) add(id, target)
    for (const reader of g.readableBy) add(reader, id)
  }
  for (const [from, targets] of edges) {
    for (const to of [...targets]) if (!Object.hasOwn(workspaces, to)) targets.delete(to)
    edges.set(from, targets)
  }
  return edges
}

/**
 * Whether one workspace may read another's world.
 *
 * @param {Record<string, any>} workspaces the workspace table.
 * @param {string} actorId the reader.
 * @param {string} targetId the workspace being read.
 * @returns {boolean} true when the read is granted (self always is).
 */
export function canRead(workspaces, actorId, targetId) {
  if (typeof actorId !== 'string' || typeof targetId !== 'string') return false
  if (actorId === targetId) return true
  const edges = edgeMap(workspaces)
  // Fail closed: an unknown actor or target was never granted.
  if (!Object.hasOwn(workspaces || {}, actorId)) return false
  if (!Object.hasOwn(workspaces || {}, targetId)) return false
  const set = edges.get(actorId)
  return set !== undefined && set.has(targetId)
}

/**
 * The workspace ids one actor may read, excluding itself.
 * @param {Record<string, any>} workspaces the workspace table.
 * @param {string} actorId the reader.
 * @returns {string[]} readable ids.
 */
export function peersOf(workspaces, actorId) {
  const set = edgeMap(workspaces).get(actorId)
  return set === undefined ? [] : [...set]
}

/**
 * Grant actorId read access to targetId, written on the target's readableBy
 * side so the child owns the declaration.
 * @param {Record<string, any>} workspaces the workspace table.
 * @param {string} actorId the reader.
 * @param {string} targetId the workspace being read.
 * @returns {boolean} true when the table changed.
 */
export function grantRead(workspaces, actorId, targetId) {
  if (actorId === targetId) return false
  const target = workspaces[targetId]
  if (target === undefined) return false
  const g = normalizeGrants(target.grants, targetId)
  if (g.readableBy.includes(actorId)) return false
  target.grants = { ...g, readableBy: uniq([...g.readableBy, actorId]) }
  return true
}

/**
 * Revoke actorId's read access to targetId.
 * @param {Record<string, any>} workspaces the workspace table.
 * @param {string} actorId the reader.
 * @param {string} targetId the workspace being read.
 * @returns {boolean} true when the table changed.
 */
export function revokeRead(workspaces, actorId, targetId) {
  const target = workspaces[targetId]
  if (target === undefined) return false
  const g = normalizeGrants(target.grants, targetId)
  if (!g.readableBy.includes(actorId)) return false
  target.grants = { ...g, readableBy: g.readableBy.filter(id => id !== actorId) }
  return true
}

/**
 * The default every new child workspace starts from: its parent may read it,
 * and it may read nothing but itself.
 * @param {Record<string, any>} workspaces the workspace table.
 * @param {string} childId the new workspace.
 * @param {string} parentId the workspace whose row created it.
 * @returns {void}
 */
export function applyParentDefault(workspaces, childId, parentId) {
  const child = workspaces[childId]
  if (child === undefined) return
  child.grants = normalizeGrants(child.grants, childId)
  if (typeof parentId === 'string' && parentId !== '' && parentId !== childId) grantRead(workspaces, parentId, childId)
}
