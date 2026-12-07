/**
 * Host-only active skill tracker (`SessionProjection`) and trust evaluator for Skill Auth.
 * Tracks every skill loaded in a session (slash invocation, `skill` tool, PTC `skill` dispatch,
 * composer selection, live `Tasks.runningChoices`, and parent subagent lineage) and verifies live
 * disk SHA-256 fingerprints against `.toolbox-install.json` and SkillHub version grants.
 */
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { pluginRecordOf, SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-projection/types'
import type {} from '@deepseek-ai/dsh-tools/types'
import type {} from '@deepseek-ai/dsh-working-directory'
import { z } from 'zod'
import { collectTree, fingerprint, installAuthGrantSchema, markerName, parseSkill, sha256, type AuthGrantStatus, type InstallAuthGrant, type SkillFile } from '../installer/files.ts'
import { skillId } from '../installer/index.ts'
export { installAuthGrantSchema, type AuthGrantStatus, type InstallAuthGrant }
import {
  intersectDeclaredTargets,
  parseSkillAuthManifest,
  type SkillAuthInjectMode,
  type SkillAuthManifest,
} from './skill-auth-policy.ts'
import type { SkillAuthConsentSkillInfo, SkillAuthTrustStatus } from '../../contracts/tpcoworkhub.ts'

export const ACTIVE_SKILLS_PROJECTION_KEY = 'tpcowork-toolbox/active-skills' as const

export interface ActiveSkillsProjectionState {
  skillNames: string[]
  selectionSkillIds: string[]
  pendingToolCalls: Record<string, string>
}

export const activeSkillsStateSchema = z.object({
  skillNames: z.array(z.string()),
  selectionSkillIds: z.array(z.string()),
  pendingToolCalls: z.record(z.string(), z.string()),
})

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionStateMap {
    'tpcowork-toolbox/active-skills': ActiveSkillsProjectionState
  }
}

export interface SkillVersionVerifyRequest {
  versionId: string
  fingerprint: string
}

export interface SkillVersionVerifyResult {
  versionId: string
  authGrantStatus: AuthGrantStatus
  valid?: boolean
  fingerprintMatch?: boolean
  authManifest?: SkillAuthManifest
  authAttestation?: string
}

export type ActiveSkillTrustTier = 'trusted-bundled' | 'trusted-hub' | 'untrusted'

export interface EvaluatedActiveSkill {
  name: string
  origin: 'bundled' | 'user' | 'project' | 'tpcoworkhub'
  tier: ActiveSkillTrustTier
  status?: SkillAuthTrustStatus
  fingerprint: string
  versionId?: string
  managed: boolean
  authManifest?: SkillAuthManifest
}

export type SessionTrustDecision =
  | {
    decision: 'auto-allow'
    activeSkills: EvaluatedActiveSkill[]
    declaredTargets?: string[]
    allowedInject?: SkillAuthInjectMode[]
  }
  | {
    decision: 'requires-consent'
    activeSkills: EvaluatedActiveSkill[]
    untrustedSkills: SkillAuthConsentSkillInfo[]
  }

const SELECTION_RECORD = 'plugin:tpcowork-experts/selection'
const CONTEXT_RECORD = 'plugin:tpcowork-experts/context'
const MAX_PARENT_SESSION_DEPTH = 8
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_FILES = 2048

function emptyProjectionState(): ActiveSkillsProjectionState {
  return { skillNames: [], selectionSkillIds: [], pendingToolCalls: {} }
}

function appendUnique(list: readonly string[], value: string): string[] | undefined {
  if (!value || list.includes(value)) return undefined
  return [...list, value]
}

function extractSkillNameFromArgs(rawArgs: unknown): string | undefined {
  let obj: unknown = rawArgs
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj) } catch { return undefined }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined
  const name = (obj as { name?: unknown }).name
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
}

function extractSelectionSkillIds(data: unknown): string[] {
  if (!data || typeof data !== 'object') return []
  const context = (data as { context?: unknown }).context
  if (!context || typeof context !== 'object') return []
  const skills = (context as { skills?: unknown }).skills
  if (!Array.isArray(skills)) return []
  const ids: string[] = []
  for (const item of skills) {
    if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      const id = (item as { id: string }).id.trim()
      if (id && !ids.includes(id)) ids.push(id)
    }
  }
  return ids
}

/**
 * Pure fold for `SessionProjection`: returns the exact same state reference whenever an event
 * does not change active skills (required by `dsh-session-projection`).
 */
