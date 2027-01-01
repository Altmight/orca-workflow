import { assert, test } from 'orca/testing'
import { observeDispatch, readActivity, sidebarHierarchy, type Dispatch, type Observation } from './activity.ts'
import { presetProfile } from './collaboration.ts'
import { runningLabel } from './hierarchy.ts'
import { buildWorkbenchData, summarizeAgents } from './workbench.ts'
import { fromSettings } from './policy.ts'

const request = {dispatchId:'ctx_dev',taskId:'task_dev'}
const full = {
  dispatch:{id:'ctx_dev',taskId:'task_dev',status:'dispatched',assigneeHandle:'term'},
  worker:{dispatchId:'ctx_dev',state:'ready',stage:'input_accepted',agentTerminalHandle:'term',
    startOptions:{runtime:{model:'actual',effort:'high'}}},
  projection:{...request,provider:{id:'codex'},stage:{activity:'working',worker:'ready'},outcome:'in_progress',
    resource:{terminalState:'active',ownerDispatchId:'ctx_dev'},liveness:{verdict:'live'}},
  observation:{exactWorker:true,status:'live'}
}
const team = {mode:'team',profile:presetProfile('team')} as const
const dev = {role:'dev',status:'active',dispatchId:'ctx_dev',orcaTaskId:'task_dev',workspace:'/repo'}
const process = (id:string,status = 'working') => ({id,status,agent:'codex',workspace:'/repo',name:'test'})

test('full worker evidence requires live owned identity and work, blocking contradictory and stale signals', () => {
  assert.deepEqual(observeDispatch(request,full),{state:'running',agent:'codex',terminal:'term',model:'actual',effort:'high'})
  for (const data of [
    {...full,dispatch:{...full.dispatch,id:'ctx_old'}}, {...full,taskId:'other'},
    {...full,projection:{...full.projection,stage:{activity:'active'}}},
    {...full,observation:{exactWorker:false}}, {...full,observation:{status:'unknown'}},
    {...full,terminalResource:{releaseState:'pending'}}, {...full,worker:{...full.worker,agentTerminalHandle:'old'}},
    {...full,projection:{...full.projection,outcome:'unknown'}}, {...full,error:'denied'},
    {...full,projection:{...full.projection,liveness:{verdict:'unknown'}}}, {state:'active'}, null
  ]) assert.equal(observeDispatch(request,data).state,'unknown')
  for (const data of [{...full,state:'succeeded'},{...full,stage:'settled'},{...full,liveness:'exited'},
    {...full,terminalState:'released'},{...full,projection:{...full.projection,resource:{terminalState:'reclaimable'}}}]) {
    assert.equal(observeDispatch(request,data).state,'settled')
  }
  assert.equal(observeDispatch(request,{...full,waitingOnHuman:true}).state,'pending')
  assert.equal(observeDispatch(request,{...full,terminalResource:{ownerDispatchId:'ctx_new'}}).state,'superseded')
})

for (const role of ['dev','research'] as const) {
  test('worker-show with a null result.terminal preserves verified ' + role + ' activity',async () => {
    const dispatchId = 'ctx_' + role, taskId = 'task_' + role, handle = 'orca_session_id:' + role
    const cwd = '/repo/' + role, worktreeId = 'repo::' + cwd, model = 'live-' + role
    const task = {role,status:'active',dispatchId,orcaTaskId:taskId,workspace:cwd,cwd,worktree:'path:'+cwd}
    const state = {tasks:{[role]:task}}, config = fromSettings(), focus = {key:cwd,displayName:role}
    const entry = {id:worktreeId,path:cwd,name:role,hostId:'local'}
    const targets:Dispatch[] = []
    buildWorkbenchData(state,config,focus,[entry],{...team,collect:r => targets.push(r)})
    const worker = {dispatchId,state:'ready',stage:'input_accepted',worktreeId,
      startOptions:{runtime:{model,effort:'high'}}}
    const resource = {terminalState:'active',ownershipState:'owned',ownerDispatchId:dispatchId}
    const projection = {id:dispatchId,taskId,workspace:{id:worktreeId},provider:{id:'codex'},outcome:'in_progress',
      stage:{worker:'ready',dispatch:'dispatched',detail:'input_accepted',activity:'working'},
      liveness:{verdict:'live',source:'execution_host'},resource}
    const result = {worker:{...worker,agentTerminalHandle:handle},projection,terminal:null,observation:{exactWorker:true,status:'live'},
      dispatch:{id:dispatchId,taskId,status:'dispatched',assigneeHandle:handle}}
    for (const [expected,patch] of [
      ['running',{}],
      ['settled',{worker:{...result.worker,stage:'settled'}}],
      ['settled',{projection:{...projection,resource:{...resource,terminalState:'released'}}}],
      ['superseded',{projection:{...projection,resource:{...resource,ownerDispatchId:'ctx_other'}}}],
      ['unknown',{worker}], ['unknown',{worker:{...worker,agentTerminalHandle:null}}],
      ['unknown',{worker:{...result.worker,terminal:null}}], ['unknown',{terminal:''}],
      ['unknown',{terminal:{id:null}}], ['unknown',{terminal:{handle:'other'}}],
      ['unknown',{projection:{...projection,id:null}}], ['unknown',{observation:{taskId:null}}],
      ['unknown',{cleanup:{result:{terminal:null}}}],
      ['unknown',{cleanup:{status:'pending'}}], ['pending',{waitingOnHuman:true}]
    ] as const) {
      const observations = await readActivity(targets,async () => ({ok:true,result:{...result,...patch}}))
      assert.equal(observations.get(dispatchId)?.state,expected,JSON.stringify(patch))
      const running = expected === 'running', counted = expected !== 'settled' && expected !== 'superseded'
      for (const liveAgents of [[],[process('unrelated-chat')]]) {
        const {hierarchy,roleActivity,runtimeCounts} = buildWorkbenchData(state,config,focus,[entry],
          {...team,observations,liveAgents})
        const node = hierarchy.blueprint.children.find(child => child.role === role)!
        assert.equal(runningLabel(node),running ? '运行中' : '')
        assert.equal(node.activeCount,running ? 1 : 0)
        assert.equal(hierarchy.unlinkedCount,liveAgents.length)
        assert.equal(runtimeCounts.activeTasks,counted ? 1 : 0)
        assert.deepEqual(roleActivity,counted ? {[role]:1} : {})
        assert.deepEqual(hierarchy.indicators?.[role],counted ? {
          pending:expected === 'pending' ? 1 : 0,unknown:expected === 'unknown' ? 1 : 0,
          details:running ? ['运行 · codex · ' + model + ' · high'] : []
        } : undefined)
      }
      if (running) {
        const moved = buildWorkbenchData(state,config,focus,[{...entry,path:'/repo/sibling'}],{...team,observations})
        assert.equal(moved.runtimeCounts.activeTasks,0)
        assert.equal(moved.hierarchy.indicators?.[role],undefined)
        assert.deepEqual(moved.roleActivity,{})
      }
    }
  })
}

