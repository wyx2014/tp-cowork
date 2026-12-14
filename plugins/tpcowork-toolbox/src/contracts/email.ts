/** Shared Host/Client contracts for built-in POP3/SMTP email configuration and send confirmation. */

export type EmailSecurity = 'ssl' | 'starttls' | 'none'

export type EmailEncryptionBackend = 'safeStorage' | 'aes-256-gcm' | 'none'

export interface EmailServerEndpoint {
  host: string
  port: number
  security: EmailSecurity
}

/** Public settings snapshot returned to the UI; never includes plaintext password or secret material. */
export interface EmailConfigSnapshot {
  configured: boolean
  passwordConfigured: boolean
  encryptionBackend: EmailEncryptionBackend
  email: string
  username: string
  pop3: EmailServerEndpoint
  smtp: EmailServerEndpoint
  allowSelfSigned: boolean
  emailDomainHint?: string
  hasDefaults: boolean
  accountClearedNotice?: boolean
}

export interface SaveEmailConfigRequest {
  email: string
  username?: string
  /** Leave empty/undefined when editing to keep the already encrypted password. */
  password?: string
  pop3: EmailServerEndpoint
  smtp: EmailServerEndpoint
  allowSelfSigned: boolean
}

export interface TestEmailConnectionRequest {
  email: string
  username?: string
  /** Leave empty/undefined to reuse the currently saved encrypted password. */
  password?: string
  pop3: EmailServerEndpoint
  smtp: EmailServerEndpoint
  allowSelfSigned: boolean
}

export interface EmailProtocolTestResult {
  ok: boolean
  message: string
  messageCount?: number
}

export interface EmailConnectionTestResult {
  ok: boolean
  pop3: EmailProtocolTestResult
  smtp: EmailProtocolTestResult
}

export interface EmailAttachmentPreview {
  filename: string
  path: string
  size: number
  contentType: string
}

/** Immutable preview presented by the Client hard-confirmation modal before SMTP dispatch. */
export interface EmailSendConfirmationRequest {
  id: string
  sessionId?: string
  createdAt: number
  expiresAt: number
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  bodyPreview: string
  bodyLength: number
  bodyTruncated: boolean
  isReply: boolean
  inReplyToSubject?: string
  attachments: EmailAttachmentPreview[]
  totalAttachmentBytes: number
}

export interface EmailSendConfirmationFrame {
  type: 'snapshot'
  requests: EmailSendConfirmationRequest[]
}

export interface ResolveEmailSendConfirmationRequest {
  id: string
  approved: boolean
}

export interface EmailApi {
  getConfig(): Promise<EmailConfigSnapshot>
  saveConfig(request: SaveEmailConfigRequest): Promise<EmailConfigSnapshot>
  clearConfig(): Promise<EmailConfigSnapshot>
  testConnection(request: TestEmailConnectionRequest, signal?: AbortSignal): Promise<EmailConnectionTestResult>
  resolveSendConfirmation(request: ResolveEmailSendConfirmationRequest): Promise<{ resolved: boolean }>
}
