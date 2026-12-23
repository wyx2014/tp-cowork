/** TpcoworkHub presentation; credentials, downloads and installation stay on the Host. */
import * as React from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Catalog, InstallRequest, TpcoworkHubApi, TpcoworkHubSkill, SkillItem } from '../../contracts/index.ts'
import { FloatingToast, useFloatingToast, type SectionProps } from '../shared.tsx'
import { failureKey, visibleFailure, useHubOperation as useOperation } from './operation.tsx'
import type { UiKey } from '../locales.ts'
import { SectionLayout } from '../layout.tsx'
import { ToolboxDetail } from '../Editor.tsx'
import { ToolboxIcon } from '../Icon.tsx'

type Snapshot = Awaited<ReturnType<TpcoworkHubApi['detail']>>
export type StoreConflictReason = 'other-hub' | 'local-import' | 'unmanaged' | 'protected'
type ReplaceableConflictReason = Exclude<StoreConflictReason, 'protected'>
export type StoreSkillStatus =
  | { kind: 'installed-current'; local?: SkillItem; modified: boolean }
  | { kind: 'update-available'; local: SkillItem; modified: boolean }
  | { kind: 'conflict-other-source'; local: SkillItem; reason: StoreConflictReason; modified: boolean }
  | { kind: 'not-installed' }

type PendingConfirm =
  | { item: TpcoworkHubSkill; conflict: 'replace-owned'; reinstall: boolean; local?: SkillItem; modified: false; snapshot?: Snapshot }
  | { item: TpcoworkHubSkill; conflict: 'replace-user'; reason: ReplaceableConflictReason | 'modified'; local?: SkillItem; modified: boolean; snapshot?: Snapshot }

function isProtectedConflict(status: StoreSkillStatus): boolean {
  return status.kind === 'conflict-other-source' && status.reason === 'protected'
}

function isAuthExpiredError(error: unknown): boolean {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  return /session-expired|login-required/.test(code)
}

/** Ask the desktop shell to re-read the Hub account so LoginGate and sidebar sync immediately. */
function syncDesktopAccountState(): void {
  const bridge = (globalThis as { dshDesktop?: { tpcoworkHub?: { state?: () => Promise<unknown> } } }).dshDesktop?.tpcoworkHub
  if (typeof bridge?.state === 'function') void bridge.state().catch(() => undefined)
}

function downloadable(item: TpcoworkHubSkill) {
  // Older public catalog responses omit moderation fields.
  return (!item.visibility && !item.approvalStatus) || (item.visibility === 'public' && item.approvalStatus === 'approved')
}

