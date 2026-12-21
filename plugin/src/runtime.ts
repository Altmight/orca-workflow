import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import process from 'node:process'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { fromSettings, type RuntimeConfig } from './policy.ts'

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
    renameSync(temp, file)
  } finally {
    try { unlinkSync(temp) } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') throw e
    }
  }
}

export function locked<T>(file: string, action: () => T): T {
  mkdirSync(dirname(file), { recursive: true })
  const lock = file + '.lock'
  try { writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }) }
  catch (error) {
    if ((error as {code?: string}).code === 'EEXIST') throw new Error('Busy lock: ' + lock)
    throw error
  }
  try { return action() } finally { unlinkSync(lock) }
}

export function loadConfig(): RuntimeConfig {
  return { ...fromSettings(), ...readJson(runtimePaths().config, {}) }
}

export function updateConfig(change: (config: RuntimeConfig) => void) {
  const {config} = runtimePaths()
  return locked(config, () => {
    const current = loadConfig()
    change(current)
    atomicWrite(config, JSON.stringify(current, null, 2) + '\n')
    return current
  })
}