test('nested worker identities must agree and terminal flags override a still-working projection', async () => {
  const stale = [
    {...full,task:{id:'other'}}, {...full,observation:{...full.observation,dispatchId:'ctx_previous'}},
    {...full,observation:{...full.observation,taskId:'other'}}, {...full,task:{id:request.taskId,dispatchId:'ctx_next'}},
    {...full,released:true}, {...full,settled:true}, {...full,terminalResource:{released:true}},
    {...full,dispatch:{...full.dispatch,settled:true}}
  ]
  const states = stale.map(data => observeDispatch(request,data).state)
  assert.deepEqual(states,['unknown','unknown','unknown','unknown','settled','settled','settled','settled'])
  for (const data of [full,...stale]) {
    const observations = await readActivity([request],async () => data)
    const {hierarchy} = sidebarHierarchy({...team,observations,tasks:new Map([['dev',dev]]),liveAgents:[process('ctx_dev')]})
    assert.equal(hierarchy.blueprint.children[1].active,data === full)
  }
})

test('worker checkout evidence is checked across current envelopes without inheriting the launch path or history', () => {
  const cwd = '/child', id = 'repo::'+cwd
  const current = {...request,cwd,worktree:'id:'+id}
  const nested = (fields:Record<string,unknown>) => ({...full,result:{worker:{dispatch:fields}}})
  for (const fields of [
    {worktree:{id,path:cwd}}, {worktreeSelector:'id:'+id}, {workspace:{workspaceId:id,workspacePath:cwd}},
    {projection:{observation:{cwd,worktreeId:id}}}, {task:{workspaceId:id}}, {worktree:'path:'+cwd},
    {history:{worktreePath:'/origin'},request:{workspace:'/sibling'},transcript:[{cwd:'/other'}]}
  ]) assert.equal(observeDispatch(current,nested(fields)).state,'running')
  for (const fields of [
    {worktree:{id,path:'/origin'}}, {worktreeSelector:'id:other::'+cwd}, {workspace:{workspaceId:id,cwd:'/sibling'}},
    {observation:{worktreePath:'/sibling'}}, {projection:{task:{workspaceId:'other'}}},
    {worktree:{id,worktreeId:'other'}}, {worktreeId:id,workspacePath:'/sibling'}, {worktree:'path:relative'},
    {workspace:{path:42}}, {worktree:[{id,path:cwd}]}, {worktreeId:'folder:project',cwd}
  ]) {
    const observation = observeDispatch(current,nested(fields))
    assert.deepEqual(observation,{state:'mismatch'})
    const {hierarchy,roleActivity} = sidebarHierarchy({...team,liveAgents:[process(request.dispatchId)],
      tasks:new Map([['dev',{...dev,cwd,worktree:current.worktree}]]),observations:new Map([[request.dispatchId,observation]])})
    assert.equal(hierarchy.activeTaskCount,0)
    assert.equal(hierarchy.unlinkedCount,1)
    assert.deepEqual(roleActivity,{})
  }
  const byPath = {...current,worktree:'path:'+cwd}
  assert.equal(observeDispatch(byPath,nested({workspaceId:'other'})).state,'mismatch')
  assert.equal(observeDispatch(byPath,nested({workspaceId:'opaque',cwd})).state,'running')
  assert.equal(observeDispatch(byPath,nested({worktree:'id:repo::/sibling'})).state,'mismatch')
})

