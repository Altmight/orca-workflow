import { mkdirSync, statSync, readFileSync, renameSync, unlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import process from 'node:process'
import { homedir } from 'node:os'
import { randomBytes, randomUUID } from 'node:crypto'
import { fromSettings, isBotHomePath, isShortBotAlias, type Bot, type RuntimeConfig } from './policy.ts'

export function runtimePaths() {
  const home = resolve(process.env.ORCA_WF_HOME || join(homedir(), '.orca-workflow'))
  return { home, config: join(home, 'runtime-config.json'), state: join(home, 'state.json') }
}

export function workspaceKey(input: string) {
  if (!isAbsolute(input)) return input
  let path = normalize(input)
  try { path = realpathSync.native(path) } catch { /* A registered path may be offline. */ }
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export function botHomeKey(bot: Bot) {
  return workspaceKey(join(homedir(), '.orca', 'bots', bot))
}

// An offline CLI edit can precede the first workspace.list that maps a bot
// name to its physical home. Discover the same path as the worker in that case.
export function botWorkspacePath(config: RuntimeConfig, bot: Bot) {
  const mapped = Object.hasOwn(config.workspacePaths, bot) ? config.workspacePaths[bot] : undefined
  if (mapped && mapped.trim() && !isShortBotAlias(mapped)) return mapped
  const candidates = [
    ...Object.values(config.workspacePaths), ...Object.keys(config.collaboration?.workspaces ?? {}),
    ...Object.keys(config.workspaceModes)
  ].filter(path => isBotHomePath(path, bot))
  const home = botHomeKey(bot)
  return candidates.find(path => workspaceKey(path) === home) ?? candidates[0]
}

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(readFileSync(file, 'utf8')) }
  catch (error) {
    if ((error as {code?: string}).code === 'ENOENT') return fallback
    throw error
  }
}

export function atomicWrite(file: string, text: string) {
  mkdirSync(dirname(file), {recursive: true})
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, text, {flag: 'wx', mode: 0o600})
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temp, file); break }
      catch (error) {
        const code = (error as { code?: string }).code
        if (process.platform !== 'win32' || attempt >= 5 ||
            (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt)
      }
    }
  } finally {
    try { unlinkSync(temp) } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') throw e
    }
  }
}

const lockTTL = 30_000

function claim(path: string) {
  const owner = JSON.stringify({ pid: process.pid, token: randomBytes(12).toString('hex'), at: Date.now() })
  try {
    writeFileSync(path, owner, { flag: 'wx', mode: 0o600 })
    return owner
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error
  }
}

function release(path: string, owner: string) {
  try {
    if (readFileSync(path, 'utf8') === owner) unlinkSync(path)
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
  }
}

// CLI transactions can outlive the TTL. Respect both the old PID-only format
// and a fresh timestamp even if the filesystem clock makes a new lock look old.
function abandoned(text: string) {
  let value: unknown
  try { value = JSON.parse(text) } catch { value = Number(text) }
  if (isMap(value) && typeof value.at === 'number' && Date.now() - value.at < lockTTL) return false
  const pid = isMap(value) ? value.pid : value
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return true
  try { process.kill(pid, 0); return false }
  catch (error) { return (error as { code?: string }).code === 'ESRCH' }
}

function acquire(path: string, depth = 0): string | undefined {
  const owner = claim(path)
  if (owner) return owner
  const candidate = statSync(path, { throwIfNoEntry: false })
  if (!candidate) return claim(path)
  if (!candidate.isFile() || Date.now() - candidate.mtimeMs < lockTTL) return

  // Serialize stale takeovers, including takeover of an abandoned recovery
  // guard. Fail closed on a pathological chain. Callers back off on Busy lock.
  if (depth >= 4) return
  const guard = path + '.recover'
  const token = acquire(guard, depth + 1)
  if (!token) return
  try {
    const current = statSync(path, { throwIfNoEntry: false })
    if (!current) return claim(path)
    if (!current.isFile() || Date.now() - current.mtimeMs < lockTTL ||
        current.ino !== candidate.ino || current.mtimeMs !== candidate.mtimeMs) return
    const contents = readFileSync(path, 'utf8')
    if (!abandoned(contents) || readFileSync(guard, 'utf8') !== token) return
    release(path, contents)
    return claim(path)
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error
  } finally { release(guard, token) }
}

export function locked<T>(file: string, action: () => T): T {
  mkdirSync(dirname(file), { recursive: true })
  const path = file + '.lock'
  const owner = acquire(path)
  if (!owner) throw new Error('Busy lock: ' + path)
  try { return action() } finally { release(path, owner) }
}

export function isMap(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function createStateReader() {
  let cache: { file: string; mtimeMs: number; size: number; data: Record<string, unknown> } | undefined
  return () => {
    const file = runtimePaths().state
    const stat = statSync(file, { throwIfNoEntry: false })
    if (!stat) { cache = undefined; return {} }
    const { mtimeMs, size } = stat
    if (cache?.file === file && cache.mtimeMs === mtimeMs && cache.size === size) return cache.data
    cache = undefined
    const data = readJson<unknown>(file, {})
    if (!isMap(data) || ('tasks' in data && !isMap(data.tasks)) || ('frozen' in data && !isMap(data.frozen)) ||
        ('audit' in data && !Array.isArray(data.audit))) throw new Error('Invalid state.json')
    cache = { file, mtimeMs, size, data }
    return data
  }
}

function readConfig() {
  const data = readJson<unknown>(runtimePaths().config, {})
  if (!isMap(data)) throw new Error('Invalid runtime-config.json')
  const config = { ...fromSettings(), ...data }
  if (!isMap(config.workspacePaths) || Object.values(config.workspacePaths).some(v => typeof v !== 'string') ||
      !isMap(config.workspaceModes) || !isMap(config.botOverrides) ||
      (config.collaboration !== undefined && (!isMap(config.collaboration) || !isMap(config.collaboration.workspaces) ||
        !isMap(config.collaboration.global)))) throw new Error('Invalid runtime-config.json')
  return { config, data }
}

export function loadConfig(): RuntimeConfig {
  return readConfig().config
}

export function updateConfig(change: (config: RuntimeConfig, source: unknown) => void) {
  const {config} = runtimePaths()
  return locked(config, () => {
    // Keep the original shape so a missing mode map is distinct from an empty one.
    const { config: current, data } = readConfig()
    change(current, data)
    atomicWrite(config, JSON.stringify(current, null, 2) + '\n')
    return current
  })
}
