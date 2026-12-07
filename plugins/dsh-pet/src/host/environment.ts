/**
 * 此刻的环境事实：城市与天气，供 system 时间行与 /environment 共用。
 *
 * 首选 UAPI（一次请求同时给城市与天气）；它不可用时回落到自建链路（IP 定位 + Open-Meteo）。
 * 只负责“能拿到什么就给什么”，从不抛错——两条链路都失败就返回空对象，对话不能因为查天气挂掉。
 * force 时跳过缓存的读取强制重查，成功后照常覆盖缓存。
 * @module dsh-pet/src/host/environment
 */
import { locateCity, peekCachedCity } from './ip-city.ts';
import { fetchUapiWeather, peekUapiWeather } from './uapi.ts';
import { peekCachedWeather, queryWeather, type WeatherSnapshot } from './weather.ts';

/** 后台自动预取环境时的单端点超时（ms）：短超时不拖累后台连接池，手动查天气仍走默认 15s。 */
export const BACKGROUND_ENV_TIMEOUT_MS = 4_000;

/** 后台自动预取环境时的重试次数：0 次（结合负缓存，内网快速失败后静默冷却）。 */
export const BACKGROUND_ENV_RETRIES = 0;

/** 可注入的依赖（测试用）。 */
export interface EnvironmentDeps {
  /** 注入的 fetch；缺省用全局 fetch。 */
  readonly fetchImpl?: typeof fetch;
  /** 注入的等待（重试间隔）；缺省用 setTimeout。 */
  readonly sleep?: (ms: number) => Promise<void>;
  /** 注入的时钟（ms）；缺省 `Date.now`。 */
  readonly now?: () => number;
  /** 跳过缓存（含失败负缓存）强制重查。 */
  readonly force?: boolean;
  /** 覆盖配置里的城市（测试用）；生产走 {@link setCityProvider}。 */
  readonly city?: string;
  /** 单次请求超时（ms）；后台预取传更短超时。 */
  readonly timeoutMs?: number;
  /** 失败重试次数；后台预取传 0。 */
  readonly retries?: number;
}

/** 后台异步预取的防重入句柄（同一时刻最多跑一轮后台刷新）。 */
let backgroundRefreshInFlight: Promise<EnvironmentFacts> | null = null;

/** 清空后台预取句柄。 @internal 仅测试使用。 */
export function resetEnvironmentRefresh(): void {
  backgroundRefreshInFlight = null;
}

/** 配置里的天气城市读取口；宿主启动时注入一次，两条取数路径因此自动一致。 */
let cityProvider: () => string | undefined = () => undefined;

/**
 * 注入「配置里的天气城市」读取口。
 *
 * 只注入一次、所有调用方共享：/environment 路由与 system 时间行调的是同一个函数，
 * 各自再去读配置就会出现两边说法不一致。
 *
 * @param provider - 返回配置的城市名；空串或 undefined 表示跟随 IP 自动定位。
 */
export function setCityProvider(provider: () => string | undefined): void {
  cityProvider = provider;
}

/** 环境事实：省市两段分开给，拼成一句话是消费方的事。 */
export interface EnvironmentFacts {
  /** 省 / 州，如“江西省”；上游没给时缺省。 */
  readonly region?: string;
  /** 市，如“南昌市”；两条链路都定位不到时整条结果为空。 */
  readonly city?: string;
  /** 可用的当前天气；查不到时缺省。 */
  readonly weather?: WeatherSnapshot;
}

/** 后台异步触发一次环境预取：绝不抛错、不阻塞调用方，且并发去重。 */
function scheduleBackgroundRefresh(deps: EnvironmentDeps): void {
  if (backgroundRefreshInFlight !== null) return;
  const task = currentEnvironment({
    ...deps,
    force: false,
    timeoutMs: deps.timeoutMs ?? BACKGROUND_ENV_TIMEOUT_MS,
    retries: deps.retries ?? BACKGROUND_ENV_RETRIES,
  })
    .catch(() => ({}))
    .finally(() => {
      if (backgroundRefreshInFlight === task) backgroundRefreshInFlight = null;
    });
  backgroundRefreshInFlight = task;
}

