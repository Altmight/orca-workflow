import { checkWorkerWorktree, ConfirmedStartFailure, currentWorkerWorktree, replacementProof, retryConfirmed, nativeId, selectorPath, settlement, showWorker, startWorker, UncertainStart, workerWorktree, type Adapter } from './orca-adapter.ts'
import { activeDev, assertUnchanged, available, checkFrozen, clearReservation, failReservation, invalidateReviews, invalidateVerification, isFrozen, priorReviewers, reserve, rotateWorker, startGuards, task, transaction, WorkerConflict, type State, type Task } from './state.ts'
import { checkSettledChildren, showTrackedWorker } from './recovery.ts'
import { assertWritableScope, baseline, directory, gitRoot, overlaps } from './workspace.ts'
import { dispatchModel } from './models.ts'

function scope(state: State, worker: Task, reviewers?: Task[]) {
  const root = gitRoot(worker.cwd)
  const path = selectorPath(worker.worktree)
  // Older frozen launches retained "current". Permit the read-only probe
  // only in the original workspace and require a matching path below.
  const unresolved = worker.worktree === 'current' && worker.workspace === worker.cwd
  if (!worker.worktree || (!path && !worker.worktree.startsWith('id:') && !unresolved) ||
      (path && directory(path) !== worker.cwd && directory(path) !== root) ||
      (worker.role === 'dev' && !root && (worker.workspace !== worker.cwd || state.locks[worker.cwd] !== worker.id))) {
    throw new Error('Cannot confirm original worktree and workspace ownership')
  }
  checkFrozen(state,worker.cwd,worker.workspace,root ?? worker.cwd)
  if (worker.role === 'sub-research') activeDev(state,worker.parent!)
  if (worker.role === 'review') {
    const parent = activeDev(state,worker.parent!,undefined,worker.id)
    if (parent.pendingGateId || parent.gateId) throw new Error('Human gate required before resume')
    if (parent.latestReview !== worker.id || parent.cwd !== worker.cwd || parent.worktree !== worker.worktree ||
        !worker.baseline || baseline(parent.cwd).sha256 !== worker.baseline.sha256) {
      throw new Error('Stale review or workspace drift. Run orca-wf stop ' + worker.id +
        ' then orca-wf dispatch review --dev-task ' + parent.id)
    }
    return priorReviewers(state,parent,worker.id,reviewers)
  }
  if (worker.role !== 'dev') return []
  for (const other of Object.values(state.tasks)) {
    if (other.id !== worker.id && other.status === 'active' && other.role === 'dev' && overlaps(other.cwd,root ?? worker.cwd)) {
      throw new Error('Conflicting worktree writer')
    }
    if (other.role === 'review' && other.parent === worker.id && (other.status === 'active' || other.operation)) {
      throw new Error('Stop active review before resume: orca-wf stop ' + other.id)
    }
  }
  return priorReviewers(state,worker,undefined,reviewers)
}