test('a path-only task checks current checkout aliases against the final host rows before claiming a terminal',async () => {
  const root = '/repo/.orca/bots/lead', cwd = root + '/a', sibling = root + '/b'
  const task = {...dev,workspace:root,collaborationBot:'lead',cwd,worktree:'path:'+cwd}
  const focus = {workspaceId:'home',key:root,displayName:'lead',bot:'lead' as const}
  const config = fromSettings()
  const entry = {id:'opaque',path:cwd,name:'child',hostId:'local'}
  const targets:Dispatch[] = []
  buildWorkbenchData({tasks:{dev:task}},config,focus,[entry],{...team,collect:r => targets.push(r)})
  assert.equal(targets.length,1)
  for (const fields of [
    {worker:{dispatch:{worktree:{id:entry.id,path:cwd}}}},
    {projection:{observation:{workspaceId:entry.id,workspacePath:cwd}}},
    {task:{workspace:{id:entry.id,path:cwd}},waitingOnHuman:true}
  ]) {
    const observations = await readActivity(targets,async () => ({...full,result:fields}))
    const show = (rows: typeof entry[], current = task) =>
      buildWorkbenchData({tasks:{dev:current}},config,focus,rows,{...team,observations,liveAgents:[process('term')]})
    const moved = {...entry,path:sibling}
    for (const rows of [[moved],[entry,moved],[moved,entry],[{...entry,hostId:'remote'}]]) {
      const {hierarchy,runtimeCounts,roleActivity} = show(rows)
      assert.equal(runtimeCounts.activeTasks,0)
      assert.equal(hierarchy.blueprint.children[1].active,false)
      assert.equal(hierarchy.indicators?.dev,undefined)
      assert.deepEqual(roleActivity,{})
      assert.equal(hierarchy.unlinkedCount,1)
    }
    config.workspacePaths[entry.id] = sibling
    assert.equal(show([entry]).runtimeCounts.activeTasks,0)
    delete config.workspacePaths[entry.id]
    // The old checkout cannot veto a replacement task using the same dispatch ID.
    const next = show([moved],{...task,orcaTaskId:'task_new'})
    assert.equal(next.hierarchy.indicators?.dev.unknown,1)
    assert.equal(next.hierarchy.unlinkedCount,1)
    for (const rows of [[],[entry]]) {
      const {hierarchy} = show(rows)
      assert.equal(hierarchy.activeTaskCount,1)
      assert.equal(hierarchy.blueprint.children[1].active,!('waitingOnHuman' in fields))
      assert.equal(hierarchy.unlinkedCount,0)
    }
  }
})

const unreported = 'Worker exited without reporting'
test('current stop evidence removes the running badge and counts, even with a matching working process', async () => {
  const tasks = new Map([['dev',dev]])
  for (const [running,report] of [
    [true,{ok:true,result:full}],
    [false,{ok:true,userStopped:true,result:full}],
    [false,{ok:true,result:{...full,cancelledByUser:true}}],
    [false,{ok:true,result:{...full,worker:{...full.worker,dispatch:{...full.dispatch,stopReason:'user_cancelled'}}}}],
    [false,{ok:true,result:{...full,projection:{...full.projection,reason:unreported}}}]
  ] as const) {
    const observed = await readActivity([request],async () => report)
    const {hierarchy,roleActivity} = sidebarHierarchy({...team,tasks,observations:observed,liveAgents:[process('ctx_dev')]})
    const node = hierarchy.blueprint.children[1]
    assert.equal(observed.get(request.dispatchId)?.state,running ? 'running' : 'settled')
    assert.equal(runningLabel(node),running ? '运行中' : '')
    assert.equal(node.activeCount,running ? 1 : 0)
    assert.equal(hierarchy.activeTaskCount,running ? 1 : 0)
    assert.equal(hierarchy.settledCount,running ? 0 : 1)
    assert.deepEqual(roleActivity,running ? {dev:1} : {})
    assert.equal(hierarchy.indicators?.dev?.details.length,running ? 1 : undefined)
  }
})

test('stopped peers cannot inflate a parallel running count or contribute a stale live model', async () => {
  const tasks = new Map([['dev',dev],['peer',{...dev,dispatchId:'ctx_peer',orcaTaskId:'task_peer'}]])
  const peer = {dispatchId:'ctx_peer',taskId:'task_peer'}
  const observations = await readActivity([request,peer],async id => id === request.dispatchId ? full :
    {ok:true,result:{...peer,terminal:'peer',activity:'working',terminalState:'active',liveness:'live',
      worker:{startOptions:{runtime:{model:'stale'}}},projection:{phase:{worker:'interrupted'}}}})
  const {hierarchy,roleActivity} = sidebarHierarchy({...team,tasks,observations,liveAgents:[process('term'),process('peer')]})
  assert.equal(runningLabel(hierarchy.blueprint.children[1]),'运行中')
  assert.equal(hierarchy.blueprint.children[1].activeCount,1)
  assert.equal(hierarchy.settledCount,1)
  assert.equal(hierarchy.activeTaskCount,1)
  assert.deepEqual(roleActivity,{dev:1})
  assert.deepEqual(hierarchy.indicators?.dev.details,['运行 · codex · actual · high'])
})

