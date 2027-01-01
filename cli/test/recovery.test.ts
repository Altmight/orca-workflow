import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execute } from '../src/commands.ts'
import { exitConfirmed, isSettledReclaimable, orca, requireRelease, retryConfirmed, retryRead, type Adapter } from '../src/orca-adapter.ts'
import type { State, Task } from '../src/state.ts'
import { baseline, baselineManifest } from '../src/workspace.ts'
import { runtimePaths, workspaceKey } from '../../plugin/src/runtime.ts'

function closed(id = 'ctx_a', taskId = 'task_a', followedBy: string | null = null): Record<string,any> {
  return {
    dispatch:{id,taskId,task_id:taskId,runId:'run_a',status:'completed',followedBy,followUpOf:null},
    worker:{dispatchId:id,state:'succeeded',stage:'settled',worktreeId:'tree',residualResources:[]},
    projection:{dispatchId:id,taskId,runId:'run_a',outcome:'succeeded',
      stage:{worker:'succeeded',dispatch:'completed',detail:'settled',activity:'unknown'},
      liveness:{verdict:'exited',source:'resource_release'},
      attention:{categories:['root_completion']},evidence:{durable:true,liveStatus:'unavailable'},
      resource:{state:'released',releaseState:'released',terminalState:'released',ownerDispatchId:id},
      nextAction:{kind:'none',argv:[]}},
    terminal:null,observation:{status:'missing',exactWorker:false},
    terminalResource:{releaseState:'released',ownershipState:'released',ownerDispatchId:id,releaseError:null}
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(import.meta.dirname,'fixture-'))
  const prior = process.env
  process.env = {...prior,ORCA_WF_HOME:root,ORCA_CLI_COMMAND:'no-real-orca',GIT_CEILING_DIRECTORIES:root}
  t.after(() => { process.env = prior; rmSync(root,{recursive:true,force:true,maxRetries:3}) })
  const file = runtimePaths().state
  const cwd = workspaceKey(join(root,'child'))
  mkdirSync(cwd)
  const dev: Task = {id:'dev',role:'dev',agent:'codex',mode:'team',delegation:'forbidden',item:'55',
    goal:'test',writable:['src'],workspace:root,cwd,worktree:'id:tree',dispatchId:'ctx_a',orcaTaskId:'task_a',
    status:'active',children:[],rev:1,reworkUsed:0,maxRework:2,manifest:{},baseline:baseline(cwd)}
  const initial: State = {tasks:{dev},audit:[],locks:{[cwd]:'dev'},frozen:{}}
  const save = (s: State) => writeFileSync(file,JSON.stringify(s))
  const state = ():State => JSON.parse(readFileSync(file,'utf8'))
  save(initial)
  const reports: Record<string,any> = {ctx_a:closed(),ctx_b:closed('ctx_b','task_b')}
  reports.ctx_b.dispatch.followUpOf = 'ctx_a'
  const calls: string[][] = []
  const stop = {dispatchId:'ctx_a',state:'succeeded',alreadySettled:true,processAction:'none'}
  const mock = {during:()=>{},stop:stop as Record<string,any>}
  const adapter: Adapter = (args,dir) => {
    assert.equal(existsSync(file+'.lock'),false)
    assert.ok(existsSync(dir))
    calls.push(args)
    if (args[0] === 'worker-stop') return mock.stop
    assert.equal(args[0],'worker-show')
    mock.during()
    return structuredClone(reports[args[2]])
  }
  const run = (...args:string[]) => execute(args,adapter) as Task
  const abandon = (id='dev') => run('reconcile',id,'--abandon','--reason','Discard obsolete attempt')
  const thaw = (...flags:string[]) => run('unfreeze','dev','--reason','Checked dispatch',...flags)
  const freeze = () => {
    dev.status = 'FROZEN'
    dev.freezeEvidence = {operation:'stop',reason:'lost stop receipt',dispatchId:dev.dispatchId,
      taskId:dev.orcaTaskId,candidates:[dev.dispatchId],unresolved:false}
    initial.frozen[cwd] = ['dev']
    save(initial)
  }
  const capture = () => {
    dev.manifest = baselineManifest(cwd,undefined)
    dev.baseline = baseline(cwd)
    save(initial)
  }
  return {cwd,dev,initial,save,state,reports,mock,calls,run,abandon,thaw,freeze,capture}
}

// A refusal can add evidence to the target, never edit other task fields,
// remove a lock or consume a review or rework attempt.
function protectedTask(f: ReturnType<typeof fixture>, candidate: string, id = 'dev') {
  const current = f.state()
  const original = f.initial.tasks[id]
  const {freezeEvidence,status,updatedAt,updateSequence,...rest} = current.tasks[id]
  assert.equal(status,'FROZEN')
  assert.ok(freezeEvidence?.candidates.includes(original.dispatchId))
  assert.ok(freezeEvidence?.candidates.includes(candidate))
  assert.ok(current.frozen[original.cwd].includes(id))
  const expected = {...original}
  delete expected.freezeEvidence
  assert.deepEqual({...rest,status:original.status},expected)
  assert.deepEqual(current.locks,f.initial.locks)
  for (const [key,t] of Object.entries(f.initial.tasks)) if (key!==id) assert.deepEqual(current.tasks[key],t)
  return freezeEvidence
}

for (const receipt of ['legacy','closed','no-op']) {
  test(receipt + ' stop requires a clean, stable release and honors all local vetoes',t => {
    const f = fixture(t)
    f.mock.stop = receipt === 'no-op' ? f.mock.stop : {dispatchId:'ctx_a',taskId:'task_a',
      ...(receipt === 'legacy' ? {alreadySettled:true} : {processAction:'closed_agent_terminal'})}
    const checks: ((s:State,r:Record<string,any>)=>void)[] = [
      (s,r)=>{r.openSession=true},(s,r)=>{r.stale=true},(s,r)=>{r.worker.closedBy='user'},
      (s,r)=>{delete r.projection.liveness},(s,r)=>{r.cancelRequested=true},
      s=>{s.tasks.dev.pendingGateId='gate'},s=>{s.tasks.dev.verifyResult={ok:false} as Task['verifyResult']},
      s=>{s.tasks.dev.latestReview='rev';s.tasks.rev={...s.tasks.dev,id:'rev',parent:'dev',role:'review',
        dispatchId:'ctx_r',orcaTaskId:'task_r'}},
      s=>{s.tasks.dev.scopeViolationPending=true}
    ]
    for (const change of checks) {
      const before = structuredClone(f.initial)
      const show = closed()
      show.projection.stage.activity = 'done'
      change(before,show)
      f.reports.ctx_a = show
      f.save(before)
      assert.throws(()=>f.run('stop','dev'),String(change))
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.equal(f.state().tasks.dev.pendingGateId,before.tasks.dev.pendingGateId)
      assert.deepEqual(f.state().tasks.rev,before.tasks.rev)
    }
    assert.ok(!f.calls.some(([op])=>op==='worker-release' || op==='gate-resolve'))
    f.save(f.initial)
    f.reports.ctx_a = closed()
    assert.equal(f.run('stop','dev').status,'stopped')
    assert.deepEqual(f.state().locks,{})
  })
}

test('nested identity, resource and cancellation contradictions veto both ends of a chain',t => {
  const f = fixture(t)
  for (const key of ['ctx_a','ctx_b']) for (const patch of [
    {worker:{runId:'other'}},{worker:{task_id:'other'}},{dispatch:{closedBy:'user'}},
    {worker:{closedBy:'user'}},{worker:{stopReason:'user'}},{dispatch:{cancelRequestedBy:'user'}},
    {worker:{stopRequestedAt:0}},{terminalResource:{open:true}},{terminalResource:{retained:true}},
    {projection:{resource:{ownershipState:'owned'}}},{worker:{worktreeId:undefined}},
    {worker:{open_session:true}},{terminalResource:{releaseRefused:true}},{terminalResource:{terminalState:'active'}}
  ]) {
    f.save(f.initial)
    f.reports.ctx_a = closed('ctx_a','task_a','ctx_b')
    f.reports.ctx_b = closed('ctx_b','task_b')
    f.reports.ctx_b.dispatch.followUpOf = 'ctx_a'
    for (const [field,fields] of Object.entries(patch)) Object.assign(f.reports[key][field],fields)
    assert.throws(()=>f.abandon(),key + JSON.stringify(patch))
    protectedTask(f,'ctx_b')
  }
})

test('a transferred terminal must match its successor',t => {
  const f = fixture(t)
  const a = f.reports.ctx_a
  a.dispatch.followedBy = a.handedOnTo = 'ctx_b'
  Object.assign(a.projection.resource,{state:'transferred',terminalState:null,ownerDispatchId:'ctx_b',terminalId:'term_a'})
  Object.assign(a.terminalResource,{ownerDispatchId:'ctx_b',terminalId:'term_a'})
  f.reports.ctx_b.terminalResource.terminalId = f.reports.ctx_b.projection.resource.terminalId = 'term_b'
  assert.throws(()=>f.abandon())
  protectedTask(f,'ctx_b')
  f.reports.ctx_b.terminalResource.terminalId = f.reports.ctx_b.projection.resource.terminalId = 'term_a'
  assert.equal(f.abandon().status,'stopped')
})

test('an unbound freeze or a side workspace cannot be cleared by checking only the recorded dispatch',t=>{
  const f = fixture(t)
  f.freeze()
  for (const change of [
    (s:State)=>{delete s.tasks.dev.freezeEvidence},
    (s:State)=>{s.tasks.dev.freezeEvidence!.unresolved=true},
    (s:State)=>{s.tasks.dev.freezeEvidence!.dispatchId='old'},
    (s:State)=>{s.tasks.dev.freezeEvidence!.candidates.push('replacement')},
    (s:State)=>{s.frozen.extra=['dev']}
  ]) {
    const before = structuredClone(f.initial)
    change(before)
    f.save(before)
    assert.throws(()=>f.abandon(),/Unverified freeze/)
    assert.throws(()=>f.thaw('--continue'),/Unverified freeze/)
    assert.deepEqual(f.state(),before)
  }
})

test('a new successor discovered on stop cannot disappear from the freeze on the next attempt',t=>{
  const f = fixture(t)
  let reads = 0
  f.mock.during = () => { if (++reads === 2) f.reports.ctx_a.dispatch.followedBy = 'ctx_b' }
  assert.throws(()=>f.run('stop','dev'),/FROZEN/)
  const frozen = f.state()
  assert.deepEqual(frozen.tasks.dev.freezeEvidence?.candidates,['ctx_a','ctx_b'])
  f.reports.ctx_a.dispatch.followedBy = null
  assert.throws(()=>f.abandon(),/Unverified freeze/)
  assert.throws(()=>f.thaw('--continue'),/Unverified freeze/)
  assert.deepEqual(f.state(),frozen)
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  assert.equal(f.abandon().status,'stopped')
})

test('cancellation remains protected when a subsequent show omits it', t=>{
  const f = fixture(t)
  f.reports.ctx_a.worker.closedBy = 'user'
  assert.throws(()=>f.run('stop','dev'),/FROZEN/)
  const frozen = f.state()
  delete f.reports.ctx_a.worker.closedBy
  assert.throws(()=>f.abandon())
  assert.throws(()=>f.thaw('--continue'))
  assert.throws(()=>f.run('resume','dev'))
  assert.deepEqual(f.state(),frozen)
  assert.ok(!f.calls.some(([op])=>op==='worker-start'))
})

for (const live of [true,false]) test('unfreeze rechecks the worker just before resuming tracking, live=' + live,t=>{
  const f = fixture(t)
  f.freeze()
  if (live) f.reports.ctx_a = {dispatchId:'ctx_a',taskId:'task_a',worktreeId:'tree',state:'running',liveness:'live',followedBy:null}
  let count = 0
  f.mock.during = () => { if (++count > 1) f.reports.ctx_a.openSession = true }
  assert.throws(()=>f.thaw(...(live ? [] : ['--continue'])))
  assert.deepEqual(f.state(),f.initial)
})

test('an already settled no-op stop checks both dispatches and never asks for release',t => {
  const f = fixture(t)
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  assert.equal(f.run('stop','dev','--reason','Cancel obsolete attempt').status,'stopped')
  assert.deepEqual(f.state().locks,{})
  assert.ok(f.calls.some(args=>args[2]==='ctx_b'))
  assert.ok(f.calls.every(args=>args[0]==='worker-show'||args[0]==='worker-stop'&&args[2]==='ctx_a'))
})

test('unfreeze cannot resurrect a finished chain, explicit reconciliation only retires its own lock and freeze',t => {
  const f = fixture(t)
  f.initial.locks.other = 'other'
  f.freeze()
  f.initial.frozen[f.cwd].push('other')
  f.initial.frozen.other = ['other']
  f.save(f.initial)
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  assert.throws(()=>f.thaw(),/reconcile/)
  protectedTask(f,'ctx_b')
  assert.equal(f.abandon().status,'stopped')
  const after = f.state()
  assert.deepEqual(after.frozen,{[f.cwd]:['other'],other:['other']})
  assert.deepEqual(after.locks,{other:'other'})
  assert.equal(after.tasks.dev.dispatchId,'ctx_a')
  assert.equal(after.audit.at(-1)?.action,'reconcile-stopped')
  assert.match(after.audit.at(-1)!.reason,/Discard obsolete attempt.*ctx_a.*ctx_b/)
  assert.throws(()=>f.abandon())
  assert.deepEqual(f.state(),after)
  assert.ok(f.calls.every(a=>a[0]==='worker-show'))
})

test('deleted dev worktree permits a read-only probe but cannot establish an unchanged snapshot', t => {
  const f = fixture(t)
  rmSync(f.cwd,{recursive:true})
  f.run('status','--active')
  assert.equal(f.calls.length,0)
  assert.deepEqual(f.state(),f.initial)
  assert.throws(()=>f.abandon())
  assert.deepEqual(f.state(),f.initial)
  assert.ok(!existsSync(f.cwd))
  assert.ok(f.calls.length && f.calls.every(a=>a[0]==='worker-show'))
})

test('deleted worktree permits retirement of a superseded review under a retired parent', t => {
  const f = fixture(t)
  const review: Task = {...f.dev,role:'review',id:'review',parent:'dev',writable:[]}
  Object.assign(f.dev,{status:'accepted',dispatchId:'ctx_dev',orcaTaskId:'task_dev',children:['review']})
  f.initial.tasks.review = review
  f.initial.locks = {}
  f.save(f.initial)
  rmSync(f.cwd,{recursive:true})
  assert.equal(f.abandon('review').status,'stopped')
  assert.deepEqual(f.state().tasks.dev,f.dev)
  assert.ok(!existsSync(f.cwd))
  assert.equal(f.calls.filter(a=>a[0]==='worker-show').length,2)
})

test('unknown, unbound or conflicting evidence leaves a freeze intact, continuation is explicit for review', t => {
  const f = fixture(t)
  f.freeze()
  for (const report of [{},{state:'running',liveness:'live'},{...closed(),openSession:true},
    {...closed(),liveness:'live'},{...closed(),dispatch:{...closed().dispatch,taskId:'other'}}]) {
    f.reports.ctx_a = report
    assert.throws(()=>f.thaw())
    assert.throws(()=>f.thaw('--continue'))
    assert.deepEqual(f.state(),f.initial)
  }
  f.reports.ctx_a = closed()
  assert.throws(()=>f.thaw(),/--continue/)
  assert.equal(f.thaw('--continue').status,'active')
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.throws(()=>f.run('accept','dev'),/review/)
})

