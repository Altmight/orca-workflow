import { assert, mockHost, mountWorker, test, type MockHostOptions } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { actionArgs, resolveNodeBinary, shimEntry, simulate, type Runner } from './actions.ts'
import type { ActionRequest, PanelStateSnapshot, SyncOrcaExpectedChange, SyncOrcaPreview } from './protocol'
import { mkdtempSync, utimesSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import process from 'node:process'
import { delimiter, join, resolve } from 'node:path'
import * as main from './worker.ts'
import { createStateReader, loadConfig, locked, runtimePaths, atomicWrite, workspaceKey, updateConfig, readJson } from './runtime.ts'
import { buildWorkbenchData } from './workbench.ts'
import { fromSettings, reviewHeader, resolveMode } from './policy.ts'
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
  probeRunner: Runner = simulate,
  wrapApi: (api: OrcaWorkerApi) => OrcaWorkerApi = api => api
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
      api = wrapApi(orca)
      return main.activateWorker(api, request =>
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
  atomicWrite(runtimePaths().state, JSON.stringify({tasks:{t:{status:'active',workspace:'project'}}}))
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
    t1: { status: 'active', role: 'dev', workspace: 'project' }, t2: { status: 'active', role: 'review', workspace: 'project' },
    t3: { status: 'completed', role: 'review' }
  } }))
  worker.host.respond('agents.list', { agents: ['working', 'done'].map(state => ({
    state, terminalId: state, title: 'Dev', agent: 'codex', stateStartedAt: 1
  })) })
  updateConfig(config => { config.workspaceModes.project = 'duo' })
  const state = await worker.request('triad.state.get')
  assert.equal(state.focusedWorkspace?.key, 'project')
  assert.equal(state.global.enabled, false)
  assert.deepEqual(state.agents, [{ id: 'working', name: 'Dev', agent: 'codex', status: 'working', workspace: '' }])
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

for (const [saved, mode] of [['team', 'off'], ['off', 'duo']] as const) {
  for (const scenario of ['startup lock', 'malformed effort'] as const) {
    test(`${scenario} honors CLI ${saved} to ${mode} in panel, status and both hooks through recovery`, async () => {
      const profile = presetProfile('team', saved === 'team')
      const collaboration = { version: 1, global: presetProfile('team'), workspaces: { project: profile } }
      const storage = { collaborationConfig: collaboration, workspaceModes: { project: saved } }
      const locked = scenario === 'startup lock'
      await fixture(async worker => {
        const file = runtimePaths().config
        if (!locked) {
          assert.equal((await worker.request('triad.state.get')).effective.mode, saved)
          const config = loadConfig()
          config.workspaceModes.project = mode
          atomicWrite(file, JSON.stringify({ ...config, profiles: { ...config.profiles, review: { effort: 42 } } }))
        }
        const original = readFileSync(file, 'utf8')
        const check = async (warning: boolean) => {
          const expected = resolveMode(loadConfig(), 'project')
          assert.equal(expected, mode)
          const state = await worker.request('triad.state.get')
          assert.equal(state.effective.mode, expected)
          assert.equal(state.workspaceOverride?.enabled, mode !== 'off')
          assert.equal(state.workspaceMatrix.find(row => row.isFocused)?.mode, expected)
          if (warning) assert.match(state.warnings.join(' '), locked ? /runtime-config.*锁/ : /runtime-config.*无效/)
          else assert.deepEqual(state.warnings, [])
          const prefix = 'Triad: ' + expected.toUpperCase()
          const bar = worker.host.callsOf('statusBar.update').at(-1) as { text: string }
          assert.ok(bar.text.startsWith(prefix))
          const status = String(await worker.command('triad.status'))
          assert.ok(status.startsWith(prefix))
          assert.equal(status.includes('runtime-config.json'), warning)
          const started = await worker.hooks.fire('agent.launch.before', launch)
          assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_MODE, expected)
          const tagged = await worker.hooks.fire('agent.prompt.before', prompt('[triad-wf role=dev] implement'))
          assert.equal(tagged.kind, expected === 'off' ? 'deny' : 'continue')
        }
        if (locked) assert.equal((worker.posts.at(-1)?.payload as PanelStateSnapshot).effective.mode, mode)
        await check(true)
        await check(true)
        assert.equal(readFileSync(file, 'utf8'), original)
        assert.deepEqual(worker.host.data().storage.collaborationConfig, collaboration)
        if (locked) unlinkSync(file + '.lock')
        else updateConfig(config => { config.profiles.review = {} })
        await check(false)
        assert.equal(resolveMode(loadConfig(), 'project'), mode)
        assert.deepEqual(runtimeStore().workspaces.project, mode === 'off' ? presetProfile('team', false) : presetProfile('duo'))
      }, { storage }, () => {
        if (!locked) return
        const file = runtimePaths().config
        atomicWrite(file, JSON.stringify({ ...fromSettings(), collaboration, workspaceModes: { project: mode } }))
        atomicWrite(file + '.lock', 'busy')
      })
    })
  }
}

