import { statSync } from 'node:fs'
import { exactToken, inspectRecoveryWorker, isSettledReclaimable, nativeId, recoveryHints, recoveryVeto, requireRelease, reviewerBinding, workerReadHints, showWorker, successful, verifyStopReceipt, verifyWorkerReceipt, WorkerShowError, type Adapter, type RetryTiming } from './orca-adapter.ts'
import { assertWorkerAvailable, assertWorkerLease, checkAbandonedReview, isFrozen, previewState, release, retainRecoveryVeto, retainReviewerBinding, task, transaction, type State, type Task } from './state.ts'
import { baseline, directory, gitHead, gitRoot, overlaps, writableScope } from './workspace.ts'

type Link = ReturnType<typeof inspectRecoveryWorker>
type Mode = 'inspect' | 'abandon' | 'obsolete-review' | 'stop' | 'reclaim'

export class WorkerCancellation extends Error {}

function observeReviewer(worker: Task, report: unknown, transcript: boolean) {
  if (worker.role !== 'review' || !report || typeof report !== 'object') return
  // Stopped readers cannot supply a verdict. Replay their full lifecycle
  // receipt in checkSettledChildren, including any saved abandonment proof.
  if (worker.status === 'stopped' && (worker.abandonedReview || !worker.reviewerBinding)) return
  let binding
  try { binding = reviewerBinding(report,worker,transcript) }
  catch (error) {
    retainRecoveryVeto(worker,{...recoveryHints(),complete:false},'Conflicting reviewer identity')
    throw error
  }
  retainReviewerBinding(worker,binding)
}

export function readTiming(worker: Task, transcript: boolean, timing?: RetryTiming) {
  return worker.role !== 'review' ? timing : {...timing,beforeReadRetry:(error:unknown)=>observeReviewer(worker,error,transcript)}
}

// Reviews and child workers can remain binding after local completion.
// Keep a veto even if the RPC failed or the next poll omits the fact.
function observedRead(worker: Task, phase: 'poll' | 'read', read: () => ReturnType<Adapter>) {
  const observe = (report: unknown) => workerReadHints(report,worker.dispatchId,phase === 'read')
  let shown
  try { shown = read() }
  catch (error) {
    const hints = observe(error)
    if (recoveryVeto(hints,worker.dispatchId)) retainRecoveryVeto(worker,hints)
    else observeReviewer(worker,error,phase === 'read')
    throw error
  }
  const hints = observe(shown)
  if (recoveryVeto(hints,worker.dispatchId)) {
    retainRecoveryVeto(worker,hints)
    if (hints.cancelled) throw new WorkerCancellation('User cancellation prevents recovery of ' + worker.id)
    throw new Error('Unverified worker succession for ' + worker.id)
  }
  return shown
}

export function trackedRead(worker: Task, phase: 'poll' | 'read', read: () => ReturnType<Adapter>) {
  const shown = observedRead(worker,phase,read)
  observeReviewer(worker,shown,phase === 'read')
  verifyWorkerReceipt(shown,worker,phase)
  return shown
}

export function showTrackedWorker(call: Adapter, worker: Task, timing?: RetryTiming) {
  return trackedRead(worker,'poll',()=>showWorker(call,worker,readTiming(worker,false,timing)))
}

function pinWorker(t: Task, inspect: () => object, initial = inspect()) {
  const binding = JSON.stringify(initial)
  return () => {
    if (JSON.stringify(inspect()) !== binding) throw new Error('Child worker changed: ' + t.id)
  }
}

// The original poll, every page, and the final poll share the same binding.
export function checkReviewer(call: Adapter, review: Task, polled?: ReturnType<Adapter>) {
  function inspect(shown = showTrackedWorker(call,review)) {
    if (!successful(shown,review)) throw new Error('Review worker ' + review.id + ' is not settled yet')
  }
  inspect(polled)
  return () => inspect()
}

// Only a dispatch-addressed read can use a fallback directory.
function probeDirectory(t: Task) {
  return statSync(t.cwd,{throwIfNoEntry:false})?.isDirectory() ? t.cwd : process.cwd()
}

