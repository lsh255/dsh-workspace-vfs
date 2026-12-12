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
      // this turn.
      const approval = ctx.get('approval')
      if (approval === undefined || approval === null || typeof approval.request !== 'function') {
        throw new Error('raising access above the base needs the user, but this host exposes no approval service')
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
      const outcome = await approval.request(request)
      if (outcome !== 'allowed-once') throw new Error('the user did not allow writing in this workspace (' + String(outcome) + ')')
      const second = await svc.switchAccess(wsId, mode, { ...context, approved: true })
      if (second.ok !== true) throw new Error(second.reason ?? 'the switch was refused')
      return 'Write access granted for the rest of this turn. ' + describe(svc, wsId)
    },
  })
}
