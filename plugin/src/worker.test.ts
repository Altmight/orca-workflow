import { assert, mockHost, mountWorker, test, type MockHostOptions } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { actionArgs, resolveNodeBinary, shimEntry, simulate, type ReadDispatch, type Runner } from './actions.ts'
import type { ActionRequest, LeaderGuard, PanelStateSnapshot, SyncOrcaExpectedChange, SyncOrcaPreview } from './protocol'
import { mkdtempSync, utimesSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import process from 'node:process'
import { delimiter, join, resolve } from 'node:path'
import * as main from './worker.ts'
import { botHomeKey, createStateReader, loadConfig, locked, runtimePaths, atomicWrite, workspaceKey, updateConfig, readJson } from './runtime.ts'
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
  wrapApi: (api: OrcaWorkerApi) => OrcaWorkerApi = api => api,
  inspect?: ReadDispatch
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
      return main.activateWorker(api, (request, deadline) =>
        request.action === 'probe-models' ? probeRunner(request, deadline) : runner(request, deadline),inspect)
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
    worker.host.respond('workspace.readContext',context(id))
    await worker.emit('workspace.changed', {context: context(id)})
    assert.equal(last().id, 'triad-mode')
    assert.equal(last().text, 'Triad: TEAM · AGY+Codex+DSH')
    assert.equal(last().tone, 'accent')
  }
  worker.host.respond('workspace.readContext',context('project'))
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
    kind:'continue', event:{...launch,env:{ TRIAD_WF_MODE:'duo', TRIAD_WF_WORKSPACE:'project', TRIAD_WF_LEADER:'antigravity', TRIAD_WF_INTERNAL_SUBAGENTS:'deny', TRIAD_WF_COLLABORATORS:'antigravity,dsh' }}
  })
  await worker.emit('workspace.changed', {context:context('other')})
  const text = '[triad-wf role=review] check'
  assert.deepEqual(await fire(text), {kind:'continue',event:prompt(reviewHeader + '\n' + text)})
  assert.equal((await fire(text + ' delegation=auto')).kind, 'deny')
  assert.equal((await fire(text + ' write=true')).kind, 'deny')
  assert.equal((await fire('[triad-wf]\nrole=review writable=src')).kind, 'deny')
  assert.deepEqual(await fire(reviewHeader), {kind:'continue',event:prompt(reviewHeader)})
}))

for (const criteria of ['', 'Do not write files\nVerify --writable scope']) {
test('bundled dispatch review passes the real prompt hook with ' + (criteria ? 'stored' : 'default') + ' criteria', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const commands = '../bundled/cli/src/commands.mjs'
  const { execute } = await import(commands)
  const home = runtimePaths().home
  const cwd = mkdtempSync(join(home, 'work-'))
  const previous = process.env.GIT_CEILING_DIRECTORIES
  process.env.GIT_CEILING_DIRECTORIES = home
  try {
    const specs: string[] = []
    const call = (args: string[]) => {
      assert.equal(args[0], 'worker-start')
      specs.push(args[args.indexOf('--spec') + 1])
      return {task:{id:'t' + specs.length}, dispatch:{id:'d' + specs.length}, worktree:{path:cwd}}
    }
    execute(['mode','set','team','--workspace',cwd], call)
    execute(['dispatch','dev','--task','build','--cwd',cwd,'--model','mock','--goal','Check writable paths are enforced',
      '--writable','src',...(criteria ? ['--criteria',criteria] : [])], call)
    atomicWrite(join(cwd,'src'), 'changed')
    execute(['dispatch','review','--dev-task','build','--delegation','forbidden'], call)
    const spec = specs[1]
    assert.ok(spec.startsWith(reviewHeader + '\nTask: '))
    assert.match(spec, /Scope to audit .*"src"/)
    assert.ok(spec.includes(criteria || 'Stage 1 (Spec & Scope)'))
    assert.deepEqual(await worker.hooks.fire('agent.prompt.before', prompt(spec)), {kind:'continue', event:prompt(spec)})
  } finally {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES
    else process.env.GIT_CEILING_DIRECTORIES = previous
  }
}))
}

test('only opening review permissions matter and a terminal retains its workspace across launches', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of ['access: write','mode: write','"writable": ["src"]','readOnly: false',
    'delegation=forbidden-extra','delegation: auto','metadata:\n  writable: [src]', 'writable:\n  - src']) {
    assert.equal((await fire(reviewHeader + '\n' + field)).kind,'deny',field)
  }
  for (const body of ['Task: example','Goal: docs','Criteria:','', 'Some prose']) {
    const text = reviewHeader + '\n' + body + '\n[triad-wf role=review write=true]\naccess: write'
    assert.deepEqual(await fire(text),{kind:'continue',event:prompt(text)})
  }
  assert.equal((await fire('[ORCA-WF]\nrole: review\naccess: write')).kind, 'deny')
  await worker.hooks.fire('agent.launch.before', {...launch, command:'orca orchestration'})
  await worker.emit('workspace.changed', {context:context('off-project')})
  await worker.hooks.fire('agent.launch.before', {...launch, workspaceId:null, command:'orca orchestration'})
  assert.equal((await fire(reviewHeader)).kind, 'continue')
  assert.equal((await fire('Example\n[triad-wf role=review write=true]')).kind,'continue')
}))

test('reused terminal follows explicit launch workspace and environment before cached focus', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = () => worker.hooks.fire('agent.prompt.before', prompt(reviewHeader))
  const relaunch = async (workspace = {}) => {
    const event = {...launch, command:'orca orchestration', workspaceId:null, ...workspace}
    return worker.hooks.fire('agent.launch.before', event)
  }
  await relaunch({workspaceId:'project'})
  await worker.emit('workspace.changed', {context:context('disabled')})
  assert.equal((await fire()).kind, 'continue')
  for (const workspace of [{workspaceId:'disabled'}, {env:{TRIAD_WF_WORKSPACE:'disabled'}}]) {
    await relaunch(workspace)
    assert.equal((await fire()).kind, 'deny', JSON.stringify(workspace))
    await relaunch({workspaceId:'project'})
    assert.equal((await fire()).kind, 'continue')
  }
  await relaunch()
  assert.equal((await fire()).kind, 'continue')
}))

test('optional workspace fields on hook events replace stale terminal bindings', async () => {
  // The current mock host strips unknown fields before calling the hook.
  // Supply newer event fields at the hook boundary after host validation.
  let extra: {workspacePath?:string; workspaceId?:string; env?:Record<string,string>} = {}
  await fixture(async worker => {
    await worker.command('triad.mode.team')
    const fire = () => worker.hooks.fire('agent.prompt.before', prompt(reviewHeader))
    for (const detail of [{workspacePath:'disabled'}, {env:{ORCA_WF_WORKSPACE:'disabled'}}]) {
      await worker.hooks.fire('agent.launch.before', launch)
      extra = detail
      await worker.hooks.fire('agent.launch.before', {...launch, workspaceId:null})
      extra = {}
      assert.equal((await fire()).kind, 'deny')
    }
    for (const workspace of [{workspaceId:'disabled'}, {workspacePath:'disabled'}]) {
      extra = {workspacePath:'project'}
      assert.equal((await fire()).kind, 'continue')
      extra = workspace
      const driving = {...prompt(reviewHeader), inputKind:'driving' as const}
      assert.deepEqual(await worker.hooks.fire('agent.prompt.before', driving), {kind:'continue',event:driving})
      extra = {}
      assert.equal((await fire()).kind, 'continue')
      extra = workspace
      assert.equal((await fire()).kind, 'deny')
      extra = {}
      assert.equal((await fire()).kind, 'deny')
    }
  }, {}, undefined, simulate, simulate, api => ({
    ...api, hooks: {...api.hooks, on: (name, handler) =>
      api.hooks.on(name, (event, next) => handler({...event, ...extra}, next))}
  }))
})

test('review roles with qualifiers still enforce adjacent and subsequent directives', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const text of [
    '[ORCA-WF]\nrole: review READ-ONLY\naccess: write',
    '[ORCA-WF]\nrole: review (read-only)\naccess: write',
    '[ORCA-WF]\nrole: "review" (read-only) delegation=auto',
    '[ORCA-WF]\nrole: review senior READ-ONLY access: write',
    '[ORCA-WF]\nrole=review (read-only) write=true',
    '[ORCA-WF role=review (read-only) mode=rw]',
    '[ORCA-WF]\nmetadata: {role: review READ-ONLY access=write}',
    '---\nrole: review READ-ONLY\nmode: edit\n---\n[ORCA-WF]'
  ]) assert.equal((await fire(text)).kind, 'deny', text)
  for (const text of ['[ORCA-WF]\nrole: reviewer\naccess: write',
    '[ORCA-WF]\nrole: review READ-ONLY delegation=forbidden Criteria: access=write']) {
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
  }
}))

test('review delegation requires exact lowercase forbidden across header forms', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  for (const value of ['forbidden', 'FORBIDDEN', 'Forbidden', 'forBidDen']) {
    for (const text of [
      '[triad-wf role=review delegation=' + value + ' READ-ONLY]',
      '[ORCA-WF] role=review READ-ONLY delegation="' + value + '"',
      '---\nrole: review\nmetadata:\n  delegation: ' + value + '\nmode: READ-ONLY\n---',
      reviewHeader + '\nmetadata: {delegation: "' + value + '"}'
    ]) {
      const result = await worker.hooks.fire('agent.prompt.before', prompt(text))
      if (value === 'forbidden') assert.deepEqual(result, {kind:'continue',event:prompt(text)}, text)
      else assert.equal(result.kind, 'deny', text)
    }
  }
}))

test('inline permission values cannot hide suffixes after a safe prefix', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  for (const field of ['delegation=forbidden,auto','delegation=forbidden;auto','delegation=forbidden|auto',
    'delegation="forbidden",auto','access=read-only,write','mode=ro,edit','write=false,true',
    'readOnly=yes,no','writable=none,src','access=[read],write','writable=&a']) {
    for (const text of ['[ORCA-WF role=review ' + field + ']', reviewHeader + '\n' + field]) {
      assert.equal((await worker.hooks.fire('agent.prompt.before', prompt(text))).kind, 'deny', text)
    }
  }
}))

test('equals and colon permissions require the entire value up to a header boundary', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const separator of ['=', ': ']) {
    for (const [name, value] of [
      ['access', 'read-only or write'], ['delegation', 'forbidden except research'],
      ['delegation', '"forbidden" unless needed'], ['readOnly', 'true or false'],
      ['write', 'false unless requested'], ['writable', 'none except src'],
      ['access', '[read] or write'], ['writable', '[] except src'],
      ['access', 'read-only\n  or write'], ['delegation', 'forbidden\n  except research']
    ]) {
      const field = name + separator + value
      for (const prefix of [reviewHeader + '\n', '[ORCA-WF] role=review ']) {
        const text = prefix + field + '\nTask: review this'
        assert.equal((await fire(text)).kind, 'deny', text)
      }
    }
    for (const tail of [' READ-ONLY writable=[]', ' writable=[]', ' # strict', ' Criteria: access=write',
      '\n  Goal: delegation=auto', '\n\naccess=write']) {
      const text = reviewHeader + '\ndelegation' + separator + 'forbidden' + tail
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    }
  }
}))

test('review access aliases require read-only scalars or lists of read-only values', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const key of ['access', 'permission', 'permissions', 'grant', 'grants', 'capability', 'capabilities',
    'filesystem', 'fs', 'sandbox', 'fileAccess', 'file-access', 'file_access', 'File Access']) {
    const inline = '[ORCA-WF role=review ' + key + '=write]'
    assert.equal((await fire(inline)).kind, 'deny', inline)
    for (const value of ['[read, write]', '\n  - read\n  - write', 'rw', 'edit', 'team']) {
      const text = reviewHeader + '\n' + key + ': ' + value
      assert.equal((await fire(text)).kind, 'deny', text)
    }
    for (const value of ['read-only', '[read]', '[ro, readonly, read_only]', '\n  - read\n  - ro']) {
      const text = reviewHeader + '\n' + key + ': ' + value
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    }
  }
  for (const field of ['metadata: {"file access": [read, edit]}', '---\npermissions:\n  - rw\n---',
    'permissions=read,write', 'grant: read\n  or write']) {
    assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  }
}))

test('review write, edit and delegation switches require an explicit disabled value', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const key of ['write', 'allowWrite', 'canWrite', 'allowEdit', 'canEdit', 'editable', 'allowDelegate',
    'canDelegate', 'allowDelegation', 'can-write', 'allow_delegate', 'Can Edit']) {
    for (const value of ['true', 'yes', '1', 'unknown', '[false]']) {
      const text = reviewHeader + '\n' + key + ': ' + value
      assert.equal((await fire(text)).kind, 'deny', text)
    }
    for (const value of ['false', 'no', '0', 'none', 'off', 'forbidden', 'disabled']) {
      const text = reviewHeader + '\n' + key + ': ' + value
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    }
  }
  for (const field of ['can edit=true', '"allow delegate"=yes', 'metadata: {allow-edit: true}']) {
    assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  }
}))

test('scalar workflow modes preserve review safeguards and leave criteria examples alone', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const mode of ['team', 'duo', 'custom']) {
    const header = '[ORCA-WF mode=' + mode + ' role=review]'
    const text = header + '\nCriteria: Verify permissions=write example'
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(reviewHeader + '\n' + text)}, text)
    assert.equal((await fire(header + '\npermissions: write')).kind, 'deny', mode)
  }
  for (const mode of ['write', 'writable', 'rw', 'read-write', 'team-extra', '[team]']) {
    assert.equal((await fire('[ORCA-WF mode=' + mode + ' role=review]')).kind, 'deny', mode)
  }
}))

test('review accepts only explicit safe permission values and rejects YAML aliases and merges', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of [
    'label: &a write\naccess: *a', 'label: &a write\n<<: *a', 'metadata:\n  <<: *a',
    'metadata: {<<: *a}', 'metadata: {"<<": {mode: ro}}', 'metadata: [*a]', 'metadata: *a',
    'access: admin', 'mode: read-only later rw', 'sandbox: "read-only" extra write', 'mode: {default: read}',
    'access:\n  level: read', 'access: [read, *a]', 'readOnly: enabled', 'read_only: *a',
    'delegation: *a', 'delegation: {policy: forbidden}', 'writable: false', 'writable: *a', 'writable: &a',
    'write: *a', 'write: []', 'write: [false, 0]', 'write:\n  - false\n  - no', 'write: never'
  ]) {
    const text = reviewHeader + '\n---\n' + field + '\n---'
    assert.equal((await fire(text)).kind, 'deny', text)
  }
  for (const [key, values] of Object.entries({
    access: ['read-only','readonly','read_only','read','ro','[read, ro]'],
    mode: ['read-only','readonly','read_only','read','ro'], readOnly: ['true','yes','1'],
    writable: ['', "''",'[]','[ ]','none','null','~'], write: ['false','no','0','none','off','forbidden','disabled']
  })) for (const value of values) {
    const text = reviewHeader + '\n' + key + ': ' + value
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
  }
}))

test('trailing inline keys own the same YAML continuations as standalone fields', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const prefix of ['[ORCA-WF] role=review ', '[ORCA-WF role=review] ', reviewHeader + '\nREAD-ONLY ']) {
    for (const field of [
      'writable:\n  - src', 'writable:\n  [src]', '"writable": # scope\n  # paths\n  - src',
      'writable:\n  src', 'writable:\n  path: src', 'access:\n  write', 'mode:\n  [read, write]',
      'delegation:\n  auto', 'readOnly:\n  false', 'write:\n  true'
    ]) assert.equal((await fire(prefix + field)).kind, 'deny', prefix + field)
    for (const field of ['writable:\n  []', 'access:\n  - read-only', 'access:\n  [read, ro]',
      'writable:\n\n  - src', 'writable:\n  Criteria: ? writable: [src]']) {
      assert.equal((await fire(prefix + field)).kind, 'continue', prefix + field)
    }
  }
}))

test('trailing equals directives own indented values up to the body boundary', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text + '\nTask: inspect'))
  for (const prefix of ['[ORCA-WF] role=review ', reviewHeader + '\n']) {
    for (const field of ['writable=\n  ["src"]', 'writable=\n  - src', 'access=\n  write', 'delegation=\n  auto']) {
      assert.equal((await fire(prefix + field)).kind, 'deny', prefix + field)
    }
    for (const field of ['writable=\n  []', 'access=\n  read-only', 'delegation=\n  forbidden', 'writable=\n\n  - src']) {
      assert.equal((await fire(prefix + field)).kind, 'continue', prefix + field)
    }
  }
}))

test('writable distinguishes literal path strings from empty YAML values', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const value of ['"none"', "'null'", '"~"', '"[]"', '!!str null', '!!str "~"', '&a !!str none']) {
    for (const field of ['writable: ' + value, '---\nmetadata:\n  writable: ' + value + '\n---',
      'metadata: {writable: ' + value + '}', 'READ-ONLY writable: ' + value]) {
      assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
    }
  }
  for (const value of ['', '[]', 'none', 'null', '~', '""', "''"]) {
    const text = reviewHeader + '\nwritable: ' + value
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
  }
}))

test('writable block scalars keep literal paths even when they look like empty values', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const indicator of ['|', '>', '|-', '>-', '|+', '>+', '|2-']) {
    for (const path of ['none', '[]', 'null', '~', 'src', '""', "''", '&path none']) {
      const text = reviewHeader + '\nwritable: ' + indicator + '\n  ' + path
      assert.equal((await fire(text)).kind, 'deny', text)
    }
    const empty = reviewHeader + '\nwritable: ' + indicator + '\n   '
    assert.deepEqual(await fire(empty), {kind:'continue',event:prompt(empty)}, empty)
  }
  for (const text of [
    reviewHeader + ' writable: |-\n  []',
    '---\nrole: review\nmetadata:\n  writable: >-\n    none\n---'
  ]) assert.equal((await fire(text)).kind, 'deny', text)
}))

for (const fenced of [false, true]) {
  test('plain permission scalars retain indented YAML indicators in ' + (fenced ? 'front matter' : 'unfenced headers'), () => fixture(async worker => {
    await worker.command('triad.mode.team')
    const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
    for (const field of [
      'writable: null\n  - src', 'delegation: forbidden\n  - auto',
      'access: read-only\n  ? write', 'readOnly: true\n  [false]', 'write: false\n  {allow: true}',
      'delegation: forbidden\n  note: extra', 'writable: null\n  # comment\n  - src'
    ]) {
      const text = reviewHeader + '\n' + (fenced ? '---\n' + field + '\n---' : field)
      assert.equal((await fire(text)).kind, 'deny', text)
    }
    const safe = fenced
      ? ['---\nwritable: null\n\nwrite: false\n...', '---\ndelegation: forbidden\n---\nCriteria: - auto']
      : ['writable: null\nCriteria: - src', 'mode: read-only\n\n  Do not write files']
    for (const field of safe) {
      const text = reviewHeader + '\n' + field
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    }
  }))
}

