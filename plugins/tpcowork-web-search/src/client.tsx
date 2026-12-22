/**
 * Client half of `@tpcowork/dsh-web-search`: registers a Settings › "Web search" section
 * with a clean provider dropdown (DeepSeek / Bocha / Baidu Qianfan) and per-provider fields.
 */
import * as React from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { } from '@deepseek-ai/dsh-client-locale/client'
import type { } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { } from '@deepseek-ai/dsh-api-gateway/client'
import type { } from '@deepseek-ai/dsh-api-remotes/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { BAIDU_DEFAULT_BASE_URL, BAIDU_DEFAULT_COUNT, BAIDU_PROVIDER_ID, BOCHA_DEFAULT_BASE_URL, BOCHA_DEFAULT_COUNT, BOCHA_PROVIDER_ID } from './constants.ts'
import { en, zh, type WebSearchKey } from './locales.ts'

const { useEffect, useState, useSyncExternalStore } = React
const namespace = 'settings.tpcoworkWebSearch'
declare module '@deepseek-ai/dsh-client-ui-slots' { interface LocaleNamespaceMap { 'settings.tpcoworkWebSearch': WebSearchKey } }

export const name = 'tpcowork-web-search-client'
export const inject = ['slots', 'locale', 'remote', 'remote.credentials', 'configForms']

type ProviderId = 'deepseek-official' | typeof BOCHA_PROVIDER_ID | typeof BAIDU_PROVIDER_ID
type Translate = (key: WebSearchKey, params?: Record<string, string | number>) => string

interface WebConfig { searchProvider?: string }
interface PluginConfig {
  bochaBaseURL?: string
  bochaCount?: number
  bochaSummary?: boolean
  baiduBaseURL?: string
  baiduCount?: number
}
interface DeepSeekConfig { baseURL?: string; maxUses?: number; apiKeyEnv?: string }

interface CredentialsRemote {
  describe(refs: readonly string[]): Promise<{ ok: boolean; value?: readonly { ref: string; configured: boolean; writable: boolean }[] }>
  set(ref: string, value: string): Promise<{ ok: boolean }>
}

interface PageProps {
  t: Translate
  webForm: ConfigForm<WebConfig>
  pluginForm: ConfigForm<PluginConfig>
  deepseekForm: ConfigForm<DeepSeekConfig>
  credentials: CredentialsRemote
}

const KEY_REFS: Record<ProviderId, string> = {
  'deepseek-official': 'DEEPSEEK_API_KEY',
  bocha: 'BOCHA_API_KEY',
  baidu: 'BAIDU_QIANFAN_API_KEY',
}

const PROVIDER_LABELS: Record<ProviderId, WebSearchKey> = {
  'deepseek-official': 'providerDeepSeek',
  bocha: 'providerBocha',
  baidu: 'providerBaidu',
}

function normalizeProvider(raw: string | undefined): ProviderId {
  if (raw === BOCHA_PROVIDER_ID) return BOCHA_PROVIDER_ID
  if (raw === BAIDU_PROVIDER_ID) return BAIDU_PROVIDER_ID
  return 'deepseek-official'
}

