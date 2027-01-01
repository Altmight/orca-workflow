import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { constants } from 'node:os'
import { isAbsolute } from 'node:path'
import { getSystemErrorMap, isDeepStrictEqual } from 'node:util'
import { workspaceKey } from '../../plugin/src/runtime.ts'
import { transient } from '../../plugin/src/transient.ts'
import { gitRoot, overlaps } from './workspace.ts'

export type RetryTiming = { deadline?: number; singleAttempt?: boolean; now?: () => number; sleep?: (ms: number) => void; random?: () => number
  beforeReadRetry?: (error:unknown) => void }
export type Adapter = (args: string[], cwd: string, timing?: RetryTiming) => Record<string, any>

const OUTER_ENVELOPES = new WeakMap<object, Record<string,any>>()
const RAW_RESULTS = new WeakMap<object, Record<string,any>>()
const MAX_NODES = 10000

function parsedOutput(stdout: unknown) {
  if (typeof stdout !== 'string' || !stdout.trim()) return undefined
  try {
    const parsed = JSON.parse(stdout)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ?
      parsed as Record<string,any> : undefined
  } catch { return undefined }
}

function candidateIds(payload: Record<string,any>) {
  const seen = new Set<object>()
  const pending = [payload]
  const keys = ['result','dispatch','worker','task','payload','data','error','details','cause']
  let dispatchId: string | undefined
  let taskId: string | undefined
  while (pending.length && !(dispatchId && taskId)) {
    const record = pending.pop()!
    if (seen.has(record)) continue
    seen.add(record)
    if (seen.size > MAX_NODES) return {dispatchId,taskId,overflow:true}
    if (!dispatchId) {
      if (typeof record.dispatchId === 'string' && record.dispatchId) dispatchId = record.dispatchId
      else if (typeof record.dispatch === 'string' && record.dispatch) dispatchId = record.dispatch
      else if (typeof record.dispatch?.id === 'string' && record.dispatch.id) dispatchId = record.dispatch.id
    }
    if (!taskId) {
      if (typeof record.taskId === 'string' && record.taskId) taskId = record.taskId
      else if (typeof record.orcaTaskId === 'string' && record.orcaTaskId) taskId = record.orcaTaskId
      else if (typeof record.task === 'string' && record.task) taskId = record.task
      else if (typeof record.task?.id === 'string' && record.task.id) taskId = record.task.id
      else if (typeof record.task?.taskId === 'string' && record.task.taskId) taskId = record.task.taskId
    }
    for (let i = keys.length - 1; i >= 0; i--) {
      const child = record[keys[i]]
      if (child && typeof child === 'object' && !Array.isArray(child)) pending.push(child)
    }
  }
  return {dispatchId,taskId}
}

function errorMessage(payload: Record<string,any>, stderr?: string) {
  try { return JSON.stringify(stderr ? {...payload,stderr} : payload) }
  catch {
    // A cyclic or deeply nested error still carries its complete structured payload.
    return JSON.stringify({error:typeof payload.error === 'string' ? payload.error : 'Orca failed',stderr})
  }
}

function orcaError(payload: Record<string,any>, output?: Record<string,any>) {
  const data = output ?? payload
  const receipt = candidateIds(data)
  if (data !== payload && (!receipt.dispatchId || !receipt.taskId)) {
    const extra = candidateIds(payload)
    receipt.dispatchId ??= extra.dispatchId
    receipt.taskId ??= extra.taskId
    receipt.overflow ||= extra.overflow
  }
  const result = payload.result !== undefined ? payload.result : output?.result
  const pick = (key: string) => payload[key] ?? payload.error?.[key] ??
    (result && typeof result === 'object' ? result[key] : undefined) ?? output?.[key]
  const error = Object.assign(new Error(errorMessage(payload)),{
    code:pick('code'),
    outcome:receipt.overflow ? 'outcome_unknown' : pick('outcome'),
    errno:pick('errno'),
    signal:pick('signal'),
    payload,
    data
  }) as Error & Record<string,any>
  if (result !== undefined) error.result = result
  if (receipt.dispatchId) error.dispatchId = receipt.dispatchId
  if (receipt.taskId) error.taskId = receipt.taskId
  OUTER_ENVELOPES.set(error, getOuterEnvelope(payload) ?? payload)
  return error
}

function unwrapResult(json: Record<string,any>, operation: string) {
  const inner = json?.result
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return json
  const outer: Record<string,any> = {}
  for (const [key,value] of Object.entries(json)) {
    if (key !== 'result') outer[key] = value
  }
  const merged: Record<string,any> = {...inner}
  for (const [key,value] of Object.entries(outer)) {
    // A launch result can use id as a dispatch alias. Keep the request ID
    // only in the retained envelope, even if the caller copies the result.
    if (operation === 'worker-start' && key === 'id') continue
    if (!Object.hasOwn(merged,key)) merged[key] = value
  }
  // Keep every outer envelope field (including ones that conflict with inner
  // result keys) out-of-band so JSON keys can never collide with or mask it.
  OUTER_ENVELOPES.set(merged,outer)
  RAW_RESULTS.set(merged,inner)
  return merged
}

export function getOuterEnvelope(value: unknown) {
  if (!value || typeof value !== 'object') return undefined
  return OUTER_ENVELOPES.get(value as object)
}

export function getRawResult(report: Record<string,any>) {
  return RAW_RESULTS.get(report)
}

export function orcaTimeoutMs(args: string[]) {
  const limit = Number(process.env.ORCA_CLI_TIMEOUT_MS)
  if (Number.isSafeInteger(limit) && limit > 0) return limit
  return ['worker-show','worker-read','worktree','gate-resolve'].includes(args[0]) ? 10000 : 60000
}

export const orca: Adapter = (args, cwd, timing) => {
  const command = args[0] === 'worktree' ? args : ['orchestration', ...args]
  return runOrca(command,args,cwd,timing)
}

export function orcaCli(args: string[], cwd = process.cwd(), timing?: RetryTiming) {
  return runOrca(args,args,cwd,timing)
}

// Accept the raw CLI envelope as well as an already-unwrapped adapter response.
export function hostResult(report: Record<string,any>) {
  checked(report)
  const outer = getOuterEnvelope(report)
  if (outer) checked(outer)
  // RPC metadata such as id belongs to the transport, not to a direct result map.
  const data = checked(getRawResult(report) ?? (Object.hasOwn(report,'result') ? report.result : report))
  if (typeof data !== 'object' || [outer ?? report,report,data].some(row => row.success === false ||
      ['error','failed','rejected'].includes(row.status))) {
    throw new Error('Invalid Orca response')
  }
  return data
}

const writeStatuses = new Set(['ok','updated','synced','applied','succeeded'])
const readStatuses = new Set([...writeStatuses,'ready','active','idle','running'])

export function hostRejected(row: Record<string,any>, operation: 'read' | 'write') {
  const statuses = operation === 'read' ? readStatuses : writeStatuses
  return row.ok === false || row.success === false || row.updated === false || row.applied === false ||
    row.unreachable === true || row.reachable === false || row.installed === false ||
    row.changed === false || !!row.error || (Array.isArray(row.errors) ? row.errors.length > 0 : !!row.errors) ||
    (typeof row.status === 'string' && !statuses.has(row.status))
}

function plainRecord(value: unknown): value is Record<string,any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

export function exactToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
}

export type OrcaRepo = {id:string; path:string; kind:string}

export function listOrcaRepos(hostCall: Adapter = orcaCli): OrcaRepo[] {
  const report = hostCall(['repo','list'],process.cwd())
  const result = hostResult(report)
  if ([getOuterEnvelope(report) ?? report,result].some(row => hostRejected(row,'read')) ||
      !Array.isArray(result.repos) || !result.repos.every((r:unknown) =>
        plainRecord(r) && exactToken(r.id) && typeof r.path === 'string' && r.path.trim() && typeof r.kind === 'string')) {
    throw new Error('Invalid Orca repo list response')
  }
  return result.repos
}

export class AmbiguousRepo extends Error {}

export function resolveOrcaRepoForCwd(cwd: string, hostCall: Adapter = orcaCli): string | undefined {
  const root = gitRoot(cwd)
  if (!root) return
  const key = (path: string) => workspaceKey(path.replaceAll('\\','/')).replaceAll('\\','/').replace(/\/+$/,'')
  const target = key(root)
  const ids = new Set(listOrcaRepos(hostCall).filter(r => r.kind === 'git' && key(r.path) === target).map(r => r.id))
  if (ids.size > 1) throw new AmbiguousRepo('Ambiguous Orca repo for ' + root + '. Pass --repo explicitly.')
  if (ids.size) return 'id:' + ids.values().next().value
}

// All consumers must follow the same nested bot chain, including map entries
// and rows whose only identity is an alias.
export function* botChain(row: Record<string,any>, failure: Error) {
  const seen = new Set<object>()
  while (true) {
    if (!plainRecord(row) || seen.has(row)) throw failure
    seen.add(row)
    yield row
    if (row.bot === undefined || typeof row.bot === 'string') return
    row = row.bot
  }
}

export function collectBotIdentities(row: Record<string,any>, failure: Error) {
  const names = new Set<string>()
  for (const layer of botChain(row,failure)) {
    for (const name of [layer.name,layer.botName,typeof layer.bot === 'string' ? layer.bot : undefined]) {
      if (name === undefined) continue
      if (!exactToken(name)) throw failure
      names.add(name)
    }
  }
  return names
}

export function checkBotChain(layer: Record<string,any>, operation: 'read' | 'write',
  targets: readonly string[] | undefined, expectedAgent: string | undefined, invalid: Error) {
  if (expectedAgent !== undefined && !exactToken(expectedAgent)) throw invalid
  for (const node of botChain(layer,invalid)) {
    if (hostRejected(node,operation)) throw invalid
    for (const agent of [node.agent,node.defaultAgent]) {
      if (agent === undefined) continue
      if (!exactToken(agent) || (expectedAgent !== undefined && agent !== expectedAgent)) throw invalid
    }
    if (node.unreachable === undefined) continue
    if (!Array.isArray(node.unreachable)) throw invalid
    for (const entry of node.unreachable) {
      const names = collectBotIdentities(typeof entry === 'string' ? {name:entry} : entry,invalid)
      if (names.size !== 1 || !targets || targets.some(bot => names.has(bot))) throw invalid
    }
  }
}

function checkBotEnvelope(layer: Record<string,any>, single: Record<string,any> | undefined,
  targets: readonly string[] | undefined, invalid: Error) {
  checkBotChain(layer,'read',targets,single?.agent,invalid)
  if (layer === single || !['name','botName','bot'].some(key => Object.hasOwn(layer,key))) return
  // A list must never be scoped to one bot. A single result may repeat its identity.
  if (!single) throw invalid
  const names = collectBotIdentities(single,invalid)
  for (const name of collectBotIdentities(layer,invalid)) names.add(name)
  if (names.size !== 1) throw invalid
}

function normalizeHostRows(rows: unknown, key: 'agents' | 'bots', singleBot: boolean, invalid: Error): Record<string,any>[] {
  const identity = key === 'bots' ? 'name' : 'id'
  if (Array.isArray(rows)) return Array.from(rows,row => {
    if (key !== 'agents' || typeof row !== 'string') return row
    if (!exactToken(row)) throw invalid
    return {id:row}
  })
  if (!plainRecord(rows)) throw invalid
  if (singleBot || (key === 'agents' && Object.hasOwn(rows,'id'))) return [rows]
  return Object.entries(rows).map(([id,entry]) => {
    if (!exactToken(id)) throw invalid
    if (key === 'bots' && typeof entry === 'string') {
      if (!exactToken(entry)) throw invalid
      return {name:id,agent:entry}
    }
    if (!plainRecord(entry)) throw invalid
    if (key === 'bots') {
      for (const name of collectBotIdentities(entry,invalid)) if (name !== id) throw invalid
    } else if (Object.hasOwn(entry,'id') && entry.id !== id) throw invalid
    return { ...entry, [identity]:id }
  })
}

export function hostRows(report: Record<string,any>, key: 'agents' | 'bots', targets?: readonly string[]): Record<string,any>[] {
  const data = hostResult(report)
  const invalid = new Error('Invalid Orca ' + key + ' list response')
  const rows = Object.hasOwn(data,key) ? data[key] : data
  const singleBot = key === 'bots' && plainRecord(rows) && Object.hasOwn(rows,'agent') &&
    ['name','botName','bot'].some(field => Object.hasOwn(rows,field))
  // Validate the two original layers independently, including conflicting fields.
  for (const layer of new Set([getOuterEnvelope(report) ?? report,data])) {
    if (key === 'bots' && !Array.isArray(layer)) checkBotEnvelope(layer,singleBot ? rows : undefined,targets,invalid)
    else if (hostRejected(layer,'read')) throw invalid
  }
  const records = normalizeHostRows(rows,key,singleBot,invalid)
  const agentIds = new Set<string>()
  let hasDefault = false
  for (const row of records) {
    if (!plainRecord(row)) throw invalid
    if (key === 'bots') {
      if (collectBotIdentities(row,invalid).size !== 1 || !exactToken(row.agent)) throw invalid
      checkBotChain(row,'read',targets,row.agent,invalid)
      continue
    }
    if (!exactToken(row.id) || agentIds.has(row.id) ||
        (row.default !== undefined && typeof row.default !== 'boolean')) throw invalid
    agentIds.add(row.id)
    if (row.default === true) {
      if (hasDefault) throw invalid
      hasDefault = true
    }
    if (hostRejected(row,'read')) throw new Error('Invalid Orca installed agent: ' + row.id)
  }
  return records
}

const retryableReads = new Set([
  'agent models', 'agent installed', 'bot list', 'repo list', 'worktree current',
  'orchestration worker-show', 'orchestration worker-read', 'orchestration worker-list', 'orchestration gate-list'
])

export function retryRead<T>(command: string[], timeout: number, once: (remaining: number) => T, timing: RetryTiming = {}) {
  const now = timing.now ?? Date.now
  const deadline = Math.min(now() + timeout, timing.deadline ?? Infinity, Number(process.env.ORCA_WF_DEADLINE_MS) || Infinity)
  const retry = !timing.singleAttempt && retryableReads.has(command.slice(0,2).join(' ')) && process.env.ORCA_WF_NO_RETRY !== '1'
  const sleep = timing.sleep ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms))
  const random = timing.random ?? Math.random
  for (let attempt = 0; ; attempt++) {
    const remaining = Math.floor(deadline - now())
    if (remaining <= 0) throw Object.assign(new Error('Orca deadline exhausted'), {timeout:true})
    try { return once(remaining) }
    catch (error) {
      if (!retry || attempt >= 2 || !transient(error)) throw error
      if (command[1] === 'worker-show' || command[1] === 'worker-read') {
        // Return the original failed envelope to the caller before another
        // attempt can replace a veto with a clean page or worker projection.
        const dispatchId = command[command.indexOf('--dispatch')+1]
        const hints = workerReadHints(error,dispatchId,command[1] === 'worker-read')
        if (recoveryVeto(hints,dispatchId)) throw error
        timing.beforeReadRetry?.(error)
      }
      const delay = process.env.ORCA_WF_RETRY_DELAY_MS === '0' ? 0 : 150 * (attempt + 1) + Math.floor(random() * 25)
      if (now() + delay >= deadline) throw error
      if (delay) sleep(delay)
    }
  }
}

function runOrca(command: string[], args: string[], cwd: string, timing?: RetryTiming) {
  return retryRead(command, orcaTimeoutMs(args), timeout => runOnce(command,args,cwd,timeout), timing)
}

function runOnce(command: string[], args: string[], cwd: string, timeout: number) {
  let input: string | undefined
  const flag = args[0] === 'send' ? '--body' : '--spec'
  const index = command.indexOf(flag)
  if (['worker-start','send'].includes(args[0]) && index >= 0 && command[index+1].length > 7000) {
    input = command[index+1]
    command.splice(index,2,flag + '-file','-')
  }
  const run = spawnSync(process.env.ORCA_CLI_COMMAND || 'orca',
    [...command, '--environment', 'local', '--json'],
    {cwd, input, timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024})
  let json
  try {
    if (run.error) {
      const output = parsedOutput(run.stdout)
      const code = (run.error as NodeJS.ErrnoException).code
      if (code === 'ETIMEDOUT') {
        throw orcaError({
          ...output,
          code:'outcome_unknown',
          outcome:'outcome_unknown',
          message:'Orca timed out: ' + args[0],
          timeout:true
        }, output)
      }
      if (!output) throw run.error
      throw orcaError({
        ...output,
        code:output.code ?? code ?? 'outcome_unknown',
        outcome:output.outcome ?? 'outcome_unknown',
        message:'Orca failed: ' + args[0] + ': ' + run.error.message
      }, output)
    }
    // A failed send may report the dispatch error solely on stderr. Preserve
    // that distinction from malformed JSON. The process status lives on
    // failure.exitCode, never in a synthetic send outcome field.
    if (args[0] === 'send' && run.status !== 0 && !run.stdout.trim() && run.stderr.trim()) {
      throw orcaError({})
    }
    try { json = JSON.parse(run.stdout) }
    catch {
      // A transport failure can report only on stderr. Keep parse diagnostics
      // distinct from the host's explicit validation and schema errors.
      if (run.status !== 0 && run.stderr?.trim() && !run.stdout?.trim()) throw orcaError({})
      throw new Error('Invalid Orca response for ' + args[0])
    }
    if (run.status !== 0 || run.signal) {
      const object = json && typeof json === 'object' && !Array.isArray(json) ? json : undefined
      throw orcaError(object ?? {status:run.status},object)
    }
    if ((args[0].startsWith('worker-') || args[0] === 'send') && run.stderr && transportFailure(run.stderr)) {
      throw orcaError(json ?? {})
    }
    const to = args.indexOf('--to')
    const prior = args[0] === 'send' && to >= 0 ? /^dispatch:(.+)$/.exec(args[to+1])?.[1] : undefined
    checked(json,args[0],prior)
    const result = unwrapResult(json,args[0])
    if (result !== json) checked(result,args[0],prior)
    return result
  } catch (error) {
    const failure = error as Error & Record<string,any>
    // Plain identity errors from delivery() still carry the original receipt for recovery.
    if (args[0] === 'send' && plainRecord(json) && !getOuterEnvelope(failure)) OUTER_ENVELOPES.set(failure,json)
    // Keep the process result separate from status/code fields in the payload.
    if (args[0] === 'send' || args[0] === 'worker-start') failure.exitCode = run.status
    if (run.error && run.error !== failure) failure.cause = run.error
    if (run.signal) failure.signal = run.signal
    if (run.stdout) failure.stdout = run.stdout
    if (run.stderr) {
      // Preserve full transport evidence for classification, but bound persisted diagnostics.
      failure.stderr = run.stderr
      const context = run.stderr.slice(0,1024)
      failure.message = failure.payload ? errorMessage(failure.payload,context) : failure.message + ': ' + context
    }
    throw failure
  }
}

// Orca resolves worktree current from the caller's directory. The task's
// --cwd may be a different workspace, so never use it for this lookup.
export function currentWorktree(call: Adapter): string[] {
  const report = call(['worktree','current'],process.cwd())
  if (!report || report.ok === false || report.error) throw new Error('Current worktree unavailable')
  const selectors = new Set<string>()
  for (const tree of [report, report.worktree]) {
    if (!tree) continue
    if (typeof tree === 'string') {
      selectors.add(tree)
      continue
    }
    for (const value of [tree.path, tree.worktreePath, tree.git?.path, tree.selector, tree.worktreeSelector,
      tree.address?.worktree, tree.id, tree.worktreeId, tree.identity, tree.identity?.key, tree.worktreeIdentity]) {
      if (typeof value === 'string' && value) selectors.add(value)
    }
  }
  return [...selectors]
}

type Report = ReturnType<Adapter> | undefined

const LIFECYCLE_FIELDS = new Set(['state','status','outcome','stage','phase','activity','liveness','terminalState',
  'worker','dispatch','terminal','detail','code','errno','signal','reason','verdict'])
const ACTIVE_SIGNALS = new Set([
  'live','active','running','ready','input accepted','starting','working','busy','pending','waiting','queued',
  'release pending','retained','in progress','dispatched','unsettled','unknown','outcome unknown','stop unknown','release unknown'
])
const BLOCKED_SIGNALS = new Set([...ACTIVE_SIGNALS,'reclaimable','locked','conflict','timeout','timed out','aborted','unverifiable'])

function normalizeLifecycle(value: unknown) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[_-]/g,' ').trim() : undefined
}

export function isAmbiguousLifecycle(field: string, value: string, isMessage = false) {
  return (isMessage || LIFECYCLE_FIELDS.has(field)) && BLOCKED_SIGNALS.has(normalizeLifecycle(value) ?? '')
}

// Callers must reject incomplete scans. Count queued values too, so wide
// payloads cannot grow the stack without bound.
export function scanOrcaValues(root: unknown,
  visit: (value: unknown, field: string, parent: string, inCleanup: boolean) => void,
  allowKey?: (owner: object, key: string, value: unknown, parent: string, cleanupResult: boolean) => boolean | 'skip',
  byField = false): boolean {
  const pending = [{value:root,field:'',parent:'',inCleanup:false,cleanupResult:false}]
  const seen = new Set<object>()
  const contexts = new Map<string,Set<object>>()
  let nodes = 1
  while (pending.length) {
    const {value,field,parent,inCleanup,cleanupResult} = pending.pop()!
    if (value && typeof value === 'object') {
      // Arrays inherit their field. Worker records can also have distinct
      // meanings under different keys (e.g. projection.id vs task.id).
      let visited = seen
      // A shared record reached outside cleanup must not hide a later
      // occurrence under release.result, including across arrays and cycles.
      if (Array.isArray(value) || byField || inCleanup) {
        const context = JSON.stringify([field,parent,inCleanup,cleanupResult])
        visited = contexts.get(context) ?? new Set<object>()
        contexts.set(context,visited)
      }
      if (visited.has(value)) continue
      visited.add(value)
      const outer = getOuterEnvelope(value)
      if (outer) {
        if (++nodes > MAX_NODES) return false
        pending.push({value:outer,field:'',parent:'',inCleanup,cleanupResult})
      }
      const record = value as Record<string,any>
      // Error.message and Error.cause can be non-enumerable. Stack traces
      // contain unrelated source text and are not transport evidence.
      const keys = Object.getOwnPropertyNames(value)
      if (value instanceof Error) {
        for (const key of ['name','message','cause','stdout','stderr']) {
          if (key in value && !Object.hasOwn(value,key)) keys.push(key)
        }
      }
      for (const key of keys) {
        if (value instanceof Error && key === 'stack') continue
        if (Array.isArray(value) && key === 'length') continue
        if (++nodes > MAX_NODES) return false
        // Validate each edge before deduplication, even when two fields
        // reference the same object or an array has no elements.
        const child = record[key]
        // Arrays are transparent to field context, including nested arrays.
        const edge = Array.isArray(value) ? {value:child,field,parent} : {value:child,field:key,parent:field}
        // Cleanup vetoes apply throughout the subtree. Only the operation's
        // own result can confirm cleanup, never an embedded worker's status.
        const ownResult = Array.isArray(value) ? cleanupResult :
          (CLEANUP_FIELD.test(key) && key !== 'terminalState' && !OUTCOME_FIELDS.has(field)) ||
          (cleanupResult && (CLEANUP_OUTCOME.test(key) || CLEANUP_CONFIRMATION.test(key)))
        const decision = allowKey?.(value,edge.field,child,edge.parent,ownResult)
        if (decision === false) return false
        if (decision === 'skip') continue
        // An unused resource can report that no release was requested. This
        // metadata must never exempt an outcome inside an actual operation.
        const unusedResource = edge.parent === 'resource' && edge.field === 'releaseState' && child === 'not_requested'
        pending.push({...edge,inCleanup:inCleanup || (!unusedResource && CLEANUP_FIELD.test(edge.field)),cleanupResult:ownResult})
      }
    }
    visit(value,field,parent,inCleanup)
  }
  return true
}

