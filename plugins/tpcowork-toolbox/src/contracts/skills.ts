import type { Catalog, Readiness, RevisionRequest } from './common.ts'
import type { InstallRequest, InstallResult } from './installer.ts'
import type { CallSetup, CallSetupRequest, SaveCallSetup } from './call.ts'

/**
 * Internal Office helper subskills provided by `@deepseek-ai/dsh-skill-office`.
 * Hidden from user-facing skill menus and catalogs while remaining registered and
 * model-invocable in the Host skill registry for background AI execution.
 */
export const HIDDEN_INTERNAL_OFFICE_SKILLS: ReadonlySet<string> = new Set([
  'office',
  'office-render',
  'office-recalculate',
  'office-export-pdf',
])

/**
 * Check whether a skill entry is one of the internal `dsh-office` helper subskills
 * that should be hidden from user-facing skill lists and pickers.
 */
export function isHiddenInternalOfficeSkill(
  skill: { name: string; provider?: string | undefined; origin?: string | undefined; source?: string | undefined },
): boolean {
  if (!HIDDEN_INTERNAL_OFFICE_SKILLS.has(skill.name)) return false
  if (skill.provider !== undefined) return skill.provider === 'dsh-office'
  if (skill.origin !== undefined) return skill.origin === 'bundled'
  if (skill.source !== undefined) return skill.source === 'bundled'
  return true
}

/** Inventory includes disabled installs; a winning registry entry alone cannot provide it. */
export interface SkillItem {
  id: string
  name: string
  description: string
  origin: 'bundled' | 'user' | 'project' | 'tpcoworkhub'
  provider: string
  version: string
  fingerprint: string
  installed: boolean
  enabled: boolean
  invocation: { modelInvocable: boolean; userInvocable: boolean }
  readiness: Readiness
  /** Safe relative resource names, never credential contents. */
  resources: string[]
  /** Host-local entry location, for locating the actual personal or bundled resources. */
  path?: string
  /** Only unmodified trees owned by the installer can be updated or removed through it. */
  managed?: boolean
  /** Store skill ID when installed from TP Cowork Hub, even if the store slug differs from SKILL.md `name`. */
  hubSkillId?: string
}
export interface SkillScope { sessionId?: string }
export interface SkillsApi {
  callSetup(request: CallSetupRequest): Promise<CallSetup>
  saveCallSetup(request: SaveCallSetup): Promise<CallSetup>
  inventory(request: SkillScope): Promise<Catalog<SkillItem>>
  install(request: InstallRequest): Promise<InstallResult>
  remove(request: SkillScope & RevisionRequest & { id: string }): Promise<void>
  setEnabled(request: SkillScope & RevisionRequest & { id: string; enabled: boolean }): Promise<Catalog<SkillItem>>
  checkReadiness(request: SkillScope & { id: string }): Promise<SkillItem>
}
