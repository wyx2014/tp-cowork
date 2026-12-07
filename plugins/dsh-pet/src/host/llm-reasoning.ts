/**
 * 探测当前模型关闭/降低深度思考所对应的 reasoning effort id，宿主半侧共用。
 *
 * 不负责缓存与重试：每次调用都向 dsh-llm 问一次，拿不到能力就保守返回 undefined（不传）。
 * 必须始终成立：只有模型确实声明支持目标 effort id 时才传 reasoningEffort——dsh-llm 对
 * 「无 reasoning 元数据 + 显式传 effort」直接判 UNSUPPORTED_REASONING_EFFORT，请求发不出去，
 * 只会被适配器折叠成空流，表现为「模型未返回文本」。
 * @module dsh-pet/src/host/llm-reasoning
 */

/** 关闭或最小化深度思考的候选 effort id 优先级（兼容 DSH 规则引擎的 `disabled` 与通用 `off` 等）。 */
export const FAST_REASONING_EFFORT_ORDER = ['off', 'disabled', 'none', 'minimal', 'low'] as const;

/** 可调用的 dsh-llm resolveModelInfo 能力的最小形状（防御式：不依赖完整类型） */
interface ResolveModelInfoCapable {
  resolveModelInfo?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ reasoning?: { efforts?: ReadonlyArray<{ id: string }> } }>;
}

/**
 * 解析当前 provider/model 最适合快速回复（关闭或最低档深度思考）的 reasoning effort id。
 *
 * 按 {@link FAST_REASONING_EFFORT_ORDER} 依次匹配模型声明的 `reasoning.efforts`；
 * 能力缺失、未声明 reasoning 或无命中项时保守返回 `undefined`（避免网关 400 或空流）。
 */
export async function resolveFastReasoningEffort(
  ctx: { llm?: unknown },
  provider: string,
  model: string,
): Promise<string | undefined> {
  const llm = ctx.llm as ResolveModelInfoCapable | undefined;
  if (!llm || typeof llm.resolveModelInfo !== 'function') return undefined;
  try {
    const info = await llm.resolveModelInfo(provider, model);
    const efforts = info?.reasoning?.efforts;
    if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
    for (const candidate of FAST_REASONING_EFFORT_ORDER) {
      const matched = efforts.find((e) => typeof e.id === 'string' && e.id.toLowerCase() === candidate);
      if (matched !== undefined) return matched.id;
    }
    return undefined;
  } catch {
    return undefined; // 查询失败保守不传（等价于模型默认行为，不至于让请求失败）
  }
}

/**
 * 当前 provider/model 是否声明支持关闭或最小化深度思考（兼容旧调用点）。
 * 能力缺失或查询失败一律保守返回 false。
 */
export async function supportsReasoningOff(ctx: { llm?: unknown }, provider: string, model: string): Promise<boolean> {
  return (await resolveFastReasoningEffort(ctx, provider, model)) !== undefined;
}