// Positive completion evidence must belong to the current worker. Scan the
// entire envelope separately for contradictions, including shadowed fields.
function workerRows(report: Report) {
  if (!report) return []
  const row = getRawResult(report) ?? report.result ?? report
  return [row,row?.worker,row?.dispatch,row?.worker?.dispatch,row?.projection].filter(plainRecord)
}

// Only these worker-show branches describe the current dispatch. Historical
// records may veto an unsafe action but cannot prove failure, release or exit.
const WORKER_BRANCHES = new Set(['result','worker','dispatch','projection','observation','terminal','liveness'])
const OUTCOME_FIELDS = new Set(['state','status','outcome','stage','phase'])
const WORKER_METADATA = new Set([...WORKER_BRANCHES,...OUTCOME_FIELDS,'task'])
const CLEANUP_OPERATIONS = new Set(['stop','release','cleanup','terminal'])
const WORKER_ENVELOPES = new Set([...WORKER_METADATA,...CLEANUP_OPERATIONS])
const WORKER_DIAGNOSTIC = /(?:reasons?|messages?|summary|details?|failures?|errors?|diagnostics?|causes?|description|notice)$/i
const UNREPORTED_EXIT = /worker[\s_-]+exited[\s_-]+without[\s_-]+reporting/i
const FAILED_LIFECYCLE = /^(failed|refused|denied|rejected|error|errored|cancelled|canceled|aborted|stopped)$/
const RELEASE_REFUSAL = /^(?:refused|denied|rejected)$/
const RELEASE_REFUSAL_FIELDS = new Set(['status','outcome','releaseState','releaseStatus','release_state','release_status'])
const WORKER_COMPLETION = /^(?:success|succeeded|done|complete|completed|delivered|accepted)$/i

function structuredOutcome(field: string, parent: string) {
  return OUTCOME_FIELDS.has(parent) && ['worker','dispatch','detail','terminal','kind'].includes(field)
}

function workerCompletion(field: string, value: unknown, parent: string) {
  if (value === true) return WORKER_COMPLETION.test(field) || field === 'ok' && DELIVERY_WORKERS.has(parent)
  return typeof value === 'string' && WORKER_COMPLETION.test(value.trim()) &&
    (field === 'result' || LIFECYCLE_FIELDS.has(field) || structuredOutcome(field,parent) || sendStatusField(field,parent))
}

// A release or stop can have its own result independent of the dispatch.
// Accept both flag spellings (release_unknown, releaseUnknown) and nested
// forms (release: {verified:false}, terminal: {status:'unverified'}).
const CLEANUP_OUTCOME_NAMES = 'state|status|outcome|stage|phase|result|kind|verdict|code|exit'
const CLEANUP_OUTCOME = new RegExp('^(?:' + CLEANUP_OUTCOME_NAMES + ')$','i')
const CLEANUP_FIELD = new RegExp('^(release|stop|cleanup|terminal)(?:[_-]?(' + CLEANUP_OUTCOME_NAMES + '))?$','i')
const CLEANUP_PREFIX = new RegExp('^(?:release|stop|cleanup|terminal)(?:(?:' + CLEANUP_OUTCOME_NAMES + ')(?!ed))?','i')
// Only for flags and incidental diagnostics. Outcome values must be confirmed
// even when the host introduces a new spelling that we have never seen.
const NEGATIVE_CLEANUP_SIGNAL = /^(?:unknown|unverified|notverified|unverifiable|uncertain|unconfirmed|notconfirmed|pending|failed|failure|unsuccessful|unavailable|notattempted|incomplete|denied|rejected|refused|error|errored|aborted|cancelled|canceled|timeout|timedout|blocked|conflict|partial|skipped|notreleased|notstopped|notcleaned|active|running|live)$/i
const RELEASED = /^(?:released|already_released|alreadyreleased|cleaned)$/i
const CLEANUP_CONFIRMATION = /^(?:ok|success|succeeded|verified|confirmed|complete|completed|released|stopped|cleaned|clean|exited)$/i
function confirmedCleanup(key: string, value: unknown, cleanupResult: boolean) {
  if (!cleanupResult) return false
  return CLEANUP_CONFIRMATION.test(key) ? value === true :
    typeof value === 'string' && CLEANUP_CONFIRMATION.test(value.trim())
}
function cleanupUncertain(key: string, value: unknown, inCleanup: boolean) {
  const field = key.replace(/[_-]/g,'')
  // A process action can contradict release, but cannot prove it on its own.
  if (/^processAction$/i.test(field)) {
    return typeof value !== 'string' || !(value === 'closed_agent_terminal' || RELEASED.test(value))
  }
  // Bare terminal strings are handles. A reclaimable terminal still needs
  // release, but is valid during Orca's settled worker grace period.
  const prefixed = inCleanup && CLEANUP_FIELD.exec(key)
  if (inCleanup && (CLEANUP_OUTCOME.test(key) || (prefixed && !/^terminal$/i.test(key)))) {
    if (field === 'terminalState' && normalizeLifecycle(value) === 'reclaimable') return false
    if (/^(?:releaseState|terminalState)$/.test(key) && typeof value === 'string' && RELEASED.test(value)) return false
    // The scanner visits each entry of a structured result with its context.
    if (Array.isArray(value)) return !value.length
    if (plainRecord(value)) {
      const keys = Object.keys(value)
      // Operations and result envelopes also carry worker and diagnostic
      // records. A structured status itself must name a recognizable outcome.
      const outcome = prefixed ? prefixed[2] : key
      if (!outcome || /^result$/i.test(outcome)) return !keys.length
      return !keys.some(k => CLEANUP_OUTCOME.test(k) || CLEANUP_CONFIRMATION.test(k))
    }
    return typeof value !== 'string' || !CLEANUP_CONFIRMATION.test(value.trim())
  }
  const flag = field.replace(CLEANUP_PREFIX,'')
  if (inCleanup || flag !== field) {
    if (CLEANUP_CONFIRMATION.test(flag) || inCleanup && CLEANUP_CONFIRMATION.test(field)) return value !== true
    if (value != null && NEGATIVE_CLEANUP_SIGNAL.test(flag)) return value !== false
  }
  if (typeof value !== 'string') return false
  const signal = value.replace(/[ _-]/g,'')
  const detail = signal.replace(CLEANUP_PREFIX,'')
  return (inCleanup || detail !== signal) && NEGATIVE_CLEANUP_SIGNAL.test(detail)
}

const CANCEL_SIGNAL = /^(?:user(?:requested)?)?(?:cancel(?:l?ed|lation)?|stop(?:ped)?|abort(?:ed)?|interrupt(?:ed|ion)?)(?:byuser|requested)?$/i
const CANCEL_SCOPE = /^(?:cancel(?:lation)?|abort|interrupt(?:ion)?|stop)$/
const CANCEL_PROGRESS = /^(?:requested|initiated|pending|confirmed|accepted|completed|active)$/
// Hosts qualify the same event with a subject or boolean verb, for example
// dispatchInputDelivered and isCancelled. Keep bare wrapper names intact.
function eventName(key: string) {
  return key.replace(/[_-]/g,'').toLowerCase()
    .replace(/^(?:(?:dispatch|worker|agent|task|session|is|was|has(?:been)?|did)(?=[a-z]))+/,'')
}

function cancellation(key: string, value: unknown, parent: string) {
  const field = eventName(key)
  if (/^(?:cancel|stop|abort|interrupt)requested$/.test(field)) return value != null && value !== false
  if (/^(?:cancel(?:l?ed)?|stop(?:ped)?|abort(?:ed)?|interrupt(?:ed)?)(?:requested)?at(?:ms)?$/.test(field)) return value != null
  if (/^(?:cancel|stop|abort|interrupt)requestedby$/.test(field)) return value != null
  if (/^(?:closedby|stopreason|closereason)$/.test(field) && typeof value === 'string' &&
      /^(?:user|byuser|userrequested|userclosed)$/i.test(value.replace(/[ _-]/g,''))) return true
  // A cancellation request can be split across two fields. Check the edge
  // before the scanner drops its parent context, including zero timestamps.
  if (CANCEL_SCOPE.test(field) && CANCEL_PROGRESS.test(normalizeLifecycle(value) ?? '')) return true
  if (CANCEL_SCOPE.test(eventName(parent))) {
    if (CANCEL_PROGRESS.test(field)) return value != null && value !== false
    if (/^(?:requested|initiated|confirmed|completed)?(?:at|time|timestamp)(?:ms)?$/.test(field)) return value != null
    if (/^(?:state|status|outcome|result)$/.test(field) &&
        CANCEL_PROGRESS.test(normalizeLifecycle(value) ?? '')) return true
  }
  if (value === true && CANCEL_SIGNAL.test(field)) return true
  if (typeof value !== 'string') return false
  if (/^(?:closedBy|cancelledBy|canceledBy|stoppedBy|abortedBy|interruptedBy)$/i.test(field)) return value.trim().toLowerCase() === 'user'
  if (!LIFECYCLE_FIELDS.has(key) && !structuredOutcome(key,parent) &&
      !/^(?:stopReason|failureKind|errorCode|cancelReason|terminationReason)$/i.test(field)) return false
  return CANCEL_SIGNAL.test(value.replace(/[ _-]/g,''))
}

function negativeWorkerFlag(field: string, value: unknown) {
  return (value === true && /^(failed|refused|denied|rejected)$/i.test(field)) ||
    (value === false && /^(success|succeeded)$/i.test(field))
}

// Current task and structured lifecycle metadata can veto success or retry.
// Neither diagnostic records nor these extra branches can establish exit.
function workerVetoes(report: Report) {
  const diagnostics: unknown[] = []
  let failure: string | undefined
  let unreported = false, retryBlocked = false
  // Cleanup can succeed independently of the worker. Include its
  // embedded worker records (also under result), never the operation's own
  // outcome. These records can veto a verdict or retry, not establish exit.
  const sources: unknown[] = [report]
  const wrapped = scanOrcaValues(report,(value,field,parent) => {
    if (field === 'result' || !WORKER_METADATA.has(field) || OUTCOME_FIELDS.has(field)) return
    if (OUTCOME_FIELDS.has(parent)) sources.push({[parent]:{[field]:value}})
    else if (CLEANUP_OPERATIONS.has(parent) || parent === 'result') sources.push({[field]:value})
  },(_owner,key,value,parent,cleanupResult) => {
    if (confirmedCleanup(key,value,cleanupResult)) return 'skip'
    // Cleanup diagnostics can report an unreported worker exit.
    if (WORKER_DIAGNOSTIC.test(key)) diagnostics.push(value)
    // Never let an earlier generic failedStage mask a user cancellation.
    if (cancellation(key,value,parent)) {
      retryBlocked = true
      failure ??= structuredOutcome(key,parent) ? 'cancelled' : normalizeLifecycle(value) ?? 'cancelled'
    }
    return WORKER_ENVELOPES.has(key) || CANCEL_SCOPE.test(eventName(key)) ? true : 'skip'
  },true)
  const complete = wrapped && scanOrcaValues(sources,(value,field,parent) => {
    if (negativeWorkerFlag(field,value)) failure ??= 'failed'
    if (workerCompletion(field,value,parent)) retryBlocked = true
    if (typeof value !== 'string' || !(LIFECYCLE_FIELDS.has(field) || structuredOutcome(field,parent))) return
    if (UNREPORTED_EXIT.test(value)) unreported = true
    if (!OUTCOME_FIELDS.has(field) && !structuredOutcome(field,parent)) return
    const signal = normalizeLifecycle(value)!
    if (FAILED_LIFECYCLE.test(signal)) failure ??= signal
  },(_owner,key,value,_parent,cleanupResult) => {
    if (confirmedCleanup(key,value,cleanupResult)) return 'skip'
    // Apply the same startup-failure veto as worker-start and worker-read,
    // including structured details before we skip diagnostic subtrees.
    if (hasFailureDetail(key,value)) failure ??= 'failed'
    if (key === 'task' && value != null && typeof value !== 'string' && !plainRecord(value)) retryBlocked = true
    return key && value && typeof value === 'object' && !Array.isArray(value) && !WORKER_METADATA.has(key) ? 'skip' : true
  },true)
  const inspected = scanOrcaValues(diagnostics,value => {
    if (typeof value === 'string' && UNREPORTED_EXIT.test(value)) unreported = true
  })
  return {failure:unreported ? 'Worker exited without reporting' : failure,retryBlocked,complete:complete && inspected}
}

// A follow-up can wrap the same worker projection as worker-show. Traverse
// both kinds of envelope at any depth, excluding history and request echoes.
const DELIVERY_BRANCHES = new Set(['result','delivery','message','followUp','follow_up'])
const DELIVERY_WORKERS = new Set(['worker','dispatch','task','projection'])
function visitWorkerRows(report: Record<string,any>, send: boolean,
  visit: (row: Record<string,any>, field: string) => void, branches = WORKER_ENVELOPES) {
  const complete = scanOrcaValues(report,(value,field) => {
    if (plainRecord(value)) visit(value,field)
  },(_owner,key,value) => {
    if (send && DELIVERY_BRANCHES.has(key)) return !Array.isArray(value)
    // A transcript array contains old messages, never a current checkout.
    // The worker-read envelope is an object whose metadata can still veto.
    if (key === 'transcript' && Array.isArray(value)) return 'skip'
    return branches.has(key) ? true : 'skip'
  },true)
  if (!complete) throw new Error('Incomplete worker identity evidence')
}

export function workerReportRows(report: Record<string,any>, send = false) {
  const rows: Record<string,any>[] = []
  visitWorkerRows(report,send,row => rows.push(row))
  return rows
}

// Only current worker and settlement records can supply a process exit code.
// Ignore history, transcripts and the separate stop/release operations.
export function workerFailureExit(report: Record<string,any>) {
  let failure: number | undefined
  visitWorkerRows(report,false,row => {
    const raw = row.exitCode
    const code = typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : raw
    if (Number.isSafeInteger(code) && code !== 0) failure ??= code
  },new Set([...WORKER_METADATA,'settlement']))
  return failure
}

// Inspect the operation's own result without treating a confirmed stop as
// worker cancellation. Embedded workers are checked separately.
function cleanupRefused(operations: Record<string,unknown>[]) {
  return operations.length > 0 && !scanOrcaValues(operations,()=>{},(_owner,key,value,parent) => {
    if (cleanupUncertain(key,value,true) || negativeWorkerFlag(key,value) || hasFailureDetail(key,value)) return false
    // terminal.exitCode belongs to the worker process, not the cleanup command.
    if (key === 'exitCode' && parent !== 'terminal' && value != null && value !== 0) return false
    // Nested operations are collected separately by the caller.
    if (key && !CLEANUP_OUTCOME.test(key) && (parent || !CLEANUP_OPERATIONS.has(key))) return 'skip'
    return value !== false
  })
}

function claimsRelease(row: Record<string,any>) {
  return row.released === true || row.alreadyReleased === true ||
    ['state','status','releaseState','terminalState'].some(k => typeof row[k] === 'string' && RELEASED.test(row[k]))
}

// Shared vetoes for worker-show, release receipts and launch failures. A
// negative flag never supplies positive evidence of exit or release.
function freshWorkerField(key: string, value: unknown, parent: string) {
  const field = key.replace(/[_-]/g,'').toLowerCase()
  switch (field) {
    case 'stale': case 'unsafe': case 'conflict': case 'pendingapproval': case 'pendinginput':
    case 'activesibling': case 'truncated': case 'hasmore': case 'open': case 'retained':
    case 'releaserefused': case 'releasedenied': case 'releasepending': case 'addressable': case 'connected':
      return value === false
    case 'fresh': case 'durable': return value === true
    case 'livestatus': return value === 'fresh' || value === 'unavailable'
    case 'opensession': case 'sessionopen': case 'terminalopen': case 'opensessions':
      return value == null || value === false || Array.isArray(value) && !value.length
    case 'state': case 'status':
      return !['session','terminal'].includes(parent) || normalizeLifecycle(value) !== 'open'
    default: return true
  }
}

function evidence(report: Report, phase: 'current' | 'before-release' | 'helper' = 'current',
  incidental?: (owner: object, key: string, value: unknown) => boolean) {
  const terminals = new Set<string>()
  const live = new Set<string>()
  const operations: Record<string,unknown>[] = []
  const rows = workerRows(report)
  // A released native worker no longer has a sample of current activity.
  // Only its own matched projection may carry this incidental "unknown".
  const {dispatch,worker,projection} = rows[0] ?? {}
  const inactiveStage = projection?.liveness?.verdict === 'exited' && projection.resource?.state === 'released' &&
    projection.resource.terminalState === 'released' && projection.resource.releaseState === 'released' &&
    nativeId(dispatch?.id) && worker?.dispatchId === dispatch.id && projection.dispatchId === dispatch.id &&
    projection.resource.ownerDispatchId === dispatch.id && projection.taskId === dispatch.taskId &&
    dispatch.status === 'completed' && worker.state === 'succeeded' && worker.stage === 'settled' &&
    projection.outcome === worker.state && projection.stage?.worker === worker.state &&
    projection.stage.dispatch === dispatch.status && projection.stage.detail === worker.stage ? projection.stage : undefined
  const succeeded = rows.some(row => [row.state,row.status,row.outcome].some(value => normalizeLifecycle(value) === 'succeeded'))
  const exitedState = rows.some(row => normalizeLifecycle(row.state) === 'exited')
  let currentReleased = false, currentExit = false, currentReclaimable = false
  let state: string | undefined = succeeded ? 'succeeded' : undefined
  const veto = workerVetoes(report)
  let hasRecord = false, invalid = false, releaseFailed = false, releaseDenied = false
  let exitOnly = false
  let settledStage = false, observedExit = false, active = false
  let openSession = false, releaseClaim = false
  const complete = scanOrcaValues(report,(value,field,parent,inCleanup) => {
    if (!freshWorkerField(field,value,parent)) active = true
    if (openSessionHint(field,value,parent)) openSession = true
    if (plainRecord(value) && claimsRelease(value)) releaseClaim = true
    if (field === 'live' && value === true) live.add('live')
    const cleanupFailed = cleanupFailureHint(field,value,parent)
    if (cleanupUncertain(field,value,inCleanup) || cleanupFailed) active = releaseFailed = true
    if (cleanupFailed) releaseDenied = true
    // Boolean contradictions veto exit even if a different projection reports release.
    if ((value === true && (field === 'running' || field === 'active')) ||
        (field === 'settled' && value !== true) ||
        (field === 'exited' && value === false && phase !== 'before-release') ||
        (field === 'unsettled' && value !== false && value != null) ||
        transportEvidence(value,field)) active = true
    if ((field === 'ok' && value === false) || (field === 'error' && value) ||
        value === 'stop_unknown' || value === 'release_unknown') invalid = true
    // A worker can fail with a nonzero exit code and still be released.
    // Explicit cleanup failures contradict a released terminal on worker-show.
    if (field === 'released' && value !== true) releaseDenied = true
    if (CLEANUP_OPERATIONS.has(field) && !Array.isArray(value)) operations.push({[field]:value})
    if (field === 'exitCode' && value != null && value !== 0) releaseFailed = true
    if (Array.isArray(value)) {
      if ((field === 'liveness' || (field === 'verdict' && parent === 'liveness')) && !value.length) active = true
      return
    }
    if (value && typeof value === 'object') {
      hasRecord = true
      if (field === 'liveness' && !Object.hasOwn(value,'verdict')) active = true
      if (field === 'verdict' && parent === 'liveness') active = true
      return
    }
    const signal = normalizeLifecycle(value)
    if (signal && RELEASE_REFUSAL.test(signal) &&
        (RELEASE_REFUSAL_FIELDS.has(field) || (CLEANUP_FIELD.test(field) && !/^terminal$/i.test(field)) || structuredOutcome(field,parent))) {
      releaseDenied = true
    }
    if (!LIFECYCLE_FIELDS.has(field) && !structuredOutcome(field,parent)) return
    if (field === 'liveness' || (field === 'verdict' && parent === 'liveness')) {
      if (signal === 'exited' || signal === 'live') live.add(signal)
      else active = true
      return
    }
    if (!signal) return
    if (field === 'terminalState') terminals.add(signal)
    if (field === 'status' && FAILED_LIFECYCLE.test(signal)) releaseFailed = true
    if (BLOCKED_SIGNALS.has(signal) && !(field === 'terminalState' && signal === 'reclaimable')) active = true
  },(owner,key,value,_parent,cleanupResult) =>
    confirmedCleanup(key,value,cleanupResult) || owner === inactiveStage && key === 'activity' && value === 'unknown' ||
      incidental?.(owner,key,value) ? 'skip' : true,true)
  // Only helper failure reporting supports the legacy split receipt with
  // process diagnostics under result.worker and settlement at the root.
  // Never use that outer envelope to authorize retry, review or recovery.
  const sources = phase === 'helper' && report && workerFailureExit(report) ? [report,...rows] : rows
  const scoped = scanOrcaValues(sources,(value,field,parent) => {
    if (typeof value !== 'string') return
    const signal = normalizeLifecycle(value)!
    if (field === 'terminalState' && signal === 'released') currentReleased = true
    if (field === 'terminalState' && signal === 'reclaimable') currentReclaimable = true
    if ((field === 'liveness' || (field === 'verdict' && parent === 'liveness')) && signal === 'exited') currentExit = true
    if (['state','status','stage'].includes(field) && signal === 'exited') exitOnly = true
    if (field === 'stage' && signal === 'settled') settledStage = true
    if (field === 'status' && parent === 'observation' && signal === 'exited') observedExit = true
    if (field === 'state' && signal === 'released') state ??= signal
  },(_owner,key,value,parent) => {
    if (!key) return true
    if (parent === 'liveness') return key === 'verdict' ? true : 'skip'
    if (parent === 'observation') return key === 'status' || key === 'liveness' ? true : 'skip'
    if (key === 'liveness' || key === 'observation') return true
    return ['state','status','stage','terminalState'].includes(key) && !plainRecord(value) ? true : 'skip'
  })
  invalid ||= !complete || !scoped || !veto.complete || !hasRecord
  exitOnly ||= currentReleased
  if (veto.failure) state = 'failed'
  const settled = Boolean(state) || settledStage
  const released = terminals.has('released')
  const reclaimable = terminals.has('reclaimable')
  const exited = ((settled || exitedState) && currentReleased) || currentExit || observedExit
  // A release instruction is compatible with a reclaimable terminal, but
  // never proves it is safe to release, and contradicts a reported closure.
  const contradictory = (live.has('live') && (live.has('exited') || released)) ||
    releaseDenied || (released && reclaimable) ||
    (openSession && (releaseClaim || exited || exitOnly))
  const refused = cleanupRefused(operations)
  const unsafe = invalid || contradictory || active || refused
  const conflict = unsafe || openSession || live.has('live') || reclaimable
  const canRelease = (reclaimable || live.has('live')) && (settledStage || (state && state !== 'released'))
  return {invalid, releaseDenied, releaseFailed:releaseFailed || releaseDenied || refused, conflict, unsafe, exited, exitOnly, settled, succeeded, state, canRelease:Boolean(canRelease),
    failure:veto.failure,retryBlocked:veto.retryBlocked,grace:settledStage && currentReclaimable}
}

