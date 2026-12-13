/**
 * The host routes the client half talks to: create, mounts, grants, commit,
 * discard, diff and state.
 *
 * @module dsh-workspace-vfs/plugin/routes
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { normalizeGrants } from '../lib/grants.js'
import { joinVPath } from '../lib/paths.js'
import { mountEnvKeys, normalizeMountEnv } from '../lib/mount-env.js'
import { commandImpact, emptyPolicy, isHidden, mergeEffective, normalizePolicy, policyChain } from '../lib/policy.js'
import { applyPrune, planPrune } from '../lib/registry-prune.js'
import { countSessionsByWorkspace } from '../lib/session-counts.js'

const PREFIX = '/dsh-workspace-vfs'
const MARKER = '.dsh-workspace-vfs'
const MAX_BODY_BYTES = 65536

/**
 * The ids the host workspace registry currently lists.
 *
 * Undefined means "do not reconcile": the row may not have activated yet, and
 * guessing from a half-built list would delete live workspaces.
 *
 * @param {any} registry the workspace registry service, or undefined.
 * @returns {Set<string> | undefined} the ids, when the registry answered.
 */
function liveWorkspaceIds(registry) {
  if (registry === undefined || registry === null) return undefined
  try {
    const listed = registry.list()
    if (!Array.isArray(listed)) return undefined
    return new Set(listed.map(row => (row === null || row === undefined ? undefined : row.id)).filter(id => typeof id === 'string'))
  } catch {
    return undefined
  }
}

function requireSegment(name) {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (trimmed === '') throw new Error('workspace name is required')
  if (trimmed === '.' || trimmed === '..') throw new Error('workspace name must not be . or ..')
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\u0000')) throw new Error('workspace name must be a single path segment')
  return trimmed
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  return JSON.parse(text)
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  // Every payload here is a live projection; a cached copy would show a stale
  // diff or a stale badge.
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length, 'cache-control': 'no-store' })
  res.end(payload)
}

function normalizeMounts(raw, previous = []) {
  if (!Array.isArray(raw)) return []
  const before = new Map()
  for (const mount of Array.isArray(previous) ? previous : []) {
    if (mount !== null && typeof mount === 'object' && typeof mount.id === 'string') before.set(mount.id, mount)
  }
  const out = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.hostPath !== 'string' || item.hostPath === '') continue
    const id = typeof item.id === 'string' && item.id !== '' ? item.id : randomUUID()
    const known = before.get(id)
    // An omitted `env` keeps the stored credentials; an explicit object
    // replaces them. Values are write-only: the state route never returns them.
    const env = item.env === undefined
      ? normalizeMountEnv(known === undefined ? undefined : known.env)
      : normalizeMountEnv(item.env)
    out.push({
      id,
      name: typeof item.name === 'string' && item.name !== '' ? item.name : (item.hostPath.split(/[\\/]/).pop() ?? 'mount'),
      hostPath: item.hostPath,
      mode: item.mode === 'overlay' ? 'overlay' : 'read',
      env,
      createdAt: new Date().toISOString(),
    })
  }
  return out
}

/**
 * The last JSONL records of the audit log, bounded.
 * @param {string} file audit log path.
 * @param {number} [limit] maximum records.
 * @returns {Promise<any[]>} parsed records (malformed lines skipped).
 */
async function recentAudit(file, limit = 500) {
  let text
  try { text = await readFile(file, 'utf8') } catch { return [] }
  const lines = text.trim() === '' ? [] : text.trim().split('\n')
  const records = []
  for (const line of lines.slice(-limit)) {
    try { records.push(JSON.parse(line)) } catch { /* partial line at a crash boundary */ }
  }
  return records
}

/**
 * Sample one workspace's virtual paths for the hide-impact preview. Bounded,
 * depth-first, and tolerant of a world that refuses a directory.
 * @param {any} svc the workspace service.
 * @param {string} wsId the workspace.
 * @param {number} [cap] maximum paths.
 * @returns {Promise<string[]>} virtual paths.
 */
async function samplePaths(svc, wsId, cap = 300) {
  const world = await svc.worldFor(wsId)
  const paths = []
  const walk = async (dir) => {
    if (paths.length >= cap) return
    let entries
    try { entries = await world.list(dir) } catch { return }
    for (const entry of entries) {
      const child = joinVPath(dir, entry.name)
      paths.push(child)
      if (entry.type === 'dir') await walk(child)
      if (paths.length >= cap) return
    }
  }
  await walk('/')
  return paths
}

