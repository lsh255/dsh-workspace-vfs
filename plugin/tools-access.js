/**
 * `workspace_access`: let an agent move its own workspace along the access
 * chain, one level at a time.
 *
 * Lowering is free — an agent giving up write access is always allowed.
 * Raising above the workspace's **base** level is a grant the workspace did not
 * have, so it asks the user through the host approval service and last only
 * until the turn ends. The base level itself is a user decision and is not
 * reachable from here.
 *
 * Scope: the caller's own workspace only. An agent must not be able to change
 * what another workspace may do.
 *
 * @module dsh-workspace-vfs/plugin/tools-access
 */

import { describeCaller } from '../lib/session-access.js'
import { assertObjectParameters } from '../lib/tool-schema.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

/**
 * The workspace service, ready.
 * @param {any} ctx host context.
 * @returns {Promise<any>} the service.
 */
async function serviceOf(ctx) {
  const svc = ctx.get('workspaceVfs')
  if (svc === undefined || svc === null) throw new Error('workspace-vfs service is not available')
  await svc.ready
  return svc
}

/**
 * Describe the chain in one line.
 * @param {any} svc the service.
 * @param {string} wsId workspace id.
 * @returns {string} the description.
 */
function describe(svc, wsId) {
  const entry = svc.store.get(wsId)
  const title = entry !== undefined && typeof entry.title === 'string' && entry.title !== '' ? entry.title : wsId
  const base = svc.baseAccessOf(wsId)
  const effective = svc.accessOf(wsId)
  const frames = svc.accessFramesOf(wsId)
  const parts = [title + ': access ' + (effective === 'read' ? 'read-only' : 'read-write')]
  parts.push('base ' + base)
  if (frames.length > 0) {
    parts.push('temporary chain ' + frames.map(frame => frame.to + (frame.reason === '' ? '' : ' (' + frame.reason + ')')).join(' -> '))
    parts.push('expires at the end of this turn')
  }
  return parts.join(' | ')
}

export const name = 'workspace-vfs-tools-access'
export const inject = ['tools']

/**
 * Register the access tool.
 * @param {any} ctx host context.
 * @returns {void}
 */
