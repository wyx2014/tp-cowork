import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeProductVersion, readProductVersion } from './product-version.mjs'

const EMBEDDED_BUILD_VERSION_PATTERN = /\bbuildVersion\s*=\s*options\s*&&\s*["']buildVersion["']\s+in\s+options\s*\?\s*options\.buildVersion\s*:\s*(?:\(?true\s*\?\s*"([^"]*)"\s*:\s*(?:void 0|undefined)\)?|\(?typeof\s+"[^"]*"\s*===?\s*"string"\s*\?\s*"([^"]*)"\s*:\s*(?:void 0|undefined)\)?|"([^"]*)")/u
const EMBEDDED_PRODUCT_VERSION_PATTERN = /\bproductVersion\s*=\s*options\s*&&\s*["']productVersion["']\s+in\s+options\s*\?\s*options\.productVersion\s*:\s*\(?(?:(?:"([^"]*)"\.trim\(\)\s*\?\s*"([^"]*)"\s*:\s*(?:void 0|undefined))|"([^"]*)")/u

function resolveExpectedVersion(explicit) {
  const candidates = [
    explicit,
    process.env.TPCOWORK_APP_VERSION,
    process.env.DSH_DESKTOP_BUILD_VERSION,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const normalized = normalizeProductVersion(candidate)
      assert.ok(normalized, `TP Cowork: invalid expected packaged version: ${JSON.stringify(candidate)}`)
      return normalized
    }
  }
  const fallback = normalizeProductVersion(readProductVersion())
  assert.ok(fallback, 'TP Cowork: root package.json is missing a valid product version')
  return fallback
}

function readEmbeddedToolboxVersions(toolboxLibDir) {
  assert.ok(existsSync(toolboxLibDir), `TP Cowork: packaged toolbox lib directory is missing: ${toolboxLibDir}`)
  const entries = readdirSync(toolboxLibDir).filter(name => name.endsWith('.js') && name !== 'client.js').sort()
  const candidates = entries.filter(name => {
    const content = readFileSync(join(toolboxLibDir, name), 'utf8')
    return content.includes('DSH_DESKTOP_BUILD_VERSION')
  })
  assert.ok(candidates.length > 0, `TP Cowork: could not find compiled resolveAppVersion bundle in ${toolboxLibDir}`)
  for (const name of candidates) {
    const content = readFileSync(join(toolboxLibDir, name), 'utf8')
    const buildMatch = EMBEDDED_BUILD_VERSION_PATTERN.exec(content)
    if (buildMatch) {
      const buildRaw = buildMatch[1] ?? buildMatch[2] ?? buildMatch[3] ?? ''
      const productMatch = EMBEDDED_PRODUCT_VERSION_PATTERN.exec(content)
      const productRaw = productMatch ? (productMatch[2] ?? productMatch[1] ?? productMatch[3] ?? '') : undefined
      return {
        file: name,
        buildRaw,
        buildNormalized: normalizeProductVersion(buildRaw),
        productRaw,
        productNormalized: productRaw !== undefined ? normalizeProductVersion(productRaw) : undefined,
      }
    }
  }
  throw new Error(`TP Cowork: could not extract embedded __TPCOWORK_BUILD_VERSION__ from ${candidates.join(', ')}`)
}

/** Verify packaged app manifest and embedded toolbox build version match the expected product version. */
export function assertPackagedProductVersion(resources, options = {}) {
  const expectedVersion = resolveExpectedVersion(options.expectedVersion)
  const appManifestPath = join(resources, 'app.asar/package.json')
  const appManifest = JSON.parse(readFileSync(appManifestPath, 'utf8'))
  const actualAppVersion = normalizeProductVersion(appManifest?.version)
  assert.equal(
    actualAppVersion,
    expectedVersion,
    `TP Cowork: packaged app.asar/package.json version (${JSON.stringify(appManifest?.version)}) does not match expected ${expectedVersion}`,
  )
  const bundles = options.bundles
  if (!Array.isArray(bundles) || bundles.includes('@tpcowork/dsh-toolbox')) {
    const toolboxLibDir = join(resources, 'app.asar/dsh/node_modules/@tpcowork/dsh-toolbox/lib')
    const embedded = readEmbeddedToolboxVersions(toolboxLibDir)
    assert.equal(
      embedded.buildNormalized,
      expectedVersion,
      `TP Cowork: packaged toolbox ${embedded.file} embedded build version (${JSON.stringify(embedded.buildRaw)}) does not match expected ${expectedVersion}`,
    )
    if (embedded.productRaw !== undefined) {
      assert.ok(
        embedded.productNormalized,
        `TP Cowork: packaged toolbox ${embedded.file} embedded product version (${JSON.stringify(embedded.productRaw)}) is invalid`,
      )
    }
  }
  return expectedVersion
}
