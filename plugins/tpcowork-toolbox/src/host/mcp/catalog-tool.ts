/**
 * Model-facing MCP catalog injection (`<available_mcps>`) and on-demand `use_mcp` loader tool.
 * Mirrors `@deepseek-ai/dsh-tool-skill`'s progressive disclosure so configured MCP servers can be
 * discovered and connected on demand without requiring explicit `/` selection or eager startup.
 */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Canonical model-facing tool name for on-demand MCP server connection. */
export const USE_MCP_TOOL_NAME = 'use_mcp'

const DESCRIPTION_MAX_LENGTH = 500

export interface McpCatalogEntry {
  readonly id: string
  readonly label: string
  readonly description?: string
}

export interface McpCatalogSnapshot {
  readonly entries: readonly McpCatalogEntry[]
  readonly complete: boolean
}

export interface McpMountResult {
  readonly id: string
  readonly label: string
  readonly tools: readonly string[]
  readonly alreadyMounted: boolean
}

export interface McpCatalogSource {
  readonly kind: 'tpcowork-mcp-catalog'
  readonly form: 'catalog'
  readonly update?: true
  readonly entries: readonly McpCatalogEntry[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tpcowork-mcp-catalog': McpCatalogSource
  }
}

export interface DynamicMcpHost {
  catalogSnapshot(): Promise<McpCatalogSnapshot>
  mountDynamicServer(agent: Agent, serverId: string, signal: AbortSignal): Promise<McpMountResult>
  releaseDynamicAgent(agent: Agent): void
}

function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function normalizeDescription(value: string | undefined): string | undefined {
  if (!value) return undefined
  const normalized = value.replaceAll(/\s+/g, ' ').trim()
  if (!normalized) return undefined
  return normalized.length <= DESCRIPTION_MAX_LENGTH
    ? normalized
    : `${normalized.slice(0, DESCRIPTION_MAX_LENGTH - 3)}...`
}

