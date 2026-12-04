/**
 * Deterministic static HTML renderer for investment research Markdown reports.
 *
 * Design invariants:
 * - Single source of truth: every heading, table cell, list item, code block and figure comes
 *   strictly from the finalized Markdown without altering or dropping any value.
 * - BasicHtmlFrame safe: zero <script>, zero external <link>/fonts/CDN, zero href/xlink:href
 *   attributes, zero SVG animation elements — survives DOMPurify + CSP `script-src 'none'` intact.
 * - Responsive across desktop (1280px), TP Cowork right preview pane (~720px) and A4 print.
 */

export interface RenderReportDiagnostic {
  readonly level: 'warn' | 'error'
  readonly event: string
  readonly msg: string
  readonly data?: Record<string, unknown>
  readonly error?: unknown
}

export interface RenderReportOptions {
  /** Fallback document title when Markdown has no top-level H1. */
  title?: string
  /** Optional Host-provided research date (YYYY-MM-DD) for the footer/fallback header. */
  currentDate?: string
  /** Optional audit summary pill shown in the footer metadata. */
  auditStatus?: string
  /** Optional diagnostic sink for rendering errors and layout degradations. */
  onDiagnostic?: (entry: RenderReportDiagnostic) => void
}

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'hr' }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'table'; headers: string[]; alignments: Array<'left' | 'right' | 'center'>; rows: string[][] }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'paragraph'; text: string }

interface ReportSection {
  heading: string
  number: number | null
  blocks: Block[]
}

interface Subsection {
  heading: string
  blocks: Block[]
}

interface DimensionScore {
  dimension: string
  framework: string
  stars: number
  starsText: string
  verdict: string
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Render inline Markdown into safe static HTML without generating `href` attributes
 * (BasicHtmlFrame strips `href`/`xlink:href`, so URLs remain readable inline text).
 */
function renderInline(raw: string): string {
  const codeSpans: string[] = []
  let text = raw.replace(/`([^`]+)`/g, (_match, code: string) => {
    const token = `\u0000CODE${codeSpans.length}\u0000`
    codeSpans.push(`<code>${escapeHtml(code)}</code>`)
    return token
  })

  const links: string[] = []
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_match, label: string, url: string) => {
    const token = `\u0000LINK${links.length}\u0000`
    links.push(
      `<span class="md-link"><span class="md-link-label">${escapeHtml(label)}</span>`
      + `<span class="md-link-url">(${escapeHtml(url)})</span></span>`,
    )
    return token
  })

  text = escapeHtml(text)
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>')
  text = text.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>')

  text = text.replace(/\u0000LINK(\d+)\u0000/g, (_match, index: string) => links[Number(index)] ?? '')
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_match, index: string) => codeSpans[Number(index)] ?? '')
  return text
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const cells = splitTableRow(trimmed)
  return cells.length >= 2 && cells.every(cell => /^:?-{2,}:?$/.test(cell))
}

function parseAlignments(line: string): Array<'left' | 'right' | 'center'> {
  return splitTableRow(line).map(cell => {
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    if (left && right) return 'center'
    if (right) return 'right'
    return 'left'
  })
}

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0

  while (i < lines.length) {
    const raw = lines[i]!
    const trimmed = raw.trim()

    if (!trimmed) { i++; continue }

    if (/^```/.test(trimmed)) {
      const lang = trimmed.slice(3).trim()
      const codeLines: string[] = []
      i++
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!)
        i++
      }
      if (i < lines.length) i++
      blocks.push({ kind: 'code', lang, text: codeLines.join('\n') })
      continue
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      blocks.push({ kind: 'hr' })
      i++
      continue
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      blocks.push({ kind: 'heading', level: headingMatch[1]!.length, text: headingMatch[2]!.trim() })
      i++
      continue
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith('>')) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ''))
        i++
      }
      blocks.push({ kind: 'blockquote', lines: quoteLines })
      continue
    }

    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(trimmed)
      const alignments = parseAlignments(lines[i + 1]!)
      i += 2
      const rows: string[][] = []
      while (i < lines.length) {
        const rowLine = lines[i]!.trim()
        if (!rowLine || !rowLine.includes('|')) break
        rows.push(splitTableRow(rowLine))
        i++
      }
      blocks.push({ kind: 'table', headers, alignments, rows })
      continue
    }

    const orderedMatch = /^\d+\.\s+(.+)$/.exec(trimmed)
    const unorderedMatch = /^[-*+]\s+(.+)$/.exec(trimmed)
    if (orderedMatch || unorderedMatch) {
      const ordered = Boolean(orderedMatch)
      const items: string[] = []
      while (i < lines.length) {
        const line = lines[i]!.trim()
        if (!line) break
        const match = ordered ? /^\d+\.\s+(.+)$/.exec(line) : /^[-*+]\s+(.+)$/.exec(line)
        if (match) {
          items.push(match[1]!.trim())
          i++
          continue
        }
        // Continuation line belonging to the current list item.
        if (/^\s{2,}\S/.test(lines[i]!) && items.length > 0) {
          items[items.length - 1] = `${items[items.length - 1]!} ${line}`
          i++
          continue
        }
        break
      }
      blocks.push({ kind: 'list', ordered, items })
      continue
    }

    const paragraphLines: string[] = []
    while (i < lines.length) {
      const line = lines[i]!.trim()
      if (!line) break
      if (/^(#{1,6}\s|```|>|---+|\*\*\*+|___+|\d+\.\s|[-*+]\s)/.test(line)) break
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) break
      paragraphLines.push(line)
      i++
    }
    if (paragraphLines.length > 0) {
      blocks.push({ kind: 'paragraph', text: paragraphLines.join(' ') })
    } else {
      i++
    }
  }

  return blocks
}

