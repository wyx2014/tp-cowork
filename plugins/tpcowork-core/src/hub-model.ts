/** In-memory gateway configuration and the key for the current Hub grant. */
import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import { PiAiAdapter, type ResolvedPiAiProviderProfile, type Options } from '@deepseek-ai/dsh-llm-pi-ai'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { resolveProfiles } from '../../../../deepseek-harness/packages/llm/llm-pi-ai/src/config.ts'
import { authContextFrom, credentialStoreFrom } from '../../../../deepseek-harness/packages/llm/llm-pi-ai/src/auth.ts'
import type { GatewayModelConnection } from './gateway-contract.ts'
import { emitCoreLog, safeModelOrigin } from './diagnostic-log.ts'

export const name = 'tpcowork-hub-model'
export const inject = ['llm', 'credentials']
export const providerId = 'tpcowork-newapi'

interface DefaultModel {
  currentSelection(): { provider: string; model: string }
  saveSelection(next: { provider: string; model: string }): Promise<void>
}

export class GatewayModels extends Service {
  private profiles = new Map<string, ResolvedPiAiProviderProfile>()
  private profileSignature = ''
  private key = ''
  private grantId: string | undefined
  private expiresAt = 0
  private authExpiresAt = 0
  private loader: ((signal?: AbortSignal) => Promise<void>) | undefined
  private registration: ReturnType<Context['llm']['registerAdapter']> | undefined
  private readonly registerGatewayAdapter: () => ReturnType<Context['llm']['registerAdapter']>
  private readonly adapter: PiAiAdapter
  private preferred = ''
  private modelIds: string[] = []
  private fallbackRevision: string | null = null
  status = 'signed_out'

  constructor(ctx: Context) {
    super(ctx, 'tpcoworkGateway')
    this.adapter = new PiAiAdapter({
      profiles: () => this.profiles,
      resolveApiKey: async (provider, snapshot) => {
        // An operation prepared for a previous account must never acquire the next account's key.
        if (!this.key || Date.now() >= this.expiresAt || this.profiles.get(provider) !== snapshot) throw new LlmError('请先登录 TP Cowork 后再加载模型配置', 'MISSING_CREDENTIAL')
        return this.key
      },
      auth: { credentials: credentialStoreFrom(ctx), authContext: authContextFrom(ctx) },
    })
    // Cordis binds service effects to the caller. Own this adapter in the model plugin.
    this.registerGatewayAdapter = () => ctx.llm.registerAdapter([providerId], this.adapter)
    ctx.effect(() => () => {
      this.loader = undefined
      this.registration = undefined
      this.clear()
    })
    // UI routing is not an authorization boundary: even a manually configured provider requires a live Hub grant.
    ctx.on('llm/stream', (options, next) => {
      if (this.isStreamAllowed(options.provider)) return next()
      const loader = this.loader
      if (loader && ['loading', 'unavailable', 'signed_out'].includes(this.status)) {
        return (async function* (this: GatewayModels) {
          await loader(options.signal)
          this.assertStreamAllowed(options.provider)
          yield* next()
        }).call(this)
      }
      this.assertStreamAllowed(options.provider)
      return next()
    })
    ctx.inject(['agentDefaultModel' as never], child => {
      void this.selectDefault().catch(error => {
        emitCoreLog(child, {
          level: 'warn', module: 'model-config', event: 'model_config.default_selection.failed',
          msg: 'Cannot select the personal default model.', error,
        })
      })
    })
  }

  setLoader(loader: ((signal?: AbortSignal) => Promise<void>) | undefined): void {
    this.loader = loader
  }

  private expireIfNeeded(): void {
    const now = Date.now()
    if ((this.key && now >= this.expiresAt) || (this.authExpiresAt > 0 && now >= this.authExpiresAt)) {
      this.clear('expired')
    }
  }

  private isStreamAllowed(provider: string): boolean {
    this.expireIfNeeded()
    if (provider === providerId) return !!this.key && this.status === 'active'
    return (!!this.key && this.status === 'active') || this.authExpiresAt > 0
  }