export function requireRelease(report: Report, worker: {dispatchId:string; orcaTaskId?:string; runId?:string; terminalId?:string}, terminal?: string,
  launch: 'start' | 'reopen' = 'start') {
  const {invalid,releaseFailed,conflict} = evidence(report)
  const result = report && (getRawResult(report) ?? (Object.hasOwn(report,'result') ? report.result : report))
  const confirmed = plainRecord(result) && [result,result.release,result.release?.result].some(row => plainRecord(row) && claimsRelease(row))
  // Scope the RPC's own success flags to cleanup. A nested worker's success
  // contradicts a pre-input failure even if the terminal was released.
  const consistent = scanOrcaValues({release:report},()=>{},(_owner,key,value,parent,cleanupResult) => {
    if (!resourceOwner(key,value,parent,worker.dispatchId,worker.orcaTaskId)) return false
    if (['dispatchId','dispatch_id'].includes(key)) return value === worker.dispatchId
    if (worker.orcaTaskId && ['taskId','task_id','orcaTaskId'].includes(key)) return value === worker.orcaTaskId
    if (worker.runId && (key === 'runId' || key === 'run_id')) return value === worker.runId
    if (terminal || worker.terminalId) {
      if (terminalClaim(key,value,parent)) {
        return value === (terminal ?? worker.terminalId)
      }
    }
    if (terminal && (!confirmedCleanup(key,value,cleanupResult) || /^(?:stage|phase)$/i.test(key)) &&
        (workerCompletion(key,value,parent) || consistentPreInput(key,value,parent,launch) === false)) return false
    if (terminal && terminalField(key,parent)) return value === terminal
    if (key === 'released') return value === true
    if (key === 'residualResources') return value == null || Array.isArray(value) && !value.length
    if (parent === 'stop' && key === 'status' && value === 'stopped') return true
    if (negativeWorkerFlag(key,value) || cancellation(key,value,parent) || diagnosticCancellation(key,value,parent)) return false
    if (['state','status','releaseState','terminalState'].includes(key)) {
      return typeof value === 'string' && RELEASED.test(value)
    }
    // The release RPC is itself a cleanup operation. Its unprefixed fields
    // carry the same vetoes as fields nested under release.result.
    if (CLEANUP_OUTCOME.test(key) || structuredOutcome(key,parent) ||
        CLEANUP_CONFIRMATION.test(key) || NEGATIVE_CLEANUP_SIGNAL.test(key.replace(/[_-]/g,''))) {
      if (key === 'code' && (value === 0 || value === '0')) return true
      if (CLEANUP_OUTCOME.test(key) && typeof value === 'string' && RELEASED.test(value)) return true
      return !cleanupUncertain(key,value,true)
    }
    return true
  },true)
  if (!report || invalid || releaseFailed || conflict || !confirmed || !consistent ||
      recoveryVeto(recoveryHints(report),worker.dispatchId)) {
    throw new Error('worker-release failed or returned release_unknown')
  }
  try { verifyWorkerReceipt(report,worker,'release',{terminalId:terminal ?? worker.terminalId}) }
  catch (error) { throw new Error('worker-release failed: ' + String(error),{cause:error}) }
  checkWorkerIdentity(report,worker.dispatchId,worker.orcaTaskId)
  return report
}

// Only fresh worker-show evidence can confirm an exit.
export function exitConfirmed(stop: Report, show: Report) {
  const stopEv = evidence(stop)
  const current = evidence(show)
  return !stopEv.conflict && !stopEv.releaseDenied && !current.conflict && !current.releaseDenied && current.exited
}

function canRetry(current: ReturnType<typeof evidence>) {
  return !current.succeeded && !current.retryBlocked && !current.conflict && current.exited
}

// Compare concrete bindings across reads, not mutable diagnostics or RPC IDs.
// Legacy worker-show may omit IDs. Every supplied alias must agree.
function replacementIds(show: Record<string,any>, expected?: {dispatchId:string; orcaTaskId?:string}, reclaim = false) {
  const ids = workerIdentity(show,false,WORKTREE_BRANCHES)
  const dispatchId = expected?.dispatchId ?? ids.dispatchId
  const taskId = expected?.orcaTaskId ?? ids.taskId
  if (ids.dispatchId && ids.dispatchId !== dispatchId || ids.taskId && ids.taskId !== taskId ||
      expected && recoveryVeto(recoveryHints(show),expected.dispatchId)) {
    throw new Error('Worker identity mismatch')
  }
  const proof = verifyWorkerReceipt(show,{...expected,dispatchId,orcaTaskId:taskId},reclaim ? 'replace' : 'retry')
  const ok = !detectCancellation(show) && scanOrcaValues(show,()=>{},(_owner,key,value,parent,cleanupResult) => {
    if (confirmedCleanup(key,value,cleanupResult)) return 'skip'
    if (['followedBy','handedOnTo','followed_by','handed_on_to'].includes(key)) return value == null
    if (['residualResources','residual_resources'].includes(key)) return value == null || Array.isArray(value) && !value.length
    if (!reclaim && ['active','running','live'].includes(key)) return value === false
    if (key === 'liveStatus' && reclaim) return value === 'fresh'
    return !cancellation(key,value,parent) && !diagnosticCancellation(key,value,parent)
  },true)
  if (!ok) throw new Error('Prior worker ownership or lifecycle is unverifiable')
  return {runId:proof.runId,terminalId:proof.terminalId,dispatchId:ids.dispatchId,taskId:ids.taskId}
}

export function retryConfirmed(show: Report) {
  if (!show || !canRetry(evidence(show))) return false
  try {
    replacementIds(show)
    const tree = workerWorktree(show)
    return !tree.invalid && tree.ids.size <= 1 && tree.paths.size <= 1
  } catch { return false }
}

export function replacementProof(show: Record<string,any>, expected: {dispatchId:string; orcaTaskId:string}, reclaim = false) {
  const ids = replacementIds(show,expected,reclaim)
  const tree = workerWorktree(show)
  const status = settlement(show).status
  if (status === 'pending' || !(reclaim ? isSettledReclaimable({},show) : exitConfirmed({},show))) {
    throw new Error('Prior worker is still active or unverifiable: ' + expected.dispatchId)
  }
  return {binding:JSON.stringify({...ids,worktrees:[...tree.ids],paths:[...tree.paths.keys()]}),status,
    runId:ids.runId,terminalId:ids.terminalId}
}

export function isAlreadySettledStop(stop: Report): boolean {
  if (!stop || typeof stop !== 'object') return false
  const rows = [stop, ...workerRows(stop)]
  if (rows.some(row => row.alreadySettled === false)) return false
  return rows.some(row => row.alreadySettled === true)
}

export function isAlreadyReleasedReceipt(report: Report): boolean {
  if (!report || typeof report !== 'object') return false
  const rows = [report, ...workerRows(report)]
  if (rows.some(row => row.alreadyReleased === false && row.released !== true)) return false
  return rows.some(row => row.alreadyReleased === true ||
    ['state','status','releaseState','terminalState','processAction'].some(k =>
      typeof row[k] === 'string' && /^already_?released$/i.test(row[k].trim())))
}

export function alreadySettledExitConfirmed(stop: Report, show: Report) {
  if (!isAlreadySettledStop(stop) && !isAlreadyReleasedReceipt(stop)) return false
  const stopEv = evidence(stop)
  const showEv = evidence(show)
  if (stopEv.unsafe || stopEv.conflict || stopEv.releaseDenied ||
      showEv.unsafe || showEv.conflict || showEv.releaseDenied) return false
  return showEv.exited && showEv.settled
}

export function isSettledReclaimable(stop: Report, show: Report) {
  const stopEv = evidence(stop)
  const current = evidence(show)
  if (current.unsafe || stopEv.unsafe || current.releaseDenied || stopEv.releaseDenied) return false
  return current.canRelease
}

export function researchSettlement(show: Report, child = false) {
  const current = evidence(show)
  if (child && current.conflict) return
  if (canRetry(current)) return {status:'retryable',reason:current.failure ?? 'exit-only'} as const
  if (current.unsafe || (!current.settled && (current.conflict || !current.exited))) return
  if (current.failure) return {status:'stopped',reason:current.failure} as const
  return {status:'completed',reason:current.state ?? 'settled'} as const
}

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

export function isSystemErrorCode(token: string) {
  return ERROR_CODES.has(token.toLowerCase()) || /^err_[a-z0-9_]+$/i.test(token)
}

const SEND_METADATA = new Set(['waitingOnHuman','humanWaiting','attention','prompt','body','subject','text',
  'goal','summary','title','notes','conversationName','lastAssistantMessage','preview','command','argv'])
const SEND_OUTCOME_FIELD = /(?:state|status|outcome|stage|lifecycle|delivery|reason|details?|activity|liveness|kind|errno|message|stderr|cause)$/i
const SEND_SUCCESS_CODES = new Set(['ok','success','succeeded','delivered','sent','accepted','recorded','queued','completed','0'])
const SEND_STATUS_FIELD = /^(?:delivery|(?:(?:send|delivery|message)[_-]?)?(?:status|state|outcome|lifecycle|kind|stage|phase|type))$/i
const FOLLOW_UP_STATES = new Set(['follow up','followup','reopened','started fresh'])
const SEND_SUCCESS_STATES = new Set([...SEND_SUCCESS_CODES,...FOLLOW_UP_STATES,'journaled','handed to terminal'])
const SEND_MODES = new Set(['reuse','reused','message','direct','inline','in place'])
const SEND_ERROR_FIELD = /(?:^(?:err|exception)|errors?|failures?|fault)$/i
const SEND_SUCCESS_FLAG = /^(?:ok|delivered|sent|accepted|recorded|succeeded|success)$/i
const SEND_FAILURE_FLAG = /(?:unknown|uncertain|unsettled|ambiguous|timeout|timed_?out|fail|error|cancel|abort|retry|busy|conflict|refused|denied|rejected|unsent|undeliver|not[_-]?(?:sent|delivered))/i
const FAILURE_CODE = /(?<![a-z0-9])(?:err|fail(?:ure)?|fault|exception|not[_ -]?found|unresumable)(?![a-z0-9])/i

// A deterministic rejection on failure is contradictory on a successful send.
export const UNRESUMABLE_MESSAGE = /^(?:(?:session|dispatch|worker)[ _-]not[ _-]found|unknown[ _-](?:dispatch|recipient|session|worker)|session[ _-](?:closed|archived|deleted|terminated|unresumable)|dispatch[ _-](?:closed|deleted)|unresumable)(?::[ \t]*([\w.:-]+))?$/i
export const SYSTEM_ERROR = /(?<![a-z0-9])e[a-z0-9_]+(?![a-z0-9])/i

function sendStatusField(key: string, parent: string) {
  // Bare phase/type also occur in request content and unrelated metadata.
  if (/^(?:phase|type)$/i.test(key)) return !parent || /^(?:result|send|delivery|message|follow_?up)$/i.test(parent)
  return SEND_STATUS_FIELD.test(key)
}

// Check the field itself before the walker flattens arrays or skips shared objects.
function allowSendField(owner: object, key: string, value: unknown, parent: string) {
  // IDs cannot prove delivery against a contradictory or unrecognized
  // outcome. Validate each declared status, including outer envelopes.
  if (sendStatusField(key,parent)) {
    if (/^delivery$/i.test(key) && (plainRecord(value) || value === true)) return true
    if (Array.isArray(value)) return value.length > 0
    const signal = normalizeLifecycle(value)
    // Orca reports the replacement worker's readiness on a reopened send.
    // This is never a delivery acknowledgement by itself. delivery() still
    // requires a new dispatch and task on the follow-up receipt.
    if (key === 'state' && signal === 'ready' && plainRecord(owner) &&
        FOLLOW_UP_STATES.has(normalizeLifecycle(owner.delivery) ?? '')) return true
    return signal !== undefined && (SEND_SUCCESS_STATES.has(signal) ||
      (/(?:kind|stage|phase|type)$/i.test(key) && SEND_MODES.has(signal)))
  }
  // Array elements inherit the field name, so even a shared object inside a
  // nested code array must pass this check before the walker deduplicates it.
  if (/code$/i.test(key)) {
    if (value == null || value === '' || value === 0 || Array.isArray(value)) return true
    return typeof value === 'string' && SEND_SUCCESS_CODES.has(value.trim().toLowerCase())
  }
  if (!SEND_ERROR_FIELD.test(key) || value == null || value === false) return true
  if (typeof value === 'string') return !value.trim()
  if (Array.isArray(value)) return value.length === 0
  return typeof value === 'object' && Object.keys(value).length === 0
}

export function isUncertainSendText(text: string) {
  return /(?<![a-z0-9])(?:(?:outcome|send|stop|release)?unknown|uncertain|ambiguous|unsettled|e?timed?[_ -]?out|failed|error(?:ed)?|cancelled|canceled|aborted|rejected|unsent|undeliver(?:ed|able)|not[_ -]?(?:delivered|sent)|busy|conflict)(?![a-z0-9])/i.test(text)
}

function uncertainOutcome(report: Record<string,any>, send: boolean) {
  // A worker can legitimately report a settled failure. A send must establish
  // delivery across the entire envelope before rework can count it as reuse.
  const target = send ? report : [report.code,report.outcome]
  let found = false
  const complete = scanOrcaValues(target,(value,field) => {
    if (!send) {
      if (!field && typeof value === 'string' && /^(?:(?:outcome[_ -]?)?unknown|e?timed?[_ -]?out)$/i.test(value)) found = true
      return
    }
    if (found) return
    if (transportEvidence(value,field)) { found = true; return }
    if (SEND_METADATA.has(field)) return
    if (value === false && SEND_SUCCESS_FLAG.test(field)) found = true
    if (value === true && SEND_FAILURE_FLAG.test(field)) found = true
    if (typeof value !== 'string' || !SEND_OUTCOME_FIELD.test(field)) return
    const text = value.trim()
    // A message ID cannot overrule a conflicting sendStatus, nested delivery
    // diagnostic or transport failure, even when a result shadows the field.
    if (isUncertainSendText(text) || /(?<![a-z0-9])(?:denied|refused)(?![a-z0-9])/i.test(text) ||
        UNRESUMABLE_MESSAGE.test(text) || FAILURE_CODE.test(text) ||
        (/(?:reason|details?)$/i.test(field) && SYSTEM_ERROR.test(text))) found = true
  },send ? allowSendField : undefined,send)
  return !complete || found
}

function hasFailureDetail(key: string, value: unknown) {
  if (!/^(?:failed[_-]?stage$|failure)/i.test(key) || !value) return false
  if (typeof value === 'string') return Boolean(value.trim())
  if (Array.isArray(value)) return value.length > 0
  return !plainRecord(value) || Object.keys(value).length > 0
}