function normalizeEntries(entries: readonly McpCatalogEntry[]): McpCatalogEntry[] {
  return entries
    .map(entry => {
      const description = normalizeDescription(entry.description)
      return {
        id: entry.id,
        label: entry.label.replaceAll(/\s+/g, ' ').trim() || entry.id,
        ...(description !== undefined ? { description } : {}),
      }
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function renderCatalogLines(entries: readonly McpCatalogEntry[]): string[] {
  return entries.map(entry => {
    const labelPart = entry.label !== entry.id ? ` (${escapeText(entry.label)})` : ''
    const descPart = entry.description ? `: ${escapeText(entry.description)}` : ''
    return `- \`${entry.id}\`${labelPart}${descPart}`
  })
}

function digestCatalogEntries(entries: readonly McpCatalogEntry[]): string {
  const canonical = entries
    .map(entry => JSON.stringify([entry.id, entry.label, entry.description ?? '']))
    .join('\n')
  return createHash('sha256').update(canonical).digest('hex')
}

function renderCatalogMessage(entries: readonly McpCatalogEntry[]): UserMessage {
  return createUserMessage({
    content: [{
      type: 'text',
      text: [
        '<system-reminder>',
        'The following MCP servers are available on demand in this session:',
        '',
        '<available_mcps>',
        ...renderCatalogLines(entries),
        '</available_mcps>',
        '',
        `If the user names an MCP server (by id or display name), or the task clearly needs one listed above, call the \`${USE_MCP_TOOL_NAME}\` tool with its exact \`id\` first. Once connected, that server's tools (\`mcp__<id>__*\`) become available on the next step.`,
        `If a server's \`mcp__<id>__*\` tools are already in your tool list (for example pre-selected by the user), call them directly without calling \`${USE_MCP_TOOL_NAME}\` again.`,
        '</system-reminder>',
      ].join('\n'),
    }],
    source: {
      kind: 'tpcowork-mcp-catalog',
      form: 'catalog',
      entries,
    },
  })
}

function renderCatalogUpdate(entries: readonly McpCatalogEntry[]): UserMessage {
  const guidance = entries.length === 0
    ? [
      `No MCP servers are currently available through the \`${USE_MCP_TOOL_NAME}\` tool. Do not use server ids from earlier MCP catalogs.`,
    ]
    : [
      `Use only server ids in this replacement catalog. If the user names a listed MCP server (by id or display name), or the task clearly needs one, call \`${USE_MCP_TOOL_NAME}\` with its exact \`id\` first.`,
      `If a server's \`mcp__<id>__*\` tools are already in your tool list, call them directly without calling \`${USE_MCP_TOOL_NAME}\` again.`,
    ]
  return createUserMessage({
    content: [{
      type: 'text',
      text: [
        '<system-reminder>',
        'The available MCP server catalog changed. This complete catalog replaces every earlier available-MCPs list in this session:',
        '',
        '<available_mcps>',
        ...renderCatalogLines(entries),
        '</available_mcps>',
        '',
        ...guidance,
        '</system-reminder>',
      ].join('\n'),
    }],
    source: {
      kind: 'tpcowork-mcp-catalog',
      form: 'catalog',
      update: true,
      entries,
    },
  })
}

function readCatalogEntries(source: unknown): McpCatalogEntry[] | undefined {
  const raw = (source as { entries?: unknown }).entries
  if (!Array.isArray(raw)) return undefined
  const entries: McpCatalogEntry[] = []
  for (const item of raw as readonly unknown[]) {
    if (typeof item !== 'object' || item === null) return undefined
    const { id, label, description } = item as { id?: unknown; label?: unknown; description?: unknown }
    if (typeof id !== 'string' || id === '' || typeof label !== 'string') return undefined
    if (description !== undefined && typeof description !== 'string') return undefined
    entries.push({ id, label, ...(description !== undefined ? { description } : {}) })
  }
  return entries
}

function catalogHistory(agent: Agent): { visibleDigest?: string; published: boolean } {
  const visible = new Set(agent.session.surface.nodes)
  let published = false
  for (let index = agent.session.seq - 1; index >= 0; index -= 1) {
    // oxlint-disable-next-line typescript/no-deprecated
    const event = agent.session.eventAt(SessionSeq(index))
    if (event === undefined) continue
    if (event.type !== 'user/message' || event.data.source.kind !== 'tpcowork-mcp-catalog') continue
    const entries = readCatalogEntries(event.data.source)
    if (entries === undefined) continue
    const digest = digestCatalogEntries(entries)
    published = true
    if (visible.has(event.seq)) return { visibleDigest: digest, published }
  }
  return { published }
}

function catalogMessage(
  messages: readonly UserMessage[],
): { message: UserMessage; entries: readonly McpCatalogEntry[] } | undefined {
  for (const message of messages) {
    if (message.source.kind !== 'tpcowork-mcp-catalog') continue
    const entries = readCatalogEntries(message.source)
    if (entries !== undefined) return { message, entries }
  }
  return undefined
}

function formatMountResult(result: McpMountResult): string {
  const labelPart = result.label !== result.id ? ` (${result.label})` : ''
  const header = result.alreadyMounted
    ? `MCP server "${result.id}"${labelPart} is already connected in this session.`
    : `Connected MCP server "${result.id}"${labelPart} for this turn.`
  if (result.tools.length === 0) {
    return `${header} This server exposed no callable tools.`
  }
  return [
    header,
    `Available tools (${result.tools.length}), callable starting on the next step:`,
    ...result.tools.map(name => `- ${name}`),
  ].join('\n')
}

/**
 * Register the on-demand `use_mcp` tool, digest-deduped `<available_mcps>` catalog injection,
 * and automatic turn-idle/disposal release of dynamic MCP leases.
 */
export function registerMcpCatalogAndTool(ctx: Context, host: DynamicMcpHost): void {
  const useMcpTool = defineTool({
    name: USE_MCP_TOOL_NAME,
    description: 'Connect an available MCP server on demand for this turn so its tools (mcp__<id>__*) become callable on the next step. Call this before using an MCP server listed in <available_mcps> when its tools are not yet in your tool list.',
    parameters: {
      id: { type: 'string', required: true, description: 'The exact MCP server id from <available_mcps>.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('toolbox/mcp-agent-required: use_mcp requires an active session agent.')
      }
      const serverId = args.id.trim()
      if (!serverId) {
        throw new Error('toolbox/mcp-invalid-id: MCP server id must be a non-empty string.')
      }
      const result = await host.mountDynamicServer(exec.agent, serverId, exec.signal)
      return formatMountResult(result)
    },
    presentCall(args) {
      return { card: 'generic', title: `Connect MCP ${args.id}`, kind: 'other', rawInput: args.id }
    },
  })
  ctx.tools.register(useMcpTool)

  // Publish or update the compact durable MCP catalog whenever `use_mcp` is visible to this agent.
  ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    signal.throwIfAborted()
    const toolVisible = ctx.tools.get(USE_MCP_TOOL_NAME, agent) === useMcpTool
    const snapshot = toolVisible
      ? await host.catalogSnapshot()
      : { entries: [], complete: true }
    signal.throwIfAborted()
    if (!snapshot.complete) return decision
    const entries = normalizeEntries(snapshot.entries)
    const digest = digestCatalogEntries(entries)
    const history = catalogHistory(agent)
    const existing = catalogMessage(decision.messages)
    if (history.visibleDigest === digest) {
      return existing === undefined
        ? decision
        : { ...decision, messages: decision.messages.filter(message => message.id !== existing.message.id) }
    }
    if (existing !== undefined && digestCatalogEntries(existing.entries) === digest) return decision
    if (!history.published && entries.length === 0) {
      return existing === undefined
        ? decision
        : { ...decision, messages: decision.messages.filter(message => message.id !== existing.message.id) }
    }
    const catalog = history.published
      ? renderCatalogUpdate(entries)
      : renderCatalogMessage(entries)
    return {
      ...decision,
      messages: existing === undefined
        ? [...decision.messages, catalog]
        : decision.messages.map(message => message.id === existing.message.id ? catalog : message),
    }
  })

  // Release all dynamic per-turn MCP leases as soon as the agent returns to idle or is disposed.
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') host.releaseDynamicAgent(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    host.releaseDynamicAgent(agent)
  })
}