function readLink(call: Adapter, t: Task, mode: Mode, dispatchId = t.dispatchId) {
  const full = mode === 'obsolete-review'
  const cwd = mode === 'inspect' || mode === 'abandon' || full ? probeDirectory(t) : t.cwd
  const orcaTaskId = dispatchId === t.dispatchId ? t.orcaTaskId : undefined
  const head = dispatchId === t.dispatchId
  // Recovery pins its own full link below. Compare existing reviewer
  // evidence too, without starting a new verdict record on a failed probe.
  const show = showWorker(call,{cwd,dispatchId,orcaTaskId},head && t.reviewerBinding ? readTiming(t,false) : undefined,
    full ? 'full' : undefined)
  const link = inspectRecoveryWorker(show,{...t,dispatchId,orcaTaskId},mode)
  if (head && t.reviewerBinding) observeReviewer(t,show,false)
  return link
}

function closedChain(t: Task, call: Adapter, head: Link, stopping = false) {
  if (head.live || head.failed && (head.next || !stopping && t.role !== 'review')) throw new Error('Worker is still live or requires failure recovery')
  if (!head.next) return [head]
  // followedBy can skip intermediate workers. Require a direct reciprocal
  // edge, two fresh IDs (unlike --retry-of), and the original terminal
  // when ownership was transferred.
  const tail = readLink(call,t,'inspect',head.next)
  if (tail.live || tail.failed || tail.next || tail.previous !== head.dispatchId || head.previous === tail.dispatchId ||
      new Set([head.dispatchId,head.taskId,tail.dispatchId,tail.taskId]).size !== 4 ||
      !nativeId(head.runId) || head.runId !== tail.runId || !exactToken(head.worktreeId) || head.worktreeId !== tail.worktreeId ||
      head.transferred && head.terminalId !== tail.terminalId) {
    throw new Error('Incomplete or live worker chain for ' + t.id)
  }
  return [head,tail]
}

export function checkCandidates(chain: Link[], candidates: string[], bindings?: [string,string][]) {
  if (candidates.some(id=>!chain.some(link=>link.dispatchId===id)) ||
      bindings?.some(([id,taskId])=>!chain.some(link=>link.dispatchId===id && link.taskId===taskId))) {
    throw new Error('Unverified freeze candidate or successor identity')
  }
}

function revalidate(call: Adapter, t: Task, chain: Link[], mode: Mode) {
  // Recheck the exact set, including singletons. Never chase a newly
  // reported successor during the second pass.
  if (chain[0].previous != null && chain[0].previous !== t.previousDispatchIds?.at(-1)) {
    throw new Error('Unverified predecessor of ' + t.dispatchId)
  }
  for (const link of chain) {
    const fresh = readLink(call,t,link === chain[0] ? mode : 'inspect',link.dispatchId)
    if (JSON.stringify(fresh) !== JSON.stringify(link)) throw new Error('Worker changed during recovery of ' + t.id)
  }
}

function busy(t: Task) {
  return t.operation !== undefined || t.operationId !== undefined || t.lease !== undefined
}

function gated(t: Task) {
  return t.pendingGateId !== undefined || t.gateId !== undefined || t.scopeViolationPending || t.needsWorktreeConfirmation ||
    t.verifyResult !== undefined && (t.verifyResult?.ok !== true || t.verifyResult.exitCode !== 0)
}

// The full host receipt can include the original terminal creation even
// after release. Only a later PASS under an accepted parent makes this
// read-only review eligible. Compare the two recorded review snapshots,
// since the accepted checkout may no longer exist.
function obsoleteReview(state: State, t: Task) {
  if (t.role !== 'review' || !t.parent) return false
  const dev = task(state,t.parent)
  if (dev.status !== 'accepted' || !dev.latestReview) return false
  const later = task(state,dev.latestReview)
  if (dev.role !== 'dev' || dev.id !== t.parent || busy(dev) || gated(dev) || isFrozen(state,dev) ||
      t.verdict !== undefined || t.abandonedReview || t.writable.length || gated(t) ||
      !dev.children.includes(t.id) || dev.children.indexOf(later.id) <= dev.children.indexOf(t.id) ||
      later.id !== dev.latestReview || later.parent !== dev.id || later.role !== 'review' || later.writable.length ||
      later.status !== 'completed' || later.verdict !== 'pass' || busy(later) || gated(later) || isFrozen(state,later) ||
      [t,later].some(r=>r.cwd !== dev.cwd || r.workspace !== dev.workspace || r.worktree !== dev.worktree) ||
      !t.baseline?.sha256 || JSON.stringify(t.baseline) !== JSON.stringify(later.baseline) ||
      (dev.verifyCmd || dev.verifyResult) && dev.verifyResult?.baselineSha !== t.baseline.sha256) {
    throw new Error('Expected a later completed PASS on the same accepted review snapshot')
  }
  const ids = [t,dev,later].flatMap(r=>[r.dispatchId,r.orcaTaskId])
  if (!ids.every(nativeId) || new Set(ids).size !== ids.length) throw new Error('Missing or conflicting review identity')
  assertWorkerLease(state,later)
  return true
}

