import { atomicWrite as writeOnce, locked, readJson, runtimePaths, workspaceKey } from '../../plugin/src/runtime.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { unlinkSync } from 'node:fs'

import { overlaps,               } from './workspace.mjs'
import { checkWorkerWorktree, nativeId, recoveryHints, recoveryVeto, RetryIdentityConflict, RetryWorktreeConflict, WorkerShowError, UncertainStart,                                    } from './orca-adapter.mjs'


// Windows readers can briefly prevent replacement. Retry only the same
// serialized write under the existing lock, never the transaction callback.
export function atomicWrite(file        , text        ) {
  for (let attempt = 0;; attempt++) {
    try { return writeOnce(file,text) }
    catch (error) {
      const {code,syscall} = error
      if (process.platform !== 'win32' || syscall !== 'rename' || attempt >= 5 ||
          (code !== 'EPERM' && code !== 'EBUSY')) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10 * 2 ** attempt)
    }
  }
}






























































































export function lastFailedCheck(t      ) {
  const prior = t.verifyResult
  return prior?.exitCode ? {exitCode:prior.exitCode,baselineSha:prior.baselineSha,at:prior.at} : prior?.before ?? t.priorFailure
}

// Retain evidence across a retry without carrying a cached pass or diagnostics.
export function invalidateVerification(t      ) {
  t.priorFailure = lastFailedCheck(t)
  delete t.verifyResult
}

export function task(state       , id        ) {
  if (!Object.hasOwn(state.tasks, id)) throw new Error('Unknown task: ' + id)
  return state.tasks[id]
}

export function inWorkspace(t      , path        ) {
  return overlaps(t.workspace, path) || overlaps(t.cwd, path)
}

export function checkFrozen(state       , ...paths          ) {
  for (const path of paths) {
    const frozen = Object.keys(state.frozen).find(key => overlaps(path, key))
    if (frozen) throw new Error('FROZEN workspace: ' + frozen + ' (' + state.frozen[frozen].join(', ') + ')')
  }
}

export function isFrozen(state       , t      ) {
  return t.freezeEvidence !== undefined || t.status === 'FROZEN' || t.status === 'frozen' || Object.hasOwn(state.frozen,t.id) ||
    Object.values(state.frozen).some(ids => ids.includes(t.id))
}

export function available(t      ) {
  if (t.operation) throw new Error('Task busy: ' + t.id + ' (' + t.operation + ')')
  return t
}

export function assertNoHelperWriter(state       , id        ) {
  const writer = Object.values(state.tasks).find(t => t.parent === id && t.role === 'sub-helper' && t.writable.length &&
    (t.status === 'active' || isFrozen(state,t)))
  if (writer) throw new Error('Writable helper still active. Settle or stop ' + writer.id + ' first.')
}

// Writable helpers are linked by parent even when absent from dev.children.
// Their local result describes an earlier observation, not current ownership.
export function settledWriters(state       , dev      , expected         ) {
  assertNoHelperWriter(state,dev.id)
  const writers = Object.values(state.tasks).filter(t => t.role === 'sub-helper' &&
    (t.parent === dev.id || dev.children.includes(t.id)) && t.writable.length)
  if (expected && writers.length !== expected.length) throw new Error('Writable helper set changed before acceptance')
  for (const t of writers) {
    if (t.parent !== dev.id || t.worktree !== dev.worktree || t.workspace !== dev.workspace ||
        !['completed','stopped'].includes(t.status) || t.operation !== undefined || t.operationId !== undefined ||
        t.lease !== undefined || t.helperBound || t.scopeViolationPending || t.needsWorktreeConfirmation ||
        t.pendingGateId !== undefined || t.gateId !== undefined || !nativeId(t.dispatchId) || !nativeId(t.orcaTaskId)) {
      throw new Error('Unverified writable helper ' + t.id)
    }
    assertWorkerLease(state,t)
  }
  for (const prior of expected ?? []) assertWorkerLease(state,prior)
  return writers
}

