import type { ReadDispatch } from './actions.ts'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { workerWorktree } from '../bundled/cli/src/orca-adapter.mjs'
import { normalizeWorkspacePath } from './policy.ts'
import { buildRoleBlueprint, isWorkingStatus, type CollaborationHierarchy, type HierarchyInput, type RoleNode } from './hierarchy.ts'
import type { Role } from './collaboration.ts'
import type { LiveAgent } from './protocol.ts'

type Row = Record<string,unknown>
const row = (v: unknown): Row => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {}
const str = (v: unknown) => typeof v === 'string' ? v : ''
const active = (task: Row) => str(task.status).toLowerCase() === 'active'
const working = (status: string) => isWorkingStatus(status) && !/^active$/i.test(status.trim())
const waiting = (status: string) => /^(waiting|blocked|idle|paused|pending|ready)$/i.test(status)
type State = 'running' | 'pending' | 'unknown' | 'settled' | 'superseded' | 'mismatch'
type Checkout = { id?: string; paths: string[] }
export type Observation = {
  state: State; terminal?: string; agent?: string; model?: string; effort?: string; binding?: string; checkout?: Checkout
}
export type Dispatch = { dispatchId: string; taskId: string; cwd?: string; worktree?: string; binding?: string }
export type ActivityOptions = {
  observations?: ReadonlyMap<string,Observation>
  collect?: (request: Dispatch) => void
}
type Indicator = { pending: number; unknown: number; details: string[]; violation?: boolean }
export type SidebarHierarchy = CollaborationHierarchy & {
  indicators?: Record<string, Indicator>
  settledCount?: number
  supersededCount?: number
  unassignedCount?: number
  unlinkedCount?: number
}

// Follow current worker metadata only, as in orca-adapter.workerIdentity.
// History, request echoes, provider IDs and transcripts cannot bind a dispatch.
// A structured stage's "worker" and "dispatch" strings are lifecycle labels.
const outcomes = new Set(['state','status','outcome','stage','phase'])
const operations = new Set(['stop','release','cleanup','settlement'])
const envelopes = new Set(['result','worker','dispatch','projection','observation','task','terminal','liveness',
  'resource','terminalresource',...operations,...outcomes])
const ended = /^(success|succeeded|failed|start_failed|settled|complete|completed|done|released|reclaimable|exited|cleaned|closed|already_?(released|settled)|closed_agent_terminal)$/
const uncertain = /^(unknown|unavailable|error|errored|invalid|unverified|unverifiable|uncertain|refused|denied|rejected|timeout|timed_out|conflict|(?:stop|release|cleanup|outcome)_(pending|unknown|failed))$/
const token = (v: unknown) => str(v).trim().replace(/([a-z])([A-Z])/g,'$1_$2').toLowerCase().replace(/[- ]/g,'_')
export function finishedProcess(status: string) {
  const state = token(status)
  return ended.test(state) || /^(stopped|cancelled|canceled|aborted|interrupted)$/.test(state)
}
const terminalFlag = /^(?:terminal|worker|dispatch)?(?:already)?(?:released|settled|exited|completed|stopped|cleaned|closed|cancelled|canceled|aborted|interrupted|failed|succeeded|done)$/
const uncertainCleanup = /^(?:release|stop|cleanup|terminal)(?:unknown|pending|unverified|uncertain|denied|rejected|refused|failed|error|timedout)$/
const lifecycle = /^(?:(?:release|cleanup|stop|terminal|worker|dispatch|settlement)(?:state|status|outcome|stage|phase|result|kind|verdict|code|exit)|result|detail|kind|verdict|reason|code|errno|signal|processaction)$/
const fieldName = (key:string) => key.replace(/[_-]/g,'').toLowerCase()

