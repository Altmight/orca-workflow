import { defineCheck } from 'orca/testing'
import { normalizeProfile, presetProfile, type CollaborationProfile } from './collaboration'

const team = presetProfile('team')
const duo = presetProfile('duo')
const custom = normalizeProfile({
  ...team, preset: 'custom', collaborators: ['antigravity', 'codex'],
  roles: { leader: 'codex', dev: 'antigravity', review: 'codex', research: 'antigravity' }, delegation: 'required'
})

function scenario(global: CollaborationProfile, override?: CollaborationProfile, focused = true) {
  const workspaceId = 'demo-' + (override?.preset ?? global.preset) + '-' + global.enabled
  return {
    storage: {
      __triadCheckMemoryOnly: true,
      collaborationConfig: { version: 1, global, workspaces: override ? { [workspaceId]: override } : {} }
    },
    results: {
      'workspace.readContext': focused ? { workspaceId, displayName: 'Elephantfish', branch: 'main', terminals: [] } : null,
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: focused ? [
        { terminalId: 'dev', title: 'Dev', agent: (override ?? global).roles.dev, state: 'working', stateStartedAt: 1 }
      ] : [] },
      'statusBar.update': { ok: true }
    }
  }
}

export default defineCheck({
  defaultTeam: scenario(team),
  workspaceOverrideDuo: scenario(team, duo),
  collaborationOff: scenario(presetProfile('team', false)),
  customCollaborators: scenario(team, custom),
  noWorkspace: scenario(team, undefined, false)
})