test('process evidence needs an exact current owner even when a peer reuses a terminal', () => {
  const focus = {key:'/repo',displayName:'repo'}
  const tasks = {dev,peer:{...dev,dispatchId:'ctx_peer',orcaTaskId:'task_peer'}}
  const observations = new Map<string,Observation>([
    ['ctx_dev',observeDispatch(request,full)],['ctx_peer',{state:'running',terminal:'term',model:'peer'}]
  ])
  const build = (rows:unknown[]) => {
    const {liveAgents} = summarizeAgents(rows,focus)
    return buildWorkbenchData({tasks},fromSettings(),focus,[],{...team,observations,liveAgents}).hierarchy
  }
  const shared = {id:'session',terminalId:'term',state:'working'}
  assert.equal(build([shared]).blueprint.children[1].activeCount,0)
  for (const dispatchId of ['ctx_peer','ctx_dev']) {
    const bound = build([{...shared,dispatchId}])
    assert.equal(bound.blueprint.children[1].activeCount,1)
    assert.equal(bound.indicators?.dev.unknown,1)
    assert.deepEqual(bound.indicators?.dev.details,[dispatchId === 'ctx_peer' ? '运行 · peer' : '运行 · codex · actual · high'])
  }
  observations.set('ctx_peer',{state:'running',terminal:'peer',model:'peer'})
  for (const status of ['done','completed','stopped','exited','failed','cancelled','canceled','released']) {
    for (const row of [{...shared,status},{task:{dispatchId:'ctx_dev'},state:status}]) {
      const result = build([row,{terminalId:'peer',state:'working'}])
      assert.equal(result.settledCount,1,status)
      assert.equal(result.blueprint.children[1].activeCount,1)
      assert.deepEqual(result.indicators?.dev.details,['运行 · peer'])
    }
  }
  const replaced = build([{...shared,dispatchId:'ctx_other'},{terminalId:'peer',state:'working'}])
  assert.equal(replaced.blueprint.children[1].activeCount,1)
  assert.equal(replaced.unlinkedCount,1)
  assert.equal(replaced.indicators?.dev.unknown,1)
})

test('current worker lifecycle aliases veto stale working stages throughout worker-show wrappers', () => {
  for (const evidence of [
    {userStop:true},{user_stopped:true},{workerWasCanceled:true},
    {isCancelled:true},{dispatch_has_been_aborted:true},{sessionInterruptedByUser:true},
    {taskCanceledBy:'user'},{stopped_by:'User'},{abortedBy:'user'},{interruptedBy:'user'},
    {stop_reason:'user-stop'},{stop:{reason:'user-cancelled'}},
    {failureKind:'user_aborted'},{error_code:'cancelled_by_user'},{terminationReason:'interrupted'},
    {code:'ECANCELED'},{errno:'ERR_CANCELED'},{errorCode:'operation_cancelled'},
    {workerInterruptedAtMs:0},{terminalInterrupted:true},{dispatchCancelledAt:0},
    {cancelReason:'user_cancel'},{errno:'userInterrupt'},{phase:'interrupted'},{state:'canceled'},
    {activity:'aborted'},{status:{worker:'stopped'}},{stage:{dispatch:'interrupted'}},
    {outcome:{kind:'user_cancelled'}},{phase:{terminal:'interrupt'}},{status:{detail:'user interruption'}},
    {task:{outcome:'cancelled'}},{cleanup:{worker:{phase:{kind:'cancelled'}}}},
    {release:{result:{worker:{interrupted:true}}}},{stop:{result:{details:{message:unreported}}}},
    {projection:{terminationReason:'WORKER_EXITED_WITHOUT_REPORTING'}},{status:{reason:unreported}},
    {workerExitReason:unreported + ' (exit code 1)'},{diagnostics:['Error: ' + unreported + '.']},
    {lastFailure:{details:[{message:unreported}]}},{details:[{cause:unreported}]},
    {failure:{message:'launch failed'}},{failed_stage:'dispatch_input'},{failureKind:'startFailed'},
    {failureDetails:[{stage:'agent_readiness'}]},{failureReason:'Agent failed to start'},
    {stopReason:'start-failed'},{stage:{kind:'failed'}},{workerFailed:true},{taskHasFailed:true},
    {interrupt:{completed:true}},{taskCancellation:{status:'completed'}},{abort:{completedAtMs:0}}
  ]) {
    const data = {ok:true,result:{...full,worker:{...full.worker,dispatch:{...full.dispatch,...evidence}}}}
    assert.equal(observeDispatch(request,data).state,'settled',JSON.stringify(evidence))
  }
  for (const evidence of [{success:false},{workerSucceeded:false},{REFUSED:true},{denied:true},{taskRejected:true},
    {outcome:{kind:'error'}},{status:'errored'},{phase:{dispatch:'rejected'}}]) {
    const data = {ok:true,result:{...full,task:{id:request.taskId,...evidence}}}
    assert.equal(observeDispatch(request,data).state,'unknown',JSON.stringify(evidence))
  }
})

test('a cancellation in progress suppresses running without confirming exit', () => {
  for (const evidence of [
    {cancelRequested:true},{isCancellationRequested:true},{workerAbortRequested:true},
    {userRequestedStop:true},{worker_user_requested_stop:true},{stopReason:'user_requested_stop'},
    {userRequestedCancel:true},{taskUserRequestedInterrupt:true},{userRequestedStopAtMs:0},
    {failureKind:'user_requested_stop'},{stage:{worker:'user_requested_stop'}},
    {cancellation:'requested'},{workerCancellation:{requested:true}},{abort:{initiated:true}},
    {interrupt:{isPending:true}},{interruption:{confirmed:true}},{stop:{accepted:true}},
    {cancel:{active:true}},{cancellation:{requestedAt:0}},{cancellation:{initiated_time_ms:0}},
    {workerInterrupt:{timestamp:0}},{taskCancellation:{status:'requested'}},{abort:{result:'pending'}},
    {cancel:{outcome:'accepted'}},{interrupt:{state:'initiated'}},{details:{cancel:{isRequested:true}}},
    {stop:{status:'requested'}}
  ]) {
    const report = {ok:true,result:{...full,projection:{...full.projection,...evidence}}}
    const observed = observeDispatch(request,report)
    assert.equal(observed.state,'pending',JSON.stringify(evidence))
    const {hierarchy} = sidebarHierarchy({...team,tasks:new Map([['dev',dev]]),liveAgents:[process('ctx_dev')],
      observations:new Map([[request.dispatchId,observed]])})
    assert.equal(hierarchy.blueprint.children[1].activeCount,0)
    assert.equal(hierarchy.indicators?.dev.pending,1)
    assert.equal(hierarchy.settledCount,0)
    assert.equal(observeDispatch(request,{...report,userStopped:true}).state,'settled')
  }
})