// Match orca-adapter.cancellation and workerVetoes on current worker-show
// fields. A request in progress vetoes "running" but cannot prove an exit.
const eventName = (key:string) => key.replace(/^(?:(?:dispatch|worker|agent|task|session|is|was|has(?:been)?|did)(?=[a-z]))+/,'')
const cancellation = /^(?:user(?:requested)?)?(?:cancel(?:l?ed|lation)?|stop(?:ped)?|abort(?:ed)?|interrupt(?:ed|ion)?)(?:byuser|requested)?$/
const control = /^(?:cancel(?:lation)?|abort|interrupt(?:ion)?|stop)$/
const progress = /^(?:requested|initiated|pending|confirmed|accepted|completed|active)$/
const eventCode = /^(?:stopreason|failurekind|errorcode|cancelreason|terminationreason)$/
const diagnostic = /^(?:(?:last|exit|terminal|termination|stop|failure|error)?(?:reasons?|details?|failures?|errors?|diagnostics?|causes?|message)|summary|description|notice)$/
// Do not search free text for words like "failed" or "cancelled".
const unreported = /^\s*(?:error:\s*)?worker[\s_-]+exited[\s_-]+without[\s_-]+reporting\s*(?:$|[.!:,(])/i

function stopEvidence(name: string, value: unknown, parent: string, isCode: boolean) {
  if (control.test(parent)) {
    if (progress.test(name) && value != null && value !== false) return name === 'completed' ? 'settled' : 'pending'
    if (value != null && /^(?:requested|initiated|confirmed|completed)?(?:at|time|timestamp)(?:ms)?$/.test(name)) {
      return name.startsWith('completed') ? 'settled' : 'pending'
    }
  }
  if (control.test(name) || (control.test(parent) && /^(?:state|status|outcome|result)$/.test(name))) {
    const status = token(value)
    if (progress.test(status)) return status === 'completed' ? 'settled' : 'pending'
  }
  if (typeof value === 'string' && /^(?:cancelled|canceled|stopped|aborted|interrupted)by$/.test(name) &&
      value.trim().toLowerCase() === 'user') return 'settled'
  const event = value === true ? name : isCode ? str(value).replace(/[\s_-]/g,'').toLowerCase() : ''
  if (value != null && value !== false && name.includes('requested') &&
      cancellation.test(name.replace(/(?:at|time|timestamp)(?:ms)?$/,''))) return 'pending'
  if (isCode && /^(?:e|err|operation)cancell?ed$/.test(event)) return 'settled'
  if (cancellation.test(event)) return event.includes('requested') ? 'pending' : 'settled'
}

function failureDetail(name: string, value: unknown) {
  if (!value || !(name === 'failedstage' || name.startsWith('failure'))) return false
  if (typeof value === 'string') return !!value.trim()
  if (Array.isArray(value)) return value.length > 0
  return typeof value !== 'object' || Object.keys(value).length > 0
}

function identityField(field:string, key:string, r:Row): 'dispatch'|'task'|'terminal'|undefined {
  if (key === 'dispatchid' || (key === 'id' && (field === 'dispatch' || field === 'projection' ||
      (field === 'worker' && r.dispatch === undefined)))) return 'dispatch'
  if (key === 'taskid' || key === 'orcataskid' || (field === 'task' && key === 'id')) return 'task'
  if (key === 'agentterminalhandle' || key === 'terminalhandle' || key === 'assigneehandle' ||
      (field === 'terminal' && (key === 'handle' || key === 'id'))) return 'terminal'
  if (!outcomes.has(field)) {
    if (key === 'worker' || key === 'dispatch') return 'dispatch'
    if (key === 'task' || key === 'terminal') return key
  }
}

// Worker-start can record a subdirectory while worker-show names its Git
// root. Accept only the nearest checkout, never an arbitrary ancestor.
function checkoutRoot(cwd: string) {
  for (let dir = cwd; dir; dir = dirname(dir)) {
    if (existsSync(join(dir,'.git'))) return normalizeWorkspacePath(dir)
    if (dirname(dir) === dir) break
  }
}

export function checkoutPathMatches(cwd:string, path:string) {
  const current = normalizeWorkspacePath(cwd), candidate = normalizeWorkspacePath(path)
  return !!current && !!candidate && (current === candidate ||
    (current.startsWith(candidate.endsWith('/') ? candidate : candidate + '/') && checkoutRoot(current) === candidate))
}

// A worker may omit worktree metadata. If present, every current ID and
// path must agree with the execution checkout, even in the origin's view.
function observedCheckout(request:Dispatch, input:Row): Checkout | undefined {
  const {ids,paths,invalid} = workerWorktree(input)
  if (invalid || ids.size > 1) return
  const {cwd = '',worktree = ''} = request
  const [id] = ids
  if (id && worktree.startsWith('id:')) {
    if (worktree.slice(3) !== id) return
  } else if (id?.startsWith('folder:')) {
    if (!/^folder:[\w.-]+$/.test(id) || worktree !== 'current' || !normalizeWorkspacePath(cwd) || checkoutRoot(cwd)) return
  } else if (id && !paths.size) return
  for (const path of paths.keys()) if (!checkoutPathMatches(cwd,path)) return
  return {id,paths:[...paths.keys()]}
}

export function observeDispatch(request: Dispatch, input: unknown): Observation {
  const ids = {dispatch:new Set<string>(), task:new Set<string>(), terminal:new Set<string>()}
  const currentIds = new Set<string>()
  const activity = new Set<string>()
  let invalid = false, uncertainState = false, superseded = false, settled = false, pending = false
  let live = false, owned = false, count = 0
  let runtime: Row = {}, provider: Row = {}
  function signal(value: unknown) {
    const status = token(value)
    if (status === 'superseded') superseded = true
    if (ended.test(status)) settled = true
    if (uncertain.test(status)) uncertainState = true
    if (waiting(status) && status !== 'ready') pending = true
    return status
  }
  function visit(value: unknown, field: string, depth: number, source: 'current'|'operation'|'diagnostic') {
    if (invalid || depth > 24 || ++count > 256) { invalid = true; return }
    const current = source === 'current', diagnosticOnly = source === 'diagnostic'
    if (Array.isArray(value)) {
      if (!diagnosticOnly) { invalid = true; return }
      for (const entry of value) {
        visit(entry,field,depth+1,source)
        if (invalid) return
      }
      return
    }
    if (diagnosticOnly && typeof value === 'string') {
      if (unreported.test(value)) settled = true
      return
    }
    const r = row(value)
    if (diagnosticOnly && /^(?:user|assistant|system|tool)$/i.test(str(r.role))) return
    const structured = outcomes.has(field)
    const parent = eventName(field)
    if (operations.has(field) && !Object.keys(r).length) uncertainState = true
    if (field === 'liveness' && typeof r.verdict !== 'string') uncertainState = true
    if (r.error || (Array.isArray(r.errors) ? r.errors.length : r.errors) ||
        r.ok === false || r.exactWorker === false || r.timedOut === true) invalid = true
    if (current && field === 'worker' && r.startOptions) runtime = row(row(r.startOptions).runtime)
    if (current && field === 'projection' && r.provider) provider = row(r.provider)
    for (const [raw,v] of Object.entries(r)) {
      const key = fieldName(raw)
      const name = eventName(key)
      if (!diagnosticOnly && envelopes.has(key) && v && typeof v === 'object') {
        // Cleanup operations may contradict a projection, never supply the
        // missing identity, liveness, ownership or activity of a current worker.
        visit(v,key,depth+1,current && !operations.has(key) ? 'current' : 'operation')
        continue
      }
      const code = outcomes.has(key) || (structured && ['worker','dispatch','task','terminal'].includes(key)) ||
        operations.has(key) || lifecycle.test(key) || eventCode.test(name) || control.test(name) ||
        key === 'activity' || key === 'liveness'
      const detail = diagnostic.test(name)
      if ((v === true && /^(?:denied|refused|rejected)$/.test(name)) ||
          (v === false && /^(?:success|succeeded)$/.test(name))) invalid = true
      const stop = stopEvidence(name,v,parent,code)
      if (stop === 'pending') pending = true
      if (stop === 'settled' || (name === 'failed' && v === true) || (!stop && failureDetail(name,v)) ||
          ((code || detail) && typeof v === 'string' && unreported.test(v))) settled = true
      // Only descend into known diagnostic and control records. Their IDs,
      // liveness and activity must never establish a positive observation.
      if (v && typeof v === 'object' && (detail || control.test(name))) {
        visit(v,key,depth+1,'diagnostic')
      }
      if (diagnosticOnly) continue
      const id = identityField(field,key,r)
      if (id) {
        if (typeof v !== 'string' || !v.trim() || v !== v.trim()) invalid = true
        else ids[id].add(v)
        if (current && key !== 'assigneehandle') currentIds.add(id)
        continue
      }
      if (key === 'ownerdispatchid' && v !== request.dispatchId) {
        if (typeof v === 'string' && v.trim()) superseded = true
        else invalid = true
      }
      if (v && ['followedby','handedonto','supersededby'].includes(key)) superseded = true
      if (uncertainCleanup.test(key)) {
        if (v != null && v !== false) uncertainState = true
      } else if (terminalFlag.test(key)) {
        if (v === true) settled = true
        else if (v !== false) uncertainState = true
      }
      if (v != null && /^(?:completed|settled|released|exited|stopped|cancelled|canceled|aborted|interrupted|releasecompleted)at(?:ms)?$/.test(name)) settled = true
      if ((key === 'exitcode' || key === 'terminalexitcode') && v != null) {
        if (Number.isSafeInteger(v) || /^-?\d+$/.test(str(v))) settled = true
        else uncertainState = true
      }
      if (v === false && ['live','active','running','verified','exactworker','owned'].includes(key)) uncertainState = true
      if (!stop && operations.has(key) && v != null && v !== false && token(v) !== 'not_requested') uncertainState = true
      if (!stop && !current && (outcomes.has(key) || key === 'result' || key === 'verdict' || key === 'ok') &&
          token(v) !== 'not_requested') uncertainState = true
      if ((key === 'waitingonhuman' && v === true) || (key === 'agentwait' && v)) pending = true
      const status = code ? signal(v) : ''
      if (key === 'activity' && current) activity.add(status)
      if (key === 'liveness' || (field === 'liveness' && key === 'verdict')) {
        if (status !== 'live') uncertainState = true
        else if (current) live = true
      }
      if (key === 'terminalstate') {
        if (status !== 'active') uncertainState = true
        else if (current) owned = true
      }
      if ((/^(?:release|cleanup|stop)(?:state|status|outcome|result)$/.test(key) && token(v) !== 'not_requested') ||
          (key === 'processaction' && v != null) ||
          ((key === 'ownershipstate' || (['resource','terminalresource'].includes(field) && key === 'state')) && v !== 'owned') ||
          (field === 'observation' && key === 'status' && v !== 'live') ||
          (field === 'projection' && key === 'outcome' && v !== 'in_progress')) uncertainState = true
    }
  }
  visit(input,'',0,'current')
  const matches = (kind:'dispatch'|'task', id:string) =>
    currentIds.has(kind) && /^[\w][\w.:-]*$/.test(id) && ids[kind].size === 1 && ids[kind].has(id)
  if (invalid || !matches('dispatch',request.dispatchId) || !matches('task',request.taskId) || ids.terminal.size > 1) return {state:'unknown'}
  const checkout = observedCheckout(request,row(input))
  if (!checkout) return {state:'mismatch'}
  // A path-only start may first acquire its checkout ID in worker-show.
  // Keep it with this observation until the final workspace.list arrives.
  const observation: Observation = {state:'unknown'}
  if (checkout.id || checkout.paths.length) observation.checkout = checkout
  if (superseded || settled) return {...observation,state:superseded ? 'superseded' : 'settled'}
  const [terminal] = ids.terminal
  if (uncertainState || !live || !owned || !currentIds.has('terminal')) return observation
  const [status] = activity
  if (pending || (activity.size === 1 && waiting(status))) return {...observation,state:'pending',terminal}
  if (activity.size !== 1 || !working(status)) return observation
  return {...observation,state:'running',terminal,agent:str(provider.id),model:str(runtime.model) || str(provider.model),effort:str(runtime.effort)}
}

// Limit work even when state.json contains thousands of historical entries.
// Failures never reuse a previous positive observation.
export async function readActivity(targets: Dispatch[], read: ReadDispatch) {
  const results = new Map<string,Observation>()
  const deadline = Date.now() + 2400
  let next = 0
  async function probe() {
    while (next < targets.length && next < 16 && deadline > Date.now()) {
      const request = targets[next++]
      try {
        const result = await read(request.dispatchId, Math.max(1,deadline - Date.now()))
        const observation = observeDispatch(request,result)
        if (request.binding) observation.binding = request.binding
        results.set(request.dispatchId,observation)
      } catch { results.set(request.dispatchId,{state:'unknown'}) }
    }
  }
  await Promise.all(Array.from({length:Math.min(4,targets.length)},probe))
  return results
}

export function branchKey(node: RoleNode, parent?: RoleNode) {
  return node.role === 'helper' ? parent?.role + '-helper' : node.role
}

function taskBranch(task: Row, tasks: ReadonlyMap<string,Row>) {
  const role = str(task.role), parent = tasks.get(str(task.parent))
  if (role === 'sub-helper' || role === 'sub-research') {
    if (parent?.role === 'dev') return role === 'sub-helper' ? 'dev-helper' : role
    if (role === 'sub-helper' && parent?.role === 'review') return 'review-helper'
    return ''
  }
  return role === 'helper' ? '' : role
}

function processStatus(agents: LiveAgent[]): State {
  if (agents.some(a => finishedProcess(a.status))) return 'settled'
  if (agents.length && agents.every(a => working(a.status))) return 'running'
  return agents.some(a => waiting(a.status)) ? 'pending' : 'unknown'
}

function dispatchBinding(id:string, task:Row) {
  return JSON.stringify([id,task.role,task.parent,task.rev,task.orcaTaskId,task.dispatchId,task.workspace,
    task.cwd,task.worktree,task.collaborationWorkspaceId,task.collaborationBot,task.collaborationSource])
}

// Keep the CLI's historical task tree contract separate. The sidebar starts
// from assignments only, then adds fresh evidence for each exact role branch.
export function sidebarHierarchy(input: HierarchyInput & ActivityOptions & {
  tasks: ReadonlyMap<string,Row>
  acceptsCheckout?: (checkout: Checkout, cwd: string) => boolean
}) {
  const { tasks, liveAgents = [], collect } = input
  const observations = input.observations && new Map(input.observations)
  const blueprint = buildRoleBlueprint({...input,tasks:undefined,liveAgents:[]})
  const branches = new Map<string,RoleNode>()
  function visit(node: RoleNode, parent?: RoleNode) {
    branches.set(branchKey(node,parent),node)
    for (const child of node.children) visit(child,node)
  }
  visit(blueprint)
  const indicators: Record<string,Indicator> = {}
  const owners = new Map<string,number>(), previous = new Set<string>()
  const terminals = new Map<string,string | null>()
  const assigned = new Map<string,string | null>()
  function claim(index: Map<string,string | null>, handle: string, id: string) {
    if (handle) index.set(handle,!index.has(handle) || index.get(handle) === id ? id : null)
  }
  const linked = new Set<LiveAgent>()
  const roleActivity: Partial<Record<Role,number>> = {}
  let activeTaskCount = 0, pendingReviewCount = 0, settledCount = 0, supersededCount = 0, unassignedCount = 0
  for (const [key,task] of tasks) {
    const id = str(task.dispatchId)
    if (id) owners.set(id,(owners.get(id) ?? 0)+1)
    // A final disk read may replace just one task while its peers remain
    // live. Discard its terminal claim as well as its running model.
    const {binding,checkout} = observations?.get(id) ?? {}
    if (binding && (!active(task) || task.operation || task.pendingGateId || input.frozenIds?.has(key) ||
        task.followedBy || task.supersededBy || binding !== dispatchBinding(key,task))) {
      observations?.set(id,{state:'unknown'})
    } else if (checkout && input.acceptsCheckout?.(checkout,str(task.cwd) || str(task.workspace)) === false) {
      observations?.set(id,{state:'mismatch'})
    }
    if (Array.isArray(task.previousDispatchIds)) for (const old of task.previousDispatchIds) previous.add(str(old))
  }
  for (const [id,{terminal}] of observations ?? []) {
    if (!terminal || previous.has(id) || owners.get(id) !== 1) continue
    claim(terminals,terminal,id)
  }
  for (const agent of liveAgents) {
    if (agent.dispatchId && !finishedProcess(agent.status)) claim(assigned,agent.terminalId || agent.id,agent.dispatchId)
  }
  // An explicit current owner disambiguates a terminal reused by a follow-up.
  for (const [handle,id] of assigned) terminals.set(handle,id)
  for (const [id,task] of tasks) {
    const key = taskBranch(task,tasks), node = branches.get(key)
    const status = str(task.status).toLowerCase()
    const parent = tasks.get(str(task.parent))
    const review = task.role === 'review'
    const pendingReview = review && status === 'completed' && parent && active(parent) && !parent.pendingGateId && parent.latestReview === id
    const alert = (!!task.pendingGateId && status !== 'stopped') || input.frozenIds?.has(id) || status === 'frozen'
    const violation = task.scopeViolationPending === true || !!(parent && active(parent) &&
      [row(task.helperResult).outOfScopePaths,task.outOfScopePaths].some(paths => Array.isArray(paths) && paths.length))
    if (!active(task) && !pendingReview && !alert && !violation && !['pending','pending-review'].includes(status)) continue
    const dispatchId = str(task.dispatchId), taskId = str(task.orcaTaskId)
    const obsolete = !!task.followedBy || !!task.supersededBy || (!!dispatchId && previous.has(dispatchId))
    const unique = !!dispatchId && owners.get(dispatchId) === 1 && !obsolete
    const observed = unique ? observations?.get(dispatchId) : undefined
    // An explicit dispatch takes precedence over a recycled terminal. Never
    // use one unqualified process to corroborate two different dispatches.
    const terminal = observed?.terminal
    const matches = unique ? liveAgents.filter(a => {
      if (a.dispatchId) return a.dispatchId === dispatchId
      const handle = a.terminalId || a.id
      if (terminals.has(handle)) return terminals.get(handle) === dispatchId
      return handle === dispatchId || a.id === dispatchId
    }) : []
    const processState = processStatus(matches)
    if (active(task) && unique && taskId && !alert && !task.operation) collect?.({
      dispatchId,taskId,cwd:str(task.cwd) || str(task.workspace),worktree:str(task.worktree),binding:dispatchBinding(id,task)
    })
    if (observed?.state === 'mismatch') continue
    let state: State = !active(task) || alert ? 'pending' : obsolete ? 'superseded' :
      task.operation || (observations && taskId && !observed) ? 'unknown' : observed?.state ?? processState
    if (active(task) && !alert && !task.operation && state !== 'superseded' && processState === 'settled') state = 'settled'
    if (state === 'running') {
      if (matches.length && processState !== 'running') state = processState
      else if (terminal && terminals.get(terminal) !== dispatchId) state = 'unknown'
    }
    if (state === 'settled' || state === 'superseded') {
      if (state === 'settled') settledCount++
      else supersededCount++
      continue
    }
    if (active(task)) {
      activeTaskCount++
      const role = task.role === 'sub-research' ? 'research' : task.role === 'sub-helper' ? 'helper' : task.role
      if (role === 'dev' || role === 'research' || role === 'review' || role === 'helper' || role === 'leader') {
        roleActivity[role] = (roleActivity[role] ?? 0) + 1
      }
    }
    if (review && (active(task) || pendingReview || status.startsWith('pending'))) pendingReviewCount++
    if (!node || input.mode === 'off') { unassignedCount++; continue }
    for (const agent of matches) linked.add(agent)
    const indicator = indicators[key] ??= {pending:0,unknown:0,details:[]}
    if (violation) indicator.violation = true
    if (state === 'running') {
      node.active = true
      node.activeCount = (node.activeCount ?? 0) + 1
    } else if (state === 'unknown') indicator.unknown++
    else if (active(task) || alert || pendingReview || status.startsWith('pending')) indicator.pending++
    if (!active(task)) continue
    const actual = state === 'running' && (observed?.model || observed?.effort)
    const route = (actual ? [observed?.agent,observed?.model,observed?.effort] :
      [str(task.effectiveAgent) || str(task.agent),str(task.effectiveModel) || str(task.model),str(task.effort)])
      .filter((v): v is string => !!v).map(v => Array.from(v).slice(0,80).join('')).join(' · ')
    if (task.fallbackUsed === true && route) node.fallbackBadge = route
    const detail = (actual ? '运行' : '派发') + ' · ' + route
    if (route && indicator.details.length < 3 && !indicator.details.includes(detail)) indicator.details.push(detail)
  }
  const hierarchy: SidebarHierarchy = {
    view:'blueprint',mode:input.mode,preset:input.profile.preset,blueprint,liveRoots:[],indicators,
    activeTaskCount,pendingReviewCount,runningAgentCount:input.runningAgentCount ?? 0,settledCount,supersededCount,unassignedCount,
    unlinkedCount:liveAgents.filter(a => working(a.status) && !linked.has(a)).length
  }
  return {hierarchy,roleActivity}
}
