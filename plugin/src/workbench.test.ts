import { assert, test } from 'orca/testing'
import { applyRoleChange, presetProfile } from './collaboration.ts'
import { fromSettings } from './policy.ts'
import { normalizeRuntimeConfig } from './config.ts'
import { buildWorkbenchData, formatRoleChain, pathsOverlap, summarizeAgents, validateActionRequest } from './workbench.ts'

const team = presetProfile('team')
const duo = presetProfile('duo')
const focus = { key: '/work', workspaceId: 'w', displayName: 'Current' }
const at = '2026-11-01T00:00:00Z'

test('counts only local activity and de-duplicates frozen paths, including orphaned locks', () => {
  const data = buildWorkbenchData({
    tasks: {
      done: { status: 'accepted', workspace: '/work' },
      dev: { role: 'dev', status: 'active', workspace: '/work', pendingGateId: 'g', lastReworkPacket: { summary: 'fix' } },
      review: { role: 'review', status: 'active', cwd: '/work' },
      blocked: { status: 'FROZEN', workspace: '/work' }, legacy: { status: 'frozen', workspace: 'w' },
      elsewhere: { status: 'active', workspace: '/other', pendingGateId: 'hidden' }
    },
    frozen: { '/work': ['blocked'], '/work/child': ['blocked', 'orphan'], '/other': ['external'] },
    audit: [{ at, task: 'blocked', action: 'freeze', reason: 'uncertain exit' },
      { action: 'sync', task: 'blocked', reason: 'done' }]
  }, fromSettings(), focus)
  assert.deepEqual(data.runtimeCounts, { activeTasks: 2, pendingReviews: 1, pendingGates: 1, frozenLocks: 3 })
  assert.deepEqual(data.roleActivity, { dev: 1, review: 1 })
  assert.deepEqual(data.gates, [{ id: 'dev', reason: 'fix' }])
  assert.deepEqual(data.frozenItems[0], { id: 'blocked', reason: 'uncertain exit' })
})

const checkout = { id: 'checkout', status: 'active', workspace: '/work', role: 'dev' }

for (const [kind, frozen] of [
  ['task ID', { checkout: ['checkout'] }],
  ['task ID with no values', { checkout: [] }],
  ['opaque key', { 'opaque-key': ['checkout'] }],
  ['non-overlapping path referencing a local task', { '/elsewhere': ['checkout'] }]
] as const) {
  test(`detects a local active task frozen by ${kind}`, () => {
    const data = buildWorkbenchData({
      tasks: { checkout }, frozen,
      audit: [{ action: 'freeze', task: 'checkout', reason: 'worker still running' }]
    }, fromSettings(), focus)
    assert.equal(data.runtimeCounts.activeTasks, 1)
    assert.equal(data.runtimeCounts.frozenLocks, 1)
    assert.deepEqual(data.frozenItems, [{ id: 'checkout', reason: 'worker still running' }])
  })
}

test('a freeze can reference a completed task scoped only by cwd and record its reason against the lock key', () => {
  const data = buildWorkbenchData({
    tasks: { stored: { ...checkout, workspace: '/elsewhere', cwd: '/work/sub', status: 'completed' } },
    frozen: { 'opaque-key': ['checkout'] },
    audit: [
      { action: 'freeze', task: 'opaque-key', reason: 'obsolete' },
      { action: 'freeze', task: 'opaque-key', reason: 'uncertain exit' },
      { action: 'sync', task: 'checkout', reason: 'unrelated' }
    ]
  }, fromSettings(), focus)
  assert.equal(data.runtimeCounts.activeTasks, 0)
  assert.deepEqual(data.frozenItems, [{ id: 'checkout', reason: 'uncertain exit' }])
})

test('status-only freezes are local and unrelated paths, task keys and references stay hidden', () => {
  for (const status of ['FROZEN', 'frozen']) {
    const data = buildWorkbenchData({
      tasks: { checkout: { ...checkout, status, note: 'verify exit' }, remote: { workspace: '/work-2', status } },
      frozen: { '/work-2': ['elsewhere'], remote: ['remote'], opaque: ['remote'] }
    }, fromSettings(), focus)
    assert.equal(data.runtimeCounts.frozenLocks, 1)
    assert.deepEqual(data.frozenItems, [{ id: 'checkout', reason: 'verify exit' }])
  }
})

