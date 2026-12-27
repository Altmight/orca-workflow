import { readAgentModels, simulatedModels } from './models'
import { assert, hostError, mockHost, mount, test, type MockRequests, type TestPanel } from 'orca/testing'
import { fromSettings } from './policy'
import { buildWorkbenchData } from './workbench'
import * as panel from './panel'
import { presetProfile, resolveCollaboration, type CollaborationProfile } from './collaboration'
import type { ActionRequest, PanelStateSnapshot } from './protocol'

const team = presetProfile('team')
const duo = presetProfile('duo')
const toggle = { type: 'Switch', label: '开启多智能体协作' }
const workbench = { type: 'Tabs', label: '工作台' }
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
    tasks: [], gates: [], frozenItems: [], workspaceMatrix: [],
    agentModels: { status: 'ready', ...readAgentModels(simulatedModels()) },
    runtime: { activeAgents: 2, activeTasks: 3, pendingReviews: 1, frozenLocks: 0, pendingGates: 0 }
  }
}

async function fixture(requests: MockRequests, run: (ui: TestPanel) => Promise<void>) {
  const host = mockHost({ requests: { 'triad.state.get': snapshot(), ...requests } })
  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    assert.ok(ui.find(workbench))
    await ui.select(workbench, 'collaboration')
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
    await run(ui)
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.equal(ui.refusals.length, 0)
  } finally { await ui.unmount() }
}

