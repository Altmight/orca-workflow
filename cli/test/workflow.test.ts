import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execute } from '../src/commands.ts'
import { extractReviewVerdict, parseReviewVerdict, readReviewPages } from '../src/finish.ts'
import { assertWritableScope, baseline, gitRoot, changedPathsSinceDev } from '../src/workspace.ts'
import { checkCodexPreflight, checkDshPreflight } from '../src/preflight.ts'
import { runtimePaths, updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import { exitConfirmed, orcaTimeoutMs, receipt, selectorPath, type Adapter } from '../src/orca-adapter.ts'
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
    if (args[0] === 'worker-show') return mock.showReport ?? (mock.liveness === undefined ? {} : {observation: {liveness:mock.liveness}})
    if (args[0] === 'worker-stop' && mock.stopUnknown) throw new Error('stop_unknown')
    if (args[0] === 'worker-stop') return mock.stopReport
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
  assert.match(flag(calls[3],'--spec')!,/^\[triad-wf role=review delegation=forbidden READ-ONLY\]/)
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
  assert.deepEqual(calls.map(c => c[0]),['worker-start','worker-start','send','send','gate-create'])
})

test('rework keeps an active review stoppable and checkpoint blocked after dev stops',t => {
  const {mode,dev,review,run,state,calls,cwd} = setup(t)
  mode('team')
  dev()
  const r = review()
  assert.throws(() => run('rework','dev','--feedback','Fix'), /orca-wf stop/)
  assert.equal(state().tasks[r.id].status,'active')
  assert.equal(state().tasks.dev.reworkUsed,0)
  assert.deepEqual(calls.map(args => args[0]),['worker-start','worker-start'])
  run('stop','dev')
  const checkpoint = () => run('checkpoint','--cwd',cwd,'--summary','Done')
  assert.throws(checkpoint,/Active/)
  run('stop',r.id)
  assert.equal(flag(calls.at(-1)!,'--dispatch'),r.dispatchId)
  checkpoint()
})

test('rework waits for older linked reviews even if the latest settled',t => {
  const {mode,dev,review,verdict,run,state} = setup(t)
  mode('team')
  dev()
  const older = review()
  verdict(review(),'fail')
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
    run('unfreeze','dev','--reason','Retry verification')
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
  run('unfreeze','dev','--reason','Verified')
  assert.equal(state().audit.at(-1)?.reason,'Verified')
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

test('successful stop releases path and a blocked verdict cannot authorize acceptance', t => {
  const {dev,mode,review,verdict,run,state} = setup(t)
  mode('team')
  dev('dev','--delegation','forbidden')
  assert.throws(() => run('dispatch','sub-research','--parent-task','dev','--goal','help'),/forbidden/)
  verdict(review(),'blocked')
  assert.throws(() => run('accept','dev'),/must pass/)
  run('stop','dev')
  assert.equal(state().tasks.dev.status,'stopped')
  assert.deepEqual(state().locks,{})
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
  dev()
  mock.stopReport = released ? {alreadySettled:true} : {}
  mock.showReport = {state:'succeeded',stage:'settled',liveness:'live',terminalState:'reclaimable'}
  const stop = () => execute(['stop','dev'], (args,dir) => {
    if (args[0] === 'worker-release') {
      calls.push(args)
      mock.showReport = {state:'released',terminalState:'released'}
      return released ? {ok:true,worker:{state:'failed'},release:{released:true,exitCode:0}} : {status:'release_unknown'}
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
  const expected = ['worker-stop','worker-show','worker-release']
  if (released) expected.push('worker-show')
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
    dev()
    mock.stopReport = {alreadySettled:true}
    mock.showReport = {state:'succeeded',liveness:'live',terminalState:'reclaimable'}
    assert.throws(()=>execute(['stop','dev'],(args,dir)=>{
      if (args[0] !== 'worker-release') return adapter(args,dir)
      calls.push(args)
      mock.showReport = {liveness:'exited'}
      if (!report) throw Error('release_unknown from Orca')
      return report
    }),/FROZEN: worker-release/)
    assert.deepEqual(calls.slice(1).map(c=>c[0]),['worker-stop','worker-show','worker-release'])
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

test('DSH preflight handles route precedence, credential key sections and overrides',t => {
  const {root,mode,start,calls} = setup(t)
  const env = {DSH_HOME:join(root,'dsh')}
  const dir = join(env.DSH_HOME,'profiles','acp')
  mkdirSync(dir,{recursive:true})
  const patch = join(dir,'cordis.patch.yml')
  const keys = join(env.DSH_HOME,'.credentials.yaml')
  assert.equal(checkDshPreflight(env).ok,false)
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
    dev('dev','--verify-cmd','"' + process.execPath + '" verify.cjs')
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
  dev('dev','--verify-cmd','"' + process.execPath + '" verify.cjs')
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
  dev('dev','--verify-cmd','"' + process.execPath + '" verify.cjs')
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
  dev('dev','--verify-cmd','"' + process.execPath + '" verify.cjs')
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
  dev('dev','--verify-cmd','"' + process.execPath + '" src/verify.cjs')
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
  const latest = {messages:[{role:'assistant',blocks:[...assistant(pass).blocks,...assistant(fail).blocks]},...fake]}
  assert.equal(extractReviewVerdict([earlier,latest]).verdict,'fail')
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
      assert.equal(flag(args,'--dispatch'),review.dispatchId)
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
  mock.showReport = {stage:'settled',terminalState:'released'}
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
  const next = () => run('dispatch','review','--dev-task','dev') as Task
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
    dev('dev','--verify-cmd','"' + process.execPath + '" verify.cjs')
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
  const {call,run,mock,cwd,state,review} = finishFixture(t)
  assert.throws(() => execute(['finish','dev'],(args,dir) => {
    if (args[0] === 'worker-read') {
      mock.liveness = 'live'
      assert.throws(() => run('stop','dev'),/FROZEN/)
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
