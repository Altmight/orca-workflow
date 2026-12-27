import { assert, mockHost, mountWorker, test, type MockHostOptions } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { actionArgs, resolveNodeBinary, shimEntry, simulate, type Runner } from './actions.ts'
import type { ActionRequest, PanelStateSnapshot, SyncOrcaExpectedChange, SyncOrcaPreview } from './protocol'
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import process from 'node:process'
import { delimiter, join, resolve } from 'node:path'
import * as main from './worker.ts'
import { loadConfig, runtimePaths, atomicWrite, workspaceKey, updateConfig, readJson } from './runtime.ts'
import { reviewHeader, resolveMode } from './policy.ts'
import scenarios from './panel.check.ts'
import { presetProfile, normalizeProfile, type CollaborationStore } from './collaboration.ts'

const context = (workspaceId: string) => ({ workspaceId, displayName: workspaceId, branch: '', terminals: [] })
const launch = { agent: 'codex', workspaceId: 'project', workspaceKind: 'folder' as const, terminalId: 'a', command: 'codex', env: {} }
const prompt = (text: string) => ({ agent: 'codex', terminalId: 'a', inputKind: 'orchestration' as const, prompt: text })

async function fixture(
  run: (worker: Awaited<ReturnType<typeof mountWorker>>, api: OrcaWorkerApi) => Promise<void>,
  options: MockHostOptions = {},
  prepare?: () => void,
  runner: Runner = simulate,
  probeRunner: Runner = simulate
) {
  const previous = process.env.ORCA_WF_HOME
  const home = mkdtempSync(resolve(import.meta.dirname, 'test-home-'))
  process.env.ORCA_WF_HOME = home
  try {
    prepare?.()
    const host = mockHost({
      storage: options.storage,
      settings: {modelResearch: 'fixture', effortDev: 'high'},
      results: {
        'workspace.readContext': context('project'),
        'workspace.list': {workspaces: [], truncated: false},
        'agents.list': {agents: []}, 'statusBar.update': {ok:true}, 'notifications.show': {delivered: true},
        ...options.results
      }
    })
    let api!: OrcaWorkerApi
    const worker = await mountWorker({ default(orca) {
      api = orca
      return main.activateWorker(orca, request =>
        request.action === 'probe-models' ? probeRunner(request) : runner(request))
    }, deactivate: main.deactivate }, {host})
    try { await run(worker, api); assert.deepEqual(worker.refusals, []) }
    finally { await worker.deactivate() }
  } finally {
    if (previous === undefined) delete process.env.ORCA_WF_HOME
    else process.env.ORCA_WF_HOME = previous
    rmSync(home, {recursive: true})
  }
}

test('settings changes update profiles and defaults without losing overrides', () => fixture(async (worker, api) => {
  await worker.command('triad.mode.duo')
  await api.settings.set('modelResearch', '')
  await api.settings.set('defaultWorkspaceMode', 'team')
  await api.settings.set('leadBotMode', 'off')
  await new Promise(resolve => setTimeout(resolve, 10))
  const config = loadConfig()
  assert.deepEqual(config.profiles.research, {})
  assert.equal(config.defaultWorkspaceMode, 'team')
  assert.equal(config.leadBotMode, 'off')
  assert.equal(config.workspaceModes.project, 'duo')
}))

test('mode defaults, workspace changes, commands and runtime mirror', () => fixture(async worker => {
  const last = () => worker.host.callsOf('statusBar.update').at(-1) as {
    id: string; text: string; tone: string; tooltip: string
  }
  assert.equal(last().id, 'triad-mode')
  assert.equal(last().text, 'Triad: OFF (Solo)')
  assert.equal(last().tone, 'neutral')
  assert.match(last().tooltip, /Global default/)
  assert.deepEqual(loadConfig().profiles, {research: {model:'fixture'}, dev:{effort:'high'}, review:{}, duoDev:{}})
  for (const id of ['lead','scholar']) {
    await worker.emit('workspace.changed', {context: context(id)})
    assert.equal(last().id, 'triad-mode')
    assert.equal(last().text, 'Triad: TEAM · AGY+Codex+DSH')
    assert.equal(last().tone, 'accent')
  }
  await worker.emit('workspace.changed', {context: context('project')})
  assert.equal(await worker.command('triad.mode.cycle'), 'Triad: TEAM')
  for (const mode of ['duo','off','team']) {
    await worker.command('triad.mode.' + mode)
    assert.equal(loadConfig().workspaceModes.project, mode)
  }
  atomicWrite(runtimePaths().state, JSON.stringify({tasks:{t:{status:'active'}}}))
  assert.match(String(await worker.command('triad.status')), /active 1/)
}))

test('launch tags, terminal context and review constraints', () => fixture(async worker => {
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  assert.equal((await fire('[triad-wf] role=dev')).kind, 'deny')
  assert.equal((await fire('regular')).kind, 'continue')
  assert.equal((await worker.hooks.fire('agent.prompt.before', {
    ...prompt('[triad-wf role=dev]'), inputKind: 'driving'
  })).kind, 'continue')
  await worker.command('triad.mode.duo')
  assert.equal((await worker.hooks.fire('agent.launch.before', {...launch,env:{TRIAD_WF:'d'}})).kind, 'deny')
  const result = await worker.hooks.fire('agent.launch.before', launch)
  assert.deepEqual(worker.logs, [])
  assert.deepEqual(result, {
    kind:'continue', event:{...launch,env:{ TRIAD_WF_MODE:'duo', TRIAD_WF_WORKSPACE:'project', TRIAD_WF_LEADER:'antigravity', TRIAD_WF_COLLABORATORS:'antigravity,dsh' }}
  })
  await worker.emit('workspace.changed', {context:context('other')})
  const text = '[triad-wf role=review] check'
  assert.deepEqual(await fire(text), {kind:'continue',event:prompt(reviewHeader + '\n' + text)})
  assert.equal((await fire(text + ' delegation=auto')).kind, 'deny')
  assert.equal((await fire(text + ' write=true')).kind, 'deny')
  assert.equal((await fire('[triad-wf]\nrole=review writable=src')).kind, 'deny')
  assert.deepEqual(await fire(reviewHeader), {kind:'continue',event:prompt(reviewHeader)})
}))

test('review guard covers inline, prefix and YAML metadata after other keys', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const header of [
    '[triad-wf] task=x role=review',
    '[triad-wf task=x role=review]',
    '[triad-wf]\ntask=x\nrev=2 role=review',
    '[triad-wf]\r\n---\r\ntask: x\r\nrole: "review"\r\n---',
    '---\ntask: x\nrole: review\n---\n[triad-wf]'
  ]) {
    const text = header + '\nInspect this change.'
    assert.deepEqual(await fire(text), {kind:'continue', event:prompt(reviewHeader + '\n' + text)},header)
    assert.equal((await fire(header + '\ndelegation=auto')).kind,'deny',header)
    assert.equal((await fire(header + '\ndelegation: "required"')).kind,'deny',header)
    assert.equal((await fire(header + '\nwrite=true')).kind,'deny',header)
  }
  const safe = '[triad-wf] task=x role=review READ-ONLY delegation=forbidden'
  assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(safe)})
  const dev = '[triad-wf] task=x role=dev\n\nDocument role=review examples.'
  assert.deepEqual(await fire(dev), {kind:'continue',event:prompt(dev)})
}))

test('YAML review directives consume the entire value', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const check = async (line: string, inject: boolean) => {
    const text = '[triad-wf] role=review delegation=forbidden\n' + line
    assert.deepEqual(await worker.hooks.fire('agent.prompt.before', prompt(text)),
      {kind:'continue', event:prompt(inject ? reviewHeader + '\n' + text : text)}, line)
  }
  for (const line of ['task: Check READ-ONLY mode', '"task": Check READ-ONLY mode',
    "'task': Check READ-ONLY mode", 'mode: read-only later', 'task: mode=READ-ONLY',
    'READ-ONLY example', 'sandbox: "read-only" extra']) await check(line, true)
  for (const line of ['mode: read-only', 'READ-ONLY', '"access": "Read-Only"',
    "'sandbox': 'READ-ONLY'", 'task: Check READ-ONLY mode\nmode: READ-ONLY']) await check(line, false)
}))

