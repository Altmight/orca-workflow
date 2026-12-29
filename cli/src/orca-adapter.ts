import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { constants } from 'node:os'
import { isAbsolute } from 'node:path'
import { getSystemErrorMap } from 'node:util'
import { workspaceKey } from '../../plugin/src/runtime.ts'
import { transient } from '../../plugin/src/transient.ts'
import { gitRoot, overlaps } from './workspace.ts'

export type RetryTiming = { deadline?: number; singleAttempt?: boolean; now?: () => number; sleep?: (ms: number) => void; random?: () => number }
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
    if ((args[0] === 'worker-start' || args[0] === 'send') && run.stderr && transportFailure(run.stderr)) {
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
const WORKER_COMPLETION = /^(?:success|succeeded|done|completed|delivered|accepted)$/i

function structuredOutcome(field: string, parent: string) {
  return OUTCOME_FIELDS.has(parent) && ['worker','dispatch','detail','terminal','kind'].includes(field)
}

function workerCompletion(field: string, value: unknown, parent: string) {
  if (value === true) return WORKER_COMPLETION.test(field)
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
const CLEANUP_CONFIRMATION = /^(?:ok|success|succeeded|verified|confirmed|complete|completed|released|stopped|cleaned|clean|exited)$/i
function confirmedCleanup(key: string, value: unknown, cleanupResult: boolean) {
  if (!cleanupResult) return false
  return CLEANUP_CONFIRMATION.test(key) ? value === true :
    typeof value === 'string' && CLEANUP_CONFIRMATION.test(value.trim())
}
function cleanupUncertain(key: string, value: unknown, inCleanup: boolean) {
  const field = key.replace(/[_-]/g,'')
  // Bare terminal strings are handles. A reclaimable terminal still needs
  // release, but is valid during Orca's settled worker grace period.
  const prefixed = inCleanup && CLEANUP_FIELD.exec(key)
  if (inCleanup && (CLEANUP_OUTCOME.test(key) || (prefixed && !/^terminal$/i.test(key)))) {
    if (field === 'terminalState' && normalizeLifecycle(value) === 'reclaimable') return false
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

const CANCEL_SIGNAL = /^(?:user(?:requested)?)?(?:cancel(?:l?ed|lation)?|stop(?:ped)?)(?:byuser|requested)?$/i
function cancellation(key: string, value: unknown, parent: string) {
  const field = key.replace(/[_-]/g,'')
  if (value === true && CANCEL_SIGNAL.test(field)) return true
  if (typeof value !== 'string') return false
  if (/^(?:cancelledBy|canceledBy|stoppedBy)$/i.test(field)) return value.toLowerCase() === 'user'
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
    return WORKER_ENVELOPES.has(key) ? true : 'skip'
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

function evidence(report: Report) {
  const terminals = new Set<string>()
  const live = new Set<string>()
  const operations: Record<string,unknown>[] = []
  const rows = workerRows(report)
  const succeeded = rows.some(row => [row.state,row.status,row.outcome].some(value => normalizeLifecycle(value) === 'succeeded'))
  const exitedState = rows.some(row => normalizeLifecycle(row.state) === 'exited')
  let currentReleased = false, currentExit = false, currentReclaimable = false
  let state: string | undefined = succeeded ? 'succeeded' : undefined
  const veto = workerVetoes(report)
  let hasRecord = false, invalid = false, releaseFailed = false, releaseDenied = false
  let exitOnly = false
  let settledStage = false, observedExit = false, active = false
  const complete = scanOrcaValues(report,(value,field,parent,inCleanup) => {
    if (field === 'live' && value === true) live.add('live')
    if (cleanupUncertain(field,value,inCleanup)) active = releaseFailed = true
    // Boolean contradictions veto exit even if a different projection reports release.
    if ((value === true && (field === 'running' || field === 'active')) ||
        (value === false && (field === 'settled' || field === 'exited')) ||
        (field === 'unsettled' && value !== false && value != null) ||
        transportEvidence(value,field)) active = true
    if ((field === 'ok' && value === false) || (field === 'error' && value) ||
        value === 'stop_unknown' || value === 'release_unknown') invalid = true
    // A worker can fail with a nonzero exit code and still be released.
    // Explicit cleanup failures contradict a released terminal on worker-show.
    if (field === 'released' && value === false) releaseDenied = true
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
    if (!LIFECYCLE_FIELDS.has(field) && !structuredOutcome(field,parent)) return
    const signal = normalizeLifecycle(value)
    if (field === 'liveness' || (field === 'verdict' && parent === 'liveness')) {
      if (signal === 'exited' || signal === 'live') live.add(signal)
      else active = true
      return
    }
    if (!signal) return
    if (field === 'terminalState') terminals.add(signal)
    if (field === 'status' && FAILED_LIFECYCLE.test(signal)) releaseFailed = true
    if (BLOCKED_SIGNALS.has(signal) && !(field === 'terminalState' && signal === 'reclaimable')) active = true
  },(_owner,key,value,_parent,cleanupResult) => confirmedCleanup(key,value,cleanupResult) ? 'skip' : true,true)
  const scoped = scanOrcaValues(report,(value,field,parent) => {
    if (typeof value !== 'string') return
    const signal = normalizeLifecycle(value)!
    if (field === 'terminalState' && signal === 'released') currentReleased = true
    if (field === 'terminalState' && signal === 'reclaimable') currentReclaimable = true
    if ((field === 'liveness' || (field === 'verdict' && parent === 'liveness')) && signal === 'exited') currentExit = true
    if (['state','status','stage'].includes(field) && signal === 'exited') exitOnly = true
    if (field === 'stage' && signal === 'settled') settledStage = true
    if (field === 'status' && parent === 'observation' && signal === 'exited') observedExit = true
    if (field === 'state' && signal === 'released') state ??= signal
  },(_owner,key,value) => value && typeof value === 'object' && !Array.isArray(value) && !WORKER_BRANCHES.has(key) ? 'skip' : true)
  invalid ||= !complete || !scoped || !veto.complete || !hasRecord
  exitOnly ||= currentReleased
  if (veto.failure) state = 'failed'
  const settled = Boolean(state) || settledStage
  const released = terminals.has('released')
  const reclaimable = terminals.has('reclaimable')
  const contradictory = (live.has('live') && (live.has('exited') || released)) ||
    (released && (reclaimable || releaseDenied))
  const refused = cleanupRefused(operations)
  const unsafe = invalid || contradictory || active || refused
  const conflict = unsafe || live.has('live') || reclaimable
  const exited = ((settled || exitedState) && currentReleased) || currentExit || observedExit
  const canRelease = (reclaimable || live.has('live')) && (settledStage || (state && state !== 'released'))
  return {invalid, releaseFailed:releaseFailed || releaseDenied || refused, conflict, unsafe, exited, exitOnly, settled, succeeded, state, canRelease:Boolean(canRelease),
    failure:veto.failure,retryBlocked:veto.retryBlocked,grace:settledStage && currentReclaimable}
}

export function requireRelease(report: Report, worker: {dispatchId:string; orcaTaskId?:string}) {
  const {invalid,releaseFailed} = evidence(report)
  if (!report || invalid || releaseFailed) throw new Error('worker-release failed or returned release_unknown')
  checkWorkerIdentity(report,worker.dispatchId,worker.orcaTaskId)
  return report
}

// Only fresh worker-show evidence can confirm an exit.
export function exitConfirmed(stop: Report, show: Report) {
  const current = evidence(show)
  return !evidence(stop).conflict && !current.conflict && current.exited
}

function canRetry(current: ReturnType<typeof evidence>) {
  return !current.succeeded && !current.retryBlocked && !current.conflict && current.exited
}

export function retryConfirmed(show: Report) {
  return canRetry(evidence(show))
}

export function isSettledReclaimable(stop: Report, show: Report) {
  const current = evidence(show)
  return !current.unsafe && !evidence(stop).unsafe && (stop?.alreadySettled === true || current.canRelease)
}

export function researchSettlement(show: Report) {
  const current = evidence(show)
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

// Collect every alias on the current worker. Never infer identity from history or echoed request data.
function workerIdentity(report: Record<string,any>, send = false, branches = WORKER_ENVELOPES) {
  const dispatches = new Set<string>(), tasks = new Set<string>()
  function add(set: Set<string>, value: unknown) {
    if (value === undefined) return
    if (!nativeId(value)) throw new Error('Invalid worker identity')
    set.add(value)
  }
  visitWorkerRows(report,send,(row,field) => {
    add(dispatches,row.dispatchId)
    add(tasks,row.taskId)
    add(tasks,row.orcaTaskId)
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
  if (dispatches.size > 1 || tasks.size > 1) throw new Error('Worker identity mismatch')
  const [dispatchId] = dispatches, [taskId] = tasks
  return {dispatchId,taskId}
}

export function checkWorkerIdentity(report: Record<string,any>, dispatchId: string, taskId?: string) {
  const current = workerIdentity(report)
  if ((current.dispatchId && current.dispatchId !== dispatchId) || (taskId && current.taskId && current.taskId !== taskId)) {
    throw new Error('Worker identity mismatch')
  }
}

// worker-read can contradict an earlier successful worker-show. Only inspect
// current worker metadata. Transcript messages can contain arbitrary examples
// and the terminal may still be live after a successful worker_done.
export function validReadMetadata(page: Record<string,any>) {
  return scanOrcaValues(page,()=>{},(_owner,key,value,parent) => {
    if (key === 'messages') return 'skip'
    const structured = structuredOutcome(key,parent)
    if (hasFailureDetail(key,value) ||
        (value && /^(failed|refused|denied|rejected|timeout|timedOut)$/.test(key)) ||
        (value === false && /^(ok|success|succeeded)$/.test(key)) ||
        ((key === 'error' || key === 'errors') && (Array.isArray(value) ? value.length : value))) return false
    if (typeof value === 'string') {
      const lifecycle = LIFECYCLE_FIELDS.has(key) || structured
      if ((lifecycle || WORKER_DIAGNOSTIC.test(key)) && UNREPORTED_EXIT.test(value)) return false
      const signal = normalizeLifecycle(value)!
      if (lifecycle && (FAILED_LIFECYCLE.test(signal) || /^timed? ?out$/.test(signal))) return false
      // A released reviewer's projection can have activity:unknown even
      // though both its worker stage and its outcome are succeeded.
      if (signal === 'unknown' && (OUTCOME_FIELDS.has(key) || key === 'dispatch' || (structured && key === 'kind'))) return false
      if (key === 'worker' && (ACTIVE_SIGNALS.has(signal) || signal === 'exited')) return false
    }
    return WORKER_ENVELOPES.has(key) || key === 'transcript' || (structured && Array.isArray(value)) ||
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

function uncertainStart(value: unknown, refusal = false) {
  let uncertain = false
  const complete = scanOrcaValues(value,(v,key,parent,inCleanup) => {
    if (refusal && contradictsRefusal(key,v,parent)) uncertain = true
    if (cleanupUncertain(key,v,inCleanup) || cancellation(key,v,parent)) uncertain = true
    if ((key === 'signal' && v) || transportEvidence(v,key,true)) uncertain = true
    if (/(?:status|state|outcome|code|stage)$/i.test(key) && normalizeLifecycle(v) === 'unknown') uncertain = true
  },(owner,key,child,_parent,cleanupResult) => {
    if (!refusal && confirmedCleanup(key,child,cleanupResult)) return 'skip'
    // Adapter-generated message and raw stdout duplicate the structured
    // payload, including request echoes. Still inspect stderr and real causes.
    if ((key === 'message' || key === 'stdout') && owner instanceof Error && getOuterEnvelope(owner)) return 'skip'
    return true
  })
  return uncertain || !complete
}

const START_BRANCHES = new Set([...WORKER_BRANCHES,'payload','error','data'])

// Only the current launch can establish a pre-input failure. Echoed requests
// and history cannot authorize a retry, but any contradictory signal vetoes it.
export function isRetryableStartFailed(payload: unknown) {
  if (!payload || typeof payload !== 'object' || uncertainStart(payload)) return false
  let marker = false, failed = false, inactive = false, identified = false
  const scoped = scanOrcaValues(payload,(value,key,parent) => {
    const explicit = key === 'failedStage' && value === 'dispatch_input' ||
      key === 'failureKind' && value === 'startFailed' || key === 'stopReason' && value === 'start-failed'
    if (explicit || key === 'stage' && value === 'dispatch_input' ||
        ['message','error','lastError','reason','details'].includes(key) && typeof value === 'string' && START_FAILURE_TEXT.test(value)) marker = true
    if (explicit || negativeWorkerFlag(key,value) || key === 'ok' && value === false ||
        key === 'lastError' && typeof value === 'string' && START_FAILURE_TEXT.test(value) ||
        key === 'error' && (plainRecord(value) || typeof value === 'string' && value.trim()) ||
        OUTCOME_FIELDS.has(key) && /^(failed|errored|error)$/.test(normalizeLifecycle(value) ?? '')) failed = true
    if (key === 'liveness' && value === 'exited' || parent === 'liveness' && key === 'verdict' && value === 'exited' ||
        key === 'terminalState' && value === 'released' || key === 'exited' && value === true ||
        key === 'started' && value === false) inactive = true
    if (value != null && ['dispatchId','taskId','orcaTaskId','workerId','worker','dispatch','terminal'].includes(key)) identified = true
  },(owner,key,value) => {
    if (owner instanceof Error && key === 'message' && getOuterEnvelope(owner)) return 'skip'
    return value && typeof value === 'object' && !START_BRANCHES.has(key) ? 'skip' : true
  },true)
  if (!scoped || !marker || !failed || (identified && !inactive)) return false
  return scanOrcaValues(payload,()=>{},(_owner,key,value,parent,cleanupResult) => {
    if (confirmedCleanup(key,value,cleanupResult)) return 'skip'
    if (workerCompletion(key,value,parent)) return false
    if (key === 'liveness') return value === 'exited' || plainRecord(value) && value.verdict === 'exited'
    if (value == null) return true
    if (/^(?:exited|released|settled)$/.test(key)) return value === true
    if (key === 'terminalState') return value === 'released'
    if (CLEANUP_OPERATIONS.has(key) && cleanupRefused([{[key]:value}])) return false
    if (key === 'failedStage') return value === 'dispatch_input'
    if (key === 'failureKind') return value === 'startFailed'
    if (key === 'stopReason') return value === 'start-failed'
    if (/^(?:unsettled|delivered|executed|inputAccepted|inputDelivered|turnObserved|residualResources)$/i.test(key)) {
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
    if (key === 'lastError' && typeof value === 'string' && START_FAILURE_TEXT.test(value)) hasStartError = true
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
      terminals.size !== 1 || !residualLists.length) return false
  const [terminal] = terminals
  const expectedResidual = 'terminal ' + terminal
  if (residualLists.some(list => list.some(item => item !== expectedResidual))) return false
  return scanOrcaValues(payload,()=>{},(owner,key,value,parent,cleanupResult) => {
    if (confirmedCleanup(key,value,cleanupResult)) return 'skip'
    if (workerCompletion(key,value,parent)) return false
    if (key === 'liveness') return value === 'exited' || (plainRecord(value) && value.verdict === 'exited')
    if (value == null) return true
    if (/^(?:exited|released|settled)$/.test(key)) return value === true
    if (key === 'terminalState') return value === 'released'
    if (CLEANUP_OPERATIONS.has(key) && cleanupRefused([{[key]:value}])) return false
    if (key === 'failedStage' || key === 'stage') return value === 'dispatch_input'
    if (key === 'failureKind') return value === 'startFailed'
    if (key === 'stopReason') return value === 'start-failed'
    if (/^(?:unsettled|delivered|executed|inputAccepted|inputDelivered|turnObserved)$/i.test(key)) {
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
}

function confirmedDispatchInputFailedShow(show: Report) {
  if (!show) return false
  let failedState = false, dispatchInput = false, conflict = false
  for (const row of workerRows(show)) {
    if (normalizeLifecycle(row.state) === 'failed') failedState = true
    if (row.stage === 'dispatch_input') dispatchInput = true
    if (row.stage !== undefined && row.stage !== 'dispatch_input') conflict = true
    if (row.failedStage !== undefined && row.failedStage !== 'dispatch_input') conflict = true
  }
  const clean = scanOrcaValues(show,()=>{},(owner,key,value,_parent,cleanupResult) => {
    if (confirmedCleanup(key,value,cleanupResult)) return 'skip'
    if (key === 'residualResources' && !Array.isArray(owner)) {
      return value == null || (Array.isArray(value) && value.length === 0)
    }
    if (key === 'stage' && value !== undefined && value !== 'dispatch_input') return false
    if (key === 'failedStage' && value !== undefined && value !== 'dispatch_input') return false
    return true
  },true)
  return failedState && dispatchInput && !conflict && clean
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

export function showWorker(call: Adapter, worker: {dispatchId:string; cwd:string; orcaTaskId?:string}, timing?: RetryTiming) {
  try {
    const report = checked(call(['worker-show','--dispatch',worker.dispatchId],worker.cwd,timing),'worker-show')
    checkWorkerIdentity(report,worker.dispatchId,worker.orcaTaskId)
    if (evidence(report).invalid) throw new Error(errorMessage(report))
    return report
  } catch (error) {
    throw new Error('Orca worker-show failed for ' + worker.dispatchId + ': ' + String(error))
  }
}

export function reviewSettled(show: Report): boolean {
  const current = evidence(show)
  if (current.unsafe) return false
  if (!current.settled) return current.exited && !current.conflict
  if (!current.conflict) return true
  // Orca keeps the terminal live briefly after worker_done. Only a settled,
  // reclaimable terminal permits reading the verdict before confirmed exit.
  return current.grace
}

// Physical exit authorizes cleanup. Only an explicit success authorizes review or acceptance.
export function settlement(show: Report) {
  const current = evidence(show)
  if (!reviewSettled(show)) {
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

export function selectorPath(selector: string) {
  if (isAbsolute(selector)) return selector
  const path = selector.startsWith('path:') ? selector.slice(5) : /^(?:id:)?[^:]+::(.+)$/.exec(selector)?.[1]
  return path && isAbsolute(path) ? path : undefined
}

// Follow-up receipts can project a worker inside message or delivery envelopes.
// Collect every current-worker claim before choosing a path or ID.
export function workerWorktree(report: ReturnType<Adapter>, send = false) {
  return collectWorktrees(workerReportRows(report,send))
}

const ERROR_WRAPPERS = new Set(['payload','error','errors','cause','causes','details','data'])

// A rejected send may have launched a follow-up. Keep path claims even when
// conflicting IDs prevent using the receipt to rotate worker ownership.
export function sendRecoveryPaths(response: Report, error: unknown) {
  const rows: Record<string,any>[] = []
  scanOrcaValues([response,error],row => {
    if (plainRecord(row) || row instanceof Error) rows.push(row)
  },(_owner,key) => !key || WORKER_ENVELOPES.has(key) || DELIVERY_BRANCHES.has(key) || ERROR_WRAPPERS.has(key) ? true : 'skip')
  return [...collectWorktrees(rows).paths.keys()]
}

const FOLDER_WORKSPACE = /^folder:[A-Za-z0-9._-]+$/

export function checkWorkerWorktree(tree: ReturnType<typeof workerWorktree>, dev: {cwd:string; worktree:string}, context = 'Worker',
  requireBinding = false) {
  const {paths,ids,invalid} = tree
  const folderOnly = !dev.worktree.startsWith('id:') && !paths.size && ids.size === 1 &&
    FOLDER_WORKSPACE.test(ids.values().next().value!) && !gitRoot(dev.cwd)
  const idMismatch = ids.size && (dev.worktree.startsWith('id:') ? !ids.has(dev.worktree.slice(3)) : !paths.size && !folderOnly)
  if (invalid || ids.size > 1 || idMismatch) throw new Error(context + ' worktree mismatch')
  if (requireBinding && !(dev.worktree.startsWith('id:') ? ids.size : paths.size || folderOnly)) {
    throw new Error(context + ' did not confirm the original worktree')
  }
  for (const path of paths.keys()) {
    if (path !== dev.cwd && path !== gitRoot(dev.cwd)) throw new Error(context + ' worktree mismatch')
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
    for (const tree of [row.worktree,row.workspace,row.worktreeSelector]) {
      if (tree == null) continue
      if (typeof tree === 'string') {
        if (tree.startsWith('path:') || isAbsolute(tree)) addPath(tree.replace(/^path:/,''))
        else addId(tree)
      } else if (plainRecord(tree)) {
        addId(tree.id)
        addId(tree.worktreeId)
        addId(tree.workspaceId)
        addPath(tree.path)
        addPath(tree.cwd)
        addPath(tree.worktreePath)
        addPath(tree.workspacePath)
      } else invalid = true
    }
    addId(row.worktreeId)
    addId(row.workspaceId)
    addPath(row.cwd)
    addPath(row.worktreePath)
    addPath(row.workspacePath)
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

export function receipt(result: ReturnType<Adapter>) {
  const report = checked(result,'worker-start')
  // unwrapResult preserves RPC metadata for callers. Only the original
  // result can establish launch identity when an envelope is present.
  const inner = getRawResult(report) ?? report.result
  const {dispatchId,taskId} = launchIds(inner ?? report,inner != null || flatLaunch(report))
  if (!nativeId(taskId) || !nativeId(dispatchId)) {
    const error = new Error('Orca did not return task and dispatch IDs')
    throw Object.assign(error,{dispatchId:dispatchId ? String(dispatchId) : undefined})
  }
  checkWorkerIdentity(report,dispatchId,taskId)
  const tree = workerWorktree(report)
  const {paths,ids,invalid} = tree
  if (invalid || paths.size > 1 || ids.size > 1) {
    throw Object.assign(new UncertainStart('Conflicting worker-start worktree evidence'),{dispatchId,taskId,tree,paths:[...paths.keys()]})
  }
  return {taskId,dispatchId,path:paths.values().next().value,worktreeId:ids.values().next().value}
}

export class UncertainStart extends Error {
  dispatchId?: string
  taskId?: string
  paths?: string[]
  tree?: ReturnType<typeof collectWorktrees>
}

export class RetryWorktreeConflict extends UncertainStart {}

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
function startOnce(call: Adapter, args: string[], cwd: string) {
  let reply: Report
  try {
    reply = checked(call(args,cwd),'worker-start')
    return receipt(reply)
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
    const failure = new UncertainStart('Uncertain worker-start outcome: ' + String(error),{cause:error})
    failure.dispatchId = dispatchId
    failure.taskId = taskId
    failure.tree = collectWorktrees(records)
    if (!complete) failure.tree.invalid = true
    failure.paths = [...failure.tree.paths.keys()]
    throw failure
  }
}

type BeforeRetry = (dispatchId?:string,taskId?:string) => void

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

export function startWorker(call: Adapter, args: string[], cwd: string, beforeRetry?: BeforeRetry, verifiedWorktree?: string) {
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

  for (let retryCount = 0; ; retryCount++) {
    let started: ReturnType<typeof startOnce>
    try {
      started = startOnce(call,currentArgs,cwd)
    } catch (error) {
      if (!beforeRetry || !(error instanceof UncertainStart)) {
        if (retryCount === 0 || error instanceof UncertainStart) throw error
        throw new UncertainStart('Startup retry failed: ' + String(error),{cause:error})
      }
      const clean = isRetryableStartFailed(error.cause)
      const residual = !clean && isReleasableStartFailed(error.cause)
      if (!clean && !residual) throw error
      const {dispatchId,taskId,tree} = error
      if (!!dispatchId !== !!taskId || !tree) throw error
      if (residual && (!dispatchId || !taskId)) throw error
      if (dispatchId && seenDispatches.has(dispatchId)) throw error
      if (lockedTaskId && taskId && taskId !== lockedTaskId) throw error
      const report = error.cause as Record<string,any>
      const priorId = tree.ids.values().next().value
      try {
        expectedRoot ??= gitRoot(expected)
        if (tree.invalid || tree.paths.size > 1 || tree.ids.size > 1) throw new Error('Conflicting startup worktree evidence')
        if (creating) {
          if ([...tree.paths.keys()].some(isParent)) throw new Error('New worktree points at the parent workspace')
          if (dispatchId && !tree.paths.size) throw new Error('Missing new worktree path')
        } else checkWorkerWorktree(tree,{cwd:expected,worktree:selector},'Startup',!!dispatchId)
        if (expectedId && priorId && priorId !== expectedId) throw new Error('Startup worktree ID mismatch')
        if (expectedId && dispatchId && !priorId) throw new Error('Missing startup worktree ID')
        if (lockedPaths.size && (!tree.paths.size || [...tree.paths.keys()].some(p => !lockedPaths.has(p)))) {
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
        if (dispatchId && taskId && (option('--task') && option('--task') !== taskId || option('--retry-of') === dispatchId)) throw error
      } catch { throw error }

      if (residual) {
        let releaseTree: ReturnType<typeof workerWorktree> | undefined
        try {
          const released = checked(call(['worker-release','--dispatch',dispatchId!],cwd),'worker-release')
          requireRelease(released,{dispatchId:dispatchId!,orcaTaskId:taskId})
          if (evidence(released).conflict) throw new Error('worker-release reported conflicting live/active state')
          releaseTree = workerWorktree(released)
          if (releaseTree.invalid || releaseTree.paths.size > 1 || releaseTree.ids.size > 1) {
            throw new RetryWorktreeConflict('Conflicting worker-release worktree evidence')
          }
          if (creating) {
            if ([...releaseTree.paths.keys()].some(isParent)) {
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
          const showId = workerIdentity(show)
          if (showId.dispatchId !== dispatchId || showId.taskId !== taskId) {
            throw new Error('worker-show did not confirm dispatchId and taskId')
          }
          if (!retryConfirmed(show)) {
            throw new Error('worker-show did not confirm exited retryable state after worker-release')
          }
          if (!confirmedDispatchInputFailedShow(show)) {
            throw new Error('worker-show did not confirm failed dispatch_input state with no residual resources')
          }
          showTree = workerWorktree(show)
          if (showTree.invalid || showTree.paths.size > 1 || showTree.ids.size > 1) {
            throw new Error('Conflicting worker-show worktree evidence after worker-release')
          }
          if (creating) {
            if ([...showTree.paths.keys()].some(isParent) || !showTree.paths.size) {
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
        const detail = startFailureDetail(report) ?? error.message
        const released = residual || !dispatchId || confirmedReleasedPayload(report)
        throw new ConfirmedStartFailure({dispatchId,taskId,attempts:retryCount + 1,released,detail},{cause:error})
      }

      if (dispatchId && taskId) {
        seenDispatches.add(dispatchId)
        lockedTaskId ??= taskId
        // A native failure already owns a Task and possibly a new worktree.
        // Reuse both instead of issuing another --spec or --worktree new-child.
        currentArgs = ['worker-start','--task',taskId,'--retry-of',dispatchId]
        for (const flag of ['--agent','--model','--effort']) {
          const value = option(flag)
          if (value) currentArgs.push(flag,value)
        }
      } else {
        currentArgs = args
      }
      try {
        if (call === orca) {
          const delay = startRetryDelayMs(retryCount)
          if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,delay)
          if (option('--agent') === 'antigravity') {
            try { orcaCli(['agent','models','--agent','antigravity'],cwd,{singleAttempt:true}) }
            catch { /* Best-effort catalog warm-up before retry. */ }
          }
        }
        beforeRetry(dispatchId,taskId)
      } catch { throw error }
      continue
    }

    if (retryCount === 0) return started
    const path = started.path && workspaceKey(started.path)
    const validFolder = !creating && !expectedId && !expectedRoot && !path && Boolean(started.worktreeId && FOLDER_WORKSPACE.test(started.worktreeId))
    if (seenDispatches.has(started.dispatchId) ||
        (lockedTaskId && started.taskId !== lockedTaskId) ||
        (expectedId ? started.worktreeId !== expectedId : !path && !validFolder) ||
        (path && creating && isParent(path)) ||
        (path && (lockedPaths.size ? !lockedPaths.has(path) : !creating && !matchesExpected(path)))) {
      throw Object.assign(new RetryWorktreeConflict('Startup retry did not confirm a new dispatch in the original worktree'),started,
        {paths:[...new Set([...lockedPaths,...(started.path ? [started.path] : [])])]})
    }
    return started
  }
}
