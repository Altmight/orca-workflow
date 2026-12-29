import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkWorkerWorktree, orca, orcaCli, retryRead, RetryWorktreeConflict, startWorker, workerWorktree } from '../src/orca-adapter.ts'
import { probeModels } from '../src/models.ts'
import { repairModelRows } from '../../plugin/src/models.ts'
import { workspaceKey } from '../../plugin/src/runtime.ts'
import { transient } from '../../plugin/src/transient.ts'

test('real adapter retries stderr-only transport loss, never transcript text or a mutation', t => {
  const cwd = mkdtempSync(join(tmpdir(),'wf-host-'))
  const previous = process.env
  process.env = {...previous, ORCA_CLI_COMMAND:process.execPath, ORCA_WF_RETRY_DELAY_MS:'0'}
  t.after(() => {
    process.env = previous
    rmSync(cwd,{recursive:true,force:true,maxRetries:3})
  })
  writeFileSync(join(cwd,'orchestration'), [
    "const fs = require('node:fs')",
    "fs.appendFileSync('attempts',process.argv[2] + '\\n')",
    "if (process.argv[2] === 'worker-read') console.log(JSON.stringify({ok:false,result:{transcript:'EPIPE'}}))",
    "else { console.error('Transport channel closed'); process.exitCode=1 }"
  ].join('\n'))
  for (const operation of ['worker-show','worker-read','worker-start']) {
    assert.throws(()=>orca([operation],cwd))
  }
  assert.deepEqual(readFileSync(join(cwd,'attempts'),'utf8').trim().split('\n'),
    ['worker-show','worker-show','worker-show','worker-read','worker-start'])
})

test('real adapter makes exactly one targeted repair for a persistent transient model row', t => {
  const cwd = mkdtempSync(join(tmpdir(),'wf-models-'))
  const previous = process.env
  process.env = {...previous, ORCA_CLI_COMMAND:process.execPath, ORCA_WF_RETRY_DELAY_MS:'0', ORCA_WF_NO_RETRY:'0'}
  t.after(() => {
    process.env = previous
    rmSync(cwd,{recursive:true,force:true,maxRetries:3})
  })
  const lost = {agent:'antigravity',error:'Antigravity lost track of its models'}
  const rows = [lost, {agent:'codex',models:[{id:'good'}]}, {agent:'dsh',models:[{id:'healthy'}]}]
  writeFileSync(join(cwd,'agent'), [
    "const fs = require('node:fs')",
    "const args = process.argv.slice(2,process.argv.indexOf('--environment'))",
    "fs.appendFileSync('attempts',args.join(' ') + '\\n')",
    'const rows = ' + JSON.stringify(rows),
    "console.log(JSON.stringify({ok:true,result:args.includes('--agent') ? rows[0] : rows}))"
  ].join('\n'))
  const {agents} = probeModels(undefined, 'project', (args, _cwd, timing) => orcaCli(args, cwd, timing))
  assert.deepEqual(readFileSync(join(cwd,'attempts'),'utf8').trim().split('\n'), [
    'models --worktree path:project', 'models --agent antigravity --worktree path:project'
  ])
  assert.equal(agents.antigravity.error,lost.error)
  assert.equal(agents.codex.models[0].id,'good')
  assert.equal(agents.dsh.models[0].id,'healthy')
})

test('bare model startup failures repair only that agent and permanent errors never retry', () => {
  const badRequest = {code:'bad_request',message:"couldn't start: missing required argument --agent"}
  for (const error of ["couldn't start", 'couldn’t start', badRequest, {...badRequest,message:"couldn't start"}]) {
    const calls: string[][] = []
    const {agents} = probeModels(undefined,'project', (args, _cwd, timing) => {
      calls.push(args)
      if (calls.length === 1) return {result:[
        {agent:'antigravity',error}, {agent:'codex',models:[{id:'good'}]}, {agent:'dsh',models:[{id:'healthy'}]}
      ]}
      assert.equal(timing?.singleAttempt,true)
      return {result:{agent:'antigravity',models:[{id:'recovered'}]}}
    })
    const expected = [['agent','models','--worktree','path:project']]
    if (typeof error === 'string') {
      expected.push(['agent','models','--agent','antigravity','--worktree','path:project'])
      assert.equal(agents.antigravity.models[0]?.id,'recovered')
    }
    assert.deepEqual(calls,expected)
    assert.equal(agents.codex.models[0].id,'good')
    assert.equal(agents.dsh.models[0].id,'healthy')
  }
})

