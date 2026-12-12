/**
 * Prove the plugin is actually installed and importable, before anything
 * disables the stock providers.
 *
 * This exists because of a real outage: node_modules\dsh-workspace-vfs was
 * pruned by a pnpm run (it was not a declared dependency), the profile patch
 * still disabled `fs-sandbox`, DSH started with no `ctx.fs` at all, and no
 * conversation could be opened. "Check that it imports" is the only cheap test
 * that would have caught it.
 *
 * @module dsh-workspace-vfs/tools/verify
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

/** The package name every row in the managed block references. */
export const PACKAGE = 'dsh-workspace-vfs'

/** Subpath specifiers the managed block loads, as `import()` arguments. */
export const ENTRY_SPECIFIERS = [
  PACKAGE,
  PACKAGE + '/fs',
  PACKAGE + '/shell',
  PACKAGE + '/spill',
  PACKAGE + '/tools-search',
  PACKAGE + '/tools-session',
  PACKAGE + '/routes',
]

/** Files the block relies on, relative to the package root. */
export const REQUIRED_FILES = [
  'package.json',
  'index.js',
  'client.js',
  'lib/session-access.js',
  'lib/grants.js',
  'lib/paths.js',
  'lib/overlay.js',
  'lib/store.js',
  'lib/vfs.js',
  'lib/shell.js',
  'lib/runner.js',
  'lib/policy.js',
  'lib/hidden-world.js',
  'lib/quota.js',
  'lib/mount-env.js',
  'lib/tool-schema.js',
  'plugin/fs.js',
  'plugin/shell.js',
  'plugin/spill.js',
  'plugin/tools-search.js',
  'plugin/tools-session.js',
  'plugin/routes.js',
]

/**
 * Where the package must live for the profile to resolve its bare name.
 * @param {string} profileDir absolute profile directory.
 * @returns {string} the install path.
 */
export function installedDir(profileDir) {
  return join(profileDir, 'node_modules', PACKAGE)
}

/**
 * Check the installed package without importing it.
 * @param {string} profileDir absolute profile directory.
 * @returns {{dir: string, realDir?: string, version?: string, problems: string[]}} structural result.
 */
export function inspect(profileDir) {
  const dir = installedDir(profileDir)
  const problems = []
  if (!existsSync(dir)) {
    problems.push('not installed at ' + dir)
    return { dir, problems }
  }
  let realDir
  try { realDir = realpathSync(dir) } catch { realDir = dir }
  for (const rel of REQUIRED_FILES) {
    if (!existsSync(join(dir, rel))) problems.push('missing file ' + rel)
  }
  let version
  try {
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (manifest.name !== PACKAGE) problems.push('package.json name is ' + String(manifest.name) + ', expected ' + PACKAGE)
    version = manifest.version
  } catch (error) {
    problems.push('unreadable package.json: ' + String(error && error.message || error))
  }
  return { dir, realDir, version, problems: [...problems] }
}

/**
 * Run the whole check: structure, then one child process that imports every
 * specifier the managed block loads.
 * @param {string} profileDir absolute profile directory.
 * @param {{timeoutMs?: number}} [options] bounds.
 * @returns {{ok: boolean, dir: string, realDir?: string, version?: string, problems: string[], detail: string}} result.
 */
export function verifyInstalled(profileDir, options = {}) {
  const structure = inspect(profileDir)
  if (structure.problems.length > 0) return { ...structure, ok: false, detail: '' }
  const program = [
    'const names = ' + JSON.stringify(ENTRY_SPECIFIERS) + ';',
    'let bad = 0;',
    'for (const name of names) {',
    '  try { await import(name) }',
    '  catch (error) { bad += 1; console.log("FAIL " + name + " :: " + String(error && error.message || error)) }',
    '}',
    'if (bad > 0) process.exitCode = 1;',
  ].join('\n')
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    cwd: profileDir,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 60000,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  })
  const detail = String(run.stdout ?? '') + String(run.stderr ?? '')
  if (run.error !== undefined && run.error !== null) {
    return { ...structure, ok: false, problems: [...structure.problems, 'import check did not run: ' + String(run.error.message)], detail }
  }
  if (run.status !== 0) {
    const failures = detail.split(/\r?\n/).filter(line => line.startsWith('FAIL '))
    return {
      ...structure,
      ok: false,
      problems: [...structure.problems, ...(failures.length > 0 ? failures : ['import check exited ' + String(run.status)])],
      detail,
    }
  }
  return { ...structure, ok: true, problems: [], detail }
}
