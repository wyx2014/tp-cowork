/**
 * Host-only enterprise default POP3/SMTP server parameters.
 * Baked at build time into `lib/email-defaults.local.json` from ignored `email-defaults.local.json`
 * or `TPCOWORK_EMAIL_*` environment variables. Never stores personal accounts or passwords.
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { EmailSecurity, EmailServerEndpoint } from '../../contracts/email.ts'

export interface EmailDeploymentDefaults {
  pop3?: EmailServerEndpoint
  smtp?: EmailServerEndpoint
  allowSelfSigned?: boolean
  emailDomainHint?: string
}

const deploymentFile = 'email-defaults.local.json'
const securitySchema = z.enum(['ssl', 'starttls', 'none'])
const hostPattern = /^[a-zA-Z0-9._:\-[\]]+$/u
const domainPattern = /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/u

const endpointSchema = z.object({
  host: z.string().trim().min(1).max(255).regex(hostPattern),
  port: z.number().int().min(1).max(65535),
  security: securitySchema,
}).strict()

const deploymentFileSchema = z.object({
  pop3: endpointSchema.optional(),
  smtp: endpointSchema.optional(),
  allowSelfSigned: z.boolean().optional(),
  emailDomainHint: z.string().trim().max(255).optional(),
}).strict()

const invalid = () => new Error('企业邮箱默认服务器部署配置无效，请检查 POP3/SMTP 主机、端口与加密方式。')

export function defaultPortFor(protocol: 'pop3' | 'smtp', security: EmailSecurity): number {
  if (protocol === 'pop3') return security === 'ssl' ? 995 : 110
  if (security === 'ssl') return 465
  if (security === 'starttls') return 587
  return 25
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
  protocol: 'pop3' | 'smtp',
  base: EmailServerEndpoint | undefined,
  envHost: string | undefined,
  envPort: string | undefined,
  envSecurity: string | undefined,
): EmailServerEndpoint | undefined {
  const host = envHost?.trim() || base?.host || ''
  if (!host) return undefined
  if (host.length > 255 || !hostPattern.test(host)) throw invalid()
  const security = parseSecurity(envSecurity, base?.security ?? 'ssl')
  const port = parsePort(envPort, base?.port ?? defaultPortFor(protocol, security))
  return { host, port, security }
}

/** Merge optional static JSON defaults with `TPCOWORK_EMAIL_*` environment overrides. */
export function resolveEmailDeployment(input: unknown = {}, env: NodeJS.ProcessEnv = process.env): EmailDeploymentDefaults {
  const parsed = deploymentFileSchema.safeParse(input)
  if (!parsed.success) throw invalid()
  const base = parsed.data
  const pop3 = resolveEndpoint(
    'pop3',
    base.pop3,
    env.TPCOWORK_EMAIL_POP3_HOST,
    env.TPCOWORK_EMAIL_POP3_PORT,
    env.TPCOWORK_EMAIL_POP3_SECURITY,
  )
  const smtp = resolveEndpoint(
    'smtp',
    base.smtp,
    env.TPCOWORK_EMAIL_SMTP_HOST,
    env.TPCOWORK_EMAIL_SMTP_PORT,
    env.TPCOWORK_EMAIL_SMTP_SECURITY,
  )
  const allowSelfSigned = parseBool(env.TPCOWORK_EMAIL_ALLOW_SELF_SIGNED, base.allowSelfSigned)
  const rawDomain = env.TPCOWORK_EMAIL_DOMAIN_HINT?.trim() || env.TPCOWORK_EMAIL_DOMAIN?.trim() || base.emailDomainHint?.trim() || ''
  const emailDomainHint = rawDomain ? rawDomain.replace(/^@+/u, '') : undefined
  if (emailDomainHint && !domainPattern.test(emailDomainHint)) throw invalid()
  return {
    ...(pop3 ? { pop3 } : {}),
    ...(smtp ? { smtp } : {}),
    ...(allowSelfSigned !== undefined ? { allowSelfSigned } : {}),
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
  let bundled: EmailDeploymentDefaults = {}
  if (directory === undefined && cachedBundled !== undefined) {
    bundled = cachedBundled
  } else {
    try {
      const content = readFileSync(fileURLToPath(new URL(deploymentFile, directory ?? new URL('./', import.meta.url))), 'utf8')
      bundled = resolveEmailDeployment(JSON.parse(content), {})
    } catch {
      /* Absent or unreadable bundled defaults simply fall back to runtime env or empty form. */
    }
    if (directory === undefined) cachedBundled = bundled
  }
  try {
    return resolveEmailDeployment(bundled, env)
  } catch {
    return bundled
  }
}