export function foldActiveSkillsEvent(
  state: ActiveSkillsProjectionState,
  event: SessionEvent,
): ActiveSkillsProjectionState {
  if (event.type === 'user/message') {
    const source = event.data.source as { kind?: unknown; name?: unknown } | undefined
    if (source?.kind === 'skill-invocation' && typeof source.name === 'string') {
      const nextNames = appendUnique(state.skillNames, source.name.trim())
      if (nextNames) return { ...state, skillNames: nextNames }
    }
    return state
  }

  if (event.type === 'tool/call') {
    if (event.data.name !== 'skill') return state
    const name = extractSkillNameFromArgs(event.data.arguments)
    if (!name) return state
    const callId = String(event.data.callId)
    if (state.pendingToolCalls[callId] === name) return state
    return {
      ...state,
      pendingToolCalls: { ...state.pendingToolCalls, [callId]: name },
    }
  }

  if (event.type === 'tool/result') {
    const callId = String(event.data.message.toolCallId)
    const pendingName = state.pendingToolCalls[callId]
    if (pendingName === undefined) return state
    const nextPending = { ...state.pendingToolCalls }
    delete nextPending[callId]
    const succeeded = !event.data.message.isError && !event.data.error
    const nextNames = succeeded ? appendUnique(state.skillNames, pendingName) : undefined
    return {
      ...state,
      ...(nextNames ? { skillNames: nextNames } : {}),
      pendingToolCalls: nextPending,
    }
  }

  if (event.type === 'tool/ptc-dispatch') {
    if (event.data.name !== 'skill' || event.data.isError) return state
    const name = extractSkillNameFromArgs(event.data.arguments)
    if (!name) return state
    const nextNames = appendUnique(state.skillNames, name)
    if (nextNames) return { ...state, skillNames: nextNames }
    return state
  }

  const record = pluginRecordOf(event)
  if (record && (record.type === SELECTION_RECORD || record.type === CONTEXT_RECORD)) {
    const ids = extractSelectionSkillIds(record.data)
    if (!ids.length) return state
    let nextIds = state.selectionSkillIds
    let changed = false
    for (const id of ids) {
      if (!nextIds.includes(id)) {
        if (!changed) nextIds = [...nextIds]
        nextIds.push(id)
        changed = true
      }
    }
    if (changed) return { ...state, selectionSkillIds: nextIds }
  }

  return state
}

/** Fold a full event list when `sessionProjections` is unavailable. */
export function foldActiveSkillsEvents(events: readonly SessionEvent[]): ActiveSkillsProjectionState {
  let state = emptyProjectionState()
  for (const event of events) state = foldActiveSkillsEvent(state, event)
  return state
}

/** Register the host-only `tpcowork-toolbox/active-skills` SessionProjection. */
export function registerActiveSkillsProjection(ctx: Context): () => void {
  return ctx.sessionProjections.register<'tpcowork-toolbox/active-skills', ActiveSkillsProjectionState>({
    key: ACTIVE_SKILLS_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: activeSkillsStateSchema,
    init: () => emptyProjectionState(),
    apply: foldActiveSkillsEvent,
  })
}

function readSessionProjectionState(ctx: Context, session: Session): ActiveSkillsProjectionState {
  const projections = ctx.get('sessionProjections')
  if (projections) {
    const projected = projections.stateOf(session, ACTIVE_SKILLS_PROJECTION_KEY)
    if (projected) return projected
  }
  return foldActiveSkillsEvents(session.snapshotEvents())
}

function collectLineageActiveSkills(ctx: Context, agent: Agent | undefined): {
  skillNames: Set<string>
  selectionSkillIds: Set<string>
} {
  const skillNames = new Set<string>()
  const selectionSkillIds = new Set<string>()
  if (!agent) return { skillNames, selectionSkillIds }

  const visited = new Set<string>()
  let currentAgent: Agent | undefined = agent
  let currentSession: Session | undefined = agent.session
  let depth = 0

  while (currentSession && depth < MAX_PARENT_SESSION_DEPTH) {
    const sid = String(currentSession.header.id)
    if (visited.has(sid)) break
    visited.add(sid)

    const projected = readSessionProjectionState(ctx, currentSession)
    for (const name of projected.skillNames) skillNames.add(name)
    for (const id of projected.selectionSkillIds) selectionSkillIds.add(id)

    if (currentAgent) {
      const runningChoice = ctx.get('toolboxRunningChoice')?.(currentAgent)
      for (const pinned of runningChoice?.skills ?? []) {
        if (pinned.id) selectionSkillIds.add(pinned.id)
      }
    }

    const parentId: SessionId | undefined = currentSession.header.parentSession
    if (!parentId) break
    currentAgent = ctx.get('agents')?.get(SessionId(parentId))
    currentSession = currentAgent?.session ?? ctx.get('sessions')?.get(SessionId(parentId))
    depth++
  }

  return { skillNames, selectionSkillIds }
}

