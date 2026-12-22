/** Unit tests for snapshot listing and turn rollback (file restore & absent file removal). */
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listSessionSnapshots, restoreTurnSnapshot } from '../src/storage.ts'

const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('tpcowork-snapshots storage', () => {
  it('lists saved turns and restores both modified and newly created files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-snapshots-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    await mkdir(workspace, { recursive: true })

    const targetFile = join(workspace, 'test-doc.md')
    await writeFile(targetFile, '第二版内容', 'utf8')

    const sessionId = 'session-demo'
    const metaDir = join(snapshotsRoot, sessionId, '.modify_backup_meta')
    const snap2Dir = join(snapshotsRoot, sessionId, 'modify_backup_v2', 'commits', '2', 'snapshots')
    await mkdir(metaDir, { recursive: true })
    await mkdir(snap2Dir, { recursive: true })
    await writeFile(join(snap2Dir, 'd0e464e0.test-doc.md'), '第一版内容', 'utf8')

    await writeFile(join(metaDir, '1.json'), JSON.stringify({
      sessionId,
      turn: 1,
      updatedAt: '2026-12-22T12:00:00.000Z',
      entries: { [targetFile]: { path: targetFile, kind: 'absent', capturedAt: '2026-12-22T12:00:00.000Z' } },
    }))
    await writeFile(join(metaDir, '2.json'), JSON.stringify({
      sessionId,
      turn: 2,
      updatedAt: '2026-12-22T12:01:00.000Z',
      entries: {
        [targetFile]: {
          path: targetFile,
          kind: 'file',
          snapshotFile: 'd0e464e0.test-doc.md',
          sha1: 'd0e464e000000000000000000000000000000000',
          size: 15,
          capturedAt: '2026-12-22T12:01:00.000Z',
        },
      },
    }))

    const listed = await listSessionSnapshots(snapshotsRoot, sessionId)
    expect(listed.map(item => item.turn)).toEqual([1, 2])
    expect(listed[1]!.files).toEqual([{ path: targetFile, name: 'test-doc.md', kind: 'file', size: 15 }])

    // Roll back turn 2 -> restores "第一版内容"
    const r2 = await restoreTurnSnapshot(snapshotsRoot, sessionId, 2)
    expect(r2).toEqual({ restored: [targetFile], removed: [] })
    expect(await readFile(targetFile, 'utf8')).toBe('第一版内容')

    // Roll back turn 1 -> deletes file that was absent before turn 1
    const r1 = await restoreTurnSnapshot(snapshotsRoot, sessionId, 1)
    expect(r1).toEqual({ restored: [], removed: [targetFile] })
    await expect(stat(targetFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
