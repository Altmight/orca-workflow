import { atomicWrite as writeOnce, locked, readJson, runtimePaths, workspaceKey } from '../../plugin/src/runtime.ts'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { unlinkSync } from 'node:fs'
import type { Bot, Mode } from '../../plugin/src/policy.ts'
import { overlaps, type Baseline } from './workspace.ts'
import { checkWorkerWorktree, RetryIdentityConflict, RetryWorktreeConflict, type UncertainStart } from './orca-adapter.ts'
import type { ReworkPacket } from './rework.ts'

// Windows readers can briefly prevent replacement. Retry only the same
// serialized write under the existing lock, never the transaction callback.
export function atomicWrite(file: string, text: string) {
  for (let attempt = 0;; attempt++) {
    try { return writeOnce(file,text) }
    catch (error) {
      const {code,syscall} = error as NodeJS.ErrnoException
      if (process.platform !== 'win32' || syscall !== 'rename' || attempt >= 5 ||
          (code !== 'EPERM' && code !== 'EBUSY')) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10 * 2 ** attempt)
    }
  }
}

export type EffortFallback = { requested:string; applied:string | null; reason:string; source:string }

export type HelperRoute = {
  requestedAgent?: string; requestedModel?: string | null
  effectiveAgent?: string; effectiveModel?: string | null
  fallbackUsed?: boolean; fallbackReason?: string | null
}
export type Task = HelperRoute & {
  helperUses?: number
  helperBound?: boolean
  scopeViolationPending?: boolean
  helperResult?: { ok:boolean; exitCode:number | null; summary:string; reason?:string;
    evidence:{file:string; line:number; note:string}[]; changedPaths:string[]; outOfScopePaths:string[] }
  id: string
  role: 'dev' | 'research' | 'sub-research' | 'review' | 'sub-helper'
  agent: 'antigravity' | 'codex' | 'dsh' | 'claude'
  mode: Mode
  delegation: string
  goal: string
  writable: string[]
  item?: string
  workspace: string
  cwd: string
  worktree: string
  needsWorktreeConfirmation?: boolean
  dispatchId: string
  orcaTaskId: string
  deps?: string[]
  orcaDeps?: string[]
  recipe?: string
  escalate?: boolean
  status: 'active' | 'FROZEN' | 'frozen' | 'accepted' | 'stopped' | 'completed' | 'stale'
  operation?: string
  operationId?: string
  lease?: {owner:string; pid:number; startedAt:string; operation:string; taskId:string}
  updateSequence?: number
  createdAt?: string
  updatedAt?: string
  completedAt?: string
  model?: string
  effort?: string
  collaborationSource?: string
  collaborationBot?: Bot
  collaborationWorkspaceId?: string
  effortSource?: string
  effortFallback?: EffortFallback
  criteria?: string
  reviewCriteria?: string
  pendingGateId?: string
  lastAuthorizedGate?: {gateId:string; reason:string; at:string; rev:number}
  nextReworkFresh?: boolean
  previousDispatchIds?: string[]
  previousOrcaTaskIds?: string[]
  lastReworkPacket?: ReworkPacket
  reworkHistory?: {at:string; rev:number; attempt:number; source:string; mode:string; dispatchId:string; summary:string}[]
  parent?: string
  children: string[]
  latestReview?: string
  baseline?: Baseline
  initialHead?: string
  manifest?: Record<string, string>
  verifyCmd?: string
  verifyResult?: { ok: boolean; exitCode: number | null; baselineSha: string; at: string; summary: string }
  rev: number
  reworkUsed: number
  maxRework: number
  verdict?: string
  summary?: string
  checks?: string[]
  violations?: string[]
  gateId?: string
  note?: string
}

export type State = {
  tasks: Record<string,Task>
  locks: Record<string,string>
  frozen: Record<string,string[]>
  audit: (HelperRoute & {changedPaths?:string[]; outOfScopePaths?:string[]; at:string; action:string; task:string; reason:string; gateId?:string; effortFallback?:EffortFallback;
    orcaGateId?:string; orcaGateResolved?:boolean; orcaGateError?:string})[]
}

