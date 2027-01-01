import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { actionArgs } from '../../plugin/src/actions.ts'
import { readActivity, type Dispatch } from '../../plugin/src/activity.ts'
import { buildWorkbenchData } from '../../plugin/src/workbench.ts'
import { fromSettings, promptPolicy, helperReviewHeader } from '../../plugin/src/policy.ts'
import { applyRoleChange, normalizeProfile, presetProfile } from '../../plugin/src/collaboration.ts'
import { dispatch } from '../src/dispatch.ts'
import { parse } from '../src/arguments.ts'
import { execute } from '../src/commands.ts'
import { syncOrca } from '../src/sync-orca.ts'
import { extractReviewVerdict, parseReviewVerdict, readReviewPages } from '../src/finish.ts'
import { assertWritableScope, baseline, gitRoot, changedPathsSinceDev } from '../src/workspace.ts'
import { checkAntigravityPreflight, checkCodexPreflight, checkDshPreflight } from '../src/preflight.ts'
import { loadConfig, runtimePaths, updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import { exitConfirmed, hostRows, listOrcaRepos, resolveOrcaRepoForCwd, orcaCli, orcaTimeoutMs, receipt, selectorPath, type Adapter } from '../src/orca-adapter.ts'
import type { State, Task } from '../src/state.ts'

const flag = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name)+1] : undefined
function setup(t: TestContext) {
  const root = mkdtempSync(join(import.meta.dirname,'fixture-'))
  const previous = process.env
  process.env = {...previous, ORCA_WF_HOME:join(root,'home'), GIT_CEILING_DIRECTORIES:root, ORCA_CLI_COMMAND:'no-real-orca',
    DSH_HOME:join(root,'dsh'), CODEX_HOME:join(root,'codex'), ORCA_WF_SKIP_PREFLIGHT:'1'}
  for (const key of ['ORCA_WF_MODE','TRIAD_WF_MODE','ORCA_WF_WORKSPACE','TRIAD_WF_WORKSPACE','GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','ORCA_BOT_NAME']) delete process.env[key]
  t.after(() => {
    process.env = previous
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  const folder = (name: string) => {
    const path = join(root,name)
    mkdirSync(path)
    return workspaceKey(path)
  }
  const cwd = folder('project with spaces')
  const init = (path: string) => execFileSync('git',['init','--quiet',path])
  const calls: string[][] = []
  const child = folder('child')
  const mock = {
    liveness:'exited' as string | undefined, stopUnknown:false, wrongTree:false,
    showReport: undefined as Record<string,unknown> | undefined,
    current: undefined as Record<string,unknown> | undefined,
    stopReport: {processAction:'closed_agent_terminal'} as Record<string,unknown>
  }
  const adapter: Adapter = (args,dir) => {
    assert.equal(existsSync(runtimePaths().state + '.lock'),false,args[0])
    calls.push(args)
    if (args[0] === 'worktree' && args[1] === 'current') {
      assert.equal(dir,process.cwd())
      if (!mock.current) throw new Error('Coordinator unavailable')
      return mock.current
    }
    if (args[0] === 'worker-show' && !mock.showReport && mock.liveness === 'exited') {
      const dispatchId = flag(args,'--dispatch')!
      const worker = Object.values(state().tasks).find(t=>t.dispatchId===dispatchId)
      if (worker?.role==='review' || calls.some(a=>a[0]==='worker-stop' && flag(a,'--dispatch')===dispatchId)) {
        return {dispatchId,taskId:worker?.orcaTaskId,worktreeId:'repo::'+dir,
          state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released',followedBy:null}
      }
    }
    if (args[0] === 'worker-show') return mock.showReport ?? (mock.liveness === undefined ? {} : {state:mock.liveness === 'exited' ? 'succeeded' : 'running',observation: {liveness:mock.liveness}})
    if (args[0] === 'worker-stop' && mock.stopUnknown) throw new Error('stop_unknown')
    if (args[0] === 'worker-stop') return mock.stopReport
    if (args[0] === 'send') return {messageId:'mock-delivered'}
    if (args[0] === 'gate-create') return {gate:{id:'gate-42'}}
    const path = mock.wrongTree || flag(args,'--worktree') === 'new-child' ? child : dir
    return {task:{id:'orca-' + calls.length},dispatch:{id:'dispatch-' + calls.length},worktree:{path,id:'repo::' + path}}
  }
  const run = (...args:string[]) => execute(args,adapter)
  const mode = (value:string) => run('mode','set',value,'--workspace',cwd)
  const state = ():State => JSON.parse(readFileSync(runtimePaths().state,'utf8'))
  const start = (role:string,id:string,...rest:string[]) => run('dispatch',role,'--task',id,'--cwd',cwd,'--goal','Build it',...rest) as Task
  const dev = (id='dev',...rest:string[]) => start('dev',id,'--writable','src','tests',...rest)
  const review = (id='dev') => run('dispatch','review','--dev-task',id) as Task
  const verdict = (r:Task, v='pass') => run('review-result','--dev-task',r.parent!,'--review-task',r.id,'--verdict',v,'--summary','Evidence')
  const sub = (id:string) => run('dispatch','sub-research','--parent-task',id,'--goal','Check') as Task
  const bin = (...args:string[]) => spawnSync(process.execPath,[resolve(import.meta.dirname,'../bin/orca-wf.mjs'),...args,'--json'],{cwd,encoding:'utf8'})
  return {cwd,root,calls,run,bin,state,start,dev,review,verdict,sub,mode,mock,init,child,adapter}
}

const custom = normalizeProfile({
  ...presetProfile('team'), preset:'custom', delegation:'required',
  roles:{leader:'codex', dev:'antigravity', review:'antigravity', research:'codex'}
})

test('legacy modes and custom workspace aliases reconcile against authoritative mode changes', t => {
  const {cwd,run,mode,bin} = setup(t)
  mode('team')
  const show = () => JSON.parse(bin('mode','show','--workspace','ws').stdout)
  assert.deepEqual((run('mode','show','--workspace',cwd) as any).collaboration,
    {...presetProfile('team'),source:'global'})
  updateConfig(config => {
    config.workspacePaths.ws = cwd
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{ws:custom}}
  })
  assert.deepEqual(show(),{workspace:cwd,mode:'team',scope:'workspace',source:'workspace',
    collaborationSource:'workspace',collaboration:{...custom,source:'workspace'}})
  mode('off')
  assert.deepEqual(show().collaboration,{...custom,enabled:false,source:'workspace'})
  mode('duo')
  assert.deepEqual(show().collaboration,{...presetProfile('duo'),source:'workspace'})
  mode('team')
  updateConfig(config => {config.collaboration!.workspaces[cwd] = presetProfile('team')})
  assert.deepEqual(show().collaboration,{...presetProfile('team'),source:'workspace'})
})

for (const source of ['default', 'stored', 'explicit']) test('dispatch review criteria · ' + source, t => {
  const f = setup(t)
  f.mode('team')
  f.dev('dev', ...(source === 'default' ? [] : ['--criteria', 'stored']))
  writeFileSync(join(f.cwd,'src'),'changed')
  const result = f.run('dispatch','review','--dev-task','dev',
    ...(source === 'explicit' ? ['--criteria', 'explicit'] : [])) as Task
  const spec = flag(f.calls.at(-1)!,'--spec')!
  assert.ok(spec.startsWith(helperReviewHeader + '\nTask: '))
  assert.match(spec,/Scope to audit .*src.*tests/)
  assert.equal(promptPolicy('team',spec),undefined)
  if (source !== 'default') assert.equal(result.criteria,source)
  else {
    assert.match(result.criteria!,/Review dev\nStage 1 \(Spec & Scope\).*\nScope to audit .*src.*tests.*\nChanged: .*src/)
    assert.match(result.criteria!,/Stage 2 \(Quality & Regressions\)/)
    assert.ok(spec.includes(result.criteria!))
  }
})

test('custom dispatch uses workspace roles, delegation and independent AGY review through advance', t => {
  const {cwd,mode,dev,sub,start,calls,run,state,verdict} = setup(t)
  mode('team')
  updateConfig(config => {
    config.workspacePaths.project = cwd
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{project:custom}}
  })
  process.env.TRIAD_WF_WORKSPACE = 'project'
  const task = dev()
  assert.equal(task.agent,'antigravity')
  assert.equal(task.delegation,'required')
  assert.equal(sub(task.id).agent,'codex')
  assert.equal(start('research','facts').agent,'codex')
  const advanced = run('advance',task.id,'--allow-empty') as any
  const reviewer = state().tasks[advanced.reviewTask]
  assert.equal(reviewer.agent,'antigravity')
  assert.notEqual(reviewer.dispatchId,task.dispatchId)
  assert.deepEqual(calls.filter(c => c[0] === 'worker-start').map(c => flag(c,'--agent')),
    ['antigravity','codex','codex','antigravity'])
  verdict(reviewer)
  run('accept',task.id)
})

for (const launch of ['dispatch review','advance']) {
  test(launch + ' preflights a read-only DSH review and accepts its independent pass', t => {
    const {mode,dev,review,run,calls,state,verdict} = setup(t)
    mode('team')
    updateConfig(config => {
      const global = applyRoleChange(presetProfile('duo'),'review','dsh')
      config.collaboration = {version:1,global,workspaces:{}}
    })
    const task = dev()
    assert.equal(task.agent,'dsh')
    delete process.env.ORCA_WF_SKIP_PREFLIGHT
    delete process.env.DEEPSEEK_API_KEY
    process.env.ORCA_WF_PREFLIGHT = '1'
    function startReview() {
      if (launch === 'dispatch review') return review()
      const result = run('advance',task.id,'--allow-empty')
      assert.ok('action' in result && 'reviewTask' in result && typeof result.reviewTask === 'string')
      assert.equal(result.action,'review_dispatched')
      return state().tasks[result.reviewTask]
    }
    assert.throws(startReview,/Preflight failed: DSH .*DEEPSEEK_API_KEY/)
    assert.equal(calls.filter(c => c[0] === 'worker-start').length,1)
    process.env.DEEPSEEK_API_KEY = 'fixture'
    const reviewer = startReview()
    const args = calls.at(-1)!
    assert.equal(args[0],'worker-start')
    assert.equal(flag(args,'--agent'),'dsh')
    assert.equal(flag(args,'--spec')?.split('\n')[0],'[triad-wf role=review delegation=helper-readonly READ-ONLY]')
    assert.equal(reviewer.agent,'dsh')
    assert.notEqual(reviewer.dispatchId,task.dispatchId)
    assert.notEqual(reviewer.orcaTaskId,task.orcaTaskId)
    verdict(reviewer)
    run('accept',task.id)
    assert.equal(state().tasks[task.id].status,'accepted')
  })
}

test('bot targets use their own profile and --delegation overrides team defaults', t => {
  const {dev,run,calls,review} = setup(t)
  updateConfig(config => {
    config.workspacePaths.lead = 'bot-home'
    config.collaboration = {version:1,global:custom,workspaces:{
      'bot-home':normalizeProfile({...custom,roles:{...custom.roles,dev:'dsh',review:'codex'}})
    }}
  })
  process.env.ORCA_BOT_NAME = 'lead'
  const task = dev('dev','--delegation','forbidden')
  assert.equal(task.agent,'dsh')
  assert.equal(task.delegation,'forbidden')
  assert.equal(flag(calls[0],'--agent'),'dsh')
  assert.equal((run('mode','show','--bot','lead') as any).collaboration.roles.dev,'dsh')
  assert.equal(review().agent,'codex')
})

const invalidAgents = ['claude','unknown','']

test('disabled roles and unknown reviewers fail before preflight or worker start', t => {
  const {mode,dev,start,review,calls,adapter} = setup(t)
  mode('team')
  updateConfig(config => {
    config.collaboration = {version:1,global:normalizeProfile({...custom,
      roles:{leader:'none',dev:'none',review:'none',research:'none'}}),workspaces:{}}
  })
  assert.throws(() => dev(),/Disabled role: dev/)
  assert.throws(() => start('research','facts'),/Disabled role: research/)
  assert.equal(calls.length,0)
  updateConfig(config => {config.collaboration!.global.roles.dev = 'antigravity'})
  assert.throws(() => dev(),/Team mode requires an independent reviewer/)
  assert.equal(calls.length,0)
  updateConfig(config => {config.collaboration!.global.roles.review = 'codex'})
  dev()
  updateConfig(config => {config.collaboration!.global.roles.review = 'none'})
  assert.throws(() => review(),/Disabled role: review/)
  delete process.env.ORCA_WF_SKIP_PREFLIGHT
  process.env.ORCA_WF_PREFLIGHT = '1'
  for (const agent of invalidAgents) {
    const invalid = {...custom,roles:{...custom.roles,review:agent as Task['agent']}}
    assert.throws(() => dispatch(parse(['dispatch','review','--dev-task','dev']),loadConfig(),
      () => ({mode:'team',profile:invalid,source:'global',hasWorkspaceOverride:false}),adapter),
      {message:'Invalid agent for review: ' + agent})
  }
  assert.equal(calls.length,1)
})

test('unknown agents in persisted reviews cannot submit a verdict or authorize acceptance', t => {
  const {mode,dev,review,state,verdict,run} = setup(t)
  mode('team')
  const task = dev()
  const reviewer = review()
  function rejectTampering(action: () => unknown) {
    const saved = state()
    for (const agent of invalidAgents) {
      const tampered = structuredClone(saved)
      tampered.tasks[reviewer.id].agent = agent as Task['agent']
      writeFileSync(runtimePaths().state,JSON.stringify(tampered))
      assert.throws(action,/Missing or stale independent review/)
    }
    writeFileSync(runtimePaths().state,JSON.stringify(saved))
  }
  rejectTampering(() => verdict(reviewer))
  verdict(reviewer)
  rejectTampering(() => run('accept',task.id))
  assert.equal(state().tasks[task.id].status,'active')
})

test('AGY preflight checks only installed agents and fails closed before launch', t => {
  const {mode,adapter,cwd,calls} = setup(t)
  mode('team')
  updateConfig(config => {config.collaboration = {version:1,global:custom,workspaces:{}}})
  delete process.env.DEEPSEEK_API_KEY
  delete process.env.ORCA_WF_SKIP_PREFLIGHT
  process.env.ORCA_WF_PREFLIGHT = '1'
  const missing = () => ({result:{agents:[{id:'codex'}]}})
  assert.equal(checkAntigravityPreflight(missing).reason,'missing-agent')
  const args = ['dispatch','dev','--cwd',cwd,'--task','dev','--goal','build','--writable','src']
  assert.throws(() => execute(args,adapter,{},missing),/Install antigravity/)
  assert.equal(calls.length,0)
  execute(args,adapter,{},query => {
    assert.deepEqual(query,['agent','installed'])
    return {ok:true,result:{agents:[{id:'antigravity',default:true}]}}
  })
  assert.equal(flag(calls[0],'--agent'),'antigravity')
})

for (const agent of ['antigravity','dsh'] as const) {
  test('fresh rework retains original ' + agent + ' after configuration changes',t => {
    const {dev,run,mode,calls,state} = setup(t)
    mode(agent === 'dsh' ? 'duo' : 'team')
    updateConfig(config => {config.collaboration = {version:1,global:custom,workspaces:{}}})
    assert.equal(dev().agent,agent)
    updateConfig(config => {config.collaboration!.global = presetProfile('team')})
    mode('team')
    run('rework','dev','--feedback','Fix tests','--fresh')
    assert.equal(flag(calls.at(-1)!,'--agent'),agent)
    assert.equal(state().tasks.dev.agent,agent)
  })
}

test('sync-orca previews local bot drift, compares the global default and applies only selected changes', t => {
  const {adapter} = setup(t)
  const calls:string[][] = []
  const host = (args:string[]) => {
    calls.push(args)
    if (args[0] === 'agent') return {ok:true,result:{agents:[{id:'codex'}, {id:'antigravity',default:true}]}}
    if (args[1] === 'list') return {ok:true,result:{bots:[
      {name:'lead',agent:'antigravity'}, {name:'scholar',agent:'antigravity'}
    ]}}
    return {ok:true,result:{bot:{name:'lead',agent:'codex'}}}
  }
  updateConfig(config => {
    config.defaultWorkspaceMode = 'team'
    config.collaboration = {version:1,global:custom,workspaces:{'bot:scholar':presetProfile('team')}}
  })
  const sync = (...options:string[]):any => execute(['sync-orca',...options],adapter,{},host)
  const before = readFileSync(runtimePaths().config,'utf8')
  const preview = sync('--json')
  assert.equal(preview.dryRun,true)
  assert.match(preview.text,/clears .*model and options/)
  assert.equal(preview.cliDispatch.status,'synced')
  assert.equal(preview.pluginHooks.status,'synced')
  assert.equal(preview.globalDefaultAgent.status,'drift')
  assert.equal(preview.globalDefaultAgent.writable,false)
  assert.deepEqual(preview.bots.map((b:any) => [b.bot,b.status,b.applied]),
    [['lead','drift',false],['scholar','in_sync',false]])
  assert.deepEqual(calls,[['bot','list'],['agent','installed']])
  assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
  assert.equal(existsSync(runtimePaths().state),false)
  const applied = sync('--apply','--bot','lead')
  assert.equal(applied.bots.length,1)
  assert.equal(applied.bots[0].status,'synced')
  assert.equal(applied.bots[0].applied,true)
  assert.deepEqual(calls.slice(2),[['bot','list'],['agent','installed'],['bot','set','--bot','lead','--agent','codex']])
  assert.equal(sync('--apply','--bot','scholar').bots[0].status,'in_sync')
  assert.equal(calls.length,7)
  assert.throws(() => sync('--bot','other'),/Unknown bot/)
  assert.throws(() => sync('extra'),/Unexpected argument/)
  assert.throws(() => sync('--apply','--dry-run'),/Expected sync-orca/)
  assert.equal(calls.length,7)
})

test('sync-orca transition flags require a scoped apply, both exact tokens and no duplicates', () => {
  const pair = ['--expected-current','codex','--expected-desired','antigravity']
  const scoped = ['sync-orca','--apply','--bot','lead']
  for (const args of [
    ['sync-orca','--bot','lead',...pair], ['sync-orca','--apply',...pair],
    ['status','--bot','lead','--apply',...pair], [...scoped,...pair.slice(0,2)], [...scoped,...pair.slice(2)],
    [...scoped,...pair,'--expected-current','other'], [...scoped,...pair,'--expected-desired','other']
  ]) assert.throws(() => parse(args), /expected-current|expected-desired/)
  for (const index of [1,3]) for (const value of ['', ' ', ' agent', 'agent ']) {
    const flags = [...pair]
    flags[index] = value
    assert.throws(() => parse([...scoped,...flags]), /expected-current|expected-desired/)
  }
  assert.equal(parse([...scoped,...pair]).options['expected-current'],'codex')
})

test('guarded sync-orca rechecks live agent and leader before issuing a single bot set', t => {
  const {adapter} = setup(t)
  const calls:string[][] = []
  let live:string | null = 'codex'
  const sync = (argv:string[]) => execute(argv,adapter,{},args => {
    calls.push(args)
    if (args[0] === 'agent') return {agents:['codex','antigravity','dsh']}
    if (args[1] === 'list') return {bots:live ? [{name:'lead',agent:live}] : []}
    return {bot:{name:'lead',agent:'antigravity'}}
  }) as any
  const row = sync(actionArgs({action:'sync-orca',bot:'lead'})).bots[0]
  assert.deepEqual([row.status,row.current,row.desired],['drift','codex','antigravity'])
  const confirmed = {bot:row.bot,current:row.current,desired:row.desired}
  const apply = () => sync(actionArgs({action:'sync-orca',bot:'lead',apply:true,expectedChanges:[confirmed]}))
  for (const agent of ['dsh', 'antigravity', null]) {
    live = agent
    assert.throws(apply,/Stale sync-orca preview/)
  }
  live = 'codex'
  updateConfig(config => {
    config.collaboration = {version:1,global:applyRoleChange(presetProfile('team'),'leader','dsh'),workspaces:{}}
  })
  assert.throws(apply,/Stale sync-orca preview/)
  updateConfig(config => { config.leadBotMode = 'off' })
  assert.throws(apply,/Stale sync-orca preview/)
  assert.equal(calls.filter(args => args[1] === 'set').length,0)
  updateConfig(config => {
    config.leadBotMode = 'team'
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{}}
  })
  const result = apply()
  assert.deepEqual(result.bots,[{...row,status:'synced',applied:true}])
  assert.deepEqual(calls.slice(-2),[['bot','list'],['bot','set','--bot','lead','--agent','antigravity']])
  assert.equal(calls.filter(args => args[1] === 'set').length,1)
})

test('guarded bot sync binds normalized leader model and effort before writing', t => {
  const f = setup(t)
  const writes:string[][] = []
  const host:typeof orcaCli = args => {
    if (args[0] === 'agent') return {agents:['codex','antigravity']}
    if (args[1] === 'list') return {bots:[{name:'lead',agent:'codex'}]}
    writes.push(args)
    return {bot:{name:'lead',agent:'antigravity'}}
  }
  const configure = (model:string,effort:string) => updateConfig(config => {
    config.collaboration = {version:1,global:{...presetProfile('team'),roleModels:{leader:{model,effort}}},workspaces:{}}
  })
  configure(' model-A ',' high ')
  const row = (execute(['sync-orca','--bot','lead'],f.adapter,{},host) as any).bots[0]
  const {bot,current,desired,model,effort} = row
  assert.deepEqual([model,effort],['model-A','high'])
  const apply = () => execute(actionArgs({action:'sync-orca',bot,apply:true,
    expectedChanges:[{bot,current,desired,model,effort}]}),f.adapter,{},host)
  configure('model-B','high')
  assert.throws(apply,/Stale/)
  configure('model-A','low')
  assert.throws(apply,/Stale/)
  assert.equal(writes.length,0)
  configure('model-A','high')
  apply()
  assert.deepEqual(writes[0].slice(-4),['--model','model-A','--effort','high'])
})

