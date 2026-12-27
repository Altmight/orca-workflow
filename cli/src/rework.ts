import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { getSystemErrorMap } from 'node:util'
import { preflight } from './dispatch.ts'
import { launchModel, ModelLookupError } from './models.ts'
import { checked, exactToken, exitConfirmed, getOuterEnvelope, getRawResult, hostResult, isAmbiguousLifecycle, isUncertainSendText, orca, orcaCli, requireRelease,
  reviewSettled, scanOrcaValues, selectorPath, showWorker, startWorker, UNRESUMABLE_MESSAGE,
  UncertainStart, type Adapter } from './orca-adapter.ts'
import { activeDev, applyGateResult, assertUnchanged, checkFrozen, clearReservation, failReservation, finalizeGate, reserve, task, transaction, type State, type Task } from './state.ts'
import { changedPathsSinceDev, directory } from './workspace.ts'
import { excerpt } from './verification.ts'

type Options = Record<string,string>
type Advice = {
  source:'review' | 'pre_review_gate' | 'manual'
  summary:string
  checks?:string[]
  violations?:string[]
  reviewTask?:string
  gateReason?:string
  verifyFailure?:string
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

export function unlockCommand(dev: Task) {
  return 'orca-wf authorize-rework ' + dev.id + ' --gate ' + dev.pendingGateId + " --reason '<reason>'"
}

const gateOutcomes = new Set([
  'resolved','ok','succeeded','success','completed','done','closed','approved','accepted','applied'
])
const gateCodes = new Set(['ok','resolved','success','succeeded','0','200'])
const rpcUuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

function confirmResolution(report: ReturnType<Adapter>, id: string) {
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

// A remote worker can report codes absent from the coordinator's OS and libuv tables.
const ERROR_CODES = new Set([
  // POSIX and Linux (including architecture-specific aliases)
  'e2big','eacces','eaddrinuse','eaddrnotavail','eadv','eafnosupport','eagain','ealready','ebade','ebadf',
  'ebadfd','ebadmsg','ebadr','ebadrqc','ebadslt','ebfont','ebusy','ecanceled','echild','echrng','ecomm',
  'econnaborted','econnrefused','econnreset','edeadlk','edeadlock','edestaddrreq','edom','edotdot','edquot',
  'eexist','efault','efbig','efsbadcrc','efscorrupted','eftype','ehostdown','ehostunreach','ehwpoison','eidrm',
  'eilseq','einit','einprogress','eintr','einval','eio','eisconn','eisdir','eisnam','ekeyexpired',
  'ekeyrejected','ekeyrevoked','el2hlt','el2nsync','el3hlt','el3rst','elibacc','elibbad','elibexec','elibmax',
  'elibscn','elnrng','eloop','emediumtype','emfile','emlink','emsgsize','emultihop','enametoolong','enavail',
  'enetdown','enetreset','enetunreach','enfile','enoano','enobufs','enocsi','enodata','enodev','enoent',
  'enoexec','enokey','enolck','enolink','enomedium','enomem','enomsg','enonet','enopkg','enoprotoopt','enospc',
  'enosr','enostr','enosys','enotblk','enotconn','enotdir','enotempty','enotnam','enotrecoverable','enotsock',
  'enotsup','enotty','enotuniq','enxio','eopnotsupp','eoverflow','eownerdead','eperm','epfnosupport','epipe',
  'eproto','eprotonosupport','eprototype','erange','erefused','eremchg','eremdev','eremote','eremoteio',
  'erestart','erfkill','erofs','erremote','eshutdown','esocktnosupport','espipe','esrch','esrmnt','estale',
  'estrpipe','etime','etimedout','etoomanyrefs','etxtbsy','euclean','eunatch','eusers','ewouldblock','exdev',
  'exfull',
  // Darwin and BSD
  'easync','eauth','ebadarch','ebadexec','ebadmacho','ebadrpc','ecapmode','ecvcerorr','ecvperorr','edataless',
  'edeverr','edirioctl','edoofus','edupfd','efailedinsmr','eintegrity','eipsec','ejustreturn','ekeeplooking',
  'emountexit','emovefd','eneedauth','enoattr','enoioctl','enopolicy','enotcapable','epassthrough','eproclim',
  'eprocunavail','eprogmismatch','eprogunavail','epwroff','eqcongested','eqfull','eqsuspended','erecycle',
  'eredriveopen','erelookup','erpcmismatch','eshlibvers',
  // Node, libuv and DNS resolvers
  'eaddrgetnetworkparams','eai_addrfamily','eai_again','eai_alldone','eai_badflags','eai_badhints',
  'eai_canceled','eai_fail','eai_family','eai_idn_encode','eai_inprogress','eai_intr','eai_memory',
  'eai_nodata','eai_noname','eai_notcanceled','eai_overflow','eai_protocol','eai_service','eai_socktype',
  'eai_system','ebadfamily','ebadflags','ebadhints','ebadname','ebadquery','ebadresp','ebadstr','ecancelled',
  'echarset','edestruction','efile','eformerr','eloadiphlpapi','enoname','enoserver','enotfound','enotimp',
  'enotinitialized','eof','eservfail','eservice','esockettimedout','etimeout',
  ...Object.keys(constants.errno).map(name => name.toLowerCase()),
  ...Array.from(getSystemErrorMap().values(),([name]) => name.toLowerCase())
])

function plainObject(value: unknown): value is Record<string,unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hazardousToken(token: string) {
  const lower = token.toLowerCase()
  return HAZARDS.has(lower) || ERROR_CODES.has(lower) || /^err_[a-z0-9_]+$/i.test(token) || /^E[A-Z]{2,}$/.test(token)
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

function validArgv(args: unknown) {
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
    if (eq >= 0) {
      if (!INLINE_FLAGS.has(flag.slice(0,eq)) || !validArgument(flag.slice(eq+1))) return false
    } else if (!VALUE_FLAGS.has(flag) || !validArgument(args[i++])) return false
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

function unresumable(error: unknown) {
  const failure = error instanceof Error ? error as Error & Record<string,unknown> : undefined
  const envelope = getOuterEnvelope(failure)
  let rejected = false

  function rejectionText(value: string) {
    const match = UNRESUMABLE_MESSAGE.exec(value.trim())
    if (!match || (match[1] && !cleanIdentifier(match[1]))) return false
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
      return Array.isArray(owner) ? typeof value === 'string' : validArgv(value)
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

function noReview(state: State, dev: Task) {
  const running = Object.values(state.tasks).find(child =>
    child.role === 'review' && child.status === 'active' &&
    (child.parent === dev.id || dev.children.includes(child.id) || child.id === dev.latestReview))
  if (running) throw new Error('Active review ' + running.id + '. Wait for its result or run orca-wf stop ' + running.id + ' before rework.')
}

export function manualRework(id: string, o: Options, call: Adapter, hostCall: Adapter = orcaCli) {
  const dev = transaction(state => activeDev(state,id))
  const feedback = o['feedback-file'] ? readFileSync(o['feedback-file'],'utf8').replace(/^\uFEFF/,'') : o.feedback
  if (!feedback?.trim()) throw new Error('Missing --feedback or --feedback-file')
  const advice = packet(dev,{source:'manual',summary:feedback})
  return rework(dev,advice,o,call,hostCall,feedback)
}

export function escalatedEffort(current?: string, nextAttempt = 1, rev = 1) {
  if (!current?.trim()) return nextAttempt >= 2 || rev >= 2 ? 'high' : 'medium'
  if (current === 'low') return 'medium'
  if (current === 'medium') return 'high'
  return current // Preserve high and agent-specific tiers.
}

export function rework(dev: Task, advice: ReworkPacket, o: Options, call: Adapter, hostCall: Adapter = orcaCli, fullFeedback?: string) {
  const id = dev.id
  const reserved = transaction(state => {
    const current = activeDev(state,id,dev)
    noReview(state,current)
    if (current.pendingGateId || current.reworkUsed >= current.maxRework) return
    return reserve(current,'rework')
  })
  if (!reserved) return humanGate(dev,call,advice.summary)
  const freshAgent = dev.agent
  let model: string | undefined = o.model ?? dev.model
  const effort = o.effort ?? (o.escalate === 'true' || dev.escalate
    ? escalatedEffort(dev.effort, advice.attempt, advice.rev) : dev.effort)
  let freshReason = o.fresh ? 'flag' : dev.nextReworkFresh ? 'new_revision' :
    model !== dev.model || effort !== dev.effort ? 'model_or_effort_changed' :
    !dev.dispatchId ? 'session_unresumable' : undefined
  const subject = 'Rework ' + id + ' (rev ' + advice.rev + ' #' + advice.attempt + ')'
  const body = ['Inspect existing incremental changes. Fix all listed issues strictly within writable paths and rerun checks.',
    JSON.stringify(advice),fullFeedback && fullFeedback.length > 800 ? fullFeedback : '',
    o.criteria && 'Criteria: ' + o.criteria].filter(Boolean).join('\n')
  let uncertain = false
  let launchAttempted = false
  let started: ReturnType<typeof startWorker> | undefined
  try {
    if (!freshReason) {
      uncertain = true
      let response: ReturnType<Adapter> | undefined
      try {
        response = call(['send','--to','dispatch:' + dev.dispatchId,'--type','handoff','--subject',subject,'--body',body],dev.cwd)
      } catch (error) {
        if (!unresumable(error)) throw error
        freshReason = 'session_unresumable'
      }
      // Injected adapters may return an explicit rejection. Validation of a
      // resolved send must never turn an uncertain outcome into a fresh start.
      if (response?.ok === false && unresumable(response)) freshReason = 'session_unresumable'
      if (!freshReason) checked(response,'send')
      else uncertain = false
    }
    if (freshReason) {
      model = launchModel(freshAgent,model,effort,hostCall,dev.cwd)
      preflight(freshAgent,call,model,hostCall)
      if (dev.dispatchId) {
        const show = showWorker(call,dev)
        if (!reviewSettled(show)) throw new Error('Prior worker is still active or unverifiable: ' + dev.dispatchId)
        if (!exitConfirmed(show,show)) {
          const released = requireRelease(call(['worker-release','--dispatch',dev.dispatchId],dev.cwd))
          const after = showWorker(call,dev)
          if (!exitConfirmed(released,after) || !reviewSettled(after)) {
            throw new Error('Prior worker release not confirmed: ' + dev.dispatchId)
          }
        }
      }
      const spec = ['[triad-wf role=dev delegation=' + dev.delegation + ']','Task: ' + id,dev.goal,
        'Writable paths only: ' + JSON.stringify(dev.writable),dev.verifyCmd && 'Verify: ' + dev.verifyCmd,subject,body].filter(Boolean).join('\n')
      const args = ['worker-start','--agent',freshAgent,'--worktree',dev.worktree,'--spec',spec,'--task-title',subject]
      if (model) args.push('--model',model)
      if (effort) args.push('--effort',effort)
      if (dev.item) args.push('--item',dev.item)
      transaction(state => {
        assertUnchanged(task(state,id),reserved)
        checkFrozen(state,dev.cwd,dev.workspace)
        noReview(state,dev)
      })
      launchAttempted = true
      started = startWorker(call,args,dev.cwd)
      uncertain = true
      const path = started.path ?? selectorPath(started.worktreeId ?? '')
      if ((path && directory(path) !== dev.cwd) || started.dispatchId === dev.dispatchId ||
          (started.worktreeId && dev.worktree.startsWith('id:') && 'id:' + started.worktreeId !== dev.worktree)) {
        throw new Error('Fresh dispatch did not confirm the original worktree and new session')
      }
    }
    const reworkMode = freshReason ? 'fresh' : 'reuse'
    const current = transaction(state => {
      const t = task(state,id)
      assertUnchanged(t,reserved)
      checkFrozen(state,t.workspace,t.cwd)
      noReview(state,t)
      const at = new Date().toISOString()
      if (started) {
        if (t.dispatchId) (t.previousDispatchIds ??= []).push(t.dispatchId)
        t.dispatchId = started.dispatchId
        t.orcaTaskId = started.taskId
        Object.assign(t,{agent:freshAgent,model,effort})
      }
      clearReservation(t)
      delete t.pendingGateId
      t.nextReworkFresh = false
      t.reworkUsed++
      t.lastReworkPacket = advice
      t.reworkHistory = [...(t.reworkHistory ?? []),{at,rev:advice.rev,attempt:t.reworkUsed,mode:reworkMode,
        dispatchId:t.dispatchId,source:advice.source,summary:advice.summary.slice(0,200)}].slice(-10)
      for (const r of Object.values(state.tasks)) {
        if (r.role === 'review' && r.parent === id && r.status === 'completed') {
          r.status = 'stale'
          delete r.verdict
        }
      }
      state.audit.push({at,task:id,action:advice.source === 'review' ? 'finish-rework' : 'rework',
        reason:subject + ' ' + (freshReason ?? reworkMode)})
      return t
    })
    return {...current,reworkMode,freshReason,reworkRemaining:current.maxRework - current.reworkUsed}
  } catch (error) {
    const frozen = uncertain || error instanceof UncertainStart ||
      (!(error instanceof ModelLookupError) && /outcome_unknown|time[ _-]?out|timed out|invalid orca response/i.test(String(error)))
    const launch = started ?? (launchAttempted && error instanceof UncertainStart ? error : undefined)
    failReservation(reserved,error,frozen,launch)
  }
}
