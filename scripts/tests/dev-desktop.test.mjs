import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { desktopPlan, runDesktop, assertDesktopStopped } from '../dev-desktop.mjs'
import { initializeDesktopProfile } from '../initialize-desktop-profile.mjs'
import { harnessRoot, productRoot, runCommand } from '../package-command.mjs'

/** Whether a step's script argument ends with `suffix`, written with forward slashes but matched on any platform separator. */
const runsScript = (args, suffix) => args[0]?.replaceAll('\\', '/').endsWith(suffix) ?? false

/** Commit a fixture checkout so dev-desktop.mjs can read its git state, independent of the caller's own git identity. */
function initGit(directory) {
  execFileSync('git', ['init', '-q'], { cwd: directory })
  execFileSync('git', ['add', '-A'], { cwd: directory })
  execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.email=fixture@example.com', '-c', 'user.name=Fixture',
    'commit', '-q', '-m', 'init'], { cwd: directory })
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'tp desktop dev '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const product = join(root, 'tp cowork')
  const harness = join(root, 'deepseek-harness')
  const manifest = async (directory, contents) => {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'package.json'), JSON.stringify(contents))
  }
  await manifest(product, { devDependencies: { pnpm: '11.28.5' } })
  await manifest(harness, {})
  await manifest(join(harness, 'apps/desktop'), {})
  for (const name of ['browser', 'toolbox']) await manifest(join(product, 'plugins', `tpcowork-${name}`), { dependencies: { dependency: '1.0.0' } })
  return { product, harness, environment: { DSH_HOME: join(root, 'custom home'), DSH_DESKTOP_USER_DATA_DIR: join(root, 'custom browser data') } }
}

async function readyFixture(t) {
  const options = await fixture(t)
  const touch = async path => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
  }
  await touch(join(options.product, 'node_modules/pnpm/package.json'))
  for (const file of ['apps/desktop/lib/main.js', 'apps/desktop/lib/types/project-manager.js',
    'apps/desktop-host/lib/index.js', 'apps/cli/lib/bin.js', 'apps/web/dist/index.html',
    'apps/desktop/lib/tpcowork-browser/desktop.js', 'apps/desktop/lib/tpcoworkhub/desktop.js',
    'apps/desktop/node_modules/electron/dist/electron']) {
    await touch(join(options.harness, file))
  }
  await writeFile(join(options.harness, 'apps/desktop/node_modules/electron/path.txt'), 'electron')
  const profile = join(options.environment.DSH_HOME, 'profiles/desktop')
  await mkdir(join(profile, 'node_modules/@tpcowork'), { recursive: true })
  const dependencies = {}
  for (const name of ['core', 'ui', 'workbench', 'browser', 'toolbox', 'automation', 'memory', 'archives', 'snapshots', 'usage', 'diagnostics', 'experts', 'web-search']) {
    const source = join(options.product, 'plugins', `tpcowork-${name}`)
    await mkdir(source, { recursive: true })
    await symlink(source, join(profile, 'node_modules/@tpcowork', `dsh-${name}`), process.platform === 'win32' ? 'junction' : 'dir')
    dependencies[`@tpcowork/dsh-${name}`] = `link:${source}`
  }
  const pet = join(options.product, 'plugins/dsh-pet')
  await mkdir(pet)
  await writeFile(join(pet, 'package.json'), JSON.stringify({ name: 'dsh-pet' }))
  for (const file of ['pnpm-lock.yaml', 'node_modules/.pnpm/lock.yaml', 'tsdown.config.mjs', 'tsconfig.types.json',
    'src/index.ts', 'scripts/prepare.js', 'lib/index.js', 'lib/client.js', 'runtime/electron-helper/shared-core.js']) {
    await touch(join(pet, file))
  }
  await symlink(pet, join(profile, 'node_modules/dsh-pet'), process.platform === 'win32' ? 'junction' : 'dir')
  dependencies['dsh-pet'] = `link:${pet}`
  for (const file of ['tpcowork-core/model.js', 'tpcowork-ui/client.js', 'tpcowork-ui/upstream.css',
    'tpcowork-diagnostics/lib/host.js', 'tpcowork-web-search/lib/host.js',
    ...['browser', 'toolbox', 'automation', 'memory', 'archives', 'snapshots', 'usage', 'experts'].flatMap(name => [`tpcowork-${name}/lib/host.js`, `tpcowork-${name}/lib/client.js`])]) {
    await touch(join(options.product, 'plugins', file))
  }
  // An intentionally disabled bundle must not be re-enabled by ordinary startup or rebuild.
  await writeFile(join(profile, 'package.json'), JSON.stringify({ dependencies, dsh: { profile: { bundles: [] } } }))
  return options
}