test('guarded leader saves replace both options, prevalidate and verify one Bot even on same-agent resets', t => {
  const {adapter} = setup(t)
  const calls: string[][] = []
  let current = 'codex', after = 'codex', written = false
  let mutation: (() => void) | undefined
  let result: Record<string,unknown> = {ok:true,bot:{name:'lead',agent:'codex'}}
  let readback = {}
  const host = (args:string[]) => {
    calls.push(args)
    if (args[1] === 'installed') return {agents:['codex','antigravity']}
    if (args[1] === 'models') {
      assert.ok(args.includes('--worktree'))
      mutation?.()
      return {agent:'codex',models:[{id:'default-model',isDefault:true,efforts:['high']},{id:'fast',efforts:['low']}]}
    }
    if (args[1] === 'list') return {bots:[{name:'lead',agent:written ? after : current,...(written && readback)},
      {name:'scholar',agent:'antigravity'}]}
    assert.deepEqual(args.slice(0,6),['bot','set','--bot','lead','--agent','codex'])
    assert.equal(written,false)
    written = true
    return result
  }
  const configure = (selection:{model?:string;effort?:string}) => updateConfig(config => {
    const profile = applyRoleChange(presetProfile('team'),'leader','codex')
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{lead:{...profile,roleModels:{leader:selection}}}}
  })
  const save = (selection:{model?:string;effort?:string},expected = 'codex') => {
    calls.length = 0
    written = false
    configure(selection)
    return execute(actionArgs({action:'sync-orca',bot:'lead',apply:true,leaderOptions:true,
      expectedChanges:[{bot:'lead',current:expected,desired:'codex',...selection}]}),adapter,{},host) as any
  }
  for (const [selection,model,effort] of [
    [{model:'fast',effort:'low'},'fast','low'],[{model:'fast'},'fast','default'],
    [{effort:'high'},'default-model','high'],[{},'default','default']
  ] as const) {
    const report = save(selection)
    assert.equal(report.bots[0].optionsReadback,'unavailable')
    assert.equal(report.bots[0].appliedModel,model)
    assert.equal(report.bots[0].applied,true)
    assert.deepEqual(calls.map(args => args[1]),['installed','models','list','set','list'])
    assert.deepEqual(calls[3].slice(6),['--model',model,'--effort',effort])
  }
  for (const bad of [{model:'stale'},{model:'fast',effort:'high'},{effort:'unsupported'}]) {
    assert.throws(() => save(bad), /Invalid leader/)
    assert.equal(written,false)
  }
  mutation = () => configure({model:'fast'})
  assert.throws(() => save({}),/Stale/)
  assert.equal(written,false)
  mutation = undefined
  current = 'antigravity'
  assert.throws(() => save({}),/Stale/)
  assert.equal(written,false)
  readback = {model:'fast',effort:null}
  assert.equal(save({model:'fast'},current).bots[0].optionsReadback,'verified')
  assert.throws(() => save({},current),/did not confirm/)
  readback = {}
  after = 'antigravity'
  assert.throws(() => save({},current),/did not confirm/)
  after = current = 'codex'
  for (const bad of [{},{ok:false,error:'permission denied'},{bot:{name:'scholar',agent:'codex'}},
    {ok:true,bot:{name:'lead',agent:'codex',defaultModel:'fast'}},
    {ok:true,bot:{name:'lead',agent:'codex',effort:'high'}}]) {
    result = bad
    assert.throws(() => save({}),/did not confirm|permission denied/)
    assert.equal(calls.filter(a => a[1] === 'set').length,1)
  }
  for (const args of [[],['--apply'],['--apply','--bot','lead'],['--expected-current','codex','--expected-desired','codex']]) {
    assert.throws(() => parse(['sync-orca','--leader-options',...args]),/expected-current/)
  }
  assert.throws(() => parse(['sync-orca','--bot','lead','--apply','--bot','scholar']),/Duplicate --bot/)
})

test('guarded CLI and sidebar agree on unindexed homes before and after the final host read', () => {
  const a = workspaceKey(resolve('A','.orca','bots','lead')), b = workspaceKey(resolve('B','.orca','bots','lead'))
  const profile = presetProfile('team')
  const clean = {...fromSettings(),workspacePaths:{opaque:a},collaboration:{version:1 as const,global:profile,workspaces:{[a]:profile}}}
  const focus = {workspaceId:'opaque',key:a,displayName:'Lead'}
  const rows = [{id:'opaque',path:a,name:'Lead'}]
  const state = {tasks:{dev:{workspace:a,role:'dev',status:'active',collaborationBot:'lead',pendingGateId:'g'}}}
  const options = {bot:'lead' as const,apply:true,expectedHome:a,expectedCurrent:'codex',expectedDesired:'antigravity'}
  assert.equal(buildWorkbenchData(state,clean,focus,rows).runtimeCounts.activeTasks,1)
  for (const config of [
    {...clean,workspaceModes:{[b]:'off' as const}},
    {...clean,workspaceModes:{['repo::'+b]:'duo' as const}},
    ...[{[a]:profile,[b]:profile},{[b]:profile,[a]:profile},{[b]:profile}].map(workspaces =>
      ({...clean,workspacePaths:{},collaboration:{...clean.collaboration,workspaces}}))
  ]) {
    const view = buildWorkbenchData(state,config,focus,rows)
    assert.deepEqual(view.runtimeCounts,{activeTasks:0,pendingReviews:0,pendingGates:0,frozenLocks:0})
    assert.deepEqual(view.workspaceMatrix,[])
    assert.deepEqual(view.roleActivity,{})
    for (const late of [false,true]) {
      const calls:string[] = []
      assert.throws(() => syncOrca(late ? clean : config,options,args => {
        calls.push(args[1])
        if (args[1] === 'installed') return {agents:['antigravity']}
        return {bots:[{name:'lead',agent:'codex'}]}
      },() => config),/Stale sync-orca preview/)
      assert.deepEqual(calls,late ? ['installed','list'] : [])
    }
  }
})

for (const surface of ['source','bundle']) test(surface + ' checks both Bot roots before preview, manual apply or policy migration',async t => {
  const {adapter,root} = setup(t)
  const bundle = '../../plugin/bundled/cli/src/commands.mjs'
  const run: typeof execute = surface === 'source' ? execute : (await import(bundle)).execute
  const a = workspaceKey(join(root,'A','.orca','bots','lead')), b = workspaceKey(join(root,'B','.orca','bots','lead'))
  const notes = join(b,'notes'), dsh = applyRoleChange(presetProfile('team'),'leader','dsh')
  const selected = ['--bot','lead'], guarded = [...selected,'--apply','--expected-current','antigravity',
    '--expected-desired','codex','--expected-home',a,'--expected-workspace-id','opaque']
  const calls:string[][] = []
  let raced: (() => void) | undefined
  const host = (args:string[]) => {
    calls.push(args)
    if (args[1] === 'installed') return {agents:['codex','dsh','antigravity']}
    if (args[1] === 'list') {
      raced?.()
      return {bots:[{name:'lead',agent:'antigravity'},{name:'scholar',agent:'antigravity'}]}
    }
    assert.equal(args[1],'set')
    return {bot:{name:args[3],agent:args[5]}}
  }
  const invoke = (...args:string[]) => run(args,adapter,{},host) as any
  const clean = {workspacePaths:{opaque:join(a,'notes')},workspaceModes:{[join(a,'docs')]:'team'},
    collaboration:{version:1,global:presetProfile('team'),workspaces:{[a]:custom}}}
  const write = (data:unknown) => updateConfig(config => Object.assign(config,data))
  const conflicting = [
    ...[b,notes].flatMap(path => [{[a]:custom,[path]:dsh},{[path]:dsh,[a]:custom}]).map(workspaces =>
      ({workspacePaths:{},workspaceModes:{},collaboration:{...clean.collaboration,workspaces}})),
    {...clean,workspaceModes:{[notes]:'duo'}},
    {...clean,workspaceModes:{'B/.orca/bots/lead/notes':'duo'}},
    {...clean,workspaceModes:{['folder::'+notes]:'off'}},
    {...clean,workspaceModes:{[a]:'team'},workspacePaths:{},collaboration:{...clean.collaboration,workspaces:{[notes]:dsh}}},
    {...clean,workspacePaths:{opaque:a,['repo::'+notes]:a}},
    {...clean,workspacePaths:{opaque:a,elsewhere:notes}}
  ]
  for (const data of conflicting) {
    write(data)
    const before = readFileSync(runtimePaths().config,'utf8')
    for (const flags of [[],['--apply'],selected,[...selected,'--apply'],guarded,[...guarded,'--leader-options']]) {
      assert.throws(() => invoke('sync-orca',...flags),/Stale sync-orca preview/)
    }
    for (const scope of [selected,['--workspace',notes],['--workspace',a]]) {
      assert.throws(() => invoke('mode','show',...scope),/Ambiguous Bot home/)
      assert.throws(() => invoke('mode','set','duo',...scope),/Ambiguous Bot home/)
      assert.throws(() => invoke('mode','set',...scope,'--internal-subagents','allow'),/Ambiguous Bot home/)
    }
    assert.deepEqual(calls,[])
    assert.equal(readFileSync(runtimePaths().config,'utf8'),before)
  }
  // An unrelated target is usable. Batch sync must reject a conflicting
  // second Bot before touching the first one.
  assert.equal(invoke('sync-orca','--bot','scholar').bots[0].bot,'scholar')
  write({...clean,workspaceModes:{[a.replace(/lead$/,'scholar')]:'duo',[join(b.replace(/lead$/,'scholar'),'notes')]:'off'}})
  assert.throws(() => invoke('sync-orca','--apply'),/Stale sync-orca preview for scholar/)
  assert.equal(calls.some(args => args[1] === 'set'),false)
  for (const flags of [selected,[...selected,'--apply'],guarded,[],['--apply']]) {
    write(clean)
    calls.length = 0
    raced = () => updateConfig(config => {config.workspaceModes[notes] = 'off'})
    assert.throws(() => invoke('sync-orca',...flags),/Stale sync-orca preview/)
    assert.ok(calls.some(args => args[1] === 'list'))
    assert.equal(calls.some(args => args[1] === 'set'),false)
  }
  raced = undefined
  write(clean)
  calls.length = 0
  assert.throws(() => invoke('sync-orca',...guarded.slice(0,-4),'--expected-home',notes),/Stale sync-orca preview/)
  assert.throws(() => invoke('mode','set','duo','--workspace',notes),/Ambiguous Bot home/)
  assert.deepEqual(calls,[])
  for (const ordinary of [a+'-other',a+'er',workspaceKey(join(root,'unrelated','lead','notes'))]) {
    invoke('mode','set','off','--workspace',ordinary)
    assert.equal(loadConfig().workspaceModes[ordinary],'off')
  }
  assert.equal(invoke('sync-orca',...selected).bots[0].desired,'codex')
  assert.equal(invoke('sync-orca',...guarded).bots[0].applied,true)
  assert.deepEqual(calls.filter(args => args[1] === 'set'),[['bot','set','--bot','lead','--agent','codex']])
  write({...clean,workspacePaths:{lead:join(a,'notes')},collaboration:{...clean.collaboration,
    workspaces:{[join(a,'notes')]:dsh,[a]:custom}}})
  assert.equal(invoke('sync-orca',...selected).bots[0].desired,'codex')
  // A single physical descendant is sufficient without an index. No
  // explicit leader replacement means the manual flags stay agent-only.
  write({workspacePaths:{},workspaceModes:{},collaboration:{...clean.collaboration,workspaces:{[notes]:dsh}}})
  assert.equal(invoke('sync-orca',...selected,'--apply').bots[0].desired,'dsh')
  assert.deepEqual(calls.at(-1),['bot','set','--bot','lead','--agent','dsh'])
  const sent:string[] = []
  assert.throws(() => run(['sync-orca','--apply'],adapter,{},args => {
    if (args[1] === 'set') {
      sent.push(args[3])
      updateConfig(config => {config.workspaceModes[a] = 'duo'})
    }
    return host(args)
  }),/已提交.*无法确认/)
  assert.deepEqual(sent,['lead'])
})

test('sync-orca previews and applies a DSH leader for the selected bot', t => {
  const {adapter} = setup(t)
  updateConfig(config => {
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{
      'bot:lead':applyRoleChange(presetProfile('team'),'leader','dsh')
    }}
  })
  const calls:string[][] = []
  const sync = (...options:string[]) => execute(['sync-orca','--bot','lead',...options],adapter,{},args => {
    calls.push(args)
    if (args[0] === 'agent') return {agents:['antigravity','dsh']}
    if (args[1] === 'list') return {bots:[{name:'lead',agent:'antigravity'}]}
    assert.deepEqual(args,['bot','set','--bot','lead','--agent','dsh'])
    return {bot:{name:'lead',agent:'dsh'}}
  }) as any
  const preview = sync('--json')
  assert.deepEqual(calls,[['bot','list'],['agent','installed']])
  assert.deepEqual(preview.bots,[{bot:'lead',source:'workspace',current:'antigravity',desired:'dsh',status:'drift',applied:false}])
  const applied = sync('--apply')
  assert.equal(calls.length,5)
  assert.deepEqual(applied.bots,[{...preview.bots[0],status:'synced',applied:true}])
})

test('sync-orca skips off and unassigned leaders, leaves missing bots alone and fails on host errors', t => {
  const {adapter} = setup(t)
  const calls:string[][] = []
  let agents:unknown = {antigravity:{default:true}}
  let setResult:Record<string,unknown> = {ok:false,error:'denied'}
  const host = (args:string[]) => {
    calls.push(args)
    if (args[0] === 'agent') return {agents}
    if (args[1] === 'list') return [{name:'lead',agent:'antigravity'}]
    return setResult
  }
  const sync = ():any => execute(['sync-orca','--apply'],adapter,{},host)
  updateConfig(config => {
    config.botOverrides.lead = 'off'
    config.collaboration = {version:1,global:custom,workspaces:{'bot:lead':custom}}
  })
  const result = sync()
  assert.deepEqual(result.bots.map((b:any) => b.status),['skipped','missing'])
  assert.equal(result.globalDefaultAgent.current,'antigravity')
  updateConfig(config => {
    config.botOverrides.lead = 'team'
    config.collaboration!.workspaces['bot:lead'].roles.leader = 'none'
  })
  assert.equal(sync().bots[0].status,'skipped')
  updateConfig(config => {config.collaboration!.workspaces['bot:lead'].roles.leader = 'codex'})
  assert.throws(sync,/not installed/)
  assert.equal(calls.some(c => c[1] === 'set'),false)
  agents = ['codex']
  assert.throws(sync,/denied/)
  setResult = {ok:true,result:{status:'failed'}}
  assert.throws(sync,/Invalid Orca response/)
  setResult = {ok:true,result:{bot:{name:'lead',agent:'antigravity'}}}
  assert.throws(sync,/did not confirm/)
  setResult = {ok:true,result:{updated:true}}
  assert.throws(sync,/did not confirm/)
  assert.deepEqual(calls.at(-1),['bot','list'])
  assert.throws(() => execute(['sync-orca'],adapter,{},() => ({result:{ok:false,error:'offline'}})),/offline/)
})

function botUpdateFixture(t: TestContext, desired: 'codex' | 'antigravity' = 'codex') {
  const {adapter} = setup(t)
  updateConfig(config => {
    config.collaboration = {version:1,global:desired === 'codex' ? custom : presetProfile('team'),workspaces:{}}
  })
  const calls:string[][] = []
  const original = {name:'lead',agent:desired === 'codex' ? 'antigravity' : 'codex'}
  const updated = {name:'lead',agent:desired}
  type Response = Record<string,unknown>
  function apply(report:Response, readback:Response = {result:{bots:[updated]}},
    initial:Response = {result:{bots:[original]}}, installed:Response = {agents:[desired]}) {
    calls.length = 0
    const result = execute(['sync-orca','--apply','--bot','lead'],adapter,{},args => {
      calls.push(args)
      if (args[0] === 'agent') return installed
      if (args[1] === 'list') return calls.length === 1 ? initial : readback
      assert.deepEqual(args,['bot','set','--bot','lead','--agent',desired])
      return report
    }) as any
    return result.bots[0]
  }
  function rejectBotList(initial:Response, readback:Response = initial) {
    calls.length = 0
    assert.throws(() => execute(['sync-orca','--bot','lead'],adapter,{},args => {
      calls.push(args)
      return initial
    }),/Invalid Orca bots list/,JSON.stringify(initial))
    assert.deepEqual(calls,[['bot','list']])
    assert.throws(() => apply(updated,undefined,initial),/Invalid Orca bots list/,JSON.stringify(initial))
    assert.deepEqual(calls,[['bot','list']])
    assert.throws(() => apply({ok:true,result:{}},readback),/Invalid Orca bots list/,JSON.stringify(readback))
    assert.deepEqual(calls,[['bot','list'],['agent','installed'],['bot','set','--bot','lead','--agent',desired],['bot','list']])
  }
  return {apply,calls,original,updated,rejectBotList}
}

test('sync-orca rejects negative signals and conflicting identities even with a successful envelope', t => {
  const {apply,calls,updated} = botUpdateFixture(t)
  for (const report of [
    {ok:true,result:{updated:false}},
    {ok:true,result:{status:'denied'}},
    {ok:true,result:{name:'scholar',agent:'codex'}},
    {ok:true,result:{bot:updated,botName:'scholar'}},
    {ok:true,result:{bot:updated,agent:'antigravity'}},
    {ok:true,result:{...updated,bot:{name:'scholar'}}},
    {ok:true,result:{...updated,bot:{agent:'antigravity'}}}
  ]) {
    assert.throws(() => apply(report),/did not confirm/)
    assert.equal(calls.length,3)
  }
  for (const negative of [
    {ok:false},{success:false},{updated:false},{changed:false},{applied:false},{error:'denied'},
    ...['failed','error','rejected','denied','skipped','unchanged','unexpected'].map(status => ({status}))
  ]) {
    for (const report of [
      {...negative,result:updated},
      {ok:true,result:{...negative,bot:updated}},
      {ok:true,result:{bot:{...updated,...negative}}}
    ]) {
      assert.throws(() => apply(report),/did not confirm|Invalid Orca response|"ok":false|denied/,JSON.stringify(report))
      assert.equal(calls.length,3)
    }
  }
  assert.equal(apply({ok:true,result:{botName:'lead',agent:'codex',status:'updated'}}).status,'synced')
  assert.equal(calls.length,3)
})

test('sync-orca reads back ambiguous updates and requires exactly one matching bot with the desired agent', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t)
  for (const result of [{},{agent:'codex'},{name:'lead'},{updated:true}]) {
    const report = {ok:true,result}
    const bot = apply(report)
    assert.equal(bot.status,'synced')
    assert.equal(bot.applied,true)
    assert.deepEqual(calls.slice(3),[['bot','list']])
    for (const rows of [[original],[],[updated,updated],[{name:'scholar',agent:'codex'}]]) {
      assert.throws(() => apply(report,{result:{bots:rows}}),/did not confirm/)
      assert.deepEqual(calls.slice(3),[['bot','list']])
    }
  }
})

test('sync-orca rejects contradictory string bot identities and malformed bot records before readback', t => {
  const {apply,calls,updated} = botUpdateFixture(t,'antigravity')
  for (const conflict of [
    {bot:'scholar'}, {botName:'scholar'}, {name:'scholar'}, {defaultAgent:'codex'}, {agent:'codex'},
    {errors:['denied']}, {status:'ready'}, {status:'running'}, {unreachable:['lead']},
    {name:' '}, {botName:' '}, {bot:' '}, {agent:' '}, {defaultAgent:' '}, {defaultAgent:123}, {defaultAgent:null},
    ...[null,false,0,'',[],new Date()].map(bot => ({bot}))
  ]) {
    for (const report of [
      {ok:true,result:{...updated,...conflict}},
      {ok:true,...conflict,result:updated},
      {ok:true,result:{...updated,bot:conflict}},
      {ok:true,bot:conflict,result:updated}
    ]) {
      assert.throws(() => apply(report),/did not confirm/,JSON.stringify(report))
      assert.equal(calls.length,3)
    }
  }
  for (const bot of ['lead',{botName:'lead'},{name:'lead',bot:'lead'}]) {
    assert.equal(apply({ok:true,result:{bot,agent:'antigravity'}}).status,'synced')
    assert.equal(calls.length,3)
  }
})

const negativeReads = [
  {ok:false},{success:false},{updated:false},{changed:false},{applied:false},{error:'denied'},{errors:['denied']},
  ...['denied','failed','error','rejected','blocked','skipped','unchanged','unexpected'].map(status => ({status}))
]

test('sync-orca rejects failed bot list and installed-agent envelopes before attempting a write', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t,'antigravity')
  for (const negative of negativeReads) {
    const rejectedAgent = {agents:[{id:'antigravity',...negative}]}
    assert.throws(() => apply(updated,undefined,undefined,rejectedAgent),/Invalid Orca installed agent/)
    assert.equal(calls.some(args => args[1] === 'set'),false)
    for (const data of [{bots:[original]}, {agents:['antigravity']}]) {
      for (const report of [{ok:true,result:{...negative,...data}}, {...negative,result:data}]) {
        const initial = 'bots' in data ? report : undefined
        const installed = 'agents' in data ? report : undefined
        assert.throws(() => apply(updated,undefined,initial,installed),Error,JSON.stringify(report))
        assert.equal(calls.some(args => args[1] === 'set'),false)
      }
    }
  }
})

test('sync-orca rejects failed readback envelopes even when the bot appears updated', t => {
  const {apply,calls,updated} = botUpdateFixture(t,'antigravity')
  const empty = {ok:true,result:{}}
  for (const negative of negativeReads) {
    for (const report of [
      {ok:true,result:{...negative,bots:[updated]}},
      {...negative,result:{bots:[updated]}}
    ]) {
      assert.throws(() => apply(empty,report),Error,JSON.stringify(report))
      assert.deepEqual(calls.slice(3),[['bot','list']])
    }
  }
})

test('sync-orca validates matched bot rows on initial list and readback, allowing positive read statuses', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t,'antigravity')
  const empty = {ok:true,result:{}}
  for (const negative of [...negativeReads,{botName:'scholar'},{bot:'scholar'},{bot:{name:'scholar'}}]) {
    const initial = {ok:true,result:{bots:[{...original,...negative}]}}
    assert.throws(() => apply(updated,undefined,initial),/Invalid Orca bots list/,JSON.stringify(initial))
    assert.equal(calls.some(args => args[1] === 'set'),false)
    const readback = {ok:true,result:{bots:[{...updated,...negative}]}}
    assert.throws(() => apply(empty,readback),/Invalid Orca bots list/,JSON.stringify(readback))
    assert.deepEqual(calls.slice(3),[['bot','list']])
  }
  for (const status of ['ok','ready','active','idle','running','synced','updated','applied','succeeded']) {
    const row = {...updated,status,errors:[],bot:'lead',botName:'lead'}
    const readback = {ok:true,status,result:{status,bots:[row]}}
    assert.equal(apply(empty,readback).status,'synced')
    assert.deepEqual(calls.slice(3),[['bot','list']])
  }
})

