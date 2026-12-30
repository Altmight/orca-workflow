import { readAgentModels, simulatedModels } from './models'
import { assert, hostError, mockHost, mount, test, type MockRequests, type TestPanel } from 'orca/testing'
import { fromSettings } from './policy'
import { buildWorkbenchData } from './workbench'
import { buildCollaborationHierarchy } from './hierarchy'
import * as panel from './panel'
import { presetProfile, resolveCollaboration, type CollaborationProfile } from './collaboration'
import type { ActionRequest, PanelStateSnapshot } from './protocol'

const team = presetProfile('team')
const duo = presetProfile('duo')
const scope = { type: 'RadioGroup', label: '配置范围' }
const preset = { type: 'RadioGroup', label: '协作预设' }
const save = { type: 'Button', text: '保存当前工作区覆盖' }
const reset = { type: 'Button', text: '恢复继承全局默认' }
function snapshot(workspaceOverride: CollaborationProfile | null = null, global = team, key = 'demo'): PanelStateSnapshot {
  const effective = resolveCollaboration({
    store: { version: 1, global, workspaces: workspaceOverride ? { [key]: workspaceOverride } : {} },
    workspaceKey: key, fallbackMode: 'off'
  })
  return {
    focusedWorkspace: key ? { displayName: key, branch: 'main', key } : null,
    global, workspaceOverride, effective, hierarchy: buildCollaborationHierarchy(effective),
    agents: [], totalAgents: 2, warnings: [], workflowAvailable: true, roleActivity: {}, gates: [], frozenItems: [], workspaceMatrix: [],
    agentModels: { status: 'ready', ...readAgentModels(simulatedModels()) },
    runtime: { activeAgents: 2, activeTasks: 3, pendingReviews: 1, frozenLocks: 0, pendingGates: 0 }
  }
}

async function fixture(requests: MockRequests, run: (ui: TestPanel) => Promise<void>) {
  const host = mockHost({ requests: { 'triad.state.get': snapshot(), ...requests } })
  const ui = await mount(panel, { host })
  try {
    await ui.settled()
    for (const type of ['Tabs', 'Tab']) assert.equal(ui.find({ type }), null)
    assert.ok(ui.find({ type: 'Card', label: '分工与状态' }))
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
    await run(ui)
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
    assert.equal(ui.refusals.length, 0)
  } finally { await ui.unmount() }
}

test('loads context and runtime, remembers the selected preset while disabled', () => fixture({}, async ui => {
  assert.ok(ui.find({ type: 'Badge', text: 'demo' }))
  assert.ok(ui.find({ type: 'Text', text: '进行中 3 · 待审 1' }))
  assert.ok(ui.find({ type: 'Text', text: '领袖·AGY' }))
  assert.ok(ui.find({ type: 'Text', text: '协作层级蓝图' }))
  assert.equal(ui.find({ type: 'Collapsible', label: '协作层级蓝图' }), null)
  assert.equal(ui.find({ type: 'Text', text: '实时执行树' }), null)
  assert.equal(ui.valueOf(preset), 'team')
  await ui.select(preset, 'duo')
  await ui.select(preset, 'off')
  assert.equal(ui.valueOf(preset), 'off')
  assert.equal(ui.find({ label: '开发协作者' }), null)
  await ui.select(preset, 'duo')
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
    await ui.select({ label: '开发协作者' }, 'codex')
    await ui.select({ label: '独立审阅协作者' }, 'none')
    await ui.select({ label: '只读调研协作者' }, 'codex')
    await ui.select({ label: '调研委派策略 (Delegation)' }, 'required')
    assert.equal(ui.valueOf({ label: 'Codex' }), true)
    await ui.press(save)
    assert.deepEqual(calls, [{
      scope: 'workspace', workspaceKey: 'demo',
      profile: {
        enabled: true, preset: 'custom', internalSubagents: 'deny', collaborators: ['antigravity', 'codex'],
        roles: { leader: 'antigravity', dev: 'codex', review: 'none', research: 'codex', helper: 'none' }, delegation: 'required'
      }
    }])
    assert.ok(ui.find({ type: 'Text', text: '已保存并同步状态栏' }))
    assert.ok(ui.find(reset))
  })
})