test('orphaned workspace locks retain their reasons and normalized path duplicates count once', () => {
  const data = buildWorkbenchData({
    frozen: { 'D:/Work': ['old-deleted-task'], 'd:/work/.': ['old-deleted-task'], 'D:/Work/sub': [], 'd:/work/sub/': [] },
    audit: [{ action: 'freeze', task: 'D:/WORK/', reason: 'dispatch lost' }]
  }, fromSettings(), { path: 'd:/work', displayName: 'work' })
  assert.equal(data.runtimeCounts.frozenLocks, 2)
  assert.deepEqual(data.frozenItems[0], { id: 'old-deleted-task', reason: 'dispatch lost' })
})

test('task status, task key and multiple path aliases share one bounded freeze notice per task', () => {
  const data = buildWorkbenchData({
    tasks: { checkout: { ...checkout, status: 'FROZEN' } },
    frozen: { checkout: ['checkout'], '/work': ['checkout', 'checkout'], opaque: ['checkout'],
      '/work/sub': Array.from({ length: 1000 }, (_, i) => 'orphan-' + i) },
    audit: [{ action: 'freeze', task: 'opaque', reason: 'x'.repeat(2000) }]
  }, fromSettings(), focus)
  assert.equal(data.runtimeCounts.frozenLocks, 1001)
  assert.equal(data.frozenItems.length, 3)
  assert.deepEqual(data.frozenItems[0], { id: 'checkout', reason: 'x'.repeat(119) + '…' })
  assert.ok(JSON.stringify(data).length < 2048)
})

const gatedDev = {
  id: 'checkout', role: 'dev', status: 'active', workspace: '/work', cwd: '/work/src',
  goal: 'ORIGINAL GOAL '.repeat(100), reworkUsed: 2, maxRework: 2,
  pendingGateId: 'gate_local', gateId: 'native-42', latestReview: 'r2', children: ['r1', 'r2']
}
const failedReview = { role: 'review', parent: 'checkout', status: 'completed', verdict: 'fail' }
const gateEvent = { task: 'checkout', action: 'gate-required', reason: 'gate_local', at }

function notice(dev: Record<string, unknown>, reviews = {}, audit: unknown[] = [gateEvent]) {
  const data = buildWorkbenchData({ tasks: { checkout: dev, ...reviews }, audit }, fromSettings(), focus)
  assert.equal(data.runtimeCounts.pendingGates, 1)
  assert.equal(data.gates[0].id, 'checkout')
  assert.equal(JSON.stringify(data.gates).includes('ORIGINAL GOAL'), false)
  return data.gates[0].reason
}

test('stopped tasks with legacy gate IDs do not show a pending gate', () => {
  const data = buildWorkbenchData({ tasks: { checkout: { ...gatedDev, status:'stopped' } } }, fromSettings(), focus)
  assert.equal(data.runtimeCounts.pendingGates,0)
  assert.deepEqual(data.gates,[])
})

test('CLI rework exhaustion shows the linked failed review and limit, never the original dev goal', () => {
  const dev = { ...gatedDev, lastReworkPacket: { summary: 'earlier attempt' } }
  const reviews = {
    r1: { ...failedReview, id: 'r1', summary: 'older review' },
    r2: { ...failedReview, id: 'r2', summary: '  重试时\n重复扣款  ' }
  }
  assert.equal(notice(dev, reviews, [
    { task: 'checkout', action: 'finish-fail', reason: 'audit excerpt', at }, gateEvent
  ]), '已达返工上限 (2/2)：重试时 重复扣款')
  assert.equal(notice(dev, { r2: { ...failedReview, summary: ' ' } }), '已达返工上限 (2/2)：fail')
  assert.equal(notice(gatedDev), '已达返工上限 (2/2)')
  assert.equal(notice({ ...gatedDev, reworkUsed: 0, maxRework: 0 }), '已达返工上限 (0/0)')
  assert.equal(notice({ ...gatedDev, reworkUsed: 3 }), '已达返工上限 (3/2)')
})