test('sync-orca counts every alias of the requested bot before accepting a list or readback', t => {
  const {apply,calls,original,updated,rejectBotList} = botUpdateFixture(t,'antigravity')
  for (const alias of [{botName:'lead',ok:false},{name:'scholar',bot:{bot:'lead'}},{botName:'lead',bot:{name:'scholar'}}]) {
    const invalid = {...alias,agent:'codex'}
    rejectBotList({bots:[original,invalid]},{bots:[updated,invalid]})
  }
  for (const alias of [{botName:'lead'}, {bot:{name:'lead'}}, {bot:'lead'}, {bot:{bot:{botName:'lead'}}}]) {
    const duplicate = {...alias,agent:'codex'}
    assert.throws(() => apply(updated,undefined,{bots:[original,duplicate]}),/Ambiguous Orca bot: lead/)
    assert.equal(calls.some(args => args[1] === 'set'),false)
    assert.throws(() => apply({ok:true},{result:{bots:[updated,duplicate]}}),/did not confirm/)
    assert.deepEqual(calls.slice(3),[['bot','list']])
  }
  for (const alias of [{botName:'lead'}, {bot:'lead'}, {bot:{bot:{name:'lead'}}}]) {
    const readback = {bots:[{...alias,agent:'antigravity'}]}
    assert.equal(apply({ok:true},readback,{bots:[{...alias,agent:'codex'}]}).status,'synced')
    assert.throws(() => apply({ok:true},{bots:[{...alias,agent:'antigravity',ok:false}]}),/Invalid Orca bots list/)
    assert.throws(() => apply({ok:true},{bots:[alias]}),/Invalid Orca bots list/)
  }
})

test('sync-orca rejects scoped lists and conflicting single-bot envelopes', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t,'antigravity')
  for (const scope of [
    {name:'scholar'}, {botName:'scholar'}, {bot:'scholar'}, {bot:{bot:{botName:'scholar'}}}
  ]) {
    for (const report of [
      {ok:true,...scope,result:{bots:[updated]}}, {ok:true,result:{...scope,bots:[updated]}},
      {ok:true,...scope,result:[updated]}, {ok:true,...scope,result:updated},
      {ok:true,...scope,result:{botName:'lead',agent:updated.agent}}
    ]) {
      assert.throws(() => apply({ok:true,result:{}},report),/Invalid Orca bots list/,JSON.stringify(report))
      assert.deepEqual(calls.slice(3),[['bot','list']])
    }
    assert.throws(() => apply(updated,undefined,{...scope,result:{bots:[original]}}),/Invalid Orca bots list/)
    assert.equal(calls.length,1)
  }
  assert.throws(() => apply({},{bot:'lead',result:{bots:[updated]}}),/Invalid Orca bots list/)
  assert.equal(apply({},{bot:{name:'lead'},result:updated}).status,'synced')
})

test('sync-orca rejects map entries that contradict their bot name or installed agent id', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t,'antigravity')
  for (const alias of [
    {name:'lead'}, {botName:'lead'}, {bot:'lead'}, {bot:{name:'lead'}},
    {bot:{botName:'lead'}}, {bot:{bot:{bot:'lead'}}}
  ]) {
    const map = {scholar:{...alias,agent:'antigravity'}}
    for (const report of [{result:{bots:map}},{result:map}]) {
      assert.throws(() => apply({ok:true,result:{}},report),/Invalid Orca bots list/)
      assert.deepEqual(calls.slice(3),[['bot','list']])
    }
    assert.throws(() => apply(updated,undefined,{bots:{lead:original,...map}}),/Invalid Orca bots list/)
    assert.equal(calls.length,1)
  }
  const installed = {agents:{codex:{id:'antigravity',default:true}}}
  assert.throws(() => apply(updated,undefined,undefined,installed),/Invalid Orca agents list/)
  assert.equal(calls.length,2)
  const readback = {bots:{lead:{...updated,botName:'lead',bot:{bot:'lead'}}}}
  assert.equal(apply({},readback,{bots:{lead:'codex'}},{agents:{antigravity:{id:'antigravity'}}}).status,'synced')
})

test('sync-orca fails closed on malformed list rows, map entries and cyclic bot chains', t => {
  const {apply,calls,updated} = botUpdateFixture(t,'antigravity')
  for (const value of [null, false, 1, [], new Date(), Object.create({name:'lead'})]) {
    for (const report of [{bots:[updated,value]}, {bots:{lead:updated,scholar:value}}]) {
      assert.throws(() => apply({},report),/Invalid Orca bots list/)
      assert.deepEqual(calls.slice(3),[['bot','list']])
    }
    assert.throws(() => hostRows({agents:[value]},'agents'),/Invalid Orca agents list/)
    assert.throws(() => hostRows({agents:{codex:value}},'agents'),/Invalid Orca agents list/)
  }
  assert.throws(() => apply({},{bots:[updated,'lead']}),/Invalid Orca bots list/)
  const cycle:Record<string,unknown> = {}
  cycle.bot = {bot:cycle}
  for (const bot of [cycle, null, false, 0, [], new Date(), {botName:1}]) {
    assert.throws(() => apply({},{bots:[updated,{bot}]}),/Invalid Orca bots list/)
    assert.throws(() => apply({},{bots:{lead:{agent:updated.agent,bot}}}),/Invalid Orca bots list/)
  }
})

test('sync-orca refuses unreachable targets on the initial list and on readback', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t,'antigravity')
  for (const entry of ['lead',{name:'lead'},{botName:'lead'},{bot:{bot:'lead'}}]) {
    const unreachable = [entry]
    assert.throws(() => apply(updated,undefined,{result:{bots:[original],unreachable}}),/Invalid Orca bots list/)
    assert.equal(calls.length,1)
    for (const report of [{result:{bots:[updated],unreachable}}, {unreachable,result:{bots:[updated]}}]) {
      assert.throws(() => apply({},report),/Invalid Orca bots list/)
      assert.deepEqual(calls.slice(3),[['bot','list']])
    }
  }
  assert.equal(apply({},{bots:[updated],unreachable:['scholar']}).status,'synced')
})

test('sync-orca requires an identity on every bot row before writing or confirming', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t,'antigravity')
  for (const extra of [{},{agent:'codex'},{bot:{agent:'antigravity'}}]) {
    assert.throws(() => apply(updated,undefined,{bots:[original,extra]}),/Invalid Orca bots list/)
    assert.deepEqual(calls,[['bot','list']])
    assert.throws(() => apply({ok:true},{bots:[updated,extra]}),/Invalid Orca bots list/)
    assert.deepEqual(calls.slice(3),[['bot','list']])
  }
})

test('sync-orca rejects unreachable targets and negative installation flags at every step', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t,'antigravity')
  for (const flags of [{unreachable:true},{reachable:false},{installed:false}]) {
    for (const fields of [flags,{bot:{bot:flags}}]) {
      assert.throws(() => apply(updated,undefined,{bots:[{...original,...fields}]}),/Invalid Orca bots list/)
      assert.equal(calls.some(args => args[1] === 'set'),false)
      assert.throws(() => apply({...updated,...fields}),/did not confirm/)
      assert.equal(calls.length,3)
      assert.throws(() => apply({ok:true},{bots:[{...updated,...fields}]}),/Invalid Orca bots list/)
      assert.deepEqual(calls.slice(3),[['bot','list']])
    }
    const installed = {agents:[{id:'antigravity',...flags}]}
    assert.throws(() => apply(updated,undefined,undefined,installed),/Invalid Orca installed agent/)
    assert.equal(calls.length,2)
  }
})

test('sync-orca checks every nested envelope around a single bot on preview, apply and readback', t => {
  const {apply,original,updated,rejectBotList} = botUpdateFixture(t,'antigravity')
  for (const fields of [
    {reachable:false}, {status:'denied'}, {ok:false}, {unreachable:true}, {unreachable:'lead'},
    {unreachable:[{}]}, {unreachable:['lead']}, {unreachable:[{bot:{name:'lead'}}]},
    {agent:'codex'}, {agent:' '}, {agent:12}, {defaultAgent:'codex'}, {defaultAgent:' '}, {defaultAgent:null}
  ]) {
    rejectBotList({ok:true,bot:{name:'lead',...fields},result:updated})
    rejectBotList({ok:true,bot:{name:'lead',bot:{bot:fields}},result:updated})
    rejectBotList({ok:true,result:{...updated,bot:{bot:fields}}})
  }
  rejectBotList({ok:true,agent:updated.agent,result:original},{ok:true,agent:original.agent,result:updated})
  rejectBotList({ok:true,defaultAgent:123,result:updated})
  assert.equal(apply({}, {ok:true,bot:{...updated,unreachable:['other']},result:updated}).status,'synced')
})

test('sync-orca validates every bot map entry and agent string before writing or confirming', t => {
  const {original,updated,rejectBotList} = botUpdateFixture(t,'antigravity')
  for (const entry of [{}, '', '   ', {agent:'  '}, {agent:123}, {agent:'codex',bot:{defaultAgent:'dsh'}}]) {
    rejectBotList({bots:{lead:entry}})
    rejectBotList({result:{lead:{agent:original.agent},other:entry}},{result:{lead:{agent:updated.agent},other:entry}})
  }
  for (const id of ['', '  ']) {
    rejectBotList({bots:{lead:original,[id]:'codex'}},{bots:{lead:updated,[id]:'codex'}})
  }
  rejectBotList({bots:[{name:'lead',agent:'   '}]})
})

test('sync-orca rejects padded bot names and agents on preview, apply and readback', t => {
  const {rejectBotList,apply,calls,updated} = botUpdateFixture(t,'antigravity')
  for (const agent of [' antigravity ', ' antigravity', 'antigravity\t', 'antigravity\n']) {
    rejectBotList({bots:[{name:'lead',agent}]})
    rejectBotList({result:{lead:agent}})
    rejectBotList({bots:{lead:{agent}}})
    rejectBotList({bots:[updated,{name:'other',agent}]})
    for (const fields of [{agent},{defaultAgent:agent}]) {
      rejectBotList({bot:fields,result:updated})
      rejectBotList({bots:[{...updated,bot:fields}]})
      assert.throws(() => apply({result:{...updated,bot:fields}}),/did not confirm/)
      assert.equal(calls.length,3)
    }
  }
  rejectBotList({bots:{' lead ':{agent:'antigravity'}}})
  for (const fields of [{name:' lead '},{botName:'lead '},{bot:' lead'}]) {
    rejectBotList({bots:[{...updated,...fields}]})
  }
})

test('sync-orca rejects padded installed agent IDs before any bot update', t => {
  const {adapter} = setup(t)
  updateConfig(config => {
    config.collaboration = {version:1,global:custom,workspaces:{}}
  })
  for (const agents of [
    [{id:'codex'},{id:' codex '}], ['codex',' codex '], {' codex ':{default:false}},
    {codex:{},' codex ':{default:false}}, ['codex','other '], [{id:'codex'},{id:' other'}]
  ]) {
    for (const flags of [[],['--apply']]) {
      const calls:string[][] = []
      assert.throws(() => execute(['sync-orca','--bot','lead',...flags],adapter,{},args => {
        calls.push(args)
        return args[0] === 'agent' ? {result:{agents}} : {bots:[{name:'lead',agent:'antigravity'}]}
      }),/Invalid Orca agents list/,JSON.stringify(agents))
      assert.deepEqual(calls,[['bot','list'],['agent','installed']])
    }
  }
})

test('sync-orca rejects malformed non-target bot rows even alongside an otherwise valid match', t => {
  const {original,updated,rejectBotList} = botUpdateFixture(t,'antigravity')
  for (const row of [
    {name:'other',agent:123}, {name:'other',agent:'   '}, {name:'other',ok:false},
    {name:' ',agent:'codex'}, {name:'lead',botName:'scholar',agent:'codex'},
    {name:'other',agent:'codex',bot:{bot:{agent:'dsh'}}},
    ...[{ok:false},{status:'denied'},{unreachable:true},{reachable:false},{botName:' '},{bot:' '},
      {defaultAgent:123},{defaultAgent:' '},{defaultAgent:'dsh'},{agent:' '},{agent:123}]
      .flatMap(fields => [{name:'other',agent:'codex',...fields},{name:'other',agent:'codex',bot:{bot:fields}}])
  ]) {
    rejectBotList({result:{bots:[original,row]}},{result:{bots:[updated,row]}})
  }
})

test('sync-orca validates all installed agent ids and a unique boolean default before any write', t => {
  const {apply,calls,updated} = botUpdateFixture(t,'antigravity')
  const valid = {id:'antigravity',default:true}
  for (const agents of [
    ...[123,null,{},false,'','  '].map(id => ['antigravity',{id,default:true}]),
    ...['true',1,null,{}].map(value => [valid,{id:'codex',default:value}]),
    [valid,{}], [valid,' '], [valid,{id:'codex',default:true}],
    {antigravity:valid,codex:{default:true}}, {antigravity:valid,other:123},
    {antigravity:valid,'':{}}, {antigravity:valid,'   ':{}}, {antigravity:valid,codex:{id:'other'}},
    {antigravity:valid,other:'other'}, [valid,{id:'antigravity'}], [valid,'other',{id:'other'}]
  ]) {
    assert.throws(() => apply(updated,undefined,undefined,{result:{agents}}),/Invalid Orca agents list/)
    assert.deepEqual(calls,[['bot','list'],['agent','installed']])
  }
  for (const agents of [[valid,{id:'other',ok:false}],{antigravity:valid,other:{ok:false}}]) {
    assert.throws(() => apply(updated,undefined,undefined,{result:{agents}}),/Invalid Orca installed agent: other/)
    assert.deepEqual(calls,[['bot','list'],['agent','installed']])
  }
  assert.throws(() => hostRows({agents:{id:' ',default:true}},'agents'),/Invalid Orca agents list/)
  assert.throws(() => hostRows({agents:{id:'codex',default:'true'}},'agents'),/Invalid Orca agents list/)
  assert.equal(apply(updated,undefined,undefined,{agents:[valid,{id:'codex',default:false}]}).status,'synced')
})

test('sync-orca accepts Orca 1.4.323 bot list and installed agent envelopes', t => {
  const {apply,calls,original,updated} = botUpdateFixture(t,'antigravity')
  const envelope = (result:object) => ({id:'rpc-id',ok:true,result,_meta:{runtimeId:'runtime-id'}})
  const list = (lead:typeof original) => envelope({bots:[
    {id:'lead-id',...lead,paused:false,linked:['GitHub'],specialty:'Engineering',chats:{count:8,home:true}},
    {id:'scholar-id',name:'scholar',agent:'antigravity',paused:false,linked:[],specialty:'Research',chats:{count:4,home:true}}
  ],unreachable:[]})
  const installed = envelope({agents:[
    {id:'codex',name:'Codex',default:false}, {id:'antigravity',name:'Antigravity',default:true},
    {id:'dsh',name:'DeepSeek Harness',default:false}
  ]})
  assert.equal(apply({},list(updated),list(original),installed).status,'synced')
  assert.deepEqual(calls.slice(3),[['bot','list']])
  assert.equal(apply({},undefined,list(updated),installed).status,'in_sync')
  assert.deepEqual(calls,[['bot','list'],['agent','installed']])
})

test('orcaCli preserves RPC metadata for callers but parses only the inner bot and agent maps', t => {
  const {cwd} = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const bots = {lead:{agent:'antigravity'},scholar:{agent:'antigravity'}}
  const agents = {antigravity:{default:true}}
  const rpcBots = {id:'rpc-uuid-1',ok:true,result:bots,_meta:{runtimeId:'r1'}}
  const rpcAgents = {id:'rpc-uuid-2',ok:true,result:agents,_meta:{}}
  writeFileSync(join(cwd,'bot'),'console.log(JSON.stringify(' + JSON.stringify(rpcBots) + '))')
  writeFileSync(join(cwd,'agent'),'console.log(JSON.stringify(' + JSON.stringify(rpcAgents) + '))')
  const botList = orcaCli(['bot','list'],cwd)
  const agentList = orcaCli(['agent','installed'],cwd)
  assert.deepEqual(botList,{...bots,id:rpcBots.id,ok:true,_meta:rpcBots._meta})
  assert.deepEqual(agentList,{...agents,id:rpcAgents.id,ok:true,_meta:{}})
  for (const report of [rpcBots,botList]) {
    assert.deepEqual(hostRows(report,'bots'),[{name:'lead',agent:'antigravity'},{name:'scholar',agent:'antigravity'}])
  }
  for (const report of [rpcAgents,agentList]) {
    assert.deepEqual(hostRows(report,'agents'),[{id:'antigravity',default:true}])
    assert.equal(checkAntigravityPreflight(() => report).ok,true)
  }
})

test('hostRows checks the retained outer envelope when Orca merges conflicting fields', t => {
  const {cwd} = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const updated = {name:'lead',agent:'antigravity'}
  for (const report of [
    {ok:true,name:'scholar',result:updated},
    {ok:true,bot:{name:'lead',reachable:false},result:updated},
    {ok:true,bot:{name:'lead',agent:'codex'},result:updated},
    {ok:true,unreachable:['lead'],result:{bots:[updated],unreachable:[]}},
    {ok:true,success:false,result:{bots:[updated],success:true}},
    {ok:true,reachable:false,result:{bots:[updated],reachable:true}},
    {ok:true,reachable:true,result:{bots:[updated],reachable:false}}
  ]) {
    writeFileSync(join(cwd,'bot'),'console.log(JSON.stringify(' + JSON.stringify(report) + '))')
    const merged = orcaCli(['bot','list'],cwd)
    const expected = report.success === false ? /Invalid Orca response/ : /Invalid Orca bots list/
    assert.throws(() => hostRows(merged,'bots',['lead']),expected)
  }
})

test('sync-orca skips disabled global collaboration even with a remembered leader', t => {
  const {adapter} = setup(t)
  updateConfig(config => {
    config.collaboration = {version:1,global:{...custom,enabled:false},workspaces:{}}
  })
  const result = execute(['sync-orca'],adapter,{},args => args[0] === 'agent'
    ? {agents:[{id:'antigravity',default:true}]} : {bots:[]}) as any
  assert.equal(result.globalDefaultAgent.current,'antigravity')
  assert.equal(result.globalDefaultAgent.desired,null)
  assert.equal(result.globalDefaultAgent.status,'skipped')
  assert.equal(result.globalDefaultAgent.writable,false)
})

test('plain status stdout remains byte-identical to f330e0c with and without JSON', t => {
  const {cwd} = setup(t)
  const run = (...args:string[]) => execFileSync(process.execPath,[
    resolve(import.meta.dirname,'../bin/orca-wf.mjs'),'status','--workspace',cwd,...args
  ],{cwd})
  const text = 'off | active 0 | pending reviews 0 | rework left 0 | frozen locks 0 | '
  assert.deepEqual(run(), Buffer.from(text + '\n'))
  assert.deepEqual(run('--json'), Buffer.from(JSON.stringify({
    mode:'off',active:0,pendingReviews:0,reworkRemaining:0,frozen:0,text,
    scope:'workspace',source:'default',collaborationSource:'default'
  }) + '\n'))
})

test('mode edits internal policy independently across global, workspace aliases and bots', t => {
  const {cwd,bin,run} = setup(t)
  const show = (...args:string[]) => JSON.parse(bin('mode','show',...args).stdout).collaboration
  const ws = ['--workspace',cwd], bot = ['--bot','lead']
  assert.equal(show(...ws).internalSubagents,'deny')
  run('mode','set','--global','--internal-subagents','ask')
  assert.deepEqual(show(...ws),{...presetProfile('team',false),internalSubagents:'ask',source:'global'})
  assert.deepEqual(show(...bot),{...presetProfile('team'),internalSubagents:'ask',source:'global'})
  updateConfig(config => {
    config.workspacePaths.ws = cwd
    config.workspacePaths.lead = 'lead-home'
    config.workspaceModes[cwd] = 'team'
    config.collaboration!.workspaces.ws = custom
  })
  run('mode','set','--workspace','ws','--internal-subagents','allow')
  assert.deepEqual(show(...ws),{...custom,internalSubagents:'allow',source:'workspace'})
  run('mode','set','duo',...bot,'--internal-subagents','deny')
  assert.deepEqual(show(...bot),{...presetProfile('duo'),source:'workspace'})
  run('mode','set',...bot,'--internal-subagents','ask')
  assert.equal(loadConfig().collaboration!.workspaces['lead-home'].internalSubagents,'ask')
  run('mode','set','off',...ws)
  assert.deepEqual(show(...ws),{...custom,enabled:false,internalSubagents:'allow',source:'workspace'})
  run('mode','set','team',...ws,'--internal-subagents','deny')
  assert.deepEqual(show(...ws),{...custom,source:'workspace'})
  run('mode','set','--global','--internal-subagents','deny')
  assert.equal(show('--bot','scholar').internalSubagents,'deny')
  assert.equal(show(...bot).internalSubagents,'ask')
  run('mode','set','team','--global','--internal-subagents','ask')
  const saved = loadConfig()
  assert.equal(saved.collaboration!.globalSaved,undefined)
  assert.deepEqual(saved.collaboration!.global,{...presetProfile('team'),internalSubagents:'ask'})
  assert.deepEqual([saved.defaultWorkspaceMode,saved.leadBotMode,saved.scholarBotMode],['team','team','team'])
  assert.equal(show(...ws).internalSubagents,'deny')
})

for (const mode of ['team','off'] as const) {
  test('policy-only edits by physical bot home preserve the bot default of ' + mode, t => {
    const {root,run} = setup(t)
    if (mode === 'off') updateConfig(config => {
      config.defaultWorkspaceMode = 'team'
      config.leadBotMode = config.scholarBotMode = 'off'
    })
    for (const bot of ['lead','scholar'] as const) {
      const home = workspaceKey(join(root,'.orca','bots',bot))
      const before = run('mode','show','--bot',bot) as any
      assert.equal(before.mode,mode)
      const saved = run('mode','set','--workspace',home,'--internal-subagents','ask') as any
      assert.equal(saved.mode,mode)
      for (const scope of [['--bot',bot],['--workspace',home]]) {
        const after = run('mode','show',...scope) as any
        assert.equal(after.mode,mode)
        assert.deepEqual(after.collaboration,{...before.collaboration,source:'workspace',internalSubagents:'ask'})
      }
      const config = loadConfig()
      assert.equal(config.botOverrides[bot],mode)
      assert.equal(config.workspaceModes[home],mode)
      assert.equal(config.defaultWorkspaceMode,mode === 'team' ? 'off' : 'team')
    }
  })
}

test('policy-only edits by path migrate mapped IDs without losing Duo settings or unrelated profiles', t => {
  const {cwd,child,run} = setup(t)
  const duo = {...presetProfile('duo'),roleModels:{dev:{model:'saved-model',effort:'high'}}}
  updateConfig(config => {
    config.workspacePaths = {empty:cwd,project:cwd,other:child}
    config.workspaceModes = {project:'duo',other:'team'}
    config.collaboration = {version:1,global:presetProfile('team',false),workspaces:{project:duo,other:custom}}
  })
  const before = run('mode','show','--workspace','project') as any
  assert.equal(before.mode,'duo')
  const saved = run('mode','set','--workspace',cwd,'--internal-subagents','allow') as any
  assert.equal(saved.mode,'duo')
  for (const id of [cwd,'project','empty']) {
    const after = run('mode','show','--workspace',id) as any
    assert.equal(after.mode,'duo')
    assert.deepEqual(after.collaboration,{...before.collaboration,internalSubagents:'allow'})
  }
  const config = loadConfig()
  assert.deepEqual(config.workspacePaths,{empty:cwd,project:cwd,other:child})
  assert.deepEqual(config.workspaceModes,{[cwd]:'duo',other:'team'})
  assert.deepEqual(config.collaboration!.workspaces,{[cwd]:{...duo,internalSubagents:'allow'},other:custom})
})

