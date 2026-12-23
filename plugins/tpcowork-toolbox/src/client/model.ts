/** Ephemeral presentation cache; every inventory, mutation and admission is Host-authoritative. */
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller/types'
import type { Catalog, Change, McpItem, SelectionCatalog, SelectionDraft, SkillItem, TaskContext, TeamItem, ToolboxDescription, TpcoworkHubSkill } from '../contracts/index.ts'
import { matchesMcpPin } from '../task-context.ts'
import type { SkillsClientApi } from './remote.ts'
import { unwrap } from './remote.ts'
import { visibleMcp } from './visibility.ts'

/** Ask the desktop shell to re-read the Hub account; absent outside the desktop app. */
function refreshDesktopAccount(): Promise<unknown> {
  const bridge = (globalThis as { dshDesktop?: { tpcoworkHub?: { state?: () => Promise<unknown> } } }).dshDesktop?.tpcoworkHub
  return typeof bridge?.state === 'function' ? bridge.state().catch(() => undefined) : Promise.resolve()
}

export type Tab = 'teams' | 'skills' | 'mcp' | 'tpcoworkhub'
export interface Load<T> { value: T | null; loading: boolean; failed: boolean }
export interface Choice {
  draft: SelectionDraft
  catalog: SelectionCatalog | null
  phase: 'draft' | 'submitting' | 'fixed'
  context: TaskContext | null
  unavailable: boolean
}
export interface PendingLocalSkillTarget {
  id: string
  mode: 'detail' | 'call' | 'email'
  notice?: string
}
export interface ToolboxState {
  epoch: number
  tab: Tab
  pendingStoreSkill: TpcoworkHubSkill | null
  pendingLocalSkill: PendingLocalSkillTarget | null
  description: ToolboxDescription | null
  skills: Load<Catalog<SkillItem>>
  mcp: Load<Catalog<McpItem>>
  teams: Load<Catalog<TeamItem>>
  choices: Record<string, Choice>
  connection: 'connecting' | 'live' | 'interrupted'
  failed: boolean
}
type Remote = Pick<TypertClientRemote, 'toolbox' | 'toolboxSkills' | 'toolboxInstaller' | 'toolboxMcp' | 'toolboxTeams' | 'toolboxTpcoworkHub' | 'toolboxTasks'>
const emptyLoad = <T>(): Load<T> => ({ value: null, loading: false, failed: false })
const emptyChoice = (): Choice => ({ draft: { expectedRevision: 0, team: null, skillIds: [], mcpIds: [] }, catalog: null, phase: 'draft', context: null, unavailable: false })
export const hasSelection = (draft: SelectionDraft): boolean => Boolean(draft.team || draft.skillIds.length || draft.mcpIds.length)

/**
 * Resolve ready, visible MCP connectors matching a team's optionalMcpRoles (normalized lowercase
 * exact match) or explicit optionalMcpIds (exact match), preserving catalog order.
 */
export function matchingReadyTeamMcps(
  team: { optionalMcpIds?: readonly string[]; optionalMcpRoles?: readonly string[] },
  items: readonly McpItem[] | undefined,
): McpItem[] {
  const wantedRoles = new Set((team.optionalMcpRoles ?? []).map(role => role.trim().toLowerCase()).filter(Boolean))
  const wantedIds = new Set((team.optionalMcpIds ?? []).map(id => id.trim().toLowerCase()).filter(Boolean))
  if ((!wantedRoles.size && !wantedIds.size) || !items?.length) return []
  return items.filter(item => {
    if (!visibleMcp(item) || !item.installed || !item.enabled) return false
    const ready = item.readiness.state === 'ready'
      || (item.readiness.state === 'checking' && item.readiness.reasons.length === 0)
    if (!ready) return false
    if (wantedRoles.size && item.roles?.some(role => wantedRoles.has(role.trim().toLowerCase()))) return true
    return wantedIds.has(item.id.trim().toLowerCase())
  })
}

/** Admit selected capabilities, including an explicit removal of the previous message's choices. */
export const needsToolboxAdmission = (choice: Choice | undefined): boolean => Boolean(choice && (hasSelection(choice.draft)
  || choice.context?.team || choice.context?.skills.length || choice.context?.mcp.length))

