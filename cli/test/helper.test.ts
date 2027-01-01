import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { applyRoleChange, presetProfile } from '../../plugin/src/collaboration.ts'
import { promptPolicy } from '../../plugin/src/policy.ts'
import { runtimePaths, updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import { execute } from '../src/commands.ts'
import { delivery, type Adapter } from '../src/orca-adapter.ts'
import { transaction, type State } from '../src/state.ts'

const flash = '["deepseek-account","deepseek-flash"]'
const flag = (args:string[],key:string) => args[args.indexOf(key)+1]

function fixture(t: TestContext, git = false, devOptions: string[] = []) {
  const root = mkdtempSync(join(tmpdir(),'wf-helper-'))
  const original = process.env
  process.env = {...original,ORCA_WF_HOME:join(root,'home'),ORCA_WF_SKIP_PREFLIGHT:'1',GIT_CEILING_DIRECTORIES:root}
  for (const name of ['ORCA_BOT_NAME','TRIAD_WF_MODE','TRIAD_WF_WORKSPACE','ORCA_WF_WORKSPACE','ORCA_WF_MODE',
    'GIT_DIR','GIT_INDEX_FILE','GIT_WORK_TREE']) delete process.env[name]
  t.after(() => {
    process.env = original
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  const cwd = workspaceKey(join(root,'work'))
  mkdirSync(join(cwd,'src','a'),{recursive:true})
  if (git) execFileSync('git',['init','-q',cwd])
  const calls:string[][] = []
  const mock = {
    send:undefined as Record<string,unknown> | undefined,
    start:undefined as Record<string,unknown> | undefined,
    show:{} as Record<string,unknown>,
    models:['other','gpt-6.2-sol','gpt-6-luna'],efforts:[] as string[],unavailable:false,refusal:'',state:'succeeded',during:()=>{},
    summary:'ORCA_WF_HELPER_JSON\n' + JSON.stringify({summary:'x'.repeat(6000),exitCode:0,
      evidence:[{file:'src/a/test',line:42,note:'verified'}]})
  }
  const host = (args:string[]) => {
    const agent = flag(args,'--agent')
    if (args[1] === 'installed') return {agents:[{id:'dsh'},{id:'codex'}]}
    if (agent === 'dsh' && mock.unavailable) throw new Error('dsh not installed')
    return {agent,models:(agent === 'dsh' ? [flash] : mock.models).map((id,i) => ({id,isDefault:i===0,efforts:mock.efforts}))}
  }
  const call: Adapter = args => {
    assert.ok(!existsSync(runtimePaths().state + '.lock'))
    calls.push(args)
    if (args[0] === 'gate-create') return {gateId:'gate_test'}
    if (args[0] === 'worker-show') {
      const dispatchId = flag(args,'--dispatch')
      const current = Object.values(state().tasks).find(worker=>worker.dispatchId===dispatchId)
      return {dispatchId,taskId:current?.orcaTaskId ?? dispatchId.replace(/^d/,'t'),worktreeId:'repo::'+cwd,followedBy:null,state:mock.state,
        ...(mock.state !== 'running' && {stage:'settled',terminalState:'released',liveness:'exited'}),...mock.show}
    }
    if (args[0] === 'worker-read') return {messages:[{role:'assistant',text:mock.summary}]}
    if (args[0] === 'worker-stop') return {ok:true}
    if (args[0] === 'send') return mock.send ?? {messageId:'delivered',dispatchId:'d'+calls.length,taskId:'t'+calls.length}
    assert.equal(args[0],'worker-start')
    if (mock.start && flag(args,'--agent') === 'dsh') return mock.start
    if (mock.refusal && flag(args,'--agent') === 'dsh') throw new Error(mock.refusal)
    mock.during()
    return {dispatchId:'d'+calls.length,taskId:'t'+calls.length,worktree:{path:cwd,id:'repo::'+cwd}}
  }
  let time = 0
  const run = (...args:string[]):any => execute(args,call,{now:()=>time,sleep:ms=>{time+=ms}},host)
  const helper = (id:string,...args:string[]) => run('dispatch','sub-helper','--parent-task',id,'--goal','small job','--json',...args)
  const review = (...args:string[]) => run('dispatch','review','--dev-task','dev',...args)
  const state = ():State => JSON.parse(readFileSync(runtimePaths().state,'utf8'))
  run('mode','set','team','--workspace',cwd)
  run('dispatch','dev','--cwd',cwd,'--task','dev','--goal','implement','--writable','src',...devOptions)
  return {run,helper,calls,cwd,root,mock,review,state}
}

for (const show of [{ok:false,error:'show unavailable'},{closedBy:'user'},{state:'cancelled'}]) {
  test('pre-send read errors cost no helper use and cancellation stays binding: ' + Object.keys(show)[0],t => {
    const {helper,calls,mock,state} = fixture(t,false,['--item','67'])
    const first = helper('dev','--readonly')
    mock.show=show
    const next = helper('dev','--readonly')
    assert.equal(next.ok,false)
    assert.match(next.reason,/worker-show|cancel/i)
    const saved = state().tasks[first.helperTaskId]
    assert.equal(saved.operation,undefined)
    assert.equal(saved.status,show.error ? 'active' : 'FROZEN')
    if (!show.error) {
      assert.equal(saved.freezeEvidence?.cancelled,true)
      mock.show = {}
      assert.throws(()=>helper('dev','--readonly'),/unavailable|frozen/i)
    }
    assert.equal(saved.helperBound,true)
    assert.equal(saved.helperUses,1)
    assert.equal(saved.dispatchId,first.dispatchId)
    assert.equal(calls.some(args=>args[0]==='send'),false)
  })
}

test('failed read preserves a completed helper result but a lost send freezes the binding exactly once',t => {
  const {helper,calls,mock,state} = fixture(t,false,['--item','67'])
  const first = helper('dev','--readonly','--wait')
  const prior = state().tasks[first.helperTaskId]
  mock.show={ok:false,error:'read failed'}
  assert.equal(helper('dev','--readonly').ok,false)
  const saved = state().tasks[first.helperTaskId]
  assert.equal(saved.status,'completed')
  assert.equal(saved.operation,undefined)
  assert.deepEqual(saved.helperResult,prior.helperResult)
  assert.equal(saved.helperUses,1)
  mock.show={}
  mock.send={messageId:'ambiguous'}
  assert.equal(helper('dev','--readonly').ok,false)
  assert.equal(state().tasks[first.helperTaskId].status,'FROZEN')
  assert.equal(calls.filter(args=>args[0]==='send').length,1)
})

for (const linked of [false,true]) test('helper settling during send needs a confirmed item on the replacement ' + linked,t => {
  const {helper,calls,mock,state} = fixture(t,false,['--item','67'])
  const first = helper('dev','--readonly')
  mock.state='running'
  mock.send={messageId:'sent',delivery:{followUp:{dispatchId:'new_d',taskId:'new_t',...linked ? {item:67} : {}}}}
  const next = helper('dev','--readonly')
  assert.equal(next.ok,linked)
  assert.equal(next.item,linked ? '67' : undefined)
  const saved = state().tasks[first.helperTaskId]
  assert.equal(saved.status,linked ? 'active' : 'FROZEN')
  assert.equal(saved.dispatchId,linked ? 'new_d' : first.dispatchId)
  assert.equal(calls.filter(a=>a[0]==='send').length,1)
  assert.equal(calls.at(-1)!.includes('--item'),false)
})

test('review helpers inherit the item on start and finished follow-up, never on live guidance',t => {
  const {helper,review,calls,mock,state} = fixture(t,false,['--item','67'])
  const r = review()
  const first = helper(r.id)
  assert.equal(state().tasks[first.helperTaskId].item,'67')
  assert.equal(flag(calls.at(-1)!,'--item'),'67')
  mock.state='running'
  mock.send={messageId:'live'}
  helper(r.id)
  assert.equal(calls.at(-1)![0],'send')
  assert.equal(calls.at(-1)!.includes('--item'),false)
  mock.state='succeeded'
  mock.send=undefined
  helper(r.id,'--wait')
  const finished = helper(r.id,'--wait')
  assert.equal(finished.item,'67')
  for (const args of calls.filter(a=>a[0]==='send').slice(1)) assert.equal(flag(args,'--item'),'67')
})

test('named helper pins the safe catalog effort in the launch and state', t => {
  const {helper,mock,calls,state} = fixture(t)
  mock.models = ['gemini-helium']
  mock.efforts = ['low','medium','high','xhigh']
  const result = helper('dev','--agent','antigravity','--model','gemini-helium','--readonly')
  assert.equal(flag(calls.at(-1)!,'--effort'),'high')
  assert.equal(state().tasks[result.helperTaskId].effortSource,'model-default')
})

test('review has one clean session per revision, retires on verdict and stop, strict prompts still work', t => {
  const {run,helper,calls,cwd,review,state} = fixture(t)
  writeFileSync(join(cwd,'src','private'),'unrelated dev context')
  const first = review()
  const spec = flag(calls.at(-1)!,'--spec')
  assert.equal(promptPolicy('team',spec),undefined)
  assert.ok(spec.includes('sub-helper --parent-task ' + first.id))
  assert.match(spec,/exit codes and file:line/)
  assert.match(spec,/Personally verify/)
  assert.throws(() => helper(first.id,'--writable','src'),/forbids/)
  const a = helper(first.id)
  assert.equal(a.model,flash)
  assert.equal(a.reused,false)
  const worker = calls.at(-1)!
  assert.equal(flag(worker,'--parent'),first.orcaTaskId)
  assert.match(flag(worker,'--spec'),/delegation=forbidden READ-ONLY/)
  assert.doesNotMatch(flag(worker,'--spec'),/private|implement|Criteria/)
  assert.throws(() => helper(a.helperTaskId,'--readonly'),/nested/)
  assert.throws(() => run('dispatch','sub-research','--parent-task',a.helperTaskId,'--goal','nested'),/dev parent/)
  const b = helper(first.id,'--readonly','--wait')
  assert.equal(b.reused,true)
  assert.equal(b.helperTaskId,a.helperTaskId)
  assert.equal(flag(calls.find(row=>row[0]==='send')!,'--to'),'dispatch:'+a.dispatchId)
  assert.equal(b.ok,true)
  assert.equal(b.evidence[0].line,42)
  assert.ok(JSON.stringify(b).length < 1500)
  run('review-result','--dev-task','dev','--review-task',first.id,'--verdict','fail','--summary','fail')
  assert.equal(state().tasks[a.helperTaskId].helperBound,false)
  assert.equal(flag(calls.at(-1)!,'--dispatch'),b.dispatchId)
  const next = review()
  const fresh = helper(next.id)
  assert.equal(fresh.reused,false)
  assert.notEqual(fresh.dispatchId,b.dispatchId)
  assert.throws(()=>run('stop',next.id),/Resolve child/)
  run('stop',fresh.helperTaskId)
  run('stop',next.id)
  assert.equal(state().tasks[fresh.helperTaskId].status,'stopped')
  assert.throws(() => review('--delegation','auto'),/Invalid delegation/)
  const strict = review('--delegation','forbidden')
  assert.throws(() => helper(strict.id),/helper-readonly/)
})

for (const command of ['finish','advance']) test(command + ' retires review and dev bindings on pass', t => {
  const {run,helper,review,state,mock} = fixture(t)
  const dev = helper('dev','--readonly','--wait')
  const r = review()
  const read = helper(r.id)
  assert.notEqual(read.dispatchId,dev.dispatchId)
  mock.summary = '\x60\x60\x60ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"ok","checks":[]}\n\x60\x60\x60'
  assert.equal(run(command,'dev').action,'accepted')
  for (const row of [dev,read]) assert.equal(state().tasks[row.helperTaskId].status,'stopped')
})

for (const expected of ['gpt-6-luna','gpt-6.2-sol','other']) test('DSH failure uses ' + expected + ' with audit', t => {
  const {helper,mock,state,calls} = fixture(t)
  mock.models = mock.models.slice(0,mock.models.indexOf(expected)+1)
  mock.unavailable = true
  const result = helper('dev','--readonly')
  assert.equal(result.ok,true)
  assert.equal(result.effectiveModel,expected)
  assert.equal(result.requestedModel,'deepseek-flash')
  assert.equal(result.fallbackUsed,true)
  assert.equal(result.effectiveAgent,'codex')
  assert.equal(flag(calls.at(-1)!,'--model'),expected)
  assert.equal(state().tasks[result.helperTaskId].fallbackReason,result.fallbackReason)
  assert.ok(state().audit.some(a=>a.action==='helper-fallback' && a.effectiveModel === expected && a.requestedAgent === 'dsh'))
})

test('only definite pre-launch refusal permits a second launch', t => {
  const {mock,helper,calls,state} = fixture(t)
  mock.refusal = 'Preflight failed: dsh not installed'
  assert.equal(helper('dev','--writable','src','--wait').fallbackUsed,true)
  mock.refusal = 'Preflight failed: dsh not installed, transport channel closed'
  const failed = helper('dev','--writable','src')
  assert.equal(failed.ok,false)
  assert.equal(failed.fallbackUsed,false)
  assert.equal(calls.filter(a=>a[0]==='worker-start' && flag(a,'--agent')==='codex').length,2)
  assert.equal(state().tasks.dev.status,'active')
  assert.deepEqual(state().frozen,{})
})

test('unambiguous DSH refusal still permits a single Codex fallback', t => {
  const {mock,helper,calls} = fixture(t)
  mock.start = {ok:false,error:{code:'agent_unavailable'},started:false}
  const result = helper('dev','--writable','src','--wait')
  assert.equal(result.ok,true)
  assert.equal(result.fallbackUsed,true)
  assert.deepEqual(calls.slice(1).filter(a => a[0] === 'worker-start').map(a => flag(a,'--agent')),['dsh','codex'])
})

for (const evidence of [{started:true},{launched:true},{accepted:true},{live:true},{worker:{state:'running'}},
  {result:{liveness:{verdict:'live'}}},{error:{code:'preflight_failed',message:'dsh not installed',details:{spawned:true}}}]) {
  test('DSH refusal cannot override launch evidence ' + JSON.stringify(evidence), t => {
    const {mock,helper,calls,state} = fixture(t)
    const before = state().tasks.dev
    mock.start = {ok:false,error:{code:'agent_unavailable'},...evidence}
    const result = helper('dev','--writable','src')
    assert.equal(result.ok,false)
    assert.equal(result.fallbackUsed,false)
    assert.equal(state().tasks[result.helperTaskId].status,'FROZEN')
    assert.throws(() => helper('dev','--writable','src'),/active|frozen/i)
    assert.deepEqual(calls.slice(1).filter(a => a[0] === 'worker-start').map(a => flag(a,'--agent')),['dsh'])
    assert.deepEqual(state().tasks.dev,before)
  })
}

test('a completed helper cannot settle a new turn from a message-only receipt', t => {
  const {mock,helper,calls,state,review} = fixture(t)
  const parent = review().id
  const before = state().tasks[parent]
  const first = helper(parent,'--wait')
  assert.equal(first.ok,true)
  mock.send = {messageId:'delivered'}
  const offset = calls.length
  const next = helper(parent,'--wait')
  assert.equal(next.ok,false)
  assert.match(next.reason,/ambiguous helper follow-up/i)
  assert.equal(next.summary,'')
  assert.deepEqual(next.evidence,[])
  assert.deepEqual(calls.slice(offset).map(a => a[0]),['worker-show','send'])
  assert.equal(state().tasks[first.helperTaskId].status,'FROZEN')
  assert.deepEqual(state().tasks[parent],before)
})

test('worker-show nonzero exit overrides success and a zero helper reply on wait and settle', t => {
  const {mock,helper,run,state} = fixture(t)
  const before = state().tasks.dev
  for (const show of [{exitCode:17},{exitCode:0,result:{worker:{exitCode:17}}},{terminal:{exitCode:17},state:'failed'}]) {
    mock.show = show
    const result = helper('dev','--readonly','--wait')
    assert.equal(result.exitCode,17,result.reason)
    assert.equal(result.ok,false)
    assert.equal(run('settle',result.helperTaskId).exitCode,17)
    assert.equal(state().tasks[result.helperTaskId].status,'stopped')
    assert.deepEqual(state().tasks.dev,before)
  }
  const pending = helper('dev','--readonly')
  mock.show = {settlement:{exitCode:23},history:[{exitCode:99}]}
  const settled = run('settle',pending.helperTaskId)
  assert.equal(settled.exitCode,23)
  assert.equal(settled.ok,false)
  assert.deepEqual(state().tasks.dev,before)
})

test('explicit agent and sidebar overrides survive helper configuration', t => {
  const {mock,helper,calls} = fixture(t)
  mock.unavailable = true
  updateConfig(c => { c.collaboration = {version:1,global:applyRoleChange(presetProfile('team'),'helper','antigravity'),workspaces:{}} })
  assert.equal(helper('dev','--readonly').effectiveAgent,'antigravity')
  const result = helper('dev','--writable','src','--agent','claude','--model','custom')
  assert.equal(result.fallbackUsed,false)
  assert.equal(flag(calls.at(-1)!,'--agent'),'claude')
  assert.equal(result.model,'custom')
})

for (const git of [false,true]) test('write lock and dirty baseline enforce the subset on wait, sync and settle. Git=' + git, t => {
  const {cwd,helper,run,state,mock} = fixture(t,git)
  const file = join(cwd,'src','a','new')
  const other = join(cwd,'src','outside')
  writeFileSync(other,'existing')
  assert.throws(() => helper('dev'),/Choose/)
  assert.throws(() => helper('dev','--readonly','--writable','src'),/Choose/)
  for (const path of ['../src','src/../src','src-other','src\\..\\escape',cwd,'/tmp','C:\\outside','']) {
    assert.throws(() => helper('dev','--writable',path))
  }
  mock.during = () => writeFileSync(file,'new')
  const a = helper('dev','--writable','src/./a','--wait')
  assert.equal(a.ok,true)
  assert.deepEqual(a.changedPaths,['src/a/new'])
  mock.during = () => writeFileSync(other,'outside')
  const b = helper('dev','--writable','src/a')
  assert.throws(() => helper('dev','--writable','src'),/active/)
  assert.equal(helper('dev','--readonly').ok,true)
  const checked = run('sync')
  assert.equal(checked.ok,false)
  assert.deepEqual(checked.outOfScopePaths,['src/outside'])
  assert.equal(run('settle',b.helperTaskId).ok,false)
  mock.during = () => unlinkSync(other)
  const c = helper('dev','--writable','src/a','--wait')
  assert.equal(c.ok,false)
  assert.deepEqual(c.outOfScopePaths,['src/outside'])
  assert.ok(state().audit.some(a=>a.action==='helper-scope-violation'))
  const cap = helper('dev','--writable','src')
  assert.equal(cap.used,3)
  assert.equal(cap.ok,false)
  assert.equal(state().tasks.dev.status,'active')
})

test('readonly budget counts sends, timeouts and worker failures leave parent unchanged', t => {
  const {helper,mock,state,run} = fixture(t)
  const before = state().tasks.dev
  mock.state = 'running'
  const timed = helper('dev','--readonly','--wait','--timeout','1')
  assert.equal(timed.ok,false)
  assert.match(timed.reason,/timeout/)
  mock.state = 'failed'
  assert.equal(run('settle',timed.helperTaskId).ok,false)
  mock.state = 'succeeded'
  for (let i=1;i<6;i++) assert.equal(helper('dev','--readonly','--wait').reused,i>1)
  const cap = helper('dev','--readonly')
  assert.equal(cap.used,6)
  assert.equal(cap.limit,6)
  assert.equal(cap.ok,false)
  assert.deepEqual(state().tasks.dev,before)
})

test('unavailable fallback and configured budget do not modify parent', t => {
  const {helper,mock,state} = fixture(t)
  const before = state().tasks.dev
  updateConfig(c => { c.maxReadonlyPerParent = 1 })
  mock.unavailable = true
  mock.models = []
  assert.equal(helper('dev','--readonly').ok,false)
  assert.equal(helper('dev','--readonly').limit,1)
  assert.deepEqual(state().tasks.dev,before)
})

test('account credential preflight falls back before launch and preserves a UTF-8 goal', t => {
  const {root,calls,run} = fixture(t)
  const file = join(root,'job.txt')
  writeFileSync(file,'\uFEFF查找重复的测试')
  process.env.ORCA_WF_SKIP_PREFLIGHT = '0'
  process.env.ORCA_WF_PREFLIGHT = '1'
  process.env.DSH_HOME = join(root,'missing')
  process.env.CODEX_HOME = join(root,'codex')
  process.env.LOCALAPPDATA = root
  if (process.platform === 'win32') {
    const path = process.env.PATH ?? process.env.Path ?? ''
    process.env.PATH = path.split(';').filter(dir => !existsSync(join(dir,'codex.exe'))).join(';')
  }
  const result = run('dispatch','sub-helper','--parent-task','dev','--readonly','--goal-file',file)
  assert.equal(result.ok,true,result.reason)
  assert.match(result.fallbackReason,/deepseek-account/)
  assert.equal(result.effectiveAgent,'codex')
  assert.match(flag(calls.at(-1)!,'--spec'),/查找重复的测试/)
  assert.equal(calls.length,2)
})

test('tagged helper environment cannot bypass depth by naming the dev task', t => {
  const {run,helper} = fixture(t)
  process.env.TRIAD_WF_ROLE = 'sub-helper'
  assert.throws(() => helper('dev','--readonly'),/forbidden/)
  assert.throws(() => run('dispatch','sub-research','--parent-task','dev','--goal','more'),/forbidden/)
})

test('ignored files remain covered and explicit stop accounts for outstanding writes', t => {
  const {run,cwd,helper,mock} = fixture(t,true)
  writeFileSync(join(cwd,'.gitignore'),'generated\n')
  mock.during = () => writeFileSync(join(cwd,'generated'),'outside scope')
  const launched = helper('dev','--writable','src/a')
  const stopped = run('stop',launched.helperTaskId)
  assert.equal(stopped.ok,false)
  assert.deepEqual(stopped.outOfScopePaths,['generated'])
  assert.equal(helper('dev','--writable','src').ok,true)
})

test('bot-scoped review generated command and implicit helper dispatch retain the lead selection', t => {
  const {run,helper,calls,review,state,cwd} = fixture(t,false,['--bot','lead'])
  const lead = applyRoleChange(presetProfile('team'),'helper','claude')
  lead.roleModels = {helper:{model:'claude-small',effort:'low'}}
  updateConfig(c => {
    c.collaboration = {version:1,global:presetProfile('team'),workspaces:{'bot:lead':lead,[cwd]:presetProfile('team')}}
  })
  const r = review('--bot','lead')
  const spec = flag(calls.at(-1)!,'--spec')
  const command = /orca-wf (dispatch sub-helper .*?--json)/.exec(spec)![1]
  const result = run(...command.split(' '))
  assert.equal(result.effectiveAgent,'claude')
  assert.match(command,/--bot lead\b/)
  const start = calls.find(row => row.includes(result.helperTaskId))!
  assert.equal(flag(start,'--model'),'claude-small')
  assert.equal(flag(start,'--effort'),'low')
  assert.equal(state().tasks[result.helperTaskId].collaborationSource,'bot:lead')
  process.env.ORCA_BOT_NAME = 'scholar'
  assert.equal(helper(r.id).reused,true)
  assert.equal(helper('dev','--readonly').effectiveAgent,'claude')
  assert.throws(()=>run('stop',r.id),/Resolve child/)
  run('stop',result.helperTaskId)
  run('stop',r.id)
  assert.equal(review().collaborationSource,'bot:lead')
})

for (const action of ['finish','advance']) test(action + ' retires the review helper before creating a human gate', t => {
  const {run,helper,review,state,mock,calls} = fixture(t)
  transaction(s => { s.tasks.dev.reworkUsed = 2 })
  const r = review()
  const h = helper(r.id)
  mock.summary = '\x60\x60\x60ORCA_WF_REVIEW_JSON\n{"verdict":"fail","summary":"broken"}\n\x60\x60\x60'
  assert.throws(() => run(action,'dev','--auto-rework'),/Rework limit reached.*Human gate/)
  const {tasks} = state()
  assert.equal(tasks[r.id].status,'completed')
  assert.equal(tasks[h.helperTaskId].helperBound,false)
  assert.equal(tasks[h.helperTaskId].status,'stopped')
  assert.equal(tasks.dev.gateId,'gate_test')
  const stop = calls.findIndex(row => row[0] === 'worker-stop' && row.includes(h.dispatchId))
  assert.ok(stop >= 0 && stop < calls.findIndex(row => row[0] === 'gate-create'))
})

test('plain status reports a writable scope violation without consuming it before sync', t => {
  const {run,helper,cwd,state} = fixture(t)
  const h = helper('dev','--writable','src/a')
  writeFileSync(join(cwd,'src','unexpected'),'bad')
  const status = run('status')
  assert.match(status.text,/out-of-scope.*src\/unexpected/)
  assert.equal(status.ok,false)
  assert.deepEqual(status.outOfScopePaths,['src/unexpected'])
  const tree = run('status','--tree','--workspace',cwd,'--json')
  assert.match(tree.treeText,/子路径RW.*越界 1/)
  assert.equal(tree.hierarchy.liveRoots[0].children[0].children[0].outOfScopeCount,1)
  assert.match(run('status','--active').text,/src\/unexpected/)
  assert.equal(run('sync','--workspace',cwd + '-unrelated').helpers,undefined)
  const sync = run('sync','--workspace',cwd)
  assert.equal(sync.ok,false)
  assert.deepEqual(sync.outOfScopePaths,['src/unexpected'])
  assert.match(sync.text,/out-of-scope.*src\/unexpected/)
  assert.equal(sync.helpers[0].helperTaskId,h.helperTaskId)
  assert.equal(state().audit.filter(a => a.action === 'helper-scope-violation').length,1)
})

test('status is unchanged unless --tree is requested and an idle tree follows its selected profile', t => {
  const {run,cwd} = fixture(t)
  const args = ['status','--workspace',cwd]
  const legacy = {mode:'team',active:1,pendingReviews:0,reworkRemaining:2,frozen:0,
    text:'team | active 1 | pending reviews 0 | rework left 2 | frozen locks 0 | dev',
    scope:'workspace',source:'workspace',collaborationSource:'default'}
  assert.deepEqual(run(...args),legacy)
  assert.deepEqual(run(...args,'--json'),legacy)
  const {hierarchy,treeText,...base} = run(...args,'--tree','--json')
  assert.deepEqual(base,legacy)
  assert.equal(hierarchy.activeTaskCount,1)
  assert.equal(treeText,run(...args,'--tree').text)
  assert.match(treeText,/leader .*统筹 · active · ● 运行中/)
  assert.equal(treeText.match(/dev .*● 运行中/g)?.length,2)
  assert.doesNotMatch(treeText,/review .*● 运行中|helper .*● 运行中/)
  transaction(s => { s.tasks.second = {...s.tasks.dev,id:'second',dispatchId:'second'} })
  assert.match(run(...args,'--tree').text,/协作层级蓝图[\s\S]*dev .*● 运行中×2/)
  assert.throws(() => run('mode','show','--tree'),/Unsupported option/)
  const elsewhere = cwd + '-other'
  run('mode','set','duo','--workspace',elsewhere)
  const idle = run('status','--tree','--workspace',elsewhere)
  assert.equal(idle.hierarchy.view,'blueprint')
  assert.match(idle.text,/协作层级蓝图 · DUO/)
  assert.match(idle.text,/├─ research .*DSH .*RO/)
  assert.match(idle.text,/└─ dev .*DSH .*RW/)
  assert.doesNotMatch(idle.text,/review|helper|d=1|实时执行树|● 运行中/)
})

for (const selector of ['--workspace','--bot']) test('tree detail metadata respects ' + selector + ' before limiting', t => {
  const {run,cwd,state} = fixture(t,false,['--bot','lead'])
  const other = cwd + '-other'
  const location = selector === '--workspace' ? other : cwd
  const scope = [selector,selector === '--workspace' ? join(cwd,'src') : 'lead']
  const event = (task:string) => ({task,at:new Date().toISOString(),action:'freeze',reason:task + ' reason'})
  transaction(s => {
    s.tasks.foreign = {...s.tasks.dev,id:'foreign',workspace:location,cwd:location,collaborationBot:'scholar'}
    s.locks = {[cwd]:'dev',[other]:'foreign'}
    s.frozen = {[cwd]:['dev','foreign'],[other]:['foreign'],dev:[],foreign:[]}
    s.audit = [event('dev'),event('foreign')]
  })
  const original = state()
  for (const flags of [['--active'],['--full'],['--limit','1']]) {
    const details = run('status','--tree','--json',...scope,...flags)
    assert.deepEqual(details.audit,[original.audit[0]])
    assert.deepEqual(details.locks,{[cwd]:'dev'})
    assert.deepEqual(details.frozen,{[cwd]:['dev'],dev:[]})
    assert.doesNotMatch(JSON.stringify(details),/foreign/)
    const legacy = run('status','--json',...scope,...flags)
    assert.deepEqual(legacy.audit,flags[0] === '--limit' ? original.audit.slice(-1) : original.audit)
    assert.deepEqual(legacy.locks,original.locks)
    assert.deepEqual(legacy.frozen,original.frozen)
  }
  assert.deepEqual(state(),original)
})

test('status tree keeps nested review helpers, scoped writers and bot ancestry separate', t => {
  const {run,cwd,review,helper,mock,calls} = fixture(t,false,['--bot','lead'])
  mock.state = 'running'
  const w = helper('dev','--writable','src/a')
  const writer = run('status','--tree','--bot','lead').hierarchy.liveRoots[0].children[0].children[0]
  assert.equal(writer.taskId,w.helperTaskId)
  assert.equal(writer.permissions,'子路径RW')
  mock.state = 'succeeded'
  run('settle',w.helperTaskId)
  const r = review()
  const h = helper(r.id,'--readonly')
  mock.state = 'running'
  transaction(s => {
    s.tasks.other = {...s.tasks.dev,id:'other',collaborationBot:'scholar',children:[],latestReview:undefined}
    s.tasks.remote = {...s.tasks[h.helperTaskId],id:'remote',parent:'other',dispatchId:'remote-dispatch'}
  })
  const start = calls.length
  const tree = run('status','--tree','--bot','lead','--json')
  assert.equal(calls.slice(start).some(args => args.includes('remote-dispatch')),false)
  assert.equal(tree.scope,'bot:lead')
  assert.equal(tree.hierarchy.view,'live')
  assert.equal(tree.hierarchy.activeTaskCount,3)
  assert.equal(tree.hierarchy.pendingReviewCount,1)
  assert.equal(tree.hierarchy.runningAgentCount,3)
  const root = tree.hierarchy.liveRoots[0]
  assert.equal(root.role,'leader')
  assert.equal(root.children.length,1)
  assert.equal(root.children[0].collapsedCompletedCount,1)
  const [reviewNode] = root.children[0].children
  assert.equal(reviewNode.taskId,r.id)
  assert.equal(reviewNode.children[0].taskId,h.helperTaskId)
  assert.equal(reviewNode.children[0].permissions,'RO')
  assert.equal(tree.treeText.match(/● 运行中/g)?.length,7)
  assert.match(tree.treeText,/sub-helper .*● 运行中/)
  assert.match(tree.treeText,/实时执行树[\s\S]*dev[\s\S]*review[\s\S]*sub-helper .*RO · d=1[\s\S]*\+1 已完成[\s\S]*协作层级蓝图/)
  assert.doesNotMatch(tree.treeText,/dev-review-|dev-helper-|remote|other/)
  const pathTree = run('status','--tree','--workspace',join(cwd,'src'),'--json')
  assert.equal(pathTree.hierarchy.activeTaskCount,5)
  assert.equal(run('status','--bot','lead','--json').active,5)
  assert.throws(() => run('status','--tree','--workspace',cwd,'--bot','lead'),/Choose one scope/)
})

test('rework rotates the reopened worker once and refuses a stale task ID', t => {
  const {mock,state,run,cwd,calls} = fixture(t)
  const previous = state().tasks.dev
  const receipt = {delivery:'reopened',followUpOf:previous.dispatchId,state:'ready',workspace:cwd,
    dispatchId:'ctx_next',taskId:'task_next'}
  mock.send = {ok:true,result:receipt}
  const updated = run('rework','dev','--feedback','fix')
  assert.equal(updated.reworkMode,'reuse')
  assert.equal(updated.dispatchId,receipt.dispatchId)
  assert.equal(updated.orcaTaskId,receipt.taskId)
  assert.deepEqual(updated.previousDispatchIds,[previous.dispatchId])
  mock.send = {ok:true,result:{...receipt,followUpOf:receipt.dispatchId,dispatchId:'ctx_another'}}
  assert.throws(() => run('rework','dev','--feedback','more'),/FROZEN/)
  assert.equal(calls.filter(args => args[0] === 'worker-start').length,1)
})

test('real reopened ready receipt requires replacement identity and the original dispatch', () => {
  const ids = {dispatchId:'ctx_new',taskId:'task_new'}
  const receipt = (fields:object) => ({ok:true,result:{delivery:'reopened',followUpOf:'ctx_old',state:'ready',workspace:'repo',...fields}})
  assert.deepEqual(delivery(receipt(ids),'ctx_old'),{...ids,followUp:true})
  for (const fields of [{},{dispatchId:'ctx_new'},{taskId:'task_new'},{...ids,dispatchId:'ctx_old'},
    {...ids,followUpOf:'ctx_other'},{...ids,state:'unknown'},{...ids,delivery:'sent',messageId:'msg'}]) {
    assert.throws(() => delivery(receipt(fields),'ctx_old'))
  }
})

test('bare antigravity sub-helper auto-pins default model and safe high effort and degrades gracefully without catalog', t => {
  const {helper,mock,calls,state} = fixture(t)
  mock.models = ['gemini-4-neon']
  mock.efforts = ['low','medium','high','xhigh']
  const pinned = helper('dev','--agent','antigravity','--readonly')
  const pinnedArgs = calls.at(-1)!
  assert.equal(flag(pinnedArgs,'--model'),'gemini-4-neon')
  assert.equal(flag(pinnedArgs,'--effort'),'high')
  assert.equal(pinned.model,'gemini-4-neon')
  assert.equal(state().tasks[pinned.helperTaskId].effortSource,'model-default')

  // Degrade gracefully when default model has no efforts.
  const {helper:helperEmpty,mock:mockEmpty,calls:callsEmpty,state:stateEmpty} = fixture(t)
  mockEmpty.models = ['gemini-4-neon']
  mockEmpty.efforts = []
  const empty = helperEmpty('dev','--agent','antigravity','--readonly')
  const emptyArgs = callsEmpty.at(-1)!
  assert.equal(emptyArgs.includes('--model'),false)
  assert.equal(emptyArgs.includes('--effort'),false)
  assert.equal(empty.model,null)
  assert.equal(stateEmpty().tasks[empty.helperTaskId].model,undefined)
  assert.equal(stateEmpty().tasks[empty.helperTaskId].effortSource,undefined)
})

test('writable sub-helper cleans up without freezing parent dev on exhausted confirmed residual startFailed', t => {
  const root = mkdtempSync(join(tmpdir(),'wf-helper-clean-'))
  const original = process.env
  process.env = {...original,ORCA_WF_HOME:join(root,'home'),ORCA_WF_SKIP_PREFLIGHT:'1',GIT_CEILING_DIRECTORIES:root}
  for (const name of ['ORCA_BOT_NAME','TRIAD_WF_MODE','TRIAD_WF_WORKSPACE','ORCA_WF_WORKSPACE','ORCA_WF_MODE',
    'GIT_DIR','GIT_INDEX_FILE','GIT_WORK_TREE']) delete process.env[name]
  t.after(() => {
    process.env = original
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  const cwd = workspaceKey(join(root,'work'))
  mkdirSync(join(cwd,'src','a'),{recursive:true})
  const workspace = 'repo::' + cwd
  const calls: string[][] = []
  let helperStarts = 0
  let failThirdRelease = false
  const call: Adapter = args => {
    calls.push(args)
    if (args[0] === 'worker-start') {
      if (calls.length === 1) return {dispatchId:'ctx_dev',taskId:'task_dev',worktree:{path:cwd,id:workspace}}
      if (helperStarts >= 3 && !failThirdRelease) return {dispatchId:'ctx_ok',taskId:'task_ok',worktree:{path:cwd,id:workspace}}
      helperStarts++
      return {
        ok:false,
        result:{
          dispatchId:'ctx_h_' + helperStarts,
          taskId:'task_h',
          workspace,
          state:'failed',
          failedStage:'dispatch_input',
          terminal:'structworker_h_' + helperStarts,
          residualResources:['terminal structworker_h_' + helperStarts],
          lastError:"The dispatch preamble was not delivered (startFailed): Antigravity couldn't start."
        }
      }
    }
    if (args[0] === 'worker-release') {
      const id = flag(args,'--dispatch')
      if (failThirdRelease && id === 'ctx_h_3') return {ok:false,error:'release refused'}
      return {ok:true,result:{dispatchId:id,released:true,state:'released',terminalState:'released'}}
    }
    if (args[0] === 'worker-show') {
      const id = flag(args,'--dispatch')
      return {
        ok:true,
        result:{
          dispatchId:id,taskId:'task_h',workspace,state:'failed',stage:'dispatch_input',terminal:'structworker_h_' + helperStarts,
          liveness:'exited',terminalState:'released',residualResources:[]
        }
      }
    }
    throw new Error('Unexpected call: ' + args.join(' '))
  }
  const host = (args: string[]) => ({agent:flag(args,'--agent'),models:[{id:'gemini-4-neon',isDefault:true,efforts:['low','medium','high','xhigh']}]})
  const run = (...args:string[]):any => execute(args,call,{},host)
  const state = ():State => JSON.parse(readFileSync(runtimePaths().state,'utf8'))
  run('mode','set','team','--workspace',cwd)
  run('dispatch','dev','--cwd',cwd,'--task','dev','--goal','implement','--writable','src')

  const failed = run('dispatch','sub-helper','--parent-task','dev','--agent','antigravity','--writable','src/a','--goal','edit','--json')
  assert.equal(failed.ok,false)
  assert.match(failed.reason,/Confirmed startFailed at dispatch_input after 3 attempts \(released=true, no workspace lock frozen/)
  assert.equal(helperStarts,3)
  assert.equal(state().tasks[failed.helperTaskId].status,'stopped')
  assert.equal(state().tasks[failed.helperTaskId].operation,undefined)
  assert.equal(state().tasks.dev.status,'active')
  assert.deepEqual(state().frozen,{})
  assert.equal(state().audit.filter(a=>a.action==='start-failed-clean').length,1)

  // Write slot was cleanly released: a follow-up writable helper succeeds immediately.
  const next = run('dispatch','sub-helper','--parent-task','dev','--agent','antigravity','--writable','src/a','--goal','retry','--json')
  assert.equal(next.dispatchId,'ctx_ok')

  // If 3rd worker-release fails, the helper STILL freezes fail-closed (while keeping parent dev intact).
  helperStarts = 0
  failThirdRelease = true
  // Stop previous active writable helper first
  transaction(s => { s.tasks[next.helperTaskId].status = 'stopped' })
  const frozen = run('dispatch','sub-helper','--parent-task','dev','--agent','antigravity','--writable','src/a','--goal','freeze-case','--json')
  assert.equal(frozen.ok,false)
  assert.equal(state().tasks[frozen.helperTaskId].status,'FROZEN')
})
