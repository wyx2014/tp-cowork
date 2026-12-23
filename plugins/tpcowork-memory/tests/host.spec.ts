// The plugin against a hand-built Context: registration, index injection and one extraction round.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as MemoryPlugin from '../src/host.ts'
import { apply, type DefaultWorkspaceMigrationRecord } from '../src/host.ts'
import { MemoryStore, memoryRoot } from '../src/store.ts'

type Handler = (...args: any[]) => any

let home: string
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'tpcm-host-')); process.env.DSH_HOME = home })
afterEach(async () => { delete process.env.DSH_HOME; await rm(home, { recursive: true, force: true }) })

type Options = {
  enabled?: boolean
  extraction?: boolean
  migration?: DefaultWorkspaceMigrationRecord
  injectWorkspaceRegistry?: boolean
}
function mount(options: Options = {}, reply = '{"save":[],"delete":[]}') {
  let enabled = options.enabled ?? true
  const tools = new Map<string, any>()
  const sections: any[] = []
  const handlers = new Map<string, Handler[]>()
  const disposers: (() => void)[] = []
  const calls: any[] = []
  const warns: unknown[][] = []
  const workspaceRegistry = options.migration === undefined
    ? undefined
    : { getDefaultWorkspaceMigration: () => options.migration }
  const ctx: Record<string, any> = {
    tools: { register: (tool: any) => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    systemPrompt: { section: (section: any) => { sections.push(section); return () => sections.splice(sections.indexOf(section), 1) } },
    llm: {
      prepareCall: async (callConfig: any) => ({
        config: callConfig,
        async* stream(options: any) {
          calls.push(options)
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }),
    },
    on: (name: string, handler: Handler) => { handlers.set(name, [...handlers.get(name) ?? [], handler]) },
    effect: (setup: () => () => void) => { disposers.push(setup()) },
    get: (name: string) => name === 'workspaceRegistry' && !options.injectWorkspaceRegistry ? workspaceRegistry : undefined,
    // The catalog Remote needs Typert, which this unit fake does not provide.
    inject: (deps: string[], callback: (scope: any) => void) => {
      if (options.injectWorkspaceRegistry && deps.includes('workspaceRegistry') && workspaceRegistry) {
        callback({ get: (name: string) => name === 'workspaceRegistry' ? workspaceRegistry : undefined })
      }
    },
    logger: { warn: (...args: unknown[]) => { warns.push(args) }, debug: () => {} },
  }
  // The Settings switch is a live volatile reference; the loader announces each change.
  apply(ctx as never, { enabled: { get: () => enabled } as never, extraction: options.extraction ?? true, extractionMaxTokens: 2048, extractionTimeoutMs: 60_000 })
  const emit = (name: string, ...args: unknown[]) => Promise.all((handlers.get(name) ?? []).map(handler => handler(...args)))
  const setEnabled = (value: boolean) => { enabled = value; return emit('loader/volatile-update') }
  return { tools, sections, handlers, calls, warns, emit, setEnabled, dispose: () => disposers.forEach(dispose => dispose()) }
}

function session(cwd = '/work/app', origin?: 'subagent') {
  const events: any[] = []
  return {
    id: 'sess-1',
    header: { cwd, ...origin === undefined ? {} : { origin } },
    surface: { nodes: [] as number[] },
    eventAt: (seq: number) => events[seq],
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'chat' } }),
    events,
  }
}