test('nested YAML maps retain review constraints but scalar bodies cannot grant access', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  const prefix = '[triad-wf]\nmetadata:\n  role: review\n'
  assert.equal((await fire(prefix + '  write: true')).kind,'deny')
  assert.equal((await fire('[triad-wf] metadata:\n  role: review\n  write: true')).kind,'deny')
  const front = '---\nmetadata:\n  task: >-\n    title\n  role: review\n  write: true\n---\n[triad-wf]'
  assert.equal((await fire(front)).kind,'deny')
  const nested = prefix + '  delegation: forbidden\n  task: |\n    READ-ONLY'
  assert.deepEqual(await fire(nested), {kind:'continue',event:prompt(reviewHeader + '\n' + nested)})
  // Also supply the exact delegation flag so injection depends solely on the scalar.
  for (const value of ['|','>','|-','>-','check']) {
    const text = '[triad-wf] delegation=forbidden\nmetadata:\n  role: review\n  task: ' + value +
      '\n    READ-ONLY\n    [triad-wf READ-ONLY]'
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(reviewHeader + '\n' + text)}, value)
    assert.equal((await fire(text + '\n  write: true')).kind,'deny')
    const example = '[triad-wf] role=dev\ntask: ' + value + '\n  role: review\n  write: true'
    assert.deepEqual(await fire(example), {kind:'continue',event:prompt(example)}, value)
  }
}))

test('YAML scalar bodies and indented continuations cannot grant review access', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const prefix = '[triad-wf] role=review delegation=forbidden\n'
  for (const body of [
    'task: |\n  READ-ONLY', 'task: check\n  READ-ONLY', 'task: >\n  READ-ONLY',
    '"task": |-\r\n  first\r\n\r\n  READ-ONLY', "task: >-\n  mode: read-only",
    'task:\n  [triad-wf READ-ONLY]', '  READ-ONLY', 'task=check READ-ONLY'
  ]) {
    const text = prefix + body
    assert.deepEqual(await worker.hooks.fire('agent.prompt.before', prompt(text)),
      {kind:'continue',event:prompt(reviewHeader + '\n' + text)}, body)
  }
  for (const flag of ['READ-ONLY','mode: read-only']) {
    const text = prefix + 'task: |\n  more details\n' + flag
    assert.deepEqual(await worker.hooks.fire('agent.prompt.before', prompt(text)),
      {kind:'continue',event:prompt(text)}, flag)
  }
  // Same-indent YAML sequences must neither terminate metadata nor grant READ-ONLY.
  const seqDeny = '[triad-wf]\nmetadata:\n  tags:\n  - docs\n  - ci\nrole: review\nwrite: true'
  assert.equal((await worker.hooks.fire('agent.prompt.before', prompt(seqDeny))).kind, 'deny')
  const seqSiblingDeny = '[triad-wf]\nmetadata:\n  tags:\n  - docs\n  role: review\n  write: true'
  assert.equal((await worker.hooks.fire('agent.prompt.before', prompt(seqSiblingDeny))).kind, 'deny')
  const seqReadOnly = '[triad-wf] role=review delegation=forbidden\ntags:\n- READ-ONLY'
  assert.deepEqual(await worker.hooks.fire('agent.prompt.before', prompt(seqReadOnly)),
    {kind:'continue',event:prompt(reviewHeader + '\n' + seqReadOnly)})
}))

test('only a read-only directive can satisfy review policy, never the task name', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of ['task=READ-ONLY', 'task: READ-ONLY', 'task: Check READ-ONLY mode',
    'task="check READ-ONLY mode"', 'note=mode=READ-ONLY']) {
    const text = '[triad-wf] ' + field + ' role=review delegation=forbidden'
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(reviewHeader + '\n' + text)},text)
  }
  for (const flag of ['READ-ONLY','mode=READ-ONLY','access=READ-ONLY','sandbox=read-only']) {
    const text = '[triad-wf task=x role=review delegation=forbidden ' + flag + ']'
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)},text)
  }
}))

const custom = normalizeProfile({
  ...presetProfile('team'), preset: 'custom', collaborators: ['antigravity', 'codex'],
  roles: { leader: 'codex', dev: 'antigravity', review: 'codex', research: 'antigravity' }, delegation: 'required'
})

function runtimeStore() {
  return (loadConfig() as ReturnType<typeof loadConfig> & { collaboration: CollaborationStore }).collaboration
}

test('panel state combines the focused workspace, active runtime counts and legacy overrides', () => fixture(async worker => {
  atomicWrite(runtimePaths().state, JSON.stringify({ tasks: {
    t1: { status: 'active', role: 'dev' }, t2: { status: 'active', role: 'review' },
    t3: { status: 'completed', role: 'review' }
  } }))
  worker.host.respond('agents.list', { agents: ['working', 'done'].map(state => ({
    state, terminalId: state, title: 'Dev', agent: 'codex', stateStartedAt: 1
  })) })
  updateConfig(config => { config.workspaceModes.project = 'duo' })
  const state = await worker.request('triad.state.get')
  assert.equal(state.focusedWorkspace?.key, 'project')
  assert.equal(state.global.enabled, false)
  assert.deepEqual(state.runtime, { activeAgents: 1, activeTasks: 2, pendingReviews: 1, frozenLocks: 0, pendingGates: 0 })
  assert.deepEqual(state.workspaceOverride, presetProfile('duo'))
  assert.equal(state.effective.source, 'workspace')
  const reset = await worker.request('triad.workspace.reset', { workspaceKey: 'project' })
  assert.equal(reset.effective.mode, 'off')
  assert.equal(reset.effective.source, 'global')
  assert.equal(loadConfig().workspaceModes.project, undefined)
}))

test('global and canonical workspace saves persist both stores, post snapshots and update status', () => fixture(async worker => {
  const path = resolve(import.meta.dirname, '..')
  const key = workspaceKey(path)
  worker.host.respond('workspace.list', {
    workspaces: [{ id: 'project', path, hostId: 'local', branch: 'main', name: 'project', kind: 'folder' }],
    truncated: false
  })
  await worker.emit('workspace.changed', { context: context('project') })
  const global = await worker.request('triad.config.save', { scope: 'global', profile: presetProfile('duo') })
  assert.equal(global.focusedWorkspace?.key, key)
  assert.equal(global.effective.source, 'global')
  assert.equal(loadConfig().defaultWorkspaceMode, 'duo')
  assert.deepEqual(runtimeStore().global, presetProfile('duo'))
  const state = await worker.request('triad.config.save', { scope: 'workspace', workspaceKey: key, profile: custom })
  assert.deepEqual(state.workspaceOverride, custom)
  assert.deepEqual(runtimeStore().workspaces[key], custom)
  assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
  assert.equal(loadConfig().workspaceModes[key], 'team')
  assert.equal(loadConfig().workspaceModes.project, undefined)
  assert.deepEqual(worker.posts.at(-1), { event: 'triad.state.changed', payload: state })
  const status = worker.host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string; tone: string }
  assert.equal(status.text, 'Triad: CUSTOM · AGY+Codex')
  assert.equal(status.tone, 'accent')
  assert.match(status.tooltip, /Workspace override.*custom.*Leader: Codex.*Dev: AGY.*Review: Codex.*Research: AGY/)
  const reset = await worker.request('triad.workspace.reset', { workspaceKey: key })
  assert.equal(reset.effective.mode, 'duo')
  assert.equal(reset.workspaceOverride, null)
  assert.equal(runtimeStore().workspaces[key], undefined)
  assert.equal(loadConfig().workspaceModes[key], undefined)
  assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
  assert.deepEqual(worker.posts.at(-1)?.payload, reset)
}))

