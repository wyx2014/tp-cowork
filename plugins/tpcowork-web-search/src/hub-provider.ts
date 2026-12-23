/**
 * SkillHub-proxied web search provider (`id: 'tpcowork-hub'`).
 * Calls `POST /tpcoworkapi/web-search` directly with the signed-in Hub Bearer token so
 * vendor search endpoints and API keys never enter the desktop client.
 */
import { credentialKey, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import {
  WebError,
  type WebSearchProvider,
  type WebSearchRequest,
  type WebSearchResult,
  type WebSearchSource,
} from '@deepseek-ai/dsh-web'
import { allowedHubUrl, hubApiUrl } from '../../tpcowork-toolbox/src/host/tpcoworkhub/hub-url.ts'

export const HUB_SEARCH_PROVIDER_ID = 'tpcowork-hub'
export const HUB_WEB_SEARCH_PATH = '/tpcoworkapi/web-search'
export const HUB_SESSION_CREDENTIAL_KEY = credentialKey('toolbox-tpcoworkhub', 'session')
export const DEFAULT_HUB_SEARCH_MAX_RESULTS = 8
export const DEFAULT_HUB_SEARCH_TIMEOUT_MS = 20_000
export const MAX_ERROR_BODY_BYTES = 64 * 1024

export const LEGACY_SEARCH_PROVIDERS = new Set([
  'deepseek-official',
  'deepseek-search-api',
  'bocha',
  'baidu',
])
export const LEGACY_FETCH_PROVIDERS = new Set(['deepseek-fetch-api'])

export const HUB_SEARCH_ERROR_MESSAGES = {
  auth: '请先登录 TP Cowork 后再使用网页搜索。',
  rateLimited: '当前网页搜索请求较多，请稍后再试。',
  unavailable: '网页搜索服务暂未开启，请联系管理员。',
  generic: '网页搜索暂时不可用，请稍后再试。',
  aborted: '网页搜索已取消。',
} as const

const USER_AGENT = 'tpcowork-web-search/0.1.0'
const MAX_SERVER_MESSAGE_CHARS = 200
const UNSAFE_MESSAGE_PATTERN = new RegExp(
  [
    String.raw`[a-z][a-z0-9+.-]*://`,
    String.raw`<!doctype`,
    String.raw`<[^>]+>`,
    String.raw`\b(?:bearer|basic|digest)\s+`,
    String.raw`\bsk-[a-z0-9_-]{6,}`,
    String.raw`\bbce-[a-z0-9_-]{6,}`,
    String.raw`\beyJ[a-z0-9_-]{4,}\.[a-z0-9_-]{8,}`,
    String.raw`\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|secret|password|credential|token)\b`,
    String.raw`\b(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b`,
    String.raw`tpasset\.com`,
    String.raw`[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`,
  ].join('|'),
  'iu',
)

export interface HubSearchSession {
  readonly endpoint: string
  readonly token: string
}

export interface HubWebSearchProviderOptions {
  readonly resolveSession: () => Promise<HubSearchSession | undefined>
  readonly timeoutMs?: number
  readonly userAgent?: string
}

function asNonEmptyTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Parse the stored `toolbox-tpcoworkhub/session` grant record.
 * Matches `tpcoworkhub/index.ts`, where the live bearer string is stored in `payload.token`.
 */
export function readHubSession(
  record: CredentialRecord | undefined,
  defaultEndpoint?: string,
): HubSearchSession | undefined {
  if (record?.kind !== 'grant' || !record.payload || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
    return undefined
  }
  const payload = record.payload as Record<string, unknown>
  if (payload.expired === true) return undefined
  const token = asNonEmptyTrimmedString(payload.token)
  if (token === undefined) return undefined
  const endpoint = asNonEmptyTrimmedString(payload.endpoint) ?? asNonEmptyTrimmedString(defaultEndpoint)
  if (endpoint === undefined) return undefined
  return { endpoint, token }
}

/** Build the SkillHub proxy URL using the shared gateway prefix helper without duplicating `/tpcoworkapi`. */
export function resolveHubSearchUrl(endpoint: string): string {
  const normalized = endpoint.trim().replace(/\/+$/u, '')
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
  }
  if (parsed.search || parsed.hash || !allowedHubUrl(parsed)) {
    throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
  }
  return hubApiUrl(`${normalized}${HUB_WEB_SEARCH_PATH}`)
}

