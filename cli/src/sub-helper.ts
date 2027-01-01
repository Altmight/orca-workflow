import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, win32 } from 'node:path'
import { helperAgents, helperModel, helperSelection } from '../../plugin/src/collaboration.ts'
import type { RuntimeConfig } from '../../plugin/src/policy.ts'
import { workspaceKey } from '../../plugin/src/runtime.ts'
import { errorSignals, transient } from '../../plugin/src/transient.ts'
import type { Timing } from './advance.ts'
import type { parse } from './arguments.ts'
import { preflight, type CollaborationFor } from './dispatch.ts'
import { lastHelperReply, readReviewPages } from './finish.ts'
import { effortAdvice, helperCatalog, lowerEfforts } from './models.ts'
import { type Adapter, checkWorkerIdentity, checkWorkerWorktree, ConfirmedStartFailure, followUpDelivery, followUpItem, orca, selectorPath, settlement,
  startWorker, UncertainStart, UnsupportedEffort, workerFailureExit, workerWorktree } from './orca-adapter.ts'
import { checkHelperInstalled } from './preflight.ts'
import { checkPrompt } from './privacy.ts'
import { showTrackedWorker } from './recovery.ts'
import { assertNoHelperWriter, assertUnchanged, assertWorkerAvailable, assertWorkerLease, available, checkFrozen, clearReservation,
  failReservation, inWorkspace, isFrozen, reserve, rotateWorker, startGuards, task, transaction, type State, type Task } from './state.ts'
import { allowedTargets, baselineManifest, contains, gitHead, gitRoot, writableScope } from './workspace.ts'

type Input = ReturnType<typeof parse>
type Result = NonNullable<Task['helperResult']>
const compact = (value: unknown, length = 360) => String(value ?? '').replace(/\s+/g,' ').trim().slice(0,length)
const at = () => new Date().toISOString()
const mode = (t: Task) => t.writable.length ? 'writable' : 'readonly'

function route(t: Task) {
  return {requestedAgent:t.requestedAgent,requestedModel:t.requestedModel,effectiveAgent:t.agent,
    effectiveModel:t.model ?? null,fallbackUsed:!!t.fallbackUsed,fallbackReason:t.fallbackReason ?? null}
}

function output(t: Task, result: Partial<Result> = {}) {
  const details = {ok:true,exitCode:null,changedPaths:[],outOfScopePaths:[],summary:'',evidence:[],...result}
  return {mode:mode(t),reused:(t.helperUses ?? 1) > 1,helperTaskId:t.id,dispatchId:t.dispatchId,item:t.item,
    agent:t.agent,model:t.model ?? null,...route(t),...details,
    text:t.id + ' ' + (details.reason || details.summary || t.status)}
}

export function helperReply(text: string) {
  const evidence: Result['evidence'] = []
  const body = text.split('ORCA_WF_HELPER_JSON').at(-1)!
  try {
    const data = JSON.parse(body.slice(body.indexOf('{'),body.lastIndexOf('}')+1))
    if (typeof data.summary === 'string') {
      for (const row of Array.isArray(data.evidence) ? data.evidence : []) {
        if (typeof row?.file === 'string' && Number.isSafeInteger(row.line) && row.line > 0) {
          evidence.push({file:compact(row.file,160),line:row.line,note:compact(row.note,120)})
          if (evidence.length === 6) break
        }
      }
      return {summary:compact(data.summary),evidence,exitCode:Number.isSafeInteger(data.exitCode) ? Number(data.exitCode) : undefined}
    }
  } catch { /* A plain brief is acceptable. Never forward raw transcripts. */ }
  return {summary:compact(text),evidence}
}

function scope(parent: Task, root: string, paths: string[]) {
  const allowed = allowedTargets(parent,root)
  return [...new Set(paths.map(raw => {
    const parts = raw.split(/[\\/]/)
    const target = resolve(root,...parts)
    if (!raw.trim() || raw !== raw.trim() || isAbsolute(raw) || win32.isAbsolute(raw) || raw.includes(':') || parts.includes('..') ||
        !contains(root,target) || !allowed.some(dir => contains(dir,target))) {
      throw new Error('Outside parent --writable scope or unsafe path: ' + raw)
    }
    let path = root
    for (const part of parts) {
      path = join(path,part)
      if (part.toLowerCase() === '.git' || lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink()) {
        throw new Error('Unsafe helper path: ' + raw)
      }
    }
    return relative(root,target).replaceAll('\\','/') || '.'
  }))]
}

