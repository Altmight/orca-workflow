import { defineCheck } from 'orca/testing'
import { applyRoleChange, normalizeProfile, presetProfile, type CollaborationProfile } from './collaboration'

const team = presetProfile('team')
const duo = presetProfile('duo')
const custom = normalizeProfile({
  ...team, preset: 'custom', collaborators: ['antigravity', 'codex'],
  roles: { leader: 'codex', dev: 'antigravity', review: 'codex', research: 'antigravity' }, delegation: 'required'
})

function scenario(global: CollaborationProfile, override?: CollaborationProfile, focused = true, example = false) {
  const workspaceId = 'demo-' + (override?.preset ?? global.preset) + '-' + global.enabled
  const at = '2026-12-27T02:05:00.000Z'
  const task = { workspace: workspaceId, cwd: '/repo', role: 'dev', mode: 'team', agent: 'codex',
    status: 'active', createdAt: at, updatedAt: at, rev: 1, maxRework: 2, reworkUsed: 2 }
  const state = {
    tasks: {
      checkout: { ...task, pendingGateId: 'gate_checkout', gateId: 'gate_native', recipe: 'node-cli',
        orcaTaskId: 'task_checkout', deps: ['metrics'], orcaDeps: ['task_metrics'], summary: '修复订单重试',
        verifyResult: { ok: false, at, exitCode: 1, summary: 'Retry test failed' } },
      docs: { ...task, status: 'FROZEN', workspace: '/docs' },
      review: { ...task, role: 'review', parent: 'checkout', status: 'completed', verdict: 'fail' },
      metrics: { ...task, role: 'research', agent: 'dsh', reworkUsed: 0 }
    },
    frozen: { '/docs': ['docs'] },
    audit: [{ at, action: 'freeze', task: 'docs', reason: '无法确认代理退出' },
      { at, action: 'gate-required', task: 'checkout', reason: 'gate_checkout' }]
  }
  return {
    storage: {
      __triadCheckMemoryOnly: true,
      __triadCheckState: example ? state : null,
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

const selected: CollaborationProfile = {
  ...custom, roleModels: {
    leader: { model: 'gpt-6.3-astra', effort: 'high' }, dev: { model: 'orchestrator' },
    review: { model: 'fast', effort: 'low' }, research: { model: 'gemini-4-neon', effort: 'low' }
  }
}

export default defineCheck({
  defaultTeam: scenario(team),
  workspaceOverrideDuo: scenario(team, duo),
  collaborationOff: scenario(presetProfile('team', false)),
  customCollaborators: scenario(team, custom),
  selectedModelsAndGates: scenario(team, selected, true, true),
  roleModelPickers: {
    ...scenario(team, selected),
    persisted: { workspace: { workbenchTab: 'collaboration' } }
  },
  customRoleStatusSync: scenario(team, applyRoleChange(team, 'research', 'codex')),
  activeGateAndFrozen: scenario(team, undefined, true, true),
  noWorkspace: scenario(team, undefined, false)
})
