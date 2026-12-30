import { collaborators, deriveMode, names, normalizeProfile, resolveRuntimeCollaboration, type Role } from './collaboration.ts'
import { normalizeRuntimeConfig } from './config.ts'
import { buildCollaborationHierarchy, taskBot, type HierarchyInput } from './hierarchy.ts'
import { findWorkspaceKey, isShortBotAlias, normalizeWorkspacePath, resolveMode, resolveTargetBot, type Bot, type RuntimeConfig } from './policy.ts'
import type {
  ActionRequest, FocusedWorkspaceInfo, LiveAgent, WorkflowNotice,
  SyncOrcaChanges, SyncOrcaExpectedChange, SyncOrcaPreview, WorkspaceMatrixRow
} from './protocol'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
const str = (v: unknown) => typeof v === 'string' ? v : ''
function compact(value: string, length = 64) {
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length <= length) return text
  return text.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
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
    const selection: { model?: string; effort?: string } = {}
    for (const key of ['model','effort'] as const) {
      if (!Object.hasOwn(row,key)) continue
      const value = row[key]
      if (typeof value !== 'string' || !value || value !== value.trim() || unsafeArgument.test(value)) throw new Error('Invalid expectedChanges')
      selection[key] = value
    }
    const desired = collaborators.find(id => id === row.desired)
    if ((bot !== 'lead' && bot !== 'scholar') || (scope && bot !== scope) || seen.has(bot) ||
        typeof current !== 'string' || !current || current.trim() !== current || unsafeArgument.test(current) ||
        !desired || current === desired || keys.length !== 3 + Object.keys(selection).length ||
        keys.some(key => !['bot', 'current', 'desired', 'model', 'effort'].includes(key))) {
      throw new Error('Invalid expectedChanges')
    }
    seen.add(bot)
    changes.push({ bot, current, desired, ...selection })
  }
  const [first, ...rest] = changes.sort((a, b) => a.bot.localeCompare(b.bot))
  return [first, ...rest]
}

export function driftChanges(report: SyncOrcaPreview): SyncOrcaChanges | null {
  const drift = report.bots.filter(row => row.status === 'drift')
    .map(({ bot, current, desired, model, effort }) => ({ bot, current, desired,
      ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) }))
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
    case 'probe-models':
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
    default: throw new Error('Unknown action')
  }
}

export function formatRoleChain(input: unknown) {
  const profile = normalizeProfile(input)
  if (!profile.enabled) return 'Solo (关闭)'
  const labels = { leader: '领袖', dev: '开发', review: '审阅', research: '调研', helper: '轻量执行' }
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
  const same = (a: string, b?: string) => !!b && (a === b || workspaceKey(a) === workspaceKey(b))
  const botOf = (key: string, workspaceId?: string) =>
    resolveTargetBot(config, key, workspaceId, undefined, workspaceKey)
  const focused = focus?.key || focus?.path || focus?.workspaceId || ''
  const focusedBot = focus?.bot ?? botOf(focused, focus?.workspaceId)
  const rows: WorkspaceMatrixRow[] = []
  function add(key: string, label: string, isFocused: boolean, bot?: Bot) {
    const workspace = bot ?? key
    const overrideKey = findWorkspaceKey(config, config.collaboration?.workspaces, {
      workspace: key, bot, canonicalize: workspaceKey
    })
    const override = overrideKey ? config.collaboration?.workspaces[overrideKey] : undefined
    const modeKey = bot ? undefined : findWorkspaceKey(config, config.workspaceModes, {
      workspace: key, canonicalize: workspaceKey
    })
    const explicitMode = bot ? config.botOverrides[bot] : (modeKey ? config.workspaceModes[modeKey] : undefined)
    const mode = explicitMode ?? (override ? deriveMode(override) : resolveMode(config, workspace, bot))
    const resolved = resolveRuntimeCollaboration(config, {
      workspace: key, bot, mode, canonicalize: workspaceKey
    })
    const profile = resolved.profile
    const local = resolved.hasWorkspaceOverride || !!explicitMode
    rows.push({ key, label, kind: bot ? 'bot' : 'workspace', mode, preset: profile.preset,
      enabled: profile.enabled, rolesSummary: formatRoleChain(profile), isFocused,
      source: local ? 'workspace' : resolved.source })
  }
  for (const bot of bots) {
    const mapped = Object.hasOwn(paths, bot) && paths[bot] && !isShortBotAlias(paths[bot]) ? paths[bot] : undefined
    add(mapped ?? bot, bot, focusedBot === bot, bot)
  }
  const labels = new Map<string, string>()
  for (const row of list) {
    for (const key of [row.id, row.path, paths[row.id]]) if (key) labels.set(workspaceKey(key), row.name)
  }
  const keys = [...Object.keys(config.collaboration?.workspaces ?? {}), ...Object.keys(config.workspaceModes), focused]
  const seen = new Set<string>()
  for (const id of keys) {
    const key = paths[id] ?? paths[workspaceKey(id)] ?? id
    if (!key || botOf(key, id) || (focusedBot && same(key, focused))) continue
    const normalized = workspaceKey(key)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    const current = same(key, focused) || same(key, paths[focused])
    add(key, (current && focus?.displayName) || labels.get(normalized) || key, current)
  }
  return rows
}

