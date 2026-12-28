import { checkWorkerWorktree, retryConfirmed, nativeId, selectorPath, settlement, showWorker, startWorker, UncertainStart, workerWorktree, type Adapter } from './orca-adapter.ts'
import { activeDev, assertUnchanged, checkFrozen, clearReservation, failReservation, invalidateReviews, reserve, rotateWorker, task, transaction, WorkerConflict, type State, type Task } from './state.ts'
import { assertWritableScope, directory, gitRoot, overlaps } from './workspace.ts'

function scope(state: State, dev: Task) {
  const root = gitRoot(dev.cwd)
  const path = selectorPath(dev.worktree)
  // Older frozen launches retained "current". Permit the read-only probe
  // only in the original workspace and require a matching path below.
  const unresolved = dev.worktree === 'current' && dev.workspace === dev.cwd
  if (!dev.worktree || (!path && !dev.worktree.startsWith('id:') && !unresolved) ||
      (path && directory(path) !== dev.cwd && directory(path) !== root) ||
      (!root && (dev.workspace !== dev.cwd || state.locks[dev.cwd] !== dev.id))) {
    throw new Error('Cannot confirm original worktree and workspace ownership')
  }
  checkFrozen(state,dev.cwd,dev.workspace,root ?? dev.cwd)
  for (const other of Object.values(state.tasks)) {
    if (other.id !== dev.id && other.status === 'active' && other.role === 'dev' && overlaps(other.cwd,root ?? dev.cwd)) {
      throw new Error('Conflicting worktree writer')
    }
    if (other.role === 'review' && other.parent === dev.id && (other.status === 'active' || other.operation)) {
      throw new Error('Stop active review before resume: orca-wf stop ' + other.id)
    }
  }
}

export function resume(id: string, call: Adapter) {
  const dev = transaction(state => {
    const current = activeDev(state,id)
    if (current.pendingGateId || current.gateId) throw new Error('Human gate required before resume')
    if (!nativeId(current.orcaTaskId) || !nativeId(current.dispatchId)) throw new Error('Missing native orcaTaskId or dispatchId')
    scope(state,current)
    return reserve(current,'resume')
  })
  let started: ReturnType<typeof startWorker> | undefined
  try {
    assertWritableScope(dev)
    const show = showWorker(call,dev)
    const tree = workerWorktree(show)
    checkWorkerWorktree(tree,dev)
    if ((dev.needsWorktreeConfirmation || dev.worktree === 'current') && !tree.paths.size) {
      throw new Error('Worker-show did not confirm the original worktree path')
    }
    const verifiedId = dev.worktree.startsWith('id:') ? dev.worktree.slice(3) : tree.ids.values().next().value
    const prior = settlement(show)
    if (!retryConfirmed(show) || (prior.status !== 'failed' && prior.status !== 'exit-only')) {
      throw new Error('Resume requires a failed or exit-only dispatch with confirmed exit. Worker is live, successful or unverifiable.')
    }
    transaction(state => {
      assertUnchanged(task(state,id),dev)
      scope(state,dev)
    })
    // Omitting --worktree reuses the failed dispatch's exact workspace or fails closed.
    const next = started = startWorker(call,['worker-start','--task',dev.orcaTaskId,'--retry-of',dev.dispatchId,'--agent',dev.agent],dev.cwd)
    const path = next.path ?? selectorPath(next.worktreeId ?? '')
    if (next.worktreeId && (verifiedId ? next.worktreeId !== verifiedId : !path)) {
      throw new WorkerConflict('Retry worktree mismatch: expected ' + (verifiedId ?? dev.cwd) + ', received ' + next.worktreeId)
    }
    if (next.dispatchId === dev.dispatchId || dev.previousDispatchIds?.includes(next.dispatchId) ||
        (path && directory(path) !== dev.cwd && directory(path) !== gitRoot(dev.cwd))) {
      throw new Error('Retry did not confirm a new dispatch in the original worktree')
    }
    return transaction(state => {
      const current = task(state,id)
      assertUnchanged(current,dev)
      scope(state,current)
      rotateWorker(state,current,next.dispatchId,next.taskId)
      const worktreeId = verifiedId ?? next.worktreeId
      if (worktreeId) current.worktree = 'id:' + worktreeId
      else if (current.worktree === 'current') current.worktree = 'path:' + current.cwd
      delete current.needsWorktreeConfirmation
      invalidateReviews(state,current)
      delete current.latestReview
      delete current.verifyResult
      clearReservation(current)
      state.audit.push({at:new Date().toISOString(),task:id,action:'resume',reason:prior.reason})
      return current
    })
  } catch (error) {
    const candidate = started ?? (error instanceof UncertainStart ? error : undefined)
    failReservation(dev,error,Boolean(candidate),candidate)
  }
}
