import { spawnSync } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { workspaceKey } from '../../plugin/src/runtime.ts'
import { transient } from '../../plugin/src/transient.ts'
import { gitRoot } from './workspace.ts'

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

function unwrapResult(json: Record<string,any>) {
  const inner = json?.result
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return json
  const outer: Record<string,any> = {}
  for (const [key,value] of Object.entries(json)) {
    if (key !== 'result') outer[key] = value
  }
  const merged: Record<string,any> = {...inner}
  for (const [key,value] of Object.entries(outer)) {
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
  try {
    if (run.error) {
      const output = parsedOutput(run.stdout)
      if (run.error.code === 'ETIMEDOUT') {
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
        code:output.code ?? run.error.code ?? 'outcome_unknown',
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
    let json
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
    checked(json,args[0])
    const result = unwrapResult(json)
    if (result !== json) checked(result,args[0])
    return result
  } catch (error) {
    const failure = error as Error & Record<string,any>
    // Keep the process result separate from status/code fields in the payload.
    if (args[0] === 'send') failure.exitCode = run.status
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

const LIFECYCLE_FIELDS = new Set(['state','status','outcome','stage','activity','liveness','terminalState',
  'worker','dispatch','detail','code','errno','signal','reason','verdict'])
const ACTIVE_SIGNALS = new Set([
  'live','active','running','ready','input accepted','starting','working','busy','pending','waiting','queued',
  'release pending','retained','in progress','dispatched','unsettled','unknown','outcome unknown','stop unknown','release unknown'
])
const BLOCKED_SIGNALS = new Set([...ACTIVE_SIGNALS,'reclaimable','locked','conflict','timeout','timed out','aborted'])

function normalizeLifecycle(value: unknown) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[_-]/g,' ').trim() : undefined
}

export function isAmbiguousLifecycle(field: string, value: string, isMessage = false) {
  return (isMessage || LIFECYCLE_FIELDS.has(field)) && BLOCKED_SIGNALS.has(normalizeLifecycle(value) ?? '')
}

// Callers must reject incomplete scans. Count queued values too, so wide
// payloads cannot grow the stack without bound.
export function scanOrcaValues(root: unknown,
  visit: (value: unknown, field: string, parent: string) => void,
  allowKey?: (owner: object, key: string, value: unknown) => boolean): boolean {
  const pending = [{value:root,field:'',parent:''}]
  const seen = new Set<object>()
  const arrays = new Map<string,Set<object>>()
  let nodes = 1
  while (pending.length) {
    const {value,field,parent} = pending.pop()!
    if (value && typeof value === 'object') {
      // The same array may supply values for different fields. A visit as
      // attention metadata must not suppress a subsequent visit as an outcome.
      let visited = seen
      if (Array.isArray(value)) {
        const context = JSON.stringify([field,parent])
        visited = arrays.get(context) ?? new Set<object>()
        arrays.set(context,visited)
      }
      if (visited.has(value)) continue
      visited.add(value)
      const outer = getOuterEnvelope(value)
      if (outer) {
        if (++nodes > MAX_NODES) return false
        pending.push({value:outer,field:'',parent:''})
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
        if (allowKey && !allowKey(value,Array.isArray(value) ? field : key,child)) return false
        // Arrays are transparent to field context, including nested arrays.
        pending.push(Array.isArray(value) ? {value:child,field,parent} : {value:child,field:key,parent:field})
      }
    }
    visit(value,field,parent)
  }
  return true
}

function evidence(report: Report) {
  const terminals = new Set<string>()
  const live = new Set<string>()
  let state: string | undefined, failure: string | undefined
  let hasRecord = false, invalid = false, releaseFailed = false
  let settledStage = false, observedExit = false, active = false
  const complete = scanOrcaValues(report,(value,field,parent) => {
    if ((field === 'settled' && value === false) ||
        (['unsettled','stop_unknown','release_unknown'].includes(field) && value !== false && value != null)) active = true
    if ((field === 'ok' && value === false) || (field === 'error' && value) ||
        value === 'stop_unknown' || value === 'release_unknown') invalid = true
    if ((field === 'released' && value === false) ||
        (field === 'exitCode' && value != null && value !== 0)) releaseFailed = true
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
    if (!LIFECYCLE_FIELDS.has(field)) return
    const signal = normalizeLifecycle(value)
    if (field === 'liveness' || (field === 'verdict' && parent === 'liveness')) {
      if (signal === 'exited' || signal === 'live') live.add(signal)
      else active = true
      return
    }
    if (!signal) return
    if (field === 'terminalState') terminals.add(signal)
    if (field === 'stage' && signal === 'settled') settledStage = true
    if (field === 'status' && parent === 'observation' && signal === 'exited') observedExit = true
    if (field === 'state' && ['succeeded','released'].includes(signal)) state ??= signal
    if (['state','outcome','status','stage'].includes(field) &&
        ['stopped','failed','errored','cancelled','canceled','error'].includes(signal)) failure ??= signal
    // A failed task can still be released. Only release.state describes the release.
    if ((field === 'status' || (field === 'state' && parent === 'release')) &&
        ['failed','error'].includes(signal)) releaseFailed = true
    if (BLOCKED_SIGNALS.has(signal) && !(field === 'terminalState' && signal === 'reclaimable')) active = true
  })
  invalid ||= !complete || !hasRecord
  state = failure ?? state
  const settled = Boolean(state) || settledStage
  const released = terminals.has('released')
  const reclaimable = terminals.has('reclaimable')
  const contradictory = (live.has('live') && (live.has('exited') || released)) ||
    (released && reclaimable)
  const unsafe = invalid || contradictory || active
  const conflict = unsafe || live.has('live') || reclaimable
  const exited = (settled && released) || live.has('exited') || observedExit
  const canRelease = (reclaimable || live.has('live')) && (settledStage || (state && state !== 'released'))
  return {invalid, releaseFailed, conflict, unsafe, exited, settled, state, canRelease:Boolean(canRelease),
    grace:settledStage && reclaimable}
}

export function requireRelease(report: Report) {
  const {invalid,releaseFailed} = evidence(report)
  if (invalid || releaseFailed) throw new Error('worker-release failed or returned release_unknown')
  return report
}

// Only fresh worker-show evidence can confirm an exit.
export function exitConfirmed(stop: Report, show: Report) {
  const current = evidence(show)
  return !evidence(stop).conflict && !current.conflict && current.exited
}

export function isSettledReclaimable(stop: Report, show: Report) {
  const current = evidence(show)
  return !current.unsafe && !evidence(stop).unsafe && (stop?.alreadySettled === true || current.canRelease)
}

export function settledState(show: Report): string | undefined {
  const current = evidence(show)
  if (!current.unsafe &&
      (current.settled || exitConfirmed(show,show))) return current.state ?? 'settled'
}

const SEND_METADATA = new Set(['waitingOnHuman','humanWaiting','attention','prompt','body','subject','text',
  'goal','summary','title','notes','conversationName','lastAssistantMessage','preview','command','argv'])
const SEND_OUTCOME_FIELD = /(?:state|status|outcome|stage|lifecycle|delivery|reason|details?|activity|liveness)$/i
const SEND_SUCCESS_CODES = new Set(['ok','success','succeeded','delivered','sent','accepted','recorded','queued','completed','0'])
const SEND_ERROR_FIELD = /(?:^(?:err|exception)|errors?|failures?|fault)$/i
const SEND_SUCCESS_FLAG = /^(?:ok|delivered|sent|accepted|recorded|succeeded|success)$/i
const SEND_FAILURE_FLAG = /(?:unknown|uncertain|unsettled|ambiguous|timeout|timed_?out|fail|error|cancel|abort|retry|busy|conflict)/i
const FAILURE_CODE = /(?<![a-z0-9])(?:err|fail(?:ure)?|fault|exception|not[_ -]?found|unresumable)(?![a-z0-9])/i

// A deterministic rejection on failure is contradictory on a successful send.
export const UNRESUMABLE_MESSAGE = /^(?:(?:session|dispatch|worker)[ _-]not[ _-]found|unknown[ _-](?:dispatch|recipient|session|worker)|session[ _-](?:closed|archived|deleted|terminated|unresumable)|dispatch[ _-](?:closed|deleted)|unresumable)(?::[ \t]*([\w.:-]+))?$/i
export const SYSTEM_ERROR = /(?<![a-z0-9])e[a-z0-9_]+(?![a-z0-9])/i

// Check the field itself before the walker flattens arrays or skips shared objects.
function allowSendField(_owner: object, key: string, value: unknown) {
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
  return /(?<![a-z0-9])(?:(?:outcome|send|stop|release)?unknown|uncertain|ambiguous|unsettled|e?timed?[_ -]?out|failed|error(?:ed)?|cancelled|canceled|aborted|rejected|undelivered|not[_ -]?(?:delivered|sent)|busy|conflict)(?![a-z0-9])/i.test(text)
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
    if (found || SEND_METADATA.has(field)) return
    if (value === false && SEND_SUCCESS_FLAG.test(field)) found = true
    if (value === true && SEND_FAILURE_FLAG.test(field)) found = true
    if (typeof value !== 'string' || !SEND_OUTCOME_FIELD.test(field)) return
    const text = value.trim()
    if (isUncertainSendText(text) || (/(?:reason|details?)$/i.test(field) &&
        (UNRESUMABLE_MESSAGE.test(text) || SYSTEM_ERROR.test(text) || FAILURE_CODE.test(text)))) found = true
  },send ? allowSendField : undefined)
  return !complete || found
}

export function checked(report: Report, operation?: string) {
  const send = operation === 'send'
  const emptyGateError = operation === 'gate-resolve' && Array.isArray(report?.error) && !report.error.length
  if (!report || report.ok === false || (!send && report.error && !emptyGateError) || uncertainOutcome(report,send)) {
    throw orcaError(report ?? {message:'Empty response'})
  }
  return report
}

export function showWorker(call: Adapter, worker: {dispatchId:string; cwd:string}, timing?: RetryTiming) {
  try {
    const report = checked(call(['worker-show','--dispatch',worker.dispatchId],worker.cwd,timing))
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

export function selectorPath(selector: string) {
  if (isAbsolute(selector)) return selector
  const path = selector.startsWith('path:') ? selector.slice(5) : /^(?:id:)?[^:]+::(.+)$/.exec(selector)?.[1]
  return path && isAbsolute(path) ? path : undefined
}

export function receipt(result: ReturnType<Adapter>) {
  const dispatch = result.dispatch ?? result.worker?.dispatch ?? result.worker ?? result
  const tree = result.worktree ?? dispatch.worktree ?? result.workspace ?? result.worker?.worktree
  const taskId = result.taskId ?? result.task?.id ?? result.task?.taskId ?? dispatch.taskId ??
    (typeof result.task === 'string' ? result.task : undefined)
  const dispatchId = result.dispatchId ?? dispatch.dispatchId ?? dispatch.id ??
    (typeof dispatch === 'string' ? dispatch : undefined)
  const treeId = tree?.id ?? tree?.worktreeId ?? result.worktreeId ?? dispatch.worktreeId
    ?? (typeof tree === 'string' && !tree.startsWith('path:') && !isAbsolute(tree) ? tree : undefined)
  if (!taskId || !dispatchId) {
    const error = new Error('Orca did not return task and dispatch IDs')
    throw Object.assign(error,{dispatchId:dispatchId ? String(dispatchId) : undefined})
  }
  return {
    taskId: String(taskId), dispatchId: String(dispatchId),
    path: tree?.path ?? result.worktreePath ?? dispatch.worktreePath ?? result.workspacePath ??
      (typeof tree === 'string' ? selectorPath(tree) : undefined),
    worktreeId: treeId ? String(treeId).replace(/^id:/,'') : undefined
  }
}

export class UncertainStart extends Error {
  dispatchId?: string
  taskId?: string
}

// A transport error can carry a real launch receipt. Keep the candidate
// identity even if Orca reports ok:true alongside an unknown outcome.
export function startWorker(call: Adapter, args: string[], cwd: string) {
  let reply
  try {
    reply = checked(call(args,cwd))
    return receipt(reply)
  } catch (error) {
    const records = new Set<Record<string,any>>()
    if (error && typeof error === 'object') records.add(error)
    if (reply) records.add(reply)
    let dispatchId, taskId
    const ambiguous = /unknown|timed?[_ -]?out|invalid orca response|econnreset|connection reset/i
    let uncertain = Boolean(reply) || ambiguous.test(String(error))
    for (const r of records) {
      for (const key of ['payload','error','cause','details','data','result','worker','dispatch']) {
        if (r[key] && typeof r[key] === 'object') records.add(r[key])
      }
      dispatchId ||= r.dispatchId || r.dispatch?.id || (typeof r.dispatch === 'string' && r.dispatch)
      taskId ||= r.taskId || r.task?.id || r.orcaTaskId
      if ([r.code,r.outcome,r.message,r.error].some(v => typeof v === 'string' && ambiguous.test(v))) uncertain = true
    }
    if (!uncertain && !dispatchId) throw error
    const failure = new UncertainStart('Uncertain worker-start outcome: ' + String(error),{cause:error})
    if (dispatchId) failure.dispatchId = String(dispatchId)
    if (taskId) failure.taskId = String(taskId)
    throw failure
  }
}