/** Allow a concise server message only when it contains no URLs, credentials, HTML, or internal host details. */
export function isSafeServerMessage(message: unknown, secrets: readonly string[] = []): message is string {
  if (typeof message !== 'string') return false
  const trimmed = message.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_SERVER_MESSAGE_CHARS) return false
  if (UNSAFE_MESSAGE_PATTERN.test(trimmed)) return false
  for (const secret of secrets) {
    if (secret.length >= 4 && trimmed.includes(secret)) return false
  }
  return true
}

function isAllowedResultUrl(value: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:'
}

/** Validate and normalize a `200 OK` `{ sources, truncated }` response from SkillHub. */
export function mapHubSearchResponse(payload: unknown): WebSearchResult {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
  }
  const body = payload as Record<string, unknown>
  if (!Array.isArray(body.sources)) {
    throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
  }
  const sources: WebSearchSource[] = []
  for (const raw of body.sources) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const url = asNonEmptyTrimmedString(item.url)
    if (url === undefined || !isAllowedResultUrl(url)) continue
    const title = asNonEmptyTrimmedString(item.title)
    const snippet = asNonEmptyTrimmedString(item.snippet)
    const publishedAt = asNonEmptyTrimmedString(item.publishedAt)
    sources.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
      ...(publishedAt !== undefined ? { publishedAt } : {}),
    })
  }
  return { sources, truncated: Boolean(body.truncated) }
}

async function readSafeErrorMessage(response: Response, secrets: readonly string[]): Promise<string | undefined> {
  const reader = response.body?.getReader()
  if (!reader) return undefined
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength === 0) continue
      total += value.byteLength
      if (total > MAX_ERROR_BODY_BYTES) return undefined
      chunks.push(value)
    }
  } catch {
    return undefined
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const message = (parsed as Record<string, unknown>).message
  return isSafeServerMessage(message, secrets) ? message.trim() : undefined
}

function errorForStatus(status: number, safeMessage: string | undefined): WebError {
  if (status === 401) {
    return new WebError(safeMessage ?? HUB_SEARCH_ERROR_MESSAGES.auth, 'WEB_MISSING_CREDENTIAL')
  }
  if (status === 429) {
    return new WebError(safeMessage ?? HUB_SEARCH_ERROR_MESSAGES.rateLimited, 'WEB_PROVIDER_ERROR')
  }
  if (status === 503) {
    return new WebError(safeMessage ?? HUB_SEARCH_ERROR_MESSAGES.unavailable, 'WEB_PROVIDER_ERROR')
  }
  return new WebError(safeMessage ?? HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
}

export class HubWebSearchProvider implements WebSearchProvider {
  readonly id = HUB_SEARCH_PROVIDER_ID
  private readonly timeoutMs: number
  private readonly userAgent: string

  constructor(private readonly options: HubWebSearchProviderOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HUB_SEARCH_TIMEOUT_MS
    this.userAgent = options.userAgent ?? USER_AGENT
  }

  /** Always report usable so `ctx.web` routes searches here and returns a clear Chinese sign-in prompt when logged out. */
  available(): boolean {
    return true
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    if (signal?.aborted) {
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason })
    }
    const session = await this.options.resolveSession()
    if (signal?.aborted) {
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason })
    }
    if (!session) {
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.auth, 'WEB_MISSING_CREDENTIAL')
    }

    const url = resolveHubSearchUrl(session.endpoint)
    const timeoutController = new AbortController()
    const timer = setTimeout(() => { timeoutController.abort() }, this.timeoutMs)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${session.token}`,
          'content-type': 'application/json',
          'user-agent': this.userAgent,
        },
        body: JSON.stringify({
          query: request.query,
          maxResults: request.maxResults ?? DEFAULT_HUB_SEARCH_MAX_RESULTS,
        }),
        redirect: 'error',
        signal: combinedSignal,
      })
    } catch {
      clearTimeout(timer)
      if (signal?.aborted) {
        throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason })
      }
      throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
    }

    try {
      if (!response.ok) {
        const safeMessage = await readSafeErrorMessage(response, [session.token])
        throw errorForStatus(response.status, safeMessage)
      }
      let payload: unknown
      try {
        payload = await response.json()
      } catch {
        if (signal?.aborted) {
          throw new WebError(HUB_SEARCH_ERROR_MESSAGES.aborted, 'WEB_ABORTED', { cause: signal.reason })
        }
        throw new WebError(HUB_SEARCH_ERROR_MESSAGES.generic, 'WEB_PROVIDER_ERROR')
      }
      return mapHubSearchResponse(payload)
    } finally {
      clearTimeout(timer)
    }
  }
}