test('missing or stale latest review falls back to the newest linked failed or blocked review child', () => {
  const dev = { ...gatedDev, children: ['r1', 'blocked', 'passed', 'unrelated', 'research', 'r2', null] }
  const reviews = {
    r1: { ...failedReview, summary: 'first failure' },
    blocked: { ...failedReview, verdict: 'blocked', summary: '缺少验收数据' },
    passed: { ...failedReview, verdict: 'pass', summary: 'passed' },
    unrelated: { ...failedReview, parent: 'other', summary: 'another task' },
    research: { ...failedReview, role: 'research', summary: 'unrelated research' },
    r2: { ...failedReview, status: 'stale', summary: 'stale result' }
  }
  assert.equal(notice(dev, reviews), '已达返工上限 (2/2)：缺少验收数据')
  assert.equal(notice({ ...dev, latestReview: 'r1' }, reviews), '已达返工上限 (2/2)：first failure')
})

test('gate detail prefers packet fields then the latest relevant audit text and skips bare gate IDs', () => {
  const dev = { ...gatedDev, reworkUsed: 1 }
  const audit = [
    { task: 'checkout', action: 'finish-fail', reason: '测试失败' },
    { task: 'other', action: 'human-gate', summary: 'unrelated' },
    { task: 'checkout', action: 'sync', reason: 'sync done' },
    { task: 'checkout', action: 'gate-create', reason: 'native-42' }, gateEvent
  ]
  const lastReworkPacket = { gateReason: '  验证失败  ', summary: '校验未通过' }
  assert.equal(notice({ ...dev, lastReworkPacket }, {}, audit), '验证失败')
  assert.equal(notice({ ...dev, lastReworkPacket: { ...lastReworkPacket, gateReason: ' ' } }, {}, audit), '校验未通过')
  assert.equal(notice(dev, {}, audit), '测试失败')
  for (const [action, field] of [['human_gate', 'note'], ['human-gate', 'reason'], ['gate-create', 'summary'],
    ['finish-blocked', 'detail']]) {
    assert.equal(notice(dev, {}, [...audit, { task: 'checkout', action, [field]: '  新原因  ' }]), '新原因')
  }
  assert.equal(notice(dev), '需要 Leader 处理人工门禁')
  assert.equal(notice({ workspace: '/work', pendingGateId: 'gate_local' }), '需要 Leader 处理人工门禁')
})

test('long review summaries keep the rework prefix and truncate without breaking a surrogate pair', () => {
  const prefix = '已达返工上限 (2/2)：'
  const text = 'x'.repeat(118 - prefix.length)
  const reason = notice(gatedDev, { r2: { ...failedReview, summary: text + '🚧'.repeat(100) } })
  assert.equal(reason, prefix + text + '…')
  assert.ok(reason.length <= 120)
})

test('large histories and long details produce a bounded summary', () => {
  const tasks = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [i, {
    status: 'active', workspace: '/work', role: 'sub-research', pendingGateId: 'gate',
    lastReworkPacket: { summary: 'x'.repeat(2000) }
  }]))
  const data = buildWorkbenchData({ tasks }, fromSettings(), focus)
  assert.equal(data.runtimeCounts.pendingGates, 1000)
  assert.equal(data.roleActivity.research, 1000)
  assert.equal(data.gates.length, 3)
  assert.match(data.gates[0].reason, /…$/)
  const { hierarchy, ...summary } = data
  assert.ok(JSON.stringify(summary).length < 2048)
  assert.deepEqual(hierarchy.liveRoots, [])
  assert.equal(hierarchy.unassignedCount,1000)
  assert.ok(JSON.stringify(hierarchy).length < 4096)
  assert.equal(buildWorkbenchData({ tasks }, fromSettings(), null).runtimeCounts.activeTasks, 0)
})

test('live agents tolerate variants and malformed entries and cap details after filtering', () => {
  const data = summarizeAgents([null, {}, { agent: {}, id: 1 }, { name: 'gone', status: 'done' },
    { name: 'other', workspaceId: 'other' }, { id: 'dev', displayName: 'Coding', type: 'codex', status: 'working', workspace: { id: 'w' } },
    ...Array.from({ length: 5 }, (_, i) => ({ terminalId: String(i), title: 'Probe', agent: 'dsh', state: 'idle' }))
  ], focus)
  assert.equal(data.totalAgents, 6)
  assert.equal(data.activeAgents, 1)
  assert.equal(data.agents.length, 4)
  assert.deepEqual(data.agents[0], { id: 'dev', name: 'Coding', agent: 'codex', status: 'working', workspace: 'w' })
  assert.equal(summarizeAgents([{ task: { title: 'Research' }, state: 'waiting' }], focus).agents[0].name, 'Research')
  assert.equal(summarizeAgents({}, null).totalAgents, 0)
})

