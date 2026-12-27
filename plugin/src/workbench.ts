import { collaborators, deriveMode, names, resolveRuntimeCollaboration, type CollaborationProfile } from './collaboration.ts'
import { botName, resolveMode, type Bot, type RuntimeConfig } from './policy.ts'
import type {
  ActionRequest, AuditEntryInfo, FocusedWorkspaceInfo, FrozenLockInfo, PendingGateInfo, Profiles,
  SyncOrcaChanges, SyncOrcaExpectedChange, SyncOrcaPreview, WorkbenchTask, WorkspaceMatrixRow
} from './protocol'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
const str = (v: unknown) => typeof v === 'string' ? v : ''
const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0
const time = (v: string) => Date.parse(v) || 0

export const profileNames = { dev: 'Dev', review: 'Review', research: 'Research', duoDev: 'DuoDev' } as const
export const profileKeys = Object.keys(profileNames) as (keyof Profiles)[]

export function normalizeProfiles(input: unknown): Profiles {
  const profiles: Profiles = { dev: {}, review: {}, research: {}, duoDev: {} }
  for (const key of profileKeys) {
    const row = record(record(input)[key])
    for (const field of ['model', 'effort'] as const) {
      const value = str(row[field]).trim()
      if (value) profiles[key][field] = value
    }
  }
  return profiles
}

