import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { collaborators } from '../../plugin/src/collaboration.ts'
import { preflight, type CollaborationFor } from './dispatch.ts'
import { dispatchModel, launchModel } from './models.ts'
import { checkPrompt, checkVerifyCommand } from './privacy.ts'
import { checkSettledChildren } from './recovery.ts'
import { assertNotCancelled, checkWorkerWorktree, ConfirmedStartFailure, followUpDelivery, exactToken, exitConfirmed, getOuterEnvelope, getRawResult, hostResult, isAmbiguousLifecycle, isSystemErrorCode, isUncertainSendText, orca, orcaCli, requireRelease,
  followUpItem, currentWorkerWorktree, recoverReopenedStart, replacementProof, reviewSettled, scanOrcaValues, selectorPath, sendRecoveryPaths, showWorker, startWorker, UNRESUMABLE_MESSAGE, verifyWorkerReceipt,
  UncertainStart, warmAntigravityCatalog, workerWorktree, type Adapter } from './orca-adapter.ts'
import { activeDev, applyGateResult, assertNoActiveReview, assertUnchanged, checkFrozen, clearReservation, failReservation, finalizeGate, invalidateReviews, priorReviewers, reserve, rotateWorker, startGuards, task, transaction, WorkerConflict, type State, type Task } from './state.ts'
import { baseline, changedPathsSinceDev, directory, gitRoot, overlaps } from './workspace.ts'
import { excerpt, reproGuidance, riskGuidance, verificationEvidence } from './verification.ts'

type Options = Record<string,string>
type Advice = {
  source:'review' | 'pre_review_gate' | 'manual'
  summary:string
  checks?:string[]
  violations?:string[]
  reviewTask?:string
  gateReason?:string
  verifyFailure?:string
  baselineSha?:string
  verifyExit?:number | null
}
export type ReworkPacket = Advice & {rev:number; attempt:number; writable:string[]; changedPaths:string[]}

export function packet(dev: Task, advice: Advice): ReworkPacket {
  return {
    ...advice,rev:dev.rev ?? 1,attempt:dev.reworkUsed + 1,summary:advice.summary.slice(0,800),
    checks:(advice.checks ?? []).slice(0,20).map(c => c.slice(0,200)),
    violations:(advice.violations ?? []).slice(0,20).map(v => v.slice(0,300)),
    verifyFailure:advice.verifyFailure && excerpt(advice.verifyFailure),
    writable:dev.writable,changedPaths:changedPathsSinceDev(dev).slice(0,50)
  }
}

// Compare only against the last *dispatched* round. Re-reading a failure
// before acting, a manual intervention or a new revision must remain usable.
export function repeatedFailure(dev: Task, next: ReworkPacket, autoAuthorize = false) {
  const last = dev.lastReworkPacket
  if (!last || next.source === 'manual' || last.source !== next.source || last.rev !== dev.rev ||
      dev.nextReworkFresh || !next.baselineSha || last.baselineSha !== next.baselineSha ||
      (!autoAuthorize && dev.reworkUsed >= dev.maxRework)) return false
  const normalize = (s:string) => s.trim().replace(/\s+/g,' ')
  const signature = (p:ReworkPacket) => JSON.stringify([p.gateReason,p.verifyExit,
    p.violations?.length ? p.violations.map(normalize).sort() : normalize(p.verifyFailure ?? p.summary)])
  return signature(last) === signature(next) && baseline(dev.cwd).sha256 === next.baselineSha
}

export const repeatedMessage = 'Identical failure on unchanged work. Inspect the evidence and provide new feedback with orca-wf rework before another independent review.'

export function unlockCommand(dev: Task) {
  return 'orca-wf authorize-rework ' + dev.id + ' --gate ' + dev.pendingGateId + " --reason '<reason>'"
}

