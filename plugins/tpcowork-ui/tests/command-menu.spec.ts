import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import {
  COMPOSER_COMMAND_ALLOWLIST,
  installComposerCommandMenuFilter,
  presentComposerCommandCandidates,
} from '../src/command-menu.js'

interface Candidate {
  readonly name: string
  readonly label?: string
  readonly description?: string
  readonly section?: string
  readonly icon?: unknown
}

const SESSION = { sessionId: 'session-1' }

const FULL_ZH_ROWS: readonly Candidate[] = [
  { name: 'file', label: '文件', section: '添加' },
  { name: 'goal', label: '目标', description: '设置或查看长期任务目标', section: '添加' },
  { name: 'plan', label: '计划', description: '进入或退出计划模式', section: '添加' },
  { name: 'feedback', label: '反馈', description: '发送关于当前会话的反馈', section: '添加' },
  { name: 'expert-team', label: '专家团队', description: '搜索专家团队', section: '添加' },
  { name: 'task-skills', label: '技能', description: '搜索技能', section: '添加' },
  { name: 'connectors', label: '连接器', description: '搜索连接器', section: '添加' },
  { name: 'compact', label: '压缩', description: '压缩以上对话内容', section: '指令' },
  { name: 'permission', label: '权限', description: '切换权限预设（沙箱模式与审批策略）', section: '指令' },
  { name: 'model', label: '模型', description: '选择本会话使用的模型', section: '指令' },
  { name: 'export', label: '下载日志', description: '将当前会话内容导出为 ZIP', section: '指令' },
  { name: 'call', description: '办公电话', section: '指令' },
  { name: 'pet', label: '桌宠', description: '选择桌宠', section: '指令' },
  { name: 'chat', label: '对话', description: '与桌宠对话', section: '指令' },
  { name: 'balance', label: '余额', description: '手动触发桌宠余额显示', section: '指令' },
  { name: 'third-party-cmd', label: '第三方指令', description: '外部插件注册的未知指令', section: '指令' },
]

const FULL_EN_ROWS: readonly Candidate[] = [
  { name: 'file', label: 'File', section: 'Add' },
  { name: 'goal', label: 'Goal', description: 'Set or view the goal for a long-running task', section: 'Add' },
  { name: 'plan', label: 'Plan', description: 'Enter or leave plan mode', section: 'Add' },
  { name: 'feedback', label: 'Feedback', description: 'Record feedback about this session', section: 'Add' },
  { name: 'expert-team', label: 'Expert teams', description: 'Search expert teams', section: 'Add' },
  { name: 'task-skills', label: 'Skills', description: 'Search skills', section: 'Add' },
  { name: 'connectors', label: 'Connectors', description: 'Search connectors', section: 'Add' },
  { name: 'compact', label: 'Compact', description: 'Compact older conversation history', section: 'Commands' },
  { name: 'permission', label: 'Permission', description: 'Switch the permission preset', section: 'Commands' },
  { name: 'model', label: 'Model', description: 'Select the model for this conversation', section: 'Commands' },
  { name: 'export', label: 'Export', description: 'Download this Session log as a ZIP archive', section: 'Commands' },
  { name: 'call', description: 'Office phone', section: 'Commands' },
  { name: 'pet', label: 'Pet', description: 'Select pet', section: 'Commands' },
  { name: 'chat', label: 'Chat', description: 'Chat with pet', section: 'Commands' },
  { name: 'balance', label: 'Balance', description: 'Show pet balance', section: 'Commands' },
  { name: 'third-party-cmd', label: 'Third-party', description: 'Unknown external command', section: 'Commands' },
]

const EXPECTED_ALLOWED_NAMES = [
  'file',
  'goal',
  'plan',
  'expert-team',
  'task-skills',
  'connectors',
  'compact',
]