test('only current lifecycle evidence can veto activity, and diagnostics cannot supply positive evidence', () => {
  const echo = {userStopped:true,reason:unreported,failedStage:'execution',cancel:{requested:true}}
  const report = {ok:true,result:{...full,worker:{...full.worker,
    previousDispatch:echo,history:[echo],request:echo,spec:unreported,prompt:unreported,
    transcript:echo,messages:[{role:'user',...echo}],toolOutput:echo,provider:echo,
    details:{history:echo,request:echo,messages:[echo],prompt:unreported,summary:'Investigate ' + unreported},
    diagnostics:[{role:'user',...echo}],description:'The user cancelled a previous dispatch',
    userStopped:false,cancelledByUser:false,interrupted:false,cancellation:{requested:false,requestedAt:null},
    failureReason:'',failedStage:null,failure:{},failures:[],stopReason:'not_requested'
  }}}
  assert.equal(observeDispatch(request,report).state,'running')
  for (const field of ['details','diagnostics','cancellation','abort','interruption']) {
    assert.equal(observeDispatch(request,{[field]:full}).state,'unknown')
  }
  assert.equal(observeDispatch(request,{...full,diagnostics:Array(300).fill({})}).state,'unknown')
})

for (const [name,patch,state] of [
  ['worker.id',{worker:{...full.worker,id:'ctx_next'}},'unknown'],
  ['observation.orcaTaskId',{observation:{...full.observation,orcaTaskId:'other'}},'unknown'],
  ['projection.task.id',{projection:{...full.projection,task:{id:'other'}}},'unknown'],
  ['alreadyReleased',{alreadyReleased:true},'settled'],
  ['worker.terminalReleased',{worker:{...full.worker,terminalReleased:true}},'settled'],
  ['terminal.handle',{terminal:{handle:'other'}},'unknown'],
  ['dispatch.stage',{dispatch:{...full.dispatch,stage:'settled'}},'settled'],
  ['dispatch.state and terminalState',{dispatch:{...full.dispatch,state:'succeeded',terminalState:'released'}},'settled']
] as const) test('a live projection cannot override conflicting ' + name,async () => {
  const observations = await readActivity([request],async () => ({...full,...patch}))
  assert.equal(observations.get(request.dispatchId)?.state,state)
  const {hierarchy} = sidebarHierarchy({...team,tasks:new Map([['dev',dev]]),liveAgents:[process('ctx_dev')],observations})
  assert.equal(hierarchy.blueprint.children[1].active,false)
})

test('release, settlement and terminal identity are consistent across current worker wrappers',() => {
  for (const field of ['result','worker','dispatch','task','projection','observation','stage','resource',
    'terminalResource','terminal','liveness','settlement','release','cleanup','stop']) {
    const inspect = (value:object) => observeDispatch(request,{...full,result:{[field]:{
      ...(field === 'liveness' && {verdict:'live'}),...value
    }}}).state
    for (const evidence of [
      {alreadyReleased:true},{terminalReleased:true},{terminal_exited:true},{already_settled:true},
      {state:'alreadyReleased'},{status:'already_released'},{releaseStatus:'cleaned'},
      {release_state:'released'},{processAction:'closed_agent_terminal'},{terminal:{state:'released'}},
      {stage:{detail:'settled'}},{exitCode:0},{release:{outcome:'already released'}}
    ]) assert.equal(inspect(evidence),'settled',field + JSON.stringify(evidence))
    for (const evidence of [
      {terminal:{handle:'other'}},{terminal:{id:'other'}},{terminal_handle:'other'},{'terminal-handle':'other'},
      {agent_terminal_handle:'other'},{assigneeHandle:'other'},{terminal:{id:'term',handle:'other'}},
      {terminal:{handle:null}},{terminalReleased:'false'},{release_status:'unknown'},{live:false},
      {liveness:{}},{dispatch_id:'other'},{orca_task_id:'other'},{release:{verified:false}},
      {releaseUnknown:true},{release_pending:true},{cleanup:{status:'not_verified'}},{release:{result:{ok:true}}}
    ]) assert.equal(inspect(evidence),'unknown',field + JSON.stringify(evidence))
  }
  assert.equal(observeDispatch(request,{...full,terminal:{handle:'term',id:'term'},alreadyReleased:false,
    terminalReleased:false,terminalExited:false,releaseState:'not_requested'}).state,'running')
  for (const field of ['release','stop','cleanup','settlement','history','request']) {
    assert.equal(observeDispatch(request,{[field]:full}).state,'unknown')
    assert.equal(observeDispatch(request,{...request,terminal:'term',[field]:full.projection}).state,'unknown')
  }
})