const gateOutcomes = new Set([
  'resolved','ok','succeeded','success','completed','done','closed','approved','accepted','applied'
])
const gateCodes = new Set(['ok','resolved','success','succeeded','0','200'])
const rpcUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export function confirmResolution(report: ReturnType<Adapter>, id: string) {
  if (!plainObject(report)) throw new Error('Invalid gate-resolve response')
  // checked() also serves worker reads where failure codes can describe the worker.
  // Enforce gate-specific semantics here. scanOrcaValues follows the merged
  // report's outer envelope. Include its original result to verify both IDs
  // and any fields that were shadowed during unwrapping.
  const outer = getOuterEnvelope(report)
  const result = outer ? getRawResult(report) : report.result
  const root = outer ? [report,{result}] : report
  let confirmed = false
  const complete = scanOrcaValues(root,() => {},(owner,key,value) => {
    if (Array.isArray(owner)) return true
    const row = owner as Record<string,unknown>
    function reject(): never {
      const detail = [row.reason,row.message,value].find(v =>
        typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.trim()))
      throw new Error('Orca gate-resolve rejected: ' + key + (detail != null ? ' (' + detail + ')' : ''))
    }
    switch (key) {
      case 'gate': case 'data':
        if (!plainObject(value) || !Object.keys(value).length) reject()
        break
      case 'id': case 'gateId': case 'gate_id':
        // The original inner result is checked separately, including its own id.
        if ((owner === report || owner === outer) && key === 'id' && plainObject(result) &&
            exactToken(value) && rpcUuid.test(value)) break
        if (value !== id) reject()
        break
      case 'ok': case 'resolved': case 'success': case 'accepted': case 'applied': case 'updated': case 'succeeded':
        if (value !== true) reject()
        confirmed = true
        break
      case 'changed': case 'reachable': case 'synced': case 'committed': case 'allowed': case 'authorized':
      case 'permitted': case 'found': case 'matched': case 'valid': case 'done': case 'completed':
        // Reachability and other prerequisites alone do not confirm resolution.
        if (value !== true) reject()
        break
      case 'result': case 'state': case 'status': case 'outcome': case 'verdict': case 'decision': case 'action':
        if (key === 'result' && plainObject(value) && Object.keys(value).length) break
        if (!exactToken(value) || !gateOutcomes.has(value.toLowerCase())) reject()
        confirmed = true
        break
      case 'denied': case 'rejected': case 'failed': case 'skipped': case 'pending':
      case 'unchanged': case 'aborted': case 'cancelled': case 'canceled':
      case 'refused': case 'unreachable': case 'blocked': case 'open': case 'timeout': case 'timedOut':
      case 'invalid': case 'forbidden': case 'unauthorized': case 'notFound': case 'missing':
      case 'conflict': case 'dryRun': case 'dry_run': case 'errored':
        if (value !== false) reject()
        break
      case 'error': case 'errors': case 'failure': case 'failureReason': case 'failureKind':
      case 'rejection': case 'denial': case 'refusal':
        if (value != null && value !== false && value !== '' && !(Array.isArray(value) && !value.length)) reject()
        break
      case 'code': case 'errorCode': case 'error_code': case 'reasonCode': case 'statusCode':
        if (typeof value === 'number') {
          if (value !== 0 && !(Number.isInteger(value) && value >= 200 && value <= 299)) reject()
        } else if (!exactToken(value) || !gateCodes.has(value)) reject()
        break
    }
    return true
  })
  if (!complete || !confirmed) throw new Error('Orca did not confirm gate resolution: ' + id)
}

