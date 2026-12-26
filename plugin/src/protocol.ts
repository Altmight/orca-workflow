import type { CollaborationProfile, Mode, ResolvedCollaboration } from './collaboration'

export type FocusedWorkspaceInfo = {
  workspaceId?: string
  displayName: string
  branch?: string | null
  path?: string | null
  key?: string | null
  bot?: 'lead' | 'scholar' | null
}
export type PanelStateSnapshot = {
  focusedWorkspace: FocusedWorkspaceInfo | null
  global: CollaborationProfile
  workspaceOverride: CollaborationProfile | null
  effective: ResolvedCollaboration
  runtime: { activeAgents: number; activeTasks: number; pendingReviews: number }
}
export type Scope = 'global' | 'workspace'
type Target = { scope: Scope; workspaceKey?: string }

declare module 'orca' {
  interface PluginRequests {
    'triad.state.get': { input?: Record<string, never>; output: PanelStateSnapshot }
    'triad.config.save': { input: Target & { profile: CollaborationProfile }; output: PanelStateSnapshot }
    'triad.workspace.reset': { input: { workspaceKey?: string }; output: PanelStateSnapshot }
    'triad.mode.set': { input: Target & { mode: Mode }; output: PanelStateSnapshot }
  }
  interface PluginPanelEvents {
    'triad.state.changed': PanelStateSnapshot
  }
}