function isNumericCell(value: string): boolean {
  const plain = value.replace(/\*\*|__|`|~/g, '').trim()
  if (!plain || plain === '—' || plain === '-') return false
  return /^[约~+\-−–]?[$¥€]?\d[\d,.]*(?:\s*(?:万?亿[元美港新台币]*|[%xX倍BMT]|pp|个百分点|元|港元|美元|新台币))?(?:\s*[（(].*[）)])?$/.test(plain)
}

function deltaClass(value: string): string {
  const plain = value.replace(/\*\*|__|`/g, '').trim()
  if (/^\+\d/.test(plain)) return ' num-pos'
  if (/^[-−]\d/.test(plain)) return ' num-neg'
  return ''
}

function renderStatusCell(cell: string): string {
  const plain = cell.replace(/\*\*|__/g, '').trim()
  if (/^✅/.test(plain)) return `<span class="badge badge-pass">${renderInline(plain)}</span>`
  if (/^⚠️/.test(plain)) return `<span class="badge badge-warn">${renderInline(plain)}</span>`
  if (/^❌/.test(plain)) return `<span class="badge badge-fail">${renderInline(plain)}</span>`
  if (/^⬜/.test(plain)) return `<span class="badge badge-muted">${renderInline(plain)}</span>`
  if (/[★☆]{3,}/.test(plain)) return `<span class="stars-cell">${renderStarsHtml(plain)}</span>`
  return renderInline(cell)
}

function renderStarsHtml(text: string): string {
  const filled = (text.match(/★/g) ?? []).length
  const empty = (text.match(/☆/g) ?? []).length
  if (filled + empty === 0) return escapeHtml(text)
  const stars = `<span class="star-on">${'★'.repeat(filled)}</span><span class="star-off">${'☆'.repeat(empty)}</span>`
  const remainder = text.replace(/[★☆]+/g, '').trim()
  return remainder ? `${stars} <span class="star-note">${escapeHtml(remainder)}</span>` : stars
}

function renderTable(block: Extract<Block, { kind: 'table' }>, extraClass = ''): string {
  const numericCols = block.headers.map((_header, colIndex) => {
    const samples = block.rows.map(row => row[colIndex] ?? '').filter(Boolean)
    if (samples.length === 0) return false
    const numericCount = samples.filter(isNumericCell).length
    return numericCount / samples.length >= 0.6
  })

  const thead = block.headers.map((header, index) => {
    const align = block.alignments[index] === 'right' || numericCols[index] ? ' class="col-num"' : ''
    return `<th${align}>${renderInline(header)}</th>`
  }).join('')

  const tbody = block.rows.map(row => {
    const cells = block.headers.map((_header, index) => {
      const value = row[index] ?? ''
      const isNum = block.alignments[index] === 'right' || numericCols[index]
      const cls = isNum ? ` class="col-num${deltaClass(value)}"` : ''
      return `<td${cls}>${renderStatusCell(value)}</td>`
    }).join('')
    return `<tr>${cells}</tr>`
  }).join('')

  return `<div class="table-wrap"><table class="data-table${extraClass ? ` ${extraClass}` : ''}"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`
}

function renderBlock(block: Block): string {
  switch (block.kind) {
    case 'heading': {
      const tag = `h${Math.min(6, Math.max(2, block.level))}`
      return `<${tag} class="md-h${block.level}">${renderInline(block.text)}</${tag}>`
    }
    case 'hr':
      return '<hr class="section-rule">'
    case 'code': {
      const caption = block.lang ? `<div class="code-head">${escapeHtml(block.lang)}</div>` : ''
      return `<div class="code-box">${caption}<pre><code>${escapeHtml(block.text)}</code></pre></div>`
    }
    case 'blockquote': {
      const joined = block.lines.join('\n')
      const isWarning = /⚠️|未能获取实时数据|未联网|置信度降级/.test(joined)
      const paragraphs = block.lines.map(line => `<p>${renderInline(line)}</p>`).join('')
      return `<blockquote class="${isWarning ? 'callout-warn' : 'callout-quote'}">${paragraphs}</blockquote>`
    }
    case 'table':
      return renderTable(block)
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul'
      const items = block.items.map(item => `<li>${renderInline(item)}</li>`).join('')
      return `<${tag} class="md-list">${items}</${tag}>`
    }
    case 'paragraph':
      return `<p class="md-p">${renderInline(block.text)}</p>`
  }
}

function splitSubsections(blocks: Block[]): { lead: Block[]; subsections: Subsection[] } {
  const lead: Block[] = []
  const subsections: Subsection[] = []
  let current: Subsection | null = null
  for (const block of blocks) {
    if (block.kind === 'heading' && block.level === 3) {
      current = { heading: block.text, blocks: [] }
      subsections.push(current)
    } else if (current) {
      current.blocks.push(block)
    } else {
      lead.push(block)
    }
  }
  return { lead, subsections }
}

function extractDimensions(blocks: Block[]): { scores: DimensionScore[]; composite: string | null } {
  const table = blocks.find((b): b is Extract<Block, { kind: 'table' }> => b.kind === 'table')
  const scores: DimensionScore[] = []
  let composite: string | null = null
  if (table) {
    for (const row of table.rows) {
      const starIdx = row.findIndex(cell => /[★☆]{3,}/.test(cell))
      if (starIdx < 0) {
        const joinedRow = row.join(' ').replace(/\*\*/g, '')
        const rowMatch = /综合评分.*?([0-9]+(?:\.[0-9]+)?)\s*\/\s*5/.exec(joinedRow)
        if (rowMatch) composite = rowMatch[1]!
        continue
      }
      const starsCell = row[starIdx]!
      const filled = (starsCell.match(/★/g) ?? []).length
      const dimRaw = (row[0] ?? '').replace(/\*\*|__/g, '').trim()
      const framework = starIdx >= 2 ? (row[1] ?? '').replace(/\*\*|__/g, '').trim() : ''
      const verdict = (row[starIdx + 1] ?? row[row.length - 1] ?? '').replace(/\*\*|__/g, '').trim()
      scores.push({
        dimension: dimRaw,
        framework,
        stars: Math.min(5, Math.max(0, filled)),
        starsText: starsCell.trim(),
        verdict,
      })
    }
  }
  if (!composite) {
    for (const block of blocks) {
      if (block.kind !== 'paragraph') continue
      const match = /综合评分[：:]\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*5/.exec(block.text.replace(/\*\*/g, ''))
      if (match) { composite = match[1]!; break }
    }
  }
  if (!composite && scores.length > 0) {
    const avg = scores.reduce((acc, item) => acc + item.stars, 0) / scores.length
    composite = avg.toFixed(2)
  }
  return { scores, composite }
}