test('settings and workspace events refresh open panels without clobbering custom profiles', () => fixture(async (worker, api) => {
  await worker.request('triad.config.save', { scope: 'global', profile: custom })
  await worker.request('triad.config.save', { scope: 'workspace', profile: presetProfile('duo') })
  await api.settings.set('effortDev', 'medium')
  const state = await worker.request('triad.state.get')
  assert.deepEqual(state.global, custom)
  assert.deepEqual(state.workspaceOverride, presetProfile('duo'))
  assert.equal(loadConfig().profiles.dev.effort, 'medium')
  await api.settings.set('defaultWorkspaceMode', 'duo')
  const changed = await worker.request('triad.state.get')
  assert.deepEqual(changed.global, presetProfile('duo'))
  assert.deepEqual(changed.workspaceOverride, state.workspaceOverride)
  assert.deepEqual(worker.posts.at(-1)?.payload, changed)
  await worker.emit('workspace.changed', { context: context('other') })
  const other = await worker.request('triad.state.get')
  assert.equal(other.workspaceOverride, null)
  assert.deepEqual(other.effective.profile, changed.global)
  assert.deepEqual(worker.posts.at(-1)?.payload, other)
  assert.deepEqual(runtimeStore().workspaces.project, state.workspaceOverride)
}))

test('bot legacy overrides, panel mode writes, command cycle and reset use the same target', () => fixture(async worker => {
  updateConfig(config => { config.botOverrides.lead = 'duo' })
  await worker.emit('workspace.changed', { context: context('lead') })
  const initial = await worker.request('triad.state.get')
  assert.equal(initial.focusedWorkspace?.bot, 'lead')
  assert.equal(initial.effective.mode, 'duo')
  assert.equal(initial.effective.hasWorkspaceOverride, true)
  const local = await worker.request('triad.mode.set', { scope: 'workspace', mode: 'off' })
  assert.deepEqual(local.workspaceOverride, presetProfile('duo', false))
  assert.equal(loadConfig().botOverrides.lead, 'off')
  for (const [command, mode] of [['cycle', 'team'], ['duo', 'duo'], ['off', 'off'], ['team', 'team']]) {
    await worker.command('triad.mode.' + command)
    const state = await worker.request('triad.state.get')
    assert.equal(state.effective.mode, mode)
    assert.equal(loadConfig().botOverrides.lead, mode)
    assert.equal(loadConfig().workspaceModes.lead, mode)
    assert.deepEqual(worker.posts.at(-1)?.payload, state)
    assert.deepEqual(runtimeStore().workspaces.lead, state.workspaceOverride)
  }
  await worker.request('triad.mode.set', { scope: 'global', mode: 'duo' })
  const reset = await worker.request('triad.workspace.reset', { workspaceKey: 'lead' })
  assert.equal(loadConfig().botOverrides.lead, undefined)
  assert.equal(loadConfig().workspaceModes.lead, undefined)
  assert.equal(reset.workspaceOverride, null)
  assert.equal(reset.effective.mode, 'duo')
  assert.equal(reset.effective.source, 'global')
}))

test('stale workspace writes are rejected and global saves work without focus', () => fixture(async worker => {
  await assert.rejects(worker.request('triad.config.save', {
    scope: 'workspace', workspaceKey: 'elsewhere', profile: custom
  }), /workspace/)
  await assert.rejects(worker.request('triad.workspace.reset', { workspaceKey: 'elsewhere' }), /workspace/)
  await worker.emit('workspace.changed', { context: null })
  await assert.rejects(worker.request('triad.mode.set', { scope: 'workspace', mode: 'team' }), /workspace/)
  const state = await worker.request('triad.config.save', { scope: 'global', profile: custom })
  assert.equal(state.focusedWorkspace, null)
  assert.deepEqual(state.effective.profile, custom)
  assert.deepEqual(runtimeStore().workspaces, {})
}))

test('custom role addendum preserves the review guard and skips non-orchestration prompts', () => fixture(async worker => {
  await worker.request('triad.config.save', { scope: 'workspace', profile: custom })
  const started = await worker.hooks.fire('agent.launch.before', launch)
  assert.equal(started.kind, 'continue')
  assert.equal(started.event.env.TRIAD_WF_LEADER, 'codex')
  assert.equal(started.event.env.TRIAD_WF_COLLABORATORS, 'antigravity,codex')
  const text = '[triad-wf role=review] inspect'
  const review = await worker.hooks.fire('agent.prompt.before', prompt(text))
  assert.equal(review.kind, 'continue')
  assert.ok(review.event.prompt.startsWith(reviewHeader + '\n' + text + '\n'))
  assert.match(review.event.prompt, /leader=codex collaborators=antigravity\+codex.*dev=antigravity.*review=codex.*research=antigravity.*required/)
  assert.equal((await worker.hooks.fire('agent.prompt.before', prompt(text + ' write=true'))).kind, 'deny')
  const driving = { ...prompt(text), inputKind: 'driving' as const }
  assert.deepEqual(await worker.hooks.fire('agent.prompt.before', driving), { kind: 'continue', event: driving })
}))

test('worker retries transient runtime locks and fails boundedly without writing storage', () => fixture(async worker => {
  const lock = runtimePaths().config + '.lock'
  atomicWrite(lock, 'busy')
  setTimeout(() => unlinkSync(lock), 5)
  await worker.command('triad.mode.team')
  assert.equal(loadConfig().workspaceModes.project, 'team')
  atomicWrite(lock, 'busy')
  await assert.rejects(worker.request('triad.mode.set', { scope: 'workspace', mode: 'duo' }), /Busy lock/)
  assert.equal(loadConfig().workspaceModes.project, 'team')
  assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
}))

test('activation can rebuild the runtime mirror from saved panel profiles', () => fixture(async worker => {
  await worker.request('triad.config.save', { scope: 'global', profile: custom })
  await worker.request('triad.mode.set', { scope: 'workspace', mode: 'duo' })
  unlinkSync(runtimePaths().config)
  const restarted = await mountWorker(main, { host: worker.host })
  try {
    const state = await restarted.request('triad.state.get')
    assert.deepEqual(state.global, custom)
    assert.deepEqual(state.workspaceOverride, presetProfile('duo'))
    assert.equal(loadConfig().defaultWorkspaceMode, 'team')
    assert.equal(loadConfig().workspaceModes.project, 'duo')
    assert.deepEqual(runtimeStore(), worker.host.data().storage.collaborationConfig)
    assert.deepEqual(restarted.refusals, [])
  } finally { await restarted.deactivate() }
}))

test('every panel check scenario starts without creating runtime or task files', async () => {
  for (const scenario of Object.values(scenarios)) {
    assert.equal(scenario.storage.__triadCheckMemoryOnly, true)
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      assert.deepEqual(state.global, scenario.storage.collaborationConfig.global)
      assert.equal(state.runtime.activeAgents, scenario.results['agents.list'].agents.length)
      assert.equal(readJson(runtimePaths().config, null), null)
      assert.equal(readJson(runtimePaths().state, null), null)
    }, scenario)
  }
})

test('memory-only checks never read or overwrite runtime files, including settings, commands and hooks', () =>
  fixture(async (worker, api) => {
    worker.host.respond('workspace.list', {
      workspaces: [{ id: 'other', path: '/demo', hostId: 'local', branch: 'main', name: 'other', kind: 'folder' }],
      truncated: false
    })
    await worker.emit('workspace.changed', { context: context('other') })
    await api.settings.set('defaultWorkspaceMode', 'team')
    const state = await worker.request('triad.state.get')
    assert.equal(state.effective.mode, 'team')
    assert.equal(state.runtime.activeTasks, 0)
    await worker.command('triad.mode.duo')
    assert.equal((await worker.request('triad.state.get')).effective.mode, 'duo')
    const saved = await worker.request('triad.config.save', { scope: 'workspace', profile: custom })
    assert.deepEqual(saved.workspaceOverride, custom)
    assert.equal((await worker.hooks.fire('agent.launch.before', { ...launch, workspaceId: 'other' })).kind, 'continue')
    assert.equal((await worker.hooks.fire('agent.prompt.before', prompt('inspect'))).kind, 'continue')
    assert.match(String(await worker.command('triad.status')), /AGY\+Codex/)
    const reset = await worker.request('triad.workspace.reset', { workspaceKey: '/demo' })
    assert.equal(reset.workspaceOverride, null)
    assert.deepEqual(worker.logs, [])
    assert.equal(readFileSync(runtimePaths().config, 'utf8'), 'invalid config')
    assert.equal(readFileSync(runtimePaths().state, 'utf8'), 'invalid state')
  }, { storage: { __triadCheckMemoryOnly: true } }, () => {
    atomicWrite(runtimePaths().config, 'invalid config')
    atomicWrite(runtimePaths().state, 'invalid state')
  }))