function devScope(state: State, t: Task, retiring: boolean) {
  if (t.role !== 'dev') return
  if (!t.manifest || typeof t.manifest !== 'object' || Array.isArray(t.manifest) || directory(t.cwd) !== t.cwd) {
    throw new Error('Missing original workspace or launch snapshot for ' + t.id)
  }
  const root = gitRoot(t.cwd)
  if (root ? !t.initialHead || retiring && gitHead(root) !== t.initialHead :
      t.initialHead !== undefined || t.baseline?.kind !== 'directory' || !t.baseline.sha256 || state.locks[t.cwd] !== t.id) {
    throw new Error('Changed or unverifiable original workspace for ' + t.id)
  }
  if (Object.entries(state.locks).some(([path,owner])=>owner===t.id ? path!==t.cwd : overlaps(path,root ?? t.cwd)) ||
      Object.values(state.tasks).some(other=>other.role==='dev' && other.id!==t.id &&
        (other.status==='active' || isFrozen(state,other)) && overlaps(other.cwd,root ?? t.cwd))) {
    throw new Error('Conflicting write lock for ' + t.id)
  }
  const {changedPaths,violations} = writableScope(t)
  if (violations.length) throw new Error('Changes outside --writable scope: ' + violations.join(', '))
  if (!retiring) return
  const digest = !root || t.verifyResult ? baseline(t.cwd).sha256 : undefined
  if (changedPaths.length || !root && digest !== t.baseline?.sha256) {
    throw new Error('Unreviewed workspace changes for ' + t.id + '. Preserve the lock and complete review.')
  }
  if (t.verifyResult && digest !== t.verifyResult.baselineSha) {
    throw new Error('Stale verification snapshot for ' + t.id)
  }
}