function renderScoreboardSvg(scores: DimensionScore[], composite: string | null): string {
  if (scores.length === 0) return ''
  const compositeNum = composite ? Math.min(5, Math.max(0, Number(composite))) : 0
  const barWidth = 230
  const rowHeight = 36
  const chartHeight = Math.max(152, scores.length * rowHeight + 24)
  const radius = 44
  const circumference = 2 * Math.PI * radius
  const dash = ((compositeNum / 5) * circumference).toFixed(1)

  const rowsSvg = scores.map((item, idx) => {
    const y = 18 + idx * rowHeight
    const fillW = Math.round((item.stars / 5) * barWidth)
    const color = item.stars >= 4 ? '#246b59' : item.stars === 3 ? '#b7791f' : '#b23a48'
    const label = escapeHtml(`${item.dimension}${item.framework ? ` · ${item.framework}` : ''}`.slice(0, 18))
    return `<g transform="translate(168, ${y})">`
      + `<text x="0" y="13" font-size="12" font-weight="600" fill="#1f2937">${label}</text>`
      + `<rect x="190" y="3" width="${barWidth}" height="12" rx="6" fill="#edf1f3" />`
      + `<rect x="190" y="3" width="${fillW}" height="12" rx="6" fill="${color}" />`
      + `<text x="${190 + barWidth + 12}" y="13" font-size="12" font-weight="700" fill="${color}">${item.stars}.0 / 5</text>`
      + `</g>`
  }).join('')

  const ringColor = compositeNum >= 4 ? '#246b59' : compositeNum >= 3 ? '#b7791f' : '#b23a48'
  return `<div class="scoreboard-card">`
    + `<svg class="scoreboard-svg" viewBox="0 0 660 ${chartHeight}" role="img" aria-label="四维评分可视化总览">`
    + `<g transform="translate(76, ${Math.round(chartHeight / 2)})">`
    + `<circle cx="0" cy="0" r="${radius}" fill="none" stroke="#e6ecef" stroke-width="9" />`
    + `<circle cx="0" cy="0" r="${radius}" fill="none" stroke="${ringColor}" stroke-width="9" stroke-dasharray="${dash} ${circumference.toFixed(1)}" stroke-linecap="round" transform="rotate(-90)" />`
    + `<text x="0" y="-2" text-anchor="middle" font-size="22" font-weight="700" fill="#14191f">${escapeHtml(composite ?? '—')}</text>`
    + `<text x="0" y="16" text-anchor="middle" font-size="11" fill="#6b7280">综合评分 / 5</text>`
    + `</g>`
    + `<line x1="146" y1="16" x2="146" y2="${chartHeight - 16}" stroke="#e5e7eb" stroke-width="1" />`
    + rowsSvg
    + `</svg></div>`
}

function renderSection1(blocks: Block[]): string {
  const quote = blocks.find((b): b is Extract<Block, { kind: 'blockquote' }> => b.kind === 'blockquote')
  const rest = blocks.filter(b => b !== quote && b.kind !== 'hr')
  const hero = quote
    ? `<div class="thesis-hero">${quote.lines.map(line => `<p>${renderInline(line)}</p>`).join('')}</div>`
    : ''
  return hero + rest.map(renderBlock).join('')
}

function renderSection2(blocks: Block[]): string {
  const { scores, composite } = extractDimensions(blocks)
  const svg = renderScoreboardSvg(scores, composite)
  const body = blocks.filter(b => b.kind !== 'hr').map(b => b.kind === 'table' ? renderTable(b, 'scoreboard-table') : renderBlock(b)).join('')
  return svg + body
}

function renderSection4(blocks: Block[]): string {
  const { lead, subsections } = splitSubsections(blocks.filter(b => b.kind !== 'hr'))
  const masterCards: Subsection[] = []
  const trailing: Subsection[] = []
  for (const sub of subsections) {
    if (/底稿|索引|附件/.test(sub.heading)) trailing.push(sub)
    else masterCards.push(sub)
  }
  const leadHtml = lead.map(renderBlock).join('')
  const gridHtml = masterCards.length > 0
    ? `<div class="master-grid">${masterCards.map(sub => {
      const badgeMatch = /[（(]([^）)]+)[）)]/.exec(sub.heading)
      const cleanTitle = sub.heading.replace(/[（(][^）)]+[）)]/, '').trim()
      const badge = badgeMatch ? `<span class="master-tag">${escapeHtml(badgeMatch[1]!)}</span>` : ''
      return `<article class="master-card"><header class="master-head"><h3>${escapeHtml(cleanTitle)}</h3>${badge}</header>${sub.blocks.map(renderBlock).join('')}</article>`
    }).join('')}</div>`
    : ''
  const trailingHtml = trailing.map(sub => `<div class="archive-box"><h3>${escapeHtml(sub.heading)}</h3>${sub.blocks.map(renderBlock).join('')}</div>`).join('')
  return leadHtml + gridHtml + trailingHtml
}