for (const workspace of ['project', 'lead'] as const) {
  const bot = workspace === 'lead' ? workspace : undefined
  const results = { 'workspace.readContext': context(workspace) }
  const collaboration = {
    version: 1, global: presetProfile('team', false), workspaces: { [workspace]: presetProfile('team') }
  }
  const defaults = fromSettings({ defaultWorkspaceMode: 'off', leadBotMode: 'off' })
  const malformed = { ...defaults.profiles, review: { effort: 42 } }

  for (const scenario of ['startup lock', 'malformed effort'] as const) {
    test(`${scenario} respects a deleted ${workspace} override in the panel, status and both hooks`, async () => {
      const locked = scenario === 'startup lock'
      const disk = JSON.stringify({ ...defaults, collaboration, profiles: locked ? defaults.profiles : malformed })
      const storage = { collaborationConfig: collaboration, workspaceModes: { [workspace]: 'team' } }
      await fixture(async worker => {
        const file = runtimePaths().config
        const check = async (degraded: boolean) => {
          assert.equal(resolveMode(loadConfig(), workspace, bot), 'off')
          const state = await worker.request('triad.state.get')
          assert.equal(state.effective.mode, 'off')
          assert.equal(state.workspaceOverride, null)
          assert.equal(state.workspaceMatrix.find(row => row.isFocused)?.mode, 'off')
          if (degraded) assert.match(state.warnings.join(' '), locked ? /runtime-config.*锁/ : /runtime-config.*无效/)
          else assert.deepEqual(state.warnings, [])
          assert.match(String(await worker.command('triad.status')), /^Triad: OFF/)
          const started = await worker.hooks.fire('agent.launch.before', { ...launch, workspaceId: workspace })
          assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_MODE, 'off')
          const tagged = await worker.hooks.fire('agent.prompt.before', prompt('[triad-wf role=dev] implement'))
          assert.equal(tagged.kind, 'deny')
        }
        assert.equal((worker.posts.at(-1)?.payload as PanelStateSnapshot).effective.mode, 'off')
        await check(true)
        await check(true)
        assert.equal(readFileSync(file, 'utf8'), disk)
        assert.deepEqual(worker.host.data().storage.collaborationConfig, collaboration)
        if (locked) unlinkSync(file + '.lock')
        else atomicWrite(file, JSON.stringify({ ...defaults, collaboration }))
        await check(false)
        assert.deepEqual(runtimeStore().workspaces, {})
      }, { results, storage }, () => {
        atomicWrite(runtimePaths().config, disk)
        if (locked) atomicWrite(runtimePaths().config + '.lock', 'busy')
      })
    })

    test(`${scenario} preserves explicit ${workspace} modes including an explicit OFF`, () =>
      fixture(async worker => {
        const profiles = scenario === 'startup lock' ? defaults.profiles : malformed
        for (const mode of ['off', 'duo', 'team'] as const) {
          const overrides = bot ? { botOverrides: { lead: mode } } : { workspaceModes: { project: mode } }
          const disk = JSON.stringify({ ...defaults, collaboration, ...overrides, profiles })
          atomicWrite(runtimePaths().config, disk)
          const state = await worker.request('triad.state.get')
          assert.equal(state.effective.mode, mode)
          assert.equal(state.workspaceOverride?.enabled, mode !== 'off')
          assert.equal(readFileSync(runtimePaths().config, 'utf8'), disk)
        }
      }, { results }, () => {
        if (scenario === 'startup lock') atomicWrite(runtimePaths().config + '.lock', 'busy')
      }))
  }

  test(`empty maps without a disk profile preserve a fresh storage-only ${workspace} override`, () =>
    fixture(async worker => {
      const restored = await worker.request('triad.state.get')
      assert.deepEqual(restored.workspaceOverride, presetProfile('team'))
      assert.equal(resolveMode(loadConfig(), workspace, bot), 'team')
    }, { results, storage: { collaborationConfig: collaboration } }, () => {
      atomicWrite(runtimePaths().config, JSON.stringify(defaults))
    }))

  test(`a structured-only ${workspace} profile survives startup lock and the first writable mirror`, () =>
    fixture(async worker => {
      const initial = await worker.request('triad.state.get')
      assert.deepEqual(initial.workspaceOverride, presetProfile('team'))
      unlinkSync(runtimePaths().config + '.lock')
      const restored = await worker.request('triad.state.get')
      assert.deepEqual(restored.workspaceOverride, initial.workspaceOverride)
      assert.equal(resolveMode(loadConfig(), workspace, bot), 'team')
    }, { results }, () => {
      atomicWrite(runtimePaths().config, JSON.stringify({ collaboration, leadBotMode: 'off' }))
      atomicWrite(runtimePaths().config + '.lock', 'busy')
    }))
}

