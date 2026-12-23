import type { HostObservable, PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolboxState, Tab } from '../client/model.ts'
import type { InstallerClientApi, SkillsClientApi } from '../client/remote.ts'
import type { EmailApi, McpApi, TpcoworkHubApi, TpcoworkHubSkill, SkillItem, TeamItem, SelectionDraft } from '../contracts/index.ts'

export type UiActions = {
  refresh(): Promise<void>
  retryInitialization(): Promise<void>
  refreshSkills(): Promise<void>
  refreshMcp(): Promise<void>
  setTab(tab: Tab): void
  consumePendingStoreSkill(): void
  consumePendingLocalSkill(): void
  skillDetail: SkillsClientApi['detail']
  skillEnable: SkillsClientApi['setEnabled']
  skillRemove: SkillsClientApi['remove']
  skillCheck: SkillsClientApi['checkReadiness']
  callSetup: SkillsClientApi['callSetup']
  saveCallSetup: SkillsClientApi['saveCallSetup']
  emailGetConfig: EmailApi['getConfig']
  emailSaveConfig: EmailApi['saveConfig']
  emailClearConfig: EmailApi['clearConfig']
  emailTestConnection: EmailApi['testConnection']
  prepareImport: InstallerClientApi['prepareLocalImport']
  prepareSkillArchive(file: File): Promise<{ importId: string; name: string }>
  pickSkillDirectory(): Promise<string | null>
  openSkillDirectory(path: string): Promise<void>
  prepareManualSkill: InstallerClientApi['prepareSkill']
  skillInstall: InstallerClientApi['install']
  mcpDefinition: McpApi['definition']
  mcpInventory: McpApi['inventory']
  mcpImport: McpApi['importDefinitions']
  mcpProbeDraft: McpApi['probeDraft']
  mcpCreate: McpApi['create']
  mcpUpdate: McpApi['update']
  mcpRemove: McpApi['remove']
  mcpEnable: McpApi['setEnabled']
  mcpProbe: McpApi['probe']
  hubAccount: TpcoworkHubApi['account']
  hubLogin: TpcoworkHubApi['login']
  hubLogout: TpcoworkHubApi['logout']
  hubList: TpcoworkHubApi['list']
  hubPopular: TpcoworkHubApi['popular']
  hubDetail: TpcoworkHubApi['detail']
  hubInstall: TpcoworkHubApi['install']
  hubPublish: TpcoworkHubApi['publish']
  prepareTeam(team: TeamItem, prompt: string): void
  prepareSkill(prompt: string): void
  openStoreTab(): void
  openStoreSkill(skill: TpcoworkHubSkill): void
  useInstalledSkill(skill: SkillItem): { started: boolean }
  loadChoice(sessionId: string, confirm?: boolean): Promise<void>
  choose(sessionId: string, patch: Partial<Pick<SelectionDraft, 'team' | 'skillIds' | 'mcpIds'>>): void
}
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.brand.actions': { kind: 'list'; scope: 'root'; owner: { children?: never } }
  }
}

export type UiInjected = UiActions & { hooks: { toolbox: HostObservable<ToolboxState> } }
export type PageProps = PropsRuntime<'main'> & PropsLocale<'tpcowork.toolbox'> & PropsHooks<UiInjected['hooks']> & UiActions
export type ChoiceDockProps = PropsRuntime<'conversation.input.selection'> & PropsLocale<'tpcowork.toolbox'> & PropsHooks<UiInjected['hooks']> & UiActions
export type HotSkillsProps = PropsRuntime<'sidebar.brand.actions'> & PropsLocale<'tpcowork.toolbox'> & PropsHooks<UiInjected['hooks']> & UiActions
export type T = PageProps['t']