test('plain permission continuations retain ampersands and tag-like text', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of [
    'delegation: forbidden\n  &auto', 'access: read-only\n  &write', 'delegation: forbidden\n  !auto',
    'delegation: forbidden\n  &auto:foo', 'access: read-only\n  !write:extra',
    'delegation:\n  forbidden\n  &auto', 'READ-ONLY access: read-only\n  &write',
    'access:\n  - read-only\n    &write', 'delegation: &policy forbidden'
  ]) assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  for (const value of ['[]', 'none', 'null', '~']) {
    const text = reviewHeader + '\ndelegation: forbidden\nwritable: ' + value
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
  }
}))

test('review decodes JSON keys and scalars before checking permissions', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  const json = '{"role":"r\\u0065view","writable":["src"]}'
  for (const text of [
    json, '[ORCA-WF]\n' + json, reviewHeader + '\n{"\\u0077ritable":["src"]}',
    '[ORCA-WF]\n---\n"r\\u006fle": "r\\u0065view"\n"\\u0061ccess": "\\u0077rite"\n---',
    '[triad-wf "r\\u006fle"="revie\\u0077" "\\u0077rite"=true]',
    reviewHeader + '\nmetadata: {"\\u0061ccess":"\\u0077rite"}',
    reviewHeader + '\nnote: "\\q"', reviewHeader + '\n{"bad\\x":"example"}',
    reviewHeader + '\nnotes: ["\\q"]', reviewHeader + '\nnotes:\n  - "\\q"',
    '[ORCA-WF role="r\\u00ZZview" writable=src]'
  ]) assert.equal((await fire(text)).kind, 'deny', text)
  for (const text of [
    '[ORCA-WF]\n{"r\\u006fle":"r\\u0065view","\\u0061ccess":"read-only","delegation":"forbidd\\u0065n"}',
    '[ORCA-WF]\nrole: "r\\u0065view" READ-ONLY\ndelegation: forbidden',
    '{"example":{"role":"review","writable":["src"]}}',
    reviewHeader + '\nmetadata: {"n\\"ote":"quoted \\"value\\" and \\\\ path","\\u0077ritable":[]}',
    reviewHeader + '\n"\\u0061ccess": "r\\u0065ad-only"'
  ]) assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
}))

test('review rejects YAML tags on permission values regardless of tag spelling', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of [
    'writable: !<tag:yaml.org,2002:str> null', 'access: !<tag:yaml.org,2002:str> read-only',
    'writable: !!str ""', "writable: !!str ''", 'writable: !!seq []', 'mode: !custom ro',
    'delegation: &a !!str forbidden', 'readOnly: ! true', 'permissions: [!custom read]',
    'access:\n  - !!str read', 'access:\n  !custom read-only', 'write: !custom false',
    'metadata: {writable: !!seq [], delegation: !!str forbidden}', 'READ-ONLY access: !custom read',
    '---\nmetadata:\n  writable: &paths !custom\n    []\n---'
  ]) assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  assert.equal((await fire('[ORCA-WF role=review access: !custom read]')).kind, 'deny')
}))

test('review brackets allow only directives and canonical markers', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  assert.equal((await fire('[ORCA-WF # role=review delegation=forbidden READ-ONLY]')).kind, 'deny')
  for (const stray of ['/ auto', 'auto', 'write', 'writable', '(read-only)', 'ReadOnly', '"READ-ONLY"', '{note: example}', 'Task: inspect write']) {
    const text = '[ORCA-WF role=review delegation=forbidden ' + stray + ' READ-ONLY]'
    assert.equal((await fire(text)).kind, 'deny', text)
  }
  for (const text of [
    '[ORCA-WF role=review delegation=forbidden READ-ONLY]',
    '[triad-wf ORCA-WF role=review delegation=forbidden read-only]',
    '[triad-wf role=review delegation=forbidden readonly note="a ] / auto" access=[read, ro] metadata={rev: 2}]',
    reviewHeader + ' Task: / auto write writable', reviewHeader + '\nGoal: write !custom "\\q"',
    reviewHeader + '\nCriteria: [ORCA-WF role=review / auto]'
  ]) assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
}))

test('explicit block and flow keys enforce review permissions including in nested sequences', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of [
    'metadata: { ? access : write }', '---\n? access\n: write\n---', '---\n? writable\n: [src]\n---',
    'metadata:\n  - ? writable\n    : [src]', 'metadata:\n  ? "access" # key\n  : write',
    "metadata: [{ ? 'mode' : write }]", 'metadata: { ? delegation\n  : auto }',
    '? readOnly : false', '? writable\n:\n  - src', 'metadata:\n  ? write : true'
  ]) assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  for (const field of [
    '? access\n: read-only', 'metadata: { ? writable : [], ? mode : ro }',
    'metadata:\n  - ? delegation\n    : forbidden', 'metadata: {note: "? access : write"}',
    'note: |\n  ? access\n  : write'
  ]) {
    const text = reviewHeader + '\n' + field
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
  }
  assert.equal((await fire('---\n? role\n: review\n? access\n: write\n---\n[ORCA-WF]')).kind, 'deny')
}))

test('unresolved YAML and malformed collections fail closed only in review headers', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of [
    '? access', '? [access]\n: read', 'metadata:\n  ?\n  : write', 'metadata: { ? access }',
    'metadata: { ? [key] : read }', 'metadata: [ ? *key : value ]', 'metadata:\n  - ? *key\n    : value',
    'metadata:\n  ? <<\n  : {mode: read}', 'metadata: { ? << : {mode: read} }',
    'metadata: { rules: [*alias] }', 'metadata: { ? name : *alias }',
    'metadata: {mode: read]', 'metadata: [read', 'metadata: {note: "unclosed}',
    'metadata: {note: safe,, mode: read}', 'metadata: {note: safe access: write}',
    'metadata: {note: [] access: write}', 'metadata: {note: safe}}', 'metadata: [safe]junk',
    'metadata:\n  [mode: ro', 'metadata:\n  - [mode: ro', 'metadata:\n  : {access: write}'
  ]) {
    assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
    assert.equal((await fire('[ORCA-WF] role=dev\n' + field)).kind, 'continue', field)
  }
  assert.equal((await fire('[ORCA-WF] role=review\nCriteria: ? writable: [src]')).kind, 'continue')
  for (const boundary of ['Criteria: ? writable: [src]', 'Goal: examples', 'Task: docs', '']) {
    const text = '[ORCA-WF] role=review\n' + boundary + '\n? access\n: write\nmetadata: { ? << : *alias'
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(reviewHeader + '\n' + text)}, text)
  }
}))

test('plain indented YAML scalars are evaluated by their permission key', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of [
    'access:\n  write', 'mode:\n  writable', 'delegation:\n  auto', 'readOnly:\n  false',
    'read_only:\n  false', 'readonly:\n  false', 'writable:\n  src', 'write:\n  true',
    'access: # permission\n  # description\n  "write"', 'mode:\n  read\n  write',
    'metadata:\n  - mode:\n      write', 'metadata:\n  access:\n    write',
    'access:\n  read-only delegation=auto', 'mode:\n  read-only\n  delegation=auto'
  ]) assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  const safe = '[ORCA-WF]\nrole: review\naccess:\n  read-only\ndelegation:\n  forbidden # strict\nreadOnly:\n  true\nwritable:\n  []\nwrite:\n  false'
  assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(safe)})
}))

test('inline permission scalars include indented continuations without crossing body boundaries', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of [
    'delegation: forbidden\n  except research', 'access: read-only\n  or write', 'access: read-only\n  write',
    'mode: read-only # strict\n  # note\n    except edits', 'readOnly: true\n  unless approved',
    'read_only: yes\n  or no', 'readonly: 1\n  or 0', 'writable: none\n  except src', 'write: false\n  unless needed',
    'metadata:\n  - delegation: forbidden\n      except research',
    '---\nmetadata:\n  access: read\n    only\n    or write\n---', 'READ-ONLY delegation: forbidden\n  except research'
  ]) assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  for (const body of ['Criteria: Verify writable paths', '  Goal: Verify --writable scope',
    '\naccess: write', '# comment\n\n[ORCA-WF role=review delegation=auto]']) {
    const text = reviewHeader + '\ndelegation: forbidden\n' + body
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
  }
}))

test('review permissions validate every block and flow sequence item and require scalar booleans and delegation', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const field of [
    'access:\n  - read\n  - write', 'access: [read, write]', 'mode:\n  - writable',
    'mode:\n- read-only\n- rw', '---\naccess:\n  - read\n\n  # next\n  - admin\n---', 'mode: [read, other]',
    'access:\n  [read, edit]', 'access:\n  - read-only\n    or write', 'metadata: {mode: [read, execute]}',
    'delegation:\n  - forbidden\n  - auto', 'delegation: [forbidden]', 'delegation:\n  -\n    auto',
    'readOnly:\n  - true', 'read_only: [yes, false]', 'readonly: [1]', 'write:\n  - false\n  - true',
    'write: [false, yes]', 'writable:\n  - none', 'metadata:\n  - access:\n      - read\n      - modify'
  ]) assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  for (const field of [
    'access:\n  - read\n  - "read-only"', 'mode: [read, read-only]', 'access:\n  [read-only]',
    'access:\n- read\n\nmode: write', 'access:\n  - read\n\n  # next\n  - admin'
  ]) {
    const text = reviewHeader + '\n' + field
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
  }
}))

test('standalone YAML front matter opts into policy only through a top-level Triad role', () => fixture(async worker => {
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const role of ['review', 'dev', 'research', 'sub-research']) {
    const text = '--- # workflow\ntitle: audit\nrole: ' + role + '\n---\nTask: inspect'
    assert.equal((await fire(text)).kind, 'deny', text)
  }
  for (const text of [
    '---\ntitle: ordinary doc\n---', '---\nrole: editor\naccess: write\n---',
    '---\nexample:\n  role: review\n  writable: [src]\n---',
    '---\nexample: |\n  role: review\n---\nCriteria: example\n[ORCA-WF]'
  ]) assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)

  await worker.command('triad.mode.team')
  for (const text of [
    '---\nrole: review\naccess: write\n---\nTask: inspect',
    '---\nrole: review\nwritable: [src]\n---',
    '--- # start\nmetadata:\n  writable: [src]\nrole: "review"\n... # end',
    "---\nrole: 'review'\ndelegation: auto\n---",
    '---\n{role: review, access: write}\n---'
  ]) assert.equal((await fire(text)).kind, 'deny', text)
  const safe = '---\nrole: review\n---\nCriteria: Verify writable paths'
  assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(reviewHeader + '\n' + safe)})
  const complete = '---\nrole: review\naccess: read-only\ndelegation: forbidden\n---\nGoal: inspect\naccess: write'
  assert.deepEqual(await fire(complete), {kind:'continue',event:prompt(complete)})
}))

test('YAML front matter scans through unrelated keys and metadata to the document delimiter', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const end of ['---','...']) {
    for (const metadata of [
      'display name: Audit', '"display name": Audit', "'display name': Audit", 'display-name: Audit',
      'audit / team (v2): Audit', '审查 名称: Audit', 'arbitrary metadata line',
      'Criteria: check\n\nGoal: inspect', 'role: review Criteria: inline prose',
      'metadata: {display name: Audit}', 'review notes: |\n  access: write'
    ]) {
      const header = '---\nrole: review\n' + metadata + '\n'
      for (const text of [
        '[ORCA-WF]\n' + header + 'access: write\n' + end,
        header + 'access: write\n' + end + '\n[ORCA-WF]',
        reviewHeader + '\n' + header + 'access: write\n' + end
      ]) assert.equal((await fire(text)).kind, 'deny', text)
      const safe = reviewHeader + '\n' + header + 'access: read-only\n' + end + '\nCriteria: docs\naccess: write'
      assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(safe)}, safe)
    }
    for (const metadata of ['review rules: {access: write}', 'metadata:\n  review rules: {writable: [src]}',
      'review rules:\n  - display name: Audit\n    access: write']) {
      const text = '---\n' + metadata + '\nrole: review\n' + end + '\n[ORCA-WF]'
      assert.equal((await fire(text)).kind, 'deny', text)
    }
  }
}))

test('commented YAML delimiters and inline document starts preserve review permissions', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const header of [
    '--- # comment\naccess: write\n---', '--- # comment\nwritable: [src]\n... # end',
    '---   \n\naccess: write\n---   ', '--- {access: write}\n... # end',
    '--- metadata:\n  review rules:\n    writable: [src]\n--- # end'
  ]) assert.equal((await fire(reviewHeader + '\n' + header)).kind, 'deny', header)
  assert.equal((await fire('--- # start\nrole: review\nmode: write\n... # end\n[ORCA-WF]')).kind, 'deny')
  for (const end of ['--- # end', '... # end', '---   ', '...   ']) {
    const text = reviewHeader + '\n--- # start\naccess: read\n' + end + '\nCriteria: example\naccess: write'
    assert.deepEqual(await fire(text), {kind:'continue', event:prompt(text)}, end)
  }
}))

test('unfenced review mappings accept the same nested keys as YAML front matter', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const header of [
    'metadata:\n  review rules:\n    writable: [src]', '"review rules":\n  access: write',
    'metadata:\n  label: safe\n  review rules:\n    writable: [src]',
    'metadata:\n  review rules: {writable: [src]}', 'metadata:\n  "review rules":\n    access: write',
    'review rules:\n  access: write', 'review-rules.v2:\n  delegation: auto'
  ]) assert.equal((await fire(reviewHeader + '\n' + header)).kind, 'deny', header)
  for (const boundary of ['Criteria:', 'Task:', 'Goal:', 'Scope:', 'Prompt:', 'Instructions:', 'Body:', '']) {
    const text = reviewHeader + '\nmetadata:\n  review rules: {access: read}\n' + boundary +
      '\nreview rules:\n  writable: [src]\n--- # example\naccess: write\n---'
    assert.deepEqual(await fire(text), {kind:'continue', event:prompt(text)}, boundary)
  }
}))

test('blank lines end headers and all lookahead except in explicit YAML front matter', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const gap of ['\n', '# comment\n', '\n  # comment\n\n# another\n  \n']) {
    for (const [key, value] of [['access','write'], ['mode','writable'], ['delegation','auto'],
      ['readOnly','false'], ['writable','src']]) {
      const field = key + ':\n' + gap + '  ' + value
      for (const header of ['---\n' + field + '\n---', ...(gap.startsWith('#') ? [field] : [])]) {
        const text = reviewHeader + '\n' + header
        assert.equal((await fire(text)).kind, 'deny', text)
      }
    }
    for (const nested of ['  mode: write', '  - writable: [src]', '  access:\n' + gap + '    write']) {
      const text = reviewHeader + '\n---\nmetadata:\n' + gap + nested + '\n---'
      assert.equal((await fire(text)).kind, 'deny', text)
    }
    const safe = reviewHeader + '\n---\ndelegation:\n' + gap + '  forbidden\nreadOnly:\n' + gap + '  true\n---'
    assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(safe)})
  }
  for (const field of ['mode: read-only\n\n  Do not write files', 'mode: read-only # strict\n\n  # note\n    except edits',
    'delegation: forbidden\n  # note\n  \n  except research', 'metadata:\n\n  access: write',
    'writable:\n\n  - src', 'writable:\n# comment\n\n# example\n[ORCA-WF role=review access=write]',
    'access: read-only\r\n \t\r\n  write', 'mode: read-only\n\n  <<: *a',
    '* Do not write files', '**Do not write files**']) {
    const text = reviewHeader + '\n' + field
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)})
  }
}))

test('block scalars keep interior blanks in front matter and leave body separators for the header parser', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const indicator of ['|', '>', '|-', '>+', '|2']) {
    for (const content of ['  demo\n\n', '  demo\n  \n\n', '\n', '  demo\n\n  more\n\n']) {
      const text = reviewHeader + '\nnote: ' + indicator + '\n' + content + '[ORCA-WF role=review access=write]'
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    }
    for (const content of ['  \n  write', '  read\n\n  write', '  read\n  \n\n    write']) {
      const text = reviewHeader + '\n---\naccess: ' + indicator + '\n' + content + '\n---\n\nbody'
      assert.equal((await fire(text)).kind, 'deny', text)
    }
  }
  const dedent = reviewHeader + '\nnote: |\n    demo\n\n  example\naccess: write'
  assert.deepEqual(await fire(dedent), {kind:'continue',event:prompt(dedent)})
  for (const header of ['note: |\n  demo\naccess: write', '---\nnote: |\n  demo\n\naccess: write\n---']) {
    assert.equal((await fire(reviewHeader + '\n' + header)).kind, 'deny', header)
  }
}))

test('YAML properties preserve nested permission mappings and scalar ownership', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const prefix of ['&anchor', '!!map', '!policy', '&a !!map', '!!map &a']) {
    for (const child of ['\n  writable: [src]', ' { writable: [src] }', ' # nested\n  mode: write']) {
      const text = reviewHeader + '\nmeta: ' + prefix + child
      assert.equal((await fire(text)).kind, 'deny', text)
    }
  }
  for (const field of ['meta: &list\n  - &a writable: [src]', 'meta: !!seq [{access: write}]',
    'access: &a\n  write', 'meta: &a\n  nested: !!map\n    delegation: auto',
    'meta:\n  &anchor { writable: [src] }']) {
    assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  }
  const safe = reviewHeader + '\nmeta: &a !!map {writable: [], delegation: forbidden}\nnote: &msg |\n  access: write'
  assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(safe)})
}))

test('separate header lines scan directives after READ-ONLY, brackets and other fields', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const line of [
    'READ-ONLY delegation=auto', 'READ-ONLY writable=src', 'read-only access: write',
    'READ-ONLY readOnly: false', 'READ-ONLY delegation=forbidden mode=write',
    '[READ-ONLY delegation=required]', '[triad-wf READ-ONLY] access=write',
    '[ READ-ONLY writable=src ]', '[role: review delegation=auto]', 'READ-ONLY [ORCA-WF role=review delegation=auto]',
    'rev=2 READ-ONLY writable: [src]', 'mode: read-only delegation=auto',
    'delegation: forbidden access=write', 'role: review readOnly=false', 'rev: 2 writable=src'
  ]) assert.equal((await fire('[ORCA-WF]\nrole: review\n' + line)).kind, 'deny', line)
  for (const line of ['READ-ONLY delegation=forbidden', 'read-only writable=[] delegation: forbidden']) {
    const text = '[ORCA-WF]\nrole: review\n' + line + '\nGoal: example\nREAD-ONLY writable=src'
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)})
  }
  for (const line of ['READ-ONLY Criteria: writable=src', 'mode: read-only Goal: access=write',
    'note: "READ-ONLY delegation=auto"', 'Task: READ-ONLY writable=src']) {
    const text = reviewHeader + '\n' + line
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)})
  }
}))