test('a mode-only disk file beats stale storage even after startup unlock without a profile baseline', () =>
  fixture(async worker => {
    const file = runtimePaths().config
    const pending = await worker.request('triad.state.get')
    assert.equal(pending.effective.mode, 'off')
    assert.equal(pending.effective.mode, resolveMode(loadConfig(), 'project'))
    assert.deepEqual(pending.workspaceOverride, { ...custom, enabled: false })
    unlinkSync(file + '.lock')
    const restored = await worker.request('triad.state.get')
    assert.equal(restored.effective.mode, 'off')
    assert.deepEqual(restored.workspaceOverride, { ...custom, enabled: false })
    assert.deepEqual(restored.warnings, [])
    assert.equal(resolveMode(loadConfig(), 'project'), 'off')
  }, { storage: {
    collaborationConfig: { version: 1, global: presetProfile('team'), workspaces: { project: custom } }
  } }, () => {
    atomicWrite(runtimePaths().config, JSON.stringify({ workspaceModes: { project: 'off' } }))
    atomicWrite(runtimePaths().config + '.lock', 'busy')
  }))

test('partial repair keeps canonical modes, structured disk roles and direct bot overrides ahead of aliases', () =>
  fixture(async worker => {
    const file = runtimePaths().config
    const before = readFileSync(file, 'utf8')
    const state = await worker.request('triad.state.get')
    assert.equal(state.effective.mode, resolveMode(loadConfig(), 'project'))
    assert.deepEqual(state.workspaceOverride, { ...custom, enabled: false })
    assert.equal(state.workspaceMatrix.find(row => row.key === 'lead')?.mode, 'duo')
    assert.equal(readFileSync(file, 'utf8'), before)
    updateConfig(config => { config.profiles.review = {} })
    const restored = await worker.request('triad.state.get')
    assert.deepEqual(restored.warnings, [])
    assert.deepEqual(restored.workspaceOverride, state.workspaceOverride)
    assert.equal(resolveMode(loadConfig(), 'project'), 'off')
    assert.equal(resolveMode(loadConfig(), 'lead', 'lead'), 'duo')
  }, { storage: { collaborationConfig: {
    version: 1, global: presetProfile('team'), workspaces: { canonical: presetProfile('team') }
  } } }, () => atomicWrite(runtimePaths().config, JSON.stringify({
    ...fromSettings(), workspacePaths: { project: 'canonical' },
    workspaceModes: { canonical: 'off', project: 'team', lead: 'team' }, botOverrides: { lead: 'duo' },
    profiles: { ...fromSettings().profiles, review: { effort: 42 } },
    collaboration: { version: 1, global: presetProfile('team'), workspaces: { canonical: custom, lead: presetProfile('team') } }
  }))))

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
  { action: 'sync-orca', bot: 'lead' }, { action: 'sync-orca', bot: 'lead', apply: false }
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
    ['sync-orca', '--bot', 'lead', '--json'], ['sync-orca', '--bot', 'lead', '--json']
  ])
})

test('rejects retired actions before execution and serializes Bot previews after failures', async () => {
  let calls = 0, running = 0
  await fixture(async worker => {
    for (const action of ['sync', 'authorize-rework', 'unfreeze', 'stop']) {
      // @ts-expect-error Exercise the IPC boundary with untyped clients.
      await assert.rejects(worker.request('triad.action.run', { action }), /Unknown action/)
    }
    assert.equal(calls, 0)
    const preview = () => worker.request('triad.action.run', { action: 'sync-orca' })
    await assert.rejects(preview(), /CLI unavailable/)
    await Promise.all([preview(), preview()])
    assert.equal(calls, 3)
    assert.ok((await worker.request('triad.state.get')).syncOrca)
  }, {}, undefined, async request => {
    if (!calls++) throw new Error('CLI unavailable')
    assert.equal(++running, 1)
    await new Promise(resolve => setTimeout(resolve, 5))
    running--
    return simulate(request)
  })
})