  private assertStreamAllowed(provider: string): void {
    if (this.isStreamAllowed(provider)) return
    const deny = (reason: string, message: string): never => {
      emitCoreLog(this.ctx, {
        level: 'warn', module: 'model-config', event: 'model_config.stream.denied',
        msg: `Blocked LLM stream for provider '${provider}': ${reason}.`,
        data: { provider, status: this.status, reason, fallbackActive: this.fallbackRevision !== null },
      })
      throw new LlmError(message, 'MISSING_CREDENTIAL')
    }
    if (provider === providerId) {
      if (this.status === 'exhausted') deny('quota_exhausted', '个人模型额度已用尽，请联系管理员充值或切换其他模型')
      if (['not_assigned', 'no_models', 'not_configured'].includes(this.status)) {
        deny(`gateway_${this.status}`, '当前账号暂未分配平台模型权限，请联系管理员或切换其他模型')
      }
      if (this.status === 'disabled') deny('account_disabled', '当前账号的模型权限已被停用，请联系管理员')
      if (this.status === 'unavailable') deny('gateway_unavailable', '暂时无法获取平台模型配置，请检查网络连接后重试')
    } else {
      if (this.status === 'disabled') deny('account_disabled', '当前账号已被停用，请联系管理员')
      if (this.status === 'unavailable') deny('auth_unavailable', '暂时无法验证 TP Cowork 登录状态，请检查网络连接后重试')
    }
    if (this.status === 'expired') deny('session_expired', 'TP Cowork 登录已过期，请重新登录后再使用模型')
    deny('login_required', '请先登录 TP Cowork 后再使用模型')
  }

  diagnosticSnapshot(): Record<string, unknown> {
    let activeModel = ''
    try {
      const defaults = this.ctx.get('agentDefaultModel' as never) as DefaultModel | undefined
      activeModel = defaults?.currentSelection()?.model ?? ''
    } catch { /* optional default model service */ }
    return {
      provider: providerId,
      defaultModel: this.preferred,
      activeModel: activeModel || this.preferred,
      fallbackActive: this.fallbackRevision !== null,
      fallbackRevision: this.fallbackRevision,
      quotaStatus: this.status,
      modelCount: this.modelIds.length,
    }
  }

  modelConnection(): GatewayModelConnection | null {
    const grantId = this.grantId
    if (!grantId || this.status !== 'active' || Date.now() >= this.expiresAt) return null
    const profile = this.profiles.get(providerId)
    return profile?.baseURL && profile.api ? { baseURL: profile.baseURL, api: profile.api, grantId } : null
  }

  readModelKey(grantId: string): string | undefined {
    if (this.grantId === grantId && this.status === 'active' && Date.now() < this.expiresAt) return this.key
  }

  clear(status = 'signed_out'): void {
    const previousStatus = this.status
    const previousFallback = this.fallbackRevision
    this.status = status
    this.key = ''
    this.profileSignature = ''
    this.grantId = undefined
    this.expiresAt = 0
    this.authExpiresAt = 0
    this.preferred = ''
    this.modelIds = []
    this.fallbackRevision = null
    this.profiles = new Map()
    this.registration?.replace([])
    if (previousStatus !== status || previousFallback !== null) {
      emitCoreLog(this.ctx, {
        level: ['expired', 'unavailable', 'exhausted', 'disabled'].includes(status) ? 'warn' : 'info',
        module: 'model-config',
        event: 'model_config.cleared',
        msg: `Gateway model configuration cleared (${previousStatus} -> ${status}).`,
        data: { previousStatus, nextStatus: status, previousFallbackRevision: previousFallback },
      })
    }
  }