export function assertNoActiveReview(state       , dev      , completing         ) {
  const running = Object.values(state.tasks).find(child =>
    child.role === 'review' && child.id !== completing && child.status === 'active' &&
    (child.parent === dev.id || dev.children.includes(child.id) || child.id === dev.latestReview))
  if (running) throw new Error('Active review ' + running.id + '. Wait for its result or run orca-wf stop ' + running.id + ' first.')
}

// Only an actual dispatched rework can retire the FAIL that authorized
// abandoning an older failed reader. Opening a new budget is insufficient.
export function checkAbandonedReview(state       , dev      , reader      , reworking = false) {
  const proof = reader.abandonedReview
  if (proof === undefined) return
  const later = task(state,proof.supersededBy)
  const last = dev.lastReworkPacket
  const reworked = last && (last.rev > proof.rev || last.rev === proof.rev && last.attempt > proof.attempt)
  if (reader.role !== 'review' || reader.status !== 'stopped' || reader.parent !== dev.id || reader.verdict ||
      reader.writable.length || !reader.baseline || !dev.children.includes(reader.id) ||
      dev.children.indexOf(later.id) <= dev.children.indexOf(reader.id) ||
      later.id !== proof.supersededBy || later.role !== 'review' || later.parent !== dev.id ||
      later.dispatchId !== proof.dispatchId || later.orcaTaskId !== proof.taskId ||
      JSON.stringify(later.baseline) !== JSON.stringify(reader.baseline) ||
      (reworked ? later.status !== 'stale' || later.verdict :
        !reworking || dev.latestReview !== later.id || later.status !== 'completed' || later.verdict !== 'fail')) {
    throw new Error('Unverified abandoned reviewer or binding FAIL, rework required: ' + reader.id)
  }
}

// Stale describes the verdict, not the native worker. Look in both directions
// so a lost children/latestReview pointer cannot hide a superseded reviewer.
export function priorReviewers(state       , dev      , current         , expected         , reworking = false) {
  assertNoActiveReview(state,dev,current)
  const linked = new Set(dev.children)
  if (dev.latestReview) linked.add(dev.latestReview)
  for (const id of linked) {
    const child = task(state,id)
    if (child.id !== id || child.parent !== dev.id || id === dev.latestReview && child.role !== 'review') {
      throw new Error('Inconsistent child ownership: ' + id)
    }
  }
  const reviewers = Object.values(state.tasks).filter(t=>t.role === 'review' && t.parent === dev.id && t.id !== current)
  if (expected && reviewers.length !== expected.length) throw new Error('Prior reviewer set changed')
  for (const t of reviewers) {
    checkAbandonedReview(state,dev,t,reworking)
    if (!['completed','stale','stopped'].includes(t.status) || isFrozen(state,t) ||
        t.cwd !== dev.cwd || t.workspace !== dev.workspace || t.worktree !== dev.worktree || t.writable.length ||
        t.operation !== undefined || t.operationId !== undefined || t.lease !== undefined ||
        t.helperBound || t.scopeViolationPending || t.needsWorktreeConfirmation ||
        t.pendingGateId !== undefined || t.gateId !== undefined ||
        !nativeId(t.dispatchId) || !nativeId(t.orcaTaskId) || Object.values(state.locks).includes(t.id)) {
      throw new Error('Unverified prior reviewer ' + t.id)
    }
    assertWorkerLease(state,t)
  }
  for (const prior of expected ?? []) assertWorkerLease(state,prior)
  return reviewers
}

export function activeDev(state       , id        , expected       , completingReview         ) {
  const dev = task(state,id)
  if (isFrozen(state,dev)) {
    const reason = state.audit.findLast(a => a.task === id && a.action === 'freeze')?.reason ?? dev.note ?? state.frozen[id]
    throw new Error('FROZEN workspace for ' + id + ': ' + (reason || 'unknown') + '. Check Orca before orca-wf unfreeze ' + id)
  }
  checkFrozen(state,dev.workspace,dev.cwd)
  if (dev.status !== 'active' || dev.role !== 'dev') throw new Error('Expected active dev task')
  if (Object.values(state.tasks).some(t => t.parent === id && t.role === 'review' &&
      (t.operation === 'worker-start' || t.operation === 'resume') && t.id !== completingReview)) throw new Error('Review launch in progress for ' + id)
  assertNoHelperWriter(state,id)
  if (Object.entries(state.locks).some(([path,owner]) => owner !== id && overlaps(path,dev.cwd))) {
    throw new Error('Conflicting write lock for ' + id)
  }
  if (expected) assertUnchanged(dev,expected)
  return available(dev)
}

