/**
 * Settings → Mail & Phone container combining Office Email and Office Phone cards.
 *
 * Uses the full-window Settings title published by `tpcowork-ui` (no duplicate H1),
 * conditionally renders available service cards, surfaces one-click skill re-enable
 * notices when either built-in skill is disabled, and handles smooth card focus jumps
 * triggered from Skills cards.
 */
import * as React from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SkillItem } from '../contracts/index.ts'
import type { ToolboxState } from '../client/model.ts'
import { EmailSettingsCard, type EmailSettingsApi } from './EmailSettingsCard.tsx'
import { PhoneSettingsCard, type PhoneSettingsApi } from './PhoneSettingsCard.tsx'
import type { MailPhoneFocusStore, MailPhoneFocusTarget } from './mail-phone-focus.ts'
import type { T } from './types.ts'

const HIGHLIGHT_DURATION_MS = 1_200

export interface MailPhoneSettingsProps {
  t: T
  close?: () => void
  emailApi?: EmailSettingsApi
  phoneApi?: PhoneSettingsApi
  focusStore?: MailPhoneFocusStore
  toolboxState?: ObservableSnapshot<ToolboxState>
  onEnableSkill?: (item: SkillItem, revision: number) => Promise<unknown>
  onRefreshSkills?: () => void
  onChanged?: () => void
}

const emptySubscribe = () => () => {}

export function MailPhoneSettings({
  t,
  close,
  emailApi,
  phoneApi,
  focusStore,
  toolboxState,
  onEnableSkill,
  onRefreshSkills,
  onChanged,
}: MailPhoneSettingsProps) {
  const emailCardRef = React.useRef<HTMLElement | null>(null)
  const phoneCardRef = React.useRef<HTMLElement | null>(null)
  const [highlighted, setHighlighted] = React.useState<MailPhoneFocusTarget | null>(null)
  const [returnToDraft, setReturnToDraft] = React.useState(false)
  const [focusSeqByTarget, setFocusSeqByTarget] = React.useState<{ email: number; phone: number }>({ email: 0, phone: 0 })
  const [enablingSkillName, setEnablingSkillName] = React.useState<'email' | 'call' | null>(null)
  const highlightTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  const focusIntent = React.useSyncExternalStore(
    listener => (focusStore ? focusStore.subscribe(listener) : emptySubscribe()),
    () => focusStore?.getSnapshot() ?? null,
    () => null,
  )

  const state = React.useSyncExternalStore(
    listener => (toolboxState ? toolboxState.subscribe(listener) : emptySubscribe()),
    () => toolboxState?.getSnapshot() ?? null,
    () => null,
  )

  // Warm the skills inventory once if the user entered Settings directly without visiting Toolbox.
  React.useEffect(() => {
    if (toolboxState && !toolboxState.getSnapshot().skills.value && !toolboxState.getSnapshot().skills.loading) {
      onRefreshSkills?.()
    }
  }, [toolboxState, onRefreshSkills])

  React.useEffect(() => () => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = null
    }
  }, [])

  React.useEffect(() => {
    if (!focusIntent || !focusStore) return
    const { target, seq, returnToDraft: wantsReturn } = focusIntent
    const available = target === 'email' ? Boolean(emailApi) : Boolean(phoneApi)
    focusStore.consume(seq)
    setReturnToDraft(target === 'email' && available && wantsReturn)
    if (!available) return

    setHighlighted(target)
    setFocusSeqByTarget(prev => ({ ...prev, [target]: seq }))
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null
      setHighlighted(current => (current === target ? null : current))
    }, HIGHLIGHT_DURATION_MS)

    let innerFrame = 0
    // Wait two frames so SettingsRoot's `<div key={active}>` mount and modal autofocus settle first.
    const outerFrame = requestAnimationFrame(() => {
      innerFrame = requestAnimationFrame(() => {
        const element = target === 'email' ? emailCardRef.current : phoneCardRef.current
        if (element && typeof element.scrollIntoView === 'function') {
          element.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        }
      })
    })
    return () => {
      cancelAnimationFrame(outerFrame)
      if (innerFrame) cancelAnimationFrame(innerFrame)
    }
  }, [focusIntent, focusStore, emailApi, phoneApi])

  const skillsCatalog = state?.skills.value ?? null
  const emailSkill = skillsCatalog?.items.find(item => item.name === 'email')
  const callSkill = skillsCatalog?.items.find(item => item.name === 'call')

  const enableSkill = (kind: 'email' | 'call', item: SkillItem | undefined) => {
    if (!item || !skillsCatalog || !onEnableSkill || enablingSkillName !== null) return
    setEnablingSkillName(kind)
    void onEnableSkill(item, skillsCatalog.revision).catch(() => undefined).finally(() => {
      setEnablingSkillName(current => (current === kind ? null : current))
    })
  }

  return (
    <div className="tp-mp-page" data-testid="mail-phone-settings-page">
      <p className="tp-mp-intro">{t('mailPhoneSettingsSubtitle')}</p>

      {emailApi ? (
        <EmailSettingsCard
          api={emailApi}
          t={t}
          cardRef={emailCardRef}
          highlighted={highlighted === 'email'}
          focusSeq={focusSeqByTarget.email}
          skillDisabled={Boolean(emailSkill && !emailSkill.enabled)}
          enablingSkill={enablingSkillName === 'email'}
          {...(emailSkill && onEnableSkill ? { onEnableSkill: () => enableSkill('email', emailSkill) } : {})}
          {...(onChanged ? { onChanged } : {})}
          {...(returnToDraft && close ? { onReturnToDraft: close } : {})}
        />
      ) : null}

      {phoneApi ? (
        <PhoneSettingsCard
          api={phoneApi}
          t={t}
          cardRef={phoneCardRef}
          highlighted={highlighted === 'phone'}
          focusSeq={focusSeqByTarget.phone}
          skillDisabled={Boolean(callSkill && !callSkill.enabled)}
          enablingSkill={enablingSkillName === 'call'}
          {...(callSkill && onEnableSkill ? { onEnableSkill: () => enableSkill('call', callSkill) } : {})}
          {...(onChanged ? { onChanged } : {})}
        />
      ) : null}
    </div>
  )
}