function renderSection5(blocks: Block[]): string {
  const { lead, subsections } = splitSubsections(blocks.filter(b => b.kind !== 'hr'))
  const bull = subsections.find(sub => /看多|Bull/i.test(sub.heading))
  const bear = subsections.find(sub => /看空|Bear/i.test(sub.heading))
  if (!bull || !bear) return blocks.filter(b => b.kind !== 'hr').map(renderBlock).join('')
  const others = subsections.filter(sub => sub !== bull && sub !== bear)
  return lead.map(renderBlock).join('')
    + `<div class="bull-bear-grid">`
    + `<article class="stance-card stance-bull"><header><span class="stance-dot dot-bull"></span><h3>${escapeHtml(bull.heading.replace(/^🟢\s*/, ''))}</h3></header>${bull.blocks.map(renderBlock).join('')}</article>`
    + `<article class="stance-card stance-bear"><header><span class="stance-dot dot-bear"></span><h3>${escapeHtml(bear.heading.replace(/^🔴\s*/, ''))}</h3></header>${bear.blocks.map(renderBlock).join('')}</article>`
    + `</div>`
    + others.map(sub => `<h3 class="md-h3">${renderInline(sub.heading)}</h3>${sub.blocks.map(renderBlock).join('')}`).join('')
}

function renderSection6(blocks: Block[]): string {
  const filtered = blocks.filter(b => b.kind !== 'hr')
  const table = filtered.find((b): b is Extract<Block, { kind: 'table' }> => b.kind === 'table')
  let summaryRibbon = ''
  if (table && table.rows.length > 0) {
    let pass = 0, warn = 0, fail = 0, unknown = 0
    for (const row of table.rows) {
      const status = row[2] ?? ''
      if (status.includes('✅')) pass++
      else if (status.includes('⚠️')) warn++
      else if (status.includes('❌')) fail++
      else unknown++
    }
    const total = table.rows.length
    const passW = Math.round((pass / total) * 260)
    const warnW = Math.round((warn / total) * 260)
    const failW = Math.round((fail / total) * 260)
    summaryRibbon = `<div class="checklist-kpi">`
      + `<div class="kpi-stats">`
      + `<span class="kpi-item kpi-pass">通过 <strong>${pass}</strong>/${total}</span>`
      + `<span class="kpi-item kpi-warn">部分通过 <strong>${warn}</strong></span>`
      + `<span class="kpi-item kpi-fail">未通过 <strong>${fail}</strong></span>`
      + (unknown > 0 ? `<span class="kpi-item kpi-muted">数据不足 <strong>${unknown}</strong></span>` : '')
      + `</div>`
      + `<svg class="kpi-bar" viewBox="0 0 260 10" role="img" aria-label="巴菲特Checklist通过率分布">`
      + `<rect x="0" y="0" width="260" height="10" rx="5" fill="#ebeff2" />`
      + `<rect x="0" y="0" width="${passW}" height="10" rx="5" fill="#246b59" />`
      + `<rect x="${passW}" y="0" width="${warnW}" height="10" fill="#c58a24" />`
      + `<rect x="${passW + warnW}" y="0" width="${failW}" height="10" fill="#b8424d" />`
      + `</svg></div>`
  }
  return summaryRibbon + filtered.map(b => b.kind === 'table' ? renderTable(b, 'checklist-table') : renderBlock(b)).join('')
}

function renderTierCards(table: Extract<Block, { kind: 'table' }>): string {
  if (table.rows.length === 0) return renderTable(table)
  const cards = table.rows.map(row => {
    const profile = (row[0] ?? '').replace(/\*\*|__/g, '').trim()
    const action = row[1] ?? ''
    const price = row[2] ?? ''
    const note = row.slice(3).filter(Boolean).join(' · ')
    const tone = /激进/.test(profile) ? 'tier-aggressive' : /保守/.test(profile) ? 'tier-conservative' : 'tier-balanced'
    return `<article class="tier-card ${tone}">`
      + `<div class="tier-head"><span class="tier-name">${escapeHtml(profile)}</span></div>`
      + `<div class="tier-price">${renderInline(price || '—')}</div>`
      + `<p class="tier-action">${renderInline(action)}</p>`
      + (note ? `<p class="tier-note">${renderInline(note)}</p>` : '')
      + `</article>`
  }).join('')
  return `<div class="tier-grid">${cards}</div>`
}

function renderCatalysts(blocks: Block[]): string {
  const groups: Array<{ kind: 'add' | 'trim'; title: string; list: Block[] }> = []
  let current: { kind: 'add' | 'trim'; title: string; list: Block[] } | null = null
  const rest: Block[] = []
  for (const block of blocks) {
    if (block.kind === 'paragraph' && /加仓信号|看多催化/.test(block.text)) {
      current = { kind: 'add', title: block.text.replace(/\*\*/g, '').replace(/[：:]$/, ''), list: [] }
      groups.push(current)
    } else if (block.kind === 'paragraph' && /减仓信号|止损信号|看空催化/.test(block.text)) {
      current = { kind: 'trim', title: block.text.replace(/\*\*/g, '').replace(/[：:]$/, ''), list: [] }
      groups.push(current)
    } else if (current && block.kind === 'list') {
      current.list.push(block)
    } else {
      rest.push(block)
    }
  }
  if (groups.length < 2) return blocks.map(renderBlock).join('')
  return `<div class="catalyst-grid">${groups.map(group =>
    `<article class="catalyst-card catalyst-${group.kind}"><h4>${escapeHtml(group.title)}</h4>${group.list.map(renderBlock).join('')}</article>`,
  ).join('')}</div>` + rest.map(renderBlock).join('')
}