// Compare persisted snapshots, including revision, dispatch, lease context and review identity.
export function assertUnchanged(current      , expected      ) {
  if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Task changed during operation: ' + expected.id)
}

export function freeze(state       , t      , reason        , actualPath = t.cwd, candidates           = []) {
  t.status = 'FROZEN'
  if (t.role !== 'sub-helper') for (const key of new Set([t.workspace,t.cwd,actualPath,...candidates])) {
    const ids = state.frozen[key] ??= []
    if (!ids.includes(t.id)) ids.push(t.id)
  }
  state.audit.push({at:new Date().toISOString(), task:t.id, action:'freeze', reason})
}

// Only vetoes survive a rejected probe. Never use an observed ID as the
// target of an action or replace an earlier candidate with the latest one.
function mergeHints(t      , hints                                  ) {
  const evidence = t.freezeEvidence
  evidence.candidates = [...new Set([...evidence.candidates,...hints.dispatches])]
  for (const [id,taskId] of hints.bindings ?? []) {
    if (id === t.dispatchId) continue
    const bindings = evidence.candidateTasks ??= []
    if (!bindings.some(([d,n])=>d===id && n===taskId)) bindings.push([id,taskId])
  }
  if (hints.cancelled) evidence.cancelled = true
  if (hints.cancelled || !hints.complete) evidence.unresolved = true
}

export function retainRecoveryVeto(observed      , hints                                  , conflict         ) {
  if (!recoveryVeto(hints,observed.dispatchId)) return
  updateState(state=>recordVeto(state,observed,hints,conflict),{recover:false})
}

// Only a veto can merge into a newer snapshot. Registration of a child can
// change the parent while the RPC is in flight.
function recordVeto(state       , observed      , hints                                  , conflict         ) {
  const current = task(state,observed.id)
  const evidence = current.freezeEvidence
  const retiredChild = (current.role === 'sub-helper' || current.role === 'sub-research') &&
    (current.status === 'completed' || current.status === 'stopped')
  if (current.id !== observed.id || current.role !== observed.role || current.parent !== observed.parent ||
      current.dispatchId !== observed.dispatchId || current.orcaTaskId !== observed.orcaTaskId ||
      evidence && (evidence.dispatchId !== current.dispatchId || evidence.taskId !== current.orcaTaskId) ||
      !['active','FROZEN','frozen'].includes(current.status) && !retiredChild &&
      !(current.role === 'review' && ['completed','stale','stopped'].includes(current.status))) {
    throw new Error('Task changed during recovery')
  }
  assertWorkerAvailable(state,current,current.dispatchId,current.orcaTaskId)
  if (!evidence) {
    const reason = hints.cancelled ? 'User cancellation prevents recovery' : conflict ?? 'Unverified worker succession'
    current.freezeEvidence = {operation:'reconcile',reason,dispatchId:current.dispatchId,taskId:current.orcaTaskId,
      candidates:[current.dispatchId],unresolved:isFrozen(state,current)}
    freeze(state,current,reason)
  }
  mergeHints(current,hints)
}

