/**
 * Session counts per workspace, for the panel's visibility list.
 *
 * A workspace owns the sessions whose cwd lies inside its anchor, and a nested
 * workspace owns them before its parent does. The count is a display fact, so it
 * is computed from one session list without touching the filesystem.
 *
 * @module dsh-workspace-vfs/session-counts
 */

/** How many recent sessions one workspace keeps for the tooltip / jump target. */
const DEFAULT_SAMPLE = 3

/**
 * Normalize one host path for prefix comparison.
 * @param {unknown} path host path.
 * @returns {string} lower-case forward-slash form without a trailing separator.
 */
function normalize(path) {
  return String(path ?? '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Count sessions per workspace and keep the newest few ids for each.
 *
 * Attribution is "longest matching anchor wins", so a session inside a nested
 * workspace is not also counted for its parent. A record without a header or a
 * cwd is skipped: it belongs to no workspace this can prove.
 *
 * @param {readonly any[]} records session records (`{header:{id,cwd,createdAt}}`).
 * @param {readonly {id: string, anchor: string}[]} workspaces the workspace table.
 * @param {{sample?: number}} [options] how many recent sessions to keep.
 * @returns {Map<string, {count: number, recent: {id: string, createdAt: number}[]}>} per wsId.
 */
export function countSessionsByWorkspace(records, workspaces, options = {}) {
  const sample = Number.isSafeInteger(options.sample) && options.sample > 0 ? options.sample : DEFAULT_SAMPLE
  const roots = (Array.isArray(workspaces) ? workspaces : [])
    .filter(row => row !== null && row !== undefined && typeof row.id === 'string' && typeof row.anchor === 'string' && row.anchor !== '')
    .map(row => ({ id: row.id, root: normalize(row.anchor) }))
    .filter(row => row.root !== '')
    // Longest anchor first: the most specific workspace owns the session.
    .sort((left, right) => right.root.length - left.root.length)

  const counts = new Map()
  for (const record of Array.isArray(records) ? records : []) {
    const header = record !== null && record !== undefined ? record.header : undefined
    if (header === null || header === undefined || typeof header.id !== 'string' || header.id === '') continue
    const cwd = typeof header.cwd === 'string' ? normalize(header.cwd) : ''
    if (cwd === '') continue
    const owner = roots.find(row => cwd === row.root || cwd.startsWith(row.root + '/'))
    if (owner === undefined) continue
    const entry = counts.get(owner.id) ?? { count: 0, recent: [] }
    entry.count += 1
    entry.recent.push({ id: header.id, createdAt: Number(header.createdAt ?? 0) })
    counts.set(owner.id, entry)
  }

  for (const entry of counts.values()) {
    entry.recent.sort((left, right) => right.createdAt - left.createdAt)
    entry.recent = entry.recent.slice(0, sample)
  }
  return counts
}
