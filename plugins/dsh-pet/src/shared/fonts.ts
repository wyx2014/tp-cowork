/**
 * 字体：字体种类 id → CSS 字体栈的唯一映射，以及字号换算。
 * 设置页选项由 FONT_PRESETS 生成，渲染层一律经 fontStackOf / resolveFontPx 取值，不再各写字面量。
 * 配置里只存 id 不存字体栈：字体栈手改写错会拼坏样式，id 有白名单可校验。
 * 宿主半侧也经本模块取清单：字体种类只此一份，改清单两端同时生效。
 * @module dsh-pet/src/shared/fonts
 */
import type { FontConfig, FontFamilyId } from './types.ts';

/** 一个字体预设：写进配置的 id 与两端共用的 CSS 字体栈。 */
export interface FontPreset {
  id: FontFamilyId;
  /** CSS font-family 的值（不含尾部分号）：系统字体名跨平台并列兜底，末位必须是通用族 */
  stack: string;
}

/** 字体预设清单：顺序即设置页下拉框的显示顺序（第一项为默认）。
 *  noto（思源黑体 / Noto Sans SC）是唯一随包发布的字体，CSS 名 "NotoSansSC" 由我们自己起，改名须同步两端的 @font-face。
 *  其余都是系统字体，机器上没装时由字体栈后面的兜底自然回退，不报错也不空白。 */
export const FONT_PRESETS: FontPreset[] = [
  {
    id: 'noto',
    stack: '"NotoSansSC","PingFang SC","Microsoft YaHei UI","Microsoft YaHei",sans-serif',
  },
  { id: 'yahei', stack: '"Microsoft YaHei","PingFang SC",sans-serif' },
  { id: 'youyuan', stack: '"YouYuan","Yuanti SC",sans-serif' },
  { id: 'kaiti', stack: '"KaiTi","STKaiti",serif' },
  { id: 'simsun', stack: '"SimSun","Songti SC",serif' },
  { id: 'comic', stack: '"Comic Sans MS","Comic Sans",cursive' },
  { id: 'system', stack: 'system-ui,sans-serif' },
];

/** 字号合法区间（px，含端点）：与宿主半侧 fontValid 同一口径——设置页据此即时提示，宿主据此拦截手改。 */
export const FONT_SIZE_MIN = 4;
export const FONT_SIZE_MAX = 200;

/** 基准配置字号（px）：BUBBLE_FONT_BASE_PX / TIP_FONT_BASE_PX 的历史锚点。 */
export const FONT_SIZE_BASE = 21;

/** font 段默认值（与内置 config.jsonc 的 font 段一致）：适配 300px 默认宠物的清晰可读字号，
 *  不随小尺寸宠物过度缩水（说话气泡约 14.2px，贴近主界面 14px 正文）。 */
export const DEFAULT_FONT: FontConfig = {
  family: 'noto',
  size: 19,
  followPet: false,
};

/** 按 id 取字体栈；id 非法或缺失回退清单首项（思源黑体），渲染层不再自行兜底。 */
export function fontStackOf(id: string): string {
  return (FONT_PRESETS.find((p) => p.id === id) ?? FONT_PRESETS[0]).stack;
}

/** 基准宠物宽度（px）：上游字号换算与既有 CSS 系数的设计基准。 */
export const FONT_REF_SIZE = 462;

/** followPet=true 时的最小等效宠物宽度（px）：为旧配置升级用户、窄窗口与小宠物兜底，
 *  保证默认 21 字号下气泡基字号 ≥ 18.1px、说话气泡 ≥ 13.5px，不出现 10px/8px/6px 极小字。 */
export const FONT_FOLLOW_MIN_SIZE = 398;

/** 说话 / 对话气泡相对气泡基字号 `--f` 的缩放系数（与两端 CSS `.dsh-pet-whisper` / `.is-whisper` 同源）。 */
export const WHISPER_FONT_SCALE = 0.7473;

/** 说话 / 对话气泡的可读字号下限（px）：两端 CSS 与 `bubbleMaxHeightPx` 共用同一底线。 */
export const WHISPER_FONT_MIN_PX = 13.5;