// Persist only new claims, under the same lease as the read. A newer
// observation can add information but cannot erase or replace an earlier one.
export function retainReviewerBinding(review      , claims                                    ) {
  const supplied = Object.entries(claims)
  if (review.reviewerBinding === undefined && !supplied.length) return
  const incoming = {dispatchId:review.dispatchId,taskId:review.orcaTaskId,...claims}
  function conflicts(saved                         ) {
    if (saved === undefined) return false
    if (saved?.dispatchId !== review.dispatchId || saved?.taskId !== review.orcaTaskId) return true
    return supplied.some(([key,value])=>Object.hasOwn(saved,key) &&
      JSON.stringify(saved[key                      ]) !== JSON.stringify(value))
  }
  const previous = review.reviewerBinding
  if (previous && !conflicts(previous) && Object.keys(incoming).every(key=>Object.hasOwn(previous,key))) return
  const saved = updateState(state=>{
    const current = task(state,review.id)
    if (conflicts(previous) || conflicts(current.reviewerBinding)) {
      const reason = 'Reviewer identity changed: ' + review.id
      recordVeto(state,review,{...recoveryHints(),complete:false},reason)
      throw new Error(reason)
    }
    assertWorkerLease(state,review)
    current.reviewerBinding = {...current.reviewerBinding,...incoming}
    return current
  },{recover:false})
  // Keep the caller's expected snapshot in sync with this write only.
  Object.assign(review,saved)
}

export function release(state       , t      ) {
  for (const [key,owner] of Object.entries(state.locks)) {
    if (owner === t.id) delete state.locks[key]
  }
}

export function reserve(t      , operation        ) {
  available(t)
  t.operation = operation
  t.operationId = randomUUID()
  t.lease = {owner:hostname(),pid:process.pid,startedAt:new Date().toISOString(),operation,taskId:t.id}
  return t
}

export function clearReservation(t      ) {
  delete t.operation
  delete t.operationId
  delete t.lease
}

export function reconcile(id        , reason        ) {
  return transaction(state => {
    const t = task(state,id)
    if (!t.operation || !t.operationId || t.status !== 'active') throw new Error('No pending reservation for ' + id)
    const lease = t.lease
    if (lease) {
      if (lease.owner !== hostname() || lease.taskId !== id || lease.operation !== t.operation ||
          !Number.isSafeInteger(lease.pid) || lease.pid < 1) throw new Error('Unverifiable reservation owner')
      try {
        process.kill(lease.pid,0)
        throw new Error('Reservation owner is still running')
      } catch (error) {
        if ((error                         ).code !== 'ESRCH') throw error
      }
    }
    const detail = 'Abandoned reservation ' + t.operationId + ' ' + JSON.stringify(lease ?? t.operation) + ': ' + reason
    const operation = t.operation
    clearReservation(t)
    t.freezeEvidence = {operation,reason:detail,dispatchId:t.dispatchId,taskId:t.orcaTaskId,candidates:[t.dispatchId].filter(Boolean),unresolved:true}
    freeze(state,t,detail)
    return t
  })
}

export function invalidateReviews(state       , dev      ) {
  for (const review of Object.values(state.tasks)) {
    if (review.role === 'review' && review.parent === dev.id && review.status === 'completed') {
      review.status = 'stale'
      delete review.verdict
    }
  }
}

// Native IDs are unique across local tasks, including completed reviewers.
// A retry can retain its own native Task, but never reuse a retired dispatch.
function workerConflict(state       , owner      , dispatchId         , taskId         ) {
  for (const t of Object.values(state.tasks)) {
    if (dispatchId && ((t.id !== owner.id && (dispatchId === t.dispatchId || t.freezeEvidence?.candidates.includes(dispatchId))) || t.previousDispatchIds?.includes(dispatchId))) {
      return 'Dispatch ' + dispatchId + ' already belongs to task ' + t.id
    }
    if (taskId && ((t.id !== owner.id && taskId === t.orcaTaskId) || t.previousOrcaTaskIds?.includes(taskId))) {
      return 'Native Task ' + taskId + ' already belongs to task ' + t.id
    }
  }
}

export class WorkerConflict extends Error {}

export function assertWorkerAvailable(state       , owner      , dispatchId        , taskId        ) {
  const conflict = workerConflict(state,owner,dispatchId,taskId)
  if (conflict) throw new WorkerConflict(conflict)
}