test('memory checks serve stored tasks, ignore injected runners and leave the home empty', () =>
  fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.deepEqual(state.gates, [{ id: 'checkout', reason: '已达返工上限 (2/2)：重试时重复扣款' }])
    assert.deepEqual(state.frozenItems, [{ id: 'docs', reason: '无法确认代理退出' }])
    assert.deepEqual(state.roleActivity, { dev: 1, review: 1, research: 1 })
    assert.equal('tasks' in state, false)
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
    atomicWrite(runtimePaths().state, JSON.stringify({ tasks: { t: { status: 'active', workspace: 'project', pendingGateId: 'g' } } }))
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

test('throwing or rejected storage reads keep all registrations functional without writes or CLI calls', async () => {
  for (const synchronous of [false, true]) {
    const calls: ActionRequest[] = []
    const runner: Runner = async request => { calls.push(request); return simulate(request) }
    const warning = /存储.*内存/
    await fixture(async worker => {
      assert.deepEqual(readdirSync(runtimePaths().home), [])
      assert.equal(worker.host.callsOf('statusBar.update').length, 1)
      assert.match((worker.posts.at(-1)?.payload as PanelStateSnapshot).warnings.join(' '), warning)
      for (let i = 0; i < 2; i++) {
        const state = await worker.request('triad.state.get')
        assert.equal(state.focusedWorkspace?.key, 'project')
        assert.equal(state.effective.mode, 'off')
        assert.equal(state.workflowAvailable, false)
        assert.match(state.warnings.join(' '), warning)
      }
      assert.match(String(await worker.command('triad.status')), warning)
      const started = await worker.hooks.fire('agent.launch.before', launch)
      assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_MODE, 'off')
      assert.equal((await worker.hooks.fire('agent.prompt.before', prompt('[triad-wf role=dev]'))).kind, 'deny')
      await worker.emit('workspace.changed', { context: context('other') })
      assert.equal((await worker.request('triad.state.get')).focusedWorkspace?.key, 'other')
      assert.equal(await worker.command('triad.mode.cycle'), 'Triad: TEAM')
      for (const mode of ['off', 'team', 'duo']) {
        assert.equal(await worker.command('triad.mode.' + mode), 'Triad: ' + mode.toUpperCase())
      }
      assert.equal((await worker.request('triad.mode.set', { scope: 'workspace', mode: 'team' })).effective.mode, 'team')
      const saved = await worker.request('triad.config.save', { scope: 'workspace', profile: custom })
      assert.deepEqual(saved.workspaceOverride, custom)
      assert.equal((await worker.request('triad.workspace.reset', { workspaceKey: 'other' })).workspaceOverride, null)
      assert.equal((await worker.request('triad.models.probe', { force: true })).agentModels.status, 'error')
      const probe = await worker.request('triad.action.run', { action: 'probe-models' })
      assert.match(probe.snapshot.warnings.join(' '), warning)
      await assert.rejects(worker.request('triad.action.run', syncPreview), warning)
      assert.deepEqual(calls, [])
      assert.deepEqual(worker.host.data().storage, {})
      assert.deepEqual(readdirSync(runtimePaths().home), [])
    }, {}, undefined, runner, runner, api => ({
      ...api, storage: { ...api.storage, get() {
        const error = new Error('storage unavailable')
        if (synchronous) throw error
        return Promise.reject(error)
      } }
    }))
  }
})