test('one command builds, initializes, installs and launches in order, preserving paths with spaces', async t => {
  const options = await fixture(t)
  const calls = []
  await runDesktop(options, { run: async (command, args, context) => calls.push({ command, args, ...context }), log: () => {} })
  const find = (...args) => calls.findIndex(call => JSON.stringify(call.args) === JSON.stringify(args))
  const brand = find(join(options.product, 'scripts/desktop-branding.mjs'))
  const build = find('run', 'build', '--scope', 'artifacts')
  const init = find(join(options.product, 'scripts/initialize-desktop-profile.mjs'))
  const install = find(join(options.product, 'scripts/desktop-plugin.mjs'), 'install', 'all')
  const launch = find('run', 'start:desktop')
  assert.ok(brand >= 0 && build > brand && init > build && install > init && launch > install)
  assert.equal(launch, calls.length - 1)
  for (const name of ['core', 'ui', 'automation', 'memory', 'archives', 'snapshots', 'usage', 'diagnostics', 'experts', 'web-search']) assert.ok(find(join(options.product, `plugins/tpcowork-${name}/build.mjs`)) > build)
  for (const name of ['browser', 'toolbox']) assert.ok(find(join(options.product, `plugins/tpcowork-${name}/build.mjs`), '--install-native') > build)
  const petSteps = calls.filter(call => call.cwd === join(options.product, 'plugins/dsh-pet'))
  assert.deepEqual(petSteps.map(call => call.args), [['install', '--frozen-lockfile', '--ignore-scripts'], ['run', 'build']])
  assert.ok(calls.indexOf(petSteps[1]) < install)
  for (const call of calls) {
    assert.equal(call.env.DSH_HOME, options.environment.DSH_HOME)
    assert.equal(call.env.DSH_DESKTOP_USER_DATA_DIR, options.environment.DSH_DESKTOP_USER_DATA_DIR)
  }
  assert.equal(calls[launch].cwd, options.harness)
})

test('a failed build stops before profile changes, plugin installation and application launch', async t => {
  const options = await fixture(t)
  const calls = []
  await assert.rejects(runDesktop(options, { log: () => {}, run: async (_command, args) => {
    calls.push(args)
    if (args.includes('build:desktop')) throw new Error('fixture compiler failed')
  } }), /构建桌面程序失败：fixture compiler failed/u)
  assert.ok(!calls.some(args => args.some(arg => /initialize-desktop-profile|desktop-plugin|start:desktop/u.test(arg))))
})

test('installed dependencies are reused and a moved checkout still reinstalls the product links', async t => {
  const options = await fixture(t)
  for (const [directory, dependency] of [[options.product, 'pnpm'],
    [join(options.product, 'plugins/tpcowork-browser'), 'dependency'], [join(options.product, 'plugins/tpcowork-toolbox'), 'dependency']]) {
    const folder = join(directory, 'node_modules', dependency)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'package.json'), '{}')
  }
  const { steps } = desktopPlan(options)
  assert.ok(!steps.some(step => step.command === 'npm' && step.args.includes('ci')))
  assert.ok(steps.some(step => step.args.includes('install') && step.args.includes('all')))
})

test('a ready checkout launches without installing, compiling, preparing twice, or enabling disabled bundles', async t => {
  const options = await readyFixture(t)
  const profile = join(options.environment.DSH_HOME, 'profiles/desktop/package.json')
  const before = await readFile(profile, 'utf8')
  const calls = []
  await runDesktop(options, { run: async (command, args) => calls.push({ command, args }), log: () => {} })
  assert.deepEqual(calls, [{ command: 'pnpm', args: ['run', 'start:desktop'] }])
  assert.equal(await readFile(profile, 'utf8'), before)
})

test('plugin changes and missing plugin output rebuild plugins without compiling the harness or reinstalling links', async t => {
  const options = await readyFixture(t)
  for (const scenario of ['explicit', 'missing-host', 'missing-hub-native']) {
    if (scenario === 'missing-host') await rm(join(options.product, 'plugins/tpcowork-experts/lib/host.js'))
    if (scenario === 'missing-hub-native') {
      await writeFile(join(options.product, 'plugins/tpcowork-experts/lib/host.js'), '')
      await rm(join(options.harness, 'apps/desktop/lib/tpcoworkhub/desktop.js'))
    }
    const { steps } = desktopPlan({ ...options, plugins: scenario === 'explicit' })
    assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-experts/build.mjs')))
    assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-browser/build.mjs') && step.args.includes('--install-native')))
    assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-toolbox/build.mjs') && step.args.includes('--install-native')))
    assert.ok(!steps.some(step => step.cwd === options.harness && (step.args.includes('build') || step.args.includes('build:desktop'))))
    assert.ok(!steps.some(step => step.args.includes('install')))
    assert.equal(steps.at(-1).args.at(-1), 'start:desktop')
  }
})

