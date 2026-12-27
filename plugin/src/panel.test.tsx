import { assert, hostError, mockHost, mount, test, type MockRequests, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { presetProfile, resolveCollaboration, type CollaborationProfile } from './collaboration'
import type { PanelStateSnapshot } from './protocol'

const team = presetProfile('team')
const duo = presetProfile('duo')
const toggle = { type: 'Switch', label: '开启多智能体协作' }
const tabs = { type: 'Tabs', label: '配置范围' }
const preset = { type: 'RadioGroup', label: '协作预设' }
const save = { type: 'Button', text: '保存当前工作区覆盖' }
const reset = { type: 'Button', text: '恢复继承全局默认' }
function snapshot(workspaceOverride: CollaborationProfile | null = null, global = team, key = 'demo'): PanelStateSnapshot {
  return {
    focusedWorkspace: key ? { displayName: key, branch: 'main', key } : null,
    global, workspaceOverride,
    effective: resolveCollaboration({
      store: { version: 1, global, workspaces: workspaceOverride ? { [key]: workspaceOverride } : {} },
      workspaceKey: key, fallbackMode: 'off'
    }),
    runtime: { activeAgents: 2, activeTasks: 3, pendingReviews: 1 }
  }
}

async function fixture(requests: MockRequests, run: (ui: TestPanel) => Promise<void>) {
  const host = mockHost({ requests: { 'triad.state.get': snapshot(), ...requests } })
  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    await run(ui)
    assert.equal(ui.errors.length, 0)
    assert.equal(ui.warnings.length, 0)
    assert.equal(ui.refusals.length, 0)
  } finally { await ui.unmount() }
}

test('loads context and runtime, remembers the selected preset while disabled', () => fixture({}, async ui => {
  assert.ok(ui.find({ type: 'Text', text: 'demo · main' }))
  assert.ok(ui.find({ type: 'Text', text: /活跃代理 2.*进行中任务 3.*待审阅 1/ }))
  assert.equal(ui.valueOf(toggle), true)
  assert.equal(ui.valueOf(preset), 'team')
  await ui.select(preset, 'duo')
  await ui.toggle(toggle)
  assert.equal(ui.valueOf(toggle), false)
  assert.equal(ui.find(preset), null)
  await ui.toggle(toggle)
  assert.equal(ui.valueOf(preset), 'duo')
  await ui.select(preset, 'team')
  assert.equal(ui.valueOf({ label: 'Codex' }), true)
}))

test('edits all roster and role controls and saves the exact workspace profile', async () => {
  const calls: unknown[] = []
  await fixture({ 'triad.config.save': input => {
    calls.push(input)
    return snapshot(input.profile)
  } }, async ui => {
    await ui.select(preset, 'custom')
    await ui.toggle({ label: 'Codex' })
    await ui.toggle({ label: 'DSH (DeepSeek Harness)' })
    assert.equal(ui.find({ label: 'Claude' }), null)
    await ui.toggle({ label: 'AGY (Antigravity)' })
    assert.equal(ui.valueOf({ label: '领袖 / 计划者 (Leader / Planner)' }), 'none')
    await ui.select({ label: '领袖 / 计划者 (Leader / Planner)' }, 'antigravity')
    assert.equal(ui.valueOf({ label: 'AGY (Antigravity)' }), true)
    assert.ok(ui.find({ type: 'Text', text: /TRIAD_WF_.*runtime-config.json/ }))
    assert.ok(ui.find({ type: 'Text', text: /sync-orca --apply.*orca bot set/ }))
    assert.ok(ui.find({ type: 'Text', text: /新标签默认代理.*Orca 设置/ }))
    await ui.select({ label: '开发协作者 (Dev)' }, 'codex')
    await ui.select({ label: '独立审阅协作者 (Review)' }, 'none')
    await ui.select({ label: '只读调研协作者 (Research)' }, 'codex')
    await ui.select({ label: '调研委派策略 (Delegation)' }, 'required')
    assert.equal(ui.valueOf({ label: 'Codex' }), true)
    await ui.press(save)
    assert.deepEqual(calls, [{
      scope: 'workspace', workspaceKey: 'demo',
      profile: {
        enabled: true, preset: 'custom', collaborators: ['antigravity', 'codex'],
        roles: { leader: 'antigravity', dev: 'codex', review: 'none', research: 'codex' }, delegation: 'required'
      }
    }])
    assert.ok(ui.find({ type: 'Text', text: '已保存并同步状态栏' }))
    assert.ok(ui.find(reset))
  })
})

