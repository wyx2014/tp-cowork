/**
 * Host-only enterprise default IMAP/POP3 and SMTP server parameters.
 * Baked at build time into `lib/email-defaults.local.json` from ignored `email-defaults.local.json`
 * or `TPCOWORK_EMAIL_*` environment variables. Never stores personal accounts or passwords.
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type {
  EmailIncomingProtocol,
  EmailIncomingServerEndpoint,
  EmailSecurity,
  EmailServerEndpoint,
} from '../../contracts/email.ts'

export interface EmailDeploymentDefaults {
  incoming?: EmailIncomingServerEndpoint
  /** Optional shorthand for explicit IMAP override; normalized into `incoming`. */
  imap?: EmailServerEndpoint
  /** Legacy shorthand for explicit POP3 override; normalized into `incoming`. */
  pop3?: EmailServerEndpoint
  smtp?: EmailServerEndpoint
  allowSelfSigned?: boolean
  emailDomainHint?: string
}

/** Built-in corporate IMAP/SMTP mail server defaults (plain intranet IMAP:143 / SMTP:25, no self-signed TLS). */
export const BUILTIN_EMAIL_INCOMING_DEFAULT: Readonly<EmailIncomingServerEndpoint> = Object.freeze({
  protocol: 'imap',
  host: 'imap.intra.cntaiping.com',
  port: 143,
  security: 'none',
})

export const BUILTIN_EMAIL_IMAP_DEFAULT: Readonly<EmailServerEndpoint> = Object.freeze({
  host: 'imap.intra.cntaiping.com',
  port: 143,
  security: 'none',
})

export const BUILTIN_EMAIL_POP3_DEFAULT: Readonly<EmailServerEndpoint> = Object.freeze({
  host: 'pop3.intra.cntaiping.com',
  port: 110,
  security: 'none',
})

export const BUILTIN_EMAIL_SMTP_DEFAULT: Readonly<EmailServerEndpoint> = Object.freeze({
  host: 'smtp.intra.cntaiping.com',
  port: 25,
  security: 'none',
})

export const BUILTIN_EMAIL_ALLOW_SELF_SIGNED = false

const deploymentFile = 'email-defaults.local.json'
const protocolSchema = z.enum(['imap', 'pop3'])
const securitySchema = z.enum(['ssl', 'starttls', 'none'])
const hostPattern = /^[a-zA-Z0-9._:\-[\]]+$/u
const domainPattern = /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/u

const endpointSchema = z.object({
  host: z.string().trim().min(1).max(255).regex(hostPattern),
  port: z.number().int().min(1).max(65535),
  security: securitySchema,
}).strict()

const incomingEndpointSchema = endpointSchema.extend({
  protocol: protocolSchema,
}).strict()

const deploymentFileSchema = z.object({
  incoming: incomingEndpointSchema.optional(),
  imap: endpointSchema.optional(),
  pop3: endpointSchema.optional(),
  smtp: endpointSchema.optional(),
  allowSelfSigned: z.boolean().optional(),
  emailDomainHint: z.string().trim().max(255).optional(),
}).strict()

const invalid = () => new Error('企业邮箱默认服务器部署配置无效，请检查 IMAP/POP3/SMTP 主机、端口与加密方式。')

export function defaultPortFor(protocol: 'imap' | 'pop3' | 'smtp', security: EmailSecurity): number {
  if (protocol === 'imap') return security === 'ssl' ? 993 : 143
  if (protocol === 'pop3') return security === 'ssl' ? 995 : 110
  if (security === 'ssl') return 465
  if (security === 'starttls') return 587
  return 25
}

function parseProtocol(raw: string | undefined): EmailIncomingProtocol | undefined {
  if (!raw?.trim()) return undefined
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'imap' || normalized === 'pop3') return normalized
  throw invalid()
}

function parseSecurity(raw: string | undefined, fallback: EmailSecurity): EmailSecurity {
  if (!raw?.trim()) return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'ssl' || normalized === 'tls' || normalized === 'ssl/tls') return 'ssl'
  if (normalized === 'starttls') return 'starttls'
  if (normalized === 'none' || normalized === 'plain') return 'none'
  throw invalid()
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback
  const value = Number(raw.trim())
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw invalid()
  return value
}

function parseBool(raw: string | undefined, fallback: boolean | undefined): boolean | undefined {
  if (!raw?.trim()) return fallback
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  throw invalid()
}

function resolveEndpoint(
  protocol: 'imap' | 'pop3' | 'smtp',
  fallback: Readonly<EmailServerEndpoint>,
  base: EmailServerEndpoint | undefined,
  envHost: string | undefined,
  envPort: string | undefined,
  envSecurity: string | undefined,
): EmailServerEndpoint {
  const baseline = base ?? fallback
  const host = envHost?.trim() || baseline.host
  if (!host || host.length > 255 || !hostPattern.test(host)) throw invalid()
  const security = parseSecurity(envSecurity, baseline.security)
  const portFallback = envSecurity?.trim() && security !== baseline.security
    ? defaultPortFor(protocol, security)
    : baseline.port
  const port = parsePort(envPort, portFallback)
  return { host, port, security }
}