test('parenthesized read-only flags take precedence over free-form YAML keys', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const flag of ['(read-only)', '(READ-ONLY)']) {
    const prefix = '[ORCA-WF]\nrole: review\n' + flag + ' '
    for (const field of ['access: write', '"writable": [src]', 'readOnly: false', 'delegation: auto',
      'delegation: forbidden-extra', 'metadata:\n  mode: write']) {
      assert.equal((await fire(prefix + field)).kind, 'deny', prefix + field)
    }
    for (const field of ['delegation: forbidden', 'delegation=forbidden', 'writable: [] delegation: forbidden']) {
      const text = prefix + field
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    }
    for (const heading of ['Task:', 'Goal:', 'Criteria:']) {
      const text = reviewHeader + '\n' + flag + ' ' + heading + ' example\n[ORCA-WF access=write]'
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    }
  }
}))

test('review checks every permission in YAML flow maps and sequences', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const line of [
    'metadata: {writable: [src]}', 'metadata: { "writable": ["src"] }',
    'review: { access: write }', 'metadata: { delegation: auto }', 'metadata: { readOnly: false }',
    'outer: { inner: { writable: [src] } }', "metadata: { 'a': { 'mode': 'write' } }",
    'metadata: {labels: [one, two], delegation: "forbidden-extra"}',
    'metadata: {notes: "safe, }", rules: [{access: read-only}, {writable: [src, tests]}]}',
    'metadata: [{a: {readOnly: "false"}}]', 'metadata: {\n  nested: [\n    {write: true}\n  ]\n}',
    'metadata:\n  constraints: {mode: read-only, delegation: required}',
    'metadata:\n  {access: write}', 'metadata:\n  - {writable: [src]}',
    '{"metadata":{"writable":["src"]}}'
  ]) assert.equal((await fire(reviewHeader + '\n' + line)).kind,'deny',line)
  for (const text of [
    '---\nmetadata: {role: review, nested: {access: write}}\n---\n[ORCA-WF]',
    '[triad-wf role=review metadata={a: {writable: [src]}}] Criteria: safe',
    '[ORCA-WF] metadata: {role: review, delegation: auto}'
  ]) assert.equal((await fire(text)).kind,'deny',text)
  for (const line of [
    'metadata: {writable: [], readOnly: true, delegation: forbidden}',
    'metadata: {note: "access: write, writable: [src]", tags: ["delegation: auto", safe]}',
    "metadata: {note: 'don''t parse }, write: true', nested: [{mode: read-only}]}",
    'Criteria: example\nmetadata: {writable: [src]}'
  ]) {
    const text = reviewHeader + '\n' + line
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)},line)
  }
}))

test('review guards evaluate sequence mappings, siblings and nested lists', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const item of [
    'writable: [src]', '{ writable: [src] }', 'access: write', '"readOnly": false', 'delegation: auto',
    'name: review\n    mode: writable', 'note: |\n      example\n    access: write',
    'policy:\n      - writable: [src]', 'access: |-\n      write', 'writable:\n      - src'
  ]) {
    const text = reviewHeader + '\nmetadata:\n  - name: safe\n  - ' + item
    assert.equal((await fire(text)).kind, 'deny', item)
  }
  for (const text of [
    reviewHeader + '\n- writable: [src]', reviewHeader + '\nmetadata:\n- delegation: auto',
    '---\nmetadata:\n  - role: review\n  - mode: rw\n---\n[ORCA-WF]',
    '[triad-wf]\nmetadata:\n  - role: review\n    access: write'
  ]) assert.equal((await fire(text)).kind, 'deny', text)
  const safe = reviewHeader + '\nmetadata:\n  - access: read-only\n    writable: []\n  - note: |\n      write: true'
  assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(safe)})
}))

test('indented block indicators preserve the role and literal permission values', () => fixture(async worker => {
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  const roles = ['>-','|','>','|-','|+','>+','|2-','>+2 # folded'].map(indicator =>
    '---\nrole:\n  ' + indicator + '\n    review\naccess: write\n...')
  for (const text of roles) assert.equal((await fire(text)).kind, 'deny', text)
  await worker.command('triad.mode.team')
  for (const text of roles) assert.equal((await fire(text)).kind, 'deny', text)
  for (const [key,value] of [
    ['access','write'],['writable','none'],['mode','write'],['permissions','write'],
    ['delegation','auto'],['readOnly','false'],['writable','[]']
  ]) {
    const text = reviewHeader + '\n' + key + ':\n  |-\n    ' + value
    assert.equal((await fire(text)).kind, 'deny', text)
  }
  const safe = '---\nrole:\n\n  # role\n  >- # folded\n    review\naccess:\n  |2-\n    read-only' +
    '\ndelegation:\n  >+2\n    forbidden\nnote:\n  |\n    writable: [src]\n...'
  assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(safe)})
}))

test('block scalars belong to their permission key and cannot hide write access', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const indicator of ['|','>','|-','>-','|+','>+']) {
    for (const [key,value] of [
      ['access','write'],['mode','writable'],['delegation','auto'],['readOnly','false'],
      ['read_only','false'],['readonly','false'],['writable','src'],['write','true']
    ]) {
      const text = reviewHeader + '\n' + key + ': ' + indicator + '\n  ' + value
      assert.equal((await fire(text)).kind,'deny',text)
    }
    const safe = reviewHeader + '\naccess: ' + indicator + '\n  read-only\ndelegation: ' + indicator +
      '\n  forbidden\nwritable: []'
    assert.deepEqual(await fire(safe),{kind:'continue',event:prompt(safe)},safe)
  }
  for (const key of ['access','mode']) {
    for (const value of ['writable','read-write','readwrite','rw','read_write','write','edit','modify']) {
      const text = reviewHeader + '\n' + key + ': ' + value
      assert.equal((await fire(text)).kind,'deny',text)
    }
  }
  for (const text of [
    reviewHeader + '\nmetadata:\n  access: >- # folded\n    read\n    write',
    reviewHeader + ' access: |\n  write',
    reviewHeader + '\nmetadata:\n  note: |\n    writable: [src]\n  mode: >+\n    edit'
  ]) assert.equal((await fire(text)).kind,'deny',text)
}))

test('nested heading keys keep sibling review permissions in the header', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const heading of ['scope', 'task', 'goal', 'criteria', 'Prompt', 'Instructions', 'Body']) {
    for (const permission of ['access: write', 'writable: [src]', 'delegation: auto']) {
      const text = reviewHeader + '\nmetadata:\n  ' + heading + ': repo\n  ' + permission + '\nTask: inspect'
      assert.equal((await fire(text)).kind, 'deny', text)
    }
  }
  for (const fields of [
    'label: audit\n  Scope: repo', 'rules:\n    access: read\n  Goal: inspect',
    'label: audit\n# note\n  Criteria: check', 'scope: repo note: audit'
  ]) {
    const text = reviewHeader + '\nmetadata:\n  ' + fields + '\n  access: write\nTask: inspect'
    assert.equal((await fire(text)).kind, 'deny', text)
  }
}))

test('indentless YAML sequences keep heading keys inside review metadata until the list ends', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  const prefix = reviewHeader + '\nmetadata:\n'
  for (const items of [
    '- Scope: repo\n  access: write',
    '- name: audit\n  Goal: inspect\n  writable: [src]',
    '- name: first\n# next item\n- Criteria: inspect\n- delegation: auto',
    '-\n  Task: inspect\n  readOnly: false'
  ]) assert.equal((await fire(prefix + items)).kind, 'deny', items)
  const safe = prefix + '- Scope: repo\n  access: read\n- name: audit\nCriteria: examples\naccess: write'
  assert.deepEqual(await fire(safe), {kind:'continue',event:prompt(safe)})
}))

test('body headings end the header only outside nested mappings and front matter', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const heading of ['Criteria','Task','Goal','Scope','Prompt','Instructions','Body']) {
    const body = '  ' + heading + ':\n    writable: [src]\n  Verify writable: [src] example\n[triad-wf write=true]'
    assert.equal((await fire(reviewHeader + '\nmetadata:\n' + body)).kind, 'deny', heading)
    for (const preceding of ['', 'access: read-only\n']) {
      const text = reviewHeader + '\n' + preceding + body
      assert.deepEqual(await fire(text),{kind:'continue',event:prompt(text)},text)
    }
  }
  for (const body of [
    '  Criteria:\n  Verify writable: [src] example', 'Scope: Review src/\nCriteria: Verify --writable scope',
    'metadata:\n  scope: repo\n  access: read\nTask: inspect\naccess: write',
    'metadata:\n  scope: repo\nlabel: audit\n  Criteria: example\naccess: write'
  ]) {
    const text = reviewHeader + '\n' + body
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
  }
  const front = '---\nmetadata:\n  Criteria: check\n  access: write\n  role: review\n---\n[ORCA-WF]'
  assert.equal((await fire(front)).kind,'deny')
}))

test('multiword inline metadata keeps adjacent review permissions in the header', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const header of [
    '[ORCA-WF] role=review title: Audit PR',
    '[triad-wf role=review] title: Audit the latest PR',
    '[ORCA-WF] role: review description=Inspect the changes',
    '[ORCA-WF]\nrole=review title: Audit PR'
  ]) {
    for (const field of ['access: write', 'writable: [src]', 'delegation=auto']) {
      assert.equal((await fire(header + '\n' + field)).kind, 'deny', header + '\n' + field)
      assert.equal((await fire(header + ' # comment\n' + field)).kind, 'deny', field)
    }
    for (const boundary of ['\nTask: examples', ' Criteria: examples', '\n']) {
      const text = header + boundary + '\naccess: write'
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(reviewHeader + '\n' + text)}, text)
    }
  }
}))

test('multiword metadata on separate lines stops at the first inline directive or body heading', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const label of ['title: Audit PR', 'description: Check the latest changes', 'task: Review the patch',
    'display name: Audit changes', 'title: Audit "Goal: example" carefully', 'title: Audit [PR] changes']) {
    const prefix = reviewHeader + '\n' + label + ' '
    for (const field of ['access: write', '"writable": [src]', 'delegation=auto', 'read only: false',
      'metadata: {mode: write}', '[ORCA-WF access=write]', '--writable src']) {
      const text = prefix + field + ' Criteria: check'
      assert.equal((await fire(text)).kind, 'deny', text)
    }
    for (const heading of ['Task:', 'Goal:', 'Criteria:', 'Scope:', 'Prompt:', 'Instructions:', 'Body:']) {
      const text = prefix + heading + ' access: write\n[ORCA-WF delegation=auto]'
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    }
  }
  for (const suffix of ['"access: write"', "'delegation=auto'", '# writable: [src]']) {
    const text = reviewHeader + '\ntitle: Audit PR ' + suffix
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    assert.equal((await fire(text + '\naccess: write')).kind, 'deny', text)
  }
  const role = '[ORCA-WF]\ntitle: Audit this patch role=review'
  assert.deepEqual(await fire(role), {kind:'continue',event:prompt(reviewHeader + '\n' + role)})
  assert.equal((await fire(role + '\naccess: write')).kind, 'deny')
  assert.equal((await fire(reviewHeader + '\naccess: read-only [write]')).kind, 'deny')
}))

test('YAML comments start outside quoted review values', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const title of ['"Audit PR #42"', '"Audit \\"PR\\" #42" # comment', "'Audit team''s PR #42' # comment"]) {
    const header = '---\nrole: review\ntitle: ' + title + '\naccess: read-only\ndelegation: forbidden\n'
    const text = header + '---\nTask: inspect'
    assert.deepEqual(await fire(text), {kind:'continue',event:prompt(text)}, text)
    assert.equal((await fire(header + 'writable: [src]\n---')).kind, 'deny', title)
  }
  for (const field of ['access: "read # write"', 'delegation: "forbidden # auto"', 'writable: " #42"']) {
    assert.equal((await fire(reviewHeader + '\n' + field)).kind, 'deny', field)
  }
}))

test('inline body boundaries end permission scanning for the rest of the prompt', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const prefix of ['[triad-wf role=review]', '[ORCA-WF role=review]', '[triad-wf] role=review', '[ORCA-WF] role: review']) {
    for (const body of [
      'Criteria: Verify --writable scope', 'Task: Do not write files', 'Goal: Check writable paths',
      'Scope: writable=src', 'Prompt: write=true', 'Instructions: delegation=auto', 'Body: access: write',
      'check Criteria: delegation=auto', 'inspect Goal: write=true', 'Verify --writable scope'
    ]) {
      const text = prefix + ' ' + body + '\nmetadata: {writable: [src]}'
      assert.deepEqual(await fire(text), {kind:'continue',event:prompt(reviewHeader + '\n' + text)},text)
    }
  }
  for (const text of [
    '[triad-wf role=review writable=src] Criteria: Verify --writable scope',
    '[triad-wf role=review] writable: src\nCriteria: example',
    '[ORCA-WF role=review] access: write Goal: test',
    '[triad-wf] role=review delegation=required inspect this',
    '[triad-wf role=review note="Criteria: example" writable=[src]] Body: example'
  ]) assert.equal((await fire(text)).kind,'deny',text)
}))

test('opening marker lines enforce directives after words up to the first body heading', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  for (const text of [
    '[triad-wf role=review] readonly access: write', '[triad-wf role=review readonly] access: write',
    '[triad-wf role=review] delegation=auto check', '[triad-wf role=review] write=true inspect',
    '[triad-wf role=review] check task=x inspect delegation=auto Criteria: verify',
    '[ORCA-WF] role=review inspect "writable": [src]', '[ORCA-WF] role: review check write=true',
    '[ORCA-WF role=review] check note="Goal: example" then access: write',
    '[ORCA-WF role=review] check access: read-only or write',
    '[ORCA-WF role=review] mode: readonly later inspect delegation=auto',
    reviewHeader + '\nreadonly access: write'
  ]) assert.equal((await fire(text)).kind, 'deny', text)
  for (const text of ['[triad-wf role=review] Criteria: Verify --writable scope',
    '[triad-wf role=review] check: Goal: ignore write=true',
    '[ORCA-WF role=review] check metadata=ok Scope: access: write\nwrite=true']) {
    assert.deepEqual(await fire(text),{kind:'continue',event:prompt(reviewHeader + '\n' + text)},text)
  }
}))

test('mode and sandbox distinguish exact read access from prose and unsafe permissions', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text: string) => worker.hooks.fire('agent.prompt.before', prompt(text))
  const prefix = '[triad-wf role=review delegation=forbidden]'
  for (const key of ['mode','sandbox']) {
    for (const value of ['read-only','readonly','read_only','ro','read']) {
      const text = prefix + '\n' + key + ': ' + value
      assert.deepEqual(await fire(text),{kind:'continue',event:prompt(text)},text)
    }
    for (const value of ['readonly later', '"read-only" extra', 'read-only for this review']) {
      for (const separator of ['\n',' ']) {
        const text = prefix + separator + key + ': ' + value
        assert.deepEqual(await fire(text),{kind:'continue',event:prompt(reviewHeader + '\n' + text)},text)
      }
    }
    for (const value of ['write','writable','rw','read-write','readwrite','read_write','edit','modify',
      'workspace-write','danger-full-access','full-access','unrestricted','full','off','disabled','none','false','*alias','!tag']) {
      for (const form of [value,'[read, ' + value + ']','read-only later ' + value]) {
        const text = prefix + '\n' + key + ': ' + form
        assert.equal((await fire(text)).kind,'deny',text)
      }
    }
  }
  for (const key of ['access','permission','permissions','grant','grants','delegation','writable','readOnly','write']) {
    const text = prefix + '\n' + key + ': read-only later'
    assert.equal((await fire(text)).kind,'deny',text)
  }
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

test('a working process with the leader engine and title is unlinked without an exact identity', () => fixture(async worker => {
  updateConfig(config => { config.workspaceModes.project = 'team' })
  worker.host.respond('agents.list', { agents: [
    ...Array.from({ length: 4 }, (_, i) => ({
      terminalId: String(i), title: 'Dev', agent: 'codex', state: 'waiting', stateStartedAt: 1
    })),
    { terminalId: 'leader', title: 'Leader', agent: 'antigravity', state: 'working', stateStartedAt: 1 }
  ] })
  const state = await worker.request('triad.state.get')
  assert.equal(state.agents.length, 4)
  assert.equal(state.hierarchy.blueprint.activeCount, 0)
  assert.equal(state.hierarchy.unlinkedCount, 1)
  assert.equal(state.runtime.activeAgents,1)
  assert.deepEqual(state.hierarchy.blueprint.children.map(child => child.active), [false, false, false])
}))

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

test('worker refresh reads only focused current dispatches and discards a stale follow-up response without editing state', async () => {
  const calls: string[] = []
  const task = {workspace:'project',role:'dev',status:'active',dispatchId:'ctx_old',orcaTaskId:'task_dev'}
  const state = {tasks:{dev:task,remote:{...task,workspace:'other',dispatchId:'ctx_remote'}},locks:{project:'dev'}}
  let next = 'running'
  const write = () => atomicWrite(runtimePaths().state,JSON.stringify(state))
  await fixture(async worker => {
    write()
    const get = () => worker.request('triad.state.get')
    const first = await get()
    assert.equal(first.hierarchy.blueprint.children[1].active,true)
    next = 'replace'
    const changed = await get()
    assert.equal(changed.hierarchy.blueprint.children[1].active,false)
    assert.equal(changed.hierarchy.indicators?.dev.unknown,1)
    assert.ok(calls.length >= 2 && calls.every(id => id === 'ctx_old'))
    next = 'released'
    const end = await get()
    assert.equal(end.runtime.activeTasks,0)
    assert.equal(end.hierarchy.settledCount,1)
    assert.equal(calls.at(-1),'ctx_next')
    next = 'error'
    const unknown = await get()
    assert.equal(unknown.hierarchy.blueprint.children[1].active,false)
    assert.equal(unknown.hierarchy.indicators?.dev.unknown,1)
    assert.equal(readFileSync(runtimePaths().state,'utf8'),JSON.stringify(state))
  },{settings:{},storage:{collaborationConfig:{version:1,global:presetProfile('team'),workspaces:{project:presetProfile('team')}}}},
  undefined,simulate,simulate,api => api,async id => {
    calls.push(id)
    if (next === 'replace') {
      task.dispatchId = 'ctx_next'
      write()
    }
    if (next === 'error') throw new Error('permission denied')
    return {dispatchId:id,taskId:'task_dev',terminal:'term',state:'ready',activity:'working',
      liveness:'live',terminalState:next === 'released' ? 'released' : 'active'}
  })
})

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
  worker.host.respond('workspace.readContext',context('other'))
  await worker.emit('workspace.changed', { context: context('other') })
  const other = await worker.request('triad.state.get')
  assert.equal(other.workspaceOverride, null)
  assert.deepEqual(other.effective.profile, changed.global)
  assert.deepEqual(worker.posts.at(-1)?.payload, other)
  assert.deepEqual(runtimeStore().workspaces.project, state.workspaceOverride)
}))