test('attribution uses focused agents beyond the four displayed rows and preserves dispatch identity', () => {
  const { agents, liveAgents } = summarizeAgents([
    ...Array.from({ length: 4 }, (_, i) => ({ terminalId: String(i), agent: 'codex', state: 'idle' })),
    { agent: 'antigravity', state: 'working', workspaceId: 'other' },
    { agent: 'antigravity', state: 'thinking', workspaceId: 'w' },
    { agent: 'codex', state: 'running', workspacePath: '/work', task: { dispatchId: 'ctx_review' } }
  ], focus)
  assert.equal(agents.length, 4)
  assert.equal(liveAgents.length, 6)
  assert.equal(liveAgents[5].dispatchId, 'ctx_review')
  const tasks = { review: { workspace: 'w', role: 'review', status: 'active', dispatchId: 'ctx_review' } }
  const { blueprint } = buildWorkbenchData({ tasks }, fromSettings(), focus, [],
    { mode: 'team', profile: team, liveAgents }).hierarchy
  assert.equal(blueprint.activeCount, 0)
  assert.deepEqual(blueprint.children.map(child => child.active), [false, false, true])
})

test('workspace matrix resolves physical bot aliases, overrides, inherited focus and display labels', () => {
  const config = fromSettings({ defaultWorkspaceMode: 'team' })
  config.workspacePaths = { lead: '/bots/lead', w: '/work' }
  config.collaboration = { version: 1, global: team, workspaces: { '/bots/lead': duo, '/repo': duo } }
  config.botOverrides.lead = 'duo'
  const { workspaceMatrix: rows } = buildWorkbenchData({}, config, focus, [{ id: 'r', path: '/repo', name: 'Docs' }])
  assert.deepEqual(rows.map(r => r.label), ['lead', 'scholar', 'Docs', 'Current'])
  assert.deepEqual(rows.map(r => r.mode), ['duo', 'team', 'duo', 'team'])
  assert.deepEqual(rows.map(r => r.source), ['workspace', 'global', 'workspace', 'global'])
  assert.equal(rows[3].isFocused, true)
  assert.equal(rows[0].rolesSummary, 'AGY(领袖) → DSH(开发/调研/轻量执行)')
  assert.equal(buildWorkbenchData({}, config, { ...focus, workspaceId:'lead', key: '/bots/lead', bot: 'lead' }).workspaceMatrix[0].isFocused, true)
  assert.deepEqual(buildWorkbenchData({}, config, { ...focus, key: '/bots/lead', bot: 'lead' }).workspaceMatrix,[])
})

test('matrix and role summaries handle raw broken profiles and ignore malformed maps', () => {
  const partial = { enabled: true, preset: 'team' }
  for (const profile of [partial, { ...team, roles: null }, { ...team, roles: 'bad' },
    { ...team, collaborators: 'bad' }, { ...team, roleModels: { dev: { model: false } } }]) {
    const raw = {
      collaboration: { version: 1, global: null, workspaces: { '/work': profile, other: 'bad', unknown: null } },
      workspacePaths: { w: null, lead: {} }, workspaceModes: null, profiles: 'bad',
      botOverrides: { lead: { roles: null }, scholar: 'oops' }
    }
    const { config, repaired } = normalizeRuntimeConfig(raw)
    assert.equal(repaired, true)
    assert.deepEqual(config.collaboration?.workspaces['/work'], team)
    assert.equal(config.collaboration?.workspaces.other, undefined)
    assert.equal(config.botOverrides.lead, undefined)
    assert.deepEqual(config.profiles, fromSettings().profiles)
    assert.equal(formatRoleChain(profile), formatRoleChain(team))
    const { workspaceMatrix } = buildWorkbenchData({}, raw, focus)
    assert.deepEqual(workspaceMatrix.map(row => row.mode), ['team', 'team', 'team'])
    assert.equal(workspaceMatrix[2].rolesSummary, formatRoleChain(team))
  }
  for (const bad of [null, false, 1, 'bad', []]) {
    const config = { collaboration: { global: bad, workspaces: bad }, profiles: bad,
      botOverrides: bad, workspaceModes: bad, workspacePaths: bad }
    assert.equal(normalizeRuntimeConfig(config).repaired, true)
    assert.equal(buildWorkbenchData({}, config, focus).workspaceMatrix.length, 3)
  }
})

