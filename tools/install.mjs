/**
 * Local installer for dsh-workspace-vfs.
 *
 * The package is a DSH bundle: its wiring travels in `cordis.patch.yml`
 * (`dsh.bundle.patch`), not in the profile's own patch layer. Installing it
 * therefore means two things, and nothing else:
 *
 *   1. declare it as a profile dependency (`link:` to this checkout);
 *   2. select the bundle in the profile's `dsh.profile.bundles`.
 *
 * Both steps are offline: a `link:` dependency needs no registry, so this
 * script never runs pnpm when the link is already in place. It also removes a
 * legacy managed block from an older installation, keeping any rows a user's
 * settings had written inside it.
 *
 * Usage (run with DSH fully quit — the profile is read at startup):
 *   node tools/install.mjs              install or repair
 *   node tools/install.mjs --check      verify only, change nothing
 *   node tools/install.mjs --force      skip the "DSH is running" guard
 *   node tools/install.mjs <profile>    an explicit profile directory
 *
 * @module dsh-workspace-vfs/tools/install
 */

import { copyFile, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyInstalled } from './verify.mjs'

const PACKAGE = 'dsh-workspace-vfs'
/** Markers of the pre-bundle managed block this installer migrates away. */
const LEGACY_BEGIN = '# >>> dsh-workspace-vfs (managed block) >>>'
const LEGACY_END = '# <<< dsh-workspace-vfs <<<'
/** Row ids the legacy block declared; anything else inside it is a user row. */
const LEGACY_OWN_IDS = [
  'fs-sandbox',
  'spill-local',
  'tool-fs-search',
  'bash-sandbox',
  'pwsh-sandbox',
  'tool-pwsh',
  'tool-bash',
  'optional-tool-session-query',
  'optional-session-search',
]
const DSH_IMAGES = ['DeepSeek Harness.exe', 'dsh-desktop.exe']

// Resolved through symlinks: run from the installed junction and this still
// names the real source directory instead of linking to itself.
const BUILD_DIR = (() => {
  const here = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  try { return realpathSync(here) } catch { return here }
})()

const argv = process.argv.slice(2)
const flags = new Set(argv.filter(arg => arg.startsWith('--')))
const positional = argv.filter(arg => !arg.startsWith('--'))

function say(line = '') { process.stdout.write(line + '\n') }
function fail(line) { process.stderr.write(line + '\n') }

/**
 * The profile directory: the explicit argument, or the desktop profile.
 * @returns {string} absolute path.
 */
function profileDir() {
  if (positional.length > 0) return positional[0]
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  return join(home, '.dsh', 'profiles', 'desktop')
}

/**
 * Whether DSH is running, by image name.
 * @returns {{running: boolean, found: string[]}} what was found.
 */
function dshRunning() {
  const found = []
  for (const image of DSH_IMAGES) {
    const run = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ' + image, '/NH'], { encoding: 'utf8' })
    if (String(run.stdout ?? '').includes(image)) found.push(image)
  }
  return { running: found.length > 0, found }
}

/**
 * The pnpm DSH itself would use: the bundled runtime first, then PATH.
 * @returns {{command: string, prefix: string[]} | undefined} how to run pnpm.
 */
function pnpmInvocation() {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  const runtime = join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies')
  const node = join(runtime, 'node', 'bin', 'node.exe')
  const pnpm = join(runtime, 'pnpm', 'bin', 'pnpm.mjs')
  if (existsSync(node) && existsSync(pnpm)) return { command: node, prefix: [pnpm] }
  const probe = spawnSync('pnpm', ['--version'], { encoding: 'utf8' })
  if (probe.status === 0) return { command: 'pnpm', prefix: [] }
  return undefined
}

/**
 * Back up one profile file, registering its restore.
 * @param {string} dir profile directory.
 * @param {string} name file name.
 * @param {Array<() => Promise<void>>} undo rollback stack.
 * @returns {Promise<boolean>} whether the file existed.
 */