export class ToolboxModel {
  readonly state = createSnapshotStore<ToolboxState>({ epoch: 0, tab: 'teams', pendingStoreSkill: null, pendingLocalSkill: null, description: null, skills: emptyLoad(), mcp: emptyLoad(), teams: emptyLoad(), choices: {}, connection: 'connecting', failed: false })
  private generation = 0
  private readonly catalogGeneration = { skills: 0, mcp: 0, teams: 0 }
  private readonly refreshes = new Map<Change['domain'], Promise<void>>()
  private readonly refreshAgain = new Set<Change['domain']>()
  private readonly choiceGeneration = new Map<string, number>()
  private readonly choiceReads = new Map<string, Promise<void>>()
  private readonly confirmingChoices = new Set<string>()
  /** Capabilities last selected or admitted, independent of catalog counters. */
  private readonly choicePins = new Map<string, CapabilityPins>()
  private disposed = false
  constructor(readonly remote: Remote) {}

  setTab(tab: Tab): void { this.state.update(s => { s.tab = tab }) }
  openStoreSkill(skill: TpcoworkHubSkill | null): void {
    this.state.update(s => {
      s.tab = 'tpcoworkhub'
      s.pendingStoreSkill = skill
    })
  }
  consumePendingStoreSkill(): void {
    this.state.update(s => { s.pendingStoreSkill = null })
  }
  openLocalSkill(target: PendingLocalSkillTarget | null): void {
    this.state.update(s => {
      s.tab = 'skills'
      s.pendingLocalSkill = target
    })
  }
  consumePendingLocalSkill(): void {
    this.state.update(s => { s.pendingLocalSkill = null })
  }
  interrupted(): void {
    this.generation++
    for (const [id, generation] of this.choiceGeneration) this.choiceGeneration.set(id, generation + 1)
    if (!this.disposed) this.state.update(s => {
      s.connection = 'interrupted'
      for (const key of ['skills', 'mcp', 'teams'] as const) { s[key].failed = true; s[key].loading = false }
      for (const choice of Object.values(s.choices)) choice.unavailable = true
    })
  }
  live(): void { if (!this.disposed) this.state.update(s => { s.connection = 'live' }) }

  async retryInitialization(): Promise<void> {
    if (this.disposed) return
    await unwrap(this.remote.toolbox.retryInitialization())
    await this.refresh()
  }

  async refresh(domain: Change['domain'] = 'modules'): Promise<void> {
    if (this.disposed) return
    if (domain === 'installer') domain = 'skills'
    const pending = this.refreshes.get(domain)
    if (pending) { this.refreshAgain.add(domain); return pending }
    const key = domain
    const work = (async () => {
      do {
        this.refreshAgain.delete(key)
        await (key === 'modules' ? this.refreshAll() : this.refreshDomain(key))
      } while (!this.disposed && this.refreshAgain.has(key))
    })().finally(() => { this.refreshes.delete(key) })
    this.refreshes.set(key, work)
    return work
  }

  private async refreshDomain(domain: Exclude<Change['domain'], 'modules'>): Promise<void> {
    if (domain === 'tpcoworkhub') {
      this.state.update(s => { s.epoch++ })
      // The sidebar account reads the same Host login through the desktop bridge; re-reading it there
      // broadcasts the new state, so a login the Hub rejected here no longer shows as signed in.
      void refreshDesktopAccount()
      return
    }
    const key = domain === 'installer' ? 'skills' : domain
    await Promise.all([this.loadCatalog(key), this.refreshChoices()])
  }

  private async refreshChoices(): Promise<void> {
    await Promise.all(Object.entries(this.state.getSnapshot().choices)
      .filter(([, choice]) => choice.phase !== 'submitting' && (
        hasSelection(choice.draft)
        || (choice.catalog !== null && !isCatalogComplete(choice.catalog))
      ))
      .map(([id]) => this.loadChoice(id)))
  }

  private async loadCatalog<K extends 'skills' | 'mcp' | 'teams'>(key: K): Promise<void> {
    const generation = this.generation
    const reading = ++this.catalogGeneration[key]
    this.state.update(s => { s[key].loading = true })
    try {
      const description = this.state.getSnapshot().description
      const value = description?.modules[key] === false ? null : await (
        key === 'skills' ? unwrap(this.remote.toolboxSkills.inventory({})) :
        key === 'mcp' ? unwrap(this.remote.toolboxMcp.inventory()) : unwrap(this.remote.toolboxTeams.inventory()))
      if (generation !== this.generation || reading !== this.catalogGeneration[key] || this.disposed) return
      this.state.update(s => { s[key] = { value, loading: false, failed: false } as ToolboxState[K] })
    } catch (error) {
      if (generation === this.generation && reading === this.catalogGeneration[key] && !this.disposed) this.state.update(s => { s[key].loading = false; s[key].failed = true })
    }
  }

