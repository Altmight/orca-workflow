import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawnSync, type SpawnSyncOptions } from 'node:child_process'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { syncBuiltinESMExports } from 'node:module'
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { execute } from '../src/commands.ts'
import { extractReviewVerdict, parseReviewVerdict, readReviewPages } from '../src/finish.ts'
import { ConfirmedStartFailure, delivery, exitConfirmed, getOuterEnvelope, isReleasableStartFailed, isRetryableStartFailed, isSettledReclaimable, orca, receipt, requireRelease, retryConfirmed, reviewSettled, settlement, startRetryDelayMs, type Adapter, type orcaCli } from '../src/orca-adapter.ts'
import type { State, Task } from '../src/state.ts'
import { authorize, escalatedEffort } from '../src/rework.ts'
import { runnerResult } from '../src/verification.ts'
import { baseline } from '../src/workspace.ts'
import { updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import { presetProfile } from '../../plugin/src/collaboration.ts'

const idle = {state:'succeeded',stage:'settled',activity:'idle',terminalState:'reclaimable',liveness:'live'}
const stopEvidence = (t:Task) => ({dispatchId:t.dispatchId,taskId:t.orcaTaskId,worktreeId:t.worktree.slice(3),
  state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released',followedBy:null})
const flag = (args:string[],key:string) => args[args.indexOf(key)+1]
const fence = (verdict:string,extra={}) => '\x60\x60\x60ORCA_WF_REVIEW_JSON\n' +
  JSON.stringify({verdict,summary:'Evidence',...extra}) + '\n\x60\x60\x60'

const realSpawn = spawnSync
let outsideRepo: ReturnType<typeof spawnSync> | undefined
type SendOutput = {stdout:string; status:number}

// These tests run serially in this file's isolated test process. Patch only
// the two repetitive probes in this fixture and restore the ESM binding too.
function fixtureSpawns(t: TestContext, root: string, cwd: string, send?: SendOutput) {
  const probe = t.mock.method(childProcess,'spawnSync',(file:string,args:string[],options:SpawnSyncOptions) => {
    if (options?.cwd === cwd) {
      // The ceiling excludes the parent checkout. Cache only a real negative
      // lookup, and keep running Git when the test creates its own repository.
      if (file === 'git' && args.join(' ') === '--no-optional-locks rev-parse --show-toplevel' &&
          options.env?.GIT_CEILING_DIRECTORIES === root && !existsSync(join(cwd,'.git'))) {
        if (outsideRepo) return outsideRepo
        const result = realSpawn(file,args,options)
        if (result.status === 128 && /not a git repository/i.test(result.stderr.toString())) outsideRepo = result
        return result
      }
      if (send && file === 'fixture-orca' && args[0] === 'orchestration') {
        appendFileSync(join(root,'calls.log'),args[1] + '\n')
        if (args[1] === 'worker-show') return {stdout:JSON.stringify({ok:true,result:idle}),stderr:'',status:0,signal:null}
        assert.equal(args[1],'send')
        return {...send,stderr:'',signal:null}
      }
    }
    return realSpawn(file,args,options)
  })
  syncBuiltinESMExports()
  t.after(() => {
    probe.mock.restore()
    syncBuiltinESMExports()
  })
}

function setup(t: TestContext, send?: SendOutput) {
  const root = mkdtempSync(join(import.meta.dirname,'fixture-'))
  const home = join(root,'home')
  const file = join(home,'state.json')
  const cwd = workspaceKey(root + '/work')
  mkdirSync(cwd)
  const previous = process.env
  process.env = {...previous,ORCA_WF_HOME:home,GIT_CEILING_DIRECTORIES:root,ORCA_WF_SKIP_PREFLIGHT:'1',ORCA_CLI_COMMAND:'no-real-orca'}
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','ORCA_WF_MODE','TRIAD_WF_MODE','ORCA_WF_WORKSPACE',
    'TRIAD_WF_WORKSPACE','ORCA_BOT_NAME','ORCA_WF_VERIFY_TIMEOUT_MS']) delete process.env[key]
  t.after(() => {
    process.env = previous
    rmSync(root,{recursive:true,force:true,maxRetries:6})
  })
  fixtureSpawns(t,root,cwd,send)
  const state = ():State => JSON.parse(readFileSync(file,'utf8'))
  const edit = (change:(state:State)=>void) => {
    const data = state()
    change(data)
    writeFileSync(file,JSON.stringify(data))
  }
  const calls:string[][] = []
  const mock:Record<string,()=>Record<string,any>> = {}
  const unlocked = () => assert.equal(existsSync(file + '.lock'),false)
  const adapter: Adapter = (args,dir) => {
    unlocked()
    calls.push(args)
    const op = args[0]
    if (mock[op]) return mock[op]()
    if (op === 'worker-show') {
      const worker = Object.values(state().tasks).find(w=>w.dispatchId===flag(args,'--dispatch'))
      if (worker?.role==='review' && worker.status!=='active') return stopEvidence(worker)
    }
    if (op === 'worker-show') return calls.some(a=>a[0]==='worker-release' && flag(a,'--dispatch')===flag(args,'--dispatch')) ?
      {stage:'settled',terminalState:'released',liveness:'exited'} : idle
    if (op === 'send') return {messageId:'msg_1'}
    if (op === 'worker-read') return {messages:[{role:'assistant',text:fence('pass')}]}
    if (op === 'worker-release') return {state:'released'}
    if (op === 'worker-start') return {dispatchId:'d' + calls.length,taskId:args.includes('--task') ? flag(args,'--task') : 't' + calls.length,worktree:{path:dir,id:'repo::' + dir}}
    return {ok:true}
  }
  const delays:number[] = []
  let now = Date.now()
  const timing = {now:()=>now,sleep:(ms:number)=>{unlocked(); delays.push(ms); now += ms}}
  const host: typeof orcaCli = args => {
    unlocked()
    assert.deepEqual(args.slice(0,3),['agent','models','--agent'])
    return {agent:args[3],models:[{id:'fixture-model',isDefault:true}]}
  }
  const run = (...args:string[]):any => execute(args,adapter,timing,host)
  const mode = (value:string) => run('mode','set',value,'--workspace',cwd)
  mode('team')
  const dev = (...flags:string[]):Task => run('dispatch','dev','--cwd',cwd,'--task','dev','--goal','Original task details','--writable','src',...flags)
  const step = (...flags:string[]) => run('advance','dev',...flags)
  const retry = (...flags:string[]) => run('rework','dev','--feedback','fix it',...flags)
  const review = () => run('dispatch','review','--dev-task','dev')
  const write = (path='src',text='change') => writeFileSync(join(cwd,path),text)
  const verify = (script:string) => {
    write('verify.cjs',"const fs = require('node:fs'); if(fs.existsSync(process.env.ORCA_WF_HOME + '/state.json.lock')) process.exit(88);\n" + script)
    return 'node verify.cjs'
  }
  return {root,cwd,home,file,state,edit,calls,mock,delays,adapter,run,mode,dev,step,retry,review,write,verify}
}

test('unsafe verification commands never reach a prompt or task record',t => {
  const f = setup(t)
  for (const value of ['PRIVATE_KEY=canary','--private-key canary','-----BEGIN PRIVATE KEY-----canary',
    'https://example.invalid/file?x=1&X-Amz-Signature=canary','https://example.invalid/?sig=canary',
    '/opt/private/canary','C:\\Users\\canary\\data','\\\\host\\share\\canary','~/canary','论文正文 canary']) {
    assert.throws(()=>f.dev('--verify-cmd','node check.js ' + value),/credential|private/i)
  }
  assert.equal(f.calls.length,0)
  assert.equal(existsSync(f.file),false)
})

test('spaced private key flags never reach a goal or feedback record or dispatch',t => {
  const f = setup(t)
  const inputs = ['--private-key canary','--private_key "canary"','--PRIVATE-KEY\tcanary','--private-key\u200b canary']
  const path = join(f.root,'input.txt')
  for (const value of inputs) {
    assert.throws(()=>f.dev('--goal','check ' + value),/credential/)
    writeFileSync(path,value)
    assert.throws(()=>f.run('dispatch','dev','--cwd',f.cwd,'--task','dev','--goal-file',path,'--writable','src'),/credential/)
  }
  assert.equal(existsSync(f.file),false)
  assert.equal(f.calls.length,0)
  f.dev('--goal','Exercise PRIVATE_KEY handling')
  const original = f.state()
  for (const value of inputs) {
    writeFileSync(path,'x'.repeat(1100) + ' ' + value)
    assert.throws(()=>f.run('rework','dev','--feedback','retry ' + value),/credential/)
    assert.throws(()=>f.run('rework','dev','--feedback-file',path),/credential/)
  }
  assert.deepEqual(f.state(),original)
  assert.deepEqual(f.calls.map(a=>a[0]),['worker-start'])
  assert.doesNotMatch(JSON.stringify([f.state(),f.calls]),/canary/)
})

test('public prompts can mention field names but do not store or relay key values and signed URLs',t => {
  const f = setup(t)
  const link = 'https://example.invalid/file?a=1&X-Amz-Signature=canary'
  assert.throws(()=>f.dev('--goal',link),/credential/)
  f.dev('--goal','Test PRIVATE_KEY handling')
  assert.throws(()=>f.run('rework','dev','--feedback','x'.repeat(850) + ' PRIVATE_KEY=canary'),/credential/)
  assert.throws(()=>f.run('dispatch','review','--dev-task','dev','--criteria',link),/credential/)
  f.review()
  f.mock['worker-read'] = () => ({messages:[{role:'assistant',text:fence('fail',{checks:[link]})}]})
  assert.throws(()=>f.run('finish','dev','--auto-rework'),/credential/)
  assert.doesNotMatch(JSON.stringify([f.state(),f.calls]),/canary/)
  assert.equal(f.calls.some(c=>c[0]==='send'),false)
})

test('unsafe diagnostics are omitted before state, exceptions, advice and automatic rework',t => {
  const f = setup(t)
  for (const value of ['PRIVATE_KEY=canary','https://example.invalid?sig=canary','/opt/canary','论文正文 canary']) {
    for (const stdout of [value,JSON.stringify({output:value,exitCode:7,timedOut:false})]) {
      const verdict = runnerResult({stdout,status:0,stderr:'',signal:null})
      assert.equal(verdict.ok,false)
      assert.doesNotMatch(verdict.summary,/canary/)
    }
  }
  f.dev('--verify-cmd',f.verify("console.log('a'.repeat(5000)+'-----BEGIN PRIVATE KEY-----'+'b'.repeat(5000)+'canary');process.exit(7)"))
  f.write()
  assert.throws(f.review,(e:Error)=>/exit 7/.test(e.message) && !e.message.includes('canary'))
  const blocked = f.step()
  const rework = f.step('--auto-rework')
  assert.equal(rework.action,'rework_dispatched')
  assert.doesNotMatch(JSON.stringify([blocked,rework,f.state(),f.calls]),/canary/)
})

test('resume preserves the last observed failure and invalidates a cached pass',t => {
  const f = setup(t)
  const dev = f.dev('--item','67','--verify-cmd',f.verify("if (!fs.existsSync('src')) process.exit(7)"))
  assert.throws(f.review,/exit 7/)
  const failed = f.state().tasks.dev.verifyResult!
  f.mock['worker-show'] = () => ({...startFailed,worktree:dev.worktree})
  f.run('resume','dev')
  delete f.mock['worker-show']
  f.write()
  const inspect = () => f.run('dispatch','review','--dev-task','dev','--json')
  const review = inspect()
  assert.deepEqual(review.verification.before,{source:'runner',exitCode:7,baselineSha:failed.baselineSha,at:failed.at})
  assert.equal(review.verification.after.exitCode,0)
  f.mock['worker-show'] = () => stopEvidence(f.state().tasks[review.id])
  f.run('stop',review.id)
  f.mock['worker-show'] = () => flag(f.calls.at(-1)!,'--dispatch')===review.dispatchId ?
    stopEvidence(f.state().tasks[review.id]) : {...startFailed,worktree:dev.worktree}
  f.run('resume','dev')
  assert.ok(!f.state().tasks.dev.verifyResult?.ok)
  delete f.mock['worker-show']
  assert.equal(inspect().verification.before.exitCode,7)
})

test('user cancellation vetoes rework before send, release or a fresh start',t => {
  for (const marker of [{state:'cancelled'},{closedBy:'user'},{task:{cancelledBy:'user'}},{stopReason:'user_cancelled'}]) {
    for (const args of [[],['--fresh']]) {
      const f = setup(t)
      f.dev('--item','67')
      f.mock['worker-show'] = () => ({...idle,...marker})
      assert.throws(()=>f.retry(...args),/cancel/i)
      delete f.mock['worker-show']
      assert.throws(f.retry,/FROZEN/)
      assert.deepEqual(f.calls.map(a=>a[0]),['worker-start','worker-show'])
      const dev = f.state().tasks.dev
      assert.equal(dev.operation,undefined)
      assert.equal(dev.reworkUsed,0)
      assert.equal(dev.status,'FROZEN')
      assert.equal(dev.freezeEvidence?.cancelled,true)
    }
  }
})

test('cancellation also stops untracked retries',t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock['worker-show'] = () => ({...startFailed,worktree:dev.worktree,closedBy:'user'})
  assert.throws(f.retry,/cancel/i)
  assert.throws(()=>f.run('resume','dev'),/unverifiable|cancel/i)
  assert.deepEqual(f.calls.map(a=>a[0]),['worker-start','worker-show'])
})

test('cancellation during release prevents relaunch',t => {
  const f = setup(t)
  f.dev()
  f.mock['worker-release'] = () => ({state:'released',closedBy:'user'})
  assert.throws(()=>f.retry('--fresh'),/cancel/i)
  assert.deepEqual(f.calls.map(a=>a[0]),['worker-start','worker-show','worker-show','worker-release'])
  assert.equal(f.state().tasks.dev.freezeEvidence?.cancelled,true)
})

for (const kind of ['settled-no-ids','live-no-link','live-echo','live-mismatch','live-linked','settled-linked']) {
  test('tracked rework binds item to the actual dispatch ' + kind,t => {
    const f = setup(t)
    const original = f.dev('--item','67')
    const live = kind.startsWith('live')
    if (live) f.mock['worker-show'] = () => ({state:'running',liveness:'live'})
    f.mock.send = () => kind==='settled-no-ids' ? {messageId:'sent'} : {messageId:'sent',result:{
      delivery:'follow_up',dispatchId:'new_worker',taskId:'new_task',
      ...kind.endsWith('-linked') ? {item:67} : kind==='live-mismatch' ? {item:68} :
        kind==='live-echo' ? {request:{item:67},history:[{item:67}]} : {}
    }}
    if (kind.endsWith('-linked')) {
      const updated = f.retry()
      assert.equal(updated.dispatchId,'new_worker')
      assert.equal(updated.item,'67')
    } else {
      assert.throws(f.retry,/FROZEN/)
      const saved = f.state().tasks.dev
      assert.equal(saved.dispatchId,original.dispatchId)
      assert.equal(saved.reworkUsed,0)
    }
    assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-show','send'])
    assert.equal(f.calls.at(-1)!.includes('--item'),!live)
  })
}

test('one active review per dev, even with a lost pointer and workspace drift',t => {
  const f = setup(t)
  f.dev('--item','67','--verify-cmd',f.verify("fs.appendFileSync('../runs','x')"))
  const review = f.review()
  f.edit(s=>{delete s.tasks.dev.latestReview; s.tasks.dev.children=[]})
  f.write()
  const calls = f.calls.length
  assert.throws(f.review,new RegExp('Active review ' + review.id))
  assert.equal(f.calls.length,calls)
  assert.equal(readFileSync(join(f.root,'runs'),'utf8'),'x')
})

function reviewerHistory(t: TestContext) {
  const f = setup(t)
  const dev = f.dev()
  f.write()
  const old: Task = f.review()
  const closed = stopEvidence(old)
  const live = {...closed,state:'running',stage:'input_accepted',liveness:'live',terminalState:'active'}
  const successor = {...closed,followedBy:'ctx_later'}
  const record = (review:Task,verdict:string) =>
    f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict',verdict,'--summary','checked')
  function observe(report:(n:number)=>Record<string,unknown>) {
    let reads = 0
    f.mock['worker-show'] = () => {
      const id = flag(f.calls.at(-1)!,'--dispatch')
      if (id === old.dispatchId) return report(++reads)
      const worker = Object.values(f.state().tasks).find(w=>w.dispatchId===id)
      assert.ok(worker)
      return stopEvidence(worker)
    }
    return ()=>reads
  }
  observe(()=>closed)
  function protectedDev(used:number) {
    const {tasks,locks} = f.state()
    assert.equal(locks[f.cwd],dev.id)
    assert.equal(tasks.dev.status,'active')
    assert.equal(tasks.dev.reworkUsed,used)
    assert.equal(tasks.dev.operation,undefined)
    assert.ok(!f.calls.some(a=>['worker-start','worker-release','worker-stop','send'].includes(a[0])))
  }
  return {...f,old,closed,live,successor,observe,record,protectedDev}
}

test('review history: a manual verdict needs a settled reviewer even without drift',t=>{
  const f = reviewerHistory(t)
  f.calls.length = 0
  f.observe(()=>f.live)
  for (const verdict of ['fail','blocked','pass']) {
    assert.throws(()=>f.record(f.old,verdict))
    assert.equal(f.state().tasks[f.old.id].status,'active')
    assert.equal(f.state().tasks[f.old.id].verdict,undefined)
    f.protectedDev(0)
  }
  f.observe(()=>f.closed)
  assert.equal(f.record(f.old,'fail').verdict,'fail')
})

for (const action of ['rework','fresh','dispatch','resume']) test('review history: ' + action + ' cannot replace a live or ambiguous manual FAIL',t=>{
  const f = reviewerHistory(t)
  // Older clients could record a FAIL without polling the worker.
  f.edit(s=>Object.assign(s.tasks[f.old.id],{status:'completed',verdict:'fail',summary:'fix'}))
  f.calls.length = 0
  const replace = action==='dispatch' ? f.review : action==='fresh' ? ()=>f.retry('--fresh') :
    action==='resume' ? ()=>f.run('resume','dev') : ()=>f.retry()
  const initial = f.state()
  for (const report of [f.live,{},idle,{...f.closed,taskId:'another'},{...f.closed,worktreeId:'elsewhere'}]) {
    const reads = f.observe(()=>report)
    assert.throws(replace)
    assert.equal(reads(),1)
    assert.equal(f.state().tasks[f.old.id].verdict,'fail')
    f.protectedDev(0)
    // A conflicting identity can freeze the reviewer. Reset only between
    // independent probes so every case still reaches its intended RPC.
    f.edit(s=>Object.assign(s,initial))
  }
  const reads = f.observe(n=>n===1 ? f.closed : f.successor)
  if (action==='resume') {
    const show = f.mock['worker-show']
    const dev = f.state().tasks.dev
    f.mock['worker-show'] = ()=>flag(f.calls.at(-1)!,'--dispatch')===dev.dispatchId ?
      {...stopEvidence(dev),state:'failed'} : show()
  }
  assert.throws(replace)
  assert.equal(reads(),2)
  assert.ok(f.state().tasks[f.old.id].freezeEvidence?.candidates.includes('ctx_later'))
  f.protectedDev(0)
})

for (const op of ['finish','advance']) test('review history: ' + op + ' auto-rework catches a successor before sending',t=>{
  const f = reviewerHistory(t)
  f.calls.length = 0
  f.mock['worker-read'] = ()=>({messages:[{role:'assistant',text:fence('fail')}]})
  const reads = f.observe(n=>n<=2 ? f.closed : f.successor)
  assert.throws(()=>f.run(op,'dev','--auto-rework'))
  assert.equal(reads(),3)
  assert.ok(f.state().tasks[f.old.id].freezeEvidence?.candidates.includes('ctx_later'))
  f.protectedDev(0)
})

for (const op of ['accept','finish','advance']) {
  test('review history: ' + op + ' checks for a new successor of the passing reviewer',t=>{
    const f = reviewerHistory(t)
    if (op==='accept') f.record(f.old,'pass')
    f.calls.length = 0
    const reads = f.observe(n=>n===1 ? f.closed : f.successor)
    assert.throws(()=>f.run(op,'dev'))
    assert.equal(reads(),2)
    assert.ok(f.state().tasks[f.old.id].freezeEvidence?.candidates.includes('ctx_later'))
    f.protectedDev(0)
  })

  for (const automatic of [false,true]) test('review history: ' + op + ' rechecks a stale reviewer after ' + (automatic?'automatic':'manual') + ' rework',t=>{
    const f = reviewerHistory(t)
    if (automatic) {
      f.mock['worker-read'] = ()=>({messages:[{role:'assistant',text:fence('fail')}]})
      assert.equal(f.step('--auto-rework').action,'rework_dispatched')
      delete f.mock['worker-read']
    } else {
      f.record(f.old,'fail')
      assert.equal(f.retry().reworkUsed,1)
    }
    assert.equal(f.state().tasks[f.old.id].status,'stale')
    f.write('src','fixed')
    const current = f.review()
    if (op==='accept') f.record(current,'pass')
    // Even a lost forward pointer cannot hide an old dispatch.
    f.edit(s=>{s.tasks.dev.children = [current.id]})
    const snapshot = f.state()
    const run = ()=>f.run(op,'dev')
    f.calls.length = 0
    for (const report of [f.live,{},f.successor]) {
      const reads = f.observe(n=>n===1 ? f.closed : report)
      assert.throws(run)
      assert.equal(reads(),2)
      f.protectedDev(1)
      assert.deepEqual(f.state().tasks[current.id],snapshot.tasks[current.id])
    }
    assert.ok(f.state().tasks[f.old.id].freezeEvidence?.candidates.includes('ctx_later'))
    f.observe(()=>f.closed)
    assert.throws(run)
    f.protectedDev(1)
    f.edit(s=>Object.assign(s,structuredClone(snapshot)))
    const reads = f.observe(()=>f.closed)
    assert.equal(run().status,'accepted')
    assert.equal(reads(),2)
    assert.deepEqual(f.state().locks,{})
  })
}

test('review history: changed or inconsistent reviewer ownership blocks acceptance',t=>{
  const f = reviewerHistory(t)
  f.record(f.old,'fail')
  f.retry()
  const current = f.review()
  f.record(current,'pass')
  const initial = f.state()
  f.calls.length = 0
  const accept = ()=>f.run('accept','dev')
  for (const change of [{parent:'other'},{dispatchId:''},{orcaTaskId:current.orcaTaskId},{operation:'resume'},{writable:['src']}]) {
    f.edit(s=>{s.tasks[f.old.id]={...initial.tasks[f.old.id],...change}})
    assert.throws(accept)
    f.protectedDev(1)
  }
  f.edit(s=>{s.tasks[f.old.id]=initial.tasks[f.old.id]})
  f.observe(n=>{
    if (n===2) f.edit(s=>{s.tasks[f.old.id].dispatchId='ctx_changed'})
    return f.closed
  })
  assert.throws(accept)
  f.protectedDev(1)
})

test('review history: missing native ownership cannot turn a linked reviewer into an offline pass',t=>{
  const f = reviewerHistory(t)
  f.record(f.old,'pass')
  const initial = f.state().tasks[f.old.id]
  f.calls.length = 0
  for (const change of [{dispatchId:'',orcaTaskId:''},{workspace:f.root},{writable:['src']}]) {
    f.edit(s=>{s.tasks[f.old.id]={...initial,...change}})
    assert.throws(()=>f.run('accept','dev'))
    f.protectedDev(0)
  }
})

test('review history: old worker cancellation remains binding after a clean poll',t=>{
  const f = reviewerHistory(t)
  f.record(f.old,'fail')
  f.calls.length = 0
  f.observe(n=>n===1 ? f.closed : {...f.closed,closedBy:'user'})
  assert.throws(()=>f.retry())
  assert.equal(f.state().tasks[f.old.id].freezeEvidence?.cancelled,true)
  f.observe(()=>f.closed)
  assert.throws(()=>f.retry())
  f.protectedDev(0)
})

test('reported before exit is labeled and live rework guidance keeps the existing link',t => {
  const f = setup(t)
  for (const n of ['0','-1','1.5','9007199254740992']) assert.throws(()=>f.dev('--item',n),/Invalid --item/)
  assert.throws(()=>f.dev('--item','1','--item','2'),/duplicate --item/)
  f.dev('--item','67','--before-exit','3','--verify-cmd','node -v')
  f.mock['worker-show'] = () => ({state:'running',liveness:'live'})
  f.retry()
  const live = f.calls.at(-1)!
  assert.equal(live[0],'send')
  assert.equal(live.includes('--item'),false)
  delete f.mock['worker-show']
  const r = f.run('dispatch','review','--dev-task','dev','--json')
  assert.equal(r.item,'67')
  assert.deepEqual(r.verification.before,{source:'reported',exitCode:3})
  assert.equal(r.verification.after.exitCode,0)
})

test('item and high-risk evidence survive custom criteria, rework and a fresh pass',t => {
  const f = setup(t)
  f.dev('--item','67','--high-risk','--verify-cmd',f.verify("if(fs.readFileSync('src','utf8')==='bad') process.exit(7)"))
  f.mock.send = () => ({delivery:'follow_up',dispatchId:'fix',taskId:'fix_task',item:67})
  assert.match(flag(f.calls[0],'--spec'),/before.*after.*exit/i)
  assert.equal(f.state().tasks.dev.highRisk,true)
  f.write('src','bad')
  assert.equal(f.step('--auto-rework').item,'67')
  const send = f.calls.at(-1)!
  assert.equal(flag(send,'--item'),'67')
  assert.match(flag(send,'--body'),/blast radius/i)
  const failed = f.state().tasks.dev.verifyResult!
  f.write('src','fixed')
  const launch = f.step('--criteria','Check the parser')
  assert.equal(launch.item,'67')
  const spec = flag(f.calls.at(-1)!,'--spec')
  assert.match(spec,/Check the parser/)
  assert.match(spec,/blast radius.*wire.*Cleared.*Risks/i)
  assert.match(spec,/before.*7.*after.*0/i)
  const done = f.run('finish','dev','--json')
  assert.equal(done.item,'67')
  assert.equal(done.verification.before.exitCode,7)
  assert.equal(done.verification.before.baselineSha,failed.baselineSha)
  assert.equal(done.verification.after.exitCode,0)
  assert.equal(done.verification.after.baselineSha,f.state().tasks[launch.reviewTask].baseline!.sha256)
  assert.ok(!JSON.stringify(done.verification).includes('verify.cjs'))
  for (const args of f.calls.filter(args=>args[0]==='worker-start')) assert.equal(flag(args,'--item'),'67')
})

test('reported repro is optional, cannot confer a pass, and never adds raw output to review',t => {
  const f = setup(t)
  assert.throws(()=>f.dev('--before-exit','1'),/verify-cmd/)
  for (const code of ['0','1.1','-1','256']) assert.throws(()=>f.dev('--before-exit',code,'--verify-cmd','node -v'),/before-exit/)
  assert.throws(()=>f.dev('--verify-cmd','run --token=fixture-secret'),/credential/)
  const cmd = f.verify("console.log('API_KEY=fixture-secret'); if (!fs.existsSync('src')) process.exit(2)")
  f.dev('--before-exit','1','--verify-cmd',cmd)
  assert.throws(f.review,/Verification failed/)
  assert.equal(f.state().tasks.dev.verifyResult?.exitCode,2)
  assert.doesNotMatch(JSON.stringify(f.state()),/fixture-secret/)
  f.write()
  const result = f.step()
  assert.doesNotMatch(flag(f.calls.at(-1)!,'--spec'),/fixture-secret|blast radius/i)
  assert.equal(result.verification.before.exitCode,2)
  assert.equal(result.verification.after.exitCode,0)
})

test('advance default criteria retain verification command and both review stages', t => {
  const f = setup(t)
  const cmd = f.verify('process.exit(0)')
  f.dev('--verify-cmd',cmd)
  f.write()
  const r = f.step()
  assert.match(r.criteria,/Stage 1 \(Spec & Scope\)[\s\S]*Stage 2 \(Quality & Regressions\)/)
  assert.ok(r.criteria.includes('Verify: ' + cmd))
})

test('escalation defaults and saturation preserve agent-specific effort levels', () => {
  assert.equal(escalatedEffort(),'medium')
  assert.equal(escalatedEffort('',2),'high')
  assert.equal(escalatedEffort(undefined,1,2),'high')
  assert.equal(escalatedEffort('low',2,2),'medium')
  assert.equal(escalatedEffort('medium'),'high')
  assert.equal(escalatedEffort('high'),'high')
  assert.equal(escalatedEffort('xhigh'),'xhigh')
})

test('manual retries opt into fresh sessions only when the effort changes', t => {
  const f = setup(t)
  f.dev('--effort','low','--max-rework','5')
  assert.equal(f.retry().reworkMode,'reuse')
  for (const effort of ['medium','high']) {
    assert.equal(f.retry('--escalate').freshReason,'model_or_effort_changed')
    assert.equal(f.state().tasks.dev.effort,effort)
    assert.equal(flag(f.calls.at(-1)!,'--effort'),effort)
  }
  assert.equal(f.retry('--escalate').reworkMode,'reuse')
  f.retry('--escalate','--effort','low')
  assert.equal(f.state().tasks.dev.effort,'low')
})

for (const route of ['finish', 'advance', 'pre_review_gate']) for (const explicit of [false,true]) {
  test(route + ' auto-rework honors ' + (explicit ? 'explicit effort' : 'opt-in escalation'), t => {
    const f = setup(t)
    f.dev()
    if (route !== 'pre_review_gate') {
      f.write()
      f.step()
      f.mock['worker-read'] = () => ({messages:[{role:'assistant',text:fence('fail')}]})
    }
    const result = f.run(route === 'finish' ? 'finish' : 'advance','dev','--auto-rework','--escalate',
      ...(explicit ? ['--effort','low'] : []))
    assert.equal(result.freshReason,'model_or_effort_changed')
    assert.equal(f.state().tasks.dev.effort,explicit ? 'low' : 'medium')
    assert.equal(flag(f.calls.at(-1)!,'--effort'),explicit ? 'low' : 'medium')
  })
}

test('advance polls one stage with capped backoff and binds a compact independent review to the verified snapshot',t => {
  const f = setup(t)
  const goal = 'original goal '.repeat(600)
  const cmd = f.verify("fs.appendFileSync('../runs','x')")
  f.dev('--goal',goal,'--criteria','stored','--verify-cmd',cmd)
  f.write()
  let polls = 0
  f.mock['worker-show'] = () => ++polls < 6 ? {...idle,worker:{dispatch:{stage:'unsettled'}}} : idle
  const r = f.step('--wait','--criteria','explicit')
  assert.deepEqual(f.delays,[1000,2000,4000,5000,5000])
  assert.equal(r.action,'review_dispatched')
  assert.deepEqual(r.changedPaths,['src'])
  assert.equal(r.criteria,'explicit')
  const review = f.state().tasks[r.reviewTask]
  assert.equal(review.criteria,'explicit')
  assert.ok(!review.goal.includes(goal))
  const spec = flag(f.calls.at(-1)!,'--spec')
  assert.ok(spec.includes(goal) && spec.includes('ORCA_WF_REVIEW_JSON'))
  assert.equal(f.step('--wait','--note','ok').action,'accepted')
  assert.equal(f.state().tasks.dev.note,'ok')
  assert.ok(f.state().tasks.dev.completedAt && review.createdAt && review.updatedAt)
  assert.deepEqual(f.state().locks,{})
  assert.equal(readFileSync(join(f.root,'runs'),'utf8'),'x')
  const count = f.calls.length
  assert.equal(f.step().action,'noop')
  assert.equal(f.calls.length,count)
})

test('advance distinguishes waiting, timeouts and returned or thrown transport errors on both stages',t => {
  const f = setup(t)
  f.dev('--criteria','stored')
  for (const invalid of ['-1','0','no','Infinity']) assert.throws(()=>f.step('--timeout',invalid),/timeout/)
  for (const stage of ['dev','review']) {
    f.mock['worker-show'] = () => ({state:'running'})
    const waiting = f.step()
    assert.equal(waiting.stage,stage)
    assert.equal(waiting.action,'waiting')
    assert.throws(()=>f.step('--wait','--timeout','0.01'),new RegExp('timeout.*' + stage + '.*' + (waiting.reviewTask ?? 'dev') + '.*' + waiting.dispatchId))
    f.mock['worker-show'] = () => ({error:'transport'})
    assert.throws(()=>f.step(),/worker-show failed.*transport/)
    f.mock['worker-show'] = () => {throw Error('offline')}
    assert.throws(()=>f.step(),/worker-show failed.*offline/)
    delete f.mock['worker-show']
    if (stage === 'dev') assert.equal(f.step('--allow-empty').criteria,'stored')
  }
  assert.throws(()=>f.run('advance',f.state().tasks.dev.latestReview!),/Expected dev/)
  f.write()
  assert.throws(()=>f.step(),/drift/)
  assert.equal(f.state().tasks[f.state().tasks.dev.latestReview!].status,'stale')
  assert.match(f.step().criteria,/stored/)
})

test('empty diff requires opt-in, counts as rework and gates exactly once until authorized',t => {
  const f = setup(t)
  for (const n of ['-1','0.5','NaN']) assert.throws(()=>f.dev('--max-rework',n),/max-rework/)
  const original = f.dev('--max-rework','1')
  assert.equal(f.step().gateReason,'empty_diff')
  const first = f.step('--auto-rework')
  assert.equal(first.reworkMode,'reuse')
  assert.equal(first.trigger,'pre_review_gate')
  assert.equal(f.state().tasks.dev.lastReworkPacket?.gateReason,'empty_diff')
  assert.throws(()=>f.step('--auto-rework'),/authorize-rework dev --gate gate_/)
  const gated = f.step('--auto-rework')
  assert.equal(gated.action,'gate_required')
  const authorize = (id:string,reason:string) => f.run('authorize-rework','dev','--gate',id,'--reason',reason)
  assert.throws(()=>authorize('wrong','ok'),/matching/)
  assert.throws(()=>authorize(gated.gateId,' '),/reason/)
  assert.equal(authorize(gated.gateId,'approved').rev,2)
  const dev = f.state().tasks.dev
  assert.equal(dev.lastAuthorizedGate?.gateId,gated.gateId)
  assert.equal(dev.reworkUsed,0)
  assert.equal(dev.nextReworkFresh,true)
  assert.equal(f.state().audit.at(-1)?.action,'authorize-rework')
  const next = f.step('--auto-rework')
  assert.equal(next.freshReason,'new_revision')
  assert.equal(next.rev,2)
  assert.equal(next.reworkUsed,1)
  assert.deepEqual(f.state().tasks.dev.previousDispatchIds,[original.dispatchId])
  assert.equal(f.state().tasks.dev.nextReworkFresh,false)
  assert.equal(f.calls.filter(c=>c[0]==='gate-create').length,1)
})

for (const after of [false,true]) test('writable violation hard-blocks auto-rework ' + (after ? 'after verify' : 'before verify'),t => {
  const f = setup(t)
  f.dev('--verify-cmd',f.verify("fs.writeFileSync('bad','unsafe');fs.writeFileSync('../ran','1')"))
  f.write()
  if (!after) f.write('bad')
  const result = f.step('--auto-rework')
  assert.equal(result.action,'gate_blocked')
  assert.equal(result.gateReason,'writable_violation')
  assert.equal(result.autoReworkAllowed,false)
  assert.equal(result.autoReworkRefused,true)
  assert.deepEqual(result.violations,['bad'])
  assert.equal(existsSync(join(f.root,'ran')),after)
  assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-show'])
})

test('failed verification retains head and tail, gives advice and optionally sends bounded rework',t => {
  const f = setup(t)
  f.dev('--verify-cmd',f.verify("console.log('HEADER'+'X'.repeat(50000)+'TAIL');process.exitCode=2"))
  f.write()
  const first = f.step()
  assert.equal(first.gateReason,'verify_failed')
  assert.match(first.verifySummary,/^HEADER[\s\S]*truncated[\s\S]*TAIL$/)
  assert.ok(first.verifySummary.length <= 1600)
  assert.equal(first.reworkAdvice.verifyFailure,first.verifySummary)
  assert.equal(f.step('--auto-rework').action,'rework_dispatched')
  assert.equal(f.state().tasks.dev.lastReworkPacket?.verifyFailure,first.verifySummary)
})

test('off, duo, invalid arguments, gate and lock conflicts reject review before verification',t => {
  const f = setup(t)
  f.dev('--verify-cmd',f.verify("fs.writeFileSync('../ran','x')"))
  for (const mode of ['off','duo']) {
    f.mode(mode)
    assert.throws(f.review,/does not permit/)
    assert.throws(()=>f.step(),/does not permit/)
  }
  f.mode('team')
  assert.throws(()=>f.run('dispatch','review','--dev-task','dev','--goal-file','x'),/criteria/)
  f.edit(s=>{s.locks[f.cwd]='other'})
  assert.throws(f.review,/lock/)
  f.edit(s=>{s.locks[f.cwd]='dev';s.tasks.dev.pendingGateId='g'})
  assert.throws(f.review,/gate/)
  assert.equal(existsSync(join(f.root,'ran')),false)
})

for (const verdict of ['fail','blocked']) test('advance persists bounded ' + verdict + ' and handles repeat calls',t => {
  const f = setup(t)
  f.dev()
  f.write()
  const r = f.step()
  assert.match(r.criteria,/Review dev\nStage 1 \(Spec & Scope\).*\nScope to audit .*src.*\nChanged: .*src.*\nStage 2 \(Quality & Regressions\)/)
  const many = Array(25).fill('v'.repeat(500))
  const file = join(f.root,'review')
  writeFileSync(file,fence(verdict,{summary:'s'.repeat(3000),checks:many,violations:many}))
  const result = f.step('--report-file',file)
  const saved = f.state().tasks[r.reviewTask]
  assert.equal(saved.summary!.length,1500)
  assert.equal(saved.checks!.length,20)
  assert.equal(saved.checks![0].length,200)
  assert.equal(saved.violations!.length,20)
  assert.equal(saved.violations![0].length,300)
  assert.equal(result.action,verdict === 'fail' ? 'review_failed' : 'blocked')
  const count = f.calls.length
  assert.equal(f.step().action,result.action)
  assert.equal(f.calls.length,count)
  const next = f.step('--auto-rework')
  if (verdict === 'fail') {
    assert.equal(result.reworkAdvice.summary.length,800)
    assert.equal(next.trigger,'review')
    assert.equal(next.action,'rework_dispatched')
    assert.equal(f.state().tasks[r.reviewTask].status,'stale')
  } else {
    assert.equal(next.action,'blocked')
    assert.equal(f.calls.length,count)
  }
})

test('completed manual pass advances once without worker I/O, preserving legacy tasks',t => {
  const f = setup(t)
  f.dev()
  const r = f.review()
  f.run('review-result','--dev-task','dev','--review-task',r.id,'--verdict','pass','--summary','checked')
  f.edit(s=>{for(const task of Object.values(s.tasks)) {delete task.createdAt;delete task.updatedAt;delete task.completedAt;task.dispatchId='';task.orcaTaskId=''}})
  const before = f.calls.length
  assert.equal(f.step().action,'accepted')
  assert.equal(f.calls.length,before)
})

for (const error of ['timeout','outcome_unknown: session not found','session closed: network error','IPC busy','lock','unknown']) {
  test('ambiguous send freezes without fresh worker: ' + error,t => {
    const f = setup(t)
    f.dev()
    f.mock.send = () => ({ok:false,error})
    assert.throws(()=>f.retry(),/FROZEN/)
    assert.equal(f.state().tasks.dev.status,'FROZEN')
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().audit.at(-1)?.action,'freeze')
    assert.throws(()=>f.step(),/unfreeze/)
    assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-show','send'])
  })
}

for (const response of [
  {ok:false,error:'unknown recipient: dispatch:ctx_old'},
  {ok:false,error:'unknown dispatch: ctx_old'},
  {ok:false,error:'unknown dispatch: ctx_old',result:{dispatchId:'ctx_old',taskId:'task_old'}},
  {ok:false,error:'unknown session'},
  {ok:false,error:'unknown worker'}
]) {
  test('deterministic unresumable send falls back fresh: ' + response.error,t => {
    const f = setup(t)
    f.mock['worker-start'] = () => ({dispatchId:'ctx_old',taskId:'task_old'})
    f.dev()
    delete f.mock['worker-start']
    f.mock.send = () => response
    const result = f.retry()
    assert.equal(result.reworkMode,'fresh')
    assert.equal(result.freshReason,'session_unresumable')
    assert.equal(f.state().tasks.dev.status,'active')
    assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-show','send','worker-show','worker-show','worker-release','worker-show','worker-start'])
  })
}

for (const rejection of [
  {error:'unknown dispatch: ctx_111',result:{dispatchId:'ctx_222',taskId:'task_222'}},
  {error:'unknown dispatch: ctx_111',result:{dispatchId:'ctx_111',taskId:'task_222'}},
  {error:'unknown dispatch: ctx_222',result:{dispatchId:'ctx_111',taskId:'task_111'}},
  {code:'unknown_dispatch',details:[{data:{dispatchId:'ctx_222'}}]},
  {code:'unknown_dispatch',recipient:'dispatch:ctx_222'},
  {code:'unknown_dispatch',argv:['send','--to=dispatch:ctx_222']}
]) test('conflicting send rejection freezes without fallback ' + JSON.stringify(rejection),t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({dispatchId:'ctx_111',taskId:'task_111'})
  f.dev()
  delete f.mock['worker-start']
  f.mock.send = () => ({ok:false,...rejection})
  assert.throws(()=>f.retry(),/FROZEN/)
  const state = f.state()
  assert.equal(state.locks[f.cwd],'dev')
  assert.equal(state.tasks.dev.status,'FROZEN')
  assert.equal(state.tasks.dev.dispatchId,'ctx_111')
  assert.equal(state.tasks.dev.orcaTaskId,'task_111')
  assert.equal(state.tasks.dev.reworkUsed,0)
  assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-show','send'])
})

for (const response of [
  {ok:false,code:'outcome_unknown',error:'unknown dispatch'},
  {ok:false,outcome:'unknown',error:'unknown recipient'},
  {ok:false,code:'outcome_unknown',error:'session not found'}
]) {
  test('ambiguous unknown-* send still freezes: ' + JSON.stringify(response),t => {
    const f = setup(t)
    f.dev()
    f.mock.send = () => response
    assert.throws(()=>f.retry(),/FROZEN/)
    assert.equal(f.state().tasks.dev.status,'FROZEN')
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-show','send'])
  })
}

test('unresumable dispatch falls back to exact Git worktree after release, retaining original cumulative scope',t => {
  const f = setup(t)
  execFileSync('git',['init','--quiet',f.cwd])
  f.write('existing')
  const original = f.dev('--delegation','required','--verify-cmd','echo checked')
  f.write()
  f.mock.send = () => {throw Error('dispatch_not_found')}
  const result = f.retry()
  assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-show','send','worker-show','worker-show','worker-release','worker-show','worker-start'])
  assert.equal(result.freshReason,'session_unresumable')
  assert.equal(result.reworkMode,'fresh')
  assert.equal(flag(f.calls.at(-1)!,'--worktree'),original.worktree)
  const spec = flag(f.calls.at(-1)!,'--spec')
  for (const token of ['delegation=required','Original task details','echo checked','src','fix it']) assert.ok(spec.includes(token))
  const saved = f.state().tasks.dev
  assert.equal(saved.initialHead,original.initialHead)
  assert.deepEqual(saved.manifest,original.manifest)
  assert.notEqual(saved.orcaTaskId,original.orcaTaskId)
  assert.notEqual(saved.dispatchId,original.dispatchId)
  assert.deepEqual(saved.lastReworkPacket?.changedPaths,['src'])
})

test('real adapter deterministic unknown recipient falls back to fresh rework',t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({dispatchId:'ctx_old',taskId:'task_old'})
  const original = f.dev()
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),[
    "const op = process.argv[2]",
    "if (op === 'send') { console.log(JSON.stringify({ok:false,error:'unknown recipient: dispatch:ctx_old'})); process.exitCode=1 }",
    "else if (op === 'worker-show') console.log(JSON.stringify({ok:true,result:{state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released'}}))",
    "else if (op === 'worker-start') console.log(JSON.stringify({ok:true,result:{dispatchId:'ctx_fresh',taskId:'task_fresh'}}))",
    "else process.exit(2)"
  ].join('\n'))
  const result = execute(['rework','dev','--feedback','fix it'],orca)
  assert.ok('reworkMode' in result && 'freshReason' in result && 'dispatchId' in result)
  assert.equal(result.reworkMode,'fresh')
  assert.equal(result.freshReason,'session_unresumable')
  assert.equal(result.dispatchId,'ctx_fresh')
  assert.deepEqual(f.state().tasks.dev.previousDispatchIds,[original.dispatchId])
  assert.equal(f.state().tasks.dev.status,'active')
})

test('fresh requires idle prior worker, model and effort changes imply fresh, history is bounded',t => {
  const f = setup(t)
  f.dev('--max-rework','15','--model','m','--effort','low')
  f.mock['worker-show'] = () => ({...idle,activity:'working'})
  assert.throws(()=>f.retry('--fresh'),/still active/)
  assert.equal(f.state().tasks.dev.reworkUsed,0)
  delete f.mock['worker-show']
  assert.equal(f.retry('--fresh').freshReason,'flag')
  assert.equal(f.retry('--model','new','--effort','high').freshReason,'model_or_effort_changed')
  assert.equal(flag(f.calls.at(-1)!,'--model'),'new')
  assert.equal(f.retry('--model','new','--effort','high').reworkMode,'reuse')
  for(let i=0;i<8;i++) f.retry()
  const history = f.state().tasks.dev.reworkHistory!
  assert.equal(history.length,10)
  assert.equal(history[0].attempt,2)
  assert.equal(history.at(-1)?.attempt,11)
  f.edit(s=>{s.tasks.dev.dispatchId=''})
  assert.equal(f.retry().freshReason,'session_unresumable')
})

test('manual UTF-8 feedback is bounded in state and delivered intact by stdin on the real adapter',t => {
  const f = setup(t)
  f.dev()
  assert.throws(()=>f.run('rework','dev'),/feedback/)
  assert.throws(()=>f.retry('--feedback-file','a'),/Choose/)
  const file = join(f.root,'feedback')
  const message = '开发'.repeat(4000)
  writeFileSync(file,'\uFEFF' + message)
  const result = f.run('rework','dev','--feedback-file',file)
  assert.equal(result.lastReworkPacket.summary.length,800)
  const args = f.calls.at(-1)!
  assert.ok(flag(args,'--body').endsWith(message))
  process.env.ORCA_CLI_COMMAND = process.execPath
  // Echo CLI arguments only. A checkout path containing "timeout" in the
  // fixture's script name would falsely signal an uncertain delivery.
  f.write('orchestration',"import {readFileSync} from 'node:fs';console.log(JSON.stringify({messageId:'msg_1',args:process.argv.slice(2),body:readFileSync(0,'utf8')}))")
  const sent = orca(args,f.cwd)
  assert.equal(sent.args[0],'send')
  assert.equal(flag(sent.args,'--body-file'),'-')
  assert.equal(sent.body,flag(args,'--body'))
})

test('launch and rework reservations exclude competing writers and freeze uncertain starts',t => {
  const f = setup(t)
  f.mock['worker-start'] = () => {
    assert.throws(()=>f.run('dispatch','dev','--task','other','--cwd',f.cwd,'--goal','x','--writable','src'),/lock/)
    return {taskId:'t',dispatchId:'d',worktree:{path:f.cwd}}
  }
  f.dev()
  f.mock.send = () => {
    assert.throws(()=>f.retry(),/busy/)
    return {ok:true,messageId:'msg_1'}
  }
  f.retry()
  f.mock['worker-start'] = () => {throw Error('outcome_unknown')}
  assert.throws(()=>f.retry('--fresh'),/FROZEN/)
  assert.equal(f.state().tasks.dev.reworkUsed,1)
  assert.equal(f.state().audit.at(-1)?.action,'freeze')
})

test('review launch detects parent revision change after worker-start and freezes',t => {
  const f = setup(t)
  f.dev()
  f.mock['worker-start'] = () => {
    assert.throws(()=>f.step('--allow-empty'),/launch in progress/)
    f.edit(s=>{s.tasks.dev.rev++})
    return {taskId:'new',dispatchId:'new',worktree:{path:f.cwd}}
  }
  assert.throws(f.review,/FROZEN.*changed/)
  assert.equal(f.state().tasks.dev.latestReview,undefined)
  assert.equal(f.state().frozen[f.cwd].length,1)
})

test('advance auto-reworks an active failed review once and honors overrides',t => {
  const f = setup(t)
  f.dev()
  f.write()
  const r = f.step()
  f.mock['worker-read'] = () => ({messages:[{role:'assistant',text:fence('fail',{violations:['fix']})}]})
  const result = f.step('--wait','--auto-rework','--model','other','--effort','high')
  assert.equal(result.action,'rework_dispatched')
  assert.equal(result.reviewTask,r.reviewTask)
  assert.equal(result.trigger,'review')
  assert.equal(result.freshReason,'model_or_effort_changed')
  assert.equal(f.state().tasks[r.reviewTask].status,'stale')
  assert.equal(f.calls.at(-1)![0],'worker-start')
})

test('zero rework limit and new worker launch timeout fail closed',t => {
  const f = setup(t)
  f.mock['worker-start'] = () => {throw Error('timed out')}
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.throws(()=>f.step(),/timed out.*unfreeze/)
  assert.throws(()=>f.run('unfreeze','dev','--reason','confirmed exit'),/identity/)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('zero rework limit still requires authorization',t => {
  const f = setup(t)
  f.dev('--task','zero','--max-rework','0')
  assert.throws(()=>f.run('advance','zero','--auto-rework'),/authorize-rework zero/)
  assert.equal(f.state().tasks.zero.reworkUsed,0)
  assert.ok(!f.calls.some(c=>c[0] === 'send'))
})

test('a verification command changing the reviewed snapshot persists staleness even on failure',t => {
  const f = setup(t)
  f.dev('--verify-cmd',f.verify("if(fs.existsSync('../retry')){fs.writeFileSync('src','new');process.exit(1)}"))
  f.write()
  const r = f.step()
  f.edit(s=>{delete s.tasks.dev.verifyResult})
  writeFileSync(join(f.root,'retry'),'')
  assert.throws(()=>f.step(),/stale/)
  assert.equal(f.state().tasks[r.reviewTask].status,'stale')
  assert.equal(f.state().tasks.dev.verifyResult?.ok,false)
})

test('verification timeout flows through advance without raw JSON parse errors',t => {
  const f = setup(t)
  process.env.ORCA_WF_VERIFY_TIMEOUT_MS = '200'
  f.dev('--verify-cmd',f.verify("setTimeout(()=>{},30000)"))
  f.write()
  const result = f.step()
  assert.equal(result.gateReason,'verify_failed')
  assert.match(result.verifySummary,/timed out/)
  assert.equal(f.state().tasks.dev.verifyResult?.ok,false)
})

test('sync retains transport errors and rejects stale snapshots, status filters gate and limit views',t => {
  const f = setup(t)
  for (const id of ['one','two','three']) f.run('dispatch','research','--task',id,'--cwd',f.cwd,'--goal','inspect')
  let n=0
  f.mock['worker-show'] = () => {
    if (++n === 1) {
      f.edit(s=>{s.tasks.one.dispatchId='replacement'})
      return {state:'succeeded'}
    }
    if (n === 2) return {stage:'settled',worker:{outcome:'cancelled'}}
    if (n === 3) return {state:'errored'}
    throw Error('offline')
  }
  assert.equal(f.run('sync').synced,2)
  const saved = f.state().tasks
  assert.equal(saved.one.status,'active')
  assert.match(saved.two.note!,/cancelled/)
  assert.equal(saved.three.status,'stopped')
  const active = f.run('status','--full','--active','--limit','1')
  assert.equal(active.tasks[0].id,'one')
  assert.equal(active.audit.length,1)
  assert.match(active.errors[0],/offline/)
  assert.equal(f.run('status','--limit','0').tasks.length,0)
  assert.throws(()=>f.run('status','--limit','-1'),/limit/)
})

test('prune archives only eligible whole groups, uses latest timestamp or audit and preserves dry runs',t => {
  const f = setup(t)
  const base = f.dev()
  const old = new Date(Date.now()-10*86400000).toISOString()
  const archive = join(f.home,'state-archive.jsonl')
  f.edit(s=>{
    s.tasks = {}
    const add = (id:string,fields:Partial<Task>={}) => {
      s.tasks[id] = {...base,id,role:'research',createdAt:old,updatedAt:old,completedAt:old,status:'completed',...fields}
    }
    add('accepted',{role:'dev',status:'accepted'})
    add('review',{parent:'accepted',role:'review',status:'stale'})
    add('live',{status:'active'})
    add('related',{children:['live']})
    add('frozen')
    add('lease')
    add('gate',{pendingGateId:'g'})
    add('incomplete',{role:'dev'})
    add('recent',{updatedAt:new Date().toISOString(),completedAt:undefined})
    add('ancestor',{children:['recent']})
    for (const id of ['legacy','audited']) add(id,{createdAt:undefined,updatedAt:undefined,completedAt:undefined})
    s.frozen = {[f.cwd]:['frozen']}
    s.locks = {[f.cwd]:'lease'}
    s.audit = ['audited','recent','gate'].map(task=>({at:old,task,action:'x',reason:'y'}))
  })
  for (const duration of ['0d','-1m','1w','abc']) assert.throws(()=>f.run('prune','--older-than',duration),/duration/)
  assert.throws(()=>f.run('prune','--keep-audit','-1'),/integer/)
  const before = readFileSync(f.file,'utf8')
  const preview = f.run('prune','--dry-run','--keep-audit','1')
  assert.equal(preview.skippedNoTimestamp,1)
  assert.equal(preview.archivedGroups,2)
  assert.equal(preview.archivedAudit,2)
  assert.deepEqual(preview.prunedTaskIds,['accepted','review','audited'])
  assert.equal(readFileSync(f.file,'utf8'),before)
  assert.equal(existsSync(archive),false)
  assert.equal(f.run('prune','--older-than','300h','--dry-run').archivedTasks,0)
  const result = f.run('prune','--older-than','60m','--keep-audit','1')
  assert.deepEqual(result.prunedTaskIds,preview.prunedTaskIds)
  assert.equal(result.archivePath,archive)
  const lines = readFileSync(archive,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(lines.map(l=>l.kind),['task','task','task','audit','audit'])
  assert.ok(lines.every(l=>l.archivedAt && l.record))
  assert.equal(f.state().audit[0].task,'gate')
  assert.equal(f.run('prune','--all','--keep-audit','0').archivedTasks,3)
  assert.deepEqual(Object.keys(f.state().tasks),['live','related','frozen','lease','gate','incomplete'])
})

test('archive failure leaves state intact',t => {
  const f = setup(t)
  f.dev()
  f.edit(s=>{s.tasks.dev.status='stopped';s.locks={}})
  mkdirSync(join(f.home,'state-archive.jsonl'))
  const before = readFileSync(f.file,'utf8')
  assert.throws(()=>f.run('prune','--all'))
  assert.equal(readFileSync(f.file,'utf8'),before)
  assert.equal(f.step().action,'noop')
})

test('pagination follows nextCursor even on empty pages and fails closed on cycles and truncation',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const cursors = ['a','b','a']
  assert.throws(()=>readReviewPages(()=>({messages:[],limited:true,nextCursor:cursors.shift()}),review),/cycle/)
  let page=0
  assert.throws(()=>readReviewPages(()=>({limited:true,nextCursor:String(++page)}),review,3),/pagination limit \(3 pages\)/)
  assert.throws(()=>readReviewPages(()=>({limited:true}),review),/limited without nextCursor.*--report-file/)
  page=0
  assert.equal(readReviewPages(()=>++page < 30 ? {nextCursor:String(page)} : {messages:[]},review).length,30)
})

test('conflicting review bookmarks cannot skip a retraction or consume an older pass',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const transcript = {messages:[{role:'assistant',text:fence('pass')}],limited:true,nextCursor:'A'}
  for (const first of [
    {nextCursor:'B',transcript},
    {nextCursor:'B',result:{transcript}},
    {nextCursor:'B',result:{result:{transcript}}},
    {cursor:'B',transcript},
    {limited:false,transcript}
  ]) {
    let reads = 0
    f.mock['worker-read'] = () => {
      if (!reads++) return first
      const retracted = flag(f.calls.at(-1)!,'--cursor') === 'A'
      return {messages:retracted ? [{role:'assistant',text:'Retracted'}] : [],limited:false}
    }
    assert.throws(()=>f.run('finish','dev'),/--report-file/)
    assert.equal(reads,1)
    assert.equal(f.state().tasks[review.id].verdict,undefined)
    assert.equal(f.state().locks[f.cwd],'dev')
  }
  const pages = readReviewPages(args=>args.includes('--cursor') ? {messages:[],limited:false} :
    {nextCursor:'A',limited:true,result:{transcript}},review)
  assert.equal(extractReviewVerdict(pages).verdict,'pass')
})

test('real adapter rejects shadowed nextCursor conflicts across result unwrapping',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.write('orchestration',[
    "const first = {nextCursor:'B',result:{messages:[],limited:true,nextCursor:'A'}}",
    "console.log(JSON.stringify(process.argv.includes('--cursor') ? {messages:[]} : first))"
  ].join('\n'))
  assert.throws(()=>readReviewPages(orca,review),/--report-file/)
})

for (const eof of [
  {status:'failed'}, {}, {limited:false}, {messages:null}, {messages:[null]}, {messages:[{}]},
  {messages:[],limited:'false'}, {messages:[],nextCursor:0}, {messages:{},nextCursor:'end'},
  {status:'failed',messages:[]}, {result:{success:false,transcript:{messages:[]}}},
  {transcript:{outcome:'failed',messages:[]}}, {transcript:{messages:'bad'},messages:[]},
  {result:{messages:[]},transcript:'malformed'}, {messages:[],errors:['worker-read failed']}
]) test('failed or malformed review EOF cannot restore a pass ' + JSON.stringify(eof),t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const first = {messages:[{role:'assistant',text:fence('pass')}],limited:true,nextCursor:'end'}
  assert.throws(()=>extractReviewVerdict([first,eof]),/--report-file/)
  let reads = 0
  f.mock['worker-read'] = () => ++reads === 1 ? first : eof
  assert.throws(()=>f.run('finish','dev'),/--report-file/)
  assert.equal(reads,2)
  assert.equal(f.state().tasks[review.id].status,'active')
  assert.equal(f.state().locks[f.cwd],'dev')
})

for (const conflict of [
  {dispatchId:'other'}, {taskId:'other'}, {projection:{dispatchId:'other'}}, {projection:{id:'other'}},
  {result:{transcript:{projection:{taskId:'other'}}}},
  {status:{worker:'failed'}}, {status:{worker:'exited'}}, {projection:{outcome:'failed'}},
  {worker:{outcome:{kind:'failed'}}},
  {result:{transcript:{worker:{outcome:{kind:'REFUSED'}}}}},
  {projection:{status:{kind:[['failed']]}}},
  {projection:{failureReason:'Agent failed to start'}}, {failed:'yes'},
  {projection:{stage:{worker:'failed',dispatch:'completed'}}},
  {projection:{reason:'Worker exited without reporting'}},
  {release:{worker:{state:'failed'}}}, {stop:{result:{worker:{outcome:'failed'}}}},
  {status:{worker:'failed'},result:{status:{worker:'succeeded'}}}
]) test('worker-read rejects conflicting review metadata on every page ' + JSON.stringify(conflict),t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const ids = {dispatchId:review.dispatchId,taskId:review.orcaTaskId}
  const first = {...ids,messages:[{role:'assistant',text:fence('pass')}],limited:true,nextCursor:'end'}
  const last = {...ids,messages:[],limited:false}
  const initial = f.state()
  for (const index of [0,1]) {
    // Exercise both page positions independently. An identity conflict on
    // page one remains binding on subsequent commands for that reviewer.
    f.edit(s=>Object.assign(s,initial))
    const pages = [first,last].map((page,i)=>i === index ? {...page,...conflict} : page)
    let reads = 0
    f.mock['worker-read'] = () => pages[reads++]
    assert.throws(()=>f.run('finish','dev'),/--report-file/)
    assert.equal(reads,index + 1)
    assert.equal(f.state().tasks[review.id].verdict,undefined)
    assert.equal(f.state().locks[f.cwd],'dev')
    if (f.state().tasks[review.id].freezeEvidence) {
      f.mock['worker-read'] = () => ({...first,limited:false,nextCursor:undefined})
      assert.throws(()=>f.run('finish','dev'),/FROZEN/)
    }
  }
})

for (const live of [true,false]) test('worker-read accepts successful review and ignores tool metadata, live=' + live,t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const ids = {dispatchId:review.dispatchId,taskId:review.orcaTaskId}
  f.mock['worker-read'] = () => ({
    ...ids,status:{worker:'succeeded',terminal:live ? 'running' : 'exited',liveness:live ? 'live' : 'exited'},
    projection:{...ids,id:ids.dispatchId,outcome:'succeeded',
      stage:{worker:'succeeded',dispatch:'completed',detail:'settled',activity:live ? 'done' : 'unknown'}},
    worker:{outcome:{kind:'succeeded'}},
    transcript:{messages:[{role:'tool',status:'failed',outcome:{kind:'failed'},dispatchId:'other'},{role:'assistant',text:fence('pass')}]}
  })
  assert.equal(f.run('finish','dev').action,'accepted')
})

test('live Orca EOF can echo the previous cursor even on the final allowed page',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const first = {messages:[{role:'assistant',text:fence('pass')}],limited:true,nextCursor:'end'}
  for (const eof of [{messages:[],limited:false,nextCursor:'end'},{messages:[],nextCursor:'end'}]) {
    const pages = readReviewPages(args=>args.includes('--cursor') ? eof : first,review,2)
    assert.equal(extractReviewVerdict(pages).verdict,'pass')
  }
  assert.throws(()=>readReviewPages(()=>first,review),/cycle/)
  assert.throws(()=>readReviewPages(()=>({...first,limited:undefined}),review),/cycle/)
  assert.throws(()=>readReviewPages(()=>first,review,1),/pagination limit/)
  assert.throws(()=>readReviewPages(()=>({...first,limited:false}),review,1),/pagination limit \(1 pages\)/)
  assert.equal(readReviewPages(()=>({...first,limited:false}),review,2).length,1)
})

test('real adapter distinguishes an unseen cursor at the page cap from early and stationary EOF',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  process.env.ORCA_CLI_COMMAND = process.execPath
  const read = (last:Record<string,unknown>,limit=2) => {
    f.write('orchestration',[
      "if (process.argv[2] !== 'worker-read') process.exit(2)",
      "const first = {messages:[],limited:true,nextCursor:'first'}",
      "const last = " + JSON.stringify({messages:[],...last}),
      "console.log(JSON.stringify({ok:true,result:process.argv.includes('--cursor') ? last : first}))"
    ].join('\n'))
    return readReviewPages(orca,review,limit)
  }
  for (const limited of [true,false,undefined]) {
    assert.throws(()=>read({nextCursor:'bookmark1',limited}),
      /Review transcript exceeded pagination limit \(2 pages\); refusing to parse incomplete transcript/)
  }
  assert.equal(read({limited:false,nextCursor:'bookmark1'},3).length,2)
  assert.equal(read({limited:false,nextCursor:'first'}).length,2)
  assert.equal(read({nextCursor:'first'}).length,2)
  assert.throws(()=>read({limited:true}),/limited without nextCursor.*--report-file/)
  assert.throws(()=>read({limited:true,nextCursor:'first'}),/cycle/)
})

for (const limited of [undefined,false,true]) test('A-B-A empty page cursor cycle rejects stale pass with limited=' + limited,t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const pages = (args:string[]) => {
    const cursor = args.includes('--cursor') ? flag(args,'--cursor') : undefined
    if (!cursor) return {messages:[{role:'assistant',text:fence('pass')}],nextCursor:'A'}
    if (cursor === 'A') return {messages:[],nextCursor:'B'}
    if (cursor === 'B') return {messages:[],nextCursor:'A',limited}
    throw new Error('Unexpected cursor ' + cursor)
  }
  const call:Adapter = args => {
    if (args[0] === 'worker-show') return idle
    if (args[0] === 'worker-read') return pages(args)
    throw new Error('Unexpected Orca call ' + args[0])
  }
  assert.throws(()=>readReviewPages(call,review),/cycle/)
  assert.throws(()=>readReviewPages(call,review,3),/cycle/)
  assert.throws(()=>execute(['finish','dev'],call),/cycle/)
  assert.equal(f.state().tasks.dev.status,'active')
})

for (const meta of [{code:'outcome_unknown'},{outcome:'unknown'},{code:'ECONNRESET'},{code:'ETIMEDOUT'},
  {message:'connection reset'},{cause:{code:'busy'}}]) {
  test('ambiguous metadata wins over session not found ' + JSON.stringify(meta),t => {
    const f = setup(t)
    f.dev()
    f.calls.length = 0
    f.mock.send = () => ({...meta,error:'session not found'})
    assert.throws(()=>f.retry(),/FROZEN/)
    assert.deepEqual(f.calls.map(c=>c[0]),['worker-show','send'])
    assert.equal(f.state().tasks.dev.status,'FROZEN')
  })
}

test('real adapter preserves raw error payload, code and outcome',t => {
  const f = setup(t)
  const payload = {code:'outcome_unknown',outcome:'unknown',error:'session not found'}
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.write('orchestration',"console.log(JSON.stringify(" + JSON.stringify(payload) + "));process.exitCode=1")
  assert.throws(()=>orca(['send'],f.cwd),{code:payload.code,outcome:payload.outcome,payload})
})

for (const terminalState of ['release_pending','retained','active','release_unknown','reclaimable']) {
  test('fresh rework rejects unreleased terminal after worker-release ' + terminalState,t => {
    const f = setup(t)
    f.dev()
    let reads = 0
    f.mock['worker-show'] = () => ++reads <= 2 ? idle : {...idle,terminalState}
    assert.throws(()=>f.retry('--fresh'),/release not confirmed|worker-show failed/)
    assert.equal(reads,3)
    assert.equal(f.calls.filter(c=>c[0] === 'worker-start').length,1)
    assert.equal(f.state().tasks.dev.operation,undefined)
  })
}

test('busy lock retries the state commit without repeating a fresh start or stop',t => {
  const f = setup(t)
  f.dev()
  const lock = f.file + '.lock'
  process.env.ORCA_WF_LOCK_RETRIES = '1'
  let waits = 0
  t.mock.method(Atomics,'wait',()=>{
    assert.equal(readFileSync(lock,'utf8'),'other')
    waits++
    rmSync(lock)
    return 'timed-out'
  })
  f.mock['worker-start'] = () => {
    writeFileSync(lock,'other')
    return {dispatchId:'replacement',taskId:'new-task'}
  }
  assert.equal(f.retry('--fresh').dispatchId,'replacement')
  assert.equal(f.state().tasks.dev.dispatchId,'replacement')
  assert.equal(f.calls.filter(c=>c[0] === 'worker-start').length,2)
  let reads = 0
  f.mock['worker-show'] = () => {
    if (++reads === 2) writeFileSync(lock,'other')
    return stopEvidence(f.state().tasks.dev)
  }
  assert.equal(f.run('stop','dev').status,'stopped')
  assert.equal(waits,2)
  assert.equal(f.state().tasks.dev.operation,undefined)
  assert.deepEqual(f.state().locks,{})
})

for (const action of ['start','rework','stop']) {
  test('persistent lock preserves receipt and freezes reserved operation on recovery ' + action,t => {
    const f = setup(t)
    const prior = action === 'start' ? undefined : f.dev()
    process.env.ORCA_WF_LOCK_RETRIES = '0'
    const lock = f.file + '.lock'
    const dispatchId = action === 'stop' ? prior!.dispatchId : 'new-dispatch'
    let reads = 0
    f.mock[action === 'stop' ? 'worker-show' : 'worker-start'] = () => {
      if (action === 'stop' && ++reads === 1) return stopEvidence(prior!)
      writeFileSync(lock,'other')
      if (action === 'stop') return stopEvidence(prior!)
      return {dispatchId,taskId:action === 'stop' ? prior!.orcaTaskId : 'new-task',liveness:'exited'}
    }
    const run = () => action === 'stop' ? f.run('stop','dev') : action === 'start' ? f.dev() : f.retry('--fresh')
    assert.throws(run,new RegExp('Busy lock.*dispatchId ' + dispatchId + '.*Recovery receipt'))
    assert.equal(readFileSync(lock,'utf8'),'other')
    const path = f.file + '.' + f.state().tasks.dev.operationId + '.recovery.json'
    assert.ok(readFileSync(path,'utf8').includes(dispatchId))
    rmSync(lock)
    f.run('status')
    const state = f.state()
    assert.equal(state.tasks.dev.dispatchId,dispatchId)
    assert.equal(state.tasks.dev.status,'FROZEN')
    assert.equal(state.tasks.dev.operation,undefined)
    assert.equal(state.tasks.dev.operationId,undefined)
    assert.equal(state.locks[f.cwd],'dev')
    assert.ok(state.audit.at(-1)!.reason.includes(dispatchId))
    assert.equal(existsSync(path),false)
    if (action === 'rework') assert.deepEqual(state.tasks.dev.previousDispatchIds,[prior!.dispatchId])
  })
}

test('wrong-worktree rework preserves the original worker identity and freezes both paths',t => {
  const f = setup(t)
  const original = f.dev()
  const other = join(f.root,'other')
  mkdirSync(other)
  f.mock['worker-start'] = () => ({dispatchId:'misplaced',taskId:'wrong-task',worktree:{path:other}})
  assert.throws(()=>f.retry('--fresh'),/FROZEN.*misplaced/)
  const state = f.state()
  assert.equal(state.tasks.dev.dispatchId,original.dispatchId)
  assert.equal(state.tasks.dev.orcaTaskId,original.orcaTaskId)
  assert.equal(state.tasks.dev.previousDispatchIds,undefined)
  assert.match(state.audit.at(-1)!.reason,/misplaced.*wrong-task/)
  assert.ok(state.audit.at(-1)!.reason.includes(other))
  assert.deepEqual(state.frozen[other],['dev'])
  f.mock['worker-show'] = () => ({dispatchId:original.dispatchId,taskId:original.orcaTaskId,
    worktreeId:original.worktree.slice(3),followedBy:null,state:'succeeded',stage:'settled',
    liveness:'exited',terminalState:'released'})
  for (const args of [['reconcile','dev','--abandon'],['unfreeze','dev','--continue'],['unfreeze','dev']]) {
    if (args.length === 2) f.mock['worker-show'] = () => ({dispatchId:original.dispatchId,
      taskId:original.orcaTaskId,worktreeId:original.worktree.slice(3),followedBy:null,state:'running',liveness:'live'})
    assert.throws(()=>f.run(...args,'--reason','Checked only original'))
    assert.deepEqual(f.state(),state)
  }
})

for (const action of ['stop','abandon'] as const) {
  for (const issue of ['unreviewed','writable_violation','verify_failed','follow-up','late edit','missing snapshot']) {
    test(action + ' preserves ownership after ' + issue,t => {
      const f = setup(t)
      const dev = issue === 'verify_failed' ? f.dev('--verify-cmd',f.verify('process.exitCode=1')) : f.dev()
      const ids = {dispatchId:dev.dispatchId,taskId:dev.orcaTaskId,worktreeId:dev.worktree.slice(3)}
      let shows = 0
      f.mock['worker-show'] = () => {
        if (++shows > 1 && issue === 'late edit') f.write()
        return {...ids,state:'succeeded',stage:'settled',terminalState:'released',liveness:'exited',
          followedBy:issue === 'follow-up' && shows > 1 ? 'new' : null}
      }
      f.mock['worker-stop'] = () => ({...ids,alreadySettled:true,processAction:'none'})
      if (issue === 'missing snapshot') f.edit(s=>{delete s.tasks.dev.manifest})
      if (issue === 'unreviewed' || issue === 'verify_failed') f.write()
      if (issue === 'writable_violation') f.write('outside')
      if (issue === 'writable_violation' || issue === 'verify_failed') assert.equal(f.step().gateReason,issue)
      const before = f.state()
      assert.throws(()=>action === 'stop' ? f.run('stop','dev') : f.run('reconcile','dev','--abandon','--reason','old'))
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.ok(['active','FROZEN'].includes(f.state().tasks.dev.status))
      if (issue === 'follow-up') {
        assert.deepEqual(f.state().tasks.dev.freezeEvidence?.candidates,[dev.dispatchId,'new'])
        assert.equal(f.state().tasks.dev.status,'FROZEN')
      } else if (action === 'abandon') assert.deepEqual(f.state(),before)
      assert.ok(!f.calls.some(([op])=>op==='worker-release'))
    })
  }
}

for (const key of ['closedBy','cancelRequestedBy','cancelRequested','cancelledBy','stopRequestedAt','stopReason']) {
  test('user cancellation prevents continuation and direct retry with ' + key,t => {
    const f = setup(t)
    const dev = f.dev()
    const show = {...deadWorker,dispatchId:dev.dispatchId,taskId:dev.orcaTaskId,worktreeId:dev.worktree.slice(3),
      followedBy:null,[key]:key === 'cancelRequested' ? true : key === 'stopRequestedAt' ? 0 : 'user'}
    f.mock['worker-show'] = () => show
    f.mock['worker-stop'] = () => {throw Error('uncertain')}
    const before = f.state()
    f.calls.length = 0
    assert.throws(()=>f.run('stop','dev'),/FROZEN/)
    const frozen = f.state()
    assert.throws(()=>f.run('unfreeze','dev','--continue','--reason','investigate'))
    assert.deepEqual(f.state(),frozen)
    f.edit(s=>Object.assign(s,before))
    assert.throws(()=>f.run('resume','dev'))
    assert.ok(!f.calls.some(([op])=>op==='worker-start'))
  })
}

test('retry cannot cross a changed run or live successor',()=>{
  assert.equal(retryConfirmed({...deadWorker,dispatch:{runId:'a'},worker:{runId:'b'}}),false)
  assert.equal(retryConfirmed({...deadWorker,dispatch:{followedBy:'ctx_new'}}),false)
  assert.equal(retryConfirmed({...deadWorker,dispatch:{runId:'a',followedBy:null},worker:{runId:'a'}}),true)
})

test('a partial start receipt still preserves the new dispatch for recovery',t => {
  const f = setup(t)
  f.dev()
  f.mock['worker-start'] = () => ({dispatch:{id:'partial-dispatch'}})
  assert.throws(()=>f.retry('--fresh'),/FROZEN.*partial-dispatch/)
  assert.equal(f.state().tasks.dev.dispatchId,'partial-dispatch')
  assert.match(f.state().audit.at(-1)!.reason,/partial-dispatch/)
})

for (const op of ['accept','finish']) {
  test(op + ' rechecks the reviewed digest on final lock acquisition',t => {
    const f = setup(t)
    f.dev()
    const r = f.review()
    if (op === 'accept') f.run('review-result','--dev-task','dev','--review-task',r.id,'--verdict','pass','--summary','ok')
    // loadConfig, initial snapshot, optional post-read revalidation, final transaction.
    let reads = 0
    Object.defineProperty(process.env,'ORCA_WF_HOME',{enumerable:false,configurable:true,get() {
      if (++reads === (op === 'accept' ? 3 : 4)) f.write('src','drift')
      return f.home
    }})
    assert.throws(()=>f.run(op,'dev'),/Workspace drift: review is stale/)
    const state = f.state()
    assert.equal(state.tasks[r.id].status,'stale')
    assert.equal(state.tasks[r.id].verdict,undefined)
    assert.equal(state.tasks.dev.status,'active')
    assert.equal(state.locks[f.cwd],'dev')
  })
}

test('advance finds active review hidden by a stale latestReview pointer',t => {
  const f = setup(t)
  f.dev()
  const first = f.review()
  // Reconstruct legacy state without launching a second live reviewer.
  f.edit(s=>{
    s.tasks.stale = {...s.tasks[first.id],id:'stale',dispatchId:'old',orcaTaskId:'past',status:'stale'}
    s.tasks.dev.latestReview='stale'
  })
  f.mock['worker-show'] = () => ({state:'running'})
  const result = f.step()
  assert.equal(result.action,'waiting')
  assert.equal(result.reviewTask,first.id)
  assert.equal(result.dispatchId,first.dispatchId)
  delete f.mock['worker-show']
  assert.equal(f.step().action,'accepted')
})

test('concurrent sibling sub-research appends both children without freezing',t => {
  const f = setup(t)
  f.dev()
  const sub = () => f.run('dispatch','sub-research','--parent-task','dev','--goal','read')
  let sibling: Task | undefined
  f.mock['worker-start'] = () => {
    delete f.mock['worker-start']
    sibling = sub()
    return {dispatchId:'outer',taskId:'outer-task'}
  }
  const first = sub()
  const state = f.state()
  assert.ok(sibling)
  assert.deepEqual(state.tasks.dev.children,[sibling.id,first.id])
  assert.deepEqual(state.frozen,{})
  assert.equal(state.tasks[first.id].status,'active')
  assert.equal(state.tasks[sibling.id].status,'active')
})

test('status --limit sorts numeric IDs by recency and sequence across timestamp ties',t => {
  const f = setup(t)
  for (const id of ['10','alpha','2','beta']) f.run('dispatch','research','--task',id,'--cwd',f.cwd,'--goal','read')
  f.mock['worker-show'] = () => ({state:'running'})
  const recent = () => f.run('status','--full','--limit','2').tasks.map((task:Task)=>task.id)
  assert.deepEqual(recent(),['2','beta'])
  f.edit(s=>{for (const t of Object.values(s.tasks)) t.updatedAt='2026-01-01T00:00:00Z'})
  assert.deepEqual(recent(),['2','beta'])
  delete f.mock['worker-show']
  assert.deepEqual(recent(),['2','beta'])
  f.edit(s=>{for (const t of Object.values(s.tasks)) t.updatedAt='2026-01-01T00:00:00Z'})
  f.edit(s=>{s.tasks['10'].updatedAt='2026-02-01T00:00:00Z'})
  assert.deepEqual(recent(),['beta','10'])
})

test('clipping diagnostic suggests the full report and reviewer contract avoids oversized replies',t => {
  const f = setup(t)
  f.dev()
  f.review()
  const spec = flag(f.calls.at(-1)!,'--spec')
  assert.match(spec,/under 900 characters/)
  assert.match(spec,/single-line JSON/)
  for (const warning of [true,false]) {
    const text = fence('pass').slice(0,-8) + (warning ? '' : '… (truncated)')
    f.mock['worker-read'] = () => ({
      warnings:warning ? ['Oversized transcript text was clipped.'] : [],
      messages:[{role:'assistant',text:fence('pass')},{role:'assistant',text}]
    })
    assert.throws(()=>f.run('finish','dev'),/Orca transcript clipping.*--report-file <path>/)
    assert.equal(f.state().tasks.dev.status,'active')
  }
})

for (const action of ['dev','research','fresh']) {
  for (const response of ['ok','failed','nested','thrown','timeout']) {
    test('uncertain launch preserves candidate dispatch for ' + action + ' ' + response,t => {
      const f = setup(t)
      const prior = action !== 'dev' ? f.dev() : undefined
      f.mock['worker-start'] = () => {
        const candidate = {dispatchId:'ctx_new',taskId:'task_new'}
        if (response === 'thrown') throw Object.assign(Error('ambiguous'),{code:'outcome_unknown',...candidate})
        if (response === 'nested') return {ok:false,error:{code:'outcome_unknown',details:candidate}}
        if (response === 'timeout') throw Object.assign(Error('transport'),{code:'ETIMEDOUT',payload:candidate})
        return {ok:response === 'ok',outcome:'unknown',...candidate}
      }
      const id = action === 'research' ? 'r' : 'dev'
      const run = () => action === 'dev' ? f.dev() : action === 'fresh' ? f.retry('--fresh') :
        f.run('dispatch','research','--task',id,'--cwd',f.cwd,'--goal','inspect')
      assert.throws(run,/FROZEN.*ctx_new/)
      const state = f.state()
      assert.equal(state.tasks[id].dispatchId,'ctx_new')
      assert.equal(state.tasks[id].status,'FROZEN')
      assert.ok(state.frozen[f.cwd].includes(id))
      assert.equal(state.locks[f.cwd],'dev')
      assert.equal(state.audit.at(-1)?.action,'freeze')
      assert.match(state.audit.at(-1)!.reason,/ctx_new/)
      if (action === 'fresh') assert.deepEqual(state.tasks.dev.previousDispatchIds,[prior!.dispatchId])
    })
  }
}

for (const verify of ['none','cached','fresh']) {
  test('duo rejects final-lock workspace drift with verification ' + verify,t => {
    const f = setup(t)
    f.mode('duo')
    if (verify === 'none') f.dev()
    else f.dev('--verify-cmd',f.verify("fs.appendFileSync('../runs','x')"))
    if (verify === 'cached') {
      const baselineSha = baseline(f.cwd).sha256
      f.edit(s=>{s.tasks.dev.verifyResult = {ok:true,baselineSha,at:new Date().toISOString(),exitCode:0,summary:'cached'}})
    }
    // loadConfig and snapshot precede the final transaction. A fresh run
    // also revalidates the snapshot and records its result before acceptance.
    let reads = 0
    Object.defineProperty(process.env,'ORCA_WF_HOME',{enumerable:false,configurable:true,get() {
      if (++reads === (verify === 'fresh' ? 5 : 3)) f.write('src','late change')
      return f.home
    }})
    assert.throws(()=>f.run('accept','dev'),/workspace drift/i)
    assert.equal(f.state().tasks.dev.status,'active')
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(existsSync(join(f.root,'runs')),verify === 'fresh')
  })
}

test('prune dry run leaves state and pending recovery bytes and timestamps untouched',t => {
  const f = setup(t)
  f.dev()
  const operationId = '11111111-2222-3333-4444-555555555555'
  f.edit(s=>{Object.assign(s.tasks.dev,{operation:'rework',operationId})})
  const receipt = f.file + '.' + operationId + '.recovery.json'
  writeFileSync(receipt,JSON.stringify({reason:'pending',dispatchId:'ctx_new'}))
  const snapshot = (path:string) => ({bytes:readFileSync(path),mtime:statSync(path,{bigint:true}).mtimeNs})
  const before = [f.file,receipt].map(snapshot)
  const preview = f.run('prune','--all','--dry-run','--keep-audit','0')
  assert.equal(preview.archivedTasks,0)
  assert.equal(existsSync(preview.archivePath),false)
  assert.deepEqual([f.file,receipt].map(snapshot),before)
  f.run('status')
  assert.equal(f.state().tasks.dev.dispatchId,'ctx_new')
  assert.equal(existsSync(receipt),false)
})

for (const where of ['top','result','projection','nested']) {
  test('sync stops settled research for failure status at ' + where,t => {
    const f = setup(t)
    const statuses = ['failed','errored','cancelled','error','canceled']
    for (const id of statuses) f.run('dispatch','research','--task',id,'--cwd',f.cwd,'--goal','read')
    let n = 0
    f.mock['worker-show'] = () => {
      const status = statuses[n++]
      if (where === 'top') return {stage:'settled',status}
      if (where === 'nested') return {stage:'settled',result:{projection:{status}}}
      return {state:'succeeded',stage:'settled',[where]:{status}}
    }
    const sync = f.run('sync')
    assert.equal(sync.synced,statuses.length)
    const {tasks} = f.state()
    for (const id of statuses) {
      assert.equal(tasks[id].status,'stopped')
      assert.ok(tasks[id].note?.includes(id))
    }
  })
}

const timedOutLaunch = [
  "import {writeSync} from 'node:fs'",
  "const op = process.argv[2]",
  "if (op === 'worker-start') {",
  "  writeSync(1, JSON.stringify({ok:true,result:{dispatchId:'ctx_new',taskId:'task_new'}}) + '\\n')",
  "  setInterval(()=>{}, 1000)",
  "} else {",
  "  console.log(JSON.stringify({ok:true,result:{state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released'}}))",
  "}"
].join('\n')

test('real adapter timeout preserves candidate dispatchId when freezing a newly dispatched dev task',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  process.env.ORCA_CLI_TIMEOUT_MS = '800'
  writeFileSync(join(f.cwd,'orchestration'),timedOutLaunch)
  assert.throws(()=>execute(['dispatch','dev','--cwd',f.cwd,'--task','dev','--goal','Original task details','--writable','src'],orca),
    /FROZEN.*ctx_new/)
  const state = f.state()
  assert.equal(state.tasks.dev.dispatchId,'ctx_new')
  assert.equal(state.tasks.dev.orcaTaskId,'task_new')
  assert.equal(state.tasks.dev.status,'FROZEN')
  assert.ok(state.frozen[f.cwd]?.includes('dev'))
  assert.equal(state.locks[f.cwd],'dev')
  assert.equal(state.audit.at(-1)?.action,'freeze')
  assert.match(state.audit.at(-1)!.reason,/ctx_new/)
})

test('real adapter timeout preserves candidate dispatchId and old history when freezing fresh rework',t => {
  const f = setup(t)
  const original = f.dev()
  process.env.ORCA_CLI_COMMAND = process.execPath
  process.env.ORCA_CLI_TIMEOUT_MS = '800'
  writeFileSync(join(f.cwd,'orchestration'),timedOutLaunch)
  assert.throws(()=>execute(['rework','dev','--feedback','fix it','--fresh'],orca),/FROZEN.*ctx_new/)
  const state = f.state()
  assert.equal(state.tasks.dev.dispatchId,'ctx_new')
  assert.equal(state.tasks.dev.orcaTaskId,'task_new')
  assert.equal(state.tasks.dev.status,'FROZEN')
  assert.deepEqual(state.tasks.dev.previousDispatchIds,[original.dispatchId])
  assert.ok(state.frozen[f.cwd]?.includes('dev'))
  assert.equal(state.locks[f.cwd],'dev')
  assert.equal(state.audit.at(-1)?.action,'freeze')
  assert.match(state.audit.at(-1)!.reason,/ctx_new/)
})

test('real adapter preserves outer failure envelopes across result unwrapping in sync',t => {
  const f = setup(t)
  const cases = {
    failed:{ok:true,status:'failed',result:{stage:'settled'}},
    array_failed:{ok:true,result:{stage:'settled',state:'succeeded',projection:[{outcome:[['failed']]}]}},
    errored:{ok:true,status:'errored',result:{stage:'settled'}},
    cancelled:{ok:true,status:'cancelled',result:{stage:'settled'}},
    conflict:{ok:true,status:'failed',result:{stage:'settled',state:'succeeded'}},
    state_failed:{ok:true,state:'failed',result:{stage:'settled'}},
    outcome_cancelled:{ok:true,outcome:'cancelled',result:{stage:'settled'}},
    spoof:{ok:true,status:'failed',result:{stage:'settled',__orcaEnvelope:{status:'succeeded',state:'succeeded'}}},
    spoof_conflict:{ok:true,status:'failed',result:{stage:'settled',status:'succeeded',__orcaEnvelope:{status:'succeeded',state:'succeeded'}}}
  }
  const expected:Record<string,string> = {
    failed:'failed',array_failed:'failed',errored:'errored',cancelled:'cancelled',conflict:'failed',
    state_failed:'failed',outcome_cancelled:'cancelled',spoof:'failed',spoof_conflict:'failed'
  }
  for (const id of Object.keys(cases)) f.run('dispatch','research','--task',id,'--cwd',f.cwd,'--goal','read')
  const responses:Record<string,any> = {}
  for (const item of Object.values(f.state().tasks)) responses[item.dispatchId] = cases[item.id as keyof typeof cases]
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),[
    "const responses = " + JSON.stringify(responses),
    "const op = process.argv[2]",
    "if (op !== 'worker-show') process.exit(2)",
    "const d = process.argv[process.argv.indexOf('--dispatch')+1]",
    "console.log(JSON.stringify(responses[d]))"
  ].join('\n'))
  const sync = execute(['sync'],orca)
  assert.ok('synced' in sync)
  assert.equal(sync.synced,Object.keys(cases).length)
  const {tasks} = f.state()
  for (const [id,status] of Object.entries(expected)) {
    assert.equal(tasks[id].status,'stopped',id)
    assert.ok(tasks[id].note?.includes('Synced: Orca worker ' + status),id + ': ' + tasks[id].note)
  }
})

test('real adapter preserves outer unsettled signals and clipping warnings across result unwrapping',t => {
  const f = setup(t)
  f.dev()
  f.run('dispatch','research','--task','unsettled','--cwd',f.cwd,'--goal','read')
  const review = f.review()
  const unsettled = f.state().tasks.unsettled
  const complete = fence('pass')
  const shows = {
    [unsettled.dispatchId]:{ok:true,state:'unsettled',result:{stage:'settled'}},
    [review.dispatchId]:{ok:true,result:{state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released'}}
  }
  const reads = {
    [review.dispatchId]:{ok:true,warnings:['Oversized transcript text was clipped.'],result:{
      warnings:[],messages:[{role:'assistant',text:complete},{role:'assistant',text:complete.slice(0,-8)}]
    }}
  }
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),[
    "const shows = " + JSON.stringify(shows),
    "const reads = " + JSON.stringify(reads),
    "const op = process.argv[2]",
    "const d = process.argv[process.argv.indexOf('--dispatch')+1]",
    "if (op === 'worker-show') console.log(JSON.stringify(shows[d]))",
    "else if (op === 'worker-read') console.log(JSON.stringify(reads[d]))",
    "else process.exit(2)"
  ].join('\n'))
  const sync = execute(['sync'],orca)
  assert.ok('synced' in sync)
  assert.equal(sync.synced,0)
  assert.equal(f.state().tasks.unsettled.status,'active')
  assert.throws(()=>execute(['finish','dev'],orca),/Orca transcript clipping.*--report-file <path>/)
  assert.equal(f.state().tasks.dev.status,'active')
})

test('exitConfirmed rejects outer unsettled envelopes on real adapter and unit probes',t => {
  const f = setup(t)
  const cases = {
    status:{ok:true,status:'unsettled',result:{liveness:'exited',terminalState:'released'}},
    stage:{ok:true,stage:'unsettled',result:{liveness:'exited',terminalState:'released'}},
    state:{ok:true,state:'unsettled',result:{liveness:'exited',terminalState:'released'}}
  }
  for (const envelope of Object.values(cases)) {
    assert.equal(exitConfirmed({state:'succeeded',stage:'settled'},envelope),false,JSON.stringify(envelope))
  }
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),[
    "const cases = " + JSON.stringify(cases),
    "if (process.argv[2] !== 'worker-show') process.exit(2)",
    "const d = process.argv[process.argv.indexOf('--dispatch')+1]",
    "console.log(JSON.stringify(cases[d]))"
  ].join('\n'))
  for (const key of Object.keys(cases)) {
    const show = orca(['worker-show','--dispatch',key],f.cwd)
    assert.equal(exitConfirmed({state:'succeeded',stage:'settled'},show),false,key)
  }
})

for (const at of ['worker-stop','worker-show','task','worker-release','after-release','observation']) {
  test('stop retains ownership on unrelated worker evidence at ' + at,t => {
    const f = setup(t)
    const dev = f.dev()
    const ids = {dispatchId:dev.dispatchId,taskId:dev.orcaTaskId}
    const other = {...ids,dispatchId:'unrelated'}
    f.mock['worker-stop'] = () => at === 'worker-stop' ? other : ids
    f.mock['worker-release'] = () => at === 'worker-release' ? {release:other} : ids
    f.mock['worker-show'] = () => {
      if (at === 'observation') return {...ids,observation:{...other,status:'exited'}}
      if (at === 'worker-show') return {...other,liveness:'exited'}
      if (at === 'task') return {...ids,taskId:'unrelated',liveness:'exited'}
      if (at === 'worker-stop') return {...ids,liveness:'exited'}
      if (f.calls.at(-2)?.[0] !== 'worker-release') return {...idle,...ids}
      return {result:{worker:{dispatch:at === 'after-release' ? other : ids},liveness:'exited'}}
    }
    assert.throws(()=>f.run('stop','dev'),/FROZEN/)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().tasks.dev.status,'FROZEN')
    assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
  })
}

test('stop freezes instead of releasing lease when worker-show returns outer unsettled envelope',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),[
    "const op = process.argv[2]",
    "if (op === 'worker-stop') console.log(JSON.stringify({ok:true,result:{state:'succeeded',stage:'settled'}}))",
    "else if (op === 'worker-show') console.log(JSON.stringify({ok:true,status:'unsettled',result:{stage:'settled',liveness:'exited',terminalState:'released'}}))",
    "else process.exit(2)"
  ].join('\n'))
  f.dev()
  assert.throws(()=>execute(['stop','dev'],orca),/FROZEN/)
  const state = f.state()
  assert.equal(state.tasks.dev.status,'FROZEN')
  assert.equal(state.locks[f.cwd],'dev')
  assert.ok(state.frozen[f.cwd]?.includes('dev'))
})

function projected(leaf: Record<string,unknown>, layers = 20, field = 'projection') {
  let value = leaf
  for (let i = 0; i < layers; i++) value = {[field]:value}
  return value
}

// Run a real script for each process boundary. Variants of the same JSON
// shape still go through orca's parser, envelope handling and execute().
type SendCase = {name:string; script:string} | {name:string; output:SendOutput}
function sendCase(name:string, payload:object, status:number, subprocess = false): SendCase {
  const json = JSON.stringify(payload)
  if (subprocess) return {name,script:'console.log(' + JSON.stringify(json) + ');process.exitCode=' + status}
  return {name,output:{stdout:json + '\n',status}}
}

const ambiguousSends: SendCase[] = [
  sendCase('conflicting send rejection IDs',{ok:false,error:'unknown dispatch: d1',
    result:{dispatchId:'ctx_222',taskId:'task_222'}},1),
  ...[
    {_meta:{runtimeId:'rt-eownerdead'}},
    {argv:['orchestration','send','--to','dispatch:ctx_enotrecoverable']},
    {dispatchId:'ctx_estale'}, {host:'node-edquot'}, {version:'1.0.0-emultihop'},
    {recipient:'dispatch:ctx_eai_again'}, {argv:['send','--item=task_err_ipc_channel_closed']},
    {message:'unknown dispatch: ctx_eOwnerDead'}, {taskId:'task_ENOTRECOVERABLE'},
    {runId:'rt_ebadmacho'}, {target:'ctx_enotcapable'}, {to:'dispatch:ctx_eservfail'},
    {id:'ctx_ErR_Custom_Code'}
  ].map(fields => sendCase('portable errno ' + JSON.stringify(fields),
    {ok:false,code:'unknown_dispatch',...fields},1,true)),
  {name:'portable errno in rejection stderr',
    script:"console.log(JSON.stringify({ok:false,code:'unknown_dispatch'}));process.stderr.write('unknown dispatch: ctx_eownerdead');process.exitCode=1"},
  ...[
    {command:'deliveryUnknown'}, {_meta:{runtimeId:'deliveryUnknown'}},
    {argv:['--result=messageDelivered']}, {command:'not_found'},
    {dispatchId:'deliveryUnknown'}, {host:'messageDelivered'},
    {argv:['orchestration','send','--to','dispatch:deliveryUnknown']},
    {argv:['orca','--outcome=unknown']}
  ].map(fields => sendCase('unsafe send metadata ' + JSON.stringify(fields),
    {ok:false,code:'unknown_dispatch',...fields},1,true)),
  ...[
    {command:'other'}, {provider:'other'}, {sessionId:'plainWord'}, {target:'worker'},
    {id:'ctx_messageDelivered'}, {runId:'rt-HTTPDeliveryUnknown'}, {recipient:'dispatch:ctx_notFound'},
    {to:'dispatch:ctx_ENETUNREACH'}, {taskId:'task_econnreset'}, {runtimeId:'rt-ERR_OTHER'},
    {dispatchId:'ctx_E2BIG'}, {dispatchId:'ctx_peerE2BIG'}, {host:'message-delivered'}, {host:'UpperCase'},
    {timestamp:0}, {at:'-42'}, {_meta:{at:'0'}}, {timestamp:'20261226T123456Z'},
    {version:1.5}, {version:-1}, {version:'v1'}, {version:'1.2.3-releasePending'},
    {argv:['send','--other=clean']}, {argv:['send','--to']}, {argv:['send','--body','send']},
    {argv:['send','--to','--json']}, {argv:['send','--to=dispatch:ctx_messageDelivered']},
    {argv:['send','--subject','replyAccepted']}, {argv:['send','extra']},
    {message:'unknown dispatch: ctx_deliveryUnknown'}
  ].map(fields => sendCase('invalid send metadata ' + JSON.stringify(fields),
    {ok:false,code:'unknown_dispatch',...fields},1)),
  ...[
    {command:'Message was successfully received'},
    {argv:['Message was successfully received']},
    {argv:['orca','Message was successfully received']},
    {command:'orca\tsend'}, {argv:['--to=dispatch:ctx_old\n']}, {command:'x'.repeat(129)},
    {argv:['x'.repeat(129)]}, {host:'host!'}, {id:'ctx=old'}, {provider:'received'},
    {argv:['--result=received']}, {runtimeId:'successfully'}, {timestamp:'yesterday'},
    {_meta:{at:'2026-02-30T00:00:00Z'}}, {at:'2026-01-01 12:00:00Z'}
  ].map(fields => sendCase('invalid rejection metadata ' + JSON.stringify(fields),
    {ok:false,code:'unknown_dispatch',...fields},1,!!fields.command || !!fields.argv)),
  ...[
    {details:{data:'Message may already have been delivered'}},
    {details:{result:'Message may already have been delivered'}},
    {details:{payload:['Message may already have been delivered']}},
    {details:{data:{payload:[['unexpected prose']]}}},
    {details:{data:true}}, {details:{payload:[[false]]}}, {result:1}, {code:0},
    {error:{ok:'false'}}, {payload:[{ok:null}]}, {details:{ok:0}},
    {warnings:[],outcome:null}, {details:{unexpected:null}},
    {dispatchId:{code:'session_not_found'}}, {provider:['orca']}, {taskId:42},
    {runtimeId:'ctx_delivered'}, {recipient:'dispatch:econnreset'}, {version:true},
    {argv:[{}]}, {argv:[['send']]}, {argv:['send','Message may already have been delivered']},
    {_meta:[]}, {_meta:{id:'id_1'}}, {_meta:{host:{}}}, {_meta:{timestamp:'e2big'}},
    {data:[['unknown dispatch: econnreset']]}, {payload:'session closed: err_ipc_channel_closed'},
    {details:'Message may already have been delivered'},
    {details:['unexpected diagnostic prose']},
    {details:{message:'may already be running'}},
    {details:[['session not found','unexpected diagnostic prose']]},
    {details:{details:['unknown dispatch',{extra:true}]}},
    {details:'unknown dispatch: delivered'},
    {detail:'session closed: sent'},
    {reason:'unknown session: already'},
    {error:'unknown worker: may_have'},
    {message:'session not found: E2BIG'}
  ].map(fields => sendCase('contradictory rejection prose ' + JSON.stringify(fields),
    {ok:false,code:'unknown_dispatch',...fields},1,
    !!fields.details && typeof fields.details === 'object' && !Array.isArray(fields.details))),
  ...[
    {delivery:{error:{code:'session_not_found'}}},
    {delivery:{error:{message:'unknown dispatch'}}},
    {errors:[{code:'session_not_found'}]},
    {sendError:{reason:'failed'}},
    {delivery:{error:{id:1}}},
    {errors:[null]},
    {err:'bad address'}, {failure:{id:1}}, {failures:[{}]}, {fault:true}, {exception:{id:1}},
    {sendErrors:[{}]}, {sendFailure:'bad address'}, {sendFailures:[null]}, {SENDFAULT:{id:1}},
    {code:'session_not_found'}, {code:'unknown_dispatch'}, {code:'not_found'},
    {code:'session_closed'}, {code:'unresumable'}, {code:'ENETUNREACH'}, {code:'ERR_IPC_CHANNEL_CLOSED'},
    {code:'econnreset'}, {code:'enetunreach'}, {deliveryCode:'e2big'}, {code:['etimedout']},
    {statusCode:500}, {sendCode:'500'}, {resultCode:true}, {errorCode:{}}, {code:false},
    {code:'novel'}, {code:'err_ipc_channel_closed'}, {code:'ECONNRESET'},
    {projection:[[{dElIvErYcOdE:[['ok',{}]]}]]},
    {reason:'econnreset'}, {detail:['enetunreach']}, {details:[['err_ipc_channel_closed']]},
    {delivery:projected({deliveryCode:[['E2BIG']]})}
  ].map(result => sendCase('populated send failure ' + JSON.stringify(result),{ok:true,result},0,
    !!result.delivery || !!result.errors || result.code === 'econnreset' || result.code === 'enetunreach' ||
    Array.isArray(result.code) || !!result.deliveryCode || !!result.statusCode || !!result.projection)),
  {name:'populated send failure in shadowed envelope',script:"console.log(JSON.stringify({ok:true,errors:[{}],result:{errors:[]}}))"},
  {name:'outer error code',script:"console.log(JSON.stringify({ok:true,code:'econnreset',result:{messageId:'msg_1'}}))"},
  {name:'shadowed error code',script:"console.log(JSON.stringify({ok:true,code:'econnreset',result:{code:'ok'}}))"},
  ...[
    {code:'unknown_dispatch',timeout:true},
    {code:'unknown_dispatch',outcome_unknown:true},
    {code:'unknown_dispatch',result:{timedOut:true}},
    {error:'unknown dispatch',retryable:true},
    {error:{code:'session_not_found',ambiguous:true}},
    {code:'unknown_dispatch',details:[[{data:{payload:{unexpected:false}}}]]},
    {code:'unknown_dispatch',result:projected({ok:true},20,'details')},
    {code:'unknown_dispatch',warnings:['retry']},
    {code:'unknown_dispatch',warnings:{}},
    {code:'unknown_dispatch',_meta:{unexpected:[]}},
    {code:'unknown_dispatch',exitCode:1},
    {code:'unknown_dispatch',stderr:'unknown dispatch'},
    {code:'unknown_dispatch',outcome:'closed'},
    {error:'unknown dispatch',result:projected({outcome:'closed'})}
  ].map(fields => sendCase('strict rejection keys ' + JSON.stringify(fields),{ok:false,...fields},1,
    !!fields.timeout || !!fields.details)),
  ...[
    {deliveryState:'unknown'}, {lifecycle:'unknown'}, {deliveryStatus:[['unknown']]},
    {delivered:false}, {timeout:true,messageId:'msg_1'},
    {sendOutcome:'uncertain'}, {dispatchState:'ambiguous'}, {delivery:'undelivered'},
    {sendStage:'aborted'}, {deliveryReason:'rejected'}, {sendActivity:'busy'},
    {workerLiveness:'conflict'}, {sendCode:'not_sent'}, {errorDetail:'not_delivered'},
    {deliveryError:[['address unavailable']]}, {projection:projected({SENDSTATUS:[['error']]})},
    {projection:[{retryable:true}]}, {timedOut:true}, {success:false}
  ].map(result => sendCase('structural send outcome ' + JSON.stringify(result),{ok:true,result},0,
    result.delivered === false || !!result.timeout || !!result.projection)),
  {name:'structural send outcome shadowed by result',script:"console.log(JSON.stringify({ok:true,deliveryState:'unknown',result:{deliveryState:'delivered'}}))"},
  ...[0,1].map(status => ({
    name:'delivery contradicts unknown dispatch on exit ' + status,
    script:"console.log(JSON.stringify({ok:" + (status === 0) + ",error:'unknown dispatch',result:{lifecycle:'delivered',messageId:'msg_1'}}));process.exitCode=" + status
  })),
  ...[
    {code:'not_found'},
    {code:'not_found',error:{code:'session_not_found'}},
    {code:'unknown_dispatch',detail:'E2BIG'},
    {code:'unknown_dispatch',reason:'request_timeout'},
    {code:'unknown_dispatch',error:'unrecognized diagnostic'},
    {code:'unknown_dispatch',message:'{"unexpected":"diagnostic"}'},
    {error:{code:'session_not_found'},messageId:'msg_1'},
    {error:'unknown dispatch',result:projected({ok:true})},
    {error:'unknown dispatch',result:{message_id:'msg_1'}},
    ...[['lifecycle','delivered'],['delivery','sent'],['deliveryState','accepted'],['status','recorded'],
      ['state','queued'],['outcome','dispatched'],['status','succeeded'],['state','completed']]
      .map(([field,value]) => ({code:'unknown_dispatch',result:projected({[field]:[[value]]})}))
  ].map(fields => sendCase('conflicting or insufficient rejection ' + JSON.stringify(fields),
    {ok:false,...fields},1,fields.code === 'not_found')),
  {name:'specific code with extra stderr',script:"console.log(JSON.stringify({ok:false,code:'unknown_dispatch'}));process.stderr.write('ENETUNREACH');process.exitCode=1"},
  {name:'exit zero code alone',script:"console.log(JSON.stringify({ok:false,code:'unknown_dispatch'}))"},
  {name:'exit zero rejection prose',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch: ctx_old'}))"},
  {name:'exit zero unknown recipient',script:"console.log(JSON.stringify({ok:false,error:'unknown recipient: dispatch:ctx_old'}))"},
  {name:'exhausted rejection scan',script:"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',data:Array(10001).fill(null)}));process.exitCode=1"},
  ...[{detail:'E2BIG'},{reason:'request_timeout'},{reason:'ipc_error'},{detail:'some_unexpected_fault'},
    {code:'unknown_dispatch',result:projected({reason:[['session_closed','other_fault']]})},
    {result:projected({detail:[['unclassified']]})},
    {message:'request_timeout'},{message:'ipc_error'},{message:'sys_E2BIG'},
    {cause:{message:'service_unavailable'}},{cause:{message:'please_retry_later'}},
    {status:'failed'},{result:{stage:['cancelled']}}
  ].map(fields => sendCase('send diagnostics ' + JSON.stringify(fields),{ok:false,error:'unknown dispatch',...fields},1)),
  ...Object.entries({
    projection:{result:{projection:{outcome:[['unknown']]}}},
    deep: {result:projected({outcome:[['unknown']]})},
    outer:{outcome:['unknown'],result:{messageId:'msg_1',outcome:'delivered'}},
    shadowed:{projection:{state:'send_unknown'},result:{projection:{state:'done'}}},
    failed:{result:{status:'failed'}},
    errored:{result:{state:[['errored']]}},
    cancelled:{result:{projection:[{stage:'cancelled'}]}},
    canceled:{result:{error:['canceled']}},
    unsettled:{result:{detail:'unsettled'}},
    timeout:{result:{reason:'timed_out'}},
    nestedCode:{result:{projection:{code:'timeout'}}},
    stop:{result:{status:'stop_unknown'}},
    release:{result:{reason:'release_unknown'}},
    outcome:{result:{code:'outcome_unknown'}},
    conflict:{result:{message:'unknown dispatch',projection:{outcome:'failed'}}},
    timeoutConflict:{result:{message:'unknown dispatch',projection:{status:'time_out'}}}
  }).map(([name,payload]) => sendCase('exit zero uncertain ' + name,{ok:true,...payload},0,
    ['deep','outer','shadowed'].includes(name))),
  {name:'exit zero uncertain node budget',script:"console.log(JSON.stringify({ok:true,result:{projection:Array(10001).fill({})}}))"},
  {name:'array outcome without explicit failure',script:"console.log(JSON.stringify({ok:true,outcome:[['unknown']]}))"},
  ...['ERR_IPC_CHANNEL_CLOSED','connect EADDRNOTAVAIL 127.0.0.1','unexpected transport failure',
    'unrecognized diagnostic','unknown dispatch: ctx_old\nadditional diagnostic'].map(stderr => ({
    name:'unexplained stderr ' + JSON.stringify(stderr),
    script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch'}));process.stderr.write(" + JSON.stringify(stderr) + ");process.exitCode=1"
  })),
  ...[{code:'novel_failure'},{code:['not_found','other']},{errno:42},{signal:'SIGINT'},
    {detail:'EADDRNOTAVAIL'},{message:'ERR_IPC_CHANNEL_CLOSED'},{reason:'channel reset'},
    {outcome:['unknown']},{outcome:[['unknown']]},{worker:[{dispatch:['live']}]}
  ].map(leaf => sendCase('structured guard ' + JSON.stringify(leaf),
    {ok:false,error:'unknown dispatch',result:projected(leaf)},1)),
  {name:'unrelated message mentioning unknown dispatch',script:"console.log(JSON.stringify({ok:false,error:'cannot determine whether unknown dispatch was the cause'}))"},
  {name:'valid stdout with network stderr on exit 1',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch'}));process.stderr.write('connect ENETUNREACH 127.0.0.1');process.exitCode=1"},
  {name:'network stderr beyond diagnostic excerpt on exit 0',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch'}));process.stderr.write('x'.repeat(4096) + ' ENETUNREACH')"},
  {name:'failed inner result with network stderr',script:"console.log(JSON.stringify({ok:true,result:{ok:false,error:'unknown dispatch'}}));process.stderr.write('connect ENETUNREACH')"},
  ...[{outcome:'unknown'},{liveness:'live'},{stage:'unsettled'},{outcome:'running'}].map(leaf =>
    sendCase('deep ' + JSON.stringify(leaf),{ok:false,error:'unknown dispatch',result:projected(leaf)},1,!!leaf.liveness)),
  {name:'stderr network errno',script:"process.stderr.write('ENETUNREACH: unknown dispatch\\n');process.exit(1)"},
  {name:'structured code errno',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch',code:'ENETUNREACH'}))"},
  {name:'structured errno field',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch',errno:'ENETUNREACH'}))"},
  {name:'nested result errno',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch',result:{errno:'ENETUNREACH'}}))"},
  {name:'nested result outcome unknown',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch',result:{outcome:'unknown'}}))"},
  {name:'outer outcome unknown',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch',outcome:'unknown'}))"},
  {name:'nested projection outcome unknown',script:"console.log(JSON.stringify({ok:false,error:'unknown dispatch',result:{projection:{outcome:'unknown'}}}))"}
]

for (const scenario of ambiguousSends) {
  const transport = 'script' in scenario ? 'real subprocess' : 'adapter'
  test(transport + ' ambiguous send freezes with zero worker-start: ' + scenario.name,t => {
    const f = setup(t,'output' in scenario ? scenario.output : undefined)
    f.dev()
    const log = join(f.root,'calls.log')
    process.env.ORCA_CLI_COMMAND = 'script' in scenario ? process.execPath : 'fixture-orca'
    if ('script' in scenario) f.write('orchestration',[
      "import {appendFileSync} from 'node:fs'",
      "appendFileSync(" + JSON.stringify(log) + ", process.argv[2] + '\\n')",
      "const op = process.argv[2]",
      "if (op === 'send') { " + scenario.script + " }",
      "else if (op === 'worker-show') console.log(JSON.stringify({ok:true,result:{state:'running'}}))",
      "else if (op === 'worker-start') console.log(JSON.stringify({ok:true,result:{dispatchId:'ctx_fresh',taskId:'task_fresh'}}))",
      "else process.exit(2)"
    ].join('\n'))
    assert.throws(()=>execute(['rework','dev','--feedback','fix it'],orca),/FROZEN/)
    const state = f.state()
    assert.equal(state.tasks.dev.status,'FROZEN')
    assert.equal(state.tasks.dev.reworkUsed,0)
    assert.equal(state.tasks.dev.reworkHistory?.length ?? 0,0)
    assert.equal(state.tasks.dev.lastReworkPacket,undefined)
    assert.ok(state.frozen[f.cwd]?.includes('dev'))
    assert.equal(state.locks[f.cwd],'dev')
    assert.equal(readFileSync(log,'utf8'),'worker-show\nsend\n')
    assert.equal(f.calls.filter(c=>c[0] === 'worker-start').length,1)
  })
}

for (const [name,script] of Object.entries({
  'typed send metadata':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',command:'orca.EXE',provider:'codex',host:'node-1.local',taskId:'task_1',id:'deadbeef',sessionId:'orca_session_id:4df42580-e398-40aa-8130-99245ad30e40',version:'1.2.3-rc.1',at:'42',argv:['orca','orchestration','send','--from=session:r1','--to','dispatch:ctx_old','--type=handoff','--item=task_1','--subject','review','--body-file','-','--environment=local','--json']}));process.exitCode=1",
  'compact command and arguments':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',command:'orca',argv:['orchestration','send','--to','dispatch:ctx_old','--json'],_meta:{runtimeId:'rt-1'}}));process.exitCode=1",
  'ISO and epoch metadata':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',argv:['--to=dispatch:ctx_old'],at:42,_meta:{timestamp:'2026-12-26T12:34:56.123+08:00'}}));process.exitCode=1",
  'nested data code':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',details:{data:{code:'session_not_found'}}}));process.exitCode=1",
  'array signal':"console.log(JSON.stringify({ok:false,details:{payload:[[null,{},[],{data:'session_not_found'}]]}}));process.exitCode=1",
  'clean CLI metadata':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',argv:['send','--environment','local'],_meta:{version:1,host:'local',timestamp:42}}));process.exitCode=1",
  'structured details':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',details:{code:'session_not_found'}}));process.exitCode=1",
  'prose details':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',details:'session not found'}));process.exitCode=1",
  'array details':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',details:[['session not found'],{code:'session_closed'}]}));process.exitCode=1",
  'runtime metadata':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',_meta:{runtimeId:'r1'}}));process.exitCode=1",
  'empty warnings':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch',warnings:[]}));process.exitCode=1",
  'standalone code':"console.log(JSON.stringify({ok:false,code:'unknown_dispatch'}));process.exitCode=1",
  'nested error code':"console.log(JSON.stringify({ok:false,error:{code:'session_not_found'}}));process.exitCode=1",
  'nested result code':"console.log(JSON.stringify({ok:false,result:{code:'dispatch-deleted'}}));process.exitCode=1",
  'outer envelope code':"console.log(JSON.stringify({ok:false,code:'SESSION UNRESUMABLE',result:{}}));process.exitCode=1",
  'allowed reason':"console.log(JSON.stringify({ok:false,error:'unknown dispatch',code:'unknown_dispatch',reason:'dispatch not found'}));process.exitCode=1",
  'allowed array details':"console.log(JSON.stringify({ok:false,error:'unknown dispatch',code:'session closed',reason:'session_not_found',detail:[['unknown_dispatch']]}));process.exitCode=1",
  'clean recipient stderr':"process.stderr.write('unknown recipient: dispatch:ctx_old');process.exitCode=1",
  'exit 1':"console.log(JSON.stringify({ok:false,error:'unknown dispatch'}));process.exitCode=1",
  'stderr only':"process.stderr.write('unknown dispatch: ctx_old\\n');process.exitCode=1",
  'matching stderr and allowed code':"console.log(JSON.stringify({ok:false,error:'worker not found',code:'worker_not_found'}));process.stderr.write('worker not found');process.exitCode=1",
  'clean deep result':"console.log(JSON.stringify(" + JSON.stringify({ok:false,error:'unknown dispatch',result:projected({code:'dispatch_closed'},20,'details')}) + "));process.exitCode=1"
})) test('real adapter deterministic unknown dispatch falls back to fresh rework: ' + name,t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({dispatchId:'ctx_old',taskId:'task_1'})
  const original = f.dev()
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),[
    "const op = process.argv[2]",
    "if (op === 'send') { " + script + " }",
    "else if (op === 'worker-show') console.log(JSON.stringify({ok:true,result:{state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released'}}))",
    "else if (op === 'worker-start') console.log(JSON.stringify({ok:true,result:{dispatchId:'ctx_fresh',taskId:'task_fresh'}}))",
    "else process.exit(2)"
  ].join('\n'))
  const result = execute(['rework','dev','--feedback','fix it'],orca)
  assert.ok('reworkMode' in result && 'freshReason' in result && 'dispatchId' in result)
  assert.equal(result.reworkMode,'fresh')
  assert.equal(result.freshReason,'session_unresumable')
  assert.equal(result.dispatchId,'ctx_fresh')
  assert.equal(f.state().tasks.dev.reworkUsed,1)
  assert.deepEqual(f.state().tasks.dev.previousDispatchIds,[original.dispatchId])
  assert.equal(f.state().tasks.dev.status,'active')
})

for (const result of [
  {messageId:'msg_1',code:'ok',lifecycle:'delivered'},
  {messageId:'msg_1',code:0,deliveryState:'delivered',waitingOnHuman:'unknown'},
  {messageId:'msg_1',code:[null,'',[],[' OK ','Success','succeeded','delivered','sent','accepted','recorded','queued','completed','0',0]]},
  {messageId:'msg_1',errorCode:'ok',statusCode:null,deliveryCode:[],sendCode:'',resultCode:'0'},
  {messageId:'msg_1',lifecycle:'delivered',waitingOnHuman:'unknown'},
  {messageId:'msg_1',deliveryState:'delivered',lifecycle:'completed',waitingOnHuman:'unknown'},
  {messageId:'msg_1',delivery:{error:null},errors:[],lifecycle:'delivered'},
  {messageId:'msg_1',error:{},errors:'  ',delivery:{error:false},code:'ok'},
  {messageId:'msg_1',error:[],errors:{},delivery:{error:'  '},code:'sent'}
]) test('real adapter records delivered send once and ignores unrelated unknown metadata ' + JSON.stringify(result),t => {
  const f = setup(t)
  const original = f.dev()
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.write('orchestration',[
    "if (process.argv[2] === 'worker-show') {console.log(JSON.stringify({ok:true,result:{state:'running'}}));process.exit(0)}",
    "if (process.argv[2] !== 'send') process.exit(2)",
    "console.log(JSON.stringify(" + JSON.stringify({ok:true,result}) + "))"
  ].join('\n'))
  const response = execute(['rework','dev','--feedback','fix it'],orca)
  assert.ok('reworkMode' in response)
  assert.equal(response.reworkMode,'reuse')
  const task = f.state().tasks.dev
  assert.equal(task.status,'active')
  assert.equal(task.dispatchId,original.dispatchId)
  assert.equal(task.reworkUsed,1)
  assert.deepEqual(task.reworkHistory?.map(entry=>entry.mode),['reuse'])
})

for (const kind of ['failed','contradictory','deferred']) test('ambiguous send protects both possible workers: ' + kind,t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({dispatchId:'ctx_old',taskId:'task_old'})
  f.dev()
  const conflict = {dispatchId:'ctx_other',taskId:'task_other',code:'outcome_unknown'}
  if (kind === 'deferred') {
    process.env.ORCA_WF_LOCK_RETRIES = '0'
    f.mock.send = () => {
      writeFileSync(f.file + '.lock','busy')
      throw Object.assign(new Error('ambiguous send'),conflict)
    }
    assert.throws(()=>f.retry(),/Recovery receipt saved/)
    rmSync(f.file + '.lock')
    f.run('status')
  } else {
    process.env.ORCA_CLI_COMMAND = process.execPath
    const failed = kind === 'failed'
    const payload = failed ? {ok:false,...conflict} : {ok:true,result:conflict}
    f.write('orchestration',[
      "if (process.argv[2] === 'worker-show') {console.log(JSON.stringify({ok:true,result:{state:'running'}}));process.exit(0)}",
      "if (process.argv[2] !== 'send') process.exit(2)",
      "console.log(JSON.stringify(" + JSON.stringify(payload) + "))",
      "process.exitCode = " + (failed ? 1 : 0)
    ].join('\n'))
    assert.throws(()=>execute(['rework','dev','--feedback','fix it'],orca),/FROZEN/)
  }
  const state = f.state()
  assert.equal(state.tasks.dev.status,'FROZEN')
  assert.equal(state.tasks.dev.dispatchId,'ctx_old')
  assert.equal(state.tasks.dev.orcaTaskId,'task_old')
  assert.equal(state.tasks.dev.previousDispatchIds,undefined)
  assert.equal(state.tasks.dev.reworkUsed,0)
  assert.equal(state.locks[f.cwd],'dev')
  f.mock['worker-show'] = () => ({dispatchId:'ctx_old',taskId:'task_old',worktreePath:f.cwd,state:'running',liveness:'live',followedBy:null})
  f.calls.length = 0
  assert.throws(()=>f.run('unfreeze','dev','--reason','Verified original dispatch'),/Unverified freeze/)
  assert.throws(()=>f.run('stop','dev'),/frozen/)
  assert.deepEqual(f.state(),state)
  assert.ok(f.calls.every(a=>a[0]==='worker-show'))
})

test('rework checks nested send outcomes from injected adapters before recording reuse',t => {
  const f = setup(t)
  f.dev()
  f.mock.send = () => ({ok:true,result:projected({outcome:[['unknown']]})})
  assert.throws(()=>f.retry(),/FROZEN/)
  assert.equal(f.state().tasks.dev.reworkUsed,0)
  assert.deepEqual(f.calls.map(args=>args[0]),['worker-start','worker-show','send'])
})

test('resolved send validation cannot establish a failed dispatch',t => {
  const f = setup(t)
  f.dev()
  f.mock.send = () => ({error:'unknown dispatch'})
  assert.throws(()=>f.retry(),/FROZEN/)
  assert.equal(f.state().tasks.dev.reworkUsed,0)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.deepEqual(f.calls.map(args=>args[0]),['worker-start','worker-show','send'])
})

test('real adapter preserves nested send error code without coercing the object',t => {
  const f = setup(t)
  const payload = {ok:false,error:{code:'session_not_found'}}
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.write('orchestration',"console.log(JSON.stringify(" + JSON.stringify(payload) + "));process.exitCode=1")
  assert.throws(()=>orca(['send'],f.cwd),(error:any) => {
    assert.deepEqual(error.payload,payload)
    assert.deepEqual(error.data,payload)
    assert.equal(error.code,payload.error.code)
    assert.deepEqual(JSON.parse(error.message),payload)
    return true
  })
})

test('real adapter keeps full stdout and stderr with bounded diagnostic context',t => {
  const f = setup(t)
  const payload = {ok:false,error:'unknown dispatch'}
  const stderr = 'connect ENETUNREACH 127.0.0.1 ' + 'x'.repeat(4096)
  process.env.ORCA_CLI_COMMAND = process.execPath
  for (const status of [0,1]) {
    f.write('orchestration',[
      "console.log(JSON.stringify(" + JSON.stringify(payload) + "))",
      "process.stderr.write(" + JSON.stringify(stderr) + ")",
      "process.exitCode=" + status
    ].join('\n'))
    assert.throws(()=>orca(['send'],f.cwd),(error:any) => {
      assert.deepEqual(error.payload,payload)
      assert.deepEqual(JSON.parse(error.stdout),payload)
      assert.equal(JSON.parse(error.message).error,payload.error)
      assert.equal(error.stderr,stderr)
      assert.match(error.message,/connect ENETUNREACH/)
      assert.ok(error.message.length < 2048)
      return true
    })
  }
})

test('real adapter keeps both streams and cause when a send times out',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  process.env.ORCA_CLI_TIMEOUT_MS = '1000'
  f.write('orchestration',[
    "console.log(JSON.stringify({ok:false,error:'unknown dispatch'}))",
    "process.stderr.write('connect ENETUNREACH')",
    "setInterval(()=>{},1000)"
  ].join('\n'))
  assert.throws(()=>orca(['send'],f.cwd),(error:any) => {
    assert.equal(error.cause.code,'ETIMEDOUT')
    assert.equal(error.outcome,'outcome_unknown')
    assert.equal(JSON.parse(error.stdout).error,'unknown dispatch')
    assert.equal(error.stderr,'connect ENETUNREACH')
    assert.match(error.message,/connect ENETUNREACH/)
    return true
  })
})

test('real adapter send errors preserve parsed payload, result, envelope and errno metadata',t => {
  const f = setup(t)
  const payload = {ok:false,error:'unknown dispatch',result:{outcome:'unknown'},errno:'ENETUNREACH',signal:'SIGTERM'}
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),"console.log(JSON.stringify(" + JSON.stringify(payload) + "))")
  assert.throws(()=>orca(['send','--to','dispatch:ctx_old','--body','fix'],f.cwd),(error:any) => {
    assert.deepEqual(error.payload,payload)
    assert.deepEqual(error.data,payload)
    assert.deepEqual(error.result,payload.result)
    assert.equal(error.outcome,'unknown')
    assert.equal(error.errno,'ENETUNREACH')
    assert.equal(error.signal,'SIGTERM')
    const outer = getOuterEnvelope(error)
    assert.equal(outer?.errno,'ENETUNREACH')
    assert.equal(outer?.result?.outcome,'unknown')
    return true
  })
})

const arrayConflicts = Object.fromEntries(Object.entries({
  running:{outcome:['running']},nested_running:{outcome:[['running']]},live:{liveness:['live']},
  mixed:{liveness:['exited','live']},unsettled:{stage:['unsettled']},object:{worker:[{reason:[['unknown']]}]}
}).map(([name,leaf])=>['array_' + name,{ok:true,result:{
  stage:'settled',state:'succeeded',terminalState:'released',liveness:'exited',...projected(leaf)
}}]))

const activeExitEnvelopes = {
  ...arrayConflicts,
  deep_running:{ok:true,result:{stage:'settled',terminalState:'released',liveness:'exited',...projected({outcome:'running'})}},
  outcome_running:{ok:true,outcome:'running',result:{liveness:'exited',terminalState:'released'}},
  state_running:{ok:true,state:'running',result:{liveness:'exited',terminalState:'released'}},
  status_in_progress:{ok:true,status:'in_progress',result:{liveness:'exited',terminalState:'released'}},
  activity_working:{ok:true,activity:'working',result:{liveness:'exited',terminalState:'released'}},
  liveness_live:{ok:true,liveness:'live',result:{liveness:'exited',terminalState:'released'}}
}

test('exitConfirmed rejects outer active lifecycle envelopes and accepts benign exited metadata',t => {
  const f = setup(t)
  for (const envelope of Object.values(activeExitEnvelopes)) {
    assert.equal(exitConfirmed({state:'succeeded',stage:'settled'},envelope),false,JSON.stringify(envelope))
    assert.equal(exitConfirmed({},envelope),false,JSON.stringify(envelope))
  }
  const genuine = {ok:true,result:{state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released',
    attention:['approval'],waitingOnHuman:'unknown',resource:{releaseState:'not_requested'}}}
  const cases = {...activeExitEnvelopes,genuine}
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),[
    "const cases = " + JSON.stringify(cases),
    "if (process.argv[2] !== 'worker-show') process.exit(2)",
    "const d = process.argv[process.argv.indexOf('--dispatch')+1]",
    "console.log(JSON.stringify(cases[d]))"
  ].join('\n'))
  for (const key of Object.keys(activeExitEnvelopes)) {
    const show = orca(['worker-show','--dispatch',key],f.cwd)
    assert.equal(exitConfirmed({state:'succeeded',stage:'settled'},show),false,key)
  }
  const show = orca(['worker-show','--dispatch','genuine'],f.cwd)
  assert.equal(exitConfirmed({},show),true)
})

for (const [name,envelope] of Object.entries(activeExitEnvelopes)) {
  test('stop freezes and retains lease for outer active lifecycle: ' + name,t => {
    const f = setup(t)
    const log = join(f.root,'calls.log')
    process.env.ORCA_CLI_COMMAND = process.execPath
    writeFileSync(join(f.cwd,'orchestration'),[
      "import {appendFileSync} from 'node:fs'",
      "appendFileSync(" + JSON.stringify(log) + ", process.argv[2] + '\\n')",
      "const op = process.argv[2]",
      "if (op === 'worker-stop') console.log(JSON.stringify({ok:true,result:{state:'succeeded',stage:'settled'}}))",
      "else if (op === 'worker-show') console.log(JSON.stringify(" + JSON.stringify(envelope) + "))",
      "else process.exit(2)"
    ].join('\n'))
    f.dev()
    assert.throws(()=>execute(['stop','dev'],orca),/FROZEN/)
    const state = f.state()
    assert.equal(state.tasks.dev.status,'FROZEN')
    assert.equal(state.locks[f.cwd],'dev')
    assert.ok(state.frozen[f.cwd]?.includes('dev'))
    assert.equal(readFileSync(log,'utf8'),'worker-stop\nworker-show\n')
  })
}

test('reviewSettled rejects outer active lifecycle envelopes on real adapter',t => {
  const f = setup(t)
  const cases = {
    outcome_running:{ok:true,outcome:'running',result:{state:'succeeded',stage:'settled',terminalState:'reclaimable'}},
    state_running:{ok:true,state:'running',result:{state:'succeeded',stage:'settled',terminalState:'reclaimable'}},
    status_in_progress:{ok:true,status:'in_progress',result:{state:'succeeded',stage:'settled',terminalState:'reclaimable'}},
    activity_working:{ok:true,activity:'working',result:{state:'succeeded',stage:'settled',terminalState:'reclaimable'}}
  }
  process.env.ORCA_CLI_COMMAND = process.execPath
  writeFileSync(join(f.cwd,'orchestration'),[
    "const cases = " + JSON.stringify(cases),
    "if (process.argv[2] !== 'worker-show') process.exit(2)",
    "const d = process.argv[process.argv.indexOf('--dispatch')+1]",
    "console.log(JSON.stringify(cases[d]))"
  ].join('\n'))
  for (const key of Object.keys(cases)) {
    const show = orca(['worker-show','--dispatch',key],f.cwd)
    assert.equal(reviewSettled(show),false,key)
  }
})

const exitedReview = {...idle,liveness:'exited'}
for (const [name,envelope] of Object.entries({
  ...arrayConflicts,
  outer_live:{ok:true,liveness:'live',result:exitedReview},
  inner_live:{ok:true,liveness:'exited',result:idle},
  outer_released:{ok:true,terminalState:'released',result:exitedReview},
  inner_released:{ok:true,terminalState:'reclaimable',result:{...exitedReview,terminalState:'released'}},
  deep_running:{ok:true,result:{...exitedReview,...projected({outcome:'running'})}}
})) test('real adapter blocks finish before worker-read: ' + name,t => {
  const f = setup(t)
  f.dev()
  f.review()
  const log = join(f.root,'calls.log')
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.write('orchestration',[
    "import {appendFileSync} from 'node:fs'",
    "appendFileSync(" + JSON.stringify(log) + ", process.argv[2] + '\\n')",
    "if (process.argv[2] !== 'worker-show') process.exit(2)",
    "console.log(JSON.stringify(" + JSON.stringify(envelope) + "))"
  ].join('\n'))
  const show = orca(['worker-show'],f.cwd)
  assert.equal(reviewSettled(show),false)
  assert.equal(exitConfirmed({},show),false)
  assert.throws(()=>execute(['finish','dev'],orca),/not settled yet/)
  assert.equal(readFileSync(log,'utf8'),'worker-show\nworker-show\n')
})

test('real adapter accepts deep consistent exits and settled live grace windows',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  for (const report of [idle,{...idle,activity:'done'},{...exitedReview,terminalState:'released'},
      {stage:['settled'],terminalState:[['released']],liveness:[['exited']],attention:['approval'],waitingOnHuman:'unknown'}]) {
    const payload = {ok:true,liveness:report.liveness,result:{...report,...projected(report)}}
    f.write('orchestration',"console.log(JSON.stringify(" + JSON.stringify(payload) + "))")
    const show = orca(['worker-show'],f.cwd)
    assert.equal(reviewSettled(show),true)
    assert.equal(exitConfirmed({},show),report.liveness !== 'live')
  }
})

test('lifecycle scans handle cycles, deep contradictions and node exhaustion',() => {
  const released = {...exitedReview,terminalState:'released'}
  const running = [['running']]
  assert.equal(exitConfirmed({}, {...released,outcome:running,attention:running}),false)
  assert.equal(reviewSettled({...released,outcome:running,attention:running}),false)
  const cycle:any[] = []
  cycle.push(cycle,projected({liveness:{verdict:'exited'}},8000))
  assert.equal(exitConfirmed({}, {...released,cycle}),true)
  assert.equal(reviewSettled({...idle,cycle}),false)
  for (const leaf of [{liveness:'live'},{stage:'unsettled'},{outcome:'unknown'},
      ...['active','reclaimable','release_pending','retained'].map(terminalState=>({terminalState}))]) {
    const report = {...released,...projected(leaf,50)}
    assert.equal(exitConfirmed({},report),false)
    assert.equal(reviewSettled(report),false)
  }
  const oversized = {...released,...projected({},10001)}
  assert.equal(exitConfirmed({},oversized),false)
  assert.equal(reviewSettled(oversized),false)
})

test('send scan freezes on node exhaustion even with a cyclic cause',t => {
  const f = setup(t)
  f.dev()
  f.calls.length = 0
  const cause:unknown[] = []
  cause.push(cause,projected({},10001))
  f.mock.send = () => { throw new Error('unknown dispatch',{cause}) }
  assert.throws(()=>f.retry(),/FROZEN/)
  assert.deepEqual(f.calls.map(c=>c[0]),['worker-show','send'])
  assert.equal(f.state().locks[f.cwd],'dev')
})

const runner = join(import.meta.dirname,'../src/verify-runner.mjs')
const preload = new URL('./verify-runner-fixture.mjs',import.meta.url).href

if (process.platform === 'win32') {
  const shellEnv = (comspec?:string) => {
    const env:NodeJS.ProcessEnv = {...process.env,ORCA_WF_VERIFY_TIMEOUT_MS:'5000'}
    // Windows collapses case variants, but the spread above creates a plain object.
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'comspec') delete env[key]
    if (comspec) env.ComSpec = comspec
    return env
  }
  const systemCmd = join(process.env.SystemRoot!,'System32','cmd.exe')
  for (const shell of ['cmd','cmd.exe','CmD','CMD.ExE',undefined,systemCmd,systemCmd.slice(0,-4)]) {
    test('verify runner uses the Windows system shell for ' + (shell ?? 'default'),t => {
      const f = setup(t)
      const env = shellEnv(shell)
      // A local file must never win shell resolution.
      f.write('cmd.exe','invalid local executable')
      const input = f.verify("process.stdout.write('输出 Ω',()=>process.stderr.write('诊断 π'));process.exitCode=7")
      const run = spawnSync(process.execPath,[runner],{cwd:f.cwd,input,encoding:'utf8',timeout:25000,env})
      assert.equal(run.status,0,run.stderr)
      assert.deepEqual(JSON.parse(run.stdout),{exitCode:7,timedOut:false,signal:null,output:'输出 Ω诊断 π'})
    })
  }

  test('verify runner persists exit 7 through the Git gate with forward-slash ComSpec',t => {
    const f = setup(t)
    execFileSync('git',['init','--quiet',f.cwd])
    process.env = shellEnv(systemCmd.replaceAll('\\','/'))
    f.dev('--verify-cmd','exit 7')
    f.write()
    const entries = fs.readdirSync(f.cwd)
    const step = f.step()
    // Empty directories are invisible to Git and its baseline digest.
    assert.deepEqual(fs.readdirSync(f.cwd),entries)
    assert.equal(step.gateReason,'verify_failed')
    const saved = f.state().tasks.dev.verifyResult
    assert.equal(saved?.ok,false)
    assert.equal(saved?.exitCode,7)
    assert.ok(!step.reviewTask)
  })

  test('verify runner executes quoted arguments with a mixed-case extensionless cmd path through the Git gate',t => {
    const f = setup(t)
    execFileSync('git',['init','--quiet',f.cwd])
    const bin = join(f.root,'命令 Ω')
    mkdirSync(bin)
    fs.copyFileSync(systemCmd,join(bin,'cmd.exe'))
    process.env = shellEnv(bin + '/CmD')
    const command = f.verify("fs.writeFileSync('../ran',JSON.stringify(process.argv.slice(2)));console.log('验证 π')")
    f.dev('--verify-cmd',command + ' "two words & Ω" "测试"')
    f.write()
    const entries = fs.readdirSync(f.cwd)
    const step = f.step()
    const saved = f.state().tasks.dev.verifyResult
    assert.equal(saved?.ok,true,saved?.summary)
    assert.equal(saved?.exitCode,0)
    assert.equal(saved?.summary,'验证 π')
    assert.deepEqual(JSON.parse(readFileSync(join(f.root,'ran'),'utf8')),['two words & Ω','测试'])
    assert.deepEqual(fs.readdirSync(f.cwd),entries)
    assert.ok(step.reviewTask)
  })

  test('verify runner rejects malformed and unsupported ComSpec paths before launch',t => {
    const f = setup(t)
    const input = f.verify("fs.writeFileSync('../ran','unexpected launch')")
    for (const shell of ['.\\cmd.exe','C:cmd.exe',systemCmd + '.',systemCmd + ' /d','"' + systemCmd + '"',
      systemCmd.replace(/\.exe$/,'.bat')]) {
      const run = spawnSync(process.execPath,[runner],{cwd:f.cwd,input,encoding:'utf8',timeout:25000,env:shellEnv(shell)})
      assert.equal(run.status,1,shell + ': ' + run.stderr)
      const result = runnerResult(run)
      assert.equal(result.ok,false)
      assert.match(result.summary,/ComSpec/)
      assert.equal(existsSync(join(f.root,'ran')),false)
    }
    assert.deepEqual(fs.readdirSync(f.cwd),['verify.cjs'])
  })

  test('verify runner preserves an absolute alternative shell and reports a missing executable',t => {
    const f = setup(t)
    // Node accepts -c for a syntax check. Running this file instead would fail.
    f.write('verify Ω.cjs','process.exit(99)')
    const options = {cwd:f.cwd,input:'verify Ω.cjs',encoding:'utf8',timeout:25000} as const
    const checked = spawnSync(process.execPath,[runner],{...options,env:shellEnv(process.execPath.replaceAll('\\','/'))})
    assert.equal(checked.status,0,checked.stderr)
    assert.equal(runnerResult(checked).ok,true,checked.stdout)
    const missing = spawnSync(process.execPath,[runner],{...options,env:shellEnv(join(f.cwd,'cmd.exe'))})
    assert.equal(missing.status,1,missing.stderr)
    assert.match(runnerResult(missing).summary,/cleanup unconfirmed.*launch in job failed, Win32 error 2/)
  })

  test('verify runner fails closed if the contained command cannot resume',t => {
    const f = setup(t)
    const input = f.verify("fs.writeFileSync('../ran','unexpected launch')")
    const run = spawnSync(process.execPath,['--import',preload,runner,'suspended'],{
      cwd:f.cwd,input,encoding:'utf8',timeout:25000,env:shellEnv()
    })
    assert.equal(run.status,1,run.stderr)
    const result = runnerResult(run)
    assert.equal(result.ok,false)
    assert.match(result.summary,/cleanup unconfirmed.*resume command failed/)
    assert.equal(existsSync(join(f.root,'ran')),false)
  })

  for (const mode of ['bootstrap','localized']) {
    test('verify runner preserves UTF-8 Windows diagnostics during ' + mode,t => {
      const f = setup(t)
      const run = spawnSync(process.execPath,['--import',preload,runner,mode],{
        cwd:f.cwd,input:'echo unused',encoding:'utf8',timeout:25000,
        env:shellEnv(join(f.cwd,'cmd.exe'))
      })
      assert.equal(run.status,1,run.stderr)
      const result = runnerResult(run)
      assert.equal(result.ok,false)
      assert.match(result.summary,/cleanup unconfirmed/)
      assert.match(result.summary,mode === 'bootstrap' ? /编译失败 Ω/ : /启动失败 π failed, Win32 error 2/)
      assert.doesNotMatch(run.stderr,/[a-z]:[\\/]/i)
    })
  }
}

test('verify runner bounds both streams and rejects malformed/crashed output',t => {
  const f = setup(t)
  for (const stream of ['stdout','stderr']) {
    const input = f.verify("process." + stream + ".write('START'+'x'.repeat(100000)+'END');process.exitCode=7")
    const r = spawnSync(process.execPath,[runner],{cwd:f.cwd,input,encoding:'utf8',timeout:25000,
      env:{...process.env,ORCA_WF_VERIFY_TIMEOUT_MS:'5000'}})
    assert.equal(r.status,0,r.stderr)
    const result = JSON.parse(r.stdout)
    assert.match(result.output,/^START[\s\S]*truncated \d+ chars[\s\S]*END\s*$/)
    assert.ok(result.output.length < 4200)
    assert.equal(result.timedOut,false)
    assert.equal(result.exitCode,7)
  }
  for (const status of [0,null,1]) {
    const malformed = runnerResult({stdout:'invalid',status,signal:null,stderr:'crash'})
    assert.equal(malformed.ok,false)
    assert.match(malformed.summary,/runner failed.*status.*crash[\s\S]*invalid/)
  }
  const error = Object.assign(Error('spawnSync ETIMEDOUT'),{code:'ETIMEDOUT'})
  const expired = runnerResult({stdout:'',status:null,signal:'SIGTERM',stderr:'',error})
  assert.equal(expired.ok,false)
  assert.match(expired.summary,/Outer deadline exceeded.*cleanup unconfirmed/)
})

test('verify runner waits for a live tree before exercising the deadline and observes both exits',t => {
  const f = setup(t)
  const env = {...process.env,ORCA_WF_VERIFY_TIMEOUT_MS:'30'}
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') Reflect.deleteProperty(env,key)
  for (const mode of process.platform === 'win32' ? ['tree','detached'] : ['tree']) {
    f.verify(`
      const { spawn } = require('node:child_process')
      const detached = ${mode === 'detached'}
      const connect = () => {
        const socket = require('node:net').connect(+fs.readFileSync('../port'),'127.0.0.1')
        socket.on('close',()=>process.exit())
        setTimeout(()=>process.exit(99),30000).unref()
      }
      if (process.argv[2] === 'leaf') {
        if (detached) process.stdin.once('end',connect).resume()
        else connect()
      } else {
        console.log('started')
        if (!detached) connect()
        for (let i=0;i<(detached?2:1);i++) {
          spawn(process.execPath,[__filename,'leaf'],{
            detached,windowsHide:true,stdio:detached?['pipe','ignore','ignore']:'ignore'
          }).unref()
        }
        if (detached) process.exit(0)
      }
    `)
    // This runner-only test clears PATH. Use the current executable directly,
    // without passing an absolute path through a workflow command or record.
    const input = '"' + process.execPath + '" verify.cjs'
    const run = spawnSync(process.execPath,['--import',preload,runner,mode],{
      cwd:f.cwd,input,encoding:'utf8',timeout:30000,env:{...env,PATH:''}
    })
    assert.equal(run.status,0,run.stderr)
    assert.deepEqual(run.stderr.trim().split(/\r?\n/),['both ready','deadline','both disconnected'])
    const result = JSON.parse(run.stdout)
    assert.equal(result.timedOut,true)
    assert.equal(result.exitCode,null)
    assert.match(result.output,/started/)
  }
})

test('verify runner separates the Windows command deadline from delayed status, output and host close',t => {
  const f = setup(t)
  for (const [mode,record,exitCode] of [
    ['boundary','0 52',0], ['boundary','7 59',7],
    ['boundary','0 60',null], ['boundary','0 61',null],
    ['inflight','0 53',0], ['inflight','0 61',null]
  ] as const) {
    const run = spawnSync(process.execPath,['--import',preload,runner,mode,record],{
      cwd:f.cwd,input:'echo unused',encoding:'utf8',timeout:5000,env:{...process.env,ORCA_WF_VERIFY_TIMEOUT_MS:'60'}
    })
    assert.equal(run.status,0,run.stderr)
    assert.equal(run.stderr.includes('cancelled'),mode === 'inflight')
    assert.deepEqual(JSON.parse(run.stdout),{exitCode,timedOut:exitCode === null,signal:null,output:'final output'})
    assert.equal(runnerResult(run).ok,exitCode === 0)
  }
})

test('verify runner refuses unavailable, crashed or unconfirmed Windows job cleanup',t => {
  const f = setup(t)
  for (const [mode,reason] of Object.entries({
    throw:/host unavailable/, missing:/ENOENT/, denied:/set job list failed/, setup:/job setup timed out/,
    crash:/host exit 1/, signal:/signal SIGTERM/, invalid:/host exit 0/, unexpected:/host exit 0/,
    trailing:/host exit 0/, noClock:/host exit 0/, overflow:/host exit 0/, drain:/job host close timed out/,
    terminate:/terminate job failed/, query:/query job failed/, pipe:/broken pipe/, stuck:/job cleanup timed out/
  })) {
    const run = spawnSync(process.execPath,['--import',preload,runner,mode],{
      cwd:f.cwd,input:'echo unused',encoding:'utf8',timeout:5000,env:{...process.env,ORCA_WF_VERIFY_TIMEOUT_MS:'10'}
    })
    assert.equal(run.status,1,mode + ': ' + run.stderr)
    const result = runnerResult(run)
    assert.equal(result.ok,false)
    assert.equal(result.exitCode,null)
    assert.match(result.summary,reason)
    if (['stuck','setup','pipe','drain'].includes(mode)) assert.match(run.stderr,/closed host handle/)
  }
})

test('native gate sync accepts either ID and reserves approval without holding the state lock', t => {
  const f = setup(t)
  f.dev('--max-rework','0')
  const approve = (id:string) => f.run('authorize-rework','dev','--gate',id,'--reason','  new evidence  ')
  f.mock['gate-create'] = () => {
    assert.throws(() => approve(f.state().tasks.dev.pendingGateId!),/busy/)
    return {ok:true,result:{gate:{id:'gate_remote'}}}
  }
  for (const native of [false,true]) {
    assert.throws(() => f.retry(),(e:any) => e.orcaGateId === 'gate_remote' && e.gateId.startsWith('gate_'))
    const pending = f.step()
    assert.equal(pending.orcaGateId,'gate_remote')
    assert.notEqual(pending.gateId,pending.orcaGateId)
    const id = native ? pending.orcaGateId : pending.gateId
    f.mock['gate-resolve'] = () => {
      assert.equal(f.state().tasks.dev.operation,'authorize-rework')
      assert.throws(() => approve(id),/busy/)
      return {ok:true,result:{gate:{id:'gate_remote',status:'resolved'}}}
    }
    const result = approve(id)
    assert.deepEqual(f.calls.at(-1),['gate-resolve','--id','gate_remote','--resolution','new evidence'])
    assert.equal(result.orcaGateResolved,true)
    assert.equal(result.orcaGateId,'gate_remote')
    assert.equal(result.gateId,id)
    assert.equal(result.rev,native ? 3 : 2)
    const {tasks:{dev},audit} = f.state()
    assert.equal(dev.operation,undefined)
    assert.equal(dev.operationId,undefined)
    assert.equal(dev.pendingGateId,undefined)
    assert.equal(dev.gateId,undefined)
    assert.equal(dev.lastAuthorizedGate?.reason,'new evidence')
    assert.equal(audit.at(-1)?.action,'authorize_rework')
    assert.equal(audit.at(-1)?.orcaGateResolved,true)
    assert.equal(audit.at(-1)?.gateId,id)
  }
})

for (const operation of ['gate-create','gate-resolve']) for (const delayed of [false,true]) {
  test(operation + ' keeps concurrent sub-research registration during ' + (delayed ? 'recovery' : 'finalization'),async t => {
    const f = setup(t)
    f.dev('--max-rework','0')
    const sibling = f.run('dispatch','sub-research','--parent-task','dev','--goal','first')
    if (operation === 'gate-resolve') {
      f.edit(s => Object.assign(s.tasks.dev,{gateId:'remote',pendingGateId:'local'}))
    }
    // Start a real CLI dispatch before the gate is reserved. Pause only the
    // mocked worker-start until the gate adapter is outside the state lock.
    const phase = new Int32Array(new SharedArrayBuffer(4))
    const worker = new Worker(`
      const {parentPort,workerData:{commands,phase}} = require('node:worker_threads')
      const {execute} = require(commands)
      execute(['dispatch','sub-research','--parent-task','dev','--goal','second'],args => {
        if (args[0] !== 'worker-start') throw new Error('Unexpected call')
        parentPort.postMessage('reserved')
        if (Atomics.wait(phase,0,0,10000) === 'timed-out') throw new Error('Gate did not start')
        return {dispatchId:'concurrent',taskId:'task_concurrent'}
      })
      Atomics.store(phase,0,2)
      Atomics.notify(phase,0)
    `,{eval:true,env:{...process.env},workerData:{commands:join(import.meta.dirname,'../src/commands.ts'),phase}})
    try {
      assert.deepEqual(await once(worker,'message'),['reserved'])
      process.env.ORCA_WF_LOCK_RETRIES = '0'
      let during:Task | undefined
      f.mock[operation] = () => {
        Atomics.store(phase,0,1)
        Atomics.notify(phase,0)
        Atomics.wait(phase,0,1,10000)
        during = f.state().tasks.dev
        if (delayed) writeFileSync(f.file + '.lock','other')
        return operation === 'gate-create' ? {gateId:'remote'} : {ok:true,result:{gateId:'remote',outcome:'resolved'}}
      }
      const run = () => operation === 'gate-create' ? f.retry() :
        f.run('authorize-rework','dev','--gate','local','--reason','approved')
      if (delayed) {
        assert.throws(run,/Recovery receipt/)
        rmSync(f.file + '.lock')
        f.run('status')
      } else if (operation === 'gate-create') {
        assert.throws(run,/Human gate remote/)
      } else assert.equal(run().orcaGateResolved,true)
      assert.equal(Atomics.load(phase,0),2)
      assert.equal(during?.operation,operation === 'gate-create' ? 'gate-create' : 'authorize-rework')
      const {tasks,audit,frozen} = f.state()
      const {dev} = tasks
      assert.deepEqual(dev.children,during!.children)
      assert.equal(dev.children.length,2)
      assert.equal(dev.children[0],sibling.id)
      assert.equal(tasks[dev.children[1]].dispatchId,'concurrent')
      assert.deepEqual(frozen,{})
      assert.equal(dev.operation,undefined)
      assert.equal(dev.operationId,undefined)
      assert.equal(f.calls.filter(args => args[0] === operation).length,1)
      if (operation === 'gate-create') {
        assert.equal(dev.gateId,'remote')
        assert.equal(dev.pendingGateId,during!.pendingGateId)
        assert.equal(dev.rev,1)
      } else {
        assert.equal(dev.rev,2)
        assert.equal(dev.pendingGateId,undefined)
        assert.equal(dev.gateId,undefined)
        assert.equal(audit.findLast(a => a.action === 'authorize_rework')?.orcaGateResolved,true)
      }
    } finally { await worker.terminate() }
  })
}

for (const operation of ['gate-create','gate-resolve']) {
  test(operation + ' rejects lifecycle changes, replaced children and reservation takeovers',t => {
    const f = setup(t)
    f.dev('--max-rework','0')
    const original = {...f.state().tasks.dev,children:['existing'],
      ...(operation === 'gate-resolve' && {gateId:'remote',pendingGateId:'local'})}
    for (const change of [
      {status:'stopped'},{status:'accepted'},{status:'FROZEN'},{rev:2},{reworkUsed:1},{maxRework:4},
      {pendingGateId:'new-local'},{gateId:'new-remote'},{dispatchId:'new-worker'},{orcaTaskId:'task_other'},
      {worktree:'new-child'},{cwd:f.root},{workspace:f.root},{children:[]},{children:['changed','extra']},
      {operationId:'replacement'},{operation:'stop'},{operation:undefined,operationId:undefined}
    ]) {
      f.edit(s => {s.tasks.dev = original})
      f.mock[operation] = () => {
        f.edit(s => Object.assign(s.tasks.dev,change))
        return operation === 'gate-create' ? {gateId:'remote'} : {ok:true}
      }
      const run = () => operation === 'gate-create' ? f.retry() :
        f.run('authorize-rework','dev','--gate','local','--reason','approved')
      assert.throws(run,/Task changed during operation|Gate reservation replaced/,JSON.stringify(change))
      const {tasks:{dev},audit} = f.state()
      for (const [key,value] of Object.entries(change)) assert.deepEqual(dev[key as keyof Task],value)
      if (!('operation' in change || 'operationId' in change)) assert.equal(dev.operation,undefined)
      assert.equal(dev.lastAuthorizedGate,undefined)
      assert.equal(dev.gateId,change.gateId ?? original.gateId)
      assert.equal(dev.rev,change.rev ?? 1)
      assert.ok(!audit.some(a => a.action === 'authorize_rework'))
    }
  })
}

for (const operation of ['gate-create','gate-resolve']) for (const failure of ['busy lock','write failure']) {
  test(operation + ' replays the outcome once after finalization ' + failure,t => {
    const f = setup(t)
    f.dev('--max-rework','1')
    f.retry()
    process.env.ORCA_WF_LOCK_RETRIES = '0'
    const lock = f.file + '.lock'
    const approve = () => f.run('authorize-rework','dev','--gate',f.state().tasks.dev.pendingGateId!,'--reason','retry')
    const result = {ok:true,result:{id:'remote',status:'resolved'}}
    f.mock['gate-create'] = () => ({gateId:'remote'})
    f.mock['gate-resolve'] = () => result
    if (operation === 'gate-resolve') assert.throws(() => f.retry(),/Human gate/)
    let blockWrite = false
    if (failure === 'write failure') {
      const rename = fs.renameSync
      const mock = t.mock.method(fs,'renameSync',(from:fs.PathLike,to:fs.PathLike) => {
        if (blockWrite && to === f.file) throw new Error('Failed state rename')
        return rename(from,to)
      })
      syncBuiltinESMExports()
      t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
    }
    f.mock[operation] = () => {
      if (failure === 'busy lock') writeFileSync(lock,'other')
      else blockWrite = true
      return operation === 'gate-create' ? {gateId:'remote'} : result
    }
    assert.throws(operation === 'gate-create' ? () => f.retry() : approve,
      /(?:Busy lock|Failed state rename).*Recovery receipt saved/)
    const reserved = f.state().tasks.dev
    const path = f.file + '.' + reserved.operationId + '.recovery.json'
    assert.ok(existsSync(path))
    assert.equal(reserved.operation,operation === 'gate-create' ? 'gate-create' : 'authorize-rework')
    if (failure === 'busy lock') {
      assert.equal(readFileSync(lock,'utf8'),'other')
      rmSync(lock)
    }
    blockWrite = false
    f.run('status')
    const recovered = f.state().tasks.dev
    assert.equal(recovered.status,'active')
    assert.equal(recovered.operation,undefined)
    assert.equal(recovered.operationId,undefined)
    assert.equal(existsSync(path),false)
    if (operation === 'gate-create') {
      assert.equal(recovered.gateId,'remote')
      assert.equal(recovered.pendingGateId,reserved.pendingGateId)
      assert.equal(recovered.rev,1)
      assert.equal(approve().orcaGateResolved,true)
    }
    f.run('status')
    const {tasks:{dev},audit} = f.state()
    assert.equal(dev.rev,2)
    assert.equal(dev.reworkUsed,0)
    assert.equal(dev.pendingGateId,undefined)
    assert.equal(dev.gateId,undefined)
    assert.equal(dev.lastAuthorizedGate?.reason,'retry')
    assert.equal(audit.filter(a => a.action === 'authorize_rework').length,1)
    assert.equal(audit.at(-1)?.orcaGateResolved,true)
    assert.equal(f.calls.filter(args => args[0] === 'gate-create').length,1)
    assert.equal(f.calls.filter(args => args[0] === 'gate-resolve').length,1)
    assert.equal(f.retry().freshReason,'new_revision')
  })
}

test('delayed approval retains a rejected native resolution and clears the local gate',t => {
  const f = setup(t)
  f.dev()
  f.edit(s => Object.assign(s.tasks.dev,{pendingGateId:'local',gateId:'remote',reworkUsed:2}))
  process.env.ORCA_WF_LOCK_RETRIES = '0'
  f.mock['gate-resolve'] = () => {
    writeFileSync(f.file + '.lock','other')
    return {ok:true,data:{applied:false,reason:'already closed'}}
  }
  assert.throws(() => f.run('authorize-rework','dev','--gate','remote','--reason','retry'),/Recovery receipt/)
  rmSync(f.file + '.lock')
  f.run('status')
  const {tasks:{dev},audit} = f.state()
  assert.equal(dev.rev,2)
  assert.equal(dev.operation,undefined)
  assert.equal(dev.pendingGateId,undefined)
  assert.equal(dev.gateId,undefined)
  assert.equal(audit.at(-1)?.orcaGateResolved,false)
  assert.match(audit.at(-1)?.orcaGateError ?? '',/already closed/)
  assert.equal(f.calls.filter(args => args[0] === 'gate-resolve').length,1)
})

test('a delayed approval cannot unlock a changed gate', t => {
  const f = setup(t)
  f.dev()
  f.edit(s => Object.assign(s.tasks.dev,{pendingGateId:'local',gateId:'remote'}))
  process.env.ORCA_WF_LOCK_RETRIES = '0'
  f.mock['gate-resolve'] = () => {
    writeFileSync(f.file + '.lock','other')
    return {ok:true}
  }
  assert.throws(() => f.run('authorize-rework','dev','--gate','local','--reason','ok'),/Recovery receipt/)
  rmSync(f.file + '.lock')
  f.edit(s => {s.tasks.dev.pendingGateId = 'new-local'})
  f.run('status')
  const {tasks:{dev}} = f.state()
  assert.equal(dev.status,'FROZEN')
  assert.equal(dev.operation,undefined)
  assert.equal(dev.pendingGateId,'new-local')
  assert.equal(dev.rev,1)
  assert.equal(dev.lastAuthorizedGate,undefined)
})

const rpcRequestId = 'bbeb6514-4f2c-4fa7-9878-72bd7bbdbda1'

for (const mode of ['authorize','CLI']) test(mode + ' reports native gate resolution independently of local approval', async t => {
  const f = setup(t)
  f.dev()
  const gate = {id:'remote',status:'resolved'}
  const cases: [boolean, Record<string,unknown>][] = [
    [true,{ok:true}],
    [true,{ok:true,result:gate}],
    [true,{id:rpcRequestId,ok:true,result:{gate}}],
    [true,{ok:true,result:{status:'resolved',warnings:[],pending:false,failed:false}}],
    [true,{ok:true,code:'ok',result:{...gate,statusCode:204,error:[],errors:[],refused:false,reachable:true}}],
    [false,{ok:true,result:{code:'permission_denied'}}],
    [false,{ok:true,result:{code:'gate_not_found'}}],
    [false,{ok:true,result:{refused:true}}],
    [false,{ok:true,result:{unreachable:true}}],
    [false,{ok:true,result:{changed:false}}],
    [false,{ok:true,result:{reachable:false}}],
    [false,{ok:true,result:{blocked:true}}],
    [false,{ok:true,result:{dryRun:true}}],
    [false,{id:rpcRequestId,ok:true,code:'forbidden',result:{...gate,code:'ok'}}],
    [false,{ok:true,refused:true,result:{...gate,refused:false}}],
    [false,{ok:true,result:{gate,data:{details:[{reasonCode:'run_required'}]}}}]
  ]
  if (mode === 'CLI') f.write('orchestration',`
    if (process.argv[2] !== 'gate-resolve') process.exit(1)
    console.log(process.env.GATE_RESPONSE)
  `)
  for (const [expected,response] of cases) await t.test(JSON.stringify(response),() => {
    f.edit(s => Object.assign(s.tasks.dev,{pendingGateId:'local',gateId:'remote',reworkUsed:2}))
    const rev = f.state().tasks.dev.rev
    const result = mode === 'authorize' ? authorize('dev','local','go',() => response) :
      JSON.parse(execFileSync(process.execPath,[join(import.meta.dirname,'../bin/orca-wf.mjs'),
        'authorize-rework','dev','--gate','local','--reason','go','--json'],{
        cwd:f.cwd,encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:process.execPath,GATE_RESPONSE:JSON.stringify(response)}
      }))
    const {tasks:{dev},audit} = f.state()
    const entry = audit.at(-1)!
    assert.equal(entry.action,'authorize_rework')
    assert.deepEqual([result.orcaGateResolved,entry.orcaGateResolved],[expected,expected])
    assert.equal(entry.orcaGateError,result.orcaGateError)
    if (expected) assert.equal(result.orcaGateError,undefined)
    else assert.match(result.orcaGateError,/gate-resolve rejected: \w+/)
    assert.equal(result.rev,rev + 1)
    assert.equal(dev.rev,result.rev)
    assert.equal(dev.reworkUsed,0)
    assert.equal(dev.pendingGateId,undefined)
    assert.equal(dev.gateId,undefined)
    assert.equal(dev.operation,undefined)
    assert.equal(dev.operationId,undefined)
  })
})

test('gate resolution accepts consistent envelopes and rejects hidden contradictions after real adapter unwrapping', t => {
  const f = setup(t)
  f.dev()
  process.env.ORCA_CLI_COMMAND = process.execPath
  const gate = {id:'remote',status:'resolved'}
  for (const [ok,response] of [
    [true,{ok:true}], [true,{ok:true,result:gate}], [true,{ok:true,result:{gate}}],
    [true,{id:rpcRequestId,ok:true,result:{gate}}],
    [true,{id:rpcRequestId,ok:true,result:{...gate,outcome:'succeeded'}}],
    [true,{ok:true,result:'RESOLVED'}],
    [false,{id:rpcRequestId,ok:true,result:{...gate,id:'gate_other'}}],
    [false,{id:rpcRequestId,ok:true,result:{gate:{...gate,id:rpcRequestId}}}],
    [false,{id:rpcRequestId,ok:true,outcome:'denied',result:{...gate,outcome:'ok'}}],
    [false,{ok:true,outcome:'resolved',result:{...gate,outcome:'failed'}}],
    [false,{ok:true,result:{...gate,verdict:'rejected'}}],
    [false,{ok:true,applied:false,result:{...gate,applied:true}}],
    [false,{ok:true,id:'other',result:gate}],
    [false,{ok:true,updated:true,result:{...gate,updated:false}}],
    [false,{ok:true,result:{gate,data:{result:{resolved:false}}}}]
  ] as const) {
    f.edit(s => Object.assign(s.tasks.dev,{pendingGateId:'local',gateId:'remote'}))
    writeFileSync(join(f.cwd,'orchestration'),'console.log(' + JSON.stringify(JSON.stringify(response)) + ')')
    const result = execute(['authorize-rework','dev','--gate','local','--reason','go'],orca) as any
    assert.equal(result.orcaGateResolved,ok,JSON.stringify(response))
    assert.equal(!!result.orcaGateError,!ok)
    const {tasks:{dev},audit} = f.state()
    assert.equal(dev.operation,undefined)
    assert.equal(audit.at(-1)?.orcaGateResolved,ok)
    assert.equal(audit.at(-1)?.orcaGateError,result.orcaGateError)
  }
})

test('positive resolution vocabulary, RPC UUIDs and empty diagnostics confirm in both result and audit',t => {
  const f = setup(t)
  f.dev()
  const gate = {id:'remote',status:'resolved'}
  const responses = [
    {ok:true}, {id:rpcRequestId,ok:true,result:{gate}}, {ok:true,result:{...gate,outcome:'succeeded'}},
    {succeeded:true,gate_id:'remote'}, {ok:true,errors:[],failure:null,error:false,failureReason:'',failed:false},
    {ok:true,result:{state:'CLOSED',decision:'approved',action:'applied',verdict:'accepted'}},
    {ok:true,result:{errorCode:'success',error_code:0,reasonCode:'resolved',statusCode:299}},
    ...['ok','resolved','success','succeeded','0','200',0,200,204,299].map(code => ({ok:true,data:{code}})),
    ...['resolved','ok','succeeded','success','completed','done','closed','approved','accepted','applied']
      .flatMap(result => [{result},{data:{result:result.toUpperCase()}}])
  ]
  for (const response of responses) {
    f.edit(s => Object.assign(s.tasks.dev,{gateId:'remote',pendingGateId:'local'}))
    f.mock['gate-resolve'] = () => response
    const result = f.run('authorize-rework','dev','--gate','remote','--reason','ok')
    assert.equal(result.orcaGateResolved,true,JSON.stringify(response))
    assert.equal(result.orcaGateError,undefined)
    const {tasks:{dev},audit} = f.state()
    assert.equal(audit.at(-1)?.orcaGateResolved,true)
    assert.equal(audit.at(-1)?.orcaGateError,undefined)
    assert.equal(dev.operation,undefined)
    assert.equal(dev.pendingGateId,undefined)
    assert.equal(dev.gateId,undefined)
  }
})

test('denied, malformed, conflicting and offline gate resolutions always release the local reservation', t => {
  const f = setup(t)
  f.dev()
  const cyclic:Record<string,unknown> = {ok:true,nested:{updated:false}}
  cyclic.self = cyclic
  const negative = ['pending','open','denied','failed','error','rejected','cancelled','canceled','timeout',
    'blocked','skipped','not_found','unchanged','refused','aborted','invalid','unrecognized','', ' ok','done ']
  const responses:unknown[] = [
    {ok:false},{error:'deleted'},{status:'denied'},{status:'failed'},{status:'error'},
    {resolved:false},{ok:true,result:{resolved:false}},{ok:true,result:{gate:{status:'denied'}}},
    {status:'denied',result:{resolved:true}}, {}, new Error('unbound'),
    {ok:true,applied:false},{ok:true,updated:false},{ok:false,error:{message:'denied'}},
    {ok:true,result:{gate:{status:'pending'}}},{ok:true,result:{id:'gate_other',status:'resolved'}},
    {ok:true,gateId:'remote '},{ok:true,data:{gate:{id:' remote'}}},{ok:true,id:null},
    {ok:true,details:[{data:{result:{resolved:false}}}]},{ok:true,result:{errors:['denied']}},
    {ok:true,data:{meta:{error:'unavailable'}}},{ok:true,data:{rejected:true,reason:'denied'}},
    {ok:true,result:{outcome:'failed'}},{ok:true,result:{outcome:'denied'}},{ok:true,result:{verdict:'rejected'}},
    {ok:true,result:{state:'pending'}},{ok:true,result:{failed:true}},{ok:true,result:{skipped:true}},
    {ok:true,result:{failureKind:'denied'}},{ok:'false',result:{status:'resolved'}},{ok:true,result:'failed'},
    {ok:true,gate_id:'other'},{ok:true,result:{gate_id:' remote'}},{ok:true,id:rpcRequestId},
    {ok:true,id:rpcRequestId + ' ',result:{gate:{id:'remote',status:'resolved'}}},
    {ok:true,result:{id:rpcRequestId,result:{status:'resolved'}}},
    {ok:true,details:[{metadata:{decision:'deny'}}]},{ok:true,action:'pending'},{ok:true,outcome:'error'},
    {ok:true,code:'outcome_unknown'},{ok:true,result:{code:'timeout'}},
    ...['code','errorCode','error_code','reasonCode','statusCode'].flatMap(key =>
      ['',' ok','200 ','201','unknown_code','consumer_fenced','conflict',-1,1,199,200.5,300,403,500,null,true,[]]
        .map(value => ({ok:true,result:{data:{gate:{[key]:value}}}}))),
    ...['changed','reachable','synced','committed','allowed','authorized','permitted','found','matched','valid','done','completed']
      .map(key => ({ok:true,result:{data:{[key]:false}}})),
    ...['ok','resolved','applied','updated','accepted','success','succeeded'].flatMap(key =>
      [false,'false','true',0,null].map(value => ({ok:true,result:{data:{[key]:value}}}))),
    ...['failed','rejected','denied','skipped','pending','unchanged','aborted','cancelled','canceled','error',
      'refused','unreachable','blocked','open','timeout','timedOut','invalid','forbidden','unauthorized',
      'notFound','missing','conflict','dryRun','dry_run','errored']
      .map(key => ({ok:true,result:{data:{gate:{[key]:true}}}})),
    ...['error','errors','errorCode','failure','failureReason','failureKind','rejection','denial','refusal'].flatMap(key =>
      ['denied',['denied'],{message:'denied'},true].map(value => ({ok:true,details:[{[key]:value}]}))),
    ...[...negative,1,false,null].flatMap(value =>
      ['state','status','outcome','verdict','action','decision','result'].map(key =>
        ({ok:true,result:{data:{gate:{[key]:value}}}}))),
    null,undefined,true,1,'resolved',[],{ok:true,result:null},{ok:true,result:{}},{ok:true,gate:'remote'},cyclic
  ]
  for (const response of responses) {
    f.edit(s => Object.assign(s.tasks.dev,{gateId:'remote',pendingGateId:'local',reworkUsed:2}))
    f.mock['gate-resolve'] = () => {
      if (response instanceof Error) throw response
      return response as Record<string,any>
    }
    const result = f.run('authorize-rework','dev','--gate','local','--reason','ok')
    assert.equal(result.orcaGateResolved,false,response === cyclic ? 'cyclic' : JSON.stringify(response))
    assert.ok(result.orcaGateError)
    const {tasks:{dev},audit} = f.state()
    assert.equal(dev.operation,undefined)
    assert.equal(dev.pendingGateId,undefined)
    assert.equal(dev.gateId,undefined)
    assert.equal(dev.reworkUsed,0)
    assert.equal(dev.nextReworkFresh,true)
    assert.equal(audit.at(-1)?.orcaGateError,result.orcaGateError)
    assert.equal(audit.at(-1)?.orcaGateId,'remote')
    assert.equal(audit.at(-1)?.orcaGateResolved,false)
  }
})

test('escalation resolves the default tuple before releasing a worker and persists both launch flags', t => {
  const f = setup(t)
  f.dev()
  f.edit(s => { s.tasks.dev.agent = 'dsh' })
  const tuple = '["deepseek-account","deepseek-flash"]'
  const retry = (host:typeof orcaCli) => execute(['rework','dev','--feedback','fix','--escalate'],f.adapter,{},host)
  assert.throws(() => retry(() => ({agent:'dsh',models:[]})),/Cannot use --effort "medium".*without --model/)
  assert.throws(() => retry(() => {throw new Error('Orca timed out')}),/could not resolve a default model/)
  assert.equal(f.state().tasks.dev.status,'active')
  assert.equal(f.state().tasks.dev.operation,undefined)
  assert.equal(f.calls.length,1)
  retry(args => {
    assert.deepEqual(args,['agent','models','--agent','dsh','--worktree','path:' + f.cwd])
    assert.equal(existsSync(f.file + '.lock'),false)
    return {agent:'dsh',models:[{id:'first'},{id:tuple,isDefault:true}]}
  })
  assert.equal(flag(f.calls.at(-1)!,'--model'),tuple)
  assert.equal(flag(f.calls.at(-1)!,'--effort'),'medium')
  assert.equal(f.state().tasks.dev.model,tuple)
})

for (const error of ['EPIPE','socket hang up','Transport channel closed','ECONNRESET','ETIMEDOUT']) {
  test('uncertain start retains ownership after ' + error,t => {
    const f = setup(t)
    f.mock['worker-start'] = () => {throw Error(error)}
    assert.throws(()=>f.dev(),/FROZEN.*worker-list/)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().tasks.dev.status,'FROZEN')
    assert.throws(()=>f.run('dispatch','dev','--task','second','--cwd',f.cwd,'--goal','test','--writable','src'),/FROZEN/)
    assert.equal(f.calls.length,1)
  })
}

for (const response of [
  {ok:false}, {ok:false,status:'unknown'}, {ok:false,error:'connection lost'},
  {ok:false,code:'invalid_argument',cause:'EPIPE'},
  {ok:false,error:{code:'invalid_argument',diagnostic:'Transport channel closed'}},
  {ok:false,code:'invalid_argument',result:{vendorData:[[{trace:['socket hang up']}]]}},
  {ok:false,code:'invalid_argument',extra:{arbitraryKey:'ERR_IPC_CHANNEL_CLOSED'}},
  {ok:false,code:'invalid_argument',cause:{errors:['EPIPE']}},
  {ok:false,code:'invalid_argument',cause:{errors:[['socket hang up']]}},
  {ok:false,code:'invalid_argument',cause:{errorCode:'EPIPE'}},
  {ok:false,error:{code:'invalid_argument',cause:{details:[{error_code:'ECONNRESET'}]}}},
  {ok:false,code:'invalid_argument',cause:{errorMessage:'socket hang up'}},
  {ok:false,error:{code:'invalid_argument',cause:'socket hang up'}},
  {ok:false,code:'invalid_argument',cause:[['Transport channel closed']]},
  {ok:false,status:'failed',error:{details:{status:'unknown'}}},
  {ok:false,error:{message:'connection lost',code:'request_rejected'}},
  {ok:true,status:'unknown',dispatchId:'candidate',taskId:'candidate_task'}
]) test('ambiguous negative start protects ownership ' + JSON.stringify(response),t => {
  const f = setup(t)
  f.mock['worker-start'] = () => response
  assert.throws(()=>f.dev(),/FROZEN.*worker-list/)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.equal(f.state().tasks.dev.status,'FROZEN')
  assert.throws(()=>f.run('dispatch','dev','--cwd',f.cwd,'--task','second','--goal','work','--writable','src'),/FROZEN/)
  assert.equal(f.calls.length,1)
})

for (const echo of [
  {argv:['worker-start','--spec','implement validation']},
  {command:'worker-start --spec "preflight checks"'},
  {error:{code:'internal_error',message:'processing rejected input',details:{argv:['unknown option']}}}
]) test('echoed diagnostic cannot release an ambiguous start ' + JSON.stringify(echo),t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({ok:false,code:'internal_error',...echo})
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.throws(()=>f.run('dispatch','dev','--cwd',f.cwd,'--task','next','--goal','work','--writable','src'),/FROZEN/)
  assert.equal(f.calls.length,1)
})

test('structured prelaunch validation releases even with EPIPE in echoed argv',t => {
  const f = setup(t)
  const refusal = {ok:false,error:{id:'diagnostic',code:'invalid_argument',message:'Invalid argument --agent'},argv:['worker-start','--spec','fix EPIPE']}
  f.mock['worker-start'] = () => refusal
  assert.throws(()=>f.dev(),/invalid_argument/)
  assert.deepEqual(f.state().locks,{})
  assert.deepEqual(f.state().tasks,{})
  f.mock['worker-start'] = () => ({...refusal,cause:{code:'EPIPE'}})
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('RPC request ID cannot complete a partial launch receipt or become a recovery candidate',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const rpc = {id:'rpc-request',ok:true,result:{taskId:'native-task'}}
  f.write('orchestration','console.log(JSON.stringify('+JSON.stringify(rpc)+'))')
  const reply = orca(['worker-start'],f.cwd)
  assert.equal(getOuterEnvelope(reply)?.id,rpc.id)
  assert.equal(reply.id,undefined)
  assert.throws(()=>receipt(rpc),/task and dispatch IDs/)
  assert.throws(()=>receipt({id:rpc.id,ok:true,taskId:'native-task'}),/task and dispatch IDs/)
  f.mock['worker-start'] = () => reply
  assert.throws(()=>f.dev(),/FROZEN.*worker-list/)
  const {tasks,locks} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId],['','native-task'])
  assert.equal(locks[f.cwd],'dev')
  assert.throws(()=>f.run('dispatch','dev','--cwd',f.cwd,'--task','second','--goal','work','--writable','src'),/FROZEN/)
  assert.equal(f.calls.length,1)
})

test('RPC request ID on a definite validation refusal releases the reservation',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const rpc = {id:'rpc-request',ok:false,error:{code:'invalid_argument',data:{id:'diagnostic'}}}
  f.write('orchestration','console.log(JSON.stringify('+JSON.stringify(rpc)+'));process.exitCode=1')
  f.mock['worker-start'] = () => orca(['worker-start'],f.cwd)
  assert.throws(()=>f.dev(),/invalid_argument/)
  assert.deepEqual(f.state().tasks,{})
  assert.deepEqual(f.state().locks,{})
})

test('RPC request ID never shadows an inner launch ID on success or transport loss',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const rpc = {id:'rpc-request',ok:true,result:{id:'worker-dispatch',taskId:'native-task'}}
  assert.equal(receipt(rpc.result).dispatchId,'worker-dispatch')
  const output = 'console.log(JSON.stringify('+JSON.stringify(rpc)+'))'
  f.write('orchestration',output)
  assert.equal(receipt(orca(['worker-start'],f.cwd)).dispatchId,'worker-dispatch')
  f.write('orchestration',output+";console.error('EPIPE')")
  f.mock['worker-start'] = () => orca(['worker-start'],f.cwd)
  assert.throws(()=>f.dev(),/FROZEN/)
  const {dev} = f.state().tasks
  assert.deepEqual([dev.dispatchId,dev.orcaTaskId],['worker-dispatch','native-task'])
})

test('real launch refusal ignores echoed transport text but retains unrelated diagnostics',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const launch = () => execute(['dispatch','dev','--task','dev','--cwd',f.cwd,'--goal','fix EPIPE','--writable','src'],
    (args,cwd)=>args[0] === 'worker-start' ? orca(args,cwd) : f.adapter(args,cwd))
  const refusal = {ok:false,error:{code:'invalid_argument'},argv:['--spec','fix EPIPE'],spec:'fix EPIPE in worker-release'}
  for (const extra of [{},{vendor:{trace:'ECONNRESET'}}]) {
    f.write('orchestration','console.log(JSON.stringify('+JSON.stringify({...refusal,...extra})+'));process.exitCode=1')
    if ('vendor' in extra) {
      assert.throws(launch,/FROZEN/)
      assert.equal(f.state().locks[f.cwd],'dev')
    } else {
      assert.throws(launch,/invalid_argument/)
      assert.deepEqual(f.state().locks,{})
    }
  }
})

test('stderr-only argument refusal releases a launch reservation unless transport was lost',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.mock['worker-start'] = () => orca(['worker-start'],f.cwd)
  f.write('orchestration',"console.error('Invalid argument --agent');process.exitCode=1")
  assert.throws(()=>f.dev(),/Invalid argument --agent/)
  assert.deepEqual(f.state().locks,{})
  assert.deepEqual(f.state().tasks,{})
  f.write('orchestration',"console.error('Invalid argument --agent\\nEPIPE');process.exitCode=1")
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('worktree paths containing timeout are not transport failures',t => {
  const f = setup(t)
  const path = join(f.root,'fix-timeout')
  const ids = {dispatchId:'d',taskId:'t'}
  for (const tree of [
    {worktree:{path}}, {worker:{worktreePath:path}}, {workspace:{cwd:path}},
    {worktreeSelector:'path:' + path}, {worktree:{id:'repo::' + path,path}}
  ]) {
    assert.equal(receipt({...ids,...tree}).path,path)
    assert.equal(delivery({...ids,...tree,messageId:'m'}).dispatchId,'d')
  }
  assert.throws(()=>receipt({...ids,worktree:{path,diagnostic:'EPIPE'}}))
  assert.throws(()=>receipt({...ids,worktree:{path},cause:'timeout'}))
})

test('transport text in request echoes does not veto receipts or mask nested diagnostics',() => {
  const echo = {argv:['--spec','fix EPIPE'],spec:'socket hang up',body:'Transport channel closed',subject:'timeout'}
  assert.equal(receipt({...echo,dispatchId:'d',taskId:'t'}).dispatchId,'d')
  assert.equal(delivery({...echo,messageId:'m'}).followUp,false)
  const nested = {body:{trace:'EPIPE'}}
  assert.throws(()=>receipt({...nested,dispatchId:'d',taskId:'t'}))
  assert.throws(()=>delivery({...nested,messageId:'m'}))
})

test('transport loss on stderr vetoes otherwise successful launch and send receipts',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.write('orchestration',[
    "console.log(JSON.stringify({dispatchId:'candidate',taskId:'task',messageId:'m'}))",
    "process.stderr.write('Transport channel closed')"
  ].join('\n'))
  f.mock['worker-start'] = () => orca(['worker-start'],f.cwd)
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.state().tasks.dev.dispatchId,'candidate')
  assert.throws(()=>orca(['send'],f.cwd),/Transport channel closed/)
})

test('missing or inaccessible Orca executable releases the launch reservation',t => {
  const f = setup(t)
  for (const code of ['ENOENT','EACCES']) {
    f.mock['worker-start'] = () => {throw Object.assign(Error('spawnSync orca ' + code),{code})}
    assert.throws(()=>f.dev(),new RegExp(code))
    assert.deepEqual(f.state().locks,{})
    assert.deepEqual(f.state().tasks,{})
  }
})

for (const ids of [
  {worker:{id:'candidate'},taskId:'task'},
  {worker:{id:'candidate',taskId:'task'}},
  {result:{worker:{id:'candidate'},task:{id:'task'}}},
  {result:{id:'candidate',taskId:'task'}},
  {worker:'candidate',task:'task'}
]) test('refused launch preserves receipt identity ' + JSON.stringify(ids),t => {
  const f = setup(t)
  assert.equal(receipt(ids).dispatchId,'candidate')
  f.mock['worker-start'] = () => ({status:'refused',...ids})
  assert.throws(()=>f.dev(),/FROZEN.*candidate/)
  const {tasks,locks} = f.state()
  assert.deepEqual([tasks.dev.status,tasks.dev.dispatchId,tasks.dev.orcaTaskId],['FROZEN','candidate','task'])
  assert.equal(locks[f.cwd],'dev')
  assert.throws(()=>f.run('dispatch','dev','--cwd',f.cwd,'--task','second','--goal','work','--writable','src'),/FROZEN/)
  assert.equal(f.calls.length,1)
})

test('EPIPE freezes the reported new child and prevents a second writer there',t => {
  const f = setup(t)
  execFileSync('git',['init','--quiet',f.cwd])
  const child = join(f.root,'reported child')
  mkdirSync(child)
  f.mock['worker-start'] = () => {
    throw Object.assign(Error('EPIPE'),{worktreePath:child,worker:{id:'candidate'},taskId:'task'})
  }
  assert.throws(()=>f.dev('--isolate','--repo','id:repo'),/FROZEN/)
  assert.equal(flag(f.calls[0],'--worktree'),'new-child')
  const {tasks,frozen} = f.state()
  assert.deepEqual(frozen[f.cwd],['dev'])
  assert.deepEqual(frozen[workspaceKey(child)],['dev'])
  assert.equal(tasks.dev.dispatchId,'candidate')
  assert.throws(()=>f.run('dispatch','dev','--cwd',child,'--task','second','--goal','work','--writable','src'),/FROZEN/)
  assert.equal(f.calls.length,1)
})

test('failed launch retains all reported worktree paths despite malformed siblings',t => {
  const f = setup(t)
  const paths = ['child','other','third'].map(name=>join(f.root,name))
  f.mock['worker-start'] = () => ({ok:false,error:{code:'EPIPE',details:{
    workspacePath:paths[0],worker:{worktree:{id:'id:repo::' + paths[1],path:'invalid'}},
    projection:{workspace:{path:paths[2]}}
  }},previousDispatch:{worktreePath:f.root}})
  assert.throws(()=>f.dev(),/FROZEN/)
  const {frozen} = f.state()
  for (const path of paths) assert.deepEqual(frozen[workspaceKey(path)],['dev'])
  assert.equal(frozen[workspaceKey(f.root)],undefined)
})

for (const negative of [
  {cause:'EPIPE'},{worker:{cause:'ECONNRESET'}},
  {observation:{vendor:[[{note:'Transport channel closed'}]]}},
  {cause:{errorCode:'ETIMEDOUT'}},
  {failedStage:'agent_readiness'}, {result:{dispatchId:'candidate',taskId:'task',failedStage:'agent_readiness'}},
  {projection:{stage:{worker:'failed'}}}, {status:{worker:'failed'}},
  {outcome:{worker:'failed'}}, {worker:{state:{dispatch:'denied'}}},
  {outcome:{terminal:'error'},result:{dispatchId:'candidate',taskId:'task',outcome:'succeeded'}},
  {worker:{dispatch:{failureReason:'startup refused'}}}, {failureCode:'agent_unavailable'},
  {failure:{message:'worker failed to start'}}, {failureDetails:[{stage:'agent_readiness'}]},
  {accepted:false}, {code:'denied'}, {accepted:false,code:'denied'},
  {accepted:false,result:{accepted:true,dispatchId:'candidate',taskId:'task'}},
  {code:'DENIED',result:{code:'ok',dispatchId:'candidate',taskId:'task'}},
  {worker:{dispatch:{accepted:false}}}, {result:{dispatchId:'candidate',taskId:'task',worker:{code:'refused'}}},
  {timeout:true},{success:false},{timedOut:true},{result:{timeout:true}},{worker:{dispatch:{success:false}}}
]) test('negative launch flags freeze even with both IDs ' + JSON.stringify(negative),t => {
  const f = setup(t)
  const reply = {ok:true,dispatchId:'candidate',taskId:'task',...negative}
  f.mock['worker-start'] = () => reply
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.throws(()=>receipt(reply))
  const {tasks,locks} = f.state()
  assert.equal(locks[f.cwd],'dev')
  assert.deepEqual([tasks.dev.status,tasks.dev.dispatchId,tasks.dev.orcaTaskId],['FROZEN','candidate','task'])
  assert.throws(()=>f.run('dispatch','dev','--cwd',f.cwd,'--task','next','--goal','work','--writable','src'),/FROZEN/)
  assert.equal(f.calls.length,1)
})

const helium = 'gemini-helium'
const startFailed = {state:'failed',stage:'dispatch_input',liveness:'exited',terminalState:'released',
  lastError:"The dispatch preamble was not delivered (startFailed): Antigravity couldn't start. Antigravity lost track of its models."}

test('named research pins safe defaults and lowers a rejected model-default effort',t => {
  const f = setup(t)
  const team = presetProfile('team')
  updateConfig(config => {
    config.collaboration = {version:1,global:{...team,preset:'custom',roles:{...team.roles,research:'antigravity'},
      roleModels:{research:{model:helium}}},workspaces:{}}
  })
  const levels = ['low','medium','high','xhigh']
  const launch = (id:string,efforts?:string[],defaultEffort?:string) => execute(
    ['dispatch','research','--task',id,'--cwd',f.cwd,'--goal','read'],f.adapter,{},args => {
      if (!efforts) throw new Error('offline')
      return {agent:args[3],models:[{id:helium,efforts,defaultEffort}]}
    }) as Task
  for (const [id,levelsForModel,preferred,expected] of [
    ['safe',levels,undefined,'high'],['over',levels,'xhigh','high'],['lower',levels,'medium','medium'],
    ['safe-medium',['xhigh','medium'],undefined,'medium'],['safe-low',['max','low'],'max','low'],
    ['first',['low','medium'],undefined,'medium'],['empty',[],undefined,undefined],['offline',undefined,undefined,undefined]
  ] as const) {
    const result = launch(id,levelsForModel && [...levelsForModel],preferred)
    const args = f.calls.at(-1)!
    assert.equal(flag(args,'--model'),helium)
    assert.equal(args.includes('--effort') ? flag(args,'--effort') : undefined,expected)
    assert.equal(result.effortSource,expected && 'model-default')
  }
  let attempts = 0
  f.mock['worker-start'] = () => ++attempts === 1 ? unsupported('high') : {dispatchId:'lowered',taskId:'native'}
  const lowered = launch('fallback',levels)
  assert.deepEqual(f.calls.slice(-2).map(args=>flag(args,'--effort')),['high','medium'])
  assert.equal(lowered.effortFallback?.source,'model-default')
  assert.equal(lowered.status,'active')
})

for (const role of ['research','sub-research','review']) test('resume after dispatch_input failure for ' + role,t => {
  const f = setup(t)
  const dev = f.dev('--item','67')
  const options = role === 'research' ? ['--task','facts','--cwd',f.cwd,'--goal','read','--item','67'] :
    role === 'review' ? ['--dev-task','dev'] : ['--parent-task','dev','--goal','read']
  const old = f.run('dispatch',role,...options,'--model','fixture-model','--effort','high')
  f.mock['worker-show'] = () => ({...startFailed,worktree:old.worktree})
  const advice = 'orca-wf resume ' + old.id
  if (role === 'review') {
    assert.throws(()=>f.step(),new RegExp(advice))
    assert.throws(()=>f.run('finish','dev'),new RegExp(advice))
  } else assert.ok(f.run('sync').text.includes(advice))
  const resumed = f.run('resume',old.id)
  assert.deepEqual(f.calls.at(-1),['worker-start','--task',old.orcaTaskId,'--retry-of',old.dispatchId,
    '--agent',old.agent,'--item','67','--model','fixture-model','--effort','high'])
  assert.deepEqual(resumed.previousDispatchIds,[old.dispatchId])
  assert.notEqual(resumed.dispatchId,old.dispatchId)
  assert.equal(resumed.operation,undefined)
  assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
  assert.equal(f.state().audit.at(-1)?.action,'resume')
  if (role === 'review') {
    f.mock['worker-show'] = () => idle
    assert.equal(f.run('finish','dev').action,'accepted')
  }
})

test('review resume checks parent gates and drift before launching',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  f.mock['worker-show'] = () => ({...startFailed,worktree:review.worktree})
  f.edit(s=>{s.tasks.dev.pendingGateId='blocked'})
  assert.throws(()=>f.run('resume',review.id),/gate/)
  f.edit(s=>{delete s.tasks.dev.pendingGateId;s.tasks.dev.status='stopped'})
  assert.throws(()=>f.run('resume',review.id),/active dev/)
  f.edit(s=>{s.tasks.dev.status='active'})
  f.write()
  assert.throws(()=>f.run('resume',review.id),/stop .*dispatch review/)
  assert.equal(f.state().tasks[review.id].operation,undefined)
  assert.equal(f.calls.filter(a=>a[0] === 'worker-start').length,2)
})

test('research resume refuses contradictions and repairs legacy selection after an exit-only sync',t => {
  const f = setup(t)
  const task = f.run('dispatch','research','--task','facts','--cwd',f.cwd,'--goal','inspect','--model',helium)
  for (const conflict of [{running:true},{task:{success:true}},{worktreeId:'wrong'}]) {
    f.mock['worker-show'] = () => ({...startFailed,worktree:task.worktree,...conflict})
    assert.throws(()=>f.run('resume','facts'),/unverifiable|mismatch/)
    assert.equal(f.state().tasks.facts.operation,undefined)
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  f.mock['worker-show'] = () => ({liveness:'exited',terminalState:'released',worktree:task.worktree})
  assert.match(f.run('sync').text,/exit-only.*orca-wf resume facts/)
  assert.equal(f.run('status').active,1)
  const next = execute(['resume','facts'],f.adapter,{},()=>({
    agent:task.agent,models:[{id:helium,efforts:['low','high','xhigh']}]
  })) as Task
  assert.equal(flag(f.calls.at(-1)!,'--effort'),'high')
  assert.equal(next.effortSource,'model-default')
})

const uncertainCleanup = [
  ...['failure','unsuccessful','unavailable','not_attempted','custom_unconfirmed'].map(status => ({cleanup:{status}})),
  {release_unknown:true},{stop_unknown:true},{releaseUnknown:true},{stopUnverified:true},
  {projection:{cleanup_unknown:true}},{terminalUnknown:true},{releaseVerified:false},
  {cleanup:{verified:false}},{terminal:{status:'unverified'}},{release:'unknown'},
  {stop:{outcome:'unknown'}},{cleanupState:'uncertain'},{errorCode:'release_unknown'},
  {cleanup:{status:'failed'}},{releaseNotVerified:true},{terminalExitUnknown:true},
  {stop:{result:{status:'denied'}}},{cleanup:{result:{status:'rejected'}}},
  {releaseState:'not_requested'},{cleanup:{resource:{releaseState:'not_requested'}}},
  {cleanup:{success:false}},{release:{result:{verified:false}}},{stop:{result:[{details:{completed:false}}]}},
  {terminal:{metadata:{inner:{confirmed:false}}}}
]

test('cleanup vetoes follow deep ancestors, arrays and shared references without consuming unrelated metadata',() => {
  for (const operation of ['release','stop','cleanup','terminal']) {
    for (const flag of ['ok','success','succeeded','verified','confirmed','complete','completed','released','stopped','cleaned']) {
      const shared = {result:{details:[{[flag]:false}]}}
      const show = {...startFailed,[operation]:{nested:shared},unrelated:{nested:shared}}
      assert.equal(isRetryableStartFailed(show),false,operation + '.' + flag)
      assert.equal(retryConfirmed(show),false,operation + '.' + flag)
      assert.equal(exitConfirmed({},show),false,operation + '.' + flag)
    }
    for (const signal of ['unknown','unverified','not_verified','unverifiable','uncertain','unconfirmed','not-confirmed',
      'pending','failed','incomplete','denied','rejected','refused','error','errored','aborted','cancelled','canceled',
      'timeout','timed_out','blocked','conflict','partial','skipped','not_released','not_stopped','not_cleaned','active','running','live']) {
      for (const detail of [{[signal]:true},{progress:signal}]) {
        const show = {...startFailed,[operation]:{result:{nested:{detail}}}}
        assert.equal(isRetryableStartFailed(show),false,operation + '.' + signal)
        assert.equal(retryConfirmed(show),false,operation + '.' + signal)
      }
      const flagged = {...startFailed,[operation + '_' + signal]:true}
      assert.equal(isRetryableStartFailed(flagged),false,operation + '_' + signal)
      assert.equal(retryConfirmed(flagged),false,operation + '_' + signal)
    }
  }
  const clean = {...startFailed,release:{ok:true,verified:true},notes:{verified:false}}
  assert.equal(retryConfirmed(clean),true)
  assert.equal(exitConfirmed({},clean),true)
})

test('cleanup outcomes require confirmation at every depth and in prefixed fields',() => {
  for (const operation of ['cleanup','stop','release']) {
    for (const field of ['status','state','outcome','stage','phase','result','kind','verdict','code']) {
      for (const value of ['custom_unconfirmed',false,0,null,[],['ok','novel'],{kind:'unexpected'}]) {
        for (const conflict of [
          {[operation]:{result:[{nested:{[field]:value}}]}},
          {[operation + '_' + field]:value},
          {[operation + field[0].toUpperCase() + field.slice(1)]:value}
        ]) {
          const show = {...startFailed,...conflict}
          assert.equal(isRetryableStartFailed(show),false,JSON.stringify(conflict))
          assert.equal(retryConfirmed(show),false,JSON.stringify(conflict))
          assert.throws(()=>requireRelease(conflict,{dispatchId:'prior'}),/worker-release/,JSON.stringify(conflict))
        }
      }
    }
  }
})

test('cleanup confirmation preserves terminal handles, diagnostics and reclaimable grace',() => {
  const clean = {terminal:'structworker_123',stop:{status:'stopped'},release:{ok:true,status:'released'},
    cleanup:{ok:true,status:'cleaned',id:'operation-123',timestamp:'2026-12-01',message:'Closed terminal'},
    release_outcome:'success',cleanup_status:'clean',stop_result:'completed',cleanupStage:{kind:'success'}}
  assert.equal(isRetryableStartFailed({...startFailed,...clean}),true)
  assert.equal(retryConfirmed({...startFailed,...clean}),true)
  assert.equal(isSettledReclaimable({}, {...idle,...clean}),true)
  assert.equal(reviewSettled({...idle,...clean}),true)
  assert.doesNotThrow(()=>requireRelease(clean,{dispatchId:'prior'}))
})

test('confirmed cleanup belongs to the operation while embedded worker outcomes still veto retry',() => {
  for (const operation of ['stop','cleanup','terminal','release']) {
    for (const status of ['released','stopped','cleaned','clean','ok','success','succeeded','verified','confirmed','complete','completed','exited']) {
      for (const result of [{status},{result:{status}}]) {
        const show = {...startFailed,[operation]:result}
        assert.equal(isRetryableStartFailed(show),true,JSON.stringify(result) + ' in ' + operation)
        assert.equal(retryConfirmed(show),true,JSON.stringify(result) + ' in ' + operation)
      }
    }
    for (const status of ['stopped','succeeded']) {
      const show = {...startFailed,[operation]:{worker:{result:{status}}}}
      assert.equal(isRetryableStartFailed(show),false)
      assert.equal(retryConfirmed(show),false)
    }
  }
})

for (const status of ['success','succeeded','done','completed','delivered','accepted']) {
  test('worker completion vetoes both startup retry and resume: ' + status,t => {
    const f = setup(t)
    const dev = f.dev()
    for (const worker of [{status},{state:status},{outcome:status},{stage:status},{phase:{kind:status}},
      {code:status},{verdict:status},{kind:status},{result:status},{[status]:true}]) {
      for (const conflict of [{worker},{dispatch:worker},{projection:worker},
        {cleanup:{worker}},{stop:{result:{worker}}},{release:{worker}}]) {
        const show = {...startFailed,worktree:dev.worktree,...conflict}
        assert.equal(isRetryableStartFailed(show),false,JSON.stringify(conflict))
        assert.equal(retryConfirmed(show),false,JSON.stringify(conflict))
      }
    }
    f.mock['worker-show'] = () => ({...startFailed,worktree:dev.worktree,cleanup:{worker:{status}}})
    assert.throws(()=>f.run('resume','dev'),/unverifiable|successful/)
    assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
    assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
    f.mock['worker-start'] = () => ({...startFailed,cleanup:{worker:{status}}})
    assert.throws(()=>f.run('dispatch','research','--task','read','--cwd',f.cwd,'--goal','inspect'),/FROZEN/)
    assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,2)
    assert.ok(!f.state().audit.some(a=>a.action==='startRetry' || a.action==='rotate-worker'))
  })
}

test('structured cancellation beats failedStage on startup and resume',t => {
  const f = setup(t)
  const dev = f.dev()
  for (const kind of ['cancelled','canceled','stopped','user_cancelled']) {
    for (const field of ['phase','state','status','stage','outcome']) {
      const show = {...startFailed,failedStage:'dispatch_input',worktree:dev.worktree,projection:{[field]:{kind}}}
      f.mock['worker-show'] = () => show
      assert.equal(isRetryableStartFailed(show),false)
      assert.equal(retryConfirmed(show),false,field + '.' + kind)
      assert.deepEqual(settlement(show),{status:'failed',reason:'cancelled'})
      assert.throws(()=>f.run('resume','dev'),/unverifiable/)
    }
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
})

for (const operation of ['release','stop','cleanup','terminal']) test(operation + ' worker worktree conflicts veto automatic retry',t => {
  const f = setup(t)
  f.mock['worker-start'] = () => f.calls.length === 1 ?
    {...startFailed,dispatchId:'failed-start',taskId:'native',worktree:{id:'A',path:f.cwd},
      [operation]:{id:'operation-id',worker:{worktreeId:'other'}}} :
    {dispatchId:'duplicate',taskId:'native',worktreeId:'A',worktreePath:f.cwd}
  assert.throws(()=>f.dev(),/FROZEN.*worktree/i)
  assert.equal(f.calls.length,1)
  assert.equal(f.state().tasks.dev.dispatchId,'failed-start')
  assert.ok(!f.state().audit.some(a=>a.action==='startRetry'))
})

for (const selector of ['new-child','new-top-level']) {
  for (const when of ['before','after']) for (const subdir of ['.','sub','missing']) {
    test(selector + ' refuses parent worktree ' + subdir + ' ' + when + ' startup retry',t => {
      const f = setup(t)
      execFileSync('git',['init','--quiet',f.cwd])
      const path = join(f.cwd,subdir)
      if (subdir === 'sub') mkdirSync(path)
      f.mock['worker-start'] = () => f.calls.length === 1 ?
        {...startFailed,...(when === 'before' && {dispatchId:'failed-start',taskId:'native',worktreePath:path})} :
        {dispatchId:'duplicate',taskId:'native',worktreePath:path}
      assert.throws(()=>f.dev('--worktree',selector,...(selector === 'new-child' ? ['--repo','id:repo'] : [])),/FROZEN.*worktree/i)
      assert.equal(f.calls.length,when === 'before' ? 1 : 2)
      assert.equal(f.state().audit.some(a=>a.action==='startRetry'),when === 'after')
    })
  }
  test(selector + ' permits startup retry in a nested, independent Git root',t => {
    const f = setup(t)
    execFileSync('git',['init','--quiet',f.cwd])
    const path = join(f.cwd,'independent')
    execFileSync('git',['init','--quiet',path])
    f.mock['worker-start'] = () => f.calls.length === 1 ?
      {...startFailed,dispatchId:'failed-start',taskId:'native',worktreePath:path} :
      {dispatchId:'replacement',taskId:'native',worktreePath:path}
    const task = f.dev('--worktree',selector,...(selector === 'new-child' ? ['--repo','id:repo'] : []))
    assert.equal(task.dispatchId,'replacement')
    assert.equal(task.cwd,workspaceKey(path))
    assert.equal(flag(f.calls[1],'--retry-of'),'failed-start')
  })
}

for (const operation of ['resume','rework']) for (const evidence of ['id','verified','path','multiple','invalid','cleanup']) {
  test(operation + ' transport conflict keeps candidate audit-only: ' + evidence,t => {
    const f = setup(t)
    const pathOnly = evidence === 'verified'
    f.mock['worker-start'] = () => ({dispatchId:'prior',taskId:'native',worktreePath:f.cwd,...(!pathOnly && {worktreeId:'A'})})
    const original = f.dev()
    f.mock['worker-show'] = () => ({...startFailed,worktree:{path:f.cwd,id:'A'}})
    const other = workspaceKey(join(f.root,'other'))
    mkdirSync(other)
    const conflict = evidence === 'path' ? {worktreePath:other} :
      evidence === 'invalid' ? {worktreePath:'relative'} :
      evidence === 'cleanup' ? {cleanup:{worker:{worktreeId:'B'}}} :
      evidence === 'multiple' ? {worktreeId:'A',release:{worker:{worktreeId:'B',worktreePath:other}}} :
      {worktreeId:'B'}
    f.mock['worker-start'] = () => {throw Object.assign(Error('ECONNRESET'),{
      code:'ECONNRESET',dispatchId:'replacement',taskId:'candidate-task',...conflict
    })}
    assert.throws(()=>operation === 'resume' ? f.run('resume','dev') : f.retry('--fresh'),/FROZEN/)
    const {tasks,locks,audit,frozen} = f.state()
    const current = tasks.dev
    assert.deepEqual([current.dispatchId,current.orcaTaskId,current.worktree],['prior','native',original.worktree])
    assert.equal(current.status,'FROZEN')
    assert.equal(current.operation,undefined)
    assert.equal(locks[f.cwd],'dev')
    assert.ok(!audit.some(a=>a.action==='rotate-worker'))
    const reason = audit.at(-1)!.reason
    assert.match(reason,/replacement.*candidate-task/)
    if ('worktreeId' in conflict || evidence === 'cleanup') assert.ok(reason.includes('B'))
    if (evidence === 'path' || evidence === 'multiple') {
      assert.ok(reason.includes(other))
      assert.deepEqual(frozen[other],['dev'])
    }
  })
}

for (const conflict of uncertainCleanup) test('uncertain cleanup vetoes startup retry ' + JSON.stringify(conflict),t => {
  const f = setup(t)
  f.mock['worker-start'] = () => f.calls.length === 1 ? {ok:false,...startFailed,...conflict} :
    {taskId:'duplicate',dispatchId:'unsafe',worktreePath:f.cwd}
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.calls.length,1)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.ok(!f.state().audit.some(a=>a.action==='startRetry'))
})

test('startup failure cannot mask cancellation or user stop in any current worker projection',t => {
  const f = setup(t)
  const dev = f.dev()
  for (const conflict of [{state:'cancelled'},{state:'canceled'},{worker:{status:'stopped'}},
    {cancellation:{requested:true}},{worker:{cancellation:{requested:true}}},
    {cleanup:{worker:{phase:{kind:'cancelled'}}}},
    {task:{outcome:'cancelled'}},{stopReason:'user_cancelled'},{userStopped:true},{cancelled:true},
    {stop:{reason:'user-cancelled'}},{userStop:true},{cancelledByUser:true},{stopReason:'user_requested_stop'},
    {result:{worker:{dispatch:{stopReason:'user-stop'}}}},{projection:{phase:'canceled'}}]) {
    const show = {...startFailed,failedStage:'dispatch_input',failureKind:'startFailed',worktree:dev.worktree,...conflict}
    f.mock['worker-show'] = () => show
    assert.throws(()=>f.run('resume','dev'),/unverifiable|cancel/i,JSON.stringify(conflict))
    assert.equal(retryConfirmed(show),false)
    assert.equal(f.state().tasks.dev.operation,undefined)
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('active phase, transport loss and uncertain cleanup veto exit and resume',t => {
  const f = setup(t)
  const dev = f.dev()
  for (const conflict of [{phase:'running'},{worker:{phase:'in_progress'}},{projection:{phase:'starting'}},
    {errorCode:'ECONNRESET'},{errorCode:'runtime_unavailable'},{worker:{cause:{code:'EPIPE'}}},
    {result:{stderr:'socket hang up'}},...uncertainCleanup]) {
    const show = {...startFailed,worktree:dev.worktree,...conflict}
    f.mock['worker-show'] = () => show
    assert.throws(()=>f.run('resume','dev'),/unverifiable|worker-show failed/,JSON.stringify(conflict))
    assert.equal(retryConfirmed(show),false)
    assert.equal(exitConfirmed({},show),false)
    assert.equal(exitConfirmed(conflict,startFailed),false)
    assert.equal(f.state().tasks.dev.operation,undefined)
    assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('native retry requires a verified prior workspace before a second launch',t => {
  const f = setup(t)
  const dev = f.dev()
  for (const binding of [{},{worktreeId:'other'},{worktreePath:f.cwd}]) {
    f.mock['worker-show'] = () => ({...startFailed,...binding})
    assert.throws(()=>f.run('resume','dev'),/worktree/)
    assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
    assert.equal(f.state().tasks.dev.operation,undefined)
  }
  f.mock['worker-start'] = () => ({...startFailed,dispatchId:'lost',taskId:'native'})
  assert.throws(()=>f.run('dispatch','research','--cwd',f.cwd,'--task','facts','--goal','read'),/FROZEN.*worktree/)
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,2)
  assert.ok(!f.state().audit.some(a=>a.action==='startRetry'))
})

test('resume checks the verified worktree before a nested startup retry',t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({dispatchId:'prior',taskId:'native',worktreePath:f.cwd})
  f.dev()
  f.mock['worker-show'] = () => ({...startFailed,worktree:{path:f.cwd,id:'tree-A'}})
  let starts = 0
  f.mock['worker-start'] = () => ++starts === 1
    ? {...startFailed,dispatchId:'lost',taskId:'native',worktree:{path:f.cwd,id:'tree-B'}}
    : {dispatchId:'unsafe',taskId:'native',worktreeId:'tree-A'}
  assert.throws(()=>f.run('resume','dev'),/FROZEN/)
  assert.equal(starts,1)
  assert.equal(f.state().tasks.dev.dispatchId,'prior')
  assert.match(f.state().audit.at(-1)!.reason,/lost/)
  assert.ok(!f.state().audit.some(a=>a.action==='startRetry'))
  assert.equal(f.state().locks[f.cwd],'dev')
})

for (const mode of ['resume','startup']) for (const missing of [true,false]) {
  test(mode + ' rejects ' + (missing ? 'missing' : 'conflicting') + ' retry workspace evidence',t => {
    const f = setup(t)
    const binding = {worktree:{path:f.cwd,id:'tree-A'}}
    let starts = 0
    f.mock['worker-show'] = () => ({...startFailed,...binding})
    f.mock['worker-start'] = () => ++starts === 1 ?
      {dispatchId:'original',taskId:'native',...binding,...(mode === 'startup' && startFailed)} :
      {dispatchId:'candidate',taskId:'native',...(!missing && {worktree:{id:'tree-B',path:f.cwd}})}
    if (mode === 'resume') f.dev()
    assert.throws(()=>mode === 'resume' ? f.run('resume','dev') : f.dev(),/FROZEN.*worktree/i)
    assert.equal(starts,2)
    const {tasks,audit,locks} = f.state()
    assert.equal(tasks.dev.status,'FROZEN')
    if (mode === 'resume') assert.equal(tasks.dev.dispatchId,'original')
    assert.equal(locks[f.cwd],'dev')
    assert.ok(!audit.some(a=>a.action==='resume'))
    assert.match(audit.at(-1)!.reason,/candidate/)
  })
}

test('synchronous startFailed without IDs retries only definite pre-input failures',t => {
  const f = setup(t)
  for (const marker of [{failedStage:'dispatch_input'},{stopReason:'start-failed'},{failureKind:'startFailed'},
    {message:'The dispatch preamble was not delivered'},{message:'Antigravity lost track of its models'},
    {message:"Antigravity couldn't start"}]) {
    const id = 'facts'+f.calls.length
    let attempts = 0
    f.mock['worker-start'] = () => ++attempts === 1 ? {ok:false,error:marker} : {taskId:id,dispatchId:'d'+id,worktreePath:f.cwd}
    assert.equal(f.run('dispatch','research','--task',id,'--cwd',f.cwd,'--goal','inspect').status,'active')
    assert.deepEqual(f.calls.at(-1),f.calls.at(-2))
    assert.equal(attempts,2)
  }
})

test('synchronous startFailed preserves native retry options after a nonzero Orca process exit',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.write('orchestration',[
    'const retry=process.argv.includes("--retry-of")',
    'console.log(JSON.stringify(retry ? {ok:true,result:{taskId:"native",dispatchId:"next",worktreePath:process.cwd()}} : ' +
      JSON.stringify({ok:false,result:{...startFailed,dispatchId:'prior',taskId:'native',worktreePath:f.cwd}}) + '))',
    'if (!retry) process.exitCode=1'
  ].join('\n'))
  f.mock['worker-start'] = () => orca(f.calls.at(-1)!,f.cwd)
  const result = f.dev('--model','fixture-model','--effort','medium')
  assert.equal(result.dispatchId,'next')
  assert.deepEqual(f.calls[1],['worker-start','--task','native','--retry-of','prior','--agent',result.agent,
    '--model','fixture-model','--effort','medium'])
})

for (const repeated of [false,true]) test('synchronous startFailed retries up to twice under the same lease, repeated=' + repeated,t => {
  const f = setup(t)
  const leases:string[] = []
  f.mock['worker-start'] = () => {
    leases.push(f.state().tasks.dev.operationId!)
    return leases.length === 1 || repeated ? {ok:false,result:{...startFailed,worktreePath:f.cwd,taskId:'native',dispatchId:'lost'+leases.length}} :
      {taskId:'native',dispatchId:'launched',worktreePath:f.cwd}
  }
  if (repeated) {
    assert.throws(()=>f.dev(),(error:unknown) => {
      assert.ok(error instanceof Error)
      assert.match(error.message,/Confirmed startFailed at dispatch_input after 3 attempts \(released=true, no workspace lock frozen/)
      assert.ok(error.cause instanceof ConfirmedStartFailure)
      assert.equal(error.cause.attempts,3)
      assert.equal(error.cause.released,true)
      return true
    })
    assert.equal(f.state().tasks.dev,undefined)
    assert.equal(f.state().locks[f.cwd],undefined)
    assert.deepEqual(f.state().frozen,{})
    assert.equal(f.state().audit.filter(a=>a.action==='start-failed-clean').length,1)
  } else {
    assert.equal(f.dev('--item','67').dispatchId,'launched')
    assert.equal(flag(f.calls.at(-1)!,'--item'),'67')
  }
  assert.equal(leases.length,repeated ? 3 : 2)
  assert.equal(new Set(leases).size,1)
  assert.equal(f.state().audit.filter(a=>a.action==='startRetry').length,repeated ? 2 : 1)
})

test('synchronous startFailed never retries live, successful, ambiguous or echoed evidence',t => {
  const f = setup(t)
  for (const conflict of [{live:true},{projection:{state:'running'}},{worker:{liveness:'live'}},
    {task:{status:'succeeded'}},{started:true},{released:false},{cause:{code:'ECONNRESET'}},{outcome:'outcome_unknown'},
    {release:{status:'denied'}},{delivered:true},{worktreePath:f.root},{dispatch:{id:'different'}},
    {state:'succeeded'},{terminalState:'reclaimable'},{liveness:{verdict:'unknown'}},{ok:true},
    {stage:'other',lastError:'failed',argv:[startFailed.lastError]},{liveness:undefined,terminalState:undefined}]) {
    f.mock['worker-start'] = () => ({ok:false,dispatchId:'lost',taskId:'native',worktreePath:f.cwd,...startFailed,...conflict})
    const before = f.calls.length
    assert.throws(()=>f.dev(),/FROZEN/)
    assert.equal(f.calls.length,before+1)
    assert.equal(f.state().locks[f.cwd],'dev')
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
  }
})

const refusalFor = (effort:string) => 'Agent antigravity model gemini-helium does not support effort ' + effort + '.'
const unsupported = (level='xhigh') => ({ok:false,error:{code:'invalid_argument',message:refusalFor(level)}})

function scholar(t:TestContext, levels = ['low','medium','high','xhigh']) {
  const f = setup(t)
  const team = presetProfile('team')
  updateConfig(config => {
    config.botOverrides.scholar = 'team'
    config.collaboration = {version:1,global:team,workspaces:{'bot:scholar':{
      ...team,preset:'custom',roles:{...team.roles,dev:'antigravity'},roleModels:{dev:{model:helium,effort:'xhigh'}}
    }}}
  })
  const probes:string[][] = []
  const launch = (...extra:string[]) => execute(['dispatch','dev','--bot','scholar','--cwd',f.cwd,
    '--task','dev','--goal','check','--writable','src',...extra],f.adapter,{},args => {
    probes.push(args)
    return {agent:'antigravity',models:[{id:helium,efforts:levels.map(value=>({value}))}]}
  }) as Task
  const efforts = () => f.calls.map(args => args.includes('--effort') ? flag(args,'--effort') : null)
  return {...f,launch,probes,efforts}
}

test('scholar falls back after an over-advertised effort while retaining one reservation',t => {
  const f = scholar(t)
  const leases:string[] = []
  f.mock['worker-start'] = () => {
    const {tasks,locks} = f.state()
    assert.equal(locks[f.cwd],'dev')
    leases.push(tasks.dev.operationId!)
    assert.equal(tasks.dev.effort,f.efforts().at(-1))
    return leases.length === 1 ? unsupported() : {dispatchId:'launched',taskId:'task'}
  }
  const result = f.launch('--json')
  assert.deepEqual(f.probes,[['agent','models','--agent','antigravity','--worktree','path:' + f.cwd]])
  assert.deepEqual(f.efforts(),['xhigh','high'])
  assert.equal(new Set(leases).size,1)
  assert.deepEqual([result.collaborationSource,result.agent,result.model,result.effort],['bot:scholar','antigravity',helium,'high'])
  assert.deepEqual(result.effortFallback,{requested:'xhigh',applied:'high',reason:refusalFor('xhigh'),source:'bot:scholar'})
  const {tasks,frozen,audit} = f.state()
  assert.deepEqual(tasks.dev.effortFallback,result.effortFallback)
  assert.equal(tasks.dev.status,'active')
  assert.equal(tasks.dev.operation,undefined)
  assert.deepEqual(frozen,{})
  assert.deepEqual(audit.map(row=>row.effortFallback),[result.effortFallback])
})

test('stderr-only explicit effort rejection reports the selection and releases the task without retry',t => {
  const f = scholar(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const message = 'error: invalid_argument: ' + refusalFor('xhigh')
  f.write('orchestration','console.error(' + JSON.stringify(message) + ');process.exitCode=1')
  f.mock['worker-start'] = () => orca(f.calls.at(-1)!,f.cwd)
  assert.throws(()=>f.launch('--effort','xhigh'),(error:Error) => {
    assert.ok(error.message.includes(message))
    assert.match(error.message,/--effort .*high.*collaborationSource=bot:scholar agent=antigravity model=gemini-helium effort=xhigh effortSource=cli/)
    return true
  })
  assert.deepEqual(f.efforts(),['xhigh'])
  assert.deepEqual(f.state(),{tasks:{},locks:{},frozen:{},audit:[]})
  delete f.mock['worker-start']
  assert.equal(f.launch('--effort','high').status,'active')
})

test('catalog validation rejects explicit effort before launch and picks the next advertised saved level',t => {
  const f = scholar(t,['low','medium'])
  assert.throws(()=>f.launch('--effort','xhigh'),/catalog.*--effort low or medium.*bot:scholar/)
  assert.deepEqual(f.calls,[])
  const result = f.launch()
  assert.deepEqual(f.efforts(),['medium'])
  assert.equal(result.effortFallback?.applied,'medium')
  assert.match(result.effortFallback!.reason,/catalog/)
})

test('a stale recipe model fails before reservation and can be overridden without losing effort provenance',t => {
  const f = scholar(t,['low','medium'])
  writeFileSync(join(f.home,'recipes.json'),JSON.stringify({recipes:{legacy:{
    description:'legacy profile',model:'retired',effort:'persistent'
  }}}))
  assert.throws(()=>f.launch('--recipe','legacy'),/Saved model retired.*collaborationSource=bot:scholar.*effortSource=recipe:legacy/)
  assert.deepEqual(f.calls,[])
  const result = f.launch('--recipe','legacy','--model',helium)
  assert.deepEqual(f.efforts(),['medium'])
  assert.equal(result.effortFallback?.source,'recipe:legacy')
})

test('an unavailable catalog still permits a named model and an exact refusal of its legacy effort',t => {
  const f = setup(t)
  updateConfig(config => { config.profiles.dev = {model:'custom',effort:'ultra'} })
  f.mock['worker-start'] = () => {
    if (f.calls.length === 1) throw new Error('error: invalid_argument: Agent codex model custom does not support effort ultra.')
    return {dispatchId:'d',taskId:'t'}
  }
  const result = execute(['dispatch','dev','--cwd',f.cwd,'--task','dev','--goal','work','--writable','src'],
    f.adapter,{},()=>{throw new Error('offline')}) as Task
  assert.equal(result.effort,'max')
  assert.equal(result.effortFallback?.source,'profiles.dev')
})

test('saved effort has at most two retries with the last using the model default',t => {
  const f = scholar(t)
  f.mock['worker-start'] = () => {
    const effort = f.efforts().at(-1)
    if (effort) throw new Error(refusalFor(effort))
    return {dispatchId:'launched',taskId:'task'}
  }
  const result = f.launch()
  assert.deepEqual(f.efforts(),['xhigh','high',null])
  assert.equal(result.effort,undefined)
  assert.equal(result.effortFallback?.applied,null)
  assert.deepEqual(f.state().audit.map(row=>row.effortFallback?.applied),['high',null])
})

for (const extra of [{cause:{errors:['EPIPE']}},{dispatchId:'candidate'},{taskId:'native'},{liveness:'live'},
  {executed:true},{messageSent:true},{details:{next:'worker-release --dispatch d'}},
  {result:{accepted:true}},{status:'running'}]) {
  test('unsupported effort cannot override contradictory launch evidence ' + JSON.stringify(extra),t => {
    const f = scholar(t)
    f.mock['worker-start'] = () => ({...unsupported(),...extra})
    assert.throws(()=>f.launch(),/FROZEN.*collaborationSource=bot:scholar/)
    assert.deepEqual(f.efforts(),['xhigh'])
    assert.equal(f.state().locks[f.cwd],'dev')
  })
}

test('unrelated validation and echoed diagnostics never trigger an effort retry',t => {
  const f = scholar(t)
  f.mock['worker-start'] = () => ({...unsupported('medium'),spec:refusalFor('xhigh')})
  assert.throws(()=>f.launch(),/invalid_argument/)
  assert.deepEqual(f.efforts(),['xhigh'])
  assert.deepEqual(f.state().tasks,{})
})

test('transport loss after a downgrade freezes the attempted effort and reservation',t => {
  const f = scholar(t)
  f.mock['worker-start'] = () => f.calls.length === 1 ? unsupported() : {ok:false,error:'EPIPE'}
  assert.throws(()=>f.launch(),/FROZEN.*effort=high/)
  assert.deepEqual(f.efforts(),['xhigh','high'])
  assert.equal(f.state().tasks.dev.effortFallback?.applied,'high')
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('definite refusal releases the reservation and negative receipts never launch',t => {
  const f = setup(t)
  assert.equal(receipt({dispatchId:'d',taskId:'t',accepted:true,code:'ok'}).dispatchId,'d')
  f.mock['worker-start'] = () => ({accepted:false,code:'denied'})
  assert.throws(()=>f.dev(),/denied/)
  assert.deepEqual(f.state().locks,{})
  assert.equal(receipt({dispatchId:'d',taskId:'t',failedStage:null,failureReason:'',failure:false,failures:[]}).dispatchId,'d')
  f.mock['worker-start'] = () => ({failedStage:'validation'})
  assert.throws(()=>f.dev(),/validation/)
  assert.deepEqual(f.state().locks,{})
  f.mock['worker-start'] = () => {throw Error('Invalid argument --agent')}
  assert.throws(()=>f.dev(),/Invalid argument/)
  assert.deepEqual(f.state().locks,{})
  assert.deepEqual(f.state().tasks,{})
  for (const negative of [{status:'failed'},{outcome:'failed'},{refused:true}]) {
    assert.throws(()=>receipt({...negative,dispatchId:'candidate',taskId:'task'}))
  }
  f.mock['worker-start'] = () => ({status:'failed',dispatchId:'candidate',taskId:'task'})
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.state().tasks.dev.dispatchId,'candidate')
})

for (const conflict of [
  {dispatch:{id:'other'}}, {task:{id:'other'}},
  {worker:{dispatch:{dispatchId:'next',id:'other',taskId:'task'}}},
  {result:{dispatchId:'next',taskId:'other'}}
]) test('conflicting start identities freeze ownership ' + JSON.stringify(conflict),t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({dispatchId:'next',taskId:'task',...conflict})
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.state().tasks.dev.status,'FROZEN')
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.throws(()=>f.run('dispatch','dev','--cwd',f.cwd,'--task','another','--goal','work','--writable','src'),/FROZEN/)
  assert.equal(f.calls.length,1)
})

const deadWorker = {stage:'settled',state:'failed',terminalState:'released',liveness:'exited'}
const unreported = 'Worker exited without reporting'

test('research sync stops unreported exits and retains the diagnostic in the audit',t => {
  const f = setup(t)
  f.dev()
  const research = f.run('dispatch','research','--task','r','--cwd',f.cwd,'--goal','read')
  const helper = f.run('dispatch','sub-research','--parent-task','dev','--goal','inspect')
  f.mock['worker-show'] = () => ({...deadWorker,state:'succeeded',projection:{reason:unreported}})
  assert.equal(f.run('sync').synced,2)
  const {tasks,audit} = f.state()
  for (const {id} of [research,helper]) {
    assert.equal(tasks[id].status,'stopped')
    assert.ok(tasks[id].note?.includes(unreported))
    assert.ok(audit.some(entry=>entry.task===id && entry.action==='sync' && entry.reason.includes(unreported)))
  }
  assert.equal(tasks.dev.status,'active')
})

for (const flag of [{running:true},{exited:false},{active:true}]) {
  test('boolean liveness vetoes retry and unlock ' + JSON.stringify(flag),t => {
    const f = setup(t)
    f.dev()
    for (const report of [
      {...deadWorker,...flag},
      {...deadWorker,worker:{dispatch:{projection:flag}}},
      {...flag,result:{...deadWorker,running:false,exited:true,active:false}}
    ]) {
      f.mock['worker-show'] = () => report
      assert.equal(retryConfirmed(report),false)
      assert.equal(exitConfirmed({},report),false)
      assert.equal(exitConfirmed(flag,deadWorker),false)
      assert.equal(settlement({...report,state:'succeeded'}).status,'pending')
      assert.throws(()=>f.run('resume','dev'),/unverifiable/)
      assert.throws(()=>f.retry('--fresh'),/unverifiable/)
    }
    assert.equal(retryConfirmed({...deadWorker,running:false,exited:true,active:false}),true)
    assert.throws(()=>f.run('stop','dev'),/FROZEN/)
    assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
    assert.equal(f.state().locks[f.cwd],'dev')
  })
}

test('real adapter retains shadowed status and projection contradictions',t => {
  const f = setup(t)
  const ids = {dispatchId:'ctx_next',taskId:'task_next'}
  const replies = {
    failed:{status:{reason:unreported},result:{...deadWorker,state:'succeeded',status:{worker:'succeeded'}}},
    live:{status:{terminal:'running'},result:{...deadWorker,status:{terminal:'exited'}}},
    send:{projection:{taskId:'other'},result:{...ids,delivery:'follow_up',projection:ids}}
  }
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.write('orchestration',[
    'const replies = ' + JSON.stringify(replies),
    'console.log(JSON.stringify(replies[process.argv[2] === "send" ? "send" : process.argv[4]]))'
  ].join('\n'))
  const show = (id:string) => orca(['worker-show','--dispatch',id],f.cwd)
  assert.deepEqual(settlement(show('failed')),{status:'failed',reason:unreported})
  assert.equal(retryConfirmed(show('live')),false)
  assert.throws(()=>orca(['send','--to','dispatch:ctx_old'],f.cwd),/identity mismatch/)
})

test('structured worker metadata can veto completion or retry but cannot prove exit',t => {
  const f = setup(t)
  f.mode('duo')
  f.dev()
  const released = {state:'failed',terminalState:'released'}
  const success = {...released,state:'succeeded'}
  for (const wrap of [
    (status:object) => ({status}),
    (stage:object) => ({result:{worker:{dispatch:{projection:{stage}}}}}),
    (outcome:object) => ({task:{status:{outcome}}}),
    (status:object) => ({status,result:{status:{worker:'completed'}}})
  ]) {
    const failed = {...success,...wrap({reason:unreported})}
    f.mock['worker-show'] = () => failed
    assert.deepEqual(settlement(failed),{status:'failed',reason:unreported})
    assert.throws(()=>f.run('accept','dev'),/failed.*resume/)
    assert.equal(retryConfirmed(failed),false)
    const running = {...released,...wrap({terminal:'running'})}
    f.mock['worker-show'] = () => running
    assert.equal(exitConfirmed({},running),false)
    assert.equal(retryConfirmed(running),false)
    assert.equal(retryConfirmed({...released,...wrap({terminal:'unverifiable'})}),false)
    assert.throws(()=>f.run('resume','dev'),/unverifiable/)
    assert.equal(retryConfirmed({...released,...wrap({worker:'succeeded'})}),false)
    assert.equal(exitConfirmed({},wrap(deadWorker)),false)
    assert.equal(settlement({...success,previousDispatch:wrap({reason:unreported})}).status,'succeeded')
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  assert.equal(f.state().locks[f.cwd],'dev')
})

for (const failure of [{state:'failed'},{reason:unreported},{failed:true},{success:false},
  {failure:unreported},{details:{failure:{message:unreported}}}]) {
  test('current task failure vetoes successful dispatch ' + JSON.stringify(failure),t => {
    const f = setup(t)
    f.mode('duo')
    const dev = f.dev()
    const task = {id:dev.orcaTaskId,...failure}
    f.mock['worker-show'] = () => ({...idle,dispatchId:dev.dispatchId,task})
    assert.throws(()=>f.run('accept','dev'),/failed.*resume/)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(settlement({result:{...idle,worker:{dispatch:{task}}}}).status,'failed')
    assert.equal(settlement({...idle,previousDispatch:{task}}).status,'succeeded')
    assert.equal(exitConfirmed({},{task:{...task,liveness:'exited'}}),false)
  })
}

test('matching top-level identities cannot mask another worker during resume or accept',t => {
  const f = setup(t)
  f.mode('duo')
  const dev = f.dev()
  const ids = {dispatchId:dev.dispatchId,taskId:dev.orcaTaskId}
  const initial = f.state()
  const reset = () => f.edit(s=>Object.assign(s,initial))
  for (const conflict of [
    {dispatch:{id:'other'}}, {task:{id:'other'}},
    {worker:{dispatch:{...ids,id:'other'}}},
    {dispatch:{...ids,task:{id:'other'}}},
    {taskId:'other',result:ids}
  ]) {
    const report = {...ids,...conflict}
    reset()
    f.mock['worker-show'] = () => ({...deadWorker,...report})
    assert.throws(()=>f.run('resume','dev'),/identity mismatch/)
    if (conflict.dispatch?.id || conflict.worker) {
      assert.deepEqual(f.state().tasks.dev.freezeEvidence?.candidates,[dev.dispatchId,'other'])
      assert.throws(()=>f.run('accept','dev'),/FROZEN/)
    }
    reset()
    f.mock['worker-show'] = () => ({...idle,...report})
    assert.throws(()=>f.run('accept','dev'),/identity mismatch/)
    assert.equal(f.state().locks[f.cwd],'dev')
    if (conflict.dispatch?.id || conflict.worker) assert.throws(()=>f.run('resume','dev'),/FROZEN/)
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  reset()
  f.mock['worker-show'] = () => ({...idle,...ids,dispatch:{...ids,id:dev.dispatchId},task:{id:dev.orcaTaskId}})
  assert.equal(f.run('accept','dev').status,'accepted')
})

for (const show of [
  deadWorker,{stage:'settled',terminalState:'released'},
  {...deadWorker,state:'succeeded',worker:{outcome:{kind:'failed'}}},
  {...deadWorker,state:'succeeded',failedStage:'agent_readiness',failureReason:'Agent failed to start'},
  {...idle,projection:{failedStage:'agent_readiness'}},
  {failureReason:'Agent failed to start',result:{...idle,failureReason:null}},
  {...idle,worker:{dispatch:{failureDetails:[{stage:'agent_readiness'}]}}},
  {...idle,liveness:'exited',terminalState:'released',reason:'Worker exited without reporting'},
  {...idle,failure:unreported}, {...idle,details:unreported}, {...idle,outcome:unreported},
  {...idle,worker:{dispatch:{lastFailure:{details:[{message:unreported}]}}}},
  {details:[{cause:unreported}],result:{...idle,details:[]}},
  {...idle,projection:{terminationReason:'WORKER_EXITED_WITHOUT_REPORTING'}},
  {...idle,failed:true},{...idle,success:false},{...idle,worker:{dispatch:{succeeded:false}}},
  {failed:true,result:{...idle,failed:false}}
]) {
  test('failed and exit-only workers never advance or approve ' + JSON.stringify(show),t => {
    const f = setup(t)
    f.dev()
    f.mock['worker-show'] = () => show
    assert.throws(()=>f.step(),/orca-wf resume dev/)
    const review = f.review()
    assert.throws(()=>f.step(),/orca-wf stop .*dispatch review/)
    assert.throws(()=>f.run('finish','dev'),/orca-wf stop .*dispatch review/)
    assert.ok(!f.calls.some(a=>a[0]==='worker-read'))
    assert.throws(()=>f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','pass','--summary','old'),/orca-wf stop/)
    // Older clients already have such completed records. They remain untrusted.
    f.edit(s=>Object.assign(s.tasks[review.id],{status:'completed',verdict:'pass',summary:'old'}))
    assert.throws(()=>f.run('accept','dev'),/resume/)
    assert.throws(()=>f.step(),/completed locally.*orca-wf dispatch review --dev-task dev/)
    assert.equal(f.state().locks[f.cwd],'dev')
  })
}

test('failure diagnostics veto success without supplying dispatch exit or overriding history scope',t => {
  const failure = {message:unreported,liveness:'exited',terminalState:'released'}
  const report = {...deadWorker,state:'succeeded',details:{failure}}
  assert.deepEqual(settlement(report),{status:'failed',reason:unreported})
  assert.equal(exitConfirmed({},{state:'failed',details:{failure}}),false)
  assert.equal(settlement({...idle,previousDispatch:{details:{failure:unreported}},spec:unreported}).status,'succeeded')
  assert.equal(settlement({...idle,failedStage:null,failureReason:'',failures:[],
    previousDispatch:{failedStage:'agent_readiness',failureReason:'Agent failed to start'}}).status,'succeeded')
  const f = setup(t)
  f.dev()
  f.mock['worker-show'] = () => report
  assert.throws(()=>f.run('resume','dev'),/successful|unverifiable/)
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
})

test('contradictory worker flags cannot justify retry or masquerade as success',t => {
  const f = setup(t)
  f.dev()
  const exited = {...deadWorker,state:'succeeded'}
  for (const flag of [{failed:true},{success:false},{succeeded:false}]) {
    const show = {...exited,...flag}
    f.mock['worker-show'] = () => show
    assert.notEqual(settlement(show).status,'succeeded')
    assert.throws(()=>f.run('resume','dev'),/unverifiable/)
    assert.equal(settlement({...exited,previousDispatch:flag}).status,'succeeded')
  }
  assert.equal(settlement({...exited,failed:false,success:true}).status,'succeeded')
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  assert.equal(f.state().locks[f.cwd],'dev')
})

for (const [name,nested] of Object.entries({
  status:(worker:string)=>({status:{worker}}),
  outcomeKind:(kind:string)=>({worker:{outcome:{kind}}}),
  projection:(worker:string)=>({projection:{stage:{worker,dispatch:'completed',detail:'settled'}}})
})) {
  test(name + ' worker failure blocks acceptance despite a successful state',t => {
    const f = setup(t)
    f.mode('duo')
    f.dev()
    const exited = {...deadWorker,state:'succeeded'}
    const failure = nested('failed')
    for (const show of [{...exited,...failure},{...failure,result:{...exited,...nested('succeeded')}}]) {
      f.mock['worker-show'] = () => show
      assert.throws(()=>f.run('accept','dev'),/failed.*resume/)
      assert.equal(settlement(show).status,'failed')
      assert.equal(retryConfirmed(show),false)
      assert.equal(f.state().locks[f.cwd],'dev')
    }
    assert.equal(settlement({...exited,previousDispatch:failure}).status,'succeeded')
  })

  test(name + ' worker success blocks retry after failure or exit',t => {
    const f = setup(t)
    f.dev()
    const success = nested('succeeded')
    for (const show of [
      {...deadWorker,...success},
      {state:'exited',terminalState:'released',...success},
      {...success,result:{...deadWorker,...nested('failed')}}
    ]) {
      f.mock['worker-show'] = () => show
      assert.throws(()=>f.run('resume','dev'),/successful|unverifiable/)
      assert.equal(retryConfirmed(show),false)
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.equal(f.state().tasks.dev.operation,undefined)
    }
    assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
    assert.equal(retryConfirmed({...deadWorker,previousDispatch:success}),true)
  })
}

test('worker success flag vetoes resume without proving successful settlement',t => {
  const f = setup(t)
  f.dev()
  const worker = {success:true}
  for (const show of [
    {...deadWorker,worker}, {result:{...deadWorker,projection:{worker}}},
    {...deadWorker,dispatch:worker}, {state:'exited',terminalState:'released',worker},
    {...deadWorker,release:{result:{worker}}}
  ]) {
    f.mock['worker-show'] = () => show
    assert.equal(retryConfirmed(show),false)
    assert.notEqual(settlement(show).status,'succeeded')
    assert.throws(()=>f.run('resume','dev'),/successful|unverifiable/)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().tasks.dev.operation,undefined)
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  assert.equal(retryConfirmed({...deadWorker,previousDispatch:{worker},release:{success:true}}),true)
})

test('native task success vetoes resume without turning a failed or exit-only dispatch into success',t => {
  const f = setup(t)
  const dev = f.dev()
  const task = {id:dev.orcaTaskId,outcome:'succeeded'}
  for (const report of [
    {...deadWorker,task},
    {result:{...deadWorker,worker:{dispatch:{task}}}},
    {task,result:{...deadWorker,task:{id:dev.orcaTaskId,status:'failed'}}},
    {...deadWorker,projection:{task:{taskId:dev.orcaTaskId,state:'SUCCEEDED'}}},
    {state:'exited',terminalState:'released',task},
    {...deadWorker,worker:{task:{id:dev.orcaTaskId,succeeded:true}}}
  ]) {
    f.mock['worker-show'] = () => report
    assert.notEqual(settlement(report).status,'succeeded')
    assert.throws(()=>f.run('resume','dev'),/successful|unverifiable/)
    assert.equal(f.state().tasks.dev.operation,undefined)
    assert.equal(f.state().locks[f.cwd],'dev')
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  f.mock['worker-show'] = () => ({...deadWorker,worktree:dev.worktree,previousDispatch:{task:{outcome:'succeeded'}}})
  assert.notEqual(f.run('resume','dev').dispatchId,dev.dispatchId)
})

test('unrelated success cannot settle an exit-only worker or authorize a pass',t => {
  const f = setup(t)
  f.dev()
  const exit = {state:'exited',terminalState:'released'}
  for (const unrelated of [
    {setup:{status:'succeeded'}}, {previousDispatch:{state:'succeeded'}},
    {setup:{worker:{dispatch:{outcome:'succeeded'}}}}, {previousDispatch:{result:{status:'succeeded'}}}
  ]) {
    const report = {...exit,...unrelated}
    assert.equal(settlement(report).status,'exit-only')
    f.mock['worker-show'] = () => report
    assert.throws(()=>f.step(),/exit-only.*resume/)
  }
  f.review()
  assert.throws(()=>f.run('finish','dev'),/exit-only.*stop/)
  assert.ok(!f.calls.some(a=>a[0] === 'worker-read'))
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.equal(settlement({result:{worker:{dispatch:{state:'succeeded',terminalState:'released'}}}}).status,'succeeded')
})

test('previous dispatch failure and exit cannot authorize a new worker',t => {
  const f = setup(t)
  const dev = f.dev()
  for (const history of [
    {previousDispatch:deadWorker}, {worker:{previousDispatch:{liveness:'exited',outcome:'failed'}}},
    {history:[{observation:{status:'exited'},reason:'Worker exited without reporting'}]}
  ]) {
    const show = {state:'succeeded',...history}
    f.mock['worker-show'] = () => show
    assert.throws(()=>f.run('resume','dev'),/successful|unverifiable/)
    assert.equal(settlement(show).status,'succeeded')
    assert.equal(exitConfirmed({},show),false)
    assert.equal(exitConfirmed({},{state:'failed',...history}),false)
  }
  assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
})

for (const operation of ['release','stop']) {
  test(operation + ' worker failure blocks a stale review pass before transcript access',t => {
    const f = setup(t)
    f.dev()
    const review = f.review()
    const ids = {dispatchId:review.dispatchId,taskId:review.orcaTaskId}
    const worker = {...ids,state:'failed'}
    for (const [envelope,uncertain] of [
      [{worker},true],[{result:{worker}},true],[{status:{worker:'failed'}},true],
      [{reason:unreported},false],[{result:{details:{message:unreported}}},false]
    ] as const) {
      const show = {...deadWorker,...ids,state:'succeeded',[operation]:envelope}
      f.mock['worker-show'] = () => flag(f.calls.at(-1)!,'--dispatch') === review.dispatchId ? show : idle
      assert.throws(()=>f.run('finish','dev'),uncertain ? /not settled yet/ : /failed.*stop.*dispatch review/)
      assert.equal(settlement(show).status,uncertain ? 'pending' : 'failed')
      assert.equal(retryConfirmed(show),false)
      assert.equal(f.state().tasks[review.id].verdict,undefined)
      assert.equal(f.state().locks[f.cwd],'dev')
    }
    assert.ok(!f.calls.some(c=>c[0]==='worker-read'))
    assert.equal(settlement({...idle,previousDispatch:{[operation]:{reason:unreported}}}).status,'succeeded')
  })

  test(operation + ' worker success blocks resume of a failed dispatch',t => {
    const f = setup(t)
    const dev = f.dev()
    const ids = {dispatchId:dev.dispatchId,taskId:dev.orcaTaskId}
    const worker = {...ids,state:'succeeded'}
    for (const envelope of [{worker},{result:{worker}},{status:{worker:'succeeded'}}]) {
      const show = {...deadWorker,...ids,[operation]:envelope}
      f.mock['worker-show'] = () => show
      assert.throws(()=>f.run('resume','dev'),/successful|unverifiable/)
      assert.equal(retryConfirmed(show),false)
      assert.equal(f.state().locks[f.cwd],'dev')
    }
    assert.equal(f.calls.filter(c=>c[0]==='worker-start').length,1)
    // Operation success cannot override a nested cleanup failure signal.
    assert.equal(retryConfirmed({...deadWorker,[operation]:{result:{status:'succeeded',worker:deadWorker}}}),false)
    assert.equal(retryConfirmed({...deadWorker,previousDispatch:{[operation]:{worker}}}),true)
    assert.equal(exitConfirmed({},{[operation]:{worker:deadWorker}}),false)
  })
}

test('contradictory release evidence cannot prove exit or authorize a retry',() => {
  const released = {state:'failed',stage:'settled',terminalState:'released'}
  for (const show of [
    {...released,released:false},
    {released:false,result:{...released,released:true}},
    {...released,worker:{release:{released:false}}},
    {...released,release:{status:'denied'}},
    {...released,release:{outcome:{kind:'denied'}}},
    {...released,worker:{release:{result:{status:{kind:'refused'}}}}},
    {...released,release:{result:{status:'denied'}}},
    {...released,worker:{release:{outcome:'refused'}}},
    {release:{state:'rejected'},result:{...released,release:{state:'released'}}},
    {...released,release:{denied:true}},
    {...released,release:{state:'failed'}},
    {...released,release:{status:'error'}}
  ]) {
    assert.equal(retryConfirmed(show),false)
    assert.equal(exitConfirmed({},show),false)
    assert.equal(reviewSettled(show),false)
  }
  assert.equal(retryConfirmed({...released,released:true}),true)
  assert.equal(exitConfirmed({release:{status:'denied'}},released),false)
  assert.equal(retryConfirmed({state:'failed',liveness:'exited',release:{status:'denied'}}),false)
  assert.equal(retryConfirmed({...released,release:{status:'released',worker:{state:'failed'}}}),false)
  assert.equal(retryConfirmed({...released,release:{outcome:{kind:'released'},worker:{outcome:{kind:'failed'}}}}),false)
  assert.equal(exitConfirmed({},{...released,status:'failed',exitCode:1}),true)
})

for (const refusal of [{released:false},{release:{status:'denied'}},{release:{outcome:{kind:'denied'}}}])
test('denied release blocks resume and fresh rework and freezes an unverifiable stop ' + JSON.stringify(refusal),t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock['worker-show'] = () => ({state:'failed',stage:'settled',terminalState:'released',...refusal})
  assert.throws(()=>f.run('resume','dev'),/unverifiable/)
  assert.throws(()=>f.retry('--fresh'),/unverifiable/)
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  assert.equal(f.state().tasks.dev.operation,undefined)
  assert.throws(()=>f.run('stop','dev'),/FROZEN/)
  const {tasks,locks} = f.state()
  assert.equal(tasks.dev.status,'FROZEN')
  assert.equal(tasks.dev.dispatchId,dev.dispatchId)
  assert.equal(locks[f.cwd],'dev')
})

test('released exited dev resumes with no liveness projection but conflicting signals block retry',t => {
  const f = setup(t)
  const original = f.dev()
  const exited = {state:'exited',terminalState:'released'}
  assert.equal(exitConfirmed({},exited),true)
  for (const extra of [{liveness:'live'},{worker:{status:'running'}},{liveness:'unverifiable'}]) {
    f.mock['worker-show'] = () => ({...exited,...extra})
    assert.throws(()=>f.run('resume','dev'),/unverifiable/)
  }
  f.mock['worker-show'] = () => ({...exited,worktree:original.worktree})
  assert.notEqual(f.run('resume','dev').dispatchId,original.dispatchId)
  assert.deepEqual(f.calls.filter(a=>a[0]==='worker-start').length,2)
  assert.equal(flag(f.calls.at(-1)!,'--retry-of'),original.dispatchId)
})

for (const show of [deadWorker,{stage:'settled',terminalState:'released'}]) {
  test('completed manual pass with an unsuccessful reviewer directs fresh review ' + JSON.stringify(show),t => {
    const f = setup(t)
    f.dev()
    const review = f.review()
    f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','pass','--summary','old')
    f.mock['worker-show'] = () => f.calls.at(-1)?.[2] === review.dispatchId ? show : idle
    const command = 'orca-wf dispatch review --dev-task dev'
    for (const action of [()=>f.run('accept','dev'),()=>f.step()]) {
      assert.throws(action,(error:Error) => {
        assert.doesNotMatch(error.message,/orca-wf stop/)
        assert.ok(error.message.endsWith(command))
        return true
      })
      assert.equal(f.state().tasks[review.id].status,'completed')
      assert.equal(f.state().locks[f.cwd],'dev')
    }
    assert.throws(()=>f.run(...command.split(' ').slice(1)),/Unverifiable/)
    assert.equal(f.state().tasks.dev.latestReview,review.id)
    delete f.mock['worker-show']
    const next = f.run(...command.split(' ').slice(1))
    assert.notEqual(next.dispatchId,review.dispatchId)
    assert.equal(f.state().tasks.dev.latestReview,next.id)
    assert.throws(()=>f.run('accept','dev'),/must pass/)
    assert.equal(f.step().action,'accepted')
    assert.ok(!f.calls.some(a=>a[0]==='worker-stop'))
  })
}

test('manual accept confirms both native workers and disallows bypass',t => {
  const f = setup(t)
  const dev = f.dev(), r = f.review()
  f.run('review-result','--dev-task','dev','--review-task',r.id,'--verdict','pass','--summary','ok')
  assert.throws(()=>f.run('accept','dev','--manual-override','--reason','offline'),/offline/)
  let n = 0
  f.mock['worker-show'] = () => ++n === 1 ? idle : {state:'running'}
  assert.throws(()=>f.run('accept','dev'),/not settled/)
  assert.deepEqual(f.calls.slice(-2).map(a=>a[2]),[dev.dispatchId,r.dispatchId])
  assert.equal(f.state().locks[f.cwd],'dev')
  f.mock['worker-show'] = () => idle
  assert.equal(f.run('accept','dev').status,'accepted')
})

test('duo acceptance still checks a linked team reviewer after switching back to duo',t => {
  const f = setup(t)
  f.mode('duo')
  const dev = f.dev()
  f.mode('team')
  const review = f.review()
  f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','pass','--summary','ok')
  f.mode('duo')
  f.mock['worker-show'] = () => f.calls.at(-1)?.[2] === review.dispatchId ? deadWorker : idle
  assert.throws(()=>f.run('accept','dev'),/failed.*team mode.*dispatch review --dev-task dev/)
  assert.deepEqual(f.calls.slice(-2).map(a=>a[2]),[dev.dispatchId,review.dispatchId])
  assert.equal(f.state().locks[f.cwd],'dev')
  f.mock['worker-show'] = () => idle
  assert.equal(f.run('accept','dev').status,'accepted')
})

test('offline manual override requires an audited reason',t => {
  const f = setup(t)
  f.mode('duo')
  f.dev()
  f.edit(s=>{s.tasks.dev.orcaTaskId='';s.tasks.dev.dispatchId=''})
  assert.throws(()=>f.run('accept','dev','--manual-override'),/reason/)
  assert.equal(f.run('accept','dev','--manual-override','--reason','offline review').status,'accepted')
  assert.equal(f.state().audit.at(-1)?.reason,'offline review')
})

test('structured outcome kind vetoes retry of a failed, released worker',t => {
  const f = setup(t)
  const dev = f.dev()
  for (const kind of ['live','running','outcome_unknown']) {
    const show = {state:'failed',terminalState:'released',worker:{outcome:{kind}}}
    f.mock['worker-show'] = () => show
    assert.equal(retryConfirmed(show),false)
    assert.equal(exitConfirmed({},show),false)
    assert.throws(()=>f.run('resume','dev'),/live.*unverifiable/)
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('resume refuses boolean live evidence for a failed, released worker',t => {
  const f = setup(t)
  const dev = f.dev()
  const released = {state:'failed',terminalState:'released'}
  for (const show of [{...released,live:true},{result:{...released,worker:{live:true}}}]) {
    f.mock['worker-show'] = () => show
    assert.throws(()=>f.run('resume','dev'),/live/)
    assert.equal(exitConfirmed({},show),false)
    const {tasks,locks} = f.state()
    assert.equal(tasks.dev.operation,undefined)
    assert.equal(tasks.dev.dispatchId,dev.dispatchId)
    assert.equal(locks[f.cwd],'dev')
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  f.mock['worker-show'] = () => ({...released,live:false,worktree:dev.worktree})
  assert.notEqual(f.run('resume','dev').dispatchId,dev.dispatchId)
})

test('resume verifies the original workspace after an uncertain current launch and explicit unfreeze',t => {
  const f = setup(t)
  const prior = {dispatchId:'candidate',taskId:'native'}
  f.mock['worker-start'] = () => {throw Object.assign(Error('EPIPE'),prior)}
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(flag(f.calls[0],'--worktree'),'current')
  assert.throws(()=>f.run('resume','dev'),/FROZEN/)
  f.mock['worker-show'] = () => ({...prior,worktreePath:f.cwd,state:'running',liveness:'live',followedBy:null})
  f.run('unfreeze','dev','--reason','worker-list confirmed candidate')
  assert.equal(f.state().tasks.dev.worktree,'path:' + f.cwd)
  f.mock['worker-show'] = () => ({...deadWorker,...prior,worktree:{path:f.cwd,id:'tree-A'}})
  f.mock['worker-start'] = () => ({dispatchId:'retry',taskId:'native',worktreeId:'tree-A'})
  const resumed = f.run('resume','dev')
  assert.deepEqual(f.calls[1],['worker-show','--dispatch','candidate'])
  assert.deepEqual(f.calls[2],['worker-show','--dispatch','candidate'])
  assert.deepEqual(f.calls[3],['worker-show','--dispatch','candidate'])
  assert.deepEqual(f.calls[4],['worker-show','--dispatch','candidate'])
  assert.deepEqual(f.calls[5],['worker-start','--task','native','--retry-of','candidate','--agent',resumed.agent])
  assert.deepEqual([resumed.dispatchId,resumed.orcaTaskId,resumed.worktree],['retry','native','id:tree-A'])
  assert.equal(resumed.needsWorktreeConfirmation,undefined)
  assert.equal(f.state().locks[f.cwd],'dev')
})

for (const legacy of [false,true]) test('recovered current selector needs a verified path before retry, legacy=' + legacy,t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({ok:false,code:'EPIPE',dispatchId:'candidate',taskId:'native'})
  assert.throws(()=>f.dev(),/FROZEN/)
  if (legacy) f.edit(({tasks:{dev}})=>{
    dev.worktree = 'current'
    delete dev.needsWorktreeConfirmation
  })
  f.mock['worker-show'] = () => ({dispatchId:'candidate',taskId:'native',worktreePath:f.cwd,state:'running',liveness:'live',followedBy:null})
  f.run('unfreeze','dev','--reason','checked worker-list')
  for (const evidence of [{},{worktreeId:'opaque'},{worktreePath:f.root}]) {
    f.mock['worker-show'] = () => ({...deadWorker,...evidence})
    assert.throws(()=>f.run('resume','dev'),/worktree/)
    assert.equal(f.state().tasks.dev.operation,undefined)
    assert.equal(f.state().locks[f.cwd],'dev')
  }
  assert.equal(f.calls.filter(args=>args[0]==='worker-start').length,1)
  f.mock['worker-show'] = () => ({...deadWorker,worktreePath:f.cwd})
  f.mock['worker-start'] = () => ({dispatchId:'retry',taskId:'native',worktreePath:f.cwd})
  assert.equal(f.run('resume','dev').worktree,'path:' + f.cwd)
})

test('resume freezes a path-based retry when the opaque worktree ID changes after worker-show',t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({dispatchId:'original',taskId:'native',worktreePath:f.cwd})
  const dev = f.dev()
  assert.equal(dev.worktree,'path:' + f.cwd)
  f.mock['worker-show'] = () => ({...deadWorker,worker:{worktree:{path:f.cwd,id:'tree-A'}}})
  f.mock['worker-start'] = () => ({dispatchId:'misplaced',taskId:dev.orcaTaskId,worktreeId:'tree-B'})
  assert.throws(()=>f.run('resume','dev'),/FROZEN.*worktree.*misplaced/)
  const {tasks,locks,audit} = f.state()
  assert.equal(tasks.dev.status,'FROZEN')
  assert.equal(locks[f.cwd],'dev')
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId],[dev.dispatchId,dev.orcaTaskId])
  assert.equal(tasks.dev.previousDispatchIds,undefined)
  assert.match(audit.at(-1)!.reason,/tree-A.*tree-B/)
  assert.equal(audit.some(entry=>entry.action==='resume'),false)
})

test('resume rejects conflicting nested worktree evidence before retry',t => {
  const f = setup(t)
  const dev = f.dev()
  const tree = {id:dev.worktree,path:dev.cwd}
  for (const conflict of [
    {worker:{dispatch:{worktreeId:'other'}}},
    {result:{worker:{dispatch:{worktree:tree,worktreeId:'other'}}}},
    {result:{projection:{worktree:tree,worktreePath:f.root}}},
    {worker:{dispatch:{workspace:'another-repo::' + f.root}}}
  ]) {
    f.mock['worker-show'] = () => ({...deadWorker,worktree:tree,...conflict})
    assert.throws(()=>f.run('resume','dev'),/worktree mismatch/)
    assert.equal(f.state().tasks.dev.status,'active')
    assert.equal(f.state().tasks.dev.operation,undefined)
    assert.equal(f.state().locks[f.cwd],'dev')
  }
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  f.mock['worker-show'] = () => ({...deadWorker,worker:{dispatch:{worktree:tree}},previousDispatch:{worktreeId:'old'}})
  assert.notEqual(f.run('resume','dev').dispatchId,dev.dispatchId)
})

for (const conflict of ['dispatch','worker','result','id','selector']) test('resume freezes conflicting launch worktree ' + conflict,t => {
  const f = setup(t)
  const dev = f.dev()
  const ids = {dispatchId:'candidate',taskId:'next-task'}
  const tree = {path:dev.cwd,id:dev.worktree}
  const other = join(f.root,'other')
  mkdirSync(other)
  const replies = {
    dispatch:{...ids,worktree:tree,dispatch:{worktree:{path:other}}},
    worker:{...ids,worktree:tree,worker:{dispatch:{workspacePath:other}}},
    result:{workspacePath:other,result:{...ids,worktree:tree}},
    id:{...ids,worktree:tree,worker:{worktreeId:'other'}},
    selector:{...ids,worktree:tree,worktreePath:other}
  }
  const reply = replies[conflict as keyof typeof replies]
  f.mock['worker-show'] = () => ({...deadWorker,worktree:dev.worktree})
  f.mock['worker-start'] = () => reply
  assert.throws(()=>f.run('resume','dev'),/FROZEN.*candidate/)
  assert.throws(()=>receipt(reply),/worktree/i)
  const {tasks,locks} = f.state()
  assert.equal(tasks.dev.status,'FROZEN')
  assert.equal(locks[f.cwd],'dev')
  assert.equal(tasks.dev.previousDispatchIds,undefined)
  assert.equal(tasks.dev.dispatchId,dev.dispatchId)
  assert.equal(tasks.dev.orcaTaskId,dev.orcaTaskId)
  if (conflict !== 'id') assert.deepEqual(f.state().frozen[workspaceKey(other)],['dev'])
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,2)
})

test('resume reserves once, retries exact native worker and invalidates stale pass',t => {
  const f = setup(t)
  const dev = f.dev(), r = f.review()
  f.run('review-result','--dev-task','dev','--review-task',r.id,'--verdict','pass','--summary','old')
  f.mock['worker-show'] = () => flag(f.calls.at(-1)!,'--dispatch')===r.dispatchId ?
    stopEvidence(r) : {...deadWorker,worktree:dev.worktree}
  f.mock['worker-start'] = () => {
    assert.throws(()=>f.run('resume','dev'),/busy/)
    return {dispatchId:'next',taskId:dev.orcaTaskId,worktree:dev.worktree}
  }
  const updated = f.run('resume','dev')
  assert.deepEqual(f.calls.at(-1),['worker-start','--task',dev.orcaTaskId,'--retry-of',dev.dispatchId,'--agent',dev.agent])
  assert.deepEqual([updated.dispatchId,updated.orcaTaskId,updated.reworkUsed],['next',dev.orcaTaskId,0])
  assert.equal(f.state().tasks[r.id].status,'stale')
  assert.equal(f.state().tasks[r.id].verdict,undefined)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('resume never rotates to the RPC request ID on an uncertain retry',t => {
  const f = setup(t)
  const prior = f.dev()
  f.mock['worker-show'] = () => ({...deadWorker,worktree:prior.worktree})
  f.mock['worker-start'] = () => ({id:'rpc-request',ok:false,error:{code:'EPIPE'},result:{taskId:prior.orcaTaskId}})
  assert.throws(()=>f.run('resume','dev'),/FROZEN.*worker-list/)
  const {tasks:{dev},locks} = f.state()
  assert.deepEqual([dev.dispatchId,dev.orcaTaskId],[prior.dispatchId,prior.orcaTaskId])
  assert.equal(dev.previousDispatchIds,undefined)
  assert.equal(locks[f.cwd],'dev')
})

test('resume refuses live, gated, helper or unidentifiable workers and freezes transport loss',t => {
  const f = setup(t)
  const dev = f.dev()
  const retry = () => f.run('resume','dev')
  assert.throws(retry,/live/)
  f.edit(s=>{s.tasks.dev.pendingGateId='gate'})
  assert.throws(retry,/gate/)
  f.edit(s=>{delete s.tasks.dev.pendingGateId;s.tasks.dev.orcaTaskId=''})
  assert.throws(retry,/orcaTaskId/)
  f.edit(s=>{s.tasks.dev.orcaTaskId=dev.orcaTaskId;s.tasks.dev.role='sub-helper'})
  assert.throws(retry,/sub-helper/)
  f.edit(s=>{s.tasks.dev.role='dev'})
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
  f.mock['worker-show'] = () => ({...deadWorker,worktree:dev.worktree})
  f.mock['worker-start'] = () => {throw Error('socket hang up')}
  assert.throws(retry,/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('retraction followed by an unrelated fence cannot restore a pass',t => {
  const f = setup(t)
  f.dev()
  f.review()
  const retracted = fence('pass') + '\nRetracted\n\x60\x60\x60text\nnotes\n\x60\x60\x60'
  f.mock['worker-read'] = () => ({messages:[{role:'assistant',text:retracted}]})
  assert.throws(()=>f.run('finish','dev'),/superseded|retracted/i)
  const report = join(f.root,'report')
  writeFileSync(report,retracted)
  assert.throws(()=>f.run('finish','dev','--report-file',report),/superseded|retracted/i)
  assert.equal(f.state().locks[f.cwd],'dev')
  writeFileSync(report,retracted + '\n' + fence('fail') + '\n  ')
  assert.equal(f.run('finish','dev','--report-file',report).verdict,'fail')
})

for (const field of ['blocks','content']) test('malformed trailing assistant text invalidates a pass in ' + field,t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const pass = {type:'text',text:fence('pass')}
  for (const tail of [{type:'text'},{type:'text',text:null},{type:'text',text:42},{type:'text',text:{}},null,{},'Retracted']) {
    f.mock['worker-read'] = () => ({messages:[{role:'assistant',text:pass.text,[field]:[pass,tail]}]})
    assert.throws(()=>f.run('finish','dev'),/--report-file/)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().tasks[review.id].verdict,undefined)
  }
  const report = join(f.root,'trusted')
  writeFileSync(report,fence('pass'))
  assert.equal(f.run('finish','dev','--report-file',report).action,'accepted')
})

test('tool blocks cannot hide assistant retractions or conflicting text representations',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const prior = {role:'assistant',text:fence('pass')}
  const tools = [{type:'tool-call'},{type:'tool-result'}]
  const pass = [{type:'text',text:prior.text}]
  const retract = [{type:'text',text:'Retracted'}]
  for (const turn of [
    {blocks:tools,text:'Retracted'}, {blocks:tools,content:'Retracted'},
    {content:tools,text:'Retracted'}, {blocks:tools,content:retract},
    {blocks:pass,text:'Retracted'}, {content:pass,blocks:retract},
    {text:prior.text,content:'Retracted'}, {blocks:tools,content:[{type:'text',truncated:true}]}
  ]) {
    f.mock['worker-read'] = () => ({messages:[prior,{role:'assistant',...turn}]})
    assert.throws(()=>f.run('finish','dev'),/retracted|--report-file/)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().tasks[review.id].verdict,undefined)
  }
  const final = {role:'assistant',blocks:tools,text:fence('fail')}
  assert.throws(()=>extractReviewVerdict([{messages:[prior,final]}]),/malformed review/)
  const mixed = {...final,blocks:[...tools,{type:'text',text:final.text}]}
  assert.equal(extractReviewVerdict([{messages:[prior,mixed]}]).verdict,'fail')
  assert.throws(()=>extractReviewVerdict([{messages:[{...prior,blocks:pass},{role:'assistant',blocks:tools}]}]),/superseded.*--report-file/)
})

for (const type of ['tool-call','tool-result']) test('assistant ' + type + ' text vetoes a prior pass but cannot grant approval',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const prior = {role:'assistant',text:fence('pass')}
  const tool = {role:'assistant',type}
  for (const payload of [
    {text:'Retracted'}, {content:'Retracted'}, {blocks:[{type:'text',text:'Retracted'}]},
    {content:[{type:'text',text:'Retracted'}]}, {text:fence('fail')}, {text:fence('pass')}
  ]) {
    f.mock['worker-read'] = () => ({messages:[prior,{...tool,...payload}]})
    assert.throws(()=>f.run('finish','dev'),/retracted|--report-file/)
    assert.equal(f.state().tasks[review.id].verdict,undefined)
    assert.equal(f.state().locks[f.cwd],'dev')
  }
  assert.throws(()=>extractReviewVerdict([{messages:[{...tool,text:prior.text}]}]),/Missing/)
  assert.throws(()=>extractReviewVerdict([{messages:[{...prior,text:fence('fail')},{...tool,text:'Retracted'}]}]),/retracted/)
  assert.throws(()=>extractReviewVerdict([{messages:[prior,tool]}]),/superseded.*--report-file/)
  assert.equal(extractReviewVerdict([{messages:[{...tool,text:'Retracted'},prior]}]).verdict,'pass')
  const report = join(f.root,'complete')
  writeFileSync(report,prior.text)
  assert.equal(f.run('finish','dev','--report-file',report).action,'accepted')
})

for (const verdict of ['pass','fail']) test('tool-only final assistant turn supersedes a paged ' + verdict,t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const prior = {role:'assistant',id:'first',text:fence(verdict)}
  const request = {role:'user',text:'Please check again'}
  for (const event of [
    {type:'tool-call'}, {type:'tool-result'},
    {blocks:[{type:'tool-call'}]}, {content:[{type:'tool-result',text:fence('pass')}]}
  ]) {
    const last = {role:'assistant',id:'second',...event}
    const pages = [{messages:[prior,request],limited:true,nextCursor:'more'},{messages:[last],limited:false}]
    f.mock['worker-read'] = () => pages.shift()!
    assert.throws(()=>f.step('--auto-rework'),/superseded.*--report-file/)
    assert.equal(pages.length,0)
    const state = f.state()
    assert.equal(state.locks[f.cwd],'dev')
    assert.equal(state.tasks[review.id].verdict,undefined)
    assert.equal(state.tasks.dev.reworkUsed,0)
    assert.equal(f.calls.some(args=>args[0] === 'send'),false)
    const fresh = {role:'assistant',id:'third',text:fence('blocked')}
    assert.equal(extractReviewVerdict([{messages:[prior,request,last,fresh]}]).verdict,'blocked')
  }
  const report = join(f.root,'complete')
  writeFileSync(report,fence('pass'))
  assert.equal(f.run('finish','dev','--report-file',report).action,'accepted')
})

test('clipped tool-only assistant turns invalidate an earlier pass',t => {
  const f = setup(t)
  f.dev()
  f.review()
  for (const turn of [
    {clipped:true,blocks:[{type:'tool-call'}]},
    {content:[{type:'tool-result',truncated:true}]},
    {type:'tool-call',truncated:true},
    {type:'tool-result',blocks:[{type:'tool-result',clipped:true}]}
  ]) {
    f.mock['worker-read'] = () => ({messages:[{role:'assistant',text:fence('pass')},{role:'assistant',...turn}]})
    assert.throws(()=>f.run('finish','dev'),/--report-file/)
    assert.equal(f.state().locks[f.cwd],'dev')
  }
  const report = join(f.root,'complete')
  writeFileSync(report,fence('pass'))
  assert.equal(f.run('finish','dev','--report-file',report).action,'accepted')
})

test('hard page or final-message clipping warnings fail closed while oversized item warnings allow clean final verdicts',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const messages = [{role:'assistant',text:fence('pass')}]
  const warnings = [{message:'Oversized transcript text was clipped.'}]
  for (const page of [
    {messages,clipped:true},
    {result:{transcript:{messages,warnings:[{details:{code:'TEXT_TRUNCATED'}}]}}},
    {messages,warnings:[{clipped:true}]},
    {messages:[{...messages[0],warnings:[{message:'Final assistant turn was truncated.'}]}]}
  ]) {
    f.mock['worker-read'] = () => page
    assert.throws(()=>f.run('finish','dev'),/clipping.*--report-file/)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().tasks[review.id].verdict,undefined)
  }
  for (const broken of [
    {messages:[{role:'assistant',text:fence('pass').slice(0,-4)}],warnings:['Oversized transcript text was clipped.']},
    {messages:[{role:'assistant',text:fence('pass').slice(0,-4),warnings}]},
    {messages:[{role:'assistant',text:'No fence here'}],warnings:['Oversized tool input was clipped.']},
    {warnings,result:{messages:[{role:'assistant',text:fence('pass').slice(0,-4)}],warnings:[]}}
  ]) {
    f.mock['worker-read'] = () => broken
    assert.throws(()=>f.run('finish','dev'),/clipping.*--report-file/)
  }
  assert.equal(extractReviewVerdict([{messages,warnings:[{message:'Tool unavailable',clipped:false}]}]).verdict,'pass')
  assert.equal(extractReviewVerdict([{messages,warnings:['Oversized transcript text was clipped.','Oversized tool input was clipped.']}]).verdict,'pass')
  assert.equal(extractReviewVerdict([{messages:[{...messages[0],warnings}]}]).verdict,'pass')
  const report = join(f.root,'complete')
  writeFileSync(report,fence('pass'))
  assert.equal(f.run('finish','dev','--report-file',report).action,'accepted')
})

test('padded assistant roles cannot hide a retraction after a pass',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const prior = {role:'assistant',text:fence('pass')}
  for (const role of ['assistant ','\tassistant','Assistant']) {
    f.mock['worker-read'] = () => ({messages:[prior,{role,text:'Retracted'}]})
    assert.throws(()=>f.run('finish','dev'),/--report-file/)
    assert.equal(f.state().tasks[review.id].verdict,undefined)
    assert.equal(f.state().locks[f.cwd],'dev')
  }
})

test('final assistant turn supersedes older passes and trusted complete files recover clipping',t => {
  const f = setup(t)
  f.dev()
  f.review()
  const prior = {role:'assistant',text:fence('pass')}
  f.mock['worker-read'] = () => ({messages:[prior,{role:'assistant',text:'Retracted'}]})
  assert.throws(()=>f.run('finish','dev'),/superseded/)
  f.mock['worker-read'] = () => ({messages:[prior,{role:'assistant',text:fence('pass').slice(0,-3)}]})
  assert.throws(()=>f.run('finish','dev'),/--report-file/)
  const report = join(f.root,'complete')
  writeFileSync(report,fence('pass'))
  assert.equal(f.run('finish','dev','--report-file',report).action,'accepted')
})

for (const send of [
  {},{status:'refused'},{status:'denied',messageId:'msg'},
  {ok:true,result:{release:{dispatchId:'ctx_new',taskId:'task_new'}}},
  {messageId:'msg',cleanup:{worker:{dispatchId:'ctx_new',taskId:'task_new'}}},
  {delivery:{stop:{worker:{dispatchId:'ctx_new',taskId:'task_new'}}}},
  {messageId:'msg',release:{dispatchId:'ctx_new',taskId:'task_new'}},
  {dispatchId:'ctx_new',result:{stop:{taskId:'task_new'}}},
  {messageId:'msg',status:'unsent'}, {messageId:'msg',status:'undeliverable'},
  {messageId:'msg',delivery:{outcome:'undeliverable'}},
  {sendStatus:'UNSENT',result:{messageId:'msg',sendStatus:'sent'}},
  {messageId:'msg',deliveryStatus:'unrecognized_future_status'},
  {messageId:'msg',delivery:{kind:'dropped'}}, {messageId:'msg',delivery:{stage:'dropped'}},
  ...['delivery','send','message'].flatMap(branch => ['phase','type'].map(field =>
    ({messageId:'msg',[branch]:{[field]:'refused'}}))),
  {deliveryPhase:[['dropped']],result:{messageId:'msg',deliveryPhase:'sent'}},
  {result:{messageId:'msg',send:{type:'follow_up'}}},
  {messageId:'msg',sendKind:'unrecognized_future_kind'},
  {deliveryStage:[['dropped']],result:{deliveryStage:'delivered',dispatchId:'next',taskId:'new'}},
  {dispatchId:'next',taskId:'new',delivery:{state:'dropped'}},
  {messageId:'msg',delivery:false}, {messageId:'msg',undeliverable:true},
  {messageId:'msg',result:{projection:{deliveryOutcome:[['unsent']]}}},
  {messageId:'msg',sendStatus:'denied'},
  {messageId:'msg',cause:'EPIPE'},
  {messageId:'m',delivery:{causes:['EPIPE']}},
  {messageId:'msg',result:{vendor:[[{unexpected:'ECONNRESET'}]]}},
  {messageId:'msg',summary:'socket hang up'},
  {dispatchId:'next',taskId:'new',delivery:{trace:['ERR_IPC_CHANNEL_CLOSED']}},
  {messageId:'msg',delivery:{cause:[['Transport channel closed']]}},
  {messageId:'msg',outcome:'ECONNRESET'},
  {messageId:'msg',delivery:{reason:'Transport channel closed'}},
  {sendStatus:'refused',result:{messageId:'msg',sendStatus:'delivered'}},
  {result:{messageId:'msg',delivery:{sendOutcome:[['socket hang up']]}}},
  {messageId:'msg',delivery:{status:'EPIPE',dispatchId:'ctx_new',taskId:'task_new'}},
  {messageId:'msg',delivery:'refused'},{messageId:'msg',deliveryStatus:'refused'},
  {messageId:'msg',delivery:'follow_up'},{messageId:'msg',denied:true},
  {messageId:'msg',followUp:'ctx_new'},
  {messageId:'msg',followUp:'failed'},
  {messageId:'msg',followUp:'refused'},
  {messageId:'msg',delivery:{follow_up:'ctx_new'}},
  {followUp:'refused',result:{messageId:'msg',dispatchId:'ctx_new',taskId:'task_new'}},
  {messageId:'msg',follow_up:'ctx_other',dispatchId:'ctx_new',taskId:'task_new'},
  {messageId:'msg',messageStatus:'follow_up'},
  {messageId:'msg',message_state:'reopened',taskId:'new'},
  {messageId:'msg',delivery:{messageOutcome:'started_fresh',dispatchId:'new'}},
  {messageLifecycle:'follow-up',result:{messageId:'msg',messageLifecycle:'delivered'}},
  {messageId:'msg',sendLifecycle:[['FOLLOW_UP']]},
  {messageId:'msg',deliveryLifecycle:'followup'},
  {messageId:'msg',deliveryStatus:'follow_up',dispatchId:'new'},
  {result:{messageId:'msg',delivery:{status:'follow_up'}}},
  {denied:true,result:{messageId:'msg',dispatchId:'new',taskId:'newtask'}},
  {deliveryState:'DENIED',result:{messageId:'msg'}},
  {dispatchId:'new',taskId:'task',result:{dispatchId:'different'}}
]) {
  test('no budget or review changes without positive send ' + JSON.stringify(send),t => {
    const f = setup(t)
    const dev = f.dev()
    const r = f.review()
    f.run('review-result','--dev-task','dev','--review-task',r.id,'--verdict','fail','--summary','fix')
    f.mock.send = () => send
    assert.throws(()=>f.retry(),/FROZEN/)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
    assert.equal(f.state().tasks.dev.orcaTaskId,dev.orcaTaskId)
    assert.equal(f.state().tasks.dev.reworkUsed,0)
    assert.equal(f.state().tasks[r.id].status,'completed')
    assert.equal(f.state().tasks[r.id].verdict,'fail')
    assert.throws(()=>delivery(send))
  })
}

for (const kind of ['task','dispatch','both','nested']) test('echoed send IDs alone cannot prove delivery ' + kind,t => {
  const f = setup(t)
  const dev = f.dev()
  const r = f.review()
  f.run('review-result','--dev-task','dev','--review-task',r.id,'--verdict','fail','--summary','fix')
  const echo = {dispatchId:dev.dispatchId,taskId:dev.orcaTaskId}
  f.mock.send = () => kind === 'task' ? {taskId:dev.orcaTaskId} : kind === 'dispatch' ? {dispatchId:dev.dispatchId} :
    kind === 'nested' ? {ok:true,result:echo} : echo
  assert.throws(()=>f.retry(),/FROZEN/)
  const {tasks,locks} = f.state()
  assert.equal(tasks.dev.reworkUsed,0)
  assert.equal(tasks.dev.dispatchId,dev.dispatchId)
  assert.equal(tasks[r.id].verdict,'fail')
  assert.equal(locks[f.cwd],'dev')
})

test('host adapter rejects echoed identifiers without a delivery acknowledgment',t => {
  const f = setup(t,{status:0,stdout:JSON.stringify({ok:true,result:{dispatchId:'ctx_old',taskId:'task_old'}})})
  process.env.ORCA_CLI_COMMAND = 'fixture-orca'
  assert.throws(()=>orca(['send','--to','dispatch:ctx_old'],f.cwd),/positive send delivery/)
})

for (const key of ['recipient','to','target']) test('send rejects a conflicting dispatch ' + key,t => {
  const f = setup(t)
  const dev = f.dev(), review = f.review()
  f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','fail','--summary','fix')
  const result = {messageId:'msg',[key]:'dispatch:ctx_other'}
  const send = {ok:true,result}
  f.mock.send = () => send
  assert.throws(()=>f.retry(),/FROZEN/)
  const {tasks,locks} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId,tasks.dev.reworkUsed],[dev.dispatchId,dev.orcaTaskId,0])
  assert.equal(tasks[review.id].verdict,'fail')
  assert.equal(locks[f.cwd],'dev')
  const echo = {dispatchId:dev.dispatchId,taskId:dev.orcaTaskId,[key]:'dispatch:' + dev.dispatchId}
  assert.throws(()=>delivery({...echo,delivery:{message:result}},dev.dispatchId),/recipient/)
  assert.throws(()=>delivery({...result,result:{...echo,messageId:'msg'}},dev.dispatchId),/recipient/)
})

test('message ID confirms reuse even when the receipt also echoes the worker',t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock.send = () => ({messageId:'msg_ok',dispatchId:dev.dispatchId,taskId:dev.orcaTaskId,
    recipient:'dispatch:' + dev.dispatchId,to:dev.dispatchId,request:{target:'dispatch:ignored'}})
  assert.equal(f.retry().reworkUsed,1)
  assert.equal(f.state().tasks.dev.dispatchId,dev.dispatchId)
})

for (const echo of ['task','dispatch']) test('explicit follow-up cannot echo the prior ' + echo,t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock.send = () => ({messageId:'msg',delivery:'follow_up',
    taskId:echo === 'task' ? dev.orcaTaskId : 'task_new',dispatchId:echo === 'dispatch' ? dev.dispatchId : 'ctx_new'})
  assert.throws(()=>f.retry(),/FROZEN/)
  const current = f.state().tasks.dev
  assert.equal(current.reworkUsed,0)
  assert.deepEqual([current.dispatchId,current.orcaTaskId],[dev.dispatchId,dev.orcaTaskId])
})

for (const worker of [
  {dispatch:{id:'ctx_next',taskId:'task_next'}},
  {dispatch:{dispatchId:'ctx_next'},task:{id:'task_next'}},
  {dispatch:{id:'ctx_next',task:{id:'task_next'}}}
]) test('nested follow-up identity is authoritative with a message receipt ' + JSON.stringify(worker),t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock.send = () => ({result:{messageId:'msg',worker}})
  f.retry()
  const current = f.state().tasks.dev
  assert.deepEqual([current.dispatchId,current.orcaTaskId],['ctx_next','task_next'])
  assert.deepEqual(current.previousDispatchIds,[dev.dispatchId])
  f.mock['worker-show'] = () => stopEvidence(current)
  f.run('stop','dev')
  assert.deepEqual(f.calls.slice(-2).map(a=>a[2]),['ctx_next','ctx_next'])
})

for (const alias of ['followUp','follow_up']) test('delivery.' + alias + ' identity conflicts freeze before rework commits',t => {
  const f = setup(t)
  const dev = f.dev(), review = f.review()
  f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','fail','--summary','fix')
  const nested = {dispatchId:'ctx_nested',taskId:'task_nested'}
  const result = {messageId:'msg',delivery:{[alias]:nested}}
  f.mock.send = () => ({result:{...result,dispatchId:'ctx_outer',taskId:'task_outer'}})
  assert.throws(()=>f.retry(),/FROZEN/)
  const {tasks,locks} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId],[dev.dispatchId,dev.orcaTaskId])
  assert.equal(tasks.dev.reworkUsed,0)
  assert.equal(tasks[review.id].status,'completed')
  assert.equal(tasks[review.id].verdict,'fail')
  assert.equal(locks[f.cwd],'dev')
  assert.deepEqual(delivery({result}),{...nested,followUp:true})
})

for (const field of ['dispatchId','taskId']) test('send rejects conflicting message.' + field + ' before rotating IDs',t => {
  const f = setup(t)
  const dev = f.dev(), review = f.review()
  f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','fail','--summary','fix')
  const ids = {dispatchId:'ctx_next',taskId:'task_next'}
  const message = {id:'msg',...ids}
  f.mock.send = () => ({...ids,result:{message:{...message,[field]:'other'}}})
  assert.throws(()=>f.retry(),/FROZEN/)
  const {tasks,locks} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId],[dev.dispatchId,dev.orcaTaskId])
  assert.equal(tasks.dev.reworkUsed,0)
  assert.equal(tasks[review.id].verdict,'fail')
  assert.equal(locks[f.cwd],'dev')
  assert.deepEqual(delivery({result:{message}}),{...ids,followUp:false})
})

for (const field of ['dispatchId','taskId']) test('follow-up checks every projected ' + field + ' before rework commits',t => {
  const f = setup(t)
  const dev = f.dev(), review = f.review()
  f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','fail','--summary','fix')
  const ids = {dispatchId:'ctx_next',taskId:'task_next'}
  const send = {...ids,delivery:'follow_up',messageId:'msg'}
  const projection = {...ids,[field]:'other'}
  const shared = {id:'other'}
  for (const nested of [
    {projection},
    {[field === 'dispatchId' ? 'projection' : 'task']:shared,observation:shared},
    {worker:{dispatch:{projection}}},
    {delivery:{follow_up:{result:{projection}}}},
    {message:{worker:{projection:{observation:{projection}}}}}
  ]) assert.throws(()=>delivery({...send,...nested}),/identity mismatch/)
  assert.deepEqual(delivery({...send,projection:ids,history:[projection],request:projection}),{...ids,followUp:true})
  f.mock.send = () => ({projection,result:{...send,projection:ids}})
  assert.throws(()=>f.retry(),/FROZEN/)
  const {tasks,locks} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId],[dev.dispatchId,dev.orcaTaskId])
  assert.equal(tasks.dev.reworkUsed,0)
  assert.equal(tasks[review.id].verdict,'fail')
  assert.equal(locks[f.cwd],'dev')
})

test('string worker identity cannot silently reuse a different dispatch',t => {
  const f = setup(t)
  const dev = f.dev(), review = f.review()
  f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','fail','--summary','fix')
  const send = {messageId:'msg',worker:'ctx_new'}
  f.mock.send = () => send
  assert.throws(()=>f.retry(),/FROZEN/)
  const {tasks,locks} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId,tasks.dev.reworkUsed],[dev.dispatchId,dev.orcaTaskId,0])
  assert.equal(tasks[review.id].verdict,'fail')
  assert.equal(locks[f.cwd],'dev')
  assert.throws(()=>delivery(send,dev.dispatchId),/Ambiguous/)
  assert.deepEqual(delivery({...send,task:'task_new'},dev.dispatchId),
    {dispatchId:'ctx_new',taskId:'task_new',followUp:false})
})

test('string worker conflicts veto launch and follow-up receipts',() => {
  const ids = {dispatchId:'ctx_new',taskId:'task_new'}
  const worker = 'ctx_other'
  assert.throws(()=>receipt({...ids,worker}),/identity mismatch/)
  assert.throws(()=>delivery({...ids,worker,messageId:'msg',delivery:'follow_up'},'ctx_old'),/identity mismatch/)
  assert.throws(()=>delivery({...ids,result:{worker}},'ctx_old'),/identity mismatch/)
  assert.equal(receipt({...ids,worker:ids.dispatchId}).dispatchId,ids.dispatchId)
})

test('resume rejects a failed projection with a conflicting string worker',t => {
  const f = setup(t)
  const dev = f.dev()
  const initial = f.state()
  const show = {...deadWorker,dispatchId:dev.dispatchId,taskId:dev.orcaTaskId}
  f.mock['worker-show'] = () => ({...show,worker:'ctx_other'})
  assert.throws(()=>f.run('resume','dev'),/identity mismatch/)
  assert.equal(f.calls.filter(c=>c[0]==='worker-start').length,1)
  assert.equal(f.state().locks[f.cwd],'dev')
  f.mock['worker-show'] = () => ({...show,worktree:dev.worktree,worker:dev.dispatchId,status:{worker:'failed'}})
  assert.deepEqual(f.state().tasks.dev.freezeEvidence?.candidates,[dev.dispatchId,'ctx_other'])
  assert.throws(()=>f.run('resume','dev'),/FROZEN/)
  f.edit(s=>Object.assign(s,initial))
  assert.notEqual(f.run('resume','dev').dispatchId,dev.dispatchId)
})

test('conflicting nested follow-up identity freezes without spending budget',t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock.send = () => ({messageId:'msg',dispatchId:'new',taskId:'task',worker:{dispatch:{id:'other',taskId:'task'}}})
  assert.throws(()=>f.retry(),/FROZEN/)
  const current = f.state().tasks.dev
  assert.equal(current.reworkUsed,0)
  assert.equal(current.dispatchId,dev.dispatchId)
})

test('every accepted follow-up status alias requires both replacement IDs',() => {
  const ids = {dispatchId:'next',taskId:'new'}
  for (const alias of ['followUp','follow_up']) {
    assert.equal(delivery({messageId:'msg',[alias]:false}).followUp,false)
    for (const marker of [true,'follow_up','reopened','started_fresh']) {
      const row = {messageId:'msg',[alias]:marker}
      assert.throws(()=>delivery(row),/Ambiguous/)
      assert.deepEqual(delivery({...row,...ids},'prior'),{...ids,followUp:true})
    }
  }
  for (const prefix of ['','message','send','delivery']) {
    for (const suffix of ['Status','State','Outcome','Lifecycle','Kind','Stage','Phase','Type']) {
      const row = {messageId:'msg',[prefix + suffix]:'follow_up'}
      assert.equal(delivery({messageId:'msg',[prefix + suffix]:'delivered'}).followUp,false)
      assert.throws(()=>delivery({messageId:'msg',[prefix + suffix]:'dropped'}))
      assert.throws(()=>delivery(row),/Ambiguous/)
      assert.throws(()=>delivery({...row,...ids},'next'),/Ambiguous/)
      assert.deepEqual(delivery({...row,...ids},'prior'),{...ids,followUp:true})
    }
  }
})

test('send phase and type validate delivery without treating metadata as an outcome',() => {
  const ids = {dispatchId:'next',taskId:'new'}
  for (const branch of ['delivery','send','message']) {
    for (const field of ['phase','type']) {
      const row = (value:unknown) => ({messageId:'msg',[branch]:{[field]:value}})
      for (const value of ['refused','dropped','failed','denied','unknown_future_value',null,false,[],[['DENIED']]]) {
        assert.throws(()=>delivery(row(value)))
      }
      for (const value of ['reuse','reused','message','direct','inline','in_place','sent','delivered','queued','accepted','completed','ok','succeeded']) {
        assert.equal(delivery(row(value)).followUp,false)
      }
      assert.throws(()=>delivery(row('follow_up')),/Ambiguous/)
      assert.deepEqual(delivery({...row('follow_up'),...ids},'prior'),{...ids,followUp:true})
    }
  }
  const metadata = {type:'text',phase:'draft'}
  assert.equal(delivery({messageId:'msg',request:metadata}).followUp,false)
  assert.throws(()=>delivery({messageId:'msg',delivery:metadata,request:metadata}))
})

for (const action of ['send','fresh','resume','dispatch']) {
  for (const field of ['dispatchId','taskId'] as const) test(action + ' rejects cross-task ownership of ' + field,t => {
    const f = setup(t)
    const dev = f.dev(), review = f.review()
    f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','fail','--summary','fix')
    const candidate = {dispatchId:'new-dispatch',taskId:'new-task'}
    candidate[field] = field === 'dispatchId' ? review.dispatchId : review.orcaTaskId
    f.mock['worker-show'] = () => flag(f.calls.at(-1)!,'--dispatch')===review.dispatchId ?
      stopEvidence(review) : {...deadWorker,worktree:dev.worktree}
    f.mock['worker-start'] = () => ({...candidate,worktree:dev.worktree})
    f.mock.send = () => ({result:{delivery:{follow_up:candidate}}})
    const run = () => action === 'dispatch' ? f.review() : action === 'resume' ? f.run('resume','dev') :
      action === 'fresh' ? f.retry('--fresh') : f.retry()
    assert.throws(run,/FROZEN/)
    const {tasks,audit,locks} = f.state()
    const frozen = Object.values(tasks).find(task=>task.status === 'FROZEN')!
    assert.equal(frozen.role,action === 'dispatch' ? 'review' : 'dev')
    if (action === 'dispatch') assert.deepEqual([frozen.dispatchId,frozen.orcaTaskId],['',''])
    assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId],[dev.dispatchId,dev.orcaTaskId])
    assert.equal(tasks.dev.reworkUsed,0)
    assert.equal(tasks.dev.latestReview,review.id)
    assert.equal(tasks[review.id].verdict,'fail')
    assert.equal(locks[f.cwd],'dev')
    assert.ok(audit.at(-1)!.reason.includes(candidate[field]))
    assert.ok(!audit.some(entry=>entry.action === 'rotate-worker'))
  })
}

for (const field of ['dispatchId','taskId']) test('review cannot claim a retired developer ' + field,t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock.send = () => ({dispatchId:'next',taskId:'next-task',worktree:{id:dev.worktree,path:dev.cwd},
    previousDispatch:{workspacePath:f.root}})
  f.retry()
  f.mock['worker-start'] = () => field === 'dispatchId' ? {dispatchId:dev.dispatchId,taskId:'new-task'} :
    {dispatchId:'new-dispatch',taskId:dev.orcaTaskId}
  assert.throws(()=>f.review(),/FROZEN/)
  const {tasks} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId],['next','next-task'])
  assert.equal(tasks.dev.latestReview,undefined)
})

test('resume can retry its own native task with a new dispatch',t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock['worker-show'] = () => ({...deadWorker,worktree:dev.worktree})
  f.mock['worker-start'] = () => ({dispatchId:'new-dispatch',taskId:dev.orcaTaskId,worktree:dev.worktree})
  const updated = f.run('resume','dev')
  assert.deepEqual([updated.dispatchId,updated.orcaTaskId],['new-dispatch',dev.orcaTaskId])
})

test('implicit follow-up with only a new dispatch cannot reuse the old native task',t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock.send = () => ({dispatchId:'new-dispatch',taskId:dev.orcaTaskId})
  assert.throws(()=>f.retry(),/FROZEN/)
  const current = f.state().tasks.dev
  assert.deepEqual([current.dispatchId,current.orcaTaskId,current.reworkUsed],[dev.dispatchId,dev.orcaTaskId,0])
})

test('delayed recovery cannot adopt a dispatch claimed while the lock was unavailable',t => {
  const f = setup(t)
  const dev = f.dev()
  process.env.ORCA_WF_LOCK_RETRIES = '0'
  f.mock.send = () => {
    writeFileSync(f.file + '.lock','busy')
    return {dispatchId:'claimed',taskId:'candidate'}
  }
  assert.throws(()=>f.retry(),/Recovery receipt saved/)
  f.edit(state=>{state.tasks.other = {...dev,id:'other',role:'review',dispatchId:'claimed',orcaTaskId:'owned'}})
  rmSync(f.file + '.lock')
  f.run('status')
  const {tasks,audit} = f.state()
  assert.equal(tasks.dev.status,'FROZEN')
  assert.equal(tasks.dev.dispatchId,dev.dispatchId)
  assert.equal(tasks.dev.orcaTaskId,dev.orcaTaskId)
  assert.match(audit.at(-1)!.reason,/other/)
})

for (const reason of ['EPIPE','conflicting IDs','thrown error']) test('failed send freezes reported follow-up workspace on ' + reason,t => {
  const send = {stdout:'',status:0}
  const f = setup(t,send)
  const dev = f.dev()
  const other = workspaceKey(join(f.root,'other'))
  mkdirSync(other)
  const followUp = {dispatchId:'candidate',taskId:'next',worker:{workspacePath:other}}
  const result = {delivery:{followUp},previousDispatch:{workspacePath:f.root}}
  if (reason === 'thrown error') {
    f.mock.send = () => { throw Object.assign(new Error('EPIPE'),{payload:{result}}) }
    assert.throws(()=>f.retry(),/FROZEN/)
  } else {
    process.env.ORCA_CLI_COMMAND = 'fixture-orca'
    send.stdout = JSON.stringify({result,...(reason === 'EPIPE' ? {code:'EPIPE'} : {dispatchId:'conflict'})})
    assert.throws(()=>execute(['rework','dev','--feedback','fix it'],orca),/FROZEN/)
  }
  const {tasks,frozen} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId,tasks.dev.reworkUsed],[dev.dispatchId,dev.orcaTaskId,0])
  assert.deepEqual(frozen[f.cwd],['dev'])
  assert.deepEqual(frozen[other],['dev'])
  assert.equal(frozen[workspaceKey(f.root)],undefined)
  assert.throws(()=>f.run('dispatch','dev','--cwd',other,'--task','second','--goal','other','--writable','src'),/FROZEN/)
  assert.equal(f.calls.filter(a=>a[0]==='worker-start').length,1)
})

for (const field of ['worktreeId','path','selector','cwd','malformed']) test('follow-up workspace conflict freezes before rotation ' + field,t => {
  const f = setup(t)
  const dev = f.dev(), review = f.review()
  f.run('review-result','--dev-task','dev','--review-task',review.id,'--verdict','fail','--summary','fix')
  const other = join(f.root,'other')
  mkdirSync(other)
  const conflict = field === 'worktreeId' ? {worktreeId:'foreign'} : field === 'cwd' ? {cwd:other} :
    field === 'path' ? {workspace:{path:other}} : field === 'selector' ? {worktree:'id:repo::' + other} :
    {workspacePath:'invalid',worker:{worktreePath:other}}
  f.mock.send = () => ({worktree:{path:dev.cwd,id:dev.worktree},result:{messageId:'msg',
    delivery:{followUp:{dispatchId:'candidate',taskId:'next',worker:{projection:conflict}}}}})
  assert.throws(()=>f.retry(),/FROZEN/)
  const {tasks,locks,frozen,audit} = f.state()
  assert.deepEqual([tasks.dev.dispatchId,tasks.dev.orcaTaskId],[dev.dispatchId,dev.orcaTaskId])
  assert.equal(tasks.dev.reworkUsed,0)
  assert.equal(tasks[review.id].verdict,'fail')
  assert.equal(locks[f.cwd],'dev')
  assert.match(audit.at(-1)!.reason,/candidate/)
  if (field !== 'worktreeId') assert.deepEqual(frozen[workspaceKey(other)],['dev'])
})

test('follow-up delivery rotates both IDs and all later operations target it',t => {
  const f = setup(t)
  const dev = f.dev()
  f.mock.send = () => ({result:{status:'follow_up',dispatchId:'ctx_next',taskId:'task_next'}})
  f.retry()
  const current = f.state().tasks.dev
  assert.deepEqual([current.dispatchId,current.orcaTaskId],['ctx_next','task_next'])
  assert.deepEqual(current.previousDispatchIds,[dev.dispatchId])
  assert.ok(f.state().audit.some(a=>a.reason.includes(dev.orcaTaskId)))
  f.mock['worker-show'] = () => ({state:'running'})
  assert.equal(f.step().action,'waiting')
  f.mock['worker-show'] = () => stopEvidence(current)
  f.run('stop','dev')
  assert.deepEqual(f.calls.slice(-3).map(a=>a[2]),['ctx_next','ctx_next','ctx_next'])
})

test('abandoned lease can only become frozen and live owners cannot be reconciled',t => {
  const f = setup(t)
  const recover = () => f.run('reconcile','dev','--reason','owner gone')
  f.mock['worker-start'] = () => {
    const {lease} = f.state().tasks.dev
    assert.equal(lease?.pid,process.pid)
    assert.equal(lease?.operation,'worker-start')
    assert.throws(recover,/still running/)
    return {taskId:'t',dispatchId:'d'}
  }
  f.dev()
  const pid = spawnSync(process.execPath,['-e','']).pid
  f.edit(s=>Object.assign(s.tasks.dev,{dispatchId:'',orcaTaskId:'',operation:'worker-start',operationId:'abandoned',
    lease:{owner:hostname(),pid,taskId:'dev',operation:'worker-start',startedAt:new Date().toISOString()}}))
  assert.equal(recover().status,'FROZEN')
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.throws(()=>f.run('unfreeze','dev','--reason','verified worker-list'),/identity/)
  assert.equal(f.state().locks[f.cwd],'dev')
})

test('invalid options fail before any state write or host call',t => {
  const f = setup(t)
  for (const args of [['stop','dev'],['rework','dev'],['dispatch','dev'],['resume','dev'],['advance','dev']]) {
    assert.throws(()=>f.run(...args,'--dry-run'),/Unsupported option/)
  }
  assert.equal(f.calls.length,0)
  assert.equal(existsSync(f.file),false)
})

test('stop cannot cancel a pending gate or make the dev eligible for archival',t => {
  const f = setup(t)
  f.dev()
  f.edit(s=>Object.assign(s.tasks.dev,{pendingGateId:'gate',gateId:'native'}))
  f.mock['worker-show'] = () => deadWorker
  f.mock['gate-resolve'] = () => {throw Error('offline')}
  const before = f.state()
  assert.throws(()=>f.run('stop','dev'),/gates/)
  assert.deepEqual(f.state(),before)
  assert.ok(!f.calls.some(([op])=>op==='gate-resolve' || op==='worker-stop'))
  assert.deepEqual(f.run('prune','--all').prunedTaskIds,[])
})

test('fresh probe timeout clears reservation before mutation',t => {
  const f = setup(t)
  f.dev()
  f.mock['worker-show'] = () => {throw Error('ETIMEDOUT')}
  assert.throws(()=>f.retry('--fresh'),/ETIMEDOUT/)
  assert.equal(f.state().tasks.dev.status,'active')
  assert.equal(f.state().tasks.dev.operation,undefined)
  assert.deepEqual(f.state().frozen,{})
})

test('advance isolates reviewer model and effort from rework overrides',t => {
  const f = setup(t)
  f.dev()
  f.write()
  f.step('--model','dev-model','--effort','medium','--review-model','review-model','--review-effort','high')
  const args = f.calls.at(-1)!
  assert.equal(flag(args,'--model'),'review-model')
  assert.equal(flag(args,'--effort'),'high')
})

test('finish parses real Orca multi-page Codex transcripts with image-ref blocks and earlier-turn clipping warnings',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  const cursor = 'owr1_real_page_bookmark'
  const pages = [
    {
      ok:true,
      result:{
        dispatchId:review.dispatchId,
        taskId:review.orcaTaskId,
        warnings:[
          'Local image paths were omitted from transcript output.',
          'Oversized transcript text was clipped.',
          'Oversized tool input was clipped.'
        ],
        limited:true,
        nextCursor:cursor,
        messages:[
          {role:'user',text:'Long dispatch prompt … (truncated)'},
          {role:'assistant',blocks:[
            {type:'reasoning',summary:'Inspecting PDF pages'},
            {type:'tool-call',name:'read_file'},
            {type:'tool-result',output:'ok'},
            {type:'image-ref',label:'page-1.png'}
          ]},
          {role:'assistant',blocks:[
            {type:'thinking',text:'Verified all checks'},
            {type:'image-ref',label:'fig-2.png'},
            {type:'image',mimeType:'image/png'},
            {type:'file',name:'report.pdf'},
            {type:'text',text:fence('pass',{checks:['npm test']})}
          ]}
        ]
      }
    },
    {
      ok:true,
      result:{
        dispatchId:review.dispatchId,
        taskId:review.orcaTaskId,
        warnings:[],
        limited:false,
        nextCursor:cursor,
        messages:[]
      }
    }
  ]
  f.mock['worker-read'] = () => pages.shift()!
  const result = f.run('finish','dev')
  assert.equal(result.action,'accepted')
  assert.equal(pages.length,0)
  assert.equal(f.state().tasks[review.id].verdict,'pass')
})

test('finish still fails closed on malformed blocks, clipped final assistant turns and limited empty cursor cycles',t => {
  const f = setup(t)
  f.dev()
  const review = f.review()
  for (const badBlock of [null,'raw',[],{},{type:42},{type:'unknown'},{type:'text',text:123}]) {
    assert.throws(()=>extractReviewVerdict([{messages:[{role:'assistant',blocks:[badBlock,{type:'text',text:fence('pass')}]}]}]),
      /malformed review transcript page/)
  }
  for (const clippedFinal of [
    {role:'assistant',clipped:true,text:fence('pass')},
    {role:'assistant',truncated:true,blocks:[{type:'text',text:fence('pass')}]},
    {role:'assistant',blocks:[{type:'image-ref',clipped:true},{type:'text',text:fence('pass')}]},
    {role:'assistant',blocks:[{type:'text',truncated:true,text:fence('pass')}]},
    {role:'assistant',text:fence('pass') + '\n… (truncated)'},
    {role:'assistant',text:'```ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"... (truncated)"}\n```'}
  ]) {
    assert.throws(()=>extractReviewVerdict([{messages:[clippedFinal]}]),/Orca transcript clipping/)
  }
  assert.throws(()=>extractReviewVerdict([{messages:[
    {role:'assistant',text:fence('pass')},
    {role:'assistant',blocks:[{type:'image-ref',label:'only-image.png'}]}
  ]}]),/superseded.*--report-file/)
  assert.throws(()=>extractReviewVerdict([{
    warnings:['Oversized transcript text was clipped.'],
    messages:[{role:'assistant',text:'```ORCA_WF_REVIEW_JSON\n{bad json\n```'}]
  }]),/Invalid JSON.*Orca transcript clipping/)
  assert.throws(()=>readReviewPages(()=>({messages:[],limited:true,nextCursor:'owr1_stuck'}),review),/cycle/)
})

test('empty vs transient model catalog diagnostics are surfaced on effort resolution and explicit model failures',t => {
  const f = setup(t)
  assert.throws(
    ()=>execute(['dispatch','research','--task','empty-cat','--cwd',f.cwd,'--goal','read','--effort','high'],
      f.adapter,{},()=>({agent:'dsh',models:[]})),
    /host returned an empty model catalog for dsh.*orca-wf models --agent dsh --json/
  )
  assert.throws(
    ()=>execute(['dispatch','research','--task','transient-cat','--cwd',f.cwd,'--goal','read','--effort','high'],
      f.adapter,{},()=>({ok:true,result:[{agent:'dsh',models:[],error:'Antigravity lost track of its models'}]})),
    /transient host model catalog failure for dsh: Antigravity lost track of its models/
  )
  assert.throws(
    ()=>execute(['dispatch','research','--task','perm-cat','--cwd',f.cwd,'--goal','read','--effort','high'],
      f.adapter,{},()=>({ok:true,result:[{agent:'dsh',models:[],error:'permission denied'}]})),
    /host model catalog error for dsh: permission denied/
  )
  f.mock['worker-start'] = () => unsupported('high')
  assert.throws(
    ()=>execute(['dispatch','research','--task','explicit-empty','--cwd',f.cwd,'--goal','read','--model','custom-m','--effort','high'],
      f.adapter,{},()=>({agent:'dsh',models:[]})),
    /host returned an empty model catalog for dsh/
  )
})

const realResidualStartFailed = (dispatchId:string, taskId:string, terminal:string, workspace:string) => ({
  ok:false,
  result:{
    dispatchId,
    taskId,
    runId:'run_' + dispatchId,
    state:'failed',
    agent:'antigravity',
    model:'gemini-helium',
    effort:'high',
    mode:'structured',
    terminal,
    workspace,
    failedStage:'dispatch_input',
    lastError:"The dispatch preamble was not delivered (startFailed): Antigravity couldn't start. Send your message to try again. Details: Antigravity lost track of its models. Send your message again to restart it and continue this chat.",
    residualResources:['terminal ' + terminal],
    next:'This start left a worker session open. Close it with: orca orchestration worker-release --dispatch ' + dispatchId
  }
})

const realReleasedReply = (dispatchId:string) => ({
  ok:true,
  result:{
    dispatchId,
    state:'released',
    processAction:'closed_agent_terminal',
    archive:'transcript [captured]'
  }
})

const realPostReleaseShow = (dispatchId:string, taskId:string, terminal:string, workspace:string) => ({
  ok:true,
  result:{
    dispatchId,
    taskId,
    state:'failed',
    stage:'dispatch_input',
    liveness:'exited',
    terminal,
    terminalState:'released',
    workspace,
    lastError:"The dispatch preamble was not delivered (startFailed): Antigravity couldn't start."
  }
})

test('isReleasableStartFailed strictly matches only residual-terminal dispatch_input startFailed payloads',() => {
  const valid = realResidualStartFailed('ctx_1','task_1','structworker_1','folder:1111-2222')
  assert.equal(isRetryableStartFailed(valid),false)
  assert.equal(isReleasableStartFailed(valid),true)
  for (const invalid of [
    {...valid,ok:true},
    {...valid,result:{...valid.result,residualResources:[]}},
    {...valid,result:{...valid.result,residualResources:['worktree foo']}},
    {...valid,result:{...valid.result,residualResources:['terminal structworker_1','worktree foo']}},
    {...valid,result:{...valid.result,residualResources:['terminal structworker_other']}},
    {...valid,result:{...valid.result,failedStage:'running'}},
    {...valid,result:{...valid.result,state:'cancelled'}},
    {...valid,result:{...valid.result,liveness:'live'}},
    {...valid,result:{...valid.result,terminalState:'reclaimable'}},
    {...valid,result:{...valid.result,running:true}},
    {...valid,result:{...valid.result,delivered:true}},
    {...valid,result:{...valid.result,dispatchId:undefined}},
    {...valid,result:{...valid.result,taskId:undefined}},
    {...valid,result:{...valid.result,lastError:'unrelated error'}},
    {...valid,cause:{code:'ECONNRESET'}}
  ]) {
    assert.equal(isReleasableStartFailed(invalid),false,JSON.stringify(invalid))
  }
})

for (const kind of ['folder','repo'] as const) test('residual-terminal startFailed runs worker-release, worker-show and up to 2 retries on ' + kind + ' workspace',t => {
  const f = setup(t)
  const workspace = kind === 'folder' ? 'folder:11111111-2222-3333-4444-555555555555' : 'repo_1::' + f.cwd
  let starts = 0
  const leases:string[] = []
  f.mock['worker-start'] = () => {
    starts++
    leases.push(f.state().tasks.dev.operationId!)
    if (starts === 1) return realResidualStartFailed('ctx_try1','task_real','structworker_1',workspace)
    if (starts === 2) return realResidualStartFailed('ctx_try2','task_real','structworker_2',workspace)
    return {ok:true,result:{dispatchId:'ctx_try3',taskId:'task_real',workspace}}
  }
  f.mock['worker-release'] = () => realReleasedReply(flag(f.calls.at(-1)!,'--dispatch'))
  f.mock['worker-show'] = () => {
    const id = flag(f.calls.at(-1)!,'--dispatch')
    return realPostReleaseShow(id,'task_real',id === 'ctx_try1' ? 'structworker_1' : 'structworker_2',workspace)
  }
  const result = f.dev('--model','fixture-model','--effort','high')
  assert.equal(result.dispatchId,'ctx_try3')
  assert.equal(result.orcaTaskId,'task_real')
  assert.equal(result.worktree,'id:' + workspace)
  assert.equal(starts,3)
  assert.equal(new Set(leases).size,1)
  assert.deepEqual(f.calls.map(c=>c[0]),[
    'worker-start','worker-release','worker-show',
    'worker-start','worker-release','worker-show',
    'worker-start'
  ])
  assert.equal(flag(f.calls[1],'--dispatch'),'ctx_try1')
  assert.equal(flag(f.calls[2],'--dispatch'),'ctx_try1')
  assert.deepEqual(f.calls[3],['worker-start','--task','task_real','--retry-of','ctx_try1','--agent',result.agent,'--model','fixture-model','--effort','high'])
  assert.equal(flag(f.calls[4],'--dispatch'),'ctx_try2')
  assert.equal(flag(f.calls[5],'--dispatch'),'ctx_try2')
  assert.deepEqual(f.calls[6],['worker-start','--task','task_real','--retry-of','ctx_try2','--agent',result.agent,'--model','fixture-model','--effort','high'])
  assert.equal(f.state().audit.filter(a=>a.action==='startRetry').length,2)
})

test('residual-terminal startFailed releases 3rd residual cleanly without freezing and warms up live antigravity retries',t => {
  const f = setup(t)
  const workspace = 'folder:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  let starts = 0
  f.mock['worker-start'] = () => {
    starts++
    return realResidualStartFailed('ctx_fail_' + starts,'task_cap','structworker_' + starts,workspace)
  }
  f.mock['worker-release'] = () => realReleasedReply(flag(f.calls.at(-1)!,'--dispatch'))
  f.mock['worker-show'] = () => {
    const id = flag(f.calls.at(-1)!,'--dispatch')
    const n = id.split('_').at(-1)
    return realPostReleaseShow(id,'task_cap','structworker_' + n,workspace)
  }
  assert.throws(()=>f.dev(),(error:unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message,/Confirmed startFailed at dispatch_input after 3 attempts \(released=true, no workspace lock frozen, dispatchId=ctx_fail_3, taskId=task_cap\)/)
    assert.ok(error.cause instanceof ConfirmedStartFailure)
    assert.equal(error.cause.dispatchId,'ctx_fail_3')
    assert.equal(error.cause.taskId,'task_cap')
    assert.equal(error.cause.attempts,3)
    assert.equal(error.cause.released,true)
    return true
  })
  assert.equal(starts,3)
  assert.deepEqual(f.calls.map(c=>c[0]),[
    'worker-start','worker-release','worker-show',
    'worker-start','worker-release','worker-show',
    'worker-start','worker-release','worker-show'
  ])
  assert.equal(flag(f.calls[7],'--dispatch'),'ctx_fail_3')
  assert.equal(flag(f.calls[8],'--dispatch'),'ctx_fail_3')
  assert.equal(f.state().tasks.dev,undefined)
  assert.equal(f.state().locks[f.cwd],undefined)
  assert.deepEqual(f.state().frozen,{})
  assert.equal(f.state().audit.filter(a=>a.action==='startRetry').length,2)
  assert.equal(f.state().audit.filter(a=>a.action==='start-failed-clean').length,1)
  assert.equal(startRetryDelayMs(0),6000)
  assert.equal(startRetryDelayMs(1),15000)

  // Also exercise real orca adapter with nonzero exit code on startFailed, ORCA_WF_START_RETRY_DELAYS_MS, and live antigravity catalog warm-up.
  f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
  const team = presetProfile('team')
  updateConfig(config => {
    config.collaboration = {version:1,global:{...team,preset:'custom',roles:{...team.roles,dev:'antigravity'}},workspaces:{}}
  })
  const warmupMarker = join(f.cwd,'warmup.log')
  process.env.ORCA_CLI_COMMAND = process.execPath
  process.env.ORCA_WF_START_RETRY_DELAYS_MS = '0,0'
  f.write('orchestration',[
    'const op = process.argv[2]',
    'const retry = process.argv.includes("--retry-of")',
    'const ws = ' + JSON.stringify(workspace),
    'if (op === "worker-start" && !retry) { console.log(JSON.stringify(' +
      JSON.stringify(realResidualStartFailed('ctx_live1','task_live','structworker_live1',workspace)) + ')); process.exitCode = 1; }',
    'else if (op === "worker-release") console.log(JSON.stringify(' + JSON.stringify(realReleasedReply('ctx_live1')) + '))',
    'else if (op === "worker-show") console.log(JSON.stringify(' +
      JSON.stringify(realPostReleaseShow('ctx_live1','task_live','structworker_live1',workspace)) + '))',
    'else if (op === "worker-start" && retry) console.log(JSON.stringify({ok:true,result:{dispatchId:"ctx_live2",taskId:"task_live",workspace:ws}}))',
    'else process.exit(2)'
  ].join('\n'))
  f.write('agent',[
    'const fs = process.getBuiltinModule("node:fs")',
    'fs.appendFileSync(' + JSON.stringify(warmupMarker) + ', process.argv.slice(2).join(" ") + "\\n")',
    'console.log(JSON.stringify({ok:true,result:{agent:"antigravity",models:[{id:"gemini-4-neon",isDefault:true,efforts:["low","medium","high","xhigh"]}]}}))'
  ].join('\n'))
  const launched = execute(['dispatch','dev','--cwd',f.cwd,'--task','dev','--goal','live residual','--writable','src'],
    orca,{},()=>({agent:'antigravity',models:[{id:'gemini-4-neon',isDefault:true,efforts:['low','medium','high','xhigh']}]})) as Task
  assert.equal(launched.dispatchId,'ctx_live2')
  assert.equal(launched.orcaTaskId,'task_live')
  assert.equal(launched.worktree,'id:' + workspace)
  assert.equal(launched.model,'gemini-4-neon')
  assert.equal(launched.effort,'high')
  assert.equal(launched.effortSource,'model-default')
  assert.equal(readFileSync(warmupMarker,'utf8').match(/models --agent antigravity --worktree path:/g)?.length,2)
})

test('residual-terminal startFailed fails closed without retry on release failure, worker-show contradiction or non-terminal residuals',t => {
  const f = setup(t)
  const workspace = 'folder:11111111-2222-3333-4444-555555555555'
  const reset = () => { f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]}); f.calls.length = 0 }

  // 1. Non-terminal or mismatched residualResources -> freeze before worker-release
  for (const residuals of [['worktree child'],['terminal structworker_1','worktree child'],['terminal structworker_wrong']]) {
    f.mock['worker-start'] = () => ({
      ...realResidualStartFailed('ctx_bad','task_bad','structworker_1',workspace),
      result:{...realResidualStartFailed('ctx_bad','task_bad','structworker_1',workspace).result,residualResources:residuals}
    })
    assert.throws(()=>f.dev(),/FROZEN/)
    assert.deepEqual(f.calls.map(c=>c[0]),['worker-start'])
    reset()
  }

  // 2. worker-release fails or returns uncertain/live -> freeze before worker-show and retry
  for (const badRelease of [
    () => ({ok:false,error:'release denied'}),
    () => ({ok:true,result:{dispatchId:'ctx_r1',status:'release_unknown'}}),
    () => ({ok:true,result:{dispatchId:'ctx_r1',state:'running',liveness:'live'}}),
    () => ({ok:true,result:{dispatchId:'ctx_other',state:'released'}}),
    () => { throw new Error('ECONNRESET') }
  ]) {
    f.mock['worker-start'] = () => realResidualStartFailed('ctx_r1','task_r1','structworker_1',workspace)
    f.mock['worker-release'] = badRelease
    assert.throws(()=>f.dev(),/FROZEN/)
    assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-release'])
    assert.equal(f.state().audit.some(a=>a.action==='startRetry'),false)
    reset()
  }

  // 3. worker-show contradicts after release -> freeze before retry worker-start
  const baseShow = realPostReleaseShow('ctx_s1','task_s1','structworker_1',workspace)
  for (const badShow of [
    {...baseShow,result:{...baseShow.result,liveness:'live'}},
    {...baseShow,result:{...baseShow.result,terminalState:'reclaimable'}},
    {...baseShow,result:{...baseShow.result,stage:'running'}},
    {...baseShow,result:{...baseShow.result,state:'cancelled'}},
    {...baseShow,result:{...baseShow.result,state:'succeeded'}},
    {...baseShow,result:{...baseShow.result,residualResources:['terminal structworker_1']}},
    {...baseShow,result:{...baseShow.result,workspace:'folder:99999999-9999-9999-9999-999999999999'}},
    {...baseShow,result:{...baseShow.result,taskId:'task_other'}}
  ]) {
    f.mock['worker-start'] = () => realResidualStartFailed('ctx_s1','task_s1','structworker_1',workspace)
    f.mock['worker-release'] = () => realReleasedReply('ctx_s1')
    f.mock['worker-show'] = () => badShow
    assert.throws(()=>f.dev(),/FROZEN/,JSON.stringify(badShow))
    assert.deepEqual(f.calls.map(c=>c[0]),['worker-start','worker-release','worker-show'])
    assert.equal(f.state().audit.some(a=>a.action==='startRetry'),false)
    reset()
  }

  // 4. new-child worktree isolation still rejects folder:<uuid> before worker-release
  execFileSync('git',['init','--quiet',f.cwd])
  f.mock['worker-start'] = () => realResidualStartFailed('ctx_iso','task_iso','structworker_1',workspace)
  assert.throws(()=>f.dev('--worktree','new-child','--repo','id:repo'),/FROZEN.*worktree/i)
  assert.deepEqual(f.calls.map(c=>c[0]),['worker-start'])
})

test('bare antigravity dispatch auto-pins default model and safe high effort and degrades gracefully without catalog',t => {
  const f = setup(t)
  const team = presetProfile('team')
  updateConfig(config => {
    config.collaboration = {version:1,global:{...team,preset:'custom',roles:{...team.roles,dev:'antigravity',research:'antigravity'}},workspaces:{}}
  })
  const live = execute(['dispatch','research','--task','live','--cwd',f.cwd,'--goal','inspect'],f.adapter,{},args => ({
    agent:args[3],
    models:[{id:'gemini-4-neon',isDefault:true,efforts:['low','medium','high','xhigh'],defaultEffort:'xhigh'}]
  })) as Task
  const liveArgs = f.calls.at(-1)!
  assert.equal(flag(liveArgs,'--model'),'gemini-4-neon')
  assert.equal(flag(liveArgs,'--effort'),'high')
  assert.equal(live.model,'gemini-4-neon')
  assert.equal(live.effort,'high')
  assert.equal(live.effortSource,'model-default')

  // Degrade gracefully when catalog throws, returns error, returns models:[], or default model has efforts:[].
  for (const [id,host] of [
    ['throws',()=>{ throw new Error('offline') }],
    ['error',(args:string[])=>({agent:args[3],error:'catalog unavailable',models:[]})],
    ['empty',(args:string[])=>({agent:args[3],models:[]})],
    ['noefforts',(args:string[])=>({agent:args[3],models:[{id:'gemini-4-neon',isDefault:true,efforts:[]}]})]
  ] as const) {
    const task = execute(['dispatch','research','--task',id,'--cwd',f.cwd,'--goal','inspect'],f.adapter,{},host) as Task
    const args = f.calls.at(-1)!
    assert.equal(args.includes('--model'),false,id)
    assert.equal(args.includes('--effort'),false,id)
    assert.equal(task.model,undefined,id)
    assert.equal(task.effort,undefined,id)
    assert.equal(task.effortSource,undefined,id)
  }

  // Non-antigravity (codex/dsh) defaults remain unchanged when unset.
  updateConfig(config => {
    config.collaboration = {version:1,global:presetProfile('team'),workspaces:{}}
  })
  const codexDev = execute(['dispatch','dev','--cwd',f.cwd,'--task','codexdev','--goal','code','--writable','src'],f.adapter,{},args => ({
    agent:args[3],models:[{id:'gpt-6.3-astra',isDefault:true,efforts:['low','medium','high','xhigh']}]
  })) as Task
  const codexArgs = f.calls.at(-1)!
  assert.equal(codexArgs.includes('--model'),false)
  assert.equal(codexArgs.includes('--effort'),false)
  assert.equal(codexDev.model,undefined)
  assert.equal(codexDev.effort,undefined)
})

const openSession = {next:'The worker session was left open.'}
const releaseFailure = {lastError:'Failed to release terminal'}
const conflictingStartSignals = [
  {inputDelivery:'confirmed'}, {cancellation:{requested:true}}, {diagnostics:['Input delivery succeeded.']},
  {isCancelled:true}, {dispatchInputDelivered:true}, {diagnostics:['Worker started executing the input.']}
]
const preInputContradictions = [
  ...conflictingStartSignals,
  {dispatch_input_delivery:'unverified'}, {worker:{messageDeliveryStatus:'confirmed'}},
  {inputDeliveryAtMs:0}, {inputDelivery:{}}, {inputExecution:'confirmed'}, {cancellation:'requested'},
  {metadata:{preambleDelivery:{status:'unknown'}}}, {input:{delivery:'confirmed'}},
  {worker:{cancellation:{requestedAt:0}}}, {metadata:{abort:{requested:true}}},
  {details:{cancel:{isRequested:true}}}, {cancellation:{status:'requested'}},
  {warnings:['The dispatch input delivery was confirmed.']}, {details:{reason:'Message delivery has already succeeded.'}},
  {diagnostics:['Delivery of the preamble completed.']}, {notes:['Input delivery: successful.']},
  {metadata:{is_canceled:true}}, {worker:{wasAborted:true}}, {projection:{isCancellationRequested:true}},
  {worker:{dispatch_input_accepted:true}}, {metadata:{dispatchInputDeliveredAtMs:0}},
  {dispatchInput:{status:'delivered'}}, {details:{isInputDelivered:true}}, {worker:{hasExecuted:true}},
  {warnings:['The agent has already begun processing your prompt.']},
  {details:{reason:'The worker started to execute the dispatch input.'}},
  {diagnostics:['The worker has started executing the input.']},
  {diagnostics:['The worker executed the input.']}, {details:{warnings:['The agent has already processed your prompt.']}},
  {metadata:{reason:'The dispatch input was executed.'}}, {notes:['The worker is executing the message.']},
  {worker:{completed:true}}, {worker:{success:true}}, {projection:{dispatch:{succeeded:true}}},
  {task:{done:true}}, {worker:{complete:true}}, {worker:{ok:true}}, {release:{result:{worker:{success:true}}}},
  {diagnostics:['The worker accepted the input.']}, {details:{warnings:['The host already sent your message.']}},
  {cancelledAt:'2026-12-29T21:30:00Z'}, {metadata:{canceled_at:0}}, {worker:{abortRequestedAtMs:1234}},
  {reason:'Input was delivered to the worker.'}, {inputAcceptedAt:'2026-12-29T21:30:00Z'},
  {metadata:{input_accepted_at:1798579800000}}, {input:{acceptedAt:0}}, {messageSentAtMs:1234},
  {diagnostics:[{note:'The preamble has already been sent.'}]}, {details:{...releaseFailure}},
  {warnings:['Terminal release failed.']},
  {handoffVerified:true}, {inputReceived:true}, {notes:['input_accepted']}, {hints:['Cancelled by user']},
  {subcode:'executing'}, {projection:{execution:{verified:true}}}, {preamble_ack:true}, {turn:{seen:true}},
  {metadata:{prompt:{processed:true}}}, {execDispatched:true}, {send:{customFlag:true}}, {messagePersisted:true},
  {meta:[{extra:'Worker input received before timeout'}]}, {notes:['Already handed to terminal.']},
  {next:{prompt:'Message sent to worker'}}, {diagnostics:[{body:'Preamble delivered earlier'}]},
  {unexpected:'A turn observed after failure'}, {hints:['success']}, {info:{label:'started_fresh'}},
  {deliveryConfirmed:true}, {reason:'handed_to_terminal'}, {code:'executing'}, {warnings:['Cancelled by user']},
  {metadata:{delivery_confirmed:true}}, {send:{confirmed:true}}, {messageConfirmed:true},
  {projection:{reason:' Input-Accepted '}}, {details:[{resultCode:'EXECUTING'}]}, {reason:'delivery_confirmed'},
  {warning:'User aborted the dispatch'}, {warnings:[{text:'Canceled by user'}]},
  {diagnostics:[{reason:'handedToTerminal'}]}, {worker:{executing:true}}
]

test('exhausted 3rd residual startFailed freezes fail-closed when 3rd worker-release fails or 3rd worker-show contradicts',t => {
  const f = setup(t)
  const workspace = 'folder:11111111-2222-3333-4444-555555555555'
  const reset = () => { f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]}); f.calls.length = 0 }

  // 3rd worker-release fails -> must FREEZE!
  let starts = 0
  f.mock['worker-start'] = () => {
    starts++
    return realResidualStartFailed('ctx_rel_' + starts,'task_rel','structworker_' + starts,workspace)
  }
  f.mock['worker-release'] = () => {
    const id = flag(f.calls.at(-1)!,'--dispatch')
    if (id === 'ctx_rel_3') return {ok:false,error:'release denied on final attempt'}
    return realReleasedReply(id)
  }
  f.mock['worker-show'] = () => {
    const id = flag(f.calls.at(-1)!,'--dispatch')
    return realPostReleaseShow(id,'task_rel','structworker_' + id.split('_').at(-1),workspace)
  }
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(starts,3)
  assert.equal(f.state().tasks.dev.status,'FROZEN')
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.equal(f.state().audit.some(a=>a.action==='start-failed-clean'),false)
  reset()

  // 3rd worker-show contradicts (live, stage!=dispatch_input, worktree conflict) -> must FREEZE!
  for (const contradiction of [
    openSession, releaseFailure, ...preInputContradictions,
    {liveness:'live'}, {delivery:'reopened'},
    {stage:'running'}, {inputAccepted:true}, {executed:true}, {started:true}, {inputDelivered:true},
    {delivered:true}, {metadata:{turnObserved:true}}, {released:false}, {terminal:'other'}, {terminal:undefined},
    {liveness:undefined}, {terminalState:undefined}, {failedStage:'settled'},
    {workspace:'folder:99999999-9999-9999-9999-999999999999'}
  ]) {
    starts = 0
    f.mock['worker-start'] = () => {
      starts++
      return realResidualStartFailed('ctx_sh_' + starts,'task_sh','structworker_' + starts,workspace)
    }
    f.mock['worker-release'] = () => realReleasedReply(flag(f.calls.at(-1)!,'--dispatch'))
    f.mock['worker-show'] = () => {
      const id = flag(f.calls.at(-1)!,'--dispatch')
      const base = realPostReleaseShow(id,'task_sh','structworker_' + id.split('_').at(-1),workspace)
      return id === 'ctx_sh_3' ? {...base,result:{...base.result,...contradiction}} : base
    }
    assert.throws(()=>f.dev(),/FROZEN/,JSON.stringify(contradiction))
    assert.equal(starts,3)
    assert.equal(f.state().tasks.dev.status,'FROZEN')
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().audit.some(a=>a.action==='start-failed-clean'),false)
    reset()
  }
})

test('resume and rework clear reservations cleanly without freezing or mutating IDs on exhausted confirmed startFailed',t => {
  const f = setup(t)
  const workspace = 'folder:22222222-3333-4444-5555-666666666666'
  f.mock['worker-start'] = () => ({ok:true,result:{dispatchId:'ctx_orig',taskId:'task_orig',workspace}})
  const dev = f.dev()
  assert.equal(dev.dispatchId,'ctx_orig')
  assert.equal(dev.worktree,'id:' + workspace)

  // 1. resume hits 3x residual startFailed -> releases 3rd, clears reservation, keeps original IDs/worktree, NO freeze
  let resumeStarts = 0
  f.mock['worker-show'] = () => {
    const id = flag(f.calls.at(-1)!,'--dispatch')
    if (id === 'ctx_orig') return realPostReleaseShow('ctx_orig','task_orig','structworker_0',workspace)
    return realPostReleaseShow(id,'task_orig','structworker_' + id.split('_').at(-1),workspace)
  }
  f.mock['worker-release'] = () => realReleasedReply(flag(f.calls.at(-1)!,'--dispatch'))
  f.mock['worker-start'] = () => {
    resumeStarts++
    return realResidualStartFailed('ctx_res_' + resumeStarts,'task_orig','structworker_' + resumeStarts,workspace)
  }
  assert.throws(()=>f.run('resume','dev'),/Confirmed startFailed at dispatch_input after 3 attempts \(released=true, no workspace lock frozen/)
  assert.equal(resumeStarts,3)
  const afterResume = f.state().tasks.dev
  assert.equal(afterResume.status,'active')
  assert.equal(afterResume.operation,undefined)
  assert.equal(afterResume.dispatchId,'ctx_orig')
  assert.equal(afterResume.orcaTaskId,'task_orig')
  assert.equal(afterResume.worktree,'id:' + workspace)
  assert.deepEqual(f.state().frozen,{})
  assert.equal(f.state().audit.filter(a=>a.action==='start-failed-clean').length,1)

  // 2. rework (--fresh, with prior settled worker needing release first) hits 3x residual startFailed -> clean release, NO freeze, unchanged IDs/reworkUsed
  let reworkStarts = 0
  let origReleased = false
  f.mock['worker-show'] = () => {
    const id = flag(f.calls.at(-1)!,'--dispatch')
    if (id === 'ctx_orig') {
      return origReleased
        ? {ok:true,result:{dispatchId:'ctx_orig',taskId:'task_orig',workspace,state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released'}}
        : {ok:true,result:{dispatchId:'ctx_orig',taskId:'task_orig',workspace,...idle}}
    }
    return realPostReleaseShow(id,'task_rw','structworker_' + id.split('_').at(-1),workspace)
  }
  f.mock['worker-release'] = () => {
    const id = flag(f.calls.at(-1)!,'--dispatch')
    if (id === 'ctx_orig') origReleased = true
    return realReleasedReply(id)
  }
  f.mock['worker-start'] = () => {
    reworkStarts++
    return realResidualStartFailed('ctx_rw_' + reworkStarts,'task_rw','structworker_' + reworkStarts,workspace)
  }
  assert.throws(()=>f.run('rework','dev','--fresh','--feedback','retry clean'),/Confirmed startFailed at dispatch_input after 3 attempts \(released=true, no workspace lock frozen/)
  assert.equal(reworkStarts,3)
  assert.equal(origReleased,true)
  const afterRework = f.state().tasks.dev
  assert.equal(afterRework.status,'active')
  assert.equal(afterRework.operation,undefined)
  assert.equal(afterRework.dispatchId,'ctx_orig')
  assert.equal(afterRework.orcaTaskId,'task_orig')
  assert.equal(afterRework.worktree,'id:' + workspace)
  assert.equal(afterRework.reworkUsed,0)
  assert.deepEqual(f.state().frozen,{})
  assert.equal(f.state().audit.filter(a=>a.action==='start-failed-clean').length,2)
})

test('parseReviewVerdict and --report-file reject trailing markdown with explicit fence-at-end guidance',t => {
  const f = setup(t)
  f.dev()
  f.write()
  f.review()
  const trailing = fence('pass') + '\n\nExtra summary prose after closing fence.'
  assert.throws(() => parseReviewVerdict(trailing),
    /Superseded or retracted ORCA_WF_REVIEW_JSON verdict \(trailing text after the closing fence is disallowed; put only the fenced ORCA_WF_REVIEW_JSON block at the end of the reply or --report-file\)/)
  const report = join(f.cwd,'review-trailing.md')
  writeFileSync(report,trailing)
  assert.throws(() => f.run('finish','dev','--report-file',report),
    /Superseded or retracted ORCA_WF_REVIEW_JSON verdict \(trailing text after the closing fence is disallowed; put only the fenced ORCA_WF_REVIEW_JSON block at the end of the reply or --report-file\)/)
})

test('audit: duplicate keys including escaped and nested names never authorize a pass',() => {
  for (const raw of [
    '{"verdict":"fail","verdict":"pass","summary":"ok"}',
    '{"verdict":"pass","summary":"ok","violations":["bad"],"viola\\u0074ions":[]}',
    '{"verdict":"pass","summary":"ok","checks":[{"k":1,"k":2}]}'
  ]) assert.throws(()=>parseReviewVerdict(fence('pass').replace(/^\{.*\}$/m,raw)),/Duplicate key/)
  assert.equal(parseReviewVerdict(fence('pass',{summary:'"verdict": {}, "verdict": ok'}))?.verdict,'pass')
})

test('audit: tool echoes and incomplete final assistant turns cannot pass',() => {
  const text = fence('pass'), tool = {type:'tool-result',output:text}, prose = {type:'text',text}
  const read = (row:object) => extractReviewVerdict([{messages:[{role:'assistant',text,...row}]}])
  for (const row of [{blocks:[tool]},{content:[tool]},{blocks:[tool],text:undefined,content:text},{blocks:[]}]) {
    assert.throws(()=>read(row),/malformed review/)
  }
  for (const reason of ['length','max_tokens','max_output_tokens','content_filter','error','failed','cancelled',
    'canceled','aborted','interrupted','incomplete','truncated','clipped']) {
    for (const key of ['finishReason','finish_reason','stopReason','stop_reason','status','state']) {
      assert.throws(()=>read({[key]:reason}),/report-file/)
      assert.throws(()=>read({blocks:[{...prose,[key]:reason}]}),/report-file/)
    }
  }
  for (const row of [{incomplete:true},{error:'failed'},{content:[{...prose,error:{message:'error'}}]}]) {
    assert.throws(()=>read(row),/report-file/)
  }
  for (const reason of ['stop','end_turn','completed','succeeded','done']) {
    assert.equal(read({blocks:[tool,prose],finishReason:reason}).verdict,'pass')
  }
  assert.equal(extractReviewVerdict([{messages:[{role:'assistant',finishReason:'length'}],nextCursor:'more'},
    {messages:[{role:'assistant',text}]},{messages:[]}]).verdict,'pass')
})

test('audit: same-worktree foreign native task stays audit-only on resume success and error',t => {
  const f = setup(t)
  for (const kind of ['success','error','shadowed','nested-success','nested-error']) {
    const prior = f.dev()
    f.mock['worker-show'] = () => ({...deadWorker,worktree:prior.worktree})
    let n = 0
    f.mock['worker-start'] = () => {
      if (++n === 1 && kind.startsWith('nested')) {
        return {ok:false,result:{...startFailed,dispatchId:'first',taskId:prior.orcaTaskId,worktree:prior.worktree}}
      }
      if (kind === 'shadowed') {
        return {dispatchId:'candidate',taskId:prior.orcaTaskId,worker:{taskId:'foreign_task'},worktree:prior.worktree}
      }
      return kind.endsWith('error') ? realResidualStartFailed('candidate','foreign_task','term',prior.worktree)
        : {dispatchId:'candidate',taskId:'foreign_task',worktree:prior.worktree}
    }
    assert.throws(()=>f.run('resume','dev'),/FROZEN.*candidate/)
    if (kind !== 'shadowed') assert.match(f.state().audit.at(-1)!.reason,/foreign_task/)
    assert.equal(n,kind.startsWith('nested') ? 2 : 1)
    const {tasks:{dev},locks,audit} = f.state()
    assert.deepEqual([dev.dispatchId,dev.orcaTaskId,dev.worktree],[prior.dispatchId,prior.orcaTaskId,prior.worktree])
    assert.equal(dev.previousDispatchIds,undefined)
    assert.equal(locks[f.cwd],'dev')
    assert.equal(audit.at(-1)?.action,'freeze')
    assert.equal(f.calls.some(a=>a[0]==='worker-release'),false)
    delete f.mock['worker-start']
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
  }
})

const releaseWarning = 'The worker terminal remains open. Run orca orchestration worker-release --dispatch d3.'

test('audit: a release process action must confirm closure even alongside a released state',() => {
  const receipt = realReleasedReply('d')
  for (const processAction of ['failed','unverified','retained','release_pending','unknown_action',null,{},['closed_agent_terminal']]) {
    for (const extra of [{processAction},{projection:{processAction}},{release:{result:{process_action:processAction}}}]) {
      assert.throws(()=>requireRelease({ok:true,result:{...receipt.result,...extra}},{dispatchId:'d'}),/worker-release/,JSON.stringify(extra))
    }
  }
  assert.doesNotThrow(()=>requireRelease(receipt,{dispatchId:'d'},'term'))
  assert.doesNotThrow(()=>requireRelease({ok:true,result:{state:'already_released',processAction:'already_released'}},{dispatchId:'d'}))
})

test('audit: final cleanup requires positive release evidence for the exact terminal',t => {
  const f = setup(t), workspace = 'folder:abc'
  for (const bad of [{},{state:'failed'},{status:'unverified'},{released:false,state:'released'},
    {state:'released',worker:{completed:true,success:true}}, {state:'released',processAction:'failed'},
    {state:'released',phase:'success'}, {state:'released',stage:'completed'},
    ...preInputContradictions.map(extra=>({state:'released',...extra})),
    {state:'released',...openSession},{state:'released',...releaseFailure},
    {released:true,metadata:{warnings:['The terminal has been left open.']}},
    {released:true,diagnostics:[{message:'Could not release the terminal.'}]},
    {state:'released',next:releaseWarning},{released:true,diagnostics:[{message:'The terminal is still open.'}]},
    {state:'released',release:{result:{next:['orca','orchestration','worker-release']}}},
    {state:'released',delivery:'reopened'},{state:'released',outcome:'failed'},{state:'released',verified:false},{released:true,confirmed:false},
    {state:'released',outcome:{kind:'denied'}},{released:true,projection:{outcome:'unconfirmed'}},
    {released:true,outcome:{kind:'success',worker:'failed'}},{state:'released',deliveryStatus:'sent'},
    {state:'released',completed:false},{state:'released',unverified:true},{released:true,outcome:'unknown_status'},
    {state:'released',status:'unverified'},{state:'released',terminal:'other'},{worker:{state:'failed'},release:{released:true}}]) {
    let n = 0
    f.mock['worker-start'] = () => realResidualStartFailed('d'+ ++n,'native','term',workspace)
    f.mock['worker-release'] = () => n === 3 ? {ok:true,result:bad} : realReleasedReply('d'+n)
    f.mock['worker-show'] = () => realPostReleaseShow('d'+n,'native','term',workspace)
    assert.throws(()=>f.dev(),/FROZEN/,JSON.stringify(bad))
    assert.equal(n,3)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.calls.at(-1)?.[0],'worker-release')
    assert.equal(f.state().audit.some(row=>row.action==='start-failed-clean'),false)
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
  }
  for (const good of [{status:'already_released'},{releaseState:'alreadyreleased'},{terminalState:'cleaned'},{released:true},
    {state:'released',success:true,completed:true},{state:'released',release:{result:{success:true,completed:true}}},
    {state:'released',verified:true,outcome:'success'},{released:true,confirmed:true,outcome:{kind:'released'}}]) {
    assert.doesNotThrow(()=>requireRelease({ok:true,result:good},{dispatchId:'d'},'term'))
  }
})

test('audit: conflicting cleanup evidence cannot prove release, exit or a safe retry',() => {
  for (const bad of [openSession,releaseFailure,{next:releaseWarning},{diagnostics:[{message:'The terminal remains open.'}]},
    {projection:{next:{command:'orca orchestration worker-release'}}},{settled:false},{worker:{settled:false}}]) {
    const released = {...bad,ok:true,result:{state:'released',settled:true}}
    const shown = {...bad,ok:true,result:{...startFailed,settled:true}}
    assert.throws(()=>requireRelease(released,{dispatchId:'d'}),/worker-release/,JSON.stringify(bad))
    assert.equal(exitConfirmed(released,startFailed),false)
    assert.equal(exitConfirmed({},shown),false)
    assert.equal(retryConfirmed(shown),false)
    assert.equal(isSettledReclaimable({alreadySettled:true},shown),false)
    assert.equal(isRetryableStartFailed({...shown,ok:false}),false)
    assert.equal(reviewSettled(shown),false)
  }
  const echo = {spec:'Test worker-release',lastAssistantMessage:releaseWarning,body:releaseFailure.lastError,
    worktreePath:join(process.cwd(),'failed-to-release-terminal')}
  assert.doesNotThrow(()=>requireRelease({...echo,state:'released',settled:true},{dispatchId:'d'}))
  assert.equal(retryConfirmed({...echo,...startFailed,settled:true}),true)
  assert.equal(isSettledReclaimable({},{...idle,next:releaseWarning}),true)
  for (const closure of [{released:true},{status:'cleaned'},{releaseState:'already_released'},{release:{released:true}}]) {
    assert.equal(isSettledReclaimable({alreadySettled:true,next:releaseWarning,...closure},idle),false)
  }
})

const openWorkerWarning = 'This worker session is open. Run orca orchestration worker-release to close this terminal.'

test('audit: release command in an echoed request or workspace path is not a cleanup instruction',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  const echo = {spec:'Improve worker-release diagnostics',worktreePath:join(f.cwd,'fix-worker-release')}
  for (const extra of [echo,{...echo,diagnostics:[{command:'orca orchestration worker-release'}]}]) {
    const response = {ok:false,result:{...startFailed,...extra}}
    f.write('orchestration','console.log(JSON.stringify('+JSON.stringify(response)+'));process.exitCode=1')
    assert.throws(()=>orca(['worker-start'],f.cwd),error => {
      assert.equal(isRetryableStartFailed(error),extra===echo)
      return true
    })
  }
})

for (const signal of conflictingStartSignals) {
  test('audit: no launch retry or residual release after ' + JSON.stringify(signal),t => {
    const f = setup(t)
    for (const residual of [false,true]) {
      let starts = 0
      f.mock['worker-start'] = () => {
        const dispatchId = 'd' + ++starts
        const failed = residual ? realResidualStartFailed(dispatchId,'native','term','folder:abc').result
          : {...startFailed,started:false,dispatchId,taskId:'native',worktreePath:f.cwd}
        return {ok:false,result:{...failed,...signal}}
      }
      f.mock['worker-release'] = () => realReleasedReply('d'+starts)
      f.mock['worker-show'] = () => realPostReleaseShow('d'+starts,'native','term','folder:abc')
      assert.throws(()=>f.dev(),/FROZEN/)
      assert.deepEqual(f.calls.map(a=>a[0]),['worker-start'])
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.equal(f.state().audit.some(a=>['startRetry','start-failed-clean'].includes(a.action)),false)
      f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
      f.calls.length = 0
    }
  })
}

test('audit: started false cannot clear a lock with conflicting stage, missing exit or open session',t => {
  const f = setup(t)
  for (const bad of [{stage:'executing'},{stage:'input_accepted'},{next:'worker-release --dispatch later'},
    {phase:'executing'},{phase:'unrecognized'},{worker:{phase:'input_accepted'}},{projection:{phase:{kind:'processing'}}},
    {phase:[]},{status:'processing'},{outcome:'unknown_future_value'},{activity:'executing'},
    {deliveryStatus:'ambiguous'},{sendOutcome:'uncertain'},{message_state:'processing'},
    {next:'orca orchestration worker-release --environment local --dispatch d'},
    {next:openWorkerWarning},{next:'Run orca orchestration worker-release to clean up.'},
    {details:{warnings:['The worker session is still open.']}},{diagnostics:['Worker terminal remains open']},
    {diagnostics:['The worker session is still running.']},{details:{warnings:['The terminal remains active.']}},
    {next:'Worker session is still live.'},
    {next:['orca','orchestration','worker-release','--environment','local','--dispatch','d']},
    {deliveryStatus:'sent'},{send_status:'handed_to_terminal'},
    {diagnostics:[{message:'orca orchestration worker-release --json --environment=local\n --dispatch=d'}]},
    {details:{next:'worker-release --on "my server" --dispatch d --json'}},
    {diagnostics:['This start left a worker session open']},{released:false},{liveness:undefined},{terminalState:undefined}]) {
    f.mock['worker-start'] = () => ({ok:false,result:{...startFailed,started:false,dispatchId:'d'+f.calls.length,taskId:'t',worktreePath:f.cwd,...bad}})
    assert.throws(()=>f.dev(),/FROZEN/,JSON.stringify(bad))
    assert.equal(f.calls.length,1)
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().audit.some(row=>['startRetry','start-failed-clean'].includes(row.action)),false)
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
    f.calls.length = 0
  }
})

for (const wrapper of ['details','cause','errors','diagnostics']) {
  test('audit: hidden terminal in ' + wrapper + ' requires scoped release and exit proof',t => {
    const f = setup(t)
    for (const proof of [{},{liveness:'exited'},{terminalState:'released'}]) {
      const hidden = {terminal:'still-open',...(Object.keys(proof).length ? startFailed : {})}
      f.mock['worker-start'] = () => ({ok:false,result:{started:false,state:'failed',failedStage:'dispatch_input',
        ...proof,[wrapper]:wrapper==='errors' ? [hidden] : hidden}})
      assert.throws(()=>f.dev(),/FROZEN/)
      assert.deepEqual(f.calls.map(a=>a[0]),['worker-start'])
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.equal(f.state().audit.some(a=>['startRetry','start-failed-clean'].includes(a.action)),false)
      f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
      f.calls.length=0
    }
  })
}

test('audit: preflight refusal cannot erase a hidden worker terminal',t => {
  const f = setup(t)
  f.mock['worker-start'] = () => ({ok:false,error:{code:'invalid_argument',details:{terminal:'left-open'}}})
  assert.throws(()=>f.dev(),/FROZEN/)
  assert.equal(f.state().locks[f.cwd],'dev')
  assert.deepEqual(f.calls.map(a=>a[0]),['worker-start'])
})

test('audit: real validation errors distinguish preflight from contradictory launch evidence',t => {
  const f = setup(t)
  process.env.ORCA_CLI_COMMAND = process.execPath
  f.mock['worker-start'] = () => orca(f.calls.at(-1)!,f.cwd)
  for (const result of [{stage:'preflight',started:false},{stage:'executing',started:false,executed:true},
    {next:'This start left a worker session open'}, {...startFailed,terminal:'one',worker:{terminal:'two'}}]) {
    const response = {ok:false,error:{code:'invalid_argument'},result}
    f.write('orchestration','console.log(JSON.stringify('+JSON.stringify(response)+'));process.exitCode=1')
    if (result.stage==='preflight') {
      assert.throws(()=>f.dev(),/invalid_argument/)
      assert.deepEqual(f.state().locks,{})
    } else {
      assert.throws(()=>f.dev(),/FROZEN/)
      assert.equal(f.state().locks[f.cwd],'dev')
    }
    assert.deepEqual(f.calls.map(a=>a[0]),['worker-start'])
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
    f.calls.length=0
  }
})

for (const contradiction of [
  ...conflictingStartSignals,
  {stage:'executing',executed:true}, {stage:'executing'}, {executed:true},
  {next:'orca orchestration worker-release --dispatch d'}, {diagnostics:['This start left a worker session open']},
  {next:openWorkerWarning}, {next:{command:'orca orchestration worker-release'}}, {cause:{aborted:true}}, {projection:{code:'sent'}},
  {worker:{settled:false}}, {details:{settled:false}}, {next:'The terminal remains open.'},
  {cause:{next:['worker-release','--dispatch','d']}}, {details:{input_accepted:true}}, {turnObserved:true},
  {released:false}, {residualResources:['terminal d']}, {messageSent:true}, {send:{result:'sent'}},
  {failedStage:'input_accepted'}, {state:'executing'}, {phase:'running'}, {deliveryStatus:'unknown_future_value'}
]) {
  test('audit: invalid_argument cannot override ' + JSON.stringify(contradiction),t => {
    const f = setup(t)
    const result = {started:false,...contradiction}
    for (const reply of [{ok:false,code:'invalid_argument',...result},
      {ok:false,error:{code:'invalid_argument'},result}]) {
      f.mock['worker-start'] = () => reply
      assert.throws(()=>f.dev(),/FROZEN/)
      assert.deepEqual(f.calls.map(a=>a[0]),['worker-start'])
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.equal(f.state().audit.some(a=>['startRetry','start-failed-clean'].includes(a.action)),false)
      f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
      f.calls.length=0
    }
  })
}

test('audit: clean failure binds all terminal handles before retry',t => {
  const f = setup(t)
  const clean = {...startFailed,started:false,terminal:'one'}
  assert.equal(isRetryableStartFailed({...clean,worker:{terminal:'one'}}),true)
  for (const conflict of [{worker:{terminal:'two'}},{cause:{terminal:'two'}},{terminalHandle:'two'},
    {projection:{terminal_handle:'two'}},{details:[{terminal:'two'}]},{worker:{terminal:' one'}},
    {worker:{terminal:['one','two']}},{worker:{terminal:{handle:'two'}}}]) {
    f.mock['worker-start'] = () => ({ok:false,result:{...clean,dispatchId:'d'+f.calls.length,taskId:'native',
      worktreePath:f.cwd,...conflict}})
    assert.throws(()=>f.dev(),/FROZEN/,JSON.stringify(conflict))
    assert.deepEqual(f.calls.map(a=>a[0]),['worker-start'])
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().audit.some(a=>['startRetry','start-failed-clean'].includes(a.action)),false)
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
    f.calls.length=0
  }
})

test('audit: startup accepts only consistent pre-input lifecycle and delivery evidence',() => {
  const residual = realResidualStartFailed('candidate','native','terminal','folder:abc')
  const clean = {...startFailed,started:false,phase:'dispatch_input',deliveryStatus:'not_delivered'}
  assert.equal(isRetryableStartFailed(clean),true)
  const negative = {isCancelled:false,dispatchInputDelivered:false,dispatch_input_accepted_at:null,
    cancellation:{requested:false,requestedAt:null},inputDelivery:'not_delivered',
    messageDeliveryStatus:'unsent',lastAssistantMessage:'Input delivery succeeded.',
    dispatchInput:{delivered:false,status:'not_delivered'},spec:'Worker started executing the input.',
    diagnostics:['Worker never started executing the input.', 'The agent has not begun processing your prompt.',
      'Input delivery failed.', 'Input delivery was not confirmed.', 'Delivery of the message never succeeded.']}
  assert.equal(isRetryableStartFailed({...clean,...negative}),true)
  assert.equal(isReleasableStartFailed({...residual,...negative}),true)
  assert.equal(isRetryableStartFailed({...clean,inputAcceptedAt:null,notes:['Input has not been delivered.'],
    spec:'Input was delivered to the worker.',lastAssistantMessage:releaseFailure.lastError}),true)
  assert.equal(isRetryableStartFailed({...clean,deliveryConfirmed:false,reason:'not_delivered',
    warnings:['Input was not delivered'],spec:'Cancelled by user',lastAssistantMessage:'executing'}),true)
  assert.equal(isRetryableStartFailed({...clean,aborted:false,stop:{result:'stopped'}}),true)
  assert.equal(isRetryableStartFailed({...clean,cancelledAt:null,canceled_at:null,
    diagnostics:['The worker never accepted the input.', 'The worker session is no longer running.',
      'The worker never executed the input.', 'The message was not processed.'],
    spec:'The worker executed the input.',lastAssistantMessage:'The worker session is still running.'}),true)
  assert.equal(isRetryableStartFailed({...clean,handoffVerified:false,inputReceived:false,
    preambleNotDelivered:true,send:{unsent:true},executionFailed:true,promptRejected:true,
    spec:'Turn observed',lastAssistantMessage:'Cancelled by user',conversationName:'input_accepted',
    worktreePath:join(process.cwd(),'message-sent'),argv:['executing']}),true)
  assert.equal(isReleasableStartFailed({...residual,phase:'dispatch_input',sendOutcome:'unsent'}),true)
  for (const bad of [...preInputContradictions,{phase:'executing'},{phase:'other'},{phase:null},{metadata:{lifecycle:'processing'}},
    {settled:false},{diagnostics:[{settled:false}]},
    {code:'sent'},{aborted:true},{metadata:{code:'journaled'}},{details:{abort_requested:true}},
    {send:{result:'sent'}},{messageSent:true},{message:{code:'recorded'}},{deliveryAccepted:true},
    {error:'cancelled'},{cause:{message:'User canceled the dispatch'}},{details:{failureKind:'executionFailed'}},
    {sendOutcome:'in_flight'},{deliveryStatus:'ambiguous'},{message_status:[]},{sendState:{kind:'unknown'}},
    {delivery_status:false},{projection:{send_outcome:'new_status'}},{turn_observed:true}]) {
    assert.equal(isRetryableStartFailed({...clean,...bad}),false,JSON.stringify(bad))
    assert.equal(isReleasableStartFailed({...residual,...bad}),false,JSON.stringify(bad))
  }
})

test('audit: review may never release a parent or retired worker, including on attempt three',t => {
  const f = setup(t)
  for (const kind of ['parent','native','history','retiredTask','final','lease']) {
    const dev = f.dev()
    f.edit(s=>{s.tasks.dev.previousDispatchIds=['old'];s.tasks.dev.previousOrcaTaskIds=['oldTask']})
    let n = 0
    f.mock['worker-start'] = () => {
      n++
      if (kind==='lease') f.edit(s=>{s.tasks.dev.rev=88})
      return realResidualStartFailed(kind==='parent'||n===3 ? dev.dispatchId : kind==='history' ? 'old' : 'r'+n,
        kind==='native' ? dev.orcaTaskId : kind==='retiredTask' ? 'oldTask' : 'review','term',dev.worktree)
    }
    f.mock['worker-release'] = () => realReleasedReply('r'+n)
    f.mock['worker-show'] = () => realPostReleaseShow('r'+n,'review','term',dev.worktree)
    assert.throws(()=>f.review(),/FROZEN/)
    assert.deepEqual(f.calls.filter(a=>a[0]==='worker-release').map(a=>flag(a,'--dispatch')),kind==='final'?['r1','r2']:[],kind)
    delete f.mock['worker-start']
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
    f.calls.length = 0
  }
})

test('audit: stop cannot target a worker claimed by another task',t => {
  const f = setup(t)
  const dev = f.dev()
  f.edit(s=>{s.tasks.other = {...dev,id:'other',role:'research',dispatchId:'other',orcaTaskId:'otherTask',previousDispatchIds:[dev.dispatchId]}})
  assert.throws(()=>f.run('stop','dev'),/FROZEN.*already belongs/)
  assert.deepEqual(f.calls.map(a=>a[0]),['worker-start'])
  assert.equal(f.state().locks[f.cwd],'dev')
})

for (const action of ['fresh rework','stop']) {
  test('audit: ' + action + ' rechecks current worker ownership before release',t => {
    const f = setup(t)
    for (const field of ['previousDispatchIds','previousOrcaTaskIds','dispatchId','orcaTaskId']) {
      const dev = f.dev()
      f.mock['worker-show'] = () => {
        f.edit(s=>{
          const other = {...dev,id:'other',role:'research' as const,status:'completed' as const,
            dispatchId:'otherDispatch',orcaTaskId:'otherTask'}
          s.tasks.other = {...other,[field]:field.startsWith('previous')
            ? [field==='previousDispatchIds' ? dev.dispatchId : dev.orcaTaskId]
            : field==='dispatchId' ? dev.dispatchId : dev.orcaTaskId}
        })
        return {...stopEvidence(dev),...idle}
      }
      assert.throws(()=>action==='stop' ? f.run('stop','dev') : f.retry('--fresh'),/FROZEN.*(already belongs|State changed)/,field)
      assert.equal(f.calls.at(-1)?.[0],'worker-show')
      assert.equal(f.calls.some(a=>a[0]==='worker-release'),false)
      assert.equal(f.state().locks[f.cwd],'dev')
      assert.equal(f.state().tasks.dev.reworkUsed,0)
      f.edit(s=>{s.tasks={};s.frozen={};s.locks={}})
      f.calls.length=0
    }
  })
}

test('audit: a stopped parent prevents sub-research resume before any host call',t => {
  const f = setup(t)
  f.dev()
  const sub = f.run('dispatch','sub-research','--parent-task','dev','--goal','read')
  f.edit(s=>{s.tasks.dev.status='stopped'})
  const n = f.calls.length
  assert.throws(()=>f.run('resume',sub.id),/active dev|parent/)
  assert.equal(f.calls.length,n)
})

test('audit: reopen cleanup proves ownership before release and preserves the dev on success or ambiguity',t => {
  const f = setup(t)
  for (const kind of ['clean','thrown','hint','foreign','old','sameTask','sameDispatch','wrongTree','conflict','accepted',
    'sent','handed','recorded','nestedSend','preSent','preHanded','preExited','preNestedExit','preReleased','preStatus','preOutcome',
    'preTerminal','preParent','preStage','preTree','preOwner','preExecuted','release','releaseSent','postSent',
    'postTerminal','postExecuted','postLive','postTree','cancelled']) {
    const dev = f.dev()
    f.edit(s=>{s.tasks.dev.previousDispatchIds=['old']})
    const dispatchId = kind==='sameDispatch' ? dev.dispatchId : kind==='old' ? 'old' : 'reopen'
    const taskId = kind==='sameTask' ? dev.orcaTaskId : 'newTask'
    const base = realResidualStartFailed(dispatchId,taskId,'reopened-terminal',dev.worktree)
    const result = {...base.result,delivery:'reopened',followUpOf:dev.dispatchId}
    const overrides:Record<string,object> = {
      sent:{deliveryStatus:'sent'},handed:{deliveryStatus:'handed_to_terminal'},
      recorded:{message_state:'recorded'},nestedSend:{metadata:{sendOutcome:['journaled']}},
      hint:{failedStage:undefined,state:undefined},foreign:{followUpOf:'other'},wrongTree:{workspace:'folder:wrong'},
      conflict:{projection:{followUpOf:'other'}},accepted:{inputAccepted:true},cancelled:{cancelled:true}
    }
    f.mock.send = () => {
      const failure = {ok:false,result:{...result,...overrides[kind]}}
      if (kind==='thrown') throw Object.assign(new Error('startFailed'),{payload:failure})
      return failure
    }
    let released = false
    f.mock['worker-show'] = () => {
      const requested = flag(f.calls.at(-1)!,'--dispatch')
      if (requested === dev.dispatchId) {
        return {ok:true,result:{dispatchId:dev.dispatchId,taskId:dev.orcaTaskId,state:'succeeded',stage:'settled',
          liveness:'exited',terminalState:'released',workspace:dev.worktree}}
      }
      if (kind === 'preOwner') f.edit(s=>{s.tasks.dev.previousOrcaTaskIds=[taskId]})
      const after = realPostReleaseShow(dispatchId,taskId,result.terminal,dev.worktree).result
      const pre = {dispatchId,taskId,terminal:result.terminal,state:'failed',stage:'dispatch_input',workspace:dev.worktree,liveness:'live'}
      const changes:Record<string,object> = {
        preSent:{deliveryStatus:'sent'},preHanded:{projection:{delivery_status:'handed-to-terminal'}},
        preExited:{exited:true},preNestedExit:{worker:{exited:true}},preReleased:{released:true},preStatus:{status:'exited'},
        preOutcome:{outcome:{kind:'exited'}},postSent:{deliveryStatus:'sent'},
        preExecuted:{inputDelivered:true},preTerminal:{terminal:'other'},preParent:{followUpOf:'other'},preStage:{stage:'executing'},preTree:{workspace:'folder:other'},
        postTerminal:{terminal:'other'},postExecuted:{executed:true},postLive:{liveness:'live'},postTree:{workspace:'folder:other'}
      }
      return {ok:true,result:{...(released ? after : pre),followUpOf:dev.dispatchId,...(kind.startsWith(released ? 'post' : 'pre') ? changes[kind] : {})}}
    }
    f.mock['worker-release'] = () => {
      released = true
      if (kind==='releaseSent') return {...realReleasedReply(dispatchId),deliveryStatus:'sent'}
      return kind==='release' ? {ok:true,result:{}} : realReleasedReply(dispatchId)
    }
    if (kind==='clean'||kind==='thrown') {
      const recovered = f.retry()
      assert.equal(recovered.reworkMode,'fresh')
      assert.equal(recovered.freshReason,'reopen_start_failed')
      assert.deepEqual(f.calls.slice(1).map(a=>a[0]),['worker-show','send','worker-show','worker-release','worker-show','worker-show','worker-show','worker-start'])
      assert.deepEqual(f.state().frozen,{})
      assert.equal(f.state().audit.some(row=>row.action==='reopen-start-failed-fallback'),true)
      const current = f.state().tasks.dev
      assert.equal(current.operation,undefined)
      assert.notEqual(current.dispatchId,dev.dispatchId)
      assert.equal(current.reworkUsed,1)
    } else {
      assert.throws(()=>f.retry(),/FROZEN/,kind)
      assert.equal(released,kind.startsWith('release')||kind.startsWith('post'),kind)
      assert.equal(f.state().audit.some(row=>row.action==='start-failed-clean'),false)
      assert.equal(f.state().tasks.dev.status,'FROZEN')
      const current = f.state().tasks.dev
      assert.deepEqual([current.operation,current.dispatchId,current.orcaTaskId,current.worktree,current.reworkUsed],
        [undefined,dev.dispatchId,dev.orcaTaskId,dev.worktree,0])
    }
    assert.equal(f.state().locks[f.cwd],'dev')
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
    f.calls.length=0
  }
})

for (const step of ['send','pre-show','release','post-show'] as const) {
  test('audit: ambiguous reopen evidence freezes at ' + step,t => {
    const f = setup(t)
    const order = ['send','worker-show','worker-release','worker-show']
    const stop = ['send','pre-show','release','post-show'].indexOf(step) + 1
    const contradictions = [
      ...preInputContradictions,
      ...(step==='release' ? [{processAction:'failed'},{projection:{processAction:'unverified'}}] : []),
      {settled:false}, {worker:{settled:false}}, {projection:{settled:false}}, {diagnostics:[{settled:false}]},
      ...(step==='pre-show' ? [{code:'active'},{projection:{reason:'unverifiable'}}] : []),
      ...(step==='release' || step==='post-show' ? [openSession,releaseFailure,{next:releaseWarning},{details:{next:'Terminal remains open.'}}] : []),
      {code:'sent'}, {aborted:true}, {metadata:{code:' HANDED_TO_TERMINAL '}}, {code:['failed','queued']},
      {projection:{resultCode:'recorded'}}, {cause:{aborted:true}}, {interrupt_requested:true}, {sendAborted:true},
      {send:{result:'sent'}}, {messageSent:true}, {message_sent:true}, {deliveryAccepted:true},
      {send:{verdict:'recorded'}}, {message:{result:'journaled'}}, {metadata:{send:{code:'accepted'}}},
      {projection:{message:{result:'unrecognized'}}}, {send:{result:['unsent','sent']}},
      {messageDelivered:true}, {sendSucceeded:true}, {send:{success:true}}, {terminalHandle:'foreign'},
      {error:'cancelled'}, {cause:{error:'canceled'}}, {diagnostics:[{message:'User canceled the dispatch'}]},
      {failureKind:'executionFailed'}, {stopReason:'completed'}, {failedStage:'executing'},
      {worker:{failure_kind:'execution_failed'}}, {projection:{stop_reason:'completed'}}, {details:{failed_stage:'running'}},
      {deliveryStatus:'ambiguous'}, {sendOutcome:'unknown'}, {message_state:'new_status'},
      {metadata:{delivery_outcome:'uncertain'}}, {projection:{sendStatus:['not_delivered','ambiguous']}},
      {deliveryStatus:null}, {sendOutcome:{}}, {send_result:'not_known'}, {phase:'executing'}, {phase:'new_phase'}
    ]
    for (const bad of contradictions) {
      const dev = f.dev()
      const failed = realResidualStartFailed('reopen','fresh','term',dev.worktree)
      const show = realPostReleaseShow('reopen','fresh','term',dev.worktree)
      const pre = {...show.result,followUpOf:dev.dispatchId,terminalState:'reclaimable',liveness:'live'}
      const add = (at:string) => step===at ? bad : {}
      f.mock.send = () => ({ok:false,result:{...failed.result,delivery:'reopened',followUpOf:dev.dispatchId,...add('send')}})
      f.mock['worker-show'] = () => flag(f.calls.at(-1)!,'--dispatch')===dev.dispatchId ? idle : f.calls.at(-2)?.[0]==='worker-release'
        ? {...show,...add('post-show')} : {ok:true,result:{...pre,...add('pre-show')}}
      f.mock['worker-release'] = () => ({...realReleasedReply('reopen'),...add('release')})
      assert.throws(()=>f.retry(),/FROZEN/,JSON.stringify(bad))
      assert.deepEqual(f.calls.slice(1).map(a=>a[0]),['worker-show',...order.slice(0,stop)])
      const {tasks:{dev:current},locks,audit} = f.state()
      assert.deepEqual([current.status,current.dispatchId,current.orcaTaskId,current.reworkUsed,locks[f.cwd]],
        ['FROZEN',dev.dispatchId,dev.orcaTaskId,0,'dev'])
      assert.equal(audit.some(row=>row.action==='start-failed-clean'),false)
      f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
      f.calls.length=0
    }
  })
}

test('audit: reopen cannot release a terminal already reported closed by the send',t => {
  const f = setup(t)
  for (const claims of [{released:true,exited:true},{exited:true},{released:true},{liveness:'exited'},
    {terminalState:'released'},{metadata:{releaseState:'released'}},{worker:{exited:true}},{live:false},
    {terminalReleased:true},{worker:{terminal_exited:true}},
    {release:{status:'released'}},{cleanup:{result:{released:true}}}]) {
    const dev = f.dev()
    const failed = realResidualStartFailed('reopen','fresh','term',dev.worktree)
    f.mock.send = () => ({ok:false,result:{...failed.result,delivery:'reopened',followUpOf:dev.dispatchId,...claims}})
    f.mock['worker-show'] = () => flag(f.calls.at(-1)!,'--dispatch')===dev.dispatchId ? idle : f.calls.at(-2)?.[0]==='worker-release'
      ? realPostReleaseShow('reopen','fresh','term',dev.worktree)
      : {dispatchId:'reopen',taskId:'fresh',terminal:'term',state:'failed',stage:'dispatch_input',
        workspace:dev.worktree,followUpOf:dev.dispatchId,liveness:'live'}
    assert.throws(()=>f.retry(),/FROZEN/,JSON.stringify(claims))
    assert.deepEqual(f.calls.slice(1).map(a=>a[0]),['worker-show','send'])
    assert.equal(f.state().locks[f.cwd],'dev')
    assert.equal(f.state().audit.some(row=>row.action==='start-failed-clean'),false)
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
    f.calls.length=0
  }
})

test('audit: real failed send retains outer delivery evidence alongside the reopened result',t => {
  const send = {stdout:'',status:1}
  const f = setup(t,send)
  process.env.ORCA_CLI_COMMAND = 'fixture-orca'
  for (const outer of [{aborted:true},{code:'sent'},{deliveryStatus:'ambiguous'},{send:{result:'sent'}},{messageSent:true},
    {deliveryStatus:'not_delivered',send:{result:'unsent'},messageSent:false,aborted:false,code:'start_failed'}]) {
    const dev = f.dev()
    const failed = realResidualStartFailed('reopen','fresh','term',dev.worktree)
    send.stdout = JSON.stringify({ok:false,...outer,result:{...failed.result,
      delivery:'reopened',followUpOf:dev.dispatchId,deliveryStatus:'not_delivered'}})
    f.mock.send = () => orca(f.calls.at(-1)!,f.cwd)
    f.mock['worker-show'] = () => {
      if (flag(f.calls.at(-1)!,'--dispatch') === dev.dispatchId) {
        return {ok:true,result:{dispatchId:dev.dispatchId,taskId:dev.orcaTaskId,state:'succeeded',stage:'settled',
          liveness:'exited',terminalState:'released',workspace:dev.worktree}}
      }
      return f.calls.at(-2)?.[0]==='worker-release'
        ? realPostReleaseShow('reopen','fresh','term',dev.worktree)
        : {dispatchId:'reopen',taskId:'fresh',terminal:'term',state:'failed',stage:'dispatch_input',phase:'dispatch_input',
          workspace:dev.worktree,followUpOf:dev.dispatchId,delivery:'reopened',liveness:{verdict:'live'},exited:false,settled:true,
          next:'Run worker-release to close the terminal.',sendOutcome:'unsent'}
    }
    if (outer.deliveryStatus!=='not_delivered') {
      assert.throws(()=>f.retry(),/FROZEN/)
      assert.deepEqual(f.calls.slice(1).map(a=>a[0]),['worker-show','send'])
    } else {
      const recovered = f.retry()
      assert.equal(recovered.reworkMode,'fresh')
      assert.equal(recovered.freshReason,'reopen_start_failed')
      assert.equal(f.state().audit.some(row=>row.action==='reopen-start-failed-fallback'),true)
      assert.deepEqual(f.calls.slice(1).map(a=>a[0]),['worker-show','send','worker-show','worker-release','worker-show','worker-show','worker-show','worker-start'])
    }
    assert.equal(f.state().locks[f.cwd],'dev')
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
    f.calls.length=0
  }
})

test('audit: Antigravity warms once after verification, ignores catalog failure and rechecks the lease',t => {
  const f = setup(t)
  const log = join(f.root,'order')
  process.env.ORCA_CLI_COMMAND = process.execPath
  const record = 'const fs = process.getBuiltinModule("node:fs"); const log = ' + JSON.stringify(log) + ';'
  f.write('agent',record + ' fs.appendFileSync(log,"warm "); process.exitCode=1')
  f.write('orchestration',[
    record,
    'const op=process.argv[2]; fs.appendFileSync(log,op+" ")',
    'const reply=op==="worker-show" ? ' + JSON.stringify(idle) + ' : {dispatchId:"review",taskId:"rt",worktreePath:process.cwd()}',
    'console.log(JSON.stringify({ok:true,result:reply}))'
  ].join('\n'))
  const preset = presetProfile('team')
  updateConfig(config => {
    config.collaboration = {version:1,global:{...preset,preset:'custom',roles:{...preset.roles,review:'antigravity'}},workspaces:{}}
  })
  f.dev('--verify-cmd',f.verify('fs.appendFileSync(' + JSON.stringify(log) + ',"verify ")'))
  f.write()
  const host:typeof orcaCli = args=>({agent:args[3],models:[]})
  execute(['dispatch','review','--dev-task','dev'],orca,{},host)
  assert.match(readFileSync(log,'utf8'),/verify warm worker-start $/)
  assert.equal(f.state().audit.some(row=>row.action==='startRetry'),false)
  f.edit(s=>{s.tasks={};s.locks={}})
  f.write('agent',record + ' fs.appendFileSync(log,"warm "); const file=' + JSON.stringify(f.file) +
    '; const state=JSON.parse(fs.readFileSync(file));state.tasks.dev.rev=123;fs.writeFileSync(file,JSON.stringify(state))')
  const team = presetProfile('team')
  updateConfig(config => {
    config.collaboration = {version:1,global:{...team,preset:'custom',roles:{...team.roles,dev:'antigravity'}},workspaces:{}}
  })
  assert.throws(()=>execute(['dispatch','dev','--cwd',f.cwd,'--task','dev','--goal','guard','--writable','src'],orca,{},host),/changed/)
  assert.match(readFileSync(log,'utf8'),/worker-start warm $/)
})

test('audit: supported explicit xhigh survives safe automatic effort selection',t => {
  const f = setup(t)
  const result = execute(['dispatch','dev','--cwd',f.cwd,'--task','dev','--goal','choice','--writable','src',
    '--model','fixture-model','--effort','xhigh'],f.adapter,{},args =>
    ({agent:args[3],models:[{id:'fixture-model',efforts:['xhigh','medium']}]})) as Task
  assert.equal(result.effort,'xhigh')
  assert.equal(flag(f.calls.at(-1)!,'--effort'),'xhigh')
})

test('audit: clean ID-less startFailed retries cleanly on resume and retry 1+ while foreign or partial IDs still freeze',t => {
  const f = setup(t)
  // 1. resume on a clean ID-less startFailed retries cleanly and succeeds
  const prior = f.dev()
  f.mock['worker-show'] = () => ({...startFailed,worktree:prior.worktree})
  let resumeStarts = 0
  f.mock['worker-start'] = () => ++resumeStarts === 1
    ? {ok:false,error:{failureKind:'startFailed',failedStage:'dispatch_input',message:'The dispatch preamble was not delivered'}}
    : {dispatchId:'resumed-clean',taskId:prior.orcaTaskId,worktree:prior.worktree}
  const resumed = f.run('resume','dev')
  assert.equal(resumeStarts,2)
  assert.equal(resumed.status,'active')
  assert.equal(resumed.dispatchId,'resumed-clean')
  assert.equal(resumed.orcaTaskId,prior.orcaTaskId)
  const resumeStartCalls = f.calls.filter(a=>a[0]==='worker-start').slice(-2)
  assert.deepEqual(resumeStartCalls[0],resumeStartCalls[1])
  assert.equal(flag(resumeStartCalls[1],'--task'),prior.orcaTaskId)
  assert.equal(flag(resumeStartCalls[1],'--retry-of'),prior.dispatchId)
  assert.deepEqual(f.state().frozen,{})

  // 2. initial dev launch: attempt 0 residual terminal -> attempt 1 clean ID-less startFailed -> attempt 2 succeeds
  f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
  f.calls.length = 0
  let devStarts = 0
  f.mock['worker-start'] = () => {
    devStarts++
    if (devStarts === 1) return realResidualStartFailed('d0','t0','term0','path:' + f.cwd)
    if (devStarts === 2) return {ok:false,error:{failureKind:'startFailed',failedStage:'dispatch_input',message:'The dispatch preamble was not delivered'}}
    return {dispatchId:'d2',taskId:'t0',worktreePath:f.cwd}
  }
  f.mock['worker-release'] = () => realReleasedReply('d0')
  f.mock['worker-show'] = () => realPostReleaseShow('d0','t0','term0','path:' + f.cwd)
  const launched = f.dev()
  assert.equal(devStarts,3)
  assert.equal(launched.status,'active')
  assert.equal(launched.dispatchId,'d2')
  assert.equal(launched.orcaTaskId,'t0')
  const devStartCalls = f.calls.filter(a=>a[0]==='worker-start')
  assert.equal(devStartCalls.length,3)
  assert.equal(flag(devStartCalls[1],'--task'),'t0')
  assert.equal(flag(devStartCalls[1],'--retry-of'),'d0')
  assert.equal(flag(devStartCalls[2],'--task'),'t0')
  assert.equal(flag(devStartCalls[2],'--retry-of'),'d0')
  assert.equal(devStartCalls[2].includes('--spec'),false)
  assert.deepEqual(f.state().frozen,{})

  // 3. foreign taskId or dispatchId with missing/wrong taskId on resume or retry 1+ still freezes with RetryIdentityConflict
  const badReceipts = [
    {label:'foreign-both',payload:{ok:false,result:{...startFailed,dispatchId:'d_foreign',taskId:'foreign_task',worktreePath:f.cwd}}},
    {label:'dispatch-only',payload:{ok:false,result:{...startFailed,dispatchId:'d_only',worktreePath:f.cwd}}},
    {label:'foreign-task-only',payload:{ok:false,result:{...startFailed,taskId:'foreign_task',worktreePath:f.cwd}}}
  ]
  for (const mode of ['resume','retry1'] as const) {
    for (const bad of badReceipts) {
      f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
      f.calls.length = 0
      delete f.mock['worker-start']
      delete f.mock['worker-show']
      delete f.mock['worker-release']
      if (mode === 'resume') {
        const baseDev = f.dev()
        f.mock['worker-show'] = () => ({...startFailed,worktree:baseDev.worktree})
        let calls = 0
        f.mock['worker-start'] = () => (++calls, bad.payload)
        assert.throws(()=>f.run('resume','dev'),/FROZEN/,mode + ':' + bad.label)
        assert.equal(calls,1,mode + ':' + bad.label)
        assert.equal(f.state().tasks.dev.status,'FROZEN')
        assert.equal(f.state().tasks.dev.dispatchId,baseDev.dispatchId)
        assert.equal(f.state().tasks.dev.orcaTaskId,baseDev.orcaTaskId)
      } else {
        let calls = 0
        f.mock['worker-start'] = () => ++calls === 1
          ? realResidualStartFailed('d0','t0','term0','path:' + f.cwd)
          : bad.payload
        f.mock['worker-release'] = () => realReleasedReply('d0')
        f.mock['worker-show'] = () => realPostReleaseShow('d0','t0','term0','path:' + f.cwd)
        assert.throws(()=>f.dev(),/FROZEN/,mode + ':' + bad.label)
        assert.equal(calls,2,mode + ':' + bad.label)
        assert.equal(f.state().tasks.dev.status,'FROZEN')
        assert.equal(f.state().tasks.dev.dispatchId,'')
        assert.equal(f.state().tasks.dev.orcaTaskId,'')
      }
      assert.equal(f.state().audit.at(-1)?.action,'freeze')
    }
  }
})

test('audit: recoverReopenedStart freezes foreign worktree paths from thrown send, pre-show, release and post-show errors',t => {
  const f = setup(t)
  const foreignPath = workspaceKey(join(f.root,'foreign-wt'))
  for (const kind of ['thrown-send','pre-show','pre-show-error','release','release-thrown','post-show'] as const) {
    const dev = f.dev()
    const base = realResidualStartFailed('reopen','fresh','term',kind === 'thrown-send' ? 'path:' + foreignPath : dev.worktree)
    const sendPayload = {ok:false,result:{...base.result,delivery:'reopened',followUpOf:dev.dispatchId}}
    f.mock.send = () => { throw Object.assign(new Error('startFailed'),{payload:sendPayload}) }
    let released = false
    f.mock['worker-show'] = () => {
      if (flag(f.calls.at(-1)!,'--dispatch') === dev.dispatchId) return idle
      if (!released) {
        if (kind === 'pre-show-error') return {ok:false,error:'show failed',worktreePath:foreignPath}
        return {ok:true,result:{dispatchId:'reopen',taskId:'fresh',terminal:'term',state:'failed',stage:'dispatch_input',
          workspace:kind === 'pre-show' ? 'path:' + foreignPath : dev.worktree,followUpOf:dev.dispatchId,liveness:'live'}}
      }
      const after = realPostReleaseShow('reopen','fresh','term',kind === 'post-show' ? 'path:' + foreignPath : dev.worktree).result
      return {ok:true,result:{...after,followUpOf:dev.dispatchId}}
    }
    f.mock['worker-release'] = () => {
      released = true
      if (kind === 'release-thrown') throw Object.assign(new Error('release failed'),{payload:{worktreePath:foreignPath}})
      return kind === 'release' ? {...realReleasedReply('reopen'),worktreePath:foreignPath} : realReleasedReply('reopen')
    }
    assert.throws(()=>f.retry(),/FROZEN/,kind)
    const state = f.state()
    assert.equal(state.tasks.dev.status,'FROZEN',kind)
    assert.ok(state.frozen[f.cwd]?.includes('dev'),kind + ': dev.cwd must be frozen')
    assert.ok(state.frozen[foreignPath]?.includes('dev'),kind + ': foreign worktree must be frozen')
    assert.equal(state.audit.some(row=>row.action==='start-failed-clean'),false,kind)
    f.edit(s=>{s.tasks={};s.frozen={};s.locks={};s.audit=[]})
    f.calls.length = 0
  }
})
