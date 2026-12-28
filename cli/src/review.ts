import { collaborators } from '../../plugin/src/collaboration.ts'
import { readSettledVerdict, readVerdict } from './finish.ts'
import { type Adapter, orcaCli, showWorker, successful } from './orca-adapter.ts'
import { retireHelpers } from './sub-helper.ts'
import { packet, rework } from './rework.ts'
import { activeDev, assertUnchanged, available, release, task, transaction, type State, type Task } from './state.ts'
import { afterVerification, prepareVerification } from './verification.ts'
import { assertWritableScope, baseline, type Baseline } from './workspace.ts'

type Options = Record<string,string>

export function latestReview(state: State, dev: Task) {
  const latest = dev.latestReview && state.tasks[dev.latestReview]
  if (latest && latest.status !== 'stale') return latest
  const linked = Object.values(state.tasks).filter(t => t.role === 'review' && t.parent === dev.id && t.status !== 'stale')
  return linked.findLast(t => t.status === 'active') ?? linked.at(-1)
}

function independent(state: State, dev: Task, review: Task) {
  if (review.role !== 'review' || review.parent !== dev.id || latestReview(state,dev)?.id !== review.id ||
      !collaborators.some(id => id === review.agent) ||
      (review.dispatchId && review.dispatchId === dev.dispatchId) || (review.orcaTaskId && review.orcaTaskId === dev.orcaTaskId) ||
      review.cwd !== dev.cwd || review.worktree !== dev.worktree ||
      review.status === 'stale' || review.status === 'stopped') throw new Error('Missing or stale independent review')
  available(review)
}

function pair(state: State, id: string, reviewId?: string, completed = false) {
  const dev = activeDev(state,id)
  const latest = reviewId || latestReview(state,dev)?.id
  if (!latest) throw new Error('Missing or stale independent review')
  const review = task(state,latest)
  if (review.status !== 'active' && !(completed && review.status === 'completed')) throw new Error('Review already settled or stale')
  independent(state,dev,review)
  return {dev,review}
}

function revalidate(state: State, dev: Task, review: Task) {
  const current = pair(state,dev.id,review.id,true)
  assertUnchanged(current.dev,dev)
  assertUnchanged(current.review,review)
  return current
}

function requireBaseline(dev: Task, review: Task, checked?: Baseline, lockedState?: State) {
  let message = 'Workspace drift: review is stale'
  try {
    const current = checked ?? baseline(dev.cwd)
    if (JSON.stringify(review.baseline) === JSON.stringify(current)) return current
  } catch (error) {
    message = 'Review is stale. Could not verify baseline: ' + String(error)
  }
  function invalidate(current: Task) {
    current.status = 'stale'
    delete current.verdict
  }
  if (lockedState) invalidate(task(lockedState,review.id))
  else transaction(state => invalidate(revalidate(state,dev,review).review))
  throw new Error(message)
}

export function recordVerdict(id: string, reviewId: string, verdict: string, summary: string) {
  if (!['pass','fail','blocked'].includes(verdict)) throw new Error('Invalid verdict')
  const {dev,review} = transaction(state => pair(state,id,reviewId))
  requireBaseline(dev,review)
  return transaction(state => {
    const current = revalidate(state,dev,review).review
    current.summary = summary.slice(0,1500)
    current.verdict = verdict
    current.status = 'completed'
    return current
  })
}

function acceptDev(state: State, dev: Task, verifiedSha: string, note?: string, review?: Task) {
  // Recheck at the commit boundary, after any wait to acquire the lock.
  if (!review) {
    try { assertWritableScope(dev) }
    catch (error) { throw new Error('Workspace drift before acceptance: ' + String(error)) }
  }
  const current = review ? requireBaseline(dev,review,undefined,state) : baseline(dev.cwd)
  if (current.sha256 !== verifiedSha ||
      (dev.verifyCmd && (!dev.verifyResult?.ok || dev.verifyResult.baselineSha !== current.sha256))) {
    throw new Error('Workspace drift before acceptance. Re-verify the current workspace.')
  }
  dev.status = 'accepted'
  dev.note = note
  release(state,dev)
  return dev
}

function verifyPass(dev: Task, review: Task) {
  requireBaseline(dev,review)
  let verified
  try { verified = prepareVerification(dev) }
  catch (error) {
    // A failed command can also have changed the reviewed workspace. Persist
    // staleness without attributing a concurrent dispatch's changes to it.
    const current = afterVerification(dev)
    requireBaseline(current,review)
    throw error
  }
  requireBaseline(verified.dev,review,verified.baseline)
  return verified
}

function requireSuccess(worker: Task, call: Adapter) {
  if (!worker.dispatchId && !worker.orcaTaskId) return
  if (!worker.dispatchId?.trim()) throw new Error('Missing Orca dispatch ID for ' + worker.id)
  if (!successful(showWorker(call,worker),worker)) throw new Error(worker.role + ' worker ' + worker.id + ' is not settled yet')
}