// Match drive and UNC paths even when rendering fixtures on a different host.
function workspaceKey(value: string) {
  return normalizeWorkspacePath(value) || value
}

export function pathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const left = normalizeWorkspacePath(a), right = normalizeWorkspacePath(b)
  if (!left || !right || left.startsWith('//') !== right.startsWith('//')) return false
  const prefix = (path: string) => path.endsWith('/') ? path : path + '/'
  return left === right || left.startsWith(prefix(right)) || right.startsWith(prefix(left))
}

export function summarizeAgents(input: unknown, focus: FocusedWorkspaceInfo | null) {
  const liveAgents: LiveAgent[] = []
  let totalAgents = 0
  const keys = new Set([focus?.key, focus?.workspaceId, focus?.path, focus?.bot]
    .filter((key): key is string => !!key).map(workspaceKey))
  for (const entry of Array.isArray(input) ? input : []) {
    const row = record(entry)
    const id = str(row.id) || str(row.terminalId) || str(row.sessionId)
    const name = str(row.displayName) || str(row.name) || str(row.title) || str(record(row.task).title)
    const agent = str(row.agent) || str(row.type) || str(row.agentType)
    const status = (str(row.state) || str(row.status)).trim()
    if (!(id || name || agent) || /^(done|completed|stopped|exited|failed|cancelled|canceled)$/i.test(status)) continue
    totalAgents++
    const nested = record(row.workspace)
    const scopes = [row.workspaceId, row.workspace, row.workspacePath, nested.id, nested.path].map(str).filter(Boolean)
    // Orca already scopes agents.list to the focus. Additional workspace fields may further disambiguate.
    if (focus && scopes.length && !scopes.some(key => keys.has(workspaceKey(key)))) continue
    const dispatchId = str(row.dispatchId) || str(record(row.task).dispatchId)
    liveAgents.push({
      id, ...(dispatchId && { dispatchId }), name: compact(name), agent: compact(agent), status: compact(status),
      workspace: compact(scopes[0] || '')
    })
  }
  // Only the folded process list is capped. Keep full identities for attribution.
  const agents = liveAgents.slice(0, 4).map(({ id, name, agent, status, workspace }) =>
    ({ id: compact(id), name, agent, status, workspace }))
  return { agents, liveAgents, activeAgents: liveAgents.length, totalAgents }
}

function reviewFailure(dev: Record<string, unknown>, id: string, tasks: Record<string, unknown>) {
  function detail(key: unknown, latest: boolean) {
    if (typeof key !== 'string' || !Object.hasOwn(tasks, key)) return ''
    const review = record(tasks[key])
    if ((review.role && review.role !== 'review') || (review.parent && review.parent !== id) ||
        review.status === 'stale' || review.status === 'stopped') return ''
    const verdict = str(review.verdict).trim()
    if (verdict === 'fail' || verdict === 'blocked') return str(review.summary).trim() || verdict
    return latest && !verdict ? str(review.summary).trim() : ''
  }
  const latest = detail(dev.latestReview, true)
  if (latest) return latest
  const children = Array.isArray(dev.children) ? dev.children : []
  for (let i = children.length - 1; i >= 0; i--) {
    const failure = detail(children[i], false)
    if (failure) return failure
  }
  return ''
}