export function retirementScope(state: State, t: Task, chain: Link[] = [], stopping = false) {
  if (!nativeId(t.dispatchId) || !nativeId(t.orcaTaskId)) throw new Error('Missing worker identity')
  if (gated(t) || !stopping && !['dev','review'].includes(t.role) || t.verdict) throw new Error('Check gates and task role before retirement')
  if (stopping && isFrozen(state,t)) throw new Error('Workspace froze during stop')
  if (t.role !== 'dev' && Object.values(state.locks).includes(t.id)) throw new Error('Unexpected write lock')
  const all = Object.values(state.tasks)
  const ref = new Set([t.id,t.orcaTaskId,...(t.previousOrcaTaskIds ?? []),...chain.map(link=>link.taskId)])
  for (const link of chain) assertWorkerAvailable(state,t,link.dispatchId,link.taskId)
  for (const other of all) {
    if (other.id !== t.id && (other.deps?.some(id=>ref.has(id)) || other.orcaDeps?.some(id=>ref.has(id))) &&
        (busy(other) || isFrozen(state,other) || other.status === 'active')) throw new Error('Dependent task ' + other.id)
  }
  const pending = new Set([t.id])
  const settledChildren: Task[] = []
  for (const id of pending) {
    const parent = task(state,id)
    const children = new Set([...parent.children,...all.filter(c=>c.parent===id).map(c=>c.id)])
    if (parent.latestReview) children.add(parent.latestReview)
    for (const key of children) {
      const c = task(state,key)
      if (pending.has(key) || c.parent !== id || busy(c) || isFrozen(state,c) || gated(c) || c.helperBound ||
          c.verdict || c.role === 'dev' || parent.latestReview === key && c.role !== 'review' ||
          !(c.role === 'review' ? ['stale','stopped'] : ['completed','stopped']).includes(c.status)) {
        throw new Error('Resolve child or pending review ' + key + ' first')
      }
      pending.add(key)
      // Drift only invalidates a verdict. A stale reader (including one
      // left by an older client) can still be running or have a successor.
      if (c.role === 'sub-helper' || c.role === 'sub-research' || c.role === 'review') {
        if (!nativeId(c.dispatchId) || !nativeId(c.orcaTaskId)) throw new Error('Missing child worker identity: ' + key)
        checkAbandonedReview(state,parent,c)
        assertWorkerLease(state,c)
        settledChildren.push(c)
      }
    }
  }
  if (t.role === 'review') {
    const dev = task(state,t.parent!)
    const latest = dev.latestReview && task(state,dev.latestReview)
    // A failed worker is not a verdict. Retire only the superseded reader,
    // while a later independent FAIL still binds the exact reviewed snapshot.
    if (!stopping && chain[0]?.failed) {
      if (dev.status !== 'active' || !latest || latest.status !== 'completed' || latest.verdict !== 'fail' ||
          latest.id !== dev.latestReview || t.writable.length || latest.writable.length ||
          latest.workspace !== dev.workspace || t.workspace !== dev.workspace ||
          !t.baseline || !latest.baseline || JSON.stringify(t.baseline) !== JSON.stringify(latest.baseline) ||
          dev.verifyResult && dev.verifyResult.baselineSha !== t.baseline.sha256 ||
          t.baseline.kind === 'directory' && state.locks[dev.cwd] !== dev.id ||
          JSON.stringify(t.baseline) !== JSON.stringify(baseline(dev.cwd))) {
        throw new Error('Failed reviewer requires a later binding FAIL on the same snapshot')
      }
      assertWorkerAvailable(state,latest,latest.dispatchId,latest.orcaTaskId)
    }
    if (dev.role !== 'dev' || busy(dev) || gated(dev) || isFrozen(state,dev) ||
        !dev.children.includes(t.id) || t.cwd !== dev.cwd || t.worktree !== dev.worktree ||
        (!['accepted','stopped'].includes(dev.status) && !(stopping && dev.status === 'active') && !(dev.status === 'active' && latest &&
          latest.role === 'review' && latest.parent === dev.id && !busy(latest) && !isFrozen(state,latest) && !gated(latest) &&
          latest.cwd === dev.cwd && latest.worktree === dev.worktree && nativeId(latest.dispatchId) && nativeId(latest.orcaTaskId) &&
          ['active','completed'].includes(latest.status) && dev.children.indexOf(latest.id) > dev.children.indexOf(t.id)))) {
      throw new Error('Review may still be binding. Inspect the parent and latest review first.')
    }
  }
  devScope(state,t,true)
  return settledChildren
}

// Persist only normalized identity and lifecycle, never worker diagnostics.
function abandonedBinding(t: Task, link: Link) {
  return JSON.stringify([t.id,t.parent,t.cwd,t.workspace,t.worktree,t.baseline,link])
}

// Older status/sync versions could record completion without checking a
// transfer. Probe those children independently of the parent's chain. Never
// attach a child's evidence to its parent or follow an unverified owner.
export function checkSettledChildren(call: Adapter, children: Task[]) {
  function inspect(c: Task) {
    let show
    try { show = observedRead(c,'poll',()=>showWorker(call,{...c,cwd:probeDirectory(c)},readTiming(c,false))) }
    catch (error) {
      // observedRead retained any veto on the child. A parent reservation
      // must never inherit the child's successor IDs or cancellation.
      if (error instanceof WorkerShowError || error instanceof WorkerCancellation) {
        throw new Error('Unverifiable worker-show for child ' + c.id + '. Check child ownership before retrying.')
      }
      throw error
    }
    // Replay the exact abandonment check only for a proven historical
    // failure. A stopped status alone cannot authorize a nonzero exit.
    const proof = c.abandonedReview
    observeReviewer(c,show,false)
    if (!proof) verifyWorkerReceipt(show,c,'poll')
    const link = inspectRecoveryWorker(show,c,proof ? 'abandon' : c.status === 'stopped' ? 'stop' : 'inspect')
    if (proof && (c.role !== 'review' || !link.failed || proof.binding !== abandonedBinding(c,link))) {
      throw new Error('Abandoned reviewer changed: ' + c.id)
    }
    // A stopped read-only task may have failed before the confirmed stop
    // (for example a quota fallback). It supplies no verdict or write result.
    const stoppedReader = c.status === 'stopped' && !c.writable.length && !c.verdict
    if (link.live || link.next || link.failed && !stoppedReader || link.previous != null && link.previous !== c.previousDispatchIds?.at(-1)) {
      throw new Error('Resolve child worker ' + c.id + ' before retirement')
    }
    // Reviewer identity has already been checked, including aliases. Pin
    // lifecycle separately so an omitted optional ID is not a change.
    if (c.role === 'review' && c.status !== 'stopped') {
      const {runId,terminalId,previous,worktreeId,paths,...lifecycle} = link
      return lifecycle
    }
    return link
  }
  const checks = children.map(c=>pinWorker(c,()=>inspect(c)))
  return () => { for (const check of checks) check() }
}