const START_FAILURE_TEXT = /dispatch preamble was not delivered|Antigravity lost track of its models|Antigravity couldn['’]t start/i

function receiptSignals(report: Record<string,any>, launch = false) {
  let rejected = false, followUp = false
  const complete = scanOrcaValues(report,(value,key,parent) => {
    if (launch && (key === 'stopReason' && value === 'start-failed' ||
        key === 'lastError' && typeof value === 'string' && START_FAILURE_TEXT.test(value))) rejected = true
    if ((/^(?:delivery[_-]?)?(?:refused|denied|rejected|failed)$/i.test(key) && value === true) ||
        (/^(?:ok|accepted|success|succeeded)$/i.test(key) && value === false)) rejected = true
    if (/code$/i.test(key) && typeof value === 'string' &&
        (prelaunchCode(value.trim()) || FAILED_LIFECYCLE.test(normalizeLifecycle(value)!))) rejected = true
    if (structuredOutcome(key,parent) &&
        FAILED_LIFECYCLE.test(normalizeLifecycle(value) ?? '')) rejected = true
    if (/^follow_?up$/i.test(key) && value != null && value !== false) {
      // A bare string cannot establish a replacement identity or prove reuse.
      if (value === true || plainRecord(value) || FOLLOW_UP_STATES.has(normalizeLifecycle(value) ?? '')) followUp = true
      else rejected = true
    }
    // Every field that accepts a follow-up status must also require its IDs.
    if (!sendStatusField(key,parent)) return
    const signal = normalizeLifecycle(value) ?? ''
    if (FAILED_LIFECYCLE.test(signal)) rejected = true
    if (FOLLOW_UP_STATES.has(signal)) followUp = true
  },(_owner,key,value) => !hasFailureDetail(key,value),true)
  return {rejected:!complete || rejected,followUp}
}

export function nativeId(value: unknown): value is string {
  return exactToken(value) && /^[a-zA-Z0-9_][\w.:-]*$/.test(value)
}

class WorkerIdentityError extends Error {}

// Collect every alias on the current worker. Never infer identity from history or echoed request data.
function workerIdentity(report: Record<string,any>, send = false, branches = WORKER_ENVELOPES) {
  const dispatches = new Set<string>(), tasks = new Set<string>()
  function add(set: Set<string>, value: unknown) {
    if (value === undefined) return
    if (!nativeId(value)) throw new WorkerIdentityError('Invalid worker identity')
    set.add(value)
  }
  visitWorkerRows(report,send,(row,field) => {
    add(dispatches,row.dispatchId)
    add(tasks,row.taskId)
    add(tasks,row.orcaTaskId)
    add(dispatches,row.dispatch_id)
    add(tasks,row.task_id)
    add(tasks,row.orca_task_id)
    if (field === 'dispatch' || field === 'projection' || (field === 'worker' && row.dispatch === undefined)) add(dispatches,row.id)
    if (field === 'task') add(tasks,row.id)
    // In a structured stage, worker, dispatch and task strings describe lifecycle
    // (e.g. dispatch: "completed"). Explicit ID fields still bind there.
    if (!OUTCOME_FIELDS.has(field)) {
      if (typeof row.worker === 'string') add(dispatches,row.worker)
      if (typeof row.dispatch === 'string') add(dispatches,row.dispatch)
      if (typeof row.task === 'string') add(tasks,row.task)
    }
  },branches)
  if (dispatches.size > 1 || tasks.size > 1) throw new WorkerIdentityError('Worker identity mismatch')
  const [dispatchId] = dispatches, [taskId] = tasks
  return {dispatchId,taskId}
}

export function checkWorkerIdentity(report: Record<string,any>, dispatchId: string, taskId?: string) {
  const current = workerIdentity(report)
  if ((current.dispatchId && current.dispatchId !== dispatchId) || (taskId && current.taskId && current.taskId !== taskId)) {
    throw new Error('Worker identity mismatch')
  }
}

export function transcriptSources(page: Record<string,any>) {
  const sources = new Set<Record<string,any>>()
  // The bounded scan includes shadowed outer fields from the real adapter.
  const complete = scanOrcaValues(page,value => {
    if (plainRecord(value)) sources.add(value)
  },(_owner,key) => key === 'result' || key === 'transcript' ? true : 'skip')
  if (!complete) throw new Error('Incomplete review transcript metadata')
  return sources
}

export function usableCursor(value: unknown): value is string {
  return typeof value === 'string' && !!value && !/^-|\s|[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}

// worker-read can contradict an earlier successful worker-show. Only inspect
// current worker metadata. Transcript messages can contain arbitrary examples
// and the terminal may still be live after a successful worker_done.
export function validReadMetadata(page: Record<string,any>) {
  return scanOrcaValues(page,()=>{},(owner,key,value,parent) => {
    if (READ_CONTENT.has(key)) return 'skip'
    const structured = structuredOutcome(key,parent)
    // A successful worker may still have a running terminal in the native
    // status summary. This exception never covers worker/dispatch liveness.
    const summary = parent === 'status' && plainRecord(owner) && owner.worker === 'succeeded' &&
      owner.terminal === 'running' && owner.liveness === 'live'
    if (summary && (key === 'terminal' || key === 'liveness')) return true
    if (key === 'activity' && value === 'unknown' && parent === 'stage' && plainRecord(owner) &&
        owner.worker === 'succeeded' && owner.dispatch === 'completed' && owner.detail === 'settled') return true
    if (key === 'liveness' && (plainRecord(value) ? value.verdict : value) !== 'exited') return false
    if (['active','running','live','unsettled'].includes(key) && value !== false ||
        ['settled','exited','released'].includes(key) && value !== true) return false
    if (hasFailureDetail(key,value) ||
        (value && /^(failed|refused|denied|rejected|timeout|timedOut)$/.test(key)) ||
        (value === false && /^(ok|success|succeeded)$/.test(key)) ||
        ((key === 'error' || key === 'errors') && (Array.isArray(value) ? value.length : value))) return false
    if (typeof value === 'string') {
      const lifecycle = LIFECYCLE_FIELDS.has(key) || structured
      if ((lifecycle || WORKER_DIAGNOSTIC.test(key)) && UNREPORTED_EXIT.test(value)) return false
      const signal = normalizeLifecycle(value)!
      if (lifecycle && (FAILED_LIFECYCLE.test(signal) || BLOCKED_SIGNALS.has(signal) || /^timed? ?out$/.test(signal))) return false
      if (key === 'worker' && signal === 'exited') return false
    }
    return WORKTREE_BRANCHES.has(key) || (structured && Array.isArray(value)) ||
      WORKER_DIAGNOSTIC.test(key) ? true : 'skip'
  },true)
}

export function delivery(report: Report, priorDispatch?: string) {
  if (!report || uncertainOutcome(report,true)) throw orcaError(report ?? {message:'Empty response'})
  const {rejected,followUp} = receiptSignals(report)
  if (rejected) throw orcaError(report)
  // Only delivery envelopes acknowledge a message. Worker metadata can
  // contradict its identity but cannot acknowledge a message on its own.
  let delivered = false
  const complete = scanOrcaValues(report,row => {
    if (!plainRecord(row)) return
    if (priorDispatch) {
      for (const key of ['recipient','to','target','followUpOf']) {
        if (!Object.hasOwn(row,key)) continue
        const address = row[key]
        if (typeof address !== 'string' || address.replace(/^dispatch:/i,'') !== priorDispatch) {
          throw new Error('Send recipient does not match the requested dispatch')
        }
      }
    }
    if (nativeId(row.messageId) || nativeId(row.message?.id)) delivered = true
  },(_owner,key,value) => DELIVERY_BRANCHES.has(key) ? !Array.isArray(value) : 'skip')
  if (!complete) throw new Error('Ambiguous send receipt identity')
  // Stop, release and other lifecycle metadata can contradict a receipt,
  // but cannot supply either half of a replacement worker's identity.
  const all = workerIdentity(report,true)
  const {dispatchId,taskId} = workerIdentity(report,true,DELIVERY_WORKERS)
  if (all.dispatchId !== dispatchId || all.taskId !== taskId) throw new Error('Ambiguous send receipt identity')
  const newDispatch = dispatchId && dispatchId !== priorDispatch
  if ((followUp || (priorDispatch && newDispatch)) && !(newDispatch && taskId)) {
    throw new Error('Ambiguous send receipt identity')
  }
  // Without a message ID, require a new follow-up worker and its native Task.
  // An echoed target alone only identifies the request.
  if (!delivered && !(newDispatch && taskId)) {
    throw new Error('Missing positive send delivery receipt')
  }
  return {dispatchId,taskId,followUp}
}

const transportLoss = /outcome[_ -]?unknown|timed?[_ -]?out|invalid orca response|econnreset|connection[_ -]?(?:reset|lost|closed)|epipe|broken pipe|socket hang up|transport channel closed|enobufs|unexpected eof/i

function transportFailure(text: string, launch = false) {
  return transportLoss.test(normalizeLifecycle(text)!) || text.split(/[^a-z0-9_]+/i).some(token =>
    // libuv lists UNKNOWN as an errno. Only outcome fields give it meaning.
    !/^unknown$/i.test(token) && isSystemErrorCode(token) &&
    // Missing or inaccessible executables can establish a definite non-launch.
    !(launch && /^(?:enoent|eacces)$/i.test(token)))
}

// Ignore literal request echoes and recognized worktree paths only. Objects
// under these keys can still contain independent transport diagnostics.
const REQUEST_TEXT = new Set(['argv','command','spec','taskTitle','goal','prompt','body','subject'])
const PATH_FIELDS = new Set(['cwd','path','worktreePath','workspacePath','worktree','workspace','worktreeSelector',
  'id','worktreeId','workspaceId'])
function transportEvidence(value: unknown, field: string, launch = false) {
  if (value === true) return transportLoss.test(normalizeLifecycle(field)!)
  if (typeof value !== 'string' || REQUEST_TEXT.has(field)) return false
  if (/code$/i.test(field) && /^(?:runtime[_ -]?unavailable|transport[_ -]?(?:error|lost|unavailable))$/i.test(value)) return true
  if (PATH_FIELDS.has(field) && selectorPath(value)) return false
  return transportFailure(value,launch)
}

// Positive launch evidence is normal on success but vetoes any retry after
// a refusal, even when the host has not supplied either worker ID yet.
function contradictsRefusal(key: string, value: unknown, parent: string) {
  if (value === true && /^(?:ok|success|succeeded|accepted|started|launched|spawned|active|running|live|exited)$/i.test(key)) return true
  if (!LIFECYCLE_FIELDS.has(key) && !structuredOutcome(key,parent)) return false
  const signal = normalizeLifecycle(value)
  return !!signal && (ACTIVE_SIGNALS.has(signal) ||
    /^(?:accepted|started|launched|spawned|succeeded|completed|settled|exited|reclaimable|released)$/.test(signal))
}

function launchIdentity(key: string, value: unknown) {
  return value != null && /^(?:dispatch|task|orcaTaskId|worker|dispatchId|taskId|workerId|terminal|terminalHandle)$/i.test(key.replace(/[_-]/g,''))
}

function terminalField(key: string, parent: string) {
  return /^terminal(?:[_-]?handle)?$/i.test(key) || parent === 'terminal' && (key === 'handle' || key === 'id')
}

function terminalClaim(key: string, value: unknown, parent: string) {
  if (key === 'terminal' && (value == null || plainRecord(value))) return false
  return key === 'terminalId' || key === 'terminal_id' || terminalField(key,parent)
}

const RESOURCE_FIELDS = new Set(['terminal','resource','terminalResource','terminal_resource'])
function resourceOwner(key: string, value: unknown, parent: string, dispatchId?: string, taskId?: string) {
  if (key === 'ownerDispatchId' || key === 'owner_dispatch_id') return nativeId(value) && value === dispatchId
  if (key === 'ownerTaskId' || key === 'owner_task_id') return nativeId(value) && value === taskId
  if (parent === 'owner') {
    if (['dispatchId','dispatch_id','dispatch','id'].includes(key)) return nativeId(value) && value === dispatchId
    if (['taskId','task_id','task'].includes(key)) return nativeId(value) && value === taskId
  }
  if (key === 'owner' && RESOURCE_FIELDS.has(parent)) return plainRecord(value) || nativeId(value) && value === dispatchId
  return true
}

// All deterministic refusals, including effort and helper fallbacks, must
// precede launch. A validation code cannot override a contradictory receipt.
function consistentRefusal(key: string, value: unknown, parent: string) {
  if (launchIdentity(key,value) || contradictsRefusal(key,value,parent) || workerCompletion(key,value,parent)) return false
  if (openSessionHint(key,value,parent)) return false
  if (consistentPreInput(key,value,parent,'refusal') === false) return false
  if (value == null) return true
  if (/^(?:residualResources|unsettled)$/i.test(key)) return value === false || Array.isArray(value) && !value.length
  if (/^(?:released|terminalReleased|terminalExited|terminalState|releaseState|liveness|activity)$/i.test(key.replace(/[_-]/g,''))) return false
  if (/^(?:state|status|outcome|lifecycle)$/i.test(key) || structuredOutcome(key,parent)) {
    return /^(?:validation|preflight|failed|error|errored|refused|denied|rejected)$/.test(normalizeLifecycle(value) ?? '')
  }
  return true
}

function uncertainStart(value: unknown, refusal = false) {
  let uncertain = false
  const complete = scanOrcaValues(value,(v,key,parent,inCleanup) => {
    if (cleanupUncertain(key,v,inCleanup) || cleanupFailureHint(key,v,parent) || cancellation(key,v,parent) ||
        diagnosticCancellation(key,v,parent) || !freshWorkerField(key,v,parent)) uncertain = true
    if ((key === 'signal' && v) || transportEvidence(v,key,true)) uncertain = true
    if (/(?:status|state|outcome|code|stage)$/i.test(key) && normalizeLifecycle(v) === 'unknown') uncertain = true
  },(owner,key,child,parent,cleanupResult) => {
    if (!refusal && confirmedCleanup(key,child,cleanupResult)) return 'skip'
    // Adapter-generated message and raw stdout duplicate the structured
    // payload, including request echoes. Still inspect stderr and real causes.
    if ((key === 'message' || key === 'stdout') && owner instanceof Error && getOuterEnvelope(owner)) return 'skip'
    return !refusal || consistentRefusal(key,child,parent)
  },true)
  return uncertain || !complete
}

const executionFlag = /^(?:started|executing|executed|inputAccepted|inputDelivered|delivered|turnObserved|sent|launched|spawned|accepted|recorded|queued|journaled|handedToTerminal)$/i
const START_BRANCHES = new Set([...WORKER_BRANCHES,'payload','error','data'])

// Receipt diagnostics may quote commands, but a request echo or a workspace
// path is not a statement about what the host did.
function receiptText(key: string, value: unknown, parent: string, includeCommands = false): value is string {
  if (typeof value !== 'string') return false
  if (key === 'lastAssistantMessage' || key === 'conversationName') return false
  if (PATH_FIELDS.has(key) && selectorPath(value)) return false
  return !REQUEST_TEXT.has(key) || parent === 'next' || WORKER_DIAGNOSTIC.test(parent) ||
    includeCommands && (key === 'command' || key === 'argv')
}

// An open terminal is expected before release. A failed cleanup operation
// vetoes recovery at every step, even if a sibling field claims success.
function cleanupFailureHint(key: string, value: unknown, parent: string) {
  if (!receiptText(key,value,parent)) return false
  const text = normalizeLifecycle(value)!
  return /\b(?:(?:failed|unable|failure)\s+to|could\s+not|couldn't|cannot|can't)\s+(?:release|clean\s+up)\b/.test(text) ||
    /\b(?:refused|denied|rejected)\s+(?:(?:the|to)\s+)?(?:release|clean\s+up|cleanup)\b/.test(text) ||
    /\b(?:release|cleanup)\s+(?:request\s+)?(?:(?:has\s+been|has|was|is)\s+)?(?:failed|failure|denied|refused|rejected|unconfirmed|unsuccessful)\b/.test(text) ||
    /\b(?:terminal|session)\s+(?:(?:was|is|has\s+been)\s+)?not\s+(?:released|closed|cleaned)\b/.test(text)
}

function openSessionHint(key: string, value: unknown, parent: string) {
  if (!receiptText(key,value,parent,true)) return false
  return /\bworker-release\b/i.test(value) ||
    /\b(?:session|terminal)\s+(?:(?:is|was|remains?|ha[sd]\s+been)\s+)?(?:left\s+)?(?:still\s+)?(?:open|running|active|live)\b/i.test(value)
}

// These fields can veto a failed start, never prove it. An unfamiliar value
// (including an object or array) is not evidence of non-delivery.
const NOT_DELIVERED = new Set(['not delivered','undelivered','not sent','unsent'])
const DELIVERY_PREFIX = /^(?:(?:message|input|preamble|prompt|turn)(?:delivery|handoff|execution)?|delivery|send|handoff|exec(?:ution)?)/
const NEGATIVE_DELIVERY_FLAG = /^(?:notdelivered|undelivered|notsent|unsent|failed|rejected)$/
const DELIVERY_OUTCOME = /^(?:result|verdict|code|status|state|outcome|lifecycle|kind|stage|phase|type)$/

function deliveryFlag(field: string, scoped: boolean) {
  // Check the full field too. Stripping "exec" would hide "executed".
  const name = field.replace(DELIVERY_PREFIX,'')
  return executionFlag.test(field) || scoped && (executionFlag.test(name) || CANCEL_SIGNAL.test(name) ||
    /^(?:ok|success|succeeded|completed|confirmed|acknowledged|verified|received)$/.test(name))
}

// Treat a nested send.result and a flat sendResult identically. Validate the
// whole field before the scanner flattens arrays or deduplicates shared values.
function consistentDelivery(key: string, value: unknown, parent: string): boolean | undefined {
  const field = eventName(key)
  const name = field.replace(DELIVERY_PREFIX,'')
  const scope = eventName(parent)
  const scoped = name !== field || DELIVERY_PREFIX.exec(scope)?.[0] === scope
  // A qualified delivery outcome is as authoritative as deliveryStatus.
  // Only the separate, unqualified delivery field can name the reopen route.
  if (field !== 'delivery' && !name && field.endsWith('delivery')) return NOT_DELIVERED.has(normalizeLifecycle(value) ?? '')
  if (!name && /(?:handoff|execution)$/.test(field) && !plainRecord(value)) return value === false
  // New positive flags in a delivery record cannot authorize cleanup. A
  // negative flag is only a veto exception, never proof of non-delivery.
  if (scoped && value === true && !NEGATIVE_DELIVERY_FLAG.test(name)) return false
  // Delivery and cancellation timestamps override absent or false flags.
  // Zero is a timestamp too. Null denotes no observation.
  const event = field.replace(/(?:at|timestamp|time)(?:ms)?$/,'')
  if (event !== field && value != null &&
      (CANCEL_SIGNAL.test(event) || deliveryFlag(event,scoped) || /(?:delivery|handoff|execution)$/.test(event))) return false
  if (deliveryFlag(field,scoped)) return value === false
  if (scoped && DELIVERY_OUTCOME.test(name)) return NOT_DELIVERED.has(normalizeLifecycle(value) ?? '')
  if (field === 'send' && !plainRecord(value)) return NOT_DELIVERED.has(normalizeLifecycle(value) ?? '')
  if (field === 'messageid' || parent === 'message' && field === 'id') return value == null
  return undefined
}

// Only bridge affirmative words so "preamble was not delivered" stays negative.
const INPUT_OBJECT = '(?:input|message|preamble|prompt|turn)'
const INPUT_PROGRESS = '(?:started|began|begun)\\s+(?:to\\s+(?:execute|process)|executing|processing)'
const INPUT_ACTION = '(?:accepted|delivered|received|sent|observed|queued|recorded|executed|executing|processed|processing|' + INPUT_PROGRESS + ')'
const ACTIVE_DELIVERY = new RegExp(
  '(?:^|\\b(?:worker|agent|host|terminal|session|orca)\\s+)(?:(?:has|had|is|was|already|successfully)\\s+){0,3}' +
  INPUT_ACTION + '\\s+(?:(?:the|your|a|an|dispatch|worker)\\s+){0,2}' + INPUT_OBJECT + '\\b')
const PASSIVE_DELIVERY = new RegExp(
  '\\b' + INPUT_OBJECT + '\\s+(?:(?:was|is|has|had|been|already|successfully)\\s+){0,4}' + INPUT_ACTION + '\\b')
const DELIVERY_CONFIRMATION = new RegExp(
  '\\b(?:delivery|handoff|execution)(?:\\s+of\\s+(?:(?:the|your|dispatch|worker)\\s+){0,2}' + INPUT_OBJECT + ')?' +
  '(?:\\s*[:=]\\s*|\\s+)(?:(?:was|is|has|had|been|already|successfully)\\s+){0,4}' +
  '(?:confirmed|verified|acknowledged|successful|success|succeeded|complete|completed|started|began|in progress|accepted)\\b')

// Host diagnostics can use arbitrary field names. Ignore request echoes and
// workspace paths, but inspect instructions and diagnostic text even in argv.
function contradictsPreInput(key: string, value: unknown, parent: string) {
  if (!receiptText(key,value,parent)) return false
  const signal = normalizeLifecycle(value)!
  if (/\b(?:cancel(?:led|ed|lation)?|abort(?:ed)?|interrupted)\b/.test(signal)) return true
  if (/\bhanded\s+to\s+(?:the\s+)?terminal\b/.test(signal) ||
      ACTIVE_DELIVERY.test(signal) || PASSIVE_DELIVERY.test(signal) || DELIVERY_CONFIRMATION.test(signal)) return true
  const token = eventName(signal.replace(/\s/g,''))
  // SEND_SUCCESS_STATES includes all follow-up states.
  return deliveryFlag(token,DELIVERY_PREFIX.test(token)) || ACTIVE_SIGNALS.has(signal) || SEND_SUCCESS_STATES.has(signal) ||
    CANCEL_SIGNAL.test(token) && token !== 'stopped'
}

// A successful release describes the cleanup RPC, not the worker's failure.
// Apply the same worker vetoes to every receipt, including that RPC.
function consistentPreInput(key: string, value: unknown, parent: string, step: 'refusal' | 'start' | 'reopen'): boolean | undefined {
  const field = key.replace(/[_-]/g,'').toLowerCase()
  if (field === 'settled') return value === true
  const delivery = consistentDelivery(field,value,parent)
  if (delivery !== undefined) return delivery
  if (field === 'failedstage' || field === 'stage' || field === 'phase') {
    return step === 'refusal' ? value === 'validation' || value === 'preflight' : value === 'dispatch_input'
  }
  if (field === 'failurekind') return value === 'startFailed'
  if (field === 'stopreason') return value === 'start-failed'
  if (field === 'delivery') return value === 'reopened' ? step === 'reopen' : NOT_DELIVERED.has(normalizeLifecycle(value) ?? '')
  if (contradictsPreInput(key,value,parent)) return false
  return undefined
}

// The initial failure and each worker-show must describe the same point in
// the dispatch lifecycle. Only a clean failure or the post-release read can
// report a closed terminal. Keep cleanup RPC outcomes separate from the worker.
function preInputField(owner: object, key: string, value: unknown, parent: string, cleanupResult: boolean,
  step: 'clean' | 'residual' | 'reopen' | 'before-release' | 'after-release'): boolean | 'skip' {
  // orcaError serializes the entire payload into Error.message. Inspect the
  // original fields and stderr instead, so e.g. aborted:false stays negative.
  if ((key === 'message' || key === 'stdout') && owner instanceof Error && getOuterEnvelope(owner) && Object.hasOwn(owner,'payload')) return 'skip'
  const closed = step === 'clean' || step === 'after-release'
  if (closed && openSessionHint(key,value,parent)) return false
  if (step === 'before-release' && value === 'live' && (key === 'liveness' || parent === 'liveness' && key === 'verdict')) return true
  if (confirmedCleanup(key,value,cleanupResult)) return closed ? 'skip' : false
  const decision = consistentPreInput(key,value,parent,step === 'clean' || step === 'residual' ? 'start' : 'reopen')
  if (decision !== undefined) return decision
  if (!closed) {
    // A residual send cannot already claim closure. Only the independent
    // pre-release read may describe the live terminal awaiting cleanup.
    if (['live','exited','terminalState','liveness'].includes(key)) return step === 'before-release'
    if (key === 'releaseState') return parent === 'resource' && value === 'not_requested'
    if (/^(?:release|released|terminalReleased|terminalExited)$/i.test(key.replace(/[_-]/g,''))) return false
  }
  // orcaError adds an undefined outcome when the host omitted that field.
  if (key === 'outcome' && value === undefined && owner instanceof Error && getOuterEnvelope(owner)) return true
  if (key === 'activity') return value === 'idle' || closed && value === 'exited'
  if (SEND_STATUS_FIELD.test(key) || structuredOutcome(key,parent)) {
    const signal = normalizeLifecycle(value)
    return signal === 'failed' || signal === 'error' || signal === 'errored' || signal === 'start failed' ||
      signal === 'startfailed' || closed && (signal === 'exited' || signal === 'released')
  }
  return true
}

// Only the current launch can establish a pre-input failure. Echoed requests
// and history cannot authorize a retry, but any contradictory signal vetoes it.
export function isRetryableStartFailed(payload: unknown) {
  if (!payload || typeof payload !== 'object' || uncertainStart(payload)) return false
  let marker = false, failed = false, exited = false, released = false
  let dispatchInput = false, notStarted = false
  const scoped = scanOrcaValues(payload,(value,key,parent) => {
    const explicit = key === 'failedStage' && value === 'dispatch_input' ||
      key === 'failureKind' && value === 'startFailed' || key === 'stopReason' && value === 'start-failed'
    if (explicit || key === 'stage' && value === 'dispatch_input' ||
        ['message','error','lastError','reason','details'].includes(key) && typeof value === 'string' && START_FAILURE_TEXT.test(value)) marker = true
    if (explicit || negativeWorkerFlag(key,value) || key === 'ok' && value === false ||
        key === 'lastError' && typeof value === 'string' && START_FAILURE_TEXT.test(value) ||
        key === 'error' && (plainRecord(value) || typeof value === 'string' && value.trim()) ||
        OUTCOME_FIELDS.has(key) && /^(failed|errored|error)$/.test(normalizeLifecycle(value) ?? '')) failed = true
    if (key === 'started' && value === false) notStarted = true
    if ((key === 'stage' || key === 'failedStage') && value === 'dispatch_input') dispatchInput = true
    if (key === 'liveness' && value === 'exited' || parent === 'liveness' && key === 'verdict' && value === 'exited' ||
        key === 'exited' && value === true) exited = true
    if (key === 'terminalState' && value === 'released' || key === 'released' && value === true) released = true
  },(owner,key,value) => {
    if (owner instanceof Error && key === 'message' && getOuterEnvelope(owner)) return 'skip'
    return value && typeof value === 'object' && !START_BRANCHES.has(key) ? 'skip' : true
  },true)
  if (!scoped || !marker || !failed || notStarted && !dispatchInput) return false
  let terminal: string | undefined
  return scanOrcaValues(payload,()=>{},(owner,key,value,parent,cleanupResult) => {
    // Hidden identities can require proof, never supply it. Only the scoped
    // launch above can establish dispatch_input, release and exit.
    if (launchIdentity(key,value) && !(dispatchInput && released && exited)) return false
    // A structured terminal may describe cleanup. Its nested handle or ID,
    // like any scalar handle in any wrapper, must name the same terminal.
    if (terminalField(key,parent) && !(key === 'terminal' && plainRecord(value))) {
      if (!exactToken(value) || terminal !== undefined && value !== terminal) return false
      terminal = value
    }
    const decision = preInputField(owner,key,value,parent,cleanupResult,'clean')
    if (decision !== true) return decision
    if (workerCompletion(key,value,parent)) return false
    if (key === 'liveness') return value === 'exited' || plainRecord(value) && value.verdict === 'exited'
    if (value == null) return true
    if (/^(?:exited|released)$/.test(key)) return value === true
    if (key === 'terminalState') return value === 'released'
    if (CLEANUP_OPERATIONS.has(key) && cleanupRefused([{[key]:value}])) return false
    if (/^(?:unsettled|residualResources)$/i.test(key)) {
      return value === false || Array.isArray(value) && !value.length
    }
    const signal = normalizeLifecycle(value) ?? ''
    if (LIFECYCLE_FIELDS.has(key) || structuredOutcome(key,parent) || sendStatusField(key,parent)) {
      if (BLOCKED_SIGNALS.has(signal) || /^(?:cancelled|canceled|stopped)$/.test(signal)) return false
      if (signal === 'exited' || signal === 'released') return true
    }
    return !contradictsRefusal(key,value,parent)
  },true)
}

export function isReleasableStartFailed(payload: unknown) {
  return !!residualTerminal(payload)
}

function residualTerminal(payload: unknown, reopen = false) {
  if (!payload || typeof payload !== 'object' || uncertainStart(payload)) return false
  let identity: {dispatchId?:string; taskId?:string}
  try { identity = workerIdentity(payload as Record<string,any>,false,new Set([...WORKER_ENVELOPES,...ERROR_WRAPPERS])) }
  catch { return false }
  if (!nativeId(identity.dispatchId) || !nativeId(identity.taskId)) return false
  let okFalse = false, failedState = false, failedStageDispatchInput = false, hasStartError = false, invalidShape = false
  const terminals = new Set<string>()
  const residualLists: unknown[][] = []
  const scoped = scanOrcaValues(payload,(value,key) => {
    if (key === 'ok' && value === false) okFalse = true
    if (key === 'state' && normalizeLifecycle(value) === 'failed') failedState = true
    if (key === 'failedStage' && value === 'dispatch_input') failedStageDispatchInput = true
    if ((key === 'lastError' || reopen && ['message','reason','error'].includes(key)) &&
        typeof value === 'string' && START_FAILURE_TEXT.test(value)) hasStartError = true
    if (key === 'terminal') {
      if (exactToken(value)) terminals.add(value)
      else invalidShape = true
    }
  },(owner,key,value) => {
    if (owner instanceof Error && key === 'message' && getOuterEnvelope(owner)) return 'skip'
    if (!Array.isArray(owner) && key === 'residualResources') {
      if (!Array.isArray(value) || !value.length) { invalidShape = true; return false }
      residualLists.push(value)
      return 'skip'
    }
    return value && typeof value === 'object' && !START_BRANCHES.has(key) ? 'skip' : true
  },true)
  if (!scoped || invalidShape || !okFalse || !failedState || !failedStageDispatchInput || !hasStartError ||
      terminals.size !== 1 || (!reopen && !residualLists.length)) return false
  const [terminal] = terminals
  const expectedResidual = 'terminal ' + terminal
  if (residualLists.some(list => list.some(item => item !== expectedResidual))) return false
  const consistent = scanOrcaValues(payload,()=>{},(owner,key,value,parent,cleanupResult) => {
    if (terminalField(key,parent) && value !== terminal) return false
    const decision = preInputField(owner,key,value,parent,cleanupResult,reopen ? 'reopen' : 'residual')
    if (decision !== true) return decision
    if (reopen && (key === 'state' || key === 'status') && value !== 'failed') return false
    if (workerCompletion(key,value,parent)) return false
    if (value == null) return true
    if (CLEANUP_OPERATIONS.has(key) && cleanupRefused([{[key]:value}])) return false
    if (key === 'unsettled') {
      return value === false || (Array.isArray(value) && !value.length)
    }
    if (key === 'residualResources') {
      if (Array.isArray(owner)) return value === expectedResidual
      return Array.isArray(value) && value.length > 0 && value.every(item => item === expectedResidual)
    }
    const signal = normalizeLifecycle(value) ?? ''
    if (LIFECYCLE_FIELDS.has(key) || structuredOutcome(key,parent) || sendStatusField(key,parent)) {
      if (BLOCKED_SIGNALS.has(signal) || /^(?:cancelled|canceled|stopped)$/.test(signal)) return false
      if (signal === 'exited' || signal === 'released') return true
    }
    return !contradictsRefusal(key,value,parent)
  },true)
  return consistent && terminal
}

function confirmedDispatchInputFailedShow(show: Report, terminal: string,
  step: 'clean' | 'before-release' | 'after-release' = 'clean') {
  if (!show || uncertainStart(show)) return false
  const beforeRelease = step === 'before-release'
  // The failed dispatch must already be safe to reclaim. Its terminal can
  // still be live (exited:false) on the read immediately before release.
  if (beforeRelease && evidence(show,'before-release').unsafe) return false
  const rows = workerRows(show)
  if (!rows.some(row => row.state === 'failed') || !rows.some(row => row.terminal === terminal) ||
      !rows.some(row => row.stage === 'dispatch_input' || row.failedStage === 'dispatch_input')) return false
  if (!beforeRelease && (!retryConfirmed(show) || !rows.some(row => row.terminalState === 'released') ||
      !rows.some(row => row.liveness === 'exited' || row.liveness?.verdict === 'exited'))) return false
  return scanOrcaValues(show,()=>{},(owner,key,value,parent,cleanupResult) => {
    if (terminalField(key,parent) && value !== terminal) return false
    const decision = preInputField(owner,key,value,parent,cleanupResult,step)
    if (decision !== true) return decision
    if (key === 'released') return !beforeRelease && value === true
    if (key === 'exited') return beforeRelease ? value === false : value === true
    if (key === 'live') return value === beforeRelease
    if (key === 'residualResources' && !Array.isArray(owner)) {
      return value == null || Array.isArray(value) && value.every(item => beforeRelease && item === 'terminal ' + terminal)
    }
    if (workerCompletion(key,value,parent) || cancellation(key,value,parent)) return false
    if (key === 'state' || key === 'status') return value === 'failed' || !beforeRelease && value === 'exited'
    if (key === 'terminalState') return beforeRelease ? value === 'reclaimable' : value === 'released'
    if (key === 'liveness') return (plainRecord(value) ? value.verdict : value) === (beforeRelease ? 'live' : 'exited')
    if (key === 'active' || key === 'running' || key === 'unsettled') return value === false
    return true
  },true)
}

// A rejected send can leave a new terminal behind. Its identity must be
// independently confirmed before release. Never retry the send automatically.
export function recoverReopenedStart(call: Adapter, failure: unknown,
  dev: {id:string; cwd:string; worktree:string; dispatchId:string; orcaTaskId:string},
  verify: (dispatchId:string,taskId:string) => void) {
  const failedTerminal = residualTerminal(failure,true)
  if (!failedTerminal) return
  const terminal = failedTerminal
  const report = failure as Record<string,any>
  const branches = new Set([...WORKER_ENVELOPES,...ERROR_WRAPPERS])
  const rows: Record<string,any>[] = []
  visitWorkerRows(report,true,row => rows.push(row),branches)
  if (!rows.some(row => row.delivery === 'reopened') || !rows.some(row => row.followUpOf === dev.dispatchId)) return
  const observed: unknown[] = [failure]
  try {
    const {dispatchId,taskId} = workerIdentity(report,true,branches)
    if (!nativeId(dispatchId) || !nativeId(taskId) || dispatchId === taskId ||
        [dev.orcaTaskId,dev.dispatchId].some(id => id === dispatchId || id === taskId)) {
      throw new Error('Reopened worker did not supply fresh IDs')
    }
    const tree = collectWorktrees(rows)
    checkWorkerWorktree(tree,dev,'Reopened worker',true)
    const worktreeId = tree.ids.values().next().value
    function validate(source: Record<string,any>, operation: string) {
      const valid = scanOrcaValues(source,()=>{},(_owner,key,value,parent) => {
        if (key === 'followUpOf') return value === dev.dispatchId
        if (key === 'delivery') return value === 'reopened'
        if (key === 'recipient' || key === 'to' || key === 'target') return value === dev.dispatchId || value === 'dispatch:' + dev.dispatchId
        if (key === 'messageId' || key === 'id' && parent === 'message') return value == null
        if (key === 'sent' || key === 'recorded' || key === 'accepted') return value === false
        if (key === 'dispatchId') return value === dispatchId
        if (key === 'taskId' || key === 'orcaTaskId') return value === taskId
        if (key === 'terminal') return value === terminal
        return true
      },true)
      if (!valid) throw new Error(operation + ' contradicted the failed reopen')
    }
    validate(report,'Send')
    const worker = {dispatchId,orcaTaskId:taskId,cwd:dev.cwd}
    function confirm(show: Record<string,any>, beforeRelease: boolean) {
      validate(show,'Worker-show')
      const identity = workerIdentity(show)
      if (identity.dispatchId !== dispatchId || identity.taskId !== taskId ||
          beforeRelease && !workerRows(show).some(row => row.followUpOf === dev.dispatchId) ||
          !confirmedDispatchInputFailedShow(show,terminal,beforeRelease ? 'before-release' : 'after-release')) {
        throw new Error('Worker-show did not confirm the failed reopen for ' + worker.dispatchId)
      }
      checkWorkerWorktree(workerWorktree(show),worktreeId ? {...dev,worktree:'id:' + worktreeId} : dev,'Worker-show',true)
    }
    verify(dispatchId,taskId)
    const preShow = showWorker(call,worker)
    observed.push(preShow)
    confirm(preShow,true)
    verify(dispatchId,taskId)
    const releaseReply = call(['worker-release','--dispatch',dispatchId],dev.cwd)
    observed.push(releaseReply)
    const released = requireRelease(releaseReply,worker,terminal,'reopen')
    validate(released,'Worker-release')
    checkWorkerWorktree(workerWorktree(released),worktreeId ? {...dev,worktree:'id:' + worktreeId} : dev,'Worker-release')
    const postShow = showWorker(call,worker)
    observed.push(postShow)
    confirm(postShow,false)
    verify(dispatchId,taskId)
    throw new ConfirmedStartFailure({dispatchId,taskId,attempts:1,released:true,
      detail:'Reopened session did not receive input. Retry with orca-wf rework ' + dev.id + ' --fresh --feedback <feedback>'},
      {cause:failure})
  } catch (err) {
    if (err instanceof ConfirmedStartFailure) throw err
    const causes = [...observed,...(err !== failure ? [err] : [])]
    const paths = sendRecoveryPaths(undefined,causes)
    const message = err instanceof Error ? err.message : String(err)
    throw Object.assign(new Error(message,{cause:causes.length === 1 ? causes[0] : causes}),{paths})
  }
}

export function checked(report: Report, operation?: string, priorDispatch?: string) {
  const send = operation === 'send'
  const emptyGateError = operation === 'gate-resolve' && Array.isArray(report?.error) && !report.error.length
  if (!report || report.ok === false || (!send && ((report.error && !emptyGateError) || uncertainOutcome(report,false)))) {
    throw orcaError(report ?? {message:'Empty response'})
  }
  if ((operation === 'worker-start' || (!operation && (report.dispatchId || report.dispatch))) &&
      receiptSignals(report,true).rejected) throw orcaError(report)
  if (operation === 'worker-start' && uncertainStart(report)) throw orcaError(report)
  if (send) delivery(report,priorDispatch)
  return report
}

export class WorkerShowError extends Error {}

export function showWorker(call: Adapter, worker: {dispatchId:string; cwd:string; orcaTaskId?:string}, timing?: RetryTiming, detail?: 'full') {
  let report: Report | undefined
  try {
    const args = ['worker-show','--dispatch',worker.dispatchId]
    if (detail === 'full') args.push('--full')
    report = call(args,worker.cwd,timing)
    checked(report,'worker-show')
    checkWorkerIdentity(report,worker.dispatchId,worker.orcaTaskId)
    if (evidence(report).invalid) throw new Error(errorMessage(report))
    return report
  } catch (error) {
    throw new WorkerShowError('Orca worker-show failed for ' + worker.dispatchId + ': ' + String(error),
      {cause:report !== undefined ? [report,error] : error})
  }
}

// Recovery needs stronger evidence than a verdict read. Never borrow identity,
// lineage, exit or release from a request echo, history or the outer envelope.
function currentResult(report: Record<string,any>) {
  const row = getRawResult(report) ?? (Object.hasOwn(report,'result') ? report.result : report)
  if (!plainRecord(row)) throw new Error('Invalid worker recovery result')
  return row
}

type ReceiptPhase = 'launch' | 'poll' | 'read' | 'retry' | 'replace' | 'live' | 'closed' | 'reclaim' | 'stop' | 'release'
type ReceiptTarget = {dispatchId?:string; orcaTaskId?:string; cwd?:string; worktree?:string; role?:string; writable?:string[]}

// Omission carries no information. In particular, an explicit null predecessor
// is a claim about lineage and must survive a later page that omits the field.
function receiptIdentity(report: unknown, transcript: boolean, reviewer?: ReceiptTarget, helperExit = false) {
  let runId: string | undefined, terminalId: string | undefined, previous: string | null | undefined
  const valid = scanOrcaValues(report,()=>{},(_owner,key,value,parent)=>{
    if (transcript && (READ_CONTENT.has(key) || key === 'transcript' && Array.isArray(value))) return 'skip'
    if (helperExit && key === 'history') return 'skip'
    if (key === 'runId' || key === 'run_id') {
      if (!nativeId(value) || runId !== undefined && runId !== value) return false
      runId = value
    }
    if (terminalClaim(key,value,parent) && !(key === 'terminal' && OUTCOME_FIELDS.has(parent))) {
      if (!exactToken(value) || terminalId !== undefined && terminalId !== value) return false
      terminalId = value
    }
    if (reviewer && !resourceOwner(key,value,parent,reviewer.dispatchId,reviewer.orcaTaskId)) return false
    if (reviewer && /^follow_?up_?of$/i.test(key)) {
      if (value !== null && !nativeId(value) || previous !== undefined && previous !== value) return false
      previous = value
    }
    return true
  },true)
  if (!valid) throw new Error('Worker ownership, identity or lifecycle is unverifiable')
  return {runId,terminalId,previous}
}

// All authority-changing paths use the same distinction between a worker
// binding and claims that can only veto it. Never inspect transcript content
// as host metadata. A successful scan does not by itself prove settlement.
export function verifyWorkerReceipt(report: Record<string,any>, target: ReceiptTarget, phase: ReceiptPhase,
  options: {terminalId?:string; ownerId?:string; transferred?:object; failedProcess?:object} = {}) {
  const row = currentResult(report)
  // Only a read-only helper failure may split process diagnostics under
  // result.worker and settlement at the root. It cannot authorize success.
  const helperExit = phase === 'poll' && target.role === 'sub-helper' && target.writable?.length === 0 && workerFailureExit(report)
  const tree = helperExit ? collectWorktrees([report,...workerRows(report)]) : currentWorkerWorktree(report)
  const claims = workerWorktree(report)
  const recovery = phase === 'closed' || phase === 'live' || phase === 'reclaim'
  const command = phase === 'stop' || phase === 'release'
  // A launch can omit workspace metadata. Only a current worker-show can
  // establish the positive binding required for lifecycle decisions.
  const requireCurrent = !command && phase !== 'read' && phase !== 'launch'
  const claimed = !!(claims.ids.size || claims.paths.size)
  if (target.cwd && target.worktree) {
    const scope = {cwd:target.cwd,worktree:target.worktree}
    checkWorkerWorktree(claims,scope,'Worker-show')
    if (requireCurrent) checkWorkerWorktree(tree,scope,'Worker-show',recovery || claimed)
  }
  if (claims.invalid || claims.ids.size > 1 || requireCurrent && claimed &&
      (!tree.paths.size && !tree.ids.size || claims.ids.size > tree.ids.size)) {
    throw new Error('Worker worktree mismatch or missing current binding')
  }
  const observing = phase === 'launch' || phase === 'poll' || phase === 'read'
  const identity = receiptIdentity(report,phase === 'read',observing && target.role === 'review' ? target : undefined,!!helperExit)
  const {runId,previous,terminalId = options.terminalId} = identity
  if ((options.terminalId !== undefined || recovery || phase === 'stop') && terminalId !== options.terminalId) {
    throw new Error('Worker ownership, command exit or lifecycle is unverifiable')
  }
  const sources = phase === 'read' ? transcriptSources(report) : undefined
  const canContinue = sources && [...sources].some(s=>usableCursor(s.nextCursor) || usableCursor(s.cursor))
  const rows = workerRows(report)
  const reclaimable = phase === 'reclaim' || phase === 'replace' || phase === 'poll' && rows.some(r=>r.terminalState === 'reclaimable')
  const live = phase === 'live' || reclaimable || phase === 'poll' && rows.some(r=>r.liveness === 'live' || r.liveness?.verdict === 'live')
  const released = phase === 'closed' || command || phase === 'retry' || phase === 'read' ||
    phase === 'poll' && !reclaimable && rows.some(r=>r.terminalState === 'released' || r.liveness === 'exited' ||
      r.liveness?.verdict === 'exited' || r.stage === 'settled' || r.state === 'succeeded' || r.outcome === 'succeeded')
  const valid = scanOrcaValues(report,()=>{},(owner,key,value,parent,cleanupResult)=>{
    if (phase === 'read' && READ_CONTENT.has(key)) return 'skip'
    if (helperExit && key === 'history') return 'skip'
    // The one process failure that can be retired is a superseded reviewer.
    // Its own worker.exitCode cannot excuse a failing RPC or cleanup command.
    if (/^exit[_-]?code$/i.test(key) && value != null && value !== 0) {
      if (helperExit && key === 'exitCode' && value === helperExit &&
          (owner === row || ['worker','terminal','settlement'].includes(parent))) return true
      return key === 'exitCode' && parent === 'worker' && owner === options.failedProcess && owner === row.worker && value === 1
    }
    if (key === 'ok' && value === false || key === 'signal' && value != null && value !== '') return false
    if (phase === 'live' && (plainRecord(value) && claimsRelease(value) ||
        typeof value === 'string' && RELEASED.test(value) && (CLEANUP_FIELD.test(key) || LIFECYCLE_FIELDS.has(key)))) return false
    if (!resourceOwner(key,value,parent,options.ownerId ?? target.dispatchId,target.orcaTaskId)) return false
    if (observing && RESOURCE_FIELDS.has(parent)) {
      if (key === 'dispatchId' || key === 'dispatch_id') return value === target.dispatchId
      if (['taskId','task_id','orcaTaskId','orca_task_id'].includes(key)) return value === target.orcaTaskId
    }
    // Only explicit chain recovery and stop verify a successor directly.
    if (!recovery && phase !== 'stop' && SUCCESSOR_FIELD.test(key) && value != null) return false
    const resource = RESOURCE_FIELDS.has(parent)
    const field = key.replace(/[_-]/g,'').toLowerCase()
    if ((observing || phase === 'release') && field === 'residualresources' && value != null && (!Array.isArray(value) || value.length)) return false
    // Only transcript pagination can explain hasMore. Never ignore an
    // incomplete worker receipt hidden inside unrelated host metadata.
    if (phase === 'read' && field === 'hasmore') {
      return value === false || value === true && !!canContinue && sources!.has(owner) && /^has[_-]?more$/i.test(key)
    }
    if (phase === 'read' && (!freshWorkerField(key,value,parent) || transportEvidence(value,key))) return false
    if (phase === 'live' && (field === 'live' || field === 'running' || field === 'active')) return value === true
    if (released && field === 'released' && value !== true) return false
    if (live && (field === 'alreadyreleased' || field === 'released' || field === 'exited')) return value === false
    if (live && field === 'settled' && !reclaimable) return value === false
    if (live && (field === 'releasestate' || field === 'releasestatus')) return value === 'not_requested'
    if (live && field === 'terminalstate') return value === (reclaimable ? 'reclaimable' : 'active')
    if ((resource && (field === 'state' || field === 'status')) || field === 'ownershipstate') {
      if (live) return value === 'owned' || value === 'active' || reclaimable && value === 'reclaimable'
      if (released) {
        if (parent === 'terminal' && phase === 'retry' && confirmedCleanup(key,value,cleanupResult)) return true
        return owner === options.transferred ? value === 'transferred' : value === 'released'
      }
    }
    if (released && ['releasestate','releasestatus','terminalstate'].includes(field)) {
      return value === 'released' || phase === 'release' && typeof value === 'string' && RELEASED.test(value) ||
        field === 'terminalstate' && owner === options.transferred && value === null
    }
    return true
  },true)
  if (!valid) throw new Error((phase === 'poll' ? 'Worker is not settled yet. ' : '') +
    'Worker ownership, command exit or lifecycle is unverifiable')
  return {tree,claims,runId,terminalId,previous}
}

// These claims can only veto a decision. They never prove settlement or
// substitute for a missing current worktree, exit, or release receipt.
export function reviewerBinding(report: Record<string,any>, review: {
  dispatchId:string; orcaTaskId:string; cwd:string; worktree:string; role:string; previousDispatchIds?:string[]
}, transcript: boolean) {
  const {dispatchId,taskId} = workerIdentity(report,false,WORKTREE_BRANCHES)
  if (dispatchId && dispatchId !== review.dispatchId || taskId && taskId !== review.orcaTaskId) {
    throw new WorkerIdentityError('Reviewer identity mismatch')
  }
  const {runId,terminalId,previous} = receiptIdentity(report,transcript,review)
  if (previous != null && previous !== review.previousDispatchIds?.at(-1)) throw new Error('Reviewer identity mismatch')
  const claims = workerWorktree(report)
  checkWorkerWorktree(claims,review,'Reviewer')
  const tree = claims.ids.values().next().value
  // The local selector already pins its ID and any embedded path. Record
  // only additional evidence supplied by the host.
  const path = selectorPath(review.worktree)
  if (path) claims.paths.delete(workspaceKey(path))
  return {...runId && {runId},...terminalId && {terminalId},...previous !== undefined && {previous},
    ...tree && review.worktree !== 'id:' + tree && {worktreeId:tree},
    ...claims.paths.size && {paths:[...claims.paths.keys()].sort()}}
}

// Retain even rejected identities as vetoes. Never promote hints to a target
// for an Orca action, or use them as evidence of closure.
export function recoveryHints(...reports: unknown[]) {
  return collectRecoveryHints(reports,false)
}

export function workerReadHints(report: unknown, dispatchId: string, transcript: boolean) {
  return collectRecoveryHints([report],transcript,dispatchId)
}

const SUCCESSOR_FIELD = /^(?:followed_?by|handed_?on_?to)$/i
// transcript.worker is host metadata. Message bodies and tool output are not,
// even when an RPC error also renders the entire page in Error.message.
const READ_CONTENT = new Set(['messages','blocks','content','tool','toolInput','toolOutput','toolResult',
  'tool_input','tool_output','tool_result','stdout'])

function collectRecoveryHints(reports: unknown[], transcript: boolean, dispatchId?: string) {
  const dispatches = new Set<string>()
  const bindings: [string,string][] = []
  let cancelled = false, ambiguous = false
  const complete = scanOrcaValues(reports,()=>{},(owner,key,value,parent,cleanupResult)=>{
    if (transcript && (READ_CONTENT.has(key) || key === 'message' && owner instanceof Error &&
        (getOuterEnvelope(owner) || typeof value === 'string' && /^\s*\{/.test(value)))) return 'skip'
    if (!confirmedCleanup(key,value,cleanupResult) && !(value === 'stopped' && ['state','liveness'].includes(key)) &&
        (cancellation(key,value,parent) || diagnosticCancellation(key,value,parent))) cancelled = true
    // A wrong page ID is rejected by checkWorkerIdentity. Explicit links and
    // resource owners are independent evidence that another worker may exist.
    const successor = SUCCESSOR_FIELD.test(key) || SUCCESSOR_FIELD.test(parent)
    if (transcript && !successor && !/^owner_?dispatch_?id$/i.test(key) &&
        !RESOURCE_FIELDS.has(parent) && parent !== 'owner') return true
    if (SUCCESSOR_FIELD.test(key) && value != null && !nativeId(value) &&
        !(plainRecord(value) && [value.id,value.dispatchId,value.dispatch_id].some(nativeId))) ambiguous = true
    if (nativeId(value)) {
      if (value === dispatchId && (SUCCESSOR_FIELD.test(key) ||
          SUCCESSOR_FIELD.test(parent) && ['id','dispatchId','dispatch_id'].includes(key))) ambiguous = true
      if (SUCCESSOR_FIELD.test(key) ||
          key === 'owner' && RESOURCE_FIELDS.has(parent) ||
          (key === 'worker' || key === 'dispatch') && !OUTCOME_FIELDS.has(parent)) {
        dispatches.add(value)
      } else if (/^(?:owner_?)?dispatch_?id$/i.test(key) ||
          key === 'id' && (SUCCESSOR_FIELD.test(parent) || ['worker','dispatch','projection','owner'].includes(parent))) {
        dispatches.add(value)
        const row = owner as Record<string,unknown>
        const tasks = /^owner/i.test(key) ? [row.ownerTaskId,row.owner_task_id] : [row.taskId,row.task_id,row.orcaTaskId,row.orca_task_id]
        for (const task of new Set(tasks)) if (nativeId(task)) bindings.push([value,task])
      }
    }
    return true
  },true)
  return {dispatches:[...dispatches],bindings,cancelled,complete:complete && !ambiguous}
}

export function recoveryVeto(hints: ReturnType<typeof recoveryHints>, dispatchId: string) {
  return hints.cancelled || !hints.complete || hints.dispatches.some(id=>id!==dispatchId)
}

function recoverySignals(report: Record<string,any>, live: boolean, next: string | null, previous?: string | null,
  explicitStop = false, failedReview?: Record<string,any>, historicalWorker?: object) {
  return !detectCancellation(report,explicitStop) && scanOrcaValues(report,()=>{},(owner,key,value,parent,cleanupResult) => {
    if (confirmedCleanup(key,value,cleanupResult)) return 'skip'
    if (explicitStop && key === 'state' && value === 'stopped') return true
    if (cancellation(key,value,parent) || diagnosticCancellation(key,value,parent) || negativeWorkerFlag(key,value) ||
        !freshWorkerField(key,value,parent)) return false
    if (key === 'followedBy' || key === 'handedOnTo' && value != null) return value === next
    if (key === 'followUpOf') return value === previous
    if (['followed_by','follow_up_of','handed_on_to'].includes(key)) return false
    if (live && key === 'liveStatus' && value !== 'fresh') return false
    if (owner === historicalWorker && key === 'residualResources') return 'skip'
    if (['residualresources','errors'].includes(key.replace(/[_-]/g,'').toLowerCase())) {
      return value == null || value === false || Array.isArray(value) && !value.length
    }
    if (key === 'lastError' && owner === failedReview && typeof value === 'string') return true
    if (['releaseError','lastError','lastFailure','cancelRequestedAt','cancelledAt','canceledAt'].includes(key) && value != null) return false
    if (key === 'terminationReason' && value != null && value !== 'exited') return false
    if (key === 'categories' && parent === 'attention') {
      return Array.isArray(value) && value.every(reason=>reason === 'root_completion') ? 'skip' : false
    }
    if (key === 'ok' && value !== true) return false
    if (live && key === 'status' && parent === 'observation' && value !== 'live') return false
    if (!live && ['active','running','live'].includes(key)) return value === false
    if (!live && ['released','exited','settled'].includes(key)) return value === true
    if (!live && key === 'status' && parent === 'observation') return value === 'exited' || value === 'missing'
    if (!live && parent === 'nextAction' && key === 'kind') return value === 'none'
    return true
  },true)
}

function consistentIds(report: Record<string,any>, id: string, taskId: string, runId?: string) {
  return scanOrcaValues(report,()=>{},(_owner,key,value)=>{
    if (key === 'runId' || key === 'run_id') return nativeId(value) && value === runId
    if (key === 'dispatch_id' || key === 'dispatchId') return value === id
    if (['taskId','task_id','orcaTaskId','orca_task_id','ownerTaskId','owner_task_id'].includes(key)) return value === taskId
    return true
  },true)
}

// A no-op is neutral only for this exact, already settled stop. Even a
// positive process action needs a separate, current worker-show result.
export function verifyStopReceipt(stop: Record<string,any>, head: ReturnType<typeof inspectRecoveryWorker>,
  expected: {cwd:string; worktree:string; role:string}) {
  const row = currentResult(stop)
  const settled = isAlreadySettledStop(stop)
  const {claims:tree} = verifyWorkerReceipt(stop,{...expected,dispatchId:head.dispatchId,orcaTaskId:head.taskId},'stop',
    {terminalId:head.terminalId,ownerId:head.transferred ? head.next : head.dispatchId})
  const ev = evidence(stop,'current',(owner,key,value) =>
    (owner === row || owner === stop && getRawResult(stop) === row) &&
      key === 'processAction' && value === 'none' && row.processAction === 'none')
  if (settled && expected.role === 'dev' && head.failed ||
      !settled && row.ok !== true && !claimsRelease(row) && row.processAction !== 'closed_agent_terminal' ||
      (row.processAction === 'none' || head.next || settled) &&
      (row.dispatchId !== head.dispatchId || row.alreadySettled !== true || !settled) ||
      tree.ids.size && (!head.worktreeId || !tree.ids.has(head.worktreeId)) ||
      !consistentIds(stop,head.dispatchId,head.taskId,head.runId) ||
      !scanOrcaValues(stop,()=>{},(_owner,key,value) => {
        if (key === 'alreadySettled') return value === settled
        return true
      },true) ||
      row.state !== undefined && !['succeeded','stopped','released'].includes(row.state) ||
      ev.conflict || ev.releaseFailed || ev.failure && row.state !== 'stopped' ||
      !recoverySignals(stop,false,head.next,head.previous,true)) {
    throw new Error('Unconfirmed stop for ' + head.dispatchId)
  }
}

function sqliteDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)) return false
  const iso = value.replace(' ','T') + '.000Z'
  const date = new Date(iso)
  return Number.isFinite(date.getTime()) && date.toISOString() === iso
}

