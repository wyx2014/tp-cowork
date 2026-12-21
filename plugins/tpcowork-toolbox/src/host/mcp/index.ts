/** MCP configuration is a DSH profile setting; tools, resources and prompts belong to a task's Agent scope. */
import { createHash } from 'node:crypto'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent/types'
import type { McpConnectionStatus } from '@deepseek-ai/dsh-mcp-client'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '../../host.ts'
import type { Catalog, McpApi, McpDefinition, McpItem, McpEditorEntry, TaskContext } from '../../contracts/index.ts'
import { GATEWAY_CONFIG_REVISION_BASE, matchesMcpPin } from '../../task-context.ts'
import { classifyMcpFailure, connect, DEFAULT_PROBE_FAILURE, McpConnectError, type HubTokenResolver, type McpFailureReason } from './connection.ts'
import { DEFAULT_HUB_TOKEN_BINDINGS, normalizeMcpRoles, type GatewayMcpConnection } from './gateway.ts'
import { parseDefinition, editorEntrySchema, importRequestSchema, idSchema } from './schema.ts'
import { hostContribution } from './remote.ts'
import { filterOversizedMcpTools } from './tool-filter.ts'
import {
  registerMcpCatalogAndTool,
  type DynamicMcpHost,
  type McpCatalogEntry,
  type McpCatalogSnapshot,
  type McpMountResult,
} from './catalog-tool.ts'
import { emitDiagnosticLog, sanitizeUrlForLog } from '../../../../tpcowork-diagnostics/src/logger.ts'
export { defaultMcpDefinitions } from './defaults.ts'
export { USE_MCP_TOOL_NAME } from './catalog-tool.ts'

export const name = 'toolbox-mcp'
export const inject = ['typert', 'settings', 'tools', 'credentials']
export interface McpRecord { definition: McpDefinition; revision: number }
type AvailableMcpRecord = McpRecord & { managed?: true }
export interface Config {
  settingsEntry: string
  settingsPath: string[]
  servers: Volatile<McpRecord[]>
  removedBundled: Volatile<string[]>
  configRevision: Volatile<number>
  connectTimeoutMs: number
}
const binding = z.object({ ref: z.string().role('credential-ref'), target: z.union(['header', 'env', 'url-query']), key: z.string() })
const base = { id: z.string(), label: z.string(), origin: z.union(['bundled', 'custom']), enabled: z.boolean(), credentials: z.array(binding), connectTimeout: z.number().min(1).max(300), toolTimeout: z.number().min(1).max(600) }
const definition = z.union([
  z.object({ ...base, transport: z.const('stdio'), command: z.string(), args: z.array(z.string()), cwd: z.string() }),
  z.object({ ...base, transport: z.const('streamable-http'), endpoint: z.string() }),
])
export const Config = z.object({
  settingsEntry: z.string().default('toolbox-mcp'), settingsPath: z.array(z.string()).default([]),
  servers: z.array(z.object({ definition, revision: z.number().step(1).min(1) })).default([]).volatile(),
  removedBundled: z.array(z.string()).default([]).volatile(), configRevision: z.number().step(1).min(1).default(1).volatile(),
  connectTimeoutMs: z.number().min(1).max(120000).default(15000),
})
interface Activity {
  ids: Set<string>
  controller: AbortController
  close(): Promise<void>
  finish(): void
}
export interface FailedMcpServer {
  readonly id: string
  readonly label: string
  readonly reason: string
}
export interface OpenTaskOptions {
  /** Isolate per-server startup and mid-run failures instead of aborting the whole task lease. */
  readonly bestEffort?: boolean
}
export interface TaskMcpLease {
  /** Aborts on disconnect, reconfiguration or owner disposal. The task runner must observe this signal. */
  readonly signal: AbortSignal
  /** Servers that successfully mounted into the task scope. */
  readonly connectedServers?: readonly { readonly id: string; readonly label: string }[]
  /** Servers skipped because they failed to connect under best-effort mode. */
  readonly failedServers?: readonly FailedMcpServer[]
  close(): Promise<void>
}
/**
 * Derive a deterministic safe-integer configRevision in [2^32, 2^32 + 2^40 - 1]
 * for a gateway-managed MCP from its stable catalog identity and endpoint.
 * Volatile login metadata (expiresAt, rotated query/headers, display label, list order)
 * is excluded so restarts and token refreshes do not falsely invalidate sessions.
 */
export function gatewayConfigRevision(id: string, connection: Pick<GatewayMcpConnection, 'name' | 'endpoint'>): number {
  const digest = createHash('sha256')
    .update(JSON.stringify({ managed: true, id, name: connection.name, endpoint: connection.endpoint }))
    .digest('hex')
  return GATEWAY_CONFIG_REVISION_BASE + Number.parseInt(digest.slice(0, 10), 16)
}

/** Host-only admission boundary, deliberately absent from Remote. T6 must await it before driving the Agent. */
export interface McpTaskRuntime {
  openTask(context: TaskContext, agentCtx: Context, signal: AbortSignal, options?: OpenTaskOptions): Promise<TaskMcpLease>
  /** Replaces the complete set of gateway-managed servers; an empty set retracts them all. */
  setGatewayMcps?(connections: readonly GatewayMcpConnection[]): void
  /** Marks whether initial or account-switch gateway MCP discovery is still in flight. */
  setGatewayLoading?(loading: boolean): void
  /** Host-only live Hub token resolver for `hub-token` managed MCP connections. */
  setHubTokenResolver?(resolver: HubTokenResolver | undefined): void
}
declare module '@deepseek-ai/cordis' { interface Context { toolboxMcpRuntime: McpTaskRuntime } }