  private async refreshAll(): Promise<void> {
    const generation = ++this.generation
    this.state.update(s => { s.failed = false; for (const key of ['skills', 'mcp', 'teams'] as const) s[key].loading = true })
    try {
      const description = await unwrap(this.remote.toolbox.describe())
      if (generation !== this.generation || this.disposed) return
      this.state.update(s => { s.description = description; s.epoch++ })
      await Promise.all([
        this.loadCatalog('skills'), this.loadCatalog('mcp'), this.loadCatalog('teams'),
        ...Object.keys(this.state.getSnapshot().choices).map(id => this.loadChoice(id)),
      ])
    } catch (error) {
      if (generation === this.generation && !this.disposed) this.state.update(s => { s.failed = true; for (const key of ['skills', 'mcp', 'teams'] as const) { s[key].loading = false; s[key].failed = true } })
    }
  }

  async setSkillEnabled(request: Parameters<SkillsClientApi['setEnabled']>[0]): Promise<Catalog<SkillItem>> {
    const generation = this.generation
    const catalog = await unwrap(this.remote.toolboxSkills.setEnabled(request))
    if (generation === this.generation && !this.disposed && (!this.state.getSnapshot().skills.value || catalog.revision >= this.state.getSnapshot().skills.value!.revision)) {
      this.catalogGeneration.skills++
      this.state.update(s => { s.skills = { value: catalog, loading: false, failed: false } })
    }
    return catalog
  }

  async checkSkill(request: Parameters<SkillsClientApi['checkReadiness']>[0]): Promise<SkillItem> {
    const item = await unwrap(this.remote.toolboxSkills.checkReadiness(request))
    await this.refresh('skills')
    return item
  }

  async loadChoice(sessionId: string, confirm = false): Promise<void> {
    if (this.disposed) return
    if (!this.state.getSnapshot().description) await this.refresh()
    if (this.disposed) return
    if (this.state.getSnapshot().description?.modules.teams !== true) {
      this.state.update(s => {
        const choice = s.choices[sessionId] ??= emptyChoice()
        choice.unavailable = true
      })
      return
    }
    if (confirm) this.confirmingChoices.add(sessionId)
    const reading = this.readChoice(sessionId)
    this.choiceReads.set(sessionId, reading)
    try {
      let latest = reading
      while (!this.disposed) {
        await latest
        const pending = this.choiceReads.get(sessionId)
        if (!pending || pending === latest) return
        // A notification may supersede this read while a native popup is opening.
        // Its caller needs the authoritative replacement before reading the cache.
        latest = pending
      }
    } finally {
      if (this.choiceReads.get(sessionId) === reading) this.choiceReads.delete(sessionId)
    }
  }

  private async readChoice(sessionId: string): Promise<void> {
    const generation = (this.choiceGeneration.get(sessionId) ?? 0) + 1
    this.choiceGeneration.set(sessionId, generation)
    this.state.update(s => { s.choices[sessionId] ??= emptyChoice() })
    try {
      const [catalog, context] = await Promise.all([
        unwrap(this.remote.toolboxTasks.selection({ sessionId })),
        unwrap(this.remote.toolboxTasks.context({ sessionId, taskId: sessionId })),
      ])
      if (this.choiceGeneration.get(sessionId) !== generation || this.disposed) return
      this.state.update(s => {
        const choice = s.choices[sessionId]!
        const previousCatalog = choice.catalog
        const first = previousCatalog === null
        const submitting = choice.phase === 'submitting'
        const changed = context !== null && choice.context?.taskId !== context.taskId
        choice.catalog = catalog; choice.unavailable = false
        if (context) {
          choice.context = context
          if (context.team || first || changed) {
            choice.draft = fromContext(context)
            this.choicePins.set(sessionId, pinsFromContext(context))
          }
          if (!submitting) choice.phase = context.team ? 'fixed' : 'draft'
        }
        const confirming = this.confirmingChoices.has(sessionId)
        const firstComplete = !context && !this.choicePins.has(sessionId) && !isCatalogComplete(previousCatalog) && isCatalogComplete(catalog)
        const currentPins = selectionPins(choice.draft, catalog)
        const savedPins = this.choicePins.get(sessionId)
        const matched = savedPins !== undefined && pinsMatchCatalog(savedPins, choice.draft, catalog)
        if (firstComplete || confirming) {
          this.rememberSelection(sessionId, currentPins, choice.context !== null)
        } else if (matched && currentPins !== null) {
          // Upgrade matched legacy gateway pins (< 2^32) in memory to the current deterministic pin
          // so a subsequent genuine endpoint change in the same session still requires review.
          this.choicePins.set(sessionId, currentPins)
        }
        // A restored context has a historical counter. Revalidate its actual pins instead;
        // unrelated catalog changes and Host restarts do not change selected capabilities.
        if ((!context && first) || firstComplete || !hasSelection(choice.draft) || confirming || matched) {
          choice.draft.expectedRevision = catalog.revision
        }
        this.confirmingChoices.delete(sessionId)
      })
    } catch (error) {
      if (this.choiceGeneration.get(sessionId) === generation && !this.disposed) {
        this.confirmingChoices.delete(sessionId)
        this.state.update(s => { s.choices[sessionId]!.unavailable = true })
      }
    }
  }