test('only enumerated host reads retry twice with bounded jitter and remaining time', () => {
  for (const command of ['agent models','agent installed','bot list','repo list','worktree current',
    'orchestration worker-show','orchestration worker-read','orchestration worker-list','orchestration gate-list']) {
    let now = 100
    const budgets: number[] = []
    retryRead(command.split(' '),1000,remaining => {
      budgets.push(remaining)
      if (budgets.length < 3) throw {cause:{code:'ECONNRESET'}}
    },{now:()=>now,sleep:ms=>{ now+=ms },random:()=>0.2})
    assert.deepEqual(budgets,[1000,845,540],command)
  }
  for (const command of ['bot set','worktree create','agent launch','orchestration worker-start','orchestration send',
    'orchestration gate-create','orchestration gate-resolve','orchestration worker-release','orchestration worker-stop',
    'orchestration worker-show-more','new command']) {
    let calls = 0
    assert.throws(()=>retryRead(command.split(' '),1000,()=>{ calls++; throw Error('EPIPE') }))
    assert.equal(calls,1,command)
  }
})

test('transport retry ignores stdout, results and permanent errors, including mixed diagnostics', () => {
  for (const error of [{timeout:true},{code:'ETIMEDOUT'},{stderr:'socket hang up'}, {cause:{code:'EPIPE'}},
    'ECONNREFUSED','Transport channel closed','runtime_unavailable',"Antigravity couldn't start",'Antigravity lost track of its models']) {
    assert.equal(transient(error),true)
  }
  for (const error of [{stdout:'EPIPE'},{result:{text:'ECONNRESET'}},
    {message:'{"result":{"transcript":"socket hang up"}}',payload:{result:{transcript:'socket hang up'}}},
    'permission denied: EPIPE','invalid_argument: runtime_unavailable','schema validation: socket hang up',
    {cause:{code:'EACCES'},timeout:true},"couldn't start","couldn't start: missing configuration"]) {
    assert.equal(transient(error),false)
  }
  let calls = 0
  assert.throws(()=>retryRead(['orchestration','worker-read'],60000,remaining=>{
    assert.equal(remaining,90)
    calls++
    throw Error('ECONNRESET')
  },{now:()=>10,deadline:100,sleep:()=>assert.fail()}),/ECONNRESET/)
  assert.equal(calls,1)
})

const argumentFailures = [
  'missing_argument', 'unexpected_argument', 'bad_args', 'too-many-arguments', 'NOT_ENOUGH_ARGS',
  'missing_value', 'value_required', 'unexpected_value', 'missingOptionValue', 'flag_requires_value',
  'duplicate_option', 'unknown_parameter', 'argument_error', 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL',
  'EINVAL', 'missing operand', 'requires a value', 'expected an argument', 'argument --agent is required',
  'option --agent needs a value', '--agent requires an argument', 'too few positional arguments',
  'the following arguments are required: --agent', 'no value supplied', 'missing --agent',
  '--agent is required', '--agent must be a string', 'expected at least 1 argument', 'takes no arguments',
  'duplicate --agent', '--agent expects a string', '--agent provided twice', 'out_of_range'
]

test('permanent diagnostics override transient startup and transport errors before a retry', () => {
  const startup = "Antigravity couldn't start. Send your message to try again."
  const permanent = [
    'bad_request','invalid_argument','invalid_request','permission_denied','unauthorized','forbidden',
    'not_found','gate_not_found','consumer_fenced','run_required','conflict','unsupported',
    'missing required', ...argumentFailures,
    'unknown option','unknown flag','unrecognized','validation','invalid json','syntax error','schema'
  ]
  for (const error of [
    {code:'bad_request',message:"couldn't start: missing required argument --agent"},
    {message:"couldn't start: missing required argument --agent"},
    {message:'missing value',payload:{error:startup}},
    {message:"Other tool couldn't start"},
    ...permanent.map(code => ({code,message:startup})),
    ...permanent.map(message => ({timeout:true,cause:{message},stderr:'ECONNRESET'}))
  ]) {
    let calls = 0
    assert.throws(() => retryRead(['agent','models'],1000,() => {
      calls++
      throw error
    },{sleep:()=>assert.fail('unexpected backoff')}), e => e === error)
    assert.equal(calls,1,JSON.stringify(error))
  }
  for (const message of [startup,'Antigravity couldn’t start','Antigravity lost track of its models']) {
    let calls = 0
    const result = retryRead(['agent','models'],1000,() => {
      if (++calls === 1) throw Error(message)
      return 'recovered'
    },{sleep:()=>{}})
    assert.equal(result,'recovered')
    assert.equal(calls,2,message)
  }
})