test('partial Custom overrides inherit omitted roles while legacy leaders and removed agents migrate', () => {
  const global = { ...team, preset: 'custom', roles: { ...team.roles, dev: 'dsh', review: 'none' } }
  const workspaces = {
    partial: { ...global, roles: { leader: 'none' } },
    legacy: { ...global, roles: {} },
    removed: { ...global, collaborators: ['claude', 'dsh'], roles: { leader: 'claude' } }
  }
  const { config, repaired } = normalizeRuntimeConfig({ collaboration: { version: 1, global, workspaces } })
  assert.equal(repaired, false)
  const profiles = config.collaboration!.workspaces
  assert.deepEqual(profiles.partial.roles, { ...global.roles, leader: 'none' })
  assert.deepEqual(profiles.legacy.roles, global.roles)
  assert.deepEqual(profiles.removed.collaborators, ['dsh'])
  assert.equal(profiles.removed.roles.leader, 'dsh')
})

test('migration never masks malformed Custom fields or unknown agent IDs', () => {
  const legacy = { ...team, preset: 'custom', collaborators: ['agy', 'codex'], roles: { dev: 'agy' } }
  const { roles, ...missingRoles } = legacy
  for (const profile of [
    missingRoles, ...[null, [], 'bad', 42, { dev: 'unknown' }, { review: null }, { extra: 'agy' }]
      .map(roles => ({ ...legacy, roles })),
    ...[null, 'codex', ['agy', 'unknown']].map(collaborators => ({ ...legacy, collaborators })),
    { ...legacy, preset: 'bad' }, { ...legacy, delegation: 'bad' },
    { ...legacy, roleModels: { dev: { effort: 42 } } }
  ]) {
    const collaboration = { version: 1, global: team, workspaces: { project: profile } }
    assert.equal(normalizeRuntimeConfig({ collaboration }).repaired, true, JSON.stringify(profile))
  }
})

test('normalization preserves valid custom profiles, role models and bot defaults independent of field order', () => {
  const profile = { roleModels: { review: { effort: 'high', model: 'saved' } }, ...team, preset: 'custom' }
  const input = { ...fromSettings(), collaboration: {
    version: 1, globalSaved: false, global: profile, workspaces: { '/work': duo }
  }, botOverrides: { lead: 'duo' } }
  const { config, repaired } = normalizeRuntimeConfig(input)
  assert.equal(repaired, false)
  assert.deepEqual(config.collaboration?.global, profile)
  assert.equal(config.collaboration?.globalSaved, false)
  assert.equal(config.botOverrides.lead, 'duo')
})

test('groups roles by agent in pipeline order', () => {
  assert.equal(formatRoleChain(team), 'AGY(领袖) → Codex(开发/审阅) · DSH(调研/轻量执行)')
  assert.equal(formatRoleChain(applyRoleChange(team, 'research', 'codex')), 'AGY(领袖) → Codex(开发/审阅/调研) · DSH(轻量执行)')
  assert.equal(formatRoleChain({ ...team, enabled: false }), 'Solo (关闭)')
})

test('strict action validation trims fields and disallows flags, shell syntax and extra parameters', () => {
  for (const input of [
    null, {}, { action: 'shell' }, { action: 'doctor', fix: true }, { action: 'sync-orca', bot: 'other' },
    { action: 'sync-orca', apply: 'true' }, { action: 'stop', taskId: '--help' }, { action: 'stop', taskId: ' ' },
    { action: 'unfreeze', taskId: 't', reason: '' }, { action: 'sync', workspace: '/tmp;del' },
    { action: 'sync' }, { action: 'authorize-rework', taskId: 't', gateId: 'g', reason: 'ok' },
    { action: 'stop', taskId: 't' }, { action: 'unfreeze', taskId: 't', reason: 'ok' },
    { action: 'prune', dryRun: true }, { action: 'doctor' },
    { action: 'probe-models', workspace: '--help' }, { action: 'probe-models', agent: 'shell' }
  ]) assert.throws(() => validateActionRequest(input))
  assert.deepEqual(validateActionRequest({ action: 'probe-models', workspace: ' /my repo ' }),
    { action: 'probe-models', workspace: '/my repo' })
})

