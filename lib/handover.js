/**
 * Service handover guard.
 *
 * This bundle replaces `ctx.fs`, `ctx.shell` and `ctx.spillStore`, so its rows
 * can only publish when the stock provider's row is gone. At startup the bundle
 * patch disables those rows first, so the key is free. A live (hot) enable
 * reloads the composition while the stock provider's fiber still holds the
 * key, and publishing then fails with cordis' duplicate-service error that
 * says nothing about the remedy.
 *
 * The check turns that opaque failure into one actionable sentence: the plugin
 * page's enable is a hot operation, and finishing the handover needs a restart.
 *
 * @module dsh-workspace-vfs/lib/handover
 */

/**
 * The class name of the plugin holding one service key, if any.
 * @param {any} ctx host context.
 * @param {string} service service key, such as `fs`.
 * @returns {string | undefined} the current holder, or undefined when free.
 */
export function serviceHolder(ctx, service) {
  const current = typeof ctx?.get === 'function' ? ctx.get(service) : undefined
  if (current === undefined || current === null) return undefined
  const name = current.constructor?.name
  return typeof name === 'string' && name !== '' ? name : 'another plugin'
}

/**
 * Throw a restart hint when a service key is still held by another provider.
 * @param {any} ctx host context.
 * @param {string} service service key, such as `fs`.
 * @returns {void}
 * @throws {Error} naming the current holder and the remedy.
 */
export function assertFree(ctx, service) {
  const holder = serviceHolder(ctx, service)
  if (holder === undefined) return
  throw new Error(
    'dsh-workspace-vfs: ctx.' + service + ' is still provided by ' + holder + '. '
    + 'The bundle was hot-enabled while the stock provider was live, so publishing would be a '
    + 'duplicate service. Restart DSH to finish the handover: the bundle patch disables the stock '
    + 'provider, so the next start replaces it.',
  )
}
