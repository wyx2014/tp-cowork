/** Sidebar brand-bar "Hot skills" pill trigger and portaled Top 10 download-ranked dropdown. */
import * as React from 'react'
import { createPortal } from 'react-dom'
import { MenuSurface, useAnchoredPosition, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InstallRequest, SkillItem, TpcoworkHubSkill } from '../contracts/index.ts'
import type { UiKey } from './locales.ts'
import type { HotSkillsProps } from './types.ts'
import { FloatingToast, useFloatingToast } from './shared.tsx'
import { ToolboxIcon } from './Icon.tsx'
import { resolveStoreSkillStatus, type StoreSkillStatus } from './tpcoworkhub/index.tsx'
import { failureKey, visibleFailure } from './tpcoworkhub/operation.tsx'

const POPULAR_LIMIT = 10
const POPOVER_GAP = 6
const POPOVER_MARGIN = 12

function isAuthExpiredError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  return /session-expired|login-required/.test(code)
}

function syncDesktopAccountState(): void {
  const bridge = (globalThis as { dshDesktop?: { tpcoworkHub?: { state?: () => Promise<unknown> } } }).dshDesktop?.tpcoworkHub
  if (typeof bridge?.state === 'function') void bridge.state().catch(() => undefined)
}

/** Format positive download counts compactly with tabular numerals; hide zero or missing values. */
export function formatHotSkillDownloads(count?: number): string {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return ''
  const rounded = Math.round(count)
  if (rounded >= 10_000) return `${(rounded / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return rounded.toLocaleString('en-US')
}

function resolveAnchorCoordinates(
  anchor: HTMLElement | null,
  panel: HTMLElement | null,
): React.CSSProperties | null {
  if (!anchor) return null
  const rect = anchor.getBoundingClientRect()
  const width = panel?.offsetWidth ?? 0
  const height = panel?.offsetHeight ?? 0
  let left = rect.left
  let top = rect.bottom + POPOVER_GAP
  if (width > 0) left = Math.min(Math.max(left, POPOVER_MARGIN), window.innerWidth - width - POPOVER_MARGIN)
  if (height > 0) top = Math.min(Math.max(top, POPOVER_MARGIN), window.innerHeight - height - POPOVER_MARGIN)
  return { left, top }
}

type RowMode = 'installed' | 'update' | 'not-installed' | 'conflict' | 'modified'

function classifyRow(status: StoreSkillStatus): { mode: RowMode; local?: SkillItem | undefined } {
  if (status.kind === 'not-installed') return { mode: 'not-installed' }
  if (status.kind === 'conflict-other-source') {
    // Same-name bundled or project skills are locally ready to launch even though they cannot be overwritten.
    if (status.reason === 'protected') return { mode: 'installed', local: status.local }
    return { mode: 'conflict', local: status.local }
  }
  if (status.modified) return { mode: 'modified', local: status.local }
  if (status.kind === 'update-available') return { mode: 'update', local: status.local }
  return { mode: 'installed', local: status.local }
}

export function HotSkills({ t, useToolbox, ...actions }: HotSkillsProps): React.ReactElement | null {
  const state = useToolbox(value => value)
  const [open, setOpen] = React.useState(false)
  const [items, setItems] = React.useState<TpcoworkHubSkill[]>([])
  const [loading, setLoading] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState<UiKey | null>(null)
  const [installedVersions, setInstalledVersions] = React.useState<Map<string, string>>(() => new Map())
  const [acting, setActing] = React.useState<{ id: string; kind: 'install' | 'update' } | null>(null)
  const [repositioned, setRepositioned] = React.useState<React.CSSProperties | null>(null)

  const rootRef = React.useRef<HTMLDivElement>(null)
  const triggerRef = React.useRef<HTMLButtonElement>(null)
  const panelRef = React.useRef<HTMLDivElement>(null)
  const loadController = React.useRef<AbortController | null>(null)
  const installController = React.useRef<AbortController | null>(null)
  const mountedRef = React.useRef(true)
  const skillsRef = React.useRef(state.skills.value)
  skillsRef.current = state.skills.value

  const menuId = React.useId()
  const toast = useFloatingToast()

  const anchoredPosition = useAnchoredPosition({
    open,
    anchorRef: triggerRef,
    panelRef,
    side: 'bottom',
    align: 'start',
    gap: POPOVER_GAP,
    margin: POPOVER_MARGIN,
  })
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)

  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      loadController.current?.abort()
      loadController.current = null
      installController.current?.abort()
      installController.current = null
    }
  }, [])

  React.useEffect(() => { setInstalledVersions(new Map()) }, [state.skills.value])

  React.useEffect(() => {
    setRepositioned(null)
  }, [anchoredPosition, open])

  // Track sidebar resizing while open (useAnchoredPosition observes panel and window, not anchor movement).
  React.useEffect(() => {
    if (!open || typeof ResizeObserver === 'undefined') return
    const trigger = triggerRef.current
    if (!trigger) return
    const observer = new ResizeObserver(() => {
      const next = resolveAnchorCoordinates(triggerRef.current, panelRef.current)
      if (next) setRepositioned(next)
    })
    observer.observe(trigger)
    if (trigger.parentElement) observer.observe(trigger.parentElement)
    return () => observer.disconnect()
  }, [open])

  const loadPopular = React.useCallback((forceRefresh = false) => {
    loadController.current?.abort()
    const controller = new AbortController()
    loadController.current = controller
    setLoading(true)
    setErrorKey(null)
    void actions.hubPopular({ limit: POPULAR_LIMIT, ...(forceRefresh ? { forceRefresh: true } : {}) }, controller.signal).then(
      page => {
        if (!mountedRef.current || loadController.current !== controller) return
        setItems(page.items.slice(0, POPULAR_LIMIT))
        setLoading(false)
      },
      error => {
        if (!mountedRef.current || loadController.current !== controller || controller.signal.aborted) return
        const key = failureKey(error)
        if (isAuthExpiredError(error)) syncDesktopAccountState()
        setErrorKey(key)
        setLoading(false)
      },
    )
  }, [actions.hubPopular])

  const hubDisabled = state.description?.modules.tpcoworkhub === false

  React.useEffect(() => {
    if (!open) {
      loadController.current?.abort()
      loadController.current = null
      return
    }
    if (hubDisabled) return
    loadPopular(false)
    if (!state.skills.value && !state.skills.loading && state.description?.modules.skills !== false) {
      void actions.refreshSkills().catch(() => undefined)
    }
  }, [open, state.epoch, hubDisabled, loadPopular])

  React.useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [open])

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const panel = panelRef.current
    if (!panel) return
    const focusables = [...panel.querySelectorAll<HTMLElement>('[data-hot-skills-focusable="true"]:not(:disabled)')]
    if (!focusables.length) return
    event.preventDefault()
    const current = document.activeElement instanceof HTMLElement ? focusables.indexOf(document.activeElement) : -1
    let nextIndex = 0
    if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = focusables.length - 1
    else if (event.key === 'ArrowDown') nextIndex = current < 0 ? 0 : (current + 1) % focusables.length
    else nextIndex = current <= 0 ? focusables.length - 1 : current - 1
    focusables[nextIndex]?.focus()
  }

  const runInstallOrUpdate = (item: TpcoworkHubSkill, kind: 'install' | 'update') => {
    if (installController.current || acting) return
    const controller = new AbortController()
    installController.current = controller
    setActing({ id: item.id, kind })
    const conflict: InstallRequest['conflict'] = kind === 'update' ? 'replace-owned' : 'reject'
    const pendingKey: UiKey = kind === 'update' ? 'storeUpdating' : 'storeDownloading'
    const succeededKey: UiKey = kind === 'update' ? 'storeUpdateSucceeded' : 'storeDownloadSucceeded'
    const failedKey: UiKey = kind === 'update' ? 'storeUpdateFailedReason' : 'storeDownloadFailedReason'
    toast.show('pending', t(pendingKey, { name: item.name }))
    void (async () => {
      try {
        const result = await actions.hubInstall({
          requestId: crypto.randomUUID(),
          source: { kind: 'tpcoworkhub', skillId: item.id, ...(item.versionId ? { versionId: item.versionId } : {}) },
          scope: { kind: 'user' },
          conflict,
        }, controller.signal)
        if (result.state === 'failed' || result.state === 'cancelled') {
          throw result.error ?? { code: result.state === 'cancelled' ? 'tpcoworkhub/cancelled' : 'tpcoworkhub/operation-failed' }
        }
        if (!mountedRef.current) return
        if (controller.signal.aborted) {
          toast.show('cancelled', t('cancelled'))
          return
        }
        setInstalledVersions(previous => {
          const next = new Map(previous)
          next.set(item.id, item.versionId || '')
          return next
        })
        try { await actions.refreshSkills() } catch { /* Local catalog errors are surfaced in Skills. */ }
        if (!mountedRef.current) return
        toast.show('success', t(succeededKey, { name: item.name }))
      } catch (error) {
        if (!mountedRef.current) return
        const key = failureKey(error)
        if (controller.signal.aborted && key !== 'hubUncertain') {
          toast.show('cancelled', t('cancelled'))
        } else {
          if (key === 'hubPackageChanged' && open) loadPopular(true)
          const visible = visibleFailure(key)
          if (visible) {
            toast.show('failure', t(failedKey, { name: item.name, reason: t(visible) }))
          } else {
            toast.clear()
            if (isAuthExpiredError(error)) syncDesktopAccountState()
          }
        }
      } finally {
        if (installController.current === controller) installController.current = null
        if (mountedRef.current) setActing(null)
      }
    })()
  }

  const handleRowMainClick = (item: TpcoworkHubSkill, status: StoreSkillStatus) => {
    const { mode, local } = classifyRow(status)
    setOpen(false)
    if (mode === 'installed' || mode === 'update') {
      const latestStatus = resolveStoreSkillStatus(item, skillsRef.current, installedVersions)
      const resolvedLocal = latestStatus.kind !== 'not-installed' ? (latestStatus.local ?? local) : local
      if (resolvedLocal) {
        actions.useInstalledSkill(resolvedLocal)
        return
      }
    }
    actions.openStoreSkill(item)
  }

  if (hubDisabled) return null

  const position = repositioned ?? anchoredPosition
  const panelStyle: React.CSSProperties = position
    ? position
    : { visibility: 'hidden', left: 0, top: 0 }

  return (
    <div ref={rootRef} className="tp-hot-skills-root">
      <button
        ref={triggerRef}
        type="button"
        className="tp-hot-skills-trigger"
        data-testid="hot-skills-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(previous => !previous)}
      >
        <span>{t('hotSkills')}</span>
        <span className="tp-hot-skills-chevron" aria-hidden="true">
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="m4 6 4 4 4-4" />
          </svg>
        </span>
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <MenuSurface
          ref={panelRef}
          id={menuId}
          role="menu"
          aria-label={t('hotSkillsMenuLabel')}
          data-testid="hot-skills-menu"
          className="tp-hot-skills-menu"
          style={panelStyle}
          onKeyDown={handleMenuKeyDown}
        >
          <div className="tp-hot-skills-header">
            <span className="tp-hot-skills-header-title">{t('hotSkillsHeader')}</span>
            <button
              type="button"
              className="tp-hot-skills-refresh"
              data-testid="hot-skills-refresh"
              data-loading={loading ? 'true' : undefined}
              aria-label={t('hotSkillsRefresh')}
              title={t('hotSkillsRefresh')}
              disabled={loading}
              onClick={() => loadPopular(true)}
            >
              <ToolboxIcon name="refresh" size={13} />
            </button>
          </div>

          <div className="tp-hot-skills-body" aria-busy={loading}>
            {loading && items.length === 0 ? (
              <div className="tp-hot-skills-state" role="status" data-testid="hot-skills-loading">
                <span className="tp-hot-skills-state-inline">
                  <ToolboxIcon name="spinner" size={15} />
                  <span>{t('hotSkillsLoading')}</span>
                </span>
              </div>
            ) : errorKey && items.length === 0 ? (
              <div className="tp-hot-skills-state" role="alert" data-testid="hot-skills-error">
                <span>{t(errorKey)}</span>
                {errorKey !== 'hubUnconfigured' && (
                  <button
                    type="button"
                    className="tp-hot-skills-retry"
                    data-testid="hot-skills-retry"
                    data-hot-skills-focusable="true"
                    onClick={() => loadPopular(true)}
                  >
                    {t('hotSkillsRetry')}
                  </button>
                )}
              </div>
            ) : items.length === 0 ? (
              <div className="tp-hot-skills-state" data-testid="hot-skills-empty">
                <span>{t('hotSkillsEmpty')}</span>
              </div>
            ) : (
              items.map((item, index) => {
                const status = resolveStoreSkillStatus(item, state.skills.value, installedVersions)
                const { mode } = classifyRow(status)
                const hasAction = mode === 'not-installed' || mode === 'update'
                const isThisActing = acting?.id === item.id
                const anyActing = acting !== null
                const title = item.displayName?.trim() || item.name
                const downloadsText = formatHotSkillDownloads(item.downloads)

                return (
                  <div
                    key={item.id}
                    className="tp-hot-skills-row"
                    data-testid={`hot-skills-item-${index}`}
                    data-status={mode}
                    data-has-action={hasAction ? 'true' : undefined}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="tp-hot-skills-row-main"
                      data-hot-skills-focusable="true"
                      data-testid={`hot-skills-row-main-${index}`}
                      onClick={() => handleRowMainClick(item, status)}
                    >
                      <span className="tp-hot-skills-rank" data-top={index < 3 ? 'true' : undefined}>
                        {index + 1}
                      </span>
                      <span className="tp-hot-skills-info">
                        <span className="tp-hot-skills-title-line">
                          <span className="tp-hot-skills-name">{title}</span>
                          {downloadsText && (
                            <span
                              className="tp-hot-skills-downloads"
                              data-testid={`hot-skills-downloads-${index}`}
                              title={t('hotSkillsDownloadsTitle', { count: String(item.downloads ?? 0) })}
                            >
                              <ToolboxIcon name="download" size={11} />
                              <span>{downloadsText}</span>
                            </span>
                          )}
                        </span>
                        <span className="tp-hot-skills-desc">
                          {item.description || t('storeNoDescription')}
                        </span>
                      </span>
                      {!hasAction && (
                        <span
                          className="tp-hot-skills-badge"
                          data-tone={mode}
                          data-testid={`hot-skills-badge-${index}`}
                        >
                          {mode === 'installed'
                            ? t('hotSkillsInstalled')
                            : mode === 'modified'
                              ? t('hotSkillsModified')
                              : t('hotSkillsConflict')}
                        </span>
                      )}
                    </button>

                    {mode === 'not-installed' && (
                      <button
                        type="button"
                        className="tp-hot-skills-action"
                        data-tone="install"
                        data-testid={`hot-skills-action-${index}`}
                        disabled={anyActing}
                        onClick={event => {
                          event.stopPropagation()
                          runInstallOrUpdate(item, 'install')
                        }}
                      >
                        {isThisActing && <ToolboxIcon name="spinner" size={11} />}
                        <span>{isThisActing ? t('hotSkillsInstalling') : t('hotSkillsInstall')}</span>
                      </button>
                    )}

                    {mode === 'update' && (
                      <button
                        type="button"
                        className="tp-hot-skills-action"
                        data-tone="update"
                        data-testid={`hot-skills-action-${index}`}
                        disabled={anyActing}
                        onClick={event => {
                          event.stopPropagation()
                          runInstallOrUpdate(item, 'update')
                        }}
                      >
                        {isThisActing && <ToolboxIcon name="spinner" size={11} />}
                        <span>{isThisActing ? t('hotSkillsUpdating') : t('hotSkillsUpdate')}</span>
                      </button>
                    )}
                  </div>
                )
              })
            )}
          </div>

          <div className="tp-hot-skills-footer">
            <button
              type="button"
              role="menuitem"
              className="tp-hot-skills-browse-all"
              data-hot-skills-focusable="true"
              data-testid="hot-skills-browse-all"
              onClick={() => {
                setOpen(false)
                actions.openStoreTab()
              }}
            >
              <span>{t('hotSkillsBrowseAll')}</span>
              <span aria-hidden="true">→</span>
            </button>
          </div>
        </MenuSurface>,
        document.body,
      )}

      <FloatingToast
        toast={toast.toast}
        closeLabel={t('storeToastClose')}
        cancelLabel={t('storeCancelDownload')}
        onCancel={() => installController.current?.abort()}
        onClose={toast.clear}
      />
    </div>
  )
}