async function backup(dir, name, undo) {
  const path = join(dir, name)
  if (!existsSync(path)) return false
  const text = await readFile(path, 'utf8')
  await copyFile(path, path + '.bak-' + String(Date.now()))
  undo.push(async () => { await writeFile(path, text, 'utf8') })
  return true
}

/**
 * Whether a node_modules entry already points at this checkout.
 * @param {string} target installed entry path.
 * @returns {boolean} true when it resolves to BUILD_DIR.
 */
function linkedToBuild(target) {
  try {
    return realpathSync(target).replaceAll('\\', '/').toLowerCase() === BUILD_DIR.replaceAll('\\', '/').toLowerCase()
  } catch {
    return false
  }
}

/**
 * The directory a `link:` spec names, resolved against the profile.
 * @param {unknown} spec manifest value.
 * @param {string} dir profile directory.
 * @returns {string | undefined} absolute path, or undefined when not a link spec.
 */
function linkTargetOf(spec, dir) {
  if (typeof spec !== 'string' || !/^link:/i.test(spec)) return undefined
  const raw = spec.slice(5).trim()
  if (raw === '') return undefined
  const absolute = isAbsolute(raw) ? raw : resolve(dir, raw)
  try { return realpathSync(absolute) } catch { return absolute }
}

/**
 * Whether a manifest value is a `link:` spec naming this checkout.
 * @param {unknown} spec manifest value.
 * @param {string} dir profile directory.
 * @returns {boolean} true when it links to BUILD_DIR.
 */
function declaredHere(spec, dir) {
  const target = linkTargetOf(spec, dir)
  return target !== undefined && target.replaceAll('\\', '/').toLowerCase() === BUILD_DIR.replaceAll('\\', '/').toLowerCase()
}

/**
 * Declare the package in the profile and link it into node_modules.
 *
 * A `link:` dependency needs no registry, so the link is declared and repaired
 * here. pnpm runs only for a profile that never declared the package (pnpm also
 * resolves the profile's other dependencies, and its supply-chain verification
 * asks the registry about them).
 *
 * @param {string} dir profile directory.
 * @param {Array<() => Promise<void>>} undo rollback stack.
 * @returns {Promise<'already' | 'link' | 'pnpm'>} what was done.
 */