// This host retains the creation effect as a historical residual. It is
// never proof of release. Require the current resource and exact observation
// independently, then account for every effect, including the old session.
function releasedReviewTerminal(report: Record<string,any>, row: Record<string,any>) {
  const {dispatch,worker,projection,terminalResource:terminal} = row
  const envelope = getOuterEnvelope(report) ?? report
  const runtime = envelope._meta?.runtimeId
  if (!plainRecord(dispatch) || !plainRecord(worker) || !plainRecord(projection) || !plainRecord(terminal) ||
      envelope.ok !== true || !exactToken(runtime) || row.terminal !== null || row.handedOnTo !== null ||
      row.autoReleaseAt !== null || row.coordinatedFrom !== null || !nativeId(dispatch.runId) ||
      dispatch.task_id !== dispatch.taskId || dispatch.status !== 'completed' || dispatch.followedBy !== null ||
      dispatch.followUpOf !== null || dispatch.retryOfDispatchId !== null || dispatch.creatorDispatchId !== null ||
      dispatch.terminationReason !== null || !exactToken(dispatch.assigneePaneKey) ||
      worker.state !== 'succeeded' || worker.stage !== 'settled' || worker.setupState !== 'not_applicable' ||
      worker.lastError !== null || !plainRecord(worker.startOptions) || worker.startOptions.terminal !== null) return
  const {id,terminalHandle:handle,worktreeId:tree,releaseRequestedAt,releaseCompletedAt} = terminal
  const incarnation = dispatch.processIncarnation
  if (!exactToken(id) || !exactToken(handle) || !exactToken(tree) || tree.startsWith('id:') ||
      worker.worktreeId !== tree || worker.startOptions.resolvedWorktreeId !== tree || worker.startOptions.worktree !== 'id:' + tree ||
      dispatch.assigneeHandle !== handle || worker.agentTerminalHandle !== handle ||
      !exactToken(incarnation) && !(Number.isSafeInteger(incarnation) && incarnation >= 0) ||
      terminal.endpointId !== runtime || terminal.endpointIncarnation !== incarnation ||
      terminal.originDispatchId !== dispatch.id || terminal.ownerDispatchId !== dispatch.id ||
      terminal.ownershipState !== 'released' || terminal.releaseState !== 'released' ||
      !isDeepStrictEqual(terminal.priorOwnerDispatchIds,[]) || !sqliteDate(releaseRequestedAt) ||
      !sqliteDate(releaseCompletedAt) || releaseRequestedAt > releaseCompletedAt ||
      terminal.retainedReason !== null || terminal.releaseError !== null || terminal.lastRecoveryAt !== null ||
      terminal.autoReleaseAt !== null || terminal.recoveryAttemptCount !== 0 ||
      !isDeepStrictEqual(terminal.archive,{source:'transcript',status:'captured'})) return
  if (projection.id !== dispatch.id || projection.outcome !== 'succeeded' ||
      !isDeepStrictEqual(projection.workspace,{id:tree,kind:'folder_or_worktree'}) ||
      !isDeepStrictEqual(projection.stage,{worker:'succeeded',dispatch:'completed',detail:'settled',activity:'unknown'}) ||
      !isDeepStrictEqual(projection.resource,{id,state:'released',ownerDispatchId:dispatch.id,releaseState:'released',terminalState:'released'}) ||
      !isDeepStrictEqual(projection.liveness,{verdict:'exited',source:'resource_release'}) ||
      !isDeepStrictEqual(projection.evidence,{durable:true,liveStatus:'unavailable',lastObservedAt:null}) ||
      !isDeepStrictEqual(projection.nextAction,{kind:'none',argv:[]}) ||
      !isDeepStrictEqual(projection.attention,{categories:['root_completion'],requiresAction:false}) ||
      !isDeepStrictEqual(row.observation,{status:'exited',exactWorker:true,addressable:false})) return
  const sessionId = worker.effects?.[2]?.sessionId
  const created = {kind:'terminal',role:'agent',action:'created',id:handle,sessionId,surface:'background'}
  if (!exactToken(sessionId) || !isDeepStrictEqual(worker.effects,[
    {kind:'worktree',action:'reused',id:tree},{kind:'setup',action:'not_applicable',state:'not_applicable'},
    created,{kind:'dispatch_input',role:'agent',id:handle,state:'accepted'}
  ]) || !isDeepStrictEqual(worker.residualResources,[created])) return
  // The normal identity scan checks dispatch, task, run, terminal and
  // owner aliases. Check the additional full-show aliases even in the
  // retained RPC envelope, where a merged result could hide a conflict.
  const valid = scanOrcaValues(report,()=>{},(owner,key,value)=>{
    if (Array.isArray(owner)) return true
    const field = key.replace(/[_-]/g,'').toLowerCase()
    switch (field) {
      case 'effects': case 'residualresources': return owner === worker && (key === 'effects' || key === 'residualResources')
      case 'sessionid': return owner === worker.effects[2] || owner === worker.residualResources[0]
      case 'activity': return owner === projection.stage
      case 'observation': return value === row.observation
      case 'exactworker': case 'addressable': return owner === row.observation
      case 'liveness': return value === projection.liveness
      case 'livestatus': case 'lastobservedat': return owner === projection.evidence
      case 'requiresaction': return owner === projection.attention
      case 'terminalresource': return value === terminal
      case 'resource': return value === projection.resource
      case 'terminal': return value === null
      case 'agentterminalhandle': case 'assigneehandle': case 'terminalhandle': case 'terminalid': return value === handle
      case 'assigneepanekey': return value === dispatch.assigneePaneKey
      case 'resourceid': case 'terminalresourceid': return value === id
      case 'worktreeid': case 'workspaceid': case 'resolvedworktreeid': return value === tree
      case 'worktree': case 'worktreeselector': return value === 'id:' + tree
      case 'workspace': return value === projection.workspace
      case 'origindispatchid': case 'ownerdispatchid': case 'dispatchid': return value === dispatch.id
      case 'taskid': case 'orcataskid': case 'ownertaskid': return value === dispatch.taskId
      case 'runid': return value === dispatch.runId
      case 'priorownerdispatchids': return owner === terminal
      case 'endpointid': case 'runtimeid': return value === runtime
      case 'endpointincarnation': case 'processincarnation': return value === incarnation
      case 'releasecompletedat': return value === releaseCompletedAt
      case 'releaserequestedat': return value === releaseRequestedAt
      case 'retryofdispatchid': case 'creatordispatchid': case 'followupof': case 'followedby': case 'handedonto':
      case 'coordinatedfrom': case 'autoreleaseat': case 'retainedreason': case 'releaseerror': case 'lasterror':
      case 'lastrecoveryat': case 'terminationreason': return value === null
      default: return !field.includes('session') && !field.includes('successor')
    }
  },true)
  return valid ? handle : undefined
}

