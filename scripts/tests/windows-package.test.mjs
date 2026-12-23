import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { assertWindowsProtocolRegistration, assertWindowsSilentUpdateRelaunch, buildWindows, collectWindowsInstallers, standaloneBuildVersion } from '../build-windows.mjs'
import { windowsFinishPageRelaunch, windowsProtocolRegistration, windowsSilentUpdateRelaunch } from '../desktop-branding.mjs'
import { runCommand } from '../package-command.mjs'
import { stageCoreBundle } from '../stage-core-bundle.mjs'
import { withStagedWindowsApplication } from '../stage-windows-smoke.mjs'
import { assertNoComputerUseBundles, assertNoPackagedComputerUse } from '../packaged-computer-use.mjs'
import { assertPackagedProductVersion } from '../packaged-version.mjs'

test('Windows packaging keeps the browser and excludes Computer Use in all deployment modes', async () => {
  for (const deployment of ['standalone', 'test', 'production']) {
    const plan = JSON.parse(await runCommand(process.execPath, ['scripts/build-windows.mjs', '--plan'], {
      env: { ...process.env, PACKAGE_DEPLOYMENT: deployment }, capture: true,
    }))
    assertNoComputerUseBundles(plan.bundles)
    assert.ok(plan.bundles.includes('@tpcowork/dsh-browser'))
  }
})

test('installer verification rejects Computer Use from the closure and packaged dependencies', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'tp-excluded-bundle-'))
  t.after(() => rm(resources, { recursive: true, force: true }))
  const runtime = join(resources, 'app.asar/dsh')
  await mkdir(runtime, { recursive: true })
  const manifest = join(runtime, 'package.json')
  await writeFile(manifest, JSON.stringify({ dependencies: { '@tpcowork/dsh-computer-use': '0.2.0' } }))
  assert.throws(() => assertNoPackagedComputerUse(resources), /excluded.*@tpcowork\/dsh-computer-use/u)
  await writeFile(manifest, JSON.stringify({ dependencies: { '@tpcowork/dsh-browser': '0.2.0' } }))
  assert.doesNotThrow(() => assertNoPackagedComputerUse(resources))
  await mkdir(join(runtime, 'node_modules/@tpcowork/dsh-computer-use'), { recursive: true })
  assert.throws(() => assertNoPackagedComputerUse(resources), /contains.*@tpcowork\/dsh-computer-use/u)
  await rm(join(runtime, 'node_modules/@tpcowork/dsh-computer-use'), { recursive: true })
  await mkdir(join(resources, 'app.asar.unpacked/dsh/node_modules/.pnpm/@deepseek-ai+dsh-computer-use@0.2.1'), { recursive: true })
  assert.throws(() => assertNoPackagedComputerUse(resources), /contains.*@deepseek-ai\/dsh-computer-use.*app\.asar\.unpacked/u)
})

test('verifies the complete application from a private path with spaces and preserves its source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tp-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const native = 'resources/app.asar.unpacked/dsh/node_modules/@tpcowork/dsh-toolbox/runtime/python/Lib/site-packages/lxml'
  await mkdir(join(root, native), { recursive: true })
  const files = ['TP Cowork.exe', 'resources/app.asar', `${native}/_elementpath.cp312-win_amd64.pyd`]
  for (const file of files) await writeFile(join(root, file), Buffer.from(`packaged bytes: ${file}`))
  let staged
  const result = await withStagedWindowsApplication(root, async application => {
    staged = application
    assert.notEqual(application, root)
    assert.match(application, /TP Cowork$/u)
    assert.ok(application.length < 100, 'native DLLs need a short staging directory')
    for (const file of files) assert.deepEqual(await readFile(join(application, file)), await readFile(join(root, file)))
    return 'verified'
  })
  assert.equal(result, 'verified')
  await assert.rejects(readdir(staged), { code: 'ENOENT' })
  for (const file of files) assert.equal(await readFile(join(root, file), 'utf8'), `packaged bytes: ${file}`)
})

