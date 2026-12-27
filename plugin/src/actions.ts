import { simulatedModels } from './models.ts'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { runtimePaths } from './runtime.ts'
import type { ActionRequest } from './protocol'

type Output = Record<string, unknown>
export type Runner = (request: ActionRequest) => Promise<Output>

function isFile(path: string) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

// Orca Desktop hosts the worker in its own runtime, but the CLI needs Node.
export function resolveNodeBinary(env = process.env, execPath = process.execPath, exists = isFile) {
  const override = env.ORCA_WF_NODE?.trim()
  if (override && isAbsolute(override) && exists(override)) return override
  if (/^node(?:\.exe)?$/i.test(basename(execPath))) return execPath

  const windows = process.platform === 'win32'
  const binary = windows ? 'node.exe' : 'node'
  for (const entry of (env.PATH || env.Path || '').split(delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    const candidate = join(dir, binary)
    if (exists(candidate)) return candidate
  }

  const fallbacks = windows
    ? [join(env.ProgramFiles || 'C:\\Program Files', 'nodejs', binary),
       env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'nodejs', binary)]
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']
  for (const candidate of fallbacks) {
    if (candidate && exists(candidate)) return candidate
  }
  return binary
}

// Read the two shims written by bootstrap. Never evaluate or run the shim itself.
export function shimEntry(text: string) {
  const cmd = /^node "([^"\r\n]+orca-wf\.mjs)" %\*\r?$/m.exec(text)
  if (cmd) return cmd[1].replaceAll('%%', '%')
  const sh = /^exec node '((?:[^'\r\n]|'\\'')+orca-wf\.mjs)' "\$@"\r?$/m.exec(text)
  return sh?.[1].replaceAll("'\\''", "'")
}

function script() {
  const bin = join(runtimePaths().home, 'bin')
  const candidates: string[] = []
  for (const name of process.platform === 'win32' ? ['orca-wf.cmd', 'orca-wf'] : ['orca-wf', 'orca-wf.cmd']) {
    const file = join(bin, name)
    if (!existsSync(file)) continue
    const entry = shimEntry(readFileSync(file, 'utf8'))
    if (entry && isAbsolute(entry)) candidates.push(entry)
  }
  candidates.push(join(import.meta.dirname, '..', '..', 'cli', 'bin', 'orca-wf.mjs'))
  for (const entry of candidates) if (existsSync(entry)) return entry
  throw new Error('找不到 Triad CLI，请先运行仓库中的 scripts/bootstrap.mjs 安装命令。')
}

export function actionArgs(r: ActionRequest): string[] {
  switch (r.action) {
    case 'probe-models': return ['models', ...(r.workspace ? ['--workspace', r.workspace] : []), '--json']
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
  }
}

export const runCli: Runner = request => new Promise((resolve, reject) => {
  const path = script()
  execFile(resolveNodeBinary(), [path, ...actionArgs(request)], {
    shell: false, windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024, env: process.env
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
    case 'probe-models': return simulatedModels()
    case 'sync-orca': {
      const comparison = { current: 'codex', desired: 'codex', status: 'in_sync' }
      return { dryRun: !request.apply, globalDefaultAgent: { ...comparison, writable: false },
        bots: (request.bot ? [request.bot] : ['lead', 'scholar']).map(bot => ({ bot, ...comparison, applied: false })) }
    }
    case 'sync': return { synced: 0, checked: 0, errors: [] }
    default: return { id: request.taskId, action: request.action }
  }
}