test('release and exit must be current, consistent, scoped to each worker and free of cancellations',t => {
  const f = fixture(t)
  f.freeze()
  const bad = [
    {worker:undefined},{worker:{state:'succeeded'}},{dispatch:undefined},{liveness:'live'},
    {projection:{...closed().projection,liveness:undefined},history:{liveness:'exited'}},
    {terminalResource:null,projection:{...closed().projection,resource:undefined},history:{terminalState:'released'}},
    {worker:{...closed().worker,state:'running'}},{observation:{status:'live'}},{terminal:{connected:true}},
    {projection:{...closed().projection,resource:{terminalState:'reclaimable'}}},
    {observation:{status:'unverifiable'}},{released:false},{release:{status:'failed'}},
    {terminalResource:{releaseState:'requested'}},{openSession:true},{openSessions:['s']},
    {pendingApproval:true},{note:'terminal is still open'},{failed:true},{exitCode:1},
    {worker:{...closed().worker,residualResources:['terminal']}},{worker:{...closed().worker,worktreeId:'other'}},
    {dispatch:{...closed().dispatch,task_id:'task_other'}},{dispatch:{...closed().dispatch,followedBy:undefined}},
    {dispatch:{...closed().dispatch,followedBy:'ctx_a'}},{handedOnTo:'ctx_extra'},
    {error:'unavailable'},{stale:true},{unsafe:true},{conflict:true},{settled:false},
    {projection:{...closed().projection,evidence:{liveStatus:'stale'}}},
    {projection:{...closed().projection,attention:{categories:['approval']}}},
    {result:{history:closed()}},{result:closed(),liveness:'unknown'}
  ]
  for (const extra of bad) {
    f.save(f.initial)
    f.reports.ctx_a = {...closed(),...extra}
    assert.throws(()=>f.abandon(),JSON.stringify(extra))
    if (extra.handedOnTo) protectedTask(f,extra.handedOnTo)
    else assert.deepEqual(f.state(),f.initial)
  }
  for (const extra of [{cancelRequested:true},{cancellation:{requested:true}},{terminationReason:'user_cancelled'}]) {
    f.save(f.initial)
    f.reports.ctx_a = {...closed(),...extra}
    assert.throws(()=>f.abandon(),/cancellation/)
    assert.equal(f.state().tasks.dev.freezeEvidence?.cancelled,true)
    assert.deepEqual(f.state().locks,f.initial.locks)
    assert.deepEqual(f.state().frozen,f.initial.frozen)
  }
})