async function ensureDeclared(dir, undo) {
  const spec = 'link:' + BUILD_DIR.replaceAll('\\', '/')
  const target = join(dir, 'node_modules', PACKAGE)
  const manifestPath = join(dir, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.dependencies = manifest.dependencies ?? {}
  if (declaredHere(manifest.dependencies[PACKAGE], dir)) {
    if (linkedToBuild(target)) {
      say('  link      : already declared and linked (pnpm skipped)')
      return 'already'
    }
    await rm(target, { recursive: true, force: true })
    await symlink(BUILD_DIR, target, 'junction')
    undo.push(async () => { await rm(target, { recursive: true, force: true }) })
    say('  link      : repaired the node_modules entry (no registry needed)')
    return 'link'
  }
  const pnpm = pnpmInvocation()
  if (pnpm !== undefined) {
    say('  pnpm      : ' + spec)
    const run = spawnSync(pnpm.command, [...pnpm.prefix, 'add', '--prefer-offline', spec], {
      cwd: dir, stdio: 'inherit', timeout: 180000,
    })
    if (run.status === 0) return 'pnpm'
    if (run.error !== undefined && run.error.code === 'ETIMEDOUT') {
      fail('  pnpm      : gave up after 180s (registry unreachable?), declaring the link directly')
    } else {
      fail('  pnpm add failed with ' + String(run.status) + '; declaring the link directly')
    }
  } else {
    say('  pnpm      : not found, declaring the link directly')
  }
  manifest.dependencies[PACKAGE] = spec
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  if (!linkedToBuild(target)) {
    await rm(target, { recursive: true, force: true })
    await symlink(BUILD_DIR, target, 'junction')
    undo.push(async () => { await rm(target, { recursive: true, force: true }) })
  }
  say('  note      : run pnpm install when the registry is reachable to refresh the lockfile')
  return 'link'
}

/**
 * Whether one patch entry belongs to the legacy managed block.
 * @param {string} entry entry text.
 * @returns {boolean} true for a row or insert the block generated itself.
 */
function legacyOwnEntry(entry) {
  const first = entry.split('\n')[0].trim()
  if (first.startsWith('- insert:')) return true
  const match = /^- id:\s*["']?([^"'\s]+)["']?/.exec(first)
  return match !== null && LEGACY_OWN_IDS.includes(match[1])
}

/**
 * Remove the legacy managed block from a profile patch document.
 *
 * Rows a user's settings had appended inside the block are kept: they are
 * re-emitted at the end of the document, where the settings writer put them.
 *
 * @param {string} text patch document.
 * @returns {{text: string, kept: number} | undefined} the new document, or
 *   undefined when there is no complete legacy block.
 */
function withoutLegacyBlock(text) {
  const start = text.indexOf(LEGACY_BEGIN)
  if (start === -1) return undefined
  const end = text.indexOf(LEGACY_END)
  if (end === -1) return undefined
  const block = text.slice(start, end + LEGACY_END.length)
  // Split the block into top-level entries; everything that is not ours is a
  // user row that must survive the migration.
  const entries = []
  let current = null
  for (const line of block.split('\n')) {
    if (/^-[ \t]/.test(line)) {
      if (current !== null) entries.push(current)
      current = line
      continue
    }
    if (current !== null) current += '\n' + line
  }
  if (current !== null) entries.push(current)
  const kept = entries
    .filter(entry => !legacyOwnEntry(entry))
    .map(entry => entry.replace(/\s+$/, ''))
  const before = text.slice(0, start).replace(/\s+$/, '')
  const after = text.slice(end + LEGACY_END.length).replace(/^\s+/, '')
  const pieces = [before, ...kept, after].filter(piece => piece !== '')
  return { text: pieces.join('\n\n') + '\n', kept: kept.length }
}

/**
 * Ensure the profile selects this bundle.
 * @param {string} dir profile directory.
 * @returns {Promise<{changed: boolean, bundles: string[]}>} the selection.
 */
async function selectBundle(dir) {
  const manifestPath = join(dir, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const dsh = manifest.dsh ?? {}
  const profile = dsh.profile ?? {}
  const bundles = Array.isArray(profile.bundles) ? profile.bundles.slice() : []
  if (bundles.includes(PACKAGE)) return { changed: false, bundles }
  bundles.push(PACKAGE)
  manifest.dsh = { ...dsh, profile: { ...profile, bundles } }
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return { changed: true, bundles }
}

/**
 * Read the profile's current state for `--check`.
 * @param {string} dir profile directory.
 * @returns {{linked: boolean, selected: boolean, legacy: boolean}} facts.
 */
function inspectProfile(dir) {
  const manifest = JSON.parse(readFileSyncSafe(join(dir, 'package.json')) ?? '{}')
  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
  const patch = readFileSyncSafe(join(dir, 'cordis.patch.yml')) ?? ''
  return {
    linked: declaredHere(manifest.dependencies?.[PACKAGE], dir) && linkedToBuild(join(dir, 'node_modules', PACKAGE)),
    selected: bundles.includes(PACKAGE),
    legacy: patch.includes(LEGACY_BEGIN),
  }
}

/**
 * Read a file, or undefined when it is absent or unreadable.
 * @param {string} path file path.
 * @returns {string | undefined} the text.
 */
function readFileSyncSafe(path) {
  try { return existsSync(path) ? readFileSync(path, 'utf8') : undefined } catch { return undefined }
}

async function main() {
  const dir = profileDir()
  say('dsh-workspace-vfs installer (bundle)')
  say('  package   : ' + BUILD_DIR)
  say('  profile   : ' + dir)
  say('')

  if (!existsSync(join(dir, 'package.json'))) {
    fail('refusing: ' + dir + ' is not a profile (no package.json)')
    process.exitCode = 2
    return
  }

  if (flags.has('--check')) {
    const result = verifyInstalled(dir)
    const state = inspectProfile(dir)
    say('check')
    say('  installed : ' + (result.dir ?? '?'))
    say('  real path : ' + (result.realDir ?? '?'))
    say('  version   : ' + (result.version ?? '?'))
    say('  linked    : ' + (state.linked ? 'yes' : 'no'))
    say('  selected  : ' + (state.selected ? 'yes (dsh.profile.bundles)' : 'no'))
    say('  legacy    : ' + (state.legacy ? 'yes (a pre-bundle managed block is still in cordis.patch.yml)' : 'no'))
    if (result.ok) say('  result    : OK, every entry point imports')
    else {
      say('  result    : NOT USABLE')
      for (const problem of result.problems) say('    - ' + problem)
    }
    process.exitCode = result.ok && state.linked && state.selected && !state.legacy ? 0 : 1
    return
  }

  if (!flags.has('--force')) {
    const status = dshRunning()
    if (status.running) {
      fail('refusing: DSH is running (' + status.found.join(', ') + ').')
      fail('Quit it completely first: tray -> Quit, and make sure no process is left.')
      fail('The profile is read at startup; editing it while DSH runs needs a restart anyway.')
      process.exitCode = 2
      return
    }
  }

  const undo = []
  try {
    say('step 1  backups')
    for (const name of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml']) {
      const had = await backup(dir, name, undo)
      say('  ' + (had ? 'saved    ' : 'absent   ') + name)
    }

    say('')
    say('step 2  declare and link the package')
    await ensureDeclared(dir, undo)

    say('')
    say('step 3  verify every entry point imports from the profile')
    const result = verifyInstalled(dir)
    say('  path      : ' + (result.realDir ?? result.dir))
    say('  version   : ' + (result.version ?? '?'))
    if (!result.ok) {
      for (const problem of result.problems) fail('  problem   : ' + problem)
      if (result.detail.trim() !== '') fail(result.detail.trim())
      throw new Error('the installed package does not import; leaving the profile untouched')
    }
    say('  result    : OK')

    say('')
    say('step 4  migrate a pre-bundle managed block')
    const patchPath = join(dir, 'cordis.patch.yml')
    let patchChanged = false
    if (existsSync(patchPath)) {
      const text = await readFile(patchPath, 'utf8')
      const migrated = withoutLegacyBlock(text)
      if (migrated === undefined) say('  nothing   : no managed block')
      else {
        await writeFile(patchPath, migrated.text, 'utf8')
        patchChanged = true
        say('  removed   : legacy managed block (kept ' + String(migrated.kept) + ' user row(s))')
      }
    } else {
      say('  nothing   : no cordis.patch.yml')
    }

    say('')
    say('step 5  select the bundle')
    const selection = await selectBundle(dir)
    say(selection.changed
      ? '  selected  : appended to dsh.profile.bundles'
      : '  selected  : already in dsh.profile.bundles')
    say('  bundles   : ' + selection.bundles.join(', '))

    say('')
    say('done. Start DSH now.')
    say('The package shows up on the Plugins page as an installed bundle; disable it there')
    say('to bring the stock providers back, or run this script again to repair the link.')
    if (patchChanged) say('cordis.patch.yml was rewritten; a .bak-* copy sits beside it.')
  } catch (error) {
    fail('')
    fail('FAILED: ' + String(error && error.message || error))
    fail('rolling back')
    for (const step of undo.reverse()) {
      try { await step() } catch (problem) { fail('  rollback step failed: ' + String(problem && problem.message || problem)) }
    }
    fail('the profile is back to its state before this run')
    process.exitCode = 1
  }
}

await main()