export function inspectStop(t: Task, call: Adapter, stop: Record<string,any>, show: Record<string,any>, before: State) {
  const validate = (chain: Link[]) => transaction(state => {
    assertWorkerLease(state,t)
    retirementScope(state,t,chain,true)
  },before)
  let head
  observeReviewer(t,show,false)
  if (isSettledReclaimable(stop,show)) {
    const reclaimable = inspectRecoveryWorker(show,t,'reclaim')
    verifyStopReceipt(stop,reclaimable,t)
    revalidate(call,t,[reclaimable],'reclaim')
    validate([reclaimable])
    try {
      const released = requireRelease(call(['worker-release','--dispatch',t.dispatchId],t.cwd),t)
      head = readLink(call,t,'stop')
      if (head.next || head.runId !== reclaimable.runId || head.terminalId !== reclaimable.terminalId ||
          head.previous !== reclaimable.previous || head.worktreeId !== reclaimable.worktreeId) {
        throw new Error('Worker changed during release')
      }
      verifyStopReceipt(released,head,t)
    } catch (error) { throw new Error('worker-release failed for ' + t.id + ': ' + String(error),{cause:error}) }
  } else {
    head = inspectRecoveryWorker(show,t,'stop')
    verifyStopReceipt(stop,head,t)
  }
  const chain = closedChain(t,call,head,true)
  revalidate(call,t,chain,'stop')
  return chain
}

function checkFreeze(state: State, t: Task, chain: Link[]) {
  const evidence = t.freezeEvidence
  if (!isFrozen(state,t)) return
  // Never infer that an ambiguous launch or replacement was harmless from
  // a read of the old worker. The audit text is not a worker identity.
  if (!evidence || evidence.unresolved !== false || evidence.cancelled || !evidence.reason || Object.hasOwn(state.frozen,t.id) ||
      !['stop','worker-start','reconcile'].includes(evidence.operation ?? '') ||
      evidence.dispatchId !== t.dispatchId || evidence.taskId !== t.orcaTaskId ||
      !evidence.candidates.includes(t.dispatchId) ||
      Object.entries(state.frozen).some(([path,ids])=>ids.includes(t.id) && path !== t.workspace && path !== t.cwd)) {
    throw new Error('Unverified freeze identity, replacement or workspace for ' + t.id)
  }
  checkCandidates(chain,evidence.candidates,evidence.candidateTasks)
}

function clearFreeze(state: State, t: Task) {
  for (const [key,ids] of Object.entries(state.frozen)) {
    if (!ids.includes(t.id)) continue
    const remaining = ids.filter(id=>id !== t.id)
    if (remaining.length) state.frozen[key] = remaining
    else delete state.frozen[key]
  }
}