const userText = (text: string) => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind: 'user' } } })
const assistantText = (text: string) => ({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })
const completed = { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
const exec = (s: unknown) => ({ agent: { session: s } })

async function settle() { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }

describe('memory plugin', () => {
  it('offers memory only while the Settings switch is on, following live changes', async () => {
    const mounted = mount({ enabled: false })
    expect([mounted.tools.size, mounted.sections.length]).toEqual([0, 0])
    const s = session()
    const prompt = { id: 'u1' }
    const preStep = mounted.handlers.get('agent/pre-step')![0]!
    const step = () => preStep({ agent: { session: s }, messages: [prompt], step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [prompt] }))
    expect((await step()).messages).toHaveLength(1)
    await mounted.emit('session/event', s, userText('the weekly report is due every Friday'))
    await mounted.emit('session/event', s, completed)
    await mounted.setEnabled(true)
    expect([...mounted.tools.keys()]).toEqual(['memory_save', 'memory_delete', 'memory_read'])
    expect(mounted.sections).toHaveLength(1)
    await mounted.setEnabled(false)
    expect([mounted.tools.size, mounted.sections.length, mounted.calls.length]).toEqual([0, 0, 0])
  })

  it('adds the memory section and tools that write the workspace store', async () => {
    const mounted = mount()
    expect(mounted.sections[0]).toMatchObject({ name: 'tpcowork-memory', text: expect.stringContaining('# Memory') })
    expect([...mounted.tools.keys()]).toEqual(['memory_save', 'memory_delete', 'memory_read'])
    const s = session()
    await mounted.tools.get('memory_save').execute({ name: 'reply-language', description: 'Prefers Chinese', type: 'feedback', body: 'Use Chinese.' }, exec(s))
    const root = memoryRoot(home, '/work/app')
    expect(await readFile(join(root, 'MEMORY.md'), 'utf8')).toBe('- [reply-language](reply-language.md) — Prefers Chinese\n')
    await expect(mounted.tools.get('memory_save').execute({ name: 'x-y', description: 'x', type: 'user', body: 'x' }, exec(session('/work/app', 'subagent'))))
      .rejects.toThrow('main conversation')
  })

  it('injects after the claimed prompt and stops once the index is recorded in history', async () => {
    const mounted = mount()
    const s = session()
    await mounted.tools.get('memory_save').execute({ name: 'a-fact', description: 'A fact', type: 'user', body: 'A.' }, exec(s))
    const prompt = { id: 'u1' }
    const preStep = mounted.handlers.get('agent/pre-step')![0]!
    const run = (step: number) => preStep({ agent: { session: s }, messages: [prompt], step, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [prompt] }))
    const first = await run(1)
    expect(first.messages).toHaveLength(2)
    expect(first.messages[0]).toBe(prompt)
    expect(first.messages[1].source).toEqual({ kind: 'tpcowork-memory', form: 'instructions' })
    expect(first.messages[1].content[0].text).toContain('- [a-fact](a-fact.md) — A fact')
    // Returning the proposed step does not commit it to the session.
    const retried = await run(1)
    expect(retried.messages).toHaveLength(2)
    s.events.push({ type: 'user/message', data: retried.messages[1] })
    s.surface.nodes.push(0)
    expect((await run(2)).messages).toEqual([prompt])
  })

  it('retries injection after the first index read is cancelled', async () => {
    const mounted = mount()
    const s = session()
    await mounted.tools.get('memory_save').execute({ name: 'a-fact', description: 'A fact', type: 'user', body: 'A.' }, exec(s))
    const prompt = { id: 'u1' }
    const preStep = mounted.handlers.get('agent/pre-step')![0]!
    const run = (signal: AbortSignal) => preStep({ agent: { session: s }, messages: [prompt], step: 1, signal },
      async () => ({ kind: 'enter', messages: [prompt] }))
    const abort = new AbortController()
    const index = MemoryStore.prototype.index
    const read = vi.spyOn(MemoryStore.prototype, 'index').mockImplementationOnce(async function (this: MemoryStore) {
      const value = await index.call(this)
      abort.abort()
      return value
    })
    try {
      await expect(run(abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect((await run(new AbortController().signal)).messages[1].source.kind).toBe('tpcowork-memory')
    } finally {
      read.mockRestore()
    }
  })

  it('can inject after an empty index or a temporary read error', async () => {
    const mounted = mount()
    const s = session()
    const prompt = { id: 'u1' }
    const preStep = mounted.handlers.get('agent/pre-step')![0]!
    const run = () => preStep({ agent: { session: s }, messages: [prompt], step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [prompt] }))
    expect((await run()).messages).toEqual([prompt])
    await mounted.tools.get('memory_save').execute({ name: 'a-fact', description: 'A fact', type: 'user', body: 'A.' }, exec(s))
    const read = vi.spyOn(MemoryStore.prototype, 'index').mockRejectedValueOnce(new Error('temporarily unreadable'))
    try {
      expect((await run()).messages).toEqual([prompt])
      expect((await run()).messages[1].source.kind).toBe('tpcowork-memory')
    } finally {
      read.mockRestore()
    }
  })

  it('extracts after a completed turn with user prose and saves the returned facts', async () => {
    const reply = JSON.stringify({ save: [{ name: 'report-day', description: 'Weekly report is due Friday', type: 'project', body: 'Due Friday.' }], delete: [] })
    const mounted = mount({}, reply)
    const s = session()
    await mounted.emit('session/event', s, userText('the weekly report is due every Friday'))
    await mounted.emit('session/event', s, assistantText('Noted.'))
    await mounted.emit('session/event', s, completed)
    await settle()
    expect(mounted.calls).toHaveLength(1)
    expect(mounted.calls[0].messages[0].content[0].text).toContain('User: the weekly report is due every Friday')
    const root = memoryRoot(home, '/work/app')
    // Extraction is fire-and-forget; wait for its write instead of a fixed number of ticks.
    await vi.waitFor(async () => expect(await readFile(join(root, 'report-day.md'), 'utf8')).toContain('originSessionId: sess-1'))
    expect(await readFile(join(root, 'MEMORY.md'), 'utf8')).toContain('— Weekly report is due Friday')
    mounted.dispose()
  })

  it('skips extraction after a direct memory write, for subagents, and while turned off', async () => {
    const mounted = mount()
    const s = session()
    await mounted.emit('session/event', s, userText('remember I prefer short answers'))
    await mounted.tools.get('memory_save').execute({ name: 'short-answers', description: 'Short answers', type: 'feedback', body: 'Be brief.' }, exec(s))
    await mounted.emit('session/event', s, completed)
    const child = session('/work/app', 'subagent')
    await mounted.emit('session/event', child, userText('some long enough request here'))
    await mounted.emit('session/event', child, completed)
    await settle()
    expect(mounted.calls).toHaveLength(0)
    const off = mount({ extraction: false })
    await off.emit('session/event', s, userText('another request that is long enough'))
    await off.emit('session/event', s, completed)
    await settle()
    expect(off.calls).toHaveLength(0)
  })

  it('migrates legacy default workspace memories on workspace/default-migrated event before the first prompt', async () => {
    const legacyPath = '/docs/deepseek-harness/default-workspace'
    const nextPath = '/docs/tpcowork/default-workspace'
    await new MemoryStore(memoryRoot(home, legacyPath)).save(
      { name: 'meeting-notes', description: 'Summarize action items first', type: 'feedback', body: 'Put action items on top.' },
      'legacy-s1',
    )
    const mounted = mount()
    await mounted.emit('workspace/default-migrated', {
      fromWorkspaceId: 'ws-legacy',
      fromPath: legacyPath,
      toWorkspaceId: 'ws-new',
      toPath: nextPath,
      mode: 'archived',
      migratedAt: '2026-12-23T09:00:00.000Z',
    })
    const prompt = { id: 'u1' }
    const preStep = mounted.handlers.get('agent/pre-step')![0]!
    const decision = await preStep(
      { agent: { session: session(nextPath) }, messages: [prompt], step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [prompt] }),
    )
    expect(decision.messages).toHaveLength(2)
    expect(decision.messages[1].content[0].text).toContain('- [meeting-notes](meeting-notes.md) — Summarize action items first')
    expect(await new MemoryStore(memoryRoot(home, legacyPath)).read('meeting-notes')).toContain('Put action items on top.')
    mounted.dispose()
  })

  it('catches up memory migration on startup via workspaceRegistry.getDefaultWorkspaceMigration (direct and injected)', async () => {
    const legacyPath = '/docs/deepseek-harness/default-workspace'
    const nextPath = '/docs/tpcowork/default-workspace'
    await new MemoryStore(memoryRoot(home, legacyPath)).save(
      { name: 'tone-rule', description: 'Keep replies concise', type: 'user', body: 'Concise tone.' },
      'legacy-s1',
    )
    const migration: DefaultWorkspaceMigrationRecord = {
      fromWorkspaceId: 'ws-legacy',
      fromPath: legacyPath,
      toWorkspaceId: 'ws-new',
      toPath: nextPath,
      mode: 'archived',
      migratedAt: '2026-12-23T09:00:00.000Z',
    }
    const mounted = mount({ migration, injectWorkspaceRegistry: true })
    await vi.waitFor(async () => {
      expect(await new MemoryStore(memoryRoot(home, nextPath)).read('tone-rule')).toContain('Concise tone.')
    })
    mounted.dispose()
  })

  it('logs a warning instead of failing startup if migration encounters an I/O error', async () => {
    const legacyPath = '/docs/deepseek-harness/default-workspace'
    const nextPath = '/docs/tpcowork/default-workspace'
    // Put a regular file where $DSH_HOME/tpcowork/memory-default-workspace-migrated.json parent directory would live.
    await new MemoryStore(memoryRoot(home, legacyPath)).save(
      { name: 'safe-fact', description: 'Should not crash boot', type: 'user', body: 'Body.' },
      's1',
    )
    const readFileSpy = vi.spyOn(MemoryStore.prototype, 'index')
    const mounted = mount()
    // Pass a non-directory path as DSH_HOME? Trigger error via invalid migration marker directory collision:
    // Create a file at join(home, 'tpcowork') so reading/writing marker throws ENOTDIR.
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(home, 'tpcowork'), 'blocking file')
    await mounted.emit('workspace/default-migrated', {
      fromWorkspaceId: 'ws-legacy',
      fromPath: legacyPath,
      toWorkspaceId: 'ws-new',
      toPath: nextPath,
      mode: 'archived',
      migratedAt: '2026-12-23T09:00:00.000Z',
    })
    await vi.waitFor(() => expect(mounted.warns.length).toBeGreaterThan(0))
    readFileSpy.mockRestore()
    mounted.dispose()
  })

  it('activates cleanly under real Cordis when workspaceRegistry is absent or arrives later', async () => {
    const legacyPath = '/docs/deepseek-harness/default-workspace'
    const nextPath = '/docs/tpcowork/default-workspace'
    await new MemoryStore(memoryRoot(home, legacyPath)).save(
      { name: 'cordis-fact', description: 'Migrated via real Cordis inject', type: 'project', body: 'Cordis real context.' },
      's1',
    )
    const ctx = new Context()
    try {
      ctx.provide('tools' as never, { register: () => () => {} } as never)
      ctx.provide('systemPrompt' as never, { section: () => () => {} } as never)
      ctx.provide('llm' as never, {} as never)

      // Mount before workspaceRegistry exists — must NOT throw Cordis's "cannot get property without inject".
      await expect(ctx.plugin(MemoryPlugin, { enabled: true })).resolves.toBeDefined()

      // Provide workspaceRegistry afterwards — ctx.inject(['workspaceRegistry']) catches up migration automatically.
      ctx.provide('workspaceRegistry' as never, {
        getDefaultWorkspaceMigration: () => ({
          fromWorkspaceId: 'ws-legacy',
          fromPath: legacyPath,
          toWorkspaceId: 'ws-new',
          toPath: nextPath,
          mode: 'archived',
          migratedAt: '2026-12-23T09:00:00.000Z',
        }),
      } as never)

      await vi.waitFor(async () => {
        expect(await new MemoryStore(memoryRoot(home, nextPath)).read('cordis-fact')).toContain('Cordis real context.')
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