test('argument failures suppress both CLI and sidebar model row repairs', async () => {
  for (const code of argumentFailures) {
    const error = {code,message:"couldn't start"}
    let calls = 0
    const result = probeModels(undefined,'project',() => {
      calls++
      return {result:[{agent:'antigravity',error},{agent:'codex',models:[{id:'healthy'}]}]}
    })
    assert.equal(calls,1,code)
    assert.equal(result.agents.codex.models[0].id,'healthy')
    let repairs = 0
    await repairModelRows(result,async () => { repairs++; return {} })
    assert.equal(repairs,0,code)
  }
})

test('unrelated failures override scope option diagnostics throughout the error chain', () => {
  const message = 'Unknown option --worktree'
  for (const error of [
    {code:'unauthorized',message}, {code:'unauthenticated',message},
    {cause:{code:'authorization_failed'},stderr:'Unsupported option --workspace'},
    {payload:{error:{code:'auth_required',message}}}, {code:'runtime_access_denied',message},
    {code:'ETIMEDOUT',message}, {timeout:true,message}, {code:'ECONNRESET',message},
    {message:'--agent expects a string',payload:{error:message}},
    ...argumentFailures.flatMap(diagnostic => [
      {code:diagnostic,message},
      {cause:{message:diagnostic},stderr:'unsupported option --workspace'},
      {payload:{error:{message:message + ': ' + diagnostic}}},
      {message:diagnostic + ': --worktree is unsupported'}
    ])
  ]) {
    const calls: string[][] = []
    assert.throws(() => probeModels('codex','project',args => {
      calls.push(args)
      if (args.includes('--worktree')) throw error
      return {agent:'codex',models:[{id:'global'}]}
    }), e => e === error)
    assert.deepEqual(calls,[['agent','models','--agent','codex','--worktree','path:project']])
  }
})

test('only explicit scope option rejection permits an unscoped model lookup', () => {
  const base = ['agent','models','--agent','codex']
  const scoped = [...base,'--worktree','path:project']
  for (const name of ['worktree','workspace']) {
    const flag = '--' + name
    for (const message of [
      'Unknown option ' + flag, 'Unknown flag ' + flag, 'unrecognized option ' + flag,
      'unrecognized arguments: ' + flag, 'unexpected argument "' + flag + '" found',
      "does not support the flag '" + flag + "'", flag + ' is not supported',
      'unrecognized command-line option ' + flag, 'does not support the ' + flag + ' option',
      'unsupported option ' + name, 'invalid flag ' + flag, 'invalid option: ' + flag,
      'invalid_argument: ' + flag + ' is unsupported', 'invalid_argument: ' + flag + ' is unknown',
      'invalid_argument: ' + flag + ' option is unrecognized',
      'does not accept the ' + flag + ' flag', 'unsupported option: ' + flag,
      'unexpected flag ' + flag, 'unrecognized argument ' + flag,
      'error: unknown option \'' + flag + '\'', 'invalid_argument\nUnknown option ' + flag,
      'unsupported\nunsupported flag ' + flag, 'error: invalid_argument: unknown option ' + flag
    ]) {
      const calls: string[][] = []
      const result = probeModels('codex','project',args=>{
        calls.push(args)
        if (args.includes('--worktree')) throw Error(message)
        return {agent:'codex',models:[{id:'global'}]}
      })
      assert.equal(result.agents.codex.models[0].id,'global',message)
      assert.deepEqual(calls,[scoped,base],message)
    }
  }
})