export function task(state: State, id: string) {
  if (!Object.hasOwn(state.tasks, id)) throw new Error('Unknown task: ' + id)
  return state.tasks[id]
}

export function inWorkspace(t: Task, path: string) {
  return overlaps(t.workspace, path) || overlaps(t.cwd, path)
}

export function checkFrozen(state: State, ...paths: string[]) {
  for (const path of paths) {
    const frozen = Object.keys(state.frozen).find(key => overlaps(path, key))
    if (frozen) throw new Error('FROZEN workspace: ' + frozen + ' (' + state.frozen[frozen].join(', ') + ')')
  }
}

export function isFrozen(state: State, t: Task) {
  return t.status === 'FROZEN' || t.status === 'frozen' || Object.hasOwn(state.frozen,t.id) ||
    Object.values(state.frozen).some(ids => ids.includes(t.id))
}

export function available(t: Task) {
  if (t.operation) throw new Error('Task busy: ' + t.id + ' (' + t.operation + ')')
  return t
}

export function assertNoHelperWriter(state: State, id: string) {
  const writer = Object.values(state.tasks).find(t => t.parent === id && t.role === 'sub-helper' && t.writable.length &&
    (t.status === 'active' || isFrozen(state,t)))
  if (writer) throw new Error('Writable helper still active. Settle or stop ' + writer.id + ' first.')
}

export function activeDev(state: State, id: string, expected?: Task, completingReview?: string) {
  const dev = task(state,id)
  if (isFrozen(state,dev)) {
    const reason = state.audit.findLast(a => a.task === id && a.action === 'freeze')?.reason ?? dev.note ?? state.frozen[id]
    throw new Error('FROZEN workspace for ' + id + ': ' + (reason || 'unknown') + '. Check Orca before orca-wf unfreeze ' + id)
  }
  checkFrozen(state,dev.workspace,dev.cwd)
  if (dev.status !== 'active' || dev.role !== 'dev') throw new Error('Expected active dev task')
  if (Object.values(state.tasks).some(t => t.parent === id && t.role === 'review' &&
      (t.operation === 'worker-start' || t.operation === 'resume') && t.id !== completingReview)) throw new Error('Review launch in progress for ' + id)
  assertNoHelperWriter(state,id)
  if (Object.entries(state.locks).some(([path,owner]) => owner !== id && overlaps(path,dev.cwd))) {
    throw new Error('Conflicting write lock for ' + id)
  }
  if (expected) assertUnchanged(dev,expected)
  return available(dev)
}

// Compare persisted snapshots, including revision, dispatch, lease context and review identity.
export function assertUnchanged(current: Task, expected: Task) {
  if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('Task changed during operation: ' + expected.id)
}

export function freeze(state: State, t: Task, reason: string, actualPath = t.cwd, candidates: string[] = []) {
  t.status = 'FROZEN'
  if (t.role !== 'sub-helper') for (const key of new Set([t.workspace,t.cwd,actualPath,...candidates])) {
    const ids = state.frozen[key] ??= []
    if (!ids.includes(t.id)) ids.push(t.id)
  }
  state.audit.push({at:new Date().toISOString(), task:t.id, action:'freeze', reason})
}

export function release(state: State, t: Task) {
  for (const [key,owner] of Object.entries(state.locks)) {
    if (owner === t.id) delete state.locks[key]
  }
}

export function reserve(t: Task, operation: string) {
  available(t)
  t.operation = operation
  t.operationId = randomUUID()
  t.lease = {owner:hostname(),pid:process.pid,startedAt:new Date().toISOString(),operation,taskId:t.id}
  return t
}

export function clearReservation(t: Task) {
  delete t.operation
  delete t.operationId
  delete t.lease
}