// An unchanged reservation does not rule out another task claiming these
// IDs since the last host read. Recheck both in the same transaction.
export function assertWorkerLease(state       , lease      ) {
  assertUnchanged(task(state,lease.id),lease)
  assertWorkerAvailable(state,lease,lease.dispatchId,lease.orcaTaskId)
}

export function startGuards(lease      , validate                        , recheckChildren             ) {
  function verify(dispatchId         , taskId         , retry = false) {
    recheckChildren?.()
    transaction(state => {
      assertWorkerLease(state,lease)
      checkFrozen(state,lease.workspace,lease.cwd)
      if (dispatchId && taskId) {
        if (dispatchId === lease.dispatchId || (lease.operation !== 'resume' && taskId === lease.orcaTaskId)) {
          throw new WorkerConflict('Startup candidate reuses the current worker')
        }
        assertWorkerAvailable(state,lease,dispatchId,taskId)
      }
      validate(state)
      if (retry) state.audit.push({task:lease.id,at:new Date().toISOString(),action:'startRetry',
        reason:JSON.stringify({failure:'startFailed',dispatchId,taskId})})
    })
  }
  const review = lease.role === 'review' ? {cwd:lease.cwd,worktree:lease.worktree} : undefined
  return {verify,beforeRetry:(dispatchId        ,taskId        ) => verify(dispatchId,taskId,true),review}
}



// Install the binding together with its dispatch, including when a confirmed
// pre-input failure required a native retry before the successful receipt.
export function installWorker(t      , dispatchId        , taskId        , reviewStart              ) {
  t.dispatchId = dispatchId
  t.orcaTaskId = taskId
  delete t.reviewerBinding
  if (t.role === 'review' && reviewStart) {
    if (reviewStart.binding) t.reviewerBinding = reviewStart.binding
    if (reviewStart.previousDispatchIds.length) {
      t.previousDispatchIds = [...new Set([...(t.previousDispatchIds ?? []),...reviewStart.previousDispatchIds])]
    }
  }
}

export function rotateWorker(state       , dev      , dispatchId        , taskId        , reviewStart              ) {
  assertWorkerAvailable(state,dev,dispatchId,taskId)
  if (dev.dispatchId) (dev.previousDispatchIds ??= []).push(dev.dispatchId)
  if (dev.orcaTaskId && dev.orcaTaskId !== taskId) (dev.previousOrcaTaskIds ??= []).push(dev.orcaTaskId)
  state.audit.push({task:dev.id,at:new Date().toISOString(),action:'rotate-worker',
    reason:JSON.stringify({from:[dev.dispatchId,dev.orcaTaskId],to:[dispatchId,taskId]})})
  installWorker(dev,dispatchId,taskId,reviewStart)
}






export function applyGateResult(state       , dev      , result            ) {
  clearReservation(dev)
  if (result.operation === 'gate-create') {
    if (result.remoteGateId) dev.gateId = result.remoteGateId
  } else {
    const {gateId,reason,at,sync} = result
    dev.rev = (dev.rev ?? 1) + 1
    dev.reworkUsed = 0
    delete dev.pendingGateId
    delete dev.gateId
    dev.lastAuthorizedGate = {gateId,reason,at,rev:dev.rev}
    dev.nextReworkFresh = true
    state.audit.push({at,task:dev.id,action:sync ? 'authorize_rework' : 'authorize-rework',
      reason:gateId + ': ' + reason,gateId,...sync})
  }
  return dev
}





// A sub-research launch already in flight may append a child while Orca
// handles the gate. Bind the original prefix and every other task field
// except the two recency fields bumped by that registration. Older receipts
// without a child count retain their full-snapshot comparison.
function gateSnapshot(t      , childCount         ) {
  const snapshot = childCount === undefined || !Array.isArray(t.children) ? t : {
    ...t,children:t.children.slice(0,childCount),updatedAt:undefined,updateSequence:undefined
  }
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
}