/** Merge built-in corporate defaults with optional static JSON defaults and `TPCOWORK_EMAIL_*` overrides. */
export function resolveEmailDeployment(input: unknown = {}, env: NodeJS.ProcessEnv = process.env): EmailDeploymentDefaults {
  const parsed = deploymentFileSchema.safeParse(input)
  if (!parsed.success) throw invalid()
  const base = parsed.data
  const envProtocol = parseProtocol(env.TPCOWORK_EMAIL_PROTOCOL)
  const hasImapEnv = Boolean(
    env.TPCOWORK_EMAIL_IMAP_HOST?.trim()
    || env.TPCOWORK_EMAIL_IMAP_PORT?.trim()
    || env.TPCOWORK_EMAIL_IMAP_SECURITY?.trim(),
  )
  const hasPop3Env = Boolean(
    env.TPCOWORK_EMAIL_POP3_HOST?.trim()
    || env.TPCOWORK_EMAIL_POP3_PORT?.trim()
    || env.TPCOWORK_EMAIL_POP3_SECURITY?.trim(),
  )
  const protocol: EmailIncomingProtocol = envProtocol
    ?? (hasImapEnv ? 'imap'
      : hasPop3Env ? 'pop3'
        : base.incoming?.protocol
          ?? (base.imap ? 'imap' : (base.pop3 ? 'pop3' : BUILTIN_EMAIL_INCOMING_DEFAULT.protocol)))

  const incomingBase: EmailServerEndpoint | undefined = protocol === 'imap'
    ? (base.incoming?.protocol === 'imap'
        ? { host: base.incoming.host, port: base.incoming.port, security: base.incoming.security }
        : base.imap)
    : (base.incoming?.protocol === 'pop3'
        ? { host: base.incoming.host, port: base.incoming.port, security: base.incoming.security }
        : base.pop3)

  const incomingEndpoint = protocol === 'imap'
    ? resolveEndpoint(
        'imap',
        BUILTIN_EMAIL_IMAP_DEFAULT,
        incomingBase,
        env.TPCOWORK_EMAIL_IMAP_HOST,
        env.TPCOWORK_EMAIL_IMAP_PORT,
        env.TPCOWORK_EMAIL_IMAP_SECURITY,
      )
    : resolveEndpoint(
        'pop3',
        BUILTIN_EMAIL_POP3_DEFAULT,
        incomingBase,
        env.TPCOWORK_EMAIL_POP3_HOST,
        env.TPCOWORK_EMAIL_POP3_PORT,
        env.TPCOWORK_EMAIL_POP3_SECURITY,
      )
  const incoming: EmailIncomingServerEndpoint = { protocol, ...incomingEndpoint }
  const smtp = resolveEndpoint(
    'smtp',
    BUILTIN_EMAIL_SMTP_DEFAULT,
    base.smtp,
    env.TPCOWORK_EMAIL_SMTP_HOST,
    env.TPCOWORK_EMAIL_SMTP_PORT,
    env.TPCOWORK_EMAIL_SMTP_SECURITY,
  )
  // Validate env syntax if provided for backward compatibility, while converging allowSelfSigned to false.
  parseBool(env.TPCOWORK_EMAIL_ALLOW_SELF_SIGNED, base.allowSelfSigned)
  const rawDomain = env.TPCOWORK_EMAIL_DOMAIN_HINT?.trim() || env.TPCOWORK_EMAIL_DOMAIN?.trim() || base.emailDomainHint?.trim() || ''
  const emailDomainHint = rawDomain ? rawDomain.replace(/^@+/u, '') : undefined
  if (emailDomainHint && !domainPattern.test(emailDomainHint)) throw invalid()
  return {
    incoming,
    smtp,
    allowSelfSigned: BUILTIN_EMAIL_ALLOW_SELF_SIGNED,
    ...(emailDomainHint ? { emailDomainHint } : {}),
  }
}

/** Read build-time source `email-defaults.local.json` (when present) merged with env overrides. */
export async function loadEmailDeployment(
  directory = new URL('./', import.meta.url),
  env: NodeJS.ProcessEnv = process.env,
): Promise<EmailDeploymentDefaults> {
  let content: string
  try {
    content = await readFile(fileURLToPath(new URL(deploymentFile, directory)), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('无法读取企业邮箱默认服务器配置。')
    }
    return resolveEmailDeployment({}, env)
  }
  let input: unknown
  try {
    input = JSON.parse(content)
  } catch {
    throw invalid()
  }
  return resolveEmailDeployment(input, env)
}

let cachedBundled: EmailDeploymentDefaults | undefined

/** Read compiled `lib/email-defaults.local.json` next to the Host bundle merged with runtime env. */
export function readBundledEmailDeployment(
  directory?: URL,
  env: NodeJS.ProcessEnv = process.env,
): EmailDeploymentDefaults {
  let bundled: EmailDeploymentDefaults = resolveEmailDeployment({}, {})
  if (directory === undefined && cachedBundled !== undefined) {
    bundled = cachedBundled
  } else {
    try {
      const content = readFileSync(fileURLToPath(new URL(deploymentFile, directory ?? new URL('./', import.meta.url))), 'utf8')
      bundled = resolveEmailDeployment(JSON.parse(content), {})
    } catch {
      /* Absent or unreadable bundled overrides fall back to built-in corporate defaults. */
    }
    if (directory === undefined) cachedBundled = bundled
  }
  try {
    return resolveEmailDeployment(bundled, env)
  } catch {
    return bundled
  }
}