test('later startup read failures also isolate the worker before mirroring or probing', async () => {
  const fail = () => Promise.reject(new Error('host unavailable'))
  const failures: ((api: OrcaWorkerApi) => OrcaWorkerApi)[] = [
    api => ({ ...api, settings: { ...api.settings, get: fail } }),
    api => ({ ...api, storage: { ...api.storage, get: key =>
      key === 'workspaceModes' ? fail() : api.storage.get(key) } }),
    api => ({ ...api, host: { ...api.host, call: (name, ...args) => {
      if (name === 'workspace.readContext') throw new Error('context unavailable')
      return api.host.call(name, ...args)
    } } })
  ]
  for (const wrap of failures) {
    let calls = 0
    const runner: Runner = async request => { calls++; return simulate(request) }
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      assert.match(state.warnings.join(' '), /内存/)
      assert.equal(state.effective.mode, 'off')
      assert.ok(worker.host.callsOf('statusBar.update').length >= 2)
      assert.deepEqual(worker.logs, [])
      await worker.emit('workspace.changed', { context: context('other') })
      assert.equal(await worker.command('triad.mode.team'), 'Triad: TEAM')
      assert.equal((await worker.request('triad.state.get')).effective.mode, 'team')
      assert.equal(calls, 0)
      assert.deepEqual(worker.host.data().storage, {})
      assert.deepEqual(readdirSync(runtimePaths().home), [])
    }, {}, undefined, runner, runner, wrap)
  }
})

test('memory-only state read failures remain nonfatal on every refresh', async () => {
  let reads = 0
  await fixture(async worker => {
    for (let i = 0; i < 2; i++) {
      const state = await worker.request('triad.state.get')
      assert.equal(state.workflowAvailable, false)
      assert.match(state.warnings.join(' '), /存储读取失败/)
    }
    assert.ok(reads >= 3)
    assert.deepEqual(worker.logs, [])
    assert.deepEqual(readdirSync(runtimePaths().home), [])
  }, scenarios.defaultTeam, undefined, simulate, simulate, api => ({
    ...api, storage: { ...api.storage, get(key) {
      if (key !== '__triadCheckState') return api.storage.get(key)
      reads++
      return Promise.reject(new Error('state unavailable'))
    } }
  }))
})

test('corrupt files keep the panel, commands, workspace events and both hooks available until repair', () =>
  fixture(async worker => {
    const { config, state } = runtimePaths()
    const snapshot = await worker.request('triad.state.get')
    assert.match(snapshot.warnings.join(' '), /runtime-config\.json.*state\.json/)
    assert.equal(snapshot.workflowAvailable, false)
    assert.equal(snapshot.focusedWorkspace?.key, 'project')
    assert.match(String(await worker.command('triad.status')), /state\.json/)
    const result = await worker.hooks.fire('agent.launch.before', launch)
    assert.equal(result.kind === 'continue' && result.event.env.TRIAD_WF_MODE, 'off')
    assert.equal((await worker.hooks.fire('agent.prompt.before', prompt('[triad-wf role=dev]'))).kind, 'deny')
    await worker.emit('workspace.changed', { context: context('other') })
    assert.equal((await worker.request('triad.state.get')).focusedWorkspace?.key, 'other')
    assert.equal(readFileSync(config, 'utf8'), '{')
    assert.equal(readFileSync(state, 'utf8'), '[')
    atomicWrite(config, '{}')
    atomicWrite(state, '{"tasks":{}}')
    assert.deepEqual((await worker.request('triad.state.get')).warnings, [])
    assert.equal(await worker.command('triad.mode.team'), 'Triad: TEAM')
  }, {}, () => {
    atomicWrite(runtimePaths().config, '{')
    atomicWrite(runtimePaths().state, '[')
  }))

for (const scope of ['workspace', 'global'] as const) {
  test(`legacy Custom ${scope} migrates on activation and supports probing and saves`, async () => {
    const legacy = {
      enabled: true, preset: 'custom', delegation: 'auto',
      ...(scope === 'workspace' ? {
        collaborators: ['codex', 'dsh'], roles: { dev: 'codex', review: 'codex', research: 'dsh' }
      } : {
        collaborators: ['codex', 'agy', 'claude', 'agy'],
        roles: { leader: 'agy', dev: 'agy', review: 'claude', research: 'claude' }
      })
    }
    const collaboration = scope === 'workspace'
      ? { version: 1, global: presetProfile('duo'), workspaces: { project: legacy } }
      : { version: 1, global: legacy, workspaces: {} }
    const expected = normalizeProfile(legacy)
    const persisted = () => scope === 'workspace' ? runtimeStore().workspaces.project : runtimeStore().global
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      assert.deepEqual(state.warnings, [])
      assert.equal(state.effective.source, scope)
      assert.equal(state.effective.profile.roles.leader, 'antigravity')
      assert.deepEqual(state.effective.profile, expected)
      assert.deepEqual(persisted(), expected)
      assert.ok(state.agentModels.status !== 'idle')
      const probed = await worker.request('triad.models.probe', { force: true })
      assert.equal(probed.agentModels.status, 'ready')
      assert.ok(probed.agentModels.agents.codex?.models.length)
      const profile = { ...expected, delegation: 'required' as const }
      const saved = await worker.request('triad.config.save', { scope, profile })
      assert.deepEqual(saved.warnings, [])
      assert.deepEqual(saved.effective.profile, profile)
      assert.deepEqual(persisted(), profile)
    }, {}, () => atomicWrite(runtimePaths().config, JSON.stringify({ collaboration })))
  })
}

