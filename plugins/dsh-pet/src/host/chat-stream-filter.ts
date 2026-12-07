/**
 * 对话流式文本防闪烁清洗：剥离已闭合的 `[动作:...]` / `[图:...]` 标记，并暂缓输出末尾尚未闭合的标记前缀。
 *
 * 必须始终成立：普通方括号文本（如 `[1]`、`[说明]`）不会被长期阻塞；只有末尾未闭合且
 * 可能构成 `[动作:` / `[图:` 标记的前缀才会被暂缓，避免流式输出时把原始动作/配图标签闪给用户。
 * @module dsh-pet/src/host/chat-stream-filter
 */

/** 流式标记剥离选项。 */
export interface StreamSanitizeOptions {
  /** 是否剥离 `[动作:...]` 标记。 */
  readonly stripAction: boolean;
  /** 是否剥离 `[图:...]` 标记。 */
  readonly stripImage: boolean;
}

/** 已闭合的动作标记（与 chat-action.ts 同口径）。 */
const ACTION_TAG_RE = /\[动作[:：]\s*[^\]\n]+?\s*\]/g;

/** 已闭合的配图标记（与 memes.ts 同口径）。 */
const IMAGE_TAG_RE = /\[图[:：]\s*[^\]\n]+?\s*\]/g;

/** 判断未闭合的末尾 `[` 片段是否可能是动作/配图标记的开头。 */
function isPendingTagTail(tail: string, opts: StreamSanitizeOptions): boolean {
  if (tail.includes('\n')) return false;
  if (opts.stripAction) {
    if ('[动作:'.startsWith(tail) || '[动作：'.startsWith(tail) || /^\[动作[:：]/.test(tail)) return true;
  }
  if (opts.stripImage) {
    if ('[图:'.startsWith(tail) || '[图：'.startsWith(tail) || /^\[图[:：]/.test(tail)) return true;
  }
  return false;
}

/**
 * 将流式累计原文清洗成当前可安全展示给用户的文本。
 *
 * @param raw - 本步已累计收到的原始文本。
 * @param opts - 需要剥离的标记类型。
 * @returns 可展示正文（已去除末尾未闭合标记前缀与尾随空行）。
 */
export function sanitizeStreamingChatText(raw: string, opts: StreamSanitizeOptions): string {
  let cleaned = raw;
  if (opts.stripAction) cleaned = cleaned.replace(ACTION_TAG_RE, '');
  if (opts.stripImage) cleaned = cleaned.replace(IMAGE_TAG_RE, '');
  if (opts.stripAction || opts.stripImage) {
    const lastOpen = cleaned.lastIndexOf('[');
    const lastClose = cleaned.lastIndexOf(']');
    if (lastOpen > lastClose && isPendingTagTail(cleaned.slice(lastOpen), opts)) {
      cleaned = cleaned.slice(0, lastOpen);
    }
  }
  return cleaned
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s+/, '')
    .replace(/\n+$/, '');
}
