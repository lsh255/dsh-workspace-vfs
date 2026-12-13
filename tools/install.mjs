/**
 * Offline installer for dsh-workspace-vfs.
 *
 * Run this with DSH FULLY QUIT. It does the whole transaction in one go:
 *
 *   1. refuse to run while DSH is up (the profile patch is hot-reloaded, and a
 *      hot reload of core fibers can permanently kill sessionController -
 *      deepseek-harness discussion #11492);
 *   2. back up package.json, pnpm-lock.yaml and cordis.patch.yml;
 *   3. make the package a DECLARED dependency of the profile (`pnpm add
 *      link:<this dir>`), because pnpm deletes node_modules packages that the
 *      manifest does not list - that is what removed this package and left the
 *      profile with no `ctx.fs` at all;
 *   4. import every entry point the patch is about to load, from the profile,
 *      and refuse to continue if one fails;
 *   5. only then write the managed block, with each row gated on the
 *      replacement still being installed.
 *
 * Usage (DSH closed):
 *   node tools/install.mjs             install + wire
 *   node tools/install.mjs --check     verify only, change nothing
 *   node tools/install.mjs --force     skip the "DSH is running" guard
 *   node tools/install.mjs <profile>   an explicit profile directory
 *
 * @module dsh-workspace-vfs/tools/install
 */

import { copyFile, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyBlock, PACKAGE, buildBlock, currentBlock, sameBlock, withoutForeign } from './patch-block.mjs'
import { verifyInstalled } from './verify.mjs'

// Resolved through symlinks: run from the installed junction and this still
// names the real source directory instead of creating a link to itself.
const BUILD_DIR = (() => {
  const here = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '')
  try { return realpathSync(here) } catch { return here }
})()
const DSH_IMAGES = ['DeepSeek Harness.exe', 'dsh-desktop.exe']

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
    const text = String(run.stdout ?? '')
    if (text.includes(image)) found.push(image)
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
 * Whether a node_modules entry already points at this checkout.
 * @param {string} target installed entry path.
 * @returns {boolean} true when it resolves to BUILD_DIR.
 */