export function inspectRecoveryWorker(report: Record<string,any>, expected: {
  dispatchId:string; orcaTaskId?:string; cwd:string; worktree:string; role?:string
}, mode: 'inspect' | 'abandon' | 'obsolete-review' | 'stop' | 'reclaim' = 'inspect') {
  const row = currentResult(report)
  const {dispatchId:id,orcaTaskId} = expected
  const dispatch = row.dispatch ?? row
  const worker = row.worker ?? row
  const projection = row.projection
  const taskId = dispatch.taskId
  const next = dispatch.followedBy
  const previous = dispatch.followUpOf
  const invalid = () => new Error('Unverifiable worker identity, lineage or lifecycle for ' + id)
  if (!nativeId(id) || !nativeId(taskId) || id === taskId || orcaTaskId !== undefined && taskId !== orcaTaskId ||
      !consistentIds(report,id,taskId,dispatch.runId) ||
      !plainRecord(dispatch) || !plainRecord(worker) || (row.dispatch ? dispatch.id : row.dispatchId) !== id ||
      worker.dispatchId !== id || (dispatch.task_id !== undefined && dispatch.task_id !== taskId) ||
      (next !== null && (!nativeId(next) || next === id)) ||
      (previous != null && (!nativeId(previous) || previous === id)) ||
      (projection !== undefined && (!plainRecord(projection) || projection.dispatchId !== id ||
        projection.taskId !== taskId || projection.runId !== dispatch.runId))) throw invalid()
  checkWorkerIdentity(report,id,taskId)
  const liveness = projection?.liveness ?? worker.liveness
  const verdict = plainRecord(liveness) ? liveness.verdict : liveness
  const live = verdict === 'live'
  const stopped = mode === 'stop' && worker.state === 'stopped'
  const failed = worker.state === 'failed'
  // Initial abandonment requires a binding FAIL on the same snapshot.
  // Historical rechecks must match the saved receipt and that later review.
  const failedReview = expected.role === 'review' && failed ? worker : undefined
  const failedProcess = mode === 'abandon' && failedReview && !next && !live ? row.worker : undefined
  if (mode === 'abandon' && failedReview) verifyWorkerReceipt(report,expected,'poll',{failedProcess})
  const historical = mode === 'obsolete-review' && expected.role === 'review' ? releasedReviewTerminal(report,row) : undefined
  if (mode === 'obsolete-review' && !historical) throw invalid()
  if (!recoverySignals(report,live,next,previous,stopped,failedReview,historical ? worker : undefined)) throw invalid()
  const resource = projection?.resource
  const terminal = row.terminalResource
  const terminalId = historical ?? resource?.terminalId ?? terminal?.terminalId ?? worker.terminalId
  const transferred = resource?.state === 'transferred' && !!next && row.handedOnTo === next &&
    resource.ownerDispatchId === next && terminal?.ownerDispatchId === next
  const ownerId = transferred ? next : id
  if ((transferred || terminalId != null) && !exactToken(terminalId)) throw invalid()
  const {tree} = verifyWorkerReceipt(report,{...expected,orcaTaskId:taskId},mode === 'reclaim' ? 'reclaim' : live ? 'live' : 'closed',
    {terminalId,ownerId,transferred:transferred ? resource : undefined,failedProcess})
  const link = {dispatchId:id,taskId,next,previous,runId:dispatch.runId,worktreeId:tree.ids.values().next().value,
    paths:[...tree.paths.keys()].sort(),
    // Pin the result across the two probes, excluding the changing RPC ID.
    ...historical && {releaseDigest:createHash('sha256').update(JSON.stringify(row)).digest('hex')},
    terminalId,transferred,live,failed,state:worker.state,exitCode:worker.exitCode}
  if (mode === 'reclaim') {
    if (next !== null || worker.stage !== 'settled' || worker.state !== 'succeeded' ||
        !['live','exited'].includes(verdict) || worker.terminalState !== 'reclaimable' ||
        !isSettledReclaimable({},report)) throw invalid()
    return link
  }
  if (live) {
    // Live evidence can resume tracking only. It can never release a lock.
    const ev = evidence(report,'current',(owner,key,value) =>
      (['state','status','activity','terminalState','outcome','stage'].includes(key) ||
        owner === projection?.stage && ['worker','dispatch','detail'].includes(key)) &&
      ['running','live','ready','working','active','dispatched','in_progress','input_accepted'].includes(String(value)))
    if (next || row.dispatch && dispatch.status !== 'dispatched' || !['running','working','active','ready'].includes(worker.state) || ev.unsafe ||
        ev.releaseDenied || ev.settled || ev.exited || ev.exitOnly || ev.failure ||
        projection && (projection.outcome !== 'in_progress' || projection.stage?.worker !== worker.state ||
          projection.stage.dispatch !== 'dispatched' || projection.stage.detail !== worker.stage) ||
        worker.stage === 'settled' || claimsRelease(row) || claimsRelease(worker)) throw invalid()
    return link
  }
  const ev = evidence(report,'current',(owner,key,value) =>
    // An exited worker has no current activity sample. A transferred
    // resource has no terminal state of its own. Verify its new owner too.
    owner === projection?.stage && key === 'activity' && value === 'unknown' ||
    !!transferred && owner === resource && key === 'terminalState' && value === null)
  const status = failed ? 'failed' : stopped ? 'stopped' : 'completed'
  const stoppedCleanly = mode === 'stop' && !next && (stopped || worker.state === 'released') && !ev.releaseFailed
  if (verdict !== 'exited' || worker.stage !== 'settled' || row.terminal != null || ev.conflict ||
      !stoppedCleanly && (failed ? !canRetry(ev) : worker.state !== 'succeeded' || ev.releaseFailed || ev.failure || !ev.succeeded) ||
      (row.dispatch && dispatch.status !== status) ||
      (projection && (projection.outcome !== worker.state || projection.stage?.worker !== worker.state ||
        projection.stage.dispatch !== status || projection.stage.detail !== 'settled')) ||
      (resource ? resource.releaseState !== 'released' || resource.ownerDispatchId !== ownerId ||
        (!transferred && (resource.state !== 'released' || resource.terminalState !== 'released'))
        : worker.terminalState !== 'released') ||
      (terminal != null && (terminal.releaseState !== 'released' || terminal.ownershipState !== 'released' ||
        terminal.ownerDispatchId !== ownerId))) throw invalid()
  return link
}

export function reviewSettled(show: Report): boolean {
  return canSettle(evidence(show))
}

function canSettle(current: ReturnType<typeof evidence>): boolean {
  if (current.unsafe) return false
  if (!current.settled) return current.exited && !current.conflict
  if (!current.conflict) return true
  // Orca keeps the terminal live briefly after worker_done. Only a settled,
  // reclaimable terminal permits reading the verdict before confirmed exit.
  return current.grace
}

export function assertNotCancelled(report: Report) {
  if (detectCancellation(report)) throw new Error('Worker cancelled. Do not restart or send follow-up work.')
}

type FollowUpTarget = {item?:string; status:string; cwd:string; dispatchId:string; orcaTaskId:string}

// Probe even a locally completed helper. A user can close it after settlement.
export function followUpItem(show: ReturnType<Adapter>, worker: FollowUpTarget) {
  assertNotCancelled(show)
  return worker.item && reviewSettled(show) ? ['--item',worker.item] : []
}

// A live send can race worker_done. Never retry a write to repair a missing
// link. Only the delivery of the new dispatch can establish that association.
export function followUpDelivery(report: ReturnType<Adapter>, worker: FollowUpTarget, itemArgs: string[], helper = false) {
  const sent = delivery(report,worker.dispatchId)
  assertNotCancelled(report)
  const changedDispatch = sent.dispatchId && sent.dispatchId !== worker.dispatchId
  const changedTask = sent.taskId && sent.taskId !== worker.orcaTaskId
  const replacement = sent.followUp || changedDispatch || changedTask || itemArgs.length > 0 || worker.status !== 'active'
  if (replacement && (!changedDispatch || !changedTask)) {
    throw new Error(helper ? 'Ambiguous helper follow-up: expected fresh dispatch and task IDs' : 'Ambiguous follow-up dispatch')
  }
  if (worker.item) {
    // A positive receipt for an explicit --item follow-up binds the new IDs.
    // Without that flag, require an explicit Item on the new dispatch itself.
    let linked = !replacement || itemArgs.length > 0
    visitWorkerRows(report,true,(row,field) => {
      for (const key of ['item','itemNumber','item_number']) {
        if (!Object.hasOwn(row,key)) continue
        const value = plainRecord(row[key]) ? row[key].number : row[key]
        if (value !== worker.item && value !== Number(worker.item)) {
          throw new Error('Conflicting Item on dispatch ' + (sent.dispatchId ?? worker.dispatchId))
        }
        if (row.dispatchId === sent.dispatchId || field === 'dispatch' && row.id === sent.dispatchId) linked = true
      }
    },DELIVERY_WORKERS)
    if (!linked) throw new Error('Unconfirmed Item link for follow-up ' + sent.dispatchId + '. Inspect that dispatch before proceeding.')
  }
  if (replacement) return {dispatchId:sent.dispatchId!,taskId:sent.taskId!}
}