test('domain failures and invalid scope values never select a global default', () => {
  const scoped = ['agent','models','--agent','codex','--worktree','path:project']
  for (const message of ['unsupported model for workspace','unsupported model for --workspace',
    'unsupported model for worktree','unsupported model for --worktree','worktree not found',
    'invalid_argument: --worktree path is unsupported','invalid_argument: --worktree unknown model',
    'workspace not found','permission denied for workspace','timed out querying --workspace',
    'unknown option --other for --workspace','unknown option --workspace-extra',
    'invalid_argument: invalid workspace path','unknown flag --worktree: permission denied',
    'invalid_argument: unsupported --worktree selector path:project',
    'unsupported --workspace selector', 'unknown --worktree', 'unsupported --worktree',
    'invalid_argument: --worktree is unsupported for this target',
    'unknown option --workspace: invalid value','invalid flag --worktree: model mismatch',
    'unsupported option --worktree path:project', 'unknown option --workspace id:missing',
    'unknown flag --worktree branch:main', '--worktree is unsupported\ninvalid worktree',
    'invalid workspace: unsupported option --workspace', '--workspace is unknown: does not exist']) {
    const error = new Error(message)
    const calls: string[][] = []
    assert.throws(()=>probeModels('codex','project',args=>{
      calls.push(args)
      if (args.includes('--worktree')) throw error
      return {agent:'codex',models:[{id:'global'}]}
    }), e=>e === error, message)
    assert.deepEqual(calls,[scoped],message)
  }
})

test('model probes retain workspace on lookup or transport failure and repair only a transient row', () => {
  for (const message of ['Not a worktree','ETIMEDOUT','permission denied','unknown option --other','invalid schema']) {
    const calls: string[][] = []
    assert.throws(()=>probeModels('codex','project', args=>{calls.push(args); throw Error(message)}))
    assert.equal(calls.length,1)
    assert.ok(calls[0].includes('path:project'))
  }
  const calls: string[][] = []
  const {agents} = probeModels(undefined,'project', args=>{
    calls.push(args)
    return calls.length === 1 ? {result:[
      {agent:'antigravity',error:'Antigravity lost track of its models'},
      {agent:'codex',models:[{id:'good'}]}, {agent:'dsh',error:'permission denied'}
    ]} : {result:{agent:'antigravity',models:[{id:'recovered'}]}}
  })
  assert.deepEqual(calls,[['agent','models','--worktree','path:project'],
    ['agent','models','--agent','antigravity','--worktree','path:project']])
  assert.equal(agents.antigravity.models[0].id,'recovered')
  assert.equal(agents.codex.models[0].id,'good')
  assert.equal(agents.dsh.error,'permission denied')
})

test('probeModels --agent omits unqueried agents instead of emitting empty placeholders', () => {
  const codexOnly = probeModels('codex', 'project', () => ({ agent: 'codex', models: [{ id: 'gpt-6.3-astra', isDefault: true }] }))
  assert.deepEqual(Object.keys(codexOnly.agents), ['codex'])
  assert.equal(codexOnly.agents.codex.models[0].id, 'gpt-6.3-astra')
  assert.equal(codexOnly.agents.antigravity, undefined)
  assert.equal(codexOnly.agents.dsh, undefined)
  const claudeOnly = probeModels('claude', 'project', () => ({ agent: 'claude', models: [{ id: 'claude-sonnet' }] }))
  assert.deepEqual(Object.keys(claudeOnly.agents), ['claude'])
  const emptyQueried = probeModels('antigravity', 'project', () => ({ agent: 'antigravity', models: [] }))
  assert.deepEqual(Object.keys(emptyQueried.agents), ['antigravity'])
  assert.deepEqual(emptyQueried.agents.antigravity, { agent: 'antigravity', models: [] })
})

const residualStartFailed = (dispatchId: string, taskId: string, terminal: string, workspace: string) => ({
  ok: false,
  result: {
    dispatchId,
    taskId,
    state: 'failed',
    terminal,
    workspace,
    failedStage: 'dispatch_input',
    lastError: "The dispatch preamble was not delivered (startFailed): Antigravity couldn't start.",
    residualResources: ['terminal ' + terminal]
  }
})

const postReleaseShow = (dispatchId: string, taskId: string, terminal: string, extra: Record<string, any>) => ({
  ok: true,
  result: {
    dispatchId,
    taskId,
    state: 'failed',
    stage: 'dispatch_input',
    liveness: 'exited',
    terminal,
    terminalState: 'released',
    lastError: "The dispatch preamble was not delivered (startFailed): Antigravity couldn't start.",
    ...extra
  }
})