export function authorize(id: string, gateId: string, reason: string, call: Adapter = orca) {
  const clean = reason.trim()
  if (!clean) throw new Error('Missing --reason')
  const approval = {operation:'authorize-rework',gateId,reason:clean,at:new Date().toISOString()} as const
  const pending = transaction(state => {
    const dev = activeDev(state,id)
    if (!gateId.trim() || (dev.pendingGateId !== gateId && dev.gateId !== gateId)) {
      throw new Error('No matching pending gate for ' + id)
    }
    if (!exactToken(dev.gateId)) return {local:applyGateResult(state,dev,approval)}
    return {remoteGateId:dev.gateId, reserved:reserve(dev,'authorize-rework')}
  })
  let dev: Task
  let sync
  if (pending.local) dev = pending.local
  else {
    const {remoteGateId, reserved} = pending
    let orcaGateError: string | undefined
    try {
      confirmResolution(call(['gate-resolve','--id',remoteGateId,'--resolution',clean],reserved.cwd),remoteGateId)
    } catch (error) {
      orcaGateError = (error instanceof Error ? error.message : String(error)) || 'Orca gate-resolve failed'
    }
    sync = {orcaGateId:remoteGateId,orcaGateResolved:!orcaGateError,...(orcaGateError && {orcaGateError})}
    dev = finalizeGate(reserved,{...approval,sync})
  }
  return {id,rev:dev.rev,reworkUsed:0,maxRework:dev.maxRework,gateId,nextReworkFresh:true,...sync,
    text:id + ' authorized revision ' + dev.rev + '. Next rework starts fresh.' +
      (sync?.orcaGateError ? ' Orca gate not resolved: ' + sync.orcaGateError : '')}
}

function humanGate(dev: Task, call: Adapter, summary: string): never {
  // Persist a local gate first. Even an offline Orca gate service cannot
  // allow an extra attempt or cause repeated gate creation on retry.
  if (!dev.pendingGateId) {
    dev = transaction(state => {
      const current = activeDev(state,dev.id,dev)
      current.pendingGateId = current.gateId || 'gate_' + randomUUID().replaceAll('-','')
      state.audit.push({at:new Date().toISOString(),task:dev.id,action:'gate-required',reason:current.pendingGateId})
      // Prevent approval from overtaking gate-create before we know the native ID.
      return current.gateId ? current : reserve(current,'gate-create')
    })
    if (!dev.gateId) {
      let remote: unknown
      try {
        const result = hostResult(call(['gate-create','--task',dev.orcaTaskId,'--question',
          'Rework limit reached for ' + dev.id + '. Decide next revision: ' + summary],dev.cwd))
        remote = result.gateId ?? result.gate?.id ?? result.gate?.gateId ?? result.id
      } catch { /* The local gate remains authoritative. */ }
      dev = finalizeGate(dev,{operation:'gate-create',remoteGateId:exactToken(remote) ? remote : undefined})
    }
  }
  throw Object.assign(new Error('Rework limit reached. Human gate ' + (dev.gateId ?? dev.pendingGateId) + '. ' + unlockCommand(dev)),
    {gateId:dev.pendingGateId,orcaGateId:dev.gateId,suggestedCommand:unlockCommand(dev)})
}

const REJECTION_FIELDS = new Set(['error','message','code','reason','detail','details','result','data','payload'])
const META_FIELDS = new Set(['runtimeId','timestamp','at','version','host'])
const ID_FIELDS = new Set(['id','runtimeId','dispatchId','taskId','runId','sessionId','recipient','target','to'])
const PROVIDERS = new Set(['codex','dsh','antigravity','local'])
const COMMANDS = new Set(['orca','orca.exe','orca.cmd','orca-wf','orca-wf.cmd'])
const INLINE_FLAGS = new Set(['--to','--environment','--item','--from','--type'])
const VALUE_FLAGS = new Set([...INLINE_FLAGS,'--subject','--body','--body-file','--pairing-code'])
const HAZARDS = new Set([
  'deliver','delivered','delivery','sent','send','received','receive','accepted','accept','recorded','record',
  'queued','queue','dispatched','succeeded','succeed','success','successful','successfully','completed','complete',
  'ok','result','already','unknown','uncertain','ambiguous','ambig','unsettled','timeout','timed','timedout',
  'fail','failed','failure','error','errored','err','fault','not','found','cancel','cancelled','canceled',
  'abort','aborted','retry','retryable','transient','busy','lock','locked','conflict','running','active','live',
  'pending','outcome','state','status','stage','lifecycle','ipc','network','socket','channel','connect','connection',
  'unreachable','reset','eof','closed','unresumable','transport','unavailable','offline','disconnected','waiting',
  'working','starting','ready','retained','reclaimable','rejected','undelivered','eai'
])