test('sync apply requires exact, unique transitions and rejects unexpected scopes', () => {
  const apply = { action: 'sync-orca', apply: true }
  const lead = { bot: 'lead', current: 'other-agent', desired: 'codex' }
  const scholar = { bot: 'scholar', current: 'dsh', desired: 'antigravity' }
  assert.deepEqual(validateActionRequest({ ...apply, expectedChanges: [scholar, lead] }),
    { ...apply, expectedChanges: [lead, scholar] })
  for (const expectedChanges of [
    undefined, null, 1, lead, [], [null], [lead, lead], [lead, { ...lead, desired: 'dsh' }],
    [{ ...lead, bot: 'other' }], [{ ...lead, current: 1 }], [{ ...lead, current: ' ' }],
    [{ ...lead, current: '--apply' }], [{ ...lead, current: 'a|b' }], [{ ...lead, current: 'a\nb' }],
    [{ ...lead, current: null }], [{ ...lead, current: '' }], [{ ...lead, current: 'codex ' }],
    [{ ...lead, current: 'codex' }], [{ ...lead, current: ' codex' }], [{ ...lead, current: undefined }], [{ ...lead, extra: true }],
    [{ ...lead, desired: 'agy' }], [{ ...lead, desired: 'other' }], [{ ...lead, desired: null }]
  ]) assert.throws(() => validateActionRequest({ ...apply, expectedChanges }), /expectedChanges/)
  assert.throws(() => validateActionRequest({ ...apply, expectedChanges: [scholar], bot: 'lead' }))
  assert.throws(() => validateActionRequest({ ...apply, expectedChanges: [lead], apply: false }))
})

test('current workspace includes nested and parent research paths but excludes sibling prefixes', () => {
  const config = fromSettings()
  config.workspacePaths = { project: 'D:\\repo', nested: 'd:/Repo/packages/sub/' }
  const data = buildWorkbenchData({ tasks: {
    nested: { status: 'active', role: 'research', workspace: 'D:\\repo\\packages\\sub' },
    sibling: { status: 'active', role: 'research', workspace: 'D:\\repo-2' },
    cwd: { status: 'active', role: 'research', workspace: 'other', cwd: 'd:/REPO/packages/sub/' },
    mapped: { status: 'active', role: 'research', workspace: 'nested' },
    mappedCwd: { status: 'active', role: 'research', cwd: 'nested' }
  } }, config, { displayName: 'repo', path: 'D:\\repo\\' })
  assert.equal(data.roleActivity.research, 4)
  const parent = buildWorkbenchData({ tasks: { t: { status: 'active', role: 'research', workspace: 'D:\\repo' } } }, config,
    { displayName: 'nested', key: 'nested' })
  assert.equal(parent.roleActivity.research, 1)
  const child = buildWorkbenchData({ tasks: { t: { status: 'active', role: 'research', cwd: 'nested' } } }, config,
    { displayName: 'project', workspaceId: 'project' })
  assert.equal(child.roleActivity.research, 1)
})

test('overlap preserves filesystem roots, segment boundaries and exact opaque identities', () => {
  for (const [a, b] of [['/', '/repo'], ['/repo/', '/repo/src'], ['D:\\', 'd:/repo'],
    ['D:\\Repo\\', 'd:/repo'], ['\\\\Server\\Share', '//server/share/code'], ['workspace', 'workspace']]) {
    assert.equal(pathsOverlap(a, b), true)
    assert.equal(pathsOverlap(b, a), true)
  }
  for (const [a, b] of [['', ''], ['D:/', 'E:/repo'], ['/repo', '/repo-other'],
    ['project', 'project/sub'], ['Repo', 'repo'], ['bot:lead', 'bot:lead/sub'], ['repo::/a', 'repo::/a/b']]) {
    assert.equal(pathsOverlap(a, b), false)
  }
})

