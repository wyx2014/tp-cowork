/**
 * Host half of `@tpcowork/dsh-web-search`: registers Bocha (`bocha`) and Baidu Qianfan (`baidu`)
 * search providers on `ctx.web` without modifying `deepseek-harness`.
 */
import type { Context, Volatile } from '@deepseek-ai/cordis'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import type {} from '@deepseek-ai/dsh-web'
import z from '@deepseek-ai/schemastery'
import {
  BAIDU_DEFAULT_BASE_URL, BAIDU_DEFAULT_COUNT, BAIDU_DEFAULT_SEARCH_SOURCE, BaiduSearchProvider,
} from './baidu.ts'
import {
  BOCHA_DEFAULT_BASE_URL, BOCHA_DEFAULT_COUNT, BOCHA_DEFAULT_FRESHNESS, BochaSearchProvider, type BochaFreshness,
} from './bocha.ts'

export { BAIDU_DEFAULT_BASE_URL, BAIDU_DEFAULT_COUNT, BAIDU_DEFAULT_SEARCH_SOURCE, BAIDU_PROVIDER_ID, BaiduSearchProvider, mapBaiduResponse, resolveBaiduEndpoint } from './baidu.ts'
export { BOCHA_DEFAULT_BASE_URL, BOCHA_DEFAULT_COUNT, BOCHA_DEFAULT_FRESHNESS, BOCHA_PROVIDER_ID, BochaSearchProvider, mapBochaResponse, resolveBochaEndpoint } from './bocha.ts'
export type { BochaFreshness } from './bocha.ts'

export const BOCHA_KEY_REF = 'BOCHA_API_KEY'
export const BAIDU_KEY_REF = 'BAIDU_QIANFAN_API_KEY'

export const name = 'tpcowork-web-search'
export const inject = ['web']

export interface Config {
  bochaBaseURL: Volatile<string>
  bochaCount: Volatile<number>
  bochaSummary: Volatile<boolean>
  bochaFreshness: Volatile<BochaFreshness>
  baiduBaseURL: Volatile<string>
  baiduCount: Volatile<number>
  baiduSearchSource: Volatile<string>
}

export const Config = z.object({
  bochaBaseURL: z.string().default(BOCHA_DEFAULT_BASE_URL).volatile(),
  bochaCount: z.number().step(1).min(1).max(50).default(BOCHA_DEFAULT_COUNT).volatile(),
  bochaSummary: z.boolean().default(true).volatile(),
  bochaFreshness: z.union(['noLimit', 'oneDay', 'oneWeek', 'oneMonth', 'oneYear'] as const).default(BOCHA_DEFAULT_FRESHNESS).volatile(),
  baiduBaseURL: z.string().default(BAIDU_DEFAULT_BASE_URL).volatile(),
  baiduCount: z.number().step(1).min(1).max(50).default(BAIDU_DEFAULT_COUNT).volatile(),
  baiduSearchSource: z.string().default(BAIDU_DEFAULT_SEARCH_SOURCE).volatile(),
})

function resolveCredential(ctx: Context, ref: CredentialRef): () => Promise<string | undefined> {
  return async () => {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) return (await credentials.resolve(ref))?.value
    const ambient = launchEnvironmentOf(ctx).get(ref)
    return ambient !== undefined && ambient.value.length > 0 ? ambient.value : undefined
  }
}

export function apply(ctx: Context, config: Config): void {
  const bochaRef = credentialRef(BOCHA_KEY_REF)
  const baiduRef = credentialRef(BAIDU_KEY_REF)

  ctx.web.registerSearchProvider(new BochaSearchProvider(() => ({
    apiKeyEnv: bochaRef,
    resolveApiKey: resolveCredential(ctx, bochaRef),
    baseURL: config.bochaBaseURL.get() || BOCHA_DEFAULT_BASE_URL,
    count: config.bochaCount.get(),
    summary: config.bochaSummary.get(),
    freshness: config.bochaFreshness.get(),
  })))

  ctx.web.registerSearchProvider(new BaiduSearchProvider(() => ({
    apiKeyEnv: baiduRef,
    resolveApiKey: resolveCredential(ctx, baiduRef),
    baseURL: config.baiduBaseURL.get() || BAIDU_DEFAULT_BASE_URL,
    count: config.baiduCount.get(),
    searchSource: config.baiduSearchSource.get() || BAIDU_DEFAULT_SEARCH_SOURCE,
  })))
}