function plainObject(value: unknown): value is Record<string,unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hazardousToken(token: string) {
  const lower = token.toLowerCase()
  return HAZARDS.has(lower) || isSystemErrorCode(token) || /^E[A-Z]{2,}$/.test(token)
}

function hazardous(value: string) {
  // Check intact ERR_* and EAI_* codes before splitting on underscores and camelCase.
  if (hazardousToken(value)) return true
  const raw = value.split(/[^a-zA-Z0-9]+/)
  const words = value.replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2')
    .split(/[^a-zA-Z0-9]+/)
  const text = words.join(' ')
  return raw.some(hazardousToken) || words.some(hazardousToken) || hazardousToken(words.join('')) ||
    /\b(?:e2 ?big|may ?have|hang up|broken pipe|in ?progress|invalid orca response)\b/i.test(text) ||
    isUncertainSendText(text) || isAmbiguousLifecycle('',text,true) || UNRESUMABLE_MESSAGE.test(text)
}

function cleanIdentifier(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128 || hazardous(value)) return false
  // A bare word is not an ID. Require an address, a delimited ID, digits or a hex digest.
  return /^(?:[a-zA-Z][a-zA-Z0-9]*(?:[_-][a-zA-Z0-9]+)*:)?[a-zA-Z0-9]+(?:[_-][a-zA-Z0-9]+)*$/.test(value) &&
    (/[:_0-9-]/.test(value) || /^[a-fA-F]{8,}$/.test(value))
}

function validArgument(value: unknown) {
  return typeof value === 'string' && (value === '-' || cleanIdentifier(value) ||
    (/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value) && !hazardous(value)))
}

function matchesDispatch(value: unknown, dev: Task) {
  return typeof value === 'string' && value.replace(/^dispatch:/i,'') === dev.dispatchId
}

function validArgv(args: unknown, dev: Task) {
  if (!Array.isArray(args) || !args.length || args.length > 10000) return false
  // Orca may echo just the options. Only a subcommand can use the literal "send".
  let i = 0
  if (args[i] === 'orca') i++
  if (args[i] === 'orchestration') i++
  if (args[i] === 'send') i++
  else if (i) return false
  while (i < args.length) {
    const flag = args[i++]
    if (typeof flag !== 'string' || flag.length > 128) return false
    if (flag === '--json' || flag === '--full') continue
    const eq = flag.indexOf('=')
    const key = eq >= 0 ? flag.slice(0,eq) : flag
    const value = eq >= 0 ? flag.slice(eq+1) : args[i++]
    if (!(eq >= 0 ? INLINE_FLAGS : VALUE_FLAGS).has(key) || !validArgument(value)) return false
    if (key === '--to' && !matchesDispatch(value,dev)) return false
  }
  return true
}

function validTimestamp(value: unknown) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0
  if (typeof value !== 'string' || value.length > 128) return false
  if (/^\d+$/.test(value)) return Number.isFinite(Number(value)) && Number(value) > 0
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return false
  // Instant rejects invalid calendar dates that Date.parse would normalize.
  try { Temporal.Instant.from(value); return true }
  catch { return false }
}