function saveRecovery(reserved      , recovery          )        {
  const path = runtimePaths().state + '.' + reserved.operationId + '.recovery.json'
  try { atomicWrite(path,JSON.stringify(recovery)) }
  catch (writeError) { throw new Error(recovery.reason + '. Could not save receipt: ' + String(writeError)) }
  throw new Error(recovery.reason + '. Recovery receipt saved to ' + path)
}

export function finalizeGate(reserved      , result            ) {
  const childCount = reserved.children?.length
  const snapshot = gateSnapshot(reserved,childCount)
  const owns = (dev      ) => dev.operationId === reserved.operationId && dev.operation === result.operation
  try {
    return transaction(state => {
      const dev = task(state,reserved.id)
      if (!owns(dev)) throw new Error('Gate reservation replaced')
      if (gateSnapshot(dev,childCount) !== snapshot) {
        clearReservation(dev)
        throw new Error('Task changed during operation: ' + reserved.id)
      }
      return applyGateResult(state,dev,result)
    })
  } catch (error) {
    // A validation error may have already cleared the lease, or another
    // writer may have replaced it. Only persist an outstanding result.
    let outstanding = true
    try { outstanding = previewState(state => Object.hasOwn(state.tasks,reserved.id) && owns(state.tasks[reserved.id])) }
    catch { /* A transient state read failure must not prevent writing the receipt. */ }
    if (!outstanding) throw error
    saveRecovery(reserved,{reason:String(error) + ' finalizing ' + result.operation + ' for ' + reserved.id,
      gate:{snapshot,childCount,result}})
  }
}

function applyRecovery(state       , t      , recovery          ) {
  const gate = recovery.gate
  if (gate && gate.result.operation !== t.operation) return
  if (gate && gate.snapshot === gateSnapshot(t,gate.childCount)) {
    applyGateResult(state,t,gate.result)
    return
  }
  const {reason,dispatchId,taskId,path} = recovery
  const operation = t.operation
  const original = t.dispatchId
  const initialLaunch = operation === 'worker-start'
  clearReservation(t)
  // A delayed receipt can race another task's commit. Conflicting candidates
  // are evidence for the freeze and must never replace the current target.
  const conflict = workerConflict(state,t,dispatchId,taskId)
  if (!conflict && taskId && !t.orcaTaskId) t.orcaTaskId = taskId
  if (!conflict && dispatchId && dispatchId !== t.dispatchId) {
    if (t.dispatchId) {
      rotateWorker(state,t,dispatchId,taskId ?? '',recovery.reviewStart)
      invalidateReviews(state,t)
      invalidateVerification(t)
    } else {
      installWorker(t,dispatchId,taskId ?? '',recovery.reviewStart)
      // A lost receipt leaves the launch selector unresolved. Pin the
      // reservation's directory, never a path from the uncertain reply.
      if (initialLaunch && t.role === 'dev' && t.worktree === 'current' && t.workspace === t.cwd) {
        t.worktree = 'path:' + t.cwd
        t.needsWorktreeConfirmation = true
      }
    }
  }
  const parent = t.parent && state.tasks[t.parent]
  if (parent && t.role !== 'sub-helper' && !parent.children.includes(t.id)) parent.children.push(t.id)
  const detail = conflict ? reason + '. ' + conflict : reason
  const hints = recovery.hints
  // The audit can be pruned. Keep the original and every reported candidate
  // with the freeze, including through delayed receipts and rejected rotations.
  const candidates = [...new Set([...(t.freezeEvidence?.candidates ?? []),original,...(hints?.dispatches ?? []),t.dispatchId].filter(Boolean))]
  t.freezeEvidence = {...t.freezeEvidence,operation,reason:detail,dispatchId:t.dispatchId,taskId:t.orcaTaskId,candidates,
    unresolved:!!(conflict || recovery.conflict || !hints?.complete || hints.cancelled ||
      !initialLaunch && operation !== 'stop' || t.freezeEvidence)}
  if (hints) mergeHints(t,hints)
  freeze(state,t,detail,path,recovery.paths)
}