test('bare folder:<id> cannot spoof a Git repo worktree in checkWorkerWorktree or startWorker retry, while non-Git folders remain allowed', t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-folder-guard-'))
  const previous = process.env
  process.env = { ...previous, GIT_CEILING_DIRECTORIES: root }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[key]
  t.after(() => {
    process.env = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  })
  const nonGitDir = workspaceKey(join(root, 'plain-folder'))
  const gitDir = workspaceKey(join(root, 'git-repo'))
  mkdirSync(nonGitDir, { recursive: true })
  mkdirSync(gitDir, { recursive: true })
  execFileSync('git', ['init', '--quiet', gitDir])

  const folderId = 'folder:11111111-2222-3333-4444-555555555555'
  const folderTree = workerWorktree({ result: { workspace: folderId } })

  // Non-Git folder allows bare folder:<id>
  assert.doesNotThrow(() => checkWorkerWorktree(folderTree, { cwd: nonGitDir, worktree: 'current' }, 'Worker', true))

  for (const cwd of [gitDir,nonGitDir]) {
    const mixed = workerWorktree({workspace:folderId,worktreePath:cwd})
    for (const tree of [folderTree,mixed]) {
      assert.throws(()=>checkWorkerWorktree(tree,{cwd,worktree:'path:'+cwd}),/worktree mismatch/)
    }
    if (cwd === gitDir) assert.throws(()=>checkWorkerWorktree(mixed,{cwd,worktree:'current'}),/worktree mismatch/)
  }

  // Git repo rejects bare folder:<id> unless explicit id:folder:... selector was given
  assert.throws(() => checkWorkerWorktree(folderTree, { cwd: gitDir, worktree: 'current' }, 'Worker', false), /worktree mismatch/i)
  assert.throws(() => checkWorkerWorktree(folderTree, { cwd: gitDir, worktree: 'current' }, 'Worker', true), /worktree mismatch/i)
  assert.throws(() => checkWorkerWorktree(folderTree, { cwd: gitDir, worktree: 'path:' + gitDir }, 'Worker', true), /worktree mismatch/i)
  assert.doesNotThrow(() => checkWorkerWorktree(folderTree, { cwd: gitDir, worktree: 'id:' + folderId }, 'Worker', true))

  // startWorker retry: clean startFailed followed by bare folder:<id> is rejected for Git repo, allowed for non-Git folder
  const cleanStartFailed = { ok: false, failedStage: 'dispatch_input', state: 'failed', started: false, error: 'startFailed' }
  const runCleanRetry = (cwd: string) => {
    let attempts = 0
    return startWorker(
      () => {
        attempts++
        if (attempts === 1) return cleanStartFailed
        return { ok: true, result: { dispatchId: 'ctx_2', taskId: 'task_2', workspace: folderId } }
      },
      ['worker-start', '--worktree', 'current'],
      cwd,
      () => {}
    )
  }
  assert.throws(() => runCleanRetry(gitDir), err => err instanceof RetryWorktreeConflict)
  const nonGitStarted = runCleanRetry(nonGitDir)
  assert.equal(nonGitStarted.dispatchId, 'ctx_2')
  assert.equal(nonGitStarted.worktreeId, folderId)

  // Residual startFailed returning bare folder:<id> in a Git repo fails closed before worker-release
  const calls: string[][] = []
  assert.throws(() => startWorker(
    args => {
      calls.push(args)
      return residualStartFailed('ctx_git1', 'task_git1', 'structworker_1', folderId)
    },
    ['worker-start', '--worktree', 'current'],
    gitDir,
    () => {}
  ), err => err instanceof RetryWorktreeConflict)
  assert.deepEqual(calls.map(c => c[0]), ['worker-start'])
})

