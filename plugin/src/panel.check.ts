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
  const task = { workspace: workspaceId, role: 'dev', status: 'active' }
  const state = {
    tasks: {
      checkout: { ...task, id: 'checkout', pendingGateId: 'gate_checkout', gateId: 'native_checkout',
        goal: '修复订单重试', reworkUsed: 2, maxRework: 2, latestReview: 'review', children: ['failed', 'review'] },
      failed: { ...task, role: 'review', parent: 'checkout', status: 'completed', verdict: 'fail', summary: '重试时重复扣款' },
      docs: { ...task, status: 'FROZEN' },
      review: { ...task, role: 'review', parent: 'checkout', dispatchId:'ctx_review' },
      helper: { ...task, role: 'sub-helper', parent: 'review', goal: '检查重试', helperUses: 2, status: override ? 'active' : 'completed',
        dispatchId:'ctx_helper', fallbackUsed: true, effectiveAgent: 'codex', effectiveModel: 'gpt-6-luna' },
      writer: { ...task, role: 'sub-helper', parent: 'checkout', goal: '补充测试', writable: ['tests'],
        agent: 'dsh', model: 'deepseek-flash', status: 'stopped', helperResult: { outOfScopePaths: ['other'] } },
      metrics: { ...task, role: 'research',dispatchId:'ctx_metrics' },
      metrics2: { ...task, role: 'research',dispatchId:'ctx_metrics2',workspace:override ? workspaceId : 'other' },
      other: { ...task, workspace: 'different', pendingGateId: 'unrelated' }
    },
    frozen: { [workspaceId]: ['docs'] },
    audit: [{ action: 'freeze', task: 'docs', reason: '无法确认代理退出' }]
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
      'agents.list': { agents: focused ? example && override ?
        ['ctx_review','ctx_helper','ctx_metrics','ctx_metrics2'].map(terminalId => ({
          terminalId,title:'Worker',agent:'codex',state:'working' as const,stateStartedAt:1
        })) : [
        { terminalId: 'dev', title: 'Dev', agent: (override ?? global).roles.dev,
          state: override?.preset === 'duo' ? 'waiting' : 'working', stateStartedAt: 1 }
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
  roleModelPickers: scenario(team, selected),
  customRoleStatusSync: scenario(team, applyRoleChange(applyRoleChange(team, 'research', 'codex'), 'helper', 'codex')),
  activeGateAndFrozen: scenario(team, undefined, true, true),
  noWorkspace: scenario(team, undefined, false)
})