for (const [a,b] of [['D:/First','D:/Second'],['D:/Second','D:/First']]) {
  test('a workspace selector cannot combine activity from ' + a + ' and ' + b, () => {
    const config = fromSettings()
    config.workspacePaths = {project:a}
    const focus = {workspaceId:'project',key:a,path:a,displayName:'project'}
    const list = [{id:'project',path:b,name:'project'}]
    const state = {tasks:{one:{...dev,workspace:a},two:{...dev,workspace:b,dispatchId:'other',pendingGateId:'gate'},
      alias:{...dev,workspace:'project',dispatchId:'alias'}},frozen:{[b]:['missing']}}
    for (const [target,rows] of [[focus,list],[{key:'project',displayName:'project'},list],[{...focus,key:b},[]],[{...focus,path:b},[]],
      [{...focus,workspaceId:'folder::' + b},[]],[focus,[...list,...list]]] as const) {
      const collected:string[] = []
      const result = buildWorkbenchData(state,config,target,[...rows],
        {...team,liveAgents:[process('ctx_dev')],collect:r => collected.push(r.dispatchId)})
      assert.deepEqual(result.runtimeCounts,{activeTasks:0,pendingReviews:0,pendingGates:0,frozenLocks:0})
      assert.deepEqual(collected,[])
      assert.deepEqual(result.workspaceMatrix,[])
      assert.equal(result.hierarchy.unlinkedCount,0)
    }
    const same = [{...list[0],path:a.toLowerCase() + '/folder/..'}]
    assert.equal(buildWorkbenchData(state,config,focus,same).runtimeCounts.activeTasks,2)
    config.workspacePaths.alias = a
    const alias = {id:'alias',name:'alias',path:a}
    for (const rows of [[{...alias,path:b}],[{...alias,hostId:'ssh:other'}],[alias,{...alias,hostId:'ssh:other'}]]) {
      const tasks = {other:{...dev,workspace:'alias',cwd:a},same:{...dev,workspace:a}}
      assert.equal(buildWorkbenchData({tasks},config,focus,[...same,...rows]).runtimeCounts.activeTasks,1)
    }
    assert.equal(summarizeAgents([{terminalId:'term',state:'working'}],{...focus,key:b}).totalAgents,0)
  })
}

test('current worker envelopes reconcile aliases and structured stages without reading history or request echoes', () => {
  const nested = {worker:{id:'session',dispatch:{id:request.dispatchId,task:{id:request.taskId},
    observation:{orcaTaskId:request.taskId,status:'live',exactWorker:true},projection:{id:request.dispatchId,
      stage:{dispatch:'dispatched',worker:'ready',activity:'working'},resource:{terminalState:'active'},
      liveness:{verdict:'live'}}},agentTerminalHandle:'term'}}
  for (const data of [nested,{result:nested,history:[{dispatchId:'old',stage:'settled'}],request:{taskId:'other'}},
    {...full,worker:{...full.worker,id:request.dispatchId},task:request.taskId},
    {dispatch:request.dispatchId,task:request.taskId,terminal:'term',activity:'working',terminalState:'active',liveness:'live'}]) {
    assert.equal(observeDispatch(request,data).state,'running')
  }
  for (const evidence of [
    {task:{id:'other',state:'succeeded'}},{dispatchId:'other'},{worker:'other'},{task:'other'},{dispatch:'other'},
    {projection:{id:'other'}},{observation:{orcaTaskId:null}},{stage:{worker:{id:'other'}}},
    {stage:{activity:'unknown'}},{liveness:{verdict:'unknown'}},{terminalState:'release_pending'},
    {terminalResource:{terminalHandle:'other'}},{observation:{exactWorker:false}},{error:'read failed'},
    {errors:['unavailable']},{denied:true},{succeeded:false},{release:{timedOut:true}}
  ]) assert.equal(observeDispatch(request,{...full,result:{worker:{dispatch:evidence}}}).state,'unknown')
  for (const evidence of [
    {state:'succeeded',terminalState:'released'},{stage:{detail:'settled'}},{status:{dispatch:'completed'}},
    {release:{state:'released'}},{terminal:{state:'exited'}},{observation:{liveness:'exited'}},
    {settlement:{exitCode:0}},{alreadySettled:true},{failed:true}
  ]) assert.equal(observeDispatch(request,{...full,result:{worker:{dispatch:evidence}}}).state,'settled')
  assert.equal(observeDispatch(request,{...full,result:{worker:{dispatch:{followedBy:'next'}}}}).state,'superseded')
  const partial = {dispatchId:request.dispatchId,terminal:'term',activity:'working',terminalState:'active',liveness:'live'}
  assert.equal(observeDispatch(request,{...partial,history:{taskId:request.taskId}}).state,'unknown')
})

test('an unfreeze that revived a stale task and lock cannot revive either released dispatch on the blueprint', async () => {
  const ended = {state:'succeeded',stage:'settled',liveness:'exited',terminalState:'released'}
  const history = new Map([
    ['ctx_dev',{...request,...ended,followedBy:'ctx_followup'}],
    ['ctx_followup',{...request,...ended,dispatchId:'ctx_followup',followUpOf:'ctx_dev'}]
  ])
  const observations = await readActivity([request,{...request,dispatchId:'ctx_followup'}],async id => history.get(id))
  assert.equal(observations.get('ctx_followup')?.state,'settled')
  assert.equal(observations.get('ctx_dev')?.state,'superseded')
  const state = {tasks:{dev},locks:{'/repo':'dev'},frozen:{},audit:[{task:'dev',action:'unfreeze'}]}
  const original = JSON.stringify(state)
  const data = buildWorkbenchData(state,fromSettings(),{key:'/repo',displayName:'repo'},[],
    {...team,observations,liveAgents:[process('ctx_dev'),process('ctx_followup')]})
  assert.equal(data.runtimeCounts.activeTasks,0)
  assert.equal(data.hierarchy.supersededCount,1)
  assert.equal(data.hierarchy.blueprint.children[1].active,false)
  assert.equal(data.hierarchy.unlinkedCount,2)
  assert.equal(JSON.stringify(state),original)
})