/** 基准宽度下的气泡正文字号（px）＝ 0.0455 × 462 ≈ 21.02。 */
export const BUBBLE_FONT_BASE_PX = 0.0455 * FONT_REF_SIZE;

/** 基准宽度下的悬浮提示字号（px）＝ 0.026 × 462 ≈ 12.01。 */
export const TIP_FONT_BASE_PX = 0.026 * FONT_REF_SIZE;

/** 气泡与悬浮提示的最终字号（px），两端共用同一份换算以免漂移。
 *  字号 = 基准 px × (font.size ÷ 21) × (followPet ? max(398, 宠物宽) ÷ 462 : 1)。
 *  followPet=false 时恒定为 font.size 对应的 px，不随宠物尺寸缩小；配置缺失或手改坏按 DEFAULT_FONT 兜底。
 *  @param font - 该宠物的 font 配置，缺失按 DEFAULT_FONT。
 *  @param size - 该宠物的宽度 px。 */
export function resolveFontPx(font: FontConfig | undefined, size: number): { bubble: number; tip: number } {
  const own = Number(font?.size);
  const effectiveSize = Number.isFinite(own) && own > 0 ? own : DEFAULT_FONT.size;
  const ratio = effectiveSize / FONT_SIZE_BASE;
  const w = Number(size);
  const follow = typeof font?.followPet === 'boolean' ? font.followPet : DEFAULT_FONT.followPet;
  const scale = follow && Number.isFinite(w) && w > 0 ? Math.max(FONT_FOLLOW_MIN_SIZE, w) / FONT_REF_SIZE : 1;
  return {
    bubble: BUBBLE_FONT_BASE_PX * ratio * scale,
    tip: TIP_FONT_BASE_PX * ratio * scale,
  };
}

/** 气泡底边探出宠物盒顶边的比例（对应气泡 CSS 的 bottom: calc(100% - size×0.108)）。
 *  探出的这段同样计入气泡可用的垂直空间，见 bubbleTopMarginPx。 */
export const BUBBLE_OVERLAP_RATIO = 0.108;

/** 气泡布局度量（em，基准 = 气泡正文最终字号 --f）。
 *  系数与两端渲染层 .dsh-pet-bubble 的 CSS、shared/whisper.ts 的 MEME_BUBBLE_CSS 同源，
 *  改任何一条 CSS 系数都必须同步这里，否则桌面窗口上边距会算少、气泡顶端被窗口切掉。 */
export const BUBBLE_METRICS = {
  lineHeight: 1.6,
  padY: 0.4835,
  subScale: 0.7692,
  imgWidth: 7.4725,
  imgMargin: 0.3736,
  /** 配图长宽比上限（内置 assets/memes 全为 128 宽、高不超过 128） */
  imgMaxRatio: 1,
} as const;

/** 气泡最大高度（px）：两行文本（余额气泡的主行 + 次要行）加一张配图。桌面端据此定窗口上边距。
 *  同时按说话气泡下限（WHISPER_FONT_MIN_PX / WHISPER_FONT_SCALE）取上界，防止小字号兜底后被透明窗裁顶。 */
export function bubbleMaxHeightPx(font: FontConfig | undefined, size: number): number {
  const f = Math.max(resolveFontPx(font, size).bubble, WHISPER_FONT_MIN_PX / WHISPER_FONT_SCALE);
  const m = BUBBLE_METRICS;
  return (
    m.padY * 2 * f + m.lineHeight * f + m.lineHeight * m.subScale * f + m.imgWidth * m.imgMaxRatio * f + m.imgMargin * f
  );
}

/** 桌面窗口的最小上边距（px）：至少要容得下整只气泡。
 *  气泡底边落在宠物盒顶边下方 0.108 × 尺寸 处，故余量 = 气泡最大高度 − 这一段。
 *  默认配置（462px 宠物 / 21px 字号）算得 195px，仍小于既有余量 231px，窗口尺寸不变。 */
export function bubbleTopMarginPx(font: FontConfig | undefined, size: number): number {
  const overlap = (Number(size) || 0) * BUBBLE_OVERLAP_RATIO;
  return Math.max(0, Math.ceil(bubbleMaxHeightPx(font, size) - overlap));
}
