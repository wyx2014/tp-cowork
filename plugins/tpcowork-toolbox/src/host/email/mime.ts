/**
 * RFC 5322 / MIME parsing wrapper built on zero-dependency `postal-mime` + Node 24 full-ICU
 * `TextDecoder` (GBK / GB18030 / UTF-8 / Big5), HTML-to-readable-text conversion, and safe
 * attachment filename normalization.
 */
import PostalMime, { type Address, type Attachment, type Email } from 'postal-mime'

export const MAX_READ_TEXT_CHARS = 64_000

export interface ParsedEmailAddress {
  name?: string
  address: string
}

export interface ParsedEmailAttachmentMeta {
  index: number
  filename: string
  contentType: string
  size: number
  inline: boolean
}

export interface ParsedEmailHeaderSummary {
  from: string
  to: string[]
  cc: string[]
  subject: string
  date?: string
  timestampMs?: number
  messageId?: string
  inReplyTo?: string
  references: string[]
  hasAttachments: boolean
}

export interface ParsedEmailDetail extends ParsedEmailHeaderSummary {
  textBody: string
  bodyTruncated: boolean
  attachments: ParsedEmailAttachmentMeta[]
  rawAttachments: Array<ParsedEmailAttachmentMeta & { content: Buffer }>
}

const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu

/** Decode basic HTML entities (named, decimal, hex) without external dependencies. */
function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: '\'',
    copy: '©',
    reg: '®',
    mdash: '—',
    ndash: '–',
    hellip: '…',
    middot: '·',
  }
  return input.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/giu, (match, hex, dec, name) => {
    if (hex) {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    if (dec) {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    if (name) {
      return named[name.toLowerCase()] ?? match
    }
    return match
  })
}

/** Convert HTML email body into clean, readable plain text while stripping scripts/styles. */
export function htmlToReadableText(html: string): string {
  if (!html) return ''
  let text = html
    .replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<(script|style|noscript|head)\b[^>]*>[\s\S]*?<\/\1>/giu, '')
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu, (_m, href: string, inner: string) => {
      const cleanInner = inner.replace(/<[^>]+>/gu, '').trim()
      const cleanHref = href.trim()
      if (!cleanInner) return cleanHref
      if (/^https?:\/\//iu.test(cleanHref) && cleanInner !== cleanHref) {
        return `${cleanInner} (${cleanHref})`
      }
      return cleanInner
    })
    .replace(/<br\s*\/?>/giu, '\n')
    .replace(/<\/(p|div|section|article|header|footer|h[1-6]|tr|li|blockquote|pre)>/giu, '\n')
    .replace(/<li\b[^>]*>/giu, '- ')
    .replace(/<\/(td|th)>/giu, '\t')
    .replace(/<hr\b[^>]*>/giu, '\n---\n')
    .replace(/<[^>]+>/gu, '')
  text = decodeHtmlEntities(text)
  return text
    .replace(/\r\n/gu, '\n')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
}

/** Sanitize an email attachment filename for safe cross-platform workspace persistence. */
export function sanitizeAttachmentFilename(raw: string | undefined, fallbackIndex: number): string {
  const leaf = (raw ?? '')
    .split(/[\\/]/u)
    .filter(part => part.length > 0 && part !== '.' && part !== '..')
    .pop() ?? ''
  const cleaned = leaf
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .replace(/[:*?"<>|]/gu, '_')
    .trim()
    .replace(/^[. ]+|[. ]+$/gu, '')
  let name = cleaned || `attachment-${fallbackIndex + 1}.bin`
  if (WINDOWS_RESERVED.test(name)) name = `file-${name}`
  if (name.length > 160) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : ''
    name = `${name.slice(0, 160 - ext.length)}${ext}`
  }
  return name
}

function flattenAddresses(list: Address[] | undefined): string[] {
  if (!list || list.length === 0) return []
  const result: string[] = []
  for (const item of list) {
    if ('group' in item && Array.isArray(item.group)) {
      for (const member of item.group) {
        if (member.address) {
          result.push(member.name ? `${member.name} <${member.address}>` : member.address)
        }
      }
      continue
    }
    if (item.address) {
      result.push(item.name ? `${item.name} <${item.address}>` : item.address)
    } else if (item.name) {
      result.push(item.name)
    }
  }
  return result
}

function formatSingleAddress(addr: Address | undefined): string {
  if (!addr) return ''
  return flattenAddresses([addr])[0] ?? ''
}

function parseReferencesHeader(value: string | undefined): string[] {
  if (!value) return []
  const matches = value.match(/<[^<>\s]+>/gu)
  if (matches && matches.length > 0) return matches
  return value.split(/\s+/u).map(s => s.trim()).filter(Boolean)
}

function headerValue(email: Email, key: string): string | undefined {
  const lower = key.toLowerCase()
  return email.headers.find(header => header.key.toLowerCase() === lower)?.value
}

function toBuffer(content: Attachment['content']): Buffer {
  if (typeof content === 'string') return Buffer.from(content, 'utf8')
  if (content instanceof Uint8Array) return Buffer.from(content.buffer, content.byteOffset, content.byteLength)
  return Buffer.from(content)
}

/**
 * Fallback decoder for legacy intranet Chinese emails that omit a `charset` parameter
 * and emit raw 8-bit GBK/GB18030 bytes in the body.
 */
function fallbackDecodeRawBodyIfGarbled(raw: Buffer, text: string): string {
  const sep = raw.indexOf('\r\n\r\n')
  if (sep < 0) return text
  const headerText = raw.subarray(0, sep).toString('latin1')
  if (/content-type\s*:[^;\r\n]*multipart\//iu.test(headerText) || /charset\s*=/iu.test(headerText)) {
    return text
  }
  if (/content-transfer-encoding\s*:\s*(?:base64|quoted-printable)/iu.test(headerText)) {
    return text
  }
  const bodyBytes = raw.subarray(sep + 4)
  let hasHighBytes = false
  for (const byte of bodyBytes) {
    if (byte >= 0x80) { hasHighBytes = true; break }
  }
  if (!hasHighBytes) return text
  // If raw bytes are already valid UTF-8, keep UTF-8; otherwise decode legacy unlabeled GBK/GB18030.
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes).trim()
  } catch {
    try {
      const decoded = new TextDecoder('gb18030', { fatal: false }).decode(bodyBytes).trim()
      if (decoded.length > 0 && !decoded.includes('\uFFFD')) {
        return decoded
      }
    } catch {
      /* keep original text */
    }
  }
  return text
}