export function accept(id: string, note: string, modeFor: (workspace:string) => string, call: Adapter, override?: string) {
  const {dev,review} = transaction(state => {
    const dev = activeDev(state,id)
    if (dev.pendingGateId) throw new Error('Human gate required: ' + dev.pendingGateId)
    const review = latestReview(state,dev)
    // A linked review remains binding when the workspace switches back to duo.
    if ((!review || review.status === 'stopped') && dev.mode !== 'team' && modeFor(dev.workspace) !== 'team') return {dev}
    if (!review || review.verdict !== 'pass' || review.status !== 'completed') throw new Error('Latest independent review must pass')
    independent(state,dev,review)
    return {dev,review}
  })
  for (const worker of review ? [dev,review] : [dev]) {
    if (override && (worker.dispatchId || worker.orcaTaskId)) throw new Error('Manual override requires offline tasks without Orca IDs')
    requireSuccess(worker,call)
  }
  const verified = prepareVerification(dev)
  if (review) requireBaseline(verified.dev,review,verified.baseline)
  return transaction(state => {
    const current = review ? revalidate(state,verified.dev,review).dev : activeDev(state,id,verified.dev)
    const accepted = acceptDev(state,current,verified.baseline.sha256,note,review)
    if (override) state.audit.push({task:id,at:new Date().toISOString(),action:'manual-override',reason:override})
    return accepted
  })
}

// advance passes an already polled pair. Explicit finish still requires an active review.
export function finish(id: string, o: Options, call: Adapter, polled?: {dev:Task; review:Task}, hostCall: Adapter = orcaCli) {
  let {dev,review} = transaction(state => polled ? revalidate(state,polled.dev,polled.review) : pair(state,id,o['review-task']))
  const persisted = review.status === 'completed'
  const raw = persisted ? review : polled ? readVerdict(call,review,o['report-file']) :
    readSettledVerdict(call,review,o['report-file'])
  const verdict = raw.verdict
  if (!verdict || !['pass','fail','blocked'].includes(verdict) || !raw.summary) throw new Error('Missing review verdict or summary')
  const parsed = {verdict,summary:raw.summary.slice(0,1500),
    checks:(raw.checks ?? []).slice(0,20).map(s => s.slice(0,200)),
    violations:(raw.violations ?? []).slice(0,20).map(s => s.slice(0,300))}
  const pass = verdict === 'pass', failed = verdict === 'fail'
  if (!persisted || pass || (failed && o['auto-rework'])) {
    transaction(state => revalidate(state,dev,review))
    if (persisted) requireSuccess(review,call)
    requireSuccess(dev,call)
  }
  if (!persisted || pass) {
    const verified = pass ? verifyPass(dev,review) : undefined
    if (verified) dev = verified.dev
    else requireBaseline(dev,review)
    const saved = transaction(state => {
      const current = revalidate(state,dev,review)
      Object.assign(current.review,parsed,{status:'completed'})
      if (verified) acceptDev(state,current.dev,verified.baseline.sha256,o.note || parsed.summary,current.review)
      state.audit.push({task:id,at:new Date().toISOString(),action:pass ? 'finish-accept' : 'finish-' + verdict,
        reason:parsed.summary.slice(0,200)})
      return current
    })
    dev = saved.dev
    review = saved.review
  }
  function result(action: string) {
    return {id,role:dev.role,status:dev.status,action,reviewTask:review.id,...parsed,
      text:id + ' ' + action + ' (' + review.id + ') ' + parsed.summary}
  }
  if (!failed) return result(pass ? 'accepted' : 'blocked')
  const advice = packet(dev,{source:'review',reviewTask:review.id,summary:parsed.summary,
    violations:parsed.violations,checks:parsed.checks})
  if (!o['auto-rework']) return {...result(polled ? 'review_failed' : 'review-failed'),
    reworkAdvice:advice,suggestedCommand:'orca-wf advance ' + id + ' --auto-rework',
    reworkUsed:dev.reworkUsed,reworkRemaining:dev.maxRework - dev.reworkUsed}
  // Rework may synchronously open a human gate or throw. End the review's
  // binding before handing control to the next revision.
  retireHelpers(call,review.id)
  const updated = rework(dev,advice,o,call,hostCall)
  return {...result(polled ? 'rework_dispatched' : 'rework-dispatched'),trigger:'review',...reworkInfo(updated)}
}

export function reworkInfo(t: ReturnType<typeof rework>) {
  return {dispatchId:t.dispatchId,rev:t.rev ?? 1,reworkUsed:t.reworkUsed,maxRework:t.maxRework,
    reworkRemaining:t.reworkRemaining,reworkMode:t.reworkMode,freshReason:t.freshReason}
}
