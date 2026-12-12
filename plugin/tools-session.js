/**
 * The five session-query tools, re-registered with workspace grants.
 *
 * The stock tools authorize a target by exact cwd equality, which is why a
 * parent workspace cannot read a child's conversation. These replacements keep
 * the same names and ask the grant matrix instead (see lib/session-access.js).
 * Legacy host workspaces keep the exact-cwd rule, so nothing they could read
 * before changes.
 *
 * The row must live inside the `optional-session-search` group: that group
 * isolates the `sessionQuery` service, so nothing outside it can inject one.
 *
 * @module dsh-workspace-vfs/plugin/tools-session
 */

import { describeCaller, readableCwdsOf, verdictFor } from '../lib/session-access.js'
import { assertObjectParameters } from '../lib/tool-schema.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const MAX_SESSION_HITS = 25
const MAX_EVENT_HITS = 100

async function serviceOf(ctx) {
  const svc = ctx.get('workspaceVfs')
  if (svc === undefined || svc === null) throw new Error('workspace-vfs service is not available')
  await svc.ready
  return svc
}

/**
 * Resolve a target session's stored cwd through the query service.
 * @param {any} ctx host context.
 * @param {string} sessionId target session id.
 * @param {AbortSignal | undefined} signal cancellation.
 * @returns {Promise<{sessionId: string, cwd?: string}>} the target.
 */
async function targetOf(ctx, sessionId, signal) {
  try {
    const records = await ctx.sessionQuery.filterSessions([{ kind: 'id', values: [sessionId] }], signal)
    const record = records.length === 1 ? records[0] : undefined
    const cwd = record !== undefined && record.header !== undefined ? record.header.cwd : undefined
    return { sessionId, ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}) }
  } catch {
    return { sessionId }
  }
}

/**
 * Authorize one target session, auditing cross-workspace reads.
 * @param {any} ctx host context.
 * @param {any} svc the service.
 * @param {any} caller caller record.
 * @param {string} targetId target session id.
 * @param {AbortSignal | undefined} signal cancellation.
 * @returns {Promise<void>} resolves when the read is allowed.
 */
async function authorize(ctx, svc, caller, targetId, signal) {
  const verdict = await verdictFor(svc, caller, await targetOf(ctx, targetId, signal))
  if (!verdict.ok) throw new Error(verdict.reason)
  if (verdict.cross === true) {
    try {
      await svc.audit.log({
        kind: 'session-cross-read',
        from: caller.sessionId ?? null,
        fromWs: caller.owner !== undefined ? caller.owner.wsId : null,
        to: targetId,
      })
    } catch { /* auditing is best effort */ }
  }
}

/**
 * Fill in session titles, best effort.
 * @param {any} ctx host context.
 * @param {string[]} ids session ids.
 * @returns {Promise<Map<string, string>>} id to title.
 */
async function titlesOf(ctx, ids) {
  const titles = new Map()
  if (ids.length === 0) return titles
  let snapshots
  try { snapshots = await ctx.sessionQuery.readTitleSnapshots(ids) } catch { return titles }
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const title = snapshot.status === 'fulfilled' ? snapshot.value?.title?.title : undefined
    titles.set(snapshot.sessionId, typeof title === 'string' && title !== '' ? title : 'untitled')
  }
  return titles
}

function formatHit(hit, index, titles) {
  const id = hit.header.id
  const parent = hit.header.parentSession === undefined ? 'root' : hit.header.parentSession
  const availability = [hit.live ? 'live' : '', hit.persisted ? 'persisted' : ''].filter(value => value !== '').join(', ') || 'unavailable'
  const match = hit.bestMatch
  return [
    String(index + 1) + '. Session ' + id + ' — ' + (titles.get(id) ?? 'untitled'),
    '   Workspace: ' + (hit.header.cwd ?? 'unknown'),
    '   Created: ' + createdAtText(hit.header.createdAt),
    '   Parent: ' + parent,
    '   Availability: ' + availability,
    '   Best match: seq ' + String(match.seq) + ' | ' + String(match.type) + ' | ' + String(match.surface),
    '   Snippet: ' + String(match.snippet ?? '').replace(/\s+/g, ' ').slice(0, 300),
  ].join('\n')
}