  choose(sessionId: string, update: Partial<Pick<SelectionDraft, 'team' | 'skillIds' | 'mcpIds'>>): void {
    this.state.update(s => {
      const choice = s.choices[sessionId]
      if (!choice?.catalog || !isCatalogComplete(choice.catalog) || choice.phase !== 'draft' || choice.unavailable) return
      const draft = { ...choice.draft, ...update, expectedRevision: choice.catalog.revision }
      // Restoring identical editor references does not confirm changed skill content.
      if (sameSelection(choice.draft, draft)) return
      choice.draft = draft
      this.rememberSelection(sessionId, selectionPins(choice.draft, choice.catalog), choice.context !== null)
    })
  }

  prepareSkillSelection(sessionId: string, skill: Pick<SkillItem, 'id'>): void {
    this.state.update(s => {
      const choice = s.choices[sessionId] ??= emptyChoice()
      if (choice.phase !== 'draft') return
      choice.draft.team = null
      choice.draft.skillIds = [skill.id]
      choice.draft.mcpIds = []
      this.rememberSelection(sessionId, choice.catalog ? selectionPins(choice.draft, choice.catalog) : null, choice.context !== null)
    })
  }

  prepareTeam(sessionId: string, team: TeamItem, preselectedMcpIds?: readonly string[]): void {
    this.state.update(s => {
      const choice = s.choices[sessionId] ??= emptyChoice()
      if (choice.phase !== 'draft') return
      const mcpItems = choice.catalog?.mcp.items ?? s.mcp.value?.items
      const mcpIds = preselectedMcpIds !== undefined
        ? [...new Set(preselectedMcpIds)]
        : matchingReadyTeamMcps(team, mcpItems).map(item => item.id)
      choice.draft.team = { id: team.id, version: team.version, workflowId: team.workflowId }
      choice.draft.skillIds = [...team.requiredSkillIds]
      choice.draft.mcpIds = mcpIds
      this.rememberSelection(sessionId, choice.catalog ? selectionPins(choice.draft, choice.catalog) : null, choice.context !== null)
    })
  }

  async submit(message: SessionPromptRequest, signal: AbortSignal): Promise<{ accepted: true }> {
    const choice = this.state.getSnapshot().choices[message.sessionId]
    if (!choice || choice.phase === 'submitting' || choice.unavailable || !choice.catalog) throw new Error('toolbox/selection-unavailable')
    const previous = choice.phase
    const selection: SelectionDraft = { ...choice.draft, skillIds: [...choice.draft.skillIds], mcpIds: [...choice.draft.mcpIds], team: choice.draft.team ? { ...choice.draft.team } : null }
    this.state.update(s => { s.choices[message.sessionId]!.phase = 'submitting' })
    try {
      const result = await unwrap(this.remote.toolboxTasks.submit({ message, selection }, signal))
      if (!this.disposed) this.state.update(s => {
        const current = s.choices[message.sessionId]!
        current.phase = result.context.team ? 'fixed' : 'draft'; current.context = result.context; current.draft = fromContext(result.context)
        const pins = pinsFromContext(result.context)
        this.choicePins.set(message.sessionId, pins)
        if (current.catalog && pinsMatchCatalog(pins, current.draft, current.catalog)) {
          current.draft.expectedRevision = current.catalog.revision
          const upgraded = selectionPins(current.draft, current.catalog)
          if (upgraded) this.choicePins.set(message.sessionId, upgraded)
        }
      })
      return { accepted: true }
    } catch (error) {
      if (!this.disposed) this.state.update(s => {
        const current = s.choices[message.sessionId]!
        current.phase = current.context?.team ? 'fixed' : previous
      })
      throw error
    }
  }

  private rememberSelection(sessionId: string, pins: CapabilityPins | null, preserveExisting = false): void {
    if (pins !== null) this.choicePins.set(sessionId, pins)
    else if (!preserveExisting) this.choicePins.delete(sessionId)
  }

  dispose(): void { this.disposed = true; this.generation++; this.refreshAgain.clear(); this.choiceGeneration.clear(); this.choiceReads.clear(); this.confirmingChoices.clear(); this.choicePins.clear() }
}

