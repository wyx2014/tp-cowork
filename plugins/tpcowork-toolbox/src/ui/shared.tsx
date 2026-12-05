import * as React from 'react'
import { createPortal } from 'react-dom'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Readiness } from '../contracts/index.ts'
import type { Load } from '../client/model.ts'
import type { T, UiActions } from './types.ts'
import type { UiKey } from './locales.ts'
import { ToolboxIcon } from './Icon.tsx'
import { createFloatingToast } from './floating-toast.js'

export const { FloatingToast, useFloatingToast } = createFloatingToast(React, createPortal, () => <ToolboxIcon name="spinner" size={16} />)

/** Local operation lifecycle; abortable probes stop on cancel or unmount. */
export function useOperation(t: T) {
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<UiKey | null>(null)
  const [failed, setFailed] = React.useState(false)
  const controller = React.useRef<AbortController | null>(null)
  React.useEffect(() => () => { controller.current?.abort() }, [])
  const run = async (operation: (signal: AbortSignal) => Promise<void>, success: UiKey | null = 'saved') => {
    if (controller.current) return
    const current = new AbortController(); controller.current = current
    setBusy(true); setNotice(null); setFailed(false)
    try { await operation(current.signal); if (!current.signal.aborted) setNotice(success) }
    catch (error) { if (!current.signal.aborted) { setFailed(true); setNotice(operationFailure(error)) } }
    finally { if (controller.current === current) { controller.current = null; if (!current.signal.aborted) setBusy(false) } }
  }
  return { busy, run, feedback: notice ? <p role={failed ? 'alert' : 'status'}>{t(notice)}</p> : null,
    cancel: () => { controller.current?.abort(); controller.current = null; setBusy(false); setFailed(false); setNotice('cancelled') } }
}
export function ReadinessBadge({ value, enabled = true, t }: { value: Readiness; enabled?: boolean; t: T }) {
  const state = enabled ? value.state : 'disabled'
  return <span className="tp-toolbox-badge" data-state={state}>{t(state)}</span>
}
export function Reasons({ value }: { value: Readiness }) { return value.reasons.length ? <ul className="tp-toolbox-reasons">{value.reasons.map((reason, i) => <li key={i}>{reason.message}</li>)}</ul> : null }
export function LoadNotice<TValue extends { complete: boolean }>({ load, available, empty, t }: { load: Load<TValue>; available: boolean; empty: boolean; t: T }) {
  return <>{load.loading && !load.value && <p role="status">{t('loading')}</p>}{load.failed && <p role="alert">{t('failed')}</p>}
    {!available && <p role="status">{t('unavailable')}</p>}{available && load.value?.complete && !load.loading && !load.failed && empty && <p className="tp-toolbox-empty">{t('empty')}</p>}</>
}
export function ConfirmRemove({ name, description, onClose, onConfirm, busy, disabled, feedback, t }: { name: string; description?: string; onClose(): void; onConfirm(): void; busy: boolean; disabled?: boolean; feedback?: React.ReactNode; t: T }) {
  return <Modal open className="tp-toolbox-dialog tp-confirm-dialog" contentClassName="tp-toolbox-dialog-content" title={t('confirmRemove', { name })} description={description ?? t('removeHint')} closeLabel={t('close')} showCloseButton={false} onClose={() => { if (!busy) onClose() }}
    footer={<><Button variant="outline" data-modal-autofocus disabled={busy} onClick={onClose}>{t('cancel')}</Button><Button variant="primary" className="tp-dialog-danger" disabled={busy || disabled} onClick={onConfirm}>{t('remove')}</Button></>}>
    {feedback}
  </Modal>
}
export type SectionProps = { t: T; query: string; actions: UiActions }

function errorDetail(error: unknown): string {
  if (!error || typeof error !== 'object') return typeof error === 'string' ? error : ''
  const record = error as { code?: unknown; message?: unknown; details?: unknown }
  const reason = record.details && typeof record.details === 'object' && 'reason' in record.details
    ? String((record.details as { reason?: unknown }).reason ?? '')
    : ''
  return `${record.code ?? ''} ${reason} ${record.message ?? ''}`
}

export function operationFailure(error: unknown): UiKey {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
  if (code === 'toolbox/stale-selection') return 'stale'
  if (code === 'toolbox/pinned-mcp-changed') return 'pinnedMcpChanged'
  if (code === 'toolbox/pinned-skill-changed') return 'pinnedSkillChanged'
  if (code === 'toolbox/pinned-team-changed') return 'pinnedTeamChanged'
  const detail = errorDetail(error)
  if (detail.includes('toolbox/pinned-mcp-changed')) return 'pinnedMcpChanged'
  if (detail.includes('toolbox/pinned-skill-changed')) return 'pinnedSkillChanged'
  if (detail.includes('toolbox/pinned-team-changed')) return 'pinnedTeamChanged'
  if (detail.includes('toolbox/stale-selection')) return 'stale'
  if (code === 'skills/bundled-protected') return 'skillBundledProtected'
  if (code === 'skills/user-modified') return 'skillModified'
  if (code === 'skills/not-owned') return 'skillUnmanaged'
  if (code === 'skills/name-conflict') return 'skillConflict'
  if (code === 'skills/source-mismatch') return 'skillSourceMismatch'
  if (code === 'skills/invalid-frontmatter') return 'skillInvalidFrontmatter'
  if (code === 'skills/invalid-archive' || code === 'skills/unsupported-package') return 'skillInvalidPackage'
  if (code === 'skills/resource-size' || code === 'skills/resource-count') return 'skillTooLarge'
  if (code === 'skills/missing-resource' || code === 'skills/missing-entry') return 'skillMissingResources'
  if (code === 'skills/resource-hash') return 'skillResourceHash'
  if (code === 'skills/package-hash') return 'skillPackageHash'
  if (code === 'skills/symlink') return 'skillSymlink'
  if (code === 'skills/special-file') return 'skillSpecialFile'
  if (code === 'skills/resource-conflict') return 'skillResourceConflict'
  if (code === 'skills/unsafe-resource-path') return 'skillUnsafeResourcePath'
  if (code === 'skills/import-expired') return 'skillImportExpired'
  if (code === 'skills/update-name-mismatch') return 'skillUpdateMismatch'
  if (code === 'skills/incomplete-inventory') return 'skillIncompleteInventory'
  if (code === 'skills/filesystem-EACCES') return 'skillFilesystemPermission'
  if (code === 'skills/filesystem-EPERM' || code === 'skills/filesystem-EBUSY') return 'skillFilesystemBusy'
  if (code === 'skills/filesystem-ENOSPC') return 'skillFilesystemNoSpace'
  if (code.startsWith('skills/filesystem-')) return 'skillFilesystemError'
  if (code === 'skills/installation-failed') return 'skillInstallFailed'
  return 'failed'
}