test('exact current identities, pending work and fallback stay on the correct parent without guessing by engine', () => {
  const tasks = new Map<string,Record<string,unknown>>([
    ['dev',{...dev,previousDispatchIds:['old']}],
    ['d2',{...dev,dispatchId:'d2',orcaTaskId:'task_2'}],
    ['stale',{...dev,dispatchId:'old'}],
    ['blocked',{...dev,dispatchId:'blocked',pendingGateId:'gate'}],
    ['review',{role:'review',status:'active',parent:'dev',dispatchId:'review'}],
    ['sub',{role:'sub-research',status:'active',parent:'dev',dispatchId:'sub'}],
    ['h',{role:'sub-helper',parent:'review',status:'active',dispatchId:'h',
      effectiveAgent:'codex',effectiveModel:'fallback',fallbackUsed:true}],
    ['oldH',{role:'sub-helper',parent:'dev',status:'completed',fallbackUsed:true,effectiveAgent:'old'}],
    ['orphan',{role:'sub-helper',parent:'missing',status:'active',dispatchId:'orphan'}],
    ['a',{role:'research',status:'active',dispatchId:'duplicate'}],
    ['b',{role:'research',status:'active',dispatchId:'duplicate'}]
  ])
  const liveAgents = ['term','d2','old','blocked','duplicate','sub','h','orphan','random'].map(id => process(id))
  liveAgents.push(process('review','waiting'))
  const observations = new Map<string,Observation>([['ctx_dev',observeDispatch(request,full)],['d2',{state:'running'}]])
  const {hierarchy} = sidebarHierarchy({...team,tasks,liveAgents,observations})
  const [research,development,review] = hierarchy.blueprint.children
  assert.equal(hierarchy.blueprint.active,false)
  assert.equal(research.activeCount,0)
  assert.equal(hierarchy.indicators?.research.unknown,2)
  assert.equal(development.activeCount,2)
  assert.deepEqual(hierarchy.indicators?.dev.details,['运行 · codex · actual · high'])
  assert.equal(hierarchy.indicators?.dev.pending,1)
  assert.equal(development.children[0].active,true)
  assert.equal(development.children[1].fallbackBadge,undefined)
  assert.equal(hierarchy.indicators?.review.pending,1)
  assert.equal(review.children[0].activeCount,1)
  assert.equal(review.children[0].fallbackBadge,'codex · fallback')
  assert.equal(hierarchy.unassignedCount,1)
  assert.equal(hierarchy.supersededCount,1)
})

test('unavailable worker reads drop prior positives, keep partial results and bound the read budget', async () => {
  let calls = 0
  const targets = [request,...Array.from({length:80},(_,i) => ({dispatchId:'ctx_'+i,taskId:'task_'+i}))]
  const observations = await readActivity(targets,async (id,timeout) => {
    assert.ok(timeout <= 2400)
    calls++
    if (id === 'ctx_dev') return full
    throw new Error('permission denied')
  })
  assert.equal(calls,16)
  assert.equal(observations.get('ctx_0')?.state,'unknown')
  const tasks = new Map([['dev',dev]])
  const first = sidebarHierarchy({...team,tasks,observations})
  assert.equal(first.hierarchy.blueprint.children[1].active,true)
  const failed = await readActivity([request],async () => {throw new Error('offline')})
  const next = sidebarHierarchy({...team,tasks,observations:failed,liveAgents:[process('ctx_dev')]})
  assert.equal(next.hierarchy.blueprint.children[1].active,false)
  assert.equal(next.hierarchy.indicators?.dev.unknown,1)
})

test('Bot and workspace scopes reject conflicting processes and include nested helpers with no path of their own', () => {
  const focus = {workspaceId:'w',key:'/repo',displayName:'repo',bot:'lead' as const}
  const {liveAgents} = summarizeAgents([
    {terminalId:'ctx_dev',workspaceId:'w',workspacePath:'/other',state:'working'},
    {terminalId:'ctx_h',workspaceId:'w',state:'working'},
    {terminalId:'other',workspaceId:'other',state:'working'}
  ],focus)
  assert.equal(liveAgents.length,1)
  const data = buildWorkbenchData({tasks:{
    dev:{...dev,workspace:'/another/project',collaborationBot:'lead'},
    review:{role:'review',parent:'dev',status:'active'},
    h:{role:'sub-helper',parent:'review',dispatchId:'ctx_h',status:'active'},
    other:{...dev,collaborationBot:'scholar',pendingGateId:'hidden'}
  }},fromSettings(),focus,[],{...team,liveAgents})
  assert.equal(data.runtimeCounts.activeTasks,3)
  assert.equal(data.hierarchy.blueprint.children[2].children[0].active,true)
  assert.equal(data.runtimeCounts.pendingGates,0)
})