/** Parse RFC 5322 headers (from `TOP n 0`) into a lightweight summary. */
export async function parseEmailHeaders(rawHeaders: Buffer): Promise<ParsedEmailHeaderSummary> {
  const email = await PostalMime.parse(rawHeaders)
  const dateStr = email.date?.trim() || undefined
  const parsedMs = dateStr ? Date.parse(dateStr) : Number.NaN
  const contentType = (headerValue(email, 'content-type') ?? '').toLowerCase()
  const contentDisposition = (headerValue(email, 'content-disposition') ?? '').toLowerCase()
  const hasAttachments = contentType.includes('multipart/mixed')
    || contentDisposition.includes('attachment')
  return {
    from: formatSingleAddress(email.from),
    to: flattenAddresses(email.to),
    cc: flattenAddresses(email.cc),
    subject: (email.subject ?? '').trim(),
    ...(dateStr ? { date: dateStr } : {}),
    ...(Number.isFinite(parsedMs) ? { timestampMs: parsedMs } : {}),
    ...(email.messageId ? { messageId: email.messageId } : {}),
    ...(email.inReplyTo ? { inReplyTo: email.inReplyTo } : {}),
    references: parseReferencesHeader(email.references),
    hasAttachments,
  }
}

/** Parse a full raw RFC 5322 message (`RETR n`) into readable text and structured attachments. */
export async function parseEmailMessage(rawMessage: Buffer, maxTextChars = MAX_READ_TEXT_CHARS): Promise<ParsedEmailDetail> {
  const email = await PostalMime.parse(rawMessage)
  const dateStr = email.date?.trim() || undefined
  const parsedMs = dateStr ? Date.parse(dateStr) : Number.NaN

  let bodyText = (email.text ?? '').trim()
  if (!bodyText && email.html) {
    bodyText = htmlToReadableText(email.html)
  } else {
    bodyText = fallbackDecodeRawBodyIfGarbled(rawMessage, bodyText)
  }

  let bodyTruncated = false
  if (bodyText.length > maxTextChars) {
    bodyText = bodyText.slice(0, maxTextChars)
    bodyTruncated = true
  }

  const rawAttachments = (email.attachments ?? []).map((att, index) => {
    const content = toBuffer(att.content)
    return {
      index,
      filename: sanitizeAttachmentFilename(att.filename ?? undefined, index),
      contentType: att.mimeType || 'application/octet-stream',
      size: content.byteLength,
      inline: att.disposition === 'inline',
      content,
    }
  })

  const attachments: ParsedEmailAttachmentMeta[] = rawAttachments.map(({ content: _content, ...meta }) => meta)

  return {
    from: formatSingleAddress(email.from),
    to: flattenAddresses(email.to),
    cc: flattenAddresses(email.cc),
    subject: (email.subject ?? '').trim(),
    ...(dateStr ? { date: dateStr } : {}),
    ...(Number.isFinite(parsedMs) ? { timestampMs: parsedMs } : {}),
    ...(email.messageId ? { messageId: email.messageId } : {}),
    ...(email.inReplyTo ? { inReplyTo: email.inReplyTo } : {}),
    references: parseReferencesHeader(email.references),
    hasAttachments: attachments.some(item => !item.inline) || attachments.length > 0,
    textBody: bodyText,
    bodyTruncated,
    attachments,
    rawAttachments,
  }
}

/** Extract bare email address from a formatted header value like `Zhang San <zs@company.com>`. */
export function extractBareEmailAddress(formatted: string): string | undefined {
  const angle = /<([^<>\s@]+@[^<>\s@]+)>/u.exec(formatted)
  if (angle?.[1]) return angle[1].trim()
  const bare = /([^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]+)/u.exec(formatted)
  return bare?.[1]?.trim()
}