const css = `
.tpws-page { display: grid; gap: 18px; max-width: 680px; }
.tpws-card { display: grid; gap: 16px; padding: 18px 20px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); }
.tpws-field { display: grid; gap: 6px; }
.tpws-row-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.tpws-label { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.tpws-badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 500; background: color-mix(in srgb, #10b981 14%, transparent); color: #059669; }
.tpws-key-state { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.tpws-key-state[data-set="true"] { color: #059669; }
.tpws-input, .tpws-select { box-sizing: border-box; width: 100%; height: 36px; padding: 0 12px; border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px; background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; outline: none; }
.tpws-input:focus, .tpws-select:focus { border-color: var(--dsw-alias-border-l1); }
.tpws-input:disabled, .tpws-select:disabled { opacity: 0.55; cursor: not-allowed; }
.tpws-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.tpws-pending { margin: 0; font-size: 12px; color: var(--dsw-alias-text-warning, var(--dsw-alias-label-secondary)); }
.tpws-link { color: var(--dsw-alias-brand-primary, var(--dsw-alias-link)); text-decoration: none; }
.tpws-link:hover { text-decoration: underline; }
.tpws-toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; font-size: 13px; color: var(--dsw-alias-label-primary); }
.tpws-actions { display: flex; align-items: center; gap: 12px; }
.tpws-save { height: 34px; padding: 0 18px; border: 0; border-radius: 8px; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
.tpws-save:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.tpws-save:disabled { opacity: 0.5; cursor: not-allowed; }
.tpws-status { font-size: 12px; color: #059669; }
.tpws-error { margin: 0; font-size: 12px; color: var(--dsw-alias-state-error-primary, #d93025); }
`

function useConfigForm<T>(form: ConfigForm<T>) {
  return useSyncExternalStore(
    listener => form.subscribe(listener),
    () => form.getSnapshot(),
    () => form.getSnapshot(),
  )
}