test('a busy path mirror still broadcasts new focus and routes terminals and commands to the new path', () =>
  fixture(async worker => {
    await worker.command('triad.mode.team')
    const path = resolve(import.meta.dirname, '..')
    const key = workspaceKey(path)
    const lock = runtimePaths().config + '.lock'
    worker.host.respond('workspace.list', {
      workspaces: [{ id: 'next', path, hostId: 'local', branch: 'new', name: 'Next', kind: 'folder' }],
      truncated: false
    })
    await worker.hooks.fire('agent.launch.before', launch)
    atomicWrite(lock, 'busy')
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'next', displayName: 'Next', branch: 'new', terminals: [{ id: 'a' }] }
    })
    assert.match(worker.logs.join(' '), /Busy lock/)
    const bar = worker.host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
    assert.equal(bar.text, 'Triad: OFF (Solo)')
    assert.match(bar.tooltip, /Next/)
    const state = await worker.request('triad.state.get')
    assert.deepEqual(state.focusedWorkspace, {
      workspaceId: 'next', displayName: 'Next', branch: 'new', path: key, key, bot: null
    })
    assert.deepEqual(worker.posts.at(-1), { event: 'triad.state.changed', payload: state })
    assert.equal(state.effective.mode, 'off')
    assert.equal((await worker.hooks.fire('agent.prompt.before', prompt('[triad-wf role=dev]'))).kind, 'deny')
    assert.equal(loadConfig().workspacePaths.next, undefined)
    unlinkSync(lock)
    await worker.command('triad.mode.duo')
    const config = loadConfig()
    assert.equal(config.workspaceModes.project, 'team')
    assert.equal(config.workspaceModes[key], 'duo')
    assert.equal(config.workspacePaths.next, key)
    assert.deepEqual(runtimeStore().workspaces[key], presetProfile('duo'))
    assert.deepEqual(runtimeStore().workspaces.project, presetProfile('team'))
  }))

test('stored lead and scholar overrides restore CLI and panel modes together and clear on reset', () =>
  fixture(async (worker, api) => {
    for (const bot of ['lead', 'scholar'] as const) {
      await worker.emit('workspace.changed', { context: context(bot) })
      const state = await worker.request('triad.state.get')
      assert.equal(state.effective.mode, 'duo')
      assert.equal(loadConfig().workspaceModes[bot], 'duo')
      assert.equal(resolveMode(loadConfig(), bot, bot), state.effective.mode)
      const reset = await worker.request('triad.workspace.reset', { workspaceKey: bot })
      assert.equal(reset.effective.mode, 'team')
      assert.equal(reset.workspaceOverride, null)
      await api.settings.set('modelDev', bot)
      const refreshed = await worker.request('triad.state.get')
      assert.equal(refreshed.effective.source, 'global')
      assert.equal(loadConfig().botOverrides[bot], undefined)
      assert.equal(loadConfig().workspaceModes[bot], undefined)
      assert.equal(resolveMode(loadConfig(), bot, bot), refreshed.effective.mode)
    }
  }, { storage: {
    collaborationConfig: { version: 1, global: presetProfile('team'), workspaces: { lead: presetProfile('duo') } },
    workspaceModes: { lead: 'off', scholar: 'duo' }
  } }))

test('reset through a canonical bot path also removes the stored short name', () =>
  fixture(async (worker, api) => {
    const path = resolve(import.meta.dirname, '.orca', 'bots', 'lead')
    const key = workspaceKey(path)
    worker.host.respond('workspace.list', {
      workspaces: [{ id: 'opaque', path, hostId: 'local', branch: 'main', name: 'bot', kind: 'folder' }],
      truncated: false
    })
    await worker.emit('workspace.changed', { context: context('opaque') })
    const state = await worker.request('triad.state.get')
    assert.equal(state.focusedWorkspace?.bot, 'lead')
    assert.equal(state.effective.mode, 'duo')
    await worker.request('triad.workspace.reset', { workspaceKey: key })
    await api.settings.set('effortDev', 'medium')
    const refreshed = await worker.request('triad.state.get')
    assert.equal(refreshed.effective.source, 'global')
    assert.equal(resolveMode(loadConfig(), key, 'lead'), 'team')
    assert.deepEqual(runtimeStore().workspaces, {})
    assert.deepEqual(loadConfig().workspaceModes, {})
    assert.deepEqual(loadConfig().botOverrides, {})
  }, { storage: { workspaceModes: { lead: 'duo' } } }))

const leadPath = workspaceKey(resolve(import.meta.dirname, '.orca', 'bots', 'lead'))
const leadHost = (profile = presetProfile('duo')) => ({
  storage: { collaborationConfig: { version: 1, global: presetProfile('team'), workspaces: { lead: profile } } },
  results: { 'workspace.readContext': context('lead') }
})
const leadList = {
  workspaces: [{ id: 'opaque', path: leadPath, hostId: 'local', branch: 'main', name: 'bot', kind: 'folder' }],
  truncated: false
}

test('a structured short bot override wins over a legacy canonical path on restore and focus', () =>
  fixture(async (worker, api) => {
    for (const id of ['opaque', 'lead', leadPath]) {
      await worker.emit('workspace.changed', { context: context(id) })
      await api.settings.set('modelDev', id)
      const state = await worker.request('triad.state.get')
      assert.deepEqual(state.workspaceOverride, presetProfile('duo'))
      assert.equal(resolveMode(loadConfig(), leadPath, 'lead'), 'duo')
      assert.deepEqual(loadConfig().workspaceModes, { [leadPath]: 'duo' })
      assert.deepEqual(runtimeStore().workspaces, { [leadPath]: presetProfile('duo') })
      assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
    }
  }, {
    storage: { ...leadHost().storage, workspaceModes: { [leadPath]: 'off' } },
    results: { 'workspace.readContext': context('opaque'), 'workspace.list': leadList }
  }))

test('a custom AGY roster survives canonical focus, disable, re-enable and reset via either alias', () =>
  fixture(async worker => {
    worker.host.respond('workspace.list', leadList)
    await worker.emit('workspace.changed', { context: context('opaque') })
    const check = async (enabled: boolean) => {
      const state = await worker.request('triad.state.get')
      assert.deepEqual(state.workspaceOverride, { ...custom, enabled })
      assert.equal(state.effective.mode, enabled ? 'team' : 'off')
      assert.equal(resolveMode(loadConfig(), leadPath, 'lead'), state.effective.mode)
      assert.deepEqual(runtimeStore().workspaces, { [leadPath]: state.workspaceOverride })
    }
    await check(true)
    await worker.command('triad.mode.off')
    await check(false)
    await worker.emit('workspace.changed', { context: context('lead') })
    await worker.request('triad.mode.set', { scope: 'workspace', workspaceKey: 'lead', mode: 'team' })
    await check(true)
    await worker.request('triad.config.save', { scope: 'workspace', workspaceKey: leadPath, profile: { ...custom, enabled: false } })
    await check(false)
    await worker.command('triad.mode.cycle')
    await check(true)
    await worker.request('triad.workspace.reset', { workspaceKey: 'lead' })
    assert.deepEqual(runtimeStore().workspaces, {})
    assert.deepEqual(loadConfig().workspaceModes, {})
    assert.deepEqual(loadConfig().botOverrides, {})
  }, leadHost(custom)))

test('a global save imports CLI bot mode changes without reviving the old profile', () =>
  fixture(async worker => {
    updateConfig(config => { config.botOverrides.lead = 'off' })
    const state = await worker.request('triad.config.save', { scope: 'global', profile: custom })
    assert.deepEqual(state.workspaceOverride, presetProfile('duo', false))
    assert.equal(state.effective.mode, 'off')
    assert.deepEqual(await worker.request('triad.state.get'), state)
    assert.equal(resolveMode(loadConfig(), 'lead', 'lead'), 'off')
    assert.equal(loadConfig().workspaceModes.lead, 'off')
    assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
    assert.deepEqual(runtimeStore().global, custom)
  }, leadHost()))

