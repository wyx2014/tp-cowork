/** Shared TP Cowork product version helpers backed by root package.json. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { productRoot } from './package-command.mjs'

export const SEMVER_NO_BUILD_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u
const RC_VERSION_PATTERN = /^(\d+\.\d+\.\d+)-rc\.(\d+)$/u

/**
 * Normalize a product version string, stripping an optional leading `v`/`V` and rejecting build metadata or newlines.
 * @param {unknown} raw - Candidate version string.
 * @returns {string | undefined} Normalized semver string, or undefined when invalid.
 */
export function normalizeProductVersion(raw) {
  if (typeof raw !== 'string') return undefined
  if (/[\r\n]/u.test(raw)) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('+')) return undefined
  const stripped = trimmed.replace(/^[vV](?=\d)/u, '')
  return SEMVER_NO_BUILD_PATTERN.test(stripped) ? stripped : undefined
}

/**
 * Read and validate the authoritative TP Cowork product version from root `package.json`.
 * @param {string} [root=productRoot] - Product repository directory.
 * @returns {string} Validated semver version from `package.json`.
 */
export function readProductVersion(root = productRoot) {
  const manifestPath = join(root, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const normalized = normalizeProductVersion(manifest?.version)
  if (normalized === undefined) {
    throw new Error(`TP Cowork: invalid or missing version in ${manifestPath}: ${JSON.stringify(manifest?.version)}`)
  }
  return normalized
}

/**
 * Resolve the product version for a plugin or build run from environment overrides or `package.json`.
 * @param {NodeJS.ProcessEnv} [environment=process.env] - Build or launch environment.
 * @param {string} [root=productRoot] - Product repository directory.
 * @returns {string} Effective product version.
 */
export function resolveBuildProductVersion(environment = process.env, root = productRoot) {
  for (const candidate of [environment.TPCOWORK_APP_VERSION, environment.DSH_DESKTOP_BUILD_VERSION]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      const normalized = normalizeProductVersion(candidate)
      if (normalized === undefined) {
        throw new Error(`TP Cowork: invalid build product version ${JSON.stringify(candidate)}`)
      }
      return normalized
    }
  }
  return readProductVersion(root)
}

/**
 * Compute the next TP Cowork release version from the current version and optional explicit target.
 * @param {string} current - Current product version.
 * @param {string} [explicitTarget] - Optional explicit target version.
 * @returns {string} Next semver version.
 */
export function computeNextVersion(current, explicitTarget) {
  const normalizedCurrent = normalizeProductVersion(current)
  if (normalizedCurrent === undefined) {
    throw new Error(`TP Cowork: invalid current version ${JSON.stringify(current)}`)
  }
  if (explicitTarget !== undefined) {
    const normalizedTarget = normalizeProductVersion(explicitTarget)
    if (normalizedTarget === undefined) {
      throw new Error(`TP Cowork: invalid target version ${JSON.stringify(explicitTarget)}`)
    }
    if (normalizedTarget === normalizedCurrent) {
      throw new Error(`TP Cowork: target version matches current version ${normalizedCurrent}`)
    }
    return normalizedTarget
  }
  const match = RC_VERSION_PATTERN.exec(normalizedCurrent)
  if (!match) {
    throw new Error(`TP Cowork: current version ${normalizedCurrent} is not an -rc.<N> prerelease; pass an explicit target version (e.g. npm run version:bump -- 0.1.1-rc.1)`)
  }
  return `${match[1]}-rc.${String(Number(match[2]) + 1)}`
}