test('a Bot match never overrides a contradictory workspace selector, including inherited scope', () => {
  const config = fromSettings()
  const lead = '/me/.orca/bots/lead', scholar = '/me/.orca/bots/scholar'
  config.workspacePaths = {lead,scholar,here:lead,other:scholar}
  const focus = {workspaceId:'here',key:lead,displayName:'lead',bot:'lead' as const}
  const local = {...dev,workspace:'/another/project',collaborationBot:'lead'}
  const collected: string[] = []
  const data = buildWorkbenchData({tasks:{
    good:{...local,collaborationWorkspaceId:'here'},
    bad:{...local,dispatchId:'bad',collaborationWorkspaceId:'scholar'},
    path:{...local,dispatchId:'path',collaborationWorkspaceId:scholar},
    alias:{...local,dispatchId:'alias',collaborationWorkspaceId:'other'},
    nested:{role:'sub-helper',parent:'bad',status:'active',dispatchId:'helper'},
    gate:{...local,collaborationWorkspaceId:'bot:scholar',pendingGateId:'hidden'},
    source:{...local,dispatchId:'wrong',collaborationSource:'bot:scholar'}
  }},config,focus,[],{...team,collect:r => collected.push(r.dispatchId),liveAgents:[process('ctx_dev'),process('bad'),process('helper')]})
  assert.deepEqual(collected,['ctx_dev'])
  assert.equal(data.runtimeCounts.activeTasks,1)
  assert.equal(data.runtimeCounts.pendingGates,0)
  assert.equal(data.hierarchy.blueprint.children[1].activeCount,1)
  assert.equal(data.hierarchy.unlinkedCount,2)
})

for (const bot of ['lead','scholar'] as const) {
  test('a ' + bot + ' descendant must share the focused home, including inherited task and process scope',() => {
    const root = '/one/.orca/bots/' + bot, other = '/two/.orca/bots/' + bot + '/notes'
    const config = fromSettings()
    config.workspaceModes[root + '/notes'] = 'team'
    const focus = {workspaceId:'opaque',key:root,path:root + '/notes',bot,displayName:bot}
    const {liveAgents} = summarizeAgents([
      {terminalId:'ctx_dev',workspacePath:root + '/work',state:'working'},
      {terminalId:'wrong',workspacePath:other,state:'working'},
      {terminalId:'prefix',workspacePath:root + '-copy/notes',state:'working'}
    ],focus)
    assert.deepEqual(liveAgents.map(a => a.id),['ctx_dev'])
    for (const active of [focus,{workspaceId:bot,key:bot,bot,displayName:bot}]) {
      const collected: string[] = []
      const task = {...dev,collaborationBot:bot}
      const result = buildWorkbenchData({tasks:{
        good:{...task,workspace:root + '/work',collaborationWorkspaceId:'repo::'+root+'/notes'},
        bad:{...task,workspace:other,dispatchId:'wrong',pendingGateId:'hidden'},
        helper:{role:'sub-helper',parent:'bad',status:'active',dispatchId:'helper'},
        badCwd:{...task,cwd:other,dispatchId:'foreign'},
        badSelector:{...task,collaborationWorkspaceId:'repo::'+other,dispatchId:'another'}
      }},config,active,[],{...team,liveAgents,collect:r => collected.push(r.dispatchId)})
      assert.deepEqual(collected,['ctx_dev'])
      assert.equal(result.runtimeCounts.activeTasks,1)
      assert.equal(result.runtimeCounts.pendingGates,0)
    }
  })
}

for (const [bot,other] of [['lead','scholar'],['scholar','lead']] as const) {
  test('a contradictory ' + bot + ' focus cannot collect or label either Bot’s activity',() => {
    const config = fromSettings(), here = '/me/.orca/bots/' + bot, there = '/me/.orca/bots/' + other
    const id = 'folder::' + here
    const list = [{id,path:there,name:'repo'}]
    const tasks = {
      a:{...dev,collaborationBot:bot}, b:{...dev,collaborationBot:other,dispatchId:'other'},
      c:{...dev,workspace:there,pendingGateId:'gate'}, d:{...dev,workspace:id}
    }
    const collected: string[] = []
    const focus = {workspaceId:id,key:here,bot,path:there,displayName:id}
    const result = buildWorkbenchData({tasks,frozen:{[there]:['c']}},config,focus,list,
      {...team,liveAgents:[process('ctx_dev')],collect:r => collected.push(r.dispatchId)})
    assert.deepEqual(collected,[])
    assert.deepEqual(result.runtimeCounts,{activeTasks:0,pendingReviews:0,pendingGates:0,frozenLocks:0})
    assert.equal(result.workspaceMatrix.some(r => r.isFocused),false)
    assert.equal(result.hierarchy.unlinkedCount,0)
    assert.equal(summarizeAgents([{terminalId:'term',state:'working'}],focus).totalAgents,0)
  })

  test('mirrored ' + bot + ' task selectors cannot override a contradictory Bot path or parent',() => {
    const config = fromSettings(), here = '/me/.orca/bots/' + bot, there = '/me/.orca/bots/' + other
    const focus = {workspaceId:'current',key:here,bot,displayName:bot}
    const own = {...dev,collaborationBot:bot}
    const tasks = {
      a:{...own,workspace:there}, b:{...own,cwd:there}, c:{...own,workspace:'foreign'},
      d:{...own,collaborationWorkspaceId:'folder::'+there}, e:{...own,collaborationSource:'bot:'+other},
      h:{...own,role:'sub-helper',parent:'a',dispatchId:'helper'}, ok:{...own,dispatchId:'local'}
    }
    config.workspacePaths = {current:here,foreign:there}
    const collected: string[] = []
    const result = buildWorkbenchData({tasks},config,focus,[],{...team,collect:r => collected.push(r.dispatchId)})
    assert.deepEqual(collected,['local'])
    assert.equal(result.runtimeCounts.activeTasks,1)
    config.workspacePaths['folder::'+there] = here
    const ambiguous = buildWorkbenchData({tasks},config,focus,[],{...team,collect:r => collected.push(r.dispatchId)})
    assert.deepEqual(collected,['local'])
    assert.equal(ambiguous.runtimeCounts.activeTasks,0)
  })
}
