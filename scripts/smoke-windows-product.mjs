/** Run with the packaged Electron executable to inspect ASAR files and execute the bundled Python. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertNoPackagedComputerUse } from './packaged-computer-use.mjs'
import { assertPackagedProductVersion } from './packaged-version.mjs'
import bundledPetAnimations from '../plugins/dsh-pet/src/shared/bundled-animations.json' with { type: 'json' }

const resources = process.argv[2]
if (!resources) throw new Error('TP Cowork: packaged resources directory is required')
assertNoPackagedComputerUse(resources)
const runtime = join(resources, 'app.asar/dsh')
const expected = JSON.parse(readFileSync(process.argv[3] ?? new URL('../desktop-product.json', import.meta.url), 'utf8'))
const hasBrowser = expected.bundles.includes('@tpcowork/dsh-browser')
for (const entry of [...(hasBrowser ? ['tpcowork-browser/desktop.js'] : []), 'tpcoworkhub/desktop.js']) {
  assert.ok(readFileSync(join(resources, 'app.asar/lib', entry)).byteLength > 0, `Packaged desktop adapter is empty: ${entry}`)
}
const product = JSON.parse(readFileSync(join(runtime, 'desktop-product.json'), 'utf8'))
assert.deepEqual(product.bundles, expected.bundles)
assert.deepEqual(readdirSync(join(runtime, 'node_modules/@tpcowork')).sort(),
  expected.bundles.filter(name => name.startsWith('@tpcowork/')).map(name => name.slice('@tpcowork/'.length)).sort(),
  'Installed TP Cowork packages must match the scoped packages in the descriptor exactly')
if (!hasBrowser) {
  const utilities = join(resources, 'app.asar/lib/tpcowork-browser')
  assert.deepEqual(readdirSync(utilities).sort(), ['desktop.js', 'utilities.json'], 'Only the shared utility bridge may use the legacy transport path')
  const metadata = JSON.parse(readFileSync(join(utilities, 'utilities.json'), 'utf8'))
  assert.equal(metadata.browserEnabled, false)
  assert.deepEqual(metadata.operations, ['windowZoom', 'diagnostics'])
  assert.ok(metadata.inputs.length > 0)
  assert.equal(metadata.inputs.some(path => /plugins[\\/]tpcowork-(browser|computer-use)[\\/]/u.test(path)), false,
    'Shared utility bridge must not contain excluded plugin code')
}
for (const name of product.bundles) {
  const directory = join(runtime, 'node_modules', name)
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  assert.equal(manifest.name, name)
  const patches = manifest.dsh.bundle.patch
  for (const patch of Array.isArray(patches) ? patches : [patches]) readFileSync(join(directory, patch))
  if (name === 'dsh-pet') {
    for (const file of Object.values(bundledPetAnimations)) {
      const bytes = readFileSync(join(directory, 'assets/webm', file))
      assert.equal(bytes.readUInt32BE(0), 0x1a45dfa3, `Packaged pet animation must be readable: ${file}`)
    }
  }
}
const anchor = join(runtime, 'package.json')
const requireRuntime = createRequire(anchor)
const { createRuntimeResolution, initProfile, loadProfileDirectory, PROFILE_TEMPLATES } = await import(pathToFileURL(requireRuntime.resolve('@deepseek-ai/dsh-app-boot')))
const profile = mkdtempSync(join(tmpdir(), 'tp-bundles-'))
try {
  initProfile(profile, [...PROFILE_TEMPLATES.web.bundles, ...product.bundles])
  const loaded = loadProfileDirectory('dsh', profile, anchor)
  console.log('Installed product skipped bundles:', JSON.stringify(loaded.skippedBundles))
  assert.deepEqual(loaded.skippedBundles, [], 'Installed runtime cannot load its profile bundles')
  const resolution = await createRuntimeResolution({ installAnchor: anchor, profile: loaded, home: profile })
  for (const name of product.bundles) {
    assert.ok(loaded.layers.some(layer => layer.packageName === name), `Profile omits ${name}`)
    assert.ok(resolution.entries.some(entry => entry.name === name && entry.scope === 'installation'), `Runtime module lookup omits ${name}`)
  }
} finally { rmSync(profile, { recursive: true, force: true }) }
const core = JSON.parse(readFileSync(join(runtime, 'node_modules/@tpcowork/dsh-core/deployment.local.json'), 'utf8'))
// Only the explicitly configured deployment key may ship; a developer's local key never may.
assert.equal(core.apiKey, core.modelSource === 'skillhub' ? undefined : process.env.TPCOWORK_DEEPSEEK_API_KEY || undefined,
  'Login-managed packages must never embed a shared model key')
const verifiedVersion = assertPackagedProductVersion(resources, { bundles: product.bundles })
const toolbox = join(runtime, 'node_modules/@tpcowork/dsh-toolbox')
const browser = JSON.parse(readFileSync(join(toolbox, 'runtime/playwright.json'), 'utf8'))
assert.equal(browser.platform, process.platform)
assert.equal(browser.arch, 'x64')
assert.equal(createHash('sha256').update(readFileSync(join(toolbox, 'runtime', browser.archive))).digest('hex'), browser.archiveSha256)
const python = join(resources, 'app.asar.unpacked/dsh/node_modules/@tpcowork/dsh-toolbox/runtime/python',
  process.platform === 'linux' ? 'bin/python3' : 'python.exe')
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/iu.test(name)))
execFileSync(python, ['-I', '-B', '-c', 'import pptx,docx,PIL,yaml; print("Installed product Python ready")'], {
  env: { ...env, PATH: '', PYTHONPATH: '', PYTHONHOME: '' }, stdio: 'inherit', windowsHide: true, timeout: 60_000,
})
console.log(`TP Cowork: ${product.bundles.length} installed bundles, version ${verifiedVersion}, browser archive and offline Python verified`)
