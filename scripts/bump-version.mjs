/** Bump the authoritative TP Cowork version in root package.json and optionally commit + tag. */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { productRoot } from './package-command.mjs'
import { computeNextVersion, readProductVersion } from './product-version.mjs'

function defaultExec(command, args, cwd) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/**
 * Update root `package.json` to the next product version, optionally creating a release commit and tag.
 * @param {{ root?: string; target?: string; dryRun?: boolean; tag?: boolean; exec?: (command: string, args: string[], cwd: string) => string }} [options]
 * @returns {{ previous: string; next: string; manifestPath: string; dryRun: boolean; tagged: boolean }}
 */
export function bumpProductVersion({ root = productRoot, target, dryRun = false, tag = false, exec = defaultExec } = {}) {
  const previous = readProductVersion(root)
  const next = computeNextVersion(previous, target)
  const manifestPath = join(root, 'package.json')
  if (dryRun) {
    return { previous, next, manifestPath, dryRun: true, tagged: false }
  }
  if (tag) {
    const staged = exec('git', ['diff', '--cached', '--name-only'], root)
    if (staged !== '') {
      throw new Error(`TP Cowork: index has staged changes (${staged.split('\n').join(', ')}); commit or unstage them before --tag`)
    }
    let tagExists = false
    try {
      exec('git', ['rev-parse', '-q', '--verify', `refs/tags/v${next}`], root)
      tagExists = true
    } catch {
      tagExists = false
    }
    if (tagExists) {
      throw new Error(`TP Cowork: tag v${next} already exists`)
    }
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.version = next
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  if (tag) {
    exec('git', ['add', 'package.json'], root)
    exec('git', ['commit', '-m', `chore(release): v${next}`], root)
    exec('git', ['tag', `v${next}`], root)
  }
  return { previous, next, manifestPath, dryRun: false, tagged: tag }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2).filter(arg => arg !== '--'),
    allowPositionals: true,
    options: {
      'dry-run': { type: 'boolean', default: false },
      tag: { type: 'boolean', default: false },
    },
  })
  if (positionals.length > 1) {
    console.error('Usage: npm run version:bump [-- <target-version>] [--dry-run] [--tag]')
    process.exitCode = 1
  } else {
    try {
      const result = bumpProductVersion({ target: positionals[0], dryRun: values['dry-run'], tag: values.tag })
      console.log(`${result.previous} -> ${result.next}${result.dryRun ? ' (dry-run)' : result.tagged ? ` (committed and tagged v${result.next})` : ''}`)
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  }
}