test('workspace filtering resolves parent traversals before testing path boundaries', () => {
  const cases: [string, string, boolean][] = [
    ['D:/repo', 'D:/repo/../repo-2', false],
    ['D:/repo', 'D:\\repo\\..\\repo-2', false],
    ['D:/repo', 'D:/repo/a/../sub/dir', true],
    ['D:/repo', 'D:/repo/.', true],
    ['/repo', '/repo/../repo-2', false],
    ['/repo', '/repo/a/../sub', true],
    ['/repo/./a/..', '/other/../repo/sub', true],
    ['D:/repo', 'd:/../../repo//sub/.', true],
    ['/repo', '/../../repo', true],
    ['//host/share', '\\\\HOST\\SHARE\\..\\..\\nested', true],
    ['//host/share/repo', '//HOST/share/repo/../../repo-2', false],
    ['//host/other', '//host/share/../other', false],
    ['//host/share/', '//host/share2/dir', false],
    ['opaque', 'opaque/./sub', false]
  ]
  for (const [root, task, expected] of cases) {
    const { roleActivity } = buildWorkbenchData({ tasks: { research: { status: 'active', workspace: task, role: 'research' } } },
      fromSettings(), { displayName: 'focused', path: root })
    assert.equal(!!roleActivity.research, expected, root + ' vs ' + task)
    assert.equal(pathsOverlap(task, root), expected)
  }
})

test('config accepts missing internalSubagents but flags malformed values even for disabled profiles', () => {
  const { internalSubagents, ...legacy } = presetProfile('team', false)
  const read = (profile: unknown) => normalizeRuntimeConfig({collaboration:{
    version:1,global:profile,workspaces:{project:profile,lead:profile}
  }})
  for (const [profile, valid] of [[legacy,true],[{...legacy,internalSubagents:'ask'},true],
      ...['yes',true,123,null,' allow'].map(value => [{...legacy,internalSubagents:value},false])] as const) {
    const {config,repaired} = read(profile)
    assert.equal(repaired,!valid)
    const store = config.collaboration!
    for (const saved of [store.global,...Object.values(store.workspaces)]) {
      assert.equal(saved.internalSubagents,valid && profile !== legacy ? 'ask' : 'deny')
      assert.equal(saved.enabled,false)
    }
  }
})

test('legacy global, workspace and bot profiles retain presets and gain a separate Flash helper', () => {
  const legacy = (profile: typeof team) => {
    const { helper, ...roles } = profile.roles
    const { internalSubagents, ...old } = profile
    return {...old,roles,roleModels:{research:{model:'pro',effort:'high'}}}
  }
  const {config,repaired} = normalizeRuntimeConfig({collaboration:{
    version:1,global:legacy(team),workspaces:{'/work':legacy(duo),'bot:lead':legacy(team)}
  }})
  assert.equal(repaired,false)
  const store = config.collaboration!
  assert.equal(store.global.preset,'team')
  assert.equal(store.workspaces['/work'].preset,'duo')
  for (const p of [store.global,...Object.values(store.workspaces)]) {
    assert.equal(p.roles.helper,'dsh')
    assert.equal(p.roleModels?.helper?.model,'deepseek-flash')
    assert.deepEqual(p.roleModels?.research,{model:'pro',effort:'high'})
  }
})

