/** Synchronize the selection owner with native atomic composer references. */
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { Context } from '@deepseek-ai/cordis'
import type { ReferenceInsert, SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { UserTextReference } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Choice, ToolboxModel } from '../client/model.ts'
import type { McpItem, SelectionDraft, SkillItem, TeamItem } from '../contracts/index.ts'
import { mcpIcon, teamIcon } from './capability-presentation.ts'

/** Stable codec identity of the toolbox's inline composer selection. */
export const capabilityReferenceSource = 'toolbox-capabilities'
type Kind = 'team' | 'skill' | 'mcp'
type SelectedResources = Pick<SelectionDraft, 'skillIds' | 'mcpIds'>
type Capability = { kind: Kind; id: string; label: string; resources?: SelectedResources }

function reference(value: Capability, skillLabel: (name: string) => string = name => name): ReferenceInsert {
  const fields = [value.kind, value.id, value.label]
  const ref = JSON.stringify(value.resources ? [...fields, value.resources.skillIds, value.resources.mcpIds] : fields)
  return { source: capabilityReferenceSource, ref, label: value.kind === 'skill' ? skillLabel(value.label) : value.label, appearance: value.kind, clipboardText: capabilityClipboardText(ref) }
}

/** Prepare an editable creation request with a localized native skill reference; never submit. */
export function prepareSkillCreationDraft(input: SessionInput, template: string, label: string): void {
  const token = '/skill-creator'
  const start = template.indexOf('{skill}')
  input.setDraft(template.replace('{skill}', token))
  if (start < 0 || !input.insertReference({
    source: 'skill', ref: token, label, appearance: 'skill', clipboardText: token,
  }, { start, end: start + token.length, draftRev: input.state.getSnapshot().draftRev })) {
    throw new Error('toolbox/draft-unavailable')
  }
}

/**
 * Insert a selected skill reference into a prepared draft and focus the editor without submitting.
 * Mirrors {@link prependTeamReference} so the skill chip is visible before async choice loading finishes.
 */
export function prependSkillReference(
  input: SessionInput,
  skill: Pick<SkillItem, 'id' | 'name'>,
  skillLabel?: (name: string) => string,
): void {
  const prior = input.state.getSnapshot().occurrences.filter(item => item.source === capabilityReferenceSource)
  input.syncReferences(capabilityReferenceSource, prior.filter(item => {
    const decoded = decode(item.ref)
    return decoded?.kind !== 'skill' || decoded.id !== skill.id
  }).map(({ source, ref, label, clipboardText, appearance }) => ({
    source, ref, label, clipboardText, ...(appearance ? { appearance } : {}),
  })))
  const span = { start: 0, end: 0, draftRev: input.state.getSnapshot().draftRev }
  input.insertReference(reference({ kind: 'skill', id: skill.id, label: skill.name }, skillLabel), span)
  input.focus()
}

/**
 * Put the selected team on its own first line while retaining editable prose.
 * Any required skills and auto-preselected financial connectors stay encoded inside
 * the single team reference so the composer shows only the expert team name.
 * @param ctx - target Session scope with native input event handlers.
 * @param input - prepared native composer.
 * @param team - selected team from the reviewed catalog.
 * @param preselectedMcps - ready optional MCP connectors preselected alongside the team.
 */
export function prependTeamReference(ctx: Context, input: SessionInput, team: TeamItem, preselectedMcps: readonly McpItem[] = []): void {
  const prior = input.state.getSnapshot().occurrences.filter(item => item.source === capabilityReferenceSource)
  input.syncReferences(capabilityReferenceSource, prior.filter(item => decode(item.ref)?.kind !== 'team').map(({ source, ref, label, clipboardText, appearance }) => ({
    source, ref, label, clipboardText, ...(appearance ? { appearance } : {}),
  })))
  const { draft } = input.state.getSnapshot()
  const separator = /^[ \t]*\n/u.test(draft) ? '' : '\n'
  const span = () => ({ start: 0, end: 0, draftRev: input.state.getSnapshot().draftRev })
  const skillIds = [...new Set(team.requiredSkillIds)]
  const mcpIds = [...new Set(preselectedMcps.map(item => item.id))]
  const resources = skillIds.length || mcpIds.length ? { skillIds, mcpIds } : undefined
  if ((separator && !ctx.bail(ctx, 'slash/input-insert-text', { text: separator, span: span() }))
    || !input.insertReference(reference({ kind: 'team', id: team.id, label: team.name, ...(resources ? { resources } : {}) }), span())) {
    throw new Error('toolbox/draft-unavailable')
  }
}