test('all four roles offer every collaborator and allow DSH leadership and review', () => fixture({}, async ui => {
  await ui.select(preset, 'custom')
  assert.equal(ui.find({ label: 'DSH (DeepSeek Harness)' })?.props.description,
    '只读源码调研 / 轻量开发（亦可担任领袖或独立审阅）')
  for (const label of ['领袖 / 计划者 (Leader / Planner)', '开发协作者 (Dev)', '独立审阅协作者 (Review)', '只读调研协作者 (Research)']) {
    const select = { type: 'Select', label }
    const options = ui.find(select)?.props.options as { value: string; label: string }[]
    assert.deepEqual(Object.fromEntries(options.map(option => [option.value, option.label])), {
      antigravity: 'AGY (Antigravity)', codex: 'Codex', dsh: 'DSH', none: '无'
    })
    await ui.select(select, 'dsh')
    assert.equal(ui.valueOf(select), 'dsh')
  }
}))

test('switches scopes without losing drafts, saves global and resets an override', async () => {
  const calls: unknown[] = []
  const disabled = presetProfile('team', false)
  await fixture({
    'triad.state.get': snapshot(duo),
    'triad.config.save': input => { calls.push(input); return snapshot(duo, input.profile) },
    'triad.workspace.reset': input => { calls.push(input); return snapshot(null, disabled) }
  }, async ui => {
    await ui.select(preset, 'custom')
    await ui.select(tabs, 'global')
    assert.equal(ui.find(reset), null)
    assert.equal(ui.valueOf(preset), 'team')
    await ui.toggle(toggle)
    await ui.press({ type: 'Button', text: '保存全局默认' })
    await ui.select(tabs, 'workspace')
    assert.equal(ui.valueOf(preset), 'custom')
    await ui.press(reset)
    assert.deepEqual(calls, [{ scope: 'global', profile: disabled }, { workspaceKey: 'demo' }])
    assert.equal(ui.find(reset), null)
    assert.equal(ui.valueOf(toggle), false)
  })
})

test('live updates refresh clean state and isolate dirty drafts by workspace', () => fixture({}, async ui => {
  await ui.post('triad.state.changed', snapshot(duo))
  assert.equal(ui.valueOf(preset), 'duo')
  await ui.select(preset, 'custom')
  await ui.post('triad.state.changed', snapshot(team))
  assert.ok(ui.find({ type: 'Text', text: /外部更新/ }))
  assert.equal(ui.valueOf(preset), 'custom')
  await ui.post('triad.state.changed', snapshot(null, team, 'elsewhere'))
  assert.equal(ui.valueOf(preset), 'team')
  await ui.post('triad.state.changed', snapshot(team))
  assert.equal(ui.valueOf(preset), 'custom')
  await ui.press({ type: 'Button', text: '放弃草稿' })
  assert.equal(ui.valueOf(preset), 'team')
}))

test('no focus permits global edits and workspace events reload state', async () => {
  let current = snapshot(null, team, '')
  await fixture({ 'triad.state.get': () => current }, async ui => {
    assert.ok(ui.find({ type: 'EmptyState' }))
    assert.equal(ui.find(save), null)
    await ui.select(tabs, 'global')
    assert.ok(ui.find(toggle))
    await ui.select(tabs, 'workspace')
    current = snapshot(duo)
    await ui.emit('workspace.changed', { context: { workspaceId: 'demo', displayName: 'demo', branch: 'main', terminals: [] } })
    assert.equal(ui.valueOf(preset), 'duo')
  })
})

test('failed saves surface an inline error and keep the draft for retry', () => fixture({
  'triad.config.save': () => { throw hostError('action_failed', 'Busy lock') }
}, async ui => {
  await ui.select(preset, 'duo')
  await ui.press(save)
  assert.equal(ui.find({ type: 'Text', text: /Busy lock/ })?.props.tone, 'danger')
  assert.equal(ui.valueOf(preset), 'duo')
  assert.equal(ui.find(save)?.disabled, false)
}))