function validateParent(s: State, id: string, write: boolean) {
  const p = available(task(s,id))
  if (p.status !== 'active' || isFrozen(s,p) || !p.orcaTaskId || !p.dispatchId) throw new Error('Expected active parent')
  checkFrozen(s,p.cwd,p.workspace)
  if (p.role === 'review') {
    if (write || p.delegation !== 'helper-readonly') throw new Error('Review requires helper-readonly and forbids --writable')
    const dev = task(s,p.parent!)
    if (dev.status !== 'active' || dev.role !== 'dev' || dev.latestReview !== id || dev.cwd !== p.cwd ||
        dev.worktree !== p.worktree || isFrozen(s,dev)) throw new Error('Stale or invalid review parent')
  } else if (p.role !== 'dev' || !['auto','required'].includes(p.delegation)) {
    throw new Error('Only a delegating dev or helper-readonly review can dispatch helpers. No nested delegation.')
  }
  if (write) {
    assertNoHelperWriter(s,id)
    if (p.pendingGateId || Object.values(s.tasks).some(r => r.parent === p.id && r.role === 'review' && r.status === 'active')) {
      throw new Error('Cannot start writable helper during review or a human gate')
    }
  }
  return p
}

// Lease only the helper. Its parent remains unchanged even on a failed launch.
function acquire(input: Input, config: RuntimeConfig, collaborationFor: CollaborationFor) {
  const {options:o,writable,required} = input
  const write = writable.length > 0
  const parent = transaction(s => validateParent(s,required('parent-task'),write))
  if (write && o.readonly || !write && !o.readonly && parent.role === 'dev') {
    throw new Error('Choose exactly one of --readonly or --writable <subpaths...>')
  }
  const goal = o['goal-file'] ? readFileSync(o['goal-file'],'utf8').replace(/^\uFEFF/,'') : required('goal')
  if (!goal.trim()) throw new Error('Empty helper goal')
  checkPrompt(goal)
  const {profile,mode:currentMode,collaborationSource} = collaborationFor(parent.workspace,parent)
  if (currentMode === 'off' || parent.role === 'review' && currentMode !== 'team') throw new Error('Mode does not permit helper')
  const agent = helperAgents.find(a => a === (o.agent ?? profile.roles.helper))
  if (!agent) throw new Error('Disabled or invalid helper agent')
  const saved = agent === profile.roles.helper ? helperSelection(profile) : undefined
  const model = o.model ?? saved?.model ?? (agent === 'dsh' ? helperModel : undefined)
  const effort = o.effort ?? saved?.effort
  const root = gitRoot(parent.cwd)
  const cwd = root ?? parent.cwd
  const target = selectorPath(parent.worktree)
  if (parent.needsWorktreeConfirmation || (target ? workspaceKey(target) !== cwd && workspaceKey(target) !== parent.cwd
    : !parent.worktree.startsWith('id:')) || (!root && parent.initialHead)) {
    throw new Error('Cannot verify dev worktree ownership')
  }
  const paths = write ? scope(parent,cwd,writable) : []
  const limit = write ? config.maxWritablePerParent ?? 3 : config.maxReadonlyPerParent ?? 6
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid helper budget')
  return transaction(s => {
    assertUnchanged(validateParent(s,parent.id,write),parent)
    checkFrozen(s,cwd)
    if (write && !root && s.locks[cwd] !== parent.id) throw new Error('Missing parent write lock')
    const peers = Object.values(s.tasks).filter(t => t.role === 'sub-helper' && t.parent === parent.id &&
      Boolean(t.writable.length) === write)
    const used = peers.reduce((n,t) => n + (t.helperUses ?? 1),0)
    if (used >= limit) {
      const reason = 'Helper budget exhausted. Continue directly.'
      return {refused:{ok:false,reason,text:reason,mode:write ? 'writable' : 'readonly',used,limit}}
    }
    const bound = !write && peers.find(t => t.helperBound)
    if (bound) {
      available(bound)
      if (isFrozen(s,bound) || bound.cwd !== cwd || !bound.dispatchId || bound.requestedAgent !== agent ||
          bound.requestedModel !== (model ?? null) || (o.effort && bound.effort !== effort)) {
        throw new Error('Bound helper unavailable or selection changed. Inspect and stop ' + bound.id + ' first.')
      }
      return {parent,lease:reserve(bound,'send'),nextGoal:goal}
    }
    const id = parent.id + '-helper-' + randomUUID().slice(0,8)
    if (id in s.tasks) throw new Error('Helper task ID collision')
    const lease = s.tasks[id] = reserve({id,role:'sub-helper',parent:parent.id,item:parent.item,mode:currentMode,agent,goal,
      model,effort,requestedAgent:agent,requestedModel:model ?? null,fallbackUsed:false,fallbackReason:null,
      workspace:parent.workspace,cwd,worktree:parent.worktree,writable:paths,delegation:'forbidden',collaborationSource,
      status:'active',dispatchId:'',orcaTaskId:'',children:[],rev:1,reworkUsed:0,maxRework:0,helperUses:1,
      helperBound:!write},'worker-start')
    return {parent,lease}
  })
}