test('policy-only edits resolve mode and profile aliases independently and prefer canonical overrides', t => {
  const {cwd,run} = setup(t)
  updateConfig(config => {
    config.workspacePaths = {modeId:cwd,profileId:cwd}
    config.workspaceModes = {modeId:'team'}
    config.collaboration = {version:1,global:presetProfile('team',false),workspaces:{profileId:custom}}
  })
  run('mode','set','--workspace','modeId','--internal-subagents','ask')
  assert.deepEqual(loadConfig().collaboration!.workspaces,{[cwd]:{...custom,internalSubagents:'ask'}})
  updateConfig(config => {
    config.workspaceModes.modeId = 'duo'
    config.collaboration!.workspaces.profileId = presetProfile('duo')
  })
  run('mode','set','--workspace',cwd,'--internal-subagents','deny')
  assert.deepEqual(loadConfig().workspaceModes,{[cwd]:'team'})
  assert.deepEqual(loadConfig().collaboration!.workspaces,{[cwd]:custom})
})

test('policy-only edits distinguish omitted mode maps from deleted legacy overrides', t => {
  const {cwd,run} = setup(t)
  mkdirSync(runtimePaths().home,{recursive:true})
  const legacy = {workspacePaths:{project:cwd},defaultWorkspaceMode:'off',
    collaboration:{version:1,global:presetProfile('team',false),workspaces:{project:presetProfile('duo')}}}
  for (const mode of ['duo','off']) {
    writeFileSync(runtimePaths().config,JSON.stringify({...legacy,...(mode === 'off' && {workspaceModes:{}})}))
    run('mode','set','--workspace',cwd,'--internal-subagents','ask')
    assert.deepEqual(loadConfig().workspaceModes,{[cwd]:mode})
    assert.deepEqual(loadConfig().collaboration!.workspaces,{
      [cwd]:{...presetProfile('duo',mode !== 'off'),internalSubagents:'ask'}
    })
  }
})

test('mode writes restore omitted maps for every structured override and respect explicit deletions', t => {
  const {cwd,child,run} = setup(t)
  mkdirSync(runtimePaths().home,{recursive:true})
  const global = {...presetProfile('team'),internalSubagents:'allow'}
  const workspaces = {project:custom,[child]:presetProfile('duo',false),'bot:lead':presetProfile('duo'),scholar:custom}
  const seed = {workspacePaths:{project:cwd},collaboration:{version:1,global,workspaces}}
  for (const maps of [{}, {workspaceModes:{project:'off'}}, {botOverrides:{lead:'team'}}]) {
    for (const edit of [['--global','--internal-subagents','allow'], ['duo','--workspace','other']]) {
      writeFileSync(runtimePaths().config,JSON.stringify({...seed,...maps}))
      run('mode','set',...edit)
      const config = loadConfig()
      assert.deepEqual(config.collaboration!.workspaces,workspaces)
      assert.deepEqual(config.botOverrides,maps.botOverrides ?? {lead:'duo',scholar:'team'})
      assert.equal(config.workspaceModes.project,maps.workspaceModes ? 'off' : 'team')
      assert.equal(config.workspaceModes[child],maps.workspaceModes ? undefined : 'off')
      if (edit[0] === 'duo') assert.equal(config.workspaceModes.other,'duo')
    }
  }
})

test('seeding omitted bot modes prefers a physical home over a stale short alias', t => {
  const {root,run} = setup(t)
  const home = workspaceKey(join(root,'.orca','bots','lead'))
  mkdirSync(runtimePaths().home,{recursive:true})
  const workspaces = {lead:presetProfile('team'),[home]:presetProfile('duo',false)}
  writeFileSync(runtimePaths().config,JSON.stringify({collaboration:{version:1,global:presetProfile('team'),workspaces}}))
  run('mode','set','--bot','lead','--internal-subagents','deny')
  const config = loadConfig()
  assert.deepEqual(config.botOverrides,{lead:'off'})
  assert.deepEqual(config.collaboration!.workspaces,{[home]:workspaces[home]})
})

test('bot policy edits replace physical home overrides before the plugin discovers workspace paths', t => {
  const {root,run,bin} = setup(t)
  const guard = resolve(import.meta.dirname,'../../assets/agy-hooks/triad-local-guard/guard.mjs')
  for (const bot of ['lead','scholar'] as const) {
    const path = workspaceKey(join(root,'.orca','bots',bot))
    const home = ['--workspace',path], named = ['--bot',bot]
    const swarm = (cwd:string) => JSON.parse(execFileSync(process.execPath,[guard],{
      env:{...process.env,HOME:root,USERPROFILE:root,ORCA_BOT_NAME:bot},
      input:JSON.stringify({cwd,toolCall:{name:'swarm',args:{}}}),encoding:'utf8'
    })).decision
    run('mode','set','duo',...home,'--internal-subagents','allow')
    assert.equal(swarm(path),undefined)
    // A pre-migration disk file can contain a physical workspace with no ID mapping.
    updateConfig(config => {
      delete config.workspacePaths[bot]
      delete config.botOverrides[bot]
    })
    run('mode','set',...named,'--internal-subagents','deny')
    assert.equal(swarm(path),'deny')
    assert.equal(swarm(root),'deny')
    for (const scope of [named,home]) {
      const show = JSON.parse(bin('mode','show',...scope).stdout)
      assert.deepEqual([show.mode,show.collaboration.internalSubagents],['duo','deny'])
    }
    const config = loadConfig()
    assert.equal(config.workspacePaths[bot],path)
    assert.equal(config.botOverrides[bot],'duo')
    assert.equal(config.workspaceModes[path],'duo')
    for (const alias of [bot,'bot:' + bot]) {
      assert.equal(config.collaboration!.workspaces[alias],undefined)
      assert.equal(config.workspaceModes[alias],undefined)
    }
    run('mode','set',...home,'--internal-subagents','ask')
    assert.equal(swarm(root),'force_ask')
    assert.equal(JSON.parse(bin('mode','show',...named).stdout).collaboration.internalSubagents,'ask')
    run('mode','set','off',...named,'--internal-subagents','allow')
    assert.equal(swarm(path),undefined)
    assert.deepEqual(loadConfig().collaboration!.workspaces[path],{...presetProfile('duo',false),internalSubagents:'allow'})
  }
})

test('discovering a physical home preserves a custom policy profile created under a bot name', t => {
  const {root,run} = setup(t)
  const path = workspaceKey(join(root,'.orca','bots','lead'))
  updateConfig(config => {
    config.collaboration = {version:1,global:presetProfile('team',false),workspaces:{'bot:lead':custom}}
    config.botOverrides.lead = 'team'
  })
  run('mode','set','--bot','lead','--internal-subagents','allow')
  run('mode','set','--workspace',path,'--internal-subagents','deny')
  assert.deepEqual(loadConfig().collaboration!.workspaces,{[path]:custom})
  assert.deepEqual(loadConfig().workspaceModes,{[path]:'team'})
})

test('mode show and guard.mjs agree on unmapped physical bot homes and reverse workspace ID aliases', t => {
  const {root,cwd,bin} = setup(t)
  const guard = resolve(import.meta.dirname,'../../assets/agy-hooks/triad-local-guard/guard.mjs')
  const swarm = (dir:string, extra:Record<string,string> = {}) => JSON.parse(execFileSync(process.execPath,[guard],{
    env:{...process.env,HOME:root,USERPROFILE:root,...extra},
    input:JSON.stringify({cwd:dir,toolCall:{name:'swarm',args:{}}}),encoding:'utf8'
  })).decision
  const allow = {...presetProfile('team'),internalSubagents:'allow' as const}
  const deny = {...presetProfile('team'),internalSubagents:'deny' as const}

  // Case (a): global deny + unmapped physical ~/.orca/bots/lead override set to allow (no workspacePaths.lead)
  for (const bot of ['lead','scholar'] as const) {
    const botHome = workspaceKey(join(root,'.orca','bots',bot))
    updateConfig(config => {
      config.workspacePaths = {}
      config.workspaceModes = {}
      config.botOverrides = {}
      config.collaboration = {version:1,global:deny,workspaces:{[botHome]:allow}}
    })
    assert.equal(swarm(botHome),undefined)
    assert.equal(swarm(botHome,{ORCA_BOT_NAME:bot}),undefined)
    assert.equal(swarm(cwd,{ORCA_BOT_NAME:bot}),undefined)
    for (const args of [['--bot',bot],['--workspace',botHome]]) {
      const shown = JSON.parse(bin('mode','show',...args).stdout)
      assert.equal(shown.collaboration.internalSubagents,'allow',args.join(' '))
      assert.equal(shown.collaboration.source,'workspace',args.join(' '))
    }
    // Symmetric case: legacy 'bot:<name>' override queried by physical bot home without ORCA_BOT_NAME
    updateConfig(config => {
      config.collaboration = {version:1,global:deny,workspaces:{['bot:' + bot]:allow}}
    })
    assert.equal(swarm(botHome),undefined)
    assert.equal(JSON.parse(bin('mode','show','--workspace',botHome).stdout).collaboration.internalSubagents,'allow')
  }

  // Case (b): global deny + mapped ID workspacePaths[id] = physicalPath with override under ID
  const id = 'identity:wt2:parity-test'
  updateConfig(config => {
    config.workspacePaths = {[id]:cwd}
    config.workspaceModes = {[id]:'duo'}
    config.botOverrides = {}
    config.collaboration = {version:1,global:deny,workspaces:{[id]:{...presetProfile('duo'),internalSubagents:'allow'}}}
  })
  assert.equal(swarm(cwd),undefined)
  assert.equal(swarm(id),undefined)
  for (const target of [cwd,id]) {
    const shown = JSON.parse(bin('mode','show','--workspace',target).stdout)
    assert.equal(shown.mode,'duo',target)
    assert.equal(shown.source,'workspace',target)
    assert.equal(shown.collaboration.internalSubagents,'allow',target)
    assert.equal(shown.collaboration.source,'workspace',target)
  }
  // Canonical physical override still beats a stale mapped ID in both mode show and guard.mjs
  updateConfig(config => {
    config.workspaceModes[cwd] = 'team'
    config.collaboration!.workspaces[cwd] = deny
  })
  assert.equal(swarm(cwd),'deny')
  assert.equal(swarm(id),'deny')
  for (const target of [cwd,id]) {
    const shown = JSON.parse(bin('mode','show','--workspace',target).stdout)
    assert.equal(shown.mode,'team',target)
    assert.equal(shown.collaboration.internalSubagents,'deny',target)
  }

  // Round 5 cross-layer parity: canonical bot home beats stale lead / bot:lead, and opaque ID -> bot home agrees everywhere
  const ask = {...presetProfile('team'),internalSubagents:'ask' as const}
  const decisionOf = (p:string) => p === 'allow' ? undefined : p === 'ask' ? 'force_ask' : 'deny'
  const showEnv = (extra:Record<string,string>, ...args:string[]) => JSON.parse(spawnSync(
    process.execPath,[resolve(import.meta.dirname,'../bin/orca-wf.mjs'),'mode','show',...args,'--json'],
    {cwd,encoding:'utf8',env:{...process.env,HOME:root,USERPROFILE:root,...extra}}
  ).stdout).collaboration.internalSubagents
  const leadHome = workspaceKey(join(root,'.orca','bots','lead'))
  const botFolderId = 'folder:c624a82f-2448-43f4-95de-a0aea4e22942'
  const cases: { label:string; paths:Record<string,string>; workspaces:Record<string,ReturnType<typeof presetProfile>>; expected:'allow'|'ask'|'deny' }[] = [
    {
      label:'unmapped canonical bot home beats stale lead and bot:lead',
      paths:{}, workspaces:{[leadHome]:deny,'bot:lead':allow,lead:allow}, expected:'deny'
    },
    {
      label:'mapped canonical bot home beats opaque ID, bot:lead and lead',
      paths:{[botFolderId]:leadHome}, workspaces:{[leadHome]:deny,[botFolderId]:allow,'bot:lead':allow,lead:allow}, expected:'deny'
    },
    {
      label:'opaque ID mapped to bot home beats legacy bot:lead and lead',
      paths:{[botFolderId]:leadHome}, workspaces:{[botFolderId]:allow,'bot:lead':ask,lead:deny}, expected:'allow'
    },
    {
      label:'opaque ID mapped to bot home falls back to legacy bot:lead before bare lead',
      paths:{[botFolderId]:leadHome}, workspaces:{'bot:lead':ask,lead:allow}, expected:'ask'
    },
    {
      label:'opaque ID mapped to bot home falls back to legacy bare lead',
      paths:{[botFolderId]:leadHome}, workspaces:{lead:allow}, expected:'allow'
    }
  ]
  for (const scenario of cases) {
    updateConfig(config => {
      config.workspacePaths = {...scenario.paths}
      config.workspaceModes = {}
      config.botOverrides = {}
      config.collaboration = {version:1,global:scenario.expected === 'deny' ? allow : deny,workspaces:{...scenario.workspaces}}
    })
    const expectedDecision = decisionOf(scenario.expected)
    const probes: { tag:string; cli:string; guard:string|undefined }[] = [
      { tag:'--bot lead', cli:showEnv({},'--bot','lead'), guard:swarm(cwd,{ORCA_BOT_NAME:'lead'}) },
      { tag:'--workspace leadHome', cli:showEnv({},'--workspace',leadHome), guard:swarm(leadHome) },
      { tag:'--workspace lead', cli:showEnv({},'--workspace','lead'), guard:swarm('lead') },
      { tag:'--workspace bot:lead', cli:showEnv({},'--workspace','bot:lead'), guard:swarm('bot:lead') },
      { tag:'TRIAD_WF_WORKSPACE=lead', cli:showEnv({TRIAD_WF_WORKSPACE:'lead'}), guard:swarm(cwd,{TRIAD_WF_WORKSPACE:'lead'}) },
      { tag:'TRIAD_WF_WORKSPACE=bot:lead', cli:showEnv({TRIAD_WF_WORKSPACE:'bot:lead'}), guard:swarm(cwd,{TRIAD_WF_WORKSPACE:'bot:lead'}) }
    ]
    if (scenario.paths[botFolderId]) {
      probes.push(
        { tag:'--workspace botFolderId', cli:showEnv({},'--workspace',botFolderId), guard:swarm(botFolderId) },
        { tag:'TRIAD_WF_WORKSPACE=botFolderId', cli:showEnv({TRIAD_WF_WORKSPACE:botFolderId}), guard:swarm(cwd,{TRIAD_WF_WORKSPACE:botFolderId}) }
      )
    }
    for (const probe of probes) {
      assert.equal(probe.cli,scenario.expected,scenario.label + ' [cli ' + probe.tag + ']')
      assert.equal(probe.guard,expectedDecision,scenario.label + ' [guard ' + probe.tag + ']')
    }
  }
})

test('mode set migrates bot aliases in strict 3-phase priority order regardless of JSON key order', t => {
  const {root,cwd,run} = setup(t)
  const leadHome = workspaceKey(join(root,'.orca','bots','lead'))
  const folderId = 'folder:lead-priority-test'
  const allowDuo = {...presetProfile('duo'),internalSubagents:'allow' as const}
  const allowOff = {...presetProfile('duo',false),internalSubagents:'allow' as const}
  const customDeny = {...custom,internalSubagents:'deny' as const}

  // Phase 2 (mapped opaque ID) beats Phase 3 (bot:lead > lead) regardless of JSON key insertion order or selector.
  for (const order of [
    {lead:allowOff,'bot:lead':allowDuo,[folderId]:customDeny},
    {'bot:lead':allowDuo,lead:allowOff,[folderId]:customDeny},
    {[folderId]:customDeny,'bot:lead':allowDuo,lead:allowOff}
  ]) {
    for (const scope of [['--bot','lead'],['--workspace',folderId]]) {
      updateConfig(config => {
        config.workspacePaths = {[folderId]:leadHome}
        config.workspaceModes = {lead:'off','bot:lead':'duo',[folderId]:'team'}
        config.botOverrides = {}
        config.collaboration = {version:1,global:presetProfile('team'),workspaces:{...order}}
      })
      run('mode','set',...scope,'--internal-subagents','ask')
      const config = loadConfig()
      assert.deepEqual(config.collaboration!.workspaces,{[leadHome]:{...custom,internalSubagents:'ask'}},scope.join(' '))
      assert.deepEqual(config.workspaceModes,{[leadHome]:'team'},scope.join(' '))
      assert.equal(config.botOverrides.lead,'team',scope.join(' '))
      assert.equal(config.workspacePaths[folderId],leadHome,scope.join(' '))
      assert.equal(config.workspacePaths.lead,leadHome,scope.join(' '))
    }
  }

  // Phase 1 (canonical physical bot home) beats Phase 2 (mapped opaque ID) > bot:lead > lead even when lead comes first.
  updateConfig(config => {
    config.workspacePaths = {[folderId]:leadHome}
    config.workspaceModes = {lead:'off','bot:lead':'duo',[folderId]:'duo',[leadHome]:'team'}
    config.botOverrides = {}
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{
      lead:allowOff,'bot:lead':allowDuo,[folderId]:allowDuo,[leadHome]:customDeny
    }}
  })
  run('mode','set','--bot','lead','--internal-subagents','ask')
  assert.deepEqual(loadConfig().collaboration!.workspaces,{[leadHome]:{...custom,internalSubagents:'ask'}})
  assert.equal(loadConfig().botOverrides.lead,'team')

  // Phase 3 without a physical path: bot:lead beats bare lead even when bare lead appears first.
  updateConfig(config => {
    config.workspacePaths = {}
    config.workspaceModes = {lead:'duo','bot:lead':'team'}
    config.botOverrides = {}
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{lead:allowDuo,'bot:lead':customDeny}}
  })
  run('mode','set','--bot','lead','--internal-subagents','ask')
  assert.deepEqual(loadConfig().collaboration!.workspaces,{lead:{...custom,internalSubagents:'ask'}})
  assert.deepEqual(loadConfig().workspaceModes,{lead:'team'})
  assert.equal(loadConfig().botOverrides.lead,'team')

  // seedMissingModes also respects 3-phase bot priority when botOverrides is absent on disk.
  const {config:configFile} = runtimePaths()
  writeFileSync(configFile,JSON.stringify({
    workspacePaths:{[folderId]:leadHome},
    workspaceModes:{},
    collaboration:{version:1,global:presetProfile('team'),workspaces:{lead:allowDuo,'bot:lead':allowOff,[folderId]:customDeny}}
  }))
  run('mode','set','--workspace',cwd,'--internal-subagents','allow')
  assert.equal(loadConfig().botOverrides.lead,'team')

  // Round 8 regression: short bot aliases in workspacePaths[bot] / workspacePaths['bot:'+bot] must never delete or fail open over physical bot home.
  const badPathCases: Record<string,string>[] = [
    {lead:'lead'},
    {lead:'bot:lead'},
    {lead:' Bot:Lead '},
    {'bot:lead':'lead'},
    {'bot:lead':'bot:lead'}
  ]
  for (const badPaths of badPathCases) {
    const tag = JSON.stringify(badPaths)
    updateConfig(config => {
      config.workspacePaths = {...badPaths}
      config.workspaceModes = {lead:'off','bot:lead':'duo',[leadHome]:'team'}
      config.botOverrides = {}
      config.collaboration = {
        version:1,
        global:presetProfile('team'),
        workspaces:{lead:allowOff,'bot:lead':allowDuo,[leadHome]:customDeny}
      }
    })
    for (const selector of [['--bot','lead'],['--workspace','lead'],['--workspace','bot:lead'],['--workspace',leadHome]]) {
      const shown = run('mode','show',...selector,'--json') as {collaboration:{internalSubagents:string}}
      assert.equal(shown.collaboration.internalSubagents,'deny',tag + ' mode show ' + selector.join(' '))
    }
    run('mode','set','--bot','lead','--internal-subagents','ask')
    const after = loadConfig()
    assert.deepEqual(after.collaboration!.workspaces,{[leadHome]:{...custom,internalSubagents:'ask'}},tag + ' workspaces')
    assert.deepEqual(after.workspaceModes,{[leadHome]:'team'},tag + ' workspaceModes')
    assert.equal(after.botOverrides.lead,'team',tag + ' botOverrides')
    assert.equal(after.workspacePaths.lead,leadHome,tag + ' workspacePaths.lead')
  }
})

test('invalid internal policy, command and conflicting scopes leave no config', t => {
  const {run,cwd} = setup(t)
  for (const value of ['yes','ALLOW','true',' deny','allow ','']) {
    assert.throws(() => run('mode','set','team','--internal-subagents',value),/--internal-subagents/)
  }
  const policy = ['--internal-subagents','allow']
  for (const args of [['mode','set'],['mode','set','--global','--bot','lead',...policy],
    ['mode','set','--global','--workspace',cwd,...policy],['mode','set',...policy,...policy],
    ['mode','set','bad',...policy],['mode','show',...policy],['status',...policy]]) {
    assert.throws(() => run(...args))
  }
  assert.equal(existsSync(runtimePaths().config),false)
})

test('mode and status reject mixed scopes without writes and resolve bot and workspace independently', t => {
  const {bin,cwd} = setup(t)
  process.env.ORCA_BOT_NAME = 'scholar'
  const workspace = ['--workspace',cwd], bot = ['--bot','scholar']
  for (const args of [['mode','set','team'],['mode','show'],['status']]) {
    const result = bin(...args,...workspace,...bot)
    assert.equal(result.status,1)
    assert.match(JSON.parse(result.stdout).error,/--bot .*bot-level override.*--workspace .*workspace override/)
  }
  assert.equal(existsSync(runtimePaths().config),false)
  const run = (...args:string[]) => JSON.parse(bin(...args).stdout)
  assert.equal(run('mode','show',...workspace).source,'default')
  assert.equal(run('mode','set','duo',...bot).scope,'bot:scholar')
  assert.equal(run('mode','show',...workspace).mode,'off')
  assert.equal(run('mode','set','team',...workspace).source,'workspace')
  for (const args of [['mode','show'],['status','--full']]) {
    const ws = run(...args,...workspace)
    assert.deepEqual([ws.mode,ws.scope,ws.source],['team','workspace','workspace'])
    const target = run(...args,...bot)
    assert.deepEqual([target.mode,target.scope,target.source],['duo','bot:scholar','bot:scholar'])
  }
})