/**
 * 同步读取已缓存的环境事实（0ms 返回，绝不阻塞对话热路径）。
 *
 * 命中未过期的内存缓存直接返回；未命中且不处于失败负缓存冷却期时，默认触发一次后台异步预取，
 * 本轮先返回已知片段或 `{}`，下轮对话即可无缝带上环境上下文。
 *
 * @param deps - 可注入的时钟、城市覆盖、`refresh` 开关与测试用 `fetchImpl`。
 * @returns 当前立即可用的环境事实。
 */
export function peekCachedEnvironment(deps: EnvironmentDeps & { readonly refresh?: boolean } = {}): EnvironmentFacts {
  const city = (deps.city ?? cityProvider() ?? '').trim();
  const now = deps.now;
  // 测试环境未显式注入 fetchImpl 时不触发后台真实联网，避免单测残留外网连接。
  const canRefresh =
    deps.refresh !== false && (deps.fetchImpl !== undefined || process.env.NODE_TEST_CONTEXT === undefined);

  const uapi = peekUapiWeather({ ...(city === '' ? {} : { city }), ...(now === undefined ? {} : { now }) });
  if (uapi.hit && uapi.value !== null) {
    return {
      ...(uapi.value.region === '' ? {} : { region: uapi.value.region }),
      city: uapi.value.city,
      weather: uapi.value.weather,
    };
  }
  if (city !== '') {
    const weather = peekCachedWeather(city, now === undefined ? {} : { now });
    if (weather.hit && weather.value !== null) {
      return { city: weather.value.city, weather: weather.value };
    }
    if (canRefresh && (!uapi.negative || !weather.negative)) {
      scheduleBackgroundRefresh({ ...deps, city });
    }
    return { city };
  }
  const located = peekCachedCity(now === undefined ? {} : { now });
  if (located.hit && located.value !== null) {
    const weather = peekCachedWeather(located.value.city, now === undefined ? {} : { now });
    if (weather.hit && weather.value !== null) {
      return {
        ...(located.value.region === '' ? {} : { region: located.value.region }),
        city: located.value.city,
        weather: weather.value,
      };
    }
    if (canRefresh && (!uapi.negative || !weather.negative)) {
      scheduleBackgroundRefresh(deps);
    }
    return {
      ...(located.value.region === '' ? {} : { region: located.value.region }),
      city: located.value.city,
    };
  }
  if (canRefresh && (!uapi.negative || !located.negative)) {
    scheduleBackgroundRefresh(deps);
  }
  return {};
}

/**
 * 查一次此刻的环境。
 *
 * @param deps - 注入的 fetch、等待、时钟与 force。
 * @returns 城市与天气；都没有时是空对象（调用方据此少写几段）。
 */
export async function currentEnvironment(deps: EnvironmentDeps = {}): Promise<EnvironmentFacts> {
  // 配置的城市优先：用户既然写了，就不该再让 IP 归属地库替他决定
  const city = (deps.city ?? cityProvider() ?? '').trim();
  try {
    // 首选 UAPI：一次请求同时给城市与天气，省掉「IP 定位 + 地名搜索」两次往返；
    // 它的 IP 定位实测比 ip-api 准（同一个教育网出口，它给南昌、ip-api 给上海）
    const uapi = await fetchUapiWeather(city === '' ? deps : { ...deps, city });
    if (uapi !== null) {
      return {
        ...(uapi.region === '' ? {} : { region: uapi.region }),
        city: uapi.city,
        weather: uapi.weather,
      };
    }
    // 配了城市：UAPI 不可用就直接按城市名查，跳过 IP 定位——用户已经说了在哪，
    // 再让 IP 库投票只会把它改回省会或邻市
    if (city !== '') {
      const weather = await queryWeather(city, deps);
      return weather === null ? { city } : { city: weather.city, weather };
    }
    // 回落：自建链路（IP 定位 → 地名搜索 → 天气）
    const located = await locateCity(deps);
    if (located === null) return {};
    const weather = await queryWeather(located.city, deps);
    return {
      ...(located.region === '' ? {} : { region: located.region }),
      city: located.city,
      ...(weather === null ? {} : { weather }),
    };
  } catch {
    // 两条链路都自带兜底，走到这里只可能是意料外的事：宁可不写，也别让这一句对话挂掉
    return {};
  }
}
