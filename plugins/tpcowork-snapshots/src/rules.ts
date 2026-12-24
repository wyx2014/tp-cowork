/** Exclusion rules and size/count limits aligned with WorkBuddy `modify_backup` defaults. */
import { isAbsolute, relative, resolve, sep } from 'node:path'

export const DEFAULT_THRESHOLD_MB = 100
export const DEFAULT_MAX_WORKSPACE_FILES = 5000

/** Matches per-session timestamped output directories (`YYYY_MM_DD_HH-mm-ss[-N]`). */
export const SESSION_SUBDIR_PATTERN = /^\d{4}_\d{2}_\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?$/

/** Directory names skipped everywhere in the workspace tree. */
export const DEFAULT_EXCLUDE_DIRS: readonly string[] = [
  'node_modules',
  '.git',
  '.githooks',
  '.pnpm-store',
  '.venv',
  '.tox',
  '.nox',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.parcel-cache',
  '.turbo',
  '.vite',
  '.vite-temp',
  '.sass-cache',
  '.dart_tool',
  '.gradle',
  '.cxx',
  '.externalNativeBuild',
  '.vs',
  '.cache',
  '$RECYCLE.BIN',
  'System Volume Information',
]

export interface ExclusionRules {
  excludeDirs: Set<string>
  excludeRoots: string[]
  patterns: RegExp[]
  /** When scanning a shared workspace root directly, skip direct child timestamped session dirs. */
  excludeTimestampSubdirsOf?: string | undefined
}

const isWin32 = process.platform === 'win32'

/** Normalize a filesystem path into a deduplication key (case-insensitive on Windows). */
export function normalizePathKey(target: string): string {
  const abs = resolve(target)
  return isWin32 ? abs.toLowerCase() : abs
}

export function isPathInside(candidate: string, root: string): boolean {
  const normCandidate = normalizePathKey(candidate)
  const normRoot = normalizePathKey(root)
  if (normCandidate === normRoot) return true
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`
  return normCandidate.startsWith(prefix)
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replace(/\\/g, '/')
  let source = ''
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      source += `\\${ch}`
    } else {
      source += ch
    }
  }
  return new RegExp(`^${source}$`, isWin32 ? 'i' : '')
}

export function compileExclusionRules(options: {
  excludeRoots?: readonly string[]
  excludePatterns?: readonly string[]
  excludeTimestampSubdirsOf?: string | undefined
}): ExclusionRules {
  const excludeDirs = new Set(DEFAULT_EXCLUDE_DIRS.map(d => (isWin32 ? d.toLowerCase() : d)))
  const excludeRoots = (options.excludeRoots ?? []).filter(Boolean).map(root => resolve(root))
  const patterns: RegExp[] = []

  for (const raw of options.excludePatterns ?? []) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (isAbsolute(trimmed)) {
      excludeRoots.push(resolve(trimmed))
      continue
    }
    patterns.push(globToRegExp(trimmed))
  }

  return {
    excludeDirs,
    excludeRoots,
    patterns,
    ...(options.excludeTimestampSubdirsOf !== undefined
      ? { excludeTimestampSubdirsOf: resolve(options.excludeTimestampSubdirsOf) }
      : {}),
  }
}

/**
 * Check whether a file or directory should be excluded from backup/scanning.
 * @param absPath - absolute filesystem path.
 * @param cwd - optional workspace root used to derive relative POSIX paths for glob matching.
 * @param rules - compiled exclusion rules.
 */
export function shouldExcludePath(absPath: string, cwd: string | undefined, rules: ExclusionRules): boolean {
  for (const root of rules.excludeRoots) {
    if (isPathInside(absPath, root)) return true
  }

  if (
    rules.excludeTimestampSubdirsOf !== undefined
    && isPathInside(absPath, rules.excludeTimestampSubdirsOf)
  ) {
    const relFromRoot = relative(rules.excludeTimestampSubdirsOf, absPath)
    const firstSeg = relFromRoot.split(/[\\/]+/).find(Boolean)
    if (firstSeg !== undefined && SESSION_SUBDIR_PATTERN.test(firstSeg)) return true
  }

  const rel = cwd !== undefined && isPathInside(absPath, cwd) ? relative(cwd, absPath) : absPath
  const segments = rel.split(/[\\/]+/).filter(Boolean)
  for (const seg of segments) {
    const key = isWin32 ? seg.toLowerCase() : seg
    if (rules.excludeDirs.has(key)) return true
  }

  const posixRel = rel.replace(/\\/g, '/')
  for (const pattern of rules.patterns) {
    if (pattern.test(posixRel)) return true
    if (segments.length > 0 && pattern.test(segments[segments.length - 1]!)) return true
  }
  return false
}