test('snapshots reconcile CLI additions, removals and alias edits even outside the focused workspace', () =>
  fixture(async (worker, api) => {
    updateConfig(config => {
      delete config.botOverrides.lead
      config.botOverrides.scholar = 'off'
      config.workspaceModes.project = 'duo'
    })
    const inherited = await worker.request('triad.state.get')
    assert.equal(inherited.workspaceOverride, null)
    assert.equal(inherited.effective.mode, resolveMode(loadConfig(), 'lead', 'lead'))
    assert.equal(loadConfig().workspaceModes.lead, undefined)
    assert.equal(runtimeStore().workspaces.scholar.enabled, false)
    assert.deepEqual(runtimeStore().workspaces.project, presetProfile('duo'))
    updateConfig(config => {
      config.botOverrides.lead = 'duo'
      delete config.workspaceModes.project
    })
    const added = await worker.request('triad.mode.set', { scope: 'global', mode: 'off' })
    assert.equal(added.effective.mode, 'duo')
    assert.equal(runtimeStore().workspaces.project, undefined)
    updateConfig(config => { config.workspaceModes[leadPath] = 'off' })
    const disabled = await worker.request('triad.state.get')
    assert.deepEqual(disabled.workspaceOverride, presetProfile('duo', false))
    assert.equal(resolveMode(loadConfig(), leadPath, 'lead'), 'off')
    await api.settings.set('effortDev', 'medium')
    assert.deepEqual((await worker.request('triad.state.get')).workspaceOverride, disabled.workspaceOverride)
    assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
    updateConfig(config => { config.botOverrides.lead = 'team' })
    await worker.command('triad.mode.duo')
    assert.equal(resolveMode(loadConfig(), leadPath, 'lead'), 'duo')
  }, leadHost()))

test('ordinary CLI workspace modes reconcile on refresh and global saves without losing custom roles', () =>
  fixture(async worker => {
    await worker.request('triad.config.save', { scope: 'workspace', profile: custom })
    updateConfig(config => { config.workspaceModes.project = 'off' })
    const disabled = await worker.request('triad.state.get')
    assert.deepEqual(disabled.workspaceOverride, { ...custom, enabled: false })
    updateConfig(config => { config.workspaceModes.project = 'team' })
    const enabled = await worker.request('triad.mode.set', { scope: 'global', mode: 'duo' })
    assert.deepEqual(enabled.workspaceOverride, custom)
    assert.equal(resolveMode(loadConfig(), 'project'), enabled.effective.mode)
    assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
  }))

test('an intervening CLI bot edit survives restarting a worker with the previous stored profile', () =>
  fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.deepEqual(state.workspaceOverride, { ...custom, enabled: false })
    assert.equal(resolveMode(loadConfig(), 'lead', 'lead'), 'off')
    assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
  }, leadHost(custom), () => {
    atomicWrite(runtimePaths().config, JSON.stringify({
      collaboration: leadHost(custom).storage.collaborationConfig,
      workspaceModes: { lead: 'team' }, botOverrides: { lead: 'off' }
    }))
  }))

test('a locked CLI refresh reports the live mode and persists the edit when the lock clears', () =>
  fixture(async worker => {
    const lock = runtimePaths().config + '.lock'
    updateConfig(config => { config.botOverrides.lead = 'off' })
    atomicWrite(lock, 'busy')
    const pending = await worker.request('triad.state.get')
    assert.equal(pending.effective.mode, resolveMode(loadConfig(), 'lead', 'lead'))
    assert.match(worker.logs.join(' '), /Busy lock/)
    unlinkSync(lock)
    const saved = await worker.request('triad.state.get')
    assert.deepEqual(saved.workspaceOverride, presetProfile('duo', false))
    assert.deepEqual(runtimeStore().workspaces.lead, saved.workspaceOverride)
    assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
  }, leadHost()))

test('a stale legacy canonical storage mode never overrides an existing disk bot mirror on restart', () =>
  fixture(async (worker, api) => {
    await worker.emit('workspace.changed', { context: context('lead') })
    const state = await worker.request('triad.state.get')
    assert.equal(state.effective.mode, 'duo')
    assert.deepEqual(state.workspaceOverride, presetProfile('duo'))
    const config = loadConfig()
    assert.equal(resolveMode(config, 'lead', 'lead'), 'duo')
    assert.equal(resolveMode(config, leadPath, 'lead'), 'duo')
    assert.equal(config.workspaceModes.lead, 'duo')
    assert.equal(config.workspaceModes[leadPath], undefined)
    assert.equal(config.botOverrides.lead, 'duo')
    assert.deepEqual(runtimeStore().workspaces, { lead: presetProfile('duo') })
    assert.equal((worker.host.data().storage.workspaceModes as Record<string, unknown>)[leadPath], undefined)
  }, {
    storage: {
      collaborationConfig: { version: 1, global: presetProfile('team'), workspaces: { lead: presetProfile('duo') } },
      workspaceModes: { [leadPath]: 'off' }
    },
    results: { 'workspace.readContext': context('lead') }
  }, () => {
    atomicWrite(runtimePaths().config, JSON.stringify({
      collaboration: { version: 1, global: presetProfile('team'), workspaces: { lead: presetProfile('duo') } },
      workspaceModes: { lead: 'duo' },
      botOverrides: { lead: 'duo' }
    }))
  }))

test('deleting both disk bot mode entries before restart is not resurrected from stored profiles', () =>
  fixture(async (worker, api) => {
    await worker.emit('workspace.changed', { context: context('lead') })
    const state = await worker.request('triad.state.get')
    assert.equal(state.workspaceOverride, null)
    assert.equal(state.effective.source, 'global')
    assert.equal(state.effective.mode, 'team')
    const config = loadConfig()
    assert.equal(config.botOverrides.lead, undefined)
    assert.equal(config.workspaceModes.lead, undefined)
    assert.equal(config.workspaceModes[leadPath], undefined)
    assert.equal(resolveMode(config, 'lead', 'lead'), state.effective.mode)
    assert.equal(resolveMode(config, leadPath, 'lead'), state.effective.mode)
    assert.deepEqual(runtimeStore().workspaces, {})
  }, {
    storage: {
      collaborationConfig: { version: 1, global: presetProfile('team'), workspaces: { lead: presetProfile('duo') } },
      workspaceModes: { lead: 'duo', [leadPath]: 'duo' }
    },
    results: { 'workspace.readContext': context('lead') }
  }, () => {
    atomicWrite(runtimePaths().config, JSON.stringify({
      collaboration: { version: 1, global: presetProfile('team'), workspaces: { lead: presetProfile('duo') } },
      workspaceModes: {},
      botOverrides: {}
    }))
  }))

test('a locked canonical bot mode edit reports the CLI bot override and syncs once unlocked', () =>
  fixture(async worker => {
    const lock = runtimePaths().config + '.lock'
    updateConfig(config => { config.workspaceModes[leadPath] = 'off' })
    atomicWrite(lock, 'busy')
    const pending = await worker.request('triad.state.get')
    assert.equal(pending.effective.mode, 'duo')
    assert.equal(loadConfig().botOverrides.lead, 'duo')
    assert.equal(resolveMode(loadConfig(), leadPath, 'lead'), 'duo')
    assert.equal(pending.effective.mode, resolveMode(loadConfig(), leadPath, 'lead'))
    assert.match(worker.logs.join(' '), /Busy lock/)
    unlinkSync(lock)
    const saved = await worker.request('triad.state.get')
    assert.equal(saved.effective.mode, 'off')
    assert.deepEqual(saved.workspaceOverride, presetProfile('duo', false))
    const config = loadConfig()
    assert.equal(config.botOverrides.lead, 'off')
    assert.deepEqual(Object.values(config.workspaceModes), ['off'])
    assert.equal(resolveMode(config, leadPath, 'lead'), 'off')
    assert.equal(resolveMode(config, 'lead', 'lead'), 'off')
    assert.deepEqual(Object.values(runtimeStore().workspaces), [saved.workspaceOverride])
  }, leadHost()))