test('CLI reports scholar profile and audits exactly one successful launch after an Orca JSON refusal', t => {
  const {bin,cwd,state} = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const model = 'gemini-helium'
  const message = 'Agent antigravity model gemini-helium does not support effort xhigh.'
  updateConfig(config => {
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{
      'bot:scholar':{...custom,roleModels:{dev:{model,effort:'xhigh'}}}
    }}
  })
  const catalog = [{agent:'antigravity',models:[{id:model,efforts:['low','high','xhigh']}]}]
  writeFileSync(join(cwd,'agent'),'console.log(JSON.stringify(' + JSON.stringify({ok:true,result:catalog}) + '))')
  writeFileSync(join(cwd,'orchestration'),[
    "const effort = process.argv[process.argv.indexOf('--effort')+1]",
    "import {appendFileSync} from 'node:fs'",
    "appendFileSync('starts',effort + '\\n')",
    "if (effort === 'xhigh') {",
    '  console.log(JSON.stringify(' + JSON.stringify({ok:false,error:{code:'invalid_argument',message}}) + '))',
    '  process.exitCode = 1',
    "} else console.log(JSON.stringify({ok:true,result:{dispatchId:'d1',taskId:'t1'}}))"
  ].join('\n'))
  const args = ['dispatch','dev','--task','dev','--cwd',cwd,'--bot','scholar','--goal','work','--writable','src']
  const explicit = bin(...args,'--effort','xhigh')
  assert.equal(explicit.status,1)
  assert.match(JSON.parse(explicit.stdout).error,/invalid_argument.*does not support effort xhigh.*--effort low or high.*bot:scholar/)
  assert.deepEqual(state().locks,{})
  const saved = bin(...args)
  assert.equal(saved.status,0,saved.stdout)
  const result = JSON.parse(saved.stdout)
  assert.equal(result.collaborationSource,'bot:scholar')
  assert.equal(result.effort,'high')
  assert.deepEqual(result.effortFallback,{requested:'xhigh',applied:'high',reason:message,source:'bot:scholar'})
  assert.deepEqual(state().audit.map(row=>row.effortFallback),[result.effortFallback])
  assert.equal(readFileSync(join(cwd,'starts'),'utf8'),'xhigh\nxhigh\nhigh\n')
})

test('mode defaults, overrides, config profiles and explicit flags', t => {
  const {cwd,run,mode,start,calls,bin} = setup(t)
  for (const bot of ['lead','scholar']) {
    assert.equal(JSON.parse(bin('mode','show','--bot',bot).stdout).mode,'team')
    assert.equal(JSON.parse(bin('mode','set','duo','--bot',bot).stdout).mode,'duo')
  }
  assert.equal(JSON.parse(bin('mode').stdout).mode,'off')
  assert.throws(() => start('research','r'), /off/)
  mode('team')
  updateConfig(config => {
    config.profiles.research = {model:'test-default',effort:'high'}
    config.workspacePaths.ws = cwd
  })
  assert.equal((run('mode','show','--workspace','ws') as any).mode,'team')
  const research = start('research','r','--model','test-override','--item','2')
  assert.equal(research.effortSource,'profiles.research')
  assert.equal(research.agent,'dsh')
  assert.equal(flag(calls[0],'--model'),'test-override')
  assert.equal(flag(calls[0],'--effort'),'high')
  assert.equal(flag(calls[0],'--item'),'2')
  assert.match(flag(calls[0],'--spec')!,/READ-ONLY/)
  assert.equal(flag(calls[0],'--worktree'),'current')
})

test('non-Git exclusive lease, content digest and duo policy', t => {
  const {cwd,mode,dev,review,sub,run,state,calls,bin} = setup(t)
  assert.equal(gitRoot(cwd),undefined)
  mode('duo')
  const a = dev('dev','--delegation','required')
  assert.equal(a.delegation,'forbidden')
  assert.equal(a.agent,'dsh')
  assert.equal(a.baseline?.kind,'directory')
  assert.match(a.baseline!.sha256,/^[0-9a-f]{64}$/)
  assert.equal(state().locks[cwd],'dev')
  mkdirSync(join(cwd,'node_modules'))
  writeFileSync(join(cwd,'node_modules','ignored'),'a')
  assert.deepEqual(baseline(cwd),a.baseline)
  assert.throws(() => dev('b'), /lock/)
  assert.throws(() => review(),/duo/)
  assert.throws(() => sub(a.id),/forbidden/)
  const refused = bin('dispatch','sub-research','--parent-task',a.id,'--goal','read')
  assert.equal(refused.status,1)
  assert.match(JSON.parse(refused.stdout).error,/forbidden/)
  assert.equal(calls.length,1)
  run('accept',a.id)
  assert.deepEqual(state().locks,{})
  dev('b')
})

test('Git serial current, parallel child, exact independent review and parent authorization', t => {
  const {mode,cwd,init,child,dev,sub,calls,review,state,bin,verdict,run} = setup(t)
  init(cwd)
  init(child)
  mode('team')
  const first = dev()
  assert.equal(flag(calls[0],'--worktree'),'current')
  assert.equal(flag(calls[0],'--agent'),'codex')
  const second = dev('second','--name','test / name')
  assert.equal(flag(calls[1],'--worktree'),'new-child')
  assert.equal(flag(calls[1],'--name'),'test-name')
  assert.equal(second.cwd,child)
  const helper = sub(first.id)
  assert.equal(flag(calls[2],'--parent'),first.orcaTaskId)
  assert.equal(flag(calls[2],'--agent'),'dsh')
  assert.equal(flag(calls[2],'--worktree'),'current')
  assert.deepEqual(state().tasks.dev.children,[helper.id])
  const r = review('second')
  assert.equal(r.baseline?.kind,'git')
  assert.equal(flag(calls[3],'--worktree'),second.worktree)
  assert.equal(flag(calls[3],'--agent'),'codex')
  assert.ok(!calls[3].includes('--terminal'))
  assert.match(flag(calls[3],'--spec')!,/^\[triad-wf role=review delegation=helper-readonly READ-ONLY\]/)
  assert.throws(() => sub(r.id),/Only a dev/)
  assert.equal(bin('dispatch','sub-research','--parent-task',r.id,'--goal','read').status,1)
  assert.throws(() => sub('missing'), /Unknown/)
  verdict(r)
  run('accept','second')
})

for (const reason of ['--high-risk','--from-bot','--isolate']) {
  test('Git isolates first dev for ' + reason,t => {
    const {init,cwd,child,dev,mode,calls} = setup(t)
    init(cwd)
    init(child)
    mode('team')
    dev('first',reason)
    assert.equal(flag(calls[0],'--worktree'),'new-child')
  })
}

for (const surface of ['source','bundle']) for (const form of ['workspace','bot','implicit'])
test(surface + ' isolated ' + form + ' dispatch verifies the checkout independently of the launch scope', async t => {
  const {init,cwd,child,adapter,state,root} = setup(t)
  const bundle = '../../plugin/bundled/cli/src/commands.mjs'
  const command:typeof execute = surface === 'source' ? execute : (await import(bundle)).execute
  const run = (...args:string[]) => command(args,adapter,{},() => {throw new Error('Unexpected host call')})
  const sibling = workspaceKey(join(root,'child-sibling'))
  init(cwd)
  execFileSync('git',['-C',cwd,'worktree','add','--quiet','--orphan','-b','isolated',child])
  execFileSync('git',['-C',cwd,'worktree','add','--quiet','--orphan','-b','sibling',sibling])
  run('mode','set','team','--workspace',cwd)
  run('mode','set','team','--workspace',child)
  const flags = form === 'workspace' ? ['--workspace',cwd] : form === 'bot' ? ['--bot','lead'] : []
  const task = run('dispatch','dev','--task','isolated','--cwd',cwd,'--goal','Build it','--writable','src',
    '--isolate','--repo','repo',...flags) as Task
  assert.equal(task.workspace,cwd)
  assert.equal(task.collaborationWorkspaceId,form === 'workspace' ? cwd : undefined)
  assert.equal(task.collaborationBot,form === 'bot' ? 'lead' : undefined)
  assert.equal(task.cwd,child)
  const id = 'repo::'+child
  assert.equal(task.worktree,'id:'+id)
  const original = state()
  const subdir = join(child,'src')
  mkdirSync(subdir)
  for (const path of [cwd,child,sibling]) {
    const status = run('status','--tree','--active','--workspace',path,'--json') as {tasks:Task[];active:number}
    // The focused row and the worker's checkout ID can move independently.
    const focus = {workspaceId:'focused',key:path,displayName:'repo'}
    const inspect = (mapped:string,observations?:Awaited<ReturnType<typeof readActivity>>,current = original) => {
      const targets:Dispatch[] = []
      const data = buildWorkbenchData(current,loadConfig(),focus,[{id:'focused',path,name:'repo'},{id,path:mapped,name:'child'}],
        {mode:'team',profile:presetProfile('team'),liveAgents:[],observations,collect:r => targets.push(r)})
      return {...data,targets}
    }
    const {targets,runtimeCounts} = inspect(child)
    assert.deepEqual(status.tasks.map(t => t.id),path === cwd || path === child ? ['isolated'] : [])
    assert.deepEqual(targets.map(r => r.dispatchId),status.tasks.map(t => t.dispatchId))
    assert.equal(runtimeCounts.activeTasks,status.active)
    if (path === sibling) continue
    const report = (tree:unknown,extra = {}) => readActivity(targets,async dispatchId => ({ok:true,result:{
      worker:{dispatch:{id:dispatchId,taskId:task.orcaTaskId,worktree:tree},agentTerminalHandle:'term'},
      projection:{provider:{model:'running-model'},terminalState:'active',activity:'working',liveness:'live',...extra}
    }}))
    const live = await report({id,path:child})
    const running = inspect(child,live)
    assert.equal(running.hierarchy.blueprint.children[1].activeCount,1)
    assert.match(JSON.stringify(running.hierarchy.indicators),/running-model/)
    const followup = structuredClone(original)
    followup.tasks.isolated.dispatchId = 'next'
    const replaced = inspect(child,live,followup)
    assert.deepEqual(replaced.targets.map(r => r.dispatchId),['next'])
    assert.equal(replaced.hierarchy.blueprint.children[1].active,false)
    assert.equal(replaced.hierarchy.indicators?.dev.unknown,1)
    assert.doesNotMatch(JSON.stringify(replaced.hierarchy),/running-model/)
    const inSubdir = [{...targets[0],cwd:subdir}]
    for (const [reported,expected] of [[child,'running'],[root,'mismatch']] as const) {
      const observations = await readActivity(inSubdir,async dispatchId => ({
        dispatchId,taskId:task.orcaTaskId,terminal:'t',liveness:'live',activity:'working',terminalState:'active',
        worker:{dispatch:{worktreePath:reported}}
      }))
      assert.equal(observations.get(task.dispatchId)?.state,expected)
    }
    const pending = inspect(child,await report({id,path:child},{activity:'waiting'}))
    assert.equal(pending.hierarchy.indicators?.dev.pending,1)
    assert.equal(pending.hierarchy.blueprint.children[1].active,false)
    assert.equal(inspect(child,await report({id,path:child},{state:'stopped'})).runtimeCounts.activeTasks,0)
    for (const bad of [{id,path:sibling},{id:'other::'+child,path:child},{id:'repo::'+sibling},'path:'+cwd]) {
      const mismatch = inspect(child,await report(bad))
      assert.equal(mismatch.hierarchy.blueprint.children[1].active,false)
      assert.equal(mismatch.runtimeCounts.activeTasks,0)
      assert.doesNotMatch(JSON.stringify(mismatch.hierarchy),/running-model/)
    }
    for (const result of [inspect(sibling,live),inspect(sibling)]) {
      assert.deepEqual(result.targets,[])
      assert.equal(result.runtimeCounts.activeTasks,0)
    }
  }
  assert.deepEqual(state(),original)
})

test('latest linked pass required, drift both before result and before acceptance', t => {
  const {mode,dev,review,verdict,run,cwd,state} = setup(t)
  mode('team')
  dev()
  const accept = () => run('accept','dev')
  mode('duo')
  assert.throws(accept,/must pass/)
  mode('team')
  verdict(review(),'fail')
  assert.throws(accept,/must pass/)
  const r = review()
  mkdirSync(join(cwd,'src'))
  writeFileSync(join(cwd,'src','content'),'v1')
  assert.throws(() => verdict(r),/stale/)
  assert.equal(state().tasks[r.id].status,'stale')
  verdict(review())
  writeFileSync(join(cwd,'src','content'),'v2')
  assert.throws(accept,/stale/)
  verdict(review())
  const pending = review()
  assert.throws(accept,/must pass/)
  verdict(pending)
  accept()
  assert.deepEqual(state().locks,{})
})

test('Git review detects changes to already untracked content',t => {
  const {init,cwd,mode,dev,review,verdict,run} = setup(t)
  init(cwd)
  mode('team')
  dev()
  mkdirSync(join(cwd,'src'))
  writeFileSync(join(cwd,'src','untracked'),'a')
  verdict(review())
  writeFileSync(join(cwd,'src','untracked'),'b')
  assert.throws(() => run('accept','dev'),/stale/)
})

test('rework invalidates pass, sends twice, then opens one gate',t => {
  const {mode,dev,review,verdict,state,run,calls} = setup(t)
  mode('team')
  const d = dev()
  const r = review()
  verdict(r)
  const retry = () => run('rework',d.id,'--feedback','Fix','--criteria','Tests')
  retry()
  assert.equal(flag(calls.at(-1)!,'--to'),'dispatch:' + d.dispatchId)
  assert.equal(state().tasks[r.id].status,'stale')
  assert.throws(() => run('accept',d.id),/must pass/)
  retry()
  assert.throws(retry,/gate-42/)
  assert.throws(retry,/gate-42/)
  assert.equal(state().tasks.dev.reworkUsed,2)
  const reviewerPolls = calls.filter(c=>c[0]==='worker-show' && flag(c,'--dispatch')===r.dispatchId)
  assert.equal(reviewerPolls.length,5) // Manual verdict, then two checks per rework.
  assert.deepEqual(calls.filter(c=>!reviewerPolls.includes(c)).map(c => c[0]),
    ['worker-start','worker-start','worker-show','send','worker-show','send','gate-create'])
})

test('a binding review must be stopped before an unchanged dev can stop',t => {
  const {mode,dev,review,run,state,calls,cwd} = setup(t)
  mode('team')
  dev()
  const r = review()
  assert.throws(() => run('rework','dev','--feedback','Fix'), /orca-wf stop/)
  assert.equal(state().tasks[r.id].status,'active')
  assert.equal(state().tasks.dev.reworkUsed,0)
  assert.deepEqual(calls.map(args => args[0]),['worker-start','worker-start'])
  assert.throws(()=>run('stop','dev'),/pending review/)
  const checkpoint = () => run('checkpoint','--cwd',cwd,'--summary','Done')
  assert.throws(checkpoint,/Active/)
  run('stop',r.id)
  assert.equal(flag(calls.at(-1)!,'--dispatch'),r.dispatchId)
  run('stop','dev')
  checkpoint()
})

test('rework waits for older linked reviews even if the latest settled',t => {
  const {mode,dev,review,verdict,run,state} = setup(t)
  mode('team')
  dev()
  const older = review()
  assert.throws(review,/Active review/)
  verdict(older,'fail')
  verdict(review(),'fail')
  // Simulate an installation that already had overlapping reviewers.
  const saved = state()
  saved.tasks[older.id].status = 'active'
  delete saved.tasks[older.id].verdict
  writeFileSync(runtimePaths().state,JSON.stringify(saved))
  const retry = () => run('rework','dev','--feedback','Fix')
  assert.throws(retry, new RegExp('orca-wf stop ' + older.id))
  run('stop',older.id)
  retry()
  assert.equal(state().tasks.dev.reworkUsed,1)
  assert.equal(state().tasks[older.id].status,'stopped')
})

test('stop rejects conflicting evidence even if worker-show reports exit',t => {
  const {mode,dev,run,state,cwd,mock} = setup(t)
  mode('duo')
  dev()
  mock.liveness = 'exited'
  mock.stopReport = {observation:{liveness:'unverifiable'}}
  assert.throws(() => run('stop','dev'),/FROZEN/)
  assert.equal(state().locks[cwd],'dev')
})

test('bare stopped status freezes the workspace and blocks checkpoint without releasing the lease',t => {
  const {mode,dev,run,state,cwd,mock} = setup(t)
  mode('duo')
  dev()
  mock.stopReport = {status:'stopped'}
  mock.showReport = {status:'stopped'}
  assert.throws(() => run('stop','dev'),/FROZEN/)
  assert.equal(state().tasks.dev.status,'FROZEN')
  assert.deepEqual(state().frozen[cwd],['dev'])
  assert.equal(state().locks[cwd],'dev')
  assert.throws(() => run('checkpoint','--cwd',cwd,'--summary','Transfer'),/FROZEN/)
})

for (const liveness of [undefined,'pending','unknown','live','stopped']) {
  test('stop keeps lease without explicit exit evidence: ' + String(liveness),t => {
    const {mode,dev,run,state,cwd,mock} = setup(t)
    mode('duo')
    dev()
    mock.liveness = liveness
    assert.throws(() => run('stop','dev'), /FROZEN/)
    assert.equal(state().tasks.dev.status,'FROZEN')
    assert.deepEqual(state().frozen[cwd],['dev'])
    assert.equal(state().locks[cwd],'dev')
    assert.throws(() => run('checkpoint','--cwd',cwd,'--summary','Transfer'),/FROZEN/)
    assert.throws(() => dev('other'),/FROZEN/)
    const current = state().tasks.dev
    mock.showReport = {dispatchId:current.dispatchId,taskId:current.orcaTaskId,worktreeId:current.worktree.slice(3),state:'running',liveness:'live',followedBy:null}
    run('unfreeze','dev','--reason','Retry verification')
    mock.showReport = undefined
    assert.equal(state().locks[cwd],'dev')
    mock.liveness = 'exited'
    run('stop','dev')
    assert.deepEqual(state().locks,{})
  })
}

for (const unknown of [true,false]) test('freeze on ' + (unknown ? 'stop_unknown' : 'unverifiable') + ', audited recovery and checkpoint',t => {
  const {mode,dev,review,run,state,cwd,mock,start,calls} = setup(t)
  mode('duo')
  dev()
  const checkpoint = () => run('checkpoint','--cwd',cwd,'--summary','Done','--next','Check')
  assert.throws(checkpoint,/Active/)
  mock.stopUnknown = unknown
  if (!unknown) mock.liveness = 'unverifiable'
  assert.throws(() => run('stop','dev'),/FROZEN/)
  assert.deepEqual(calls.slice(-2).map(c => c[0]),['worker-stop','worker-show'])
  assert.equal(state().tasks.dev.status,'FROZEN')
  for (const fn of [checkpoint, () => dev('other'), () => start('research','r'), () => review(),
    () => run('accept','dev'), () => run('rework','dev','--feedback','fix')]) assert.throws(fn,/FROZEN/)
  assert.throws(() => run('unfreeze','dev'),/reason/)
  const current = state().tasks.dev
  mock.showReport = {dispatchId:current.dispatchId,taskId:current.orcaTaskId,worktreeId:current.worktree.slice(3),state:'running',liveness:'live',followedBy:null}
  run('unfreeze','dev','--reason','Verified')
  mock.showReport = undefined
  assert.equal(state().audit.at(-1)?.reason,'Verified')
  mock.liveness = 'exited'
  run('accept','dev')
  checkpoint()
  assert.match(readFileSync(join(cwd,'.handoff','handoff.md'),'utf8'),/Done[\s\S]+Check/)
  assert.ok((run('status') as any).text.length <= 300)
})

test('advisory lock refuses competing transactions',t => {
  const {mode,dev,calls} = setup(t)
  mode('team')
  writeFileSync(runtimePaths().state + '.lock','other')
  assert.throws(() => dev(),/Busy lock/)
  assert.deepEqual(calls,[])
})

test('review on a different worktree freezes both paths', t => {
  const {mock,mode,dev,review,run,state,cwd,child} = setup(t)
  mode('team')
  dev()
  mock.wrongTree = true
  assert.throws(() => review(),/not independent/)
  assert.throws(() => run('accept','dev'),/FROZEN/)
  assert.deepEqual(state().frozen[cwd],state().frozen[child])
})

test('explicit selector cannot dispatch into a frozen workspace',t => {
  const {cwd,child,mock,dev,mode,run,calls} = setup(t)
  mode('team')
  dev()
  mock.liveness = 'unverifiable'
  assert.throws(() => run('stop','dev'),/FROZEN/)
  run('mode','set','team','--workspace',child)
  assert.throws(() => run('dispatch','research','--task','r','--goal','Check','--cwd',child,
    '--worktree','path:' + cwd),/FROZEN/)
  assert.equal(calls.length,3)
})

for (const scenario of ['frozen path','lookup failed','missing target','conflicting ID']) {
  test('current is checked before worker-start with another cwd: ' + scenario,t => {
    const {cwd,child,mock,dev,mode,run,calls,state} = setup(t)
    mode('team')
    const frozen = dev()
    mock.liveness = 'unverifiable'
    assert.throws(() => run('stop','dev'),/FROZEN/)
    run('mode','set','team','--workspace',child)
    if (scenario === 'frozen path') mock.current = {worktree:{path:cwd}}
    if (scenario === 'missing target') mock.current = {}
    if (scenario === 'conflicting ID') mock.current = {path:child,worktreeId:frozen.worktree.slice(3)}
    const before = calls.length
    assert.throws(() => run('dispatch','research','--task','probe','--goal','Check',
      '--cwd',child,'--worktree','current'),/FROZEN/)
    assert.deepEqual(calls.slice(before),[['worktree','current']])
    assert.equal(state().tasks.probe,undefined)
  })
}

test('implicit current pins the verified coordinator path when another workspace is frozen',t => {
  const {child,mock,dev,mode,run,calls} = setup(t)
  mode('team')
  dev()
  mock.liveness = 'unknown'
  assert.throws(() => run('stop','dev'),/FROZEN/)
  run('mode','set','team','--workspace',child)
  mock.current = {worktree:{path:child,id:'repo::' + child}}
  run('dispatch','research','--task','safe','--goal','Check','--cwd',child)
  assert.deepEqual(calls.at(-2),['worktree','current'])
  assert.equal(flag(calls.at(-1)!,'--worktree'),'path:' + child)
})

test('CLI looks up current in the coordinator directory, outside the orchestration namespace',t => {
  const {cwd,child,mock,dev,mode,run,bin,state} = setup(t)
  mode('team')
  dev()
  mock.liveness = 'unknown'
  assert.throws(() => run('stop','dev'),/FROZEN/)
  run('mode','set','team','--workspace',child)
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(cwd,'worktree'),`
    if (process.argv.slice(2).join(' ') !== 'current --environment local --json') process.exit(2)
    console.log(JSON.stringify({ok:true,result:{selector:'path:' + process.cwd()}}))
  `)
  const result = bin('dispatch','research','--task','probe','--goal','Check','--cwd',child,'--worktree','current')
  assert.equal(result.status,1)
  assert.match(JSON.parse(result.stdout).error,/FROZEN workspace:/)
  assert.equal(state().tasks.probe,undefined)
})

