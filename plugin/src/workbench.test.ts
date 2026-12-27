import { assert, test } from 'orca/testing'
import { applyRoleChange, presetProfile } from './collaboration.ts'
import { fromSettings } from './policy.ts'
import { buildWorkbenchData, formatRoleChain, normalizeProfiles, pathsOverlap, validateActionRequest } from './workbench.ts'

const team = presetProfile('team')
const duo = presetProfile('duo')
const focus = { key: '/work', workspaceId: 'w', displayName: 'Current' }
const at = '2026-11-01T00:00:00Z'

test('links review rows, de-duplicates physical freezes and keeps recent audit newest first', () => {
  const data = buildWorkbenchData({
    tasks: {
      done: { status: 'accepted', updatedAt: '2026-11-20' },
      dev: { role: 'dev', status: 'active', workspace: '/work', pendingGateId: 'g',
        reworkUsed: 2, maxRework: 2, reworkHistory: [{}, {}], summary: 'fix', updatedAt: at,
        verifyResult: { ok: true, at, exitCode: 0, summary: 'verified', baselineSha: 'internal' } },
      review: { role: 'review', status: 'active', parent: 'dev', cwd: '/work' },
      blocked: { status: 'FROZEN', workspace: '/other' }, legacy: { status: 'frozen' }
    },
    frozen: { '/other': ['blocked'], '/child': ['blocked', 'orphan'] },
    audit: [{ at, task: 'blocked', action: 'freeze', reason: 'uncertain exit' },
      ...Array.from({ length: 28 }, (_, i) => ({ at: new Date(Date.parse(at) + (28 - i) * 1000).toISOString(),
        action: 'sync', task: String(i), reason: 'done' }))]
  }, fromSettings(), focus)
  assert.deepEqual(data.runtimeCounts, { activeTasks: 2, pendingReviews: 1, pendingGates: 1, frozenLocks: 3 })
  assert.deepEqual(data.tasks.slice(0, 3).map(t => t.id), ['dev', 'review', 'done'])
  assert.equal(data.tasks[1].parent, 'dev')
  assert.equal(data.tasks[1].isCurrentWorkspace, true)
  assert.equal(data.tasks[2].isCurrentWorkspace, false)
  assert.equal(data.tasks[0].reworkHistoryCount, 2)
  assert.deepEqual(data.tasks[0].verifyResult, { ok: true, at, exitCode: 0, summary: 'verified' })
  assert.deepEqual(data.gates, [{ taskId: 'dev', gateId: 'g', workspace: '/work', rev: 1,
    reworkUsed: 2, maxRework: 2, summary: 'fix' }])
  assert.deepEqual(data.frozenItems[0], { id: 'blocked', workspace: '/other', reason: 'uncertain exit', at })
  assert.equal(data.audit.length, 25)
  assert.equal(data.audit[0].task, '0')
  assert.equal(data.audit[24].task, '24')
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
  assert.equal(rows[0].rolesSummary, 'AGY(领袖) → DSH(开发/调研)')
  assert.equal(buildWorkbenchData({}, config, { ...focus, key: '/bots/lead', bot: 'lead' }).workspaceMatrix[0].isFocused, true)
})

test('normalizes model settings and groups roles by agent in pipeline order', () => {
  assert.deepEqual(normalizeProfiles({ dev: { model: ' model ', effort: '  ' }, review: { effort: ' high ' },
    duoDev: { model: 42 }, extra: true }), { dev: { model: 'model' }, review: { effort: 'high' }, research: {}, duoDev: {} })
  assert.equal(formatRoleChain(team), 'AGY(领袖) → Codex(开发/审阅) · DSH(调研)')
  assert.equal(formatRoleChain(applyRoleChange(team, 'research', 'codex')), 'AGY(领袖) → Codex(开发/审阅/调研)')
  assert.equal(formatRoleChain({ ...team, enabled: false }), 'Solo (关闭)')
})

test('strict action validation trims fields and disallows flags, shell syntax and extra parameters', () => {
  const gate = { action: 'authorize-rework', taskId: ' t ', gateId: ' g ', reason: ' 核实后同意 ' }
  assert.deepEqual(validateActionRequest(gate), { action: gate.action, taskId: 't', gateId: 'g', reason: '核实后同意' })
  for (const input of [
    null, {}, { action: 'shell' }, { action: 'doctor', fix: true }, { action: 'sync-orca', bot: 'other' },
    { action: 'sync-orca', apply: 'true' }, { action: 'stop', taskId: '--help' }, { action: 'stop', taskId: ' ' },
    { action: 'unfreeze', taskId: 't', reason: '' }, { action: 'sync', workspace: '/tmp;del' },
    { ...gate, gateId: '' }, { ...gate, reason: '$(id)' }, { ...gate, taskId: 'a|b' },
    { action: 'prune' }, { action: 'prune', dryRun: 1 },
    ...['1y', '0m', '1.5h', '7d --all'].map(olderThan => ({ action: 'prune', dryRun: true, olderThan }))
  ]) assert.throws(() => validateActionRequest(input))
  for (const olderThan of ['7d', '1h', '30m']) {
    const input = { action: 'prune', dryRun: false, olderThan }
    assert.deepEqual(validateActionRequest(input), input)
  }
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
    nested: { role: 'research', workspace: 'D:\\repo\\packages\\sub' },
    sibling: { role: 'research', workspace: 'D:\\repo-2' },
    cwd: { role: 'research', workspace: 'other', cwd: 'd:/REPO/packages/sub/' },
    mapped: { role: 'research', workspace: 'nested' },
    mappedCwd: { role: 'research', cwd: 'nested' }
  } }, config, { displayName: 'repo', path: 'D:\\repo\\' })
  assert.deepEqual(data.tasks.map(t => t.isCurrentWorkspace), [true, false, true, true, true])
  const parent = buildWorkbenchData({ tasks: { t: { role: 'research', workspace: 'D:\\repo' } } }, config,
    { displayName: 'nested', key: 'nested' })
  assert.equal(parent.tasks[0].isCurrentWorkspace, true)
  const child = buildWorkbenchData({ tasks: { t: { role: 'research', cwd: 'nested' } } }, config,
    { displayName: 'project', workspaceId: 'project' })
  assert.equal(child.tasks[0].isCurrentWorkspace, true)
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
    const { tasks } = buildWorkbenchData({ tasks: { research: { workspace: task, role: 'research' } } },
      fromSettings(), { displayName: 'focused', path: root })
    assert.equal(tasks[0].isCurrentWorkspace, expected, root + ' vs ' + task)
    assert.equal(pathsOverlap(task, root), expected)
  }
})