export function reconcile(id: string, reason: string) {
  return transaction(state => {
    const t = task(state,id)
    if (!t.operation || !t.operationId || t.status !== 'active') throw new Error('No pending reservation for ' + id)
    const lease = t.lease
    if (lease) {
      if (lease.owner !== hostname() || lease.taskId !== id || lease.operation !== t.operation ||
          !Number.isSafeInteger(lease.pid) || lease.pid < 1) throw new Error('Unverifiable reservation owner')
      try {
        process.kill(lease.pid,0)
        throw new Error('Reservation owner is still running')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    const detail = 'Abandoned reservation ' + t.operationId + ' ' + JSON.stringify(lease ?? t.operation) + ': ' + reason
    clearReservation(t)
    freeze(state,t,detail)
    return t
  })
}

export function invalidateReviews(state: State, dev: Task) {
  for (const review of Object.values(state.tasks)) {
    if (review.role === 'review' && review.parent === dev.id && review.status === 'completed') {
      review.status = 'stale'
      delete review.verdict
    }
  }
}

// Native IDs are unique across local tasks, including completed reviewers.
// A retry can retain its own native Task, but never reuse a retired dispatch.
function workerConflict(state: State, owner: Task, dispatchId?: string, taskId?: string) {
  for (const t of Object.values(state.tasks)) {
    if (dispatchId && ((t.id !== owner.id && dispatchId === t.dispatchId) || t.previousDispatchIds?.includes(dispatchId))) {
      return 'Dispatch ' + dispatchId + ' already belongs to task ' + t.id
    }
    if (taskId && ((t.id !== owner.id && taskId === t.orcaTaskId) || t.previousOrcaTaskIds?.includes(taskId))) {
      return 'Native Task ' + taskId + ' already belongs to task ' + t.id
    }
  }
}

export class WorkerConflict extends Error {}

export function assertWorkerAvailable(state: State, owner: Task, dispatchId: string, taskId: string) {
  const conflict = workerConflict(state,owner,dispatchId,taskId)
  if (conflict) throw new WorkerConflict(conflict)
}

// An unchanged reservation does not rule out another task claiming these
// IDs since the last host read. Recheck both in the same transaction.
export function assertWorkerLease(state: State, lease: Task) {
  assertUnchanged(task(state,lease.id),lease)
  assertWorkerAvailable(state,lease,lease.dispatchId,lease.orcaTaskId)
}

export function startGuards(lease: Task, validate: (state: State) => void) {
  function verify(dispatchId?: string, taskId?: string, retry = false) {
    transaction(state => {
      assertWorkerLease(state,lease)
      checkFrozen(state,lease.workspace,lease.cwd)
      if (dispatchId && taskId) {
        if (dispatchId === lease.dispatchId || (lease.operation !== 'resume' && taskId === lease.orcaTaskId)) {
          throw new WorkerConflict('Startup candidate reuses the current worker')
        }
        assertWorkerAvailable(state,lease,dispatchId,taskId)
      }
      validate(state)
      if (retry) state.audit.push({task:lease.id,at:new Date().toISOString(),action:'startRetry',
        reason:JSON.stringify({failure:'startFailed',dispatchId,taskId})})
    })
  }
  return {verify,beforeRetry:(dispatchId?:string,taskId?:string) => verify(dispatchId,taskId,true)}
}

export function rotateWorker(state: State, dev: Task, dispatchId: string, taskId: string) {
  assertWorkerAvailable(state,dev,dispatchId,taskId)
  if (dev.dispatchId) (dev.previousDispatchIds ??= []).push(dev.dispatchId)
  if (dev.orcaTaskId && dev.orcaTaskId !== taskId) (dev.previousOrcaTaskIds ??= []).push(dev.orcaTaskId)
  state.audit.push({task:dev.id,at:new Date().toISOString(),action:'rotate-worker',
    reason:JSON.stringify({from:[dev.dispatchId,dev.orcaTaskId],to:[dispatchId,taskId]})})
  dev.dispatchId = dispatchId
  dev.orcaTaskId = taskId
}

type GateResult =
  | {operation:'gate-create'; remoteGateId?:string}
  | {operation:'authorize-rework'; gateId:string; reason:string; at:string;
      sync?:{orcaGateId:string; orcaGateResolved:boolean; orcaGateError?:string}}

export function applyGateResult(state: State, dev: Task, result: GateResult) {
  clearReservation(dev)
  if (result.operation === 'gate-create') {
    if (result.remoteGateId) dev.gateId = result.remoteGateId
  } else {
    const {gateId,reason,at,sync} = result
    dev.rev = (dev.rev ?? 1) + 1
    dev.reworkUsed = 0
    delete dev.pendingGateId
    delete dev.gateId
    dev.lastAuthorizedGate = {gateId,reason,at,rev:dev.rev}
    dev.nextReworkFresh = true
    state.audit.push({at,task:dev.id,action:sync ? 'authorize_rework' : 'authorize-rework',
      reason:gateId + ': ' + reason,gateId,...sync})
  }
  return dev
}

type Recovery = {reason:string; dispatchId?:string; taskId?:string; path?:string; paths?:string[];
  gate?:{snapshot:string; childCount?:number; result:GateResult}}

// A sub-research launch already in flight may append a child while Orca
// handles the gate. Bind the original prefix and every other task field
// except the two recency fields bumped by that registration. Older receipts
// without a child count retain their full-snapshot comparison.
function gateSnapshot(t: Task, childCount?: number) {
  const snapshot = childCount === undefined || !Array.isArray(t.children) ? t : {
    ...t,children:t.children.slice(0,childCount),updatedAt:undefined,updateSequence:undefined
  }
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
}

function saveRecovery(reserved: Task, recovery: Recovery): never {
  const path = runtimePaths().state + '.' + reserved.operationId + '.recovery.json'
  try { atomicWrite(path,JSON.stringify(recovery)) }
  catch (writeError) { throw new Error(recovery.reason + '. Could not save receipt: ' + String(writeError)) }
  throw new Error(recovery.reason + '. Recovery receipt saved to ' + path)
}

export function finalizeGate(reserved: Task, result: GateResult) {
  const childCount = reserved.children?.length
  const snapshot = gateSnapshot(reserved,childCount)
  const owns = (dev: Task) => dev.operationId === reserved.operationId && dev.operation === result.operation
  try {
    return transaction(state => {
      const dev = task(state,reserved.id)
      if (!owns(dev)) throw new Error('Gate reservation replaced')
      if (gateSnapshot(dev,childCount) !== snapshot) {
        clearReservation(dev)
        throw new Error('Task changed during operation: ' + reserved.id)
      }
      return applyGateResult(state,dev,result)
    })
  } catch (error) {
    // A validation error may have already cleared the lease, or another
    // writer may have replaced it. Only persist an outstanding result.
    let outstanding = true
    try { outstanding = previewState(state => Object.hasOwn(state.tasks,reserved.id) && owns(state.tasks[reserved.id])) }
    catch { /* A transient state read failure must not prevent writing the receipt. */ }
    if (!outstanding) throw error
    saveRecovery(reserved,{reason:String(error) + ' finalizing ' + result.operation + ' for ' + reserved.id,
      gate:{snapshot,childCount,result}})
  }
}

function applyRecovery(state: State, t: Task, recovery: Recovery) {
  const gate = recovery.gate
  if (gate && gate.result.operation !== t.operation) return
  if (gate && gate.snapshot === gateSnapshot(t,gate.childCount)) {
    applyGateResult(state,t,gate.result)
    return
  }
  const {reason,dispatchId,taskId,path} = recovery
  const initialLaunch = t.operation === 'worker-start'
  clearReservation(t)
  // A delayed receipt can race another task's commit. Keep conflicting
  // candidates in the audit only, even after a subsequent unfreeze.
  const conflict = workerConflict(state,t,dispatchId,taskId)
  if (!conflict && taskId && !t.orcaTaskId) t.orcaTaskId = taskId
  if (!conflict && dispatchId && dispatchId !== t.dispatchId) {
    if (t.dispatchId) {
      rotateWorker(state,t,dispatchId,taskId ?? '')
      invalidateReviews(state,t)
      delete t.verifyResult
    } else {
      t.dispatchId = dispatchId
      t.orcaTaskId = taskId ?? ''
      // A lost receipt leaves the launch selector unresolved. Pin the
      // reservation's directory, never a path from the uncertain reply.
      if (initialLaunch && t.role === 'dev' && t.worktree === 'current' && t.workspace === t.cwd) {
        t.worktree = 'path:' + t.cwd
        t.needsWorktreeConfirmation = true
      }
    }
  }
  const parent = t.parent && state.tasks[t.parent]
  if (parent && t.role !== 'sub-helper' && !parent.children.includes(t.id)) parent.children.push(t.id)
  freeze(state,t,conflict ? reason + '. ' + conflict : reason,path,recovery.paths)
}

type Candidate = Pick<UncertainStart,'dispatchId'|'taskId'|'paths'|'tree'> & {
  path?:string; worktreeId?:string; verifiedId?:string
}

// Check both successful receipts and partial transport errors before storing
// any replacement IDs, including in a deferred recovery file.
function replacementEvidence(reserved: Task, candidate: Candidate) {
  const {tree,path,worktreeId,verifiedId} = candidate
  const ids = new Set(tree?.ids)
  if (worktreeId) ids.add(worktreeId)
  const paths = new Map(tree?.paths)
  for (const p of candidate.paths ?? []) paths.set(workspaceKey(p),p)
  if (path) paths.set(workspaceKey(path),path)
  const evidence = {ids,paths,invalid:Boolean(tree?.invalid || paths.size > 1)}
  let conflict = false
  try {
    const worktree = verifiedId ? 'id:' + verifiedId : reserved.worktree
    checkWorkerWorktree(evidence,{cwd:reserved.cwd,worktree})
    if (verifiedId && reserved.worktree.startsWith('id:') && worktree !== reserved.worktree) conflict = true
  } catch { conflict = true }
  const detail = ' Worktree evidence' + (conflict ? ' conflicts' : '') +
    ' (IDs [' + [...ids].join(', ') + '], paths [' + [...paths.values()].join(', ') + '])'
  return {conflict,detail,paths:[...paths.keys()]}
}

// Never rewrite a competing writer's state. If contention outlasts the retry
// budget, leave the receipt beside state.json for the next holder of this
// exact reservation. A stale receipt cannot be applied to another operation.
export function failReservation(reserved: Task, error: unknown, uncertain: boolean,
  started?: Candidate, context?:string, audit?: { action: string; reason: string }): never {
  // Only an initial dispatch reserves worker-start. A rework can send or
  // launch, so only its explicit launch receipt can supply replacement IDs.
  const launchError = reserved.operation === 'worker-start' ? error as typeof started : undefined
  const dispatchId = started?.dispatchId || launchError?.dispatchId
  const dispatch = dispatchId || reserved.dispatchId
  const taskId = started?.taskId || launchError?.taskId
  const replacement = started && (reserved.operation === 'resume' || reserved.operation === 'rework')
    ? replacementEvidence(reserved,started) : undefined
  const auditOnly = error instanceof WorkerConflict || error instanceof RetryIdentityConflict || replacement?.conflict ||
    (replacement && error instanceof RetryWorktreeConflict)
  const detail = context ? (error instanceof Error ? error.message : String(error)) + ' (' + context + ')' : String(error)
  const reason = detail + ' (' + reserved.operation + ' for ' + reserved.id + (dispatch ? ' dispatchId ' + dispatch : '') +
    (taskId ? ' taskId ' + taskId : '') + ')' + (auditOnly && replacement ? replacement.detail : '') +
    (uncertain ? ' Check orca orchestration worker-list before orca-wf unfreeze ' + reserved.id : '')
  // A conflicting owner could be pruned before recovery acquires the lock.
  // Once rejected, these IDs are audit evidence only.
  const candidate = auditOnly ? {} : {dispatchId,taskId}
  const recovery = {reason,...candidate,path:started?.path,paths:replacement?.paths ?? started?.paths ?? launchError?.paths}
  try {
    transaction(state => {
      const t = task(state,reserved.id)
      if (t.operationId !== reserved.operationId) throw new Error('Reservation replaced')
      if (uncertain) applyRecovery(state,t,recovery)
      else {
        if (reserved.operation === 'worker-start') {
          delete state.tasks[t.id]
          release(state,t)
        } else clearReservation(t)
        if (audit) state.audit.push({at:new Date().toISOString(),task:reserved.id,action:audit.action,reason:audit.reason})
      }
    })
  } catch (commitError) {
    recovery.reason += '. Could not commit: ' + String(commitError)
    saveRecovery(reserved,recovery)
  }
  if (uncertain) throw new Error('FROZEN: ' + reason)
  if (context) throw new Error(detail,{cause:error})
  throw error
}

function withStateLock<T>(file: string, action: () => T) {
  const retries = Number(process.env.ORCA_WF_LOCK_RETRIES ?? 5)
  const limit = Number.isInteger(retries) && retries >= 0 ? Math.min(10,retries) : 5
  for (let attempt = 0;; attempt++) {
    let entered = false
    try {
      return locked(file,() => {
        entered = true
        return action()
      })
    } catch (error) {
      // Only retry acquisition. Never repeat a transaction's side effects.
      if (entered || attempt >= limit || !(error instanceof Error) || error.message !== 'Busy lock: ' + file + '.lock') throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.min(10 * 2 ** attempt,160))
    }
  }
}

function readState(file: string) {
  return readJson<State>(file, { tasks:{}, locks:{}, frozen:{}, audit:[] })
}

// State is replaced atomically. A preview needs only the last committed
// snapshot, without a lock file or any recovery side effects.
export function previewState<T>(action: (state: State) => T) {
  return action(readState(runtimePaths().state))
}

export function transaction<T>(action: (state: State) => T) {
  const {state: file} = runtimePaths()
  return withStateLock(file, () => {
    const state = readState(file)
    const original = JSON.stringify(state)
    const before = new Map(Object.values(state.tasks).map(t => [t.id,JSON.stringify(t)]))
    const recovered: string[] = []
    let sequence = 0
    for (const t of Object.values(state.tasks)) {
      sequence = Math.max(sequence,t.updateSequence ?? 0)
      if (!t.operationId || !/^[a-f0-9-]{36}$/.test(t.operationId)) continue
      const path = file + '.' + t.operationId + '.recovery.json'
      const recovery = readJson<Recovery | null>(path,null)
      if (!recovery) continue
      applyRecovery(state,t,recovery)
      recovered.push(path)
    }
    try { return action(state) }
    finally {
      // Staleness, human gates and freezes must persist even on non-zero exits.
      if (JSON.stringify(state) !== original) {
        const now = new Date().toISOString()
        const changed = Object.values(state.tasks).filter(t => before.get(t.id) !== JSON.stringify(t))
        // Preserve relative recency when one sync updates multiple workers at once.
        changed.sort((a,b) => (a.updateSequence ?? 0) - (b.updateSequence ?? 0))
        for (const t of changed) {
          if (!before.has(t.id)) t.createdAt ??= now
          t.updatedAt = now
          t.updateSequence = ++sequence
          if (['accepted','completed','stale','stopped'].includes(t.status)) t.completedAt = now
        }
        atomicWrite(file, JSON.stringify(state,null,2) + '\n')
        for (const path of recovered) unlinkSync(path)
      }
    }
  })
}
