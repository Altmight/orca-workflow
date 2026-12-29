import { assert, test } from 'orca/testing'
import { deriveMode, presetProfile, type CollaborationProfile } from './collaboration.ts'
import { buildRoleBlueprint, buildCollaborationHierarchy, isWorkingStatus, treeRows, type RoleNode } from './hierarchy.ts'
import { buildWorkbenchData } from './workbench.ts'
import { fromSettings } from './policy.ts'

const team = presetProfile('team')
function blueprint(profile: CollaborationProfile) {
  return buildRoleBlueprint({ profile, mode: deriveMode(profile) })
}

test('team assigns permission, delegation and depth to the actual parent', () => {
  const leader = blueprint(team)
  assert.equal(leader.permissions, '统筹')
  assert.deepEqual(leader.children.map(n => n.role), ['research', 'dev', 'review'])
  const [, dev, review] = leader.children
  assert.equal(dev.delegationTag, 'auto')
  assert.deepEqual(dev.children.map(n => [n.role, n.permissions, n.depth, n.depthLock]),
    [['sub-research', 'RO', 2, 'd=1'], ['helper', 'RO/子RW', 2, 'd=1']])
  assert.deepEqual(review.children.map(n => [n.role, n.permissions, n.depthLock]), [['helper', 'RO', 'd=1']])
  assert.equal(review.children[0].modelLabel, 'DeepSeek-V4.1-Flash')
  assert.equal(review.children[0].fallbackBadge, undefined)
})

test('off, duo, custom and disabled branches stay pruned without changing the profile', () => {
  const off = blueprint({ ...team, enabled: false })
  assert.match(off.label, /Solo/)
  assert.deepEqual(off.children, [])
  const duo = blueprint(presetProfile('duo'))
  assert.deepEqual(duo.children.map(n => [n.role, n.children.length]), [['research', 0], ['dev', 0]])
  const custom: CollaborationProfile = { ...team, preset: 'custom', delegation: 'required',
    roles: { ...team.roles, research: 'none', helper: 'claude' },
    roleModels: { helper: { model: 'small', effort: 'low' } } }
  const [dev, review] = blueprint(custom).children
  assert.equal(dev.delegationTag, 'required')
  assert.deepEqual(dev.children.map(n => n.role), ['helper'])
  assert.deepEqual(review.children.map(n => [n.agent, n.modelLabel, n.effort]), [['claude', 'small', 'low']])
  const forbidden = blueprint({ ...team, delegation: 'forbidden' }).children[1]
  assert.equal(forbidden.delegationTag, undefined)
  assert.deepEqual(forbidden.children.map(n => n.role), ['helper'])
  const disabled = blueprint({ ...custom, roles: { ...team.roles, helper: 'none' } })
  assert.deepEqual(disabled.children.flatMap(n => n.children.map(c => c.role)), ['sub-research'])
  const researchOnly = blueprint({ ...custom, roles: { ...team.roles, dev: 'none', review: 'none' } })
  assert.deepEqual(researchOnly.children.map(n => n.role), ['research'])
  assert.deepEqual(team, presetProfile('team'))
})

const options = { mode: 'team', profile: team } as const
const dev = { role: 'dev', status: 'active', agent: 'codex' }
const helper = { role: 'sub-helper', status: 'active', parent: 'dev', agent: 'dsh' }

function live(agent: string, status = 'working', id = agent) {
  return { id, agent, status, name: '', workspace: 'demo' }
}

function running(node: RoleNode, parent = ''): string[] {
  const role = node.role === 'helper' ? parent + '-helper' : node.role
  return [...(node.active ? [role + ':' + node.activeCount] : []), ...node.children.flatMap(child => running(child, role))]
}

test('only working statuses light the leader when research and helpers share AGY', () => {
  const profile: CollaborationProfile = { ...team, roles: { ...team.roles, research: 'antigravity', helper: 'antigravity' } }
  for (const status of ['working', 'RUNNING', 'busy', 'thinking', 'in_progress', 'in-progress', 'Active', 'streaming']) {
    assert.ok(isWorkingStatus(status))
    const root = buildRoleBlueprint({ ...options, profile, liveAgents: [live('antigravity', status)] })
    assert.deepEqual(running(root), ['leader:1'])
  }
  const idle = ['idle', 'waiting', 'ready', 'done', 'completed', 'stopped', 'exited', 'failed', 'cancelled', 'canceled', '', 'other']
  const liveAgents = idle.map(status => live('antigravity', status))
  assert.deepEqual(running(buildRoleBlueprint({ ...options, profile, liveAgents })), [])
})

