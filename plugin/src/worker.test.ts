import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { mkdtempSync, rmSync } from 'node:fs'
import process from 'node:process'
import { resolve } from 'node:path'
import * as main from './worker.ts'
import { loadConfig, runtimePaths, atomicWrite } from './runtime.ts'
import { reviewHeader } from './policy.ts'

const context = (workspaceId: string) => ({ workspaceId, displayName: workspaceId, branch: '', terminals: [] })
const launch = { agent: 'codex', workspaceId: 'project', workspaceKind: 'folder' as const, terminalId: 'a', command: 'codex', env: {} }
const prompt = (text: string) => ({ agent: 'codex', terminalId: 'a', inputKind: 'orchestration' as const, prompt: text })

async function fixture(run: (worker: Awaited<ReturnType<typeof mountWorker>>, api: OrcaWorkerApi) => Promise<void>) {
  const previous = process.env.ORCA_WF_HOME
  const home = mkdtempSync(resolve(import.meta.dirname, 'test-home-'))
  process.env.ORCA_WF_HOME = home
  try {
    const host = mockHost({
      settings: {modelResearch: 'fixture', effortDev: 'high'},
      results: {
        'workspace.readContext': context('project'),
        'workspace.list': {workspaces: [], truncated: false},
        'agents.list': {agents: []}, 'statusBar.update': {ok:true}, 'notifications.show': {delivered: true}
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
  const last = () => worker.host.callsOf('statusBar.update').at(-1)
  assert.deepEqual(last(), {id: 'triad-mode', text: 'Triad: OFF'})
  assert.deepEqual(loadConfig().profiles, {research: {model:'fixture'}, dev:{effort:'high'}, review:{}, duoDev:{}})
  for (const id of ['lead','scholar']) {
    await worker.emit('workspace.changed', {context: context(id)})
    assert.deepEqual(last(), {id:'triad-mode', text:'Triad: TEAM'})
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
    kind:'continue', event:{...launch,env:{ TRIAD_WF_MODE:'duo', TRIAD_WF_WORKSPACE:'project' }}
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
