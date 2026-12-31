import { simulatedModels } from './models.ts'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { runtimePaths } from './runtime.ts'
import type { ActionRequest } from './protocol'

type Output = Record<string, unknown>
export type Runner = (request: ActionRequest, deadline?: number) => Promise<Output>
export type ReadDispatch = (id: string, timeout: number) => Promise<unknown>

// Worker-only read. No pane content, arbitrary arguments or state-changing CLI
// commands are exposed to the panel. Use the same local environment as dispatch.
export const readDispatch: ReadDispatch = (id, timeout) => new Promise((resolve,reject) => {
  if (!/^[\w][\w.:-]{0,180}$/.test(id)) return reject(new Error('Invalid dispatch ID'))
  execFile(process.env.ORCA_CLI_COMMAND || 'orca',
    ['orchestration','worker-show','--dispatch',id,'--full','--environment','local','--json'],
    {shell:false,windowsHide:true,timeout,maxBuffer:1024 * 1024,env:process.env}, (error,stdout) => {
      if (error) return reject(error)
      try {
        const response = JSON.parse(stdout)
        if (response?.ok !== true || response.error) throw new Error('Invalid worker-show response')
        // Keep outer identity and lifecycle fields for contradiction checks.
        resolve(response)
      } catch (error) { reject(error) }
    })
})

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

export function resolveCliScript() {
  const override = process.env.ORCA_WF_CLI?.trim()
  if (override && isAbsolute(override) && isFile(override)) return override
  const bundled = fileURLToPath(new URL('../bundled/cli/bin/orca-wf.mjs', import.meta.url))
  if (isFile(bundled)) return bundled
  const bin = join(runtimePaths().home, 'bin')
  const candidates: string[] = []
  for (const name of process.platform === 'win32' ? ['orca-wf.cmd', 'orca-wf'] : ['orca-wf', 'orca-wf.cmd']) {
    const file = join(bin, name)
    if (!existsSync(file)) continue
    const entry = shimEntry(readFileSync(file, 'utf8'))
    if (entry && isAbsolute(entry)) candidates.push(entry)
  }
  candidates.push(join(import.meta.dirname, '..', '..', 'cli', 'bin', 'orca-wf.mjs'))
  for (const entry of candidates) if (isFile(entry)) return entry
  throw new Error('找不到 Triad CLI，请先运行仓库中的 scripts/bootstrap.mjs 安装命令。')
}

export function actionArgs(r: ActionRequest): string[] {
  switch (r.action) {
    case 'probe-models': return ['models', ...(r.agent ? ['--agent', r.agent] : []),
      ...(r.workspace ? ['--workspace', r.workspace] : []), '--json']
    case 'sync-orca': {
      if (!r.apply) return ['sync-orca', ...(r.bot ? ['--bot', r.bot] : []), '--json']
      if (r.expectedChanges?.length !== 1) throw new Error('A sync-orca write requires exactly one transition')
      const { bot, current, desired, model, effort } = r.expectedChanges[0]
      if (r.bot !== undefined && r.bot !== bot) throw new Error('Mismatched sync-orca bot')
      return ['sync-orca', '--bot', bot, '--apply', '--expected-current', current, '--expected-desired', desired,
        ...(r.leaderOptions ? ['--leader-options'] : []),
        ...(r.expectedHome ? ['--expected-home',r.expectedHome] : []),
        ...(r.expectedWorkspaceId ? ['--expected-workspace-id',r.expectedWorkspaceId] : []),
        ...(model ? ['--expected-model', model] : []), ...(effort ? ['--expected-effort', effort] : []), '--json']
    }
  }
}

export const runCli: Runner = (request, deadline = Date.now() + 30000) => new Promise((resolve, reject) => {
  const path = resolveCliScript()
  const apply = request.action === 'sync-orca' && request.apply
  const timeout = Math.min(apply ? 30000 : 14000, deadline - Date.now())
  if (timeout <= 1000) return reject(new Error('Triad CLI deadline exhausted'))
  const limit = Number(process.env.ORCA_CLI_TIMEOUT_MS)
  const budget = Math.min(timeout - 1000, Number.isSafeInteger(limit) && limit > 0 ? limit : Infinity)
  const env = { ...process.env, ORCA_CLI_TIMEOUT_MS: String(budget), ORCA_WF_NO_RETRY: '1',
    ORCA_WF_DEADLINE_MS: String(Date.now() + timeout - 1000) }
  execFile(resolveNodeBinary(), [path, ...actionArgs(request)], {
    shell: false, windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024, env
  }, (error, stdout, stderr) => {
    const failure = error && Object.assign(new Error('Triad CLI failed'), {
      code: (error as {code?: string}).code, timeout: (error as {killed?: boolean}).killed === true, stderr
    })
    try {
      const value = JSON.parse(stdout || stderr)
      if (typeof value?.error === 'string') {
        const reason = new Error(value.error)
        try { Object.assign(reason, {payload: JSON.parse(value.error)}) } catch { /* plain error */ }
        return reject(Object.assign(reason, {stderr}))
      }
      if (failure) return reject(failure)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
      resolve(value)
    } catch {
      reject(failure ?? new Error('Triad CLI 未返回有效的 JSON 对象'))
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
  }
}