function unresumable(error: unknown, dev: Task) {
  const failure = error instanceof Error ? error as Error & Record<string,unknown> : undefined
  const envelope = getOuterEnvelope(failure)
  let rejected = false

  function rejectionText(value: string) {
    const match = UNRESUMABLE_MESSAGE.exec(value.trim())
    if (!match || (match[1] && !cleanIdentifier(match[1]))) return false
    if (match[1] && (/^dispatch:/i.test(match[1]) || /^(?:unknown[ _-]dispatch|dispatch[ _-])/i.test(match[0])) &&
        !matchesDispatch(match[1],dev)) return false
    rejected = true
    return true
  }

  // Only the adapter knows the process status. Validate the original envelope,
  // never its serialized copies or the adapter's synthesized error fields.
  if (failure && envelope) {
    if (typeof failure.exitCode !== 'number' || failure.exitCode <= 0 ||
        failure.cause || failure.signal || failure.errno || failure.outcome) return false
    const stderr = failure.stderr
    if (stderr != null && (typeof stderr !== 'string' || (stderr.trim() && !rejectionText(stderr)))) return false
  }

  function allowKey(owner: object, key: string, value: unknown): boolean {
    // Injected adapters may throw a plain Error without a subprocess envelope.
    if (owner === failure && key === 'name') return value === 'Error'
    if (key === 'ok') return value === false
    // A rejection may echo the target. Different IDs could be a follow-up receipt.
    if (key === 'dispatchId' && value !== dev.dispatchId) return false
    if (key === 'taskId' && value !== dev.orcaTaskId) return false
    if (['recipient','target','to'].includes(key) && !matchesDispatch(value,dev)) return false
    if (ID_FIELDS.has(key)) return cleanIdentifier(value)
    if (key === 'timestamp' || key === 'at') return validTimestamp(value)
    if (key === 'version') return typeof value === 'number' ? Number.isInteger(value) && value > 0 :
      typeof value === 'string' && value.length <= 128 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value) && !hazardous(value)
    if (key === 'host') return typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{0,62}$/.test(value) && !hazardous(value)
    if (key === 'provider') return typeof value === 'string' && PROVIDERS.has(value)
    if (key === 'command') return typeof value === 'string' && value.length <= 11 &&
      COMMANDS.has(value.replace(/\.(exe|cmd)$/i,suffix => suffix.toLowerCase()))
    if (key === 'argv') {
      // Validate the whole vector before scanOrcaValues flattens its elements.
      return Array.isArray(owner) ? typeof value === 'string' : validArgv(value,dev)
    }
    if (key === '_meta') return plainObject(value) && Object.getOwnPropertyNames(value).every(k => META_FIELDS.has(k))
    if (key === 'warnings') return Array.isArray(value) && value.length === 0
    if (!REJECTION_FIELDS.has(key)) return false
    if (value == null || value === '' || Array.isArray(value) || plainObject(value)) return true
    return typeof value === 'string' && rejectionText(value)
  }

  const payload = envelope ?? error
  if (payload !== failure && !plainObject(payload)) return false
  return scanOrcaValues(payload,() => {},allowKey) && rejected
}

export function manualRework(id: string, o: Options, call: Adapter, hostCall: Adapter = orcaCli, collaborationFor?: CollaborationFor) {
  const dev = transaction(state => activeDev(state,id))
  const feedback = o['feedback-file'] ? readFileSync(o['feedback-file'],'utf8').replace(/^\uFEFF/,'') : o.feedback
  if (!feedback?.trim()) throw new Error('Missing --feedback or --feedback-file')
  const advice = packet(dev,{source:'manual',summary:feedback})
  return rework(dev,advice,o,call,hostCall,feedback,collaborationFor)
}

export function escalatedEffort(current?: string, nextAttempt = 1, rev = 1) {
  if (!current?.trim()) return nextAttempt >= 2 || rev >= 2 ? 'high' : 'medium'
  if (current === 'low') return 'medium'
  if (current === 'medium') return 'high'
  return current // Preserve high and agent-specific tiers.
}