const gateActions = new Set(['human-gate', 'gate-create', 'gate-required', 'finish-fail', 'finish-blocked',
  'review-fail', 'review-failed', 'review-blocked'])

function auditFailure(dev: Record<string, unknown>, id: string, audit: unknown[]) {
  for (let i = audit.length - 1; i >= 0; i--) {
    const event = record(audit[i])
    const action = str(event.action).replaceAll('_', '-')
    if (event.task !== id || !gateActions.has(action)) continue
    // The CLI's gate-required reason is only a local gate ID.
    for (const field of [event.note, action === 'gate-required' ? undefined : event.reason, event.summary, event.detail]) {
      const text = str(field).trim()
      if (text && text !== dev.pendingGateId && text !== dev.gateId) return text
    }
  }
  return ''
}

function gateReason(dev: Record<string, unknown>, id: string, tasks: Record<string, unknown>, audit: unknown[]) {
  const { reworkUsed, maxRework } = dev
  const limit = typeof reworkUsed === 'number' && typeof maxRework === 'number' && reworkUsed >= maxRework
    ? '已达返工上限 (' + reworkUsed + '/' + maxRework + ')' : ''
  const packet = record(dev.lastReworkPacket)
  const detail = reviewFailure(dev, id, tasks) || str(packet.gateReason).trim() || str(packet.summary).trim() ||
    auditFailure(dev, id, audit)
  return compact([limit, detail].filter(Boolean).join('：') || '需要 Leader 处理人工门禁', 120)
}

function freezeNotices(frozen: unknown, localTasks: Map<string, Record<string, unknown>>, audit: unknown[],
  local: (key: string) => boolean, paths: RuntimeConfig['workspacePaths']) {
  const lockKey = (key: string) => workspaceKey(paths[key] ?? key)
  const byKey = new Map<string, Set<string>>()
  for (const [key, value] of Object.entries(record(frozen))) {
    const inWorkspace = local(key)
    const ids = Array.isArray(value) ? value.filter((id): id is string => !!str(id)) : []
    // A CLI freeze can be keyed by the task itself or reference it from any
    // path. Only a local path also anchors orphan IDs after tasks disappear.
    if (!inWorkspace && !localTasks.has(key) && !ids.some(id => localTasks.has(id))) continue
    const normalized = lockKey(key)
    const members = byKey.get(normalized) ?? new Set<string>()
    if (localTasks.has(key)) members.add(key)
    for (const id of ids) if (inWorkspace || localTasks.has(id)) members.add(id)
    byKey.set(normalized, members)
  }

  // One task may hold locks for workspace, cwd and actual dispatch path.
  // Keep an empty physical lock visible even when there are no recorded IDs.
  const frozenIds = new Set<string>()
  for (const [key, members] of byKey) {
    if (!members.size) members.add(key)
    for (const id of members) frozenIds.add(id)
  }
  for (const [id, task] of localTasks) {
    if (str(task.status).toLowerCase() === 'frozen') frozenIds.add(id)
  }
  const frozenItems = [...frozenIds].slice(0, 3).map(id => {
    const task = localTasks.get(id)
    let reason = ''
    for (let i = audit.length - 1; i >= 0; i--) {
      const event = record(audit[i])
      if (event.action !== 'freeze' || !str(event.reason).trim()) continue
      if (event.task === id || byKey.get(lockKey(str(event.task)))?.has(id)) {
        reason = str(event.reason)
        break
      }
    }
    const detail = reason || str(task?.summary) || str(task?.note) || str(task?.goal) || '冻结原因未记录'
    return { id: compact(id), reason: compact(detail, 120) }
  })
  return { frozenItems, frozenLocks: frozenIds.size, frozenIds }
}