function decode(ref: string): Capability | undefined {
  try {
    const value: unknown = JSON.parse(ref)
    if (!Array.isArray(value)) return undefined
    const [kind, id, label, skillIds, mcpIds] = value
    if ((kind !== 'team' && kind !== 'skill' && kind !== 'mcp') || typeof id !== 'string' || typeof label !== 'string') return undefined
    if (value.length === 3) return { kind, id, label }
    if (kind === 'team' && value.length === 5 && Array.isArray(skillIds) && Array.isArray(mcpIds)
      && skillIds.every(id => typeof id === 'string') && mcpIds.every(id => typeof id === 'string')) {
      return { kind, id, label, resources: { skillIds, mcpIds } }
    }
  } catch (error) {
    // Persisted drafts may contain references from a removed or older source.
    return undefined
  }
}

/** DSH reserves @path for files. The MCP id matches the server's tool namespace. */
function mcpMention(id: string, label: string): string {
  return `#MCP[${id} ${JSON.stringify(label)}]`
}

/**
 * Project a capability reference to readable clipboard and message text.
 * @param ref - source-owned serialized reference.
 * @returns the skill or connector mention.
 */
export function capabilityClipboardText(ref: string): string {
  const capability = decode(ref)
  if (!capability) throw new Error('toolbox/invalid-reference')
  if (capability.kind === 'mcp') return mcpMention(capability.id, capability.label)
  return `${capability.kind === 'skill' ? '$' : '@'}${capability.label}`
}

/**
 * Identify sent mentions independently of the current draft selection.
 * Disabled catalog entries remain recognizable in historical messages.
 * @param choice - the Session's loaded catalog.
 * @param presentation - optional localized labels and images; lookup names stay canonical.
 * @returns exact semantic mentions, or undefined before the catalog loads.
 */
export function capabilityTextReferences(choice: Choice | undefined, presentation?: (name: string) => { label: string; iconSrc?: string }): readonly UserTextReference[] | undefined {
  const catalog = choice?.catalog
  if (!catalog) return undefined
  return [
    ...catalog.skills.items.map(item => ({ text: `$${item.name}`, kind: 'skill' as const, name: item.name,
      ...(item.path === undefined ? {} : { path: item.path }),
      ...(presentation?.(item.name)),
    })),
    ...catalog.mcp.items.flatMap(item => {
      const reference = { kind: 'mcp' as const, name: item.label, iconSrc: mcpIcon(item.id) }
      return [{ ...reference, text: mcpMention(item.id, item.label) }, { ...reference, text: `@${item.label}` }]
    }),
    ...catalog.teams.items.map(item => ({ text: `@${item.name}`, kind: 'team' as const, name: item.name, iconSrc: teamIcon(item.id) })),
  ]
}

/**
 * Project selected capabilities to native editor references.
 * @param choice - current catalog and selection.
 * @returns references carrying stable capability identities and display labels.
 */
export function capabilityReferences(choice: Choice, skillLabel?: (name: string) => string): ReferenceInsert[] {
  const { draft, catalog } = choice
  if (draft.team) {
    const { id } = draft.team
    const { skillIds, mcpIds } = draft
    const label = catalog?.teams.items.find(item => item.id === id)?.name ?? id
    // The native draft persists reference identities. Keep explicit draft picks on the team chip.
    const resources = choice.phase !== 'fixed' && (skillIds.length || mcpIds.length) ? { skillIds, mcpIds } : undefined
    return [reference({ kind: 'team', id, label, ...(resources ? { resources } : {}) })]
  }
  const values: Capability[] = [
    ...draft.skillIds.map(id => ({ kind: 'skill' as const, id, label: catalog?.skills.items.find(item => item.id === id)?.name ?? id })),
    ...draft.mcpIds.map(id => ({ kind: 'mcp' as const, id, label: catalog?.mcp.items.find(item => item.id === id)?.label ?? id })),
  ]
  return values.map(value => reference(value, skillLabel))
}

function canEdit(choice: Choice): boolean {
  return choice.phase === 'draft' && !choice.unavailable && choice.catalog !== null
    && [choice.catalog.skills, choice.catalog.mcp, choice.catalog.teams].every(value => value.complete)
}

function adoptSkillReferences(choice: Choice, input: SessionInput): string[] {
  if (!canEdit(choice)) return []
  const adopted: string[] = []
  for (const occurrence of input.state.getSnapshot().occurrences) {
    if (occurrence.source !== 'skill' || occurrence.invalid) continue
    const skill = choice.catalog?.skills.items.find(item => `/${item.name}` === occurrence.ref
      && item.invocation.userInvocable && item.enabled && item.installed && item.readiness.state === 'ready')
    if (!skill) continue
    if (input.replaceReference(occurrence.occurrenceId, reference({ kind: 'skill', id: skill.id, label: skill.name }))) adopted.push(skill.id)
  }
  return adopted
}