export function recoverTask(id: string, action: 'abandon' | 'unfreeze' | 'continue', reason: string, call: Adapter) {
  if (!id?.trim()) throw new Error('Missing workflow task ID')
  const before = previewState(s=>s)
  const t = task(before,id)
  if (busy(t)) throw new Error('Task busy. Inspect the reservation before recovery.')
  const abandon = action === 'abandon'
  if (!['active','frozen','FROZEN'].includes(t.status) || (!abandon && !isFrozen(before,t))) {
    throw new Error(abandon ? 'Expected an active or frozen task' : 'Task is not frozen')
  }
  if (!nativeId(t.dispatchId) || !nativeId(t.orcaTaskId)) throw new Error('Missing worker identity')
  assertWorkerLease(before,t)
  if (abandon && !['dev','review'].includes(t.role)) throw new Error('Expected dev or review')
  if (t.freezeEvidence?.cancelled) throw new Error('User cancellation prevents recovery of ' + id)
  // Observe before parsing. A rejected envelope, a failed second read or
  // a local veto can still reveal a cancellation or another dispatch.
  const hints = recoveryHints()
  const probe: Adapter = (...args) => {
    let report: ReturnType<Adapter>
    try { report = call(...args) }
    catch (error) { observe(error); throw error }
    observe(report)
    return report
  }
  function observe(report: unknown) {
    const seen = recoveryHints(report)
    hints.dispatches.push(...seen.dispatches)
    hints.bindings.push(...seen.bindings)
    hints.complete &&= seen.complete
    hints.cancelled ||= seen.cancelled
    if (hints.cancelled) throw new Error('User cancellation prevents recovery of ' + id)
    if (!hints.complete) throw new Error('Incomplete recovery evidence for ' + id)
  }
  try {
    return completeRecovery(before,t,action,reason,probe,hints,call)
  } catch (error) {
    retainRecoveryVeto(t,hints)
    throw error
  }
}

function completeRecovery(before: State, t: Task, action: 'abandon' | 'unfreeze' | 'continue', reason: string,
  probe: Adapter, hints: ReturnType<typeof recoveryHints>, callForChildren: Adapter) {
  const id = t.id
  const abandon = action === 'abandon'
  const mode = !abandon ? 'inspect' : obsoleteReview(before,t) ? 'obsolete-review' : 'abandon'
  const head = readLink(probe,t,mode)
  const chain = abandon ? closedChain(t,probe,head) : [head]
  if (!abandon && (head.next || !head.live && action !== 'continue')) {
    throw new Error('Closed or superseded worker. Inspect before reconcile ' + id +
      ' --abandon --reason TEXT. For pending work on the same dispatch use unfreeze ' + id + ' --continue --reason TEXT.')
  }
  const validate = (state: State) => {
    assertWorkerLease(state,t)
    checkFreeze(state,t,chain)
    if (mode === 'obsolete-review' && !obsoleteReview(state,t)) throw new Error('Accepted review changed')
    if (abandon) return retirementScope(state,t,chain)
    else {
      if (!statSync(t.cwd,{throwIfNoEntry:false})?.isDirectory() ||
          gated({...t,needsWorktreeConfirmation:false}) || t.needsWorktreeConfirmation && !head.live) {
        throw new Error('Unresolved workspace or gate for ' + id)
      }
      if (t.role === 'review') {
        const dev = task(state,t.parent!)
        if (dev.role !== 'dev' || dev.status !== 'active' || busy(dev) || gated(dev) || isFrozen(state,dev) ||
            dev.latestReview !== id || !dev.children.includes(id) || dev.cwd !== t.cwd || dev.worktree !== t.worktree ||
            JSON.stringify(t.baseline) !== JSON.stringify(baseline(dev.cwd))) {
          throw new Error('Review is no longer binding on the current workspace')
        }
      }
      devScope(state,t,false)
    }
  }
  const recheckChildren = checkSettledChildren(callForChildren,validate(before) ?? [])
  revalidate(probe,t,chain,mode)
  checkCandidates(chain,hints.dispatches,hints.bindings)
  recheckChildren()
  return transaction(state=>{
    validate(state)
    const current = task(state,id)
    clearFreeze(state,current)
    delete current.freezeEvidence
    current.status = abandon ? 'stopped' : 'active'
    if (abandon && head.failed) {
      const dev = task(state,current.parent!)
      const later = task(state,dev.latestReview!)
      current.abandonedReview = {binding:abandonedBinding(current,head),supersededBy:later.id,
        dispatchId:later.dispatchId,taskId:later.orcaTaskId,rev:dev.rev ?? 1,attempt:dev.reworkUsed}
    }
    if (abandon) release(state,current)
    const detail = reason + ' | ' + chain.map(l=>l.dispatchId + '/' + l.taskId + (l.failed ? ' (failed)' : '')).join(' -> ')
    state.audit.push({task:id,at:new Date().toISOString(),action:abandon?'reconcile-stopped':'unfreeze',reason:abandon ? detail : reason})
    return current
  },before)
}
