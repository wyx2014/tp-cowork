/** Pure shared constants safe for both Host and browser Client bundles (zero runtime imports). */
export type BochaFreshness = 'noLimit' | 'oneDay' | 'oneWeek' | 'oneMonth' | 'oneYear'

export const BOCHA_PROVIDER_ID = 'bocha'
export const BOCHA_DEFAULT_BASE_URL = 'https://api.bocha.cn/v1'
export const BOCHA_DEFAULT_COUNT = 10
export const BOCHA_DEFAULT_FRESHNESS: BochaFreshness = 'noLimit'

export const BAIDU_PROVIDER_ID = 'baidu'
export const BAIDU_DEFAULT_BASE_URL = 'https://qianfan.baidubce.com/v2/ai_search'
export const BAIDU_DEFAULT_SEARCH_SOURCE = 'baidu_search_v2'
export const BAIDU_DEFAULT_COUNT = 10

