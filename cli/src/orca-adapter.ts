import { spawnSync } from 'node:child_process'
import { isAbsolute } from 'node:path'

export type Adapter = (args: string[], cwd: string) => Record<string, any>

export function orcaTimeoutMs(args: string[]) {
  const limit = Number(process.env.ORCA_CLI_TIMEOUT_MS)
  if (Number.isSafeInteger(limit) && limit > 0) return limit
  return ['worker-show','worker-read','worktree'].includes(args[0]) ? 10000 : 60000
}

export const orca: Adapter = (args, cwd) => {
  const command = args[0] === 'worktree' ? args : ['orchestration', ...args]
  const timeout = orcaTimeoutMs(args)
  let input: string | undefined
  const spec = command.indexOf('--spec')
  if (args[0] === 'worker-start' && spec >= 0 && command[spec+1].length > 7000) {
    input = command[spec+1]
    command.splice(spec,2,'--spec-file','-')
  }
  const run = spawnSync(process.env.ORCA_CLI_COMMAND || 'orca',
    [...command, '--environment', 'local', '--json'],
    {cwd, input, timeout, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024})
  if (run.error?.code === 'ETIMEDOUT') throw new Error('outcome_unknown: Orca timed out: ' + args[0])
  if (run.error) throw run.error
  let json
  try { json = JSON.parse(run.stdout) }
  catch { throw new Error(run.stderr.trim() || 'Invalid Orca response for ' + args[0]) }
  if (run.status !== 0 || json.ok === false) {
    throw new Error(JSON.stringify(json.error ?? json))
  }
  return json.result ?? json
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

function evidence(report: Report) {
  const parts = new Set<ReturnType<Adapter>>()
  if (report && typeof report === 'object') parts.add(report)
  for (const part of parts) {
    for (const key of ['worker','dispatch','stop','release','projection','observation','liveness','terminal']) {
      if (part[key] && typeof part[key] === 'object') parts.add(part[key])
    }
  }
  const records = [...parts]
  const invalid = !records.length || records.some(r => r.ok === false || r.error ||
    Object.values(r).some(v => v === 'stop_unknown' || v === 'release_unknown'))
  const state = records.find(r => ['succeeded','stopped','failed','released'].includes(r.state))?.state
  const settled = Boolean(state) || records.some(r => r.stage === 'settled')
  const released = settled && records.some(r => r.terminalState === 'released')
  const live = records.filter(r => Object.hasOwn(r,'liveness')).map(r => r.liveness?.verdict ?? r.liveness)
  const active = ['live','active','running','ready','input_accepted','starting','working','busy','pending','waiting','queued']
  // Nested liveness.verdict values are already accounted for in live.
  const activeWorker = records.some(r =>
    [r.status,r.state,r.stage,r.terminalState,r.activity].some(value => active.includes(value)) ||
    (active.includes(r.verdict) && !records.some(parent => parent.liveness === r)))
  const conflict = invalid || activeWorker || live.some(v => v !== 'exited')
  const exited = released || live.includes('exited') || records.some(r => r.observation?.status === 'exited')
  const reclaimable = live.includes('live') || records.some(r => r.terminalState === 'reclaimable')
  const canRelease = reclaimable && (records.some(r => r.stage === 'settled') || (state && state !== 'released'))
  return {records, invalid, conflict, activeWorker, live, exited, settled, state, canRelease:Boolean(canRelease)}
}

export function requireRelease(report: Report) {
  const {records,invalid} = evidence(report)
  // A failed task can still be released successfully. Only release.state describes the release.
  const failed = ['failed','error']
  if (invalid || records.some(r => r.released === false || failed.includes(r.status) ||
      failed.includes(r.release?.state) || (r.exitCode != null && r.exitCode !== 0))) {
    throw new Error('worker-release failed or returned release_unknown')
  }
  return report
}

// Only fresh worker-show evidence can confirm an exit.
export function exitConfirmed(stop: Report, show: Report) {
  const current = evidence(show)
  return !evidence(stop).conflict && !current.conflict && current.exited
}

export function isSettledReclaimable(stop: Report, show: Report) {
  const current = evidence(show)
  return stop?.alreadySettled === true || (!current.invalid && current.canRelease)
}

export function settledState(show: Report): string | undefined {
  const current = evidence(show)
  if (!current.invalid && (current.settled || exitConfirmed(show,show))) return current.state ?? 'settled'
}

export function reviewSettled(show: Report): boolean {
  const current = evidence(show)
  if (current.invalid || current.activeWorker) return false
  if (current.records.some(r => r.state === 'unsettled' || r.stage === 'unsettled')) return false
  if (!current.settled) return current.exited && !current.conflict
  if (!current.conflict) return true
  // Orca keeps the terminal live briefly after worker_done. Only a settled,
  // reclaimable terminal permits reading the verdict before confirmed exit.
  return current.records.some(r => r.stage === 'settled') &&
    current.records.some(r => r.terminalState === 'reclaimable') &&
    current.live.every(value => value === 'live' || value === 'exited')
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
  if (!taskId || !dispatchId) throw new Error('Orca did not return task and dispatch IDs')
  return {
    taskId: String(taskId), dispatchId: String(dispatchId),
    path: tree?.path ?? result.worktreePath ?? dispatch.worktreePath ?? result.workspacePath ??
      (typeof tree === 'string' ? selectorPath(tree) : undefined),
    worktreeId: treeId ? String(treeId).replace(/^id:/,'') : undefined
  }
}
