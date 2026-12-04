// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import createDOMPurify from '../../../../deepseek-harness/packages/client/ui-sidebar-documentpreview/node_modules/dompurify/dist/purify.es.mjs'
import { renderInvestmentReportHtml } from '../src/report-html.ts'

/** Mirrors deepseek-harness BasicHtmlFrame (basic-document.ts) exact sanitization contract. */
const BASIC_HTML_FRAME_OPTIONS = {
  WHOLE_DOCUMENT: true,
  FORBID_TAGS: [
    'noscript',
    'base',
    'link',
    'meta',
    'iframe',
    'frame',
    'object',
    'embed',
    'set',
    'animate',
    'animateMotion',
    'animateTransform',
  ],
  FORBID_ATTR: ['href', 'xlink:href'],
} as const

const FULL_REPORT_MD = `# 贵州茅台（600519.SH）— 深度投资研究报告

研究日期：2026-10-15 | 代码：600519.SH | 信息丰富度：A级 | 数据源：聚源 MCP + 年报交叉核验

## 1. 一句话结论

> **核心投资主线**：贵州茅台凭借不可复制的赤水河产区与高端白酒心智垄断，构筑了 A 股最宽广的消费护城河。在行业周期调整阶段，直营渠道占比提升与超强自由现金流为长期价值提供显著安全边际。

## 2. 四维评分卡

| 评估维度 | 大师框架 | 评分（★☆☆☆☆～★★★★★） | 核心评语 |
|---|---|---|---|
| 商业模式 | 段永平视角 | ★★★★★ | 品牌心智垄断、预收款与负营运资本，典型的顶级商业模式 |
| 财务质量 | 巴菲特视角 | ★★★★★ | ROE 长期超 30%，零有息负债，自由现金流充沛 |
| 行业竞争 | 芒格视角 | ★★★★☆ | 高端份额稳固，但需警惕宏观消费节奏与批价波动 |
| 风险与管理层 | 李录视角 | ★★★★☆ | 分红率显著提升，需持续跟踪渠道库存与治理透明度 |

**综合评分：4.5 / 5.0**

## 3. 关键数据速览与估值矩阵

### 核心行情与估值速览

| 指标 | 数值 | 同比变动 | 来源与口径 |
|---|---|---|---|
| 最新股价（前复权） | 1,520.00 元 | -6.4% | 聚源 MCP（2026-10-15 收盘） |
| 总市值 | 19,094.24 亿元 | -6.4% | financial_rigor.py 复算 |
| 市盈率 PE(TTM) | 22.18x | -12.3% | 聚源 MCP / 东方财富双源一致 |
| 股息率 | 3.52% | +0.68% | 含特别分红 |

### 近 3 年财务走势

| 指标 | 2023 | 2024 | 2025 | 同比增速 |
|---|---|---|---|---|
| 营业总收入（亿元） | 1,505.60 | 1,741.44 | 1,912.30 | +9.81% |
| 归母净利润（亿元） | 747.34 | 862.28 | 945.10 | +9.60% |
| 净资产收益率 ROE | 34.19% | 36.02% | 35.40% | -0.62% |

## 4. 各专家核心观点摘要

### 商业模式分析师（段永平视角）

- 评分：★★★★★
- 核心结论：极少见的「不需要持续资本开支即可实现通胀定价权」的好生意，给 100 亿资金也无法复制。
- 详见底稿：\`01-商业模式分析-段永平视角.md\`

### 财务分析师（巴菲特视角）

- 评分：★★★★★
- 核心结论：现金流含金量接近 100%，三情景折现对应内在价值中枢 1,720 元。
- 详见底稿：\`02-财务估值分析-巴菲特视角.md\`

### 行业研究员（芒格视角）

- 评分：★★★★☆
- 核心结论：千元以上价格带结构性出清中份额进一步向龙头集中，但需防范年轻人饮酒习惯代际迁移。
- 详见底稿：\`03-行业竞争分析-芒格视角.md\`

### 风险评估师（李录视角）

- 评分：★★★★☆
- 核心结论：管理层近年分红承诺兑现良好，主要长期下行风险在于政策与批价负反馈。
- 详见底稿：\`04-风险管理层评估-李录视角.md\`

## 5. 多空核心分歧与辩论

### 看多核心论据（Bull Case）

1. 品牌护城河与社会货币属性短期内无直接替代品。
2. i 茅台直营占比持续提升，增厚毛利与终端价格掌控力。
3. 账面现金充沛、分红承诺明确，具备类债股息保护。
4. 产能稀缺且基酒老熟库存构成隐性资产壁垒。
5. 估值回落至历史 25% 分位以下，具备长期赔率。

### 看空核心论据（Bear Case）

1. 商务宴请与地产链需求复苏斜率仍具不确定性。
2. 飞天批价若持续下行可能触发渠道去库存负反馈。
3. 代际饮酒习惯变迁对 10 年以上终端消费量构成慢变量挑战。
4. 消费税改革试点若向消费端后移，短期可能压制渠道利润。
5. 国企治理框架下的跨周期价格管制约束提价弹性。

## 6. 巴菲特投资检查清单

| # | 检查项 | 评估 | 简要说明 |
|---|---|---|---|
| 1 | 业务是否足够简单易懂？ | ✅ 通过 | 核心单品结构极其清晰 |
| 2 | 是否有持续稳定的经营历史？ | ✅ 通过 | 连续 20 年稳健增长 |
| 3 | 长期前景是否良好？ | ✅ 通过 | 高端社交与礼赠需求具备韧性 |
| 4 | 管理层是否理性且诚实？ | ✅ 通过 | 提高常规分红比例兑现承诺 |
| 5 | 财务是否稳健（高 ROE / 低负债）？ | ✅ 通过 | ROE > 35%，几乎无有息负债 |
| 6 | 护城河是否宽广且在加深？ | ✅ 通过 | 直营化进一步加深渠道壁垒 |
| 7 | 资本配置是否合理？ | ✅ 通过 | 现金分红与回购回报股东 |
| 8 | 自由现金流是否强劲？ | ✅ 通过 | 经营现金流净额长期覆盖净利润 |
| 9 | 当前价格是否有足够安全边际？ | ⚠️ 存疑 | 接近中性估值区间下沿，大跌更具吸引力 |
| 10 | 未来 10 年是否可能被颠覆？ | ✅ 通过 | 短期难以颠覆，需跟踪代际慢变量 |

## 7. 操作建议与催化剂跟踪

### 分层操作建议

| 投资者类型 | 操作建议 | 目标价格区间 | 仓位与理由 | 备注 |
|---|---|---|---|---|
| 激进型 | 左侧逢低建仓 | 1,450–1,550 元 | 15%–20%，博弈批价企稳 | 分3批 |
| 平衡型 | 核心底仓配置 | 1,350–1,480 元 | 10%–15%，兼顾股息与安全边际 | 长期持有 |
| 保守型 | 耐心等待击球区 | 1,250 元以下 | 5%–10%，要求 25% 以上安全边际 | 严控回撤 |

### 关键催化剂与观察指标

**加仓信号：**
- 飞天散瓶批价连续 2 个月企稳回升且渠道库存低于 1 个月。
- 季报营收与合同负债同步超预期改善。

**减仓信号：**
- 飞天批价跌破 2,000 元且直营动销明显放缓。
- 现金分红率承诺意外下调或出现非理性多元化资本开支。

## 8. 投资结论总结、局限与核验记录

维持「长期优质核心资产、逢低分批配置」判断，详见 [公司公告参考](https://example.com/report) 。

### 数据与 AI 局限性声明

本报告由 AI 投研协作团队基于公开与挂载资料整理，存在数据时滞与前瞻假设不确定性，不构成任何具体买卖建议。

### 精确计算与抽检核验记录

\`\`\`text
$ financial_rigor.py verify-market-cap --price 1520 --shares 1256197800
PASS | market_cap=19094.21亿元 | diff=0.00%
\`\`\`
`

