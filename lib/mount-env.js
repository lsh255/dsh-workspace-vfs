/**
 * Mount credentials: explicit environment entries carried by one mount record.
 *
 * A mount's credentials are injected into child processes only when the command
 * runs inside that mount's virtual subtree (`/mnt/<name>`). They are never part
 * of the host inheritance allowlist, never persisted into an overlay, and the
 * audit records only their **keys** — a value must never reach the audit log.
 *
 * @module dsh-workspace-vfs/mount-env
 */

/** Environment variable names a mount may carry. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Bounds: enough for API keys, small enough to render in a dialog. */
const MAX_ENTRIES = 50
const MAX_VALUE = 4096

/**
 * Validate and normalize one mount's credential map.
 * @param {unknown} raw caller value.
 * @returns {Record<string, string>} a fresh map of valid entries.
 */
export function normalizeMountEnv(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  let count = 0
  for (const [name, value] of Object.entries(raw)) {
    if (count >= MAX_ENTRIES) break
    if (!NAME.test(name)) continue
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed === '' || trimmed.length > MAX_VALUE) continue
    out[name] = trimmed
    count++
  }
  return out
}

/**
 * The sorted key names of one mount's credentials. This is the only shape that
 * may leave the host: values stay inside the execution environment.
 * @param {unknown} raw caller value.
 * @returns {string[]} the key names.
 */
export function mountEnvKeys(raw) {
  return Object.keys(normalizeMountEnv(raw)).sort()
}

/**
 * Parse the dialog's `KEY=VALUE; KEY2=VALUE2` text into a credential map.
 * Lines and semicolons both separate entries; `#` starts a comment.
 * @param {unknown} text the editor text.
 * @returns {{env: Record<string, string>, invalid: string[]}} parsed entries and rejected names.
 */
export function parseMountEnvText(text) {
  const env = {}
  const invalid = []
  if (typeof text !== 'string' || text.trim() === '') return { env, invalid }
  for (const piece of text.split(/[\n;]/)) {
    const line = piece.trim()
    if (line === '' || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) { invalid.push(line.slice(0, 40)); continue }
    const name = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (!NAME.test(name) || value === '' || value.length > MAX_VALUE) { invalid.push(name.slice(0, 40) || line.slice(0, 40)); continue }
    env[name] = value
    if (Object.keys(env).length >= MAX_ENTRIES) break
  }
  return { env, invalid }
}