export function rework(dev: Task, advice: ReworkPacket, o: Options, call: Adapter, hostCall: Adapter = orcaCli,
  fullFeedback?: string, collaborationFor?: CollaborationFor) {
  const id = dev.id
  const freshAgent = (o.agent ?? dev.agent) as Task['agent']
  checkVerifyCommand(dev.verifyCmd)
  checkPrompt(dev.goal,o.criteria,fullFeedback,advice.summary,...advice.checks ?? [],...advice.violations ?? [])
  if (!collaborators.some(agentId => agentId === freshAgent)) {
    throw new Error('Invalid --agent: ' + freshAgent)
  }
  const reworkReviewers = (state: State, parent: Task, expected?: Task[]) => priorReviewers(state,parent,undefined,expected,true)
  const reviewers = transaction(state => {
    const current = activeDev(state,id,dev)
    assertNoActiveReview(state,current)
    if (current.pendingGateId || current.reworkUsed >= current.maxRework) return
    return reworkReviewers(state,current)
  })
  if (!reviewers) return humanGate(dev,call,advice.summary)
  const recheckReviewers = checkSettledChildren(call,reviewers)
  const reserved = transaction(state => {
    const current = activeDev(state,id,dev)
    reworkReviewers(state,current,reviewers)
    return reserve(current,'rework')
  })
  const agentChanged = freshAgent !== dev.agent
  const resolvedCollab = agentChanged && collaborationFor ? collaborationFor(dev.workspace,dev) : undefined
  const roleSel = agentChanged && resolvedCollab?.profile.roles.dev === freshAgent
    ? resolvedCollab.profile.roleModels?.dev : undefined
  let model: string | undefined = agentChanged ? (o.model ?? roleSel?.model) : (o.model ?? dev.model)
  let effort: string | undefined = agentChanged
    ? (o.effort ?? roleSel?.effort ?? (o.escalate === 'true' ? escalatedEffort(undefined, advice.attempt, advice.rev) : undefined))
    : (o.effort ?? (o.escalate === 'true' || dev.escalate
      ? escalatedEffort(dev.effort, advice.attempt, advice.rev) : dev.effort))
  let freshReason = o.fresh ? 'flag' : dev.nextReworkFresh ? 'new_revision' :
    agentChanged ? 'agent_changed' :
    model !== dev.model || effort !== dev.effort ? 'model_or_effort_changed' :
    !dev.dispatchId ? 'session_unresumable' : undefined
  const subject = 'Rework ' + id + ' (rev ' + advice.rev + ' #' + advice.attempt + ')'
  const body = ['Inspect existing incremental changes. Fix all listed issues strictly within writable paths and rerun checks.',
    JSON.stringify(advice),
    reproGuidance,dev.highRisk && riskGuidance,
    dev.verifyResult && 'Prior verification: ' + JSON.stringify(verificationEvidence(dev)),
    fullFeedback && fullFeedback.length > 800 ? fullFeedback : '',
    o.criteria && 'Criteria: ' + o.criteria].filter(Boolean).join('\n')
  const guards = startGuards(reserved,state => {
    reworkReviewers(state,dev,reviewers)
    const root = gitRoot(dev.cwd)
    if ((!root && state.locks[dev.cwd] !== id) ||
        Object.entries(state.locks).some(([path,owner]) => owner !== id && overlaps(path,root ?? dev.cwd))) {
      throw new Error('Lost write lock during rework')
    }
  },recheckReviewers)
  let mutation = false
  let launchAttempted = false
  let defaulted = false
  let response: ReturnType<Adapter> | undefined
  const reports: ReturnType<Adapter>[] = []
  let started: ReturnType<typeof startWorker> | undefined
  let verifiedId = dev.worktree.startsWith('id:') ? dev.worktree.slice(3) : undefined
  function verifyPriorTree(report: ReturnType<Adapter>) {
    const tree = workerWorktree(report)
    checkWorkerWorktree(tree,{cwd:dev.cwd,worktree:verifiedId ? 'id:' + verifiedId : dev.worktree})
  }
  let reopenedStartFailed: ConfirmedStartFailure | undefined
  try {
    if (!freshReason) {
      const show = showWorker(call,dev)
      reports.push(show)
      const itemArgs = followUpItem(show,dev)
      verifyWorkerReceipt(show,dev,'poll')
      guards.verify()
      mutation = true
      try {
        response = call(['send','--to','dispatch:' + dev.dispatchId,'--type','handoff','--subject',subject,'--body',body,...itemArgs],dev.cwd)
      } catch (error) {
        try { recoverReopenedStart(call,error,dev,guards.verify) }
        catch (recovered) {
          if (recovered instanceof ConfirmedStartFailure && recovered.released) {
            reopenedStartFailed = recovered
            freshReason = 'reopen_start_failed'
          } else throw recovered
        }
        if (!freshReason) {
          if (!unresumable(error,dev)) throw error
          freshReason = 'session_unresumable'
        }
      }
      // Injected adapters may return an explicit rejection. Validation of a
      // resolved send must never turn an uncertain outcome into a fresh start.
      if (!freshReason && response?.ok === false) {
        try { recoverReopenedStart(call,response,dev,guards.verify) }
        catch (recovered) {
          if (recovered instanceof ConfirmedStartFailure && recovered.released) {
            reopenedStartFailed = recovered
            freshReason = 'reopen_start_failed'
          } else throw recovered
        }
        if (!freshReason && unresumable(response,dev)) freshReason = 'session_unresumable'
      }
      if (!freshReason) {
        const tree = workerWorktree(response ?? {},true)
        const sent = followUpDelivery(response!,dev,itemArgs)
        checkWorkerWorktree(tree,dev,'Send ' + JSON.stringify(sent))
        if (sent) started = {...sent,path:undefined,worktreeId:undefined}
      } else mutation = false
    }
    if (freshReason) {
      if (reopenedStartFailed && freshAgent === 'antigravity') {
        warmAntigravityCatalog(hostCall,dev.cwd)
        guards.verify()
      }
      if (agentChanged) {
        const choice = dispatchModel(freshAgent,model,effort,hostCall,dev.cwd,Boolean(o.model))
        model = choice.model
        if (!effort && choice.safeEffort) {
          effort = choice.safeEffort
          defaulted = true
        }
      } else {
        model = launchModel(freshAgent,model,effort,hostCall,dev.cwd)
        if (model && !effort && (model !== dev.model || !dev.effortFallback)) {
          effort = dispatchModel(freshAgent,model,undefined,hostCall,dev.cwd,true).safeEffort
          defaulted = !!effort
        }
      }
      preflight(freshAgent,call,model,hostCall)
      let beforeStart = guards.verify
      if (dev.dispatchId) {
        const inspect = () => {
          const show = showWorker(call,dev)
          reports.push(show)
          assertNotCancelled(show)
          verifyPriorTree(show)
          verifiedId ??= currentWorkerWorktree(show).ids.values().next().value
          return show
        }
        const show = inspect()
        if (!reviewSettled(show)) throw new Error('Prior worker is still active or unverifiable: ' + dev.dispatchId)
        const reclaim = !exitConfirmed(show,show)
        const prior = replacementProof(show,dev,reclaim)
        let released: ReturnType<Adapter> | undefined
        const recheck = () => {
          const current = inspect()
          if (released && (!exitConfirmed(released,current) || !reviewSettled(current))) {
            throw new Error('Prior worker release not confirmed: ' + dev.dispatchId)
          }
          const fresh = replacementProof(current,dev,reclaim && !released)
          if (fresh.binding !== prior.binding || !released && fresh.status !== prior.status) {
            throw new Error('Prior worker changed during rework: ' + dev.dispatchId)
          }
          guards.verify()
        }
        if (reclaim) {
          recheck()
          mutation = true
          const reply = call(['worker-release','--dispatch',dev.dispatchId],dev.cwd)
          reports.push(reply)
          assertNotCancelled(reply)
          released = requireRelease(reply,{...dev,runId:prior.runId,terminalId:prior.terminalId})
          verifyPriorTree(released)
        }
        beforeStart = recheck
      }
      const spec = ['[triad-wf role=dev delegation=' + dev.delegation + ']','Task: ' + id,dev.goal,
        'Writable paths only: ' + JSON.stringify(dev.writable),dev.verifyCmd && 'Verify: ' + dev.verifyCmd,subject,body].filter(Boolean).join('\n')
      const args = ['worker-start','--agent',freshAgent,'--worktree',dev.worktree,'--spec',spec,'--task-title',subject]
      if (model) args.push('--model',model)
      if (effort) args.push('--effort',effort)
      if (dev.item) args.push('--item',dev.item)
      guards.verify()
      launchAttempted = true
      started = startWorker(call,args,dev.cwd,{...guards,beforeStart},
        verifiedId ? 'id:' + verifiedId : dev.worktree)
      mutation = true
      const path = started.path ?? selectorPath(started.worktreeId ?? '')
      if ((path && directory(path) !== dev.cwd) || started.dispatchId === dev.dispatchId ||
          (started.worktreeId && verifiedId && started.worktreeId !== verifiedId)) {
        throw new Error('Fresh dispatch did not confirm the original worktree and new session')
      }
    }
    const reworkMode = freshReason ? 'fresh' : 'reuse'
    const current = transaction(state => {
      const t = task(state,id)
      assertUnchanged(t,reserved)
      checkFrozen(state,t.workspace,t.cwd)
      reworkReviewers(state,t,reviewers)
      const at = new Date().toISOString()
      if (started) {
        rotateWorker(state,t,started.dispatchId,started.taskId)
        Object.assign(t,{agent:freshAgent,model,effort})
        if (agentChanged) {
          delete t.effortFallback
          t.effortSource = o.effort ? 'cli' : defaulted ? 'model-default' : roleSel?.effort ? resolvedCollab?.collaborationSource : undefined
        } else if (defaulted) t.effortSource = 'model-default'
      }
      clearReservation(t)
      delete t.pendingGateId
      t.nextReworkFresh = false
      t.reworkUsed++
      t.lastReworkPacket = advice
      t.reworkHistory = [...(t.reworkHistory ?? []),{at,rev:advice.rev,attempt:t.reworkUsed,mode:reworkMode,
        dispatchId:t.dispatchId,source:advice.source,summary:advice.summary.slice(0,200)}].slice(-10)
      invalidateReviews(state,t)
      if (reopenedStartFailed) {
        state.audit.push({at,task:id,action:'reopen-start-failed-fallback',
          reason:'Reopened dispatch ' + (reopenedStartFailed.dispatchId ?? 'unknown') + ' cleanly released; fell back to fresh launch'})
      }
      state.audit.push({at,task:id,action:advice.source === 'review' ? 'finish-rework' : 'rework',
        reason:subject + ' ' + (freshReason ?? reworkMode)})
      return t
    })
    return {...current,reworkMode,freshReason,reworkRemaining:current.maxRework - current.reworkUsed}
  } catch (error) {
    if (!started && error instanceof ConfirmedStartFailure) {
      failReservation(reserved,error,false,undefined,undefined,{action:'start-failed-clean',reason:error.message})
    }
    const frozen = mutation || error instanceof UncertainStart || error instanceof WorkerConflict
    const launch = started ?? (launchAttempted && error instanceof UncertainStart ? error : undefined)
    const recovery = launch ? {...launch,verifiedId} : freshReason ? undefined : {paths:sendRecoveryPaths(response,error)}
    failReservation(reserved,error,frozen,recovery,undefined,undefined,[response,...reports])
  }
}
