/** Unit tests for WorkBuddy-aligned multi-turn rollback, workspace baseline diff, and exclusion rules. */
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { compileExclusionRules, shouldExcludePath } from '../src/rules.ts'
import { buildSessionDirInstruction, loadOrCreateSessionDir, readSessionDir } from '../src/session-dir.ts'
import {
  listSessionSnapshots,
  migrateRemainingSnapshots,
  PendingSessionDeletes,
  restoreTurnSnapshot,
  type TurnMeta,
} from '../src/storage.ts'
import {
  captureBaseline,
  diffWorkspaceToTurn,
  materializeSnapshotFromObject,
} from '../src/workspace.ts'

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('tpcowork-snapshots storage (multi-turn rollback)', () => {
  it('lists saved turns and reverts target turn plus subsequent turns in one pass', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-snapshots-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    await mkdir(workspace, { recursive: true })

    const fileA = join(workspace, 'a.md')
    const fileB = join(workspace, 'b.pptx')
    const fileC = join(workspace, 'c.png')
    // State after turn 3: a.md deleted, b.pptx created in turn 2, c.png created in turn 3
    await writeFile(fileB, 'pptx-v2', 'utf8')
    await writeFile(fileC, 'png-v3', 'utf8')

    const sessionId = 'session-multi'
    const metaDir = join(snapshotsRoot, sessionId, '.modify_backup_meta')
    const snap2Dir = join(snapshotsRoot, sessionId, 'modify_backup_v2', 'commits', '2', 'snapshots')
    const snap3Dir = join(snapshotsRoot, sessionId, 'modify_backup_v2', 'commits', '3', 'snapshots')
    await mkdir(metaDir, { recursive: true })
    await mkdir(snap2Dir, { recursive: true })
    await mkdir(snap3Dir, { recursive: true })

    await writeFile(join(snap2Dir, 'aaa11111.a.md'), 'a-v1', 'utf8')
    await writeFile(join(snap3Dir, 'bbb22222.a.md'), 'a-v2', 'utf8')

    // Turn 1 created a.md
    await writeFile(join(metaDir, '1.json'), JSON.stringify({
      sessionId,
      turn: 1,
      updatedAt: '2026-12-22T12:00:00.000Z',
      entries: { [fileA]: { path: fileA, kind: 'absent', capturedAt: '2026-12-22T12:00:00.000Z' } },
    } satisfies TurnMeta))

    // Turn 2 modified a.md (v1 -> v2) and created b.pptx
    await writeFile(join(metaDir, '2.json'), JSON.stringify({
      sessionId,
      turn: 2,
      updatedAt: '2026-12-22T12:01:00.000Z',
      entries: {
        [fileA]: {
          path: fileA,
          kind: 'file',
          snapshotFile: 'aaa11111.a.md',
          sha1: 'aaa1111100000000000000000000000000000000',
          size: 4,
          capturedAt: '2026-12-22T12:01:00.000Z',
        },
        [fileB]: { path: fileB, kind: 'absent', capturedAt: '2026-12-22T12:01:00.000Z' },
      },
    } satisfies TurnMeta))

    // Turn 3 deleted a.md (was v2) and created c.png
    await writeFile(join(metaDir, '3.json'), JSON.stringify({
      sessionId,
      turn: 3,
      updatedAt: '2026-12-22T12:02:00.000Z',
      entries: {
        [fileA]: {
          path: fileA,
          kind: 'file',
          snapshotFile: 'bbb22222.a.md',
          sha1: 'bbb2222200000000000000000000000000000000',
          size: 4,
          capturedAt: '2026-12-22T12:02:00.000Z',
        },
        [fileC]: { path: fileC, kind: 'absent', capturedAt: '2026-12-22T12:02:00.000Z' },
      },
    } satisfies TurnMeta))

    const listed = await listSessionSnapshots(snapshotsRoot, sessionId)
    expect(listed.map(item => item.turn)).toEqual([1, 2, 3])

    // Roll back to before turn 2 -> restores a.md to v1, removes b.pptx & c.png,
    // hides turns 2 & 3 from list(), while keeping commits/ and archiving V2 into file-history/.
    const r2 = await restoreTurnSnapshot(snapshotsRoot, sessionId, 2)
    expect(r2.restored).toEqual([fileA])
    expect(r2.removed.sort()).toEqual([fileB, fileC].sort())
    expect(r2.revertedTurns).toEqual([2, 3])
    expect(await readFile(fileA, 'utf8')).toBe('a-v1')
    await expect(stat(fileB)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(fileC)).rejects.toMatchObject({ code: 'ENOENT' })

    const remainingAfter2 = await listSessionSnapshots(snapshotsRoot, sessionId)
    expect(remainingAfter2.map(item => item.turn)).toEqual([1])

    // Snapshot commits remain on disk (matching WorkBuddy).
    expect(await readFile(join(snap2Dir, 'aaa11111.a.md'), 'utf8')).toBe('a-v1')
    expect(await readFile(join(snap3Dir, 'bbb22222.a.md'), 'utf8')).toBe('a-v2')

    // Reverted metadata moved into .modify_backup_meta/reverted/.
    const revertedMetaFiles = await readdir(join(metaDir, 'reverted'))
    expect(revertedMetaFiles.filter(name => name.startsWith('2.')).length).toBe(1)
    expect(revertedMetaFiles.filter(name => name.startsWith('3.')).length).toBe(1)

    // Pre-rollback copies (b.pptx and c.png) archived under <sessionDir>/file-history/.
    const historyDir = join(snapshotsRoot, sessionId, 'file-history')
    const historyFiles = await readdir(historyDir)
    const archivedB = historyFiles.find(name => name.endsWith('.b.pptx'))
    const archivedC = historyFiles.find(name => name.endsWith('.c.png'))
    expect(archivedB).toBeDefined()
    expect(archivedC).toBeDefined()
    expect(await readFile(join(historyDir, archivedB!), 'utf8')).toBe('pptx-v2')
    expect(await readFile(join(historyDir, archivedC!), 'utf8')).toBe('png-v3')

    // Roll back to before turn 1 -> deletes a.md and archives a-v1 into file-history/.
    const r1 = await restoreTurnSnapshot(snapshotsRoot, sessionId, 1)
    expect(r1.removed).toEqual([fileA])
    expect(r1.revertedTurns).toEqual([1])
    await expect(stat(fileA)).rejects.toMatchObject({ code: 'ENOENT' })
    const historyAfter1 = await readdir(historyDir)
    const archivedA = historyAfter1.find(name => name.endsWith('.a.md'))
    expect(archivedA).toBeDefined()
    expect(await readFile(join(historyDir, archivedA!), 'utf8')).toBe('a-v1')
  })

  it('migrates earlier turn snapshots to forked replacement session and queues pending deletes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-snapshots-migrate-'))
    tempDirs.push(root)
    const snapshotsRoot = join(root, 'snapshots')
    const oldId = 'session-old'
    const newId = 'session-new'
    const fileA = join(root, 'a.md')

    const oldMetaDir = join(snapshotsRoot, oldId, '.modify_backup_meta')
    const oldCommit1 = join(snapshotsRoot, oldId, 'modify_backup_v2', 'commits', '1', 'snapshots')
    const oldObj = join(snapshotsRoot, oldId, 'objects', 'ab')
    await mkdir(oldMetaDir, { recursive: true })
    await mkdir(oldCommit1, { recursive: true })
    await mkdir(oldObj, { recursive: true })
    await writeFile(join(oldCommit1, 'ab123456.a.md'), 'old-content', 'utf8')
    await writeFile(join(oldObj, 'ab123456'), 'old-content', 'utf8')
    await writeFile(join(oldMetaDir, '1.json'), JSON.stringify({
      sessionId: oldId,
      turn: 1,
      updatedAt: '2026-12-23T00:00:00.000Z',
      entries: {
        [fileA]: {
          path: fileA,
          kind: 'file',
          snapshotFile: 'ab123456.a.md',
          sha1: 'ab123456',
          size: 11,
          capturedAt: '2026-12-23T00:00:00.000Z',
        },
      },
    } satisfies TurnMeta))

    const count = await migrateRemainingSnapshots(snapshotsRoot, oldId, newId, 2)
    expect(count).toBe(1)

    const listedNew = await listSessionSnapshots(snapshotsRoot, newId)
    expect(listedNew.map(item => item.turn)).toEqual([1])
    expect(await readFile(join(snapshotsRoot, newId, 'modify_backup_v2', 'commits', '1', 'snapshots', 'ab123456.a.md'), 'utf8')).toBe('old-content')
    expect(await readFile(join(snapshotsRoot, newId, 'objects', 'ab', 'ab123456'), 'utf8')).toBe('old-content')

    const pending = new PendingSessionDeletes(join(root, 'pending.json'))
    expect([...await pending.list()]).toEqual([])
    await pending.add(oldId)
    await pending.add(oldId)
    expect([...await pending.list()]).toEqual([oldId])
    await pending.replace([])
    expect([...await pending.list()]).toEqual([])
  })

  it('allocates idempotent per-session timestamped subdirs and migrates session-dir.json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-snapshots-sdir-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    await mkdir(workspace, { recursive: true })

    const fixedNow = new Date(2026, 11, 23, 16, 15, 1)
    const rec1 = await loadOrCreateSessionDir(snapshotsRoot, 'session-a', workspace, fixedNow)
    expect(rec1.folderName).toBe('2026_12_23_16-15-01')
    expect((await stat(rec1.sessionDir)).isDirectory()).toBe(true)
    expect(await readSessionDir(snapshotsRoot, 'session-a')).toBe(rec1.sessionDir)
    expect(await readSessionDir(snapshotsRoot, 'session-missing')).toBeNull()

    // Calling again for the same session returns the exact same directory.
    const rec1Again = await loadOrCreateSessionDir(snapshotsRoot, 'session-a', workspace, new Date(2026, 11, 23, 16, 20, 0))
    expect(rec1Again.sessionDir).toBe(rec1.sessionDir)

    // Another session at the same second gets a -2 suffix.
    const rec2 = await loadOrCreateSessionDir(snapshotsRoot, 'session-b', workspace, fixedNow)
    expect(rec2.folderName).toBe('2026_12_23_16-15-01-2')
    expect(buildSessionDirInstruction(rec1)).toContain(rec1.sessionDir)

    // Migrating snapshots copies session-dir.json to the forked replacement session
    // even when .modify_backup_meta does not exist yet (pure-conversation turns).
    await migrateRemainingSnapshots(snapshotsRoot, 'session-a', 'session-a-fork', 2)
    const recFork = await loadOrCreateSessionDir(snapshotsRoot, 'session-a-fork', workspace)
    expect(recFork.sessionDir).toBe(rec1.sessionDir)
  })

  it('isolates concurrent sessions in the same workspace and excludes sibling timestamp subdirs on root scans', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-snapshots-iso-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    await mkdir(workspace, { recursive: true })

    const recA = await loadOrCreateSessionDir(snapshotsRoot, 'session-a', workspace, new Date(2026, 11, 24, 11, 9, 24))
    const recB = await loadOrCreateSessionDir(snapshotsRoot, 'session-b', workspace, new Date(2026, 11, 24, 11, 11, 0))
    const test1 = join(recA.sessionDir, 'test1.md')
    const sysDate = join(recB.sessionDir, '系统日期.md')
    await writeFile(test1, 'v1', 'utf8')

    const objectsA = join(snapshotsRoot, 'session-a', 'objects')
    const baseRules = compileExclusionRules({ excludeRoots: [snapshotsRoot] })
    const opts = { maxBytes: 1024 * 1024, maxFiles: 100 }

    // Session A scans only its own sessionDir, not the shared workspace root.
    const startA = await captureBaseline(recA.sessionDir, undefined, objectsA, baseRules, opts)
    // Meanwhile session B creates a file in its own folder, and session A modifies test1.md.
    await writeFile(sysDate, '2026-12-24', 'utf8')
    await writeFile(test1, 'v2', 'utf8')

    const diffA = await diffWorkspaceToTurn(recA.sessionDir, startA.baseline, objectsA, baseRules, opts)
    expect(diffA.changes.map(item => item.path)).toEqual([test1])

    // Legacy root scan (sessionSubdir disabled) excludes sibling timestamped session subdirs.
    const rootRules = compileExclusionRules({
      excludeRoots: [snapshotsRoot],
      excludeTimestampSubdirsOf: workspace,
    })
    expect(shouldExcludePath(sysDate, workspace, rootRules)).toBe(true)
    expect(shouldExcludePath(join(workspace, 'root-note.md'), workspace, rootRules)).toBe(false)
  })
})