test('a locked non-bot workspace edit matches CLI resolveMode while locked and persists after', () =>
  fixture(async worker => {
    await worker.command('triad.mode.team')
    const lock = runtimePaths().config + '.lock'
    updateConfig(config => { config.workspaceModes.project = 'off' })
    atomicWrite(lock, 'busy')
    const pending = await worker.request('triad.state.get')
    assert.equal(pending.effective.mode, 'off')
    assert.equal(pending.effective.mode, resolveMode(loadConfig(), 'project'))
    assert.match(worker.logs.join(' '), /Busy lock/)
    unlinkSync(lock)
    const saved = await worker.request('triad.state.get')
    assert.equal(saved.effective.mode, 'off')
    assert.equal(resolveMode(loadConfig(), 'project'), 'off')
    assert.equal(runtimeStore().workspaces.project.enabled, false)
  }))

test('read-only status, launch and prompt honor botOverrides off when a locked canonical duo edit conflicts', () =>
  fixture(async worker => {
    const lock = runtimePaths().config + '.lock'
    updateConfig(config => { config.workspaceModes[leadPath] = 'duo' })
    atomicWrite(lock, 'busy')
    const state = await worker.request('triad.state.get')
    assert.equal(state.effective.mode, 'off')
    assert.match(worker.logs.join(' '), /Busy lock/)
    assert.match(String(await worker.command('triad.status')), /^Triad: OFF \(Solo\)/)
    const tagged = { ...launch, workspaceId: 'lead', command: 'codex --orchestration' }
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', tagged), {
      kind: 'continue',
      event: { ...tagged, env: { TRIAD_WF_MODE: 'off', TRIAD_WF_WORKSPACE: 'lead',
        TRIAD_WF_LEADER: 'antigravity', TRIAD_WF_COLLABORATORS: 'antigravity,dsh' } }
    })
    assert.equal((await worker.hooks.fire('agent.prompt.before', prompt('[triad-wf role=dev]'))).kind, 'deny')
    unlinkSync(lock)
  }, leadHost(presetProfile('duo', false))))

test('read-only status, launch and prompt honor botOverrides duo when a locked canonical off edit conflicts', () =>
  fixture(async worker => {
    const lock = runtimePaths().config + '.lock'
    updateConfig(config => { config.workspaceModes[leadPath] = 'off' })
    atomicWrite(lock, 'busy')
    const state = await worker.request('triad.state.get')
    assert.equal(state.effective.mode, 'duo')
    assert.match(worker.logs.join(' '), /Busy lock/)
    assert.match(String(await worker.command('triad.status')), /^Triad: DUO/)
    const tagged = { ...launch, workspaceId: 'lead', command: 'codex --orchestration' }
    assert.equal((await worker.hooks.fire('agent.launch.before', tagged)).kind, 'deny')
    const untagged = { ...launch, workspaceId: 'lead' }
    assert.deepEqual(await worker.hooks.fire('agent.launch.before', untagged), {
      kind: 'continue',
      event: { ...untagged, env: { TRIAD_WF_MODE: 'duo', TRIAD_WF_WORKSPACE: 'lead',
        TRIAD_WF_LEADER: 'antigravity', TRIAD_WF_COLLABORATORS: 'antigravity,dsh' } }
    })
    assert.equal((await worker.hooks.fire('agent.prompt.before', prompt('[triad-wf role=dev]'))).kind, 'continue')
    unlinkSync(lock)
  }, leadHost()))

test('role model saves respect locks and leave legacy Settings intact', () =>
  fixture(async (worker, api) => {
    const profile = { ...presetProfile('team'), roleModels: { dev: { model: ' fast ', effort: ' low ' } } }
    const save = () => worker.request('triad.config.save', { scope: 'global', profile })
    const lock = runtimePaths().config + '.lock'
    atomicWrite(lock, 'occupied')
    try { await assert.rejects(save(), /Busy lock/) } finally { unlinkSync(lock) }
    assert.equal(loadConfig().collaboration?.global.roleModels, undefined)
    const state = await save()
    assert.deepEqual(state.global.roleModels, { dev: { model: 'fast', effort: 'low' } })
    assert.deepEqual(loadConfig().collaboration?.global, state.global)
    assert.equal(await api.settings.get('effortDev'), 'high')
  }))

test('automatic probe is nonblocking, coalesces requests and broadcasts the latest workspace', async () => {
  const calls: ActionRequest[] = []
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  await fixture(async worker => {
    assert.equal((await worker.request('triad.state.get')).agentModels.status, 'loading')
    const force = () => worker.request('triad.models.probe', { force: true })
    const first = force(), second = force()
    await worker.emit('workspace.changed', { context: context('other') })
    await worker.emit('workspace.changed', { context: context('last') })
    await worker.request('triad.state.get')
    assert.deepEqual(calls, [{ action: 'probe-models', workspace: 'project' }])
    release()
    const results = await Promise.all([first, second])
    assert.equal(results[0].agentModels.status, 'ready')
    assert.equal(results[1].agentModels.agents.codex?.models[0].id, 'gpt-6.3-astra')
    assert.equal((worker.posts.at(-1)?.payload as PanelStateSnapshot).agentModels.status, 'ready')
    assert.equal((await worker.request('triad.models.probe', {})).agentModels.status, 'ready')
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], { action: 'probe-models', workspace: 'last' })
    await force()
    assert.equal(calls.length, 3)
    await worker.emit('workspace.changed', { context: context('other') })
    await worker.request('triad.state.get')
    assert.equal(calls.length, 4)
  }, {}, undefined, simulate, async request => {
    calls.push(request)
    await blocked
    return simulate(request)
  })
})

test('probe failures are nonfatal and a global catalog is reused across focus changes', async () => {
  let calls = 0
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.agentModels.status, 'error')
    assert.match(state.agentModels.error ?? '', /offline/)
    assert.equal(state.focusedWorkspace?.key, 'project')
    const next = await worker.request('triad.models.probe', { force: true })
    assert.equal(next.agentModels.status, 'ready')
    await worker.emit('workspace.changed', { context: context('elsewhere') })
    await worker.request('triad.state.get')
    assert.equal(calls, 2)
    const failed = await worker.request('triad.models.probe', { force: true })
    assert.equal(failed.agentModels.status, 'error')
    assert.equal(failed.agentModels.agents.dsh?.models.length, 1)
  }, {}, undefined, simulate, async () => {
    if (++calls !== 2) throw new Error('offline')
    return { agents: { dsh: { agent: 'dsh', models: [{ id: 'test' }] } } }
  })
})

const requests: ActionRequest[] = [
  { action: 'sync', workspace: 'work space' }, { action: 'sync-orca', bot: 'lead' },
  { action: 'sync-orca', bot: 'lead', apply: false }, { action: 'authorize-rework', taskId: 't', gateId: 'g', reason: 'ok' },
  { action: 'unfreeze', taskId: 't', reason: 'exit confirmed' }, { action: 'stop', taskId: 't' }
]

test('Orca Desktop resolves the first Node on PATH, then standard installs, then the binary name', () => {
  const runtime = 'D:\\Orca\\resources\\runtime\\bun-aot\\orca-runtime.exe'
  const windows = process.platform === 'win32'
  const binary = windows ? 'node.exe' : 'node'
  const dir = resolve('custom node')
  const first = join(dir, binary)
  const standard = windows ? 'C:\\Program Files\\nodejs\\node.exe' : '/opt/homebrew/bin/node'
  const PATH = [resolve('missing'), `"${dir}"`, resolve('later')].join(delimiter)
  const exists = (path: string) => [first, resolve('later', binary), standard].includes(path)
  assert.equal(resolveNodeBinary({ PATH }, runtime, exists), first)
  assert.equal(resolveNodeBinary({ Path: PATH }, runtime, exists), first)
  assert.equal(resolveNodeBinary({}, runtime, exists), standard)
  assert.equal(resolveNodeBinary({}, runtime, () => false), binary)
})