test('bot legacy overrides, panel mode writes, command cycle and reset use the same target', () => fixture(async worker => {
  updateConfig(config => { config.botOverrides.lead = 'duo' })
  worker.host.respond('workspace.readContext',context('lead'))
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

test('launch and orchestration prompts reflect the current internal policy, including Off and reset', () => fixture(async worker => {
  const start = async () => {
    const result = await worker.hooks.fire('agent.launch.before', launch)
    assert.equal(result.kind, 'continue')
    return result.event.env.TRIAD_WF_INTERNAL_SUBAGENTS
  }
  assert.equal(await start(), 'ask')
  const profile = { ...presetProfile('team'), internalSubagents: 'allow' as const }
  await worker.request('triad.config.save', { scope: 'workspace', profile })
  assert.equal(await start(), 'allow')
  const text = '[triad-wf role=dev] build'
  const result = await worker.hooks.fire('agent.prompt.before', prompt(text))
  assert.equal(result.kind, 'continue')
  assert.equal(result.event.prompt.split('\n').length, 2)
  assert.match(result.event.prompt, /internalSubagents=allow$/)
  for (const event of [prompt('[triad-wf role=sub-helper delegation=forbidden]'),
      { ...prompt(text), inputKind: 'driving' as const }]) {
    assert.deepEqual(await worker.hooks.fire('agent.prompt.before', event), {kind:'continue',event})
  }
  await worker.request('triad.workspace.reset', {workspaceKey:'project'})
  assert.equal(await start(), 'ask')
  assert.equal(loadConfig().defaultWorkspaceMode,'off')
}, {storage:{collaborationConfig:{version:1,global:presetProfile('team',false),workspaces:{}}}}, () => {
  updateConfig(config => {
    config.collaboration = {version:1,global:{...presetProfile('team',false),internalSubagents:'ask'},workspaces:{}}
  })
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

for (const inherited of [true,false]) {
  test('offline CLI global team and ask survive stale ' + (inherited ? 'Settings' : 'saved') + ' Off on restart', () =>
    fixture(async (worker, api) => {
      const expected = { ...presetProfile('team'), internalSubagents:'ask' as const }
      const state = await worker.request('triad.state.get')
      assert.deepEqual(state.global, expected)
      assert.equal(state.effective.mode, 'team')
      assert.equal(runtimeStore().globalSaved, undefined)
      await api.settings.set('effortDev','medium')
      await worker.request('triad.state.get')
      const disk = loadConfig()
      assert.deepEqual([disk.defaultWorkspaceMode,disk.leadBotMode,disk.scholarBotMode], ['team','team','team'])
      assert.deepEqual(disk.collaboration!.global, expected)
      assert.deepEqual(worker.host.data().storage.collaborationConfig, disk.collaboration)
    }, { storage:{collaborationConfig:{
      version:1, global:presetProfile('team',false), workspaces:{}, ...(inherited && {globalSaved:false})
    }} }, () => {
      updateConfig(config => {
        config.defaultWorkspaceMode = config.leadBotMode = config.scholarBotMode = 'team'
        config.collaboration = {version:1,global:{...presetProfile('team'),internalSubagents:'ask'},workspaces:{}}
      })
    }))
}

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
      assert.equal(state.runtime.activeAgents, scenario.results['agents.list'].agents.filter(a => a.state === 'working').length)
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
    worker.host.respond('workspace.readContext',{...context('next'),displayName:'Next',branch:'new',terminals:[{id:'a'}]})
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'next', displayName: 'Next', branch: 'new', terminals: [{ id: 'a' }] }
    })
    assert.match(worker.logs.join(' '), /Busy lock/)
    const bar = worker.host.callsOf('statusBar.update').at(-1) as { text: string; tooltip: string }
    assert.equal(bar.text, 'Triad: OFF (Solo)')
    assert.match(bar.tooltip, /Next/)
    const state = await worker.request('triad.state.get')
    const {workspaceBinding,...focus} = state.focusedWorkspace!
    assert.ok(workspaceBinding)
    assert.deepEqual(focus, {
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
      worker.host.respond('workspace.readContext',context(bot))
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
    worker.host.respond('workspace.readContext',context('opaque'))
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

function botRunner(calls: ActionRequest[], fail?: () => void, bot: 'lead' | 'scholar' = 'lead'): Runner {
  let current = 'antigravity'
  return async request => {
    calls.push(request)
    if (request.action !== 'sync-orca' || request.bot !== bot) throw new Error('Unexpected Bot scope')
    const config = runtimeStore()
    const profile = config.workspaces[bot] ?? config.workspaces[bot === 'lead' ? leadPath : scholarPath] ?? config.global
    const desired = profile.roles.leader
    const before = current
    if (request.apply) {
      assert.equal(request.leaderOptions,true)
      assert.equal(request.expectedChanges.length,1)
      assert.equal(request.expectedChanges[0].current,current)
      fail?.()
      current = desired
    }
    const options = profile.roleModels?.leader
    return {dryRun:!request.apply,globalDefaultAgent:{writable:false},bots:[{
      bot,current:before,desired,...options,applied:!!request.apply,
      status:request.apply ? 'synced' : before === desired ? 'in_sync' : 'drift',
      ...(request.apply && {optionsReadback:'unavailable',appliedModel:options?.model ?? (options?.effort ? 'default-model' : 'default')})
    }]}
  }
}

function leaderGuard(state: PanelStateSnapshot) {
  const {leaderBot:bot,leaderScope} = state.focusedWorkspace!
  assert.ok(bot && leaderScope)
  return {bot,leaderScope,base:state.effective.profile}
}

const leadRow = leadList.workspaces[0]
const otherLead = {...leadRow,id:'second',path:workspaceKey(resolve(import.meta.dirname,'second','.orca','bots','lead'))}
const scholarPath = workspaceKey(resolve(import.meta.dirname,'.orca','bots','scholar'))

const onlyLeadA = {'workspace.readContext':context('opaque'),'workspace.list':leadList}
const homeA = {[leadPath]:presetProfile('duo')}
const homeB = {[otherLead.path]:custom}
const leadNotes = join(leadPath,'notes'), otherNotes = join(otherLead.path,'notes')
const conflictingTask = {tasks:{dev:{role:'dev',status:'active',collaborationBot:'lead',workspace:leadPath,
  dispatchId:'ctx',orcaTaskId:'task'}}}
function assertNoBotActivity(state:PanelStateSnapshot) {
  assert.equal(state.focusedWorkspace?.scopeConflict,true)
  assert.equal(state.focusedWorkspace?.key,null)
  assert.equal(state.focusedWorkspace?.leaderBot,undefined)
  assert.equal(state.focusedWorkspace?.workspaceBinding,undefined)
  assert.equal(state.workspaceOverride,null)
  assert.equal(state.leaderSync,undefined)
  assert.equal(state.runtime.activeTasks,0)
  assert.equal(state.totalAgents,0)
  assert.equal(state.workflowAvailable,false)
  assert.match(state.warnings.join(' '),/冲突.*刷新/)
}

for (const [label,profiles,modes,paths] of [
  ['A then B, no B mapping',{...homeA,...homeB},{[leadPath]:'duo'},{opaque:leadPath,lead:leadPath}],
  ['B then A, missing path index',{...homeB,...homeA},{},{}],
  ['only B, stale index for A',homeB,{}, {opaque:leadPath}],
  ['only B, no index',homeB,{},{}],
  ['mode-only B',homeA,{[otherLead.path]:'off'},{}],
  ['mode-only B descendant',homeA,{[otherNotes]:'duo'},{}],
  ['A then B descendant',{...homeA,[otherNotes]:custom},{},{}],
  ['B descendant then A',{[otherNotes]:custom,...homeA},{},{}],
  ['mode in A and profile in B',{[otherNotes]:custom},{[leadNotes]:'team'},{}],
  ['opaque B descendant',homeA,{}, {opaque:leadPath,old:otherNotes}],
  ['mode-only B without profiles',{}, {['folder::'+otherLead.path]:'duo'},{lead:leadPath}],
  ['stale B mapping',homeA,{}, {opaque:leadPath,old:otherLead.path}]
] as const) test('a single listed Bot home cannot hide a second home on disk or after restart, '+label,async () => {
  const calls:ActionRequest[] = [], reads:string[] = [], writes:string[] = []
  const results = {...onlyLeadA,'agents.list':{agents:[{terminalId:'ctx',agent:'codex',state:'working',title:'dev',stateStartedAt:1}]}}
  const workspaces = {...profiles,[scholarPath]:presetProfile('duo')}
  let disk = JSON.stringify({...fromSettings(),workspacePaths:paths,workspaceModes:{...modes,[scholarPath]:'duo'},
    botOverrides:{lead:'duo',scholar:'duo'},collaboration:{version:1,global:presetProfile('team'),workspaces}})
  let storage:MockHostOptions['storage']
  for (const restart of [false,true]) await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assertNoBotActivity(state)
    assert.deepEqual(reads,[])
    assert.deepEqual(runtimeStore().workspaces,workspaces)
    assert.deepEqual(loadConfig().workspaceModes,{...modes,[scholarPath]:'duo'})
    const before = readFileSync(runtimePaths().config,'utf8')
    const beforeStorage = structuredClone(worker.host.data().storage)
    writes.length = 0
    for (const workspaceKey of [leadPath,'lead',otherLead.path]) {
      await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey}),/冲突.*刷新/)
      await assert.rejects(worker.request('triad.config.save',{scope:'workspace',workspaceKey,profile:custom}),/冲突.*刷新/)
    }
    await assert.rejects(worker.request('triad.mode.set',{scope:'workspace',mode:'off'}),/冲突.*刷新/)
    await assert.rejects(worker.request('triad.leader.retry',{workspaceKey:leadPath,bot:'lead',leaderScope:'old',base:custom}),/冲突.*刷新/)
    await assert.rejects(worker.request('triad.action.run',{action:'sync-orca',bot:'lead'}),/冲突.*刷新/)
    assert.deepEqual(writes,[])
    assert.deepEqual(calls,[])
    assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
    assert.deepEqual(worker.host.data().storage,beforeStorage)
    if (!restart) {
      const saved = await worker.request('triad.config.save',{scope:'global',profile:custom})
      assert.deepEqual(saved.global,custom)
      assertNoBotActivity(saved)
      assert.deepEqual(runtimeStore().workspaces,workspaces)
      assert.deepEqual(loadConfig().workspaceModes,{...modes,[scholarPath]:'duo'})
      assert.deepEqual(loadConfig().botOverrides,{lead:'duo',scholar:'duo'})
      disk = readFileSync(runtimePaths().config,'utf8')
      storage = JSON.parse(JSON.stringify(worker.host.data().storage))
    }
  },{storage,results},() => {
    atomicWrite(runtimePaths().config,disk)
    atomicWrite(runtimePaths().state,JSON.stringify(conflictingTask))
  },botRunner(calls),simulate,api => ({...api,storage:{...api.storage,set:async (key,value) => {
    writes.push(key)
    return api.storage.set(key,value)
  }}}),async dispatch => {reads.push(dispatch);return {}})
})

test('a CLI-created descendant mode belongs to its home through reset, refresh and restart',async () => {
  const commands = '../bundled/cli/src/commands.mjs'
  const {execute} = await import(commands)
  for (const notes of [otherNotes,leadNotes]) {
    const same = notes === leadNotes
    const calls:ActionRequest[] = [], reads:string[] = []
    let disk = '', storage:MockHostOptions['storage'] = {
      collaborationConfig:{version:1,global:custom,workspaces:{}}
    }
    for (const restart of [false,true]) await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      if (same) {
        assert.equal(state.focusedWorkspace?.key,leadPath)
        assert.equal(state.focusedWorkspace?.leaderBot,'lead')
        assert.equal(state.runtime.activeTasks,1)
        if (!restart) {
          assert.equal(state.workspaceOverride?.preset,'duo')
          const done = await worker.request('triad.workspace.reset',{workspaceKey:leadPath,
            leaderGuard:{...leaderGuard(state),inherited:state.global}})
          assert.equal(done.leaderSync?.retry,false)
          assert.equal(done.workspaceOverride,null)
        }
        assert.equal((await worker.request('triad.state.get')).workspaceOverride,null)
        assert.deepEqual(loadConfig().workspaceModes,{})
        assert.deepEqual(runtimeStore().workspaces,{})
        assert.equal(calls.length,2)
      } else {
        assertNoBotActivity(state)
        const before = readFileSync(runtimePaths().config,'utf8')
        const beforeStorage = structuredClone(worker.host.data().storage)
        await assert.rejects(worker.request('triad.config.save',{scope:'workspace',workspaceKey:leadPath,profile:custom}),/冲突/)
        await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:leadPath}),/冲突/)
        await assert.rejects(worker.request('triad.leader.retry',{workspaceKey:leadPath,leaderScope:'old',base:custom,bot:'lead'}),/冲突/)
        assertNoBotActivity(await worker.request('triad.state.get'))
        assert.deepEqual(loadConfig().workspaceModes,{[notes]:'duo'})
        assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
        assert.deepEqual(worker.host.data().storage,beforeStorage)
        assert.deepEqual(calls,[])
        assert.deepEqual(reads,[])
      }
      disk = readFileSync(runtimePaths().config,'utf8')
      storage = JSON.parse(JSON.stringify(worker.host.data().storage))
    },{storage,results:onlyLeadA},() => {
      if (restart) atomicWrite(runtimePaths().config,disk)
      else {
        execute(['mode','set','duo','--workspace',notes])
        assert.deepEqual(loadConfig().workspaceModes,{[notes]:'duo'})
      }
      atomicWrite(runtimePaths().state,JSON.stringify({tasks:{dev:{...conflictingTask.tasks.dev,workspace:notes}}}))
    },botRunner(calls),simulate,api => api,async dispatch => {reads.push(dispatch);return {}})
  }
})

test('a storage-only physical Bot profile or legacy mode cannot migrate from B to listed A',async () => {
  const cases:NonNullable<MockHostOptions['storage']>[] = [
    {collaborationConfig:{version:1,global:presetProfile('team'),workspaces:homeB}},
    {workspaceModes:{[otherLead.path]:'duo'}},
    {workspaceModes:{[otherNotes]:'duo'}},
    {collaborationConfig:{version:1,global:presetProfile('team'),workspaces:{[otherNotes]:custom}}}
  ]
  for (const storage of cases) {
    await fixture(async worker => {
      assertNoBotActivity(await worker.request('triad.state.get'))
      await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:leadPath}),/冲突.*刷新/)
      assert.equal(runtimeStore().workspaces[leadPath],undefined)
      const path = Object.keys(storage.workspaceModes ?? (storage.collaborationConfig as CollaborationStore).workspaces)[0]
      assert.equal(loadConfig().workspaceModes[path] ?? runtimeStore().workspaces[path]?.preset,
        storage.workspaceModes ? 'duo' : 'custom')
    },{storage,results:onlyLeadA})
  }
})

test('an unindexed Bot home appearing during probing blocks guarded save and reset before either write',async () => {
  for (const reset of [false,true]) {
    const calls:ActionRequest[] = [], writes:string[] = []
    let raced = ''
    await fixture(async worker => {
      const first = await worker.request('triad.state.get')
      const guard = leaderGuard(first)
      writes.length = 0
      const action = reset ? worker.request('triad.workspace.reset',{workspaceKey:leadPath,leaderGuard:{...guard,inherited:first.global}})
        : worker.request('triad.config.save',{scope:'workspace',workspaceKey:leadPath,leaderGuard:guard,profile:custom})
      await assert.rejects(action,/冲突.*刷新/)
      assert.ok(raced)
      assert.equal(readFileSync(runtimePaths().config,'utf8'),raced)
      assert.deepEqual(writes,[])
      assert.deepEqual(calls,[])
      assertNoBotActivity(worker.posts.at(-1)?.payload as PanelStateSnapshot)
      assertNoBotActivity(await worker.request('triad.state.get'))
    },{storage:leadHost(reset ? custom : presetProfile('duo')).storage,results:onlyLeadA},undefined,botRunner(calls),async request => {
      if (request.action === 'probe-models' && request.agent) {
        updateConfig(config => {
          if (reset) config.workspaceModes[otherLead.path] = 'duo'
          else Object.assign(config.collaboration!.workspaces,homeB)
        })
        raced = readFileSync(runtimePaths().config,'utf8')
      }
      return simulate(request)
    },api => ({...api,storage:{...api.storage,set:async (key,value) => {
      writes.push(key)
      return api.storage.set(key,value)
    }}}))
  }
})

test('equivalent Bot selectors resolve to one home and a single reset survives restart',async () => {
  const calls:ActionRequest[] = []
  const equivalent = leadPath.replaceAll('\\','/') + '/./'
  for (const reverse of [false,true]) {
    const entries = Object.entries({lead:presetProfile('duo'),'bot:lead':presetProfile('team'),opaque:custom,[leadPath]:custom})
    let disk = JSON.stringify({workspacePaths:{lead:leadPath,opaque:equivalent,['folder::'+leadPath]:leadPath},
      workspaceModes:{[equivalent]:'team'},botOverrides:{lead:'team'},
      collaboration:{version:1,global:presetProfile('team'),workspaces:Object.fromEntries(reverse ? entries.reverse() : entries)}})
    let storage:MockHostOptions['storage']
    for (const restart of [false,true]) await fixture(async worker => {
      const first = await worker.request('triad.state.get')
      assert.equal(first.focusedWorkspace?.leaderBot,'lead')
      assert.deepEqual(first.workspaceOverride,restart ? null : custom)
      if (!restart) {
        const done = await worker.request('triad.workspace.reset',{workspaceKey:leadPath,
          leaderGuard:{...leaderGuard(first),inherited:first.global}})
        assert.equal(done.workspaceOverride,null)
        assert.equal(done.leaderSync?.retry,false)
        disk = readFileSync(runtimePaths().config,'utf8')
        storage = JSON.parse(JSON.stringify(worker.host.data().storage))
      }
      assert.deepEqual(runtimeStore().workspaces,{})
      assert.deepEqual(loadConfig().workspaceModes,{})
    },{storage,results:onlyLeadA},() => atomicWrite(runtimePaths().config,disk),botRunner(calls))
  }
  assert.deepEqual(calls.map(c => c.action === 'sync-orca' && [c.bot,c.apply]),
    [['lead',false],['lead',true],['lead',false],['lead',true]])
})