// Check both successful receipts and partial transport errors before storing
// any replacement IDs, including in a deferred recovery file.
function replacementEvidence(reserved      , candidate           ) {
  const {tree,path,worktreeId,verifiedId} = candidate
  const ids = new Set(tree?.ids)
  if (worktreeId) ids.add(worktreeId)
  const paths = new Map(tree?.paths)
  for (const p of candidate.paths ?? []) paths.set(workspaceKey(p),p)
  if (path) paths.set(workspaceKey(path),path)
  const evidence = {ids,paths,invalid:Boolean(tree?.invalid || paths.size > 1)}
  let conflict = false
  try {
    const worktree = verifiedId ? 'id:' + verifiedId : reserved.worktree
    checkWorkerWorktree(evidence,{cwd:reserved.cwd,worktree})
    if (verifiedId && reserved.worktree.startsWith('id:') && worktree !== reserved.worktree) conflict = true
  } catch { conflict = true }
  const detail = ' Worktree evidence' + (conflict ? ' conflicts' : '') +
    ' (IDs [' + [...ids].join(', ') + '], paths [' + [...paths.values()].join(', ') + '])'
  return {conflict,detail,paths:[...paths.keys()]}
}

// Never rewrite a competing writer's state. If contention outlasts the retry
// budget, leave the receipt beside state.json for the next holder of this
// exact reservation. A stale receipt cannot be applied to another operation.
export function failReservation(reserved      , error         , uncertain         ,
  started            , context        , audit                                     , reports            = [])        {
  // Only an initial dispatch reserves worker-start. A rework can send or
  // launch, so only its explicit launch receipt can supply replacement IDs.
  const launchError = reserved.operation === 'worker-start' ? error                   : undefined
  const dispatchId = started?.dispatchId || launchError?.dispatchId
  const dispatch = dispatchId || reserved.dispatchId
  const taskId = started?.taskId || launchError?.taskId
  const replacement = started && (reserved.operation === 'resume' || reserved.operation === 'rework')
    ? replacementEvidence(reserved,started) : undefined
  const auditOnly = error instanceof WorkerConflict || error instanceof RetryIdentityConflict || replacement?.conflict ||
    (replacement && error instanceof RetryWorktreeConflict)
  const hints = recoveryHints(error,started,{dispatchId:reserved.dispatchId},...reports)
  // A rejected launch without a verified reviewer binding cannot be
  // repaired by a later poll that omits the contradictory claims.
  if (reserved.role === 'review' && reserved.operation === 'worker-start' && !started?.reviewStart) hints.complete = false
  if (error instanceof UncertainStart && error.reviewerVeto) {
    const veto = error.reviewerVeto
    hints.dispatches.push(...veto.dispatches)
    hints.bindings.push(...veto.bindings)
    hints.cancelled ||= veto.cancelled
    hints.complete = false
  }
  // A cancellation can be present only on a rejected RPC or its cause.
  // Persist the veto across deferred recovery without copying its diagnostic.
  // A failed preflight may name another dispatch even when no launch was
  // attempted. Keep those observations separate from a clean launch failure.
  const inspected = error instanceof WorkerShowError || reports.some(Boolean)
  uncertain ||= hints.cancelled || inspected && !audit && (reserved.operation === 'resume' || reserved.operation === 'rework') &&
    recoveryVeto(hints,reserved.dispatchId)
  const detail = hints.cancelled ? 'User cancellation makes worker unverifiable' :
    context ? (error instanceof Error ? error.message : String(error)) + ' (' + context + ')' : String(error)
  const reason = detail + ' (' + reserved.operation + ' for ' + reserved.id + (dispatch ? ' dispatchId ' + dispatch : '') +
    (taskId ? ' taskId ' + taskId : '') + ')' + (auditOnly && replacement ? replacement.detail : '') +
    (uncertain ? ' Check orca orchestration worker-list before orca-wf unfreeze ' + reserved.id : '')
  // A conflicting owner could be pruned before recovery acquires the lock.
  // Once rejected, these IDs can only veto recovery.
  const candidate = auditOnly ? {} : {dispatchId,taskId,reviewStart:started?.reviewStart}
  const recovery = {reason,...candidate,path:started?.path,paths:replacement?.paths ?? started?.paths ?? launchError?.paths,
    hints:uncertain ? hints : undefined,conflict:!!auditOnly}
  try {
    transaction(state => {
      const t = task(state,reserved.id)
      if (t.operationId !== reserved.operationId) throw new Error('Reservation replaced')
      if (uncertain) applyRecovery(state,t,recovery)
      else {
        if (reserved.operation === 'worker-start') {
          delete state.tasks[t.id]
          release(state,t)
        } else clearReservation(t)
        if (audit) state.audit.push({at:new Date().toISOString(),task:reserved.id,action:audit.action,reason:audit.reason})
      }
    },reserved.operation === 'stop' ? previewState(s=>s) : undefined)
  } catch (commitError) {
    recovery.reason += '. Could not commit: ' + String(commitError)
    saveRecovery(reserved,recovery)
  }
  if (uncertain) throw new Error('FROZEN: ' + reason)
  if (context) throw new Error(detail,{cause:error})
  throw error
}

