import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  migrateDefaultWorkspaceMemory,
  migrationMarkerPath,
  type DefaultWorkspaceMigrationRecord,
} from '../src/migration.ts'
import { INDEX_FILE, MemoryStore, memoryRoot } from '../src/store.ts'

const homes: string[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

async function createHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'tpcm-migrate-'))
  homes.push(home)
  return home
}

function recordFor(fromPath = '/docs/deepseek-harness/default-workspace', toPath = '/docs/tpcowork/default-workspace'): DefaultWorkspaceMigrationRecord {
  return {
    fromWorkspaceId: 'ws-legacy',
    fromPath,
    toWorkspaceId: 'ws-new',
    toPath,
    mode: 'archived',
    migratedAt: '2026-12-23T09:00:00.000Z',
  }
}

describe('migrateDefaultWorkspaceMemory', () => {
  it('copies valid fact files, rebuilds clean MEMORY.md, preserves order, and leaves source intact', async () => {
    const home = await createHome()
    const record = recordFor()
    const sourceRoot = memoryRoot(home, record.fromPath)
    const targetRoot = memoryRoot(home, record.toPath)
    const sourceStore = new MemoryStore(sourceRoot)

    await sourceStore.save({ name: 'reply-language', description: 'Prefers Chinese replies', type: 'feedback', body: 'Always reply in Chinese.' }, 'sess-1')
    await sourceStore.save({ name: 'weekly-report', description: 'Weekly report due Friday', type: 'project', body: 'Send on Friday afternoon.' }, 'sess-2')
    await utimes(join(sourceRoot, 'reply-language.md'), 1_700_000_000, 1_700_000_000)
    await utimes(join(sourceRoot, 'weekly-report.md'), 1_700_000_500, 1_700_000_500)

    // Foreign files and symlinks in the legacy memory directory must be ignored.
    await writeFile(join(sourceRoot, 'Notes.md'), 'not a valid slug')
    await writeFile(join(sourceRoot, 'stray.txt'), 'ignore me')
    await writeFile(join(home, 'external.md'), 'outside')
    await symlink(join(home, 'external.md'), join(sourceRoot, 'linked-fact.md'))

    const sourceBefore = {
      reply: await readFile(join(sourceRoot, 'reply-language.md'), 'utf8'),
      weekly: await readFile(join(sourceRoot, 'weekly-report.md'), 'utf8'),
      index: await readFile(join(sourceRoot, INDEX_FILE), 'utf8'),
      entries: (await readdir(sourceRoot)).sort(),
    }

    const result = await migrateDefaultWorkspaceMemory(home, record)
    expect(result.status).toBe('copied')
    expect([...result.copiedFiles].sort()).toEqual(['reply-language.md', 'weekly-report.md'])

    // Target holds only copied valid facts + rebuilt clean MEMORY.md.
    expect((await readdir(targetRoot)).sort()).toEqual([INDEX_FILE, 'reply-language.md', 'weekly-report.md'])
    expect(await readFile(join(targetRoot, 'reply-language.md'), 'utf8')).toBe(sourceBefore.reply)
    expect(await readFile(join(targetRoot, 'weekly-report.md'), 'utf8')).toBe(sourceBefore.weekly)
    expect(await readFile(join(targetRoot, INDEX_FILE), 'utf8')).toBe([
      '- [reply-language](reply-language.md) — Prefers Chinese replies',
      '- [weekly-report](weekly-report.md) — Weekly report due Friday',
      '',
    ].join('\n'))

    const targetStore = new MemoryStore(targetRoot)
    expect(await targetStore.index()).toBe([
      '- [weekly-report](weekly-report.md) — Weekly report due Friday',
      '- [reply-language](reply-language.md) — Prefers Chinese replies',
    ].join('\n'))

    // Source directory was never modified or deleted.
    expect((await readdir(sourceRoot)).sort()).toEqual(sourceBefore.entries)
    expect(await readFile(join(sourceRoot, 'reply-language.md'), 'utf8')).toBe(sourceBefore.reply)
    expect(await readFile(join(sourceRoot, 'weekly-report.md'), 'utf8')).toBe(sourceBefore.weekly)
    expect(await readFile(join(sourceRoot, INDEX_FILE), 'utf8')).toBe(sourceBefore.index)

    // Marker file was written atomically.
    const marker = JSON.parse(await readFile(migrationMarkerPath(home), 'utf8'))
    expect(marker.version).toBe(1)
    expect(Object.keys(marker.entries)).toHaveLength(1)
  })

  it('does not resurrect deleted memories in the new workspace once marked migrated', async () => {
    const home = await createHome()
    const record = recordFor()
    const sourceStore = new MemoryStore(memoryRoot(home, record.fromPath))
    const targetStore = new MemoryStore(memoryRoot(home, record.toPath))

    await sourceStore.save({ name: 'old-pref', description: 'Old preference', type: 'user', body: 'Old.' }, 's1')
    expect((await migrateDefaultWorkspaceMemory(home, record)).status).toBe('copied')
    expect(await targetStore.delete('old-pref')).toBe(true)
    expect(await targetStore.list()).toEqual([])

    const second = await migrateDefaultWorkspaceMemory(home, record)
    expect(second).toEqual({ status: 'skipped-already-migrated', copiedFiles: [] })
    expect(await targetStore.list()).toEqual([])
    expect(await sourceStore.read('old-pref')).toContain('Old.')
  })

  it('never overwrites an existing non-empty target memory directory and records the idempotency marker', async () => {
    const home = await createHome()
    const record = recordFor()
    const sourceStore = new MemoryStore(memoryRoot(home, record.fromPath))
    const targetStore = new MemoryStore(memoryRoot(home, record.toPath))

    await sourceStore.save({ name: 'shared-fact', description: 'Legacy version', type: 'project', body: 'Legacy body.' }, 's1')
    await sourceStore.save({ name: 'only-legacy', description: 'Legacy only', type: 'user', body: 'Legacy only.' }, 's1')
    await targetStore.save({ name: 'shared-fact', description: 'New version', type: 'project', body: 'New body.' }, 's2')

    const result = await migrateDefaultWorkspaceMemory(home, record)
    expect(result).toEqual({ status: 'skipped-target-non-empty', copiedFiles: [] })
    expect(await targetStore.read('shared-fact')).toContain('New body.')
    expect(await targetStore.read('only-legacy')).toBeUndefined()

    // Subsequent runs hit the marker immediately even if target is later emptied.
    await targetStore.delete('shared-fact')
    expect((await migrateDefaultWorkspaceMemory(home, record)).status).toBe('skipped-already-migrated')
  })

  it('copies in-place when the target project directory already exists but has no valid fact files', async () => {
    const home = await createHome()
    const record = recordFor()
    const sourceStore = new MemoryStore(memoryRoot(home, record.fromPath))
    const targetRoot = memoryRoot(home, record.toPath)

    await sourceStore.save({ name: 'team-style', description: 'Concise bullets', type: 'feedback', body: 'Use bullets.' }, 's1')
    await mkdir(targetRoot, { recursive: true })
    await writeFile(join(targetRoot, INDEX_FILE), '')

    const result = await migrateDefaultWorkspaceMemory(home, record)
    expect(result).toEqual({ status: 'copied', copiedFiles: ['team-style.md'] })
    expect(await new MemoryStore(targetRoot).read('team-style')).toContain('Use bullets.')
  })

  it('safely skips missing, empty, invalid-only sources and identical paths', async () => {
    const home = await createHome()
    const record = recordFor()

    // Missing source directory.
    expect(await migrateDefaultWorkspaceMemory(home, record)).toEqual({ status: 'skipped-no-source', copiedFiles: [] })
    expect(await readdir(home)).toEqual([])

    // Source directory with only MEMORY.md and invalid filenames.
    const sourceRoot = memoryRoot(home, record.fromPath)
    await mkdir(sourceRoot, { recursive: true })
    await writeFile(join(sourceRoot, INDEX_FILE), '- [ghost](ghost.md) — Ghost\n')
    await writeFile(join(sourceRoot, 'InvalidName.md'), 'ignored')
    expect(await migrateDefaultWorkspaceMemory(home, record)).toEqual({ status: 'skipped-no-source', copiedFiles: [] })

    // Identical fromPath and toPath.
    expect(await migrateDefaultWorkspaceMemory(home, recordFor('/docs/tpcowork/default-workspace', '/docs/tpcowork/default-workspace')))
      .toEqual({ status: 'skipped-same-root', copiedFiles: [] })

    // Corrupted marker file logs warn and does not block valid migration.
    const logger = { warn: vi.fn() }
    await mkdir(join(home, 'tpcowork'), { recursive: true })
    await writeFile(migrationMarkerPath(home), '{not-valid-json')
    await new MemoryStore(sourceRoot).save({ name: 'recovered', description: 'Recovered fact', type: 'user', body: 'Works.' }, 's1')
    expect((await migrateDefaultWorkspaceMemory(home, record, { logger })).status).toBe('copied')
    expect(logger.warn).toHaveBeenCalled()
  })
})