test('worker-release worktree conflicts throw RetryWorktreeConflict with conflicting paths and prevent retry', t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-release-tree-'))
  const previous = process.env
  process.env = { ...previous, GIT_CEILING_DIRECTORIES: root }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[key]
  t.after(() => {
    process.env = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  })
  const repoDir = workspaceKey(join(root, 'repo'))
  const otherDir = workspaceKey(join(root, 'other'))
  const childDir = workspaceKey(join(root, 'child'))
  const nonGitDir = workspaceKey(join(root, 'plain'))
  for (const d of [repoDir, otherDir, childDir, nonGitDir]) mkdirSync(d, { recursive: true })
  execFileSync('git', ['init', '--quiet', repoDir])

  // 1. Conflicting path on worker-release throws RetryWorktreeConflict and preserves both locked & release paths
  {
    const calls: string[][] = []
    let retried = false
    assert.throws(() => startWorker(
      args => {
        calls.push(args)
        if (args[0] === 'worker-start') return residualStartFailed('ctx_r1', 'task_r1', 'structworker_1', 'repo_1::' + repoDir)
        if (args[0] === 'worker-release') {
          return { ok: true, result: { dispatchId: 'ctx_r1', state: 'released', worktree: { path: otherDir, id: 'repo_2::' + otherDir } } }
        }
        throw new Error('unexpected call ' + args[0])
      },
      ['worker-start', '--worktree', 'current'],
      repoDir,
      () => { retried = true }
    ), err => {
      assert.ok(err instanceof RetryWorktreeConflict)
      assert.ok(err.paths?.includes(repoDir))
      assert.ok(err.paths?.includes(otherDir))
      return true
    })
    assert.deepEqual(calls.map(c => c[0]), ['worker-start', 'worker-release'])
    assert.equal(retried, false)
  }

  // 2. Conflicting worktreeId on worker-release (non-Git folder) throws RetryWorktreeConflict
  {
    const calls: string[][] = []
    let retried = false
    assert.throws(() => startWorker(
      args => {
        calls.push(args)
        if (args[0] === 'worker-start') return residualStartFailed('ctx_f1', 'task_f1', 'structworker_1', 'folder:1111-2222')
        if (args[0] === 'worker-release') {
          return { ok: true, result: { dispatchId: 'ctx_f1', state: 'released', workspace: 'folder:9999-8888' } }
        }
        throw new Error('unexpected call ' + args[0])
      },
      ['worker-start', '--worktree', 'current'],
      nonGitDir,
      () => { retried = true }
    ), err => err instanceof RetryWorktreeConflict)
    assert.deepEqual(calls.map(c => c[0]), ['worker-start', 'worker-release'])
    assert.equal(retried, false)
  }

  // 3. creating (new-child): worker-release pointing back at parent workspace throws RetryWorktreeConflict with both paths
  {
    const calls: string[][] = []
    let retried = false
    assert.throws(() => startWorker(
      args => {
        calls.push(args)
        if (args[0] === 'worker-start') {
          return {
            ...residualStartFailed('ctx_c1', 'task_c1', 'structworker_1', 'repo_1::' + childDir),
            result: {
              ...residualStartFailed('ctx_c1', 'task_c1', 'structworker_1', 'repo_1::' + childDir).result,
              worktree: { path: childDir, id: 'repo_1::' + childDir }
            }
          }
        }
        if (args[0] === 'worker-release') {
          return { ok: true, result: { dispatchId: 'ctx_c1', state: 'released', worktree: { path: repoDir } } }
        }
        throw new Error('unexpected call ' + args[0])
      },
      ['worker-start', '--worktree', 'new-child'],
      repoDir,
      () => { retried = true }
    ), err => {
      assert.ok(err instanceof RetryWorktreeConflict)
      assert.ok(err.paths?.includes(childDir))
      assert.ok(err.paths?.includes(repoDir))
      return true
    })
    assert.deepEqual(calls.map(c => c[0]), ['worker-start', 'worker-release'])
    assert.equal(retried, false)
  }

  // 4. Malformed worktree evidence on worker-release throws RetryWorktreeConflict
  {
    const calls: string[][] = []
    assert.throws(() => startWorker(
      args => {
        calls.push(args)
        if (args[0] === 'worker-start') return residualStartFailed('ctx_m1', 'task_m1', 'structworker_1', 'repo_1::' + repoDir)
        if (args[0] === 'worker-release') {
          return { ok: true, result: { dispatchId: 'ctx_m1', state: 'released', worktree: { path: 'relative/invalid' } } }
        }
        throw new Error('unexpected call ' + args[0])
      },
      ['worker-start', '--worktree', 'current'],
      repoDir,
      () => {}
    ), err => err instanceof RetryWorktreeConflict)
    assert.deepEqual(calls.map(c => c[0]), ['worker-start', 'worker-release'])
  }

  // 5. Real Orca worker-release omitting workspace fields succeeds cleanly and proceeds to retry
  {
    let starts = 0
    const started = startWorker(
      args => {
        if (args[0] === 'worker-start') {
          starts++
          if (starts === 1) return residualStartFailed('ctx_ok1', 'task_ok1', 'structworker_1', 'repo_1::' + repoDir)
          return { ok: true, result: { dispatchId: 'ctx_ok2', taskId: 'task_ok1', workspace: 'repo_1::' + repoDir } }
        }
        if (args[0] === 'worker-release') return { ok: true, result: { dispatchId: 'ctx_ok1', state: 'released' } }
        if (args[0] === 'worker-show') return postReleaseShow('ctx_ok1', 'task_ok1', 'structworker_1', { workspace: 'repo_1::' + repoDir })
        throw new Error('unexpected call ' + args[0])
      },
      ['worker-start', '--worktree', 'current'],
      repoDir,
      () => {}
    )
    assert.equal(started.dispatchId, 'ctx_ok2')
  }
})

