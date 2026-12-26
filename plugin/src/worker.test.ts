import { assert, mockHost, mountWorker, test, type MockHostOptions } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import process from 'node:process'
import { resolve } from 'node:path'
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
  prepare?: () => void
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
      return main.default(orca)
    } }, {host})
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
  assert.deepEqual(state.runtime, { activeAgents: 1, activeTasks: 2, pendingReviews: 1 })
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
  assert.equal(status.text, 'Triad: TEAM · AGY+Codex')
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
    assert.equal(worker.host.data().storage.workspaceModes[leadPath], undefined)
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
