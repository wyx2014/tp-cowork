import type { SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { Choice, ToolboxModel } from '../../client/model.ts'
import type { SkillItem } from '../../contracts/index.ts'
import { capabilityReferences } from '../inline-capabilities.ts'
import { suggestionSkillLabel, type Suggestion } from './catalog.ts'
import type { T } from '../types.ts'

export type PrepareSuggestionResult =
  | { readonly kind: 'ready' }
  | { readonly kind: 'needs-email-config'; readonly draftRev: number; readonly plainText: string }
  | { readonly kind: 'skill-disabled'; readonly draftRev: number; readonly plainText: string; readonly skillId: string; readonly skillsRevision: number }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'cancelled' }

export type UpgradeSuggestionResult =
  | { readonly kind: 'upgraded' }
  | { readonly kind: 'needs-email-config' }
  | { readonly kind: 'skill-disabled'; readonly skillId: string; readonly skillsRevision: number }
  | { readonly kind: 'skipped' }

function isReadyChoice(choice: Choice | undefined): choice is Choice & { catalog: NonNullable<Choice['catalog']> } {
  return Boolean(
    choice?.catalog && !choice.unavailable && choice.phase === 'draft'
    && [choice.catalog.skills, choice.catalog.mcp, choice.catalog.teams].every(value => value.complete),
  )
}

function writeSkillDraft(
  sessionId: string,
  item: Suggestion,
  skill: SkillItem,
  input: SessionInput,
  model: ToolboxModel,
  t: T,
): void {
  const template = t(item.prompt, { skill: '{skill}' })
  const token = `$${skill.name}`
  const text = template.replace('{skill}', token)
  // The selection and native editor share one synchronous write, so reconciliation cannot insert a duplicate mention.
  model.choose(sessionId, { team: null, skillIds: [skill.id], mcpIds: [] })
  input.setDraft(text)
  const reference = capabilityReferences(model.state.getSnapshot().choices[sessionId]!, name => suggestionSkillLabel(name, t))[0]!
  const start = template.indexOf('{skill}')
  if (start < 0 || !input.insertReference(reference, { start, end: start + token.length, draftRev: input.state.getSnapshot().draftRev })) {
    throw new Error('toolbox/draft-unavailable')
  }
  input.focus()
}

function classifyEmailFallback(
  named: readonly SkillItem[],
  skillsRevision: number,
): { kind: 'skill-disabled'; skillId: string; skillsRevision: number } | { kind: 'needs-email-config' } | null {
  if (named.length !== 1) return null
  const skill = named[0]!
  if (!skill.enabled) return { kind: 'skill-disabled', skillId: skill.id, skillsRevision }
  if (skill.readiness.state === 'blocked' && skill.readiness.reasons.some(reason => reason.code === 'needs-configuration')) {
    return { kind: 'needs-email-config' }
  }
  return null
}

/** Resolve once, then replace the native draft and its selection together; never submit. */
export async function prepareSuggestion(options: {
  sessionId: string; item: Suggestion; input: SessionInput; model: ToolboxModel; loadChoice(): Promise<void>; signal: AbortSignal; t: T
}): Promise<PrepareSuggestionResult> {
  const { sessionId, item, input, model, signal, t } = options
  const revision = input.state.getSnapshot().draftRev
  await options.loadChoice()
  const state = input.state.getSnapshot()
  if (signal.aborted || state.draftRev !== revision || !['plain', 'claimed'].includes(state.phase)) return { kind: 'cancelled' }
  const choice = model.state.getSnapshot().choices[sessionId]
  if (!isReadyChoice(choice)) throw new Error('toolbox/selection-unavailable')
  const named = item.skill
    ? choice.catalog.skills.items.filter(skill => skill.name === item.skill && skill.installed && skill.invocation.userInvocable)
    : []
  const readyCandidates = named.filter(skill => skill.enabled && skill.readiness.state === 'ready')
  const skill = readyCandidates.length === 1 ? readyCandidates[0] : undefined
  if (skill) {
    writeSkillDraft(sessionId, item, skill, input, model, t)
    return { kind: 'ready' }
  }
  const template = t(item.prompt, { skill: '{skill}' })
  const plainLabel = item.skill ? suggestionSkillLabel(item.skill, t) : ''
  const plainText = template.replace('{skill}', plainLabel)
  model.choose(sessionId, { team: null, skillIds: [], mcpIds: [] })
  input.setDraft(plainText)
  const draftRev = input.state.getSnapshot().draftRev
  input.focus()
  if (!item.skill) return { kind: 'ready' }
  if (item.skill === 'email') {
    const emailFallback = classifyEmailFallback(named, choice.catalog.skills.revision)
    if (emailFallback?.kind === 'skill-disabled') {
      return { kind: 'skill-disabled', draftRev, plainText, skillId: emailFallback.skillId, skillsRevision: emailFallback.skillsRevision }
    }
    if (emailFallback?.kind === 'needs-email-config') {
      return { kind: 'needs-email-config', draftRev, plainText }
    }
  }
  return { kind: 'unavailable' }
}

/**
 * Re-check skill readiness and upgrade an untouched plain-text suggestion draft in-place
 * to include the native skill reference chip. Never overwrites user edits and never submits.
 */
export async function upgradeSuggestionWithSkill(options: {
  sessionId: string
  item: Suggestion
  expectedDraftRev: number
  expectedPlainText: string
  input: SessionInput
  model: ToolboxModel
  loadChoice(): Promise<void>
  signal: AbortSignal
  t: T
}): Promise<UpgradeSuggestionResult> {
  const { sessionId, item, expectedDraftRev, expectedPlainText, input, model, signal, t } = options
  if (!item.skill) return { kind: 'skipped' }
  const unchanged = () => {
    const current = input.state.getSnapshot()
    return !signal.aborted
      && current.draftRev === expectedDraftRev
      && current.draft === expectedPlainText
      && ['plain', 'claimed'].includes(current.phase)
  }
  if (!unchanged()) return { kind: 'skipped' }
  await options.loadChoice()
  if (!unchanged()) return { kind: 'skipped' }
  const choice = model.state.getSnapshot().choices[sessionId]
  if (!isReadyChoice(choice)) return { kind: 'skipped' }
  const named = choice.catalog.skills.items.filter(skill => skill.name === item.skill && skill.installed && skill.invocation.userInvocable)
  const readyCandidates = named.filter(skill => skill.enabled && skill.readiness.state === 'ready')
  if (readyCandidates.length === 1) {
    writeSkillDraft(sessionId, item, readyCandidates[0]!, input, model, t)
    return { kind: 'upgraded' }
  }
  if (item.skill === 'email') {
    const emailFallback = classifyEmailFallback(named, choice.catalog.skills.revision)
    if (emailFallback) return emailFallback
  }
  return { kind: 'skipped' }
}
