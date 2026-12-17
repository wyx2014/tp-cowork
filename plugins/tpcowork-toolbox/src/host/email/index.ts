/**
 * Host service for built-in POP3/SMTP email configuration, connection testing,
 * hard-confirmed SMTP sending, and native DSH tool registration.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-credentials'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { emitDiagnosticLog } from '../../../../tpcowork-diagnostics/src/logger.ts'
import type {} from '../../host.ts'
import type {
  EmailApi,
  EmailConfigSnapshot,
  EmailConnectionTestResult,
  EmailIncomingProtocolTestResult,
  EmailProtocolTestResult,
  EmailSendConfirmationFrame,
  ResolveEmailSendConfirmationRequest,
  SaveEmailConfigRequest,
  TestEmailConnectionRequest,
} from '../../contracts/email.ts'
import { EmailSendConfirmQueue } from './confirm-queue.ts'
import {
  EmailConfigError,
  EmailConfigStore,
  readSignedInHubUserId,
  type EmailConfigStoreOptions,
} from './config.ts'
import { ImapError, testImapConnection } from './imap.ts'
import { Pop3Error, scrubEmailSecret, testPop3Connection } from './pop3.ts'
import { hostContribution } from './remote.ts'
import { SmtpError, testSmtpConnection } from './smtp.ts'
import { applyEmailTools } from './tools.ts'

export const name = 'toolbox-email'
export const inject = ['credentials', 'profileContext', 'typert']

const CONNECTION_TEST_TIMEOUT_MS = 20_000

export class ToolboxEmailService extends TypertRemoteService implements EmailApi {
  readonly configStore: EmailConfigStore
  readonly confirmQueue: EmailSendConfirmQueue
  private revision = 1

  constructor(
    ctx: Context,
    options?: Partial<EmailConfigStoreOptions> & { confirmQueue?: EmailSendConfirmQueue },
  ) {
    super(ctx, 'toolboxEmail')
    const profileDir = options?.profileDir ?? ctx.profileContext.dir
    const homeDir = options?.homeDir ?? ctx.profileContext.home
    this.configStore = new EmailConfigStore(ctx, {
      profileDir,
      homeDir,
      ...(options?.vault ? { vault: options.vault } : {}),
      ...(options?.defaults ? { defaults: options.defaults } : {}),
      ...(options?.readOwnerUserId ? { readOwnerUserId: options.readOwnerUserId } : {}),
    })
    this.confirmQueue = options?.confirmQueue ?? new EmailSendConfirmQueue()

    ctx.on('toolbox/changed', change => {
      if (change.domain === 'tpcoworkhub') {
        void this.handleHubAccountChanged()
      }
    })
    ctx.on('agent/disposed', ({ agent }) => {
      this.confirmQueue.clearSession(String(agent.id))
    })
    ctx.effect(() => () => {
      this.confirmQueue.dispose()
    })
    void this.configStore.reconcileAccountOwnership().catch(() => undefined)
  }

  private emitSkillsChanged(): void {
    this.ctx.emit('toolbox/changed', { domain: 'skills', revision: ++this.revision })
  }

  private async handleHubAccountChanged(): Promise<void> {
    try {
      const userId = await readSignedInHubUserId(this.ctx)
      if (!userId) {
        this.confirmQueue.clearAll('aborted')
        return
      }
      const cleared = await this.configStore.reconcileAccountOwnership()
      if (cleared) {
        this.confirmQueue.clearAll('aborted')
        this.emitSkillsChanged()
        emitDiagnosticLog(this.ctx, {
          level: 'info',
          module: 'tpcowork-toolbox.email',
          event: 'email.account_switched_cleared',
          msg: 'Cleared previous employee local email configuration after account switch',
        })
      }
    } catch {
      /* never disrupt account change notifications */
    }
  }

  async getConfig(): Promise<EmailConfigSnapshot> {
    return this.configStore.getSnapshot()
  }

  async saveConfig(request: SaveEmailConfigRequest): Promise<EmailConfigSnapshot> {
    const snapshot = await this.configStore.save(request)
    this.emitSkillsChanged()
    emitDiagnosticLog(this.ctx, {
      level: 'info',
      module: 'tpcowork-toolbox.email',
      event: 'email.config.saved',
      msg: 'Saved local IMAP/POP3 and SMTP email configuration',
      data: {
        incomingProtocol: snapshot.incoming.protocol,
        incomingPort: snapshot.incoming.port,
        incomingSecurity: snapshot.incoming.security,
        smtpPort: snapshot.smtp.port,
        smtpSecurity: snapshot.smtp.security,
        allowSelfSigned: snapshot.allowSelfSigned,
        encryptionBackend: snapshot.encryptionBackend,
      },
    })
    return snapshot
  }

  async clearConfig(): Promise<EmailConfigSnapshot> {
    this.confirmQueue.clearAll('user_cancelled')
    const snapshot = await this.configStore.clear()
    this.emitSkillsChanged()
    emitDiagnosticLog(this.ctx, {
      level: 'info',
      module: 'tpcowork-toolbox.email',
      event: 'email.config.cleared',
      msg: 'Cleared local POP3/SMTP email configuration',
    })
    return snapshot
  }

  async testConnection(
    request: TestEmailConnectionRequest,
    signal?: AbortSignal,
  ): Promise<EmailConnectionTestResult> {
    const startedAt = Date.now()
    let candidate
    try {
      candidate = await this.configStore.resolveForTest(request)
    } catch (error) {
      const message = error instanceof EmailConfigError
        ? error.message
        : '邮箱配置参数无效，请检查后重试。'
      return {
        ok: false,
        incoming: { protocol: this.configStore.getIncomingProtocol(), ok: false, message },
        smtp: { ok: false, message },
      }
    }

    const combinedSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS)])
      : AbortSignal.timeout(CONNECTION_TEST_TIMEOUT_MS)

    const incomingEndpoint = {
      host: candidate.incoming.host,
      port: candidate.incoming.port,
      security: candidate.incoming.security,
    }
    const incomingTestPromise = candidate.incoming.protocol === 'imap'
      ? testImapConnection(
          {
            endpoint: incomingEndpoint,
            username: candidate.username,
            password: candidate.password,
            allowSelfSigned: candidate.allowSelfSigned,
          },
          combinedSignal,
        )
      : testPop3Connection(
          {
            endpoint: incomingEndpoint,
            username: candidate.username,
            password: candidate.password,
            allowSelfSigned: candidate.allowSelfSigned,
          },
          combinedSignal,
        )

    const [incoming, smtp] = await Promise.all([
      incomingTestPromise.then<EmailIncomingProtocolTestResult, EmailIncomingProtocolTestResult>(
        info => ({
          protocol: candidate.incoming.protocol,
          ok: true,
          message: `连接成功（收件箱共 ${info.messageCount} 封邮件）`,
          messageCount: info.messageCount,
        }),
        error => ({
          protocol: candidate.incoming.protocol,
          ok: false,
          message: scrubEmailSecret(
            error instanceof ImapError || error instanceof Pop3Error
              ? error.message
              : (error instanceof Error ? error.message : String(error)),
            candidate.password,
          ),
        }),
      ),
      testSmtpConnection(
        {
          endpoint: candidate.smtp,
          username: candidate.username,
          password: candidate.password,
          allowSelfSigned: candidate.allowSelfSigned,
        },
        combinedSignal,
      ).then<EmailProtocolTestResult, EmailProtocolTestResult>(
        () => ({ ok: true, message: '连接与认证成功' }),
        error => ({
          ok: false,
          message: scrubEmailSecret(
            error instanceof SmtpError ? error.message : (error instanceof Error ? error.message : String(error)),
            candidate.password,
          ),
        }),
      ),
    ])

    const ok = incoming.ok && smtp.ok
    emitDiagnosticLog(this.ctx, {
      level: ok ? 'info' : 'warn',
      module: 'tpcowork-toolbox.email',
      event: 'email.connection_test',
      msg: ok ? 'Email incoming/SMTP connection test succeeded' : 'Email incoming/SMTP connection test failed',
      durationMs: Date.now() - startedAt,
      data: {
        ok,
        incomingProtocol: candidate.incoming.protocol,
        incomingOk: incoming.ok,
        smtpOk: smtp.ok,
        incomingSecurity: candidate.incoming.security,
        smtpSecurity: candidate.smtp.security,
      },
    }, [candidate.password])

    return { ok, incoming, smtp }
  }

  async resolveSendConfirmation(
    request: ResolveEmailSendConfirmationRequest,
  ): Promise<{ resolved: boolean }> {
    return { resolved: this.confirmQueue.resolve(request.id, request.approved) }
  }

  watchSendConfirmations(signal: AbortSignal): AsyncIterable<EmailSendConfirmationFrame> {
    return this.confirmQueue.watch(signal)
  }

  missingReasons(): Promise<string[]> {
    return this.configStore.missingReasons()
  }

  registerTools(ctx: Context): void {
    applyEmailTools(ctx, this.configStore, this.confirmQueue)
  }
}

export function apply(ctx: Context): void {
  ctx.typert.register(hostContribution)
  const service = new ToolboxEmailService(ctx)
  ctx.inject(['tools'], toolsCtx => {
    service.registerTools(toolsCtx)
  })
}