/**
 * Fold the ancestors of one workspace around a candidate policy, without the
 * workspace's current own policy (the candidate replaces it).
 * @param {Record<string, any>} table the workspace table.
 * @param {string} wsId the workspace.
 * @param {any} candidate the candidate own policy.
 * @returns {any} the effective policy the save would produce.
 */
function previewEffective(table, wsId, candidate) {
  let result = emptyPolicy()
  for (const id of policyChain(table, wsId).slice(0, -1)) {
    const entry = table[id]
    result = mergeEffective(result, normalizePolicy(entry === undefined ? undefined : entry.policy))
  }
  return mergeEffective(result, candidate)
}

/**
 * Build the tree of registered workspaces from directory ancestry.
 * @param {Array<{id: string, anchor: string}>} entries workspace records.
 * @returns {Array<{id: string, parentId: string | null, depth: number}>} tree rows.
 */
export function buildTree(entries) {
  const rows = entries.map(entry => ({ id: entry.id, anchor: entry.anchor.toLowerCase(), parentId: null, depth: 0 }))
  for (const row of rows) {
    let best
    for (const other of rows) {
      if (other === row) continue
      if (row.anchor.startsWith(other.anchor + sep) || row.anchor.startsWith(other.anchor + '/')) {
        if (best === undefined || other.anchor.length > best.anchor.length) best = other
      }
    }
    if (best !== undefined) { row.parentId = best.id; row.depth = (best.depth ?? 0) + 1 }
  }
  return rows
}

export const name = 'workspace-vfs-routes'
export const inject = ['webServer', 'workspaceVfs']

/**
 * Mount the route table.
 * @param {any} ctx host context.
 * @returns {void}
 */
