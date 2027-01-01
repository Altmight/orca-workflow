import type { RuntimeConfig } from '../../plugin/src/policy.ts'
import type { parse } from './arguments.ts'
import { dispatch, type CollaborationFor } from './dispatch.ts'
import { orcaCli, successful, type Adapter } from './orca-adapter.ts'
import { showTrackedWorker } from './recovery.ts'
import { finish, latestReview, reworkInfo } from './review.ts'
import { packet, repeatedFailure, repeatedMessage, rework, unlockCommand } from './rework.ts'
import { activeDev, available, isFrozen, task, transaction, type Task } from './state.ts'
import { afterVerification, GateFailure, verificationEvidence } from './verification.ts'

export type Timing = {pollIntervalMs?:number; maxPollIntervalMs?:number; now?:()=>number; sleep?:(ms:number)=>void}

function settled(worker: Task, wait: boolean, timeout: number, call: Adapter, timing: Timing) {
  const now = timing.now ?? Date.now
  const sleep = timing.sleep ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms))
  const deadline = now() + timeout * 1000
  const cap = timing.maxPollIntervalMs ?? 5000
  let delay = Math.min(timing.pollIntervalMs ?? 1000,cap)
  for (;;) {
    let shown
    try { shown = showTrackedWorker(call, worker, wait ? {now, sleep, deadline} : undefined) }
    catch (error) {
      if (wait && now() >= deadline) break
      throw error
    }
    if (wait && now() >= deadline) break
    if (successful(shown,worker)) return shown
    if (!wait) return
    const remaining = deadline - now()
    if (remaining <= 0) break
    sleep(Math.min(remaining,delay))
    if (now() >= deadline) break
    delay = Math.min(delay * 2,cap)
  }
  throw new Error('Wait timeout at stage ' + worker.role + ' for ' +
    (worker.role === 'review' ? 'reviewTask ' : 'id ') + worker.id + ', dispatchId ' + worker.dispatchId)
}

export function advance(input: ReturnType<typeof parse>, config: RuntimeConfig,
  collaborationFor: CollaborationFor, call: Adapter, timing: Timing, hostCall = orcaCli) {
  const {positionals:[,id],options:o} = input
  const {dev,review} = transaction(state => {
    const dev = task(state,id)
    if (dev.role !== 'dev') throw new Error('Expected dev task')
    if (!isFrozen(state,dev) && ['accepted','stopped'].includes(dev.status)) return {dev}
    activeDev(state,id)
    const review = latestReview(state,dev)
    if (!review || review.status === 'stale' || review.status === 'stopped') return {dev}
    if (review.role !== 'review' || review.parent !== id || isFrozen(state,review)) throw new Error('Invalid or frozen review ' + review.id)
    return {dev,review:available(review)}
  })
  const base = {id,item:dev.item,role:dev.role,status:dev.status}
  if (dev.status !== 'active') return {...base,action:'noop',text:id + ' already ' + dev.status}
  if (dev.pendingGateId) return {...base,action:'gate_required',gateId:dev.pendingGateId,orcaGateId:dev.gateId,
    suggestedCommand:unlockCommand(dev),text:'Human gate required. ' + unlockCommand(dev)}
  const {mode} = collaborationFor(dev.workspace,dev)
  if (!review && mode !== 'team') throw new Error('Mode ' + mode + ' does not permit review')
  const worker = review ?? dev
  const shown = worker.status === 'active' ? settled(worker,Boolean(o.wait),Number(o.timeout ?? 1800),call,timing) : undefined
  if (worker.status === 'active' && !shown) {
    return {...base,action:'waiting',stage:worker.role,reviewTask:review?.id,dispatchId:worker.dispatchId,
      text:id + ' waiting for ' + worker.role + ' ' + worker.dispatchId}
  }
  if (review) return finish(id,o,call,{dev,review,shown},hostCall)
  // Review launch owns the complete scope + verification sequence. Never run it twice.
  const options = Object.assign({},o,{'dev-task':id,model:o['review-model'],effort:o['review-effort']})
  const reviewInput = {...input,positionals:['dispatch','review'],options,
    required:(key:string) => key === 'dev-task' ? id : input.required(key)}
  try {
    const r = dispatch(reviewInput,config,collaborationFor,call,hostCall,dev)
    return {...base,action:'review_dispatched',reviewTask:r.id,dispatchId:r.dispatchId,criteria:r.criteria,
      verification:'verification' in r ? r.verification : undefined,
      changedPaths:'changedPaths' in r ? r.changedPaths : [],text:id + ' dispatched review ' + r.id}
  } catch (error) {
    if (!(error instanceof GateFailure)) throw error
    const {reason:gateReason,changedPaths,violations,verifySummary} = error
    const current = afterVerification(dev)
    const verification = verifySummary !== undefined ? verificationEvidence(current) : undefined
    const advice = packet(current,{source:'pre_review_gate',gateReason,summary:error.message,baselineSha:error.baselineSha,
      violations,verifyFailure:verifySummary,verifyExit:verification?.after.exitCode,checks:verification ? ['verifyCmd'] : []})
    const allowed = gateReason !== 'writable_violation'
    if (allowed && repeatedFailure(current,advice)) return {...base,action:'gate_blocked',gateReason,verification,
      reason:'repeated_failure',autoReworkAllowed:false,reworkAdvice:advice,text:repeatedMessage}
    if (allowed && o['auto-rework']) {
      const updated = rework(current,advice,o,call,hostCall)
      return {...base,action:'rework_dispatched',trigger:'pre_review_gate',gateReason,verification,...reworkInfo(updated),
        text:id + ' dispatched rework for ' + gateReason}
    }
    return {...base,action:'gate_blocked',gateReason,autoReworkAllowed:allowed,autoReworkRefused:Boolean(o['auto-rework']),
      violations,changedPaths,verifySummary,verification,reworkAdvice:advice,
      suggestedCommand:allowed ? 'orca-wf advance ' + id + ' --auto-rework' : undefined,text:id + ' blocked: ' + error.message}
  }
}
