import { describe, expect, it } from 'vitest'
import type { Choice } from '../src/client/model.ts'
import { presentSkillCandidates } from '../src/ui/skill-menu.ts'
import { catalog, t } from './ui-fixture.ts'

function choiceWith(extra: Partial<Choice['catalog'] extends infer C ? NonNullable<C>['skills']['items'][number] : never>[], skillIds: string[] = []): Choice {
  const current = catalog()
  const base = current.skills.items[0]!
  current.skills.items = [base, ...extra.map(item => ({ ...base, ...item }))]
  return { draft: { expectedRevision: current.revision, team: null, skillIds, mcpIds: [] }, catalog: current, phase: 'draft', context: null, unavailable: false }
}

describe('native slash skill presentation', () => {
  it('matches the Add menu: document skills first, product labels, icons and searchable aliases', () => {
    const choice = choiceWith([{ id: 'bundled:translate', name: 'translate' }, { id: 'bundled:office-pdf', name: 'office-pdf' }])
    const rows = presentSkillCandidates(choice, [
      { name: 'translate', description: 'host text' }, { name: 'office-docx', description: 'host text' },
      { name: 'unknown', description: 'Host only' }, { name: 'office-pdf', description: 'host text' },
    ], t)
    expect(rows.map(row => row.name)).toEqual(['office-pdf', 'office-docx', 'translate', 'unknown'])
    expect(rows[1]).toMatchObject({ label: 'Documents', iconSrc: expect.any(String), keywords: expect.arrayContaining(['office-docx', 'Word']) })
    expect(rows[1]!.description).not.toBe('host text')
    // A skill the toolbox does not present keeps its canonical name and host description.
    expect(rows[3]).toEqual({ name: 'unknown', label: 'unknown', keywords: ['unknown'], description: 'Host only' })
  })

  it('greys out unavailable skills with the Add menu reason, checks selected ones, and hides non-invocable ones', () => {
    const choice = choiceWith([
      { id: 'user:off', name: 'off', enabled: false },
      { id: 'user:missing', name: 'missing', installed: false },
      { id: 'user:model-only', name: 'model-only', invocation: { modelInvocable: true, userInvocable: false } },
    ], ['bundled:office-docx'])
    const rows = presentSkillCandidates(choice, ['office-docx', 'off', 'missing', 'model-only'].map(name => ({ name })), t)
    expect(rows.map(row => [row.name, row.description, row.disabled, row.active])).toEqual([
      ['office-docx', expect.any(String), undefined, true],
      ['off', t('disabled'), true, undefined],
      ['missing', t('notInstalled'), true, undefined],
    ])
  })

  it('still presents labels and order before the toolbox catalog loads', () => {
    const rows = presentSkillCandidates(undefined, [{ name: 'translate' }, { name: 'office-xlsx' }], t)
    expect(rows.map(row => [row.name, row.disabled])).toEqual([['office-xlsx', undefined], ['translate', undefined]])
    expect(rows[0]!.iconSrc).toEqual(expect.any(String))
  })

  it('hides internal dsh-office helper subskills while preserving user-facing office document and other skills', () => {
    const allCandidates = [
      'office',
      'office-render',
      'office-recalculate',
      'office-export-pdf',
      'office-docx',
      'office-pptx',
      'office-xlsx',
      'office-pdf',
      'translate',
      'custom-store-skill',
    ].map(name => ({ name, description: `${name} desc` }))

    // Before choice loads: still hides the 4 internal Office subskills.
    const beforeLoad = presentSkillCandidates(undefined, allCandidates, t)
    expect(beforeLoad.map(row => row.name)).toEqual([
      'office-pdf', 'office-pptx', 'office-xlsx', 'office-docx', 'translate', 'custom-store-skill',
    ])

    // After choice loads (inventory excludes the 4 internal subskills): still hides them while preserving document skills.
    const choice = choiceWith([
      { id: 'bundled:office-pptx', name: 'office-pptx', provider: 'dsh-office' },
      { id: 'bundled:office-xlsx', name: 'office-xlsx', provider: 'dsh-office' },
      { id: 'bundled:office-pdf', name: 'office-pdf', provider: 'toolbox-profile' },
      { id: 'bundled:translate', name: 'translate', provider: 'toolbox-profile' },
      { id: 'user:custom-store-skill', name: 'custom-store-skill', origin: 'tpcoworkhub', provider: 'toolbox-profile' },
    ])
    const afterLoad = presentSkillCandidates(choice, allCandidates, t)
    expect(afterLoad.map(row => row.name)).toEqual([
      'office-pdf', 'office-pptx', 'office-xlsx', 'office-docx', 'translate', 'custom-store-skill',
    ])

    // Even if a stale catalog still carries dsh-office internal subskills, they stay hidden.
    const staleChoice = choiceWith([
      { id: 'bundled:office', name: 'office', provider: 'dsh-office' },
      { id: 'bundled:office-render', name: 'office-render', provider: 'dsh-office' },
      { id: 'bundled:office-recalculate', name: 'office-recalculate', provider: 'dsh-office' },
      { id: 'bundled:office-export-pdf', name: 'office-export-pdf', provider: 'dsh-office' },
      { id: 'bundled:office-pptx', name: 'office-pptx', provider: 'dsh-office' },
      { id: 'bundled:office-xlsx', name: 'office-xlsx', provider: 'dsh-office' },
      { id: 'bundled:office-pdf', name: 'office-pdf', provider: 'toolbox-profile' },
    ])
    expect(presentSkillCandidates(staleChoice, allCandidates, t).map(row => row.name)).toEqual([
      'office-pdf', 'office-pptx', 'office-xlsx', 'office-docx', 'translate', 'custom-store-skill',
    ])

    // A user-owned skill from toolbox-profile with the same name is not hidden.
    const userOverride = choiceWith([
      { id: 'user:office', name: 'office', origin: 'user', provider: 'toolbox-profile' },
    ])
    expect(presentSkillCandidates(userOverride, [{ name: 'office' }, { name: 'office-render' }, { name: 'office-docx' }], t).map(row => row.name)).toEqual([
      'office-docx', 'office',
    ])
  })
})