test('unresolved selectors and frozen aliases are rejected before worker-start',t => {
  const {cwd,child,mock,dev,mode,run,calls,state} = setup(t)
  mode('team')
  const frozen = dev()
  mock.liveness = 'unverifiable'
  assert.throws(() => run('stop','dev'),/FROZEN/)
  run('mode','set','team','--workspace',child)
  updateConfig(c => { c.workspacePaths.alias = cwd })
  const launch = (selector:string) => run('dispatch','research','--task','r','--goal','Check',
    '--cwd',child,'--worktree',selector)
  const before = calls.length
  for (const selector of ['name:unresolved','branch:main','identity:unresolved','id:unknown',
    frozen.worktree, 'id:alias', 'alias', cwd, 'path:' + cwd, 'id:repo::' + cwd]) {
    assert.throws(() => launch(selector),/FROZEN/,selector)
    assert.equal(calls.length,before,selector)
    assert.equal(state().tasks.r,undefined)
  }
  launch('path:' + child)
  assert.equal(calls.length,before+1)
})

test('Git dev resolves existing worktree selectors before worker-start',t => {
  const {cwd,init,mode,dev,calls} = setup(t)
  init(cwd)
  mode('team')
  for (const selector of ['name:other','branch:foo','id:repo::relative']) {
    assert.throws(() => dev('dev','--worktree',selector),/path:<abs>.*id:<repo>::<abs>/,selector)
    assert.equal(calls.length,0)
  }
  updateConfig(c => { c.workspacePaths['name:other'] = cwd })
  assert.equal(dev('dev','--worktree','name:other').cwd,cwd)
})

test('Git isolation cannot bypass an unresolved explicit worktree selector',t => {
  const {cwd,init,mode,dev,calls} = setup(t)
  init(cwd)
  mode('team')
  const refused = (...flags:string[]) => {
    const before = calls.length
    assert.throws(()=>dev('other','--worktree','name:other',...flags),/Cannot resolve --worktree before launch/)
    assert.equal(calls.length,before)
  }
  refused('--isolate')
  refused('--high-risk')
  dev()
  refused()
})

test('a blocked verdict prevents acceptance and lock retirement', t => {
  const {dev,mode,review,verdict,run,state} = setup(t)
  mode('team')
  dev('dev','--delegation','forbidden')
  assert.throws(() => run('dispatch','sub-research','--parent-task','dev','--goal','help'),/forbidden/)
  verdict(review(),'blocked')
  assert.throws(() => run('accept','dev'),/must pass/)
  assert.throws(()=>run('stop','dev'),/pending review/)
  assert.equal(state().tasks.dev.status,'active')
  assert.equal(state().locks[state().tasks.dev.cwd],'dev')
})

test('executable override receives local JSON arguments and preserves literal goal text',t => {
  const {cwd,mode,bin,state} = setup(t)
  mode('team')
  // The adapter invokes "node orchestration ...", resolving this fixture from the worker cwd.
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(cwd,'orchestration'),`
    const args = process.argv.slice(2)
    if (args[0] !== 'worker-start' || args.slice(-3).join(' ') !== '--environment local --json' ||
        !args[args.indexOf('--spec')+1].includes('check "quoted" & $text')) process.exit(2)
    console.log(JSON.stringify({ok:true,result:{dispatchId:'d1',taskId:'t1'}}))
  `)
  const result = bin('dispatch','research','--task','research','--cwd',cwd,'--goal','check "quoted" & $text')
  assert.equal(result.status,0,result.stdout + result.stderr)
  assert.equal(JSON.parse(result.stdout).dispatchId,'d1')
  assert.equal(state().tasks.research.orcaTaskId,'t1')
})

test('worktree strings preserve IDs, drive paths and explicit non-overlapping bot targets',t => {
  const {cwd,child,dev,mode,init,mock,calls,run} = setup(t)
  const ids = {taskId:'task',dispatchId:'dispatch'}
  for (const prefix of ['','id:']) {
    const parsed = receipt({...ids,worktree:prefix + 'repo::' + child})
    assert.equal(parsed.path,child)
    assert.equal(parsed.worktreeId,'repo::' + child)
  }
  for (const prefix of ['','path:']) {
    const parsed = receipt({...ids,worktree:prefix + child})
    assert.equal(parsed.path,child)
    assert.equal(parsed.worktreeId,undefined)
  }
  assert.equal(selectorPath('id:repo::relative'),undefined)
  assert.equal(receipt({...ids,worktree:'id:opaque'}).path,undefined)
  init(cwd)
  init(child)
  mode('team')
  dev()
  mock.wrongTree = true
  const selector = 'id:repo::' + child
  const second = dev('second','--worktree',selector,'--from-bot')
  assert.equal(flag(calls.at(-1)!,'--worktree'),selector)
  assert.equal(second.cwd,child)
  // The fixture has just one child. Release it before simulating a new tree.
  run('stop',second.id)
  dev('third','--from-bot','--worktree','path:' + cwd)
  assert.equal(flag(calls.at(-1)!,'--worktree'),'new-child')
})

test('UTF-8 goal files use stdin for long specs on the real adapter',t => {
  const {cwd,mode,bin,root,state} = setup(t)
  mode('team')
  process.env.ORCA_CLI_COMMAND = process.execPath
  const path = join(root,'long goal.md')
  writeFileSync(path,'验证'.repeat(18000))
  writeFileSync(join(cwd,'orchestration'),[
    "const args = process.argv.slice(2)",
    "if (args[args.indexOf('--spec-file')+1] !== '-') process.exit(2)",
    "if (!process.getBuiltinModule('fs').readFileSync(0,'utf8').includes('验证'.repeat(18000))) process.exit(3)",
    "console.log(JSON.stringify({taskId:'t',dispatchId:'d'}))"
  ].join('\n'))
  const result = bin('dispatch','research','--task','file','--cwd',cwd,'--goal-file',path)
  assert.equal(result.status,0,result.stdout)
  assert.equal(state().tasks.file.goal,'验证'.repeat(18000))
})

test('Orca 1.4 exit evidence and contradictory reports', () => {
  for (const report of [{liveness:'exited'},{projection:{liveness:{verdict:'exited'}}},
    {observation:{status:'exited'}},{stage:'settled',terminalState:'released'},
    {dispatch:{state:'succeeded',terminalState:'released'}}]) assert.ok(exitConfirmed({},report))
  for (const report of [{ok:false},{error:'bad'},{release:'release_unknown'},{observation:{liveness:'live'}},
    {projection:{liveness:{verdict:'unknown'}}},{state:'running'}]) {
    assert.ok(!exitConfirmed(report,{liveness:'exited'}))
    assert.ok(!exitConfirmed({},{liveness:'exited',...report}))
  }
})

for (const released of [true,false]) test('settled reclaimable stop requires fresh release evidence ' + released,t => {
  const {mode,dev,mock,calls,run,state,cwd,adapter} = setup(t)
  mode('duo')
  const d = dev()
  const ids = {dispatchId:d.dispatchId,taskId:d.orcaTaskId,worktreeId:d.worktree.slice(3),followedBy:null}
  mock.stopReport = released ? {dispatchId:d.dispatchId,alreadySettled:true} : {ok:true}
  mock.showReport = {...ids,state:'succeeded',stage:'settled',liveness:'live',terminalState:'reclaimable'}
  const stop = () => execute(['stop','dev'], (args,dir) => {
    if (args[0] === 'worker-release') {
      calls.push(args)
      mock.showReport = {...ids,stage:'settled',state:'released',terminalState:'released',liveness:'exited'}
      return released ? {ok:true,release:{released:true,exitCode:0}} : {status:'release_unknown'}
    }
    return adapter(args,dir)
  })
  if (released) {
    stop()
    assert.deepEqual(state().locks,{})
    assert.equal(state().tasks.dev.status,'stopped')
  } else {
    assert.throws(stop,/FROZEN/)
    assert.equal(state().locks[cwd],'dev')
    run('sync')
  }
  const expected = ['worker-stop','worker-show','worker-show','worker-release']
  if (released) expected.push('worker-show','worker-show')
  assert.deepEqual(calls.slice(1).map(c => c[0]),expected)
})

test('live lifecycle evidence overrides projected exit in either response',() => {
  const exited = {projection:{liveness:{verdict:'exited'}}}
  for (const signal of [
    {terminalState:'active'},{stage:'input_accepted'},{state:'ready'},{state:'running'},
    {stage:'settled',terminalState:'released',liveness:'live'},
    {worker:{dispatch:{stage:'input_accepted'}}},{terminal:{state:'active'}},
    ...['live','running','active'].map(status=>({observation:{status}}))
  ]) {
    assert.equal(exitConfirmed({}, {...exited,...signal}),false,JSON.stringify(signal))
    assert.equal(exitConfirmed(signal,exited),false,JSON.stringify(signal))
  }
})

test('active worker activity contradicts projected exit in stop and show',() => {
  const exited = {projection:{liveness:{verdict:'exited'}}}
  for (const activity of ['working','running','active','starting','busy','pending','live']) {
    const signal = {worker:{dispatch:{observation:{activity}}}}
    assert.equal(exitConfirmed(signal,exited),false,activity)
    assert.equal(exitConfirmed({}, {...exited,...signal}),false,activity)
  }
  assert.equal(exitConfirmed({}, {...exited,activity:'idle'}),true)
})

for (const [failure,report] of Object.entries({
  throw:null, unknown:{release:{status:'release_unknown'}}, error:{error:'failed'}, exit:{exitCode:1},
  releaseExit:{release:{exitCode:1}}, releaseStatus:{release:{status:'failed'}},
  releaseState:{release:{state:'failed'}}, nestedState:{worker:{release:{state:'error'}}},
  nestedStatus:{worker:{dispatch:{status:'error'}}}, nestedFalse:{dispatch:{release:{released:false}}},
  nestedExit:{worker:{terminal:{exitCode:2}}}, nestedOk:{release:{ok:false}},
  nestedError:{release:{error:'failure'}}, nestedUnknown:{worker:{stop:{status:'stop_unknown'}}}
})) {
  test('release failure immediately freezes and keeps the lease: ' + failure,t => {
    const {mode,dev,mock,calls,state,cwd,adapter} = setup(t)
    mode('duo')
    const d = dev()
    mock.stopReport = {dispatchId:d.dispatchId,alreadySettled:true}
    mock.showReport = {dispatchId:d.dispatchId,taskId:d.orcaTaskId,worktreeId:d.worktree.slice(3),followedBy:null,
      stage:'settled',state:'succeeded',liveness:'live',terminalState:'reclaimable'}
    assert.throws(()=>execute(['stop','dev'],(args,dir)=>{
      if (args[0] !== 'worker-release') return adapter(args,dir)
      calls.push(args)
      mock.showReport = {liveness:'exited'}
      if (!report) throw Error('release_unknown from Orca')
      return report
    }),/FROZEN: .*worker-release/)
    assert.deepEqual(calls.slice(1).map(c=>c[0]),['worker-stop','worker-show','worker-show','worker-release'])
    assert.equal(state().tasks.dev.status,'FROZEN')
    assert.equal(state().locks[cwd],'dev')
    assert.match(state().audit.at(-1)!.reason,/worker-release/)
  })
}

test('sync is workspace-scoped, audited and restricted to active research',t => {
  const {mode,dev,start,sub,review,cwd,child,run,state,calls,mock} = setup(t)
  mode('team')
  dev()
  const research = start('research','research')
  const helper = sub('dev')
  const reviewer = review()
  assert.equal((run('sync','--workspace',child) as any).checked,0)
  assert.equal((execute(['sync'],() => {throw Error('offline')}) as any).synced,0)
  mock.showReport = {state:'stopped'}
  const result = run('sync','--workspace',cwd) as any
  assert.equal(result.checked,2)
  assert.equal(result.synced,2)
  assert.deepEqual(calls.filter(c => c[0] === 'worker-show').map(c=>c[2]),[research.dispatchId,helper.dispatchId])
  assert.equal(state().tasks[helper.id].status,'stopped')
  assert.equal(state().tasks[reviewer.id].status,'active')
  assert.equal(state().tasks.dev.status,'active')
  assert.deepEqual(state().audit.map(a => a.action),['sync','sync'])
})

test('status and checkpoint reconcile settled research but preserve frozen and live workers',t => {
  const {mode,start,cwd,run,state,mock,calls} = setup(t)
  mode('team')
  start('research','r')
  mock.showReport = {state:'running'}
  assert.equal((run('status') as any).active,1)
  mock.showReport = {stage:'settled',liveness:'live'}
  assert.equal((run('status') as any).active,0)
  start('research','r2')
  mock.showReport = {state:'failed'}
  run('checkpoint','--cwd',cwd,'--summary','Done')
  assert.equal(state().tasks.r2.status,'stopped')
  assert.match(state().tasks.r2.note!,/failed/)
  start('research','r3')
  mock.showReport = {}
  assert.throws(()=>run('stop','r3'),/FROZEN/)
  const count = calls.length
  run('status')
  assert.equal(calls.length,count)
  assert.equal(state().tasks.r3.status,'FROZEN')
})

test('DSH whitespace key needs a nonempty credential reference',t => {
  const {root} = setup(t)
  const env = {DSH_HOME:root,DEEPSEEK_API_KEY:' \t '}
  const keys = join(root,'.credentials.yaml')
  for (const ref of ['', '   ', '# comment', 'null', 'NULL  # comment', '~', "''", '"   "', "' ' # comment", '{}', '[]']) {
    writeFileSync(keys,'refs:\n  DEEPSEEK_API_KEY: ' + ref + '\n  OTHER: hidden\n')
    const result = checkDshPreflight(env)
    assert.equal(result.ok,false,JSON.stringify(ref))
    assert.doesNotMatch(JSON.stringify(result),/hidden/)
  }
  for (const ref of ['hidden', '"hidden#1" # comment', "'hidden'", 'hidden#2']) {
    writeFileSync(keys,'refs:\n  DEEPSEEK_API_KEY: ' + ref + '\n')
    const result = checkDshPreflight(env)
    assert.equal(result.ok,true)
    assert.doesNotMatch(JSON.stringify(result),/hidden/)
  }
})

test('DSH preflight handles route precedence, credential key sections and overrides',t => {
  const {root,mode,start,calls} = setup(t)
  const env = {DSH_HOME:join(root,'dsh')}
  const dir = join(env.DSH_HOME,'profiles','acp')
  mkdirSync(dir,{recursive:true})
  const patch = join(dir,'cordis.patch.yml')
  const keys = join(env.DSH_HOME,'.credentials.yaml')
  assert.equal(checkDshPreflight(env).ok,false)
  assert.equal(checkDshPreflight({...env,DEEPSEEK_API_KEY:' \t '}).ok,false)
  assert.equal(checkDshPreflight({...env,DEEPSEEK_API_KEY:'dummy'}).ok,true)
  writeFileSync(keys,'records:\n  DEEPSEEK_API_KEY: hidden\n')
  assert.equal(checkDshPreflight(env).ok,false)
  writeFileSync(keys,'refs:\n  DEEPSEEK_API_KEY: hidden\n')
  assert.ok(checkDshPreflight(env).ok)
  writeFileSync(patch,'- id: agent-default-model\n  provider: custom\n')
  assert.equal(checkDshPreflight(env).resolved,'custom')
  writeFileSync(patch,'- id: acp\n  config:\n    provider: deepseek-account\n- id: agent-default-model\n  provider: custom')
  assert.ok(!checkDshPreflight(env).ok)
  assert.ok(checkDshPreflight(env,'deepseek-official/x').ok)
  assert.ok(checkDshPreflight(env,'other/model').ok)
  mode('team')
  process.env.ORCA_WF_PREFLIGHT = '1'
  delete process.env.ORCA_WF_SKIP_PREFLIGHT
  assert.throws(()=>start('research','r','--model','deepseek-account/x'),/Preflight/)
  assert.equal(calls.length,0)
  process.env.ORCA_WF_SKIP_PREFLIGHT = '1'
  start('research','r','--model','deepseek-account/x')
  writeFileSync(keys,'records:\n  "deepseek-account-platform/default":\n    value: hidden')
  assert.ok(checkDshPreflight(env).ok)
  assert.doesNotMatch(JSON.stringify(checkDshPreflight(env)),/hidden/)
})

test('Codex preflight checks shadow, host siblings, configured MSIX and install locations',t => {
  const {root} = setup(t)
  const env = {CODEX_HOME:root,PATH:join(root,'bin'),LOCALAPPDATA:root}
  assert.ok(checkCodexPreflight(env).ok)
  if (process.platform !== 'win32') return
  for (const dir of ['.sandbox-bin','bin','Programs/OpenAI/Codex/bin','Microsoft/WindowsApps/OpenAI.Codex_2p2nqsd0c76g0','msix']) {
    const path = join(root,dir)
    mkdirSync(path,{recursive:true})
    const exe = join(path,'codex.exe')
    writeFileSync(exe,'')
    if (dir === 'msix') writeFileSync(join(root,'config.toml'),'CODEX_CLI_PATH = '+ JSON.stringify(exe))
    assert.equal(checkCodexPreflight(env).reason,dir === '.sandbox-bin' ? 'shadow' : 'missing-host')
    if (dir !== '.sandbox-bin') {
      writeFileSync(join(path,'codex-code-mode-host.exe'),'')
      assert.ok(checkCodexPreflight(env).ok)
    }
    rmSync(exe)
  }
})

test('duo enforces absolute whitelist boundaries, deletes and dirty bytes in non-Git directories',t => {
  const {mode,cwd,start,run,state} = setup(t)
  mode('duo')
  const src = join(cwd,'src')
  mkdirSync(src)
  mkdirSync(src + '2')
  writeFileSync(join(cwd,'prior'),'dirty')
  writeFileSync(join(cwd,'gone'),'old')
  start('dev','dev','--writable',src)
  writeFileSync(join(src,'ok'),'a')
  writeFileSync(join(src+'2','x'),'b')
  rmSync(join(cwd,'gone'))
  writeFileSync(join(cwd,'prior'),'more')
  assert.throws(()=>run('accept','dev'),/gone, prior, src2\/x/)
  assert.equal(state().tasks.dev.status,'active')
  rmSync(join(src+'2','x'))
  writeFileSync(join(cwd,'gone'),'old')
  writeFileSync(join(cwd,'prior'),'dirty')
  run('accept','dev')
  start('dev','escape','--writable','../outside')
  assert.throws(()=>run('accept','escape'),{message:'Writable path escapes workspace: ../outside'})
})

test('writable scope rejects parent segments even when the path resolves inside the workspace',t => {
  const {cwd,dev,mode} = setup(t)
  mode('duo')
  const task = dev()
  for (const entry of ['src/../other', cwd + '\\src\\..\\other', cwd + '/src/../other']) {
    assert.throws(()=>assertWritableScope({...task,writable:[entry]}),
      {message:'Writable path escapes workspace: ' + entry})
  }
})

test('non-Git bot home permits explicit external absolute writable paths but blocks local edits',t => {
  const {mode,cwd,child,start,run} = setup(t)
  mode('duo')
  const external = join(child,'cjc.md')
  start('dev','dev','--writable',external)
  writeFileSync(external,'allowed')
  const local = join(cwd,'accidental.md')
  writeFileSync(local,'blocked')
  assert.throws(()=>run('accept','dev'),/outside --writable scope: accidental\.md/)
  rmSync(local)
  run('accept','dev')
})

// Construct fixture snapshots using plumbing only, without user config or hooks.
function advanceHead(cwd: string) {
  const git = (...args:string[]) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim()
  git('add','-A')
  const tree = git('write-tree')
  const who = 'Fixture <fixture@example.invalid> 1234567890 +0000'
  const input = 'tree ' + tree + '\nauthor ' + who + '\ncommitter ' + who + '\n\nfixture\n'
  const id = execFileSync('git',['hash-object','-t','commit','-w','--stdin'],{cwd,input,encoding:'utf8'}).trim()
  git('update-ref','HEAD',id)
  return id
}

test('review detects unauthorized files committed in a newly initialized repository',t => {
  const {mode,cwd,init,dev,review,calls} = setup(t)
  mode('team')
  writeFileSync(join(cwd,'unchanged'),'original')
  const task = dev()
  init(cwd)
  writeFileSync(join(cwd,'outside'),'committed')
  advanceHead(cwd)
  assert.equal(execFileSync('git',['status','--porcelain'],{cwd,encoding:'utf8'}),'')
  assert.deepEqual(changedPathsSinceDev(task),['.git','outside'])
  assert.throws(()=>assertWritableScope({...task,writable:['outside']}),/outside --writable scope: \.git$/)
  assert.throws(()=>review(),/outside --writable scope: \.git, outside/)
  assert.equal(calls.length,1)
})

test('duo acceptance keeps paths relative to the original directory when a parent becomes Git',t => {
  const {cwd,init,run,state} = setup(t)
  const nested = join(cwd,'nested')
  mkdirSync(nested)
  run('mode','set','duo','--workspace',nested)
  run('dispatch','dev','--task','dev','--cwd',nested,'--goal','Build it','--writable','allowed')
  init(cwd)
  writeFileSync(join(nested,'allowed'),'committed')
  advanceHead(cwd)
  assert.throws(()=>run('accept','dev'),/outside --writable scope: \.git$/)
  assert.equal(state().tasks.dev.status,'active')
})

for (const selector of ['new-child','new-top-level']) {
  test('new Git tree rejects worker writes and HEAD changes before receipt: ' + selector,t => {
    const {mode,cwd,init,child,review,adapter,mock,calls} = setup(t)
    init(cwd)
    init(child)
    const parentHead = advanceHead(cwd)
    assert.equal(advanceHead(child),parentHead)
    writeFileSync(join(cwd,'parent-only'),'dirty parent')
    mode('team')
    mock.wrongTree = true
    const dev = execute(['dispatch','dev','--cwd',cwd,'--worktree',selector,'--task','dev',
      '--goal','test early changes','--writable','src'],(args,dir)=>{
      assert.equal(flag(args,'--worktree'),selector)
      writeFileSync(join(child,'committed'),'early')
      advanceHead(child)
      writeFileSync(join(child,'untracked'),'early')
      return adapter(args,dir)
    }) as Task
    assert.equal(dev.initialHead,parentHead)
    assert.deepEqual(dev.manifest,{})
    assert.throws(()=>review(),/outside --writable scope: committed, untracked/)
    assert.equal(calls.length,1)
  })
}

test('Git checks staged rename endpoints, deletes, dirty bytes, untracked siblings and HEAD movement',t => {
  const {mode,cwd,init,dev,review,calls} = setup(t)
  init(cwd)
  mkdirSync(join(cwd,'src'))
  mkdirSync(join(cwd,'src2'))
  for (const name of ['old name','deleted','changed']) writeFileSync(join(cwd,name),name)
  advanceHead(cwd)
  writeFileSync(join(cwd,'prior'),'original dirty')
  mode('team')
  const task = dev()
  assert.deepEqual(changedPathsSinceDev(task),[])
  execFileSync('git',['mv','old name','src/new'],{cwd})
  rmSync(join(cwd,'deleted'))
  writeFileSync(join(cwd,'changed'),'edit')
  writeFileSync(join(cwd,'prior'),'dirty again')
  writeFileSync(join(cwd,'src2/x'),'bad')
  assert.deepEqual(changedPathsSinceDev(task),['changed','deleted','old name','prior','src/new','src2/x'])
  assert.throws(()=>review(),/changed, deleted, old name, prior, src2\/x/)
  advanceHead(cwd)
  assert.throws(()=>review(),/changed, deleted, old name, prior, src2\/x/)
  assert.equal(calls.length,1)
})