test('direct sessions pick one enabled branch per engine and Solo counts every working session', () => {
  const liveAgents = [live('AGY'), live('Codex'), live('codex', 'busy', 'second'), live('DeepSeek'), live('unknown')]
  assert.deepEqual(running(buildRoleBlueprint({ ...options, liveAgents })), ['leader:1', 'research:1', 'dev:2'])
  const profile: CollaborationProfile = { ...team, roles: { ...team.roles, dev: 'dsh', helper: 'claude' } }
  const agents = [live('claude'), live('codex'), live('dsh')]
  assert.deepEqual(running(buildRoleBlueprint({ ...options, profile, liveAgents: agents })), ['dev:1', 'dev-helper:1', 'review:1'])
  assert.deepEqual(running(buildRoleBlueprint({ mode: 'duo', profile, liveAgents: agents })), ['dev:1'])
  assert.deepEqual(running(buildRoleBlueprint({ mode: 'off', profile, liveAgents: agents })), ['leader:3'])
})

test('dispatch matches precede engine counts and exact tasks stay on their own branches', () => {
  const tasks = new Map<string, Record<string, unknown>>([
    ['dev', { ...dev, dispatchId: 'ctx_dev' }],
    ['review', { role: 'review', parent: 'dev', agent: 'codex', status: 'active', dispatchId: 'ctx_review' }],
    ['h', { ...helper, parent: 'review', effectiveAgent: 'codex' }]
  ])
  const liveAgents = [live('codex'), { ...live('codex'), dispatchId: 'ctx_review' }, live('codex', 'running', 'ctx_dev')]
  const hierarchy = buildCollaborationHierarchy({ ...options, tasks, liveAgents })
  assert.deepEqual(running(hierarchy.blueprint), ['dev:1', 'review:1', 'review-helper:1'])
  assert.deepEqual(treeRows(hierarchy.liveRoots).map(row =>
    'node' in row && row.node.kind === 'task' && row.node.status), ['active', 'active', 'active', 'active'])
  const extra = buildRoleBlueprint({ ...options, tasks, liveAgents: [live('codex', 'busy', 'direct'), ...liveAgents] })
  assert.deepEqual(running(extra), ['dev:2', 'review:1', 'review-helper:1'])
  tasks.set('r', { role: 'research', status: 'active', agent: 'deepseek' })
  tasks.set('sub', { role: 'sub-research', parent: 'dev', status: 'active', agent: 'dsh' })
  const more = buildRoleBlueprint({ ...options, tasks, liveAgents: [...liveAgents, live('dsh'), live('DeepSeek')] })
  assert.deepEqual(running(more), ['research:1', 'dev:1', 'sub-research:1', 'review:1', 'review-helper:1'])
})

test('alerts alone do not make the virtual leader run', () => {
  const tasks = new Map([['locked', { ...dev, status: 'frozen' }]])
  assert.equal(buildCollaborationHierarchy({ ...options, tasks }).liveRoots[0].status, 'idle')
})