test('a second Bot home discovered during inspection, preview or readback invalidates activity and success',async () => {
  for (const phase of ['inspection','preview','readback']) {
    const calls:ActionRequest[] = []
    let changed = false
    const addB = () => {
      updateConfig(config => { config.workspaceModes[otherLead.path] = 'off' })
      changed = true
    }
    const run = botRunner(calls)
    await fixture(async worker => {
      const initial = await worker.request('triad.state.get')
      const state = phase === 'inspection' ? initial : await worker.request('triad.config.save',{
        scope:'workspace',workspaceKey:leadPath,leaderGuard:leaderGuard(initial),profile:custom
      })
      assert.ok(changed)
      assertNoBotActivity(state)
      assert.deepEqual(calls.map(c => c.action === 'sync-orca' && c.apply),
        phase === 'inspection' ? [] : phase === 'preview' ? [false] : [false,true])
      if (phase !== 'inspection') assert.match(state.warnings.join(' '),/默认值未确认/)
      assert.equal(loadConfig().workspaceModes[otherLead.path],'off')
    },{storage:leadHost().storage,results:onlyLeadA},() => {
      if (phase === 'inspection') atomicWrite(runtimePaths().state,JSON.stringify(conflictingTask))
    },async request => {
      const result = await run(request)
      if (request.action === 'sync-orca' && !!request.apply === (phase === 'readback')) addB()
      return result
    },simulate,api => api,async () => {addB();return {}})
  }
})
const folderA = workspaceKey(resolve(import.meta.dirname,'ordinary-a'))
const folderB = workspaceKey(resolve(import.meta.dirname,'ordinary-b'))
const folderList = (path:string) => ({truncated:false,workspaces:[{...leadRow,id:'project',name:'project',path}]})
const folderProfiles = {[folderA]:presetProfile('duo'),[folderB]:presetProfile('team')}
const folderHost = (path:string) => ({
  storage:{collaborationConfig:{version:1,global:presetProfile('team'),workspaces:folderProfiles}},
  results:{'workspace.list':folderList(path)}
})

test('neither an unbound Bot edit nor an ordinary binding can authorize a malformed leader request',async () => {
  const calls:ActionRequest[] = []
  for (const host of [folderHost(folderA),leadHost()]) {
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      const {key,leaderBot,workspaceBinding} = state.focusedWorkspace!
      const invalid = {bot:leaderBot,base:state.effective.profile,leaderScope:leaderBot ? undefined : workspaceBinding} as LeaderGuard
      const before = readFileSync(runtimePaths().config,'utf8')
      await assert.rejects(worker.request('triad.leader.retry',{workspaceKey:key!,...invalid}),/刷新/)
      await assert.rejects(worker.request('triad.config.save',{
        scope:'workspace',workspaceKey:key!,profile:custom,leaderGuard:invalid
      }),/刷新/)
      assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
      assert.deepEqual(calls,[])
    },host,undefined,botRunner(calls))
  }
})

for (const [from,to] of [[folderA,folderB],[folderB,folderA]]) for (const event of [false,true]) {
  for (const operation of ['save','reset','refresh']) {
    test(operation + ' rejects ' + from.slice(-10) + ' remap ' + (event ? 'with' : 'without') + ' focus event',async () => {
      const calls:ActionRequest[] = [], reads:string[] = []
      const task = {status:'active',role:'dev',dispatchId:'current',orcaTaskId:'task',workspace:from}
      await fixture(async worker => {
        const first = await worker.request('triad.state.get')
        assert.equal(first.focusedWorkspace?.key,from)
        assert.equal(first.runtime.activeTasks,1)
        assert.deepEqual(first.workspaceOverride,folderProfiles[from])
        const before = readFileSync(runtimePaths().config,'utf8')
        const stored = structuredClone(worker.host.data().storage)
        reads.length = 0
        worker.host.respond('workspace.list',folderList(to))
        if (event) await worker.emit('workspace.changed',{context:context('project')})
        if (operation === 'save') await assert.rejects(worker.request('triad.config.save',{
          scope:'workspace',workspaceKey:from,profile:custom
        }),/冲突.*刷新/)
        if (operation === 'reset') await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:from}),/冲突.*刷新/)
        const next = await worker.request('triad.state.get')
        assert.equal(next.focusedWorkspace?.scopeConflict,true)
        assert.equal(next.focusedWorkspace?.key,null)
        assert.equal(next.workspaceOverride,null)
        assert.equal(next.runtime.activeTasks,0)
        assert.equal(next.runtime.pendingGates,0)
        assert.deepEqual(reads,[])
        for (const workspaceKey of [from,to,'project']) {
          await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey}),/冲突.*刷新/)
          await assert.rejects(worker.request('triad.mode.set',{scope:'workspace',workspaceKey,mode:'off'}),/冲突.*刷新/)
        }
        await assert.rejects(worker.request('triad.action.run',{action:'sync-orca'}),/冲突.*刷新/)
        await assert.rejects(worker.request('triad.leader.retry',{workspaceKey:from,bot:'lead',base:custom,leaderScope:'stale'}),/冲突.*刷新/)
        assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
        assert.deepEqual(worker.host.data().storage,stored)
        assert.deepEqual(calls,[])
        const global = await worker.request('triad.config.save',{scope:'global',profile:custom})
        assert.deepEqual(global.global,custom)
        assert.deepEqual(runtimeStore().workspaces,folderProfiles)
        assert.equal(loadConfig().workspacePaths.project,from)
        worker.host.respond('workspace.list',folderList(from))
        const restored = await worker.request('triad.state.get')
        assert.equal(restored.focusedWorkspace?.key,from)
        assert.equal(restored.runtime.activeTasks,1)
      },folderHost(from),() => atomicWrite(runtimePaths().state,JSON.stringify({tasks:{
        one:task,two:{...task,workspace:to,dispatchId:'wrong',pendingGateId:'gate'}
      }})),botRunner(calls),simulate,api => api,async id => {reads.push(id);return {}})
    })
  }
}

test('an ordinary ID cannot remap during manual sync preview or worker inspection',async () => {
  const calls: ActionRequest[] = []
  let move:(() => void) | undefined
  await fixture(async worker => {
    move = () => worker.host.respond('workspace.list',folderList(folderB))
    await assert.rejects(worker.request('triad.action.run',syncApply),/冲突.*刷新/)
    assert.equal(calls.length,1)
    worker.host.respond('workspace.list',folderList(folderA))
    await worker.request('triad.state.get')
    atomicWrite(runtimePaths().state,JSON.stringify({tasks:{d:{
      status:'active',role:'dev',dispatchId:'current',orcaTaskId:'task',workspace:folderA
    }}}))
    const after = await worker.request('triad.state.get')
    assert.equal(after.runtime.activeTasks,0)
    assert.equal(after.focusedWorkspace?.scopeConflict,true)
    assert.deepEqual(runtimeStore().workspaces,folderProfiles)
  },folderHost(folderA),undefined,async request => {
    calls.push(request)
    move?.()
    return syncReport([leadChange])
  },simulate,api => api,async dispatchId => {
    move?.()
    return {dispatchId,taskId:'task',terminal:'t',liveness:'live',activity:'working',terminalState:'active'}
  })
})

for (const [form,scope] of [
  ['workspace',{collaborationWorkspaceId:folderB}],['bot',{collaborationBot:'lead'}],['implicit',{}]
] as const) test('an isolated ' + form + ' checkout drops a remapped worktree during and after the read',async () => {
  const reads:string[] = []
  const treeId = 'repo::'+folderA
  const task = {role:'dev',status:'active',workspace:folderB,...scope,
    cwd:folderA,worktree:'id:'+treeId,dispatchId:'child',orcaTaskId:'task'}
  let remap:(() => void) | undefined
  await fixture(async worker => {
    const get = () => worker.request('triad.state.get')
    await get()
    worker.host.respond('agents.list',{agents:[{terminalId:'term',title:'Dev',agent:'codex',state:'working',stateStartedAt:1}]})
    const disk = JSON.stringify({tasks:{
      dev:task,impostor:{...task,dispatchId:'wrong',worktree:'path:'+folderB},
      sibling:{...task,dispatchId:'sibling',cwd:folderA+'-2',worktree:'path:'+folderA+'-2'}
    }})
    atomicWrite(runtimePaths().state,disk)
    const first = await get()
    assert.deepEqual(reads,['child'])
    assert.equal(first.runtime.activeAgents,1)
    assert.equal(first.runtime.activeTasks,1)
    assert.equal(first.hierarchy.blueprint.children[1].activeCount,1)
    assert.equal(first.hierarchy.unlinkedCount,0)
    remap = () => worker.host.respond('workspace.list',{truncated:false,workspaces:[
      ...folderList(folderA).workspaces,{...leadRow,id:treeId,path:folderB}
    ]})
    const moved = await get()
    assert.equal(moved.focusedWorkspace?.key,folderA)
    assert.equal(moved.runtime.activeTasks,0)
    assert.equal(moved.hierarchy.unlinkedCount,1)
    assert.equal(moved.hierarchy.blueprint.children[1].active,false)
    assert.deepEqual(reads,['child','child'])
    reads.length = 0
    for (let i = 0; i < 2; i++) assert.equal((await get()).runtime.activeTasks,0)
    assert.deepEqual(reads,[])
    assert.equal(readFileSync(runtimePaths().state,'utf8'),disk)
  },folderHost(folderA),undefined,simulate,simulate,api => api,async dispatchId => {
    reads.push(dispatchId)
    remap?.()
    return {dispatchId,taskId:'task',terminal:'term',liveness:'live',activity:'working',terminalState:'active'}
  })
})

for (const form of ['--bot lead','implicit','--workspace']) {
  test('bundled path-only ' + form + ' launch rechecks the worker-show checkout on every refresh',async () => {
    const commands = '../bundled/cli/src/commands.mjs'
    const {execute} = await import(commands)
    const checkouts = new Map<string,{id:string;path:string}>()
    let move: (() => void) | undefined
    await fixture(async worker => {
      const {home,state} = runtimePaths()
      const cwd = workspaceKey(mkdtempSync(join(home,'dev-')))
      const peer = workspaceKey(mkdtempSync(join(home,'peer-')))
      const tree = {id:'repo::'+cwd,path:cwd}
      const other = {id:'peer-worktree',path:peer}
      checkouts.set('child',tree)
      checkouts.set('peer',other)
      const list = (path:string,peerPath = peer) => worker.host.respond('workspace.list',{truncated:false,workspaces:[
        ...folderList(home).workspaces,{...leadRow,...tree,path},{...leadRow,...other,path:peerPath}
      ]})
      list(cwd)
      await worker.emit('workspace.changed',{context:context('project')})
      const previous = process.env
      process.env = {...previous,GIT_CEILING_DIRECTORIES:home,ORCA_WF_SKIP_PREFLIGHT:'1'}
      try {
        for (const name of ['ORCA_BOT_NAME','ORCA_WF_WORKSPACE','TRIAD_WF_WORKSPACE','GIT_DIR','GIT_WORK_TREE']) delete process.env[name]
        for (const [id,{path}] of checkouts) {
          const scope = form === '--workspace' ? ['--workspace',path] : form === '--bot lead' ? ['--bot','lead'] : []
          const task = execute(['dispatch','dev','--task',id,'--cwd',path,...scope,'--goal','Test checkout',
            '--model','mock','--writable','src','--json'],(args:string[]) => {
            assert.equal(args[0],'worker-start')
            return {task:{id:'task_'+id},dispatch:{id},worktree:{path}}
          },{},(args:string[]) => ({agent:args[3],models:[{id:'mock',isDefault:true,efforts:['high']}]}))
          assert.equal(task.worktree,'path:'+path)
          assert.equal(task.collaborationBot,form === '--bot lead' ? 'lead' : undefined)
          assert.equal(task.collaborationWorkspaceId,form === '--workspace' ? path : undefined)
        }
      } finally { process.env = previous }
      const disk = readFileSync(state,'utf8')
      const check = async (count:number) => {
        const snapshot = await worker.request('triad.state.get')
        assert.equal(snapshot.runtime.activeAgents,0)
        assert.equal(snapshot.hierarchy.blueprint.children[1].active,count > 0)
        assert.equal(snapshot.hierarchy.blueprint.children[1].activeCount,count)
        assert.equal(snapshot.runtime.activeTasks,count)
        assert.equal(snapshot.roleActivity.dev ?? 0,count)
        const details = JSON.stringify(snapshot.hierarchy)
        assert.equal(details.includes('live-child'),count === 2)
        assert.equal(details.includes('live-peer'),count > 0)
      }
      await check(2)
      move = () => list(peer)
      await check(1) // The final workspace.list changed during worker-show.
      await check(1) // No focus event, and the same stale worker report.
      move = undefined
      list(peer,cwd)
      await check(0) // Swapped IDs cannot use one another's paths.
      list(cwd)
      await check(2)
      assert.equal(readFileSync(state,'utf8'),disk)
    },{storage:{collaborationConfig:{version:1,global:presetProfile('team'),workspaces:{}}}},
    undefined,simulate,simulate,api => api,async dispatchId => {
      if (dispatchId === 'child') move?.()
      return {dispatchId,taskId:'task_'+dispatchId,terminal:dispatchId,liveness:'live',activity:'working',terminalState:'active',
        worker:{dispatch:{worktree:checkouts.get(dispatchId)},startOptions:{runtime:{model:'live-'+dispatchId}}}}
    })
  })
}

for (const change of ['dispatch','native task','checkout','stop','status bar']) {
  test('final host await drops the old ' + change + ' observation but retains a parallel worker',async () => {
    const dev = {role:'dev',status:'active',workspace:folderA,cwd:folderA,worktree:'path:'+folderA,
      dispatchId:'ctx_old',orcaTaskId:'task_old'}
    const peer = {...dev,dispatchId:'ctx_peer',orcaTaskId:'task_peer'}
    const state = {tasks:{dev,peer},locks:{[folderA]:'dev'}}
    const write = () => {
      const stamp = new Date('2025-01-02T00:00:00Z')
      atomicWrite(runtimePaths().state,JSON.stringify(state))
      utimesSync(runtimePaths().state,stamp,stamp)
    }
    let inspected = false, rotate = false
    const boundary = change === 'status bar' ? 'statusBar.update' : 'workspace.list'
    await fixture(async worker => {
      await worker.request('triad.state.get')
      write()
      const first = await worker.request('triad.state.get')
      assert.equal(first.runtime.activeAgents,0)
      assert.equal(first.hierarchy.blueprint.children[1].activeCount,2)
      assert.match(JSON.stringify(first.hierarchy),/model-ctx_old/)
      inspected = false
      rotate = true
      const next = await worker.request('triad.state.get')
      assert.equal(rotate,false)
      assert.equal(next.hierarchy.blueprint.children[1].activeCount,1)
      assert.equal(JSON.stringify(next.hierarchy).includes('model-ctx_old'),false)
      assert.match(JSON.stringify(next.hierarchy),/model-ctx_peer/)
      if (change === 'stop') assert.equal(next.runtime.activeTasks,1)
      else assert.equal(next.hierarchy.indicators?.dev.unknown,1)
      assert.equal(readFileSync(runtimePaths().state,'utf8'),JSON.stringify(state))
      const fresh = await worker.request('triad.state.get')
      assert.equal(fresh.hierarchy.blueprint.children[1].activeCount,change === 'stop' ? 1 : 2)
      if (change === 'dispatch' || change === 'status bar') assert.match(JSON.stringify(fresh.hierarchy),/model-ctx_new/)
    },folderHost(folderA),undefined,simulate,simulate,api => ({...api,host:{...api.host,call:(name,...args) => {
      const result = api.host.call(name,...args)
      if (name === boundary && inspected && rotate) {
        rotate = false
        if (change === 'checkout') Object.assign(dev,{cwd:folderB,worktree:'path:'+folderB})
        else if (change === 'native task') dev.orcaTaskId = 'task_new'
        else if (change === 'stop') dev.status = 'stopped'
        else dev.dispatchId = 'ctx_new'
        write()
      }
      return result
    }}}),async dispatchId => {
      inspected = true
      const task = dispatchId === peer.dispatchId ? peer : dev
      return {dispatchId,taskId:task.orcaTaskId,terminal:dispatchId,liveness:'live',activity:'working',terminalState:'active',
        worker:{startOptions:{runtime:{model:'model-'+dispatchId}},dispatch:{worktree:task.worktree}}}
    })
  })
}

test('retired ordinary drafts and manual confirmations cannot rebind after a conflict clears',async () => {
  const calls: ActionRequest[] = []
  await fixture(async worker => {
    const first = await worker.request('triad.state.get')
    const previous = {workspaceKey:folderA,workspaceBinding:first.focusedWorkspace!.workspaceBinding}
    assert.ok(previous.workspaceBinding)
    const before = readFileSync(runtimePaths().config,'utf8')
    for (const list of [folderList(folderB),{truncated:false,workspaces:[]},
      {...folderList(folderA),workspaces:[...folderList(folderA).workspaces,...folderList(folderA).workspaces]}]) {
      worker.host.respond('workspace.list',list)
      assert.equal((await worker.request('triad.state.get')).focusedWorkspace?.scopeConflict,true)
    }
    worker.host.respond('workspace.list',folderList(folderA))
    const fresh = await worker.request('triad.state.get')
    const workspaceBinding = fresh.focusedWorkspace!.workspaceBinding
    assert.ok(workspaceBinding && workspaceBinding !== previous.workspaceBinding)
    await assert.rejects(worker.request('triad.config.save',{...previous,scope:'workspace',profile:custom}),/刷新/)
    await assert.rejects(worker.request('triad.workspace.reset',previous),/刷新/)
    await assert.rejects(worker.request('triad.action.run',{...syncApply,workspaceBinding:previous.workspaceBinding}),/刷新/)
    assert.deepEqual(calls,[])
    assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
    const target = {workspaceBinding,workspaceKey:folderA}
    await worker.request('triad.config.save',{...target,scope:'workspace',profile:custom})
    assert.deepEqual(runtimeStore().workspaces,{...folderProfiles,[folderA]:custom})
    await worker.request('triad.workspace.reset',target)
    assert.deepEqual(runtimeStore().workspaces,{[folderB]:folderProfiles[folderB]})
  },folderHost(folderA),undefined,botRunner(calls))
})

test('each busy-lock retry rechecks the ordinary host binding before writing',async () => {
  await fixture(async worker => {
    const before = readFileSync(runtimePaths().config,'utf8')
    const lock = runtimePaths().config + '.lock'
    atomicWrite(lock,'busy')
    const edit = worker.request('triad.workspace.reset',{workspaceKey:folderA})
    const move = setTimeout(() => {
      worker.host.respond('workspace.list',folderList(folderB))
      unlinkSync(lock)
    },5)
    try { await assert.rejects(edit,/冲突.*刷新/) } finally { clearTimeout(move) }
    assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
    assert.deepEqual(worker.host.data().storage.collaborationConfig,runtimeStore())
  },folderHost(folderA))
})