test('loads context and runtime, remembers the selected preset while disabled', () => fixture({}, async ui => {
  assert.ok(ui.find({ type: 'Text', text: 'demo · main' }))
  await ui.select(workbench, 'overview')
  assert.ok(ui.find({ type: 'Text', text: '3 / 2' }))
  await ui.press({ type: 'Button', text: '编辑角色分工' })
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
    assert.equal(ui.valueOf({ label: '领袖 / 计划者' }), 'none')
    await ui.select({ label: '领袖 / 计划者' }, 'antigravity')
    assert.equal(ui.valueOf({ label: 'AGY (Antigravity)' }), true)
    assert.ok(ui.find({ type: 'Text', text: /TRIAD_WF_.*runtime-config.json/ }))
    await ui.select({ label: '开发' }, 'codex')
    await ui.select({ label: '独立审阅' }, 'none')
    await ui.select({ label: '只读调研' }, 'codex')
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
  for (const label of ['领袖 / 计划者', '开发', '独立审阅', '只读调研']) {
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

const button = (text: string) => ({ type: 'Button', text })
test('only overview and collaboration render, role changes prune unused checks and the saved status updates instantly', () =>
  fixture({ 'triad.config.save': ({ profile }) => snapshot(profile) }, async ui => {
    for (const label of ['总览', '协作']) assert.ok(ui.find({ type: 'Tab', label }))
    for (const label of ['模型与同步', '诊断']) assert.equal(ui.find({ type: 'Tab', label }), null)
    await ui.select({ label: '只读调研' }, 'codex')
    assert.equal(ui.valueOf({ label: 'DSH (DeepSeek Harness)' }), false)
    await ui.select(workbench, 'overview')
    await ui.select(workbench, 'collaboration')
    assert.equal(ui.valueOf(preset), 'custom')
    await ui.press(save)
    assert.ok(ui.find({ type: 'Badge', text: 'CUSTOM' }))
    await ui.select(workbench, 'overview')
    assert.ok(ui.find({ type: 'Text', text: 'Triad: CUSTOM · AGY+Codex' }))
  }))

test('overview requires reasons, filters research sync and confirms task stops', async () => {
  const data = buildWorkbenchData({
    tasks: {
      t: { status: 'active', role: 'dev', workspace: 'demo', pendingGateId: 'g', agent: 'codex',
        gateId: 'native', recipe: 'node-cli', orcaTaskId: 'task_t', deps: ['facts'], orcaDeps: ['task_facts'],
        maxRework: 2, reworkUsed: 2, updatedAt: '2026-01-01',
        verifyResult: { ok: false, summary: 'retry', exitCode: 1, at: '2026-01-01' } },
      other: { status: 'FROZEN', workspace: 'elsewhere', summary: 'worker missing' }
    }
  }, fromSettings(), snapshot().focusedWorkspace)
  const value = { ...snapshot(), ...data }
  const actions: ActionRequest[] = []
  await fixture({ 'triad.state.get': value, 'triad.action.run': request => {
    actions.push(request)
    return { snapshot: value, message: 'ok', output: {} }
  } }, async ui => {
    await ui.select(workbench, 'overview')
    assert.ok(ui.find({ type: 'Text', text: /本地 g · Orca native/ }))
    assert.ok(ui.find({ type: 'Badge', text: 'node-cli' }))
    assert.ok(ui.find({ type: 'Text', text: 'Orca · task_t' }))
    assert.ok(ui.find({ type: 'Text', text: '依赖 1 · facts' }))
    assert.equal(ui.find(button('同步调研')), null)
    assert.equal(ui.find(button('批准开启下一轮'))?.disabled, true)
    await ui.type({ label: '批准理由' }, 'retry')
    await ui.press(button('批准开启下一轮'))
    await ui.type({ label: '解冻理由' }, 'exit verified')
    await ui.press(button('确认解冻'))
    await ui.press(button('同步任务状态'))
    await ui.toggle({ type: 'Collapsible' })
    assert.equal(ui.find({ type: 'CodeView' })?.props.code, 'retry')
    await ui.press(button('停止任务'))
    assert.equal(actions.length, 3)
    await ui.press(button('取消'))
    await ui.press(button('停止任务'))
    await ui.press(button('确认停止'))
    await ui.press(button('查看全部任务'))
    await ui.press(button('同步任务状态'))
    assert.deepEqual(actions, [
      { action: 'authorize-rework', taskId: 't', gateId: 'g', reason: 'retry' },
      { action: 'unfreeze', taskId: 'other', reason: 'exit verified' },
      { action: 'sync', workspace: 'demo' }, { action: 'stop', taskId: 't' }, { action: 'sync' }
    ])
  })
})

test('role pickers track agent and model compatibility and persist drafts through live refresh', async () => {
  const saved: CollaborationProfile[] = []
  const probes: unknown[] = []
  await fixture({
    'triad.config.save': ({ profile }) => { saved.push(profile); return snapshot(profile) },
    'triad.models.probe': input => { probes.push(input); return snapshot() }
  }, async ui => {
    const model = { label: '开发 · 模型' }, effort = { label: '开发 · 思考深度' }
    const choices = () => ui.find(model)?.props.options as { label: string; value: string }[]
    assert.deepEqual(choices().map(o => o.label), ['跟随默认 (GPT-6.3-Astra)', 'GPT-6.3-Astra · 默认', 'Fast'])
    await ui.select(effort, 'high')
    await ui.select(model, 'fast')
    assert.equal(ui.valueOf(effort), choices()[0].value)
    await ui.select(effort, 'low')
    await ui.press(button('重新探测模型'))
    assert.deepEqual(probes, [{ force: true }])
    await ui.press(save)
    assert.equal(saved[0].preset, 'team')
    assert.deepEqual(saved[0].roleModels, { dev: { model: 'fast', effort: 'low' } })
    await ui.select({ label: '开发' }, 'antigravity')
    assert.equal(ui.valueOf(model), choices()[0].value)
    assert.equal(ui.valueOf(effort), choices()[0].value)
    assert.deepEqual(choices().map(o => o.value).slice(1), ['gemini-4-neon', 'orchestrator'])
    await ui.select(effort, 'high')
    await ui.select(model, 'orchestrator')
    assert.equal(ui.find(effort), null)
    await ui.press(save)
    assert.deepEqual(saved[1].roleModels, { dev: { model: 'orchestrator' } })
    await ui.select(model, choices()[0].value)
    await ui.select(effort, 'high')
    assert.ok(ui.find({ type: 'Text', text: /自动填入该代理的默认模型/ }))
    await ui.select(effort, choices()[0].value)
    assert.equal(ui.find({ type: 'Text', text: /自动填入该代理的默认模型/ }), null)
    await ui.press(save)
    assert.equal(saved[2].roleModels, undefined)
    await ui.select({ label: '开发' }, 'none')
    assert.equal(ui.find(model), null)
    await ui.press(save)
    assert.equal(saved[3].roleModels, undefined)
  })
})

test('unknown saved IDs remain visible and probing does not lock editing', async () => {
  const value = snapshot({ ...team, roleModels: { dev: { model: 'offline' } } })
  value.agentModels = { status: 'loading', agents: {} }
  await fixture({ 'triad.state.get': value }, async ui => {
    const model = { label: '开发 · 模型' }
    assert.equal(ui.valueOf(model), 'offline')
    assert.equal((ui.find(model)?.props.options as { label: string }[])[1].label, 'offline (已保存)')
    assert.equal(ui.find(button('重新探测模型'))?.disabled, true)
    await ui.select({ label: '开发' }, 'dsh')
    await ui.post('triad.state.changed', snapshot())
    await ui.select(model, '["deepseek-account","deepseek-flash"]')
  })
})

const botPanel = { type: 'Collapsible', label: '同步领袖到 Orca Bot' }
test('folded bot drift needs confirmation', async () => {
  const actions: ActionRequest[] = []
  const value = snapshot()
  await fixture({
    'triad.action.run': input => {
      actions.push(input)
      return { output: {}, message: 'checked', snapshot: { ...value, syncOrca: {
        dryRun: true, bots: [{ bot: 'lead', status: 'drift', current: 'dsh', desired: 'codex', applied: false }],
        globalDefaultAgent: { current: 'codex', desired: 'codex', status: 'in_sync', writable: false }
      } } }
    }
  }, async ui => {
    await ui.toggle(botPanel)
    assert.ok(ui.find({ type: 'Text', text: /新标签默认代理.*Orca 设置/ }))
    await ui.press(button('检查同步状态'))
    assert.ok(ui.find({ type: 'Badge', text: 'drift' }))
    await ui.press(button('应用同步到 Orca Bot'))
    assert.equal(actions.length, 1)
    assert.ok(ui.find({ type: 'Text', text: 'lead: dsh -> codex' }))
    await ui.press(button('确认应用同步'))
    assert.deepEqual(actions, [{ action: 'sync-orca' }, { action: 'sync-orca', apply: true,
      expectedChanges: [{ bot: 'lead', current: 'dsh', desired: 'codex' }] }])
  })
})

test('changing or clearing the report cancels confirmation even when an old preview returns', async () => {
  const first = snapshot()
  first.syncOrca = {
    dryRun: true, bots: [
      { bot: 'lead', current: 'codex', desired: 'antigravity', status: 'drift', applied: false },
      { bot: 'scholar', current: 'antigravity', desired: 'antigravity', status: 'in_sync', applied: false }
    ], globalDefaultAgent: { current: 'codex', desired: 'antigravity', status: 'drift', writable: false }
  }
  const changed = snapshot()
  changed.syncOrca = { ...first.syncOrca, bots: first.syncOrca.bots.map(b => ({ ...b, desired: 'dsh', status: 'drift' })) }
  const calls: ActionRequest[] = []
  await fixture({ 'triad.state.get': first, 'triad.config.save': () => snapshot(), 'triad.action.run': r => {
    calls.push(r)
    throw hostError('action_failed', '同步预览已过期，配置或机器人状态已变化，请重新核对最新预览后再确认应用。')
  } }, async ui => {
    await ui.toggle(botPanel)
    await ui.press(button('应用同步到 Orca Bot'))
    assert.ok(ui.find({ type: 'Text', text: 'lead: codex -> antigravity' }))
    assert.equal(ui.find({ type: 'Text', text: /scholar: / }), null)
    await ui.post('triad.state.changed', changed)
    assert.equal(ui.find(button('确认应用同步')), null)
    await ui.post('triad.state.changed', first)
    assert.equal(ui.find(button('确认应用同步')), null)
    await ui.press(button('应用同步到 Orca Bot'))
    await ui.select(workbench, 'collaboration')
    await ui.select(preset, 'duo')
    await ui.press(save)
    assert.equal(ui.find(button('确认应用同步')), null)
    await ui.post('triad.state.changed', first)
    assert.equal(ui.find(button('确认应用同步')), null)
    await ui.press(button('应用同步到 Orca Bot'))
    await ui.press(button('确认应用同步'))
    assert.ok(ui.find({ type: 'Text', text: /同步预览已过期/ }))
    await ui.post('triad.state.changed', changed)
    assert.ok(ui.find({ type: 'Text', text: 'lead: codex -> dsh' }))
    assert.ok(ui.find({ type: 'Text', text: 'scholar: antigravity -> dsh' }))
    assert.equal(ui.find(button('确认应用同步')), null)
    assert.deepEqual(calls, [{ action: 'sync-orca', apply: true,
      expectedChanges: [{ bot: 'lead', current: 'codex', desired: 'antigravity' }] }])
  })
})