interface ParsedMarker {
  owner?: string
  source?: string
  version?: string
  fingerprint?: string
  hubEndpoint?: string
  slug?: string
  authGrant?: InstallAuthGrant
}

async function readInstallMarker(directory: string): Promise<ParsedMarker | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(directory, markerName), 'utf8')) as Record<string, unknown>
    const parsedGrant = raw.authGrant ? installAuthGrantSchema.safeParse(raw.authGrant) : undefined
    return {
      ...(typeof raw.owner === 'string' ? { owner: raw.owner } : {}),
      ...(typeof raw.source === 'string' ? { source: raw.source } : {}),
      ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
      ...(typeof raw.fingerprint === 'string' ? { fingerprint: raw.fingerprint } : {}),
      ...(typeof raw.hubEndpoint === 'string' ? { hubEndpoint: raw.hubEndpoint } : {}),
      ...(typeof raw.slug === 'string' ? { slug: raw.slug } : {}),
      ...(parsedGrant?.success ? { authGrant: parsedGrant.data } : {}),
    }
  } catch {
    return undefined
  }
}

function normalizeEndpoint(raw: string | undefined): string {
  return (raw ?? '').trim().replace(/\/+$/u, '')
}

function intersectInjectModes(sets: readonly (readonly SkillAuthInjectMode[])[]): SkillAuthInjectMode[] | undefined {
  const nonEmpty = sets.filter(set => set.length > 0)
  if (nonEmpty.length === 0) return undefined
  return nonEmpty[0]!.filter(mode => nonEmpty.every(set => set.includes(mode)))
}

export interface ResolveSessionTrustOptions {
  agent?: Agent | undefined
  activeHubEndpoint?: string | undefined
  revokedVersionIds: readonly string[]
  verifySkillVersions?: ((versions: readonly SkillVersionVerifyRequest[], signal?: AbortSignal) => Promise<ReadonlyMap<string, SkillVersionVerifyResult> | undefined>) | undefined
  signal?: AbortSignal | undefined
  maxBytes?: number | undefined
  maxFiles?: number | undefined
}

/**
 * Resolve trust tier for the current session under the Conservative Mixed-Session Rule:
 * auto-allow ONLY when activeSkills.length > 0 AND every active skill is unmodified `bundled`
 * or an approved, attested, non-revoked, unmodified `tpcoworkhub` skill from the active Hub.
 */
