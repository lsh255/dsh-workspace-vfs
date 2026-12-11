/**
 * Virtual path algebra.
 *
 * The virtual world always speaks POSIX: one root '/', forward slashes. Host
 * paths (Windows drive letters, backslashes) enter through toVirtual and leave
 * through toHost, so the rest of the engine never branches on platform.
 *
 * @module dsh-workspace-vfs/paths
 */

/** Separator used by the virtual world. */
export const SEP = '/'

/**
 * Normalize a virtual path: absolute, no '.' or '..', no duplicate slashes.
 *
 * '..' is resolved lexically and clamped at the root, so no input can escape
 * the world, however many segments it carries.
 *
 * @param {string} input path in any shape.
 * @returns {string} normalized absolute virtual path ('/' for the root).
 */
export function normalizeVPath(input) {
  if (typeof input !== 'string' || input.length === 0) return '/'
  let s = input.replaceAll('\\', '/')
  if (!s.startsWith('/')) s = '/' + s
  const out = []
  for (const part of s.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') { out.pop(); continue }
    out.push(part)
  }
  return '/' + out.join('/')
}

/**
 * Join virtual path fragments and normalize the result.
 * @param {...string} parts fragments, absolute or relative.
 * @returns {string} normalized path.
 */
export function joinVPath(...parts) {
  return normalizeVPath(parts.filter(p => typeof p === 'string' && p !== '').join('/'))
}

/**
 * Parent of a virtual path.
 * @param {string} p normalized path.
 * @returns {string} parent path, '/' above the root.
 */
export function dirnameVPath(p) {
  const n = normalizeVPath(p)
  if (n === '/') return '/'
  const i = n.lastIndexOf('/')
  return i <= 0 ? '/' : n.slice(0, i)
}

/**
 * Final segment of a virtual path.
 * @param {string} p normalized path.
 * @returns {string} the last segment, '' for the root.
 */
export function basenameVPath(p) {
  const n = normalizeVPath(p)
  return n === '/' ? '' : n.slice(n.lastIndexOf('/') + 1)
}

/**
 * Segments of a virtual path.
 * @param {string} p normalized path.
 * @returns {string[]} segments, empty for the root.
 */
export function segmentsVPath(p) {
  const n = normalizeVPath(p)
  return n === '/' ? [] : n.slice(1).split('/')
}

/**
 * Whether a path is its ancestor or sits below it. Both must be normalized.
 * @param {string} child candidate descendant.
 * @param {string} parent candidate ancestor.
 * @returns {boolean} true when the containment holds.
 */
export function isInsideVPath(child, parent) {
  const c = normalizeVPath(child)
  const p = normalizeVPath(parent)
  if (p === '/') return true
  return c === p || c.startsWith(p + '/')
}

/**
 * Whether a string looks like an absolute host path rather than a virtual one.
 * @param {string} p candidate.
 * @returns {boolean} true for drive letters and UNC paths.
 */
export function isHostAbsolute(p) {
  return typeof p === 'string' && (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\'))
}

/**
 * Canonicalize a host path for comparison: forward slashes, no trailing one.
 * @param {string} p host path.
 * @returns {string} canonical spelling.
 */
export function canonicalHostPath(p) {
  if (typeof p !== 'string') return ''
  let s = p.replaceAll('\\', '/')
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

/**
 * Map a host path into the virtual world of one anchor.
 *
 * Case-insensitive on purpose: Windows paths differ in case across the
 * registry, the session header and the filesystem itself.
 *
 * @param {string} hostPath absolute host path.
 * @param {string} anchor the workspace anchor directory.
 * @returns {string | undefined} the virtual path, or undefined when outside.
 */
export function toVirtual(hostPath, anchor) {
  if (typeof hostPath !== 'string' || typeof anchor !== 'string' || anchor === '') return undefined
  const h = canonicalHostPath(hostPath)
  const a = canonicalHostPath(anchor)
  if (h.toLowerCase() === a.toLowerCase()) return '/'
  if (!h.toLowerCase().startsWith(a.toLowerCase() + '/')) return undefined
  return normalizeVPath(h.slice(a.length))
}

/**
 * Map a virtual path back to a host path under one anchor.
 * @param {string} virtualPath normalized virtual path.
 * @param {string} anchor the workspace anchor directory.
 * @returns {string} host path.
 */
export function toHost(virtualPath, anchor) {
  const v = normalizeVPath(virtualPath)
  const base = canonicalHostPath(anchor)
  return v === '/' ? base : base + v
}

/**
 * Rebase a virtual path from one root onto another (used for peer views).
 * @param {string} p path inside the source world.
 * @param {string} fromRoot source root prefix.
 * @param {string} toRoot destination root prefix.
 * @returns {string} rebased path.
 */
export function rebaseVPath(p, fromRoot, toRoot) {
  const n = normalizeVPath(p)
  const f = normalizeVPath(fromRoot)
  const rest = isInsideVPath(n, f) ? n.slice(f === '/' ? 1 : f.length) : n.slice(1)
  return joinVPath(toRoot, rest)
}
