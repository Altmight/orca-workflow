import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { type Adapter, hostRows, orcaCli } from './orca-adapter.ts'

type Check = { ok: boolean; detail: string; resolved?: string; reason?: string }
const file = (path: string) => statSync(path,{throwIfNoEntry:false})?.isFile()
const lines = (path: string) => existsSync(path) ? readFileSync(path,'utf8').replace(/^\uFEFF/,'').split(/\r?\n/) : []

export function checkHelperInstalled(agent: string, runCli: Adapter) {
  const agents = hostRows(runCli(['agent','installed'],process.cwd()), 'agents')
  if (!agents.some(row => row.id === agent)) throw new Error(agent + ' not installed')
}

export function checkAntigravityPreflight(runCli = orcaCli): Check {
  const agents = hostRows(runCli(['agent','installed']), 'agents')
  return agents.some(agent => agent?.id === 'antigravity')
    ? {ok:true, resolved:'antigravity', detail:'Antigravity installed'}
    : {ok:false, reason:'missing-agent', detail:'Install antigravity in Orca before dispatch'}
}

export function checkCodexPreflight(env = process.env): Check {
  if (process.platform !== 'win32') return {ok:true, detail:'Windows host check not applicable'}
  const home = env.CODEX_HOME || join(homedir(),'.codex')
  const shadow = join(home,'.sandbox-bin','codex.exe')
  if (existsSync(shadow)) return {ok:false, reason:'shadow', resolved:shadow,
    detail:'Remove the stale .sandbox-bin shadow before dispatch: ' + shadow}
  const candidates = new Set<string>()
  for (const entry of (env.PATH || env.Path || '').split(delimiter)) {
    const dir = entry.trim().replace(/^"|"$/g,'')
    if (dir && file(join(dir,'codex.exe'))) candidates.add(join(dir,'codex.exe'))
  }
  const local = env.LOCALAPPDATA
  if (!candidates.size) {
    for (const line of lines(join(home,'config.toml'))) {
      const match = /^\s*CODEX_CLI_PATH\s*=\s*(?:"((?:\\.|[^"])*)"|'([^']*)')/.exec(line)
      if (!match) continue
      const path = match[2] ?? match[1].replace(/\\\\/g,'\\')
      if (file(path)) candidates.add(path)
    }
    if (local) {
      const alias = join(local,'Microsoft','WindowsApps','OpenAI.Codex_2p2nqsd0c76g0','codex.exe')
      if (file(alias)) candidates.add(alias)
    }
  }
  if (local) {
    const installed = join(local,'Programs','OpenAI','Codex','bin','codex.exe')
    if (file(installed)) candidates.add(installed)
  }
  for (const path of candidates) {
    if (!file(join(dirname(path),'codex-code-mode-host.exe'))) {
      return {ok:false, reason:'missing-host', resolved:path,
        detail:'Repair Codex or remove the stale binary. Missing codex-code-mode-host.exe beside ' + path}
    }
  }
  return {ok:true, resolved:candidates.values().next().value,
    detail:candidates.size ? 'Codex host present' : 'No local Codex executable to inspect'}
}

function patchProvider(path: string) {
  const routes = new Map<string,string>()
  let id: string | undefined
  for (const line of lines(path)) {
    const entry = /^\s*-\s+id:\s*['"]?([\w.-]+)/.exec(line)
    if (entry) id = entry[1]
    const value = /^\s+provider:\s*['"]?([\w.-]+)/.exec(line)
    if (id && value) routes.set(id,value[1])
  }
  return routes.get('acp') || routes.get('agent-default-model')
}

// Check only whether the reference is populated. Keep credential bytes out of
// decoded strings, returned data and diagnostics.
function populatedRef(row: Buffer) {
  const space = (byte: number) => byte === 32 || byte === 9 || byte === 13
  let start = 0, end = row.length
  while (start < end && space(row[start])) start++
  const quote = row[start] === 34 || row[start] === 39 ? row[start] : undefined
  if (quote) {
    const close = row.indexOf(quote,start + 1)
    if (close < 0) return false
    let tail = close + 1
    while (tail < end && space(row[tail])) tail++
    if (tail < end && row[tail] !== 35) return false
    end = close
    start++
    while (start < end && space(row[start])) start++
  } else {
    for (let i = start; i < end; i++) {
      if (row[i] === 35 && (i === start || space(row[i-1]))) { end = i; break }
    }
  }
  while (end > start && space(row[end-1])) end--
  const ref = row.subarray(start,end)
  return ref.length > 0 && !['~','null','Null','NULL','{}','[]','|','>'].some(token => ref.equals(Buffer.from(token)))
}

function hasKey(path: string, group: string, key: string) {
  if (!existsSync(path)) return false
  const bytes = readFileSync(path)
  let section = ''
  let depth: number | undefined
  // Decode only the key prefix.
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(10,start)
    const end = newline < 0 ? bytes.length : newline
    const row = bytes.subarray(start,end)
    start = end + 1
    const colon = row.indexOf(58)
    if (colon < 0) continue
    const match = /^(\s*)['"]?([^'":\s]+)['"]?\s*$/.exec(row.toString('utf8',0,colon).replace(/^\uFEFF/,''))
    if (!match) continue
    if (!match[1]) {
      section = match[2]
      depth = undefined
    } else if (section === group) {
      depth ??= match[1].length
      if (depth === match[1].length && match[2] === key) {
        return group !== 'refs' || populatedRef(row.subarray(colon+1))
      }
    }
  }
  return false
}

function modelProvider(model: string) {
  if (!model.startsWith('[')) return /^([\w.-]+)\/.+/.exec(model)?.[1]
  try {
    const tuple: unknown = JSON.parse(model)
    if (Array.isArray(tuple) && tuple.length === 2 && typeof tuple[0] === 'string' &&
        /^[\w.-]+$/.test(tuple[0]) && typeof tuple[1] === 'string' && tuple[1].trim()) return tuple[0]
  } catch { /* Malformed IDs use the configured route. */ }
}

export function checkDshPreflight(env = process.env, requestedModel?: string): Check {
  const home = env.DSH_HOME || join(homedir(),'.dsh')
  const provider = modelProvider(requestedModel?.trim() ?? '') ||
    patchProvider(join(home,'profiles','acp','cordis.patch.yml')) || 'deepseek-official'
  const credentials = join(home,'.credentials.yaml')
  let missing
  if (provider === 'deepseek-official' && !env.DEEPSEEK_API_KEY?.trim() &&
      !hasKey(credentials,'refs','DEEPSEEK_API_KEY')) missing = 'DEEPSEEK_API_KEY (environment or refs)'
  if (provider === 'deepseek-account' && !hasKey(credentials,'records','deepseek-account-platform/default')) {
    missing = 'deepseek-account-platform/default (records)'
  }
  return missing ? {ok:false, resolved:provider, reason:'missing-credentials',
    detail:'DSH ' + provider + ': configure ' + missing} : {ok:true, resolved:provider, detail:'DSH route: ' + provider}
}