// Physical exit authorizes cleanup. Only an explicit success authorizes review or acceptance.
export function settlement(show: Report, phase: 'current' | 'helper' = 'current') {
  const current = evidence(show,phase)
  if (!canSettle(current)) {
    if (current.exitOnly && !current.conflict) return {status:'exit-only',reason:'no confirmed succeeded outcome'} as const
    return {status:'pending',reason:'live or unverifiable'} as const
  }
  if (current.state === 'succeeded') return {status:'succeeded',reason:'worker reported success'} as const
  if (current.failure) return {status:'failed',reason:current.failure} as const
  return {status:'exit-only',reason:'no confirmed succeeded outcome'} as const
}

export function successful(show: Report, worker: {id:string; role:string; parent?:string; status?:string}) {
  const result = settlement(show)
  if (result.status === 'pending') return false
  if (result.status === 'succeeded') return true
  let recovery = 'Run orca-wf resume ' + worker.id
  if (worker.role === 'review') {
    const dispatch = 'orca-wf dispatch review --dev-task ' + worker.parent
    recovery = worker.status === 'completed'
      ? 'Review already completed locally. In team mode, run ' + dispatch
      : recovery + ' if the snapshot is unchanged, or run orca-wf stop ' + worker.id + ' then ' + dispatch
  }
  throw new Error(worker.role + ' worker ' + worker.id + ' ' + result.status + ': ' + result.reason + '. ' + recovery)
}

export type WorkerFailureKind = 'cancelled' | 'usageLimitReached' | 'notSignedIn' | 'startFailed' | 'other' | 'none'
export type WorkerFailureClassification = {
  kind: WorkerFailureKind
  retryBlocked: boolean
  safeToSwitch: boolean
  detail: string
}

const CLASSIFY_SKIP = new Set([
  'spec','prompt','goal','body','input','inputs','request','args','argv','command',
  'transcript','messages','blocks','content','history','previous','previousDispatchIds',
  'previousOrcaTaskIds','toolOutput','toolResult','tool_output','tool_result','stdout','stderr'
])
const CLASSIFY_BRANCHES = new Set([
  ...WORKER_BRANCHES,'error','errors','failure','failures','lastError','last_error',
  'diagnostics','diagnostic','detail','details','settlement','status','outcome','state','stage','phase','cause','task'
])
const CLASSIFY_TEXT_FIELDS = new Set([
  'failureKind','failure_kind','stopReason','stop_reason','errorCode','error_code','code',
  'reason','reasonCode','reason_code','failedStage','failed_stage','error','errors',
  'failure','failures','lastError','last_error','lastFailure','last_failure','releaseError','release_error',
  'errorMessage','error_message','failureReason','failure_reason','failureMessage','failure_message',
  'detail','details','message','summary','diagnostic','diagnostics','cause'
])
const CLASSIFY_ERROR_PARENTS = new Set([
  'error','errors','failure','failures','lastError','last_error','lastFailure','last_failure','releaseError','release_error',
  'diagnostics','diagnostic','detail','details','cause'
])
const DETECT_CANCEL_BRANCHES = new Set([...WORKER_ENVELOPES,...CLASSIFY_BRANCHES,'resource','terminalResource','terminal_resource','payload','data'])
const TOOL_MESSAGE_TYPE = /^(?:tool[_-]?call|tool[_-]?result|tool[_-]?use|function[_-]?call|function[_-]?result)$/i
const CANCEL_TEXT = /(?:^|[\s:(\[])(?:user[\s_-]*(?:cancel(?:l?ed|lation)?|stop(?:ped)?|abort(?:ed)?|interrupt(?:ed|ion)?)|(?:cancel(?:l?ed|lation)|aborted|interrupted)(?:[\s_-]+by[\s_-]+user)?|stopped[\s_-]+by[\s_-]+user|ecanceled|err_canceled|operation_cance(?:l|ll)ed|(?:request|task|worker|run|turn|operation|session|dispatch|execution)\s+(?:was\s+)?(?:cancel(?:l?ed)?|aborted|interrupted|stopped\s+by\s+user))(?=$|[\s.,;!?\])])/i
const USAGE_LIMIT_FLAG = /^(?:usage_?limit(?:_?reached)?|quota_?exceeded|rate_?limit(?:ed)?)$/i
const NOT_SIGNED_IN_FLAG = /^(?:not_?signed_?in|auth_?required|unauthenticated)$/i
const USAGE_LIMIT_TEXT = /(?:usage[\s_-]*limit(?:[\s_-]*reached)?|quota[\s_-]*exceeded|rate[\s_-]*limit(?:ed)?|reached\s+its\s+usage\s+limit|out\s+of\s+(?:usage|quota|credits))/i
const NOT_SIGNED_IN_TEXT = /(?:not[\s_-]*signed[\s_-]*in|auth[\s_-]*required|unauthenticated|isn['’]t\s+signed\s+in|not\s+logged\s+in|login\s+required)/i
const START_FAILED_CODE = /^(?:start[_-]?failed|dispatch_input)$/i

function isCancellationText(text: string): boolean {
  return CANCEL_SIGNAL.test(text.replace(/[ _-]/g,'')) || CANCEL_TEXT.test(text)
}

function diagnosticCancellation(key: string, value: unknown, parent: string): value is string {
  return typeof value === 'string' && (CLASSIFY_TEXT_FIELDS.has(key) || CLASSIFY_ERROR_PARENTS.has(parent)) &&
    isCancellationText(value.trim())
}

function detectCancellation(report: Report, explicitStop = false): string | undefined {
  let cancelled: string | undefined
  const roots: Record<string,any>[] = [...workerRows(report)]
  if (report && plainRecord(report) && !roots.includes(report)) roots.push(report)
  if (!roots.length) return undefined
  scanOrcaValues(roots,(value,key,parent) => {
    if (!cancelled && diagnosticCancellation(key,value,parent)) cancelled = value.trim().slice(0,240)
  },(_owner,key,value,parent,cleanupResult) => {
    if (confirmedCleanup(key,value,cleanupResult)) return 'skip'
    if (explicitStop && key === 'state' && value === 'stopped') return 'skip'
    if (key && CLASSIFY_SKIP.has(key)) return 'skip'
    if (cancellation(key,value,parent)) {
      cancelled ??= structuredOutcome(key,parent) ? 'cancelled' : normalizeLifecycle(value) ?? 'cancelled'
    }
    if (!key) return true
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return DETECT_CANCEL_BRANCHES.has(key) || CANCEL_SCOPE.test(eventName(key)) ? true : 'skip'
    }
    return true
  },true)
  return cancelled
}

function pageMessagesForFailure(page: Record<string,any>): Record<string,any>[] {
  const lists = [page?.messages, page?.result?.messages, page?.transcript?.messages, page?.result?.transcript?.messages]
  for (const list of lists) {
    if (Array.isArray(list)) return list.filter(plainRecord)
  }
  return []
}

function messageFailureTexts(msg: Record<string,any>): string[] {
  if (msg.role === 'tool') return []
  if (typeof msg.type === 'string' && TOOL_MESSAGE_TYPE.test(msg.type.trim())) return []
  if (typeof msg.kind === 'string' && TOOL_MESSAGE_TYPE.test(msg.kind.trim())) return []
  if (msg.role !== 'assistant' && msg.role !== 'system' && msg.role !== 'error') return []
  const texts: string[] = []
  if (typeof msg.error === 'string' && msg.error.trim()) texts.push(msg.error.trim())
  if (typeof msg.text === 'string' && msg.text.trim()) texts.push(msg.text.trim())
  if (typeof msg.content === 'string' && msg.content.trim()) texts.push(msg.content.trim())
  for (const field of ['blocks','content']) {
    if (!Array.isArray(msg[field])) continue
    for (const block of msg[field]) {
      if (!plainRecord(block)) continue
      if (typeof block.type === 'string' && TOOL_MESSAGE_TYPE.test(block.type.trim())) continue
      if (typeof block.kind === 'string' && TOOL_MESSAGE_TYPE.test(block.kind.trim())) continue
      if (typeof block.error === 'string' && block.error.trim()) texts.push(block.error.trim())
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) texts.push(block.text.trim())
    }
  }
  return texts
}

function detectPagesCancellation(pages?: Record<string,any>[]): string | undefined {
  if (!Array.isArray(pages) || !pages.length) return undefined
  for (const page of pages) {
    for (const msg of pageMessagesForFailure(page)) {
      for (const text of messageFailureTexts(msg)) {
        if (isCancellationText(text)) return text.slice(0,240)
      }
    }
  }
  return undefined
}

export function classifyWorkerFailure(show: Report, pages?: Record<string,any>[]): WorkerFailureClassification {
  const cancelled = detectCancellation(show)
  if (cancelled) return {kind:'cancelled',retryBlocked:true,safeToSwitch:false,detail:cancelled}
  const ev = evidence(show)
  const settled = settlement(show)
  if (ev.succeeded && !ev.failure) return {kind:'none',retryBlocked:ev.retryBlocked,safeToSwitch:false,detail:''}
  const pageCancelled = detectPagesCancellation(pages)
  if (pageCancelled) return {kind:'cancelled',retryBlocked:true,safeToSwitch:false,detail:pageCancelled}
  const safeBase = !ev.retryBlocked && !ev.unsafe && !ev.conflict && ev.exited && !ev.succeeded
  let usageDetail: string | undefined
  let authDetail: string | undefined
  let startDetail: string | undefined
  const roots: Record<string,any>[] = [...workerRows(show)]
  if (show && plainRecord(show) && !roots.includes(show)) roots.push(show)
  scanOrcaValues(roots,(value,key,parent) => {
    if (value === true) {
      if (USAGE_LIMIT_FLAG.test(key)) usageDetail ??= key
      else if (NOT_SIGNED_IN_FLAG.test(key)) authDetail ??= key
      return
    }
    if (typeof value !== 'string' || !value.trim()) return
    const text = value.trim()
    const inErrorBranch = CLASSIFY_ERROR_PARENTS.has(parent)
    if (!CLASSIFY_TEXT_FIELDS.has(key) && !inErrorBranch) return
    if (USAGE_LIMIT_TEXT.test(text)) usageDetail ??= text
    else if (NOT_SIGNED_IN_TEXT.test(text)) authDetail ??= text
    else if (((key === 'failureKind' || key === 'failure_kind' || key === 'stopReason' || key === 'stop_reason' ||
      key === 'failedStage' || key === 'failed_stage' || key === 'stage') && START_FAILED_CODE.test(text)) ||
      START_FAILURE_TEXT.test(text)) startDetail ??= text
  },(_owner,key,value) => {
    if (!key) return true
    if (CLASSIFY_SKIP.has(key)) return 'skip'
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return CLASSIFY_BRANCHES.has(key) ? true : 'skip'
    }
    return true
  },true)
  if (!startDetail && isRetryableStartFailed(show)) startDetail = startFailureDetail(show) ?? 'startFailed'
  if (!usageDetail && !authDetail && !startDetail && Array.isArray(pages) && pages.length &&
      safeBase && (settled.status === 'failed' || settled.status === 'exit-only')) {
    for (const page of pages) {
      for (const msg of pageMessagesForFailure(page)) {
        for (const text of messageFailureTexts(msg)) {
          if (USAGE_LIMIT_TEXT.test(text)) usageDetail ??= text.slice(0,240)
          else if (NOT_SIGNED_IN_TEXT.test(text)) authDetail ??= text.slice(0,240)
          else if (START_FAILURE_TEXT.test(text)) startDetail ??= text.slice(0,240)
        }
      }
    }
  }
  if (usageDetail) return {kind:'usageLimitReached',retryBlocked:ev.retryBlocked,safeToSwitch:safeBase,detail:usageDetail}
  if (authDetail) return {kind:'notSignedIn',retryBlocked:ev.retryBlocked,safeToSwitch:safeBase,detail:authDetail}
  if (startDetail) return {kind:'startFailed',retryBlocked:ev.retryBlocked,safeToSwitch:safeBase,detail:startDetail}
  if (settled.status === 'failed' || settled.status === 'exit-only' || ev.failure) {
    return {kind:'other',retryBlocked:ev.retryBlocked,safeToSwitch:false,detail:ev.failure ?? settled.reason}
  }
  return {kind:'none',retryBlocked:ev.retryBlocked,safeToSwitch:false,detail:''}
}

export function warmAntigravityCatalog(hostCall: Adapter, cwd: string) {
  try {
    hostCall(['agent','models','--agent','antigravity','--worktree','path:' + workspaceKey(cwd)],cwd,
      {singleAttempt:true,deadline:Date.now() + 8000})
  } catch { /* Best effort. The launch remains authoritative. */ }
}

export function selectorPath(selector: string) {
  if (isAbsolute(selector)) return selector
  const path = selector.startsWith('path:') ? selector.slice(5) : /^(?:id:)?[^:]+::(.+)$/.exec(selector)?.[1]
  return path && isAbsolute(path) ? path : undefined
}

// Follow-up receipts can project a worker inside message or delivery envelopes.
const ERROR_WRAPPERS = new Set(['payload','error','errors','cause','causes','details','data'])
const WORKTREE_BRANCHES = new Set([...WORKER_ENVELOPES,...ERROR_WRAPPERS,...RESOURCE_FIELDS,'owner','settlement','evidence','metadata','transcript'])

// Collect every current-worker claim before choosing a path or ID.
export function workerWorktree(report: ReturnType<Adapter>, send = false) {
  const rows: Record<string,any>[] = []
  visitWorkerRows(report,send,row=>rows.push(row),WORKTREE_BRANCHES)
  return collectWorktrees(rows)
}

// Only the current result and its direct worker projections can establish
// ownership. The larger envelope (including resource owners, RPC errors and
// cleanup operations) can contradict that binding, never supply it.
export function currentWorkerWorktree(report: ReturnType<Adapter>) {
  return collectWorktrees(workerRows(report))
}

// A rejected send may have launched a follow-up. Keep path claims even when
// conflicting IDs prevent using the receipt to rotate worker ownership.
export function sendRecoveryPaths(response: Report, error: unknown) {
  const rows: Record<string,any>[] = []
  const extra = new Set<string>()
  scanOrcaValues([response,error],row => {
    if (plainRecord(row) || row instanceof Error) {
      rows.push(row)
      if (row instanceof Error && Array.isArray((row as Record<string,any>).paths)) {
        for (const p of (row as Record<string,any>).paths) {
          const path = typeof p === 'string' ? selectorPath(p) : undefined
          if (path) extra.add(workspaceKey(path))
        }
      }
    }
  },(_owner,key) => !key || WORKER_ENVELOPES.has(key) || DELIVERY_BRANCHES.has(key) || ERROR_WRAPPERS.has(key) ? true : 'skip')
  return [...new Set([...collectWorktrees(rows).paths.keys(),...extra])]
}

const FOLDER_WORKSPACE = /^folder:[A-Za-z0-9._-]+$/

class WorktreeMismatch extends Error {}

export function checkWorkerWorktree(tree: ReturnType<typeof workerWorktree>, dev: {cwd:string; worktree:string}, context = 'Worker',
  requireBinding = false) {
  const {paths,ids,invalid} = tree
  const folder = [...ids].find(id => id.startsWith('folder:'))
  const folderOnly = folder && FOLDER_WORKSPACE.test(folder) && dev.worktree === 'current' && !gitRoot(dev.cwd)
  if (folder && !folderOnly && dev.worktree !== 'id:' + folder) throw new WorktreeMismatch(context + ' worktree mismatch')
  const idMismatch = ids.size && (dev.worktree.startsWith('id:') ? !ids.has(dev.worktree.slice(3)) : !paths.size && !folderOnly)
  if (invalid || ids.size > 1 || idMismatch) throw new WorktreeMismatch(context + ' worktree mismatch')
  if (requireBinding && !(dev.worktree.startsWith('id:') ? ids.size : paths.size || folderOnly)) {
    throw new Error(context + ' did not confirm the original worktree')
  }
  for (const path of paths.keys()) {
    if (path !== dev.cwd && path !== gitRoot(dev.cwd)) throw new WorktreeMismatch(context + ' worktree mismatch')
  }
}

// Recovery must retain valid paths even if another selector is malformed.
function collectWorktrees(rows: Record<string,any>[]) {
  const paths = new Map<string,string>(), ids = new Set<string>()
  let invalid = false
  function addPath(value: unknown) {
    if (value == null) return
    if (typeof value !== 'string' || !isAbsolute(value)) { invalid = true; return }
    // Normalize for comparison while retaining the reported path for recovery.
    paths.set(workspaceKey(value),value)
  }
  function addId(value: unknown) {
    if (value == null) return
    if (!exactToken(value) || value === 'id:') { invalid = true; return }
    ids.add(value.replace(/^id:/,''))
    addPath(selectorPath(value))
  }
  for (const row of rows) {
    for (const tree of [row.worktree,row.workspace,row.worktreeSelector,row.worktree_selector]) {
      if (tree == null) continue
      if (typeof tree === 'string') {
        if (tree.startsWith('path:') || isAbsolute(tree)) addPath(tree.replace(/^path:/,''))
        else addId(tree)
      } else if (plainRecord(tree)) {
        addId(tree.id)
        addId(tree.worktreeId)
        addId(tree.workspaceId)
        addId(tree.worktree_id)
        addId(tree.workspace_id)
        addPath(tree.path)
        addPath(tree.cwd)
        addPath(tree.worktreePath)
        addPath(tree.workspacePath)
        addPath(tree.worktree_path)
        addPath(tree.workspace_path)
      } else invalid = true
    }
    addId(row.worktreeId)
    addId(row.workspaceId)
    addId(row.worktree_id)
    addId(row.workspace_id)
    addPath(row.cwd)
    addPath(row.worktreePath)
    addPath(row.workspacePath)
    addPath(row.worktree_path)
    addPath(row.workspace_path)
  }
  return {paths,ids,invalid}
}

// Legacy adapters can return a worker directly. On an RPC envelope, id
// correlates the request, even when an error or partial reply omits result.
function flatLaunch(row: Record<string,any>) {
  return !['result','ok','error','jsonrpc','_meta','code'].some(key => Object.hasOwn(row,key))
}

function launchIds(result: Record<string,any>, allowBareId: boolean) {
  const dispatch = result.dispatch ?? result.worker?.dispatch ?? result.worker ?? result
  const taskId = result.taskId ?? result.task?.id ?? result.task?.taskId ?? dispatch.taskId ??
    (typeof result.task === 'string' ? result.task : undefined)
  const dispatchId = result.dispatchId ?? dispatch.dispatchId ?? (allowBareId || dispatch !== result ? dispatch.id : undefined) ??
    (typeof dispatch === 'string' ? dispatch : undefined)
  return {dispatchId,taskId}
}

type ReviewScope = {cwd:string; worktree:string}
type ReviewLaunch = ReviewScope & {previousDispatchIds:string[]}

export function receipt(result: ReturnType<Adapter>, review?: ReviewLaunch) {
  const report = checked(result,'worker-start')
  // unwrapResult preserves RPC metadata for callers. Only the original
  // result can establish launch identity when an envelope is present.
  const inner = getRawResult(report) ?? report.result
  const {dispatchId,taskId} = launchIds(inner ?? report,inner != null || flatLaunch(report))
  if (!nativeId(taskId) || !nativeId(dispatchId)) {
    const error = new Error('Orca did not return task and dispatch IDs')
    throw Object.assign(error,{dispatchId:dispatchId ? String(dispatchId) : undefined})
  }
  const tree = workerWorktree(report)
  const {paths,ids,invalid} = tree
  let reviewStart
  if (review) {
    // This worker has already launched. Contradictions can only freeze the
    // reservation, never authorize another start or supply a different target.
    const target = {...review,role:'review',dispatchId,orcaTaskId:taskId}
    const hints = workerReadHints(report,dispatchId,false)
    const evidence = {dispatchId,taskId,tree,paths:[...paths.keys()],reviewerVeto:hints}
    try {
      const current = inner ?? report
      // Only a direct worker uses a bare id. The outer RPC id is unrelated.
      if ((inner != null || flatLaunch(report)) && current.dispatch == null && current.worker == null &&
          current.id !== undefined && current.id !== dispatchId) {
        if (nativeId(current.id)) hints.dispatches.push(current.id)
        throw new WorkerIdentityError('Worker identity mismatch')
      }
      const claims = reviewerBinding(report,target,false)
      if (paths.size > 1 || recoveryVeto(hints,dispatchId)) throw new Error('Unverified reviewer launch')
      verifyWorkerReceipt(report,target,'launch')
      // The task already stores the native pair. Only additional claims need
      // a separate binding before the first poll or verdict.
      const binding = Object.keys(claims).length ? {dispatchId,taskId,...claims} : undefined
      reviewStart = {binding,previousDispatchIds:review.previousDispatchIds}
    } catch (error) {
      const Failure = error instanceof WorkerIdentityError ? RetryIdentityConflict : UncertainStart
      const reason = error instanceof WorktreeMismatch ? 'Review worker is not independent in the dev worktree' :
        'Conflicting reviewer launch identity or ownership'
      throw Object.assign(new Failure(reason),evidence)
    }
  } else checkWorkerIdentity(report,dispatchId,taskId)
  if (invalid || paths.size > 1 || ids.size > 1) {
    throw Object.assign(new UncertainStart('Conflicting worker-start worktree evidence'),{dispatchId,taskId,tree,paths:[...paths.keys()]})
  }
  return {taskId,dispatchId,path:paths.values().next().value,worktreeId:ids.values().next().value,...reviewStart && {reviewStart}}
}

export class UncertainStart extends Error {
  reviewerVeto?: ReturnType<typeof recoveryHints>
  dispatchId?: string
  taskId?: string
  paths?: string[]
  tree?: ReturnType<typeof collectWorktrees>
}