const unsafeArgument = /^\s*-|[\x00-\x1f\x7f;&|<>$%!"'^()*?{}\x60]/

function checkedChanges(input: unknown, scope?: Bot): SyncOrcaChanges {
  if (!Array.isArray(input) || !input.length) throw new Error('Missing expectedChanges')
  const seen = new Set<Bot>()
  const changes: SyncOrcaExpectedChange[] = []
  for (const item of input) {
    const row = record(item)
    const keys = Object.keys(row)
    const { bot, current } = row
    const desired = collaborators.find(id => id === row.desired)
    if ((bot !== 'lead' && bot !== 'scholar') || (scope && bot !== scope) || seen.has(bot) ||
        typeof current !== 'string' || !current || current.trim() !== current || unsafeArgument.test(current) ||
        !desired || current === desired || keys.length !== 3 ||
        keys.some(key => !['bot', 'current', 'desired'].includes(key))) {
      throw new Error('Invalid expectedChanges')
    }
    seen.add(bot)
    changes.push({ bot, current, desired })
  }
  const [first, ...rest] = changes.sort((a, b) => a.bot.localeCompare(b.bot))
  return [first, ...rest]
}

export function driftChanges(report: SyncOrcaPreview): SyncOrcaChanges | null {
  const drift = report.bots.filter(row => row.status === 'drift')
    .map(({ bot, current, desired }) => ({ bot, current, desired }))
  return drift.length ? checkedChanges(drift) : null
}

export function validateActionRequest(input: unknown): ActionRequest {
  const data = record(input)
  const action = data.action
  function allow(...keys: string[]) {
    if (Object.keys(data).some(k => k !== 'action' && !keys.includes(k))) throw new Error('Unexpected action field')
  }
  function field(key: string) {
    const raw = str(data[key])
    const value = raw.trim()
    if (!value || unsafeArgument.test(raw)) {
      throw new Error('Invalid ' + key)
    }
    return value
  }
  function flag(key: string) {
    const value = data[key]
    if (typeof value !== 'boolean') throw new Error('Invalid ' + key)
    return value
  }
  switch (action) {
    case 'doctor':
      allow()
      return { action }
    case 'sync':
      allow('workspace')
      return data.workspace === undefined ? { action } : { action, workspace: field('workspace') }
    case 'sync-orca': {
      allow('bot', 'apply', 'expectedChanges')
      const { bot } = data
      if (bot !== undefined && bot !== 'lead' && bot !== 'scholar') throw new Error('Invalid bot')
      const apply = data.apply === undefined ? undefined : flag('apply')
      if (apply) return { action, ...(bot && { bot }), apply, expectedChanges: checkedChanges(data.expectedChanges, bot) }
      if ('expectedChanges' in data) throw new Error('Unexpected expectedChanges')
      return { action, ...(bot && { bot }), ...(apply !== undefined && { apply }) }
    }
    case 'authorize-rework':
      allow('taskId', 'gateId', 'reason')
      return { action, taskId: field('taskId'), gateId: field('gateId'), reason: field('reason') }
    case 'unfreeze':
      allow('taskId', 'reason')
      return { action, taskId: field('taskId'), reason: field('reason') }
    case 'stop':
      allow('taskId', 'reason')
      return { action, taskId: field('taskId'), ...(data.reason !== undefined && { reason: field('reason') }) }
    case 'prune': {
      allow('dryRun', 'olderThan')
      const dryRun = flag('dryRun')
      if (data.olderThan === undefined) return { action, dryRun }
      const olderThan = str(data.olderThan)
      if (!/^\d+[mhd]$/.test(olderThan) || !Number.isSafeInteger(parseInt(olderThan, 10)) || !parseInt(olderThan, 10)) throw new Error('Invalid olderThan')
      return { action, dryRun, olderThan }
    }
    default: throw new Error('Unknown action')
  }
}

export function formatRoleChain(profile: CollaborationProfile) {
  if (!profile.enabled) return 'Solo (关闭)'
  const labels = { leader: '领袖', dev: '开发', review: '审阅', research: '调研' }
  const groups = new Map<string, string[]>()
  for (const role of Object.keys(labels) as (keyof typeof labels)[]) {
    const agent = profile.roles[role]
    if (agent !== 'none') groups.set(names[agent], [...(groups.get(names[agent]) ?? []), labels[role]])
  }
  return Array.from(groups, ([agent, roles], i) =>
    (i === 0 ? '' : i === 1 ? ' → ' : ' · ') + agent + '(' + roles.join('/') + ')').join('') || 'Solo (未分配)'
}

export type WorkspaceList = { id: string; path: string; name: string }[]
function matrix(config: RuntimeConfig, focus: FocusedWorkspaceInfo | null, list: WorkspaceList) {
  const bots: Bot[] = ['lead', 'scholar']
  const paths = config.workspacePaths
  const botOf = (key: string) => botName(key) ?? bots.find(bot => paths[bot] === key)
  const focused = focus?.key || focus?.path || focus?.workspaceId || ''
  const focusedBot = focus?.bot ?? botOf(focused)
  const rows: WorkspaceMatrixRow[] = []
  function add(key: string, label: string, isFocused: boolean, bot?: Bot) {
    const workspace = bot ?? key
    const override = config.collaboration?.workspaces[key]
    const mode = override ? deriveMode(override) : resolveMode(config, workspace, bot)
    const resolved = resolveRuntimeCollaboration(config, { workspace, mode, bot })
    const profile = override ?? resolved.profile
    const local = override || (bot ? config.botOverrides[bot] : config.workspaceModes[key])
    rows.push({ key, label, kind: bot ? 'bot' : 'workspace', mode, preset: profile.preset,
      enabled: profile.enabled, rolesSummary: formatRoleChain(profile), isFocused,
      source: local ? 'workspace' : resolved.source })
  }
  for (const bot of bots) add(paths[bot] ?? bot, bot, focusedBot === bot, bot)
  const keys = [...Object.keys(config.collaboration?.workspaces ?? {}), ...Object.keys(config.workspaceModes), focused]
  for (const key of new Set(keys.map(id => paths[id] ?? id))) {
    if (!key || botOf(key) || (focusedBot && key === focused)) continue
    const current = key === focused || key === paths[focused]
    const row = list.find(w => w.path === key || w.id === key || paths[w.id] === key)
    add(key, (current && focus?.displayName) || row?.name || key, current)
  }
  return rows
}

// Opaque Orca IDs only match exactly. The same code also loads in the browser panel.
const windowsHost = (globalThis as { process?: { platform?: string } }).process?.platform === 'win32'
function normalizePath(value: string) {
  const path = value.replaceAll('\\', '/')
  const drive = /^[a-z]:\//i.exec(path)
  const unc = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(path)
  if (!drive && !path.startsWith('/')) return ''
  const root = drive ? drive[0] : unc ? '//' + unc[1] + '/' + unc[2] + '/' : '/'
  const segments: string[] = []
  // The root lives outside the stack, so '..' cannot remove a drive or UNC share.
  const tail = path.slice(drive?.[0].length ?? unc?.[0].length ?? 1)
  for (const part of tail.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') segments.pop()
    else segments.push(part)
  }
  const result = root + segments.join('/')
  return drive || unc || windowsHost ? result.toLowerCase() : result
}

export function pathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const left = normalizePath(a), right = normalizePath(b)
  if (!left || !right || left.startsWith('//') !== right.startsWith('//')) return false
  const prefix = (path: string) => path.endsWith('/') ? path : path + '/'
  return left === right || left.startsWith(prefix(right)) || right.startsWith(prefix(left))
}