test('a valid absolute Node override takes priority over the current Node executable', () => {
  const node = process.platform === 'win32' ? 'C:\\Program Files\\nodejs\\node.exe' : '/usr/local/bin/node'
  const override = resolve('custom', 'node')
  assert.equal(resolveNodeBinary({}, node, () => false), node)
  assert.equal(resolveNodeBinary({ ORCA_WF_NODE: ` ${override} ` }, node, path => path === override), override)
  assert.equal(resolveNodeBinary({ ORCA_WF_NODE: override }, node, () => false), node)
  assert.equal(resolveNodeBinary({ ORCA_WF_NODE: 'relative' }, node, () => true), node)
})

test('bootstrap shims and action arguments never interpolate shell commands', () => {
  assert.equal(shimEntry('node "D:\\a b\\100%%\\cli\\bin\\orca-wf.mjs" %*\r\n'), 'D:\\a b\\100%\\cli\\bin\\orca-wf.mjs')
  assert.equal(shimEntry("#!/bin/sh\nexec node '/a b/cli/bin/orca-wf.mjs' \"$@\"\n"), '/a b/cli/bin/orca-wf.mjs')
  assert.equal(shimEntry("exec node '/a'\\''b/cli/bin/orca-wf.mjs' \"$@\""), "/a'b/cli/bin/orca-wf.mjs")
  assert.equal(shimEntry('node "D:\\other.mjs" %*'), undefined)
  assert.deepEqual(actionArgs({ action: 'probe-models', workspace: 'work space' }),
    ['models', '--workspace', 'work space', '--json'])
  assert.deepEqual(actionArgs({ action: 'probe-models' }), ['models', '--json'])
  assert.deepEqual(requests.map(actionArgs), [
    ['sync', '--workspace', 'work space', '--json'], ['sync-orca', '--bot', 'lead', '--json'],
    ['sync-orca', '--bot', 'lead', '--json'], ['authorize-rework', 't', '--gate', 'g', '--reason', 'ok', '--json'],
    ['unfreeze', 't', '--reason', 'exit confirmed', '--json'], ['stop', 't', '--json']
  ])
})

test('actions serialize, recover from errors, refresh state and preserve reports between requests', async () => {
  const calls: ActionRequest[] = []
  let running = 0
  const runner: Runner = async r => {
    calls.push(r)
    assert.equal(++running, 1)
    await new Promise(resolve => setTimeout(resolve, 3))
    running--
    switch (r.action) {
      case 'sync': {
        if (!r.workspace) throw new Error('CLI unavailable')
        if (r.workspace === 'failed') return { errors: ['sync failed'] }
        atomicWrite(runtimePaths().state, JSON.stringify({ tasks: { t: { status: 'active' } } }))
        return { text: 'Synced' }
      }
      case 'probe-models': return simulate(r)
      case 'sync-orca': return { dryRun: !r.apply, bots: [], globalDefaultAgent: {
        current: null, desired: null, writable: false, status: 'skipped' } }
      default: return { id: r.taskId }
    }
  }
  await fixture(async worker => {
    const run = (request: ActionRequest) => worker.request('triad.action.run', request)
    await assert.rejects(run({ action: 'sync', fix: true } as ActionRequest), /Unexpected/)
    await assert.rejects(run({ action: 'stop', taskId: 'a&b' }), /Invalid/)
    assert.equal(calls.length, 0)
    await assert.rejects(run({ action: 'sync' }), /CLI unavailable/)
    await assert.rejects(run({ action: 'sync', workspace: 'failed' }), /sync failed/)
    const results = await Promise.all(requests.map(run))
    assert.deepEqual(calls.slice(2), requests)
    assert.equal(results[0].message, 'Synced')
    assert.equal(results[0].snapshot.runtime.activeTasks, 1)
    assert.equal(results[1].snapshot.syncOrca?.dryRun, true)
    assert.equal(results[2].snapshot.syncOrca?.dryRun, true)
    const state = await worker.request('triad.state.get')
    assert.equal(state.syncOrca?.dryRun, true)
  }, {}, undefined, runner)
})

test('Overview distinguishes local approval from confirmed native gate resolution', async () => {
  const request = { action: 'authorize-rework', taskId: 'checkout', gateId: 'gate_checkout', reason: 'fix' } as const
  for (const [output, message] of [
    [{ orcaGateResolved: true }, '已批准返工并同步解除 Orca 门禁'],
    [{ orcaGateResolved: false, orcaGateError: 'offline' }, '本地返工已批准，但 Orca 门禁未同步解除: offline'],
    [{}, '已批准返工']
  ] as const) {
    await fixture(async worker => {
      const result = await worker.request('triad.action.run', request)
      assert.equal(result.message, message)
    }, {}, undefined, async r => {
      assert.deepEqual(r, request)
      return { text: 'authorized revision', ...output }
    })
  }
})

test('memory checks serve stored tasks, ignore injected runners and leave the home empty', () =>
  fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.gates[0].gateId, 'gate_checkout')
    assert.equal(state.gates[0].orcaGateId, 'gate_native')
    const task = state.tasks.find(t => t.id === 'checkout')!
    assert.equal(task.recipe, 'node-cli')
    assert.equal(task.orcaTaskId, 'task_checkout')
    assert.deepEqual(task.deps, ['metrics'])
    assert.deepEqual(task.orcaDeps, ['task_metrics'])
    assert.equal(task.gateId, 'gate_native')
    assert.equal(state.frozenItems[0].id, 'docs')
    assert.equal(state.agentModels.status, 'ready')
    assert.equal((await worker.request('triad.models.probe', { force: true })).agentModels.status, 'ready')
    const manual = await worker.request('triad.action.run', { action: 'probe-models', workspace: 'example' })
    assert.equal(manual.snapshot.agentModels.agents.dsh?.models[0].id, '["deepseek-account","deepseek-flash"]')
    await worker.request('triad.config.save', { scope: 'global', profile: presetProfile('duo') })
    for (const r of requests) await worker.request('triad.action.run', r)
    await assert.rejects(worker.request('triad.action.run', { action: 'sync-orca', apply: true,
      expectedChanges: [leadChange] }), /同步预览已过期/)
    assert.equal((await worker.request('triad.state.get')).global.preset, 'duo')
    assert.deepEqual(readdirSync(runtimePaths().home), [])
  }, scenarios.activeGateAndFrozen, undefined, async () => { throw new Error('Runner must stay idle') },
  async () => { throw new Error('Probe must stay idle') }))

test('custom role scenario publishes the occupied roster to the status bar', () =>
  fixture(async worker => {
    const bar = worker.host.callsOf('statusBar.update').at(-1) as { text: string }
    assert.equal(bar.text, 'Triad: CUSTOM · AGY+Codex')
  }, scenarios.customRoleStatusSync))

test('runtime watcher broadcasts external task and mode changes without manual refresh', () =>
  fixture(async worker => {
    atomicWrite(runtimePaths().state, JSON.stringify({ tasks: { t: { status: 'active', pendingGateId: 'g' } } }))
    updateConfig(config => { config.workspaceModes.project = 'duo' })
    for (let i = 0; i < 40; i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      const state = worker.posts.at(-1)?.payload as PanelStateSnapshot
      if (state.runtime.pendingGates === 1 && state.effective.mode === 'duo') return
    }
    assert.ok(false, 'Expected automatic runtime refresh')
  }))

const leadChange: SyncOrcaExpectedChange = { bot: 'lead', current: 'codex', desired: 'antigravity' }
const scholarChange: SyncOrcaExpectedChange = { bot: 'scholar', current: 'antigravity', desired: 'dsh' }
const syncPreview = { action: 'sync-orca' } as const
const syncApply = { ...syncPreview, apply: true, expectedChanges: [leadChange] } satisfies ActionRequest

function syncReport(changes: SyncOrcaExpectedChange[], apply = false): SyncOrcaPreview {
  return {
    dryRun: !apply,
    globalDefaultAgent: { current: 'codex', desired: 'antigravity', status: 'drift', writable: false },
    bots: changes.map(change => ({ ...change, status: apply ? 'synced' : 'drift', applied: apply }))
  }
}