describe('tpcowork-snapshots workspace baseline diff', () => {
  it('captures external script creates, modifications, and deletions and restores them', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-snapshots-ws-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    const sessionId = 'session-ws'
    const sessionDir = join(snapshotsRoot, sessionId)
    const objectsDir = join(sessionDir, 'objects')
    const metaDir = join(sessionDir, '.modify_backup_meta')
    const snapDir = join(sessionDir, 'modify_backup_v2', 'commits', '1', 'snapshots')
    await mkdir(join(workspace, 'out'), { recursive: true })
    await mkdir(metaDir, { recursive: true })

    const deck = join(workspace, 'out', 'deck.pptx')
    const oldTxt = join(workspace, 'old.txt')
    const slide2 = join(workspace, 'out', 'slide02.png')
    await writeFile(deck, 'original-deck-bytes', 'utf8')
    await writeFile(oldTxt, 'to-be-deleted', 'utf8')

    const rules = compileExclusionRules({ excludeRoots: [snapshotsRoot] })
    const opts = { maxBytes: 1024 * 1024, maxFiles: 100 }

    const start = await captureBaseline(workspace, undefined, objectsDir, rules, opts)
    expect(start.truncated).toBe(false)

    // Simulate external Python/Shell mutations bypassing fs/write-intent
    await writeFile(deck, 'modified-deck-bytes-v2', 'utf8')
    await writeFile(slide2, 'new-png-bytes', 'utf8')
    await rm(oldTxt)

    const diff = await diffWorkspaceToTurn(workspace, start.baseline, objectsDir, rules, opts)
    expect(diff.truncated).toBe(false)
    expect(diff.changes.length).toBe(3)

    const entries: TurnMeta['entries'] = {}
    for (const change of diff.changes) {
      if (change.kind === 'absent') {
        entries[change.path] = { path: change.path, kind: 'absent', capturedAt: '2026-12-22T12:00:00.000Z' }
      } else {
        const snapshotFile = await materializeSnapshotFromObject(objectsDir, change.sha1, snapDir, change.path)
        entries[change.path] = {
          path: change.path,
          kind: 'file',
          snapshotFile,
          sha1: change.sha1,
          size: change.size,
          capturedAt: '2026-12-22T12:00:00.000Z',
        }
      }
    }
    await writeFile(join(metaDir, '1.json'), JSON.stringify({
      sessionId,
      turn: 1,
      cwd: workspace,
      updatedAt: '2026-12-22T12:00:00.000Z',
      entries,
    } satisfies TurnMeta))

    const res = await restoreTurnSnapshot(snapshotsRoot, sessionId, 1)
    expect(res.restored.sort()).toEqual([deck, oldTxt].sort())
    expect(res.removed).toEqual([slide2])
    expect(await readFile(deck, 'utf8')).toBe('original-deck-bytes')
    expect(await readFile(oldTxt, 'utf8')).toBe('to-be-deleted')
    await expect(stat(slide2)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('excludes dependency/cache dirs, oversized files, and truncates over maxFiles', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-snapshots-rules-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    const objectsDir = join(snapshotsRoot, 's', 'objects')

    await mkdir(join(workspace, 'node_modules', 'pkg'), { recursive: true })
    await mkdir(join(workspace, '.git', 'objects'), { recursive: true })
    await mkdir(join(workspace, '__pycache__'), { recursive: true })
    await mkdir(join(workspace, 'dist'), { recursive: true })
    await writeFile(join(workspace, 'node_modules', 'pkg', 'index.js'), 'skip', 'utf8')
    await writeFile(join(workspace, '.git', 'objects', 'ab'), 'skip', 'utf8')
    await writeFile(join(workspace, '__pycache__', 'mod.pyc'), 'skip', 'utf8')
    await writeFile(join(workspace, 'dist', 'report.pptx'), 'keep', 'utf8')
    await writeFile(join(workspace, 'big.bin'), 'x'.repeat(2048), 'utf8')
    await writeFile(join(workspace, 'small.txt'), 'ok', 'utf8')
    await writeFile(join(workspace, 'temp.log'), 'skip-glob', 'utf8')

    const rules = compileExclusionRules({ excludeRoots: [snapshotsRoot], excludePatterns: ['*.log'] })
    expect(shouldExcludePath(join(workspace, 'dist', 'report.pptx'), workspace, rules)).toBe(false)
    expect(shouldExcludePath(join(workspace, 'node_modules', 'pkg', 'index.js'), workspace, rules)).toBe(true)
    expect(shouldExcludePath(join(workspace, 'temp.log'), workspace, rules)).toBe(true)

    const result = await captureBaseline(workspace, undefined, objectsDir, rules, { maxBytes: 1024, maxFiles: 100 })
    expect(result.truncated).toBe(false)
    expect([...result.baseline.keys()].sort()).toEqual([
      join(workspace, 'dist', 'report.pptx'),
      join(workspace, 'small.txt'),
    ].sort())
    expect(result.skippedLarge).toEqual([join(workspace, 'big.bin')])

    const truncated = await captureBaseline(workspace, undefined, objectsDir, rules, { maxBytes: 1024, maxFiles: 2 })
    expect(truncated.truncated).toBe(true)
  })
})