function patchFromReferences(choice: Choice, refs: readonly string[]): Partial<Pick<SelectionDraft, 'team' | 'skillIds' | 'mcpIds'>> {
  const values = refs.flatMap(ref => { const value = decode(ref); return value ? [value] : [] })
  const teamReference = values.find(value => value.kind === 'team')
  const teamId = teamReference?.id
  const team = choice.catalog?.teams.items.find(item => item.id === teamId)
  const resources = teamReference ? teamReference.resources : choice.draft.team ? choice.draft : undefined
  const selectedIds = (kind: 'skill' | 'mcp') => values.filter(value => value.kind === kind).map(value => value.id)
  return {
    team: team ? { id: team.id, version: team.version, workflowId: team.workflowId }
      : choice.draft.team?.id === teamId ? choice.draft.team : null,
    skillIds: [...new Set([
      ...[...(resources?.skillIds ?? []), ...selectedIds('skill')].filter(id => choice.draft.skillIds.includes(id)
        || choice.catalog?.skills.items.some(item => item.id === id && item.enabled && item.installed && item.readiness.state === 'ready')),
      ...(team?.requiredSkillIds ?? []),
    ])],
    mcpIds: [...new Set([...(resources?.mcpIds ?? []), ...selectedIds('mcp')].filter(id => choice.draft.mcpIds.includes(id)
      || choice.catalog?.mcp.items.some(item => item.id === id && item.enabled && item.installed && item.readiness.state === 'ready')))],
  }
}

/**
 * Bind one retained Session and adopt native slash-picked skills into its selection.
 * Popup closure orders token consumption before reference insertion.
 * @param model - the selection owner.
 * @param sessionId - retained Session identity.
 * @param input - native editor facade.
 * @param popup - native popup state used to preserve its revision-guarded token.
 * @returns disposer for subscriptions owned by the Session and plugin scopes.
 */
export function bindInlineCapabilities(model: ToolboxModel, sessionId: string, input: SessionInput, popup: ObservableSnapshot<{ readonly open: boolean }>, skillLabel?: (name: string) => string): () => void {
  let applying = false
  let disposed = false
  let pending = false
  let synchronized = false
  let modelKey = ''
  let editorKey = ''
  const actual = () => input.state.getSnapshot().occurrences.filter(value => value.source === capabilityReferenceSource).map(value => value.ref)
  const synchronize = () => {
    pending = false
    let choice = model.state.getSnapshot().choices[sessionId]
    if (disposed || popup.getSnapshot().open || !choice?.catalog) return
    if (![choice.catalog.skills, choice.catalog.mcp, choice.catalog.teams].every(value => value.complete)) return
    const phase = input.state.getSnapshot().phase
    if (phase !== 'plain' && phase !== 'claimed') return
    const references = capabilityReferences(choice, skillLabel)
    applying = true
    try {
      const adopted = adoptSkillReferences(choice, input)
      const skillIds = choice.draft.skillIds
      if (adopted.some(id => !skillIds.includes(id))) {
        model.choose(sessionId, { skillIds: [...new Set([...skillIds, ...adopted])] })
        choice = model.state.getSnapshot().choices[sessionId]!
      }
      if (((!synchronized && actual().length > 0)
        || (synchronized && JSON.stringify(references) === modelKey && JSON.stringify(actual()) !== editorKey)) && canEdit(choice)) {
        model.choose(sessionId, patchFromReferences(choice, actual()))
        choice = model.state.getSnapshot().choices[sessionId]!
      }
      const selected = capabilityReferences(choice, skillLabel)
      const team = choice.draft.team
      if (team) {
        const existing = input.state.getSnapshot().occurrences.find(item => item.source === capabilityReferenceSource
          && item.appearance === 'team' && decode(item.ref)?.id === team.id)
        const teamReference = selected[0]!
        if (existing && existing.ref !== teamReference.ref) input.replaceReference(existing.occurrenceId, teamReference)
      }
      if (input.syncReferences(capabilityReferenceSource, selected)) {
        modelKey = JSON.stringify(selected)
        editorKey = JSON.stringify(actual())
        synchronized = true
      }
    } finally { applying = false }
  }
  // Input notifications can run inside Lexical's commit listener, outside an active $-edit.
  // Batch structural reconciliation after that commit; popup state also orders native token consumption.
  const schedule = () => {
    if (disposed || applying || pending) return
    pending = true
    queueMicrotask(synchronize)
  }
  const offs = [model.state.subscribe(schedule), input.state.subscribe(schedule), popup.subscribe(schedule)]
  schedule()
  return () => { disposed = true; for (const off of offs) off() }

}

/**
 * Remove one clicked reference through the native Add menu's selection owner.
 * @param model - the selection owner.
 * @param sessionId - Session whose draft is edited.
 * @param ref - clicked reference identity.
 * @returns whether the selection permits removal.
 */
export function removeInlineCapability(model: ToolboxModel, sessionId: string, ref: string): boolean {
  const choice = model.state.getSnapshot().choices[sessionId]
  const value = decode(ref)
  if (!choice || !value || !canEdit(choice)) return false
  const team = choice.catalog?.teams.items.find(item => item.id === choice.draft.team?.id)
  if (value.kind === 'skill' && team?.requiredSkillIds.includes(value.id)) return false
  const references = capabilityReferences(choice).filter(reference => reference.ref !== ref)
  model.choose(sessionId, patchFromReferences(choice, references.map(reference => reference.ref)))
  return true
}