function prompt(t: Task) {
  return ['[triad-wf role=sub-helper delegation=forbidden' + (t.writable.length ? '' : ' READ-ONLY') + ']',
    'Task: ' + t.id,t.goal,t.writable.length ? 'Writable paths only (worktree root): ' + JSON.stringify(t.writable) :
      'Read-only inspection. No changes.',
    'Never delegate or spawn workers. Return only ORCA_WF_HELPER_JSON with this shape:',
    '{"exitCode":0,"summary":"brief outcome","evidence":[{"file":"path","line":1,"note":"finding"}]}'].join('\n')
}

function unavailable(error: unknown) {
  const detail = errorSignals(error)
  return transient(error,'model-row') ||
    /(?:dsh|agent|binary|executable)[ _-]+(?:is )?(?:not[ _-](?:installed|found|available)|unavailable)|\bENOENT\b/i.test(detail) ||
    /not (?:signed|logged) in|unauthenticated|unauthorized|missing[ _-](?:credentials?|auth|DEEPSEEK_API_KEY)|auth(?:entication)?[ _-]required/i.test(detail) ||
    /DSH .*: configure |temporarily unavailable/i.test(detail)
}

function run(lease: Task, parent: Task, nextGoal: string | undefined, input: Input, call: Adapter, host: Adapter) {
  const reused = nextGoal !== undefined
  const t = {...lease}
  if (reused) t.goal = nextGoal
  const spec = prompt(t)
  let uncertain = false
  let checkingAgent = false
  let dispatchId = t.dispatchId, taskId = t.orcaTaskId
  function save(action: string, reason: string) {
    lease = transaction(s => {
      const current = task(s,t.id)
      assertUnchanged(current,lease)
      assertUnchanged(available(task(s,parent.id)),parent)
      checkFrozen(s,parent.workspace,t.cwd)
      Object.assign(current,t,route(t))
      s.audit.push({at:at(),task:t.id,action,reason,...route(t),effortFallback:t.effortFallback})
      return current
    })
  }
  function launch() {
    checkingAgent = true
    const live = (call === orca || process.env.ORCA_WF_PREFLIGHT === '1') && process.env.ORCA_WF_SKIP_PREFLIGHT !== '1'
    if (live && t.agent !== 'antigravity') checkHelperInstalled(t.agent,host)
    const bareAntigravity = t.agent === 'antigravity' && !t.model && !t.effort
    let choice: ReturnType<typeof helperCatalog>
    try { choice = helperCatalog(t.agent,t.model,!!t.fallbackUsed,host,t.cwd) }
    catch (error) {
      if ((!t.model && !bareAntigravity) || t.fallbackUsed || t.effort || (t.agent === 'dsh' && unavailable(error))) throw error
      choice = {model:t.model,supported:[],safeEffort:undefined}
    }
    const {supported,safeEffort} = choice
    const model = bareAntigravity && !supported.length ? undefined : choice.model
    if ((t.model || (bareAntigravity && model && supported.length)) && !t.effort && safeEffort) {
      t.effort = safeEffort
      t.effortSource = 'model-default'
    }
    t.model = model
    if (t.effort && !model) throw new Error('Cannot resolve model for --effort')
    preflight(t.agent,call,model,host)
    checkingAgent = false
    const requested = t.effort
    function downgrade(reason: string, useDefault = false) {
      if (input.options.effort) throw new Error(reason + effortAdvice(t.effort!,supported))
      t.effort = useDefault ? undefined : lowerEfforts(t.effort!,supported)[0]
      t.effortFallback = {requested:requested!,applied:t.effort ?? null,reason:compact(reason),source:t.effortSource ?? t.collaborationSource ?? 'default'}
      save('effort-fallback',t.effortFallback.reason)
    }
    if (t.effort && supported.length && !supported.includes(t.effort)) downgrade('Unsupported effort ' + t.effort)
    const args = ['worker-start','--agent',t.agent,'--worktree',t.worktree,'--parent',parent.orcaTaskId,
      '--task-title',t.id,'--spec',spec]
    if (model) args.push('--model',model)
    if (parent.item) args.push('--item',parent.item)
    if (t.writable.length) {
      scope(parent,t.cwd,t.writable)
      const root = gitRoot(t.cwd)
      t.initialHead = root ? gitHead(root) : undefined
      t.manifest = baselineManifest(t.cwd,root,true)
    }
    save(t.fallbackUsed ? 'helper-fallback' : 'helper-launch',t.fallbackReason ?? mode(t))
    for (let attempt = 0; ; attempt++) {
      try {
        checkingAgent = true
        return startWorker(call,t.effort ? [...args,'--effort',t.effort] : args,t.cwd,
          startGuards(lease,s=>assertUnchanged(available(task(s,parent.id)),parent)))
      } catch (error) {
        if (!(error instanceof UnsupportedEffort) || !t.effort || attempt >= 2) throw error
        checkingAgent = false
        downgrade(error.message,attempt === 1)
      }
    }
  }

  try {
    if (reused) {
      if (t.item && parent.item && t.item !== parent.item) throw new Error('Bound helper belongs to a different Item')
      const target = {...t,item:t.item ?? parent.item}
      const itemArgs = followUpItem(showTrackedWorker(call,target),target)
      // Charge the use and retire the old result only after the read succeeds.
      lease = transaction(s => {
        const current = task(s,t.id)
        assertUnchanged(current,lease)
        assertUnchanged(available(task(s,parent.id)),parent)
        checkFrozen(s,parent.workspace,t.cwd)
        current.helperUses = (current.helperUses ?? 1) + 1
        current.goal = t.goal
        delete current.note
        delete current.completedAt
        delete current.helperResult
        return current
      })
      uncertain = true
      const reply = call(['send','--to','dispatch:' + t.dispatchId,'--type','handoff','--subject',t.id,'--body',spec,
        ...itemArgs],t.cwd)
      const sent = followUpDelivery(reply,target,itemArgs,true)
      checkWorkerWorktree(workerWorktree(reply,true),t,'Helper follow-up')
      if (sent) {
        dispatchId = sent.dispatchId
        taskId = sent.taskId
      }
    } else {
      let started
      try { started = launch() }
      catch (error) {
        if (!checkingAgent || t.agent !== 'dsh' || error instanceof UncertainStart || error instanceof ConfirmedStartFailure || error instanceof UnsupportedEffort || !unavailable(error)) throw error
        t.fallbackUsed = true
        t.fallbackReason = compact(errorSignals(error),180)
        t.agent = 'codex'
        t.model = undefined
        t.effort = input.options.effort
        t.effortSource = undefined
        started = launch()
      }
      uncertain = true
      dispatchId = started.dispatchId
      taskId = started.taskId
      if ((started.path && workspaceKey(started.path) !== t.cwd) ||
          (started.worktreeId && t.worktree.startsWith('id:') && 'id:' + started.worktreeId !== t.worktree)) {
        throw new Error('Helper worktree mismatch')
      }
    }
    return transaction(s => {
      const current = task(s,t.id)
      assertUnchanged(current,lease)
      assertWorkerAvailable(s,current,dispatchId,taskId)
      if (!reused) {
        current.dispatchId = dispatchId
        current.orcaTaskId = taskId
      } else if (dispatchId !== current.dispatchId) {
        rotateWorker(s,current,dispatchId,taskId)
        current.item ??= parent.item
      }
      current.status = 'active'
      clearReservation(current)
      s.audit.push({task:t.id,at:at(),action:reused ? 'helper-reused' : 'helper-started',reason:dispatchId,...route(current)})
      return current
    })
  } catch (error) {
    const reason = compact(error)
    if (reused && !uncertain) {
      transaction(s => {
        const current = task(s,t.id)
        if (current.operationId === lease.operationId) clearReservation(current)
      })
      return {...t,status:'stopped' as const,note:reason}
    }
    if (uncertain || error instanceof UncertainStart) {
      // Reuse the durable recovery path for ambiguous receipts. Only the helper
      // is frozen. Its write slot stays occupied until manual reconciliation.
      try { failReservation(lease,error,true,{dispatchId,taskId}) }
      catch (failure) {
        return {...lease,item:undefined,status:'FROZEN' as const,note:compact(failure)}
      }
    }
    const action = error instanceof ConfirmedStartFailure ? 'start-failed-clean' : 'helper-failure'
    t.note = reason
    t.status = 'stopped'
    delete t.manifest
    t.helperBound = false
    clearReservation(t)
    transaction(s => {
      const current = task(s,t.id)
      assertUnchanged(current,lease)
      clearReservation(current)
      Object.assign(current,t,route(t))
      s.audit.push({at:at(),task:t.id,action,reason,...route(t)})
    })
    return t
  }
}