test('workspace matrix enforces 3-phase bot and workspace alias priority regardless of key order', () => {
  const leadHome = '/Users/test/.orca/bots/lead'
  const off = presetProfile('team', false)
  const custom = {
    ...team, preset: 'custom' as const,
    collaborators: ['antigravity', 'codex'] as ('antigravity' | 'codex')[],
    roles: { leader: 'antigravity' as const, dev: 'codex' as const, review: 'codex' as const, research: 'none' as const, helper: 'none' as const }
  }
  const cases: {
    label: string
    workspaces: Record<string, typeof team>
    expectedMode: 'duo' | 'team' | 'off'
    expectedPreset: 'duo' | 'team' | 'custom'
    expectedRoles: string
  }[] = [
    {
      label: 'physical bot home beats mapped ID, bot:lead and bare lead',
      workspaces: { lead: off, 'bot:lead': custom, ws_lead: team, [leadHome]: duo },
      expectedMode: 'duo', expectedPreset: 'duo', expectedRoles: formatRoleChain(duo)
    },
    {
      label: 'mapped non-bot workspace ID beats bot:lead and bare lead',
      workspaces: { lead: off, 'bot:lead': custom, ws_lead: team },
      expectedMode: 'team', expectedPreset: 'team', expectedRoles: formatRoleChain(team)
    },
    {
      label: 'bot:lead beats bare lead',
      workspaces: { lead: off, 'bot:lead': custom },
      expectedMode: 'team', expectedPreset: 'custom', expectedRoles: formatRoleChain(custom)
    },
    {
      label: 'bare lead is final fallback',
      workspaces: { lead: off },
      expectedMode: 'off', expectedPreset: 'team', expectedRoles: formatRoleChain(off)
    }
  ]

  for (const withLeadPath of [false, true]) {
    for (const c of cases) {
      const config = fromSettings({ defaultWorkspaceMode: 'team', leadBotMode: 'team' })
      config.workspacePaths = withLeadPath ? { lead: leadHome, ws_lead: leadHome } : { ws_lead: leadHome }
      config.collaboration = { version: 1, global: team, workspaces: c.workspaces }
      const { workspaceMatrix: rows } = buildWorkbenchData({}, config, null)
      assert.equal(rows.length, 2, `${c.label} (withLeadPath=${withLeadPath}) should not emit duplicate bot rows`)
      const leadRow = rows.find(row => row.label === 'lead')
      assert.ok(leadRow)
      assert.equal(leadRow.mode, c.expectedMode, `${c.label} (withLeadPath=${withLeadPath}) mode`)
      assert.equal(leadRow.preset, c.expectedPreset, `${c.label} (withLeadPath=${withLeadPath}) preset`)
      assert.equal(leadRow.rolesSummary, c.expectedRoles, `${c.label} (withLeadPath=${withLeadPath}) roles`)
      assert.equal(leadRow.source, 'workspace', `${c.label} (withLeadPath=${withLeadPath}) source`)
    }
  }

  // Non-bot workspace: canonical physical path beats mapped workspace ID regardless of key order, with no duplicates.
  const repoConfig = fromSettings({ defaultWorkspaceMode: 'team' })
  repoConfig.workspacePaths = { ws_repo: '/repo' }
  repoConfig.collaboration = { version: 1, global: team, workspaces: { ws_repo: off, '/repo': duo } }
  const { workspaceMatrix: repoRows } = buildWorkbenchData({}, repoConfig, null, [{ id: 'ws_repo', path: '/repo', name: 'Repo' }])
  assert.equal(repoRows.length, 3)
  assert.equal(repoRows[2].label, 'Repo')
  assert.equal(repoRows[2].mode, 'duo')
  assert.equal(repoRows[2].source, 'workspace')

  // Non-bot workspace with only mapped workspace ID override still resolves as workspace override.
  const mappedOnly = fromSettings({ defaultWorkspaceMode: 'team' })
  mappedOnly.workspacePaths = { ws_repo: '/repo' }
  mappedOnly.workspaceModes = { ws_repo: 'duo' }
  const { workspaceMatrix: mappedRows } = buildWorkbenchData({}, mappedOnly, null, [{ id: 'ws_repo', path: '/repo', name: 'Repo' }])
  assert.equal(mappedRows.length, 3)
  assert.equal(mappedRows[2].mode, 'duo')
  assert.equal(mappedRows[2].source, 'workspace')

  // Round 8 regression: short bot aliases in workspacePaths.lead never leak into matrix row key or beat physical bot home.
  for (const badPaths of [{ lead: 'lead' }, { lead: 'bot:lead' }]) {
    const badConfig = fromSettings({ defaultWorkspaceMode: 'team', leadBotMode: 'team' })
    badConfig.workspacePaths = badPaths
    badConfig.collaboration = { version: 1, global: team, workspaces: { lead: off, 'bot:lead': off, [leadHome]: duo } }
    const { workspaceMatrix: badRows } = buildWorkbenchData({}, badConfig, null)
    const leadRow = badRows.find(row => row.label === 'lead')
    assert.ok(leadRow)
    assert.equal(leadRow.key, 'lead')
    assert.equal(leadRow.mode, 'duo')
    assert.equal(leadRow.preset, 'duo')
    assert.equal(leadRow.source, 'workspace')
  }
})