function formatVersion(version?: string): string {
  const trimmed = version?.trim()
  if (!trimmed) return ''
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`
}

/** Format raw byte counts into human-readable units (B / KB / MB). */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/gu, ' ')
}

function unquoteYamlScalar(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'string') return parsed
    } catch { /* fall through */ }
    return raw.slice(1, -1).replace(/\\(["\\])/gu, '$1')
  }
  if (raw.length >= 2 && raw.startsWith('\'') && raw.endsWith('\'')) {
    return raw.slice(1, -1).replace(/''/gu, '\'')
  }
  return raw
}

/** Extract `description` from SKILL.md YAML frontmatter to recover full text when Hub DB summary is truncated. */
export function extractFrontmatterDescription(markdown?: string): string | undefined {
  if (!markdown) return undefined
  const lines = markdown.replace(/^\uFEFF/u, '').split(/\r?\n/u)
  if (lines[0]?.trim() !== '---') return undefined
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '---' || trimmed === '...') { end = i; break }
  }
  if (end < 0) return undefined
  for (let i = 1; i < end; i++) {
    const match = /^description\s*:\s*(.*)$/u.exec(lines[i]!)
    if (!match) continue
    const rest = match[1]!.trim()
    if (/^[|>][+-]?\d*$/u.test(rest)) {
      const parts: string[] = []
      for (let j = i + 1; j < end; j++) {
        const next = lines[j]!
        if (next.trim() === '') continue
        if (!/^[ \t]/u.test(next)) break
        parts.push(next.trim())
      }
      const joined = collapseWhitespace(parts.join(' '))
      return joined || undefined
    }
    const parts: string[] = rest ? [rest] : []
    for (let j = i + 1; j < end; j++) {
      const next = lines[j]!
      if (!/^[ \t]+/u.test(next)) break
      const trimmed = next.trim()
      if (trimmed) parts.push(trimmed)
    }
    const raw = collapseWhitespace(parts.join(' '))
    const cleaned = collapseWhitespace(unquoteYamlScalar(raw))
    return cleaned || undefined
  }
  return undefined
}

/** Prefer the full SKILL.md frontmatter description whenever the Hub summary was hard-truncated without ellipsis. */
export function resolveStoreDetailDescription(summary: string, markdown?: string): string {
  const collapsedSummary = collapseWhitespace(summary)
  const fmDesc = extractFrontmatterDescription(markdown)
  if (fmDesc) {
    if (!collapsedSummary) return fmDesc
    if (fmDesc.length > collapsedSummary.length && fmDesc.startsWith(collapsedSummary)) return fmDesc
  }
  return collapsedSummary
}

function skillDirectoryOf(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)
}

/**
 * Resolve a store item's relationship to locally installed skills.
 * Same-source installations match strictly by `hubSkillId` and compare `versionId`;
 * name-only matches surface as `conflict-other-source` (including non-replaceable
 * `bundled` / `project` skills as `reason: 'protected'`) so another entry is never mislabeled as installed.
 */
export function resolveStoreSkillStatus(
  item: TpcoworkHubSkill,
  skills: Catalog<SkillItem> | null,
  installedVersions: ReadonlyMap<string, string> = new Map(),
): StoreSkillStatus {
  const installed = (skills?.items ?? []).filter(local => local.installed)
  const locals = installed.filter(local => ['user', 'tpcoworkhub'].includes(local.origin))
  const optimistic = installedVersions.get(item.id)
  const exact = locals.find(local => local.origin === 'tpcoworkhub' && local.hubSkillId === item.id)
  if (exact) {
    if (optimistic !== undefined && (!item.versionId || optimistic === item.versionId)) {
      return { kind: 'installed-current', local: exact, modified: false }
    }
    const modified = exact.managed === false
    const upToDate = Boolean(item.versionId) && exact.version === item.versionId
    return upToDate
      ? { kind: 'installed-current', local: exact, modified }
      : { kind: 'update-available', local: exact, modified }
  }
  if (optimistic !== undefined && (!item.versionId || optimistic === item.versionId)) {
    return { kind: 'installed-current', modified: false }
  }
  const candidates = new Set(
    [item.skillName, item.name]
      .filter((value): value is string => Boolean(value))
      .map(value => value.toLowerCase()),
  )
  const protectedConflict = installed.find(
    local => (local.origin === 'bundled' || local.origin === 'project') && candidates.has(local.name.toLowerCase()),
  )
  if (protectedConflict) {
    return { kind: 'conflict-other-source', local: protectedConflict, reason: 'protected', modified: false }
  }
  const conflict = locals.find(local => candidates.has(local.name.toLowerCase()))
  if (conflict) {
    const reason: ReplaceableConflictReason = conflict.origin === 'tpcoworkhub'
      ? 'other-hub'
      : conflict.managed === true ? 'local-import' : 'unmanaged'
    return { kind: 'conflict-other-source', local: conflict, reason, modified: conflict.managed === false }
  }
  return { kind: 'not-installed' }
}

function actionLabelKey(status: StoreSkillStatus): UiKey {
  if (status.kind === 'not-installed') return 'storeDownload'
  if (status.kind === 'conflict-other-source' || status.modified) return 'storeReplaceLocal'
  if (status.kind === 'installed-current') return 'storeReinstall'
  return 'update'
}

function Badges({ item, status, t }: { item: TpcoworkHubSkill; status: StoreSkillStatus; t: SectionProps['t'] }) {
  return <>
    <span className="tp-store-badge" data-tone="store">{t('storeBadge')}</span>
    {['pending', 'rejected'].includes(item.approvalStatus ?? '') && <span className="tp-store-badge" data-tone={item.approvalStatus}>{t(item.approvalStatus === 'pending' ? 'storePending' : 'storeRejected')}</span>}
    {status.kind === 'installed-current' && <span className="tp-store-badge" data-tone="installed">{t('storeInstalledCurrent')}</span>}
    {status.kind === 'update-available' && <span className="tp-store-badge" data-tone="update">{t('storeUpdateAvailable')}</span>}
    {status.kind === 'conflict-other-source' && <span className="tp-store-badge" data-tone="conflict">{t(status.reason === 'protected' ? 'storeProtectedConflict' : 'storeLocalConflict')}</span>}
    {status.kind !== 'not-installed' && status.modified && <span className="tp-store-badge" data-tone="modified">{t('storeLocalModified')}</span>}
  </>
}

function confirmDescription(confirm: PendingConfirm, t: SectionProps['t']): string {
  if (confirm.conflict === 'replace-owned') {
    return `${t(confirm.reinstall ? 'storeReinstallConfirm' : 'storeUpdateConfirm', { name: confirm.item.name })}\n${t('storeUpdateSafeHint')}`
  }
  const localName = confirm.local?.name ?? confirm.item.skillName ?? confirm.item.name
  const params = { localName, name: confirm.item.name }
  if (confirm.reason === 'unmanaged') return t('storeReplaceUnmanagedConfirm', params)
  if (confirm.modified) return t('storeReplaceModifiedConfirm', params)
  if (confirm.reason === 'other-hub') return t('storeReplaceOtherHubConfirm', params)
  return t('storeReplaceLocalImportConfirm', params)
}

export function TpcoworkHub({ available, epoch, skills, t, query, actions, pendingSkill, onConsumePendingSkill }: SectionProps & {
  available: boolean
  epoch: number
  skills: Catalog<SkillItem> | null
  pendingSkill?: TpcoworkHubSkill | null
  onConsumePendingSkill?: () => void
}) {
  const [account, setAccount] = React.useState<Awaited<ReturnType<TpcoworkHubApi['account']>> | null>(null)
  const [rows, setRows] = React.useState<TpcoworkHubSkill[]>([])
  const [cursor, setCursor] = React.useState<string | undefined>()
  const [loading, setLoading] = React.useState(false)
  const [failed, setFailed] = React.useState<UiKey | null>(null)
  const [detail, setDetail] = React.useState<{ item: TpcoworkHubSkill; focusId: string; scrollTop: number } | null>(null)
  const [confirm, setConfirm] = React.useState<PendingConfirm | null>(null)
  const [installedVersions, setInstalledVersions] = React.useState<Map<string, string>>(() => new Map())
  const [installing, setInstalling] = React.useState(false)
  const [acting, setActing] = React.useState<string | null>(null)
  const [revision, setRevision] = React.useState(0)
  const [detailRevision, setDetailRevision] = React.useState(0)
  const generation = React.useRef(0)
  const installController = React.useRef<AbortController | null>(null)
  const mountedRef = React.useRef(true)
  const lastPendingSkillRef = React.useRef<TpcoworkHubSkill | null>(null)
  const anchorRef = React.useRef<HTMLDivElement>(null)
  const installToast = useFloatingToast()
  const operation = useOperation(t)
  const listId = React.useId()
  const refresh = () => setRevision(value => value + 1)
  React.useEffect(() => { setInstalledVersions(new Map()) }, [skills])
  React.useEffect(() => {
    if (!pendingSkill) {
      lastPendingSkillRef.current = null
      return
    }
    if (lastPendingSkillRef.current === pendingSkill) return
    lastPendingSkillRef.current = pendingSkill
    setConfirm(null)
    setDetail({ item: pendingSkill, focusId: `${listId}-pending`, scrollTop: 0 })
    onConsumePendingSkill?.()
  }, [pendingSkill, onConsumePendingSkill, listId])
  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      installController.current?.abort()
      installController.current = null
    }
  }, [])
  React.useEffect(() => {
    if (!available) return
    let active = true
    generation.current++
    const controller = new AbortController()
    setLoading(true); setFailed(null); setRows([]); setCursor(undefined)
    void (async () => {
      try {
        const status = await actions.hubAccount()
        if (!active) return
        setAccount(status)
        if (status.state === 'expired') syncDesktopAccountState()
        if (!status.configured) { setDetail(null); setConfirm(null); return }
        const page = await actions.hubList({ query }, controller.signal)
        if (active) { setRows(page.items); setCursor(page.cursor) }
      } catch (error) {
        if (active) {
          setFailed(failureKey(error))
          const expiredErr = isAuthExpiredError(error)
          if (expiredErr) syncDesktopAccountState()
          void actions.hubAccount().then(status => {
            if (!active) return
            setAccount(status)
            if (!expiredErr && status.state === 'expired') syncDesktopAccountState()
          }, () => {})
        }
      } finally { if (active) setLoading(false) }
    })()
    return () => { active = false; controller.abort(); generation.current++ }
  }, [available, epoch, query, revision, actions.hubAccount, actions.hubList])
  const statusOf = (item: TpcoworkHubSkill) => resolveStoreSkillStatus(item, skills, installedVersions)
  const canInstall = !!account?.configured && !installing && !operation.busy
  const cancelInstall = () => { installController.current?.abort() }
  const install = (item: TpcoworkHubSkill, conflict: InstallRequest['conflict'] = 'reject', snapshot?: Snapshot, reinstall = false) => {
    if (!canInstall || !downloadable(item) || installController.current) return
    const current = new AbortController()
    installController.current = current
    setInstalling(true)
    setActing(item.id)
    const pendingKey: UiKey = conflict === 'replace-user' ? 'storeReplacing' : conflict === 'replace-owned' ? (reinstall ? 'storeReinstalling' : 'storeUpdating') : 'storeDownloading'
    const succeededKey: UiKey = conflict === 'replace-user' ? 'storeReplaceSucceeded' : conflict === 'replace-owned' ? (reinstall ? 'storeReinstallSucceeded' : 'storeUpdateSucceeded') : 'storeDownloadSucceeded'
    const failedKey: UiKey = conflict === 'replace-user' ? 'storeReplaceFailedReason' : conflict === 'replace-owned' ? (reinstall ? 'storeReinstallFailedReason' : 'storeUpdateFailedReason') : 'storeDownloadFailedReason'
    installToast.show('pending', t(pendingKey, { name: item.name }))
    void (async () => {
      try {
        if (snapshot && !downloadable({ ...item, ...snapshot.skill })) throw { code: 'tpcoworkhub/package-changed' }
        const versionId = snapshot?.skill.versionId || undefined
        const result = await actions.hubInstall({
          requestId: crypto.randomUUID(),
          source: { kind: 'tpcoworkhub', skillId: item.id, ...(versionId ? { versionId } : {}) },
          scope: { kind: 'user' },
          conflict,
        }, current.signal)
        if (result.state === 'failed' || result.state === 'cancelled') throw result.error ?? { code: result.state === 'cancelled' ? 'tpcoworkhub/cancelled' : 'tpcoworkhub/operation-failed' }
        if (!mountedRef.current) return
        if (current.signal.aborted) {
          setConfirm(null)
          installToast.show('cancelled', t('cancelled'))
          return
        }
        setInstalledVersions(previous => {
          const next = new Map(previous)
          next.set(item.id, versionId ?? item.versionId ?? '')
          return next
        })
        setConfirm(null)
        try { await actions.refreshSkills() } catch { /* Local catalog errors are surfaced in Skills. */ }
        if (!mountedRef.current) return
        installToast.show('success', t(succeededKey, { name: item.name }))
      } catch (error) {
        if (!mountedRef.current) return
        setConfirm(null)
        const key = failureKey(error)
        if (current.signal.aborted && key !== 'hubUncertain') {
          installToast.show('cancelled', t('cancelled'))
        } else {
          if (key === 'hubPackageChanged') {
            setDetailRevision(value => value + 1)
            refresh()
          }
          const visible = visibleFailure(key)
          if (visible) {
            installToast.show('failure', t(failedKey, { name: item.name, reason: t(visible) }))
          } else {
            installToast.clear()
            const expiredErr = isAuthExpiredError(error)
            if (expiredErr) syncDesktopAccountState()
            void actions.hubAccount().then(status => {
              if (!mountedRef.current) return
              setAccount(status)
              if (!expiredErr && status.state === 'expired') syncDesktopAccountState()
            }, () => {})
          }
        }
      } finally {
        if (installController.current === current) installController.current = null
        if (mountedRef.current) { setActing(null); setInstalling(false) }
      }
    })()
  }
  const download = (item: TpcoworkHubSkill, snapshot?: Snapshot) => {
    const status = statusOf(item)
    if (status.kind === 'not-installed') {
      install(item, 'reject', snapshot)
      return
    }
    if (status.kind === 'conflict-other-source') {
      if (status.reason === 'protected') {
        installToast.show('failure', t('storeDownloadFailedReason', { name: item.name, reason: t('hubNameConflict') }))
        return
      }
      setConfirm({ item, conflict: 'replace-user', reason: status.reason, local: status.local, modified: status.modified, ...(snapshot ? { snapshot } : {}) })
      return
    }
    if (status.modified) {
      setConfirm({ item, conflict: 'replace-user', reason: 'modified', ...(status.local ? { local: status.local } : {}), modified: true, ...(snapshot ? { snapshot } : {}) })
      return
    }
    setConfirm({ item, conflict: 'replace-owned', reinstall: status.kind === 'installed-current', ...(status.local ? { local: status.local } : {}), modified: false, ...(snapshot ? { snapshot } : {}) })
  }
  const failure = visibleFailure(failed)
  const toastNode = <FloatingToast toast={installToast.toast} anchor={anchorRef} closeLabel={t('storeToastClose')} cancelLabel={t('storeCancelDownload')} onCancel={cancelInstall} onClose={installToast.clear} />
  const showOpenFolder = Boolean(confirm && confirm.conflict === 'replace-user' && confirm.local?.path)
  const showHighRiskWarning = Boolean(confirm && confirm.conflict === 'replace-user' && (confirm.modified || confirm.reason === 'unmanaged'))
  const confirmActionKey: UiKey = confirm?.conflict === 'replace-user' ? 'storeReplaceLocal' : confirm?.conflict === 'replace-owned' && confirm.reinstall ? 'storeReinstall' : 'update'
  const confirmDialog = confirm && <Modal
    open
    className="tp-toolbox-dialog tp-confirm-dialog"
    contentClassName="tp-toolbox-dialog-content"
    title={t(confirm.conflict === 'replace-user' ? 'storeReplaceTitle' : confirmActionKey)}
    description={confirmDescription(confirm, t)}
    closeLabel={t('close')}
    showCloseButton={false}
    onClose={() => { if (!installing) setConfirm(null) }}
    footer={<>
      {showOpenFolder && <Button variant="outline" disabled={installing} onClick={() => { void actions.openSkillDirectory(skillDirectoryOf(confirm.local!.path!)) }}><ToolboxIcon name="folder" size={14} />{t('openSkillDirectory')}</Button>}
      <Button variant="outline" data-modal-autofocus disabled={installing} onClick={() => setConfirm(null)}>{t('cancel')}</Button>
      <Button variant="primary" className={confirm.conflict === 'replace-user' && confirm.modified ? 'tp-dialog-danger' : undefined} disabled={!canInstall} onClick={() => install(confirm.item, confirm.conflict, confirm.snapshot, confirm.conflict === 'replace-owned' && confirm.reinstall)}>{t(confirmActionKey)}</Button>
    </>}>
    {showHighRiskWarning && <p className="tp-store-replace-warning" role="alert">{t('storeReplaceModifiedWarning')}</p>}
  </Modal>
  if (detail) return <>{toastNode}<HubDetail key={detail.item.id} item={detail.item} refreshRevision={detailRevision} statusOf={statusOf} actions={actions} t={t} canInstall={canInstall} busy={installing} anchorRef={anchorRef} returnFocusId={detail.focusId} returnScrollTop={detail.scrollTop}
    onDownload={snapshot => download({ ...detail.item, ...snapshot.skill }, snapshot)} onClose={() => { if (!installing) setDetail(null) }} />{confirmDialog}</>
  if (!available) return <SectionLayout><p role="status">{t('unavailable')}</p></SectionLayout>
  return <SectionLayout>
    {toastNode}
    {loading && <div className="tp-store-loading" role="status"><ToolboxIcon name="spinner" size={20} />{t('storeLoading')}</div>}
    {failure && <><p role="alert">{t(failure)}</p><Button onClick={refresh}>{t('refresh')}</Button></>}
    {operation.feedback}
    {!loading && !failed && account?.configured && !rows.length && <p className="tp-toolbox-empty">{t(query.trim() ? 'noMatches' : 'storeEmpty')}</p>}
    <div ref={anchorRef} className="tp-store-list" aria-busy={loading}>{rows.map((item, index) => {
      const status = statusOf(item), busy = acting === item.id
      const actionLabel = t(actionLabelKey(status))
      const isReinstall = status.kind === 'installed-current' && !status.modified
      const metaLine = [item.ownerHandle ? `@${item.ownerHandle}` : '', formatVersion(item.version)].filter(Boolean).join(' · ')
      const openDetail = (target: HTMLElement) => {
        if (installing || operation.busy) return
        setDetail({ item, focusId: `${listId}-${index}`, scrollTop: target.closest('.tp-toolbox')?.scrollTop ?? 0 })
      }
      return <article className="tp-store-card" key={item.id} data-skill-store-card>
        <div className="tp-store-card-main" onClick={event => {
          if (typeof window !== 'undefined' && window.getSelection()?.toString()) return
          openDetail(event.currentTarget)
        }}>
          <span className="tp-store-icon"><ToolboxIcon name="report" size={18} /></span>
          <span className="tp-store-card-body"><span className="tp-store-card-title"><span className="tp-store-name">/{item.name}</span><Badges item={item} status={status} t={t} /></span>
            <span className="tp-store-description">{item.description || t('storeNoDescription')}</span>
            {metaLine && <span className="tp-store-meta">{metaLine}</span>}
            {!!item.tags?.length && <span className="tp-store-tags">{item.tags.join(' · ')}</span>}
          </span>
        </div>
        <div className="tp-toolbox-actions tp-store-card-actions">
          <Button id={`${listId}-${index}`} aria-label={`${t('detail')}: /${item.name}`} disabled={installing || operation.busy} onClick={event => openDetail(event.currentTarget)}>{t('detail')}</Button>
          {downloadable(item) && !isProtectedConflict(status) && <Button className={`tp-store-download${isReinstall ? ' tp-store-reinstall' : ''}`} aria-label={`${actionLabel}: /${item.name}`} title={actionLabel} disabled={!canInstall} onClick={() => download(item)}>
            <ToolboxIcon name={busy ? 'spinner' : status.kind === 'not-installed' ? 'download' : 'refresh'} size={14} />{actionLabel}
          </Button>}
        </div>
      </article>
    })}</div>
    {cursor && <div className="tp-store-more"><Button disabled={loading || installing || operation.busy} onClick={() => { void operation.run(async signal => {
      const expected = generation.current
      try {
        const page = await actions.hubList({ query, cursor }, signal)
        if (generation.current !== expected) return
        setRows(previous => [...previous, ...page.items.filter(item => !previous.some(row => row.id === item.id))]); setCursor(page.cursor)
      } catch (error) {
        if (isAuthExpiredError(error)) {
          syncDesktopAccountState()
          void actions.hubAccount().then(status => { if (mountedRef.current) setAccount(status) }, () => {})
        }
        throw error
      }
    }, null) }}>{t('more')}</Button></div>}
    {confirmDialog}
  </SectionLayout>
}
function HubDetail({ item, refreshRevision, statusOf, actions, t, onClose, onDownload, canInstall, busy, anchorRef, returnFocusId, returnScrollTop }: {
  item: TpcoworkHubSkill; refreshRevision: number; statusOf(skill: TpcoworkHubSkill): StoreSkillStatus; actions: SectionProps['actions']; t: SectionProps['t']; onClose(): void; onDownload(snapshot: Snapshot): void; canInstall: boolean; busy: boolean; anchorRef: React.RefObject<HTMLDivElement>; returnFocusId: string; returnScrollTop: number
}) {
  const [detail, setDetail] = React.useState<Snapshot | null>(null)
  const [failed, setFailed] = React.useState<UiKey | null>(null)
  const [retry, setRetry] = React.useState(0)
  React.useEffect(() => {
    let active = true
    const controller = new AbortController()
    setFailed(null)
    setDetail(null)
    void actions.hubDetail({ id: item.id, preview: true }, controller.signal).then(
      value => { if (active) setDetail(value) },
      error => {
        if (!active) return
        setFailed(failureKey(error))
        if (isAuthExpiredError(error)) syncDesktopAccountState()
      },
    )
    return () => { active = false; controller.abort() }
  }, [item.id, actions.hubDetail, retry, refreshRevision])
  const current = { ...item, ...detail?.skill }
  const status = statusOf(current)
  const actionLabel = t(actionLabelKey(status))
  const isReinstall = status.kind === 'installed-current' && !status.modified
  const subtitle = resolveStoreDetailDescription(current.description, detail?.content) || t('storeNoDescription')
  const failure = visibleFailure(failed)
  return <ToolboxDetail title={`/${current.name}`} subtitle={subtitle} section="tpcoworkhub" t={t} pending={busy} onClose={onClose} returnFocusId={returnFocusId} returnScrollTop={returnScrollTop} className="tp-store-detail"
    actions={downloadable(current) && !isProtectedConflict(status) && <Button {...(isReinstall ? { variant: 'outline' as const } : {})} className={isReinstall ? 'tp-store-reinstall' : 'tp-toolbox-primary'} disabled={!detail?.skill.versionId || !canInstall} onClick={() => { if (detail) onDownload(detail) }}><ToolboxIcon name={busy ? 'spinner' : status.kind === 'not-installed' ? 'download' : 'refresh'} />{actionLabel}</Button>}>
    <div ref={anchorRef} className="tp-store-detail-meta">
      <Badges item={current} status={status} t={t} />
      {current.ownerHandle && <span>{t('storeAuthor', { author: current.ownerHandle })}</span>}
      {current.version && <span>{t('version')} {current.version}</span>}
      {current.skillName && current.skillName !== current.name && <span>/{current.skillName}</span>}
    </div>
    {isProtectedConflict(status) && <p className="tp-store-protected-note" role="note">{t('hubNameConflict')}</p>}
    {!!current.tags?.length && <div className="tp-store-detail-tags">{current.tags.map(tag => <span key={tag}>{tag}</span>)}</div>}
    {failure ? <div><p role="alert">{t(failure)}</p><Button onClick={() => setRetry(value => value + 1)}>{t('refresh')}</Button></div> : !detail && !failed ? <div className="tp-store-loading" role="status"><ToolboxIcon name="spinner" size={20} />{t('loading')}</div> : detail && <>
      <section className="tp-toolbox-detail-section"><h2>{t('skillContent')}</h2><pre className="tp-toolbox-content">{detail.content || t('storeNoContent')}</pre></section>
      <section className="tp-toolbox-detail-section"><h2>{t('resources')} · {detail.files.length}</h2><ul className="tp-toolbox-detail-list">{detail.files.map(file => <li key={file.path}><code>{file.path}</code><span className="tp-toolbox-meta">{formatFileSize(file.size)}</span></li>)}</ul></section>
    </>}
  </ToolboxDetail>
}
