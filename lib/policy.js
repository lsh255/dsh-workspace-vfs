/**
 * Workspace policy: the restrictive half of permission isolation.
 *
 * A workspace policy only ever *narrows* what the DSH permission preset already
 * allows. It can:
 *
 * - deny command lines that match a prefix/wildcard rule (`git push*`, `rm*`);
 * - restrict the command surface to an allow-list (empty = every command the
 *   allow-list would otherwise permit);
 * - hide virtual paths (a hidden path reads as "does not exist", which is the
 *   same contract as an ungranted workspace).
 *
 * Inheritance is defensive by construction: a child's effective policy is the
 * union of every ancestor's deny/hide rules and the intersection of their
 * allow-lists. A child therefore cannot remove a parent's restriction, and no
 * stored policy can widen the ceiling.
 *
 * @module dsh-workspace-vfs/policy
 */

/** Cap on rules per list; a policy is a guardrail, not a script. */
const MAX_RULES = 200
/** Cap on one rule's length. */
const MAX_RULE_LENGTH = 200

/**
 * The empty policy: nothing denied, nothing allowed-only, nothing hidden.
 * @returns {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} the policy.
 */
export function emptyPolicy() {
  return { denyCommands: [], allowCommands: [], hidePaths: [] }
}

/**
 * Normalize one rule list: strings only, trimmed, de-duplicated
 * case-insensitively, bounded in count and length.
 * @param {unknown} raw caller value.
 * @returns {string[]} the clean list.
 */
function cleanList(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const rule = item.trim()
    if (rule === '' || rule.length > MAX_RULE_LENGTH) continue
    const key = rule.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(rule)
    if (out.length >= MAX_RULES) break
  }
  return out
}

/**
 * Validate and normalize a policy document.
 * @param {unknown} raw caller value.
 * @returns {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} a fresh policy.
 */
export function normalizePolicy(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    denyCommands: cleanList(source.denyCommands),
    allowCommands: cleanList(source.allowCommands),
    hidePaths: cleanList(source.hidePaths),
  }
}

/**
 * Whether a policy carries no rule at all.
 * @param {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} policy the policy.
 * @returns {boolean} true when every list is empty.
 */
export function isPolicyEmpty(policy) {
  return policy.denyCommands.length === 0 && policy.allowCommands.length === 0 && policy.hidePaths.length === 0
}

/**
 * Compile one prefix/wildcard rule. `*` matches any run of characters; every
 * other character is literal. Matching is case-insensitive (Windows first).
 * @param {string} rule the rule as typed.
 * @returns {RegExp} an anchored matcher.
 */
export function ruleToRegExp(rule) {
  let out = '^'
  for (const ch of rule) {
    if (ch === '*') out += '.*'
    else out += '[.+?^${}()|[\\]\\\\]'.includes(ch) ? '\\' + ch : ch
  }
  return new RegExp(out, 'i')
}

/**
 * One command line in the shape rules are matched against: trimmed, with
 * whitespace runs collapsed so `git   push` matches `git push*`.
 * @param {unknown} line raw command line.
 * @returns {string} the normalized line.
 */