export class ToolboxMcp extends TypertRemoteService implements McpApi, McpTaskRuntime, DynamicMcpHost {
  private revision = 1
  private tail: Promise<unknown> = Promise.resolve()
  private closed = false
  private readonly active = new Set<Activity>()
  private readonly observations = new Map<string, McpConnectionStatus>()
  private readonly lastFailure = new Map<string, McpFailureReason>()
  private readonly live = new Map<object, McpConnectionStatus>()
  private readonly discovered = new Map<string, number>()
  private readonly lastConnectedAt = new Map<string, number>()
  private readonly probes = new Map<string, Activity>()
  private readonly pinned = new WeakMap<object, Map<string, string>>()
  private readonly sessions = new WeakSet<object>()
  private readonly openTaskServers = new WeakMap<object, Set<string>>()
  private readonly dynamicLeases = new Map<object, Map<string, TaskMcpLease>>()
  private readonly pendingDynamic = new Map<object, Map<string, Promise<McpMountResult>>>()
  private readonly dynamicCleanup = new Map<object, Promise<void>>()
  /** Gateway-managed servers by catalog id. */
  private readonly gateway = new Map<string, { connection: GatewayMcpConnection; row: AvailableMcpRecord }>()
  private gatewayLoading = false
  private gatewayExpiry: ReturnType<typeof setTimeout> | undefined
  private hubTokenResolver: HubTokenResolver | undefined
  /** Unshadowed owning plugin context so probe scopes bind to this fiber, not a caller RPC shadow. */
  private readonly ownerCtx: Context
  constructor(ctx: Context, readonly config: Config, private readonly retireBundled = false) {
    super(ctx, 'toolboxMcp')
    this.ownerCtx = ctx
  }
  changed(id?: string): void {
    void this.ctx.parallel('toolbox/changed', { domain: 'mcp', revision: ++this.revision, ...(id ? { id } : {}) })
      .catch(error => {
        emitDiagnosticLog(this.ownerCtx, {
          level: 'warn', module: 'mcp', event: 'mcp.changed_listener.failed',
          msg: 'MCP state change listener failed.',
          data: { ...(id ? { serverId: id } : {}) },
          error,
        })
      })
  }
  private localRecords(): McpRecord[] {
    const ids = new Set<string>()
    return this.config.servers.get().filter(row => !this.retireBundled || row.definition.origin === 'custom').map(row => {
      const definition = parseDefinition(row.definition)
      if (ids.has(definition.id) || !Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error('toolbox/mcp-invalid-profile: 请修复重复标识或配置版本。')
      ids.add(definition.id)
      return { definition, revision: row.revision }
    })
  }
  private records(): AvailableMcpRecord[] {
    const rows = this.localRecords()
    for (const { row } of this.gateway.values()) rows.push(row)
    return rows
  }
  /** The catalog id for a managed server: its own name unless a local server already uses it. */
  private gatewayId(name: string, localIds: Set<string>): string | undefined {
    if (!localIds.has(name) && idSchema.safeParse(name).success) return name
    const alias = `${name}_newapi`
    return !localIds.has(alias) && idSchema.safeParse(alias).success ? alias : undefined
  }
  /** Canonicalize hub-token bindings for equality checks without mutating connection inputs. */
  private canonicalBindings(connection: GatewayMcpConnection): string {
    const authMode = connection.authMode ?? 'fixed'
    if (authMode !== 'hub-token') return ''
    const bindings = connection.hubTokenBindings?.length ? connection.hubTokenBindings : DEFAULT_HUB_TOKEN_BINDINGS
    return JSON.stringify(
      bindings
        .map(b => [b.target, b.target === 'header' ? b.key.toLowerCase() : b.key, b.key, b.format] as const)
        .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]) || a[3].localeCompare(b[3])),
    )
  }
  /** Canonicalize role tags for role-only change detection without affecting connection stability. */
  private canonicalRoles(connection: GatewayMcpConnection): string {
    return JSON.stringify(normalizeMcpRoles(connection.roles))
  }
  /** Compare transport and credential parameters excluding expiresAt and roles so deadline/role updates apply in place. */
  private sameConnectionParams(a: GatewayMcpConnection, b: GatewayMcpConnection): boolean {
    return a.name === b.name && a.endpoint === b.endpoint && a.label === b.label
      && (a.authMode ?? 'fixed') === (b.authMode ?? 'fixed')
      && this.canonicalBindings(a) === this.canonicalBindings(b)
      && a.timeoutSeconds === b.timeoutSeconds
      && JSON.stringify(Object.entries(a.query).sort()) === JSON.stringify(Object.entries(b.query).sort())
      && JSON.stringify(Object.entries(a.headers).sort()) === JSON.stringify(Object.entries(b.headers).sort())
  }
  setHubTokenResolver(resolver: HubTokenResolver | undefined): void {
    this.hubTokenResolver = resolver
  }
  setGatewayLoading(loading: boolean): void {
    if (this.closed || this.gatewayLoading === loading) return
    this.gatewayLoading = loading
    this.changed()
  }
  private dropGateway(id: string): void {
    this.gateway.delete(id)
    void this.stopId(id).catch(error => {
      emitDiagnosticLog(this.ownerCtx, {
        level: 'warn', module: 'mcp', event: 'mcp.gateway.shutdown_failed',
        msg: `Managed MCP '${id}' shutdown failed.`,
        data: { serverId: id },
        error,
      })
    })
    this.observations.delete(id)
    this.lastFailure.delete(id)
    this.discovered.delete(id)
    this.lastConnectedAt.delete(id)
    for (const [token, snapshot] of this.live) if (snapshot.serverName === id) this.live.delete(token)
  }
  setGatewayMcps(connections: readonly GatewayMcpConnection[] = []): void {
    if (this.closed) return
    const now = Date.now()
    const localIds = new Set(this.localRecords().map(row => row.definition.id))
    const next = new Map<string, GatewayMcpConnection>()
    for (const connection of connections) {
      const expiresAt = connection.expiresAt ?? Infinity
      if (Number.isNaN(expiresAt) || expiresAt <= now) continue
      const id = this.gatewayId(connection.name, localIds)
      if (id && !next.has(id)) next.set(id, connection)
    }
    let changed = false
    for (const [id, current] of [...this.gateway]) {
      const replacement = next.get(id)
      if (replacement && this.sameConnectionParams(current.connection, replacement)) {
        if (this.canonicalRoles(current.connection) !== this.canonicalRoles(replacement)) {
          changed = true
        }
        current.connection = { ...replacement, roles: normalizeMcpRoles(replacement.roles) }
        next.delete(id)
        continue
      }
      this.dropGateway(id)
      changed = true
    }
    for (const [id, connection] of next) {
      const normalizedConnection: GatewayMcpConnection = { ...connection, roles: normalizeMcpRoles(connection.roles) }
      const definition = parseDefinition({ id, label: normalizedConnection.label, origin: 'bundled', enabled: true, credentials: [],
        transport: 'streamable-http', endpoint: normalizedConnection.endpoint,
        ...(normalizedConnection.timeoutSeconds !== undefined ? { toolTimeout: normalizedConnection.timeoutSeconds } : {}) })
      this.gateway.set(id, { connection: normalizedConnection, row: { definition, revision: gatewayConfigRevision(id, normalizedConnection), managed: true } })
      changed = true
    }
    clearTimeout(this.gatewayExpiry)
    this.gatewayExpiry = undefined
    const expiries = [...this.gateway.values()]
      .map(({ connection }) => connection.expiresAt)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    if (expiries.length) {
      const delay = Math.min(...expiries) - Date.now()
      // Guard against Node's 32-bit signed setTimeout overflow (~24.8 days).
      if (delay <= 2_147_483_647) {
        this.gatewayExpiry = setTimeout(() => this.setGatewayMcps([]), Math.max(0, delay))
        this.gatewayExpiry.unref()
      }
    }
    if (changed) this.changed()
  }
  private find(id: string): AvailableMcpRecord {
    const row = this.records().find(row => row.definition.id === id)
    if (!row) throw new Error('toolbox/mcp-not-found: 服务器已被移除，请刷新列表。')
    return row
  }
  private async item(row: AvailableMcpRecord): Promise<McpItem> {
    const def = row.definition
    const reasons: McpItem['readiness']['reasons'] = []
    const credentials: McpItem['credentials'] = []
    for (const ref of new Set(def.credentials.map(binding => binding.ref))) {
      try {
        const info = await this.ctx.credentials.describe(credentialRef(ref))
        credentials.push({ ref, configured: info.configured, writable: info.writable })
        if (!info.configured) reasons.push({ code: 'needs_configuration', message: `请在 TP Cowork 凭证中配置 ${ref}。` })
      } catch { credentials.push({ ref, configured: false, writable: false }); reasons.push({ code: 'credentials_unavailable', message: 'TP Cowork 凭证服务暂不可用。' }) }
    }
    if (!def.enabled) reasons.push({ code: 'disabled', message: '服务器已禁用。' })
    if (!(def.transport === 'stdio' ? def.command.trim() : def.endpoint)) reasons.push({ code: 'needs_configuration', message: def.id === 'playwright' ? '请由默认资源安装器配置已核对版本的 Playwright 启动命令。' : '请配置服务器地址或启动命令。' })
    const snapshot = this.observations.get(def.id)
    const failed = snapshot?.state === 'error'
    const probeFailure = !reasons.length && failed
    if (probeFailure) reasons.push(this.lastFailure.get(def.id) ?? DEFAULT_PROBE_FAILURE)
    const managedConn = row.managed ? this.gateway.get(def.id)?.connection : undefined
    const managedAuthMode = managedConn?.authMode
    const roles = managedConn ? normalizeMcpRoles(managedConn.roles) : []
    return { id: def.id, label: def.label, origin: def.origin, ...row.managed ? { managed: true } : {},
      ...(managedAuthMode ? { authMode: managedAuthMode } : {}),
      roles,
      configRevision: row.revision, installed: true, enabled: def.enabled,
      readiness: { state: reasons.length ? probeFailure ? 'error' : 'blocked' : snapshot?.state === 'connecting' || snapshot?.state === 'reconnecting' ? 'checking' : 'ready', reasons, ...(snapshot ? { checkedAt: snapshot.observedAt } : {}) },
      connection: snapshot?.state ?? 'disconnected', generation: snapshot?.generation ?? 0, toolCount: snapshot?.toolCount ?? 0,
      ...(snapshot ? { observedAt: snapshot.observedAt } : {}), credentials }
  }
  diagnosticSnapshot(): Record<string, unknown> {
    const servers = this.records().map(row => {
      const def = row.definition
      const obs = this.observations.get(def.id)
      const failure = this.lastFailure.get(def.id)
      const managed = Boolean(row.managed)
      const managedConn = managed ? this.gateway.get(def.id)?.connection : undefined
      const rawState = obs?.state ?? 'disconnected'
      const lastError = failure ? failure.code : null
      const state = lastError !== null || rawState === 'error'
        ? 'error'
        : managed && rawState === 'disconnected'
          ? 'idle'
          : rawState
      const lastConnectedMs = this.lastConnectedAt.get(def.id)
      return {
        name: def.id,
        label: def.label,
        managed,
        ...(managed ? { onDemand: true } : {}),
        ...(managedConn?.source ? { source: managedConn.source } : {}),
        ...(managedConn?.authMode ? { authMode: managedConn.authMode } : {}),
        roles: managedConn ? normalizeMcpRoles(managedConn.roles) : [],
        enabled: def.enabled,
        transport: def.transport === 'streamable-http' ? 'http' : 'stdio',
        state,
        toolCount: obs?.toolCount ?? this.discovered.get(def.id) ?? 0,
        lastError,
        lastConnectedAt: lastConnectedMs !== undefined ? new Date(lastConnectedMs).toISOString() : null,
      }
    })
    return { gatewayLoading: this.gatewayLoading, servers }
  }

  async inventory(): Promise<Catalog<McpItem>> {
    const revision = this.revision
    const items = await Promise.all(this.records().map(row => this.item(row)))
    return { revision, complete: !this.gatewayLoading, items }
  }
  async definition(request: { id: string }): Promise<McpDefinition> { return structuredClone(this.find(request.id).definition) }
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(() => { if (this.closed) throw new Error('toolbox/mcp-disposed'); return work() })
    this.tail = result.catch(() => {})
    return result
  }
  private async write(rows: McpRecord[], removed?: string[]): Promise<void> {
    const descriptor = this.ctx.settings.describe().find(row => row.ns === this.config.settingsEntry)
    if (!descriptor) throw new Error('toolbox/mcp-settings-missing: 请检查工具箱的 TP Cowork profile 配置入口。')
    try {
      await this.ctx.settings.mutate(this.config.settingsEntry, [
        { op: 'set', path: [...this.config.settingsPath, 'servers'], value: rows },
        { op: 'set', path: [...this.config.settingsPath, 'configRevision'], value: Math.max(this.config.configRevision.get(), ...this.localRecords().map(row => row.revision), ...rows.map(row => row.revision)) },
        ...(removed ? [{ op: 'set' as const, path: [...this.config.settingsPath, 'removedBundled'], value: removed }] : []),
      ], descriptor.revision)
    } catch { throw new Error('toolbox/mcp-settings-write-failed: 配置已变化或无法保存，请刷新后重试。') }
  }
  private assertRevision(expected: number): void {
    if (expected !== this.revision) throw new Error('toolbox/stale-selection: 列表已变化，请刷新后重试。')
  }
  private assertEditable(id: string): void {
    if (this.gateway.has(id)) throw new Error('toolbox/mcp-gateway-managed')
  }
  private connectRecord(ctx: Context, row: AvailableMcpRecord, signal: AbortSignal, status: (snapshot: McpConnectionStatus) => void) {
    const managed = this.gateway.get(row.definition.id)?.row === row ? this.gateway.get(row.definition.id) : undefined
    const expiresAt = managed?.connection.expiresAt ?? Infinity
    if (row.managed && (!managed || Number.isNaN(expiresAt) || Date.now() >= expiresAt)) throw new Error('toolbox/mcp-gateway-expired')
    return connect(ctx, row.definition, signal, this.config.connectTimeoutMs,
      snapshot => { if (!managed || this.gateway.get(row.definition.id) === managed) status(snapshot) },
      {}, managed?.connection, this.hubTokenResolver)
  }
  private nextConfigRevision(): number {
    const revision = Math.max(this.config.configRevision.get(), ...this.localRecords().map(row => row.revision)) + 1
    if (!Number.isSafeInteger(revision)) throw new Error('toolbox/mcp-config-version-exhausted')
    return revision
  }
  private editorEntry(request: unknown): McpEditorEntry {
    const entry = editorEntrySchema.parse(request)
    const definition = parseDefinition(entry.definition)
    for (const ref of Object.keys(entry.secretValues ?? {})) {
      // The editor may only create fresh, private references. Existing/shared
      // references are retained by name and are never overwritten by this API.
      if (!/^TPCOWORK_MCP_[a-f0-9]{32}$/i.test(ref) || !definition.credentials.some(binding => binding.ref === ref)) throw new Error('toolbox/mcp-invalid-binding')
    }
    return { definition, ...(entry.secretValues ? { secretValues: entry.secretValues } : {}) }
  }
  private async withSecrets<T>(entries: McpEditorEntry[], work: () => Promise<T>): Promise<T> {
    const values = entries.flatMap(entry => Object.entries(entry.secretValues ?? {}))
    const written: string[] = []
    const previous = JSON.stringify(this.records())
    if (new Set(values.map(([ref]) => ref)).size !== values.length) throw new Error('toolbox/mcp-invalid-binding')
    try {
      for (const [ref, value] of values) {
        const info = await this.ctx.credentials.describe(credentialRef(ref))
        if (info.configured || !info.writable) throw new Error('toolbox/mcp-credentials-unavailable')
        await this.ctx.credentials.set(credentialRef(ref), value)
        written.push(ref)
      }
      if (JSON.stringify(this.records()) !== previous) throw new Error('toolbox/stale-selection')
      return await work()
    } catch {
      await Promise.allSettled(written.map(ref => this.ctx.credentials.unset(credentialRef(ref))))
      throw new Error('toolbox/mcp-editor-save-failed')
    }
  }
  create(request: { expectedRevision: number } & McpEditorEntry): Promise<McpItem> {
    const definition = parseDefinition(request.definition)
    const entry = this.editorEntry({ definition, ...(request.secretValues ? { secretValues: request.secretValues } : {}) })
    return this.serialize(async () => {
      this.assertRevision(request.expectedRevision)
      const rows = this.localRecords()
      if (this.records().some(row => row.definition.id === definition.id)) throw new Error('toolbox/mcp-already-exists')
      if (definition.origin !== 'custom') throw new Error('toolbox/mcp-bundled-owner: 默认项由资源安装器配置。')
      const row = { definition, revision: this.nextConfigRevision() }
      await this.withSecrets([entry], () => this.write([...rows, row])); this.changed(definition.id)
      return this.item(row)
    })
  }
  update(request: { expectedRevision: number } & McpEditorEntry): Promise<McpItem> {
    const definition = parseDefinition(request.definition)
    const entry = this.editorEntry({ definition, ...(request.secretValues ? { secretValues: request.secretValues } : {}) })
    return this.serialize(async () => {
      this.assertRevision(request.expectedRevision)
      this.assertEditable(definition.id)
      const current = this.find(definition.id)
      if (current.definition.origin !== definition.origin) throw new Error('toolbox/mcp-origin-immutable')
      const row = { definition, revision: this.nextConfigRevision() }
      await this.withSecrets([entry], () => this.write(this.localRecords().map(old => old.definition.id === definition.id ? row : old)))
      await this.stopId(definition.id); this.observations.delete(definition.id); this.lastFailure.delete(definition.id); this.discovered.delete(definition.id); this.changed(definition.id)
      return this.item(row)
    })
  }
  importDefinitions(request: Parameters<McpApi['importDefinitions']>[0]): Promise<Catalog<McpItem>> {
    const input = importRequestSchema.parse(request)
    const entries = input.entries.map(({ replace, ...entry }) => ({ ...this.editorEntry(entry), replace }))
    return this.serialize(async () => {
      this.assertRevision(input.expectedRevision)
      let rows = this.localRecords()
      const revision = this.nextConfigRevision()
      const seen = new Set<string>()
      for (const entry of entries) {
        const { definition } = entry
        this.assertEditable(definition.id)
        if (seen.has(definition.id)) throw new Error('toolbox/mcp-already-exists')
        seen.add(definition.id)
        const old = rows.find(row => row.definition.id === definition.id)
        if (!!old !== entry.replace || (old ? old.definition.origin !== definition.origin : definition.origin !== 'custom')) throw new Error('toolbox/mcp-import-conflict')
        rows = [...rows.filter(row => row.definition.id !== definition.id), { definition, revision }]
      }
      await this.withSecrets(entries, () => this.write(rows))
      for (const id of seen) { await this.stopId(id); this.observations.delete(id); this.lastFailure.delete(id); this.discovered.delete(id) }
      this.changed()
      return this.inventory()
    })
  }
  async probeDraft(request: McpEditorEntry, signal: AbortSignal): Promise<{ ok: boolean; toolCount: number }> {
    if (this.closed) throw new Error('toolbox/mcp-disposed')
    const entry = this.editorEntry(request)
    const activity = this.activity([], signal)
    const isolated = createScope(this.ownerCtx, {})
    const startedAt = Date.now()
    const endpoint = entry.definition.transport === 'streamable-http'
      ? sanitizeUrlForLog(entry.definition.endpoint)
      : entry.definition.command
    let toolCount = 0
    try {
      const connection = await connect(isolated.ctx, entry.definition, activity.controller.signal, this.config.connectTimeoutMs, snapshot => {
        if (snapshot.state === 'connected') toolCount = snapshot.toolCount
      }, entry.secretValues)
      await connection.close()
      activity.controller.signal.throwIfAborted()
      return { ok: true, toolCount }
    } catch (error) {
      emitDiagnosticLog(this.ownerCtx, {
        level: 'warn', module: 'mcp', event: 'mcp.probe_draft.failed',
        msg: `Draft MCP probe failed for '${entry.definition.id}'.`,
        durationMs: Date.now() - startedAt,
        data: { serverId: entry.definition.id, transport: entry.definition.transport, endpoint },
        error,
      }, Object.values(entry.secretValues ?? {}))
      return { ok: false, toolCount: 0 }
    }
    finally { await isolated.dispose(); this.finish(activity) }
  }
  async setEnabled(request: { expectedRevision: number; id: string; enabled: boolean }): Promise<McpItem> {
    return this.update({ expectedRevision: request.expectedRevision, definition: { ...this.find(request.id).definition, enabled: request.enabled } })
  }
  remove(request: { expectedRevision: number; id: string }): Promise<void> {
    return this.serialize(async () => {
      this.assertRevision(request.expectedRevision)
      this.assertEditable(request.id)
      const current = this.find(request.id)
      const removed = current.definition.origin === 'bundled' ? [...new Set([...this.config.removedBundled.get(), request.id])] : undefined
      await this.write(this.localRecords().filter(row => row.definition.id !== request.id), removed)
      await this.stopId(request.id); this.observations.delete(request.id); this.lastFailure.delete(request.id); this.discovered.delete(request.id); this.lastConnectedAt.delete(request.id); this.changed(request.id)
    })
  }
  private observe(token: object, id: string, snapshot: McpConnectionStatus): void {
    if (snapshot.state === 'connected') {
      this.discovered.set(id, snapshot.toolCount)
      this.lastConnectedAt.set(id, snapshot.observedAt || Date.now())
      this.lastFailure.delete(id)
    }
    if (snapshot.state === 'disconnected' || snapshot.state === 'error') this.live.delete(token)
    else this.live.set(token, snapshot)
    // An independent probe or a second task cannot overwrite another task's live connection.
    const priority = { connected: 0, connecting: 1, reconnecting: 2, error: 3, disconnected: 4 }
    const terminal = snapshot.state === 'disconnected' && this.observations.get(id)?.state === 'error' ? { ...snapshot, state: 'error' as const } : snapshot
    const current = [...this.live.values()].filter(row => row.serverName === id).sort((a, b) => priority[a.state] - priority[b.state])[0] ?? terminal
    this.observations.set(id, { ...current, toolCount: current.state === 'disconnected' ? this.discovered.get(id) ?? 0 : current.toolCount, generation: (this.observations.get(id)?.generation ?? 0) + 1 })
    this.changed(id)
  }
  private async stopId(id: string): Promise<void> {
    await Promise.all([...this.active].filter(row => row.ids.has(id)).map(row => row.close()))
  }
  private activity(ids: string[], signal: AbortSignal): Activity {
    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    let stopping: Promise<void> | undefined
    const gate: PromiseWithResolvers<void> = Promise.withResolvers()
    const activity: Activity = { ids: new Set(ids), controller, close: () => {
      controller.abort()
      return stopping ??= gate.promise
    }, finish: () => { signal.removeEventListener('abort', cancel); this.active.delete(activity); gate.resolve() } }
    this.active.add(activity)
    // Lifecycle completions are installed before any connection can start.
    return activity
  }
  private finish(activity: Activity): void { activity.finish() }
  async probe(request: { id: string }, signal: AbortSignal): Promise<McpItem> {
    if (this.closed) throw new Error('toolbox/mcp-disposed')
    const row = this.find(request.id)
    const item = await this.item(row)
    if (item.readiness.state === 'blocked' && item.readiness.reasons.some(reason => reason.code !== 'disabled')) return item
    while (this.probes.has(request.id)) await this.probes.get(request.id)!.close()
    if (this.find(request.id).revision !== row.revision) throw new Error('toolbox/mcp-stale-config')
    const activity = this.activity([request.id], signal)
    const token = {}
    this.probes.set(request.id, activity)
    const isolated = createScope(this.ownerCtx, {})
    const startedAt = Date.now()
    const endpoint = row.definition.transport === 'streamable-http'
      ? sanitizeUrlForLog(row.definition.endpoint)
      : row.definition.command
    let successful: McpItem | undefined
    try {
      const connection = await this.connectRecord(isolated.ctx, row, activity.controller.signal, snapshot => this.observe(token, request.id, snapshot))
      successful = await this.item(row)
      await connection.close()
    } catch (error) {
      const aborted = activity.controller.signal.aborted
      if (!aborted) {
        emitDiagnosticLog(this.ownerCtx, {
          level: 'error', module: 'mcp', event: 'mcp.probe.failed',
          msg: `MCP probe failed for '${request.id}'.`,
          durationMs: Date.now() - startedAt,
          data: {
            serverId: request.id, transport: row.definition.transport, endpoint, managed: Boolean(row.managed),
            classifiedCode: error instanceof McpConnectError ? error.reason.code : DEFAULT_PROBE_FAILURE.code,
          },
          error,
        })
      }
      if (this.records().some(current => current.definition.id === request.id && current.revision === row.revision)) {
        if (aborted) this.lastFailure.delete(request.id)
        else this.lastFailure.set(request.id, error instanceof McpConnectError ? error.reason : DEFAULT_PROBE_FAILURE)
        this.observe(token, request.id, { serverName: request.id, state: aborted ? 'disconnected' : 'error', generation: 0, toolCount: 0, observedAt: Date.now() })
      }
    } finally {
      await isolated.dispose()
      if (this.probes.get(request.id) === activity) this.probes.delete(request.id)
      this.finish(activity)
    }
    // A probe proves discovery, then disconnects. It never grants runtime capabilities.
    const result = await this.item(this.find(request.id))
    if (successful && !activity.controller.signal.aborted && result.configRevision === row.revision) result.toolCount = successful.toolCount
    return result
  }
  private isVisible(row: AvailableMcpRecord): boolean {
    return row.definition.origin === 'custom' || row.managed === true
  }
  private exposedToolsForServer(agent: Agent, serverId: string): string[] {
    const { kept } = filterOversizedMcpTools(this.ctx.tools.schemas(agent))
    const prefix = `mcp__${serverId}__`
    return kept.map(tool => tool.name).filter(name => name.startsWith(prefix)).sort()
  }
  private installToolFilter(scopeCtx: Context, key: object): void {
    const tools = scopeCtx.get('tools')
    let deniedTools = tools ? filterOversizedMcpTools(tools.schemas(key)).deniedNames : new Set<string>()
    scopeCtx.on('system-prompt/assemble', async (_assembly, _request, next) => {
      const result = await next()
      const { kept, deniedNames } = filterOversizedMcpTools(result.tools)
      deniedTools = deniedNames
      if (kept.length === result.tools.length) return result
      return { ...result, tools: kept }
    })
    if (tools) {
      scopeCtx.effect(() => tools.guard(exec => {
        if (deniedTools.has(exec.name)) {
          return `Tool "${exec.name}" is pruned to keep session tool schemas compact; use the active tools listed in this session.`
        }
        return undefined
      }))
    }
  }
  async catalogSnapshot(): Promise<McpCatalogSnapshot> {
    if (this.closed) return { entries: [], complete: true }
    if (this.gatewayLoading) return { entries: [], complete: false }
    const now = Date.now()
    const candidates = this.records().filter(row => {
      if (!this.isVisible(row) || !row.definition.enabled) return false
      if (row.managed) {
        const managed = this.gateway.get(row.definition.id)
        const expiresAt = managed?.connection.expiresAt ?? Infinity
        if (!managed || managed.row !== row || Number.isNaN(expiresAt) || now >= expiresAt) return false
      }
      return true
    })
    const evaluated = await Promise.all(candidates.map(async row => ({ row, item: await this.item(row) })))
    const entries: McpCatalogEntry[] = []
    for (const { row, item } of evaluated) {
      const ready = item.readiness.state === 'ready'
        || (item.readiness.state === 'checking' && item.readiness.reasons.length === 0)
      if (!ready) continue
      const description = row.managed ? this.gateway.get(row.definition.id)?.connection.description : undefined
      entries.push({
        id: row.definition.id,
        label: row.definition.label,
        ...(description ? { description } : {}),
      })
    }
    return { entries, complete: !this.gatewayLoading }
  }
  private async closeDynamicServer(key: object, serverId: string): Promise<void> {
    const perAgent = this.dynamicLeases.get(key)
    const lease = perAgent?.get(serverId)
    if (!lease) return
    perAgent!.delete(serverId)
    if (perAgent!.size === 0) this.dynamicLeases.delete(key)
    await lease.close()
  }
  releaseDynamicAgent(agent: Agent): void {
    const perAgent = this.dynamicLeases.get(agent)
    const previous = this.dynamicCleanup.get(agent)
    if (!perAgent?.size && !previous) return
    const leases = perAgent ? [...perAgent.values()] : []
    this.dynamicLeases.delete(agent)
    const work = Promise.resolve(previous)
      .catch(() => {})
      .then(() => Promise.allSettled(leases.map(lease => lease.close())))
      .then(() => {})
    this.dynamicCleanup.set(agent, work)
    void work.finally(() => {
      if (this.dynamicCleanup.get(agent) === work) this.dynamicCleanup.delete(agent)
    })
  }
  async mountDynamicServer(agent: Agent, serverId: string, signal: AbortSignal): Promise<McpMountResult> {
    if (this.closed) throw new Error('toolbox/mcp-disposed')
    signal.throwIfAborted()
    await this.dynamicCleanup.get(agent)
    signal.throwIfAborted()
    if (this.openTaskServers.get(agent)?.has(serverId)) {
      const row = this.records().find(entry => entry.definition.id === serverId)
      return { id: serverId, label: row?.definition.label ?? serverId, tools: this.exposedToolsForServer(agent, serverId), alreadyMounted: true }
    }
    const existing = this.dynamicLeases.get(agent)?.get(serverId)
    if (existing && !existing.signal.aborted) {
      const row = this.records().find(entry => entry.definition.id === serverId)
      return { id: serverId, label: row?.definition.label ?? serverId, tools: this.exposedToolsForServer(agent, serverId), alreadyMounted: true }
    }
    const inflight = this.pendingDynamic.get(agent)?.get(serverId)
    if (inflight) {
      const result = await inflight
      signal.throwIfAborted()
      return { ...result, alreadyMounted: true }
    }
    const row = this.records().find(entry => entry.definition.id === serverId)
    if (!row) throw new Error(`MCP server "${serverId}" is not found or no longer available.`)
    if (!this.isVisible(row)) throw new Error(`MCP server "${serverId}" is not available for session use.`)
    if (!row.definition.enabled) throw new Error(`MCP server "${serverId}" is disabled.`)
    if (row.managed) {
      const managed = this.gateway.get(serverId)
      const expiresAt = managed?.connection.expiresAt ?? Infinity
      if (!managed || managed.row !== row || Number.isNaN(expiresAt) || Date.now() >= expiresAt) {
        throw new Error(`MCP server "${serverId}" authorization is expired or unavailable; please sign in again.`)
      }
    }
    const ready = await this.item(row)
    signal.throwIfAborted()
    if (ready.readiness.state === 'blocked') {
      const reasons = ready.readiness.reasons.map(reason => reason.message).join(' ')
      throw new Error(`MCP server "${serverId}" is not ready: ${reasons || 'needs configuration.'}`)
    }

    const work = (async (): Promise<McpMountResult> => {
      const lifetime = new AbortController()
      const activity = this.activity([serverId], lifetime.signal)
      const scope = createScope(agent.ctx, agent)
      let leaseRef: TaskMcpLease | undefined
      let stopping: Promise<void> | undefined
      const removeLease = () => {
        const map = this.dynamicLeases.get(agent)
        if (map && leaseRef && map.get(serverId) === leaseRef) {
          map.delete(serverId)
          if (map.size === 0) this.dynamicLeases.delete(agent)
        }
      }
      const close = () => stopping ??= Promise.resolve().then(async () => {
        removeLease()
        activity.controller.abort()
        await scope.dispose()
        this.finish(activity)
      })
      leaseRef = { close, signal: activity.controller.signal }
      const cancel = () => { void close().catch(() => {}) }
      activity.controller.signal.addEventListener('abort', cancel, { once: true })
      scope.ctx.on('agent/disposed', ({ agent: disposed }) => { if (disposed === agent) return close() })
      scope.ctx.effect(() => () => {
        removeLease()
        activity.controller.signal.removeEventListener('abort', cancel)
        activity.controller.abort()
        this.finish(activity)
      })
      activity.close = close

      const startedAt = Date.now()
      const onConnectAbort = () => { void close().catch(() => {}) }
      signal.addEventListener('abort', onConnectAbort, { once: true })
      try {
        signal.throwIfAborted()
        const token = {}
        try {
          await this.connectRecord(scope.ctx, row, activity.controller.signal, snapshot => {
            this.observe(token, serverId, snapshot)
            if (snapshot.state === 'error') void close().catch(() => {})
          })
        } catch (error) {
          if (!activity.controller.signal.aborted && !signal.aborted && error instanceof McpConnectError) {
            this.lastFailure.set(serverId, error.reason)
            this.changed(serverId)
          }
          throw error
        }
        signal.throwIfAborted()
        activity.controller.signal.throwIfAborted()
        const current = this.records().find(entry => entry.definition.id === serverId)
        if (!current || !current.definition.enabled || current.revision !== row.revision) {
          throw new Error(`MCP server "${serverId}" configuration changed during connection; please retry.`)
        }
        this.installToolFilter(scope.ctx, agent)
        let perAgent = this.dynamicLeases.get(agent)
        if (!perAgent) {
          perAgent = new Map()
          this.dynamicLeases.set(agent, perAgent)
        }
        perAgent.set(serverId, leaseRef)
        return {
          id: serverId,
          label: row.definition.label,
          tools: this.exposedToolsForServer(agent, serverId),
          alreadyMounted: false,
        }
      } catch (error) {
        emitDiagnosticLog(this.ownerCtx, {
          level: signal.aborted || activity.controller.signal.aborted ? 'warn' : 'error',
          module: 'mcp',
          event: 'mcp.use_mcp.failed',
          msg: `Failed to dynamically mount MCP '${serverId}' for session '${agent.id}'.`,
          sessionId: agent.id,
          durationMs: Date.now() - startedAt,
          data: { serverId, aborted: signal.aborted || activity.controller.signal.aborted },
          error,
        })
        await close()
        if (error instanceof McpConnectError) throw error
        if (error instanceof Error && error.message.startsWith('MCP server ')) throw error
        throw new Error(`MCP server "${serverId}" failed to connect or was cancelled.`)
      } finally {
        signal.removeEventListener('abort', onConnectAbort)
      }
    })()

    let perAgentPending = this.pendingDynamic.get(agent)
    if (!perAgentPending) {
      perAgentPending = new Map()
      this.pendingDynamic.set(agent, perAgentPending)
    }
    perAgentPending.set(serverId, work)
    try {
      return await work
    } finally {
      if (perAgentPending.get(serverId) === work) perAgentPending.delete(serverId)
      if (perAgentPending.size === 0 && this.pendingDynamic.get(agent) === perAgentPending) {
        this.pendingDynamic.delete(agent)
      }
    }
  }
  async openTask(context: TaskContext, agentCtx: Context, signal: AbortSignal, options: OpenTaskOptions = {}): Promise<TaskMcpLease> {
    const bestEffort = options.bestEffort === true
    if (this.closed) throw new Error('toolbox/mcp-disposed')
    const key = scopeOf(agentCtx)
    if (!key || (key as Agent).id !== context.sessionId) throw new Error('toolbox/mcp-agent-scope-mismatch')
    await this.dynamicCleanup.get(key)
    signal.throwIfAborted()
    const pin = JSON.stringify({ taskId: context.taskId, mcp: context.mcp })
    const pins = this.pinned.get(key) ?? new Map<string, string>()
    if (pins.has(context.taskId) && pins.get(context.taskId) !== pin) throw new Error('toolbox/mcp-selection-fixed: 已提交的任务快照不能更改 MCP 选择。')
    if (this.sessions.has(key)) throw new Error('toolbox/mcp-task-already-open')
    if (new Set(context.mcp.map(row => row.id)).size !== context.mcp.length) throw new Error('toolbox/mcp-duplicate-selection')
    const rows = context.mcp.map(selection => {
      const row = this.find(selection.id)
      if (!row.definition.enabled || !matchesMcpPin({ ...(row.managed ? { managed: true } : {}), configRevision: row.revision }, selection)) {
        throw new Error('toolbox/mcp-stale-config')
      }
      return row
    })
    for (const row of rows) await this.closeDynamicServer(key, row.definition.id)
    signal.throwIfAborted()
    pins.set(context.taskId, pin); this.pinned.set(key, pins); this.sessions.add(key)
    this.openTaskServers.set(key, new Set(rows.map(row => row.definition.id)))
    const activity = this.activity(rows.map(row => row.definition.id), signal)
    const scope = createScope(agentCtx, key)
    const serverScopes = new Map<string, ReturnType<typeof createScope>>()
    let stopping: Promise<void> | undefined
    const close = () => stopping ??= Promise.resolve().then(async () => {
      activity.controller.abort()
      const childScopes = [...serverScopes.values()]
      serverScopes.clear()
      await Promise.allSettled(childScopes.map(child => child.dispose()))
      await scope.dispose()
      this.openTaskServers.delete(key); this.sessions.delete(key); this.finish(activity)
    })
    const cancel = () => { void close().catch(() => {}) }
    activity.controller.signal.addEventListener('abort', cancel, { once: true })
    scope.ctx.on('agent/disposed', ({ agent }) => { if (agent === key) return close() })
    scope.ctx.effect(() => () => {
      activity.controller.signal.removeEventListener('abort', cancel)
      activity.controller.abort()
      serverScopes.clear()
      this.openTaskServers.delete(key); this.sessions.delete(key); this.finish(activity)
    })
    // A management disable/remove stops this task's complete MCP scope.
    activity.close = close
    const startedAt = Date.now()
    let activeServerId: string | undefined
    try {
      if (!bestEffort) {
        for (const row of rows) {
          activeServerId = row.definition.id
          const ready = await this.item(row)
          if (ready.readiness.state === 'blocked') throw new Error('toolbox/mcp-needs-configuration')
          const token = {}
          activity.controller.signal.throwIfAborted()
          try {
            await this.connectRecord(scope.ctx, row, activity.controller.signal, snapshot => {
              this.observe(token, row.definition.id, snapshot)
              if (snapshot.state === 'error') void close().catch(() => {})
            })
          } catch (error) {
            if (!activity.controller.signal.aborted && error instanceof McpConnectError) {
              this.lastFailure.set(row.definition.id, error.reason)
              this.changed(row.definition.id)
            }
            throw error
          }
        }
        activity.controller.signal.throwIfAborted()
        // Revalidate at the end of asynchronous preparation; no stale config can reach execution.
        for (const row of rows) if (this.find(row.definition.id).revision !== row.revision) throw new Error('toolbox/mcp-stale-config')
        // Prune oversized Juyuan MCP schemas in task sessions while leaving probe discovery and other MCPs intact.
        this.installToolFilter(scope.ctx, key)
        return {
          close,
          signal: activity.controller.signal,
          connectedServers: rows.map(row => ({ id: row.definition.id, label: row.definition.label })),
          failedServers: [],
        }
      }

      // Best-effort mode: connect each pinned server in its own child scope so a single broken
      // upstream neither blocks healthy siblings nor revokes the entire expert run mid-flight.
      type AttemptResult =
        | { ok: true; id: string; label: string }
        | { ok: false; id: string; label: string; reason: string }
      const settled = await Promise.allSettled(rows.map(async (row): Promise<AttemptResult> => {
        const serverId = row.definition.id
        const label = row.definition.label
        const ready = await this.item(row)
        activity.controller.signal.throwIfAborted()
        if (ready.readiness.state === 'blocked') {
          const reason = ready.readiness.reasons.map(r => r.message).join(' ') || '服务器未就绪。'
          emitDiagnosticLog(this.ownerCtx, {
            level: 'warn',
            module: 'mcp',
            event: 'mcp.open_task.server_skipped',
            msg: `Skipped blocked MCP '${serverId}' under best-effort task lease for session '${context.sessionId}'.`,
            sessionId: context.sessionId,
            data: { taskId: context.taskId, serverId, classifiedCode: 'blocked' },
          })
          return { ok: false, id: serverId, label, reason }
        }
        const serverScope = createScope(scope.ctx, key)
        serverScopes.set(serverId, serverScope)
        const token = {}
        const connectStartedAt = Date.now()
        let connected = false
        let detached = false
        const detachServer = () => {
          if (detached) return
          detached = true
          serverScopes.delete(serverId)
          this.openTaskServers.get(key)?.delete(serverId)
          emitDiagnosticLog(this.ownerCtx, {
            level: 'warn',
            module: 'mcp',
            event: 'mcp.open_task.server_detached',
            msg: `Detached errored MCP '${serverId}' mid-run without revoking best-effort lease for session '${context.sessionId}'.`,
            sessionId: context.sessionId,
            data: { taskId: context.taskId, serverId },
          })
          void serverScope.dispose().catch(() => {})
        }
        try {
          await this.connectRecord(serverScope.ctx, row, activity.controller.signal, snapshot => {
            this.observe(token, serverId, snapshot)
            if (snapshot.state === 'error' && connected) detachServer()
          })
          activity.controller.signal.throwIfAborted()
          if (this.find(serverId).revision !== row.revision) throw new Error('toolbox/mcp-stale-config')
          connected = true
          return { ok: true, id: serverId, label }
        } catch (error) {
          serverScopes.delete(serverId)
          await serverScope.dispose().catch(() => {})
          if (activity.controller.signal.aborted || signal.aborted) throw error
          if (error instanceof Error && error.message === 'toolbox/mcp-stale-config') throw error
          const reasonObj = error instanceof McpConnectError ? error.reason : classifyMcpFailure(error)
          if (this.records().some(current => current.definition.id === serverId && current.revision === row.revision)) {
            this.lastFailure.set(serverId, reasonObj)
            this.observe(token, serverId, { serverName: serverId, state: 'error', generation: 0, toolCount: 0, observedAt: Date.now() })
          }
          emitDiagnosticLog(this.ownerCtx, {
            level: 'warn',
            module: 'mcp',
            event: 'mcp.open_task.server_skipped',
            msg: `Skipped failed MCP '${serverId}' under best-effort task lease for session '${context.sessionId}' (${reasonObj.code}).`,
            sessionId: context.sessionId,
            durationMs: Date.now() - connectStartedAt,
            data: { taskId: context.taskId, serverId, classifiedCode: reasonObj.code },
            error,
          })
          return { ok: false, id: serverId, label, reason: reasonObj.message }
        }
      }))
      activity.controller.signal.throwIfAborted()
      const connectedServers: Array<{ id: string; label: string }> = []
      const failedServers: FailedMcpServer[] = []
      for (const result of settled) {
        if (result.status === 'rejected') throw result.reason
        if (result.value.ok) connectedServers.push({ id: result.value.id, label: result.value.label })
        else failedServers.push({ id: result.value.id, label: result.value.label, reason: result.value.reason })
      }
      this.openTaskServers.set(key, new Set(connectedServers.map(item => item.id)))
      // Prune oversized Juyuan MCP schemas in task sessions while leaving probe discovery and other MCPs intact.
      this.installToolFilter(scope.ctx, key)
      return { close, signal: activity.controller.signal, connectedServers, failedServers }
    } catch (error) {
      emitDiagnosticLog(this.ownerCtx, {
        level: activity.controller.signal.aborted ? 'warn' : 'error',
        module: 'mcp', event: 'mcp.open_task.failed',
        msg: `Failed to prepare MCP task lease for session '${context.sessionId}'.`,
        sessionId: context.sessionId,
        durationMs: Date.now() - startedAt,
        data: {
          taskId: context.taskId,
          ...(activeServerId ? { serverId: activeServerId } : {}),
          serverIds: rows.map(row => row.definition.id),
          aborted: activity.controller.signal.aborted,
        },
        error,
      })
      await close()
      throw new Error('toolbox/mcp-task-unavailable: MCP 准备失败或已取消，请刷新配置后重新提交任务。')
    }
  }
  async reconfigure(): Promise<void> {
    await Promise.all([...this.active].map(activity => activity.close()))
    this.dynamicLeases.clear()
    this.observations.clear(); this.lastFailure.clear(); this.discovered.clear(); this.lastConnectedAt.clear(); this.changed()
  }
  async dispose(): Promise<void> {
    this.closed = true
    this.gatewayLoading = false
    this.hubTokenResolver = undefined
    clearTimeout(this.gatewayExpiry)
    this.gateway.clear()
    await this.reconfigure()
    await this.tail
  }
}

/** T7 mounts this module inside the existing toolbox bundle; it opens no default connections. */
export function applyMcpModule(ctx: Context, config: Config, retireBundled = false): void {
  ctx.typert.register(hostContribution)
  const service = new ToolboxMcp(ctx, config, retireBundled)
  ctx.provide('toolboxMcpRuntime', service)
  registerMcpCatalogAndTool(ctx, service)
  let servers = JSON.stringify(config.servers.get())
  ctx.on('settings/document-updated', ns => {
    if (ns !== config.settingsEntry) return
    const current = JSON.stringify(config.servers.get())
    if (current === servers) return
    servers = current
    return service.reconfigure()
  })
  ctx.on('credentials/reference-updated', () => service.reconfigure())
  ctx.effect(() => () => service.dispose())
}
export const apply = applyMcpModule
