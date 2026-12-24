import * as React from 'react'
import { createPortal } from 'react-dom'
import { Button, MenuSurface, Modal, Switch, useAnchoredPosition, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import { suggestionBatch, suggestionSkillLabel, type Suggestion } from './catalog.ts'
import type { PrepareSuggestionResult, UpgradeSuggestionResult } from './prepare.ts'
import type { SuggestionPreferences } from './preferences.ts'
import { ToolboxIcon } from '../Icon.tsx'
import type { T } from '../types.ts'

const POPOVER_GAP = 8
const POPOVER_MARGIN = 12
const READY_AUTO_DISMISS_MS = 2_000

type PopoverState =
  | { readonly kind: 'needs-email-config'; readonly item: Suggestion; readonly draftRev: number; readonly plainText: string }
  | { readonly kind: 'skill-disabled'; readonly item: Suggestion; readonly draftRev: number; readonly plainText: string; readonly skillId: string; readonly skillsRevision: number; readonly enabling: boolean; readonly error: string }
  | { readonly kind: 'ready'; readonly item: Suggestion }

interface PendingSettingsReturn {
  readonly item: Suggestion
  readonly draftRev: number
  readonly plainText: string
  sawSettingsOpen: boolean
}

function waitForLayoutFrame(signal: AbortSignal): Promise<boolean> {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve(!signal.aborted)
  return new Promise(resolve => {
    if (signal.aborted) { resolve(false); return }
    let frame = 0
    const onAbort = () => {
      cancelAnimationFrame(frame)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    frame = requestAnimationFrame(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(!signal.aborted)
    })
  })
}

function resolveCenteredPosition(
  anchor: HTMLElement | null,
  panel: HTMLElement | null,
): { style: React.CSSProperties; side: 'bottom' | 'top' } | null {
  if (!anchor) return null
  const rect = anchor.getBoundingClientRect()
  const width = panel?.offsetWidth ?? 0
  const height = panel?.offsetHeight ?? 0
  const viewportW = window.innerWidth
  const viewportH = window.innerHeight
  let side: 'bottom' | 'top' = 'bottom'
  let top = rect.bottom + POPOVER_GAP
  if (height > 0 && top + height > viewportH - POPOVER_MARGIN && rect.top - POPOVER_GAP - height >= POPOVER_MARGIN) {
    side = 'top'
    top = rect.top - POPOVER_GAP - height
  }
  if (height > 0) {
    top = Math.min(Math.max(top, POPOVER_MARGIN), Math.max(POPOVER_MARGIN, viewportH - height - POPOVER_MARGIN))
  }
  const anchorCenterX = rect.left + rect.width / 2
  let left = width > 0 ? anchorCenterX - width / 2 : rect.left
  if (width > 0) {
    left = Math.min(Math.max(left, POPOVER_MARGIN), Math.max(POPOVER_MARGIN, viewportW - width - POPOVER_MARGIN))
  }
  const arrowX = width > 0 ? Math.min(Math.max(anchorCenterX - left, 20), Math.max(20, width - 20)) : 20
  return {
    side,
    style: { left, top, '--tp-popover-arrow-x': `${arrowX}px` } as React.CSSProperties,
  }
}

export interface SuggestionsProps {
  sessionId: string | undefined
  disabled: boolean
  preferences: SuggestionPreferences
  t: T
  prepare(sessionId: string, item: Suggestion, signal: AbortSignal): Promise<PrepareSuggestionResult>
  upgradeSuggestion?(
    sessionId: string,
    item: Suggestion,
    expectedDraftRev: number,
    expectedPlainText: string,
    signal: AbortSignal,
  ): Promise<UpgradeSuggestionResult>
  enableSkill?(sessionId: string, skillId: string, expectedRevision: number): Promise<unknown>
  openEmailSettings?(options?: { returnToDraft?: boolean }): boolean
  subscribeSettingsOpen?(listener: (open: boolean) => void): () => void
}

export function Suggestions({
  sessionId,
  disabled,
  preferences,
  prepare,
  upgradeSuggestion,
  enableSkill,
  openEmailSettings,
  subscribeSettingsOpen,
  t,
}: SuggestionsProps) {
  const { enabled } = React.useSyncExternalStore(preferences.state.subscribe, preferences.state.getSnapshot)
  const [batch, setBatch] = React.useState(0)
  const [closing, setClosing] = React.useState(false)
  const [saveFailed, setSaveFailed] = React.useState(false)
  const [error, setError] = React.useState('')
  const [pending, setPending] = React.useState<string | null>(null)
  const [popover, setPopover] = React.useState<PopoverState | null>(null)
  const [centeredPosition, setCenteredPosition] = React.useState<{ style: React.CSSProperties; side: 'bottom' | 'top' } | null>(null)

  const operation = React.useRef<AbortController | null>(null)
  const cardRefs = React.useRef<Record<string, HTMLButtonElement | null>>({})
  const anchorRef = React.useRef<HTMLButtonElement | null>(null)
  const panelRef = React.useRef<HTMLDivElement | null>(null)
  const pendingReturnRef = React.useRef<PendingSettingsReturn | null>(null)
  const mountedRef = React.useRef(true)

  const popoverOpen = enabled && popover !== null
  anchorRef.current = popover ? (cardRefs.current[popover.item.id] ?? null) : null

  const cancel = React.useCallback(() => {
    operation.current?.abort()
    operation.current = null
    setPending(null)
  }, [])

  const dismissPopover = React.useCallback(() => {
    cancel()
    setPopover(null)
  }, [cancel])

  const anchoredPosition = useAnchoredPosition({
    open: popoverOpen,
    anchorRef,
    panelRef,
    side: 'bottom',
    align: 'start',
    gap: POPOVER_GAP,
    margin: POPOVER_MARGIN,
  })
  useDismissOnOutsidePointer(anchorRef, popoverOpen, nextOpen => {
    if (!nextOpen) dismissPopover()
  }, panelRef)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      operation.current?.abort()
      operation.current = null
      pendingReturnRef.current = null
    }
  }, [])

  React.useEffect(() => {
    setPopover(null)
    pendingReturnRef.current = null
    return () => {
      operation.current?.abort()
      operation.current = null
      pendingReturnRef.current = null
    }
  }, [sessionId, enabled])

  React.useLayoutEffect(() => {
    if (!popoverOpen) {
      setCenteredPosition(null)
      return
    }
    const place = () => {
      const next = resolveCenteredPosition(anchorRef.current, panelRef.current)
      if (next) setCenteredPosition(next)
    }
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(place)
      if (panelRef.current) observer.observe(panelRef.current)
      if (anchorRef.current) {
        observer.observe(anchorRef.current)
        const seat = anchorRef.current.closest('[data-composer-seat]')
        if (seat) observer.observe(seat)
      }
    }
    return () => {
      observer?.disconnect()
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [popoverOpen, popover?.kind, popover?.item.id, anchoredPosition])

  React.useEffect(() => {
    if (!popoverOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      dismissPopover()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [popoverOpen, dismissPopover])

  React.useEffect(() => {
    if (popover?.kind !== 'ready') return
    const timer = setTimeout(() => {
      setPopover(current => (current?.kind === 'ready' ? null : current))
    }, READY_AUTO_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [popover])

  React.useEffect(() => {
    if (!enabled || !sessionId || !subscribeSettingsOpen || !upgradeSuggestion) return
    return subscribeSettingsOpen(open => {
      const target = pendingReturnRef.current
      if (!target) return
      if (open) {
        target.sawSettingsOpen = true
        return
      }
      if (!target.sawSettingsOpen) return
      pendingReturnRef.current = null
      if (disabled) return
      cancel()
      const current = new AbortController()
      operation.current = current
      void (async () => {
        try {
          const result = await upgradeSuggestion(sessionId, target.item, target.draftRev, target.plainText, current.signal)
          if (!mountedRef.current || current.signal.aborted || result.kind !== 'upgraded') return
          if (!await waitForLayoutFrame(current.signal)) return
          if (!mountedRef.current || !cardRefs.current[target.item.id]) return
          setPopover({ kind: 'ready', item: target.item })
        } catch {
          // Keep the plain prompt silently if background refresh fails on return.
        } finally {
          if (operation.current === current) operation.current = null
        }
      })()
    })
  }, [enabled, sessionId, disabled, subscribeSettingsOpen, upgradeSuggestion, cancel])

  if (!enabled) return null

  const choose = async (item: Suggestion) => {
    if (!sessionId || disabled) return
    cancel()
    pendingReturnRef.current = null
    setPopover(null)
    setError('')
    const current = new AbortController()
    operation.current = current
    setPending(item.id)
    try {
      const result = await prepare(sessionId, item, current.signal)
      if (current.signal.aborted) return
      if (result.kind === 'needs-email-config') {
        if (!await waitForLayoutFrame(current.signal)) return
        if (!mountedRef.current || !cardRefs.current[item.id]) return
        setPopover({ kind: 'needs-email-config', item, draftRev: result.draftRev, plainText: result.plainText })
      } else if (result.kind === 'skill-disabled') {
        if (!await waitForLayoutFrame(current.signal)) return
        if (!mountedRef.current || !cardRefs.current[item.id]) return
        setPopover({
          kind: 'skill-disabled',
          item,
          draftRev: result.draftRev,
          plainText: result.plainText,
          skillId: result.skillId,
          skillsRevision: result.skillsRevision,
          enabling: false,
          error: '',
        })
      } else if (result.kind === 'unavailable') {
        setError(t('suggestionsUnavailable', { name: suggestionSkillLabel(item.skill!, t) }))
      }
    } catch {
      if (!current.signal.aborted) setError(t('suggestionsFailed'))
    } finally {
      if (operation.current === current) {
        operation.current = null
        setPending(null)
      }
    }
  }

  const handleOpenEmailSettings = () => {
    if (!popover || popover.kind !== 'needs-email-config') return
    const { item, draftRev, plainText } = popover
    setPopover(null)
    pendingReturnRef.current = { item, draftRev, plainText, sawSettingsOpen: false }
    const opened = openEmailSettings?.({ returnToDraft: true }) ?? false
    if (!opened) {
      pendingReturnRef.current = null
      setError(t('suggestionsUnavailable', { name: suggestionSkillLabel(item.skill ?? 'email', t) }))
    }
  }

  const handleEnableEmailSkill = async () => {
    if (!sessionId || disabled || !popover || popover.kind !== 'skill-disabled' || popover.enabling) return
    if (!enableSkill || !upgradeSuggestion) {
      const targetItem = popover.item
      setPopover(null)
      setError(t('suggestionsUnavailable', { name: suggestionSkillLabel(targetItem.skill ?? 'email', t) }))
      return
    }
    const { item, draftRev, plainText, skillId, skillsRevision } = popover
    cancel()
    const current = new AbortController()
    operation.current = current
    setPopover(prev => (prev && prev.kind === 'skill-disabled' ? { ...prev, enabling: true, error: '' } : prev))
    try {
      await enableSkill(sessionId, skillId, skillsRevision)
      if (!mountedRef.current || current.signal.aborted) return
      const result = await upgradeSuggestion(sessionId, item, draftRev, plainText, current.signal)
      if (!mountedRef.current || current.signal.aborted) return
      if (result.kind === 'upgraded') {
        if (!await waitForLayoutFrame(current.signal)) return
        if (!mountedRef.current || !cardRefs.current[item.id]) return
        setPopover({ kind: 'ready', item })
      } else if (result.kind === 'needs-email-config') {
        setPopover({ kind: 'needs-email-config', item, draftRev, plainText })
      } else if (result.kind === 'skill-disabled') {
        setPopover({
          kind: 'skill-disabled',
          item,
          draftRev,
          plainText,
          skillId: result.skillId,
          skillsRevision: result.skillsRevision,
          enabling: false,
          error: t('suggestionEmailEnableFailed'),
        })
      } else {
        setPopover(null)
      }
    } catch {
      if (mountedRef.current && !current.signal.aborted) {
        setPopover(prev => (prev && prev.kind === 'skill-disabled'
          ? { ...prev, enabling: false, error: t('suggestionEmailEnableFailed') }
          : prev))
      }
    } finally {
      if (operation.current === current) operation.current = null
    }
  }

  const panelStyle: React.CSSProperties = centeredPosition?.style ?? anchoredPosition ?? { visibility: 'hidden', left: 0, top: 0 }
  const popoverSide = centeredPosition?.side ?? 'bottom'

  return <section className="tp-task-suggestions" data-testid="task-suggestions" aria-label={t('suggestionsTitle')}>
    <header><span>{t('suggestionsTitle')}</span><div>
      <button type="button" data-testid="suggestions-refresh" onClick={() => {
        cancel()
        pendingReturnRef.current = null
        setPopover(null)
        setBatch(value => value + 1)
        setError('')
      }}>{t('suggestionsRefresh')}</button>
      <button type="button" className="tp-suggestions-close" aria-label={t('suggestionsClose')} onClick={() => {
        cancel()
        pendingReturnRef.current = null
        setPopover(null)
        setSaveFailed(false)
        setClosing(true)
      }}>
        <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15" /></svg>
      </button>
    </div></header>
    <ul>{suggestionBatch(batch).map(item => <li key={item.id}><button
      ref={node => { cardRefs.current[item.id] = node }}
      type="button"
      data-suggested-task={item.id}
      data-popover-open={popover?.item.id === item.id ? 'true' : undefined}
      disabled={disabled || !sessionId}
      aria-busy={pending === item.id}
      onClick={() => { void choose(item) }}
    >
      <span className="tp-suggestion-icon"><img src={item.icon} alt="" width="32" height="32" draggable={false} /></span><span className="tp-suggestion-copy"><strong>{t(item.title)}</strong><span title={t(item.label)}>{t(item.label)}</span></span>
    </button></li>)}</ul>
    {error && <p className="tp-suggestion-feedback" role="status">{error}</p>}
    {popover && typeof document !== 'undefined' && createPortal(
      <MenuSurface
        ref={panelRef}
        role={popover.kind === 'ready' ? 'status' : 'dialog'}
        aria-live={popover.kind === 'ready' ? 'polite' : undefined}
        aria-label={t(popover.item.title)}
        data-testid="suggestion-popover"
        data-popover-kind={popover.kind}
        data-popover-side={popoverSide}
        className="tp-suggestion-popover"
        style={panelStyle}
      >
        <span className="tp-suggestion-popover-arrow" aria-hidden="true" />
        {popover.kind === 'ready' ? (
          <div className="tp-suggestion-popover-ready" data-testid="suggestion-popover-ready">
            <span className="tp-suggestion-popover-check" aria-hidden="true">
              <ToolboxIcon name="check" size={14} />
            </span>
            <span>{t('suggestionEmailReadyHint')}</span>
          </div>
        ) : (
          <div className="tp-suggestion-popover-body">
            <div className="tp-suggestion-popover-message">
              <span className="tp-suggestion-popover-dot" data-tone={popover.kind === 'skill-disabled' ? 'warn' : 'info'} aria-hidden="true" />
              <p>{t(popover.kind === 'needs-email-config' ? 'suggestionEmailConfigHint' : 'suggestionEmailDisabledHint')}</p>
            </div>
            {popover.kind === 'skill-disabled' && popover.error ? (
              <p className="tp-suggestion-popover-error" data-testid="suggestion-popover-error" role="alert">{popover.error}</p>
            ) : null}
            <div className="tp-suggestion-popover-actions">
              {popover.kind === 'needs-email-config' ? (
                <button
                  type="button"
                  className="tp-suggestion-popover-btn"
                  data-testid="suggestion-popover-action"
                  onClick={handleOpenEmailSettings}
                >
                  {t('suggestionEmailConfigAction')}
                </button>
              ) : (
                <button
                  type="button"
                  className="tp-suggestion-popover-btn"
                  data-testid="suggestion-popover-action"
                  disabled={popover.enabling}
                  onClick={() => { void handleEnableEmailSkill() }}
                >
                  {popover.enabling ? <ToolboxIcon name="spinner" size={13} /> : null}
                  <span>{popover.enabling ? t('suggestionEmailEnabling') : t('suggestionEmailEnableAction')}</span>
                </button>
              )}
            </div>
          </div>
        )}
      </MenuSurface>,
      document.body,
    )}
    <Modal open={closing} title={t('suggestionsClose')} description={t('suggestionsCloseHint')} closeLabel={t('close')} showCloseButton={false} className="tp-toolbox-dialog tp-confirm-dialog" contentClassName="tp-toolbox-dialog-content" onClose={() => setClosing(false)}
      footer={<><Button variant="outline" data-modal-autofocus onClick={() => setClosing(false)}>{t('cancel')}</Button>
        <Button variant="primary" onClick={() => { try { preferences.setEnabled(false); setClosing(false); setError('') } catch { setSaveFailed(true) } }}>{t('suggestionsConfirm')}</Button></>}>
      {saveFailed ? <p role="alert">{t('suggestionsSaveFailed')}</p> : undefined}
    </Modal>
  </section>
}

export function SuggestionsSetting({ preferences, t }: { preferences: SuggestionPreferences; t: T }) {
  const { enabled } = React.useSyncExternalStore(preferences.state.subscribe, preferences.state.getSnapshot)
  const [failed, setFailed] = React.useState(false)
  return <div className="tp-suggestions-setting"><div><div>{t('suggestionsSetting')}</div><p>{t('suggestionsSettingHint')}</p>{failed && <p role="alert">{t('suggestionsSaveFailed')}</p>}</div>
    <Switch label={t('suggestionsSetting')} checked={enabled} onChange={value => { try { preferences.setEnabled(value); setFailed(false) } catch { setFailed(true) } }} />
  </div>
}
