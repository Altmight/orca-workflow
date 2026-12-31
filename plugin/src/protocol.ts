import type { Bot } from './policy'
import type { SidebarHierarchy } from './activity'
import type { CollaborationProfile, CollaboratorId, Mode, Role, ResolvedCollaboration } from './collaboration'

export type FocusedWorkspaceInfo = {
  workspaceId?: string
  displayName: string
  branch?: string | null
  path?: string | null
  key?: string | null
  bot?: 'lead' | 'scholar' | null
  leaderBot?: Bot
  leaderScope?: string
  workspaceBinding?: string
  scopeConflict?: boolean
}
export type AgentModelOption = {
  id: string
  label: string
  description?: string
  isDefault: boolean
  efforts: { value: string; label: string }[]
  defaultEffort?: string
}
export type AgentModelCatalog = {
  agent: CollaboratorId
  models: AgentModelOption[]
  error?: string
  modelsDifferByWorkspace?: boolean
}
export type AgentModelsState = {
  status: 'idle' | 'loading' | 'ready' | 'error'
  agents: Partial<Record<CollaboratorId, AgentModelCatalog>>
  fetchedAt?: string
  error?: string
}
export type LiveAgent = { id: string; name: string; agent: string; status: string; workspace: string; dispatchId?: string; terminalId?: string }
export type WorkflowNotice = { id: string; reason: string }
export type WorkspaceMatrixRow = {
  key: string
  label: string
  kind: 'bot' | 'workspace'
  mode: Mode
  preset: CollaborationProfile['preset']
  enabled: boolean
  rolesSummary: string
  source: ResolvedCollaboration['source']
  isFocused: boolean
}
type Comparison = {
  current: string | null
  desired: string | null
  status: 'in_sync' | 'drift' | 'missing' | 'skipped' | 'synced'
}
export type SyncOrcaExpectedChange = { bot: Bot; current: string; desired: CollaboratorId; model?: string; effort?: string }
export type SyncOrcaChanges = [SyncOrcaExpectedChange, ...SyncOrcaExpectedChange[]]
export type SyncOrcaPreview = {
  text?: string
  dryRun: boolean
  bots: (Comparison & { bot: Bot; applied: boolean; model?: string; effort?: string
    optionsReadback?: 'verified' | 'unavailable'; appliedModel?: string })[]
  globalDefaultAgent: Comparison & { writable: false }
}
export type ActionRequest =
  | { action: 'sync-orca'; bot?: Bot; apply?: false; expectedChanges?: never }
  | { action: 'sync-orca'; bot?: Bot; apply: true; expectedChanges: SyncOrcaChanges; leaderOptions?: true
      expectedHome?: string; expectedWorkspaceId?: string }
  | { action: 'probe-models'; workspace?: string; agent?: CollaboratorId }
export type PanelStateSnapshot = {
  focusedWorkspace: FocusedWorkspaceInfo | null
  global: CollaborationProfile
  workspaceOverride: CollaborationProfile | null
  effective: ResolvedCollaboration
  hierarchy: SidebarHierarchy
  runtime: { activeAgents: number; activeTasks: number; pendingReviews: number; frozenLocks: number; pendingGates: number }
  agents: LiveAgent[]
  totalAgents: number
  agentsAvailable?: boolean
  roleActivity: Partial<Record<Role, number>>
  gates: WorkflowNotice[]
  frozenItems: WorkflowNotice[]
  workflowAvailable: boolean
  warnings: string[]
  workspaceMatrix: WorkspaceMatrixRow[]
  agentModels: AgentModelsState
  syncOrca?: SyncOrcaPreview | null
  leaderSync?: { bot: Bot; message: string; retry: boolean }
}
export type Scope = 'global' | 'workspace'
export type LeaderGuard = { bot: Bot; leaderScope: string; base: CollaborationProfile; inherited?: CollaborationProfile }
type WorkspaceEdit = { workspaceKey?: string; workspaceBinding?: string; leaderGuard?: LeaderGuard }
type Target = WorkspaceEdit & { scope: Scope }

declare module 'orca' {
  interface PluginRequests {
    'triad.models.probe': { input: { workspace?: string; force?: boolean }; output: PanelStateSnapshot }
    'triad.action.run': {
      input: ActionRequest & { workspaceBinding?: string }
      output: { snapshot: PanelStateSnapshot; output: Record<string, unknown>; message: string }
    }
    'triad.state.get': { input?: Record<string, never>; output: PanelStateSnapshot }
    'triad.config.save': { input: Target & { profile: CollaborationProfile }; output: PanelStateSnapshot }
    'triad.workspace.reset': { input: WorkspaceEdit; output: PanelStateSnapshot }
    'triad.leader.retry': { input: LeaderGuard & { workspaceKey: string }; output: PanelStateSnapshot }
    'triad.mode.set': { input: Target & { mode: Mode }; output: PanelStateSnapshot }
  }
  interface PluginPanelEvents {
    'triad.state.changed': PanelStateSnapshot
  }
}
