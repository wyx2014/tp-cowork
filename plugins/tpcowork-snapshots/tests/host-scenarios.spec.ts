/** End-to-end Host lifecycle integration tests covering all 5 manual verification scenarios. */
import { EventEmitter } from 'node:events'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, SnapshotsService, type Config } from '../src/host.ts'
import { readSessionDir } from '../src/session-dir.ts'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface FakeSession {
  id: string
  header: { id: string; cwd: string; origin?: string; delegationDepth?: number }
  events: Array<{ seq: number; type: string; data: Record<string, unknown> }>
  snapshotEvents(): Array<{ seq: number; type: string; data: Record<string, unknown> }>
}

function createFakeHostHarness(workspacePath: string, snapshotsRoot: string) {
  const emitter = new EventEmitter()
  const sessionsById = new Map<string, FakeSession>()
  const archivedSessions: string[] = []
  const detachedSessions: Array<{ workspaceId: string; sessionId: string }> = []
  const removedEmits: string[] = []
  const renamedSessions: Array<{ sessionId: string; title: string }> = []
  const forkedCalls: Array<{ sessionId: string; atSeq: number; newSessionId: string }> = []
  let forkCounter = 0

  const workspace = {
    id: 'ws-test',
    path: workspacePath,
    sessionIds: [] as string[],
    async detachSession(sessionId: string) {
      this.sessionIds = this.sessionIds.filter(id => id !== sessionId)
      detachedSessions.push({ workspaceId: this.id, sessionId })
    },
  }

  const services: Record<string, unknown> = {
    typert: { register() {} },
    fs: { processPath: (target: { path?: string } | string) => resolve(typeof target === 'string' ? target : target.path ?? '') },
    workspaceRegistry: {
      list: () => [workspace],
      async archiveSession(sessionId: string) {
        archivedSessions.push(sessionId)
      },
    },
    sessionQuery: {
      async observeSession(sessionId: string) {
        const session = sessionsById.get(sessionId)
        if (!session) throw new Error(`Session not found: ${sessionId}`)
        return {
          header: session.header,
          events: session.events,
          projections: { values: { title: `Title-${sessionId}` } },
          [Symbol.dispose]() {},
        }
      },
    },
    sessionController: {
      async fork(req: { sessionId: string; atSeq: number }) {
        forkCounter += 1
        const newSessionId = `${req.sessionId}-fork-${forkCounter}`
        const src = sessionsById.get(req.sessionId)!
        const forked: FakeSession = {
          id: newSessionId,
          header: { id: newSessionId, cwd: src.header.cwd },
          events: src.events.filter(e => e.seq <= req.atSeq),
          snapshotEvents() { return this.events },
        }
        sessionsById.set(newSessionId, forked)
        workspace.sessionIds.push(newSessionId)
        forkedCalls.push({ sessionId: req.sessionId, atSeq: req.atSeq, newSessionId })
        return { sessionId: newSessionId }
      },
      async rename(req: { sessionId: string; title: string }) {
        renamedSessions.push(req)
        return { title: req.title, seq: 1 }
      },
    },
    sessions: {
      get: (id: string) => sessionsById.get(id),
    },
    sessionPersistence: {
      async stat() { return undefined },
      async delete() { return true },
    },
  }

  let serviceInstance: SnapshotsService | undefined
  const handlers: Record<string, Array<(...args: unknown[]) => unknown>> = {}

  const ctx: Record<string, unknown> = {
    logger: { info() {}, warn() {} },
    fs: services.fs,
    reflect: {
      provide() {},
      get: (name: string) => services[name],
    },
    effect: (fn: () => void) => { fn(); return () => {} },
    get: (name: string) => services[name],
    inject: (_deps: string[], cb: (subCtx: Record<string, unknown>) => void) => {
      cb({
        plugin: (Ctor: typeof SnapshotsService, opts: { rootDir: string; onRestored: (s: string, t: number) => void }) => {
          serviceInstance = new Ctor(ctx as never, opts)
        },
      })
    },
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      handlers[event] ??= []
      handlers[event]!.push(fn)
      emitter.on(event, fn as never)
      return () => emitter.off(event, fn as never)
    },
    emit: (event: string, ...args: unknown[]) => {
      if (event === 'api-session/removed' && typeof args[0] === 'string') {
        removedEmits.push(args[0])
      }
      emitter.emit(event, ...args)
    },
    typert: services.typert,
  }

  const config: Config = {
    enabled: true,
    rootDir: snapshotsRoot,
    sessionSubdir: true,
    captureWorkspace: true,
    thresholdMb: 100,
    maxWorkspaceFiles: 5000,
    excludePatterns: [],
  }
  apply(ctx as never, config)

  const createSession = (id: string): FakeSession => {
    const session: FakeSession = {
      id,
      header: { id, cwd: workspacePath },
      events: [],
      snapshotEvents() { return this.events },
    }
    sessionsById.set(id, session)
    workspace.sessionIds.push(id)
    return session
  }

  const emitSessionEvent = (session: FakeSession, type: string, data: Record<string, unknown>) => {
    const seq = session.events.length
    const event = { seq, type, data }
    session.events.push(event)
    for (const fn of handlers['session/event'] ?? []) fn(session, event)
  }

  const runPreStep = async (session: FakeSession) => {
    let decision: { kind: string; handledLocally: boolean; messages: unknown[] } = {
      kind: 'continue',
      handledLocally: false,
      messages: [{ role: 'user', content: 'hi' }],
    }
    const controller = new AbortController()
    for (const fn of handlers['agent/pre-step'] ?? []) {
      decision = await (fn({ agent: { session }, messages: decision.messages, step: 1, signal: controller.signal }, async () => decision) as Promise<typeof decision>)
    }
    return decision
  }

  const simulateWriteTool = async (session: FakeSession, filePath: string, content: string) => {
    const exec = { agent: { session } }
    for (const fn of handlers['tools/pre-execute'] ?? []) {
      await fn(exec, async () => undefined)
    }
    for (const fn of handlers['fs/write-intent'] ?? []) {
      await fn({ path: filePath }, exec, async () => undefined)
    }
    await writeFile(filePath, content, 'utf8')
  }

  const waitBaseline = async (session: FakeSession) => {
    const exec = { agent: { session } }
    for (const fn of handlers['tools/pre-execute'] ?? []) {
      await fn(exec, async () => undefined)
    }
  }

  const stopTurn = async (session: FakeSession, turn: number) => {
    for (const fn of handlers['agent/turn-stopping'] ?? []) {
      await fn({ agent: { session }, turn })
    }
    emitSessionEvent(session, 'turn/end', { turn })
  }

  return {
    get service() { return serviceInstance! },
    workspace,
    archivedSessions,
    detachedSessions,
    removedEmits,
    renamedSessions,
    forkedCalls,
    createSession,
    emitSessionEvent,
    runPreStep,
    simulateWriteTool,
    waitBaseline,
    stopTurn,
  }
}