for (const change of ['src/allowed','outside']) {
  test('review checks the final snapshot after preflight changes ' + change,t => {
    const {mode,dev,review,cwd,state,calls} = setup(t)
    mode('team')
    mkdirSync(join(cwd,'src'))
    // Inject a deterministic change after the initial scan, outside the lock.
    writeFileSync(join(cwd,'verify.cjs'),[
      "const fs = require('node:fs')",
      "if (fs.existsSync(process.env.ORCA_WF_HOME + '/state.json.lock')) process.exit(2)",
      "fs.writeFileSync(" + JSON.stringify(change) + ",'late change')"
    ].join('\n'))
    dev('dev','--verify-cmd','node verify.cjs')
    assert.throws(()=>review(),change === 'outside' ? /outside --writable scope/ : /drift during verification/)
    assert.equal(calls.length,1)
    assert.equal(state().tasks.dev.verifyResult?.ok,false)
    assert.equal(state().tasks.dev.latestReview,undefined)
  })
}

test('duo accept refuses drift between successful verification and lock reacquisition',t => {
  const {mode,cwd,dev,root,run,state} = setup(t)
  mode('duo')
  mkdirSync(join(cwd,'src'))
  writeFileSync(join(cwd,'verify.cjs'),"require('node:fs').writeFileSync('../finished','done')")
  dev('dev','--verify-cmd','node verify.cjs')
  const home = process.env.ORCA_WF_HOME
  let changed = false
  Object.defineProperty(process.env,'ORCA_WF_HOME',{enumerable:false,configurable:true,get() {
    if (!changed && existsSync(join(root,'finished'))) {
      changed = true
      assert.ok(!existsSync(join(home!,'state.json.lock')))
      writeFileSync(join(cwd,'src/late'),'after verification')
    }
    return home
  }})
  assert.throws(()=>run('accept','dev'),/drift during verification/)
  assert.equal(changed,true)
  assert.equal(state().tasks.dev.status,'active')
  assert.equal(state().tasks.dev.verifyResult?.ok,false)
})

test('verify runs outside state lock, reuses only unchanged passes and rechecks scope before accept',t => {
  const {mode,dev,cwd,review,verdict,run,state,root,start} = setup(t)
  mode('team')
  assert.throws(()=>start('research','r','--verify-cmd','echo nope'),/dispatch dev/)
  mkdirSync(join(cwd,'src'))
  writeFileSync(join(cwd,'verify.cjs'),[
    "const fs = require('node:fs')",
    "if (fs.existsSync(process.env.ORCA_WF_HOME + '/state.json.lock')) process.exit(2)",
    "fs.appendFileSync('../runs','x')",
    "console.log('x'.repeat(100000))",
    "console.log('end')"
  ].join('\n'))
  dev('dev','--verify-cmd','node verify.cjs')
  const checked = review()
  assert.equal(checked.baseline!.sha256,state().tasks.dev.verifyResult!.baselineSha)
  verdict(checked)
  assert.equal(state().tasks.dev.verifyResult?.ok,true)
  assert.ok(state().tasks.dev.verifyResult!.summary.length <= 4096)
  assert.match(state().tasks.dev.verifyResult!.summary,/end$/)
  writeFileSync(join(cwd,'src/x'),'new baseline')
  verdict(review())
  writeFileSync(join(cwd,'bad'),'bad')
  assert.throws(()=>run('accept','dev'),/outside --writable scope: bad/)
  rmSync(join(cwd,'bad'))
  run('accept','dev')
  assert.equal(readFileSync(join(root,'runs'),'utf8'),'xx')
})

for (const [script,reason] of [
  ["console.error('tail information'); process.exit(7)",/exit 7.*tail information/],
  ["require('node:fs').writeFileSync('bad','x'); process.exit(5)",/exit 5[\s\S]*outside --writable scope: bad/],
  ["require('node:fs').writeFileSync('bad','outside')",/outside --writable scope: bad/],
  ["require('node:fs').writeFileSync('src/file','inside')",/drift during verification/]
] as const) test('failed verification blocks review and records evidence: ' + reason,t => {
  const {mode,cwd,dev,review,state,calls} = setup(t)
  mode('team')
  mkdirSync(join(cwd,'src'))
  writeFileSync(join(cwd,'verify.cjs'),script)
  dev('dev','--verify-cmd','node verify.cjs')
  assert.throws(()=>review(),reason)
  assert.equal(calls.length,1)
  assert.equal(state().tasks.dev.verifyResult?.ok,false)
  assert.equal(state().tasks.dev.status,'active')
})

test('duo verifies before accept and retries failed commands',t => {
  const {mode,cwd,dev,run,state} = setup(t)
  mode('duo')
  mkdirSync(join(cwd,'src'))
  const file = join(cwd,'src','verify.cjs')
  writeFileSync(file,'process.exit(3)')
  dev('dev','--verify-cmd','node src/verify.cjs')
  assert.throws(()=>run('accept','dev'),/exit 3/)
  assert.equal(state().tasks.dev.verifyResult?.exitCode,3)
  writeFileSync(file,'process.exit(0)')
  run('accept','dev')
  assert.equal(state().tasks.dev.verifyResult?.ok,true)
})

test('legacy non-Git tasks omit unavailable history, legacy Git tasks check dirty paths',t => {
  const {mode,cwd,dev,init} = setup(t)
  mode('team')
  const legacy = dev()
  delete legacy.manifest
  writeFileSync(join(cwd,'outside'),'existing')
  assert.doesNotThrow(()=>assertWritableScope(legacy))
  assert.throws(()=>assertWritableScope({...legacy,writable:['../outside']}),/escapes workspace/)
  init(cwd)
  assert.throws(()=>assertWritableScope(legacy),/outside --writable scope: outside/)
})

const fence = (value: unknown) => '```ORCA_WF_REVIEW_JSON\n' + JSON.stringify(value) + '\n```'
const pass = fence({verdict:'pass',summary:'src/a:1 checked',checks:['unit tests']})
const fail = fence({verdict:'fail',summary:'src/a:2 unsafe',checks:['lint'],violations:['missing guard']})
const assistant = (text: string) => ({role:'assistant',blocks:[{type:'text',text}]})

test('review parser validates the final fence, trims strings and rejects contradictions',() => {
  assert.equal(parseReviewVerdict('pass'),undefined)
  assert.deepEqual(parseReviewVerdict(pass),{verdict:'pass',summary:'src/a:1 checked',checks:['unit tests'],violations:[]})
  assert.deepEqual(parseReviewVerdict(pass + '\n' + fail.replaceAll('\n','\r\n')),
    {verdict:'fail',summary:'src/a:2 unsafe',checks:['lint'],violations:['missing guard']})
  assert.deepEqual(parseReviewVerdict(fence({verdict:'blocked',summary:'  waiting  '})),
    {verdict:'blocked',summary:'waiting',checks:[],violations:[]})
  const valid = {verdict:'pass',summary:'ok'}
  for (const invalid of [null,[],42,{...valid,verdict:'PASS'},{...valid,verdict:'pass|fail|blocked'},
    {...valid,summary:1},{...valid,summary:'  '},{...valid,summary:'x'.repeat(4001)},
    ...[null,'ok',{},[2],[' ']].flatMap(bad => [{...valid,checks:bad},{...valid,violations:bad}])]) {
    assert.throws(() => parseReviewVerdict(pass + '\n' + fence(invalid)),/Invalid review/)
  }
  assert.throws(() => parseReviewVerdict(pass + '\n' + fence({...valid,violations:['bug']})),
    /Contradictory review verdict: pass with non-empty violations/)
  assert.throws(() => parseReviewVerdict(pass + '\n```ORCA_WF_REVIEW_JSON\n{\n```'),/Invalid JSON/)
})

test('review extraction trusts only assistant text and never falls back beyond malformed output',() => {
  const fake = [{role:'user',text:pass},{role:'system',content:pass},{role:'tool',text:pass},
    {role:'assistant',type:'tool-result',text:pass},{role:'assistant',type:'tool-call',content:pass},
    {...assistant(pass),blocks:[{type:'tool-call',text:pass},{type:'tool-result',text:pass}]}]
  assert.throws(() => extractReviewVerdict([{messages:fake}]),/Missing ORCA_WF_REVIEW_JSON block in review output/)
  const earlier = {transcript:{messages:[assistant(pass)]}}
  const latest = {messages:[...fake,{role:'assistant',blocks:[...assistant(pass).blocks,...assistant(fail).blocks]}]}
  assert.equal(extractReviewVerdict([earlier,latest]).verdict,'fail')
  assert.throws(() => extractReviewVerdict([earlier,latest,{messages:fake}]),/superseded.*--report-file/)
  for (const field of ['text','content']) {
    const extract = (text:string) => extractReviewVerdict([earlier,{messages:[{role:'assistant',[field]:text}]}])
    assert.equal(extract(fail).verdict,'fail')
    assert.throws(() => extract('```ORCA_WF_REVIEW_JSON\nbad\n```'),/Invalid JSON/)
    assert.throws(() => extract(fence({verdict:'pass'})),/summary/)
    assert.throws(() => extract('```ORCA_WF_REVIEW_JSON\nunfinished'),/Malformed/)
  }
})