describe('composer command menu filter', () => {
  it('keeps only the allowlisted Add and Commands rows in original order for empty-query sectioned rows', () => {
    expect([...COMPOSER_COMMAND_ALLOWLIST]).toEqual(EXPECTED_ALLOWED_NAMES)

    const zhResult = presentComposerCommandCandidates(SESSION, FULL_ZH_ROWS) as Candidate[]
    expect(zhResult.map(row => row.name)).toEqual(EXPECTED_ALLOWED_NAMES)
    expect(zhResult.map(row => row.section)).toEqual(['添加', '添加', '添加', '添加', '添加', '添加', '指令'])
    expect(zhResult.find(row => row.name === 'compact')?.label).toBe('压缩')

    const enResult = presentComposerCommandCandidates(SESSION, FULL_EN_ROWS) as Candidate[]
    expect(enResult.map(row => row.name)).toEqual(EXPECTED_ALLOWED_NAMES)
    expect(enResult.map(row => row.section)).toEqual(['Add', 'Add', 'Add', 'Add', 'Add', 'Add', 'Commands'])
    expect(enResult.find(row => row.name === 'compact')?.label).toBe('Compact')
  })

  it('filters flat ranked results from typed / queries strictly by canonical name regardless of label', () => {
    // Simulated rankByName output for "/p": plan, permission, pet (flat, no section).
    const flatP: Candidate[] = [
      { name: 'plan', label: '计划' },
      { name: 'permission', label: '权限' },
      { name: 'pet', label: '桌宠' },
    ]
    expect((presentComposerCommandCandidates(SESSION, flatP) as Candidate[]).map(row => row.name)).toEqual(['plan'])

    // Simulated rankByName output for "/f": file, feedback.
    const flatF: Candidate[] = [
      { name: 'file', label: 'File' },
      { name: 'feedback', label: 'Feedback' },
    ]
    expect((presentComposerCommandCandidates(SESSION, flatF) as Candidate[]).map(row => row.name)).toEqual(['file'])

    // Simulated rankByName output for a blocked command whose label happens to match an allowed command's label.
    const spoofedLabels: Candidate[] = [
      { name: 'feedback', label: '压缩' },
      { name: 'compact', label: 'Arbitrary Localized Label' },
      { name: 'export', label: 'Compact' },
    ]
    expect((presentComposerCommandCandidates(SESSION, spoofedLabels) as Candidate[]).map(row => row.name)).toEqual(['compact'])

    // Queries matching only blocked commands yield an empty list without throwing.
    expect(presentComposerCommandCandidates(SESSION, [
      { name: 'pet', label: '桌宠' },
      { name: 'chat', label: '对话' },
      { name: 'balance', label: '余额' },
    ])).toEqual([])
  })

  it('stays compatible with dsh-pet command-faces wrapping commandUi.candidates', async () => {
    // Mirrors dsh-pet/src/client/command-faces.ts: wraps commandUi.candidates and maps over returned rows.
    const faces = new Map([
      ['chat', { label: () => '对话', icon: 'chat-icon' }],
      ['pet', { label: () => '桌宠', icon: 'pet-icon' }],
      ['balance', { label: () => '余额', icon: 'balance-icon' }],
    ])
    const baseCandidates = async () => presentComposerCommandCandidates(SESSION, FULL_ZH_ROWS) as Candidate[]
    const wrappedByPet = async () => {
      const rows = await baseCandidates()
      return rows.map(row => {
        const face = faces.get(row.name)
        if (face === undefined || row.icon !== undefined) return row
        return { ...row, label: face.label(), icon: face.icon }
      })
    }

    const finalRows = await wrappedByPet()
    expect(finalRows.map(row => row.name)).toEqual(EXPECTED_ALLOWED_NAMES)
  })

  it('skips cleanly when inputTriggers or registerPresenter is absent, and disposes presenter on unload', () => {
    // Missing ctx or missing inject: no-op without throwing.
    expect(() => installComposerCommandMenuFilter(undefined)).not.toThrow()
    expect(() => installComposerCommandMenuFilter({})).not.toThrow()

    // Older harness providing inputTriggers without registerPresenter: no-op without throwing.
    const effectOld = vi.fn()
    installComposerCommandMenuFilter({
      inject: (_deps: string[], fn: (scope: unknown) => void) => {
        fn({ inputTriggers: {}, effect: effectOld })
      },
    })
    expect(effectOld).not.toHaveBeenCalled()

    // Modern harness: registers ('/', 'command', presenter) inside scope.effect and invokes disposer on cleanup.
    const unregister = vi.fn()
    const registerPresenter = vi.fn(() => unregister)
    const disposers: Array<() => void> = []
    installComposerCommandMenuFilter({
      inject: (deps: string[], fn: (scope: unknown) => void) => {
        expect(deps).toEqual(['inputTriggers'])
        fn({
          inputTriggers: { registerPresenter },
          effect: (setup: () => () => void) => { disposers.push(setup()) },
        })
      },
    })

    expect(registerPresenter).toHaveBeenCalledTimes(1)
    expect(registerPresenter).toHaveBeenCalledWith('/', 'command', presentComposerCommandCandidates)
    expect(unregister).not.toHaveBeenCalled()

    for (const dispose of disposers) dispose()
    expect(unregister).toHaveBeenCalledTimes(1)
  })

  it('wires the command presenter into the built client.js bundle and cleans it up on unload', () => {
    let loaded: { id: string; factory: (require: (id: string) => unknown) => { apply: (ctx: unknown) => void } } | undefined
    vm.runInNewContext(readFileSync(resolve(import.meta.dirname, '../client.js'), 'utf8'), {
      window: {
        __ModuleLoader__: {
          load(entry: typeof loaded) { loaded = entry },
        },
      },
      document,
      URL,
    })
    expect(loaded?.id).toBe('@tpcowork/dsh-ui')

    const makePlugin = () => loaded!.factory((id: string) => {
      if (id === 'react') return { createElement: () => null, Fragment: Symbol('Fragment'), memo: <T>(component: T) => component }
      if (id === 'react-dom') return { createPortal: () => null }
      if (id === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`unexpected module ${id}`)
    })

    const makeCtx = (inputTriggers?: unknown) => {
      const cleanups: Array<() => void> = []
      const emptyForm = { getSnapshot: () => ({ status: 'ready', writable: false, value: {} }), subscribe: () => () => {} }
      let sidebarWidth = 280
      const layoutStore = {
        getSnapshot: () => ({ layoutInfo: { sidebar: sidebarWidth } }),
        actions: { setSidebar: (width: number) => { sidebarWidth = width } },
        subscribe: () => () => {},
      }
      const ctx = {
        effect: (fn: () => (() => void) | void) => {
          const off = fn()
          if (typeof off === 'function') cleanups.push(off)
        },
        inject: (deps: string[], fn: (scope: unknown) => void) => {
          if (inputTriggers !== undefined && deps.length === 1 && deps[0] === 'inputTriggers') {
            fn({ inputTriggers, effect: ctx.effect })
          }
        },
        get: () => undefined,
        on: () => () => {},
        theme: { overrideTokens: () => () => {}, getTheme: () => ({ preference: 'system' }), setTheme: () => {}, setFontSize: () => {} },
        locale: {
          register: () => () => {},
          bind: () => (key: string) => key,
          subscribe: () => () => {},
          getSnapshot: () => ({ active: 'zh', locales: [{ id: 'zh', label: '中文' }, { id: 'en', label: 'English' }], revision: 1 }),
          getLocale: () => 'zh',
          setLocale: () => {},
        },
        configForms: {
          get: () => emptyForm,
          developerTools: { enabled: { getSnapshot: () => false, subscribe: () => () => {} } },
        },
        slots: {
          entries: (name: string) => name === 'root' ? [{ store: { create: () => layoutStore } }] : [],
          subscribe: () => () => {},
          inject: () => () => {},
          register: () => () => {},
        },
      }
      return { ctx, dispose: () => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() } }
    }

    const presenters: Array<(session: unknown, rows: readonly Candidate[]) => readonly Candidate[]> = []
    const registerPresenter = vi.fn((trigger: string, source: string, fn: (session: unknown, rows: readonly Candidate[]) => readonly Candidate[]) => {
      expect(trigger).toBe('/')
      expect(source).toBe('command')
      presenters.push(fn)
      return () => {
        const index = presenters.indexOf(fn)
        if (index >= 0) presenters.splice(index, 1)
      }
    })

    const withTriggers = makeCtx({ registerPresenter })
    makePlugin().apply(withTriggers.ctx)
    expect(registerPresenter).toHaveBeenCalledTimes(1)
    expect(presenters).toHaveLength(1)
    expect(presenters[0]!(SESSION, FULL_ZH_ROWS).map(row => row.name)).toEqual(EXPECTED_ALLOWED_NAMES)
    expect(presenters[0]!(SESSION, FULL_EN_ROWS).map(row => row.name)).toEqual(EXPECTED_ALLOWED_NAMES)

    withTriggers.dispose()
    expect(presenters).toHaveLength(0)

    // Booting client.js without inputTriggers never crashes.
    const withoutTriggers = makeCtx(undefined)
    expect(() => makePlugin().apply(withoutTriggers.ctx)).not.toThrow()
    withoutTriggers.dispose()
  })
})