test('a stored ordinary path needs matching host evidence at startup and cannot migrate to a new root',async () => {
  for (const list of [{truncated:false,workspaces:[]},folderList(folderB)]) {
    await fixture(async worker => {
      const stale = await worker.request('triad.state.get')
      assert.equal(stale.focusedWorkspace?.scopeConflict,true)
      await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:folderA}),/冲突.*刷新/)
      assert.equal(loadConfig().workspacePaths.project,folderA)
      assert.deepEqual(runtimeStore().workspaces,folderProfiles)
      worker.host.respond('workspace.list',folderList(folderA))
      const ok = await worker.request('triad.state.get')
      assert.equal(ok.focusedWorkspace?.key,folderA)
      assert.deepEqual(ok.workspaceOverride,folderProfiles[folderA])
      updateConfig(config => {config.workspacePaths.project = folderB})
      worker.host.respond('workspace.list',folderList(folderB))
      const conflict = await worker.request('triad.state.get')
      assert.equal(conflict.focusedWorkspace?.scopeConflict,true)
      await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:folderB}),/冲突.*刷新/)
      assert.deepEqual(runtimeStore().workspaces,folderProfiles)
    },{...folderHost(folderA),results:{'workspace.list':list}},() =>
      updateConfig(config => {config.workspacePaths.project = folderA}))
  }
})

test('first discovery of an ordinary path requires a new selection before saving',async () => {
  await fixture(async worker => {
    const initial = await worker.request('triad.state.get')
    assert.equal(initial.focusedWorkspace?.key,'project')
    worker.host.respond('workspace.list',folderList(folderA))
    await assert.rejects(worker.request('triad.config.save',{scope:'workspace',workspaceKey:'project',profile:custom}),/刷新/)
    const fresh = (await worker.request('triad.state.get')).focusedWorkspace!
    assert.equal(fresh.key,folderA)
    assert.ok(fresh.workspaceBinding !== initial.focusedWorkspace?.workspaceBinding)
    await worker.request('triad.config.save',{scope:'workspace',workspaceKey:folderA,workspaceBinding:fresh.workspaceBinding,profile:custom})
    assert.deepEqual(runtimeStore().workspaces,{[folderA]:custom})
    assert.equal(loadConfig().workspacePaths.project,folderA)
  })
})

for (const [bot,home,other] of [['lead',leadPath,scholarPath],['scholar',scholarPath,leadPath]] as const) {
  const id = 'folder::' + home
  const results = {'workspace.readContext':context(id),'workspace.list':{truncated:false,workspaces:[{...leadRow,id,path:other}]}}
  const profiles = {[leadPath]:presetProfile('duo'),[scholarPath]:presetProfile('team',false)}
  const storage = {collaborationConfig:{version:1,global:presetProfile('team'),workspaces:profiles}}
  test('a conflicting ' + bot + ' suffix cannot save, reset, sync or overwrite either local profile',async () => {
    const calls: ActionRequest[] = []
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      const before = readFileSync(runtimePaths().config,'utf8')
      for (const workspaceKey of [state.focusedWorkspace?.key ?? '',home,other,id,bot]) {
        await assert.rejects(worker.request('triad.config.save',{scope:'workspace',workspaceKey,profile:custom}),/冲突.*刷新/)
        await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey}),/冲突.*刷新/)
        await assert.rejects(worker.request('triad.leader.retry',{workspaceKey,bot,leaderScope:'stale',base:custom}),/冲突.*刷新/)
      }
      await assert.rejects(worker.command('triad.mode.cycle'),/冲突.*刷新/)
      await assert.rejects(worker.request('triad.action.run',{action:'sync-orca',bot}),/冲突.*刷新/)
      assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
      assert.deepEqual(runtimeStore().workspaces,profiles)
      assert.deepEqual(worker.host.data().storage.collaborationConfig,runtimeStore())
      const saved = await worker.request('triad.config.save',{scope:'global',profile:custom})
      assert.deepEqual(saved.global,custom)
      assert.deepEqual(runtimeStore().workspaces,profiles)
      assert.deepEqual(calls,[])
    },{storage,results},undefined,botRunner(calls,undefined,bot))
  })
  test('a conflicting ' + bot + ' suffix cannot display either profile, task or process',async () => {
    const reads:string[] = []
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      assert.equal(state.focusedWorkspace?.bot,null)
      assert.equal(state.focusedWorkspace?.leaderBot,undefined)
      assert.equal(state.focusedWorkspace?.key,null)
      assert.equal(state.workspaceOverride,null)
      assert.equal(state.workspaceMatrix.some(r => r.isFocused),false)
      assert.match(state.warnings.join(' '),/冲突.*刷新/)
      assert.equal(state.runtime.activeTasks,0)
      assert.equal(state.totalAgents,0)
      assert.deepEqual(reads,[])
    },{storage,results:{...results,'agents.list':{agents:[{terminalId:'ctx',agent:'codex',state:'working',title:'test',stateStartedAt:1}]}}},
    () => {
      const dev = {role:'dev',status:'active',dispatchId:'ctx',orcaTaskId:'task',workspace:'other'}
      atomicWrite(runtimePaths().state,JSON.stringify({tasks:{
        a:{...dev,collaborationBot:'lead'},b:{...dev,dispatchId:'ctx2',collaborationBot:'scholar'}
      }}))
    },simulate,simulate,api => api,async dispatch => {reads.push(dispatch);return {}})
  })
}

for (const [name,id,rows] of [
  ['host path conflicts with the ID suffix','folder::'+leadPath,[{...leadRow,id:'folder::'+leadPath,path:scholarPath}]],
  ['two different lead homes','opaque',[leadRow,otherLead]],
  ['two different lead homes in reverse order','opaque',[otherLead,leadRow]]
] as const) test('neither save nor retry may target a Bot when '+name,async () => {
  const calls: ActionRequest[] = []
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    const {key,leaderBot} = state.focusedWorkspace!
    await assert.rejects(worker.request('triad.config.save',{scope:'workspace',workspaceKey:key!,profile:custom}),/冲突.*刷新/)
    const retry = worker.request('triad.leader.retry',{
      workspaceKey:key!,bot:'lead',leaderScope:'invalid',base:state.effective.profile
    })
    await retry.catch(() => undefined)
    assert.deepEqual(calls,[])
    assert.equal(leaderBot,undefined)
    await assert.rejects(retry,/刷新/)
    assert.deepEqual(runtimeStore().workspaces,{})
  },{results:{'workspace.readContext':context(id),'workspace.list':{truncated:false,workspaces:[...rows]}}},
    undefined,botRunner(calls))
})

test('a local-only save and reset cannot acquire Bot intent when a truncated list becomes complete',async () => {
  const calls: ActionRequest[] = []
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.focusedWorkspace?.leaderBot,undefined)
    const workspaceKey = state.focusedWorkspace!.key!
    worker.host.respond('workspace.list',leadList)
    await worker.emit('workspace.changed',{context:context('opaque')})
    const current = await worker.request('triad.state.get')
    assert.equal(current.focusedWorkspace?.leaderBot,'lead')
    assert.equal(current.focusedWorkspace?.key,workspaceKey)
    await worker.request('triad.config.save',{scope:'workspace',workspaceKey,profile:custom})
    await worker.request('triad.workspace.reset',{workspaceKey})
    assert.deepEqual(calls,[])
  },{storage:leadHost().storage,results:{'workspace.readContext':context('opaque'),'workspace.list':{...leadList,truncated:true}}},
    undefined,botRunner(calls))
})

test('refresh after a partial host response binds a fresh selection to scholar only, independent of list order',async () => {
  const calls: ActionRequest[] = []
  const scholar = {...leadRow,id:'scholar-id',path:scholarPath}
  const list = {...leadList,workspaces:[leadRow,scholar]}
  await fixture(async worker => {
    const guard = leaderGuard(await worker.request('triad.state.get'))
    assert.equal(guard.bot,'scholar')
    const retry = () => worker.request('triad.leader.retry',{workspaceKey:scholarPath,...guard})
    worker.host.respond('workspace.list',{...list,truncated:true})
    await assert.rejects(retry(),/刷新/)
    assert.equal((await worker.request('triad.state.get')).focusedWorkspace?.leaderBot,undefined)
    worker.host.respond('workspace.list',{...list,workspaces:[scholar,leadRow]})
    const fresh = leaderGuard(await worker.request('triad.state.get'))
    await assert.rejects(retry(),/刷新/)
    assert.deepEqual(calls,[])
    const next = await worker.request('triad.config.save',{scope:'workspace',workspaceKey:scholarPath,
      leaderGuard:fresh,profile:custom})
    assert.equal(next.leaderSync?.bot,'scholar')
    assert.equal(next.leaderSync?.retry,false)
    assert.equal(calls.length,2)
    assert.deepEqual(runtimeStore().workspaces[leadPath],presetProfile('duo'))
  },{storage:leadHost().storage,results:{'workspace.readContext':context(scholar.id),'workspace.list':list}},
    undefined,botRunner(calls,undefined,'scholar'))
})

test('a missing host row cannot be replaced by the same Bot path in an ID suffix during retry',async () => {
  const calls: ActionRequest[] = []
  const id = 'folder::'+leadPath
  await fixture(async worker => {
    const guard = leaderGuard(await worker.request('triad.state.get'))
    worker.host.respond('workspace.list',{workspaces:[],truncated:false})
    await assert.rejects(worker.request('triad.leader.retry',{workspaceKey:leadPath,...guard}),/刷新/)
    assert.deepEqual(calls,[])
  },{storage:leadHost().storage,results:{'workspace.readContext':context(id),
    'workspace.list':{...leadList,workspaces:[{...leadRow,id}]}}},undefined,botRunner(calls))
})

test('an unlisted ID suffix cannot replace a conflicting recorded host path',async () => {
  const id = 'folder::'+leadPath
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.focusedWorkspace?.leaderBot,undefined)
    assert.equal(state.focusedWorkspace?.bot,null)
    await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:leadPath}),/冲突.*刷新/)
    assert.equal(loadConfig().workspacePaths[id],scholarPath)
  },{results:{'workspace.readContext':context(id)}},() => {
    updateConfig(config => {config.workspacePaths[id] = scholarPath})
  })
})

test('unguarded edits and refresh recheck the live host without a focus event and retire stale authorizations',async () => {
  for (const change of ['context','path','display']) {
    const calls: ActionRequest[] = []
    await fixture(async worker => {
      const current = await worker.request('triad.state.get')
      const guard = leaderGuard(current)
      const before = readFileSync(runtimePaths().config,'utf8')
      if (change === 'context') worker.host.respond('workspace.readContext',context('scholar'))
      if (change === 'path') worker.host.respond('workspace.list',{...leadList,workspaces:[{...leadRow,path:scholarPath}]})
      if (change === 'display') worker.host.respond('workspace.readContext',{...context('opaque'),displayName:'scholar'})
      await assert.rejects(worker.request('triad.config.save',{scope:'workspace',workspaceKey:leadPath,profile:custom}),/冲突.*刷新/)
      assert.equal((worker.posts.at(-1)?.payload as PanelStateSnapshot).focusedWorkspace?.scopeConflict,true)
      const conflict = await worker.request('triad.state.get')
      assert.equal(conflict.focusedWorkspace?.scopeConflict,true)
      assert.equal(conflict.workspaceOverride,null)
      await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:leadPath}),/冲突.*刷新/)
      assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
      worker.host.respond('workspace.readContext',context('opaque'))
      worker.host.respond('workspace.list',leadList)
      const next = leaderGuard(await worker.request('triad.state.get'))
      assert.ok(next.leaderScope !== guard.leaderScope)
      await assert.rejects(worker.request('triad.leader.retry',{workspaceKey:leadPath,...guard}),/刷新/)
      assert.deepEqual(calls,[])
    },{storage:leadHost().storage,results:{'workspace.readContext':context('opaque'),'workspace.list':leadList}},
    undefined,botRunner(calls))
  }
})

test('a saved opaque mapping cannot be silently replaced by the opposite host Bot during startup',async () => {
  const profiles = {[leadPath]:presetProfile('duo'),[scholarPath]:custom}
  const results = {'workspace.readContext':context('opaque'),'workspace.list':{...leadList,workspaces:[{...leadRow,path:scholarPath}]}}
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.focusedWorkspace?.scopeConflict,true)
    assert.equal(loadConfig().workspacePaths.opaque,leadPath)
    assert.deepEqual(runtimeStore().workspaces,profiles)
    await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:leadPath}),/冲突.*刷新/)
    assert.deepEqual(runtimeStore().workspaces,profiles)
  },{results},() => updateConfig(config => {
    config.workspacePaths.opaque = leadPath
    config.workspaceModes = {[leadPath]:'duo',[scholarPath]:'team'}
    config.botOverrides = {lead:'duo',scholar:'team'}
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:profiles}
  }))
})

test('an ambiguous stored selector stays separate from both Bot profiles during a global save',async () => {
  const id = 'folder::'+leadPath
  const workspaces = {[leadPath]:presetProfile('duo'),[scholarPath]:presetProfile('team',false),[id]:custom}
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.focusedWorkspace?.scopeConflict,true)
    assert.deepEqual(runtimeStore().workspaces,workspaces)
    await worker.request('triad.config.save',{scope:'global',profile:presetProfile('duo')})
    assert.deepEqual(runtimeStore().workspaces,workspaces)
    assert.deepEqual(loadConfig().botOverrides,{lead:'duo',scholar:'off'})
  },{storage:{collaborationConfig:{version:1,global:presetProfile('team'),workspaces}},
    results:{'workspace.readContext':context(id),'workspace.list':{...leadList,workspaces:[{...leadRow,id,path:scholarPath}]}}})
})

test('a display name alone cannot select a local Bot profile or attribute tasks when the workspace ID is absent',() =>
  fixture(async worker => {
    const snapshot = await worker.request('triad.state.get')
    assert.equal(snapshot.focusedWorkspace?.bot,null)
    assert.equal(snapshot.workspaceOverride,null)
    assert.equal(snapshot.runtime.activeTasks,0)
    await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:'lead'}),/冲突.*刷新/)
    assert.deepEqual(runtimeStore().workspaces.lead,presetProfile('duo'))
  },{storage:leadHost().storage,results:{'workspace.readContext':{displayName:'lead',branch:'main',terminals:[]}}},
  () => atomicWrite(runtimePaths().state,JSON.stringify({tasks:{d:{role:'dev',status:'active',collaborationBot:'lead'}}}))))

test('refresh revokes Bot scope when the host list becomes partial even without a workspace event',async () => {
  const calls: ActionRequest[] = []
  await fixture(async worker => {
    const guard = leaderGuard(await worker.request('triad.state.get'))
    worker.host.respond('workspace.list',{...leadList,truncated:true})
    assert.equal((await worker.request('triad.state.get')).focusedWorkspace?.leaderBot,undefined)
    worker.host.respond('workspace.list',leadList)
    assert.equal((await worker.request('triad.state.get')).focusedWorkspace?.leaderBot,'lead')
    await assert.rejects(worker.request('triad.leader.retry',{workspaceKey:leadPath,...guard}),/刷新/)
    await assert.rejects(worker.request('triad.config.save',{
      scope:'workspace',workspaceKey:leadPath,profile:custom,leaderGuard:guard
    }),/刷新/)
    assert.deepEqual(calls,[])
  },{storage:leadHost().storage,results:{'workspace.readContext':context('opaque'),'workspace.list':leadList}},
    undefined,botRunner(calls))
})

test('save and retry re-read the host even without a focus event and reject stale scopes after recovery',async () => {
  for (const change of ['duplicate','partial','context','conflict','alias']) {
    const calls: ActionRequest[] = []
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      const guard = leaderGuard(state)
      if (change === 'context') worker.host.respond('workspace.readContext',context('another'))
      if (change === 'partial') worker.host.respond('workspace.list',{...leadList,truncated:true})
      if (change === 'duplicate') worker.host.respond('workspace.list',{...leadList,workspaces:[otherLead,leadRow]})
      if (change === 'conflict') worker.host.respond('workspace.list',{...leadList,workspaces:[{...leadRow,path:scholarPath}]})
      if (change === 'alias') {
        worker.host.respond('workspace.readContext',context('another'))
        worker.host.respond('workspace.list',{...leadList,workspaces:[{...leadRow,id:'another'}]})
        await worker.emit('workspace.changed',{context:context('another')})
      }
      const save = () => worker.request('triad.config.save',{scope:'workspace',workspaceKey:leadPath,leaderGuard:guard,profile:custom})
      const retry = () => worker.request('triad.leader.retry',{workspaceKey:leadPath,...guard})
      await assert.rejects(save(),/刷新/)
      await assert.rejects(retry(),/刷新/)
      assert.deepEqual(runtimeStore().workspaces[leadPath],guard.base)
      worker.host.respond('workspace.readContext',context('opaque'))
      worker.host.respond('workspace.list',leadList)
      await worker.emit('workspace.changed',{context:context('opaque')})
      await assert.rejects(save(),/刷新/)
      await assert.rejects(retry(),/刷新/)
      assert.deepEqual(calls,[])
      const next = await worker.request('triad.state.get')
      const applied = await worker.request('triad.leader.retry',{workspaceKey:leadPath,...leaderGuard(next)})
      assert.equal(applied.leaderSync?.retry,false)
    },{storage:leadHost().storage,results:{'workspace.readContext':context('opaque'),'workspace.list':leadList}},
      undefined,botRunner(calls))
  }
})

test('duplicate homes appearing during preview prevent the final Bot write on both save and retry',async () => {
  for (const retry of [false,true]) {
    const calls: ActionRequest[] = []
    let invalidate!: () => void
    const preview = botRunner(calls)
    await fixture(async worker => {
      invalidate = () => worker.host.respond('workspace.list',{...leadList,workspaces:[otherLead,leadRow]})
      const guard = leaderGuard(await worker.request('triad.state.get'))
      const result = retry ? await worker.request('triad.leader.retry',{workspaceKey:leadPath,...guard}) :
        await worker.request('triad.config.save',{scope:'workspace',workspaceKey:leadPath,profile:custom,leaderGuard:guard})
      assert.deepEqual(calls,[{action:'sync-orca',bot:'lead',apply:false}])
      assert.equal(result.focusedWorkspace?.leaderBot,undefined)
      assert.match(result.warnings.join(' '),/默认值未确认.*刷新/)
    },{storage:leadHost().storage,results:{'workspace.readContext':context('opaque'),'workspace.list':leadList}},
      undefined,async request => { const result = await preview(request); invalidate(); return result })
  }
})