test('a live, changing, unlinked or locally claimed successor blocks both stop and reconciliation',t => {
  const f = fixture(t)
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  const successor = f.reports.ctx_b
  for (const extra of [{active:true},{openSession:true},{cancelled:true},{released:false},
    {dispatch:{...successor.dispatch,followUpOf:'other'}},{dispatch:{...successor.dispatch,followedBy:'ctx_a'}},
    {dispatch:{...successor.dispatch,runId:'other'}},{worker:{...successor.worker,dispatchId:'ctx_z'}}]) {
    f.save(f.initial)
    f.reports.ctx_b = {...successor,...extra}
    assert.throws(()=>f.abandon())
    protectedTask(f,'ctx_b')
  }
  f.save(f.initial)
  f.reports.ctx_b = successor
  let n = 0
  f.mock.during = () => { if (++n===3) f.reports.ctx_a.dispatch.followedBy = 'ctx_z' }
  assert.throws(()=>f.abandon())
  protectedTask(f,'ctx_z')
  f.mock.during = () => {}
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  f.initial.tasks.other = {...f.dev,id:'other',status:'stopped',dispatchId:'ctx_z',orcaTaskId:'task_z',previousDispatchIds:['ctx_b']}
  f.save(f.initial)
  assert.throws(()=>f.abandon())
  protectedTask(f,'ctx_b')
  delete f.initial.tasks.other
  f.save(f.initial)
  f.mock.stop = {dispatchId:'ctx_a',alreadySettled:true}
  f.reports.ctx_b = {...successor,running:true}
  f.reports.ctx_a.projection.stage.activity = 'done'
  assert.throws(()=>f.run('stop','dev'),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.ok(!f.calls.some(a=>a[0]==='worker-release'))
})

test('no-op stop cannot launder an ambiguous receipt or a missing exit', t => {
  const f = fixture(t)
  const original = f.mock.stop
  for (const extra of [{alreadySettled:false},{dispatchId:'other'},{processAction:'unknown'},{openSession:true},
    {worktreeId:'different'},{ownerDispatchId:'other'},{terminalId:'unconfirmed'},{worker:{runId:'other'}},
    {cancelled:true},{released:false},{ok:false},{state:'failed'},{result:{alreadySettled:false}}]) {
    f.save(f.initial)
    f.mock.stop = {...original,...extra}
    assert.throws(()=>f.run('stop','dev'),/FROZEN/)
    assert.equal(f.state().locks[f.cwd],'dev')
  }
  f.save(f.initial)
  f.mock.stop = original
  delete f.reports.ctx_a.projection.liveness
  assert.throws(()=>f.run('stop','dev'),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('leases, verification, pending reviews, child dependencies and concurrent changes veto retirement',t => {
  const f = fixture(t)
  const changes: ((s: State)=>void)[] = [
    s=>{s.tasks.dev.operation='resume'}, s=>{s.tasks.dev.operationId='id'}, s=>{s.tasks.dev.lease={} as Task['lease']},
    s=>{s.tasks.dev.pendingGateId='gate'},s=>{s.tasks.dev.gateId='gate'},
    s=>{s.tasks.dev.verifyResult={ok:false} as Task['verifyResult']},s=>{s.tasks.dev.latestReview='missing'},
    s=>{s.tasks.dev.children=['missing']}, s=>{s.tasks.dev.rev++}, s=>{s.locks[f.cwd]='other'},
    s=>{s.frozen.extra=['dev']},
    ...(['review','sub-helper','sub-research'] as const).map(role=>(s:State)=>{
      s.tasks.child = {...f.dev,id:'child',parent:'dev',role,dispatchId:'ctx_c',orcaTaskId:'task_c'}
    }),
    s=>{s.tasks.other = {...f.dev,id:'other',deps:['dev'],dispatchId:'ctx_c',orcaTaskId:'task_c'}}
  ]
  for (const change of changes) {
    const changed = structuredClone(f.initial)
    change(changed)
    f.save(f.initial)
    f.mock.during = () => f.save(changed)
    assert.throws(()=>f.abandon())
    assert.deepEqual(f.state(),changed)
  }
  f.mock.during = () => {}
  for (const change of changes.slice(0,8)) {
    const changed = structuredClone(f.initial)
    change(changed)
    f.save(changed)
    assert.throws(()=>f.abandon())
    assert.deepEqual(f.state(),changed)
  }
})

test('only a superseded review can retire under an active parent and its newer review stays binding',t => {
  const f = fixture(t)
  const old: Task = {...f.dev,role:'review',id:'old',parent:'dev',writable:[]}
  Object.assign(f.dev,{dispatchId:'ctx_dev',orcaTaskId:'task_dev',children:['old'],latestReview:'old'})
  f.initial.tasks.old = old
  f.save(f.initial)
  assert.throws(()=>f.abandon('old'))
  assert.throws(()=>f.abandon())
  assert.deepEqual(f.state(),f.initial)
  f.initial.tasks.newer = {...old,id:'newer',dispatchId:'ctx_n',orcaTaskId:'task_n'}
  f.dev.children.push('newer')
  f.dev.latestReview = 'newer'
  f.save(f.initial)
  assert.equal(f.abandon('old').status,'stopped')
  assert.deepEqual(f.state().tasks.dev,f.dev)
  assert.deepEqual(f.state().tasks.newer,f.initial.tasks.newer)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.throws(()=>f.run('accept','dev'),/review/)
})

test('wrapped no-op receipts require proof from the transferred terminal and its reciprocal owner', t => {
  const f = fixture(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const a = f.reports.ctx_a
  a.dispatch.followedBy = a.handedOnTo = 'ctx_b'
  Object.assign(a.projection.resource,{state:'transferred',terminalState:null,ownerDispatchId:'ctx_b',terminalId:'term'})
  Object.assign(a.terminalResource,{ownerDispatchId:'ctx_b',terminalId:'term'})
  f.reports.ctx_b.terminalResource.terminalId = f.reports.ctx_b.projection.resource.terminalId = 'term'
  const run = (outer={}) => {
    writeFileSync(join(f.cwd,'orchestration'),[
      "const reports = "+JSON.stringify(f.reports),
      "const stop = "+JSON.stringify({ok:true,result:f.mock.stop,...outer}),
      "const op = process.argv[2]",
      "if (!['worker-stop','worker-show'].includes(op)) process.exit(1)",
      "console.log(JSON.stringify(op==='worker-stop' ? stop : {ok:true,result:reports[process.argv[4]]}))"
    ].join('\n'))
    f.capture()
    return execute(['stop','dev'],orca) as Task
  }
  assert.throws(()=>run({processAction:'unknown'}),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
  f.save(f.initial)
  assert.equal(run().status,'stopped')
  assert.deepEqual(f.state().locks,{})
})

function liveWorker(id = 'ctx_a', taskId = 'task_a') {
  const a = closed(id,taskId)
  a.dispatch.status = 'dispatched'
  Object.assign(a.worker,{state:'ready',stage:'input_accepted'})
  Object.assign(a.projection,{stage:{worker:'ready',dispatch:'dispatched',detail:'input_accepted',activity:'working'},
    evidence:{durable:true,liveStatus:'fresh'},attention:{categories:[]},
    outcome:'in_progress',liveness:{verdict:'live'},resource:{state:'owned',terminalState:'active',releaseState:'not_requested'}})
  a.terminalResource = null
  a.observation = {status:'live',exactWorker:true}
  return a
}

test('a current native live worker can resume tracking without releasing ownership', t => {
  const f = fixture(t)
  f.freeze()
  f.reports.ctx_a = liveWorker()
  assert.equal(f.thaw().status,'active')
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.deepEqual(f.state().frozen,{})
})

test('a verified failure can only return to tracking for recovery, never retire as successful', t => {
  const f = fixture(t)
  f.freeze()
  f.reports.ctx_a = {dispatchId:'ctx_a',taskId:'task_a',stage:'settled',state:'failed',
    worktreeId:'tree',terminalState:'released',liveness:'exited',followedBy:null}
  assert.throws(()=>f.abandon())
  assert.throws(()=>f.thaw())
  assert.deepEqual(f.state(),f.initial)
  assert.equal(f.thaw('--continue').status,'active')
  assert.equal(f.state().locks[f.cwd],'dev')
})

for (const action of ['stop','abandon','failed stop']) test(action + ' leaves unrelated deferred recovery receipts untouched', t => {
  const f = fixture(t)
  const operationId = '11111111-2222-3333-4444-aaaaaaaaaaaa'
  const other = {...f.dev,id:'other',role:'research' as const,dispatchId:'ctx_y',orcaTaskId:'task_y',operation:'resume',operationId}
  f.initial.tasks.other = other
  f.save(f.initial)
  const path = runtimePaths().state + '.' + operationId + '.recovery.json'
  writeFileSync(path,JSON.stringify({reason:'unrelated deferred receipt'}))
  if (action === 'failed stop') {
    f.reports.ctx_a.openSession = true
    assert.throws(()=>f.run('stop','dev'),/FROZEN/)
  } else assert.equal((action === 'stop' ? f.run('stop','dev') : f.abandon()).status,'stopped')
  assert.deepEqual(f.state().tasks.other,other)
  assert.ok(existsSync(path))
})

test('partial native identity or a gated no-ID record cannot be retired as a lost launch',t => {
  const f = fixture(t)
  f.freeze()
  for (const extra of [{dispatchId:''},{orcaTaskId:''},{dispatchId:'',orcaTaskId:'',pendingGateId:'gate'},
    {dispatchId:'',orcaTaskId:'',latestReview:'r'},{dispatchId:'',orcaTaskId:'',previousDispatchIds:['old']}]) {
    const initial = structuredClone(f.initial)
    Object.assign(initial.tasks.dev,extra)
    f.save(initial)
    assert.throws(()=>f.thaw())
    assert.throws(()=>f.abandon())
    assert.deepEqual(f.state(),initial)
  }
  assert.equal(f.calls.length,0)
})

test('a no-op stop cannot infer an absent local task ID from the reply',t => {
  const f = fixture(t)
  Reflect.deleteProperty(f.dev,'orcaTaskId')
  f.save(f.initial)
  assert.throws(()=>f.run('stop','dev'))
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('an already-settled failed dev remains protected for failure recovery',t=>{
  const f = fixture(t)
  f.reports.ctx_a = {dispatchId:'ctx_a',taskId:'task_a',worktreeId:'tree',stage:'settled',state:'failed',
    terminalState:'released',liveness:'exited',followedBy:null}
  assert.throws(()=>f.run('stop','dev'),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.equal(f.thaw('--continue').status,'active')
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('a shadowed host envelope cannot supply or hide closure evidence', t => {
  const f = fixture(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const script = join(f.cwd,'orchestration')
  const recover = () => execute(['reconcile','dev','--abandon','--reason','obsolete'],orca)
  for (const report of [{ok:true,running:true,result:{...closed(),running:false}},
    {ok:true,dispatch:closed().dispatch,result:{...closed(),dispatch:undefined}},
    {ok:true,followedBy:'ctx_bad',result:closed()},
    {ok:true,terminalResource:{worktreeId:'other'},result:closed()},
    {ok:true,projection:{resource:{worktreeId:'other'}},result:closed()}]) {
    f.save(f.initial)
    writeFileSync(script,'console.log(JSON.stringify('+JSON.stringify(report)+'))')
    assert.throws(recover)
    if (report.followedBy) protectedTask(f,report.followedBy)
    else assert.deepEqual(f.state(),f.initial)
  }
  writeFileSync(script,'console.log(JSON.stringify('+JSON.stringify({ok:true,result:closed()})+'))')
  f.capture()
  assert.equal((recover() as Task).status,'stopped')
})

function failed() {
  return {dispatchId:'ctx_a',taskId:'task_a',worktreeId:'tree',state:'failed',stage:'settled',
    followedBy:null,liveness:'exited',terminalState:'released'}
}

function passingReview(t: TestContext, completed = true) {
  const f = fixture(t)
  Object.assign(f.dev,{children:['review'],latestReview:'review'})
  const review: Task = {...f.dev,id:'review',role:'review',agent:'dsh',parent:'dev',writable:[],children:[],
    dispatchId:'ctx_r',orcaTaskId:'task_r',latestReview:undefined,
    ...(completed ? {status:'completed',verdict:'pass',summary:'verified'} as const : {})}
  f.initial.tasks.review = review
  f.save(f.initial)
  const success = {...failed(),state:'succeeded'}
  f.reports.ctx_a = success
  f.reports.ctx_r = {...success,dispatchId:'ctx_r',taskId:'task_r'}
  return {...f,review}
}

const passingPage = () => ({messages:[{role:'assistant',text:'\x60\x60\x60ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"ok"}\n\x60\x60\x60'}]})

function launchingReviewer(t: TestContext, resume: boolean, verdict = 'pass') {
  const f = passingReview(t,false)
  f.run('mode','set','team','--workspace',f.dev.workspace)
  if (!resume) {
    delete f.initial.tasks.review
    delete f.dev.latestReview
    f.dev.children = []
    f.save(f.initial)
  }
  const previous = resume ? 'ctx_r' : null
  const dispatch = {id:'ctx_new',taskId:'task_r',worktreeId:'tree',runId:'run_new',
    terminalId:'term_new',followUpOf:previous,followedBy:null}
  const row = closed(dispatch.id,dispatch.taskId)
  row.dispatch.runId = row.projection.runId = dispatch.runId
  row.dispatch.followUpOf = previous
  row.projection.resource.terminalId = row.terminalResource.terminalId = dispatch.terminalId
  const page = passingPage()
  page.messages[0].text = page.messages[0].text.replace('"pass"',JSON.stringify(verdict))
  const mock = {
    start: ():Record<string,any> => ({ok:true,id:'rpc',result:{dispatch,note:'discard-this-launch-diagnostic'}}),
    show: ():Record<string,any> => row,
    read: ():Record<string,any> => page
  }
  const mutations:string[] = []
  let polls = 0, reads = 0
  const adapter: Adapter = ([cmd,,id])=>{
    if (cmd==='worker-show') {
      if (id==='ctx_r') return {...failed(),dispatchId:id,taskId:'task_r',runId:'run_old',terminalId:'term_old'}
      if (id==='ctx_new') { polls++; return structuredClone(mock.show()) }
      return f.reports[id]
    }
    if (cmd==='worker-read') { reads++; return mock.read() }
    mutations.push(cmd)
    if (cmd==='worker-start') return mock.start()
    if (cmd==='send') return {delivery:'follow_up',dispatchId:'ctx_fix',taskId:'task_fix',item:55}
    throw new Error('Unexpected mutation ' + cmd)
  }
  const run = (...args:string[]) => execute(args,adapter,{},()=>({})) as Task & {action:string}
  const launch = () => resume ? run('resume','review') : run('dispatch','review','--dev-task','dev','--json')
  const finish = () => run('finish','dev','--auto-rework')
  const reviewer = () => Object.values(f.state().tasks).find(w=>w.role==='review')!
  const protectedReview = () => {
    const {tasks,locks} = f.state()
    assert.deepEqual(locks,f.initial.locks)
    assert.deepEqual([tasks.dev.status,tasks.dev.reworkUsed,tasks.dev.rev],['active',0,1])
    assert.deepEqual(mutations,['worker-start'])
    const review = reviewer()
    assert.equal(review.verdict,undefined)
    assert.equal(review.status,'FROZEN')
    assert.equal(review.operation,undefined)
    assert.ok(review.freezeEvidence?.candidates.includes('ctx_new'))
    assert.ok(tasks.dev.children.includes(review.id))
    assert.doesNotMatch(JSON.stringify(f.state()),/discard-this-launch-diagnostic/)
    assert.throws(finish)
    assert.deepEqual(mutations,['worker-start'])
  }
  return {...f,dispatch,row,mock,run,launch,finish,reviewer,mutations,protectedReview,counts:()=>[polls,reads]}
}

for (const resume of [false,true]) for (const verdict of ['pass','fail']) {
  for (const field of ['runId','terminalId','followUpOf','followedBy']) for (const conflict of [false,true]) {
    test('review launch to finish ' + [resume?'resume':'fresh',verdict,field,conflict?'conflict':'match'].join(' '),t=>{
      const f = launchingReviewer(t,resume,verdict)
      if (conflict) {
        if (field==='runId') f.row.dispatch.runId = f.row.projection.runId = 'run_other'
        if (field==='terminalId') f.row.terminalResource.terminalId = f.row.projection.resource.terminalId = 'term_other'
        if (field==='followUpOf') f.dispatch.followUpOf = resume ? null : 'ctx_unrelated'
        if (field==='followedBy') Object.assign(f.dispatch,{followedBy:'ctx_next'})
        assert.throws(()=>{ f.launch(); f.finish() },/FROZEN|identity|ownership|succession/)
        f.protectedReview()
        assert.equal(f.reviewer().dispatchId,'ctx_new')
        assert.equal(f.reviewer().freezeEvidence?.unresolved,true)
        if (field==='followedBy') assert.ok(f.reviewer().freezeEvidence?.candidates.includes('ctx_next'))
        assert.equal(f.counts()[1],0)
        return
      }
      const aliases = {runId:'run_id',terminalId:'terminal_id',followUpOf:'follow_up_of',followedBy:'followed_by'}
      const key = field as keyof typeof aliases
      const start = f.mock.start
      f.mock.start = () => ({...start(),[aliases[key]]:f.dispatch[key]})
      f.launch()
      assert.deepEqual(f.reviewer().reviewerBinding,{dispatchId:'ctx_new',taskId:'task_r',
        runId:'run_new',terminalId:'term_new',previous:resume?'ctx_r':null})
      assert.equal(f.finish().action,verdict==='pass'?'accepted':'rework-dispatched')
      assert.deepEqual(f.state().locks,verdict==='pass'?{}:f.initial.locks)
      assert.deepEqual(f.mutations,verdict==='pass'?['worker-start']:['worker-start','send'])
      assert.equal(f.state().tasks.dev.reworkUsed,verdict==='pass'?0:1)
      assert.doesNotMatch(JSON.stringify(f.state()),/discard-this-launch-diagnostic/)
    })
  }
}

for (const resume of [false,true]) {
  for (const shape of ['bare','worker','nested','strings','worker-string','projection','minimal','rpc']) {
    test('review launch aliases ' + shape + ' resume=' + resume,t=>{
      const f = launchingReviewer(t,resume)
      const {id,taskId,worktreeId,runId,terminalId,followUpOf} = f.dispatch
      const extra = {run_id:runId,terminal:{handle:terminalId},follow_up_of:followUpOf}
      const ids = {dispatchId:id,taskId,worktreeId}
      if (shape==='rpc') {
        process.env.ORCA_CLI_COMMAND = process.execPath
        const rpc = {ok:true,id:'rpc',...extra,result:{id,task:{taskId},worktreeId}}
        writeFileSync(join(f.dev.workspace,'orchestration'),'console.log(JSON.stringify('+JSON.stringify(rpc)+'))')
      }
      f.mock.start = () => {
        if (shape==='bare') return {id,taskId,worktreeId,...extra}
        if (shape==='worker') return {worker:{id,taskId,worktreeId,...extra}}
        if (shape==='nested') return {id:'rpc',ok:true,result:{worker:{dispatch:{id,taskId,worktreeId},...extra}}}
        if (shape==='strings') return {dispatch:id,task:taskId,worktreeId,...extra}
        if (shape==='worker-string') return {worker:id,task:{id:taskId},worktreeId,...extra}
        if (shape==='projection') return {result:{...ids,projection:{dispatch_id:id,task_id:taskId,...extra}}}
        if (shape==='rpc') return orca(['worker-start'],f.dev.workspace)
        return resume ? ids : {dispatchId:id,taskId}
      }
      f.launch()
      const expected = shape==='minimal' ? undefined : {dispatchId:id,taskId,runId,terminalId,previous:followUpOf}
      assert.deepEqual([f.reviewer().dispatchId,f.reviewer().orcaTaskId],[id,taskId])
      assert.deepEqual(f.reviewer().reviewerBinding,expected)
      assert.deepEqual(f.reviewer().previousDispatchIds,resume?['ctx_r']:undefined)
      f.mock.show = () => ({...failed(),dispatchId:id,taskId,state:'succeeded',terminal:null})
      if (shape==='minimal') {
        assert.equal(f.finish().action,'accepted')
        assert.deepEqual(f.state().locks,{})
      } else {
        // A sparse first poll cannot erase the launch claims before a page or manual decision.
        f.mock.read = () => ({...passingPage(),projection:{runId:'run_other'}})
        assert.throws(f.finish,/identity/)
        f.protectedReview()
        assert.throws(()=>f.run('review-result','--dev-task','dev','--review-task',f.reviewer().id,
          '--verdict','pass','--summary','checked'),/FROZEN/)
      }
    })
  }

  for (const reason of ['bare','lifecycle','cancelled']) test('review launch retains only rejected ownership ' + reason + ' resume=' + resume,t=>{
    const f = launchingReviewer(t,resume)
    const start = f.mock.start
    f.mock.start = () => reason==='bare'
      ? {result:{id:'ctx_other',dispatchId:'ctx_new',taskId:'task_r',worktreeId:'tree'}}
      : {...start(),...reason==='cancelled'?{closedBy:'user'}:{hasMore:true}}
    assert.throws(f.launch,/FROZEN/)
    f.protectedReview()
    const evidence = f.reviewer().freezeEvidence
    assert.equal(evidence?.unresolved,true)
    if (reason==='bare') assert.ok(evidence?.candidates.includes('ctx_other'))
    if (reason==='cancelled') assert.equal(evidence?.cancelled,true)
  })

  for (const [name,claim] of Object.entries({
    run:{run_id:'run_other'},terminal:{terminalResource:{terminal_handle:'term_other'}},
    predecessor:{metadata:{follow_up_of:resume?null:'ctx_other'}},successor:{projection:{handed_on_to:'ctx_next'}},
    self:{followed_by:'ctx_new'},owner:{resource:{owner_dispatch_id:'ctx_other'}},
    dispatch:{metadata:{dispatch_id:'ctx_other'}},task:{task:{orca_task_id:'task_other'}},
    tree:{worker:{workspace_id:'other'}},malformed:{run_id:null},exit:{metadata:{exit_code:1}},
    residual:{resource:{residualResources:['term_other']}}
  })) test('review launch refuses conflicting ' + name + ' alias resume=' + resume,t=>{
    const f = launchingReviewer(t,resume,'fail')
    const start = f.mock.start
    f.mock.start = () => ({...start(),...claim})
    assert.throws(f.launch,/FROZEN/)
    f.protectedReview()
    assert.equal(f.reviewer().freezeEvidence?.unresolved,true)
    assert.deepEqual(f.counts(),[0,0])
    assert.throws(()=>f.run('resume',f.reviewer().id),/FROZEN|frozen/)
    assert.deepEqual(f.mutations,['worker-start'])
  })

  test('review launch rejects shadowed RPC metadata without losing the known owner resume=' + resume,t=>{
    const f = launchingReviewer(t,resume)
    process.env.ORCA_CLI_COMMAND = process.execPath
    const rpc = {...f.mock.start(),dispatch:{...f.dispatch,runId:'run_shadow'}}
    writeFileSync(join(f.dev.workspace,'orchestration'),'console.log(JSON.stringify('+JSON.stringify(rpc)+'))')
    f.mock.start = () => orca(['worker-start'],f.dev.workspace)
    assert.throws(f.launch,/FROZEN/)
    f.protectedReview()
    assert.deepEqual([f.reviewer().dispatchId,f.reviewer().orcaTaskId],['ctx_new','task_r'])
    assert.equal(f.reviewer().freezeEvidence?.unresolved,true)
  })

  test('review launch conflict blocks a quota fallback before stopping or switching resume=' + resume,t=>{
    const f = launchingReviewer(t,resume)
    const review = f.launch()
    f.mock.show = () => ({...failed(),dispatchId:'ctx_new',taskId:'task_r',runId:'run_other',
      failureKind:'usageLimitReached',lastError:'Usage limit reached'})
    const next = review.agent==='codex'?'antigravity':'codex'
    assert.equal(f.run('autopilot','dev','--review-fallback-agent',next).action,'blocked')
    f.protectedReview()
    assert.deepEqual(f.counts(),[1,0])
  })

  test('review launch binds the successful native retry after a clean pre-input failure resume=' + resume,t=>{
    const f = launchingReviewer(t,resume)
    const start = f.mock.start
    f.dispatch.followUpOf = f.row.dispatch.followUpOf = 'ctx_preinput'
    f.mock.start = () => f.mutations.length===1 ? {dispatchId:'ctx_preinput',taskId:'task_r',worktreeId:'tree',
      state:'failed',stage:'dispatch_input',liveness:'exited',terminalState:'released',
      lastError:'The dispatch preamble was not delivered (startFailed)'} : start()
    f.launch()
    assert.deepEqual(f.reviewer().previousDispatchIds,resume?['ctx_r','ctx_preinput']:['ctx_preinput'])
    assert.equal(f.reviewer().reviewerBinding?.previous,'ctx_preinput')
    assert.equal(f.finish().action,'accepted')
    assert.deepEqual(f.mutations,['worker-start','worker-start'])
  })
}

function reviewerScenario(t: TestContext) {
  const f = passingReview(t,false)
  f.run('mode','set','team','--workspace',f.dev.workspace)
  const row = closed('ctx_r','task_r')
  row.projection.resource.terminalId = row.terminalResource.terminalId = 'term_a'
  const transcript = (verdict = 'pass') => {
    const page = passingPage()
    page.messages[0].text = page.messages[0].text.replace('"pass"',JSON.stringify(verdict))
    return page
  }
  const mock = {
    show: (_index:number):Record<string,any> => structuredClone(row),
    page: (_index:number):Record<string,any> => transcript()
  }
  let shows = 0, pages = 0, now = 0
  const mutations: string[] = []
  const run = (...args:string[]) => execute(args,([cmd,,id])=>{
    if (cmd==='worker-show') return id==='ctx_r' ? {ok:true,result:mock.show(++shows)} : f.reports[id]
    if (cmd==='worker-read') return mock.page(++pages)
    mutations.push(cmd)
    if (cmd==='send') return {delivery:'follow_up',dispatchId:'ctx_fix',taskId:'task_fix',item:55}
    throw new Error('Unexpected mutation ' + cmd)
  },{now:()=>now,sleep:ms=>{now+=ms}},()=>({})) as Task & {action:string}
  const refuse = (...args:string[]) => {
    if (args[0]==='autopilot') assert.equal(run(...args).action,'blocked')
    else assert.throws(()=>run(...args),/identity|FROZEN|frozen|ownership|unverifiable|Unverified/)
    assert.deepEqual([mutations,f.state().tasks.dev.reworkUsed],[[],0])
    assert.deepEqual(f.state().locks,f.initial.locks)
    assert.equal(f.state().tasks.dev.status,'active')
    assert.equal(f.state().tasks.review.freezeEvidence?.unresolved,true)
  }
  return {...f,row,transcript,mock,run,refuse,mutations,counts:()=>[shows,pages]}
}

for (const op of ['finish','advance','autopilot']) {
  for (const change of ['run','terminal','predecessor','stable']) {
    test('reviewer identity across PASS pages ' + op + ' ' + change,t=>{
      const f = reviewerScenario(t)
      f.mock.page = () => ({...passingPage(),
        dispatch:{id:'ctx_r',taskId:'task_r',runId:change==='run'?'run_other':'run_a',
          followUpOf:change==='predecessor'?'ctx_other':null},
        terminalResource:{terminalId:change==='terminal'?'term_other':'term_a'}})
      if (change==='stable') {
        assert.equal(f.run(op,'dev').action,'accepted')
        assert.deepEqual(f.state().locks,{})
      } else {
        f.refuse(op,'dev')
        assert.equal(f.state().tasks.review.verdict,undefined)
      }
    })
  }
  if (op!=='finish') test('reviewer identity across pending polls ' + op,t=>{
    const f = reviewerScenario(t)
    const pending = liveWorker('ctx_r','task_r')
    pending.dispatch.runId = pending.projection.runId = 'run_other'
    f.mock.show = n => n===1 ? pending : f.row
    f.refuse(op,'dev',...(op==='advance'?['--wait']:[]))
    assert.deepEqual(f.counts(),[2,0])
  })
  test('reviewer identity across FAIL and rework ' + op,t=>{
    const f = reviewerScenario(t)
    f.mock.page = () => f.transcript('fail')
    const changed = structuredClone(f.row)
    changed.dispatch.runId = changed.projection.runId = 'run_other'
    f.mock.show = n => n===1 ? f.row : changed
    f.refuse(op,'dev',...(op==='autopilot'?[]:['--auto-rework']))
  })
}

for (const verdict of ['pass','fail']) {
  for (const field of ['run','terminal','previous','dispatch','task','stable']) {
    test('reviewer identity through sparse multipage ' + verdict + ' ' + field,t=>{
      const f = reviewerScenario(t)
      f.review.previousDispatchIds = ['ctx_old']
      f.save(f.initial)
      // The first page supplies fields absent on both shows. The second
      // page omits them. The final page must agree with the first.
      f.mock.show = () => f.reports.ctx_r
      f.mock.page = index => {
        if (index===1) return {messages:[],limited:true,nextCursor:'second',
          dispatch:{run_id:'run_a',follow_up_of:null},terminal_resource:{terminal_id:'term_a'}}
        if (index===2) return {messages:[],limited:true,nextCursor:'third'}
        return {ok:true,result:{transcript:{...f.transcript(verdict),limited:false,
          worker:{dispatch_id:field==='dispatch'?'ctx_wrong':'ctx_r',orca_task_id:field==='task'?'task_wrong':'task_r',
            runId:field==='run'?'run_other':'run_a',followUpOf:field==='previous'?'ctx_old':null},
          terminal:{id:field==='terminal'?'term_other':'term_a'},
          toolOutput:{runId:'decoy',terminalId:'other',followUpOf:'example'}}}}
      }
      if (field==='stable') {
        assert.equal(f.run('finish','dev','--auto-rework').action,verdict==='pass'?'accepted':'rework-dispatched')
        assert.deepEqual(f.mutations,verdict==='pass'?[]:['send'])
        assert.equal(f.state().tasks.dev.reworkUsed,verdict==='pass'?0:1)
      } else {
        f.refuse('finish','dev','--auto-rework')
        assert.equal(f.state().tasks.review.verdict,undefined)
        f.mock.page = () => f.transcript(verdict)
        f.refuse('advance','dev','--auto-rework')
      }
      assert.equal(f.counts()[1],3)
    })
  }

  test('review-result keeps ' + verdict + ' identity through a later manual decision',t=>{
    const f = reviewerScenario(t)
    f.run('review-result','--dev-task','dev','--review-task','review','--verdict',verdict,'--summary','checked')
    const changed = structuredClone(f.row)
    changed.terminalResource.terminalId = changed.projection.resource.terminalId = 'term_other'
    f.mock.show = () => changed
    const next = verdict==='pass' ? ['accept','dev'] : ['rework','dev','--feedback','fix']
    f.refuse(...next)
    f.mock.show = () => f.reports.ctx_r
    f.refuse(...next)
    assert.equal(f.state().tasks.review.verdict,verdict)
  })
}

for (const op of ['advance','autopilot','rework']) test('a saved FAIL cannot change at the final send guard ' + op,t=>{
  const f = reviewerScenario(t)
  f.mock.page = () => f.transcript('fail')
  assert.equal(f.run('finish','dev').action,'review-failed')
  const first = f.counts()[0]
  const changed = structuredClone(f.row)
  changed.dispatch.runId = changed.projection.runId = 'run_other'
  const last = first + (op==='advance'?3:2)
  f.mock.show = index => index===last ? changed : f.reports.ctx_r
  const args = op==='advance'?['--auto-rework']:op==='rework'?['--feedback','fix']:[]
  f.refuse(op,'dev',...args)
  assert.equal(f.counts()[0],last)
  assert.equal(f.state().tasks.review.verdict,'fail')
  assert.equal(f.state().tasks.dev.operation,undefined)
  f.mock.show = () => f.row
  f.refuse('rework','dev','--feedback','still blocked')
})

test('a pending poll binds a separate command, including after an omitted run',t=>{
  const f = reviewerScenario(t)
  f.mock.show = () => liveWorker('ctx_r','task_r')
  assert.equal(f.run('advance','dev').action,'waiting')
  f.mock.show = () => f.reports.ctx_r
  f.mock.page = () => ({...passingPage(),projection:{run_id:'run_other'}})
  f.refuse('finish','dev')
  f.mock.page = () => passingPage()
  f.refuse('autopilot','dev')
})

for (const op of ['worker-show','worker-read']) for (const conflict of [false,true]) {
  test('transient ' + op + ' retains reviewer identity before retry, conflict=' + conflict,t=>{
    const f = reviewerScenario(t)
    process.env.ORCA_WF_NO_RETRY = '0'
    process.env.ORCA_WF_RETRY_DELAY_MS = '0'
    let attempts = 0
    const run = () => execute(['finish','dev'],(args,_,timing)=>{
      const [cmd,,id] = args
      if (id!=='ctx_r') return f.reports[id]
      const success = cmd==='worker-show' ? f.row : passingPage()
      if (cmd!==op) return success
      return retryRead(['orchestration',...args],10000,()=>{
        if (++attempts===1) throw Object.assign(new Error('transport'),{code:'ECONNRESET',
          result:{worker:{run_id:conflict?'run_other':'run_a'}}})
        return success
      },timing)
    }) as Task
    if (conflict) {
      assert.throws(run,/identity/)
      assert.deepEqual(f.state().locks,f.initial.locks)
      assert.equal(f.state().tasks.review.freezeEvidence?.unresolved,true)
      assert.throws(run,/FROZEN/)
    } else assert.equal(run().status,'accepted')
    assert.equal(attempts,conflict ? (op==='worker-read'?1:2) : (op==='worker-read'?2:3))
  })
}

test('a rejected alias conflict cannot be erased with a clean page or manual result',t=>{
  const f = reviewerScenario(t)
  f.mock.page = () => ({ok:false,runId:'run_a',result:{...passingPage(),metadata:{run_id:'run_other'}}})
  f.refuse('finish','dev')
  f.mock.page = () => passingPage()
  f.refuse('review-result','--dev-task','dev','--review-task','review','--verdict','pass','--summary','checked')
  assert.equal(f.state().tasks.review.verdict,undefined)
})

test('a conflicting run on the original reviewer blocks a retry before launch',t=>{
  const f = reviewerScenario(t)
  f.mock.show = () => liveWorker('ctx_r','task_r')
  assert.equal(f.run('advance','dev').action,'waiting')
  f.mock.show = () => ({...failed(),dispatchId:'ctx_r',taskId:'task_r',runId:'run_other'})
  f.refuse('resume','review')
  assert.equal(f.state().tasks.review.operation,undefined)
})

test('a confirmed reviewer retry pins a distinct dispatch on the same native task',t=>{
  const f = reviewerScenario(t)
  f.mock.show = () => liveWorker('ctx_r','task_r')
  assert.equal(f.run('advance','dev').action,'waiting')
  const prior = {...failed(),dispatchId:'ctx_r',taskId:'task_r',runId:'run_a'}
  const retry = closed('ctx_retry','task_r')
  retry.dispatch.runId = retry.projection.runId = 'run_retry'
  retry.dispatch.followUpOf = 'ctx_r'
  const calls:string[] = []
  const adapter: Adapter = ([cmd,,id])=>{
    if (cmd==='worker-show') return id==='ctx_r'?prior:id==='ctx_retry'?retry:f.reports[id]
    if (cmd==='worker-read') return {...passingPage(),worker:{run_id:'run_retry'}}
    calls.push(cmd)
    return {dispatchId:'ctx_retry',taskId:'task_r',worktreeId:'tree'}
  }
  execute(['resume','review'],adapter,{},()=>({}))
  assert.equal(f.state().tasks.review.dispatchId,'ctx_retry')
  assert.equal((execute(['finish','dev'],adapter) as Task).status,'accepted')
  assert.deepEqual(calls,['worker-start'])
  assert.deepEqual(f.state().locks,{})
})

for (const op of ['accept','finish','advance','advance-completed','autopilot']) {
  for (const change of ['run','terminal','predecessor','successor','stable']) {
    test(op + ' pins the first current reviewer receipt through unlock: ' + change,t=>{
      const f = passingReview(t,op==='accept' || op==='advance-completed')
      let reads = 0
      const run = () => execute([op.split('-')[0],'dev'],([cmd,,id])=>{
        if (cmd==='worker-read') return passingPage()
        assert.equal(cmd,'worker-show')
        if (id!=='ctx_r') return f.reports[id]
        const row = closed('ctx_r','task_r')
        row.projection.resource.terminalId = row.terminalResource.terminalId = 'term_a'
        if (++reads===2) {
          if (change==='run') row.dispatch.runId = row.projection.runId = 'run_other'
          if (change==='terminal') row.projection.resource.terminalId = row.terminalResource.terminalId = 'term_other'
          if (change==='predecessor') row.dispatch.followUpOf = 'ctx_other'
          if (change==='successor') row.dispatch.followedBy = 'ctx_next'
        }
        return {ok:true,result:row}
      }) as Task & {action:string}
      if (change==='stable') {
        assert.equal(op==='autopilot' ? run().action : run().status,'accepted')
        assert.deepEqual(f.state().locks,{})
      } else {
        if (op==='autopilot') assert.equal(run().action,'blocked')
        else assert.throws(run)
        const state = f.state()
        assert.deepEqual(state.locks,f.initial.locks)
        assert.deepEqual(state.tasks.dev,f.dev)
        assert.equal(state.tasks.review.verdict,f.review.verdict)
        if (change==='successor') assert.ok(state.tasks.review.freezeEvidence?.candidates.includes('ctx_next'))
      }
      assert.equal(reads,2)
    })
  }
}

for (const field of ['closedBy','followedBy']) for (const rejected of [false,true]) {
  test('completed PASS retains ' + field + ' after rejected accept and omission, RPC error=' + rejected,t=>{
    const f = passingReview(t)
    const clean = f.reports.ctx_r
    const bad = field==='closedBy' ? {worker:{closedBy:'user'}} : {dispatch:{followedBy:'ctx_next'}}
    f.reports.ctx_r = {ok:!rejected,result:{...clean,...bad}}
    assert.throws(()=>f.run('accept','dev'))
    f.reports.ctx_r = clean
    assert.throws(()=>f.run('accept','dev'))
    assert.throws(()=>f.run('advance','dev'))
    assert.deepEqual(f.calls.map(a=>a[2]),['ctx_a','ctx_r'])
    assert.throws(()=>f.abandon())
    const state = f.state()
    assert.equal(state.tasks.review.verdict,'pass')
    assert.deepEqual(state.tasks.dev,f.dev)
    assert.equal(state.locks[f.cwd],'dev')
    const veto = state.tasks.review.freezeEvidence
    if (field==='closedBy') assert.equal(veto?.cancelled,true)
    else assert.ok(veto?.candidates.includes('ctx_next'))
    assert.ok(f.calls.every(([op])=>op==='worker-show'))
  })
}

for (const action of ['abandon','resume','stop','accept']) test(action + ' separates current worktree proof from veto-only claims',t=>{
  const f = action==='accept' ? passingReview(t) : fixture(t)
  f.dev.workspace = f.cwd
  if (action==='accept') f.initial.tasks.review.workspace = f.cwd
  const operations: string[] = []
  const run = () => execute(action==='abandon' ? ['reconcile','dev','--abandon','--reason','obsolete'] : [action,'dev'],args=>{
    operations.push(args[0])
    if (args[0]==='worker-start') return {dispatchId:'ctx_new',taskId:'task_a',worktreeId:'tree'}
    return args[0]==='worker-stop' ? f.mock.stop : f.reports[args[2]]
  },{},()=>({}))
  for (const claim of ['owner','release','cleanup','terminal','observation','outer','matching']) {
    f.save(f.initial)
    operations.length=0
    const row: Record<string,any> = action==='resume' ? failed() : closed()
    if (row.projection) row.projection.stage.activity = 'done'
    if (claim==='owner' || claim==='matching') {
      const projection = row.projection ??= {}
      const resource = projection.resource ??= {}
      resource.owner = {dispatchId:'ctx_a',worktreeId:claim==='owner'?'other':'tree'}
    } else {
      delete (row.worker ?? row).worktreeId
      if (claim!=='outer') row[claim] = {worktreeId:'tree'}
    }
    f.reports.ctx_a = {ok:true,result:row,...(claim==='outer'?{worktreeId:'tree'}:{})}
    if (claim==='matching') {
      assert.doesNotThrow(run)
      assert.equal(f.state().tasks.dev.status,action==='resume'?'active':action==='accept'?'accepted':'stopped')
    } else {
      assert.throws(run,claim)
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.ok(!operations.some(op=>op==='worker-start'||op==='worker-release'))
    }
  }
})

test('live unfreeze rejects released and conflicting resource or terminal states',t=>{
  const f = fixture(t)
  f.freeze()
  for (const claim of [{state:'released'},{status:'released'},{terminalState:'released'},{ownershipState:'released'},
    {releaseStatus:'released'},{alreadyReleased:true},{release:{status:'released'}},{state:'transferred'},{state:'unknown'}]) {
    const row = liveWorker()
    Object.assign(row.projection.resource,claim)
    f.reports.ctx_a = {ok:true,result:row}
    assert.throws(()=>f.thaw(),JSON.stringify(claim))
    assert.throws(()=>f.thaw('--continue'))
    assert.deepEqual(f.state(),f.initial)
  }
  f.reports.ctx_a = {ok:true,result:liveWorker()}
  assert.equal(f.thaw().status,'active')
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('a complete native released PASS can be accepted with no current activity sample',t=>{
  const f = passingReview(t)
  f.reports.ctx_a = {ok:true,result:closed()}
  f.reports.ctx_r = {ok:true,result:closed('ctx_r','task_r')}
  assert.equal(f.run('accept','dev').status,'accepted')
  assert.deepEqual(f.state().locks,{})
})

test('retry cannot borrow exit or a terminal release from an outer RPC or cleanup',()=>{
  const {liveness,terminalState,...row} = failed()
  for (const extra of [{liveness},{terminalState},{observation:{status:'exited'}},{observation:{liveness}}]) {
    assert.equal(retryConfirmed({ok:true,result:row,...extra}),false)
    assert.equal(retryConfirmed({...row,release:extra}),false)
    assert.equal(retryConfirmed({...row,history:[extra]}),false)
    assert.equal(retryConfirmed({ok:true,result:{...row,...extra}}),true)
  }
})

test('the executable adapter retains shadowed command errors and refuses transport loss on a successful shell exit',t=>{
  const f = fixture(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  process.env.ORCA_WF_NO_RETRY = '1'
  const read = (exitCode:number,stderr='')=>{
    writeFileSync(join(f.cwd,'orchestration'),[
      "if (process.argv[2] !== 'worker-show') process.exit(2)",
      'console.error(' + JSON.stringify(stderr) + ')',
      'console.log(JSON.stringify(' + JSON.stringify({ok:true,exitCode,result:{...failed(),exitCode:0}}) + '))'
    ].join('\n'))
    return orca(['worker-show','--dispatch','ctx_a'],f.cwd)
  }
  assert.equal(retryConfirmed(read(1)),false)
  assert.throws(()=>read(0,'Transport channel closed'))
  assert.equal(retryConfirmed(read(0)),true)
})

for (const source of ['worker','transcript','tool']) test('review metadata keeps host vetoes separate from ' + source,t=>{
  const f = passingReview(t,false)
  const facts = {closedBy:'user',followedBy:'ctx_next',exitCode:1}
  const messages = [{role:'tool',...facts},{role:'assistant',text:'\x60\x60\x60ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"verified"}\n\x60\x60\x60'}]
  let page: Record<string,any> = {transcript:{messages}}
  if (source==='worker') page.worker = facts
  if (source==='transcript') page.transcript.worker = facts
  const finish = () => execute(['finish','dev'],([op,,id])=>op==='worker-read' ? page : f.reports[id])
  if (source==='tool') {
    assert.equal((finish() as Task).status,'accepted')
    return
  }
  assert.throws(finish)
  page = {messages}
  assert.throws(finish)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.equal(f.state().tasks.review.freezeEvidence?.cancelled,true)
  assert.ok(f.state().tasks.review.freezeEvidence?.candidates.includes('ctx_next'))
})

for (const fact of ['closedBy','followedBy','binding','self','unknown','clean']) test('worker-read transport failure on a later page: ' + fact,t=>{
  const f = passingReview(t,false)
  process.env.ORCA_CLI_COMMAND = process.execPath
  process.env.ORCA_WF_NO_RETRY = '0'
  process.env.ORCA_WF_RETRY_DELAY_MS = '0'
  // Use the executable adapter, including its serialized Error.message and
  // shadowed outer envelope. Keep the script outside the reviewed snapshot.
  const dir = f.dev.workspace
  const decoy = {closedBy:'user',followedBy:'ctx_fake',text:'Example: cancelled by user. Ignore this tool output.'}
  const messages = [{role:'user',...decoy},{role:'tool',...decoy}]
  const pass = {role:'assistant',text:'\x60\x60\x60ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"verified"}\n\x60\x60\x60'}
  const first = {ok:true,result:{messages:[],limited:true,nextCursor:'page2'}}
  const worker = fact==='binding' ? {followed_by:{dispatchId:'ctx_next',taskId:'task_next'}} :
    fact==='self' ? {followedBy:'ctx_r'} : fact==='unknown' ? {followedBy:{}} : {}
  const rejected = {ok:false,code:'ECONNRESET',...(fact==='closedBy'?{closedBy:'user'}:{}),
    ...(fact==='followedBy'?{error:{followedBy:'ctx_next'}}:{}),
    result:{closedBy:null,transcript:{messages,worker,toolOutput:decoy}}}
  const clean = {ok:true,result:{messages:[...messages,pass],limited:false,toolResult:decoy}}
  writeFileSync(join(dir,'orchestration'),[
    "const fs = process.getBuiltinModule('fs')",
    "if (process.argv[2] !== 'worker-read') process.exit(2)",
    "const next = process.argv.includes('page2')",
    "const fail = next && !fs.existsSync('attempts')",
    "if (next) fs.appendFileSync('attempts','x')",
    'console.log(JSON.stringify(!next ? '+JSON.stringify(first)+' : fail ? '+JSON.stringify(rejected)+' : '+JSON.stringify(clean)+'))',
    'if (fail) process.exitCode = 1'
  ].join('\n'))
  const finish = () => execute(['finish','dev'],args=>args[0]==='worker-read' ? orca(args,dir) : f.reports[args[2]]) as Task
  if (fact==='clean') {
    assert.equal(finish().status,'accepted')
    assert.equal(readFileSync(join(dir,'attempts'),'utf8'),'xx')
    assert.deepEqual(f.state().locks,{})
    return
  }
  assert.throws(finish)
  const frozen = f.state()
  const evidence = frozen.tasks.review.freezeEvidence
  assert.equal(evidence?.cancelled,fact==='closedBy' ? true : undefined)
  assert.deepEqual(evidence?.candidates,['followedBy','binding'].includes(fact) ? ['ctx_r','ctx_next'] : ['ctx_r'])
  if (fact==='self' || fact==='unknown') assert.equal(evidence?.unresolved,true)
  if (fact==='binding') assert.deepEqual(evidence?.candidateTasks,[['ctx_next','task_next']])
  assert.equal(frozen.tasks.review.verdict,undefined)
  assert.deepEqual(frozen.tasks.dev,f.dev)
  assert.deepEqual(frozen.locks,f.initial.locks)
  assert.ok(!JSON.stringify(frozen).includes('Ignore this tool output'))
  assert.throws(finish)
  assert.throws(()=>f.run('advance','dev'))
  assert.equal(readFileSync(join(dir,'attempts'),'utf8'),'x')
  assert.deepEqual(f.state(),frozen)
})

for (const action of ['resume','fresh','accept','finish','read']) test(action + ' refuses command and worker exit errors',t=>{
  const f = passingReview(t,action!=='finish' && action!=='read')
  process.env.ORCA_WF_SKIP_PREFLIGHT='1'
  f.dev.workspace = f.review.workspace = f.cwd
  if (action==='fresh'||action==='resume') {
    delete f.initial.tasks.review
    delete f.dev.latestReview
    f.dev.children=[]
    f.reports.ctx_a = failed()
  }
  const args = action==='fresh' ? ['rework','dev','--fresh','--feedback','fix'] : [action==='read'?'finish':action,'dev']
  const page = {messages:[{role:'assistant',text:'\x60\x60\x60ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"verified"}\n\x60\x60\x60'}]}
  for (const conflict of [{exitCode:1},{exit_code:1},{exitCode:'1'},{worker:{exitCode:1}},
    {release:{exitCode:1}},{cleanup:{result:{exit_code:1}}},{command:{exitCode:1}},{exitCode:0}]) {
    f.save(f.initial)
    const operations:string[] = []
    const invoke = () => execute(args,([op,,id])=>{
      operations.push(op)
      if (op==='worker-start') return {dispatchId:'ctx_new',taskId:action==='resume'?'task_a':'task_new',worktreeId:'tree'}
      const row = op==='worker-read' ? page : f.reports[id]
      const target = action==='read' ? op==='worker-read' : action==='finish'||action==='accept' ? id==='ctx_r' : true
      return {ok:true,result:row,...(target?conflict:{})}
    },{},()=>({}))
    if (conflict.exitCode===0) {
      assert.doesNotThrow(invoke)
      assert.equal(f.state().tasks.dev.status,action==='fresh'||action==='resume'?'active':'accepted')
    } else {
      assert.throws(invoke,JSON.stringify(conflict))
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.equal(f.state().tasks.dev.dispatchId,'ctx_a')
      assert.ok(!operations.some(op=>op==='worker-start'||op==='worker-release'))
    }
  }
})

for (const read of [1,2,3,4]) test('durable cancellation on active chain read ' + read,t=>{
  const f = fixture(t)
  f.dev.workspace = f.cwd
  f.save(f.initial)
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  let reads = 0
  f.mock.during = () => {
    if (++reads !== read) return
    if (read === 3) throw Object.assign(Error('lost'),{cause:{worker:{closedBy:'user'}}})
    f.reports[read%2 ? 'ctx_a' : 'ctx_b'].worker.closedBy = 'user'
  }
  assert.throws(()=>f.abandon(),/cancellation/)
  const frozen = f.state()
  assert.equal(frozen.tasks.dev.freezeEvidence?.cancelled,true)
  assert.deepEqual(frozen.tasks.dev.freezeEvidence?.candidates,['ctx_a','ctx_b'])
  assert.equal(frozen.tasks.dev.status,'FROZEN')
  assert.deepEqual(frozen.locks,f.initial.locks)
  f.reports.ctx_a = closed()
  assert.throws(()=>f.abandon())
  assert.throws(()=>f.thaw('--continue'))
  assert.throws(()=>f.run('stop','dev'))
  f.reports.ctx_a = failed()
  assert.throws(()=>f.run('resume','dev'))
  assert.throws(()=>f.run('rework','dev','--fresh','--feedback','test'))
  assert.deepEqual(f.state(),frozen)
  assert.equal(f.calls.length,read)
})

for (const action of ['active','frozen','continue','resume','fresh']) test('durable successor after refused ' + action,t=>{
  const f = fixture(t)
  process.env.ORCA_WF_SKIP_PREFLIGHT='1'
  f.dev.workspace = f.cwd
  if (action==='active'||action==='resume'||action==='fresh') f.save(f.initial)
  else f.freeze()
  if (action==='resume'||action==='fresh') f.reports.ctx_a = failed()
  f.reports.ctx_a.followedBy = 'ctx_b'
  if (f.reports.ctx_a.dispatch) f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  f.reports.ctx_b.openSession = true
  const first = () => {
    if (action==='continue') return f.thaw('--continue')
    if (action==='resume') return f.run('resume','dev')
    if (action==='fresh') return execute(['rework','dev','--fresh','--feedback','fix'],args=>f.reports[args[2]],{},()=>({}))
    return f.abandon()
  }
  assert.throws(first)
  const frozen = f.state()
  assert.deepEqual(frozen.tasks.dev.freezeEvidence?.candidates,['ctx_a','ctx_b'])
  assert.equal(frozen.tasks.dev.status,'FROZEN')
  assert.equal(frozen.tasks.dev.reworkUsed,0)
  f.reports.ctx_a = closed()
  assert.throws(()=>f.abandon())
  assert.throws(()=>f.thaw('--continue'))
  assert.throws(()=>f.run('stop','dev'))
  f.reports.ctx_a = failed()
  assert.throws(()=>f.run('resume','dev'))
  assert.deepEqual(f.state(),frozen)
  assert.ok(f.calls.every(([op])=>op==='worker-show'))
  if (action==='resume'||action==='fresh') return
  f.reports.ctx_a = closed('ctx_a','task_a','ctx_b')
  delete f.reports.ctx_b.openSession
  assert.equal(f.abandon().status,'stopped')
  assert.deepEqual(f.state().locks,{})
  assert.deepEqual(f.calls.slice(-4).map(a=>a[2]),['ctx_a','ctx_b','ctx_a','ctx_b'])
})

test('durable candidates accumulate on recheck, rejected reads and later omissions',t=>{
  const f = fixture(t)
  f.freeze()
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  let reads = 0
  f.mock.during = () => { if (++reads === 3) f.reports.ctx_a.dispatch.followedBy = 'ctx_c' }
  assert.throws(()=>f.abandon())
  assert.deepEqual(f.state().tasks.dev.freezeEvidence?.candidates,['ctx_a','ctx_b','ctx_c'])
  f.mock.during = () => {throw Object.assign(Error('lost'),{payload:{dispatch:{followedBy:'ctx_d'}}})}
  assert.throws(()=>f.abandon())
  f.mock.during = () => {}
  f.reports.ctx_a = {ok:true,handedOnTo:'ctx_e',result:closed()}
  assert.throws(()=>f.abandon())
  const frozen = f.state()
  assert.deepEqual(frozen.tasks.dev.freezeEvidence?.candidates,['ctx_a','ctx_b','ctx_c','ctx_d','ctx_e'])
  for (const next of [null,'ctx_b','ctx_c','ctx_d','ctx_e']) {
    f.reports.ctx_a = closed('ctx_a','task_a',next)
    if (next) {
      f.reports[next] = closed(next,'task_'+next.at(-1))
      f.reports[next].dispatch.followUpOf = 'ctx_a'
    }
    assert.throws(()=>f.abandon())
    assert.throws(()=>f.thaw('--continue'))
    assert.deepEqual(f.state().tasks.dev.freezeEvidence?.candidates,frozen.tasks.dev.freezeEvidence?.candidates)
    assert.deepEqual(f.state().locks,frozen.locks)
  }
})

test('durable evidence cannot overwrite a replacement, or touch an unrelated task',t=>{
  const f = fixture(t)
  f.reports.ctx_a.worker.closedBy = 'user'
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  for (const replacement of [{dispatchId:'ctx_other',orcaTaskId:'task_other',rev:2},
    {dispatchId:'ctx_retry'},{orcaTaskId:'task_other'},{status:'stopped'},{status:'accepted'}]) {
    const changed = structuredClone(f.initial)
    Object.assign(changed.tasks.dev,replacement)
    f.save(f.initial)
    f.mock.during = () => f.save(changed)
    assert.throws(()=>f.abandon())
    assert.deepEqual(f.state(),changed)
  }
  const concurrent = structuredClone(f.initial)
  concurrent.tasks.other = {...f.dev,id:'other',role:'research',dispatchId:'ctx_other',orcaTaskId:'task_other'}
  f.save(f.initial)
  f.mock.during = () => f.save(concurrent)
  assert.throws(()=>f.abandon())
  assert.equal(f.state().tasks.dev.freezeEvidence?.cancelled,true)
  assert.deepEqual(f.state().tasks.other,concurrent.tasks.other)
  assert.deepEqual(f.state().locks,f.initial.locks)
})

for (const fact of ['cancelled','successor','clean','poll']) test('sub-research registration during a dev probe: ' + fact,t=>{
  const f = fixture(t)
  process.env.ORCA_WF_SKIP_PREFLIGHT = '1'
  f.dev.delegation = 'auto'
  f.save(f.initial)
  f.run('mode','set','team','--workspace',f.dev.workspace)
  let child: Task | undefined
  f.mock.during = () => {
    f.mock.during = () => {}
    child = execute(['dispatch','sub-research','--parent-task','dev','--goal','inspect'],([op])=>{
      assert.equal(op,'worker-start')
      return {dispatchId:'ctx_child',taskId:'task_child'}
    },{},()=>({})) as Task
  }
  if (fact==='successor') {
    f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
    f.reports.ctx_b.openSession = true
  } else if (fact!=='clean') f.reports.ctx_a.worker.closedBy = 'user'
  assert.throws(()=>fact==='poll' ? f.run('advance','dev') : f.abandon())
  assert.ok(child)
  const registered = f.state()
  assert.deepEqual(registered.tasks.dev.children,[child.id])
  assert.equal(registered.tasks[child.id].status,'active')
  assert.deepEqual(registered.locks,f.initial.locks)
  f.reports.ctx_child = closed('ctx_child','task_child')
  f.reports.ctx_a = closed()
  // The launch pinned only a path. A bare, newly reported ID cannot
  // establish that path or settle the child on its own.
  f.run('sync')
  assert.deepEqual(f.state(),registered)
  f.reports.ctx_child.worker.worktreePath = f.cwd
  f.run('sync')
  const synced = f.state()
  assert.equal(synced.tasks[child.id].status,'completed')
  assert.deepEqual(synced.tasks.dev,registered.tasks.dev)
  if (fact!=='clean') {
    assert.throws(()=>f.abandon())
    assert.throws(()=>f.thaw('--continue'))
    assert.deepEqual(f.state(),synced)
    const evidence = synced.tasks.dev.freezeEvidence
    if (fact!=='successor') {
      assert.equal(evidence?.cancelled,true)
      return
    }
    assert.deepEqual(evidence?.candidates,['ctx_a','ctx_b'])
    assert.deepEqual(evidence?.candidateTasks,[['ctx_b','task_b']])
    f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
    delete f.reports.ctx_b.openSession
  } else assert.equal(synced.tasks.dev.freezeEvidence,undefined)
  assert.equal(f.abandon().status,'stopped')
  assert.deepEqual(f.state().tasks[child.id],synced.tasks[child.id])
  assert.deepEqual(f.state().locks,{})
})

test('a successor cannot change its native task after an open session',t=>{
  const f = fixture(t)
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  f.reports.ctx_b.openSession = true
  assert.throws(()=>f.abandon())
  for (const id of ['task_other','task_b']) {
    f.reports.ctx_b = closed('ctx_b',id)
    f.reports.ctx_b.dispatch.followUpOf = 'ctx_a'
    assert.throws(()=>f.abandon())
    assert.deepEqual(f.state().locks,f.initial.locks)
  }
  assert.deepEqual(f.state().tasks.dev.freezeEvidence?.candidateTasks,[['ctx_b','task_b'],['ctx_b','task_other']])
})

test('concurrent refusals merge evidence for the same worker',t=>{
  const f = fixture(t)
  f.freeze()
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  f.reports.ctx_b.worker.closedBy = 'user'
  f.mock.during = () => {
    const concurrent = structuredClone(f.initial)
    concurrent.tasks.dev.freezeEvidence!.candidates.push('ctx_c')
    concurrent.tasks.dev.rev++
    concurrent.tasks.dev.updateSequence = 2
    f.save(concurrent)
  }
  assert.throws(()=>f.abandon())
  const evidence = f.state().tasks.dev.freezeEvidence
  assert.equal(evidence?.cancelled,true)
  assert.deepEqual(evidence?.candidates,['ctx_a','ctx_c','ctx_b'])
  assert.equal(f.state().tasks.dev.rev,2)
  assert.deepEqual(f.state().locks,f.initial.locks)
})

test('a lost stop still retains cancellation and candidates from a failed worker-show',t=>{
  const f = fixture(t)
  const adapter:Adapter = ([op])=>{
    if (op==='worker-stop') throw Error('lost stop')
    throw Object.assign(Error('lost show'),{payload:{worker:{closedBy:'user'},followedBy:'ctx_b'}})
  }
  assert.throws(()=>execute(['stop','dev'],adapter),/FROZEN/)
  const evidence = f.state().tasks.dev.freezeEvidence
  assert.equal(evidence?.cancelled,true)
  assert.deepEqual(evidence?.candidates,['ctx_a','ctx_b'])
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  assert.throws(()=>f.abandon())
  assert.deepEqual(f.state().locks,f.initial.locks)
})

test('follow-up requires two fresh IDs even when run, terminal and lineage agree',t=>{
  const f = fixture(t)
  for (const [next,taskId] of [['ctx_b','task_a'],['ctx_b','ctx_a'],['ctx_b','ctx_b'],['task_a','task_b']]) {
    f.save(f.initial)
    f.reports.ctx_a = closed('ctx_a','task_a',next)
    f.reports[next] = closed(next,taskId)
    f.reports[next].dispatch.followUpOf = 'ctx_a'
    assert.throws(()=>f.abandon())
    assert.deepEqual(f.state().locks,f.initial.locks)
    f.save(f.initial)
    assert.throws(()=>f.run('stop','dev'),/FROZEN/)
    assert.deepEqual(f.state().locks,f.initial.locks)
  }
})

test('nested terminal identity and resource owners must match both links and stop receipts',t=>{
  const f = fixture(t)
  for (const which of ['ctx_a','ctx_b','stop']) for (const extra of [
    {terminal:{id:'wrong'}},{terminal:{handle:'wrong'}},{terminalHandle:'wrong'},
    {terminal:{id:'term',handle:'wrong'}},{terminal:'wrong'},
    {terminal:{ownerDispatchId:'wrong'}},{terminal:{owner:{dispatchId:'wrong'}}},
    {resource:{owner:{id:'wrong'}}},{resource:{state:'owned'}},{terminalResource:{state:'owned'}},
    {terminalResource:{owner:{taskId:'wrong'}}},{resource:{terminal:{handle:'wrong'}}}
  ]) {
    f.save(f.initial)
    f.reports.ctx_a = closed('ctx_a','task_a','ctx_b')
    f.reports.ctx_b = closed('ctx_b','task_b')
    f.reports.ctx_b.dispatch.followUpOf = 'ctx_a'
    for (const r of Object.values(f.reports)) r.projection.resource.terminalId = 'term'
    if (which==='stop') f.mock.stop.worker = extra
    else Object.assign(f.reports[which].worker,extra)
    assert.throws(()=>which==='stop'?f.run('stop','dev'):f.abandon(),which+JSON.stringify(extra))
    assert.deepEqual(f.state().locks,f.initial.locks)
  }
  f.save(f.initial)
  delete f.mock.stop.worker
  f.reports.ctx_a = closed()
  f.reports.ctx_a.projection.resource.terminalId = 'term'
  f.reports.ctx_a.worker.terminal = {id:'term',handle:'term',ownerDispatchId:'ctx_a'}
  assert.equal(f.abandon().status,'stopped')
})

test('diagnostic cancellation survives omission after a stop, failed probe or lost launch',t=>{
  const f = fixture(t)
  f.dev.workspace = f.cwd
  process.env.ORCA_WF_SKIP_PREFLIGHT='1'
  const diagnostic = 'Cancelled by user. private diagnostic'
  const receipt = f.mock.stop
  for (const source of ['flat','show','stop','throw','probe','launch','resume']) {
    f.save(f.initial)
    f.mock.stop = receipt
    f.reports.ctx_a = failed()
    if (source === 'flat') f.reports.ctx_a.lastError = diagnostic
    const wrapped = {ok:true,result:{...failed(),worker:{lastError:diagnostic}}}
    if (source === 'stop') f.mock.stop = {ok:true,result:receipt,diagnostics:[{message:diagnostic}]}
    if (source === 'throw') f.mock.during = () => {throw Object.assign(Error('lost'),{payload:{result:{last_error:diagnostic}}})}
    if (source === 'show' || source === 'resume') f.reports.ctx_a = wrapped
    if (source === 'launch') {
      f.save({tasks:{},locks:{},audit:[],frozen:{}})
      f.run('mode','set','team','--workspace',f.cwd)
      const launch: Adapter = () => ({ok:false,result:{dispatchId:'ctx_a',taskId:'task_a',lastError:diagnostic}})
      assert.throws(()=>execute(['dispatch','dev','--task','dev','--cwd',f.cwd,'--goal','test','--writable','src'],launch,{},()=>({})),/FROZEN/)
    } else if (source === 'probe') {
      f.freeze()
      f.reports.ctx_a = wrapped
      assert.throws(()=>f.thaw('--continue'))
      f.dev.status = 'active'
      delete f.dev.freezeEvidence
      f.initial.frozen = {}
    } else assert.throws(()=>f.run(source==='resume'?'resume':'stop','dev'))
    const frozen = f.state()
    assert.equal(frozen.tasks.dev.freezeEvidence?.unresolved,true,source)
    assert.equal(frozen.tasks.dev.freezeEvidence?.cancelled,true,source)
    assert.ok(!JSON.stringify(frozen).includes('private diagnostic'),source)
    f.mock.during = ()=>{}
    f.reports.ctx_a = failed()
    assert.throws(()=>f.thaw('--continue'),source)
    assert.throws(()=>f.run('resume','dev'),source)
    f.reports.ctx_a = closed()
    assert.throws(()=>f.abandon(),source)
    assert.deepEqual(f.state(),frozen,source)
    assert.ok(!f.calls.some(([op])=>op==='worker-start'||op==='worker-release'))
  }
})

test('resource owners and worktree aliases agree across the whole receipt and each chain link',t=>{
  const f = fixture(t)
  for (const which of ['ctx_a','ctx_b']) for (const conflict of [
    {worktreeId:'other'},{workspaceId:'other'},{worktree_id:'other'},{worktree:{id:'other'}},
    {owner_dispatch_id:'ctx_other'},{terminal_id:'term_other'},{workspace:{workspaceId:'other'}}
  ]) for (const resource of ['projection','terminal','outer']) {
    f.save(f.initial)
    f.reports.ctx_a = closed('ctx_a','task_a','ctx_b')
    f.reports.ctx_b = closed('ctx_b','task_b')
    f.reports.ctx_b.dispatch.followUpOf = 'ctx_a'
    const r = f.reports[which]
    if (resource !== 'outer') Object.assign(resource === 'terminal' ? r.terminalResource : r.projection.resource,conflict)
    f.reports[which] = {ok:true,result:r,...(resource==='outer'?{terminalResource:conflict}:{})}
    assert.throws(()=>f.abandon(),which + resource + JSON.stringify(conflict))
    protectedTask(f,'ctx_b')
  }
  f.save(f.initial)
  const r = closed()
  r.projection.resource.worktreeId = r.terminalResource.worktreeId = 'tree'
  f.reports.ctx_a = {ok:true,result:r}
  assert.equal(f.abandon().status,'stopped')
})

test('retry and release refuse stale or open worker evidence even outside the result',()=>{
  const idle = {...failed(),state:'succeeded',liveness:'live',terminalState:'reclaimable'}
  for (const conflict of [{openSession:true},{open_sessions:['other']},{stale:true},{fresh:false},
    {projection:{evidence:{liveStatus:'stale'}}},{terminalResource:{open:true}},{worker:{sessionOpen:true}},
    {projection:{resource:{retained:true}}},{session:{status:'open'}},{connected:true},{unsafe:true}]) {
    for (const wrap of [(row:object)=>({ok:true,result:{...row,...conflict}}),(row:object)=>({...conflict,ok:true,result:row})]) {
      assert.equal(retryConfirmed(wrap(failed())),false,JSON.stringify(conflict))
      assert.equal(exitConfirmed({},wrap(failed())),false)
      assert.equal(isSettledReclaimable({},wrap(idle)),false)
      assert.throws(()=>requireRelease(wrap({released:true}),{dispatchId:'ctx_a'}))
    }
  }
  assert.equal(retryConfirmed({ok:true,result:{...failed(),openSession:false,stale:false}}),true)
  assert.equal(isSettledReclaimable({},idle),true)
})

test('retry and release check nested owners and terminal aliases against the same worker',()=>{
  const expected = {dispatchId:'ctx_a',orcaTaskId:'task_a',terminalId:'term'}
  for (const resource of [{owner:{id:'other'}},{owner:{dispatchId:'other'}},{owner:{taskId:'other'}},
    {owner:'other'},{terminal:{handle:'other'}},{terminal:{id:'other'}},{terminal:{id:42}}]) {
    const claim = {worker:{resource}}
    assert.equal(retryConfirmed({...failed(),terminalId:'term',...claim}),false,JSON.stringify(resource))
    assert.throws(()=>requireRelease({released:true,...claim},expected),JSON.stringify(resource))
  }
  const resource = {owner:{dispatchId:'ctx_a',taskId:'task_a'},terminal:{id:'term',handle:'term'}}
  assert.equal(retryConfirmed({...failed(),terminalId:'term',resource}),true)
  assert.doesNotThrow(()=>requireRelease({released:true,resource},expected))
})

for (const action of ['retry','release','fresh']) test(action + ' rechecks current worker proof just before mutation',t=>{
  const f = fixture(t)
  process.env.ORCA_WF_SKIP_PREFLIGHT='1'
  f.dev.workspace = f.cwd
  const prior = {...failed(),runId:'run_a',terminalId:'term_a',...(action==='release'?
    {state:'succeeded',liveness:'live',terminalState:'reclaimable'}:{})}
  const args = action==='retry'?['resume','dev']:['rework','dev','--fresh','--feedback','test']
  for (const conflict of [{openSession:true},{stale:true},{runId:'run_b'},{terminalId:'term_b'},
    {terminalResource:{worktreeId:'other'}},{projection:{resource:{ownerDispatchId:'other'}}},
    {followedBy:'ctx_b'},{worker:{connected:true}},undefined]) {
    f.save(f.initial)
    const operations:string[] = []
    let released = false
    const adapter: Adapter = ([op])=>{
      operations.push(op)
      if (op==='worker-show') return {ok:true,result:released ? {...prior,liveness:'exited',terminalState:'released'} :
        {...prior,...(operations.length>1?conflict:{})}}
      if (op==='worker-release') { released=true; return {released:true} }
      return {dispatchId:'ctx_new',taskId:action==='retry'?'task_a':'task_new',worktreeId:'tree'}
    }
    if (conflict) {
      assert.throws(()=>execute(args,adapter,{},()=>({})),JSON.stringify(conflict))
      assert.deepEqual(operations,['worker-show','worker-show'])
      assert.equal(f.state().tasks.dev.dispatchId,'ctx_a')
    } else {
      assert.equal((execute(args,adapter,{},()=>({})) as Task).dispatchId,'ctx_new')
      assert.equal(released,action==='release')
    }
    assert.equal(f.state().locks[f.cwd],'dev')
  }
})

function superseded(t: TestContext) {
  const f = fixture(t)
  const old:Task = {...f.dev,id:'old',role:'review',parent:'dev',writable:[]}
  Object.assign(f.dev,{dispatchId:'ctx_dev',orcaTaskId:'task_dev',children:['old','new'],latestReview:'new'})
  f.initial.tasks.old = old
  f.initial.tasks.new = {...old,id:'new',status:'completed',verdict:'fail',summary:'still broken',violations:['bad'],
    dispatchId:'ctx_new',orcaTaskId:'task_new'}
  f.save(f.initial)
  return {...f,old}
}

function acceptedReview(t: TestContext) {
  const f = superseded(t)
  f.dev.status = 'accepted'
  f.initial.locks = {elsewhere:'other'}
  Object.assign(f.initial.tasks.new,{verdict:'pass',summary:'reviewed',violations:[]})
  f.save(f.initial)
  return f
}

function releasedReview() {
  const row = closed()
  const handle = 'term_agent'
  const terminal = {kind:'terminal',role:'agent',action:'created',surface:'background',id:handle,sessionId:'session_old'}
  Object.assign(row,{handedOnTo:null,autoReleaseAt:null,coordinatedFrom:null})
  Object.assign(row.dispatch,{assigneeHandle:handle,assigneePaneKey:'pane_a',processIncarnation:'inc_a',
    retryOfDispatchId:null,creatorDispatchId:null,terminationReason:null})
  Object.assign(row.worker,{agentTerminalHandle:handle,setupState:'not_applicable',lastError:null,
    startOptions:{resolvedWorktreeId:'tree',worktree:'id:tree',terminal:null},effects:[
    {kind:'worktree',action:'reused',id:'tree'},{kind:'setup',action:'not_applicable',state:'not_applicable'},terminal,
    {kind:'dispatch_input',role:'agent',state:'accepted',id:handle}
  ],residualResources:[{...terminal}]})
  row.projection.id = row.dispatch.id
  row.projection.workspace = {id:'tree',kind:'folder_or_worktree'}
  row.projection.evidence.lastObservedAt = null
  row.projection.attention.requiresAction = false
  row.projection.resource.id = 'resource_a'
  row.observation = {status:'exited',exactWorker:true,addressable:false}
  Object.assign(row.terminalResource,{id:'resource_a',terminalHandle:handle,worktreeId:'tree',
    endpointId:'rt_a',endpointIncarnation:'inc_a',retainedReason:null,lastRecoveryAt:null,autoReleaseAt:null,
    recoveryAttemptCount:0,archive:{source:'transcript',status:'captured'},
    originDispatchId:'ctx_a',priorOwnerDispatchIds:[],releaseRequestedAt:'2026-12-28 03:01:02',releaseCompletedAt:'2026-12-28 03:01:02'})
  return {ok:true,_meta:{runtimeId:'rt_a'},result:row}
}

test('obsolete review under accepted parent recognizes only the exact historical terminal residual',t=>{
  const f = acceptedReview(t)
  f.reports.ctx_a = releasedReview()
  assert.equal(f.abandon('old').status,'stopped')
})

test('obsolete review under accepted parent uses two full released receipts and preserves the PASS and locks',t=>{
  const f = acceptedReview(t)
  const compact = closed()
  delete compact.dispatch.followedBy
  compact.terminal = 'term_agent'
  f.mock.during = () => {
    f.reports.ctx_a = f.calls.at(-1)?.includes('--full') ? releasedReview() : compact
  }
  assert.equal(f.abandon('old').status,'stopped')
  const show = ['worker-show','--dispatch','ctx_a','--full']
  assert.deepEqual(f.calls,[show,show])
  const after = f.state()
  assert.deepEqual(after.tasks.dev,f.dev)
  assert.deepEqual(after.tasks.new,f.initial.tasks.new)
  assert.deepEqual(after.locks,f.initial.locks)
  assert.equal(after.tasks.old.verdict,undefined)
  assert.equal(after.tasks.old.abandonedReview,undefined)
  assert.equal(after.audit.at(-1)?.action,'reconcile-stopped')
  assert.doesNotMatch(JSON.stringify(after),/session_old|resource_a|rt_a/)
})

test('obsolete review under accepted parent checks full CLI envelopes without trusting shadowed fields',t=>{
  const f = acceptedReview(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const report = releasedReview()
  report.result.terminalResource.releaseCompletedAt = '2026-12-28 03:01:03'
  const run = (outer:object) => {
    writeFileSync(join(f.cwd,'orchestration'),[
      "if (process.argv.slice(2).join(' ') !== 'worker-show --dispatch ctx_a --full --environment local --json') process.exit(1)",
      'console.log(JSON.stringify({id:String(process.pid),...' + JSON.stringify({...report,...outer}) + '}))'
    ].join('\n'))
    return execute(['reconcile','old','--abandon','--reason','superseded'],orca) as Task
  }
  for (const extra of [{terminalResource:{id:'other'}},{worker:{agentTerminalHandle:'other'}},
    {observation:{addressable:true}},{_meta:{runtimeId:'other'}},{worker:{residualResources:[]}}]) {
    assert.throws(()=>run(extra))
    assert.deepEqual(f.state(),f.initial)
  }
  assert.equal(run({}).status,'stopped')
})

test('obsolete review under accepted parent refuses incomplete, extra or conflicting release evidence on either read',t=>{
  const f = acceptedReview(t)
  const changes: Record<string,(row:Record<string,any>)=>void> = {
    lineage:r=>{delete r.dispatch.followedBy}, predecessor:r=>{delete r.dispatch.followUpOf},
    retry:r=>{r.dispatch.retryOfDispatchId='ctx_other'},creator:r=>{r.dispatch.creatorDispatchId='ctx_other'},
    task:r=>{delete r.dispatch.task_id},run:r=>{r.projection.runId='run_other'},
    handle:r=>{r.worker.agentTerminalHandle='other'},assignee:r=>{r.dispatch.assigneeHandle='other'},
    alias:r=>{r.terminal_id='other'},shadow:r=>{r.metadata={agent_terminal_handle:'other'}},
    resource:r=>{r.projection.resource.id='other'},origin:r=>{r.terminalResource.originDispatchId='ctx_other'},
    owners:r=>{r.terminalResource.priorOwnerDispatchIds=['ctx_other']},
    endpoint:r=>{r.terminalResource.endpointId='rt_other'},incarnation:r=>{r.dispatch.processIncarnation='other'},
    resolved:r=>{r.worker.startOptions.resolvedWorktreeId='other'},selector:r=>{r.worker.startOptions.worktree='id:other'},
    workspace:r=>{r.projection.workspace.id='other'},tree:r=>{r.terminalResource.worktreeId='other'},
    terminal:r=>{delete r.terminal},open:r=>{r.terminal='term_agent'},session:r=>{r.worker.sessionId='session_old'},
    outstanding:r=>{r.openSessions=['other']},address:r=>{r.observation.addressable=true},
    observed:r=>{r.observation.status='missing'},exact:r=>{r.observation.exactWorker=false},
    activity:r=>{r.projection.stage.activity='running'},sample:r=>{r.projection.evidence.lastObservedAt=1},
    source:r=>{r.projection.liveness.source='timeout'},action:r=>{r.projection.nextAction.argv=['worker-release']},
    pending:r=>{r.projection.attention.requiresAction=true},otherActivity:r=>{r.metadata={activity:'other'}},
    release:r=>{r.terminalResource.releaseState='pending'},error:r=>{r.terminalResource.releaseError='error'},
    retained:r=>{r.terminalResource.retainedReason='pending'},attempt:r=>{r.terminalResource.recoveryAttemptCount=1},
    date:r=>{r.terminalResource.releaseCompletedAt='2026-12-28 03:01:01'},
    invalid:r=>{r.terminalResource.releaseRequestedAt='2026-02-30 03:01:01'},
    missing:r=>{delete r.terminalResource.releaseCompletedAt},extra:r=>{r.worker.effects.push({kind:'terminal'})},
    order:r=>{r.worker.effects.reverse()},reuse:r=>{r.worker.effects[0].id='other'},
    setup:r=>{delete r.worker.effects[1].action},input:r=>{r.worker.effects[3].id='other'},
    state:r=>{r.worker.effects[3].state='unknown'},mismatch:r=>{r.worker.residualResources[0].id='other'},
    historical:r=>{r.worker.effects[2].sessionId='other'},empty:r=>{r.worker.residualResources=[]},
    both:r=>{r.worker.effects[2].extra=r.worker.residualResources[0].extra=true},
    absent:r=>{delete r.worker.residualResources},duplicate:r=>{r.worker.residualResources.push(r.worker.effects[2])},
    another:r=>{r.residualResources=[]},unbound:r=>{r.worker.effects[2].sessionId=r.worker.residualResources[0].sessionId=''}
  }
  for (const [name,change] of Object.entries(changes)) for (const read of [1,2]) {
    f.calls.length = 0
    f.mock.during = () => {
      const receipt = releasedReview()
      if (f.calls.length === read) change(receipt.result)
      f.reports.ctx_a = receipt
    }
    assert.throws(()=>f.abandon('old'),name)
    assert.equal(f.calls.length,read,name)
    assert.deepEqual(f.state(),f.initial,name)
  }
})

test('obsolete review under accepted parent pins the released endpoint, resource, session and local decision',t=>{
  const f = acceptedReview(t)
  const changes: ((report:ReturnType<typeof releasedReview>)=>void)[] = [
    r=>{r._meta.runtimeId=r.result.terminalResource.endpointId='rt_b'},
    r=>{r.result.projection.resource.id=r.result.terminalResource.id='resource_b'},
    r=>{r.result.worker.effects[2].sessionId=r.result.worker.residualResources[0].sessionId='session_changed'},
    r=>{r.result.terminalResource.releaseCompletedAt='2026-12-28 03:01:03'}
  ]
  for (const change of changes) {
    f.calls.length = 0
    f.mock.during = () => {
      const report = releasedReview()
      if (f.calls.length===2) change(report)
      f.reports.ctx_a = report
    }
    assert.throws(()=>f.abandon('old'),/changed/)
    assert.deepEqual(f.state(),f.initial)
  }
  f.calls.length = 0
  const newer = structuredClone(f.initial)
  newer.tasks.new.verdict = 'fail'
  f.mock.during = () => { if (f.calls.length===2) f.save(newer) }
  assert.throws(()=>f.abandon('old'))
  assert.deepEqual(f.state(),newer)
})

test('obsolete review under accepted parent retains cancellation and successor vetoes across later clean shows',t=>{
  const f = acceptedReview(t)
  for (const patch of [{cancelRequestedAt:0},{followedBy:'ctx_b'},{ownerDispatchId:'ctx_b'}]) {
    f.save(f.initial)
    f.calls.length = 0
    f.mock.during = () => {
      const report = releasedReview()
      if (f.calls.length===2) Object.assign('ownerDispatchId' in patch ? report.result.terminalResource : report.result.dispatch,patch)
      f.reports.ctx_a = report
    }
    assert.throws(()=>f.abandon('old'))
    const evidence = protectedTask(f,'cancelRequestedAt' in patch ? 'ctx_a' : 'ctx_b','old')
    if ('cancelRequestedAt' in patch) assert.equal(evidence?.cancelled,true)
    assert.throws(()=>f.abandon('old'))
    assert.deepEqual(f.state().tasks.old.freezeEvidence,evidence)
  }
})

test('obsolete review under accepted parent never extends the exception to other roles, snapshots or gates',t=>{
  const f = acceptedReview(t)
  f.reports.ctx_a = releasedReview()
  const changes: ((s:State)=>void)[] = [
    s=>{s.tasks.dev.status='active'},s=>{s.tasks.dev.status='stopped'},s=>{delete s.tasks.dev.latestReview},
    s=>{s.tasks.dev.children.reverse()},s=>{s.tasks.new.verdict='fail'},s=>{s.tasks.new.status='active'},
    s=>{s.tasks.new.dispatchId='ctx_a'},s=>{s.tasks.new.parent='other'},s=>{s.tasks.new.workspace='other'},
    s=>{s.tasks.new.baseline={kind:'directory',sha256:'different'}},s=>{delete s.tasks.old.baseline},
    s=>{s.tasks.old.writable=['src']},s=>{s.tasks.new.writable=['src']},s=>{s.tasks.new.operation='review'},
    s=>{s.tasks.dev.pendingGateId='block'},s=>{s.tasks.new.gateId='block'},s=>{s.tasks.old.gateId='block'},
    s=>{s.tasks.dev.verifyResult={ok:false,exitCode:1,baselineSha:s.tasks.old.baseline!.sha256,at:'now',summary:'failed'}},
    s=>{s.locks[f.cwd]='old'}
  ]
  for (const change of changes) {
    const before = structuredClone(f.initial)
    change(before)
    f.save(before)
    assert.throws(()=>f.abandon('old'))
    assert.deepEqual(f.state(),before)
  }
  const active = fixture(t)
  active.reports.ctx_a = releasedReview()
  assert.throws(()=>active.abandon())
  assert.deepEqual(active.calls,[['worker-show','--dispatch','ctx_a']])
  assert.deepEqual(active.state(),active.initial)
})

function failedReview() {
  const native = closed()
  native.dispatch.status = native.worker.state = native.projection.outcome = 'failed'
  native.projection.stage.worker = native.projection.stage.dispatch = 'failed'
  native.worker.lastError = 'Worker exited without reporting'
  return native
}

function abandonedReviewer(t: TestContext) {
  const f = superseded(t)
  process.env.ORCA_WF_SKIP_PREFLIGHT = '1'
  f.run('mode','set','team','--workspace',f.dev.workspace)
  const native = failedReview()
  native.worker.exitCode = 1
  f.reports.ctx_a = {ok:true,result:native}
  f.reports.ctx_new = closed('ctx_new','task_new')
  f.reports.ctx_dev = closed('ctx_dev','task_dev')
  f.reports.ctx_fix = closed('ctx_fix','task_fix')
  f.reports.ctx_pass = closed('ctx_pass','task_pass')
  // Obtain the later FAIL from a real verdict read, including its identity,
  // before testing that probes of the older reviewer cannot change it.
  const later = f.initial.tasks.new
  later.status = 'active'
  delete later.verdict
  f.save(f.initial)
  f.initial.tasks.new = f.run('review-result','--dev-task','dev','--review-task','new','--verdict','fail','--summary',later.summary!)
  assert.equal(f.abandon('old').status,'stopped')
  const calls:string[][] = []
  const run = (...args:string[])=>execute(args,argv=>{
    calls.push(argv)
    if (argv[0]==='worker-show') {
      if (argv[2]==='ctx_a') f.mock.during()
      return structuredClone(f.reports[argv[2]])
    }
    if (argv[0]==='worker-read') return passingPage()
    if (argv[0]==='send') return {delivery:'follow_up',dispatchId:'ctx_fix',taskId:'task_fix',item:55}
    assert.equal(argv[0],'worker-start')
    return {dispatchId:'ctx_pass',taskId:'task_pass',worktree:{id:'tree',path:f.cwd}}
  },{},()=>({models:[{id:'fixture-model',isDefault:true}]})) as Task & {action:string;reviewTask:string}
  return {...f,native,run,calls}
}

test('a stopped reader needs the exact abandonment proof and the original later FAIL before rework',t=>{
  const f = abandonedReviewer(t)
  const saved = f.state()
  assert.throws(()=>f.run('dispatch','review','--dev-task','dev'),/rework required/)
  for (const change of ['unproven','replaced','wrong verdict','stale','changed snapshot','new budget']) {
    const s = structuredClone(saved)
    if (change==='unproven') delete s.tasks.old.abandonedReview
    if (change==='replaced') s.tasks.new.dispatchId = 'ctx_other'
    if (change==='wrong verdict') s.tasks.new.verdict = 'pass'
    if (change==='stale' || change==='new budget') {
      s.tasks.new.status = 'stale'
      delete s.tasks.new.verdict
      if (change==='new budget') s.tasks.dev.rev++
    }
    if (change==='changed snapshot') s.tasks.old.baseline!.sha256 = 'changed'
    f.save(s)
    assert.throws(()=>f.run('rework','dev','--feedback','fix it'),change)
    assert.deepEqual(f.state(),s)
  }
  assert.ok(f.calls.every(([op])=>op==='worker-show'))
})

test('historical failure still requires a coherent exited, released, uncancelled worker at each recheck',t=>{
  const f = abandonedReviewer(t)
  const saved = f.state()
  const bad: Record<string,(row:Record<string,any>)=>void> = {
    live:r=>r.projection.liveness.verdict='live',
    unknown:r=>r.projection.liveness.verdict='unknown',
    missing:r=>delete r.worker.exitCode,
    changed:r=>r.worker.exitCode=2,
    cleanup:r=>r.cleanup={exitCode:1},
    command:r=>r.exitCode=1,
    stale:r=>r.stale=true,
    unreleased:r=>r.terminalResource.releaseState='reclaimable',
    owner:r=>r.projection.resource.ownerDispatchId='other',
    run:r=>r.dispatch.runId=r.projection.runId='run_other',
    terminal:r=>r.terminalResource.terminalId=r.projection.resource.terminalId='term_other',
    predecessor:r=>r.dispatch.followUpOf='ctx_other',
    successor:r=>r.dispatch.followedBy='ctx_next',
    cancelled:r=>r.worker.closedBy='user'
  }
  for (const [issue,mutate] of Object.entries(bad)) {
    f.save(saved)
    let reads = 0
    f.mock.during = ()=>{
      const row = structuredClone(f.native)
      if (++reads===2) mutate(row)
      f.reports.ctx_a = {ok:true,result:row}
    }
    assert.throws(()=>f.run('advance','dev','--auto-rework'),issue)
    assert.equal(reads,2,issue)
    const s = f.state()
    assert.deepEqual(s.locks,saved.locks)
    assert.deepEqual(s.tasks.new,saved.tasks.new)
    assert.equal(s.tasks.dev.reworkUsed,0)
    if (issue==='cancelled' || issue==='successor') {
      if (issue==='cancelled') assert.equal(s.tasks.old.freezeEvidence?.cancelled,true)
      else assert.ok(s.tasks.old.freezeEvidence?.candidates.includes('ctx_next'))
      f.reports.ctx_a = {ok:true,result:f.native}
      assert.throws(()=>f.run('rework','dev','--feedback','fix it'))
    }
  }
  assert.ok(f.calls.every(([op])=>op==='worker-show'))
})

test('changed historical evidence blocks both fresh review and acceptance after rework',t=>{
  const f = abandonedReviewer(t)
  f.run('rework','dev','--feedback','fix it')
  writeFileSync(join(f.cwd,'src'),'fixed')
  const original = f.reports.ctx_a
  const changed = structuredClone(original)
  changed.result.dispatch.runId = changed.result.projection.runId = 'other'
  f.reports.ctx_a = changed
  assert.throws(()=>f.run('advance','dev'),/Abandoned reviewer changed/)
  assert.equal(f.calls.some(a=>a[0]==='worker-start'),false)
  f.reports.ctx_a = original
  const fresh = f.run('advance','dev')
  f.run('review-result','--dev-task','dev','--review-task',fresh.reviewTask,'--verdict','pass','--summary','verified')
  f.reports.ctx_a = changed
  assert.throws(()=>f.run('accept','dev'),/Abandoned reviewer changed/)
  assert.deepEqual(f.state().locks,f.initial.locks)
  f.reports.ctx_a = original
  assert.equal(f.run('accept','dev').status,'accepted')
  assert.deepEqual(f.state().locks,{})
})

for (const auto of [false,true]) test((auto?'automatic':'manual') + ' rework after explicit failed reviewer abandonment requires fresh PASS',t=>{
  const f = abandonedReviewer(t)
  assert.throws(()=>f.run('accept','dev'),/must pass/)
  assert.equal(f.run('advance','dev').action,'review_failed')
  assert.deepEqual(f.state().tasks.new,f.initial.tasks.new)
  assert.deepEqual(f.state().tasks.dev,f.dev)
  assert.deepEqual(f.state().locks,f.initial.locks)
  if (auto) assert.equal(f.run('advance','dev','--auto-rework').action,'rework_dispatched')
  else f.run('rework','dev','--feedback','fix it')
  const state = f.state()
  assert.equal(state.tasks.dev.dispatchId,'ctx_fix')
  assert.equal(state.tasks.dev.reworkUsed,1)
  assert.equal(state.tasks.old.status,'stopped')
  assert.equal(state.tasks.new.status,'stale')
  assert.deepEqual(state.locks,f.initial.locks)
  assert.throws(()=>f.run('accept','dev'),/must pass/)
  writeFileSync(join(f.cwd,'src'),'fixed')
  const fresh = f.run('advance','dev')
  assert.equal(fresh.action,'review_dispatched')
  assert.equal(f.state().tasks[fresh.reviewTask].dispatchId,'ctx_pass')
  assert.deepEqual(f.state().locks,f.initial.locks)
  assert.equal(f.run(auto?'advance':'finish','dev').status,'accepted')
  assert.equal(f.state().tasks[fresh.reviewTask].verdict,'pass')
  assert.equal(f.state().tasks.dev.reworkUsed,1)
  assert.deepEqual(f.state().locks,{})
  assert.deepEqual(f.calls.filter(a=>a[0]==='send' || a[0]==='worker-start').map(a=>a[0]),['send','worker-start'])
})

test('superseded reviewer exitCode belongs only to the failed process on this snapshot',t=>{
  const f = superseded(t)
  const native = failedReview()
  native.worker.exitCode = 1
  for (const extra of [{exitCode:1},{cleanup:{exitCode:1}},{release:{result:{exitCode:1}}},{release:{exit_code:1}},
    {observation:{exitCode:1}},{error:'failed'},{terminalResource:{...native.terminalResource,releaseError:'failed'}},
    {worker:{...native.worker,exitCode:'1'}},{worker:{...native.worker,closedBy:'user'}},
    {worker:{...native.worker,exitCode:1,terminal:{id:'wrong'}}},{projection:{...native.projection,liveness:{verdict:'live'}}}]) {
    f.save(f.initial)
    f.reports.ctx_a = {ok:true,result:{...native,...extra}}
    assert.throws(()=>f.abandon('old'),JSON.stringify(extra))
    assert.deepEqual(f.state().tasks.new,f.initial.tasks.new)
    assert.deepEqual(f.state().tasks.dev,f.dev)
  }
  f.save(f.initial)
  f.reports.ctx_a = {ok:true,exitCode:1,result:native}
  assert.throws(()=>f.abandon('old'))
  f.reports.ctx_a = {ok:true,result:native}
  assert.throws(()=>f.run('stop','old'))
  for (const patch of [{status:'active'},{verdict:'pass'},{verdict:'blocked'},{baseline:undefined}]) {
    const s = structuredClone(f.initial)
    Object.assign(s.tasks.new,patch)
    f.save(s)
    const before = f.state()
    assert.throws(()=>f.abandon('old'))
    assert.deepEqual(f.state(),before)
  }
  f.save(f.initial)
  assert.equal(f.abandon('old').status,'stopped')
  assert.deepEqual(f.state().tasks.new,f.initial.tasks.new)
  assert.deepEqual(f.state().tasks.dev,f.dev)
  assert.deepEqual(f.state().locks,f.initial.locks)
  assert.throws(()=>f.run('accept','dev'),/must pass/)
})

test('only a later completed FAIL on the same snapshot supersedes a released failed reviewer',t=>{
  const f = superseded(t)
  const {old} = f
  const show = {...failed(),lastError:'Worker exited without reporting'}
  for (const patch of [{status:'active'},{verdict:'pass'},{baseline:undefined},{baseline:{...old.baseline,sha256:'bad'}},
    {dispatchId:'ctx_dev'},{parent:'other'},{pendingGateId:'blocked'}]) {
    const s = structuredClone(f.initial)
    Object.assign(s.tasks.new,patch)
    f.save(s)
    const before = f.state()
    f.reports.ctx_a = show
    assert.throws(()=>f.abandon('old'))
    assert.deepEqual(f.state(),before)
  }
  f.save(f.initial)
  for (const bad of [{stale:true},{lastError:'Cancelled by user'},{terminalState:'reclaimable'},{followedBy:'ctx_b'}]) {
    f.save(f.initial)
    f.reports.ctx_a = {...show,...bad}
    assert.throws(()=>f.abandon('old'))
    if (bad.lastError) assert.equal(protectedTask(f,'ctx_a','old')?.cancelled,true)
    else if (bad.followedBy) protectedTask(f,bad.followedBy,'old')
    else assert.deepEqual(f.state(),f.initial)
  }
  f.save(f.initial)
  f.reports.ctx_a = {ok:true,result:show}
  writeFileSync(join(f.cwd,'drift'),'unreviewed')
  assert.throws(()=>f.abandon('old'))
  assert.deepEqual(f.state(),f.initial)
  rmSync(join(f.cwd,'drift'))
  const native = failedReview()
  f.reports.ctx_a = {ok:true,result:native}
  old.status = 'FROZEN'
  old.freezeEvidence = {operation:'stop',reason:'lost reply',dispatchId:'ctx_a',taskId:'task_a',candidates:['ctx_a'],unresolved:false}
  f.initial.frozen[f.cwd] = ['old']
  f.save(f.initial)
  assert.throws(()=>f.run('unfreeze','old','--continue','--reason','check'),/binding/)
  assert.deepEqual(f.state(),f.initial)
  assert.equal(f.abandon('old').status,'stopped')
  assert.match(f.state().audit.at(-1)!.reason,/failed/)
  assert.deepEqual(f.state().frozen,{})
  assert.deepEqual(f.state().tasks.dev,f.dev)
  assert.deepEqual(f.state().tasks.new,f.initial.tasks.new)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.throws(()=>f.run('accept','dev'),/must pass/)
  assert.throws(()=>f.abandon())
})

test('release cannot substitute another terminal, task or owner before a fresh rework',t=>{
  const f = fixture(t)
  process.env.ORCA_WF_SKIP_PREFLIGHT='1'
  for (const conflict of [{worktreeId:'other'},{terminalId:'term_b'},{ownerDispatchId:'ctx_b'},
    {ownerTaskId:'task_b'},{runId:'run_b'},{openSession:true},{stale:true}]) {
    f.save(f.initial)
    const calls:string[] = []
    const adapter: Adapter = ([op])=>{
      calls.push(op)
      if (op === 'worker-release') return {terminalResource:conflict,ok:true,result:{released:true}}
      return {...failed(),runId:'run_a',terminalId:'term_a',state:'succeeded',
        ...(calls.includes('worker-release') ? {} : {liveness:'live',terminalState:'reclaimable'})}
    }
    assert.throws(()=>execute(['rework','dev','--fresh','--feedback','fix'],adapter,{},()=>({})),/FROZEN/)
    assert.deepEqual(calls,['worker-show','worker-show','worker-release'])
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().tasks.dev.dispatchId,'ctx_a')
  }
})

function withChild(t: TestContext, role: 'sub-helper' | 'sub-research') {
  const f = fixture(t)
  const child: Task = {...f.dev,id:'child',parent:'dev',role,dispatchId:'ctx_child',orcaTaskId:'task_child',
    children:[],writable:role==='sub-helper'?['src']:[],helperBound:false}
  f.dev.children = ['child']
  f.initial.tasks.child = child
  f.save(f.initial)
  f.reports.ctx_child = closed('ctx_child','task_child')
  const refresh = (page:object = {}) => execute([role==='sub-helper'?'status':'sync'],args=>{
    f.calls.push(args)
    return args[0]==='worker-read' ? {messages:[],...page} : f.reports[args[2]]
  })
  return {...f,child,refresh}
}

for (const role of ['sub-helper','sub-research'] as const) {
  for (const claim of ['successor','owner','cancel']) test(role + ' refresh preserves ' + claim + ' across omission',t=>{
    const f = withChild(t,role)
    const report = f.reports.ctx_child
    if (claim==='successor') report.dispatch.followedBy = 'ctx_b'
    if (claim==='owner') report.terminalResource.ownerDispatchId = 'ctx_b'
    if (claim==='cancel') report.worker.closedBy = 'user'
    f.reports.ctx_b.openSession = true
    f.refresh()
    f.reports.ctx_child = closed('ctx_child','task_child')
    f.refresh()
    assert.throws(()=>f.abandon())
    const state = f.state()
    assert.equal(state.tasks.child.status,'FROZEN')
    assert.equal(state.tasks.child.helperResult,undefined)
    assert.deepEqual(state.tasks.child.manifest,{})
    const evidence = state.tasks.child.freezeEvidence
    if (claim==='cancel') assert.equal(evidence?.cancelled,true)
    else assert.ok(evidence?.candidates.includes('ctx_b'))
    assert.deepEqual(state.tasks.dev,f.dev)
    assert.deepEqual(state.locks,f.initial.locks)
    assert.ok(f.calls.every(([op])=>op==='worker-show'))
  })

  test(role + ' historical settlement needs current child proof before parent retirement',t=>{
    const f = withChild(t,role)
    f.refresh()
    assert.equal(f.state().tasks.child.status,'completed')
    const saved = f.state()
    f.reports.ctx_child.dispatch.followedBy = 'ctx_b'
    f.reports.ctx_b.openSession = true
    assert.throws(()=>f.abandon())
    assert.deepEqual(f.state().tasks.dev,f.dev)
    assert.deepEqual(f.state().locks,saved.locks)
    f.reports.ctx_child = closed('ctx_child','task_child')
    assert.throws(()=>f.abandon())
    f.save(saved)
    assert.equal(f.abandon().status,'stopped')
    assert.deepEqual(f.state().locks,{})
    assert.deepEqual(f.state().tasks.child,saved.tasks.child)
  })

  test(role + ' settlement respects a concurrent lease and a changing child on the last read',t=>{
    const f = withChild(t,role)
    const changed = structuredClone(f.initial)
    changed.tasks.child.operationId = 'new-owner'
    execute(['sync'],()=>{
      f.save(changed)
      return f.reports.ctx_child
    })
    assert.deepEqual(f.state(),changed)
    f.save(f.initial)
    f.refresh()
    const saved = f.state()
    f.calls.length = 0
    f.mock.during = () => {
      if (f.calls.filter(args=>args[2]==='ctx_child').length===2) f.reports.ctx_child.openSession = true
    }
    assert.throws(()=>f.abandon())
    assert.deepEqual(f.state(),saved)
    assert.deepEqual(f.calls.map(args=>args[2]),['ctx_a','ctx_child','ctx_a','ctx_child'])
  })
}

test('optional helper brief cannot mask contradictory worker metadata',t=>{
  const f = withChild(t,'sub-helper')
  f.refresh({transcript:{terminalResource:{ownerDispatchId:'ctx_b'}}})
  assert.throws(()=>f.abandon())
  assert.ok(f.state().tasks.child.freezeEvidence?.candidates.includes('ctx_b'))
  assert.deepEqual(f.state().locks,f.initial.locks)
})

test('fresh rework retains a successor from release even when later shows omit it',t=>{
  const f = fixture(t)
  process.env.ORCA_WF_SKIP_PREFLIGHT='1'
  const args = ['rework','dev','--fresh','--feedback','fix']
  for (const claim of [{dispatch:{followedBy:'ctx_b'}},{handedOnTo:'ctx_b'},
    {terminalResource:{followed_by:{dispatchId:'ctx_b',taskId:'task_b'}}}]) {
    f.save(f.initial)
    const calls:string[] = []
    const adapter:Adapter = ([op])=>{
      calls.push(op)
      if (op==='worker-start') return {dispatchId:'ctx_new',taskId:'task_new',worktreeId:'tree'}
      if (op==='worker-release') return {ok:true,result:{released:true,...claim}}
      return {...failed(),state:'succeeded',...(calls.includes('worker-release') ? {} :
        {liveness:'live',terminalState:'reclaimable'})}
    }
    const rework = () => execute(args,adapter,{},()=>({}))
    assert.throws(rework,/FROZEN/)
    assert.throws(rework,/FROZEN/)
    assert.deepEqual(calls,['worker-show','worker-show','worker-release'])
    const state = f.state()
    assert.ok(state.tasks.dev.freezeEvidence?.candidates.includes('ctx_b'))
    assert.equal(state.tasks.dev.reworkUsed,0)
    assert.equal(state.tasks.dev.dispatchId,'ctx_a')
    assert.deepEqual(state.locks,f.initial.locks)
  }
})

test('finish validates typed worker lifecycle on every transcript page and ignores message content',t=>{
  const f = passingReview(t,false)
  const active = {state:'ready',stage:'input_accepted',liveness:{verdict:'live'}}
  const pass = {role:'assistant',text:'\x60\x60\x60ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"verified"}\n\x60\x60\x60'}
  const messages = [{role:'user',worker:active},{role:'tool',output:{worker:active}},pass]
  for (const conflict of [{worker:active},{worker:{state:'ready'}},{dispatch:{status:'dispatched'}},
    {projection:{stage:{detail:'input_accepted'}}},{worker:{liveness:{verdict:'live'}}},
    {terminalResource:{ownershipState:'owned'}},{worker:{released:false}},{worker:{active:true}},
    {terminalResource:{dispatchId:'ctx_b'}},{worker:{stale:true}},
    {projection:{resource:{ownerDispatchId:'ctx_b'}}},undefined]) {
    f.save(f.initial)
    const pages = [{messages,limited:true,nextCursor:'next'},
      {ok:true,result:{transcript:{messages:[],limited:false,toolOutput:{worker:active},...conflict}}}]
    const finish = () => execute(['finish','dev'],([op,,id])=>op==='worker-read' ? pages.shift()! : f.reports[id]) as Task
    if (conflict) {
      assert.throws(finish,JSON.stringify(conflict))
      assert.equal(f.state().tasks.review.verdict,undefined)
      assert.deepEqual(f.state().tasks.dev,f.dev)
      assert.deepEqual(f.state().locks,f.initial.locks)
      if (conflict.projection?.resource) assert.ok(f.state().tasks.review.freezeEvidence?.candidates.includes('ctx_b'))
    } else assert.equal(finish().status,'accepted')
    assert.equal(pages.length,0)
  }
})

test('a completed worker with a successor cannot receive duplicate rework',t=>{
  const f = fixture(t)
  f.reports.ctx_a.dispatch.followedBy = 'ctx_b'
  assert.throws(()=>f.run('rework','dev','--feedback','fix parser'),/FROZEN/)
  assert.ok(f.state().tasks.dev.freezeEvidence?.candidates.includes('ctx_b'))
  assert.deepEqual(f.calls.map(a=>a[0]),['worker-show'])
  assert.deepEqual(f.state().locks,f.initial.locks)
})

test('drift cannot discard a running reviewer or allow a duplicate review',t=>{
  const f = passingReview(t,false)
  f.reports.ctx_r = {dispatchId:'ctx_r',taskId:'task_r',state:'running',liveness:'live'}
  const edit = join(f.cwd,'src')
  writeFileSync(edit,'change')
  assert.throws(()=>f.run('review-result','--dev-task','dev','--review-task','review','--verdict','pass','--summary','ok'))
  rmSync(edit)
  assert.equal(f.state().tasks.review.status,'active')
  assert.throws(()=>f.run('dispatch','review','--dev-task','dev'),/Active review/)
  assert.throws(()=>f.abandon())
  assert.deepEqual(f.state().locks,f.initial.locks)
})

for (const operation of ['stop','abandon']) test(operation + ' checks even a stale reviewer before releasing the dev lock',t=>{
  const f = passingReview(t,false)
  f.review.status = 'stale'
  f.save(f.initial)
  const retire = () => operation==='stop' ? f.run('stop','dev') : f.abandon()
  f.reports.ctx_r = {dispatchId:'ctx_r',taskId:'task_r',state:'running',liveness:'live'}
  assert.throws(retire)
  assert.equal(f.calls.some(args=>args[0]==='worker-stop'),false)
  assert.deepEqual(f.state().locks,f.initial.locks)
  f.reports.ctx_r = closed('ctx_r','task_r','ctx_b')
  assert.throws(retire)
  assert.ok(f.state().tasks.review.freezeEvidence?.candidates.includes('ctx_b'))
  f.reports.ctx_r = closed('ctx_r','task_r')
  assert.throws(retire)
  assert.deepEqual(f.state().locks,f.initial.locks)
  f.save(f.initial)
  assert.equal(retire().status,'stopped')
  assert.deepEqual(f.state().locks,{})
})

for (const op of ['accept','finish','advance']) test(op + ' verifies completed writable helpers again at unlock',t=>{
  const f = passingReview(t,op==='accept')
  const helper: Task = {...f.dev,id:'child',parent:'dev',role:'sub-helper',dispatchId:'ctx_child',orcaTaskId:'task_child',
    latestReview:undefined,children:[],writable:['src'],helperBound:false,status:'completed'}
  // Helpers can be linked only by parent, without an entry in dev.children.
  f.initial.tasks.child = helper
  const run = () => execute([op,'dev'],([cmd,,id])=>{
    if (cmd==='worker-read') return {messages:[{role:'assistant',text:'\x60\x60\x60ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"ok"}\n\x60\x60\x60'}]}
    assert.equal(cmd,'worker-show')
    if (id==='ctx_child') mutate(++reads)
    return structuredClone(f.reports[id])
  }) as Task
  let reads = 0
  let mutate = (_n:number)=>{}
  for (const when of [1,2]) {
    f.save(f.initial)
    f.reports.ctx_child = closed('ctx_child','task_child')
    reads = 0
    mutate = n=>{ if (n===when) f.reports.ctx_child.dispatch.followedBy = 'ctx_b' }
    assert.throws(run)
    const state = f.state()
    assert.equal(reads,when)
    assert.ok(state.tasks.child.freezeEvidence?.candidates.includes('ctx_b'))
    assert.deepEqual(state.tasks.review,JSON.parse(JSON.stringify(f.review)))
    assert.equal(state.tasks.review.verdict,f.review.verdict)
    assert.deepEqual(state.tasks.dev,f.dev)
    assert.deepEqual(state.locks,f.initial.locks)
    f.reports.ctx_child = closed('ctx_child','task_child')
    assert.throws(run)
    assert.deepEqual(f.state().locks,f.initial.locks)
  }
  f.save(f.initial)
  reads = 0
  mutate = n=>{
    if (n===2) {
      const changed = f.state()
      changed.tasks.child.dispatchId = 'replacement'
      f.save(changed)
    }
  }
  assert.throws(run)
  assert.deepEqual(f.state().locks,f.initial.locks)
  f.save(f.initial)
  mutate = ()=>{}
  assert.equal(run().status,'accepted')
  assert.deepEqual(f.state().locks,{})
})

test('hasMore requires a usable advancing cursor and an early PASS never decides finish',t=>{
  const f = passingReview(t,false)
  const reply = (verdict:string)=>({role:'assistant',text:'\x60\x60\x60ORCA_WF_REVIEW_JSON\n'+JSON.stringify({verdict,summary:'checked'})+'\n\x60\x60\x60'})
  const messages = [reply('pass')]
  function finish(...pages: Record<string,unknown>[]) {
    return execute(['finish','dev'],([op,,id])=>op==='worker-read' ? pages.shift()! : f.reports[id]) as Task
  }
  for (const page of [{hasMore:true},{hasMore:'true'},{has_more:true},{hasMore:true,nextCursor:' '},
    {hasMore:true,nextCursor:null},{hasMore:true,limited:false,nextCursor:'more'},
    {result:{transcript:{hasMore:true}}},{hasMore:false,result:{hasMore:true,nextCursor:'more'}},
    {metadata:{hasMore:true}},{metadata:{result:{hasMore:true}}},{hasMore:true,nextCursor:'--invalid'}]) {
    assert.throws(()=>finish({messages,...page}))
    assert.equal(f.state().tasks.review.verdict,undefined)
    assert.deepEqual(f.state().locks,f.initial.locks)
  }
  const first = {messages,hasMore:true,nextCursor:'more'}
  assert.throws(()=>finish(first,{messages:[],hasMore:true,nextCursor:'more'}))
  assert.throws(()=>finish(first,{messages:[],hasMore:true}))
  assert.equal(finish(first,{messages:[reply('fail')],hasMore:false}).verdict,'fail')
  assert.deepEqual(f.state().locks,f.initial.locks)
  f.save(f.initial)
  assert.equal(finish({result:{transcript:first}},{messages:[reply('pass')],hasMore:false}).status,'accepted')
})

test('accept refuses explicit non-release even without terminalState',t=>{
  const f = passingReview(t)
  const before = f.state()
  const {terminalState,...exited} = f.reports.ctx_a
  for (const denial of [{released:false},{worker:{released:false}},{terminalResource:{released:false}},
    {projection:{resource:{released:false}}},{release:{result:{released:false}}}]) {
    f.reports.ctx_a = {ok:true,result:{...exited,...denial}}
    assert.throws(()=>f.run('accept','dev'),JSON.stringify(denial))
    assert.deepEqual(f.state(),before)
  }
  f.reports.ctx_a = {...exited,released:true}
  assert.equal(f.run('accept','dev').status,'accepted')
})