export function apply(ctx) {
  const register = (definition) => {
    assertObjectParameters(definition.name, definition.parameters)
    ctx.tools.register(definition)
  }

  register({
    name: 'workspace_access',
    description: 'Change how the current workspace may write: mode=read makes every write through the filesystem fail while reads keep working (free), mode=write restores the base level or asks the user if that would exceed it. A switch is temporary and unwinds when this turn ends.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['read', 'write'],
          description: 'read = refuse writes in this workspace; write = go back towards the base level, asking the user if that exceeds it.',
        },
        action: {
          type: 'string',
          enum: ['set', 'revert'],
          description: 'set (default) applies mode; revert unwinds the newest temporary switch whatever it was.',
        },
        reason: {
          type: 'string',
          description: 'Why the switch is needed; shown in the approval prompt and the audit log.',
        },
      },
    },
    output: TEXT_OUTPUT,
    timeoutMs: 120000,
    async execute(args, exec) {
      const svc = await serviceOf(ctx)
      const caller = await describeCaller(svc, exec)
      if (caller.owner === undefined) throw new Error('this session has no workspace, so there is no access level to change')
      const wsId = caller.owner.wsId
      const action = args.action === 'revert' ? 'revert' : 'set'

      if (action === 'revert') {
        const result = await svc.popAccess(wsId, { by: 'agent' })
        if (result.ok !== true) return 'Nothing to undo. ' + describe(svc, wsId)
        return 'Unwound one temporary switch. ' + describe(svc, wsId)
      }

      const mode = args.mode === 'read' ? 'read' : args.mode === 'write' ? 'write' : undefined
      if (mode === undefined) throw new Error('mode must be read or write')
      const reason = typeof args.reason === 'string' ? args.reason : ''
      const context = { by: 'agent', sessionId: caller.sessionId, reason }
      const first = await svc.switchAccess(wsId, mode, context)
      if (first.ok === true) {
        if (first.kind === 'noop') return 'Already there. ' + describe(svc, wsId)
        return (mode === 'read' ? 'Writes are now refused in this workspace.' : 'Write access restored.') + ' ' + describe(svc, wsId)
      }
      if (first.needsApproval !== true) throw new Error(first.reason ?? 'the switch was refused')

      // Raising above the base: the user decides, and the grant still ends with
      // this turn. The request is recorded in the decision ledger so a missing
      // approval surface still leaves a queryable pending entry.
      const decision = svc.recordDecision({
        kind: 'access-raise',
        wsId: caller.owner.wsId,
        sessionId: caller.sessionId,
        status: 'pending',
        detail: { mode, reason: reason === '' ? 'raise access above the base' : reason },
      })
      const approval = ctx.get('approval')
      if (approval === undefined || approval === null || typeof approval.request !== 'function') {
        throw new Error('raising access above the base needs the user, but this host exposes no approval service; the request is pending in the decision ledger as ' + decision.id)
      }
      const request = {
        agent: exec.agent,
        toolName: 'workspace_access',
        reason: reason === '' ? 'the agent asks to write in this workspace again, above its base access level' : reason,
        displayReason: {
          en: 'Allow the agent to write in this workspace for the rest of this turn? Its base access is read-only.',
        },
        ...(exec.callId === undefined ? {} : { callId: exec.callId }),
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      }
      let outcome
      try {
        outcome = await approval.request(request)
      } catch (error) {
        svc.resolveDecision(decision.id, false, { by: 'host' })
        throw error
      }
      if (outcome !== 'allowed-once') {
        svc.resolveDecision(decision.id, false, { by: 'user' })
        throw new Error('the user did not allow writing in this workspace (' + String(outcome) + ')')
      }
      const second = await svc.switchAccess(wsId, mode, { ...context, approved: true })
      if (second.ok !== true) throw new Error(second.reason ?? 'the switch was refused')
      svc.resolveDecision(decision.id, true, { by: 'user' })
      return 'Write access granted for the rest of this turn. ' + describe(svc, wsId)
    },
  })

  /**
   * One line summarizing the effective policy plus the session frames.
   * @param {any} svc the service.
   * @param {string} wsId workspace id.
   * @returns {string} the description.
   */
  const describePolicy = (svc, wsId) => {
    const effective = svc.effectivePolicyOf(wsId)
    const frames = svc.policyFramesOf(wsId)
    const parts = [
      'deny ' + effective.denyCommands.length,
      'allow ' + (effective.allowCommands.length === 0 ? 'all' : effective.allowCommands.length),
      'hidden ' + effective.hidePaths.length,
    ]
    if (frames.length > 0) parts.push('temporary frames ' + frames.length + ' (expire at the end of this turn)')
    return parts.join(' | ')
  }

  register({
    name: 'workspace_policy',
    description: 'Narrow this workspace policy for the rest of this turn: deny more command lines, restrict the command allow-list, or hide more paths. Narrowing only — it cannot widen the workspace policy or the DSH permission preset, and it expires at the end of this turn.',
    parameters: {
      type: 'object',
      properties: {
        denyCommands: {
          type: 'array',
          items: { type: 'string' },
          description: 'Command lines to deny (prefix with * wildcard), e.g. "git push*", "rm*".',
        },
        allowCommands: {
          type: 'array',
          items: { type: 'string' },
          description: 'When non-empty, only command lines matching these stay allowed; it intersects the current allow-list.',
        },
        hidePaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Virtual path globs to hide, e.g. "/secrets/**", "*.env". Hidden paths read as absent.',
        },
        action: {
          type: 'string',
          enum: ['narrow', 'revert'],
          description: 'narrow (default) pushes a frame; revert unwinds the newest temporary frame.',
        },
        reason: {
          type: 'string',
          description: 'Why the narrowing is needed; shown in the audit log and the UI.',
        },
      },
    },
    output: TEXT_OUTPUT,
    timeoutMs: 120000,
    async execute(args, exec) {
      const svc = await serviceOf(ctx)
      const caller = await describeCaller(svc, exec)
      if (caller.owner === undefined) throw new Error('this session has no workspace, so there is no policy to narrow')
      const wsId = caller.owner.wsId
      if (args.action === 'revert') {
        const result = await svc.popPolicy(wsId, { by: 'agent' })
        if (result.ok !== true) return 'Nothing to undo. ' + describePolicy(svc, wsId)
        return 'Unwound one temporary policy. ' + describePolicy(svc, wsId)
      }
      const input = {
        denyCommands: Array.isArray(args.denyCommands) ? args.denyCommands : [],
        allowCommands: Array.isArray(args.allowCommands) ? args.allowCommands : [],
        hidePaths: Array.isArray(args.hidePaths) ? args.hidePaths : [],
      }
      await svc.narrowPolicy(wsId, input, {
        by: 'agent',
        sessionId: caller.sessionId,
        reason: typeof args.reason === 'string' ? args.reason : '',
      })
      return 'Policy narrowed for the rest of this turn. ' + describePolicy(svc, wsId)
    },
  })

  register({
    name: 'workspace_ledger',
    description: 'List recent permission decisions for this workspace: command denials and approval requests, with their status. Pending decisions are answered by the user, not by the agent.',
    parameters: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Maximum entries to return (default 20, max 200).',
        },
        status: {
          type: 'string',
          enum: ['pending', 'approved', 'rejected', 'denied', 'recorded'],
          description: 'Only entries with this status.',
        },
      },
    },
    output: TEXT_OUTPUT,
    timeoutMs: 60000,
    async execute(args, exec) {
      const svc = await serviceOf(ctx)
      const caller = await describeCaller(svc, exec)
      const wsId = caller.owner === undefined ? undefined : caller.owner.wsId
      const entries = svc.listDecisions({
        ...(wsId === undefined ? {} : { wsId }),
        ...(typeof args.status === 'string' ? { status: args.status } : {}),
        limit: typeof args.limit === 'number' ? args.limit : 20,
      })
      if (entries.length === 0) return 'No decisions recorded.'
      return entries.map(entry => {
        const detail = entry.detail !== null && typeof entry.detail === 'object' ? entry.detail : {}
        const subject = typeof detail.command === 'string' ? ' cmd=' + detail.command : (typeof detail.reason === 'string' && detail.reason !== '' ? ' reason=' + detail.reason : '')
        return '#' + entry.id + ' ' + entry.status + ' ' + entry.kind + subject + (entry.answeredAt === undefined ? '' : ' answered=' + entry.answeredAt)
      }).join('\n')
    },
  })
}