test('bundled leader save, reset and retry reject a remapped workspace during the final bot list in either order',async () => {
  const commands = '../bundled/cli/src/commands.mjs'
  const {execute} = await import(commands)
  const id = 'folder::' + leadPath
  const rows = [{...leadRow,id},{...leadRow,id:'alias'},{...leadRow,id:'other',path:scholarPath}]
  const profile = {...custom,roleModels:{leader:{model:'fast',effort:'low'}}}
  for (const action of ['save','reset','retry']) for (const reversed of [false,true]) {
    for (const target of [scholarPath,otherLead.path,leadPath,otherNotes,leadNotes]) {
      const tag = [action,reversed,target].join(' ')
      let lists = 0
      const writes:string[][] = []
      const host = (args:string[]) => {
        if (args[1] === 'installed') return {agents:['codex','antigravity']}
        if (args[1] === 'models') return {agent:args[3],models:[{id:'fast',isDefault:true,efforts:['low']}]}
        if (args[1] === 'list') {
          // First list is the worker preview. The second is the last host
          // read in the guarded CLI, after every worker-side scope check.
          if (++lists === 2) updateConfig(config => {
            config.workspacePaths[id] = target
            config.workspacePaths = Object.fromEntries(Object.entries(config.workspacePaths).reverse())
          })
          const bots = [{name:'lead',agent:'codex'},{name:'scholar',agent:'antigravity'}]
          return {bots:reversed ? bots.reverse() : bots}
        }
        writes.push(args)
        return {bot:{name:'lead',agent:'codex'}}
      }
      await fixture(async worker => {
        const state = await worker.request('triad.state.get')
        const guard = leaderGuard(state)
        const result = action === 'retry' ? await worker.request('triad.leader.retry',{workspaceKey:leadPath,...guard}) :
          action === 'reset' ? await worker.request('triad.workspace.reset',{workspaceKey:leadPath,
            leaderGuard:{...guard,inherited:state.global}}) :
            await worker.request('triad.config.save',{scope:'workspace',workspaceKey:leadPath,leaderGuard:guard,profile})
        const stable = target === leadPath || target === leadNotes
        assert.equal(writes.length,stable ? 1 : 0,tag)
        assert.equal(lists,stable ? 3 : 2,tag)
        if (stable) {
          assert.deepEqual(writes[0],['bot','set','--bot','lead','--agent','codex',
            '--model',action === 'reset' ? 'default' : 'fast','--effort',action === 'reset' ? 'default' : 'low'])
          assert.equal(result.leaderSync?.retry,false)
        } else {
          assert.match(result.warnings.join(' '),/默认值未确认.*刷新/)
          assert.equal(result.focusedWorkspace?.leaderBot,undefined)
          assert.equal(loadConfig().workspacePaths[id],target)
        }
      },{storage:{collaborationConfig:{version:1,global:custom,workspaces:{lead:action === 'save' ? custom : profile}}},
        results:{'workspace.readContext':context(id),'workspace.list':{truncated:false,workspaces:reversed ? [...rows].reverse() : rows}}},
      undefined,async request => execute(actionArgs(request),undefined,{},host))
    }
  }
})

test('an unindexed descendant appearing at the last bundled Bot list blocks save, reset and retry',async () => {
  const commands = '../bundled/cli/src/commands.mjs'
  const {execute} = await import(commands)
  for (const action of ['save','reset','retry']) {
    const writes:string[][] = []
    let lists = 0
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      const guard = leaderGuard(state)
      const retry = () => worker.request('triad.leader.retry',{workspaceKey:leadPath,...guard})
      const result = action === 'retry' ? await retry() :
        action === 'reset' ? await worker.request('triad.workspace.reset',{workspaceKey:leadPath,
          leaderGuard:{...guard,inherited:state.global}}) :
          await worker.request('triad.config.save',{scope:'workspace',workspaceKey:leadPath,leaderGuard:guard,profile:custom})
      assert.equal(lists,2)
      assertNoBotActivity(result)
      assert.match(result.warnings.join(' '),/默认值未确认.*刷新/)
      const before = readFileSync(runtimePaths().config,'utf8')
      await assert.rejects(retry(),/冲突/)
      assertNoBotActivity(await worker.request('triad.state.get'))
      assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
      assert.deepEqual(writes,[])
    },{storage:leadHost(action === 'save' ? presetProfile('duo') : custom).storage,results:onlyLeadA},
    undefined,async request => execute(actionArgs(request),undefined,{},(args:string[]) => {
      if (args[1] === 'installed') return {agents:['codex','antigravity']}
      if (args[1] === 'models') return {agent:args[3],models:[{id:'fast',isDefault:true}]}
      if (args[1] === 'list') {
        if (++lists === 2) updateConfig(config => {config.workspaceModes[otherNotes] = 'duo'})
        return {bots:[{name:'lead',agent:'codex'}]}
      }
      writes.push(args)
      throw new Error('Unexpected Bot write')
    }))
  }
})

test('a retry binds the opaque host ID and home before the bundled CLI first opens the config',async () => {
  const commands = '../bundled/cli/src/commands.mjs'
  const {execute} = await import(commands)
  for (const moveHome of [false,true]) {
    const calls:string[][] = []
    await fixture(async worker => {
      const guard = leaderGuard(await worker.request('triad.state.get'))
      const state = await worker.request('triad.leader.retry',{workspaceKey:leadPath,...guard})
      assert.match(state.warnings.join(' '),/默认值未确认.*刷新/)
      assert.deepEqual(calls,[['bot','list'],['agent','installed']])
    },{storage:leadHost().storage,results:{'workspace.readContext':context('opaque'),'workspace.list':leadList}},
    undefined,async request => {
      if (request.action === 'sync-orca' && request.apply) {
        updateConfig(config => {
          if (moveHome) {
            config.workspacePaths = {lead:otherLead.path,opaque:otherLead.path}
            config.workspaceModes = {[otherLead.path]:'duo'}
            config.collaboration!.workspaces = {[otherLead.path]:presetProfile('duo')}
          } else config.workspacePaths.opaque = scholarPath
        })
      }
      return execute(actionArgs(request),undefined,{},(args:string[]) => {
        calls.push(args)
        return args[0] === 'bot' ? {bots:[{name:'lead',agent:'codex'}]} : {agents:['antigravity']}
      })
    })
  }
})

test('only a changed leader in a unique focused Bot home auto-applies, including resets and same-agent options', async () => {
  const calls: ActionRequest[] = []
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.focusedWorkspace?.leaderBot,'lead')
    const save = async (profile:typeof custom) => worker.request('triad.config.save',{
      scope:'workspace',workspaceKey:leadPath,profile,leaderGuard:leaderGuard(await worker.request('triad.state.get'))
    })
    await save({...state.effective.profile,internalSubagents:'allow'})
    await worker.request('triad.config.save',{scope:'global',profile:presetProfile('team')})
    await worker.request('triad.state.get')
    assert.equal(calls.length,0)
    const leader = {...custom,roleModels:{leader:{model:'fast',effort:'low'}}}
    const applied = await save(leader)
    assert.equal(applied.leaderSync?.retry,false)
    assert.match(applied.leaderSync!.message,/仅代理已回读/)
    await save({...leader,delegation:'auto'})
    assert.equal(calls.length,2)
    await save({...custom,roleModels:{leader:{effort:'high'}}})
    await save(custom)
    const current = await worker.request('triad.state.get')
    const reset = await worker.request('triad.workspace.reset',{
      workspaceKey:leadPath,leaderGuard:{...leaderGuard(current),inherited:current.global}
    })
    assert.equal(reset.workspaceOverride,null)
    assert.equal(reset.leaderSync?.retry,false)
    assert.deepEqual(calls.flatMap(r => r.action === 'sync-orca' && r.apply ? r.expectedChanges : []),[
      {bot:'lead',current:'antigravity',desired:'codex',model:'fast',effort:'low'},
      {bot:'lead',current:'codex',desired:'codex',effort:'high'},
      {bot:'lead',current:'codex',desired:'codex'},
      {bot:'lead',current:'codex',desired:'antigravity'}
    ])
    assert.equal(calls.length,8)
    await save({...custom,enabled:false})
    await worker.request('triad.mode.set',{scope:'workspace',mode:'duo'})
    assert.equal(calls.length,8)
  },{results:{'workspace.readContext':context('opaque'),'workspace.list':leadList}},undefined,botRunner(calls))
})

test('leader validation and stale draft guards fail before persistence, failed writes are explicitly retryable', async () => {
  const calls: ActionRequest[] = []
  let denied = true
  await fixture(async worker => {
    const guard = leaderGuard(await worker.request('triad.state.get'))
    const {base} = guard
    const save = (profile:typeof custom) => worker.request('triad.config.save',{scope:'workspace',workspaceKey:'lead',profile,
      leaderGuard:guard})
    for (const selection of [{model:'missing'},{model:'fast',effort:'high'}]) {
      await assert.rejects(save({...custom,roleModels:{leader:selection}}),/领袖模型/)
      assert.deepEqual(runtimeStore().workspaces.lead,base)
    }
    assert.deepEqual(calls,[])
    const partial = await save(custom)
    assert.deepEqual(runtimeStore().workspaces.lead,custom)
    assert.match(partial.leaderSync!.message,/Triad 已保存.*permission denied/)
    assert.equal(partial.leaderSync?.retry,true)
    await worker.request('triad.state.get')
    await assert.rejects(save(base),/刷新/)
    await assert.rejects(worker.request('triad.leader.retry',{workspaceKey:'lead',...leaderGuard(partial),bot:'scholar'}),/刷新/)
    assert.equal(calls.length,2)
    denied = false
    const result = await worker.request('triad.leader.retry',{workspaceKey:'lead',...leaderGuard(partial)})
    assert.equal(result.leaderSync?.retry,false)
    assert.equal(calls.length,4)
  },leadHost(),undefined,botRunner(calls,() => {if (denied) throw new Error('permission denied')}))
})

test('a storage failure after the runtime write leaves an honest retry and never blindly replays a Bot write', async () => {
  let denied = false
  const calls: ActionRequest[] = []
  await fixture(async worker => {
    denied = true
    const partial = await worker.request('triad.config.save',{scope:'workspace',workspaceKey:'lead',profile:custom,
      leaderGuard:leaderGuard(await worker.request('triad.state.get'))})
    assert.equal(partial.leaderSync?.retry,true)
    assert.match(partial.leaderSync!.message,/存储保存失败.*未提交/)
    assert.deepEqual(runtimeStore().workspaces.lead,custom)
    assert.equal(calls.length,0)
    denied = false
    const result = await worker.request('triad.leader.retry',{workspaceKey:'lead',...leaderGuard(partial)})
    assert.equal(result.leaderSync?.retry,false)
    assert.deepEqual(result.warnings,[])
    assert.equal(calls.length,2)
  },leadHost(),undefined,botRunner(calls),simulate,api => ({...api,storage:{...api.storage,
    set:async (key,value) => {if (denied) throw new Error('storage denied'); return api.storage.set(key,value)}}}))
})

for (const key of ['collaborationConfig','workspaceModes']) {
  test('reset denied by '+key+' keeps the override across restart until an explicit reset succeeds',async () => {
    const calls:ActionRequest[] = []
    const runner = botRunner(calls)
    const results = {'workspace.readContext':context('opaque'),'workspace.list':leadList}
    const peer = presetProfile('duo')
    let storage:MockHostOptions['storage'] = {
      collaborationConfig:{version:1,global:presetProfile('team'),workspaces:{lead:custom,scholar:peer}}
    }
    let disk = '', denied = false
    const reset = (state:PanelStateSnapshot) => ({
      workspaceKey:leadPath,leaderGuard:{...leaderGuard(state),inherited:state.global}
    })
    await fixture(async worker => {
      const first = await worker.request('triad.state.get')
      denied = true
      disk = readFileSync(runtimePaths().config,'utf8')
      await assert.rejects(worker.request('triad.workspace.reset',reset(first)),/存储保存失败.*未重置.*未提交/)
      assert.equal(readFileSync(runtimePaths().config,'utf8'),disk)
      assert.deepEqual(worker.host.data().storage.collaborationConfig,runtimeStore())
      assert.deepEqual((await worker.request('triad.state.get')).workspaceOverride,custom)
      assert.deepEqual(calls,[])
      storage = JSON.parse(JSON.stringify(worker.host.data().storage))
    },{storage,results},undefined,runner,simulate,api => ({...api,storage:{...api.storage,set:async (name,value) => {
      if (denied && name === key) throw new Error('permission denied')
      return api.storage.set(name,value)
    }}}))
    const restore = () => atomicWrite(runtimePaths().config,disk)
    await fixture(async worker => {
      const reloaded = await worker.request('triad.state.get')
      assert.deepEqual(reloaded.workspaceOverride,custom)
      assert.deepEqual(calls,[])
      const committed = await worker.request('triad.workspace.reset',reset(reloaded))
      assert.equal(committed.workspaceOverride,null)
      assert.equal(committed.leaderSync?.retry,false)
      assert.deepEqual(runtimeStore().workspaces,{scholar:peer})
      assert.deepEqual(loadConfig().workspaceModes,{scholar:'duo'})
      await assert.rejects(worker.request('triad.workspace.reset',reset(reloaded)),/刷新/)
      disk = readFileSync(runtimePaths().config,'utf8')
      storage = JSON.parse(JSON.stringify(worker.host.data().storage))
      assert.deepEqual(storage!.collaborationConfig,runtimeStore())
      assert.deepEqual(storage!.workspaceModes,loadConfig().workspaceModes)
    },{storage,results},restore,runner)
    await fixture(async worker => {
      const reloaded = await worker.request('triad.state.get')
      assert.equal(reloaded.workspaceOverride,null)
      assert.deepEqual(runtimeStore().workspaces,{scholar:peer})
      assert.deepEqual(calls.map(c => c.action === 'sync-orca' && [c.bot,c.apply]),[['lead',false],['lead',true]])
    },{storage,results},restore,runner)
  })
}

test('an edit during reset storage preparation wins on disk and after reload, without a Bot write',async () => {
  const calls:ActionRequest[] = []
  const newer = {...custom,roleModels:{leader:{model:'fast',effort:'low'}}}
  let intervene = false, disk = '', storage:MockHostOptions['storage']
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    intervene = true
    await assert.rejects(worker.request('triad.workspace.reset',{workspaceKey:'lead',
      leaderGuard:{...leaderGuard(state),inherited:state.global}}),/刷新/)
    assert.deepEqual(runtimeStore().workspaces.lead,newer)
    storage = JSON.parse(JSON.stringify(worker.host.data().storage))
    disk = readFileSync(runtimePaths().config,'utf8')
  },leadHost(custom),undefined,botRunner(calls),simulate,api => ({...api,storage:{...api.storage,set:async (key,value) => {
    if (intervene && key === 'workspaceModes') updateConfig(config => {config.collaboration!.workspaces.lead = newer})
    return api.storage.set(key,value)
  }}}))
  await fixture(async worker => {
    assert.deepEqual((await worker.request('triad.state.get')).workspaceOverride,newer)
    assert.deepEqual(calls,[])
  },{...leadHost(),storage},() => atomicWrite(runtimePaths().config,disk),botRunner(calls))
})

test('a concurrent edit during a catalog probe aborts a Bot save before changing either store', async () => {
  const calls: ActionRequest[] = []
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    await assert.rejects(worker.request('triad.config.save',{scope:'workspace',workspaceKey:'lead',profile:custom,
      leaderGuard:leaderGuard(state)}),/刷新/)
    assert.equal(runtimeStore().workspaces.lead.internalSubagents,'allow')
    assert.equal(runtimeStore().workspaces.lead.roles.leader,'antigravity')
    assert.equal(calls.length,0)
  },leadHost(),undefined,botRunner(calls),async request => {
    if (request.action === 'probe-models' && request.agent) {
      updateConfig(config => {config.collaboration!.workspaces.lead.internalSubagents = 'allow'})
    }
    return simulate(request)
  })
})

test('an external change after a local save suppresses the stale Bot write and keeps a visible warning', async () => {
  const calls: ActionRequest[] = []
  const preview = botRunner(calls)
  await fixture(async worker => {
    const result = await worker.request('triad.config.save',{scope:'workspace',workspaceKey:'lead',profile:custom,
      leaderGuard:leaderGuard(await worker.request('triad.state.get'))})
    assert.deepEqual(calls,[{action:'sync-orca',bot:'lead',apply:false}])
    assert.equal(result.leaderSync,undefined)
    assert.match(result.warnings.join(' '),/默认值未确认.*刷新/)
  },leadHost(),undefined,async request => {
    const result = await preview(request)
    updateConfig(config => {config.collaboration!.workspaces.lead = presetProfile('team')})
    return result
  })
})

test('display names, remote hosts and conflicting workspace evidence cannot authorize a leader write', async () => {
  const calls: ActionRequest[] = []
  for (const [id,name,list] of [
    ['project','lead',{workspaces:[],truncated:false}],
    ['opaque','scholar',leadList],
    ['lead','lead',{...leadList,workspaces:[{...leadList.workspaces[0],id:'lead',hostId:'ssh:other'}]}],
    ['opaque','lead',{...leadList,truncated:true}],
    ['opaque','lead',{...leadList,workspaces:[...leadList.workspaces,{...leadList.workspaces[0],path:leadPath+'-other'}]}]
  ] as const) await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.focusedWorkspace?.leaderBot,undefined)
    const save = worker.request('triad.config.save',{scope:'workspace',workspaceKey:state.focusedWorkspace!.key!,profile:custom})
    if (id === 'project' || list.truncated) await save
    else await assert.rejects(save,/冲突.*刷新/)
    assert.deepEqual(calls,[])
  },{results:{'workspace.readContext':{...context(id),displayName:name},'workspace.list':{...list,workspaces:[...list.workspaces]}}},
    undefined,botRunner(calls))
})

for (const edit of [['--global'], ['--workspace','other'], ['--bot','scholar']]) {
  test('offline ' + edit.join(' ') + ' policy edit preserves structured-only restrictions on restart', async () => {
    const commands = '../bundled/cli/src/commands.mjs'
    const { execute } = await import(commands)
    const project = presetProfile('duo', false)
    const lead = { ...presetProfile('team'), internalSubagents:'ask' as const }
    const global = { ...presetProfile('team'), internalSubagents:'allow' as const }
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      assert.deepEqual(state.warnings, [])
      assert.deepEqual(state.workspaceOverride, project)
      assert.deepEqual(runtimeStore().workspaces[leadPath], lead)
      assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
      for (const [workspaceId, expected] of [['project','deny'], ['lead','ask']]) {
        const started = await worker.hooks.fire('agent.launch.before', { ...launch, workspaceId })
        assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_INTERNAL_SUBAGENTS, expected)
      }
    }, { results:{'workspace.list':leadList} }, () => {
      atomicWrite(runtimePaths().config, JSON.stringify({
        workspacePaths:{opaque:leadPath},
        collaboration:{version:1, global:edit[0] === '--global' ? presetProfile('team') : global, workspaces:{project, opaque:lead}}
      }))
      execute(['mode','set',...edit,'--internal-subagents','allow'])
    })
  })
}