export function buildWorkbenchData(stateJson: unknown, config: RuntimeConfig,
  focus: FocusedWorkspaceInfo | null, workspaceList: WorkspaceList = []) {
  const state = record(stateJson)
  const audit: AuditEntryInfo[] = (Array.isArray(state.audit) ? state.audit : []).map(item => {
    const a = record(item)
    return { at: str(a.at), task: str(a.task), action: str(a.action), reason: str(a.reason).slice(0, 400) }
  }).reverse().sort((a, b) => time(b.at) - time(a.at))
  const current = new Set([focus?.key, focus?.path, focus?.workspaceId, focus?.bot].filter((id): id is string => !!id))
  for (const id of [...current]) {
    const path = config.workspacePaths[id]
    if (typeof path === 'string' && path) current.add(path)
  }
  for (const row of workspaceList) {
    if (current.has(row.id) || current.has(row.path)) {
      current.add(row.id)
      current.add(row.path)
    }
  }
  const focusedPaths = [...current]
  const frozen = new Map<string, string>()
  for (const [workspace, ids] of Object.entries(record(state.frozen))) {
    if (Array.isArray(ids)) for (const id of ids) if (str(id)) frozen.set(id, workspace)
  }
  const tasks: WorkbenchTask[] = Object.entries(record(state.tasks)).map(([key, value]) => {
    const t = record(value)
    const id = str(t.id) || key
    const workspace = str(t.workspace), cwd = str(t.cwd)
    const status = str(t.status)
    if (status.toLowerCase() === 'frozen') frozen.set(id, workspace || cwd)
    const v = record(t.verifyResult)
    const verifyResult = typeof v.ok === 'boolean' ? {
      ok: v.ok, at: str(v.at), exitCode: typeof v.exitCode === 'number' ? v.exitCode : null,
      summary: str(v.summary).slice(0, 1500)
    } : undefined
    const parent = str(t.parent), pendingGateId = str(t.pendingGateId), verdict = str(t.verdict)
    return {
      id, workspace, cwd, status, mode: str(t.mode), role: str(t.role), agent: str(t.agent),
      ...(parent && { parent }), ...(pendingGateId && { pendingGateId }),
      rev: count(t.rev) || 1, reworkUsed: count(t.reworkUsed), maxRework: count(t.maxRework),
      createdAt: str(t.createdAt), updatedAt: str(t.updatedAt) || str(t.completedAt) || str(t.createdAt),
      reworkHistoryCount: Array.isArray(t.reworkHistory) ? t.reworkHistory.length : 0,
      summary: (str(t.summary) || str(t.note) || str(t.goal)).slice(0, 400),
      ...(verdict && { verdict }), ...(verifyResult && { verifyResult }),
      isCurrentWorkspace: [workspace, cwd, config.workspacePaths[workspace], config.workspacePaths[cwd]]
        .some(path => typeof path === 'string' && focusedPaths.some(key => pathsOverlap(path, key)))
    }
  })
  tasks.sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') ||
    time(b.updatedAt) - time(a.updatedAt))
  const byId = new Map(tasks.map(t => [t.id, t]))
  const gates: PendingGateInfo[] = []
  for (const t of tasks) {
    const { id, pendingGateId, workspace, rev, reworkUsed, maxRework, summary } = t
    if (pendingGateId) gates.push({ taskId: id, gateId: pendingGateId, workspace, rev, reworkUsed, maxRework, summary })
  }
  const frozenItems: FrozenLockInfo[] = Array.from(frozen, ([id, path]) => {
    const t = byId.get(id)
    const event = audit.find(a => a.task === id && a.action === 'freeze')
    return { id, workspace: t?.workspace || path, reason: event?.reason || t?.summary || '冻结原因未记录',
      at: event?.at || t?.updatedAt || '' }
  })
  const active = tasks.filter(t => t.status === 'active')
  // Keep recent history bounded for Orca's 256 KiB event limit. Parent IDs link review and research rows.
  const recent = tasks.filter(t => t.status !== 'active')
  const local = new Set(recent.filter(t => t.isCurrentWorkspace).slice(0, 15))
  return {
    tasks: [...active, ...recent.filter((t, i) => i < 20 || local.has(t))], gates, frozenItems,
    workspaceMatrix: matrix(config, focus, workspaceList), audit: audit.slice(0, 25),
    runtimeCounts: { activeTasks: active.length, pendingReviews: active.filter(t => t.role === 'review').length,
      pendingGates: gates.length, frozenLocks: frozenItems.length }
  }
}