/**
 * Render a session header's creation time.
 * @param {unknown} createdAt epoch milliseconds (the host shape), or an ISO string in tests.
 * @returns {string} ISO-8601 text, or 'unknown'.
 */
function createdAtText(createdAt) {
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) return new Date(createdAt).toISOString()
  if (typeof createdAt === 'string' && createdAt !== '') return createdAt
  return 'unknown'
}

/** Cap on title-only hits one search reports. */
const MAX_TITLE_HITS = 10
/** Cap on the readable sessions whose titles one search folds (one batch read). */
const MAX_TITLE_CANDIDATES = 300

/**
 * Compare a host path the way the read matrix does: case-insensitive, slash-normalized.
 * @param {string} path host path.
 * @returns {string} comparison key.
 */
function pathKey(path) {
  return String(path).replaceAll('\\', '/').toLowerCase()
}

/**
 * The readable workspace roots one search may cover, optionally narrowed to the
 * single workspace that owns `requestedPath`.
 *
 * Two workspaces can hold different sessions with the same title (an imported
 * conversation re-imported elsewhere, a copied title). A path is the only
 * unambiguous workspace address (`SessionHeader.cwd` is an anchor), so the
 * caller can name one and get exactly its sessions; an unknown or unreadable
 * workspace is refused instead of silently searched broadly.
 *
 * @param {any} svc the workspace service.
 * @param {any} caller caller record.
 * @param {unknown} requestedPath optional host path typed by the caller.
 * @returns {Promise<string[]>} readable workspace roots.
 * @throws {Error} when `requestedPath` names no workspace, or one this caller may not read.
 */
async function cwdsFor(svc, caller, requestedPath) {
  const cwds = readableCwdsOf(svc, caller)
  const path = typeof requestedPath === 'string' ? requestedPath.trim() : ''
  if (path === '') return cwds
  const owner = await svc.workspaceForPath(path)
  if (owner === undefined || owner === null) throw new Error('no workspace contains "' + path + '"')
  const narrowed = cwds.filter(cwd => pathKey(cwd) === pathKey(owner.anchor))
  if (narrowed.length === 0) throw new Error('workspace "' + String(owner.anchor) + '" is not readable from this session')
  return narrowed
}

/**
 * Sessions whose folded title contains the literal query.
 *
 * `searchSessions()` searches the message-content index and says nothing about
 * the log-backed title. That leaves a real gap for the workflow this plugin
 * documents: quote a sidebar title in another conversation and ask about it —
 * when the title was renamed, or the model-generated title is not a verbatim
 * substring of a message, content search alone finds nothing.
 *
 * The title lives in the session log, so this lists the readable corpus, keeps
 * the caller's own session out, and folds titles for one bounded batch. Missing
 * or failing title support degrades to no title hits instead of failing search.
 *
 * @param {any} ctx host context.
 * @param {string[]} cwds readable workspace roots (the same set content search uses).
 * @param {string} needle literal query typed by the caller.
 * @param {Set<string>} seenIds ids already reported by the content search.
 * @param {string | undefined} callerId the caller's own session id.
 * @param {AbortSignal | undefined} signal cancellation.
 * @returns {Promise<{id: string, title: string, live: boolean, persisted: boolean}[]>} title hits, in corpus order.
 */