const OFFLINE_REPORT_MD = `# 测试公司 — 深度投资研究报告

研究日期：2026-10-15 | 代码：未确认 | 信息丰富度：C级 | 数据源：未联网降级

> ⚠️ **未能获取实时数据警告**：本次研究未能连通实时金融 MCP 或公开网络检索，所有实时行情与最新财报指标均标记为「数据不足」，严禁凭记忆估算。

## 一、核心投资结论

当前缺少实时金融数据，仅给出定性商业分析框架，置信度低。
`

describe('deterministic static institutional investment report HTML renderer', () => {
  it('renders all 8 sections, inline SVG scoreboard, checklist, tier cards and survives exact BasicHtmlFrame DOMPurify policy', () => {
    const html = renderInvestmentReportHtml(FULL_REPORT_MD, {
      currentDate: '2026-10-15',
      auditStatus: '已通过 15% 数据抽检准出',
    })

    // Raw output must contain zero scripts, zero external links, zero href/xlink:href, zero SVG animations
    expect(html).not.toMatch(/<script[\s>]/i)
    expect(html).not.toMatch(/<link[\s>]/i)
    expect(html).not.toMatch(/\b(?:xlink:)?href\s*=/i)
    expect(html).not.toMatch(/<(?:iframe|frame|object|embed|base|animate|animateMotion|animateTransform|set)[\s>]/i)
    expect(html).toContain('<!doctype html>')
    expect(html).toContain('@media print')
    expect(html).toContain('已通过 15% 数据抽检准出')

    // Run real DOMPurify with exact BasicHtmlFrame options
    const DOMPurify = createDOMPurify(window)
    const sanitized = DOMPurify.sanitize(html, BASIC_HTML_FRAME_OPTIONS)
    const doc = new DOMParser().parseFromString(sanitized, 'text/html')

    // Security invariants after DOMPurify
    expect(doc.querySelectorAll('script, link, iframe, object, embed, base, animate, animateTransform').length).toBe(0)
    expect(doc.querySelectorAll('[href], [xlink\\:href]').length).toBe(0)
    expect(doc.querySelectorAll('a').length).toBe(0)

    // Structural & visual invariants preserved after DOMPurify
    expect(doc.querySelector('.masthead .report-title')?.textContent).toContain('贵州茅台')
    expect(doc.querySelectorAll('.report-section').length).toBe(8)
    expect(doc.querySelectorAll('.scoreboard-card svg.scoreboard-svg').length).toBe(1)
    expect(doc.querySelector('.scoreboard-svg')?.textContent).toContain('4.5')
    expect(doc.querySelectorAll('.master-card').length).toBe(4)
    expect(doc.querySelectorAll('.bull-bear-grid .stance-card').length).toBe(2)
    expect(doc.querySelector('.checklist-kpi svg')).toBeTruthy()
    expect(doc.querySelectorAll('.tier-card').length).toBe(3)
    expect(doc.querySelectorAll('.catalyst-card').length).toBe(2)
    expect(doc.querySelector('.disclaimer-box')).toBeTruthy()
    expect(doc.querySelector('.code-box')?.textContent).toContain('financial_rigor.py')

    // Extra 5th column in tier table must be preserved, not dropped
    expect(doc.body.textContent).toContain('分3批')
    expect(doc.body.textContent).toContain('长期持有')
    expect(doc.body.textContent).toContain('严控回撤')

    // Numeric parity between Markdown and sanitized HTML
    for (const value of ['1,520.00', '19,094.24', '22.18x', '3.52%', '1,912.30', '945.10', '35.40%']) {
      expect(doc.body.textContent).toContain(value)
    }

    // Markdown link rendered safely as non-anchor readable span without href
    expect(doc.querySelector('.md-link')?.textContent).toContain('公司公告参考')
    expect(doc.querySelector('.md-link-url')?.textContent).toContain('https://example.com/report')
  })

  it('prominently renders the offline warning banner and danger source pill when live data is unavailable', () => {
    const html = renderInvestmentReportHtml(OFFLINE_REPORT_MD, { currentDate: '2026-10-15' })
    const DOMPurify = createDOMPurify(window)
    const sanitized = DOMPurify.sanitize(html, BASIC_HTML_FRAME_OPTIONS)
    const doc = new DOMParser().parseFromString(sanitized, 'text/html')

    const banner = doc.querySelector('.offline-banner')
    expect(banner).toBeTruthy()
    expect(banner?.textContent).toContain('未能获取实时数据警告')
    expect(doc.querySelector('.meta-pill.pill-danger')).toBeTruthy()
    expect(doc.querySelector('.meta-pill.pill-slate')).toBeTruthy()
  })

  it('escapes raw HTML / XSS payloads and gracefully renders non-standard fallback markdown', () => {
    const hostileMd = `# <script>alert(1)</script> 标题\n\n普通段落 [点击](javascript:alert(1)) <img src=x onerror=alert(2)>。\n`
    const html = renderInvestmentReportHtml(hostileMd)
    const DOMPurify = createDOMPurify(window)
    const sanitized = DOMPurify.sanitize(html, BASIC_HTML_FRAME_OPTIONS)
    const doc = new DOMParser().parseFromString(sanitized, 'text/html')

    expect(doc.querySelectorAll('a, [href], [xlink\\:href], [onerror], script, img').length).toBe(0)
    expect(doc.body.textContent).toContain('标题')
    expect(doc.body.textContent).toContain('普通段落')
  })

  it('emits structured degradation diagnostics when markdown lacks H1 or H2 sections', () => {
    const events: Array<{ level: string; event: string; msg: string; data?: Record<string, unknown> }> = []
    const html = renderInvestmentReportHtml('仅有正文段落，没有标题结构。', {
      onDiagnostic: entry => { events.push(entry) },
    })
    expect(html).toContain('仅有正文段落')
    expect(events.some(entry => entry.event === 'experts.report_html.degraded')).toBe(true)
  })
})