test('a failed product smoke rejects the build and removes its private application', async t => {
  const source = await mkdtemp(join(tmpdir(), 'tp-source-'))
  t.after(() => rm(source, { recursive: true, force: true }))
  await writeFile(join(source, 'TP Cowork.exe'), 'fixture executable')
  let staged
  const failure = new Error('native Python import failed')
  await assert.rejects(withStagedWindowsApplication(source, async application => {
    staged = application
    throw failure
  }), error => error === failure)
  await assert.rejects(readdir(staged), { code: 'ENOENT' })
  assert.equal(await readFile(join(source, 'TP Cowork.exe'), 'utf8'), 'fixture executable')
})

test('standalone CI versions resolve release, auto, or explicit versions against product version', () => {
  const environment = { PACKAGE_BUILD_VERSION: 'auto', GITHUB_RUN_NUMBER: '12', GITHUB_RUN_ATTEMPT: '1' }
  const now = new Date('2026-10-20T00:00:00Z')
  assert.equal(standaloneBuildVersion(environment, '0.1.0-rc.68', now), '0.1.0-rc.68.20261020.12.1')
  assert.equal(standaloneBuildVersion({ ...environment, GITHUB_RUN_ATTEMPT: '2' }, '0.1.0-rc.68', now), '0.1.0-rc.68.20261020.12.2')
  assert.equal(standaloneBuildVersion({ PACKAGE_BUILD_VERSION: 'release' }, '0.1.0-rc.68'), '0.1.0-rc.68')
  assert.equal(standaloneBuildVersion({}, '0.1.0-rc.68'), '0.1.0-rc.68')
  assert.equal(standaloneBuildVersion({ PACKAGE_BUILD_VERSION: '0.1.0-rc.68.1' }, '0.1.0-rc.68'), '0.1.0-rc.68.1')
  assert.throws(() => standaloneBuildVersion({ ...environment, GITHUB_RUN_NUMBER: 'bad' }, '0.1.0-rc.68', now), /positive integer/)
})