async function titleHitsOf(ctx, cwds, needle, seenIds, callerId, signal) {
  const query = String(needle ?? '').trim().toLowerCase()
  if (query === '' || cwds.length === 0) return []
  const service = ctx.sessionQuery
  if (service === undefined || service === null) return []
  if (typeof service.listSessions !== 'function' || typeof service.readTitleSnapshots !== 'function') return []
  let records
  try {
    records = await service.listSessions(signal)
  } catch {
    return []
  }
  const readable = new Set(cwds.map(pathKey))
  const candidates = (Array.isArray(records) ? records : [])
    .filter(record => {
      const header = record === undefined || record === null ? undefined : record.header
      if (header === undefined || typeof header.id !== 'string') return false
      if (header.id === callerId || seenIds.has(header.id)) return false
      return typeof header.cwd === 'string' && header.cwd !== '' && readable.has(pathKey(header.cwd))
    })
    .slice(0, MAX_TITLE_CANDIDATES)
  if (candidates.length === 0) return []
  let snapshots
  try {
    snapshots = await service.readTitleSnapshots(candidates.map(record => record.header.id), signal)
  } catch {
    return []
  }
  const byId = new Map(candidates.map(record => [record.header.id, record]))
  const hits = []
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    if (snapshot === undefined || snapshot === null || snapshot.status !== 'fulfilled') continue
    const title = snapshot.value?.title?.title
    if (typeof title !== 'string' || title === '' || !title.toLowerCase().includes(query)) continue
    const record = byId.get(snapshot.sessionId)
    if (record === undefined) continue
    hits.push({
      id: record.header.id,
      title,
      live: record.live === true,
      persisted: record.persisted === true,
      cwd: record.header.cwd,
      createdAt: record.header.createdAt,
    })
    if (hits.length >= MAX_TITLE_HITS) break
  }
  return hits
}

/**
 * Render one title-only hit.
 * @param {{id: string, title: string, live: boolean, persisted: boolean}} hit title hit.
 * @param {number} index zero-based position in the whole result.
 * @returns {string} the formatted entry.
 */
function formatTitleHit(hit, index) {
  const availability = [hit.live ? 'live' : '', hit.persisted ? 'persisted' : ''].filter(value => value !== '').join(', ') || 'unavailable'
  return [
    String(index + 1) + '. Session ' + hit.id + ' — ' + hit.title,
    '   Workspace: ' + (hit.cwd ?? 'unknown'),
    '   Created: ' + createdAtText(hit.createdAt),
    '   Title match (no message hit); availability: ' + availability,
    '   Read it with session_event_search({ "sessionId": "' + hit.id + '", "query": "…" }).',
  ].join('\n')
}

export const name = 'workspace-vfs-tools-session'
export const inject = ['tools', 'sessionQuery']

/**
 * Register the five session tools.
 * @param {any} ctx host context.
 * @returns {void}
 */
