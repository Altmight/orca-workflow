import type { Bot } from './policy'
import type { CollaborationProfile, CollaboratorId, Mode, ResolvedCollaboration } from './collaboration'

export type FocusedWorkspaceInfo = {
  workspaceId?: string
  displayName: string
  branch?: string | null
  path?: string | null
  key?: string | null
  bot?: 'lead' | 'scholar' | null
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
export type WorkbenchTask = {
  id: string
  parent?: string
  role: string
  agent: string
  mode: string
  status: string
  workspace: string
  cwd: string
  rev: number
  reworkUsed: number
  maxRework: number
  pendingGateId?: string
  gateId?: string
  recipe?: string
  orcaTaskId?: string
  deps?: string[]
  orcaDeps?: string[]
  verdict?: string
  summary: string
  verifyResult?: { ok: boolean; exitCode: number | null; summary: string; at: string }
  reworkHistoryCount: number
  updatedAt: string
  createdAt: string
  isCurrentWorkspace: boolean
}
export type PendingGateInfo = Pick<WorkbenchTask, 'workspace' | 'rev' | 'reworkUsed' | 'maxRework' | 'summary'> &
  { taskId: string; gateId: string; orcaGateId?: string }
export type FrozenLockInfo = { id: string; workspace: string; reason: string; at: string }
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
export type SyncOrcaExpectedChange = { bot: Bot; current: string; desired: CollaboratorId }
export type SyncOrcaChanges = [SyncOrcaExpectedChange, ...SyncOrcaExpectedChange[]]
export type SyncOrcaPreview = {
  text?: string
  dryRun: boolean
  bots: (Comparison & { bot: Bot; applied: boolean })[]
  globalDefaultAgent: Comparison & { writable: false }
}
export type ActionRequest =
  | { action: 'sync'; workspace?: string }
  | { action: 'sync-orca'; bot?: Bot; apply?: false; expectedChanges?: never }
  | { action: 'sync-orca'; bot?: Bot; apply: true; expectedChanges: SyncOrcaChanges }
  | { action: 'authorize-rework'; taskId: string; gateId: string; reason: string }
  | { action: 'unfreeze'; taskId: string; reason: string }
  | { action: 'stop'; taskId: string; reason?: string }
  | { action: 'probe-models'; workspace?: string }
export type PanelStateSnapshot = {
  focusedWorkspace: FocusedWorkspaceInfo | null
  global: CollaborationProfile
  workspaceOverride: CollaborationProfile | null
  effective: ResolvedCollaboration
  runtime: { activeAgents: number; activeTasks: number; pendingReviews: number; frozenLocks: number; pendingGates: number }
  tasks: WorkbenchTask[]
  gates: PendingGateInfo[]
  frozenItems: FrozenLockInfo[]
  workspaceMatrix: WorkspaceMatrixRow[]
  agentModels: AgentModelsState
  syncOrca?: SyncOrcaPreview | null
}
export type Scope = 'global' | 'workspace'
type Target = { scope: Scope; workspaceKey?: string }

declare module 'orca' {
  interface PluginRequests {
    'triad.models.probe': { input: { workspace?: string; force?: boolean }; output: PanelStateSnapshot }
    'triad.action.run': {
      input: ActionRequest
      output: { snapshot: PanelStateSnapshot; output: Record<string, unknown>; message: string }
    }
    'triad.state.get': { input?: Record<string, never>; output: PanelStateSnapshot }
    'triad.config.save': { input: Target & { profile: CollaborationProfile }; output: PanelStateSnapshot }
    'triad.workspace.reset': { input: { workspaceKey?: string }; output: PanelStateSnapshot }
    'triad.mode.set': { input: Target & { mode: Mode }; output: PanelStateSnapshot }
  }
  interface PluginPanelEvents {
    'triad.state.changed': PanelStateSnapshot
  }
}