test('copies the verified installer with its exact checksum and both source revisions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpcowork-windows-artifact-'))
  try {
    const source = join(root, 'installer.exe')
    const bytes = Buffer.from('fixture installer bytes')
    await writeFile(source, bytes)
    await writeFile(join(root, 'diagnostic.log'), 'not an installer')
    const output = join(root, 'dist/installers')
    const revisions = { productCommit: 'product-commit', harnessCommit: 'harness-commit' }
    assert.deepEqual(await collectWindowsInstallers(root, output, revisions), ['installer.exe'])
    assert.deepEqual(await readFile(join(output, 'installer.exe')), bytes)
    assert.equal(await readFile(join(output, 'installer.exe.sha256'), 'utf8'), `${createHash('sha256').update(bytes).digest('hex')}  installer.exe\n`)
    assert.deepEqual(JSON.parse(await readFile(join(output, 'build-info.json'), 'utf8')), {
      schemaVersion: 1, ...revisions, installers: ['installer.exe'],
    })
    assert.deepEqual((await readdir(output)).sort(), ['build-info.json', 'installer.exe', 'installer.exe.sha256'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('refuses missing or ambiguous installers instead of collecting an old executable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpcowork-windows-empty-'))
  try {
    await assert.rejects(collectWindowsInstallers(root, join(root, 'out'), {}), /expected one verified installer/)
    await writeFile(join(root, 'a.exe'), '')
    await writeFile(join(root, 'b.exe'), '')
    await assert.rejects(collectWindowsInstallers(root, join(root, 'out'), {}), /found 2/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('build stages reject process failures and preserve arguments containing spaces', async () => {
  assert.equal(await runCommand(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', 'a path with spaces'], { capture: true }), 'a path with spaces')
  await assert.rejects(runCommand(process.execPath, ['-e', 'process.exit(7)'], { capture: true }), /exited 7/)
})

test('Mac and Linux Windows builds stop before installing or preparing files', { skip: process.platform === 'win32' && process.arch === 'x64' }, async () => {
  await assert.rejects(buildWindows([]), /Windows x64/)
})

test('explicit static core staging ignores the developer deployment file and uses its configured API key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpcowork-core-staging-'))
  try {
    const source = join(root, 'source')
    await mkdir(source)
    await writeFile(join(source, 'package.json'), JSON.stringify({ name: '@example/core', files: ['index.js', 'deployment.local.json', 'model.patch.yml', 'model.js'] }))
    await writeFile(join(source, 'index.js'), 'export const example = true\n')
    const local = JSON.stringify({ apiKey: 'local-example-secret', apiBase: 'https://local.example.com/v1' })
    await writeFile(join(source, 'deployment.local.json'), local)
    await writeFile(join(source, 'model.patch.yml'), 'local patch')
    await writeFile(join(source, 'model.js'), 'local model')
    const destination = join(root, 'release')
    await stageCoreBundle(source, destination, { TPCOWORK_MODEL_SOURCE: 'static', TPCOWORK_DEEPSEEK_API_KEY: 'ambient-example-secret', TPCOWORK_DEEPSEEK_BASE_URL: 'https://release.example.com/v1' })
    const staged = JSON.parse(await readFile(join(destination, 'deployment.local.json'), 'utf8'))
    assert.equal(staged.apiKey, 'ambient-example-secret')
    assert.equal(staged.apiBase, 'https://release.example.com/v1')
    assert.equal(await readFile(join(source, 'deployment.local.json'), 'utf8'), local)
    assert.equal(await readFile(join(source, 'model.patch.yml'), 'utf8'), 'local patch')
    assert.equal(await readFile(join(source, 'model.js'), 'utf8'), 'local model')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('default core staging loads SkillHub models and ignores even an ambient deployment key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tpcowork-core-staging-default-'))
  try {
    const source = join(root, 'source')
    await mkdir(source)
    await writeFile(join(source, 'package.json'), JSON.stringify({ name: '@example/core', files: ['index.js', 'deployment.local.json', 'model.patch.yml', 'model.js'] }))
    await writeFile(join(source, 'index.js'), 'export const example = true\n')
    await writeFile(join(source, 'deployment.local.json'), JSON.stringify({ apiKey: 'local-example-secret' }))
    await writeFile(join(source, 'model.patch.yml'), 'local patch')
    await writeFile(join(source, 'model.js'), 'local model')
    const destination = join(root, 'release')
    await stageCoreBundle(source, destination, { TPCOWORK_DEEPSEEK_API_KEY: 'ambient-example-secret' })
    const staged = JSON.parse(await readFile(join(destination, 'deployment.local.json'), 'utf8'))
    assert.equal(staged.apiKey, undefined)
    assert.equal(staged.modelSource, 'skillhub')
    assert.deepEqual(JSON.parse(await readFile(join(destination, 'model.patch.yml'), 'utf8')),
      [{ insert: [{ id: 'tpcowork-hub-model', name: '@tpcowork/dsh-core/hub-model' }] }])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Windows NSIS protocol registration writes Software\\Classes\\dsh passing "%1" and cleans up on uninstall', () => {
  const baseNsis = [
    '!macro customInstall',
    '  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"',
    '!macroend',
    '',
  ].join('\n')
  const branded = windowsProtocolRegistration(baseNsis)
  assert.doesNotThrow(() => assertWindowsProtocolRegistration(branded))
  assert.match(branded, /WriteRegStr SHELL_CONTEXT "Software\\Classes\\dsh\\shell\\open\\command" "" '"\$appExe" "%1"'/u)
  assert.match(branded, /!macro customUnInstall[\s\S]*DeleteRegKey SHELL_CONTEXT "Software\\Classes\\dsh"[\s\S]*!macroend/u)
  assert.equal(windowsProtocolRegistration(branded), branded, 'protocol registration transform must be idempotent')
  assert.throws(() => assertWindowsProtocolRegistration(baseNsis), /URL Protocol/u)
  const missingArg = branded.replaceAll('"%1"', '')
  assert.throws(() => assertWindowsProtocolRegistration(missingArg), /"%1"/u)
  assert.throws(() => windowsProtocolRegistration(missingArg), /without passing "%1"/u)
})

test('Windows NSIS silent upgrade relaunch runs ExecShellAsUser on /S --updated without duplicating --force-run', () => {
  const baseNsis = [
    '!macro customInstall',
    '  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"',
    '!macroend',
    '',
  ].join('\n')
  const branded = windowsSilentUpdateRelaunch(windowsProtocolRegistration(baseNsis))
  assert.doesNotThrow(() => assertWindowsProtocolRegistration(branded))
  assert.doesNotThrow(() => assertWindowsSilentUpdateRelaunch(branded))
  assert.match(branded, /\$\{if\}\s+\$\{Silent\}\n\s+\$\{andIf\}\s+\$\{isUpdated\}\n\s+\$\{andIfNot\}\s+\$\{isForceRun\}/u)
  assert.match(branded, /\$\{StdUtils\.ExecShellAsUser\} \$0 "\$launchLink" "open" "--updated"/u)
  assert.doesNotMatch(branded, /!insertmacro\s+StartApp/u, 'must not re-expand StartApp macro and duplicate Var /GLOBAL startAppArgs')
  assert.equal(windowsSilentUpdateRelaunch(branded), branded, 'silent update relaunch transform must be idempotent')
  assert.throws(() => assertWindowsSilentUpdateRelaunch(baseNsis), /relaunch "\$launchLink"/u)
  assert.throws(() => windowsSilentUpdateRelaunch('; empty'), /Missing Windows NSIS customInstall macro/u)
})

test('Windows NSIS finish-page relaunch prefers app exe, checks ExecShellAsUser status, and preserves stock finish page', () => {
  const baseNsis = [
    '!macro customInstall',
    '  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"',
    '!macroend',
    '',
  ].join('\n')
  const branded = windowsFinishPageRelaunch(windowsSilentUpdateRelaunch(windowsProtocolRegistration(baseNsis)))
  assert.doesNotThrow(() => assertWindowsProtocolRegistration(branded))
  assert.doesNotThrow(() => assertWindowsSilentUpdateRelaunch(branded))
  assert.match(branded, /!macro customFinishPage/u)
  assert.match(branded, /!ifndef HIDE_RUN_AFTER_FINISH/u)
  assert.match(branded, /StrCpy \$2 "\$INSTDIR\\\$\{APP_EXECUTABLE_FILENAME\}"/u)
  assert.match(branded, /\$\{if\} \$\{UAC_IsAdmin\}[\s\S]*\$\{StdUtils\.ExecShellAsUser\} \$0 "\$2" "open" "\$1"[\s\S]*\$0 != "ok"[\s\S]*\$0 != "fallback"/u)
  assert.match(branded, /!define MUI_FINISHPAGE_RUN\n\s+!define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"/u)
  assert.match(branded, /!insertmacro MUI_PAGE_FINISH/u)
  assert.equal(windowsFinishPageRelaunch(branded), branded, 'finish-page relaunch transform must be idempotent')
  const existing = `${baseNsis}\n!macro customFinishPage\n  Page custom CustomFinish\n!macroend\n`
  assert.equal(windowsFinishPageRelaunch(existing), existing, 'must not override an existing customFinishPage macro')
})

test('packaged version smoke verifies app.asar manifest and split toolbox buildVersion', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'tp-packaged-version-'))
  t.after(() => rm(resources, { recursive: true, force: true }))
  const appDir = join(resources, 'app.asar')
  const toolboxLib = join(appDir, 'dsh/node_modules/@tpcowork/dsh-toolbox/lib')
  await mkdir(toolboxLib, { recursive: true })
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.1.0-rc.91' }))
  const chunkContent = (embedded, product = '0.1.0-rc.91') => `function resolveAppVersion(options) {
    const env = options?.env ?? process.env;
    const buildVersion = options && "buildVersion" in options ? options.buildVersion : true ? ${JSON.stringify(embedded)} : void 0;
    const productVersion = options && "productVersion" in options ? options.productVersion : (${JSON.stringify(product)}.trim() ? ${JSON.stringify(product)} : void 0) ?? readProductPackageVersion();
    const candidates = [env.TPCOWORK_APP_VERSION, env.DSH_DESKTOP_BUILD_VERSION, buildVersion, productVersion];
    return candidates.find(Boolean);
  }\n`
  await writeFile(join(toolboxLib, 'chunk-meta.js'), chunkContent('0.1.0-rc.91'))
  assert.equal(assertPackagedProductVersion(resources, { expectedVersion: 'v0.1.0-rc.91', bundles: ['@tpcowork/dsh-toolbox'] }), '0.1.0-rc.91')

  // Rejects mismatched embedded toolbox build version even if app.asar matches.
  await writeFile(join(toolboxLib, 'chunk-meta.js'), chunkContent('0.1.0-rc.90'))
  assert.throws(() => assertPackagedProductVersion(resources, { expectedVersion: '0.1.0-rc.91', bundles: ['@tpcowork/dsh-toolbox'] }), /embedded build version/u)

  // Rejects empty embedded build version.
  await writeFile(join(toolboxLib, 'chunk-meta.js'), chunkContent(''))
  assert.throws(() => assertPackagedProductVersion(resources, { expectedVersion: '0.1.0-rc.91', bundles: ['@tpcowork/dsh-toolbox'] }), /embedded build version/u)

  // Rejects invalid embedded product version while allowing auto CI build versions to differ from root package.json.
  await writeFile(join(toolboxLib, 'chunk-meta.js'), chunkContent('0.1.0-rc.91', 'invalid+meta'))
  assert.throws(() => assertPackagedProductVersion(resources, { expectedVersion: '0.1.0-rc.91', bundles: ['@tpcowork/dsh-toolbox'] }), /embedded product version/u)
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.1.0-rc.91.20261223.1.1' }))
  await writeFile(join(toolboxLib, 'chunk-meta.js'), chunkContent('0.1.0-rc.91.20261223.1.1', '0.1.0-rc.91'))
  assert.equal(assertPackagedProductVersion(resources, { expectedVersion: '0.1.0-rc.91.20261223.1.1', bundles: ['@tpcowork/dsh-toolbox'] }), '0.1.0-rc.91.20261223.1.1')

  // Rejects mismatched app.asar/package.json version.
  await writeFile(join(toolboxLib, 'chunk-meta.js'), chunkContent('0.1.0-rc.91'))
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.1.0-rc.90' }))
  assert.throws(() => assertPackagedProductVersion(resources, { expectedVersion: '0.1.0-rc.91', bundles: ['@tpcowork/dsh-toolbox'] }), /app\.asar\/package\.json version/u)

  // Skips toolbox check when bundle manifest omits @tpcowork/dsh-toolbox.
  await writeFile(join(appDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop', version: '0.1.0-rc.91' }))
  await rm(join(toolboxLib, 'chunk-meta.js'))
  assert.equal(assertPackagedProductVersion(resources, { expectedVersion: '0.1.0-rc.91', bundles: ['@tpcowork/dsh-ui'] }), '0.1.0-rc.91')
  assert.throws(() => assertPackagedProductVersion(resources, { expectedVersion: '0.1.0-rc.91', bundles: ['@tpcowork/dsh-toolbox'] }), /resolveAppVersion bundle/u)
})