function fromContext(context: TaskContext): SelectionDraft {
  return { expectedRevision: context.catalogRevision, team: context.team, skillIds: context.skills.map(item => item.id), mcpIds: context.mcp.map(item => item.id) }
}

function sameSelection(left: SelectionDraft, right: SelectionDraft): boolean {
  return left.team?.id === right.team?.id && left.team?.version === right.team?.version && left.team?.workflowId === right.team?.workflowId
    && left.skillIds.length === right.skillIds.length && left.skillIds.every((id, index) => id === right.skillIds[index])
    && left.mcpIds.length === right.mcpIds.length && left.mcpIds.every((id, index) => id === right.mcpIds[index])
}

/** Local validation only controls affordances; the Host repeats every admission check. */
export function selectionIssues(choice: Choice): string[] {
  const catalog = choice.catalog
  if (!catalog || choice.unavailable) return ['unavailable']
  const issues: string[] = []
  if ([catalog.skills, catalog.mcp, catalog.teams].some(value => !value.complete)) issues.push('incomplete')
  if (catalog.revision !== choice.draft.expectedRevision) issues.push('stale')
  return [...issues, ...capabilityIssues(choice.draft, catalog)]
}

function capabilityIssues(draft: SelectionDraft, catalog: SelectionCatalog): string[] {
  const issues: string[] = []
  for (const id of draft.skillIds) {
    const item = catalog.skills.items.find(row => row.id === id)
    if (!item?.installed || !item.enabled || item.readiness.state !== 'ready') issues.push(id)
  }
  for (const id of draft.mcpIds) {
    const item = catalog.mcp.items.find(row => row.id === id)
    if (!item?.installed || !item.enabled || item.readiness.state !== 'ready' || !visibleMcp(item)) issues.push(id)
  }
  if (draft.team) {
    const item = catalog.teams.items.find(row => row.id === draft.team?.id)
    if (!item?.enabled || item.readiness.state !== 'ready' || item.version !== draft.team.version || item.workflowId !== draft.team.workflowId) issues.push(draft.team.id)
    if (item?.requiredSkillIds.some(id => !draft.skillIds.includes(id))) issues.push('dependencies')
  }
  return issues
}

type CapabilityPins = Pick<TaskContext, 'team' | 'skills' | 'mcp'>

function isCatalogComplete(catalog: SelectionCatalog | null): catalog is SelectionCatalog {
  return catalog !== null && catalog.skills.complete && catalog.mcp.complete && catalog.teams.complete
}

function pinsFromContext(context: TaskContext): CapabilityPins {
  return {
    team: context.team ? { ...context.team } : null,
    skills: context.skills.map(item => ({ id: item.id, version: item.version, fingerprint: item.fingerprint })),
    mcp: context.mcp.map(item => ({ id: item.id, configRevision: item.configRevision })),
  }
}

function selectionPins(draft: SelectionDraft, catalog: SelectionCatalog): CapabilityPins | null {
  if (!isCatalogComplete(catalog) || capabilityIssues(draft, catalog).length) return null
  return {
    team: draft.team ? { ...draft.team } : null,
    skills: draft.skillIds.map(id => {
      const item = catalog.skills.items.find(row => row.id === id)!
      return { id: item.id, version: item.version, fingerprint: item.fingerprint }
    }),
    mcp: draft.mcpIds.map(id => {
      const item = catalog.mcp.items.find(row => row.id === id)!
      return { id: item.id, configRevision: item.configRevision }
    }),
  }
}

function pinsMatchCatalog(saved: CapabilityPins, draft: SelectionDraft, catalog: SelectionCatalog): boolean {
  if (!isCatalogComplete(catalog) || capabilityIssues(draft, catalog).length) return false
  if (saved.team?.id !== draft.team?.id || saved.team?.version !== draft.team?.version || saved.team?.workflowId !== draft.team?.workflowId) return false
  if (saved.skills.length !== draft.skillIds.length) return false
  for (let index = 0; index < saved.skills.length; index++) {
    const pin = saved.skills[index]!
    if (pin.id !== draft.skillIds[index]) return false
    const item = catalog.skills.items.find(row => row.id === pin.id)
    if (!item || item.version !== pin.version || item.fingerprint !== pin.fingerprint) return false
  }
  if (saved.mcp.length !== draft.mcpIds.length) return false
  for (let index = 0; index < saved.mcp.length; index++) {
    const pin = saved.mcp[index]!
    if (pin.id !== draft.mcpIds[index]) return false
    const item = catalog.mcp.items.find(row => row.id === pin.id)
    if (!item || !matchesMcpPin(item, pin)) return false
  }
  return true
}