function renderSection7(blocks: Block[]): string {
  const { lead, subsections } = splitSubsections(blocks.filter(b => b.kind !== 'hr'))
  if (subsections.length === 0) return lead.map(renderBlock).join('')
  const parts = [lead.map(renderBlock).join('')]
  for (const sub of subsections) {
    if (/分层操作|操作建议/.test(sub.heading)) {
      const table = sub.blocks.find((b): b is Extract<Block, { kind: 'table' }> => b.kind === 'table')
      const others = sub.blocks.filter(b => b !== table)
      parts.push(`<h3 class="md-h3">${escapeHtml(sub.heading)}</h3>` + (table ? renderTierCards(table) : '') + others.map(renderBlock).join(''))
    } else if (/催化剂/.test(sub.heading)) {
      parts.push(`<h3 class="md-h3">${escapeHtml(sub.heading)}</h3>${renderCatalysts(sub.blocks)}`)
    } else {
      parts.push(`<h3 class="md-h3">${escapeHtml(sub.heading)}</h3>${sub.blocks.map(renderBlock).join('')}`)
    }
  }
  return parts.join('')
}

function renderSection8(blocks: Block[]): string {
  const { lead, subsections } = splitSubsections(blocks.filter(b => b.kind !== 'hr'))
  const summaryHtml = lead.length > 0 ? `<div class="closing-summary">${lead.map(renderBlock).join('')}</div>` : ''
  const subHtml = subsections.map(sub => {
    if (/局限性|偏见|声明/.test(sub.heading)) {
      return `<aside class="disclaimer-box"><h3>${escapeHtml(sub.heading)}</h3>${sub.blocks.map(renderBlock).join('')}</aside>`
    }
    return `<div class="appendix-block"><h3 class="md-h3">${escapeHtml(sub.heading)}</h3>${sub.blocks.map(renderBlock).join('')}</div>`
  }).join('')
  return summaryHtml + subHtml
}

function parseMetadataLine(text: string): Array<{ key: string; value: string; tone?: string }> {
  const stripped = text.replace(/\*\*/g, '').trim()
  if (!stripped.includes('|') || !/[：:]/.test(stripped)) return []
  return stripped.split('|').map(part => part.trim()).filter(Boolean).map(part => {
    const idx = part.search(/[：:]/)
    if (idx < 0) return { key: '', value: part }
    const key = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    let tone: string | undefined
    if (/丰富度/.test(key)) {
      if (/A/i.test(value)) tone = 'pill-teal'
      else if (/B/i.test(value)) tone = 'pill-amber'
      else if (/C/i.test(value)) tone = 'pill-slate'
    } else if (/数据源/.test(key)) {
      if (/未联网|降级|缺失/.test(value)) tone = 'pill-danger'
      else if (/单源/.test(value)) tone = 'pill-amber'
      else tone = 'pill-teal'
    }
    return { key, value, ...(tone ? { tone } : {}) }
  })
}