export function WebSearchSettingsPage({ t, webForm, pluginForm, deepseekForm, credentials }: PageProps): React.ReactElement {
  const webSnap = useConfigForm(webForm)
  const pluginSnap = useConfigForm(pluginForm)
  const dsSnap = useConfigForm(deepseekForm)

  const activeProvider = normalizeProvider(webSnap.value?.searchProvider)
  const [provider, setProvider] = useState<ProviderId>(activeProvider)
  const [apiKey, setApiKey] = useState('')
  const [baseURL, setBaseURL] = useState('')
  const [limit, setLimit] = useState('')
  const [bochaSummary, setBochaSummary] = useState(true)
  const [cred, setCred] = useState<{ configured: boolean; writable: boolean }>({ configured: false, writable: true })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  // Sync selected provider once initial Host config arrives.
  const [initialized, setInitialized] = useState(false)
  useEffect(() => {
    if (!initialized && webSnap.status === 'ready') {
      setProvider(activeProvider)
      setInitialized(true)
    }
  }, [initialized, webSnap.status, activeProvider])

  // Populate provider-specific fields when switching provider or when config snapshots update.
  useEffect(() => {
    setApiKey('')
    setError(null)
    setSaved(false)
    if (provider === BOCHA_PROVIDER_ID) {
      setBaseURL(pluginSnap.value?.bochaBaseURL ?? BOCHA_DEFAULT_BASE_URL)
      setLimit(String(pluginSnap.value?.bochaCount ?? BOCHA_DEFAULT_COUNT))
      setBochaSummary(pluginSnap.value?.bochaSummary ?? true)
    } else if (provider === BAIDU_PROVIDER_ID) {
      setBaseURL(pluginSnap.value?.baiduBaseURL ?? BAIDU_DEFAULT_BASE_URL)
      setLimit(String(pluginSnap.value?.baiduCount ?? BAIDU_DEFAULT_COUNT))
    } else {
      setBaseURL(dsSnap.value?.baseURL ?? '')
      setLimit(String(dsSnap.value?.maxUses ?? 5))
    }
  }, [provider, pluginSnap.value, dsSnap.value])

  // Refresh credential configured/writable state for the currently selected provider.
  const keyRef = provider === 'deepseek-official' ? (dsSnap.value?.apiKeyEnv || KEY_REFS['deepseek-official']) : KEY_REFS[provider]
  useEffect(() => {
    let cancelled = false
    void credentials.describe([keyRef]).then(res => {
      if (cancelled || !res.ok) return
      const item = res.value?.[0]
      setCred({ configured: item?.configured ?? false, writable: item?.writable ?? true })
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [credentials, keyRef])

  const writable = webSnap.writable && pluginSnap.writable
  const pendingSwitch = provider !== activeProvider

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault()
    if (saving || !writable) return
    setError(null)
    setSaved(false)

    const trimmedUrl = baseURL.trim()
    const num = Number(limit.trim())
    if (provider === BOCHA_PROVIDER_ID || provider === BAIDU_PROVIDER_ID) {
      if (trimmedUrl && !URL.canParse(trimmedUrl)) { setError(t('invalidUrl')); return }
      if (!Number.isInteger(num) || num < 1 || num > 50) { setError(t('invalidCount')); return }
    } else {
      if (trimmedUrl && !URL.canParse(trimmedUrl)) { setError(t('invalidUrl')); return }
      if (!Number.isInteger(num) || num < 1) { setError(t('invalidMaxUses')); return }
    }

    setSaving(true)
    try {
      if (apiKey.trim()) {
        const res = await credentials.set(keyRef, apiKey.trim())
        if (!res.ok) throw new Error('credential')
        setCred(prev => ({ ...prev, configured: true }))
        setApiKey('')
      }
      if (provider === BOCHA_PROVIDER_ID) {
        const ok = await pluginForm.mutate([
          trimmedUrl ? { op: 'set', path: ['bochaBaseURL'], value: trimmedUrl } : { op: 'unset', path: ['bochaBaseURL'] },
          { op: 'set', path: ['bochaCount'], value: num },
          { op: 'set', path: ['bochaSummary'], value: bochaSummary },
        ])
        if (!ok) throw new Error('plugin')
      } else if (provider === BAIDU_PROVIDER_ID) {
        const ok = await pluginForm.mutate([
          trimmedUrl ? { op: 'set', path: ['baiduBaseURL'], value: trimmedUrl } : { op: 'unset', path: ['baiduBaseURL'] },
          { op: 'set', path: ['baiduCount'], value: num },
        ])
        if (!ok) throw new Error('plugin')
      } else if (dsSnap.status === 'ready' && dsSnap.writable) {
        const ok = await deepseekForm.mutate([
          trimmedUrl ? { op: 'set', path: ['baseURL'], value: trimmedUrl } : { op: 'unset', path: ['baseURL'] },
          { op: 'set', path: ['maxUses'], value: num },
        ])
        if (!ok) throw new Error('deepseek')
      }
      if (pendingSwitch) {
        const ok = await webForm.set('searchProvider', provider)
        if (!ok) throw new Error('web')
      }
      setSaved(true)
    } catch {
      setError(t('saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="tpws-page" onSubmit={event => { void handleSave(event) }}>
      <div className="tpws-card">
        <div className="tpws-field">
          <div className="tpws-row-head">
            <label className="tpws-label" htmlFor="tpws-provider">{t('providerLabel')}</label>
            <span className="tpws-badge">{t('activeBadge', { provider: t(PROVIDER_LABELS[activeProvider]) })}</span>
          </div>
          <select
            id="tpws-provider"
            className="tpws-select"
            value={provider}
            disabled={!writable || saving}
            onChange={event => { setProvider(event.target.value as ProviderId) }}
          >
            <option value="deepseek-official">{t('providerDeepSeek')}</option>
            <option value={BOCHA_PROVIDER_ID}>{t('providerBocha')}</option>
            <option value={BAIDU_PROVIDER_ID}>{t('providerBaidu')}</option>
          </select>
          {pendingSwitch && <p className="tpws-pending">{t('pendingSwitch', { provider: t(PROVIDER_LABELS[provider]) })}</p>}
          {provider === 'deepseek-official' && <p className="tpws-hint">{t('deepseekIntro')}</p>}
          {provider === BOCHA_PROVIDER_ID && (
            <p className="tpws-hint">
              {t('bochaIntro')}
              <a className="tpws-link" href={t('bochaGuideUrl')} target="_blank" rel="noopener noreferrer">{t('bochaGuide')}</a>
            </p>
          )}
          {provider === BAIDU_PROVIDER_ID && (
            <p className="tpws-hint">
              {t('baiduIntro')}
              <a className="tpws-link" href={t('baiduGuideUrl')} target="_blank" rel="noopener noreferrer">{t('baiduGuide')}</a>
            </p>
          )}
        </div>

        <div className="tpws-field">
          <div className="tpws-row-head">
            <label className="tpws-label" htmlFor="tpws-apikey">{t('apiKey')}</label>
            <span className="tpws-key-state" data-set={cred.configured}>
              {cred.configured ? t('apiKeySet') : t(provider === 'deepseek-official' ? 'apiKeyUnset' : 'apiKeyUnsetHint')}
            </span>
          </div>
          <input
            id="tpws-apikey"
            className="tpws-input"
            type="password"
            autoComplete="off"
            value={apiKey}
            disabled={!cred.writable || saving}
            onChange={event => { setApiKey(event.target.value); setSaved(false) }}
          />
          <p className="tpws-hint">{t('apiKeyHint')}</p>
        </div>

        <div className="tpws-field">
          <label className="tpws-label" htmlFor="tpws-baseurl">{t('baseUrl')}</label>
          <input
            id="tpws-baseurl"
            className="tpws-input"
            type="text"
            value={baseURL}
            disabled={!writable || saving}
            onChange={event => { setBaseURL(event.target.value); setSaved(false) }}
          />
          <p className="tpws-hint">
            {t(provider === BOCHA_PROVIDER_ID ? 'bochaBaseUrlHint' : provider === BAIDU_PROVIDER_ID ? 'baiduBaseUrlHint' : 'deepseekBaseUrlHint')}
          </p>
        </div>

        <div className="tpws-field">
          <label className="tpws-label" htmlFor="tpws-limit">{t(provider === 'deepseek-official' ? 'maxUses' : 'count')}</label>
          <input
            id="tpws-limit"
            className="tpws-input"
            type="number"
            min={1}
            max={provider === 'deepseek-official' ? undefined : 50}
            value={limit}
            disabled={!writable || saving}
            onChange={event => { setLimit(event.target.value); setSaved(false) }}
          />
          <p className="tpws-hint">{t(provider === 'deepseek-official' ? 'maxUsesHint' : 'countHint')}</p>
        </div>

        {provider === BOCHA_PROVIDER_ID && (
          <div className="tpws-field">
            <label className="tpws-toggle-row">
              <span>{t('bochaSummary')}</span>
              <Switch checked={bochaSummary} label={t('bochaSummary')} disabled={!writable || saving}
                onChange={checked => { setBochaSummary(checked); setSaved(false) }} />
            </label>
            <p className="tpws-hint">{t('bochaSummaryHint')}</p>
          </div>
        )}

        {error && <p className="tpws-error" role="alert">{error}</p>}

        <div className="tpws-actions">
          <button type="submit" className="tpws-save" disabled={!writable || saving}>
            {t(saving ? 'saving' : 'save')}
          </button>
          {saved && <span className="tpws-status">{t('saved')}</span>}
        </div>
      </div>
    </form>
  )
}

export function apply(ctx: Context): void {
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.plugin = '@tpcowork/dsh-web-search'
    style.textContent = css
    document.head.appendChild(style)
    return () => style.remove()
  })
  ctx.effect(() => ctx.locale.register(namespace, { en, zh }))
  const t = ctx.locale.bind(namespace) as Translate
  const webForm = ctx.configForms.get<WebConfig>('web')
  const pluginForm = ctx.configForms.get<PluginConfig>('tpcowork-web-search')
  const deepseekForm = ctx.configForms.get<DeepSeekConfig>('web-search-deepseek')
  const credentials = (ctx.remote as unknown as { credentials: CredentialsRemote }).credentials

  ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.configForms.whileServed(['web', 'tpcowork-web-search'], () => ctx.slots.register({
    name: 'settings.section',
    id: 'webSearch',
    order: 28,
    label: () => t('nav'),
    locale: namespace,
    inject: () => ({ webForm, pluginForm, deepseekForm, credentials }),
  }, WebSearchSettingsPage as (props: PageProps) => React.ReactElement))))
}

