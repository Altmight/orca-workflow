import { spawnSync } from 'node:child_process'

export type Adapter = (args: string[], cwd: string) => Record<string, any>

export const orca: Adapter = (args, cwd) => {
  const run = spawnSync(process.env.ORCA_CLI_COMMAND || 'orca',
    ['orchestration', ...args, '--environment', 'local', '--json'],
    {cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024})
  if (run.error) throw run.error
  let json
  try { json = JSON.parse(run.stdout) }
  catch { throw new Error(run.stderr.trim() || 'Invalid Orca response for ' + args[0]) }
  if (run.status !== 0 || json.ok === false) {
    throw new Error(JSON.stringify(json.error ?? json))
  }
  return json.result ?? json
}

// Require worker-show to confirm exit even when worker-stop closed the terminal.
export function exitConfirmed(stop: ReturnType<Adapter>, show: ReturnType<Adapter>) {
  function verified(report: ReturnType<Adapter>, requireLiveness: boolean) {
    let confirmed = false
    const records = [report, report.worker, report.dispatch, report.worker?.dispatch, report.stop]
    for (const record of records) {
      for (const part of [record, record?.observation]) {
        if (!part) continue
        if (part.ok === false || part.error || Object.values(part).includes('stop_unknown')) return false
        if (!Object.hasOwn(part,'liveness')) continue
        if (part.liveness !== 'exited' && part.liveness !== 'stopped') return false
        confirmed = true
      }
    }
    return confirmed || !requireLiveness
  }
  return verified(stop,false) && verified(show,true)
}

export function receipt(result: ReturnType<Adapter>) {
  const dispatch = result.dispatch ?? result.worker?.dispatch ?? result.worker ?? result
  const tree = result.worktree ?? dispatch.worktree ?? result.workspace ?? result.worker?.worktree
  const taskId = result.taskId ?? result.task?.id ?? result.task?.taskId ?? dispatch.taskId ??
    (typeof result.task === 'string' ? result.task : undefined)
  const dispatchId = result.dispatchId ?? dispatch.dispatchId ?? dispatch.id ??
    (typeof dispatch === 'string' ? dispatch : undefined)
  const treeId = tree?.id ?? tree?.worktreeId ?? result.worktreeId ?? dispatch.worktreeId
  if (!taskId || !dispatchId) throw new Error('Orca did not return task and dispatch IDs')
  return {
    taskId: String(taskId), dispatchId: String(dispatchId),
    path: tree?.path ?? result.worktreePath ?? dispatch.worktreePath ?? result.workspacePath ??
      (typeof tree === 'string' ? tree.replace(/^path:/,'') : undefined),
    worktreeId: treeId ? String(treeId).replace(/^id:/,'') : undefined
  }
}