test('all four original roles offer every collaborator and allow DSH leadership and review', () => fixture({}, async ui => {
  await ui.select(preset, 'custom')
  assert.equal(ui.find({ label: 'DSH (DeepSeek Harness)' })?.props.description,
    '只读源码调研 / 轻量开发（亦可担任领袖或独立审阅）')
  for (const label of ['领袖 / 计划者', '开发协作者', '独立审阅协作者', '只读调研协作者']) {
    const select = { type: 'Select', label }
    const options = ui.find(select)?.props.options as { value: string; label: string }[]
    assert.deepEqual(Object.fromEntries(options.map(option => [option.value, option.label])), {
      antigravity: 'AGY (Antigravity)', codex: 'Codex', dsh: 'DSH', none: '无'
    })
    await ui.select(select, 'dsh')
    assert.equal(ui.valueOf(select), 'dsh')
  }
}))

test('internal AGY policy remains editable in both Off scopes and follows draft, save and reset', async () => {
  const control = { type: 'Select', label: 'AGY 内部子代理' }
  const off = presetProfile('team', false)
  const calls: unknown[] = []
  let global = off
  await fixture({
    'triad.state.get': snapshot(null, global),
    'triad.config.save': input => {
      calls.push(input)
      if (input.scope === 'global') global = input.profile
      return snapshot(input.scope === 'workspace' ? input.profile : null, global)
    },
    'triad.workspace.reset': () => snapshot(null, global)
  }, async ui => {
    assert.equal(ui.valueOf(control), 'deny')
    await ui.select(control, 'ask')
    await ui.post('triad.state.changed', snapshot({ ...off, internalSubagents: 'allow' }, global))
    assert.equal(ui.valueOf(control), 'ask')
    await ui.select(scope, 'global')
    assert.equal(ui.valueOf(preset), 'off')
    assert.equal(ui.valueOf(control), 'deny')
    await ui.select(control, 'allow')
    await ui.press({ type: 'Button', text: '保存全局默认' })
    await ui.select(scope, 'workspace')
    assert.equal(ui.valueOf(control), 'ask')
    await ui.press(save)
    assert.deepEqual(calls, [
      { scope: 'global', profile: { ...off, internalSubagents: 'allow' } },
      { scope: 'workspace', workspaceKey: 'demo', profile: { ...off, internalSubagents: 'ask' } }
    ])
    await ui.press(reset)
    assert.equal(ui.valueOf(control), 'allow')
    await ui.select(preset, 'duo')
    assert.equal(ui.valueOf(control), 'allow')
  })
})

test('switches scopes without losing drafts, saves global and resets an override', async () => {
  const calls: unknown[] = []
  const disabled = presetProfile('team', false)
  await fixture({
    'triad.state.get': snapshot(duo),
    'triad.config.save': input => { calls.push(input); return snapshot(duo, input.profile) },
    'triad.workspace.reset': input => { calls.push(input); return snapshot(null, disabled) }
  }, async ui => {
    await ui.select(preset, 'custom')
    await ui.select(scope, 'global')
    assert.equal(ui.find(reset), null)
    assert.equal(ui.valueOf(preset), 'team')
    await ui.select(preset, 'off')
    await ui.press({ type: 'Button', text: '保存全局默认' })
    await ui.select(scope, 'workspace')
    assert.equal(ui.valueOf(preset), 'custom')
    await ui.press(reset)
    assert.deepEqual(calls, [{ scope: 'global', profile: disabled }, { workspaceKey: 'demo' }])
    assert.equal(ui.find(reset), null)
    assert.equal(ui.valueOf(preset), 'off')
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
    await ui.select(scope, 'global')
    assert.ok(ui.find(preset))
    await ui.select(scope, 'workspace')
    current = snapshot(duo)
    await ui.emit('workspace.changed', { context: { workspaceId: 'demo', displayName: 'demo', branch: 'main', terminals: [] } })
    assert.equal(ui.valueOf(preset), 'duo')
  })
})

test('agent status events refresh the lineup without discarding the draft', async () => {
  const value = snapshot()
  await fixture({ 'triad.state.get': () => value }, async ui => {
    await ui.select(preset, 'duo')
    value.agents = [{ name: 'Dev', id: 'dev', agent: 'codex', status: 'waiting', workspace: 'demo' }]
    value.runtime.activeTasks = 0
    await ui.emit('agent.status.changed', { workspaceId: 'demo', state: 'waiting', paneKey: 'dev', receivedAt: 1 })
    await ui.toggle({ type: 'Collapsible', label: '底层代理进程 · 运行中 2' })
    assert.ok(ui.find({ type: 'Text', text: 'Dev · codex · waiting' }))
    assert.ok(ui.find({ type: 'Text', text: '当前无进行中任务' }))
    assert.equal(ui.valueOf(preset), 'duo')
  })
})