describe('tpcowork-snapshots host scenarios (1-5)', () => {
  it('Scenario 1: isolates concurrent sessions in the same workspace (no cross-session bleed)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-s1-'))
    tempDirs.push(root)
    const workspace = join(root, 'test02')
    const snapshotsRoot = join(root, 'snapshots')
    await mkdir(workspace, { recursive: true })

    const h = createFakeHostHarness(workspace, snapshotsRoot)
    const sessionA = h.createSession('session-A')
    const sessionB = h.createSession('session-B')

    // Session A Turn 1: create test1.md (v1)
    h.emitSessionEvent(sessionA, 'turn/start', { turn: 1 })
    await h.waitBaseline(sessionA)
    const dirA = (await readSessionDir(snapshotsRoot, sessionA.id))!
    expect(dirA).toBeTruthy()
    const test1 = join(dirA, 'test1.md')
    await h.simulateWriteTool(sessionA, test1, 'v1')
    await h.stopTurn(sessionA, 1)

    // Session A Turn 2 starts
    h.emitSessionEvent(sessionA, 'turn/start', { turn: 2 })
    await h.waitBaseline(sessionA)

    // Meanwhile Session B runs in the SAME workspace and creates 系统日期.md
    h.emitSessionEvent(sessionB, 'turn/start', { turn: 1 })
    await h.waitBaseline(sessionB)
    const dirB = (await readSessionDir(snapshotsRoot, sessionB.id))!
    expect(dirB).not.toBe(dirA)
    const sysDate = join(dirB, '系统日期.md')
    await h.simulateWriteTool(sessionB, sysDate, '2026-12-24')
    await h.stopTurn(sessionB, 1)

    // Session A Turn 2 updates test1.md -> v2 and finishes
    await h.simulateWriteTool(sessionA, test1, 'v2')
    await h.stopTurn(sessionA, 2)

    // Verify Session A Turn 2 ONLY lists test1.md — NEVER 系统日期.md
    const listA = await h.service.list({ sessionId: sessionA.id })
    const turn2Files = listA.find(item => item.turn === 2)!.files.map(f => f.name)
    expect(turn2Files).toEqual(['test1.md'])

    // Roll back Session A Turn 2 -> test1.md returns to v1, Session B's 系统日期.md is untouched!
    const res = await h.service.restore({ sessionId: sessionA.id, turn: 2 })
    expect(res.restored).toEqual([test1])
    expect(res.removed).toEqual([])
    expect(await readFile(test1, 'utf8')).toBe('v1')
    expect(await readFile(sysDate, 'utf8')).toBe('2026-12-24')
  })

  it('Scenario 2 & 3: multi-turn rollback syncs session fork, archives V2 to file-history, and does NOT pollute archives', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-s23-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    await mkdir(workspace, { recursive: true })

    const h = createFakeHostHarness(workspace, snapshotsRoot)
    const session = h.createSession('session-multi')

    // Turn 1: create a.md (v1)
    h.emitSessionEvent(session, 'turn/start', { turn: 1 })
    await h.waitBaseline(session)
    const sdir = (await readSessionDir(snapshotsRoot, session.id))!
    const fileA = join(sdir, 'a.md')
    const fileB = join(sdir, 'b.md')
    const fileC = join(sdir, 'c.md')
    await h.simulateWriteTool(session, fileA, 'v1')
    await h.stopTurn(session, 1)

    // Turn 2: modify a.md -> v2 and create b.md
    h.emitSessionEvent(session, 'turn/start', { turn: 2 })
    await h.waitBaseline(session)
    await h.simulateWriteTool(session, fileA, 'v2')
    await h.simulateWriteTool(session, fileB, 'b-content')
    await h.stopTurn(session, 2)

    // Turn 3: modify a.md -> v3 and create c.md
    h.emitSessionEvent(session, 'turn/start', { turn: 3 })
    await h.waitBaseline(session)
    await h.simulateWriteTool(session, fileA, 'v3')
    await h.simulateWriteTool(session, fileC, 'c-content')
    await h.stopTurn(session, 3)

    // Roll back to before Turn 2
    const r2 = await h.service.restore({ sessionId: session.id, turn: 2 })
    expect(r2.revertedTurns).toEqual([2, 3])
    expect(r2.replacementSessionId).toBe('session-multi-fork-1')
    expect(await readFile(fileA, 'utf8')).toBe('v1')
    await expect(stat(fileB)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(fileC)).rejects.toMatchObject({ code: 'ENOENT' })

    // Old session was detached & removed from sidebar, NOT sent to archiveSession (归档管理)
    expect(h.archivedSessions).toEqual([])
    expect(h.removedEmits).toContain(session.id)
    expect(h.renamedSessions).toEqual([{ sessionId: 'session-multi-fork-1', title: 'Title-session-multi' }])

    // file-history archived pre-rollback v3 of a.md, b.md, c.md
    const historyFiles = await readdir(join(snapshotsRoot, session.id, 'file-history'))
    expect(historyFiles.some(f => f.endsWith('.a.md'))).toBe(true)
    expect(historyFiles.some(f => f.endsWith('.b.md'))).toBe(true)
    expect(historyFiles.some(f => f.endsWith('.c.md'))).toBe(true)

    // Forked session inherited Turn 1 snapshot AND sessionDir
    const forkedList = await h.service.list({ sessionId: 'session-multi-fork-1' })
    expect(forkedList.map(t => t.turn)).toEqual([1])
    expect((await h.service.sessionDir({ sessionId: 'session-multi-fork-1' })).sessionDir).toBe(sdir)

    // Rolling back Turn 1 on the forked session deletes a.md and returns replacementSessionId: null
    const r1 = await h.service.restore({ sessionId: 'session-multi-fork-1', turn: 1 })
    expect(r1.removed).toEqual([fileA])
    expect(r1.replacementSessionId).toBeNull()
    expect(r1.workspaceId).toBe('ws-test')
    await expect(stat(fileA)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('Scenario 4: pure-conversation rollback preserves session-dir.json on forked session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-s4-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    await mkdir(workspace, { recursive: true })

    const h = createFakeHostHarness(workspace, snapshotsRoot)
    const session = h.createSession('session-chat')

    // Turn 1: pure chat, no file mutations
    h.emitSessionEvent(session, 'turn/start', { turn: 1 })
    await h.waitBaseline(session)
    const preStep1 = await h.runPreStep(session)
    expect(preStep1.messages.length).toBe(2) // injected [Session Output Directory]
    await h.stopTurn(session, 1)

    // Turn 2: pure chat, no file mutations
    h.emitSessionEvent(session, 'turn/start', { turn: 2 })
    await h.waitBaseline(session)
    await h.stopTurn(session, 2)

    const origDir = (await h.service.sessionDir({ sessionId: session.id })).sessionDir
    expect(origDir).toBeTruthy()

    // Roll back Turn 2 -> succeeds with empty file changes AND preserves sessionDir on forked session!
    const res = await h.service.restore({ sessionId: session.id, turn: 2 })
    expect(res.restored).toEqual([])
    expect(res.removed).toEqual([])
    expect(res.replacementSessionId).toBe('session-chat-fork-1')
    expect((await h.service.sessionDir({ sessionId: 'session-chat-fork-1' })).sessionDir).toBe(origDir)
  })

  it('Scenario 5: captures files created by an external subprocess (bypassing fs/write-intent) and deletes them on rollback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tpcowork-s5-'))
    tempDirs.push(root)
    const workspace = join(root, 'workspace')
    const snapshotsRoot = join(root, 'snapshots')
    await mkdir(workspace, { recursive: true })

    const h = createFakeHostHarness(workspace, snapshotsRoot)
    const session = h.createSession('session-script')

    h.emitSessionEvent(session, 'turn/start', { turn: 1 })
    await h.waitBaseline(session)
    const sdir = (await readSessionDir(snapshotsRoot, session.id))!

    // Spawn a real external Node subprocess to generate slide01.png and demo.pptx without any DSH fs hook
    await execFileAsync(process.execPath, [
      '-e',
      `const fs=require('fs'),p=require('path');`
      + `fs.writeFileSync(p.join(process.argv[1],'slide01.png'),'PNGDATA');`
      + `fs.writeFileSync(p.join(process.argv[1],'demo.pptx'),'PPTXDATA');`,
      sdir,
    ])
    await h.stopTurn(session, 1)

    const listed = await h.service.list({ sessionId: session.id })
    expect(listed.length).toBe(1)
    expect(listed[0]!.files.map(f => f.name).sort()).toEqual(['demo.pptx', 'slide01.png'])

    const res = await h.service.restore({ sessionId: session.id, turn: 1 })
    expect(res.removed.map(p => p.endsWith('demo.pptx') || p.endsWith('slide01.png'))).toEqual([true, true])
    await expect(stat(join(sdir, 'slide01.png'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(sdir, 'demo.pptx'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