export function apply(ctx) {
  const register = (definition) => {
    assertObjectParameters(definition.name, definition.parameters)
    ctx.tools.register(definition)
  }

  register({
    name: 'session_search',
    description: 'Search prior sessions the caller workspace may read, by message text and by session title. Every hit names its workspace; pass path to search one workspace only.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal full-text query over prior session history.' },
        path: { type: 'string', description: 'Only search sessions in the workspace that owns this host path.' },
        session_ids: { type: 'array', items: { type: 'string' }, description: 'Optional session ids to include.' },
        created_at_from: { type: 'string', description: 'Inclusive ISO 8601 lower bound on session creation.' },
        created_at_to: { type: 'string', description: 'Inclusive ISO 8601 upper bound on session creation.' },
        availability: { type: 'array', items: { type: 'string', enum: ['live', 'persisted'] }, description: 'Require a source availability.' },
      },
      required: ['query'],
    },
    output: TEXT_OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      const svc = await serviceOf(ctx)
      const caller = await describeCaller(svc, exec)
      const cwds = await cwdsFor(svc, caller, args.path)
      if (cwds.length === 0) return 'No prior session matches found.'
      const sessionFilters = [{ kind: 'cwd', values: cwds }]
      if (Array.isArray(args.session_ids) && args.session_ids.length > 0) {
        sessionFilters.push({ kind: 'id', values: args.session_ids.map(String) })
      }
      if (Array.isArray(args.availability) && args.availability.length > 0) {
        sessionFilters.push({ kind: 'availability', values: args.availability })
      }
      const created = {}
      if (typeof args.created_at_from === 'string') created.from = Date.parse(args.created_at_from)
      if (typeof args.created_at_to === 'string') created.to = Date.parse(args.created_at_to)
      if (created.from !== undefined || created.to !== undefined) sessionFilters.push({ kind: 'created-at', ...created })
      const page = await ctx.sessionQuery.searchSessions({
        query: String(args.query ?? ''),
        sessionFilters,
        eventFilters: [],
        limit: MAX_SESSION_HITS + 1,
      }, { signal: exec.signal })
      const items = (Array.isArray(page.items) ? page.items : [])
        .filter(hit => hit.header.id !== caller.sessionId)
        .slice(0, MAX_SESSION_HITS)
      const titleHits = await titleHitsOf(ctx, cwds, String(args.query ?? ''), new Set(items.map(hit => hit.header.id)), caller.sessionId, exec.signal)
      if (items.length === 0 && titleHits.length === 0) return 'No prior session matches found.'
      const titles = await titlesOf(ctx, items.map(hit => hit.header.id))
      const lines = ['Session search results (' + String(items.length + titleHits.length) + '):']
        .concat(items.map((hit, index) => formatHit(hit, index, titles)))
      for (let index = 0; index < titleHits.length; index++) lines.push(formatTitleHit(titleHits[index], items.length + index))
      return lines.join('\n')
    },
  })

  register({
    name: 'session_event_search',
    description: 'Search events inside one session the caller workspace may read.',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id. Omit for the current session.' },
        query: { type: 'string', description: 'Literal full-text query over the target session.' },
        seq_from: { type: 'integer', description: 'Inclusive event sequence lower bound.' },
        seq_to: { type: 'integer', description: 'Inclusive event sequence upper bound.' },
        event_types: { type: 'array', items: { type: 'string' }, description: 'Event types to include.' },
        surfaces: { type: 'array', items: { type: 'string', enum: ['current', 'shadowed', 'log-only'] }, description: 'Event surfaces to include.' },
      },
      required: ['query'],
    },
    output: TEXT_OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      const svc = await serviceOf(ctx)
      const caller = await describeCaller(svc, exec)
      const targetId = typeof args.session_id === 'string' && args.session_id !== '' ? args.session_id : caller.sessionId
      if (typeof targetId !== 'string') throw new Error('the caller session has no id')
      await authorize(ctx, svc, caller, targetId, exec.signal)
      const filters = []
      if (typeof args.seq_from === 'number' || typeof args.seq_to === 'number') {
        filters.push({
          kind: 'seq',
          ...(typeof args.seq_from === 'number' ? { from: args.seq_from } : {}),
          ...(typeof args.seq_to === 'number' ? { to: args.seq_to } : {}),
        })
      }
      if (Array.isArray(args.event_types) && args.event_types.length > 0) filters.push({ kind: 'type', values: args.event_types })
      if (Array.isArray(args.surfaces) && args.surfaces.length > 0) filters.push({ kind: 'surface', values: args.surfaces })
      const page = await ctx.sessionQuery.searchEvents({
        sessionId: targetId,
        query: String(args.query ?? ''),
        filters,
        limit: MAX_EVENT_HITS,
      }, { signal: exec.signal })
      const items = Array.isArray(page.items) ? page.items : []
      const title = (await titlesOf(ctx, [targetId])).get(targetId) ?? 'untitled'
      const lines = ['Session ' + targetId + ' — ' + title, '']
      if (items.length === 0) { lines.push('No prior event matches found.'); return lines.join('\n') }
      lines.push('Event search results (' + String(items.length) + '):')
      for (const [index, hit] of items.entries()) {
        lines.push(String(index + 1) + '. seq ' + String(hit.seq) + ' | ' + String(hit.type) + ' | ' + String(hit.surface))
        lines.push('   Snippet: ' + String(hit.snippet ?? '').replace(/\s+/g, ' ').slice(0, 300))
      }
      return lines.join('\n')
    },
  })

  register({
    name: 'session_trace',
    description: 'Read the lineage of one session the caller workspace may read.',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id. Omit for the current session.' },
      },
    },
    output: TEXT_OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      const svc = await serviceOf(ctx)
      const caller = await describeCaller(svc, exec)
      const targetId = typeof args.session_id === 'string' && args.session_id !== '' ? args.session_id : caller.sessionId
      if (typeof targetId !== 'string') throw new Error('the caller session has no id')
      await authorize(ctx, svc, caller, targetId, exec.signal)
      const trace = await ctx.sessionQuery.traceSession(targetId, exec.signal)
      // trace.target is a SessionRecord ({header, live, persisted}); only the
      // descendant nodes carry a nested `session` record.
      const ids = [trace.target.header.id]
      const pending = [...(trace.descendants ?? [])]
      while (pending.length > 0) {
        const node = pending.shift()
        ids.push(node.session.header.id)
        for (const child of node.descendants ?? []) pending.push(child)
      }
      for (const record of trace.ancestors ?? []) ids.push(record.header.id)
      const titles = await titlesOf(ctx, ids)
      const lines = [
        'Session ' + trace.target.header.id + ' — ' + (titles.get(trace.target.header.id) ?? 'untitled'),
        'Availability: ' + ([trace.target.live ? 'live' : '', trace.target.persisted ? 'persisted' : ''].filter(v => v !== '').join(', ') || 'unavailable'),
        '',
        'Ancestors (nearest first):',
      ]
      const ancestors = trace.ancestors ?? []
      if (ancestors.length === 0 && trace.complete === true) lines.push('- none (target is a root session)')
      for (const record of ancestors) lines.push('- ' + record.header.id + ' — ' + (titles.get(record.header.id) ?? 'untitled'))
      if (trace.complete === false) lines.push('- [outside workspace boundary: ' + String(trace.unresolvedParentId) + ']')
      lines.push('', 'Descendants:')
      if ((trace.descendants ?? []).length === 0) lines.push('- none')
      const walk = (nodes, depth) => {
        for (const node of nodes) {
          lines.push('  '.repeat(depth) + '- ' + node.session.header.id + ' — ' + (titles.get(node.session.header.id) ?? 'untitled'))
          walk(node.descendants ?? [], depth + 1)
        }
      }
      walk(trace.descendants ?? [], 0)
      return lines.join('\n')
    },
  })

  register({
    name: 'session_event_trace',
    description: 'Read replacements and relationships of one event in a session the caller workspace may read.',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id. Omit for the current session.' },
        seq: { type: 'integer', description: 'Target event sequence number.' },
      },
      required: ['seq'],
    },
    output: TEXT_OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      const svc = await serviceOf(ctx)
      const caller = await describeCaller(svc, exec)
      const targetId = typeof args.session_id === 'string' && args.session_id !== '' ? args.session_id : caller.sessionId
      if (typeof targetId !== 'string') throw new Error('the caller session has no id')
      await authorize(ctx, svc, caller, targetId, exec.signal)
      const trace = await ctx.sessionQuery.traceEvent({ sessionId: targetId, seq: Number(args.seq) }, exec.signal)
      return JSON.stringify({
        sessionId: targetId,
        seq: Number(args.seq),
        replacedBy: trace.replacedBy ?? null,
        replacementChain: trace.replacementChain ?? [],
        replacedEventSeqs: trace.replacedEventSeqs ?? [],
        sourceEventSeqs: trace.sourceEventSeqs ?? [],
        derivedEventSeqs: trace.derivedEventSeqs ?? [],
      }, null, 2)
    },
  })

  register({
    name: 'session_event_read',
    description: 'Read one full event and optional neighbors from a session the caller workspace may read.',
    parameters: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Target session id. Omit for the current session.' },
        seq: { type: 'integer', description: 'Target event sequence number.' },
        before: { type: 'integer', description: 'Number of preceding raw events to include.' },
        after: { type: 'integer', description: 'Number of following raw events to include.' },
      },
      required: ['seq'],
    },
    output: TEXT_OUTPUT,
    timeoutMs: 30000,
    async execute(args, exec) {
      const svc = await serviceOf(ctx)
      const caller = await describeCaller(svc, exec)
      const targetId = typeof args.session_id === 'string' && args.session_id !== '' ? args.session_id : caller.sessionId
      if (typeof targetId !== 'string') throw new Error('the caller session has no id')
      await authorize(ctx, svc, caller, targetId, exec.signal)
      const window = await ctx.sessionQuery.readEvent({
        sessionId: targetId,
        seq: Number(args.seq),
        ...(typeof args.before === 'number' ? { before: args.before } : {}),
        ...(typeof args.after === 'number' ? { after: args.after } : {}),
      }, exec.signal)
      return JSON.stringify(window, null, 2)
    },
  })
}
