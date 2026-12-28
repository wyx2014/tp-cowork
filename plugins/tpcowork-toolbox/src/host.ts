import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type { Change, InstallerApi, McpApi, TpcoworkHubApi, SkillsApi, TeamsApi, ToolboxApi, ToolboxDescription } from './contracts/index.ts'
import { defaultMcpPresets } from './presets.ts'
import { hostContribution } from './remote.ts'
import { watchChanges } from './changes.ts'
import { Config, composeToolbox } from './composition.ts'
import { nativeMissing } from './host/skills/native.ts'
import { userSkillsDirectory } from './host/skills/user-directory.ts'
import type { ToolboxSkills } from './host/skills/index.ts'
import type { ToolboxTpcoworkHub } from './host/tpcoworkhub/index.ts'
import type { ToolboxEmailService } from './host/email/index.ts'
export { Config } from './composition.ts'
export type * from './contracts/index.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    toolbox: ToolboxApi
    toolboxSkills: SkillsApi & Pick<ToolboxSkills, 'retireBundled' | 'petPhone'>
    toolboxMcp: McpApi
    toolboxTeams: TeamsApi
    toolboxInstaller: InstallerApi
    toolboxTpcoworkHub: TpcoworkHubApi & Pick<ToolboxTpcoworkHub, 'dialCisco' | 'executeSkillAuthRequest' | 'getSkillAuthPolicyStore'>
    toolboxEmail: ToolboxEmailService
  }
  interface Events { 'toolbox/changed'(change: Change): void }
}
export const name = 'tpcowork-toolbox'
export const inject = ['typert']
export class ToolboxService extends TypertRemoteService implements ToolboxApi {
  constructor(ctx: Context, private readonly config: Config) { super(ctx, 'toolbox') }
  async retryInitialization(): Promise<ToolboxDescription> {
    const initialization = this.ctx.get('toolboxInitialization')
    if (!initialization) throw new Error('toolbox/initialization-unavailable')
    await initialization.retry()
    return this.describe()
  }
  private async isImageExtractReady(): Promise<boolean> {
    if (!this.ctx.get('tools')?.get('extract_image')) return false
    if (this.config.skills.disabledNames.get().includes('image-extract')) return false
    try { return (await nativeMissing(this.ctx, 'image-extract', this.config.skills)).length === 0 }
    catch { return false }
  }
  async describe(): Promise<ToolboxDescription> {
    const hasSkills = this.ctx.get('toolboxSkills') !== undefined
    return {
      contractVersion: 1,
      initialization: this.ctx.get('toolboxInitialization')?.describe() ?? { state: 'pending', issues: [] },
      modules: {
        skills: hasSkills, mcp: this.ctx.get('toolboxMcp') !== undefined,
        teams: this.ctx.get('toolboxTeams') !== undefined && this.ctx.get('toolboxTasks') !== undefined,
        installer: this.ctx.get('toolboxInstaller') !== undefined,
        tpcoworkhub: this.ctx.get('toolboxTpcoworkHub') !== undefined,
      },
      defaultMcpIds: defaultMcpPresets.map(preset => preset.id),
      ...(hasSkills ? {
        userSkillsDirectory: userSkillsDirectory({ configured: this.config.skills.userRoot }),
        imageExtractReady: await this.isImageExtractReady(),
      } : {}),
    }
  }
}
class ToolboxChangesService extends TypertRemoteService {
  constructor(private readonly owner: Context) { super(owner, 'toolboxChanges') }
  watch(signal: AbortSignal) { return watchChanges(this.owner, signal) }
}
/** Optional management modules compose into this one plugin. No second executor, installer index or store. */
export function apply(ctx: Context, config: Config): void {
  ctx.typert.register(hostContribution)
  new ToolboxService(ctx, config)
  new ToolboxChangesService(ctx)
  let revision = 0
  for (const key of ['toolboxSkills', 'toolboxMcp', 'toolboxTeams', 'toolboxTasks', 'toolboxInstaller', 'toolboxTpcoworkHub'] as const) {
    ctx.inject([key], inner => {
      const changed = () => { ctx.emit('toolbox/changed', { revision: ++revision, domain: 'modules' }) }
      changed()
      inner.effect(() => changed)
    })
  }
  composeToolbox(ctx, config)
}