// A stop and a normal settlement both account for edits before releasing the write slot.
export function helperDiff(t: Task) {
  if (!t.writable.length) return {changedPaths:[],outOfScopePaths:[]}
  if (!t.manifest) throw new Error('Missing helper snapshot')
  const {changedPaths,violations} = writableScope(t)
  return {changedPaths,outOfScopePaths:violations}
}

export function recordHelperResult(s: State, t: Task, result: Result) {
  if (result.outOfScopePaths.length) {
    t.scopeViolationPending = true
    result.ok = false
    result.reason = 'Inspect and revert out-of-scope edits before continuing: ' + compact(result.outOfScopePaths.join(', '))
    s.audit.push({task:t.id,at:at(),action:'helper-scope-violation',reason:result.reason,
      changedPaths:result.changedPaths,outOfScopePaths:result.outOfScopePaths})
  }
  t.helperResult = result
  t.status = result.ok ? 'completed' : 'stopped'
  t.helperBound = !t.writable.length && result.ok
  t.note = result.reason
  delete t.manifest
  s.audit.push({task:t.id,at:at(),action:'helper-settled',reason:result.reason ?? result.summary})
  return output(t,result)
}

export function settleHelper(id: string, call: Adapter, timeout = 0, timing: Timing = {}) {
  const t = transaction(s => {
    const t = available(task(s,id))
    if (t.role !== 'sub-helper' || isFrozen(s,t) || t.operationId !== undefined || t.lease !== undefined) throw new Error('Expected unfrozen, available helper task')
    return t
  })
  if (t.helperResult) return output(t,t.helperResult)
  if (t.status !== 'active') return output(t,{ok:false,reason:t.note || 'Inactive helper'})
  const now = timing.now ?? Date.now
  const sleep = timing.sleep ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms))
  const deadline = now() + timeout
  const expired = () => output(t,{ok:false,reason:'Helper timeout. Run orca-wf settle ' + id + ' or stop it.'})
  try {
    for (;;) {
      const report = showTrackedWorker(call,t,timeout ? {now,sleep,deadline} : undefined)
      if (timeout && now() >= deadline) return expired()
      const state = settlement(report,'helper')
      if (state.status !== 'pending') {
        let reply = report.summary ?? report.worker?.summary ?? report.result?.summary ?? ''
        let received = false
        const read: Adapter = (args,cwd) => {
          const page = call(args,cwd,timeout ? {now,sleep,deadline} : undefined)
          received = true
          return page
        }
        try { reply = lastHelperReply(readReviewPages(read,t,4)) || reply }
        catch (error) {
          // A missing brief is optional. Never ignore contradictory metadata
          // from a returned page or a veto retained on a failed read.
          if (received) throw error
        }
        if (timeout && now() >= deadline) return expired()
        const diff = helperDiff(t)
        const parsed = helperReply(typeof reply === 'string' ? reply : '')
        // A nonzero host exit outweighs both a success label and the helper's own brief.
        const exitCode = workerFailureExit(report) ?? (parsed.exitCode || (state.status === 'succeeded' ? 0 : 1))
        const ok = state.status === 'succeeded' && exitCode === 0
        return transaction(s => {
          const current = task(s,t.id)
          assertWorkerLease(s,t)
          if (isFrozen(s,current)) throw new Error('Helper froze during settlement')
          return recordHelperResult(s,current,{...diff,...parsed,ok,exitCode,
            reason:ok ? undefined : 'Helper failed: ' + compact(state.status === 'succeeded' ? 'exit ' + exitCode : state.reason)})
        })
      }
      if (!timeout) return output(t,{ok:false,reason:'Helper still pending'})
      sleep(Math.min(deadline-now(),timing.pollIntervalMs ?? 500))
      if (now() >= deadline) return expired()
    }
  } catch (error) {
    return timeout && now() >= deadline ? expired() : output(t,{ok:false,reason:compact(error)})
  }
}