  async configure(value: unknown, expiresAt = Infinity): Promise<void> {
    if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) {
      this.clear()
      emitCoreLog(this.ctx, {
        level: 'warn', module: 'model-config', event: 'model_config.configure.rejected',
        msg: 'Rejected expired model configuration.', data: { reason: 'expired_deadline' },
      })
      throw new Error('Expired model configuration')
    }
    if (!value || typeof value !== 'object') {
      this.clear()
      emitCoreLog(this.ctx, {
        level: 'warn', module: 'model-config', event: 'model_config.configure.rejected',
        msg: 'Rejected non-object model configuration.', data: { reason: 'invalid_payload' },
      })
      throw new Error('Invalid model configuration')
    }
    const config = value as Record<string, unknown>
    if (config.quotaStatus !== 'active') {
      const quotaStatus = String(config.quotaStatus)
      if (!['not_configured', 'not_assigned', 'exhausted', 'disabled', 'expired', 'no_models'].includes(quotaStatus)) {
        this.clear()
        emitCoreLog(this.ctx, {
          level: 'warn', module: 'model-config', event: 'model_config.configure.rejected',
          msg: `Rejected model configuration with unsupported quotaStatus '${quotaStatus}'.`,
          data: { reason: 'unsupported_quota_status', quotaStatus },
        })
        throw new Error('Invalid model configuration')
      }
      const previousStatus = this.status
      this.clear(quotaStatus)
      if (quotaStatus !== 'expired' && quotaStatus !== 'disabled') {
        this.authExpiresAt = expiresAt
      }
      emitCoreLog(this.ctx, {
        level: 'warn', module: 'model-config', event: 'model_config.quota_status.changed',
        msg: `Gateway quota status is '${quotaStatus}'.`,
        data: { previousStatus, quotaStatus },
      })
      return
    }
    if (typeof config.apiKey !== 'string' || !/^[\x21-\x7e]{1,2048}$/u.test(config.apiKey)
      || typeof config.baseURL !== 'string' || !Array.isArray(config.models) || !config.models.length || config.models.length > 1000) {
      this.clear()
      emitCoreLog(this.ctx, {
        level: 'warn', module: 'model-config', event: 'model_config.configure.rejected',
        msg: 'Rejected active model configuration with missing key, baseURL, or models.',
        data: { reason: 'invalid_active_fields', modelCount: Array.isArray(config.models) ? config.models.length : -1 },
      })
      throw new Error('Invalid model configuration')
    }
    let url: URL
    try { url = new URL(config.baseURL) } catch {
      this.clear()
      emitCoreLog(this.ctx, {
        level: 'warn', module: 'model-config', event: 'model_config.configure.rejected',
        msg: 'Rejected model configuration with invalid baseURL.', data: { reason: 'invalid_url' },
      })
      throw new Error('Invalid model configuration')
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      this.clear()
      emitCoreLog(this.ctx, {
        level: 'warn', module: 'model-config', event: 'model_config.configure.rejected',
        msg: 'Rejected model configuration with unsupported baseURL format.',
        data: { reason: 'unsupported_url', baseOrigin: safeModelOrigin(config.baseURL) },
      })
      throw new Error('Invalid model configuration')
    }
    const octets = url.hostname.split('.').map(Number)
    const privateAddress = octets.length === 4 && octets.every(part => Number.isInteger(part) && part >= 0 && part <= 255)
      && (octets[0] === 10 || octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31 || octets[0] === 192 && octets[1] === 168)
    const testFallback = typeof config.fallbackRevision === 'string' && url.origin === 'http://isptest.tpasset.com:54905'
      && url.pathname === '/tpcoworkapi/tpcoworkapi/model-fallback/v1'
    if (url.protocol === 'http:' && !privateAddress && !testFallback && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      this.clear()
      emitCoreLog(this.ctx, {
        level: 'warn', module: 'model-config', event: 'model_config.configure.rejected',
        msg: 'Rejected non-HTTPS public model gateway URL.',
        data: { reason: 'https_required', baseOrigin: safeModelOrigin(config.baseURL) },
      })
      throw new Error('Model gateway requires HTTPS')
    }
    const models = config.models.map((item: unknown) => {
      if (!item || typeof item !== 'object') { this.clear(); throw new Error('Invalid model configuration') }
      const model = item as Record<string, unknown>
      if (typeof model.id !== 'string' || !model.id.trim() || model.id.length > 256) { this.clear(); throw new Error('Invalid model configuration') }
      return { id: model.id, name: typeof model.name === 'string' ? model.name : model.id, input: ['text'], reasoningEfforts: false }
    })
    const preferred = models[0]!.id
    const nextFallbackRevision = typeof config.fallbackRevision === 'string' && config.fallbackRevision ? config.fallbackRevision : null
    const previousFallbackRevision = this.fallbackRevision
    const previousStatus = this.status
    const signature = JSON.stringify({ baseURL: config.baseURL, models, preferred })
    if (this.status === 'active' && this.key === config.apiKey && this.profileSignature === signature && this.profiles.has(providerId)) {
      this.expiresAt = expiresAt
      this.authExpiresAt = expiresAt
      this.fallbackRevision = nextFallbackRevision
      if (previousFallbackRevision !== nextFallbackRevision) {
        emitCoreLog(this.ctx, {
          level: nextFallbackRevision !== null ? 'warn' : 'info',
          module: 'model-config', event: 'model_config.fallback.switched',
          msg: nextFallbackRevision !== null
            ? `Switched to fallback model revision '${nextFallbackRevision}'.`
            : `Restored primary model gateway from fallback revision '${previousFallbackRevision}'.`,
          data: {
            previousFallbackRevision, nextFallbackRevision,
            fallbackActive: nextFallbackRevision !== null,
            baseOrigin: safeModelOrigin(config.baseURL), defaultModel: preferred, modelCount: models.length,
          },
        })
      }
      return
    }
    const profiles = resolveProfiles({ [providerId]: {
      displayName: 'SkillHub', api: 'openai-completions', baseURL: config.baseURL,
      // Force explicit credential resolution; a signed-out route never falls through to ambient credentials.
      apiKeyEnv: 'TPCOWORK_NEWAPI_KEY', models,
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false, maxTokensField: 'max_tokens' },
    } } as Options['providers'])
    this.key = config.apiKey
    this.profileSignature = signature
    this.grantId = randomUUID()
    this.expiresAt = expiresAt
    this.authExpiresAt = expiresAt
    this.profiles = profiles
    if (this.registration) this.registration.replace([providerId])
    else this.registration = this.registerGatewayAdapter()
    this.status = 'active'
    this.preferred = preferred
    this.modelIds = models.map(model => model.id)
    this.fallbackRevision = nextFallbackRevision
    if (previousFallbackRevision !== nextFallbackRevision) {
      emitCoreLog(this.ctx, {
        level: nextFallbackRevision !== null ? 'warn' : 'info',
        module: 'model-config', event: 'model_config.fallback.switched',
        msg: nextFallbackRevision !== null
          ? `Switched to fallback model revision '${nextFallbackRevision}'.`
          : `Restored primary model gateway from fallback revision '${previousFallbackRevision}'.`,
        data: {
          previousFallbackRevision, nextFallbackRevision,
          fallbackActive: nextFallbackRevision !== null,
          baseOrigin: safeModelOrigin(config.baseURL), defaultModel: preferred, modelCount: models.length,
        },
      })
    }
    emitCoreLog(this.ctx, {
      level: 'info', module: 'model-config', event: 'model_config.configured',
      msg: `Configured gateway models (${String(models.length)} models, default '${preferred}').`,
      data: {
        provider: providerId, previousStatus, quotaStatus: 'active',
        baseOrigin: safeModelOrigin(config.baseURL), defaultModel: preferred, modelCount: models.length,
        fallbackActive: nextFallbackRevision !== null, fallbackRevision: nextFallbackRevision,
      },
    })
    await this.selectDefault()
  }

  private async selectDefault(): Promise<void> {
    if (!this.preferred) return
    const defaults = this.ctx.get('agentDefaultModel' as never) as DefaultModel | undefined
    const current = defaults?.currentSelection()
    if (defaults && (!current || ['asset-deepseek', 'deepseek-official'].includes(current.provider)
      || current.provider === providerId && !this.modelIds.includes(current.model))) {
      await defaults.saveSelection({ provider: providerId, model: this.preferred })
      // The initial registry notification can precede persistence; refresh cached composer catalogs after it settles.
      if (this.status === 'active') this.registration?.replace([providerId])
    }
  }
}

export function apply(ctx: Context): void { new GatewayModels(ctx) }