test('worker-read follows cursors across transcript and message pages with bounded termination',t => {
  const {dev,review,mode,calls} = setup(t)
  mode('team')
  dev()
  const r = review()
  const spec = flag(calls.at(-1)!,'--spec')!
  assert.match(spec,/```ORCA_WF_REVIEW_JSON\n.*"pass\|fail\|blocked"/)
  assert.throws(() => parseReviewVerdict(spec),/Invalid review verdict/)
  const base = ['worker-read','--dispatch',r.dispatchId,'--source','auto','--limit','50']
  let n = 0
  const pages = readReviewPages((args,cwd) => {
    assert.equal(cwd,r.cwd)
    assert.deepEqual(args,n ? [...base,'--cursor','next'] : base)
    if (n++ === 0) return {transcript:{messages:[assistant(pass)]},cursor:'next'}
    return {messages:[assistant(fail)],cursor:'next',limited:false}
  },r)
  assert.equal(n,2)
  assert.equal(extractReviewVerdict(pages).verdict,'fail')
  assert.equal(readReviewPages(() => ({messages:[],cursor:'next'}),r).length,2)
  assert.equal(readReviewPages(() => ({messages:[assistant(pass)]}),r).length,1)
  assert.throws(() => readReviewPages(() => ({messages:[assistant(pass)],cursor:String(n++)}),r),/pagination limit \(200 pages\)/)
})

function finishFixture(t: TestContext, text = pass) {
  const f = setup(t)
  f.mode('team')
  const dev = f.dev()
  const review = f.review()
  const call: Adapter = (args,cwd) => {
    if (['worker-show','worker-read'].includes(args[0])) {
      assert.equal(existsSync(runtimePaths().state + '.lock'),false)
      assert.ok(flag(args,'--dispatch') === review.dispatchId || (args[0] === 'worker-show' && flag(args,'--dispatch') === dev.dispatchId))
      assert.equal(cwd,review.cwd)
    }
    if (args[0] === 'worker-read') {
      f.calls.push(args)
      return {transcript:{messages:[assistant(text)]}}
    }
    return f.adapter(args,cwd)
  }
  const finish = (...options:string[]) => execute(['finish',dev.id,...options],call) as any
  return {...f,dev,review,finish,call}
}

test('finish reads an idle settled review before Orca releases its live terminal',t => {
  const {mock,finish,calls} = finishFixture(t)
  const settled = {state:'succeeded',stage:'settled',liveness:'live',activity:'idle',terminalState:'reclaimable'}
  assert.equal(exitConfirmed({},settled),false)
  assert.equal(exitConfirmed({}, {...settled,observation:{status:'exited'}}),false)
  for (const signal of [
    {activity:'working'}, {terminalState:'active'}, {stage:'input_accepted'}, {state:'running'},
    {worker:{activity:'busy'}}, {liveness:'unknown'}
  ]) {
    mock.showReport = {...settled,...signal}
    assert.throws(() => finish(),/not settled yet/,JSON.stringify(signal))
  }
  assert.ok(!calls.some(args => args[0] === 'worker-read'))
  mock.showReport = settled
  assert.equal(finish().action,'accepted')
  assert.ok(!calls.some(args => args[0] === 'worker-release'))
})

for (const field of ['state','stage']) {
  test('finish rejects contradictory ' + field + '=unsettled before worker-read',t => {
    const {mock,finish,calls,state,review} = finishFixture(t)
    const conflict = {[field]:'unsettled'}
    for (const report of [
      {state:'succeeded',stage:'settled',liveness:'exited',...conflict},
      {stage:'settled',terminalState:'reclaimable',activity:'idle',liveness:'live',worker:{dispatch:conflict}}
    ]) {
      mock.showReport = report
      assert.throws(() => finish(),/not settled yet/)
    }
    assert.ok(!calls.some(args => args[0] === 'worker-read'))
    assert.equal(state().tasks[review.id].status,'active')
    assert.equal(state().tasks.dev.status,'active')
  })
}

test('finish requires settled, non-conflicting worker-show evidence even with a report file',t => {
  const {mock,finish,state,review,root,calls} = finishFixture(t)
  const file = join(root,'review.md')
  writeFileSync(file,pass)
  for (const report of [{},{state:'running'},{stage:'settled',liveness:'live'},
    {state:'succeeded',activity:'working'}]) {
    mock.showReport = report
    assert.throws(() => finish('--report-file',file),new RegExp('Review worker ' + review.id + ' is not settled yet'))
  }
  mock.showReport = {state:'succeeded',ok:false}
  assert.throws(() => finish('--report-file',file),/Orca worker-show failed/)
  assert.throws(() => execute(['finish','dev'],() => {throw Error('offline')}),/Orca worker-show failed.*offline/)
  mock.showReport = {state:'succeeded',stage:'settled',terminalState:'released'}
  writeFileSync(file,'no verdict')
  assert.throws(() => finish('--report-file',file),/Missing ORCA_WF_REVIEW_JSON/)
  assert.equal(state().tasks[review.id].status,'active')
  writeFileSync(file,'\uFEFF' + pass)
  assert.equal(finish('--report-file',file,'--review-task',review.id,'--note','approved').action,'accepted')
  assert.equal(state().tasks.dev.note,'approved')
  assert.ok(!calls.some(args => args[0] === 'worker-read'))
})

test('finish revalidates the latest active pair after off-lock worker reads',t => {
  const {call,run,state,review} = finishFixture(t)
  const next = () => {
    // Simulate an older CLI replacing the latest pointer while finish is reading.
    const saved = state()
    saved.tasks.next = {...saved.tasks[review.id],id:'next',dispatchId:'other',orcaTaskId:'replacement'}
    saved.tasks.dev.latestReview = 'next'
    saved.tasks.dev.children.push('next')
    writeFileSync(runtimePaths().state,JSON.stringify(saved))
  }
  assert.throws(() => execute(['finish','dev'],(args,cwd) => {
    if (args[0] === 'worker-read') next()
    return call(args,cwd)
  }),/stale independent review/)
  assert.throws(() => run('finish','dev','--review-task',review.id),/stale independent review/)
  assert.throws(() => run('finish',review.id),/Expected active dev/)
  assert.equal(state().tasks.dev.status,'active')
  assert.equal(state().tasks[review.id].status,'active')
  run('stop',state().tasks.dev.latestReview!)
  assert.throws(() => run('finish','dev'),/settled or stale/)
})

test('finish records review evidence, accepts and releases only the passing developer',t => {
  const {finish,state,review,cwd} = finishFixture(t)
  assert.equal(state().locks[cwd],'dev')
  const outcome = finish('--auto-rework')
  assert.equal(outcome.action,'accepted')
  assert.equal(outcome.reviewTask,review.id)
  assert.equal(outcome.status,'accepted')
  const {tasks,locks,audit} = state()
  assert.equal(tasks.dev.note,'src/a:1 checked')
  assert.equal(tasks.dev.status,'accepted')
  assert.equal(tasks[review.id].status,'completed')
  assert.equal(tasks[review.id].verdict,'pass')
  assert.deepEqual(tasks[review.id].checks,['unit tests'])
  assert.deepEqual(tasks[review.id].violations,[])
  assert.deepEqual(locks,{})
  assert.equal(audit.at(-1)?.action,'finish-accept')
  assert.equal(audit.at(-1)?.reason,outcome.summary)
  assert.throws(() => finish(),/Expected active dev/)
})

test('finish persists review staleness on workspace drift and retains the path lease',t => {
  const {cwd,finish,review,state} = finishFixture(t)
  writeFileSync(join(cwd,'src'),'changed')
  assert.throws(() => finish(),/Workspace drift: review is stale/)
  assert.equal(state().tasks[review.id].status,'stale')
  assert.equal(state().tasks.dev.status,'active')
  assert.equal(state().locks[cwd],'dev')
})

test('finish persists drift even when an unauthorized edit also fails verification preflight',t => {
  const {mode,dev,review,root,cwd,run,state} = setup(t)
  mode('team')
  dev('dev','--verify-cmd','echo checked')
  const r = review()
  writeFileSync(join(cwd,'outside'),'changed')
  const file = join(root,'review.md')
  writeFileSync(file,pass)
  assert.throws(() => run('finish','dev','--report-file',file),/Workspace drift: review is stale/)
  assert.equal(state().tasks[r.id].status,'stale')
  assert.equal(state().tasks.dev.status,'active')
})

test('finish rechecks writable scope on the reviewed baseline',t => {
  const {cwd,root,state,mode,dev,review,run} = setup(t)
  mode('team')
  dev()
  writeFileSync(join(cwd,'src'),'change')
  review()
  const file = join(root,'review.md')
  writeFileSync(file,pass)
  const finish = () => run('finish','dev','--report-file',file)
  const data = state()
  data.tasks.dev.writable = ['other']
  writeFileSync(runtimePaths().state,JSON.stringify(data))
  assert.throws(() => finish(),/outside --writable scope: src/)
  assert.equal(state().tasks.dev.status,'active')
})

for (const exit of [0,9]) {
  test('finish binds off-lock verification to the review baseline with exit ' + exit,t => {
    const {cwd,root,mode,state,dev,review,run} = setup(t)
    mode('team')
    writeFileSync(join(cwd,'verify.cjs'),[
      "const fs = require('node:fs')",
      "if (fs.existsSync(process.env.ORCA_WF_HOME + '/state.json.lock')) process.exit(2)",
      "fs.appendFileSync('../runs','x')",
      "if (fs.existsSync('../retry')) process.exit(" + exit + ")"
    ].join('\n'))
    dev('dev','--verify-cmd','node verify.cjs')
    const r = review()
    const data = state()
    delete data.tasks.dev.verifyResult // Simulate a review without a cached verification.
    writeFileSync(runtimePaths().state,JSON.stringify(data))
    const file = join(root,'review.md')
    writeFileSync(file,pass)
    writeFileSync(join(root,'retry'),'')
    const finish = () => run('finish','dev','--report-file',file)
    if (exit) assert.throws(finish,/Verification failed \(exit 9\)/)
    else finish()
    const {tasks,locks} = state()
    assert.equal(tasks.dev.status,exit ? 'active' : 'accepted')
    assert.equal(tasks.dev.verifyResult?.ok,!exit)
    assert.equal(tasks.dev.verifyResult?.baselineSha,r.baseline!.sha256)
    assert.equal(locks[cwd],exit ? 'dev' : undefined)
    assert.equal(readFileSync(join(root,'runs'),'utf8'),'xx')
  })
}

test('finish records fail without requesting rework by default',t => {
  const {finish,state,review,calls} = finishFixture(t,fail)
  const result = finish()
  assert.equal(result.action,'review-failed')
  assert.equal(result.reworkRemaining,2)
  assert.equal(state().tasks.dev.status,'active')
  assert.equal(state().tasks[review.id].status,'completed')
  assert.equal(state().tasks[review.id].verdict,'fail')
  assert.deepEqual(state().tasks[review.id].violations,['missing guard'])
  assert.equal(state().audit.at(-1)?.action,'finish-fail')
  assert.ok(!calls.some(args => args[0] === 'send'))
  assert.throws(() => finish('--auto-rework'),/settled or stale/)
})

test('finish auto-rework sends evidence to the developer and invalidates the failed review',t => {
  const {dev,review,finish,state,calls} = finishFixture(t,fail)
  const result = finish('--auto-rework')
  assert.equal(result.action,'rework-dispatched')
  assert.equal(result.verdict,'fail')
  assert.equal(result.reworkUsed,1)
  assert.equal(result.reworkRemaining,1)
  assert.equal(state().tasks.dev.reworkUsed,1)
  assert.equal(state().tasks[review.id].status,'stale')
  assert.equal(state().tasks[review.id].verdict,undefined)
  assert.equal(state().audit.at(-1)?.action,'finish-rework')
  const send = calls.at(-1)!
  assert.equal(flag(send,'--to'),'dispatch:' + dev.dispatchId)
  assert.equal(flag(send,'--type'),'handoff')
  assert.deepEqual(JSON.parse(flag(send,'--body')!.split('\n')[1]),state().tasks.dev.lastReworkPacket)
  assert.equal(state().tasks.dev.lastReworkPacket?.summary,'src/a:2 unsafe')
  assert.deepEqual(state().tasks.dev.lastReworkPacket?.violations,['missing guard'])
})

test('finish at the rework limit persists both the gate and failed review',t => {
  const {mode,dev,run,review,state,calls,root} = setup(t)
  mode('team')
  dev()
  for (let i = 0; i < 2; i++) run('rework','dev','--feedback','again')
  const r = review()
  const file = join(root,'review.md')
  writeFileSync(file,fail)
  assert.throws(() => run('finish','dev','--auto-rework','--report-file',file),/Rework limit reached. Human gate gate-42/)
  assert.equal(state().tasks.dev.gateId,'gate-42')
  assert.equal(state().tasks.dev.reworkUsed,2)
  assert.equal(state().tasks[r.id].status,'completed')
  assert.equal(state().tasks[r.id].verdict,'fail')
  assert.throws(() => run('rework','dev','--feedback','retry'),/gate-42/)
  assert.equal(calls.filter(args => args[0] === 'gate-create').length,1)
})

test('finish never accepts or reworks a blocked verdict',t => {
  const {finish,state,review,calls} = finishFixture(t,fence({verdict:'blocked',summary:'missing test data'}))
  assert.equal(finish('--auto-rework').action,'blocked')
  assert.equal(state().tasks.dev.status,'active')
  assert.equal(state().tasks.dev.reworkUsed,0)
  assert.equal(state().tasks[review.id].verdict,'blocked')
  assert.equal(state().audit.at(-1)?.action,'finish-blocked')
  assert.ok(!calls.some(args => ['send','gate-create'].includes(args[0])))
})

test('finish refuses a workspace frozen during the transcript read',t => {
  const {call,run,mock,cwd,state,review,start} = finishFixture(t)
  const concurrent = start('research','concurrent')
  assert.throws(() => execute(['finish','dev'],(args,dir) => {
    if (args[0] === 'worker-read') {
      mock.liveness = 'live'
      assert.throws(() => run('stop',concurrent.id),/FROZEN/)
    }
    return call(args,dir)
  }),/FROZEN workspace/)
  assert.equal(state().locks[cwd],'dev')
  assert.equal(state().tasks[review.id].status,'active')
  assert.throws(() => run('finish','dev'),/FROZEN workspace/)
})

test('finish CLI prints the action as text or a single JSON result',t => {
  const {cwd,mode,dev,review,bin} = setup(t)
  mode('team')
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(cwd,'orchestration'),[
    "const op = process.argv[2]",
    "if (op === 'worker-show') console.log(JSON.stringify({state:'succeeded'}))",
    "else if (op === 'worker-read') console.log(JSON.stringify(" + JSON.stringify({messages:[assistant(fail)]}) + "))",
    "else process.exit(1)"
  ].join('\n'))
  dev()
  const first = review()
  const plain = spawnSync(process.execPath,[resolve(import.meta.dirname,'../bin/orca-wf.mjs'),'finish','dev'],{cwd,encoding:'utf8'})
  assert.equal(plain.status,0,plain.stderr)
  assert.equal(plain.stdout.trim(),'dev review-failed (' + first.id + ') src/a:2 unsafe')
  const second = review()
  const json = bin('finish','dev')
  assert.equal(json.status,0,json.stdout)
  const result = JSON.parse(json.stdout)
  assert.equal(result.reviewTask,second.id)
  assert.equal(result.action,'review-failed')
  assert.deepEqual(result.violations,['missing guard'])
})

test('Orca limits fast queries to 10s and allows 60s for lifecycle commands unless overridden',t => {
  setup(t)
  delete process.env.ORCA_CLI_TIMEOUT_MS
  const reads = ['worker-show','worker-read','worktree']
  const lifecycle = ['worker-start','worker-stop','worker-release','send','gate-create']
  for (const op of reads) assert.equal(orcaTimeoutMs([op]),10000,op)
  for (const op of lifecycle) assert.equal(orcaTimeoutMs([op]),60000,op)
  process.env.ORCA_CLI_TIMEOUT_MS = '12345'
  for (const op of [...reads,...lifecycle]) assert.equal(orcaTimeoutMs([op]),12345,op)
  process.env.ORCA_CLI_TIMEOUT_MS = '0'
  assert.equal(orcaTimeoutMs(['worker-show']),10000)
  assert.equal(orcaTimeoutMs(['worker-start']),60000)
})

test('Orca timeout leaves research active and sync returns a bounded summary',t => {
  const {cwd,mode,start,bin,state} = setup(t)
  mode('team')
  start('research','pending')
  process.env.ORCA_CLI_COMMAND = process.execPath
  process.env.ORCA_CLI_TIMEOUT_MS = '100'
  writeFileSync(join(cwd,'orchestration'),"setTimeout(()=>console.log(JSON.stringify({state:'succeeded'})),2000)")
  const sync = bin('sync')
  assert.equal(sync.status,0,sync.stdout)
  const {errors,...summary} = JSON.parse(sync.stdout)
  assert.deepEqual(summary,{checked:1,synced:0,text:'Synced 0 of 1 research workers'})
  assert.match(errors[0],/worker-show failed.*timed out/)
  assert.equal(state().tasks.pending.status,'active')
})

const dshTuple = '["deepseek-account","deepseek-flash"]'

test('models reads Orca envelopes, limits agents and validates opaque choices', t => {
  const {adapter} = setup(t)
  const host = (args: string[]) => {
    assert.deepEqual(args, ['agent','models'])
    return { ok:true, result: [
      { agent:'antigravity', models:[{id:'neon',label:'Neon',isDefault:true}] },
      { agent:'codex', modelsDifferByWorkspace:true, models:[
        null, {id:' '}, {id:42}, {id:'astra',label:'Astra',description:'Example',isDefault:true,
          defaultEffort:'high',efforts:[null,{value:1},{value:'high',label:'High',description:'details'},{value:'high'}]},
        {id:'astra',label:'Duplicate'}
      ] },
      { agent:'dsh', models:[{id:dshTuple,label:'Flash'}] },
      { agent:'unrelated', models:[{id:'other'}] }, null
    ] }
  }
  const result = execute(['models','--json'],adapter,{},host) as any
  assert.ok(Number.isFinite(Date.parse(result.fetchedAt)))
  assert.deepEqual(Object.keys(result.agents), ['antigravity','codex','dsh'])
  assert.deepEqual(result.agents.codex, { agent:'codex', modelsDifferByWorkspace:true, models:[
    {id:'astra',label:'Astra',description:'Example',isDefault:true,defaultEffort:'high',efforts:[{value:'high',label:'High'}]}
  ] })
  assert.deepEqual(result.agents.dsh.models, [{id:dshTuple,label:'Flash',isDefault:false,efforts:[]}])
  assert.equal(result.agents.antigravity.models[0].label,'Neon')
  assert.throws(() => parse(['models','--agent','other']),/--agent/)
  assert.throws(() => parse(['models','--apply']),/Expected models/)
  assert.throws(() => parse(['dispatch','dev','--agent','codex']),/--agent/)
})

test('models falls back only for unsupported worktree flags and handles empty or partial catalogs', t => {
  const {adapter,cwd} = setup(t)
  const calls: string[][] = []
  const host = (args: string[]) => {
    calls.push(args)
    if (args.includes('--worktree')) throw new Error('Unknown option --worktree')
    return {ok:true,result:{agent:'dsh',models:[{id:dshTuple,label:'Flash'}]}}
  }
  const result = execute(['models','--agent','dsh','--workspace',cwd,'--json'],adapter,{},host) as any
  const base = ['agent','models','--agent','dsh']
  assert.deepEqual(calls, [[...base,'--worktree','path:'+cwd],base])
  assert.deepEqual(Object.keys(result.agents), ['dsh'])
  assert.equal(result.agents.dsh.models[0].id,dshTuple)
  assert.equal(result.agents.codex,undefined)
  assert.equal(result.agents.antigravity,undefined)
  const empty = execute(['models'],adapter,{},() => ({ok:true,result:[]})) as any
  assert.deepEqual(empty.agents.antigravity.models,[])
  const single = execute(['models','--agent','codex'],adapter,{},() => ({agent:'codex',models:[{id:'single'}]})) as any
  assert.deepEqual(Object.keys(single.agents), ['codex'])
  assert.equal(single.agents.codex.models[0].label,'single')
  assert.throws(() => execute(['models'],adapter,{},() => ({ok:false,error:'offline'})),/offline/)
})

test('dispatch uses per-role selections ahead of legacy defaults and below explicit flags', t => {
  const f = setup(t)
  f.mode('team')
  updateConfig(config => {
    config.profiles.dev = {model:'old-dev',effort:'low'}
    config.profiles.review = {model:'legacy-judge',effort:'low'}
    config.collaboration = {version:1,global:{...presetProfile('team'),roleModels:{
      dev:{model:'astra',effort:'high'}, review:{effort:'medium'}, research:{model:dshTuple,effort:'max'}
    }},workspaces:{}}
  })
  const verify = (task: Task, model: string, effort: string) => {
    assert.equal(task.collaborationSource,'global')
    assert.deepEqual([task.model,task.effort],[model,effort])
    const args = f.calls.filter(c => c[0] === 'worker-start').at(-1)!
    assert.deepEqual([flag(args,'--model'),flag(args,'--effort')],[model,effort])
  }
  verify(f.dev(),'astra','high')
  verify(f.sub('dev'),dshTuple,'max')
  verify(f.start('research','read'),dshTuple,'max')
  verify(f.start('research','override','--model','explicit','--effort','low'),'explicit','low')
  verify(f.start('research','one','--effort','low'),dshTuple,'low')
  writeFileSync(join(f.cwd,'src'),'changed')
  verify(f.review(),'legacy-judge','medium')
})

test('DSH preflight recognizes tuple providers and falls back on malformed tuples', t => {
  const {root} = setup(t)
  const env = {DSH_HOME:join(root,'dsh')}
  const check = (model: string) => checkDshPreflight(env,model)
  assert.equal(check(' '+dshTuple+' ').resolved,'deepseek-account')
  assert.equal(check(dshTuple).ok,false)
  assert.equal(check('deepseek-account/flash').resolved,'deepseek-account')
  for (const bad of ['[','["deepseek-account"]','["deepseek-account"," "]','["x/y","z"]',
    '["deepseek-account",0]','["deepseek-account","a","b"]']) {
    assert.equal(check(bad).resolved,'deepseek-official')
  }
  mkdirSync(env.DSH_HOME)
  writeFileSync(join(env.DSH_HOME,'.credentials.yaml'),'records:\n  deepseek-account-platform/default: {}\n')
  assert.equal(check(dshTuple).ok,true)
})

test('guarded sync-orca forwards only explicit leader options for a drifting bot', t => {
  const {adapter} = setup(t)
  const calls:string[][] = []
  const host = (args:string[]) => {
    calls.push(args)
    if (args[0] === 'agent') return {agents:[{id:'codex'}]}
    if (args[1] === 'list') return {bots:[{name:'lead',agent:'antigravity'}]}
    return {bot:{name:'lead',agent:'codex'}}
  }
  for (const leader of [{model:'astra',effort:'high'},{model:'fast'},{effort:'low'},{}]) {
    updateConfig(config => {
      config.collaboration = {version:1,global:presetProfile('team'),workspaces:{
        'bot:lead':{...custom,roleModels:{leader,dev:{model:'unrelated'}}}
      }}
    })
    execute(['sync-orca','--bot','lead','--apply','--expected-current','antigravity','--expected-desired','codex',
      ...(leader.model ? ['--expected-model',leader.model] : []),...(leader.effort ? ['--expected-effort',leader.effort] : [])],
      adapter,{},host)
    assert.deepEqual(calls.at(-1),['bot','set','--bot','lead','--agent','codex',
      ...(leader.model ? ['--model',leader.model] : []),...(leader.effort ? ['--effort',leader.effort] : [])])
  }
})

test('dispatch passes ordered local and native dependencies to Orca exactly once', t => {
  const f = setup(t)
  f.mode('team')
  f.start('research','a')
  const state = f.state()
  state.tasks.a.orcaTaskId = 'task_one'
  state.tasks.task_bad = {...state.tasks.a,id:'task_bad',orcaTaskId:'  '}
  writeFileSync(runtimePaths().state,JSON.stringify(state))
  const task = f.dev('dev','--deps',' a , task_two,task_one','--deps','a,task_three')
  assert.deepEqual(task.deps,['a','task_two','task_one','task_three'])
  assert.deepEqual(f.state().tasks.dev.orcaDeps,['task_one','task_two','task_three'])
  assert.equal(flag(f.calls.at(-1)!,'--deps'),'["task_one","task_two","task_three"]')
  for (const value of ['',' ','a,',',a','a,  ,a']) assert.throws(() => f.start('research','b','--deps',value),/deps/)
  assert.throws(() => f.start('research','b','--deps','b'),/itself/)
  assert.throws(() => f.start('research','b','--deps','task_bad'),/orcaTaskId/)
  assert.throws(() => f.start('research','b','--deps','absent'),/Unknown dependency task: absent/)
  assert.throws(() => f.run('status','--deps','a'),/--deps requires dispatch/)
  assert.equal(f.calls.length,2)
})

test('effort-only launches use the marked default or first opaque model and reject unavailable catalogs', t => {
  const f = setup(t)
  f.mode('team')
  updateConfig(config => {config.collaboration = {version:1,global:{
    ...presetProfile('team'),roleModels:{research:{effort:'high'}}},workspaces:{}}})
  const start = (id:string,host:typeof orcaCli) => execute(['dispatch','research','--task',id,'--cwd',f.cwd,'--goal','read'],
    f.adapter,{},host) as Task
  const task = start('read',args => {
    assert.deepEqual(args,['agent','models','--agent','dsh','--worktree','path:'+f.cwd])
    return {ok:true,result:[{agent:'dsh',models:[{id:'first'},{id:dshTuple,isDefault:true}]}]}
  })
  assert.equal(task.model,dshTuple)
  assert.equal(f.state().tasks.read.model,dshTuple)
  assert.equal(flag(f.calls[0],'--model'),dshTuple)
  assert.equal(flag(f.calls[0],'--effort'),'high')
  assert.equal(start('first',() => ({agent:'dsh',models:[{id:'one'}]})).model,'one')
  for (const host of [() => ({agent:'dsh',models:[]}),() => {throw new Error('offline')}]) {
    assert.throws(() => start('none',host),/Cannot use --effort "high" for agent "dsh" without --model/)
  }
  assert.equal(f.calls.length,2)
})

for (const scenario of ['explicit','auto','unregistered','offline','ambiguous']) {
  test('new-child repo selector · ' + scenario,t => {
    const f = setup(t)
    f.init(f.cwd)
    f.init(f.child)
    const sub = join(f.cwd,'src')
    mkdirSync(sub)
    f.run('mode','set','team','--workspace',sub)
    const path = (process.platform === 'win32' ? f.cwd.toUpperCase() : f.cwd).replaceAll('\\','/') + '/'
    const git = {id:'project',path,kind:'git'}
    const repos = [{...git,id:'parent',kind:'folder',path:f.root},{...git,id:'folder',kind:'folder'},
      {...git,id:'other',path:sub}]
    if (scenario !== 'unregistered') repos.push(git,git)
    if (scenario === 'ambiguous') repos.push({...git,id:'duplicate'})
    const calls:string[][] = []
    const host:typeof orcaCli = args => {
      calls.push(args)
      if (scenario === 'offline') throw new Error('offline')
      return {ok:true,result:{repos}}
    }
    const start = () => execute(['dispatch','dev','--task','dev','--cwd',sub,'--goal','write','--writable','src',
      ...(scenario === 'explicit' ? ['--worktree','new-child','--repo','id:selected'] : ['--from-bot'])],f.adapter,{},host)
    if (scenario === 'ambiguous') {
      assert.throws(start,/Ambiguous.*--repo/)
      assert.equal(f.calls.length,0)
    } else {
      start()
      assert.equal(flag(f.calls[0],'--worktree'),'new-child')
      assert.equal(flag(f.calls[0],'--repo'),scenario === 'explicit' ? 'id:selected' : scenario === 'auto' ? 'id:project' : undefined)
    }
    assert.deepEqual(calls,scenario === 'explicit' ? [] : [['repo','list']])
  })
}

test('repo options and list responses reject invalid scope, malformed rows and negative envelopes', t => {
  const f = setup(t)
  f.mode('team')
  assert.throws(() => f.dev('dev','--repo','id:project'),/--repo can only/)
  assert.throws(() => f.run('status','--repo','x'),/--repo requires dispatch/)
  for (const value of ['',' x','x ']) assert.throws(() => f.dev('dev','--repo',value),/--repo/)
  assert.equal(resolveOrcaRepoForCwd(f.cwd,() => assert.fail('outside Git')),undefined)
  const git = {id:'test',kind:'git',path:f.cwd}
  for (const response of [{ok:false,repos:[]},{status:'denied',result:{repos:[]}},{repos:{}},
    {repos:[null]},{repos:[{...git,id:' x'}]},{repos:[{...git,path:' '}]},{repos:[{...git,kind:1}]}]) {
    assert.throws(() => listOrcaRepos(() => response))
  }
})


test('recipes lists deterministic, read-only layers and finds project overrides from a Git subdirectory', t => {
  const f = setup(t)
  f.init(f.cwd)
  const dir = join(f.cwd,'src')
  mkdirSync(dir)
  const catalog = () => JSON.parse(f.bin('recipes','--cwd',dir).stdout)
  const {sources,recipes} = catalog()
  assert.deepEqual(recipes.map((r:any) => r.name),['ccfa-skill','node-cli','orca-plugin'])
  assert.ok(recipes.every((r:any) => r.source === 'builtin' && r.criteria.includes('Stage 2') && r.maxRework === 2))
  assert.equal(recipes[0].delegation,'forbidden')
  assert.equal(recipes[2].verifyCmd,'npm run test:plugin')
  assert.equal(sources.global,join(runtimePaths().home,'recipes.json'))
  assert.equal(sources.project,join(f.cwd,'.orca-workflow','recipes.json'))
  assert.equal(existsSync(runtimePaths().home),false)
  mkdirSync(runtimePaths().home)
  mkdirSync(join(f.cwd,'.orca-workflow'))
  writeFileSync(sources.global,JSON.stringify({recipes:{'node-cli':{description:'global'},extra:{description:'extra'}}}))
  assert.equal(catalog().recipes.find((r:any) => r.name === 'node-cli').source,'global')
  writeFileSync(sources.project,JSON.stringify({recipes:{'node-cli':{description:'project'}}}))
  assert.deepEqual(catalog().recipes.find((r:any) => r.name === 'node-cli'),
    {name:'node-cli',description:'project',source:'project',sourcePath:sources.project})
  assert.equal(catalog().recipes.find((r:any) => r.name === 'extra').sourcePath,sources.global)
  assert.match((f.run('recipes','--cwd',dir) as any).text,/node-cli\s+project\s+project/)
  assert.equal(existsSync(runtimePaths().state),false)
})

test('recipe files fail closed with path and offending field for malformed schemas', t => {
  const f = setup(t)
  const home = runtimePaths().home
  mkdirSync(home)
  const file = join(home,'recipes.json')
  const check = (raw:string,field:string) => {
    writeFileSync(file,raw)
    assert.throws(() => f.run('recipes','--cwd',f.cwd), (error:Error) =>
      error.message.includes(file) && error.message.includes(field),raw)
  }
  check('{','SyntaxError')
  for (const raw of ['null','{}','[]','{"recipes":[]}','{"recipes":null}']) check(raw,'recipes')
  check('{"recipes":{},"bad":true}','bad')
  for (const name of ['__proto__','constructor','prototype','bad name',' x','x ','','a'.repeat(65)]) {
    check(JSON.stringify({recipes:{[name]:{description:'x'}}}),'invalid recipe name')
  }
  check('{"recipes":{"x":{"description":"x","__proto__":{}}}}','__proto__')
  check('{"recipes":{"x":{}}}','description')
  for (const [field,values] of Object.entries({unknown:[1],description:[1,' '],writable:[[],[''],[' a'],[3],'src'],
    verifyCmd:[1,' '],criteria:['',false],delegation:['never'],maxRework:[-1,1.5,'2'],escalate:[1],
    model:[' x','',2],effort:['high ',false]})) {
    for (const value of values) check(JSON.stringify({recipes:{x:{description:'ok',[field]:value}}}),field)
  }
})

for (const override of [false,true]) test('dev recipe and review criteria · ' + (override ? 'CLI overrides' : 'defaults'),t => {
  const f = setup(t)
  f.mode('team')
  updateConfig(config => {config.profiles.dev = {model:'legacy',effort:'low'}})
  const recipe = {description:'custom',writable:['src','src'],verifyCmd:'node --version',criteria:'check scope',
    delegation:'required',maxRework:4,model:'new',effort:'medium',escalate:true}
  writeFileSync(join(runtimePaths().home,'recipes.json'),JSON.stringify({recipes:{custom:recipe}}))
  const result = f.start('dev','dev','--recipe','custom',...(override ? ['--writable','tests','--criteria','override',
    '--verify-cmd','node -v','--delegation','forbidden','--max-rework','0','--model','explicit','--effort','high'] : []))
  assert.equal(result.recipe,'custom')
  assert.equal(result.effortSource,override ? 'cli' : 'recipe:custom')
  assert.equal(f.state().tasks.dev.escalate,true)
  assert.deepEqual(result.writable,override ? ['tests'] : ['src'])
  assert.equal(result.verifyCmd,override ? 'node -v' : recipe.verifyCmd)
  assert.equal(result.criteria,override ? 'override' : recipe.criteria)
  assert.equal(result.delegation,override ? 'forbidden' : recipe.delegation)
  assert.equal(result.maxRework,override ? 0 : recipe.maxRework)
  assert.equal(flag(f.calls[0],'--model'),override ? 'explicit' : recipe.model)
  assert.equal(flag(f.calls[0],'--effort'),override ? 'high' : recipe.effort)
  assert.equal(f.review().criteria,result.criteria)
  assert.equal(f.state().tasks.dev.verifyResult?.ok,true)
})

for (const source of ['recipe','dev','review']) test('full review criteria survive dispatch from ' + source,t => {
  const f = setup(t)
  f.mode('team')
  const long = (name:string) => 'A'.repeat(1500) + 'Stage 2 mandatory · ' + name
  const recipe = {description:'long criteria',writable:['src'],criteria:long('recipe')}
  writeFileSync(join(runtimePaths().home,'recipes.json'),JSON.stringify({recipes:{custom:recipe}}))
  const dev = f.start('dev','dev','--recipe','custom',...(source === 'dev' ? ['--criteria',long('dev')] : []))
  const expected = source === 'dev' ? long('dev') : recipe.criteria
  assert.equal(dev.criteria,expected)
  assert.equal(f.state().tasks.dev.criteria,expected)
  assert.equal(f.state().tasks.dev.reviewCriteria,expected)
  const review = f.run('dispatch','review','--dev-task','dev',
    ...(source === 'review' ? ['--criteria',long('review')] : [])) as Task
  assert.equal(review.criteria,long(source))
  assert.equal(f.state().tasks[review.id].criteria,long(source))
  const args = f.calls.at(-1)!
  assert.equal(args[0],'worker-start')
  assert.ok(flag(args,'--spec')?.includes('Criteria: ' + long(source)))
})

test('recipe scope, name and read-only listing restrictions', t => {
  const f = setup(t)
  f.mode('team')
  for (const args of [['status'],['dispatch','research'],['dispatch','review'],['dispatch','sub-research']]) {
    assert.throws(() => f.run(...args,'--recipe','node-cli'),/--recipe requires dispatch dev/)
  }
  for (const name of ['',' node-cli','node-cli ']) assert.throws(() => f.dev('x','--recipe',name),/--recipe/)
  for (const args of [['--writable','src'],['--model','x'],['--apply'],['--fresh'],['extra']]) {
    assert.throws(() => f.run('recipes',...args),/Expected recipes/)
  }
  assert.throws(() => f.dev('x','--recipe','none'),/Unknown recipe.*ccfa-skill.*node-cli.*orca-plugin/)
  const dev = f.start('dev','x','--recipe','node-cli')
  assert.deepEqual(dev.writable,['cli/src','cli/test','README.md','cli/README.md'])
  assert.equal(dev.verifyCmd,'npm test')
})
