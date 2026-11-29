import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { bumpProductVersion } from '../bump-version.mjs'
import { computeNextVersion, normalizeProductVersion, readProductVersion, resolveBuildProductVersion } from '../product-version.mjs'

const rootProductVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version

test('reads authoritative TP Cowork product version from root package.json', () => {
  assert.equal(readProductVersion(), rootProductVersion)
})

test('normalizes product versions and rejects malformed inputs or build metadata', () => {
  assert.equal(normalizeProductVersion('0.1.0-rc.68'), '0.1.0-rc.68')
  assert.equal(normalizeProductVersion('v0.1.0-rc.68'), '0.1.0-rc.68')
  assert.equal(normalizeProductVersion('  V1.2.3  '), '1.2.3')
  assert.equal(normalizeProductVersion('0.1.0-rc.68+build1'), undefined)
  assert.equal(normalizeProductVersion('0.1.0\n1.0.0'), undefined)
  assert.equal(normalizeProductVersion('not-a-version'), undefined)
  assert.equal(normalizeProductVersion(''), undefined)
})

test('resolves build product version by precedence without modifying package.json', () => {
  assert.equal(resolveBuildProductVersion({}), rootProductVersion)
  assert.equal(resolveBuildProductVersion({
    TPCOWORK_APP_VERSION: 'v0.1.0-rc.99',
    DSH_DESKTOP_BUILD_VERSION: '0.1.0-rc.68.20261129.1.1',
  }), '0.1.0-rc.99')
  assert.equal(resolveBuildProductVersion({
    DSH_DESKTOP_BUILD_VERSION: '0.1.0-rc.68.20261129.1.1',
  }), '0.1.0-rc.68.20261129.1.1')
  assert.throws(() => resolveBuildProductVersion({ TPCOWORK_APP_VERSION: 'bad+meta' }), /invalid build product version/u)
})

test('computes next rc version or accepts an explicit target', () => {
  assert.equal(computeNextVersion('0.1.0-rc.68'), '0.1.0-rc.69')
  assert.equal(computeNextVersion('0.1.0-rc.68', 'v0.1.0'), '0.1.0')
  assert.throws(() => computeNextVersion('0.1.0'), /pass an explicit target version/u)
  assert.throws(() => computeNextVersion('0.1.0-rc.68', '0.1.0-rc.68'), /matches current version/u)
  assert.throws(() => computeNextVersion('0.1.0-rc.68', 'bad'), /invalid target version/u)
})

test('bumpProductVersion supports dry-run and writes updated version with 2-space formatting', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tp-bump-version-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(root, { recursive: true })
  const manifestPath = join(root, 'package.json')
  const initial = `${JSON.stringify({ name: 'tpcowork-desktop', version: '0.1.0-rc.68', private: true }, null, 2)}\n`
  await writeFile(manifestPath, initial)

  const dry = bumpProductVersion({ root, dryRun: true })
  assert.deepEqual({ previous: dry.previous, next: dry.next, dryRun: dry.dryRun }, {
    previous: '0.1.0-rc.68', next: '0.1.0-rc.69', dryRun: true,
  })
  assert.equal(await readFile(manifestPath, 'utf8'), initial)

  const applied = bumpProductVersion({ root })
  assert.equal(applied.previous, '0.1.0-rc.68')
  assert.equal(applied.next, '0.1.0-rc.69')
  assert.equal(await readFile(manifestPath, 'utf8'), `${JSON.stringify({ name: 'tpcowork-desktop', version: '0.1.0-rc.69', private: true }, null, 2)}\n`)

  const explicit = bumpProductVersion({ root, target: '0.1.0' })
  assert.equal(explicit.next, '0.1.0')
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).version, '0.1.0')
})