test('an unknown agent in a legacy Custom override still blocks writes without rewriting the file', async () => {
  const legacy = { ...custom, collaborators: ['agy', 'codex'], roles: { dev: 'unknown' } }
  const input = JSON.stringify({ collaboration: {
    version: 1, global: presetProfile('team'), workspaces: { project: legacy }
  } })
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.match(state.warnings.join(' '), /runtime-config\.json.*无效/)
    await assert.rejects(worker.request('triad.config.save', { scope: 'workspace', profile: custom }), /runtime-config\.json/)
    assert.equal(readFileSync(runtimePaths().config, 'utf8'), input)
  }, {}, () => atomicWrite(runtimePaths().config, input))
})

test('repeated live reads normalize nested profiles, warn and keep both hooks and status functional', () =>
  fixture(async worker => {
    await worker.command('triad.mode.team')
    const file = runtimePaths().config
    const base = loadConfig()
    const store = base.collaboration!
    const team = presetProfile('team')
    const partial = { enabled: true, preset: 'team' }
    const project = (value: unknown) => ({ collaboration: { ...store, workspaces: { project: value } } })
    const corruptions = [
      project({ ...partial, collaborators: team.collaborators }), project(partial),
      ...[null, 'bad', 42, [], { leader: {}, dev: false }].map(roles => project({ ...team, roles })),
      ...[null, 'bad', [null, 'invalid']].map(collaborators => project({ ...team, collaborators })),
      ...[null, 'bad', { dev: null }, { dev: { model: false, effort: [] } }].map(roleModels => project({ ...team, roleModels })),
      project({ ...custom, roles: null, collaborators: 'bad' }),
      ...[null, 'bad', { ...team, roles: null }].map(global => ({ collaboration: { ...store, global } })),
      { collaboration: { ...store, workspaces: { project: team, broken: null, other: 5 } } },
      ...[null, 'bad', { lead: { enabled: true }, scholar: 'bad' }].map(botOverrides => ({ botOverrides })),
      { workspacePaths: { project: 123 } }, { workspacePaths: null }, { workspaceModes: { project: {} } },
      { profiles: null }, { profiles: { dev: { model: 8 }, review: 'bad' } }, { leadBotMode: 'bad' }
    ]
    for (const change of corruptions) {
      const input = JSON.stringify({ ...base, ...change })
      atomicWrite(file, input)
      for (let attempt = 0; attempt < 2; attempt++) {
        const state = await worker.request('triad.state.get')
        assert.match(state.warnings.join(' '), /runtime-config\.json.*无效/, JSON.stringify(change))
        assert.equal(state.effective.mode, 'team')
        assert.equal(state.effective.profile.roles.leader, 'antigravity')
        assert.ok(Array.isArray(state.effective.profile.collaborators))
        assert.ok(state.global.roles.dev)
        assert.ok(state.workspaceMatrix.some(row => row.isFocused && row.rolesSummary.includes('领袖')))
      }
      const started = await worker.hooks.fire('agent.launch.before', launch)
      assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_MODE, 'team')
      const reviewed = await worker.hooks.fire('agent.prompt.before', prompt('[triad-wf role=review] inspect'))
      assert.ok(reviewed.kind === 'continue' && reviewed.event.prompt.startsWith(reviewHeader))
      assert.match(String(await worker.command('triad.status')), /runtime-config\.json/)
      assert.equal(readFileSync(file, 'utf8'), input)
    }
    atomicWrite(file, JSON.stringify(base))
    assert.deepEqual((await worker.request('triad.state.get')).warnings, [])
  }))