export function apply(ctx) {
  const svc = ctx.workspaceVfs
  // Resolved per request: the registry row may activate after this plugin.
  const registryOf = () => ctx.get('workspaceRegistry')

  /**
   * Register every workspace the host lists but this plugin has not seen yet.
   *
   * The host flag is decided here too: a folder that already holds files stays
   * a host passthrough, an empty one becomes a virtual world. Best effort — a
   * registry that is not ready yet must not fail a state read.
   *
   * @returns {Promise<void>} resolves after any adoption is persisted.
   */
  async function adoptMissing() {
    const registry = registryOf()
    if (registry === undefined || registry === null) return
    let rows
    try { rows = registry.list() } catch { return }
    if (!Array.isArray(rows)) return
    for (const row of rows) {
      if (row === null || typeof row !== 'object' || typeof row.path !== 'string' || row.path === '') continue
      try { await svc.ensureForCwd(row.path) } catch { /* keep the rest of the list */ }
    }
  }

  /**
   * Forget workspaces the host deleted, and grant references to them.
   *
   * DSH sends no "workspace removed" event, so the table is reconciled against
   * the registry on every state read. The plan module refuses to act on an
   * unusable registry, so this cannot delete anything by accident.
   *
   * @returns {Promise<void>} resolves after any change is persisted.
   */
  async function reconcile() {
    const live = liveWorkspaceIds(registryOf())
    if (live === undefined) return
    const plan = planPrune(svc.store.db.workspaces, live)
    if (plan.removed.length === 0 && plan.grantFixes.length === 0) return
    await svc.store.mutate(db => { applyPrune(db.workspaces, plan) })
    svc.invalidate()
    for (const id of plan.removed) {
      await svc.audit.log({ kind: 'workspace-pruned', wsId: id, reason: 'absent from the host workspace registry' })
    }
    if (plan.grantFixes.length > 0) {
      await svc.audit.log({ kind: 'grants-pruned', workspaces: plan.grantFixes.map(fix => fix.id) })
    }
  }

  const handler = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const action = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : url.pathname
    try {
      if (req.method === 'GET' && action === '/state') {
        await svc.ready
        await reconcile()
        // Adoption is normally lazy (the first path resolved inside a workspace
        // registers it), which left a folder just created by the sidebar's
        // "physical disk create" invisible here until something touched it.
        // Pull every workspace the registry knows into the table instead, so
        // the panel and the grant lists are complete as soon as they open.
        await adoptMissing()
        // DSH owns workspace names: a rename there must show here too, and the
        // title we store at adoption is only a snapshot (a folder picked on the
        // physical disk is created under its basename, then renamed).
        const titles = new Map()
        const registry = registryOf()
        if (registry !== undefined && registry !== null) {
          try {
            for (const row of registry.list()) {
              if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue
              if (typeof row.title === 'string' && row.title !== '') titles.set(row.id, row.title)
            }
          } catch { /* the registry is optional; fall back to the stored title */ }
        }
        const entries = svc.store.entries().map(([id, entry]) => ({ id, ...entry }))
        const tree = buildTree(entries.map(entry => ({ id: entry.id, anchor: entry.anchor })))
        const usageById = new Map()
        for (const entry of entries) {
          try { usageById.set(entry.id, await svc.usageOf(entry.id)) } catch { /* usage is advisory */ }
        }
        const rows = entries.map(entry => ({
          id: entry.id,
          title: titles.get(entry.id) ?? entry.title,
          anchor: entry.anchor,
          host: entry.host === true,
          kind: entry.host === true ? 'passthrough' : 'virtual',
          // Credential values are write-only: the panel gets the key names and
          // re-submits values explicitly when the human edits them.
          mounts: (Array.isArray(entry.mounts) ? entry.mounts : []).map(mount => {
            const { env, ...rest } = mount
            return { ...rest, envKeys: mountEnvKeys(env) }
          }),
          grants: normalizeGrants(entry.grants, entry.id),
          access: svc.baseAccessOf(entry.id),
          effectiveAccess: svc.accessOf(entry.id),
          temporary: svc.accessFramesOf(entry.id),
          policy: svc.policyOf(entry.id),
          effectivePolicy: svc.effectivePolicyOf(entry.id),
          usage: usageById.get(entry.id),
          parentId: tree.find(row => row.id === entry.id)?.parentId ?? null,
          depth: tree.find(row => row.id === entry.id)?.depth ?? 0,
        }))
        sendJson(res, 200, { ok: true, workspaces: rows, installedAt: svc.installedAt })
        return
      }
      if (req.method === 'POST' && action === '/create') {
        const body = await readJson(req)
        // This route is reachable from agent code (it is a plain HTTP route, not
        // a UI action), so it only ever creates a virtual child under its
        // parent. Registering an existing physical folder is the sidebar's
        // "physical disk create" button, which goes through the host's own
        // workspace-create gateway and stays human-only.
        if (body.path !== undefined || body.physical === true) {
          throw new Error('physical-disk creation is human-only: use the sidebar button; this route creates a child workspace by folder name under its parent')
        }
        const name = requireSegment(body.name)
        const parentId = typeof body.parentId === 'string' ? body.parentId : ''
        const parent = svc.store.get(parentId)
        if (parent === undefined) throw new Error('parent workspace is unknown: ' + parentId)
        const target = resolve(join(parent.anchor, name))
        const prefix = parent.anchor.endsWith(sep) ? parent.anchor : parent.anchor + sep
        if (target !== parent.anchor && !target.startsWith(prefix)) throw new Error('target escapes the parent workspace')
        await mkdir(target, { recursive: true })
        await writeFile(join(target, MARKER), '', { flag: 'a' })
        const registry = registryOf()
        if (registry === undefined || registry === null) throw new Error('workspace registry is not available yet; try again in a moment')
        const created = await registry.create(target)
        const readableBy = Array.isArray(body.readableBy) ? body.readableBy.filter(id => typeof id === 'string') : []
        const canRead = Array.isArray(body.canRead) ? body.canRead.filter(id => typeof id === 'string') : []
        if (!readableBy.includes(parentId)) readableBy.push(parentId)
        const id = await svc.register({
          id: created.id,
          anchor: target,
          title: name,
          parentId,
          mounts: normalizeMounts(body.mounts),
          grants: { canRead, readableBy },
        })
        for (const reader of readableBy) if (reader !== id) await svc.grant(reader, id)
        for (const targetId of canRead) if (targetId !== id) await svc.grant(id, targetId)
        sendJson(res, 200, { ok: true, workspaceId: id, anchor: target })
        return
      }
      if (req.method === 'POST' && action === '/mode') {
        const body = await readJson(req)
        const wsId = String(body.workspaceId ?? '')
        const entry = svc.store.get(wsId)
        if (entry === undefined) throw new Error('unknown workspace: ' + wsId)
        const host = body.host !== false
        await svc.store.mutate(db => {
          if (db.workspaces[wsId] === undefined) return
          db.workspaces[wsId].host = host
          db.workspaces[wsId].kind = host ? 'passthrough' : 'virtual'
        })
        svc.invalidate(wsId)
        await svc.audit.log({ kind: 'mode', wsId, host })
        sendJson(res, 200, { ok: true, workspaceId: wsId, host })
        return
      }
      if (req.method === 'POST' && action === '/access') {
        const body = await readJson(req)
        const wsId = String(body.workspaceId ?? '')
        if (svc.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
        // The base level is a user decision; a temporary deviation is the
        // agent's business and goes through the workspace_access tool.
        const result = await svc.setBaseAccess(wsId, body.access)
        sendJson(res, 200, { ok: true, ...result, effectiveAccess: svc.accessOf(wsId) })
        return
      }
      if (req.method === 'POST' && action === '/access/pop') {
        const body = await readJson(req)
        const wsId = String(body.workspaceId ?? '')
        if (svc.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
        const result = await svc.popAccess(wsId, { by: 'user' })
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'POST' && action === '/grants') {
        const body = await readJson(req)
        const wsId = String(body.workspaceId ?? '')
        if (svc.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
        const canRead = Array.isArray(body.canRead) ? body.canRead : []
        const readableBy = Array.isArray(body.readableBy) ? body.readableBy : []
        await svc.store.mutate(db => { db.workspaces[wsId].grants = normalizeGrants({ canRead, readableBy }, wsId) })
        svc.invalidate()
        await svc.audit.log({ kind: 'grants-set', wsId, canRead, readableBy })
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && action === '/mounts') {
        const body = await readJson(req)
        const wsId = String(body.workspaceId ?? '')
        const entry = svc.store.get(wsId)
        if (entry === undefined) throw new Error('unknown workspace: ' + wsId)
        await svc.setMounts(wsId, normalizeMounts(body.mounts, entry.mounts))
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'POST' && action === '/policy') {
        const body = await readJson(req)
        const wsId = String(body.workspaceId ?? '')
        if (svc.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
        const stored = await svc.setPolicy(wsId, body.policy)
        sendJson(res, 200, { ok: true, policy: stored, effectivePolicy: svc.effectivePolicyOf(wsId) })
        return
      }
      if (req.method === 'POST' && action === '/policy/preview') {
        const body = await readJson(req)
        const wsId = String(body.workspaceId ?? '')
        if (svc.store.get(wsId) === undefined) throw new Error('unknown workspace: ' + wsId)
        const candidate = normalizePolicy(body.policy)
        const effective = previewEffective(svc.store.db.workspaces, wsId, candidate)
        const records = (await recentAudit(svc.audit.file)).filter(record => record !== null && typeof record === 'object' && record.kind === 'runner-run')
        const commands = commandImpact(records, effective)
        const paths = await samplePaths(svc, wsId)
        const hidden = paths.filter(path => isHidden(effective, path)).slice(0, 50)
        sendJson(res, 200, {
          ok: true,
          policy: candidate,
          effectivePolicy: effective,
          commands: { total: commands.total, blocked: commands.blocked, rules: commands.rules },
          hidden: { matched: hidden, scanned: paths.length },
        })
        return
      }
      if (req.method === 'GET' && action === '/ledger') {
        await svc.ready
        const entries = svc.listDecisions({
          wsId: url.searchParams.get('workspaceId') ?? undefined,
          sessionId: url.searchParams.get('sessionId') ?? undefined,
          status: url.searchParams.get('status') ?? undefined,
          limit: Number(url.searchParams.get('limit') ?? '50') || 50,
        })
        sendJson(res, 200, { ok: true, entries })
        return
      }
      if (req.method === 'POST' && action === '/ledger/answer') {
        const body = await readJson(req)
        const id = String(body.id ?? '')
        const approved = body.approved === true
        const entry = await svc.answerDecision(id, approved, { by: 'user' })
        sendJson(res, 200, { ok: true, entry })
        return
      }
      if (req.method === 'POST' && action === '/commit') {
        const body = await readJson(req)
        const result = await svc.commit(String(body.workspaceId ?? ''))
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (req.method === 'POST' && action === '/discard') {
        const body = await readJson(req)
        await svc.discard(String(body.workspaceId ?? ''))
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET' && action === '/pending') {
        await svc.ready
        const workspaces = await svc.pendingCounts()
        sendJson(res, 200, { ok: true, workspaces })
        return
      }
      if (req.method === 'GET' && action === '/diff') {
        const wsId = url.searchParams.get('workspaceId') ?? ''
        const diff = await svc.diff(wsId)
        sendJson(res, 200, { ok: true, ...diff })
        return
      }
      if (req.method === 'GET' && action === '/panel') {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        const sessions = ctx.get('sessions')
        const query = ctx.get('sessionQuery')
        const header = sessionId !== '' && sessions !== undefined && sessions !== null && typeof sessions.get === 'function'
          ? sessions.get(sessionId)?.header
          : undefined
        const cwd = header !== undefined && typeof header.cwd === 'string' ? header.cwd : ''
        let workspace = null
        let visibility = null
        if (cwd !== '') {
          const owner = await svc.workspaceForPath(cwd)
          if (owner !== undefined) {
            const entry = svc.store.get(owner.wsId)
            const diff = await svc.diff(owner.wsId)
            const titleOf = (id) => {
              const row = svc.store.get(id)
              return row !== undefined && typeof row.title === 'string' && row.title !== '' ? row.title : String(id).slice(0, 8)
            }
            const grants = entry !== undefined && entry.grants !== null && typeof entry.grants === 'object' ? entry.grants : {}
            const known = list => (Array.isArray(list) ? list : []).filter(id => typeof id === 'string' && svc.store.get(id) !== undefined)
            workspace = {
              id: owner.wsId,
              title: titleOf(owner.wsId),
              anchor: entry !== undefined && typeof entry.anchor === 'string' ? entry.anchor : '',
              kind: entry !== undefined && entry.host === true ? 'passthrough' : 'virtual',
              access: svc.baseAccessOf(owner.wsId),
              effectiveAccess: svc.accessOf(owner.wsId),
              temporary: svc.accessFramesOf(owner.wsId).length,
              pending: {
                added: diff.added.length,
                modified: diff.modified.length,
                deleted: diff.deleted.length,
                total: diff.added.length + diff.modified.length + diff.deleted.length,
              },
            }
            const canReadIds = known(grants.canRead)
            const readableByIds = known(grants.readableBy)
            // Session counts are a display fact and a best-effort read: a missing
            // or failing session service leaves the list showing names only.
            const counts = new Map()
            if (canReadIds.length > 0 && query !== undefined && query !== null && typeof query.listSessions === 'function') {
              try {
                const records = await query.listSessions(undefined)
                const table = svc.store.entries().map(([id, row]) => ({ id, anchor: row.anchor }))
                for (const [id, entry] of countSessionsByWorkspace(records, table)) counts.set(id, entry)
              } catch { /* counts are advisory */ }
            }
            visibility = {
              // Only the readable direction carries counts: the other direction
              // names workspaces that may read us, whose activity is theirs.
              canRead: canReadIds.map(id => ({
                id,
                title: titleOf(id),
                ...(counts.has(id) ? { sessions: counts.get(id) } : {}),
              })),
              readableBy: readableByIds.map(id => ({ id, title: titleOf(id) })),
            }
            // Titles for the recent sessions the tooltip lists and the row opens.
            const recentIds = [...new Set(visibility.canRead
              .flatMap(row => (row.sessions === undefined ? [] : row.sessions.recent.map(sample => sample.id))))]
            const recentTitles = new Map()
            if (recentIds.length > 0 && query !== undefined && query !== null && typeof query.readTitleSnapshots === 'function') {
              try {
                const snapshots = await query.readTitleSnapshots(recentIds)
                for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
                  if (snapshot === null || snapshot === undefined || typeof snapshot.sessionId !== 'string') continue
                  const title = snapshot.status === 'fulfilled' && snapshot.value !== undefined ? snapshot.value?.title?.title : undefined
                  if (typeof title === 'string' && title !== '') recentTitles.set(snapshot.sessionId, title)
                }
              } catch { /* titles are best effort */ }
            }
            for (const row of visibility.canRead) {
              if (row.sessions === undefined) continue
              row.sessions.recent = row.sessions.recent.map(sample => ({
                id: sample.id,
                title: recentTitles.get(sample.id) ?? String(sample.id).slice(0, 12),
              }))
            }
          }
        }
        // The agent tree needs the (optional) session query service; without it
        // the section simply renders nothing.
        let agents = null
        if (sessionId !== '' && query !== undefined && query !== null && typeof query.traceSession === 'function') {
          try {
            const workspaceOfCwd = async (hostCwd) => {
              if (typeof hostCwd !== 'string' || hostCwd === '') return null
              const found = await svc.workspaceForPath(hostCwd)
              if (found === undefined) return null
              const row = svc.store.get(found.wsId)
              return row !== undefined && typeof row.title === 'string' && row.title !== '' ? row.title : String(found.wsId).slice(0, 8)
            }
            const workspaceOf = (record) => workspaceOfCwd(record !== undefined && record.header !== undefined ? record.header.cwd : '')
            const trace = await query.traceSession(sessionId, undefined)
            const descendants = []
            const walk = async (nodes, depth) => {
              for (const node of nodes) {
                descendants.push({
                  id: node.session.header.id,
                  cwd: typeof node.session.header.cwd === 'string' ? node.session.header.cwd : '',
                  depth,
                  workspace: await workspaceOf(node.session),
                })
                await walk(node.descendants ?? [], depth + 1)
              }
            }
            await walk(trace.descendants ?? [], 1)
            const ancestors = []
            for (const record of trace.ancestors ?? []) {
              ancestors.push({
                id: record.header.id,
                cwd: typeof record.header.cwd === 'string' ? record.header.cwd : '',
                workspace: await workspaceOf(record),
              })
            }
            // Every session this process can list, newest first: the panel's
            // conversation list filters it by workspace, and the cross-workspace
            // activity list filters it by live status. Both need it for non-root
            // sessions too, so it is no longer limited to root conversations.
            let all = null
            if (typeof query.listSessions === 'function') {
              try {
                const records = await query.listSessions(undefined)
                const rows = (Array.isArray(records) ? records : [])
                  .filter(record => record !== null && record !== undefined && record.header !== undefined && typeof record.header.id === 'string')
                  .sort((left, right) => Number(right.header.createdAt ?? 0) - Number(left.header.createdAt ?? 0))
                  .slice(0, 200)
                const seen = new Set([sessionId])
                // Archived sessions are hidden from every grouping surface, and a
                // session removed from its workspace keeps its log file — so the
                // registry's per-workspace accounting is the only membership that
                // decides what the panel may list.
                const registry = ctx.get('workspaceRegistry')
                const archived = new Set(Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [])
                const accounted = new Map()
                if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
                  try {
                    for (const entity of registry.list()) {
                      const owner = typeof entity?.title === 'string' && entity.title !== '' ? entity.title : String(entity?.path ?? '')
                      for (const id of Array.isArray(entity?.sessionIds) ? entity.sessionIds : []) accounted.set(id, owner)
                    }
                  } catch { accounted.clear() }
                }
                all = []
                for (const record of rows) {
                  const id = record.header.id
                  if (seen.has(id) || archived.has(id)) continue
                  if (accounted.size > 0 && !accounted.has(id)) continue
                  seen.add(id)
                  all.push({
                    id,
                    cwd: typeof record.header.cwd === 'string' ? record.header.cwd : '',
                    createdAt: Number(record.header.createdAt ?? 0),
                    workspace: accounted.has(id) ? accounted.get(id) : await workspaceOf(record),
                  })
                }
              } catch {
                all = null
              }
            }
            // Titles are best effort: a session without one keeps its short id.
            const titles = new Map()
            const ids = [sessionId, ...ancestors.map(row => row.id), ...descendants.map(row => row.id), ...(all === null ? [] : all.map(row => row.id))]
            if (typeof query.readTitleSnapshots === 'function' && ids.length > 0) {
              try {
                const snapshots = await query.readTitleSnapshots(ids)
                for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
                  if (snapshot === null || snapshot === undefined || typeof snapshot.sessionId !== 'string') continue
                  const title = snapshot.status === 'fulfilled' && snapshot.value !== undefined ? snapshot.value?.title?.title : undefined
                  if (typeof title === 'string' && title !== '') titles.set(snapshot.sessionId, title)
                }
              } catch { /* titles are best effort */ }
            }
            const withTitle = row => ({ ...row, title: titles.get(row.id) ?? String(row.id).slice(0, 12) })
            agents = {
              sessionId,
              title: titles.get(sessionId) ?? String(sessionId).slice(0, 12),
              ancestors: ancestors.map(withTitle),
              descendants: descendants.map(withTitle),
              // Recent sessions (up to 200) for the root conversation's grouped
              // activity list; the client filters by live status.
              sessions: all === null ? null : all.map(withTitle),
            }
          } catch {
            agents = null
          }
        }
        sendJson(res, 200, { ok: true, sessionId, cwd, workspace, visibility, agents })
        return
      }
      sendJson(res, 404, { ok: false, error: 'unknown route: ' + action })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await svc.audit.log({ kind: 'route-rejected', action, error: message })
      sendJson(res, 400, { ok: false, error: message })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler }), 'workspace-vfs routes')
}