const REPORT_CSS = `
:root {
  --bg: #f5f6f7;
  --paper: #ffffff;
  --surface: #f8faf9;
  --ink: #171c22;
  --ink-2: #3d4652;
  --muted: #667080;
  --line: #e4e8ec;
  --line-strong: #cfd6dd;
  --accent: #246b59;
  --accent-soft: #ecf5f2;
  --bull: #1f6f54;
  --bull-bg: #f2faf6;
  --bull-line: #b9e0cf;
  --bear: #a63440;
  --bear-bg: #fdf4f5;
  --bear-line: #efc4c9;
  --warn: #945d14;
  --warn-bg: #fef9ee;
  --warn-line: #ecd29d;
  --font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}
*, *::before, *::after { box-sizing: border-box; }
html { background: var(--bg); color: var(--ink); font-family: var(--font-sans); font-size: 14.5px; line-height: 1.72; -webkit-font-smoothing: antialiased; }
body { margin: 0; padding: 28px 20px 48px; }
.sheet { max-width: 960px; margin: 0 auto; background: var(--paper); border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 1px 3px rgba(16, 24, 40, 0.04), 0 12px 32px rgba(16, 24, 40, 0.04); overflow: hidden; }
.masthead { padding: 34px 40px 26px; border-bottom: 1px solid var(--line); background: linear-gradient(180deg, #fafcfb 0%, #ffffff 100%); position: relative; }
.masthead::before { content: ""; display: block; position: absolute; left: 0; top: 0; right: 0; height: 4px; background: var(--accent); }
.eyebrow { font-size: 11px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: var(--accent); margin: 0 0 10px; }
.report-title { margin: 0; font-size: 27px; font-weight: 700; line-height: 1.3; letter-spacing: -0.015em; color: var(--ink); }
.meta-strip { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
.meta-pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 6px; font-size: 12px; line-height: 1.4; background: #f2f4f7; color: var(--ink-2); border: 1px solid var(--line); }
.meta-pill strong { color: var(--muted); font-weight: 500; }
.meta-pill.pill-teal { background: var(--accent-soft); color: var(--accent); border-color: #c5e2d8; }
.meta-pill.pill-teal strong { color: var(--accent); }
.meta-pill.pill-amber { background: var(--warn-bg); color: var(--warn); border-color: var(--warn-line); }
.meta-pill.pill-amber strong { color: var(--warn); }
.meta-pill.pill-danger { background: var(--bear-bg); color: var(--bear); border-color: var(--bear-line); font-weight: 600; }
.meta-pill.pill-danger strong { color: var(--bear); }
.meta-pill.pill-slate { background: #eef1f5; color: #3f4a59; border-color: #d3dae2; }
.offline-banner { margin: 20px 40px 0; padding: 14px 18px; border-radius: 10px; background: var(--bear-bg); border: 1px solid var(--bear-line); border-left: 4px solid var(--bear); color: #6e1f28; font-size: 13.5px; line-height: 1.65; }
.offline-banner p { margin: 0; }
.offline-banner p + p { margin-top: 6px; }
.content { padding: 12px 40px 36px; }
.report-section { padding: 24px 0 8px; border-bottom: 1px solid var(--line); }
.report-section:last-of-type { border-bottom: none; }
.sec-head { display: flex; align-items: baseline; gap: 10px; margin: 0 0 16px; }
.sec-num { display: inline-flex; align-items: center; justify-content: center; min-width: 26px; height: 24px; padding: 0 6px; border-radius: 6px; background: var(--accent-soft); color: var(--accent); font-family: var(--font-mono); font-size: 12px; font-weight: 700; flex-shrink: 0; }
.sec-title { margin: 0; font-size: 18px; font-weight: 700; line-height: 1.35; color: var(--ink); letter-spacing: -0.01em; }
.md-h3 { margin: 20px 0 10px; font-size: 15px; font-weight: 650; color: var(--ink); }
.md-h4 { margin: 14px 0 8px; font-size: 13.5px; font-weight: 600; color: var(--ink-2); }
.md-p { margin: 0 0 11px; color: var(--ink-2); }
.md-list { margin: 0 0 14px; padding-left: 20px; color: var(--ink-2); }
.md-list li { margin: 5px 0; }
.md-list li strong { color: var(--ink); }
.section-rule { border: none; border-top: 1px solid var(--line); margin: 18px 0; }
.thesis-hero { padding: 18px 22px; border-radius: 10px; background: var(--surface); border: 1px solid #d5e6df; border-left: 4px solid var(--accent); font-size: 15.5px; line-height: 1.8; color: var(--ink); margin-bottom: 12px; }
.thesis-hero p { margin: 0; }
.thesis-hero p + p { margin-top: 8px; }
.callout-quote { margin: 12px 0; padding: 13px 18px; border-radius: 8px; background: #f8f9fa; border-left: 3px solid var(--line-strong); color: var(--ink-2); }
.callout-quote p, .callout-warn p { margin: 0; }
.callout-warn { margin: 12px 0; padding: 13px 18px; border-radius: 8px; background: var(--warn-bg); border: 1px solid var(--warn-line); border-left: 4px solid var(--warn); color: #633c09; }
.scoreboard-card { margin: 0 0 18px; padding: 16px 18px; border: 1px solid var(--line); border-radius: 10px; background: #fbfcfd; }
.scoreboard-svg { display: block; width: 100%; height: auto; max-width: 660px; margin: 0 auto; }
.table-wrap { width: 100%; overflow-x: auto; margin: 10px 0 16px; border: 1px solid var(--line); border-radius: 10px; }
.data-table { width: 100%; border-collapse: collapse; font-size: 13px; line-height: 1.55; }
.data-table th { text-align: left; padding: 10px 13px; background: #f5f7f9; color: var(--ink-2); font-weight: 600; border-bottom: 1px solid var(--line-strong); white-space: nowrap; }
.data-table td { padding: 9px 13px; border-bottom: 1px solid var(--line); color: var(--ink-2); vertical-align: top; }
.scoreboard-table td:first-child, .scoreboard-table td:nth-child(2) { white-space: nowrap; }
.data-table tbody tr:last-child td { border-bottom: none; }
.data-table tbody tr:nth-child(even) td { background: #fafbfc; }
.data-table th.col-num, .data-table td.col-num { text-align: right; font-variant-numeric: tabular-nums; font-family: var(--font-sans); white-space: nowrap; }
.data-table td.num-pos { color: var(--bull); font-weight: 600; }
.data-table td.num-neg { color: var(--bear); font-weight: 600; }
.stars-cell { white-space: nowrap; font-size: 13.5px; letter-spacing: 0.04em; }
.star-on { color: var(--accent); }
.star-off { color: #cfd6dd; }
.star-note { font-size: 12px; color: var(--muted); }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.badge-pass { background: var(--bull-bg); color: var(--bull); border: 1px solid var(--bull-line); }
.badge-warn { background: var(--warn-bg); color: var(--warn); border: 1px solid var(--warn-line); }
.badge-fail { background: var(--bear-bg); color: var(--bear); border: 1px solid var(--bear-line); }
.badge-muted { background: #f1f3f5; color: var(--muted); border: 1px solid var(--line); }
.master-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin: 10px 0 16px; }
.master-card { padding: 16px 18px; border: 1px solid var(--line); border-radius: 10px; background: #ffffff; }
.master-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; padding-bottom: 9px; border-bottom: 1px solid var(--line); }
.master-head h3 { margin: 0; font-size: 14.5px; font-weight: 650; color: var(--ink); }
.master-tag { padding: 2px 8px; border-radius: 5px; background: var(--accent-soft); color: var(--accent); font-size: 11.5px; font-weight: 600; white-space: nowrap; }
.archive-box { padding: 14px 18px; border: 1px dashed var(--line-strong); border-radius: 10px; background: #fafbfc; margin-top: 8px; }
.archive-box h3 { margin: 0 0 8px; font-size: 13.5px; font-weight: 600; color: var(--ink-2); }
.bull-bear-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin: 8px 0 14px; }
.stance-card { padding: 16px 18px; border-radius: 10px; border: 1px solid var(--line); }
.stance-card header { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; padding-bottom: 9px; border-bottom: 1px solid rgba(0, 0, 0, 0.06); }
.stance-card h3 { margin: 0; font-size: 14.5px; font-weight: 650; }
.stance-bull { background: var(--bull-bg); border-color: var(--bull-line); }
.stance-bull h3 { color: var(--bull); }
.stance-bear { background: var(--bear-bg); border-color: var(--bear-line); }
.stance-bear h3 { color: var(--bear); }
.stance-dot { width: 9px; height: 9px; border-radius: 50%; flex-shrink: 0; }
.dot-bull { background: var(--bull); }
.dot-bear { background: var(--bear); }
.checklist-kpi { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; padding: 12px 16px; margin-bottom: 12px; border: 1px solid var(--line); border-radius: 10px; background: #fbfcfd; }
.kpi-stats { display: flex; flex-wrap: wrap; gap: 12px; font-size: 12.5px; color: var(--ink-2); }
.kpi-pass strong { color: var(--bull); }
.kpi-warn strong { color: var(--warn); }
.kpi-fail strong { color: var(--bear); }
.kpi-bar { width: 220px; height: 10px; display: block; }
.tier-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 10px 0 16px; }
.tier-card { padding: 15px 16px; border: 1px solid var(--line); border-radius: 10px; background: #ffffff; display: flex; flex-direction: column; gap: 8px; }
.tier-aggressive { border-top: 3px solid #246b59; }
.tier-balanced { border-top: 3px solid #3b6ea5; }
.tier-conservative { border-top: 3px solid #6b7280; }
.tier-name { font-size: 13px; font-weight: 700; color: var(--ink); }
.tier-price { padding: 6px 10px; border-radius: 7px; background: #f4f6f8; font-size: 13px; font-weight: 650; color: var(--ink); font-variant-numeric: tabular-nums; }
.tier-action { margin: 0; font-size: 13px; color: var(--ink-2); }
.tier-note { margin: 0; font-size: 12px; color: var(--muted); padding-top: 6px; border-top: 1px solid var(--line); }
.catalyst-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; margin: 10px 0 14px; }
.catalyst-card { padding: 14px 16px; border-radius: 10px; border: 1px solid var(--line); }
.catalyst-card h4 { margin: 0 0 8px; font-size: 13.5px; font-weight: 650; }
.catalyst-add { background: var(--bull-bg); border-color: var(--bull-line); }
.catalyst-add h4 { color: var(--bull); }
.catalyst-trim { background: var(--bear-bg); border-color: var(--bear-line); }
.catalyst-trim h4 { color: var(--bear); }
.closing-summary { padding: 16px 20px; border-radius: 10px; background: var(--surface); border: 1px solid var(--line); font-size: 14.5px; color: var(--ink); margin-bottom: 16px; }
.closing-summary .md-p:last-child { margin-bottom: 0; }
.disclaimer-box { padding: 15px 18px; border-radius: 10px; background: #f6f7f9; border: 1px solid var(--line); color: var(--muted); font-size: 12.5px; margin-bottom: 16px; }
.disclaimer-box h3 { margin: 0 0 8px; font-size: 13px; font-weight: 650; color: var(--ink-2); }
.disclaimer-box .md-p, .disclaimer-box .md-list { color: var(--muted); font-size: 12.5px; }
.code-box { margin: 10px 0 14px; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; background: #f8f9fb; }
.code-head { padding: 5px 12px; background: #eef1f5; border-bottom: 1px solid var(--line); font-family: var(--font-mono); font-size: 11px; color: var(--muted); text-transform: uppercase; }
.code-box pre { margin: 0; padding: 12px 14px; overflow-x: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--font-mono); font-size: 12px; line-height: 1.55; color: #1f2937; }
code { font-family: var(--font-mono); font-size: 0.9em; padding: 1px 5px; border-radius: 4px; background: #f1f3f5; color: #1f2937; }
pre code { padding: 0; background: transparent; font-size: inherit; }
.md-link-label { font-weight: 500; color: var(--accent); }
.md-link-url { font-family: var(--font-mono); font-size: 11.5px; color: var(--muted); margin-left: 3px; word-break: break-all; }
.report-footer { padding: 16px 40px 22px; border-top: 1px solid var(--line); background: #fafbfc; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--muted); }
@media (max-width: 780px) {
  body { padding: 12px 10px 28px; }
  .masthead { padding: 24px 20px 20px; }
  .offline-banner { margin: 14px 20px 0; }
  .content { padding: 8px 20px 24px; }
  .report-footer { padding: 14px 20px 18px; }
  .report-title { font-size: 22px; }
  .master-grid, .bull-bear-grid, .tier-grid, .catalyst-grid { grid-template-columns: minmax(0, 1fr); }
  .kpi-bar { width: 100%; }
}
@media print {
  html, body { background: #ffffff; padding: 0; font-size: 11.5pt; }
  .sheet { max-width: none; border: none; border-radius: 0; box-shadow: none; }
  .masthead, .content, .report-footer { padding-left: 16mm; padding-right: 16mm; }
  .report-section { break-inside: avoid-page; }
  .master-card, .stance-card, .tier-card, .catalyst-card, .scoreboard-card, .table-wrap, .code-box { break-inside: avoid; }
}
`