test('broken nested data on activation remains visible through automatic refresh and recovers after repair', () =>
  fixture(async worker => {
    const file = runtimePaths().config
    const before = readFileSync(file, 'utf8')
    const state = await worker.request('triad.state.get')
    assert.match(state.warnings.join(' '), /runtime-config\.json/)
    assert.deepEqual(state.workspaceOverride, presetProfile('team'))
    await worker.emit('workspace.changed', { context: context('project') })
    const refreshed = worker.posts.at(-1)?.payload as PanelStateSnapshot
    assert.match(refreshed.warnings.join(' '), /runtime-config\.json/)
    assert.equal(readFileSync(file, 'utf8'), before)
    atomicWrite(file, '{}')
    assert.deepEqual((await worker.request('triad.state.get')).warnings, [])
  }, {}, () => atomicWrite(runtimePaths().config, JSON.stringify({
    collaboration: { version: 1, global: presetProfile('duo'), workspaces: { project: { enabled: true, preset: 'team' } } }
  }))))

test('a fresh lock during startup leaves handlers available and a later refresh retries restoration', () =>
  fixture(async worker => {
    assert.match((await worker.request('triad.state.get')).warnings.join(' '), /runtime-config/)
    unlinkSync(runtimePaths().config + '.lock')
    assert.deepEqual((await worker.request('triad.state.get')).warnings, [])
    assert.equal(await worker.command('triad.mode.duo'), 'Triad: DUO')
  }, {}, () => atomicWrite(runtimePaths().config + '.lock', 'busy')))

function ageFile(path: string, text: string) {
  const old = new Date(Date.now() - 60_000)
  atomicWrite(path, text)
  utimesSync(path, old, old)
}

test('a concurrent recoverer blocks takeover and its replacement survives the waiting writer', () =>
  fixture(async worker => {
    const lock = runtimePaths().config + '.lock'
    const guard = lock + '.recover'
    const replacement = JSON.stringify({ token: 'other-owner', at: Date.now() })
    ageFile(lock, 'abandoned')
    atomicWrite(guard, 'recovering')
    let entered = false
    assert.throws(() => locked(runtimePaths().config, () => { entered = true }), /Busy lock/)
    assert.equal(readFileSync(lock, 'utf8'), 'abandoned')
    assert.equal(readFileSync(guard, 'utf8'), 'recovering')
    const waiting = worker.command('triad.mode.team')
    setTimeout(() => {
      // The winning writer has acquired the main lock before dropping its guard.
      ageFile(lock, replacement)
      unlinkSync(guard)
    }, 5)
    await assert.rejects(waiting, /Busy lock/)
    assert.equal(entered, false)
    assert.equal(readFileSync(lock, 'utf8'), replacement)
    assert.equal(loadConfig().workspaceModes.project, undefined)
    assert.equal(readJson(guard, null), null)
  }))

test('recovery rechecks ownership after the initial stale stat and preserves a replaced guard', () =>
  fixture(async () => {
    const file = runtimePaths().state
    const lock = file + '.lock'
    const guard = lock + '.recover'
    for (const target of [lock, guard]) {
      ageFile(lock, 'abandoned')
      const now = Date.now
      const replacement = JSON.stringify({ pid: process.pid, token: 'new-owner', at: now() })
      let replaced = false, entered = false
      try {
        // Inject the interleaving at the TTL check under the recovery guard.
        Date.now = () => {
          if (!replaced && readJson(guard, null)) {
            replaced = true
            atomicWrite(target, replacement)
          }
          return now()
        }
        assert.throws(() => locked(file, () => { entered = true }), /Busy lock/)
      } finally { Date.now = now }
      assert.equal(replaced, true)
      assert.equal(entered, false)
      assert.equal(readFileSync(target, 'utf8'), replacement)
      if (target === guard) {
        assert.equal(readFileSync(lock, 'utf8'), 'abandoned')
        unlinkSync(guard)
      } else assert.equal(readJson(guard, null), null)
    }
  }))

test('unique lock owners never release another owner even on failure or same-PID replacement', () =>
  fixture(async () => {
    const file = runtimePaths().state
    const lock = file + '.lock'
    const replacement = JSON.stringify({ pid: process.pid, token: 'successor', at: Date.now() })
    const tokens = new Set<string>()
    for (const fail of [false, true]) {
      const run = () => locked(file, () => {
        const owner = JSON.parse(readFileSync(lock, 'utf8'))
        assert.equal(owner.pid, process.pid)
        assert.match(owner.token, /^[0-9a-f]{24}$/)
        tokens.add(owner.token)
        assert.equal(typeof owner.at, 'number')
        atomicWrite(lock, replacement)
        if (fail) throw new Error('callback failed')
      })
      if (fail) assert.throws(run, /callback failed/)
      else run()
      assert.equal(readFileSync(lock, 'utf8'), replacement)
      unlinkSync(lock)
    }
    assert.equal(tokens.size, 2)
    locked(file, () => unlinkSync(lock))
  }))

