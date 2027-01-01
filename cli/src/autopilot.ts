import type { RuntimeConfig } from '../../plugin/src/policy.ts'
import type { Timing } from './advance.ts'
import type { parse } from './arguments.ts'
import { dispatch, type CollaborationFor } from './dispatch.ts'
import { readReviewPages } from './finish.ts'
import {
  classifyWorkerFailure, ConfirmedStartFailure, orcaCli, retryConfirmed, settlement,
  recoveryHints, type Adapter, type WorkerFailureKind
} from './orca-adapter.ts'
import { resume } from './resume.ts'
import { finish, latestReview } from './review.ts'
import { authorize, packet, repeatedFailure, repeatedMessage, rework, unlockCommand, type ReworkPacket } from './rework.ts'
import { activeDev, available, isFrozen, retainRecoveryVeto, task, transaction, type Task } from './state.ts'
import { showTrackedWorker, WorkerCancellation } from './recovery.ts'
import { retireHelpers } from './sub-helper.ts'
import { afterVerification, GateFailure } from './verification.ts'

export type AutopilotSwitch = {
  role: 'dev' | 'review'
  from: string
  to: string
  reason: string
  round: number
  at: string
}

export type AutopilotEvent = {
  at: string
  round: number
  step: string
  detail?: string
  [key: string]: unknown
}

export type AutopilotAction =
  | 'accepted'
  | 'blocked'
  | 'gate_required'
  | 'budget_exhausted'
  | 'timeout'
  | 'noop'

type AgentOverride = { agent?: string; model?: string; effort?: string }
type StopWorker = (id: string, reason: string) => unknown

const MAX_RESUME_ATTEMPTS = 2
const SWITCHABLE_FAILURES = new Set<WorkerFailureKind>(['usageLimitReached','notSignedIn','startFailed'])

function confirmedStartFailure(error: unknown): ConfirmedStartFailure | undefined {
  if (error instanceof ConfirmedStartFailure) return error
  if (error instanceof Error && error.cause instanceof ConfirmedStartFailure) return error.cause
}

function gateFailureInfo(error: unknown): { gateId: string; orcaGateId?: string; suggestedCommand?: string } | undefined {
  if (!error || typeof error !== 'object') return
  const candidate = error as Record<string,unknown>
  if (typeof candidate.gateId !== 'string' || !candidate.gateId) return
  return {
    gateId: candidate.gateId,
    orcaGateId: typeof candidate.orcaGateId === 'string' ? candidate.orcaGateId : undefined,
    suggestedCommand: typeof candidate.suggestedCommand === 'string' ? candidate.suggestedCommand : undefined
  }
}

function cleanOptions(base: Record<string,string>, extra: Record<string,string | undefined>): Record<string,string> {
  const out: Record<string,string> = {}
  for (const [k,v] of Object.entries(base)) if (v !== undefined) out[k] = v
  for (const [k,v] of Object.entries(extra)) {
    if (v === undefined) delete out[k]
    else out[k] = v
  }
  return out
}

function tryReadPages(call: Adapter, worker: Task) {
  try { return readReviewPages(call, worker, 20) }
  catch { return undefined }
}

function waitForWorker(worker: Task, stageTimeoutSec: number, overallDeadline: number,
  call: Adapter, pollMs: number, timing: Timing) {
  const now = timing.now ?? Date.now
  const sleep = timing.sleep ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms))
  const stageDeadline = Math.min(overallDeadline, now() + stageTimeoutSec * 1000)
  const cap = Math.max(pollMs, timing.maxPollIntervalMs ?? Math.min(pollMs * 5, 5000))
  let delay = Math.min(pollMs, cap)
  for (;;) {
    let shown: ReturnType<typeof showTrackedWorker>
    try {
      shown = showTrackedWorker(call, worker, { now, sleep, deadline: stageDeadline })
    } catch (error) {
      if (now() >= stageDeadline) return { kind: 'timeout' as const, overall: now() >= overallDeadline }
      return { kind: 'error' as const, error }
    }
    const outcome = settlement(shown)
    if (outcome.status !== 'pending') return { kind: 'settled' as const, shown, outcome }
    const remaining = stageDeadline - now()
    if (remaining <= 0) return { kind: 'timeout' as const, overall: now() >= overallDeadline }
    sleep(Math.min(remaining, delay))
    if (now() >= stageDeadline) return { kind: 'timeout' as const, overall: now() >= overallDeadline }
    delay = Math.min(delay * 2, cap)
  }
}