test('explicit full rebuild compiles both layers without reinstalling existing plugin choices', async t => {
  const options = await readyFixture(t)
  const { steps } = desktopPlan({ ...options, rebuild: true })
  assert.ok(steps.some(step => step.args.includes('build:desktop')))
  assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-ui/build.mjs')))
  assert.ok(!steps.some(step => runsScript(step.args, 'desktop-plugin.mjs')))
  assert.ok(!steps.some(step => step.args.includes('prepare:primary-runtime')))
})

test('a broken or moved plugin link is repaired without rebuilding or reinstalling other plugins', async t => {
  const options = await readyFixture(t)
  const profile = join(options.environment.DSH_HOME, 'profiles/desktop')
  await rm(join(profile, 'node_modules/@tpcowork/dsh-experts'))
  const { steps } = desktopPlan(options)
  const installs = steps.filter(step => runsScript(step.args, 'desktop-plugin.mjs'))
  assert.equal(installs.length, 1)
  assert.deepEqual(installs[0].args.slice(1), ['install', 'experts'])
  assert.ok(!steps.some(step => step.args.includes('build:desktop')))
})

test('equivalent relative plugin links are reused instead of reinstalled', async t => {
  const options = await readyFixture(t)
  const profile = join(options.environment.DSH_HOME, 'profiles/desktop')
  const path = join(profile, 'package.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  for (const [name, reference] of Object.entries(manifest.dependencies)) {
    if (!reference.startsWith('link:')) continue
    manifest.dependencies[name] = `link:${relative(profile, reference.slice(5)).replaceAll('\\', '/')}`
  }
  await writeFile(path, JSON.stringify(manifest))
  assert.deepEqual(desktopPlan(options).steps.map(step => step.args), [['run', 'start:desktop']])
})

