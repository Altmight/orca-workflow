import { atomicWrite, locked, readJson, runtimePaths } from '../../plugin/src/runtime.ts'
import type { Mode } from '../../plugin/src/policy.ts'
import { overlaps, type Baseline } from './workspace.ts'

export type Task = {
  id: string
  role: 'dev' | 'research' | 'sub-research' | 'review'
  agent: 'codex' | 'dsh'
  mode: Mode
  delegation: string
  goal: string
  writable: string[]
  item?: string
  workspace: string
  cwd: string
  worktree: string
  dispatchId: string
  orcaTaskId: string
  status: 'active' | 'FROZEN' | 'accepted' | 'stopped' | 'completed' | 'stale'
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
  audit: {at:string; action:string; task:string; reason:string}[]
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

export function freeze(state: State, t: Task, reason: string) {
  t.status = 'FROZEN'
  for (const key of new Set([t.workspace,t.cwd])) {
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

export function transaction<T>(action: (state: State) => T) {
  const {state: file} = runtimePaths()
  return locked(file, () => {
    const state = readJson<State>(file, { tasks:{}, locks:{}, frozen:{}, audit:[] })
    const original = JSON.stringify(state)
    try { return action(state) }
    finally {
      // Staleness, human gates and freezes must persist even on non-zero exits.
      if (JSON.stringify(state) !== original) atomicWrite(file, JSON.stringify(state,null,2) + '\n')
    }
  })
}