function withStateLock   (file        , action         ) {
  const retries = Number(process.env.ORCA_WF_LOCK_RETRIES ?? 5)
  const limit = Number.isInteger(retries) && retries >= 0 ? Math.min(10,retries) : 5
  for (let attempt = 0;; attempt++) {
    let entered = false
    try {
      return locked(file,() => {
        entered = true
        return action()
      })
    } catch (error) {
      // Only retry acquisition. Never repeat a transaction's side effects.
      if (entered || attempt >= limit || !(error instanceof Error) || error.message !== 'Busy lock: ' + file + '.lock') throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(10 * 2 ** attempt,160))
    }
  }
}

function readState(file        ) {
  return readJson       (file, { tasks:{}, locks:{}, frozen:{}, audit:[] })
}

// State is replaced atomically. A preview needs only the last committed
// snapshot, without a lock file or any recovery side effects.
export function previewState   (action                     ) {
  return action(readState(runtimePaths().state))
}

export function transaction   (action                     , expected        ) {
  return updateState(action,{expected,recover:!expected})
}

function updateState   (action                     , {expected,recover}                                    ) {
  const {state: file} = runtimePaths()
  return withStateLock(file, () => {
    const state = readState(file)
    const original = JSON.stringify(state)
    // Targeted recovery and vetoes must not consume unrelated deferred receipts.
    if (expected && JSON.stringify(expected) !== original) throw new Error('State changed during recovery. Inspect and retry.')
    const before = new Map(Object.values(state.tasks).map(t => [t.id,JSON.stringify(t)]))
    const recovered           = []
    let sequence = 0
    for (const t of Object.values(state.tasks)) {
      sequence = Math.max(sequence,t.updateSequence ?? 0)
      if (!recover || !t.operationId || !/^[a-f0-9-]{36}$/.test(t.operationId)) continue
      const path = file + '.' + t.operationId + '.recovery.json'
      const recovery = readJson                 (path,null)
      if (!recovery) continue
      applyRecovery(state,t,recovery)
      recovered.push(path)
    }
    try { return action(state) }
    finally {
      // Staleness, human gates and freezes must persist even on non-zero exits.
      if (JSON.stringify(state) !== original) {
        const now = new Date().toISOString()
        const changed = Object.values(state.tasks).filter(t => before.get(t.id) !== JSON.stringify(t))
        // Preserve relative recency when one sync updates multiple workers at once.
        changed.sort((a,b) => (a.updateSequence ?? 0) - (b.updateSequence ?? 0))
        for (const t of changed) {
          if (!before.has(t.id)) t.createdAt ??= now
          t.updatedAt = now
          t.updateSequence = ++sequence
          if (['accepted','completed','stale','stopped'].includes(t.status)) t.completedAt = now
        }
        atomicWrite(file, JSON.stringify(state,null,2) + '\n')
        for (const path of recovered) unlinkSync(path)
      }
    }
  })
}