export function resume(id: string, call: Adapter, hostCall: Adapter) {
  const {worker,reviewers} = transaction(state => {
    const current = task(state,id)
    if (current.role === 'dev') activeDev(state,id)
    else {
      available(current)
      if (isFrozen(state,current)) throw new Error('FROZEN task: ' + id)
      if (current.status !== 'active' || !['research','sub-research','review'].includes(current.role)) {
        throw new Error('Cannot resume ' + current.status + ' ' + current.role + ' task')
      }
    }
    if (current.pendingGateId || current.gateId) throw new Error('Human gate required before resume')
    if (!nativeId(current.orcaTaskId) || !nativeId(current.dispatchId)) throw new Error('Missing native orcaTaskId or dispatchId')
    const reviewers = scope(state,current)
    return {worker:reserve(current,'resume'),reviewers}
  })
  let started: ReturnType<typeof startWorker> | undefined
  let verifiedId: string | undefined
  const reports: Record<string,any>[] = []
  function inspect() {
    const show = worker.role === 'review' ? showTrackedWorker(call,worker) : showWorker(call,worker)
    reports.push(show)
    const tree = workerWorktree(show)
    checkWorkerWorktree(tree,worker,'Worker-show')
    const prior = settlement(show)
    if (!retryConfirmed(show) || (prior.status !== 'failed' && prior.status !== 'exit-only')) {
      throw new Error('Resume requires a failed or exit-only dispatch with confirmed exit. Worker is live, successful or unverifiable.')
    }
    const binding = currentWorkerWorktree(show)
    checkWorkerWorktree(binding,worker,'Worker-show',true)
    if (worker.needsWorktreeConfirmation && !binding.paths.size) {
      throw new Error('Worker-show did not confirm the original worktree path')
    }
    return {prior,tree:binding,proof:replacementProof(show,worker)}
  }
  try {
    if (worker.role === 'dev') assertWritableScope(worker)
    const recheckReviewers = checkSettledChildren(call,reviewers)
    const {prior,tree,proof} = inspect()
    verifiedId = tree.ids.values().next().value
    // Retry options carry over as a unit. Pin the saved selection and repair
    // older named launches that did not record an effort.
    const args = ['worker-start','--task',worker.orcaTaskId,'--retry-of',worker.dispatchId,'--agent',worker.agent]
    if (worker.item) args.push('--item',worker.item)
    const safeEffort = worker.model && !worker.effort && !worker.effortFallback
      ? dispatchModel(worker.agent,worker.model,undefined,hostCall,worker.cwd,true).safeEffort : undefined
    if (worker.model) {
      args.push('--model',worker.model)
      const effort = worker.effort ?? safeEffort
      if (effort) args.push('--effort',effort)
    }
    const guards = startGuards(worker,state=>scope(state,worker,reviewers),recheckReviewers)
    function beforeStart() {
      const fresh = inspect().proof
      if (fresh.status !== proof.status || fresh.binding !== proof.binding) throw new Error('Worker changed during resume')
      if (worker.role === 'dev') assertWritableScope(worker)
      guards.verify()
    }
    // Omitting --worktree reuses the failed dispatch's exact workspace or fails closed.
    const next = started = startWorker(call,args,worker.cwd,{...guards,beforeStart},
      verifiedId ? 'id:' + verifiedId : worker.worktree)
    const path = next.path ?? selectorPath(next.worktreeId ?? '')
    if (verifiedId ? next.worktreeId !== verifiedId : !path) {
      throw new WorkerConflict('Retry worktree mismatch: expected ' + (verifiedId ?? worker.cwd) +
        ', received ' + (next.worktreeId ?? path ?? 'no workspace evidence'))
    }
    if (next.taskId !== worker.orcaTaskId || next.dispatchId === worker.dispatchId || worker.previousDispatchIds?.includes(next.dispatchId) ||
        (path && directory(path) !== worker.cwd && directory(path) !== gitRoot(worker.cwd))) {
      throw new WorkerConflict('Retry did not confirm a new dispatch in the original worktree')
    }
    return transaction(state => {
      const current = task(state,id)
      assertUnchanged(current,worker)
      scope(state,current,reviewers)
      rotateWorker(state,current,next.dispatchId,next.taskId,next.reviewStart)
      if (safeEffort) Object.assign(current,{effort:safeEffort,effortSource:'model-default'})
      // Reviews must retain the same worktree selector as their parent.
      if (current.role !== 'review') {
        if (next.worktreeId) current.worktree = 'id:' + next.worktreeId
        else if (current.worktree === 'current') current.worktree = 'path:' + current.cwd
      }
      delete current.needsWorktreeConfirmation
      if (current.role === 'dev') {
        invalidateReviews(state,current)
        delete current.latestReview
        invalidateVerification(current)
      }
      clearReservation(current)
      state.audit.push({at:new Date().toISOString(),task:id,action:'resume',reason:prior.reason})
      return current
    })
  } catch (error) {
    if (!started && error instanceof ConfirmedStartFailure) {
      failReservation(worker,error,false,undefined,undefined,{action:'start-failed-clean',reason:error.message})
    }
    const candidate = started ?? (error instanceof UncertainStart ? error : undefined)
    failReservation(worker,error,Boolean(candidate),candidate && {...candidate,verifiedId},undefined,undefined,reports)
  }
}