test('abandoned legacy and JSON locks recover once, including stale recovery guards', () =>
  fixture(async () => {
    const file = runtimePaths().state
    const lock = file + '.lock'
    const guard = lock + '.recover'
    const expired = JSON.stringify({ token: 'abandoned', at: Date.now() - 60_000 })
    let calls = 0
    for (const text of ['legacy', expired]) {
      ageFile(lock, text)
      ageFile(guard, expired)
      locked(file, () => {
        calls++
        assert.equal(readJson(guard, null), null)
        assert.equal(readJson(guard + '.recover', null), null)
        assert.throws(() => locked(file, () => { calls++ }), /Busy lock/)
      })
      assert.equal(readJson(lock, null), null)
    }
    assert.equal(calls, 2)
    const live = JSON.stringify({ pid: process.pid, token: 'long-running', at: Date.now() - 60_000 })
    ageFile(lock, live)
    assert.throws(() => locked(file, () => { calls++ }), /Busy lock/)
    assert.equal(readFileSync(lock, 'utf8'), live)
    ageFile(lock, expired)
    ageFile(guard, JSON.stringify({ token: 'fresh', at: Date.now() }))
    assert.throws(() => locked(file, () => { calls++ }), /Busy lock/)
    assert.equal(readFileSync(lock, 'utf8'), expired)
    assert.equal(calls, 2)
  }))

test('expired lock from a crash recovers without replaying edits or stealing a live lock', () =>
  fixture(async worker => {
    const lock = runtimePaths().config + '.lock'
    assert.equal(await worker.command('triad.mode.team'), 'Triad: TEAM')
    assert.equal(readJson(lock, null), null)
    const old = new Date(Date.now() - 60_000)
    atomicWrite(lock, String(process.pid))
    utimesSync(lock, old, old)
    assert.throws(() => updateConfig(() => {}), /Busy lock/)
    unlinkSync(lock)
  }, {}, () => {
    const lock = runtimePaths().config + '.lock'
    const old = new Date(Date.now() - 60_000)
    atomicWrite(lock, 'abandoned')
    utimesSync(lock, old, old)
  }))

test('matrix labels match mixed-case Windows paths even without a workspace alias', () => {
  const config = fromSettings()
  config.workspaceModes['d:\\work\\demo'] = 'team'
  const data = buildWorkbenchData({}, config, null, [{ id: 'project', path: 'D:/Work/Demo', name: 'Demo' }])
  assert.equal(data.workspaceMatrix.at(-1)?.label, 'Demo')
})

test('state cache reuses the parsed object and reloads on either mtime or size changes and deletion', () =>
  fixture(async worker => {
    const file = runtimePaths().state
    const read = createStateReader()
    const stamp = new Date('2025-01-02T00:00:00Z')
    atomicWrite(file, '{"tasks":{}}')
    utimesSync(file, stamp, stamp)
    const first = read()
    assert.equal(read(), first)
    atomicWrite(file, '{"tasks":{"t":{"workspace":"project","status":"active"}}}')
    utimesSync(file, stamp, stamp)
    const second = read()
    assert.ok(second !== first)
    assert.equal(read(), second)
    assert.equal((await worker.request('triad.state.get')).runtime.activeTasks, 1)
    atomicWrite(file, '{"tasks":{"t":{"workspace":"another","status":"active"}}}')
    assert.ok(read() !== second)
    assert.equal((await worker.request('triad.state.get')).runtime.activeTasks, 0)
    unlinkSync(file)
    assert.deepEqual(read(), {})
  }))

test('watch failures close the broken watcher, restart and cancel pending retries on teardown', async () => {
  let attempts = 0, closes = 0, refreshes = 0
  let fail!: (error: Error) => void
  const stop = main.watchRuntime(() => {}, async () => { refreshes++ }, () => {}, () => {
    attempts++
    return { unref() {}, close() { closes++ }, on(_, callback) { fail = callback } }
  })
  try {
    fail(new Error('lost subscription'))
    assert.equal(closes, 1)
    for (let i = 0; i < 40 && !refreshes; i++) await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(attempts, 2)
    assert.equal(refreshes, 1)
    fail(new Error('lost again'))
  } finally { stop() }
  await new Promise(resolve => setTimeout(resolve, 550))
  assert.equal(attempts, 2)
  assert.equal(closes, 2)
})