export function autopilot(input: ReturnType<typeof parse>, config: RuntimeConfig,
  collaborationFor: CollaborationFor, call: Adapter, timing: Timing,
  hostCall: typeof orcaCli = orcaCli, stopWorker?: StopWorker) {
  const { positionals: [, id], options: o } = input
  if (!id?.trim()) throw new Error('Missing dev task ID for autopilot')
  const maxRounds = Number(o['max-rounds'] ?? 6)
  const stageTimeoutSec = Number(o.timeout ?? 1800)
  const totalTimeoutSec = Number(o['total-timeout'] ?? 7200)
  const now = timing.now ?? Date.now
  const pollMs = o['poll-ms'] ? Number(o['poll-ms']) : (timing.pollIntervalMs ?? 1000)
  const overallDeadline = now() + totalTimeoutSec * 1000
  const autoAuthorize = o['auto-authorize'] === 'true'
  const iso = () => new Date(now()).toISOString()

  let rounds = 0
  let item: string | undefined
  let devAgent = ''
  let reviewAgent: string | undefined = o['review-agent']
  const triedDevAgents = new Set<string>()
  const switches: AutopilotSwitch[] = []
  const history: AutopilotEvent[] = []
  const record = (step: string, extra: Record<string,unknown> = {}) => {
    history.push({ at: iso(), round: rounds, step, ...extra })
  }

  type PendingSwitch = { from: string; to: string; reason: WorkerFailureKind; detail?: string }
  let devOverride: AgentOverride = o.agent || o.model || o.effort
    ? { agent: o.agent, model: o.model, effort: o.effort } : {}
  const initialReviewOverride = (): AgentOverride => ({
    agent: o['review-agent'], model: o['review-model'], effort: o['review-effort']
  })
  let reviewOverride: AgentOverride = initialReviewOverride()
  let reviewSwitchUsedThisRound = false
  const triedReviewAgentsThisRound = new Set<string>()
  let pendingReviewSwitch: PendingSwitch | undefined
  let lastDevDispatchId: string | undefined
  let devResumeAttempts = 0
  let lastReviewDispatchId: string | undefined
  let reviewResumeAttempts = 0

  function result(action: AutopilotAction, summary: string, extra: Record<string,unknown> = {}) {
    return {
      id, item, action, rounds, devAgent, reviewAgent, switches, history, summary, ...extra,
      text: id + ' autopilot ' + action + ' (rounds=' + rounds +
        (devAgent ? ', dev=' + devAgent : '') +
        (reviewAgent ? ', review=' + reviewAgent : '') +
        (switches.length ? ', switches=' + switches.length : '') + '): ' + summary
    }
  }

  function nextDevFallback(currentAgent: string): AgentOverride | undefined {
    const fb = o['fallback-agent']
    if (fb && fb !== currentAgent && !triedDevAgents.has(fb)) {
      return { agent: fb, model: o['fallback-model'], effort: o['fallback-effort'] }
    }
    if (o.agent && o.agent !== currentAgent && !triedDevAgents.has(o.agent)) {
      return { agent: o.agent, model: o.model, effort: o.effort }
    }
    return undefined
  }

  function runRework(currentDev: Task, advice: ReworkPacket, override: AgentOverride, forceFresh: boolean,
    initialPendingSwitch?: PendingSwitch) {
    if (repeatedFailure(currentDev,advice,autoAuthorize)) {
      const detail = {reason:'repeated_failure',reviewTask:advice.reviewTask,gateReason:advice.gateReason}
      record('blocked',detail)
      return {ok:false as const,response:result('blocked',repeatedMessage,detail)}
    }
    const buildOpts = (ov: AgentOverride, fresh: boolean) => cleanOptions({}, {
      criteria: o.criteria,
      escalate: o.escalate,
      fresh: fresh || o.fresh ? 'true' : undefined,
      agent: ov.agent,
      model: ov.model,
      effort: ov.effort
    })
    const invoke = (target: Task, ov: AgentOverride, fresh: boolean) =>
      rework(target, advice, buildOpts(ov, fresh), call, hostCall, undefined, collaborationFor)

    let active = currentDev
    let chosen = override
    let fresh = forceFresh
    let pendingSwitch = initialPendingSwitch
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const updated = invoke(active, chosen, fresh)
        devAgent = updated.agent
        if (pendingSwitch) {
          devOverride = chosen
          switches.push({
            role: 'dev', from: pendingSwitch.from, to: updated.agent,
            reason: pendingSwitch.reason, round: rounds, at: iso()
          })
          record('dev_fallback_switch', {
            from: pendingSwitch.from, to: updated.agent,
            reason: pendingSwitch.reason, detail: pendingSwitch.detail
          })
        }
        triedDevAgents.add(updated.agent)
        return { ok: true as const, task: updated }
      } catch (error) {
        const gate = gateFailureInfo(error)
        if (gate) {
          if (autoAuthorize && rounds < maxRounds) {
            authorize(id, gate.gateId, 'autopilot-authorize', call)
            record('auto_authorize', { gateId: gate.gateId, reason: 'autopilot-authorize' })
            active = transaction(s => activeDev(s, id))
            advice = packet(active,advice)
            continue
          }
          const cmd = gate.suggestedCommand ?? unlockCommand(active)
          return {
            ok: false as const,
            response: result('gate_required', 'Human gate required: ' + gate.gateId, {
              gateId: gate.gateId, orcaGateId: gate.orcaGateId, unlockCommand: cmd, suggestedCommand: cmd
            })
          }
        }
        const startErr = confirmedStartFailure(error)
        if (startErr) {
          const fallback = nextDevFallback(chosen.agent ?? active.agent)
          if (fallback?.agent) {
            const from = pendingSwitch?.from ?? (chosen.agent ?? active.agent)
            triedDevAgents.add(fallback.agent)
            chosen = fallback
            fresh = true
            pendingSwitch = { from, to: fallback.agent, reason: 'startFailed', detail: startErr.message }
            active = transaction(s => activeDev(s, id))
            continue
          }
          return {
            ok: false as const,
            response: result('blocked', startErr.message, { reason: 'startFailed' })
          }
        }
        const msg = error instanceof Error ? error.message : String(error)
        return { ok: false as const, response: result('blocked', msg, { reason: 'rework_failed' }) }
      }
    }
    return { ok: false as const, response: result('blocked', 'Rework recovery attempts exhausted', { reason: 'rework_failed' }) }
  }

  const maxIterations = maxRounds * 24 + 48
  for (let iter = 0; iter < maxIterations; iter++) {
    if (now() >= overallDeadline) {
      record('timeout', { reason: 'total_timeout' })
      return result('timeout', 'Overall autopilot deadline reached', { reason: 'total_timeout' })
    }
    const snapshot = transaction(state => {
      const dev = task(state, id)
      if (dev.role !== 'dev') throw new Error('Expected dev task')
      if (isFrozen(state, dev)) return { dev, frozen: true as const }
      if (dev.status !== 'active') return { dev, inactive: true as const }
      available(dev)
      const review = latestReview(state, dev)
      if (review && review.status !== 'stale' && review.status !== 'stopped') {
        if (review.role !== 'review' || review.parent !== id) throw new Error('Invalid review ' + review.id)
        if (isFrozen(state, review)) return { dev, review, frozen: true as const }
        return { dev, review: available(review) }
      }
      return { dev }
    })
    const { dev } = snapshot
    item = dev.item
    devAgent = dev.agent
    triedDevAgents.add(dev.agent)
    const resolvedCollab = collaborationFor(dev.workspace, dev)
    if (!reviewAgent) reviewAgent = resolvedCollab.profile.roles.review

    if ('inactive' in snapshot && snapshot.inactive) {
      record('noop', { status: dev.status })
      return result('noop', id + ' already ' + dev.status, { status: dev.status })
    }
    if ('frozen' in snapshot && snapshot.frozen) {
      const target = snapshot.review?.id ?? id
      record('blocked', { reason: 'frozen', target })
      return result('blocked', target + ' is FROZEN', { reason: 'frozen', reviewTask: snapshot.review?.id })
    }

    if (dev.pendingGateId) {
      if (!autoAuthorize) {
        const cmd = unlockCommand(dev)
        record('gate_required', { gateId: dev.pendingGateId })
        return result('gate_required', 'Human gate required. ' + cmd, {
          gateId: dev.pendingGateId, orcaGateId: dev.gateId, unlockCommand: cmd, suggestedCommand: cmd
        })
      }
      if (rounds >= maxRounds) {
        record('budget_exhausted', { reason: 'max_rounds_reached' })
        return result('budget_exhausted', 'Max rounds (' + maxRounds + ') reached before gate authorization', {
          reason: 'max_rounds_reached'
        })
      }
      authorize(id, dev.pendingGateId, 'autopilot-authorize', call)
      record('auto_authorize', { gateId: dev.pendingGateId, reason: 'autopilot-authorize' })
      continue
    }

    const review = snapshot.review
    if (review) {
      let shown: ReturnType<Adapter> | undefined
      reviewAgent = review.agent
      if (review.dispatchId !== lastReviewDispatchId) {
        lastReviewDispatchId = review.dispatchId
        reviewResumeAttempts = 0
      }
      if (review.status === 'active') {
        const waited = waitForWorker(review, stageTimeoutSec, overallDeadline, call, pollMs, timing)
        if (waited.kind === 'timeout') {
          const reason = waited.overall ? 'total_timeout' : 'stage_timeout'
          record('timeout', { stage: 'review', reviewTask: review.id, reason })
          return result('timeout', 'Wait timeout at review ' + review.id, { stage: 'review', reviewTask: review.id, reason })
        }
        if (waited.kind === 'error') {
          const detail = waited.error instanceof Error ? waited.error.message : String(waited.error)
          const reason = waited.error instanceof WorkerCancellation ? 'review_cancelled' : 'worker_unverifiable'
          record('blocked', { stage: 'review', reviewTask: review.id, reason, detail })
          return result('blocked', detail, { stage: 'review', reviewTask: review.id, reason })
        }
        if (waited.outcome.status !== 'succeeded') {
          const preCheck = classifyWorkerFailure(waited.shown)
          const pages = preCheck.kind === 'other' && !preCheck.retryBlocked
            ? tryReadPages(call, review) : undefined
          const failure = pages ? classifyWorkerFailure(waited.shown, pages) : preCheck
          record('review_failed', { reviewTask: review.id, kind: failure.kind, detail: failure.detail })
          if (failure.kind === 'cancelled' || failure.retryBlocked) {
            if (failure.kind === 'cancelled') retainRecoveryVeto(review,{...recoveryHints(waited.shown),cancelled:true})
            return result('blocked', 'Review worker cancelled: ' + (failure.detail || waited.outcome.reason), {
              reason: 'review_cancelled', reviewTask: review.id
            })
          }
          let exhaustedStartFailed = false
          if ((failure.kind === 'startFailed' || (waited.outcome.status === 'exit-only' && failure.kind === 'other')) &&
              reviewResumeAttempts < MAX_RESUME_ATTEMPTS && retryConfirmed(waited.shown)) {
            try {
              const resumed = resume(review.id, call, hostCall)
              reviewResumeAttempts++
              lastReviewDispatchId = resumed.dispatchId
              record('review_resumed', { reviewTask: review.id, dispatchId: resumed.dispatchId, attempt: reviewResumeAttempts })
              continue
            } catch (error) {
              if (confirmedStartFailure(error)) {
                exhaustedStartFailed = true
              } else {
                const detail = error instanceof Error ? error.message : String(error)
                return result('blocked', detail, { reason: 'review_resume_failed', reviewTask: review.id })
              }
            }
          }
          const effectiveKind: WorkerFailureKind = exhaustedStartFailed ? 'startFailed' : failure.kind
          const fallbackReviewAgent = o['review-fallback-agent']
          triedReviewAgentsThisRound.add(review.agent)
          const canSwitchReview = (failure.safeToSwitch || (exhaustedStartFailed && retryConfirmed(waited.shown))) &&
            SWITCHABLE_FAILURES.has(effectiveKind) && Boolean(fallbackReviewAgent) &&
            !reviewSwitchUsedThisRound && fallbackReviewAgent !== review.agent &&
            !triedReviewAgentsThisRound.has(fallbackReviewAgent)
          if (canSwitchReview && fallbackReviewAgent) {
            if (!stopWorker) {
              return result('blocked', 'Review stop handler unavailable for fallback switch', {
                reason: effectiveKind, reviewTask: review.id
              })
            }
            try {
              stopWorker(review.id, 'autopilot review fallback: ' + effectiveKind)
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error)
              return result('blocked', 'Failed to stop review before fallback: ' + detail, {
                reason: 'review_stop_failed', reviewTask: review.id
              })
            }
            reviewSwitchUsedThisRound = true
            triedReviewAgentsThisRound.add(fallbackReviewAgent)
            reviewOverride = {
              agent: fallbackReviewAgent,
              model: o['review-fallback-model'],
              effort: o['review-fallback-effort']
            }
            pendingReviewSwitch = {
              from: review.agent, to: fallbackReviewAgent, reason: effectiveKind, detail: failure.detail
            }
            continue
          }
          const reason = effectiveKind === 'other' || effectiveKind === 'none' ? 'review_failed' : effectiveKind
          return result('blocked', failure.detail || waited.outcome.reason, { reason, reviewTask: review.id })
        }
        shown = waited.shown
      }

      let finished
      try {
        const finishOpts = cleanOptions(o, { 'auto-rework': undefined })
        finished = finish(id, finishOpts, call, { dev, review, shown }, hostCall)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        record('finish_failed', { reviewTask: review.id, detail })
        return result('blocked', detail, { reason: 'finish_failed', reviewTask: review.id })
      }
      record('review_finished', { reviewTask: review.id, verdict: finished.verdict, action: finished.action })
      if (finished.verdict === 'pass') {
        return result('accepted', finished.summary, {
          reviewTask: review.id, verdict: 'pass', checks: finished.checks, verification:finished.verification
        })
      }
      if (finished.verdict === 'blocked') {
        return result('blocked', finished.summary, {
          reason: 'review_blocked', verdict: 'blocked', reviewTask: review.id, violations: finished.violations
        })
      }
      if (rounds + 1 >= maxRounds) {
        record('budget_exhausted', { reason: 'max_rounds_reached', reviewTask: review.id })
        return result('budget_exhausted', 'Max rounds (' + maxRounds + ') exhausted after review failure: ' + finished.summary, {
          reason: 'max_rounds_reached', reviewTask: review.id, verdict: 'fail', violations: finished.violations
        })
      }
      const advice = packet(dev, {
        source: 'review', reviewTask: review.id, summary: finished.summary,
        violations: finished.violations, checks: finished.checks, baselineSha:review.baseline?.sha256
      })
      retireHelpers(call, review.id)
      const latestDev = transaction(s => activeDev(s, id))
      const rw = runRework(latestDev, advice, devOverride, false)
      if (!rw.ok) return rw.response
      rounds++
      reviewSwitchUsedThisRound = false
      triedReviewAgentsThisRound.clear()
      pendingReviewSwitch = undefined
      reviewOverride = initialReviewOverride()
      reviewResumeAttempts = 0
      lastReviewDispatchId = undefined
      record('rework_dispatched', {
        trigger: 'review', dispatchId: rw.task.dispatchId, agent: rw.task.agent,
        reworkMode: rw.task.reworkMode, freshReason: rw.task.freshReason
      })
      continue
    }

    if (resolvedCollab.mode !== 'team') {
      throw new Error('Mode ' + resolvedCollab.mode + ' does not permit review')
    }
    if (dev.dispatchId !== lastDevDispatchId) {
      lastDevDispatchId = dev.dispatchId
      devResumeAttempts = 0
    }
    const waited = waitForWorker(dev, stageTimeoutSec, overallDeadline, call, pollMs, timing)
    if (waited.kind === 'timeout') {
      const reason = waited.overall ? 'total_timeout' : 'stage_timeout'
      record('timeout', { stage: 'dev', dispatchId: dev.dispatchId, reason })
      return result('timeout', 'Wait timeout at dev ' + dev.dispatchId, { stage: 'dev', dispatchId: dev.dispatchId, reason })
    }
    if (waited.kind === 'error') {
      const detail = waited.error instanceof Error ? waited.error.message : String(waited.error)
      const reason = waited.error instanceof WorkerCancellation ? 'dev_cancelled' : 'worker_unverifiable'
      record('blocked', { stage: 'dev', dispatchId: dev.dispatchId, reason, detail })
      return result('blocked', detail, { stage: 'dev', dispatchId: dev.dispatchId, reason })
    }
    if (waited.outcome.status !== 'succeeded') {
      const preCheck = classifyWorkerFailure(waited.shown)
      const pages = preCheck.kind === 'other' && !preCheck.retryBlocked
        ? tryReadPages(call, dev) : undefined
      const failure = pages ? classifyWorkerFailure(waited.shown, pages) : preCheck
      record('dev_failed', { dispatchId: dev.dispatchId, kind: failure.kind, detail: failure.detail })
      if (failure.kind === 'cancelled' || failure.retryBlocked) {
        if (failure.kind === 'cancelled') retainRecoveryVeto(dev,{...recoveryHints(waited.shown),cancelled:true})
        return result('blocked', 'Dev worker cancelled: ' + (failure.detail || waited.outcome.reason), {
          reason: 'dev_cancelled', dispatchId: dev.dispatchId
        })
      }
      let exhaustedStartFailed = false
      if ((failure.kind === 'startFailed' || (waited.outcome.status === 'exit-only' && failure.kind === 'other')) &&
          devResumeAttempts < MAX_RESUME_ATTEMPTS && retryConfirmed(waited.shown)) {
        try {
          const resumed = resume(id, call, hostCall)
          devResumeAttempts++
          lastDevDispatchId = resumed.dispatchId
          record('dev_resumed', { dispatchId: resumed.dispatchId, attempt: devResumeAttempts })
          continue
        } catch (error) {
          if (confirmedStartFailure(error)) {
            exhaustedStartFailed = true
          } else {
            const detail = error instanceof Error ? error.message : String(error)
            return result('blocked', detail, { reason: 'dev_resume_failed', dispatchId: dev.dispatchId })
          }
        }
      }
      const effectiveKind: WorkerFailureKind = exhaustedStartFailed ? 'startFailed' : failure.kind
      const fallback = nextDevFallback(dev.agent)
      const canSwitchDev = (failure.safeToSwitch || (exhaustedStartFailed && retryConfirmed(waited.shown))) &&
        SWITCHABLE_FAILURES.has(effectiveKind) && Boolean(fallback?.agent)
      if (canSwitchDev && fallback?.agent) {
        const from = dev.agent
        triedDevAgents.add(fallback.agent)
        const advice = packet(dev, {
          source: 'manual',
          summary: 'Autopilot fallback switch from ' + from + ' to ' + fallback.agent +
            ' after ' + effectiveKind + (failure.detail ? ': ' + failure.detail : '')
        })
        const rw = runRework(dev, advice, fallback, true, {
          from, to: fallback.agent, reason: effectiveKind, detail: failure.detail
        })
        if (!rw.ok) return rw.response
        record('dev_fallback_dispatched', { dispatchId: rw.task.dispatchId, agent: rw.task.agent })
        continue
      }
      const reason = effectiveKind === 'other' || effectiveKind === 'none' ? 'dev_failed' : effectiveKind
      return result('blocked', failure.detail || waited.outcome.reason, { reason, dispatchId: dev.dispatchId })
    }

    const attemptedReviewAgent = reviewOverride.agent ?? resolvedCollab.profile.roles.review
    const reviewOpts = cleanOptions(o, {
      'dev-task': id,
      'review-agent': reviewOverride.agent,
      model: reviewOverride.model,
      effort: reviewOverride.effort
    })
    const reviewInput = {
      ...input,
      positionals: ['dispatch','review'],
      options: reviewOpts,
      required: (key: string) => key === 'dev-task' ? id : input.required(key)
    }
    try {
      const r = dispatch(reviewInput, config, collaborationFor, call, hostCall, dev)
      reviewAgent = r.agent
      triedReviewAgentsThisRound.add(r.agent)
      if (pendingReviewSwitch) {
        switches.push({
          role: 'review', from: pendingReviewSwitch.from, to: r.agent,
          reason: pendingReviewSwitch.reason, round: rounds, at: iso()
        })
        record('review_fallback_switch', {
          from: pendingReviewSwitch.from, to: r.agent,
          reason: pendingReviewSwitch.reason, detail: pendingReviewSwitch.detail
        })
        pendingReviewSwitch = undefined
      }
      record('review_dispatched', { reviewTask: r.id, dispatchId: r.dispatchId, agent: r.agent })
      continue
    } catch (error) {
      if (error instanceof GateFailure) {
        const { reason: gateReason, changedPaths, violations, verifySummary } = error
        record('pre_review_gate_blocked', { gateReason, detail: error.message })
        if (gateReason === 'writable_violation') {
          return result('blocked', error.message, {
            reason: 'writable_violation', gateReason, violations, changedPaths
          })
        }
        if (rounds + 1 >= maxRounds) {
          record('budget_exhausted', { reason: 'max_rounds_reached', gateReason })
          return result('budget_exhausted', 'Max rounds (' + maxRounds + ') exhausted at pre-review gate: ' + error.message, {
            reason: 'max_rounds_reached', gateReason, violations, changedPaths
          })
        }
        const current = afterVerification(dev)
        const advice = packet(current, {
          source: 'pre_review_gate', gateReason, summary: error.message,
          violations, verifyFailure: verifySummary, baselineSha:error.baselineSha,
          verifyExit:verifySummary !== undefined ? current.verifyResult?.exitCode : undefined,
          checks: verifySummary !== undefined ? ['verifyCmd'] : []
        })
        const rw = runRework(current, advice, devOverride, false)
        if (!rw.ok) return rw.response
        rounds++
        reviewSwitchUsedThisRound = false
        triedReviewAgentsThisRound.clear()
        pendingReviewSwitch = undefined
        reviewOverride = initialReviewOverride()
        reviewResumeAttempts = 0
        lastReviewDispatchId = undefined
        record('rework_dispatched', {
          trigger: 'pre_review_gate', gateReason, dispatchId: rw.task.dispatchId, agent: rw.task.agent,
          reworkMode: rw.task.reworkMode, freshReason: rw.task.freshReason
        })
        continue
      }
      const startErr = confirmedStartFailure(error)
      if (startErr) {
        const fallbackReviewAgent = o['review-fallback-agent']
        triedReviewAgentsThisRound.add(attemptedReviewAgent)
        if (fallbackReviewAgent && !reviewSwitchUsedThisRound && fallbackReviewAgent !== attemptedReviewAgent &&
            !triedReviewAgentsThisRound.has(fallbackReviewAgent)) {
          reviewSwitchUsedThisRound = true
          triedReviewAgentsThisRound.add(fallbackReviewAgent)
          reviewOverride = {
            agent: fallbackReviewAgent,
            model: o['review-fallback-model'],
            effort: o['review-fallback-effort']
          }
          pendingReviewSwitch = {
            from: attemptedReviewAgent, to: fallbackReviewAgent,
            reason: 'startFailed', detail: startErr.message
          }
          continue
        }
        record('blocked', { reason: 'review_start_failed', detail: startErr.message })
        return result('blocked', startErr.message, { reason: 'review_start_failed' })
      }
      const detail = error instanceof Error ? error.message : String(error)
      record('blocked', { reason: 'review_dispatch_failed', detail })
      return result('blocked', detail, { reason: 'review_dispatch_failed' })
    }
  }
  record('blocked', { reason: 'loop_limit' })
  return result('blocked', 'Autopilot iteration safety limit reached', { reason: 'loop_limit' })
}