test('an existing development profile replaces the archived desktop pet with a source link', async t => {
  const options = await readyFixture(t)
  const path = join(options.environment.DSH_HOME, 'profiles/desktop/package.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  manifest.dependencies['dsh-pet'] = 'file:dsh-pet-0.4.9.tgz'
  await writeFile(path, JSON.stringify(manifest))
  const { steps } = desktopPlan(options)
  assert.deepEqual(steps.map(step => step.args), [
    ['--filter', '@deepseek-ai/dsh-desktop', 'run', 'prepare:primary-runtime'],
    [join(options.product, 'scripts/initialize-desktop-profile.mjs')],
    [join(options.product, 'scripts/desktop-plugin.mjs'), 'install', 'pet'],
    ['run', 'start:desktop'],
  ])
})

test('editing desktop pet source rebuilds the linked plugin without reinstalling it', async t => {
  const options = await readyFixture(t)
  const pet = join(options.product, 'plugins/dsh-pet')
  const edited = new Date(Date.now() + 1_000)
  await utimes(join(pet, 'src/index.ts'), edited, edited)
  const { steps } = desktopPlan(options)
  assert.deepEqual(steps.map(step => [step.cwd, step.args]), [
    [pet, ['run', 'build']], [options.harness, ['run', 'start:desktop']],
  ])
})

test('a checkout with no recorded fingerprint yet launches without forcing a rebuild, then records a baseline', async t => {
  const options = await readyFixture(t)
  initGit(options.product)
  initGit(options.harness)
  const calls = []
  await runDesktop(options, { run: async (command, args) => calls.push({ command, args }), log: () => {} })
  assert.deepEqual(calls, [{ command: 'pnpm', args: ['run', 'start:desktop'] }])
  assert.ok(existsSync(join(options.harness, 'apps/desktop/.desktop-build/development/build-fingerprint.json')))
})

test('editing plugin source after the baseline is recorded rebuilds plugins without rebuilding the harness', async t => {
  const options = await readyFixture(t)
  initGit(options.product)
  initGit(options.harness)
  await runDesktop(options, { run: async () => {}, log: () => {} })
  await writeFile(join(options.product, 'plugins/tpcowork-experts/lib/host.js'), 'changed')
  const { steps } = desktopPlan(options)
  assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-experts/build.mjs')))
  assert.ok(!steps.some(step => step.args.includes('build:desktop') || step.args.includes('build')))
})

test('editing a harness file after the baseline is recorded rebuilds both the harness and the plugins', async t => {
  const options = await readyFixture(t)
  initGit(options.product)
  initGit(options.harness)
  await runDesktop(options, { run: async () => {}, log: () => {} })
  await writeFile(join(options.harness, 'apps/desktop/lib/main.js'), 'changed')
  const { steps } = desktopPlan(options)
  assert.ok(steps.some(step => step.args.includes('build:desktop')))
  assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-ui/build.mjs')))
})

test('a failed run does not record a fingerprint, so the next attempt still retries the rebuild', async t => {
  const options = await readyFixture(t)
  initGit(options.product)
  initGit(options.harness)
  await runDesktop(options, { run: async () => {}, log: () => {} })
  const before = await readFile(join(options.harness, 'apps/desktop/.desktop-build/development/build-fingerprint.json'), 'utf8')
  await writeFile(join(options.product, 'plugins/tpcowork-experts/lib/host.js'), 'changed')
  await assert.rejects(runDesktop(options, { log: () => {}, run: async (_command, args) => {
    if (runsScript(args, 'tpcowork-experts/build.mjs')) throw new Error('fixture build failed')
  } }))
  assert.equal(await readFile(join(options.harness, 'apps/desktop/.desktop-build/development/build-fingerprint.json'), 'utf8'), before)
  const { steps } = desktopPlan(options)
  assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-experts/build.mjs')))
})

test('a running desktop prevents build and install operations', { skip: process.platform === 'win32' }, async t => {
  const options = await fixture(t)
  await mkdir(options.environment.DSH_DESKTOP_USER_DATA_DIR)
  await symlink(`localhost-${process.pid}`, join(options.environment.DSH_DESKTOP_USER_DATA_DIR, 'SingletonLock'))
  let called = false
  await assert.rejects(runDesktop(options, { run: async () => { called = true }, log: () => {} }), /已在运行/u)
  assert.equal(called, false)
  assert.doesNotThrow(() => assertDesktopStopped(options.environment.DSH_DESKTOP_USER_DATA_DIR, () => {
    throw Object.assign(new Error('dead process'), { code: 'ESRCH' })
  }))
})

test('native Desktop initialization creates a usable profile and preserves existing settings and sessions',
  { skip: !existsSync(join(harnessRoot, 'apps/desktop/lib/types/project-manager.js')) }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'tp profile '))
    t.after(() => rm(home, { recursive: true, force: true }))
    const profile = await initializeDesktopProfile({ home })
    const manifest = JSON.parse(await readFile(join(profile, 'package.json'), 'utf8'))
    assert.ok(manifest.dsh.profile.bundles.length > 0)
    const custom = JSON.stringify({ ...manifest, dependencies: { '@example/custom': '1.0.0' } })
    await writeFile(join(profile, 'package.json'), custom)
    await writeFile(join(profile, 'cordis.patch.yml'), '# personal settings\n')
    await mkdir(join(home, 'sessions'))
    await writeFile(join(home, 'sessions/existing.jsonl'), 'existing conversation\n')
    await initializeDesktopProfile({ home })
    assert.equal(await readFile(join(profile, 'package.json'), 'utf8'), custom)
    assert.equal(await readFile(join(profile, 'cordis.patch.yml'), 'utf8'), '# personal settings\n')
    assert.equal(await readFile(join(home, 'sessions/existing.jsonl'), 'utf8'), 'existing conversation\n')
  })

test('the public preview command lists the complete flow without starting the desktop', async () => {
  const output = await runCommand(process.execPath, [join(productRoot, 'scripts/dev-desktop.mjs'), '--rebuild', '--plan'], { capture: true })
  const steps = JSON.parse(output)
  assert.equal(steps.at(-1).label, '启动 TP Cowork')
  assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-browser/build.mjs') && step.args.includes('--install-native')))
  assert.ok(steps.some(step => runsScript(step.args, 'tpcowork-toolbox/build.mjs') && step.args.includes('--install-native')))
})

test('forwards root package.json version as TPCOWORK_APP_VERSION and rebuilds plugins when package.json changes', async t => {
  const options = await readyFixture(t)
  const manifestPath = join(options.product, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: '0.1.0-rc.68' }))
  initGit(options.product)
  initGit(options.harness)

  const plan = desktopPlan(options)
  assert.equal(plan.env.TPCOWORK_APP_VERSION, '0.1.0-rc.68')
  await runDesktop(options, { run: async () => {}, log: () => {} })

  await writeFile(manifestPath, JSON.stringify({ ...manifest, version: '0.1.0-rc.69' }))
  const afterVersionBump = desktopPlan(options)
  assert.equal(afterVersionBump.env.TPCOWORK_APP_VERSION, '0.1.0-rc.69')
  assert.ok(afterVersionBump.steps.some(step => runsScript(step.args, 'tpcowork-ui/build.mjs')))
  assert.ok(afterVersionBump.steps.some(step => runsScript(step.args, 'tpcowork-toolbox/build.mjs')))
  assert.ok(!afterVersionBump.steps.some(step => step.args.includes('build:desktop')))
})