test('completed history is quiet, alerts survive the cap and counts cover hidden workers', () => {
  const tasks = new Map<string, Record<string, unknown>>()
  tasks.set('dev', { ...dev, status: 'accepted' })
  tasks.set('old', { ...helper, status: 'completed' })
  assert.equal(buildCollaborationHierarchy({ ...options, tasks }).view, 'blueprint')
  tasks.set('dev', { ...dev, latestReview: 'new' })
  tasks.set('previous', { role: 'review', parent: 'dev', status: 'completed', verdict: 'fail' })
  for (let i = 0; i < 7; i++) tasks.set('h' + i, helper)
  tasks.set('new', { role: 'review', parent: 'dev', status: 'completed' })
  tasks.set('locked', { ...helper, status: 'stopped' })
  tasks.set('writer', { ...helper, writable: ['src'], status: 'stopped', helperResult: { outOfScopePaths: ['a', 'b'] } })
  const hierarchy = buildCollaborationHierarchy({ ...options, tasks, frozenIds: new Set(['locked']), runningAgentCount: 3 })
  assert.equal(hierarchy.view, 'live')
  assert.equal(hierarchy.activeTaskCount, 8)
  assert.equal(hierarchy.runningAgentCount, 3)
  const branch = hierarchy.liveRoots[0].children[0]
  assert.equal(branch.children.length, 6)
  assert.equal(branch.children[0].status, 'frozen')
  assert.equal(branch.children[1].permissions, '子路径RW')
  assert.equal(branch.children[1].outOfScopeCount, 2)
  assert.equal(branch.children[2].taskId, 'new')
  assert.equal(branch.children[2].status, 'pending-review')
  assert.equal(hierarchy.pendingReviewCount, 1)
  assert.equal(branch.collapsedCompletedCount, 2)
  assert.equal(branch.overflowChildrenCount, 4)
  const rows = treeRows(hierarchy.liveRoots)
  assert.deepEqual(rows.slice(-2).map(r => 'summary' in r && r.summary), ['+2 已完成', '+4 更多'])
  assert.deepEqual(JSON.parse(JSON.stringify(hierarchy)), hierarchy)
})

test('pending review totals include explicit and folded reviews without inflating active tasks', () => {
  const tasks = new Map<string, Record<string, unknown>>([['dev', dev]])
  for (let i = 0; i < 7; i++) tasks.set('r' + i, { role: 'review', parent: 'dev', status: 'pending-review' })
  tasks.set('running', { role: 'review', parent: 'dev', status: 'active' })
  const hierarchy = buildCollaborationHierarchy({ ...options, tasks })
  assert.equal(hierarchy.liveRoots[0].children[0].overflowChildrenCount, 2)
  assert.equal(hierarchy.activeTaskCount, 2)
  assert.equal(hierarchy.pendingReviewCount, 8)
})

test('nested review helper follows the effective route and never prints generated identifiers', () => {
  const uuid = '01234567-89ab-cdef-0123-456789abcdef'
  const tasks = new Map<string, Record<string, unknown>>([
    [uuid, { ...dev, goal: '支付' }],
    ['review', { role: 'review', status: 'active', parent: uuid, goal: 'Independently review ' + uuid }],
    ['h', { ...helper, parent: 'review', helperUses: 2, goal: '检查 ' + uuid, fallbackUsed: true,
      effectiveAgent: 'codex', effectiveModel: 'gpt-6-luna', effort: 'high' }]
  ])
  const hierarchy = buildCollaborationHierarchy({ ...options, tasks })
  assert.equal(hierarchy.pendingReviewCount, 1)
  const h = hierarchy.liveRoots[0].children[0].children[0].children[0]
  assert.equal(h.depth, 3)
  assert.equal(h.depthLock, 'd=1')
  assert.equal(h.reused, true)
  assert.equal(h.permissions, 'RO')
  assert.equal(h.agent, 'codex')
  assert.equal(h.modelLabel, 'gpt-6-luna')
  assert.equal(h.effort, 'high')
  assert.ok(h.fallbackBadge)
  assert.equal(hierarchy.blueprint.children[1].children[1].fallbackBadge, undefined)
  assert.equal(hierarchy.blueprint.children[2].children[0].fallbackBadge, h.fallbackBadge)
  for (const row of treeRows(hierarchy.liveRoots)) {
    if ('node' in row && row.node.kind === 'task') assert.equal(row.node.shortLabel.includes(uuid), false)
  }
})

test('a bot owns its children across projects and a path uses overlap without sibling prefixes', () => {
  const tasks = {
    dev: { ...dev, workspace: '/a', collaborationBot: 'lead', pendingGateId: 'pending' },
    helper: { ...helper, workspace: '/a' },
    other: { ...dev, workspace: '/ab', collaborationBot: 'scholar' }
  }
  const config = fromSettings()
  const bot = buildWorkbenchData({ tasks }, config, { displayName: 'lead', bot: 'lead' })
  const nested = buildWorkbenchData({ tasks }, config, { displayName: 'src', path: '/a/src' })
  for (const data of [bot, nested]) {
    assert.equal(data.hierarchy.activeTaskCount, 2)
    assert.equal(data.hierarchy.liveRoots[0].children[0].status, 'gated')
    assert.equal(data.hierarchy.liveRoots[0].children[0].children[0].taskId, 'helper')
  }
})