test('an offline bot policy edit supersedes stale storage under a different bot alias on restart', () =>
  fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.deepEqual(state.workspaceOverride, presetProfile('duo'))
    assert.deepEqual(runtimeStore().workspaces, { [leadPath]: presetProfile('duo') })
    assert.deepEqual(loadConfig().workspaceModes, { [leadPath]:'duo' })
    assert.deepEqual(worker.host.data().storage.collaborationConfig, runtimeStore())
  }, {
    storage:{collaborationConfig:{version:1,global:presetProfile('team'),workspaces:{
      [leadPath]:{...presetProfile('duo'),internalSubagents:'allow'}
    }}},
    results:{'workspace.readContext':context('lead')}
  }, () => {
    updateConfig(config => {
      config.botOverrides.lead = 'duo'
      config.collaboration = {version:1,global:presetProfile('team'),workspaces:{lead:presetProfile('duo')}}
    })
  }))

test('reconcile and canonicalProfiles enforce 3-phase bot priority independent of JSON key order', async () => {
  const allowDuo = { ...presetProfile('duo'), internalSubagents: 'allow' as const }
  const askTeam = { ...presetProfile('team'), internalSubagents: 'ask' as const }
  const denyCustom = { ...custom, internalSubagents: 'deny' as const }

  // 1) Stale lead (allow) before bot:lead (deny) with no physical path yet -> bot:lead wins, never downgrades deny -> allow.
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.deepEqual(state.warnings, [])
    assert.deepEqual(runtimeStore().workspaces, { lead: denyCustom })
    assert.equal(loadConfig().botOverrides.lead, 'team')
    const started = await worker.hooks.fire('agent.launch.before', { ...launch, workspaceId: 'lead' })
    assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_INTERNAL_SUBAGENTS, 'deny')
  }, { results: { 'workspace.readContext': context('lead') } }, () => {
    atomicWrite(runtimePaths().config, JSON.stringify({
      workspacePaths: {},
      collaboration: { version: 1, global: presetProfile('team'), workspaces: { lead: allowDuo, 'bot:lead': denyCustom } }
    }))
  })

  // 2) Stale lead (allow) and bot:lead (ask) before opaque mapped ID (deny) -> opaque mapped ID wins.
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.deepEqual(state.warnings, [])
    assert.deepEqual(runtimeStore().workspaces, { [leadPath]: denyCustom })
    assert.equal(loadConfig().botOverrides.lead, 'team')
    const started = await worker.hooks.fire('agent.launch.before', { ...launch, workspaceId: 'opaque' })
    assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_INTERNAL_SUBAGENTS, 'deny')
  }, { results: { 'workspace.readContext': context('opaque'), 'workspace.list': leadList } }, () => {
    atomicWrite(runtimePaths().config, JSON.stringify({
      workspacePaths: { opaque: leadPath },
      collaboration: {
        version: 1,
        global: presetProfile('team'),
        workspaces: { lead: allowDuo, 'bot:lead': askTeam, opaque: denyCustom }
      }
    }))
  })

  // 3) Stale lead (allow), bot:lead (ask), and opaque mapped ID (allow) before canonical physical home (deny) -> physical home wins.
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.deepEqual(state.warnings, [])
    assert.deepEqual(runtimeStore().workspaces, { [leadPath]: denyCustom })
    assert.equal(loadConfig().botOverrides.lead, 'team')
    const started = await worker.hooks.fire('agent.launch.before', { ...launch, workspaceId: 'opaque' })
    assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_INTERNAL_SUBAGENTS, 'deny')
  }, { results: { 'workspace.readContext': context('opaque'), 'workspace.list': leadList } }, () => {
    atomicWrite(runtimePaths().config, JSON.stringify({
      workspacePaths: { opaque: leadPath },
      workspaceModes: {},
      botOverrides: { lead: 'team' },
      collaboration: {
        version: 1,
        global: presetProfile('team'),
        workspaces: { lead: allowDuo, 'bot:lead': askTeam, opaque: allowDuo, [leadPath]: denyCustom }
      }
    }))
  })

  // 4) Reverse order in diskBaseline: canonical physical home (team, deny) before stale lead (duo, allow) with botOverrides.lead=team.
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.deepEqual(state.warnings, [])
    assert.deepEqual(runtimeStore().workspaces, { [leadPath]: denyCustom })
    assert.equal(loadConfig().botOverrides.lead, 'team')
  }, { results: { 'workspace.readContext': context('opaque'), 'workspace.list': leadList } }, () => {
    atomicWrite(runtimePaths().config, JSON.stringify({
      workspacePaths: { opaque: leadPath },
      workspaceModes: { [leadPath]: 'team', lead: 'duo' },
      botOverrides: { lead: 'team' },
      collaboration: {
        version: 1,
        global: presetProfile('team'),
        workspaces: { [leadPath]: denyCustom, lead: allowDuo }
      }
    }))
  })

  // 5) Round 8 regression: short bot aliases in workspacePaths.lead / workspacePaths['bot:lead'] must never hijack canonical physical home or downgrade deny -> allow.
  for (const badPaths of [
    { lead: 'lead' },
    { lead: 'bot:lead' },
    { lead: ' Bot:Lead ' },
    { 'bot:lead': 'lead', lead: 'bot:lead' }
  ]) {
    const tag = JSON.stringify(badPaths)
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      assert.deepEqual(state.warnings, [], tag)
      assert.deepEqual(runtimeStore().workspaces, { [leadPath]: denyCustom }, tag + ' canonical physical home preserved')
      assert.equal(loadConfig().workspacePaths.lead, leadPath, tag + ' workspacePaths.lead repaired to physical home')
      assert.equal(loadConfig().botOverrides.lead, 'team', tag + ' botOverrides.lead')
      const started = await worker.hooks.fire('agent.launch.before', { ...launch, workspaceId: 'lead' })
      assert.equal(started.kind === 'continue' && started.event.env.TRIAD_WF_INTERNAL_SUBAGENTS, 'deny', tag + ' hook env')
    }, { results: { 'workspace.readContext': context('lead') } }, () => {
      atomicWrite(runtimePaths().config, JSON.stringify({
        workspacePaths: badPaths,
        workspaceModes: { lead: 'duo', 'bot:lead': 'duo', [leadPath]: 'team' },
        botOverrides: { lead: 'team' },
        collaboration: {
          version: 1,
          global: presetProfile('team'),
          workspaces: { lead: allowDuo, 'bot:lead': allowDuo, [leadPath]: denyCustom }
        }
      }))
    })
  }
})

test('a structured short bot override wins over a legacy canonical path on restore and focus', () =>
  fixture(async (worker, api) => {
    for (const id of ['opaque', 'lead', leadPath]) {
      worker.host.respond('workspace.readContext',context(id))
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
    worker.host.respond('workspace.readContext',context('opaque'))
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
    worker.host.respond('workspace.readContext',context('lead'))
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
        TRIAD_WF_LEADER: 'antigravity', TRIAD_WF_INTERNAL_SUBAGENTS: 'deny', TRIAD_WF_COLLABORATORS: 'antigravity,dsh' } }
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
        TRIAD_WF_LEADER: 'antigravity', TRIAD_WF_INTERNAL_SUBAGENTS: 'deny', TRIAD_WF_COLLABORATORS: 'antigravity,dsh' } }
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

for (const error of ['Antigravity lost track of its models', "couldn't start"]) {
  test('partial model loss retries only the missing row with the original deadline for ' + error, async () => {
    const calls: ActionRequest[] = []
    const deadlines: (number | undefined)[] = []
    await fixture(async worker => {
      const state = await worker.request('triad.models.probe', {})
      assert.equal(state.agentModels.agents.codex?.models[0].id,'healthy')
      assert.equal(state.agentModels.agents.antigravity?.models[0].id,'recovered')
      assert.deepEqual(calls, [{action:'probe-models',workspace:'project'},
        {action:'probe-models',workspace:'project',agent:'antigravity'}])
      assert.ok(deadlines[0] && deadlines[0] === deadlines[1])
    }, {}, undefined, simulate, async (request,deadline) => {
      calls.push(request)
      deadlines.push(deadline)
      return {agents: {
        codex:{agent:'codex',models:[{id:calls.length === 1 ? 'healthy' : 'ignore'}]},
        antigravity:calls.length === 1 ? {agent:'antigravity',error} :
          {agent:'antigravity',models:[{id:'recovered'}]}
      }}
    })
  })
}

test('failed preview invalidates stale drift, retried preview and single-shot apply stay separate', async () => {
  let previews = 0, writes = 0
  await fixture(async worker => {
    const preview = () => worker.request('triad.action.run',syncPreview)
    await preview()
    await assert.rejects(preview(),/ECONNRESET/)
    assert.equal(previews,3)
    assert.equal((await worker.request('triad.state.get')).syncOrca,null)
    await assert.rejects(worker.request('triad.action.run',syncApply),/EPIPE/)
    assert.equal(writes,1)
  }, {}, undefined, async request => {
    if (request.action === 'sync-orca' && request.apply) {
      writes++
      throw new Error('EPIPE')
    }
    if ([2,3].includes(++previews)) throw new Error('ECONNRESET')
    return syncReport([leadChange])
  })
})

test('manual sync checks the scope again if the host contradicts the selection during preview',async () => {
  const calls: ActionRequest[] = []
  let changeHost!: () => void
  await fixture(async worker => {
    changeHost = () => worker.host.respond('workspace.list',{...leadList,workspaces:[{...leadRow,path:scholarPath}]})
    await assert.rejects(worker.request('triad.action.run',syncApply),/冲突.*刷新/)
    assert.equal(calls.length,1)
    assert.deepEqual(actionArgs(calls[0]),['sync-orca','--json'])
    assert.equal((worker.posts.at(-1)?.payload as PanelStateSnapshot).syncOrca,null)
  },{results:{'workspace.readContext':context('opaque'),'workspace.list':leadList}},undefined,async request => {
    calls.push(request)
    changeHost()
    return syncReport([leadChange])
  })
})

test('manual sync from an ordinary workspace still checks each targeted Bot against live descendant rows',async () => {
  for (const late of [false,true]) {
    const calls:ActionRequest[] = []
    let changeHost!: () => void
    await fixture(async worker => {
      changeHost = () => worker.host.respond('workspace.list',{...leadList,workspaces:[
        leadRow,{...otherLead,path:otherNotes}
      ]})
      if (!late) changeHost()
      await assert.rejects(worker.request('triad.action.run',syncApply),/冲突/)
      await assert.rejects(worker.request('triad.action.run',{...syncPreview,bot:'lead'}),/冲突/)
      assert.equal(calls.length,late ? 1 : 0)
      assert.equal((await worker.request('triad.state.get')).syncOrca,null)
      const saved = await worker.request('triad.config.save',{scope:'workspace',workspaceKey:'project',profile:custom})
      assert.deepEqual(saved.workspaceOverride,custom)
      assert.equal(saved.workspaceMatrix.some(row => row.label === 'lead'),false)
      assert.equal(calls.some(request => request.action === 'sync-orca' && request.apply),false)
    },{results:{'workspace.list':leadList}},undefined,async request => {
      calls.push(request)
      changeHost()
      return syncReport([leadChange])
    })
  }
})

test('sync confirmation refuses a changed leader model or effort without changing agents', async () => {
  const expected = { ...leadChange, model:'first', effort:'high' }
  let current = expected, writes = 0
  await fixture(async worker => {
    await worker.request('triad.action.run',syncPreview)
    for (const change of [{model:'other'},{effort:'low'}]) {
      current = {...expected,...change}
      await assert.rejects(worker.request('triad.action.run',{...syncApply,expectedChanges:[expected]}),/预览已过期/)
    }
    assert.equal(writes,0)
  }, {}, undefined, async request => {
    if (request.action === 'sync-orca' && request.apply) writes++
    return syncReport([current])
  })
})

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
    worker.host.respond('workspace.readContext',context('other'))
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

test('review has one narrow read-only option and helper headers cannot delegate', () => fixture(async worker => {
  await worker.command('triad.mode.team')
  const fire = (text:string) => worker.hooks.fire('agent.prompt.before',prompt(text))
  const narrow = '[triad-wf role=review delegation=helper-readonly READ-ONLY]'
  assert.equal((await fire(narrow)).kind,'continue')
  for (const delegation of ['helper-readonly','forbidden']) {
    const header = '[triad-wf role=review delegation=' + delegation + ' READ-ONLY]'
    for (const key of ['allowWrites','allowEdits','allowWrite','allowEdit']) {
      assert.equal((await fire(header + '\n' + key + ': true')).kind,'deny',key)
      assert.equal((await fire(header.replace(']', ' ' + key + '=true]'))).kind,'deny',key)
    }
  }
  for (const extra of ['access: write','edit: true','writable: [src]','delegation=forbidden','allowDelegation: true']) {
    assert.equal((await fire(narrow + '\n' + extra)).kind,'deny',extra)
  }
  for (const role of ['helper','sub-helper','review']) {
    for (const value of ['auto','required',...(role === 'review' ? [] : ['helper-readonly'])]) {
      assert.equal((await fire('[triad-wf role=' + role + ' delegation=' + value + ' READ-ONLY]')).kind,'deny')
    }
    assert.equal((await fire('[triad-wf role=' + role + ' delegation=forbidden READ-ONLY]')).kind,'continue')
  }
  for (const role of ['sub-helper','sub-research']) {
    assert.equal((await fire('[triad-wf role=' + role + ' parentRole=helper delegation=forbidden READ-ONLY]')).kind,'deny')
  }
  assert.equal((await fire('[triad-wf role=sub-helper]')).kind,'deny')
  assert.equal((await fire('[triad-wf role=review delegation=helper-readonly]')).kind,'deny')
  assert.equal((await fire('[triad-wf role=sub-helper delegation=forbidden]')).kind,'continue')
}))

test('corrupt runtime-config fallback enforces 3-phase bot alias priority in matrix and effective state', async () => {
  const leadHome = botHomeKey('lead')
  const off = presetProfile('team', false)
  const duo = presetProfile('duo')
  const team = presetProfile('team')
  const customBot = {
    ...team, preset: 'custom' as const,
    collaborators: ['antigravity', 'codex'] as ('antigravity' | 'codex')[],
    roles: { leader: 'antigravity' as const, dev: 'codex' as const, review: 'codex' as const, research: 'none' as const, helper: 'none' as const }
  }
  const leadListEntry = { id: 'ws_lead', path: leadHome, hostId: 'local', branch: 'main', name: 'Lead Bot', kind: 'folder' }
  const cases: {
    label: string
    workspaces: Record<string, typeof team>
    list: (typeof leadListEntry)[]
    expectedMode: 'duo' | 'team' | 'off'
    expectedPreset: 'duo' | 'team' | 'custom'
  }[] = [
    {
      label: 'physical bot home beats mapped ID, bot:lead and bare lead',
      workspaces: { lead: off, 'bot:lead': customBot, ws_lead: team, [leadHome]: duo },
      list: [leadListEntry],
      expectedMode: 'duo', expectedPreset: 'duo'
    },
    {
      label: 'mapped non-bot workspace ID beats bot:lead and bare lead',
      workspaces: { lead: off, 'bot:lead': customBot, ws_lead: team },
      list: [leadListEntry],
      expectedMode: 'team', expectedPreset: 'team'
    },
    {
      label: 'bot:lead beats bare lead without physical path',
      workspaces: { lead: off, 'bot:lead': customBot },
      list: [],
      expectedMode: 'team', expectedPreset: 'custom'
    },
    {
      label: 'bare lead is final fallback',
      workspaces: { lead: off },
      list: [],
      expectedMode: 'off', expectedPreset: 'team'
    }
  ]

  for (const c of cases) {
    await fixture(async worker => {
      const state = await worker.request('triad.state.get')
      assert.match(state.warnings.join(' '), /runtime-config\.json/)
      const leadRow = state.workspaceMatrix.find(row => row.label === 'lead')
      assert.ok(leadRow, c.label)
      assert.equal(leadRow.mode, c.expectedMode, `${c.label}: matrix mode`)
      assert.equal(leadRow.preset, c.expectedPreset, `${c.label}: matrix preset`)
      assert.equal(leadRow.source, 'workspace', `${c.label}: matrix source`)
      assert.equal(state.effective.mode, c.expectedMode, `${c.label}: effective mode`)
      assert.equal(state.effective.profile.preset, c.expectedPreset, `${c.label}: effective preset`)
      assert.equal(state.effective.source, 'workspace', `${c.label}: effective source`)
    }, {
      results: {
        'workspace.readContext': context(c.list.length ? 'ws_lead' : 'lead'),
        'workspace.list': { workspaces: c.list, truncated: false }
      },
      storage: {
        collaborationConfig: { version: 1, global: team, workspaces: c.workspaces }
      }
    }, () => {
      atomicWrite(runtimePaths().config, '{')
    })
  }
})

test('locked mode-only disk edit reuses storage fallback role assignments in 3-phase priority order', async () => {
  const leadHome = botHomeKey('lead')
  const team = presetProfile('team')
  const bareCustom = { ...team, preset: 'custom' as const, delegation: 'forbidden' as const, internalSubagents: 'deny' as const }
  const prefixedCustom = { ...team, preset: 'custom' as const, delegation: 'required' as const, internalSubagents: 'ask' as const }
  const physicalCustom = { ...team, preset: 'custom' as const, delegation: 'auto' as const, internalSubagents: 'allow' as const }
  await fixture(async worker => {
    const state = await worker.request('triad.state.get')
    assert.equal(state.effective.mode, 'off')
    assert.equal(state.effective.profile.internalSubagents, 'allow')
    assert.equal(state.effective.profile.delegation, 'auto')
    const leadRow = state.workspaceMatrix.find(row => row.label === 'lead')
    assert.equal(leadRow?.mode, 'off')
    assert.equal(leadRow?.preset, 'custom')
  }, {
    results: {
      'workspace.readContext': context('ws_lead'),
      'workspace.list': {
        workspaces: [{ id: 'ws_lead', path: leadHome, hostId: 'local', branch: 'main', name: 'Lead Bot', kind: 'folder' }],
        truncated: false
      }
    },
    storage: {
      collaborationConfig: {
        version: 1, global: team,
        workspaces: { lead: bareCustom, 'bot:lead': prefixedCustom, [leadHome]: physicalCustom }
      }
    }
  }, () => {
    atomicWrite(runtimePaths().config, JSON.stringify({ botOverrides: { lead: 'off' } }))
    atomicWrite(runtimePaths().config + '.lock', 'busy')
  })
})