export function dispatchHelper(input: Input, config: RuntimeConfig, collaborationFor: CollaborationFor,
  call: Adapter, host: Adapter, timing: Timing) {
  const acquired = acquire(input,config,collaborationFor)
  if (acquired.refused) return acquired.refused
  const {lease,parent,nextGoal} = acquired
  const t = run(lease,parent,nextGoal,input,call,host)
  if (t.status !== 'active') return output(t,{ok:false,reason:t.note})
  if (input.options.wait) return settleHelper(t.id,call,Number(input.options.timeout ?? 120000),timing)
  return output(t)
}

export function syncHelpers(call: Adapter, workspace?: string, acknowledge = false,
  inScope?: (task: Task, state: State) => boolean) {
  const ids = transaction(s => Object.values(s.tasks).filter(t => t.role === 'sub-helper' &&
    (t.status === 'active' || t.scopeViolationPending) && !t.operation &&
    (!workspace || inWorkspace(t,workspace)) && (!inScope || inScope(t,s))).map(t => t.id))
  const reports = ids.map(id => settleHelper(id,call))
  // Status can settle the writer and release its slot. Keep the immutable
  // violation for repeated reads until an explicit sync reports it.
  if (acknowledge && reports.some(h => h.outOfScopePaths.length)) transaction(s => {
    for (const h of reports) {
      const t = s.tasks[h.helperTaskId]
      if (h.outOfScopePaths.length && t?.dispatchId === h.dispatchId) delete t.scopeViolationPending
    }
  })
  return reports
}