test('the running badge follows AGY activity, counts sessions and leaves permissions neutral', async () => {
  const value = snapshot({ ...team, preset: 'custom', roles: { ...team.roles, research: 'antigravity', helper: 'antigravity' } })
  const agent = { id: 'leader', name: '', agent: 'antigravity', status: 'working', workspace: 'demo' }
  const activity = (...liveAgents: typeof agent[]) =>
    ({ ...value, hierarchy: buildCollaborationHierarchy({ ...value.effective, liveAgents }) })
  await fixture({ 'triad.state.get': activity(agent) }, async ui => {
    const badge = { type: 'Badge', text: /^运行中/ }
    assert.equal(ui.find({ type: 'Badge', text: /●/ }), null)
    assert.equal(ui.findAll(badge).length, 1)
    assert.equal(ui.find({ type: 'Badge', text: '运行中' })?.props.tone, 'success')
    assert.equal(ui.find({ type: 'Text', text: '领袖·AGY' })?.props.truncate, true)
    for (const text of ['统筹', 'RO', 'RW', 'RO/子RW']) {
      assert.equal(ui.find({ type: 'Badge', text })?.props.tone, 'neutral')
    }
    await ui.post('triad.state.changed', activity(agent, { ...agent, id: 'second' }))
    assert.equal(ui.find({ type: 'Badge', text: '运行中×2' })?.props.tone, 'success')
    await ui.post('triad.state.changed', activity({ ...agent, status: 'idle' }))
    assert.equal(ui.find(badge), null)
    const solo = snapshot({ ...team, enabled: false })
    solo.hierarchy = buildCollaborationHierarchy({ ...solo.effective, liveAgents: [{ ...agent, agent: 'codex' }] })
    await ui.post('triad.state.changed', solo)
    assert.ok(ui.find({ type: 'Text', text: /Solo/ }))
    assert.equal(ui.find({ type: 'Badge', text: '运行中' })?.props.tone, 'success')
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
test('role edits update the live lineup only after saving', () =>
  fixture({ 'triad.config.save': ({ profile }) => snapshot(profile) }, async ui => {
    await ui.select({ label: '只读调研协作者' }, 'codex')
    assert.equal(ui.valueOf({ label: 'DSH (DeepSeek Harness)' }), true)
    await ui.press(button('刷新'))
    assert.equal(ui.valueOf(preset), 'custom')
    assert.ok(ui.find({ type: 'Text', text: /调研·DSH/ }))
    await ui.press(save)
    assert.ok(ui.find({ type: 'Badge', text: 'CUSTOM' }))
    assert.ok(ui.find({ type: 'Text', text: /调研·Codex/ }))
  }))

test('unified status is scoped and read-only with both advanced sections folded', async () => {
  const value = snapshot({ ...team, roleModels: { dev: { model: 'fast', effort: 'low' } } })
  const { runtimeCounts, ...data } = buildWorkbenchData({
    tasks: {
      t: { status: 'active', role: 'dev', workspace: 'demo', pendingGateId: 'g', gateId: 'native',
        goal: '实现支付接口', reworkUsed: 2, maxRework: 2, latestReview: 'failed' },
      failed: { status: 'completed', role: 'review', parent: 't', verdict: 'fail', summary: '未处理重复请求' },
      review: { status: 'active', role: 'review', workspace: 'demo' },
      frozen: { status: 'FROZEN', workspace: 'demo', summary: 'worker missing' },
      other: { status: 'FROZEN', workspace: 'elsewhere', summary: 'unrelated' }
    }
  }, fromSettings(), value.focusedWorkspace, [], { ...value.effective, agentModels: value.agentModels, runningAgentCount: 5 })
  Object.assign(value, data, { runtime: { ...runtimeCounts, activeAgents: 5 }, totalAgents: 7 })
  value.agents = Array.from({ length: 4 }, (_, i) =>
    ({ id: String(i), name: 'Worker ' + i, agent: 'codex', status: 'working', workspace: 'demo' }))
  await fixture({ 'triad.state.get': value }, async ui => {
    const blueprint = { type: 'Collapsible', label: '协作层级蓝图' }
    const agents = { type: 'Collapsible', label: '底层代理进程 · 运行中 5 / 共 7' }
    for (const section of [blueprint, agents]) assert.equal(ui.find(section)?.props.defaultOpen, false)
    assert.ok(ui.find({ type: 'Text', text: '实时执行树' }))
    assert.ok(ui.find({ type: 'Text', text: /开发·t·Codex/ }))
    await ui.toggle(blueprint)
    await ui.toggle(agents)
    assert.ok(ui.find({ type: 'Text', text: /开发·Codex/ }))
    assert.ok(ui.find({ type: 'Text', text: /Fast · low/ }))
    for (const text of ['Worker 0 · codex · working', '+1',
      '进行中 2 · 待审 1', '待授权 · t · 已达返工上限 (2/2)：未处理重复请求', '已冻结 · frozen · worker missing', '由 Leader 在主聊天/CLI 处理']) {
      assert.ok(ui.find({ type: 'Text', text }), text)
    }
    for (const text of ['RO', 'RW', 'd=1']) assert.ok(ui.find({ type: 'Badge', text }))
    assert.equal(ui.find({ type: 'Text', text: /unrelated|实现支付接口/ }), null)
    assert.equal(ui.find({ type: 'Button', text: /批准|解冻|停止|同步调研|同步任务|查看全部任务/ }), null)
    for (const label of ['批准理由', '解冻理由', '总览']) assert.equal(ui.find({ label }), null)
    const matrix = { type: 'Collapsible', label: '多工作区与 Bot 覆盖' }
    for (const section of [matrix, botPanel]) assert.equal(ui.find(section)?.props.defaultOpen, false)
    await ui.toggle(matrix)
    assert.ok(ui.find({ type: 'Table', label: '工作区与 Bot 覆盖' }))
    await ui.post('triad.state.changed', { ...value, workflowAvailable: false, warnings: ['state.json 无法读取'] })
    assert.ok(ui.find({ type: 'Text', text: 'state.json 无法读取' }))
    assert.equal(ui.find({ type: 'Text', text: '当前无进行中任务' }), null)
  })
})

test('tree labels stay compact, overflow stays visible and raw IDs belong to the folded agent list', async () => {
  const value = snapshot()
  const uuid = '01234567-89ab-cdef-0123-456789abcdef'
  const tasks = new Map<string, Record<string, unknown>>([
    [uuid, { role: 'dev', status: 'active', goal: '更新解析器' }],
    ['old', { role: 'review', status: 'completed', parent: uuid }]
  ])
  for (let i = 0; i < 8; i++) tasks.set('h' + i, {
    role: 'sub-helper', status: 'active', parent: uuid, goal: '检查 ' + i
  })
  value.hierarchy = buildCollaborationHierarchy({ ...value.effective, tasks, runningAgentCount: 1 })
  value.runtime = { ...value.runtime, activeTasks: 9, pendingReviews: 0, activeAgents: 1 }
  value.totalAgents = 1
  value.agents = [{ id: uuid, agent: 'codex', status: 'working', name: '', workspace: 'demo' }]
  await fixture({ 'triad.state.get': value }, async ui => {
    assert.equal(ui.find({ type: 'Text', text: /开发·更新解析器·Codex/ })?.props.truncate, true)
    assert.equal(ui.findAll({ type: 'Badge', text: '运行中' }).length, 8)
    assert.equal(ui.find({ type: 'Badge', text: 'RW' })?.props.tone, 'neutral')
    for (const text of [/\+1 已完成/, /\+2 更多/]) assert.ok(ui.find({ type: 'Text', text })?.props.muted)
    assert.equal(ui.find({ type: 'Text', text: /助手·检查 6/ }), null)
    assert.equal(ui.find({ type: 'Text', text: /开发·01234567/ }), null)
    const agents = { type: 'Collapsible', label: '底层代理进程 · 运行中 1' }
    assert.equal(ui.find(agents)?.props.defaultOpen, false)
    await ui.toggle(agents)
    assert.ok(ui.find({ type: 'Text', text: uuid + ' · codex · working' }))
  })
})

test('task-keyed and reference-only freezes each show the read-only Leader alert for an active task', async () => {
  for (const key of ['checkout', 'opaque-key']) {
    const value = snapshot()
    const { runtimeCounts, ...data } = buildWorkbenchData({
      tasks: { checkout: { workspace: 'demo', role: 'dev', status: 'active' } },
      frozen: { [key]: ['checkout'] },
      audit: [{ action: 'freeze', task: key, reason: '无法确认代理退出' }]
    }, fromSettings(), value.focusedWorkspace)
    Object.assign(value, data, { runtime: { ...runtimeCounts, activeAgents: 0 } })
    await fixture({ 'triad.state.get': value }, async ui => {
      assert.ok(ui.find({ type: 'Text', text: '已冻结 · checkout · 无法确认代理退出' }))
      assert.ok(ui.find({ type: 'Text', text: '由 Leader 在主聊天/CLI 处理' }))
      assert.equal(ui.find({ type: 'Button', text: /解冻|停止/ }), null)
    })
  }
})

test('role pickers track agent and model compatibility and persist drafts through live refresh', async () => {
  const saved: CollaborationProfile[] = []
  const probes: unknown[] = []
  await fixture({
    'triad.config.save': ({ profile }) => { saved.push(profile); return snapshot(profile) },
    'triad.models.probe': input => { probes.push(input); return snapshot() }
  }, async ui => {
    const model = { label: '开发协作者 · 模型' }, effort = { label: '开发协作者 · 思考深度' }
    const choices = () => ui.find(model)?.props.options as { label: string; value: string }[]
    assert.deepEqual(choices().map(o => o.label), ['跟随默认 (GPT-6.3-Astra)', 'GPT-6.3-Astra · 默认', 'Fast'])
    await ui.select(effort, 'high')
    await ui.select(model, 'fast')
    assert.equal(ui.valueOf(effort), choices()[0].value)
    await ui.select(effort, 'low')
    await ui.press(button('刷新模型'))
    assert.deepEqual(probes, [{ force: true }])
    await ui.press(save)
    assert.equal(saved[0].preset, 'team')
    assert.deepEqual(saved[0].roleModels, { dev: { model: 'fast', effort: 'low' } })
    await ui.select({ label: '开发协作者' }, 'antigravity')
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
    await ui.select({ label: '开发协作者' }, 'none')
    assert.equal(ui.find(model), null)
    await ui.press(save)
    assert.equal(saved[3].roleModels, undefined)
  })
})

test('unknown saved IDs remain visible and probing does not lock editing', async () => {
  const value = snapshot({ ...team, roleModels: { dev: { model: 'offline' } } })
  value.agentModels = { status: 'loading', agents: {} }
  await fixture({ 'triad.state.get': value }, async ui => {
    const model = { label: '开发协作者 · 模型' }
    assert.equal(ui.valueOf(model), 'offline')
    assert.equal((ui.find(model)?.props.options as { label: string }[])[1].label, 'offline (已保存)')
    assert.equal(ui.find(button('刷新模型'))?.disabled, true)
    await ui.select({ label: '开发协作者' }, 'dsh')
    await ui.post('triad.state.changed', snapshot())
    await ui.select(model, '["deepseek-account","deepseek-flash"]')
  })
})

const botPanel = { type: 'Collapsible', label: 'Orca Bot 同步' }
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

test('helper model and effort are independent and scoped fallback is visible', async () => {
  const view = snapshot()
  const data = buildWorkbenchData({tasks:{
    h:{workspace:'demo',role:'sub-helper',status:'active',fallbackUsed:true,effectiveAgent:'codex',effectiveModel:'gpt-6-luna',
      helperResult:{outOfScopePaths:['private']}},
    remote:{workspace:'elsewhere',role:'sub-helper',status:'active',fallbackUsed:true,effectiveModel:'unrelated'}
  }},fromSettings(),view.focusedWorkspace,[],view.effective)
  assert.equal(data.roleActivity.helper,1)
  const saved: CollaborationProfile[] = []
  await fixture({'triad.state.get':{...view,...data},'triad.config.save':({profile}) => {
    saved.push(profile)
    return snapshot(profile)
  }}, async ui => {
    for (const text of ['已回退','越界']) assert.ok(ui.find({type:'Badge',text}))
    assert.ok(ui.find({type:'Text',text:/gpt-6-luna/}))
    assert.equal(ui.find({type:'Text',text:/unrelated|private/}),null)
    await ui.toggle({type:'Collapsible',label:'协作层级蓝图'})
    assert.ok(ui.find({type:'Text',text:/助手·DSH/}))
    await ui.select({label:'轻量执行协作者'},'codex')
    await ui.select({label:'轻量执行协作者 · 模型'},'fast')
    await ui.select({label:'轻量执行协作者 · 思考深度'},'low')
    await ui.press(save)
    assert.equal(saved[0].roles.research,'dsh')
    assert.deepEqual(saved[0].roleModels?.helper,{model:'fast',effort:'low'})
    assert.equal(saved[0].roleModels?.research,undefined)
  })
})