export class RetryWorktreeConflict extends UncertainStart {}
export class RetryIdentityConflict extends RetryWorktreeConflict {}

export class ConfirmedStartFailure extends Error {
  dispatchId?: string
  taskId?: string
  attempts: number
  released: boolean
  detail: string
  constructor(info: { dispatchId?: string; taskId?: string; attempts: number; released: boolean; detail: string }, options?: ErrorOptions) {
    const message = 'Confirmed startFailed at dispatch_input after ' + info.attempts + ' attempt' + (info.attempts === 1 ? '' : 's') +
      ' (released=' + info.released + ', no workspace lock frozen' +
      (info.dispatchId ? ', dispatchId=' + info.dispatchId : '') +
      (info.taskId ? ', taskId=' + info.taskId : '') + '): ' + info.detail
    super(message, options)
    this.name = 'ConfirmedStartFailure'
    this.dispatchId = info.dispatchId
    this.taskId = info.taskId
    this.attempts = info.attempts
    this.released = info.released
    this.detail = info.detail
  }
}

export class UnsupportedEffort extends Error {}

// Match the complete diagnostic against this invocation. Never search serialized
// errors, prompts or argv for wording that could authorize a second launch.
function effortRefusal(error: unknown, args: string[]) {
  if (!error || typeof error !== 'object') return
  const failure = error as Record<string,any>
  const response = failure.payload ?? failure
  const option = (key:string) => args.includes(key) ? args[args.indexOf(key)+1] : undefined
  const agent = option('--agent'), model = option('--model'), effort = option('--effort')
  if (!agent || !model || !effort) return
  const expected = 'Agent ' + agent + ' model ' + model + ' does not support effort ' + effort
  const stderrOnly = failure.exitCode > 0 && !failure.stdout?.trim() && !Object.keys(response).length
  const message = stderrOnly ? failure.stderr : typeof response.error === 'string' ? response.error :
    response.error?.message ?? response.message
  if (typeof message !== 'string') return
  const detail = message.trim().replace(/^(?:error:\s*)?(?:invalid_argument:\s*)?/i,'')
  if (detail !== expected && detail !== expected + '.') return
  return message.trim()
}

function cleanEffortRefusal(error: unknown) {
  // A positive or conflicting receipt outweighs even an exact refusal.
  return scanOrcaValues(error,()=>{},(_owner,key,value) => {
    if (value == null) return true
    if (/^(?:dispatch|worker|task|dispatchId|workerId|taskId|orcaTaskId|launch|receipt|terminal|liveness|activity|terminalState)$/i.test(key)) return false
    if (/^(?:ok|success|succeeded|accepted|started|launched|active|running|spawned|exited)$/i.test(key) && value !== false) return false
    if (key === 'failedStage') return value === 'validation' || value === 'preflight'
    if (OUTCOME_FIELDS.has(key)) return typeof value === 'string' && /^(?:validation|preflight|failed|error|refused|rejected)$/i.test(value)
    return key !== 'code' || value === 'invalid_argument'
  })
}

const PRELAUNCH_DIAGNOSTIC = /^(?:(?:invalid (?:argument|option|flag)|unknown (?:option|flag))\b|usage:|(?:validation|preflight) failed\b)/i
function prelaunchCode(code: string) {
  return /^(?:invalid[_ -]?(?:arg(?:ument)?|option|flag|request|input)|unknown[_ -](?:option|flag))$/i.test(code) ||
    /^(?:(?:validation|preflight)(?:[_ -](?:failed|error))?|refused|rejected|denied|unauthorized|forbidden|enoent|eacces)$/i.test(code)
}

function prelaunchRefusal(error: unknown) {
  if (!error || typeof error !== 'object') return false
  const failure = error as Record<string,any>
  const response = failure.payload ?? failure
  // Never match serialized errors, argv, or other echoed request data.
  const code = failure.code ?? response.error?.code ?? response.code
  if (code != null) return typeof code === 'string' && prelaunchCode(code)
  if ([response,response.error,response.result].some(row => row?.refused === true ||
      ['validation','preflight'].includes(row?.failedStage) || ['refused','denied','rejected'].includes(row?.status))) return true
  if (!(error instanceof Error)) return false
  if (!failure.payload) return PRELAUNCH_DIAGNOSTIC.test(error.message)
  // A nonzero CLI exit with only stderr has an empty adapter envelope.
  // Never let stderr override a structured reply or malformed stdout.
  return failure.exitCode > 0 && !failure.stdout?.trim() && !Object.keys(failure.payload).length &&
    typeof failure.stderr === 'string' && PRELAUNCH_DIAGNOSTIC.test(failure.stderr.trim())
}

// A transport error can carry a real launch receipt. Keep the candidate
// identity even if Orca reports ok:true alongside an unknown outcome.
function startOnce(call: Adapter, args: string[], cwd: string, review?: ReviewLaunch) {
  let reply: Report
  try {
    reply = checked(call(args,cwd),'worker-start')
    return receipt(reply,review)
  } catch (error) {
    if (error instanceof UncertainStart) throw error
    const records: Record<string,any>[] = []
    let dispatchId: string | undefined, taskId: string | undefined
    // Use the same worker aliases as a positive receipt. Visit error wrappers
    // as well as current worker metadata, never argv or historical dispatches.
    const complete = scanOrcaValues([reply,error],(row,field,_parent,inCleanup) => {
      if (!plainRecord(row) && !(row instanceof Error)) return
      records.push(row)
      const record: Record<string,any> = row
      // A bare error.id or task.id is not a dispatch. In structured status
      // fields, worker and dispatch strings describe outcomes, not IDs.
      const inner = getRawResult(record)
      // The scanner also visits retained outer metadata as a separate root.
      // Its bare id must never override a candidate from the worker itself.
      const flat = record === reply || ((field === 'payload' || field === 'data') && (record.taskId || record.task))
      const bare = ['worker','dispatch','projection'].includes(field) ||
        (!inCleanup && (!!inner || field === 'result' || (!!flat && flatLaunch(record))))
      const ids = OUTCOME_FIELDS.has(field) ? record : launchIds(inner ?? record,bare)
      if (nativeId(ids.dispatchId)) dispatchId ??= ids.dispatchId
      const task = ids.taskId ?? record.orcaTaskId
      if (nativeId(task)) taskId ??= task
    },(_owner,key) => !key || WORKER_ENVELOPES.has(key) || ERROR_WRAPPERS.has(key) ? true : 'skip',true)
    if (complete && !reply && !dispatchId && !taskId && !uncertainStart(error,true)) {
      const refusal = effortRefusal(error,args)
      if (refusal) {
        if (cleanEffortRefusal(error)) throw new UnsupportedEffort(refusal,{cause:error})
      } else if (prelaunchRefusal(error)) throw error
      // These agent-specific refusals are safe only after the same transport
      // and candidate-identity vetoes as all other pre-launch failures.
      else if (args.includes('--agent') && args[args.indexOf('--agent')+1] === 'dsh' &&
          args[args.indexOf('--spec')+1]?.startsWith('[triad-wf role=sub-helper ') &&
          error instanceof Error && (
            ('code' in error && typeof error.code === 'string' &&
              /^(?:agent_not_installed|agent_unavailable|auth_required|missing_credentials|unauthenticated)$/i.test(error.code)) ||
            (!('payload' in error) && /^dsh (?:is )?not (?:installed|signed in|logged in)\.?$/i.test(error.message)))) throw error
    }
    const expectedTask = args.includes('--task') ? args[args.indexOf('--task') + 1] : undefined
    let mismatch = !!(expectedTask && (dispatchId || taskId) && taskId !== expectedTask)
    if (expectedTask) {
      try {
        for (const source of [reply,error]) {
          if (!source || typeof source !== 'object') continue
          const ids = workerIdentity(source,false,new Set([...WORKER_ENVELOPES,...ERROR_WRAPPERS]))
          if ((ids.dispatchId || ids.taskId) && ids.taskId !== expectedTask) mismatch = true
        }
      } catch { mismatch = true }
    }
    const Failure = mismatch ? RetryIdentityConflict : UncertainStart
    // An adapter error may render the entire rejected RPC in its message.
    // Keep the cause for pre-input checks, never copy it into review state.
    const message = review ? 'Uncertain reviewer worker-start outcome' : 'Uncertain worker-start outcome: ' + String(error)
    const failure = new Failure(message,{cause:error})
    failure.dispatchId = dispatchId
    failure.taskId = taskId
    failure.tree = collectWorktrees(records)
    if (!complete) failure.tree.invalid = true
    failure.paths = [...failure.tree.paths.keys()]
    throw failure
  }
}

type VerifyLaunch = (dispatchId?:string,taskId?:string) => void
type StartGuards = {verify:VerifyLaunch; beforeRetry:VerifyLaunch; beforeStart?:()=>void; review?:ReviewScope}

const MAX_START_RETRIES = 2
const START_RETRY_BACKOFF_MS = [6000, 15000]

function startFailureDetail(payload: unknown): string | undefined {
  let detail: string | undefined
  scanOrcaValues(payload,(value,key) => {
    if (detail) return
    if (['lastError','message','reason','error'].includes(key) && typeof value === 'string' && value.trim()) {
      detail = value.trim()
    }
  },(owner,key,value) => {
    if (owner instanceof Error && key === 'message' && getOuterEnvelope(owner)) return 'skip'
    return value && typeof value === 'object' && !START_BRANCHES.has(key) ? 'skip' : true
  },true)
  return detail
}

function confirmedReleasedPayload(payload: unknown): boolean {
  let released = false
  scanOrcaValues(payload,(value,key) => {
    if ((key === 'terminalState' && normalizeLifecycle(value) === 'released') ||
        (key === 'released' && value === true)) released = true
  },(owner,key,value) => {
    if (owner instanceof Error && key === 'message' && getOuterEnvelope(owner)) return 'skip'
    return value && typeof value === 'object' && !START_BRANCHES.has(key) ? 'skip' : true
  },true)
  return released
}

export function startRetryDelayMs(retryIndex: number) {
  const listRaw = process.env.ORCA_WF_START_RETRY_DELAYS_MS
  if (listRaw !== undefined) {
    const parsed = listRaw.split(',').map(part => Number(part.trim()))
      .filter(n => Number.isFinite(n) && n >= 0).map(n => Math.min(n, 30000))
    if (parsed.length) return parsed[retryIndex] ?? parsed.at(-1)!
  }
  const raw = process.env.ORCA_WF_START_RETRY_DELAY_MS
  if (raw !== undefined) {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(parsed, 30000) * (retryIndex + 1)
  }
  return START_RETRY_BACKOFF_MS[retryIndex] ?? START_RETRY_BACKOFF_MS.at(-1)!
}

export function startWorker(call: Adapter, args: string[], cwd: string, guards?: StartGuards | VerifyLaunch, verifiedWorktree?: string) {
  const review = typeof guards === 'object' ? guards.review : undefined
  const beforeRetry = typeof guards === 'function' ? guards : guards?.beforeRetry
  const verify = typeof guards === 'function' ? undefined : guards?.verify
  const option = (flag:string) => args.includes(flag) ? args[args.indexOf(flag)+1] : undefined
  // A native resume deliberately omits --worktree. Carry the verified
  // selector out of band so the failed receipt cannot pick a different ID.
  const selector = verifiedWorktree ?? option('--worktree') ?? 'current'
  const creating = selector === 'new-child' || selector === 'new-top-level'
  const expected = workspaceKey(selectorPath(selector) ?? cwd)
  let expectedRoot: string | undefined
  const matchesExpected = (path:string) => path === expected || path === expectedRoot
  const isParent = (path:string) => {
    const candidateRoot = existsSync(path) ? gitRoot(path) : undefined
    if (expectedRoot && candidateRoot) return candidateRoot === expectedRoot
    return matchesExpected(path) || (!candidateRoot && (overlaps(path,expected) || !!expectedRoot && overlaps(path,expectedRoot)))
  }
  const seenDispatches = new Set<string>()
  const initialRetryOf = option('--retry-of')
  if (initialRetryOf) seenDispatches.add(initialRetryOf)
  let lockedTaskId = option('--task')
  let expectedId = selector.startsWith('id:') ? selector.slice(3) : undefined
  const lockedPaths = new Set<string>()
  let currentArgs = args

  function warmCatalog() {
    try {
      orcaCli(['agent','models','--agent','antigravity','--worktree','path:' + expected],cwd,
        {singleAttempt:true,deadline:Date.now() + 8000})
    } catch { /* Best effort. The launch remains authoritative. */ }
  }
  if (call === orca && option('--agent') === 'antigravity') {
    warmCatalog()
    verify?.()
  }
  if (typeof guards === 'object') guards.beforeStart?.()
  for (let retryCount = 0; ; retryCount++) {
    let started: ReturnType<typeof startOnce>
    try {
      started = startOnce(call,currentArgs,cwd,review && {...review,previousDispatchIds:[...seenDispatches]})
    } catch (error) {
      if (lockedTaskId && error instanceof UncertainStart &&
          (error instanceof RetryIdentityConflict || ((error.dispatchId || error.taskId) && error.taskId !== lockedTaskId))) {
        throw Object.assign(new RetryIdentityConflict('Native taskId mismatch during startup retry: ' + error.message,{cause:error}),
          {dispatchId:error.dispatchId,taskId:error.taskId,tree:error.tree,reviewerVeto:error.reviewerVeto,
            paths:[...new Set([...lockedPaths,...(error.paths ?? [])])]})
      }
      if (error instanceof UncertainStart && error.reviewerVeto) throw error
      if (!beforeRetry || !(error instanceof UncertainStart)) {
        if (retryCount === 0 || error instanceof UncertainStart) throw error
        throw new UncertainStart('Startup retry failed: ' + String(error),{cause:error})
      }
      const clean = isRetryableStartFailed(error.cause)
      const residual = !clean && residualTerminal(error.cause)
      if (!clean && !residual) throw error
      const {dispatchId,taskId,tree} = error
      if (!!dispatchId !== !!taskId || !tree) throw error
      if (residual && (!dispatchId || !taskId)) throw error
      if (dispatchId && seenDispatches.has(dispatchId)) throw error
      const report = error.cause as Record<string,any>
      const priorId = tree.ids.values().next().value
      try {
        expectedRoot ??= gitRoot(expected)
        if (tree.invalid || tree.paths.size > 1 || tree.ids.size > 1) throw new Error('Conflicting startup worktree evidence')
        if (creating) {
          if (priorId?.startsWith('folder:')) throw new Error('New worktree cannot use folder workspace')
          if ([...tree.paths.keys()].some(isParent)) throw new Error('New worktree points at the parent workspace')
          if (dispatchId && !tree.paths.size) throw new Error('Missing new worktree path')
        } else checkWorkerWorktree(tree,{cwd:expected,worktree:selector},'Startup',!!dispatchId)
        if (expectedId && priorId && priorId !== expectedId) throw new Error('Startup worktree ID mismatch')
        if (expectedId && dispatchId && !priorId) throw new Error('Missing startup worktree ID')
        if (lockedPaths.size && ((dispatchId && !tree.paths.size) || [...tree.paths.keys()].some(p => !lockedPaths.has(p)))) {
          throw new Error('Startup worktree path mismatch')
        }
      } catch (failure) {
        throw Object.assign(new RetryWorktreeConflict(error.message + '. ' + String(failure),{cause:error}),
          {dispatchId,taskId,tree,paths:[...new Set([...lockedPaths,...(error.paths ?? [])])]})
      }
      expectedId ??= priorId
      for (const p of tree.paths.keys()) lockedPaths.add(p)

      try {
        const identity = workerIdentity(report,false,new Set([...WORKER_ENVELOPES,...ERROR_WRAPPERS]))
        if (identity.dispatchId !== dispatchId || identity.taskId !== taskId) throw error
      } catch { throw error }

      // Check ownership even on the exhausted attempt. Record a retry only
      // after cleanup, immediately before a new launch.
      const verifyOwner = () => {
        try { verify?.(dispatchId,taskId) }
        catch (failure) {
          throw Object.assign(new RetryIdentityConflict('Startup ownership check failed: ' + String(failure),{cause:failure}),
            {dispatchId,taskId,tree,paths:[...lockedPaths]})
        }
      }
      if (residual) {
        verifyOwner()
        let releaseTree: ReturnType<typeof workerWorktree> | undefined
        try {
          const released = checked(call(['worker-release','--dispatch',dispatchId!],cwd),'worker-release')
          releaseTree = workerWorktree(released)
          requireRelease(released,{dispatchId:dispatchId!,orcaTaskId:taskId},residual)
          if (releaseTree.invalid || releaseTree.paths.size > 1 || releaseTree.ids.size > 1) {
            throw new RetryWorktreeConflict('Conflicting worker-release worktree evidence')
          }
          if (creating) {
            if ([...releaseTree.ids].some(id => id.startsWith('folder:')) || [...releaseTree.paths.keys()].some(isParent)) {
              throw new RetryWorktreeConflict('worker-release worktree points at the parent workspace')
            }
          } else if (releaseTree.ids.size || releaseTree.paths.size) {
            checkWorkerWorktree(releaseTree,{cwd:expected,worktree:selector},'Worker-release',false)
          }
          if (expectedId && releaseTree.ids.size && !releaseTree.ids.has(expectedId)) {
            throw new RetryWorktreeConflict('worker-release worktree ID mismatch')
          }
          if (lockedPaths.size && releaseTree.paths.size && [...releaseTree.paths.keys()].some(p => !lockedPaths.has(p))) {
            throw new RetryWorktreeConflict('worker-release worktree path mismatch')
          }
        } catch (releaseError) {
          const Cls = releaseError instanceof RetryWorktreeConflict || (releaseTree && /worktree/i.test(String(releaseError)))
            ? RetryWorktreeConflict : UncertainStart
          throw Object.assign(
            new Cls('Failed to release residual startFailed terminal for ' + dispatchId + ': ' + String(releaseError),{cause:releaseError}),
            {dispatchId,taskId,tree,paths:[...new Set([...lockedPaths,...(error.paths ?? []),...(releaseTree ? releaseTree.paths.keys() : [])])]}
          )
        }
        let showTree: ReturnType<typeof workerWorktree> | undefined
        try {
          const show = showWorker(call,{dispatchId:dispatchId!,cwd,orcaTaskId:taskId})
          showTree = workerWorktree(show)
          const showId = workerIdentity(show)
          if (showId.dispatchId !== dispatchId || showId.taskId !== taskId) {
            throw new Error('worker-show did not confirm dispatchId and taskId')
          }
          if (!confirmedDispatchInputFailedShow(show,residual)) {
            throw new Error('worker-show did not confirm failed dispatch_input state with no residual resources')
          }
          if (showTree.invalid || showTree.paths.size > 1 || showTree.ids.size > 1) {
            throw new Error('Conflicting worker-show worktree evidence after worker-release')
          }
          if (creating) {
            if ([...showTree.ids].some(id => id.startsWith('folder:')) || [...showTree.paths.keys()].some(isParent) || !showTree.paths.size) {
              throw new Error('worker-show did not confirm isolated new worktree after worker-release')
            }
          } else checkWorkerWorktree(showTree,{cwd:expected,worktree:selector},'Worker-show',true)
          if (expectedId && !showTree.ids.has(expectedId)) {
            throw new Error('worker-show worktree ID mismatch after worker-release')
          }
          if (lockedPaths.size && (!showTree.paths.size || [...showTree.paths.keys()].some(p => !lockedPaths.has(p)))) {
            throw new Error('worker-show worktree path mismatch after worker-release')
          }
        } catch (showError) {
          const Cls = showTree && /worktree/i.test(String(showError)) ? RetryWorktreeConflict : UncertainStart
          throw Object.assign(
            new Cls('Post-release worker-show verification failed for ' + dispatchId + ': ' + String(showError),{cause:showError}),
            {dispatchId,taskId,tree,paths:[...new Set([...lockedPaths,...(error.paths ?? []),...(showTree ? showTree.paths.keys() : [])])]}
          )
        }
      }

      if (retryCount >= MAX_START_RETRIES) {
        verifyOwner()
        const detail = startFailureDetail(report) ?? error.message
        const released = !!residual || !dispatchId || confirmedReleasedPayload(report)
        throw new ConfirmedStartFailure({dispatchId,taskId,attempts:retryCount + 1,released,detail},{cause:error})
      }

      if (dispatchId && taskId) {
        seenDispatches.add(dispatchId)
        lockedTaskId ??= taskId
        // A native failure already owns a Task and possibly a new worktree.
        // Reuse both instead of issuing another --spec or --worktree new-child.
        currentArgs = ['worker-start','--task',taskId,'--retry-of',dispatchId]
        for (const flag of ['--agent','--model','--effort','--item']) {
          const value = option(flag)
          if (value) currentArgs.push(flag,value)
        }
      }
      try {
        if (call === orca) {
          const delay = startRetryDelayMs(retryCount)
          if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,delay)
          if (option('--agent') === 'antigravity') warmCatalog()
        }
        beforeRetry(dispatchId,taskId)
      } catch { throw error }
      continue
    }

    const folder = started.worktreeId?.startsWith('folder:')
    const invalidFolder = folder && selector !== 'id:' + started.worktreeId &&
      (selector !== 'current' || !FOLDER_WORKSPACE.test(started.worktreeId!) || !!gitRoot(expected))
    if (invalidFolder || lockedTaskId && started.taskId !== lockedTaskId) {
      throw Object.assign(new RetryIdentityConflict(invalidFolder ? 'Startup worktree mismatch' : 'Native taskId mismatch during startup retry'),
        started,{paths:[...new Set([...lockedPaths,...(started.path ? [started.path] : [])])]})
    }
    if (retryCount === 0) return started
    const path = started.path && workspaceKey(started.path)
    const validFolder = !creating && !expectedId && !expectedRoot && !path && Boolean(started.worktreeId && FOLDER_WORKSPACE.test(started.worktreeId))
    if (seenDispatches.has(started.dispatchId) ||
        (expectedId ? started.worktreeId !== expectedId : !path && !validFolder) ||
        (path && creating && isParent(path)) ||
        (path && (lockedPaths.size ? !lockedPaths.has(path) : !creating && !matchesExpected(path)))) {
      throw Object.assign(new RetryWorktreeConflict('Startup retry did not confirm a new dispatch in the original worktree'),started,
        {paths:[...new Set([...lockedPaths,...(started.path ? [started.path] : [])])]})
    }
    return started
  }
}