// A completed read-only turn stays bound until its own parent retires.
// Claim the binding under lock, then contact Orca outside the transaction.
export function retireHelpers(call: Adapter, parentId?: string, workspace?: string) {
  const retired = transaction(s => {
    const rows: Task[] = []
    for (const t of Object.values(s.tasks)) {
      if (t.role !== 'sub-helper' || !t.helperBound || t.operation || !t.parent || isFrozen(s,t)) continue
      if (workspace && !inWorkspace(t,workspace)) continue
      const p = s.tasks[t.parent]
      if (!p || (parentId && p.id !== parentId && p.parent !== parentId)) continue
      const dev = p.role === 'review' && p.parent ? s.tasks[p.parent] : undefined
      if (p.status === 'active' && (!dev || dev.status === 'active' && dev.latestReview === p.id)) continue
      t.helperBound = false
      t.status = 'stopped'
      t.note = 'Parent retired'
      rows.push(t)
    }
    return rows
  })
  for (const t of retired) {
    let reason = 'Binding retired'
    try {
      const reply = call(['worker-stop','--dispatch',t.dispatchId],t.cwd)
      checkWorkerIdentity(reply,t.dispatchId,t.orcaTaskId)
      if (!reply || reply.ok === false || reply.error) throw new Error('Stop refused')
      reason += '. Stop requested.'
    } catch (error) { reason += '. Verify stop manually. ' + compact(error) }
    transaction(s => s.audit.push({task:t.id,at:at(),action:'helper-retired',reason}))
  }
}