test('post-release worker-show worktree path conflict preserves showTree paths on RetryWorktreeConflict', t => {
  const root = mkdtempSync(join(tmpdir(), 'wf-show-tree-'))
  const previous = process.env
  process.env = { ...previous, GIT_CEILING_DIRECTORIES: root }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete process.env[key]
  t.after(() => {
    process.env = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  })
  const repoDir = workspaceKey(join(root, 'repo'))
  const conflictingDir = workspaceKey(join(root, 'conflicting'))
  const childDir = workspaceKey(join(root, 'child'))
  for (const d of [repoDir, conflictingDir, childDir]) mkdirSync(d, { recursive: true })
  execFileSync('git', ['init', '--quiet', repoDir])

  // 1. Existing worktree: worker-show returns a conflicting worktree path -> preserved in RetryWorktreeConflict.paths
  {
    const calls: string[][] = []
    let retried = false
    assert.throws(() => startWorker(
      args => {
        calls.push(args)
        if (args[0] === 'worker-start') return residualStartFailed('ctx_s1', 'task_s1', 'structworker_1', 'repo_1::' + repoDir)
        if (args[0] === 'worker-release') return { ok: true, result: { dispatchId: 'ctx_s1', state: 'released' } }
        if (args[0] === 'worker-show') {
          return postReleaseShow('ctx_s1', 'task_s1', 'structworker_1', {
            worktree: { path: conflictingDir, id: 'repo_2::' + conflictingDir }
          })
        }
        throw new Error('unexpected call ' + args[0])
      },
      ['worker-start', '--worktree', 'current'],
      repoDir,
      () => { retried = true }
    ), err => {
      assert.ok(err instanceof RetryWorktreeConflict)
      assert.ok(err.paths?.includes(repoDir))
      assert.ok(err.paths?.includes(conflictingDir))
      return true
    })
    assert.deepEqual(calls.map(c => c[0]), ['worker-start', 'worker-release', 'worker-show'])
    assert.equal(retried, false)
  }

  // 2. new-child worktree: worker-show returns parent repoDir -> preserved in RetryWorktreeConflict.paths
  {
    const calls: string[][] = []
    let retried = false
    assert.throws(() => startWorker(
      args => {
        calls.push(args)
        if (args[0] === 'worker-start') {
          return {
            ...residualStartFailed('ctx_sc1', 'task_sc1', 'structworker_1', 'repo_1::' + childDir),
            result: {
              ...residualStartFailed('ctx_sc1', 'task_sc1', 'structworker_1', 'repo_1::' + childDir).result,
              worktree: { path: childDir, id: 'repo_1::' + childDir }
            }
          }
        }
        if (args[0] === 'worker-release') return { ok: true, result: { dispatchId: 'ctx_sc1', state: 'released' } }
        if (args[0] === 'worker-show') {
          return postReleaseShow('ctx_sc1', 'task_sc1', 'structworker_1', {
            worktree: { path: repoDir, id: 'repo_1::' + repoDir }
          })
        }
        throw new Error('unexpected call ' + args[0])
      },
      ['worker-start', '--worktree', 'new-child'],
      repoDir,
      () => { retried = true }
    ), err => {
      assert.ok(err instanceof RetryWorktreeConflict)
      assert.ok(err.paths?.includes(childDir))
      assert.ok(err.paths?.includes(repoDir))
      return true
    })
    assert.deepEqual(calls.map(c => c[0]), ['worker-start', 'worker-release', 'worker-show'])
    assert.equal(retried, false)
  }
})