/**
 * Render an investment research Markdown report into a self-contained static HTML document.
 * Guarantees zero scripts, zero external resources, zero `href`/`xlink:href` dependencies,
 * and complete preservation of every Markdown section and number.
 */
export function renderInvestmentReportHtml(markdown: string, options: RenderReportOptions = {}): string {
  try {
    return renderInvestmentReportHtmlInner(markdown, options)
  } catch (error) {
    options.onDiagnostic?.({
      level: 'error',
      event: 'experts.report_html.render_failed',
      msg: 'Investment HTML report rendering failed; falling back to plain static HTML.',
      data: { markdownLength: typeof markdown === 'string' ? markdown.length : -1, fallback: 'plain_pre' },
      error,
    })
    const safeTitle = escapeHtml(options.title ?? '个股投资研究报告')
    const safeBody = escapeHtml(typeof markdown === 'string' ? markdown : '')
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${safeTitle}</title></head><body><main><h1>${safeTitle}</h1><pre>${safeBody}</pre></main></body></html>\n`
  }
}

function renderInvestmentReportHtmlInner(markdown: string, options: RenderReportOptions = {}): string {
  const blocks = parseBlocks(markdown)
  let title = options.title ?? '个股投资研究报告'
  let hasH1 = false
  const introBlocks: Block[] = []
  const sections: ReportSection[] = []
  let current: ReportSection | null = null

  const chineseNums: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
  for (const block of blocks) {
    if (block.kind === 'heading' && block.level === 1 && sections.length === 0 && introBlocks.length === 0) {
      title = block.text
      hasH1 = true
      continue
    }
    if (block.kind === 'heading' && block.level === 2) {
      const arabicMatch = /^(\d+)[.、\s]+(.+)$/.exec(block.text)
      const cnMatch = !arabicMatch ? /^([一二三四五六七八九十])[、.\s]+(.+)$/.exec(block.text) : null
      current = {
        heading: arabicMatch ? arabicMatch[2]!.trim() : cnMatch ? cnMatch[2]!.trim() : block.text,
        number: arabicMatch ? Number(arabicMatch[1]) : cnMatch ? (chineseNums[cnMatch[1]!] ?? null) : null,
        blocks: [],
      }
      sections.push(current)
      continue
    }
    if (current) current.blocks.push(block)
    else introBlocks.push(block)
  }

  if (!hasH1 || sections.length === 0) {
    options.onDiagnostic?.({
      level: 'warn',
      event: 'experts.report_html.degraded',
      msg: 'Investment HTML report degraded due to missing standard headings or sections.',
      data: { hasH1, sectionCount: sections.length, markdownLength: markdown.length },
    })
  }

  let metaPills: Array<{ key: string; value: string; tone?: string }> = []
  const offlineWarnings: Array<Extract<Block, { kind: 'blockquote' }>> = []
  const remainingIntro: Block[] = []

  for (const block of introBlocks) {
    if (block.kind === 'hr') continue
    if (block.kind === 'paragraph' && metaPills.length === 0) {
      const parsed = parseMetadataLine(block.text)
      if (parsed.length >= 2) { metaPills = parsed; continue }
    }
    if (block.kind === 'blockquote' && /⚠️|未能获取实时数据|未联网|置信度降级/.test(block.lines.join('\n'))) {
      offlineWarnings.push(block)
      continue
    }
    remainingIntro.push(block)
  }

  if (metaPills.length === 0 && options.currentDate) {
    metaPills.push({ key: '研究日期', value: options.currentDate })
  }

  const metaHtml = metaPills.length > 0
    ? `<div class="meta-strip">${metaPills.map(item =>
      `<span class="meta-pill${item.tone ? ` ${item.tone}` : ''}">${item.key ? `<strong>${escapeHtml(item.key)}</strong>` : ''}<span>${escapeHtml(item.value)}</span></span>`,
    ).join('')}</div>`
    : ''

  const offlineHtml = offlineWarnings.map(block =>
    `<div class="offline-banner" role="alert">${block.lines.map(line => `<p>${renderInline(line)}</p>`).join('')}</div>`,
  ).join('')

  const introHtml = remainingIntro.length > 0
    ? `<section class="report-section">${remainingIntro.map(renderBlock).join('')}</section>`
    : ''

  const sectionsHtml = sections.map((section, idx) => {
    const num = section.number ?? idx + 1
    const h = section.heading
    let innerHtml: string
    if (/四维评分|评分卡|评分总览/.test(h)) innerHtml = renderSection2(section.blocks)
    else if (/各维度|各专家|专家核心观点/.test(h)) innerHtml = renderSection4(section.blocks)
    else if (/Bull\s*vs\s*Bear|多空|投资论点/i.test(h)) innerHtml = renderSection5(section.blocks)
    else if (/Checklist|检查清单/i.test(h)) innerHtml = renderSection6(section.blocks)
    else if (/投资建议|操作建议|催化剂/.test(h)) innerHtml = renderSection7(section.blocks)
    else if (/总结|局限|核验记录/.test(h)) innerHtml = renderSection8(section.blocks)
    else if (/一句话结论|核心投资结论/.test(h)) innerHtml = renderSection1(section.blocks)
    else if (num === 1) innerHtml = renderSection1(section.blocks)
    else if (num === 2) innerHtml = renderSection2(section.blocks)
    else if (num === 4) innerHtml = renderSection4(section.blocks)
    else if (num === 5) innerHtml = renderSection5(section.blocks)
    else if (num === 6) innerHtml = renderSection6(section.blocks)
    else if (num === 7) innerHtml = renderSection7(section.blocks)
    else if (num === 8) innerHtml = renderSection8(section.blocks)
    else innerHtml = section.blocks.filter(b => b.kind !== 'hr').map(renderBlock).join('')

    const badge = section.number !== null ? `<span class="sec-num">${String(section.number).padStart(2, '0')}</span>` : ''
    return `<section class="report-section"><header class="sec-head">${badge}<h2 class="sec-title">${renderInline(section.heading)}</h2></header>${innerHtml}</section>`
  }).join('')

  const footerMeta = [
    'TP Cowork 资产投研团队 · Markdown 单一真源确定性静态渲染',
    options.currentDate ? `生成基准日：${options.currentDate}` : '',
    options.auditStatus ? `审阅状态：${options.auditStatus}` : '',
  ].filter(Boolean).join(' · ')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<article class="sheet">
  <header class="masthead">
    <p class="eyebrow">TP COWORK · 资产投研团队 · 四大师并行投研报告</p>
    <h1 class="report-title">${escapeHtml(title)}</h1>
    ${metaHtml}
  </header>
  ${offlineHtml}
  <main class="content">
    ${introHtml}
    ${sectionsHtml}
  </main>
  <footer class="report-footer">
    <span>${escapeHtml(footerMeta)}</span>
    <span>仅供研究与学习参考，不构成投资收益承诺</span>
  </footer>
</article>
</body>
</html>
`
}
