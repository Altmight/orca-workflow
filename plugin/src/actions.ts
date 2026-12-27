import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { runtimePaths } from './runtime.ts'
import type { ActionRequest } from './protocol'

type Output = Record<string, unknown>
export type Runner = (request: ActionRequest) => Promise<Output>

// Read the two shims written by bootstrap. Never evaluate or run the shim itself.
export function shimEntry(text: string) {
  const cmd = /^node "([^"\r\n]+orca-wf\.mjs)" %\*\r?$/m.exec(text)
  if (cmd) return cmd[1].replaceAll('%%', '%')
  const sh = /^exec node '((?:[^'\r\n]|'\\'')+orca-wf\.mjs)' "\$@"\r?$/m.exec(text)
  return sh?.[1].replaceAll("'\\''", "'")
}

function script(doctor: boolean) {
  const bin = join(runtimePaths().home, 'bin')
  const candidates: string[] = []
  for (const name of process.platform === 'win32' ? ['orca-wf.cmd', 'orca-wf'] : ['orca-wf', 'orca-wf.cmd']) {
    const file = join(bin, name)
    if (!existsSync(file)) continue
    const entry = shimEntry(readFileSync(file, 'utf8'))
    if (entry && isAbsolute(entry)) candidates.push(entry)
  }
  candidates.push(join(import.meta.dirname, '..', '..', 'cli', 'bin', 'orca-wf.mjs'))
  for (const entry of candidates) {
    const path = doctor ? join(dirname(entry), '..', '..', 'scripts', 'doctor.mjs') : entry
    if (existsSync(path)) return path
  }
  throw new Error('找不到 Triad CLI，请先运行仓库中的 scripts/bootstrap.mjs 安装命令。')
}

export function actionArgs(r: ActionRequest): string[] {
  switch (r.action) {
    case 'doctor': return ['--json']
    case 'sync': return ['sync', ...(r.workspace ? ['--workspace', r.workspace] : []), '--json']
    case 'sync-orca': {
      if (!r.apply) return ['sync-orca', ...(r.bot ? ['--bot', r.bot] : []), '--json']
      if (r.expectedChanges?.length !== 1) throw new Error('A sync-orca write requires exactly one transition')
      const { bot, current, desired } = r.expectedChanges[0]
      if (r.bot !== undefined && r.bot !== bot) throw new Error('Mismatched sync-orca bot')
      return ['sync-orca', '--bot', bot, '--apply', '--expected-current', current, '--expected-desired', desired, '--json']
    }
    case 'authorize-rework': return [r.action, r.taskId, '--gate', r.gateId, '--reason', r.reason, '--json']
    case 'unfreeze': return [r.action, r.taskId, '--reason', r.reason, '--json']
    case 'stop': return [r.action, r.taskId, ...(r.reason ? ['--reason', r.reason] : []), '--json']
    case 'prune': return ['prune', ...(r.dryRun ? ['--dry-run'] : []),
      ...(r.olderThan ? ['--older-than', r.olderThan] : []), '--json']
  }
}

export const runCli: Runner = request => new Promise((resolve, reject) => {
  const path = script(request.action === 'doctor')
  execFile(process.execPath, [path, ...actionArgs(request)], {
    shell: false, timeout: 30000, maxBuffer: 2 * 1024 * 1024, env: process.env
  }, (error, stdout, stderr) => {
    try {
      const value = JSON.parse(stdout || stderr)
      if (typeof value?.error === 'string') return reject(new Error(value.error))
      if (error) return reject(error)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
      resolve(value)
    } catch {
      reject(error ?? new Error('Triad CLI 未返回有效的 JSON 对象'))
    }
  })
})

export const simulate: Runner = async request => {
  switch (request.action) {
    case 'doctor': return { healthy: true, checks: [{ name: 'node', ok: true }] }
    case 'prune': return { dryRun: request.dryRun, archivedTasks: 0, archivedGroups: 0,
      archivedAudit: 0, prunedTaskIds: [], skippedNoTimestamp: 0, archivePath: 'state-archive.jsonl' }
    case 'sync-orca': {
      const comparison = { current: 'codex', desired: 'codex', status: 'in_sync' }
      return { dryRun: !request.apply, globalDefaultAgent: { ...comparison, writable: false },
        bots: (request.bot ? [request.bot] : ['lead', 'scholar']).map(bot => ({ bot, ...comparison, applied: false })) }
    }
    case 'sync': return { synced: 0, checked: 0, errors: [] }
    default: return { id: request.taskId, action: request.action }
  }
}