function linkedToBuild(target) {
  try {
    const real = realpathSync(target).replaceAll('\\', '/').toLowerCase()
    return real === BUILD_DIR.replaceAll('\\', '/').toLowerCase()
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
 * Whether a manifest value is a `link:` spec naming this checkout. Compares
 * resolved paths, so `link:D:\x` and `link:D:/x` both match.
 * @param {unknown} spec manifest value.
 * @param {string} dir profile directory.
 * @returns {boolean} true when it links to BUILD_DIR.
 */
function declaredHere(spec, dir) {
  const target = linkTargetOf(spec, dir)
  if (target === undefined) return false
  return target.replaceAll('\\', '/').toLowerCase() === BUILD_DIR.replaceAll('\\', '/').toLowerCase()
}

/**
 * Make the package a declared dependency and link it into node_modules.
 *
 * A `link:` dependency needs no registry, and pnpm's supply-chain verification
 * still asks the registry for every other dependency. So when the profile
 * already declares this exact link and the junction resolves here, skip pnpm
 * entirely: re-running the installer stays fully offline.
 *
 * @param {string} dir profile directory.
 * @param {Array<() => Promise<void>>} undo rollback stack, appended to.
 * @returns {Promise<'already' | 'pnpm' | 'manual'>} which path was used.
 */
async function ensureInstalled(dir, undo) {
  const spec = 'link:' + BUILD_DIR.replaceAll('\\', '/')
  const target = join(dir, 'node_modules', PACKAGE)
  const manifestPath = join(dir, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.dependencies = manifest.dependencies ?? {}
  if (declaredHere(manifest.dependencies[PACKAGE], dir)) {
    if (linkedToBuild(target)) {
      say('  link      : already linked to this checkout, pnpm skipped (no registry needed)')
      return 'already'
    }
    // Declared but the entry is missing or points elsewhere: a `link:` needs no
    // registry, so repair it here instead of asking pnpm (which verifies the
    // whole lockfile against the registry).
    await rm(target, { recursive: true, force: true })
    await symlink(BUILD_DIR, target, 'junction')
    undo.push(async () => { await rm(target, { recursive: true, force: true }) })
    say('  link      : repaired node_modules entry without pnpm (link: needs no registry)')
    say('  note      : run pnpm install when the registry is reachable to refresh the lockfile')
    return 'manual'
  }
  const pnpm = pnpmInvocation()
  if (pnpm !== undefined) {
    say('  pnpm      : ' + spec)
    const run = spawnSync(pnpm.command, [...pnpm.prefix, 'add', '--prefer-offline', spec], {
      cwd: dir,
      stdio: 'inherit',
      timeout: 180000,
    })
    if (run.status === 0) return 'pnpm'
    if (run.error !== undefined && run.error.code === 'ETIMEDOUT') {
      fail('  pnpm      : gave up after 180s (registry unreachable?), falling back to a manual link')
    } else {
      fail('  pnpm add failed with ' + String(run.status) + '; falling back to a manual link')
    }
  } else {
    say('  pnpm      : not found, using a manual link')
  }
  // Manual path: declare the dependency, then create (or repair) the junction.
  // The manifest is restored by step 1's backup entry if a later step fails.
  if (!declaredHere(manifest.dependencies[PACKAGE], dir)) {
    manifest.dependencies[PACKAGE] = spec
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  }
  if (!linkedToBuild(target)) {
    await rm(target, { recursive: true, force: true })
    await symlink(BUILD_DIR, target, 'junction')
    undo.push(async () => { await rm(target, { recursive: true, force: true }) })
  }
  say('  note      : pnpm-lock.yaml was not updated; run pnpm install when the registry is reachable')
  return 'manual'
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
  const stamp = Date.now()
  await copyFile(path, path + '.bak-' + String(stamp))
  undo.push(async () => { await writeFile(path, text, 'utf8') })
  return true
}

async function main() {
  const dir = profileDir()
  say('dsh-workspace-vfs installer')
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
    say('verify')
    say('  installed : ' + (result.dir ?? '?'))
    say('  real path : ' + (result.realDir ?? '?'))
    say('  version   : ' + (result.version ?? '?'))
    if (result.ok) say('  result    : OK, every entry point imports')
    else {
      say('  result    : NOT USABLE')
      for (const problem of result.problems) say('    - ' + problem)
    }
    if (result.detail.trim() !== '') say('  output    :\n' + result.detail.trim())
    process.exitCode = result.ok ? 0 : 1
    return
  }

  if (!flags.has('--force')) {
    const status = dshRunning()
    if (status.running) {
      fail('refusing: DSH is running (' + status.found.join(', ') + ').')
      fail('Quit it completely first: tray -> Quit, and make sure no process is left.')
      fail('Editing the profile patch while DSH runs can permanently kill sessionController.')
      fail('Use --force only if you are certain nothing is loaded from this profile.')
      process.exitCode = 2
      return
    }
  }

  const undo = []
  let patched = false
  try {
    say('step 1  backups')
    for (const name of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml']) {
      const had = await backup(dir, name, undo)
      say('  ' + (had ? 'saved    ' : 'absent   ') + name)
    }

    say('')
    say('step 2  install as a declared dependency')
    await ensureInstalled(dir, undo)

    say('')
    say('step 3  verify every entry point imports from the profile')
    const result = verifyInstalled(dir)
    say('  path      : ' + (result.realDir ?? result.dir))
    say('  version   : ' + (result.version ?? '?'))
    if (!result.ok) {
      for (const problem of result.problems) fail('  problem   : ' + problem)
      if (result.detail.trim() !== '') fail(result.detail.trim())
      throw new Error('the installed package does not import; leaving the profile patch untouched')
    }
    say('  result    : OK')

    say('')
    say('step 4  write the managed block')
    const patchPath = join(dir, 'cordis.patch.yml')
    const text = await readFile(patchPath, 'utf8')
    const block = buildBlock(dir)
    if (sameBlock(withoutForeign(currentBlock(text)), block)) say('  unchanged : the block is already current')
    else {
      // Guest rows a settings save appended inside the block are re-emitted
      // above it instead of being deleted.
      await writeFile(patchPath, applyBlock(text, block), 'utf8')
      patched = true
      say('  written   : ' + patchPath)
    }

    say('')
    say('done. Start DSH now.')
    say('If anything looks wrong, run tools/profile-patch.mjs disable (with DSH closed)')
    say('or restore the .bak-* files this run created.')
    if (patched) say('The stock providers are switched off only while the package imports cleanly.')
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