export async function resolveSessionTrust(
  ctx: Context,
  options: ResolveSessionTrustOptions,
): Promise<SessionTrustDecision> {
  const { skillNames, selectionSkillIds } = collectLineageActiveSkills(ctx, options.agent)
  if (skillNames.size === 0 && selectionSkillIds.size === 0) {
    return {
      decision: 'requires-consent',
      activeSkills: [],
      untrustedSkills: [{ name: '(未加载技能)', origin: 'none', status: 'unattributed', fingerprint: '' }],
    }
  }

  const skillsService = ctx.get('skills')
  if (!skillsService) {
    return {
      decision: 'requires-consent',
      activeSkills: [],
      untrustedSkills: [...skillNames].map(name => ({ name, origin: 'user', status: 'local', fingerprint: '' })),
    }
  }

  const workingDir = options.agent && ctx.get('workingDirectory')
    ? ctx.get('workingDirectory')!.get(options.agent.session)
    : undefined
  const cwd = workingDir ?? ctx.get('profileContext')?.cwd
  const viewOptions = {
    ...(cwd ? { cwd } : {}),
    ...(options.agent ? { scope: options.agent } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  }

  const observation = await skillsService.inventory(viewOptions)
  const selectedByName = new Map<string, (typeof observation.entries)[number]['skill']>()
  const bySkillId = new Map<string, (typeof observation.entries)[number]['skill']>()
  for (const entry of observation.entries) {
    const candidate = entry.skill
    const directoryEntry = candidate.path !== undefined && basename(candidate.path) === 'SKILL.md'
    const id = skillId(candidate.resourceBase?.kind === 'directory' && directoryEntry
      ? candidate.resourceBase.path
      : candidate.path ?? `${candidate.provider}:${candidate.name}`)
    bySkillId.set(id, candidate)
    if (entry.selected && !selectedByName.has(candidate.name)) {
      selectedByName.set(candidate.name, candidate)
    }
  }

  for (const id of selectionSkillIds) {
    const matched = bySkillId.get(id)
    if (matched) skillNames.add(matched.name)
    else skillNames.add(id)
  }

  const activeHub = normalizeEndpoint(options.activeHubEndpoint)
  const revokedSet = new Set(options.revokedVersionIds)
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES

  // First pass: inspect on-disk files, fingerprints, markers, and SKILL.md metadata.auth.
  interface CandidateInspection {
    name: string
    origin: 'bundled' | 'user' | 'project' | 'tpcoworkhub'
    managed: boolean
    diskFingerprint: string
    marker?: ParsedMarker
    manifest?: SkillAuthManifest
    needsVerify: boolean
  }

  const inspections: CandidateInspection[] = []
  const toVerify: SkillVersionVerifyRequest[] = []

  for (const name of [...skillNames].sort()) {
    const candidate = selectedByName.get(name)
    if (!candidate) {
      inspections.push({ name, origin: 'user', managed: false, diskFingerprint: '', needsVerify: false })
      continue
    }

    const directoryEntry = candidate.path !== undefined && basename(candidate.path) === 'SKILL.md'
    const flat = candidate.path !== undefined && !directoryEntry
    let files: SkillFile[] = []
    let diskReadError = false
    try {
      if (candidate.resourceBase?.kind === 'directory' && !flat) {
        files = await collectTree(candidate.resourceBase.path, maxBytes, maxFiles, true)
      } else if (candidate.path && candidate.resourceBase?.kind === 'directory' && dirname(candidate.path) === candidate.resourceBase.path && !directoryEntry) {
        const bytes = await readFile(candidate.path)
        files = [{ path: 'SKILL.md', bytes, sha256: sha256(bytes) }]
      }
    } catch {
      diskReadError = true
    }

    const diskFingerprint = !diskReadError && files.length > 0 ? fingerprint(files) : ''
    const marker = candidate.resourceBase?.kind === 'directory' && !flat
      ? await readInstallMarker(candidate.resourceBase.path)
      : undefined

    let origin: 'bundled' | 'user' | 'project' | 'tpcoworkhub' = candidate.source.startsWith('project')
      ? 'project'
      : candidate.source === 'bundled'
        ? 'bundled'
        : 'user'
    if (marker?.source?.startsWith('bundled:')) origin = 'bundled'
    else if (marker?.source?.startsWith('tpcoworkhub:')) origin = 'tpcoworkhub'

    const managed = !diskReadError
      && marker?.owner === 'tpcowork-toolbox'
      && Boolean(marker.fingerprint)
      && diskFingerprint.length > 0
      && marker.fingerprint === diskFingerprint

    // Read metadata.auth via ctx.skills.get(...) first, falling back to parsed SKILL.md bytes.
    let manifest: SkillAuthManifest | undefined
    try {
      const def = await skillsService.get(name, viewOptions)
      manifest = parseSkillAuthManifest(def?.metadata)
    } catch { /* ignore */ }
    if (!manifest) {
      const entryFile = files.find(file => file.path === 'SKILL.md')
      if (entryFile) {
        try {
          const parsed = parseSkill(entryFile.bytes) as { metadata?: unknown }
          manifest = parseSkillAuthManifest(parsed.metadata)
        } catch { /* ignore */ }
      }
    }

    const needsVerify = origin === 'tpcoworkhub'
      && managed
      && Boolean(marker?.version)
      && normalizeEndpoint(marker?.hubEndpoint) === activeHub
      && activeHub.length > 0
      && !revokedSet.has(marker!.version!)
      && marker?.authGrant?.authGrantStatus !== 'revoked'
      && (manifest !== undefined || marker?.authGrant?.authManifest !== undefined)

    if (needsVerify && marker?.version) {
      const verifyFingerprint = marker.authGrant?.hubFingerprint ?? marker.fingerprint ?? diskFingerprint
      toVerify.push({ versionId: marker.version, fingerprint: verifyFingerprint })
    }

    inspections.push({
      name,
      origin,
      managed,
      diskFingerprint,
      ...(marker ? { marker } : {}),
      ...(manifest ? { manifest } : {}),
      needsVerify,
    })
  }

  // Batch live re-verification against SkillHub when needed.
  let verifiedMap: ReadonlyMap<string, SkillVersionVerifyResult> | undefined
  if (toVerify.length > 0 && options.verifySkillVersions) {
    try {
      verifiedMap = await options.verifySkillVersions(toVerify, options.signal)
    } catch {
      verifiedMap = undefined
    }
  }

  // Second pass: classify every active skill.
  const evaluated: EvaluatedActiveSkill[] = []
  for (const item of inspections) {
    if (item.origin === 'bundled') {
      if (item.managed) {
        evaluated.push({
          name: item.name,
          origin: 'bundled',
          tier: 'trusted-bundled',
          fingerprint: item.diskFingerprint,
          managed: true,
          ...(item.manifest ? { authManifest: item.manifest } : {}),
        })
      } else {
        evaluated.push({
          name: item.name,
          origin: 'bundled',
          tier: 'untrusted',
          status: 'modified',
          fingerprint: item.diskFingerprint,
          managed: false,
          ...(item.manifest ? { authManifest: item.manifest } : {}),
        })
      }
      continue
    }

    if (item.origin === 'tpcoworkhub') {
      const marker = item.marker
      const versionId = marker?.version
      if (!item.managed || !marker || !versionId) {
        evaluated.push({
          name: item.name,
          origin: 'tpcoworkhub',
          tier: 'untrusted',
          status: 'modified',
          fingerprint: item.diskFingerprint,
          ...(versionId ? { versionId } : {}),
          managed: false,
          ...(item.manifest ? { authManifest: item.manifest } : {}),
        })
        continue
      }

      if (revokedSet.has(versionId) || marker.authGrant?.authGrantStatus === 'revoked') {
        evaluated.push({
          name: item.name,
          origin: 'tpcoworkhub',
          tier: 'untrusted',
          status: 'revoked',
          fingerprint: item.diskFingerprint,
          versionId,
          managed: true,
          ...(item.manifest ? { authManifest: item.manifest } : {}),
        })
        continue
      }

      const endpointMatches = activeHub.length > 0 && normalizeEndpoint(marker.hubEndpoint) === activeHub
      const verified = verifiedMap?.get(versionId)
      const effectiveStatus = verified?.authGrantStatus ?? marker.authGrant?.authGrantStatus ?? 'none'
      const effectiveManifest = verified?.authManifest ?? marker.authGrant?.authManifest ?? item.manifest
      const grantMatchesLocal = marker.authGrant !== undefined
        && marker.authGrant.versionId === versionId
        && marker.authGrant.fingerprint === marker.fingerprint
        && marker.authGrant.fingerprint === item.diskFingerprint
      const verifiedOk = verified !== undefined
        ? (verified.authGrantStatus === 'approved' && verified.valid !== false && verified.fingerprintMatch !== false)
        : (grantMatchesLocal && marker.authGrant?.authGrantStatus === 'approved' && Boolean(marker.authGrant?.authAttestation))

      if (endpointMatches && effectiveStatus === 'approved' && verifiedOk && effectiveManifest) {
        evaluated.push({
          name: item.name,
          origin: 'tpcoworkhub',
          tier: 'trusted-hub',
          fingerprint: item.diskFingerprint,
          versionId,
          managed: true,
          authManifest: effectiveManifest,
        })
      } else {
        const status: SkillAuthTrustStatus = effectiveStatus === 'revoked'
          ? 'revoked'
          : effectiveStatus === 'pending'
            ? 'pending'
            : 'unapproved'
        evaluated.push({
          name: item.name,
          origin: 'tpcoworkhub',
          tier: 'untrusted',
          status,
          fingerprint: item.diskFingerprint,
          versionId,
          managed: true,
          ...(effectiveManifest ? { authManifest: effectiveManifest } : {}),
        })
      }
      continue
    }

    // `user` or `project` skill: always untrusted.
    evaluated.push({
      name: item.name,
      origin: item.origin,
      tier: 'untrusted',
      status: 'local',
      fingerprint: item.diskFingerprint,
      managed: item.managed,
      ...(item.manifest ? { authManifest: item.manifest } : {}),
    })
  }

  const untrusted = evaluated.filter(skill => skill.tier === 'untrusted')
  if (evaluated.length > 0 && untrusted.length === 0) {
    const declaredTargets = intersectDeclaredTargets(
      evaluated.map(skill => skill.authManifest?.targets ?? []),
    )
    const allowedInject = intersectInjectModes(
      evaluated.map(skill => skill.authManifest?.inject ?? []),
    )
    return {
      decision: 'auto-allow',
      activeSkills: evaluated,
      ...(declaredTargets !== undefined ? { declaredTargets } : {}),
      ...(allowedInject !== undefined ? { allowedInject } : {}),
    }
  }

  return {
    decision: 'requires-consent',
    activeSkills: evaluated,
    untrustedSkills: untrusted.map(skill => ({
      name: skill.name,
      origin: skill.origin,
      status: skill.status ?? 'local',
      fingerprint: skill.fingerprint,
    })),
  }
}
