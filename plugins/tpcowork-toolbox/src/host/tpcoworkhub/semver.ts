/** Standard SemVer 2.0.0 parsing and comparison including prerelease identifiers (e.g. `-rc.84`). */

export interface ParsedSemVer {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

const SEMVER_PATTERN = /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
const NUMERIC_IDENTIFIER = /^(?:0|[1-9]\d*)$/u

/** Parse a SemVer 2.0.0 string (with optional leading `v`/`V`); returns null when invalid. */
export function parseSemVer(raw: string): ParsedSemVer | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 128) return null
  const match = SEMVER_PATTERN.exec(trimmed)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  const prereleaseRaw = match[4]
  const prerelease: (number | string)[] = []
  if (prereleaseRaw !== undefined) {
    for (const part of prereleaseRaw.split('.')) {
      if (!part) return null
      if (/^\d+$/u.test(part)) {
        if (!NUMERIC_IDENTIFIER.test(part)) return null
        const numeric = Number(part)
        if (!Number.isSafeInteger(numeric)) return null
        prerelease.push(numeric)
      } else {
        prerelease.push(part)
      }
    }
  }
  return { major, minor, patch, prerelease }
}

/** Compare two parsed SemVer values (-1 if left < right, 0 if equal, 1 if left > right). */
export function compareParsedSemVer(left: ParsedSemVer, right: ParsedSemVer): -1 | 0 | 1 {
  if (left.major !== right.major) return left.major < right.major ? -1 : 1
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1

  const leftPre = left.prerelease
  const rightPre = right.prerelease
  if (leftPre.length === 0 && rightPre.length === 0) return 0
  if (leftPre.length === 0) return 1
  if (rightPre.length === 0) return -1

  const shared = Math.min(leftPre.length, rightPre.length)
  for (let index = 0; index < shared; index++) {
    const a = leftPre[index]!
    const b = rightPre[index]!
    if (a === b) continue
    if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : 1
    // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric identifiers.
    if (typeof a === 'number') return -1
    if (typeof b === 'number') return 1
    return a < b ? -1 : 1
  }
  if (leftPre.length === rightPre.length) return 0
  return leftPre.length < rightPre.length ? -1 : 1
}

/** Compare two SemVer strings; returns null if either version cannot be parsed. */
export function tryCompareSemVer(left: string, right: string): -1 | 0 | 1 | null {
  const a = parseSemVer(left)
  const b = parseSemVer(right)
  if (!a || !b) return null
  return compareParsedSemVer(a, b)
}

/** Compare two SemVer strings; throws when either input is not a valid SemVer 2.0.0 string. */
export function compareSemVer(left: string, right: string): -1 | 0 | 1 {
  const result = tryCompareSemVer(left, right)
  if (result === null) throw new Error(`Invalid SemVer comparison: '${left}' vs '${right}'`)
  return result
}

/** Return true iff both versions are valid SemVer and `candidate` is strictly newer than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  return tryCompareSemVer(candidate, current) === 1
}