export function normalizeCommandLine(line) {
  return String(line ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Judge one command line against a policy.
 * @param {{denyCommands: string[], allowCommands: string[]}} policy the policy.
 * @param {unknown} line command line as typed.
 * @returns {{denied: boolean, reason: 'deny' | 'not-allowed' | null, rule: string | null}} the verdict.
 */
export function commandVerdict(policy, line) {
  const text = normalizeCommandLine(line)
  if (text === '') return { denied: false, reason: null, rule: null }
  for (const rule of policy.denyCommands) {
    if (ruleToRegExp(rule).test(text)) return { denied: true, reason: 'deny', rule }
  }
  if (policy.allowCommands.length > 0) {
    for (const rule of policy.allowCommands) {
      if (ruleToRegExp(rule).test(text)) return { denied: false, reason: null, rule: null }
    }
    return { denied: true, reason: 'not-allowed', rule: null }
  }
  return { denied: false, reason: null, rule: null }
}

/**
 * Compile one hidden-path glob. `**` spans directories, `*` stays inside one
 * path segment, `?` matches one non-separator character. A pattern without a
 * `/` matches the basename at any depth (the same rule the glob tool uses).
 * @param {string} pattern the pattern as typed.
 * @returns {{re: RegExp, baseOnly: boolean} | null} the matcher, or null for an empty pattern.
 */
export function globToRegExp(pattern) {
  const source = String(pattern ?? '').replaceAll('\\', '/').trim()
  if (source === '') return null
  const baseOnly = !source.includes('/')
  let out = '^'
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (ch === '*') {
      if (source[i + 1] === '*') {
        out += '.*'
        i++
        if (source[i + 1] === '/') i++
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else {
      out += '[.+?^${}()|[\\]\\\\]'.includes(ch) ? '\\' + ch : ch
    }
  }
  return { re: new RegExp(out + '$', 'i'), baseOnly }
}

/**
 * Whether a virtual path is hidden by a policy. A hidden directory hides
 * everything below it: the check walks each ancestor, so addressing a child
 * directly cannot bypass a rule that names its parent.
 * @param {{hidePaths: string[]}} policy the policy.
 * @param {unknown} vpath virtual path.
 * @returns {boolean} true when the path reads as absent.
 */
export function isHidden(policy, vpath) {
  return hiddenRule(policy, vpath) !== null
}

/**
 * The first rule that hides a path, if any. Ancestor rules apply to their
 * children, so the walk checks every prefix.
 * @param {{hidePaths: string[]}} policy the policy.
 * @param {unknown} vpath virtual path.
 * @returns {string | null} the matching rule, or null.
 */
export function hiddenRule(policy, vpath) {
  if (policy === undefined || policy === null || !Array.isArray(policy.hidePaths) || policy.hidePaths.length === 0) return null
  const raw = String(vpath ?? '')
  const normalized = raw.startsWith('/') ? raw : '/' + raw
  const segments = normalized.split('/').filter(segment => segment !== '')
  let current = ''
  for (const segment of segments) {
    current += '/' + segment
    const rule = matchesHide(policy, current)
    if (rule !== null) return rule
  }
  return matchesHide(policy, normalized)
}

/**
 * Test one exact virtual path against a policy's hide rules.
 * @param {{hidePaths: string[]}} policy the policy.
 * @param {string} path normalized virtual path.
 * @returns {string | null} the matching rule, or null.
 */
function matchesHide(policy, path) {
  for (const rule of policy.hidePaths) {
    const matcher = globToRegExp(rule)
    if (matcher === null) continue
    if (matcher.baseOnly) {
      const base = path.slice(path.lastIndexOf('/') + 1)
      if (matcher.re.test(base)) return rule
    } else if (matcher.re.test(path)) {
      return rule
    }
  }
  return null
}

/**
 * Compare one host anchor for ancestry (slash-normalized, lower-cased, no
 * trailing separator).
 * @param {unknown} anchor host path.
 * @returns {string} the comparison key.
 */
function anchorKey(anchor) {
  return String(anchor ?? '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * The workspace whose anchor encloses `id`'s anchor most tightly.
 * @param {Record<string, any>} table the workspace table.
 * @param {string} id the workspace.
 * @returns {string | undefined} the parent id.
 */
export function parentOf(table, id) {
  const own = table[id]
  if (own === undefined || own === null || typeof own.anchor !== 'string') return undefined
  const key = anchorKey(own.anchor)
  if (key === '') return undefined
  let best
  let bestLength = -1
  for (const [otherId, other] of Object.entries(table)) {
    if (otherId === id || other === null || typeof other !== 'object' || typeof other.anchor !== 'string') continue
    const needle = anchorKey(other.anchor)
    if (needle === '' || needle === key) continue
    if (!key.startsWith(needle + '/')) continue
    if (needle.length > bestLength) { bestLength = needle.length; best = otherId }
  }
  return best
}

/**
 * The ancestor chain of one workspace, root first and including itself.
 * @param {Record<string, any>} table the workspace table.
 * @param {string} id the workspace.
 * @returns {string[]} the chain.
 */
export function policyChain(table, id) {
  const chain = []
  const seen = new Set()
  let current = id
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current)
    chain.unshift(current)
    current = parentOf(table, current)
  }
  return chain
}

/**
 * Fold a child policy onto its parent's effective policy: deny and hide union,
 * allow-list intersection. A child can only add restrictions.
 * @param {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} parent the parent effective policy.
 * @param {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} own the child's own policy.
 * @returns {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} the effective policy.
 */
export function mergeEffective(parent, own) {
  const denyCommands = [...new Set([...parent.denyCommands, ...own.denyCommands])]
  const hidePaths = [...new Set([...parent.hidePaths, ...own.hidePaths])]
  let allowCommands
  if (parent.allowCommands.length === 0) allowCommands = own.allowCommands.slice()
  else if (own.allowCommands.length === 0) allowCommands = parent.allowCommands.slice()
  else allowCommands = parent.allowCommands.filter(rule => own.allowCommands.includes(rule))
  return { denyCommands, allowCommands, hidePaths }
}

/**
 * The effective policy of one workspace, folded over its ancestor chain.
 * @param {Record<string, any>} table the workspace table.
 * @param {string} id the workspace.
 * @returns {{denyCommands: string[], allowCommands: string[], hidePaths: string[]}} the effective policy.
 */
export function effectivePolicy(table, id) {
  let result = emptyPolicy()
  for (const wsId of policyChain(table, id)) {
    const entry = table[wsId]
    result = mergeEffective(result, normalizePolicy(entry === undefined || entry === null ? undefined : entry.policy))
  }
  return result
}

/**
 * Impact of a candidate policy on recent command records.
 * @param {Array<{argv?: string[], line?: string}>} records recorded runs.
 * @param {{denyCommands: string[], allowCommands: string[]}} policy the candidate policy.
 * @returns {{total: number, blocked: Array<{command: string, reason: string, rule: string | null}>, rules: Array<{rule: string, count: number}>}} the impact.
 */
export function commandImpact(records, policy) {
  const blocked = []
  let total = 0
  for (const record of records) {
    if (record === null || typeof record !== 'object') continue
    total++
    const command = Array.isArray(record.argv) ? record.argv.join(' ') : String(record.line ?? '')
    const verdict = commandVerdict(policy, command)
    if (verdict.denied) {
      blocked.push({ command: normalizeCommandLine(command), reason: verdict.reason, rule: verdict.rule })
    }
  }
  const counts = new Map()
  for (const hit of blocked) {
    const key = hit.rule ?? '(allow-list)'
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return {
    total,
    blocked: blocked.slice(0, 50),
    rules: [...counts].map(([rule, count]) => ({ rule, count })),
  }
}