test('global leader save erases preview and stale confirmation publishes new drift without writes', async () => {
  const calls: ActionRequest[] = []
  const after = syncReport([{ ...leadChange, desired: 'dsh' }, scholarChange])
  await fixture(async worker => {
    const before = await worker.request('triad.action.run', syncPreview)
    assert.deepEqual(before.snapshot.syncOrca, syncReport([leadChange]))
    const profile = normalizeProfile({ ...presetProfile('team'), preset: 'custom',
      roles: { ...presetProfile('team').roles, leader: 'dsh' } })
    const saved = await worker.request('triad.config.save', { scope: 'global', profile })
    assert.equal(saved.syncOrca, null)
    assert.equal((worker.posts.at(-1)?.payload as PanelStateSnapshot).syncOrca, null)
    await assert.rejects(worker.request('triad.action.run', syncApply),
      /同步预览已过期，配置或机器人状态已变化，请重新核对最新预览后再确认应用。/)
    assert.deepEqual((worker.posts.at(-1)?.payload as PanelStateSnapshot).syncOrca, after)
    assert.deepEqual((await worker.request('triad.state.get')).syncOrca, after)
    assert.deepEqual(calls, [syncPreview, { ...syncPreview, bot: undefined, apply: false }])
  }, {}, undefined, async request => {
    calls.push(request)
    return loadConfig().collaboration?.global.roles.leader === 'dsh' ? after : syncReport([leadChange])
  })
})

test('missing, additional, replaced and independently edited bot drift always block apply', async () => {
  const calls: ActionRequest[] = []
  let fresh = syncReport([])
  await fixture(async worker => {
    // @ts-expect-error A malformed request from an untyped panel must also fail at runtime.
    await assert.rejects(worker.request('triad.action.run', { ...syncPreview, apply: true }), /expectedChanges/)
    // @ts-expect-error An empty list cannot authorize a write.
    await assert.rejects(worker.request('triad.action.run', { ...syncPreview, apply: true, expectedChanges: [] }), /expectedChanges/)
    assert.equal(calls.length, 0)
    for (const changes of [[], [leadChange, scholarChange], [scholarChange],
      [{ ...leadChange, current: 'other' }], [{ ...leadChange, desired: 'dsh' as const }]]) {
      fresh = syncReport(changes)
      await assert.rejects(worker.request('triad.action.run', syncApply), /同步预览已过期/)
      assert.deepEqual((worker.posts.at(-1)?.payload as PanelStateSnapshot).syncOrca, fresh)
    }
    assert.equal(calls.length, 5)
    assert.ok(calls.every(r => r.action === 'sync-orca' && r.apply === false))
  }, {}, undefined, async request => { calls.push(request); return fresh })
})

test('matching preview scopes the CLI write to lead and keeps the unchanged scholar row', async () => {
  const calls: ActionRequest[] = []
  const fresh = syncReport([leadChange])
  const unchanged = { ...scholarChange, desired: 'antigravity', status: 'in_sync' as const, applied: false }
  fresh.bots.push(unchanged)
  await fixture(async worker => {
    await worker.request('triad.action.run', syncPreview)
    const result = await worker.request('triad.action.run', syncApply)
    assert.deepEqual(calls.map(actionArgs), [
      ['sync-orca', '--json'], ['sync-orca', '--json'], ['sync-orca', '--bot', 'lead', '--apply',
        '--expected-current', 'codex', '--expected-desired', 'antigravity', '--json']
    ])
    assert.deepEqual(actionArgs(syncApply), actionArgs(calls[2]))
    assert.throws(() => actionArgs({ ...syncApply, bot: 'scholar' }), /Mismatched/)
    assert.throws(() => actionArgs({ ...syncApply, expectedChanges: [leadChange, scholarChange] }), /exactly one/)
    assert.equal(result.snapshot.syncOrca?.dryRun, false)
    assert.deepEqual(result.snapshot.syncOrca?.bots, [syncReport([leadChange], true).bots[0], unchanged])
    assert.deepEqual(result.output, result.snapshot.syncOrca)
    assert.deepEqual(worker.posts.at(-1), { event: 'triad.state.changed', payload: result.snapshot })
  }, {}, undefined, async request => {
    calls.push(request)
    return request.action === 'sync-orca' && request.apply ? syncReport([leadChange], true) : fresh
  })
})

test('worker passes confirmed agents into the final CLI check and clears a raced preview', async () => {
  const writes: string[] = []
  const calls: string[][] = []
  let live = 'codex'
  const runner: Runner = async request => {
    const args = actionArgs(request)
    calls.push(args)
    if (!args.includes('--apply')) {
      const preview = syncReport([{ ...leadChange, current: live }])
      // A separate host edit lands after the worker's fresh read but before the CLI write.
      if (calls.length === 2) live = 'dsh'
      return preview
    }
    const flag = (name: string) => args[args.indexOf(name) + 1]
    if (flag('--expected-current') !== live || flag('--expected-desired') !== 'antigravity') {
      throw new Error('Stale sync-orca preview for lead')
    }
    writes.push(flag('--bot'))
    return syncReport([leadChange], true)
  }
  await fixture(async worker => {
    await worker.request('triad.action.run', syncPreview)
    await assert.rejects(worker.request('triad.action.run', syncApply), /Stale sync-orca preview/)
    assert.deepEqual(calls[2], ['sync-orca', '--bot', 'lead', '--apply', '--expected-current', 'codex',
      '--expected-desired', 'antigravity', '--json'])
    assert.deepEqual(writes, [])
    assert.equal((worker.posts.at(-1)?.payload as PanelStateSnapshot).syncOrca, null)
    live = 'codex'
    const result = await worker.request('triad.action.run', syncApply)
    assert.deepEqual(writes, ['lead'])
    assert.equal(result.snapshot.syncOrca?.bots[0].status, 'synced')
  }, {}, undefined, runner)
})

test('reordered changes apply once per confirmed bot and a partial failure clears stale status', async () => {
  const calls: ActionRequest[] = []
  let fail = false
  await fixture(async worker => {
    const apply = { ...syncApply, expectedChanges: [scholarChange, leadChange] } satisfies ActionRequest
    const result = await worker.request('triad.action.run', apply)
    assert.deepEqual(calls, [
      { ...syncPreview, bot: undefined, apply: false },
      { ...syncPreview, bot: 'lead', apply: true, expectedChanges: [leadChange] },
      { ...syncPreview, bot: 'scholar', apply: true, expectedChanges: [scholarChange] }
    ])
    assert.deepEqual(result.snapshot.syncOrca?.bots, syncReport([leadChange, scholarChange], true).bots)
    fail = true
    await assert.rejects(worker.request('triad.action.run', apply), /scholar offline/)
    assert.equal((worker.posts.at(-1)?.payload as PanelStateSnapshot).syncOrca, null)
  }, {}, undefined, async request => {
    calls.push(request)
    if (request.action !== 'sync-orca' || !request.apply) return syncReport([leadChange, scholarChange])
    if (request.bot === 'scholar' && fail) throw new Error('scholar offline')
    return syncReport([request.bot === 'lead' ? leadChange : scholarChange], true)
  })
})

test('only settings and configuration notifications invalidate bot previews', () =>
  fixture(async (worker, api) => {
    const preview = async () => {
      const result = await worker.request('triad.action.run', syncPreview)
      assert.ok(result.snapshot.syncOrca)
    }
    const changed = async (edit: () => void) => {
      const count = worker.posts.length
      edit()
      for (let i = 0; i < 40 && worker.posts.length === count; i++) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.ok(worker.posts.length > count)
      return worker.posts.at(-1)?.payload as PanelStateSnapshot
    }
    await preview()
    const state = await changed(() => atomicWrite(runtimePaths().state, '{"tasks":{}}'))
    assert.ok(state.syncOrca)
    await preview()
    const config = await changed(() => updateConfig(c => { c.profiles.dev.model = 'new' }))
    assert.equal(config.syncOrca, null)
    await preview()
    const both = await changed(() => {
      atomicWrite(runtimePaths().state, '{"tasks":{},"audit":[]}')
      updateConfig(c => { c.profiles.dev.model = 'newer' })
    })
    assert.equal(both.syncOrca, null)
    await preview()
    await api.settings.set('defaultWorkspaceMode', 'duo')
    assert.equal((await worker.request('triad.state.get')).syncOrca, null)
  }, {}, undefined, async () => syncReport([leadChange])))