export function buildWorkbenchData(stateJson: unknown, input: unknown,
  focus: FocusedWorkspaceInfo | null, workspaceList: WorkspaceList = [],
  options?: Pick<HierarchyInput, 'mode' | 'profile' | 'runningAgentCount' | 'agentModels' | 'liveAgents'>) {
  const { config } = normalizeRuntimeConfig(input)
  const state = record(stateJson)
  const tasks = record(state.tasks)
  const audit = Array.isArray(state.audit) ? state.audit : []
  const current = new Set([focus?.key, focus?.path, focus?.workspaceId, focus?.bot].filter((id): id is string => !!id))
  for (const id of [...current]) if (config.workspacePaths[id]) current.add(config.workspacePaths[id])
  const aliases = new Set([...current].map(workspaceKey))
  for (const row of workspaceList) {
    if (current.has(row.id) || aliases.has(workspaceKey(row.path))) {
      current.add(row.id)
      current.add(row.path)
    }
  }
  const focusedPaths = [...current]
  function local(path: string) {
    const mapped = config.workspacePaths[path]
    return !!path && focusedPaths.some(key => pathsOverlap(path, key) || (typeof mapped === 'string' && pathsOverlap(mapped, key)))
  }

  const roleActivity: Partial<Record<Role, number>> = {}
  const gates: WorkflowNotice[] = []
  const localTasks = new Map<string, Record<string, unknown>>()
  let latestHelper: Record<string, unknown> | undefined
  let activeTasks = 0, pendingGates = 0
  for (const [key, value] of Object.entries(tasks)) {
    const task = record(value)
    const owner = focus?.bot && taskBot(task, tasks)
    if (owner ? owner !== focus?.bot : !local(str(task.workspace)) && !local(str(task.cwd))) continue
    const id = str(task.id) || key
    localTasks.set(id, task)
    const status = str(task.status).toLowerCase()
    if (task.role === 'sub-helper' && (!latestHelper ||
      (status === 'active' && latestHelper.status !== 'active') ||
      ((status === 'active') === (latestHelper.status === 'active') &&
        Number(task.updateSequence ?? 0) >= Number(latestHelper.updateSequence ?? 0)))) latestHelper = task
    const gate = str(task.pendingGateId)
    if (status === 'active') {
      activeTasks++
      const role = task.role === 'sub-research' ? 'research' : task.role === 'sub-helper' ? 'helper' : task.role
      if (role === 'dev' || role === 'review' || role === 'research' || role === 'helper' || role === 'leader') {
        roleActivity[role] = (roleActivity[role] ?? 0) + 1
      }
    }
    if (gate && status !== 'stopped') {
      pendingGates++
      if (gates.length < 3) gates.push({ id: compact(id), reason: gateReason(task, id, tasks, audit) })
    }
  }
  const { frozenItems, frozenLocks, frozenIds } = freezeNotices(state.frozen, localTasks, audit, local, config.workspacePaths)
  const workspace = focus?.key || focus?.path || focus?.workspaceId || ''
  const bot = resolveTargetBot(config, workspace, focus?.workspaceId, focus?.bot ?? undefined, workspaceKey)
  const effective = options ?? resolveRuntimeCollaboration(config, {
    workspace, workspaceId: focus?.workspaceId, bot, mode: resolveMode(config, workspace, bot),
    canonicalize: workspaceKey
  })
  return {
    hierarchy: buildCollaborationHierarchy({ ...effective, tasks: localTasks, frozenIds, profiles: config.profiles }),
    ...(latestHelper?.fallbackUsed === true ? { helperFallback: compact(
      [str(latestHelper.effectiveAgent) || str(latestHelper.agent), str(latestHelper.effectiveModel) || str(latestHelper.model) || '默认'].join(' · '), 42) } : {}),
    roleActivity, gates, frozenItems,
    workspaceMatrix: matrix(config, focus, workspaceList),
    runtimeCounts: { activeTasks, pendingReviews: roleActivity.review ?? 0, pendingGates, frozenLocks }
  }
}
