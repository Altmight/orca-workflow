import { collaborators, deriveMode, names, normalizeProfile, resolveRuntimeCollaboration } from './collaboration.ts'
import { normalizeRuntimeConfig } from './config.ts'
import { isWorkingStatus, type HierarchyInput } from './hierarchy.ts'
import { botHome, botScope, scopePath, workspaceIdentity, workspaceScope, type HostRow } from './leader.ts'
import { checkoutPathMatches, finishedProcess, sidebarHierarchy, type ActivityOptions } from './activity.ts'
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

export type WorkspaceList = HostRow[]
function matrix(config: RuntimeConfig, focus: FocusedWorkspaceInfo | null, list: WorkspaceList, validLabel: (id:string) => boolean) {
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
    if (botScope(config,bot,list).conflict) continue
    const mapped = Object.hasOwn(paths, bot) && paths[bot] && !isShortBotAlias(paths[bot]) ? paths[bot] : undefined
    add(mapped ?? bot, bot, focusedBot === bot, bot)
  }
  const labels = new Map<string, string>()
  for (const row of list) {
    if (!validLabel(row.id)) continue
    for (const key of [row.id, row.path]) if (key) labels.set(workspaceKey(key), row.name)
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
  if (focus && workspaceIdentity({},focus).conflict) focus = null
  const scopeKey = (value: string) => scopePath(value) || value
  const keys = new Set([focus?.key, focus?.workspaceId, focus?.path, focus?.bot]
    .filter((key): key is string => !!key).map(scopeKey))
  for (const entry of Array.isArray(input) ? input : []) {
    const row = record(entry)
    const terminalId = str(row.terminalId)
    const id = str(row.id) || terminalId || str(row.sessionId)
    const dispatchId = str(row.dispatchId) || str(record(row.task).dispatchId)
    const name = str(row.displayName) || str(row.name) || str(row.title) || str(record(row.task).title)
    const agent = str(row.agent) || str(row.type) || str(row.agentType)
    const states = [str(row.state).trim(),str(row.status).trim()]
    const status = states.find(finishedProcess) || states[0] || states[1]
    if (!(id || dispatchId || name || agent)) continue
    const nested = record(row.workspace)
    const scopes = [row.workspaceId, row.workspace, row.workspacePath, nested.id, nested.path].map(str).filter(Boolean)
    // Orca already scopes agents.list to the focus. Additional workspace fields may further disambiguate.
    if (!focus || scopes.some(key => !keys.has(scopeKey(key)))) continue
    liveAgents.push({
      id, ...(terminalId && terminalId !== id && {terminalId}), ...(dispatchId && { dispatchId }),
      name: compact(name), agent: compact(agent), status: compact(status),
      workspace: compact(scopes[0] || '')
    })
  }
  // Retain scoped exit evidence for attribution only. A finished terminal
  // cannot occupy a visible slot or increase either live process counter.
  const visible = liveAgents.filter(a => !finishedProcess(a.status))
  const agents = visible.slice(0, 4).map(({ id, name, agent, status, workspace }) =>
    ({ id: compact(id), name, agent, status, workspace }))
  return { agents, liveAgents, activeAgents: visible.filter(a => isWorkingStatus(a.status) && !/^active$/i.test(a.status)).length,
    totalAgents: visible.length }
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
  options?: Pick<HierarchyInput, 'mode' | 'profile' | 'runningAgentCount' | 'agentModels' | 'liveAgents'> & ActivityOptions) {
  const { config } = normalizeRuntimeConfig(input)
  const identity = focus && workspaceScope(config,focus,workspaceList)
  if (identity?.conflict) {
    focus = null
    options = undefined
  } else if (focus && identity?.bot) focus = {...focus,bot:identity.bot}
  const state = record(stateJson)
  const tasks = record(state.tasks)
  const audit = Array.isArray(state.audit) ? state.audit : []
  const rowsById = new Map<string,WorkspaceList>()
  for (const row of workspaceList) {
    const matches = rowsById.get(row.id) ?? []
    matches.push(row)
    rowsById.set(row.id,matches)
  }
  const identities = new Map<string,ReturnType<typeof workspaceIdentity>>()
  function identify(id: string) {
    if (!identities.has(id)) identities.set(id,workspaceIdentity(config.workspacePaths,{workspaceId:id},rowsById.get(id)))
    return identities.get(id)!
  }
  // Resolve each selector independently against one verified focus. A
  // conflicting alias cannot add another root, even for a freeze or helper.
  function local(selector: string) {
    if (!focus || !selector) return false
    const candidate = identify(selector)
    if (candidate.conflict) return false
    if (candidate.path && identity?.path) return pathsOverlap(candidate.path,identity.path)
    return selector === focus.key || selector === focus.workspaceId || selector === focus.bot
  }

  const gates: WorkflowNotice[] = []
  const localTasks = new Map<string, Record<string, unknown>>()
  let pendingGates = 0
  // Stored selectors and IDs learned only from worker-show must both agree
  // with the execution checkout. A Bot home may contain several siblings.
  function checkoutMatches(id: string, cwd: string, requirePath: boolean) {
    if (!id || id.trim() !== id || identify(id).conflict) return false
    const suffix = normalizeWorkspacePath(id.split('::').at(-1)!)
    const mapped = Object.hasOwn(config.workspacePaths,id) ? config.workspacePaths[id] : ''
    const listed = rowsById.get(id)?.[0]?.path
    const claims = [suffix,mapped,listed].filter((path): path is string => !!path)
    return (!requirePath || claims.length > 0) && claims.every(path => checkoutPathMatches(cwd,path))
  }
  // The optional collaboration selector names the launch scope. Worker-start
  // records a separate execution checkout, including for implicit/Bot launches.
  function selectedWorkspace(task: Record<string, unknown>, selector: string, workspace: string, cwd: string) {
    const origin = normalizeWorkspacePath(workspace), child = normalizeWorkspacePath(cwd)
    const isolated = !!origin && !!child && !local(workspace) && !focus?.bot
    const tree = str(task.worktree)
    if (tree && tree !== 'current') {
      const byId = tree.startsWith('id:')
      const id = byId ? tree.slice(3) : tree.replace(/^path:/,'')
      if ((!byId && !normalizeWorkspacePath(id)) || !checkoutMatches(id,cwd,isolated)) return false
    } else if (isolated) {
      // A legacy lock may only have a cwd. Keep its notice without using
      // that record to inspect a worker in a different checkout.
      return !tree && !selector && (!task.dispatchId || str(task.status).toLowerCase() !== 'active')
    }
    if (focus?.bot) return !selector || isShortBotAlias(selector,focus.bot) || local(selector)
    if (!isolated) return !selector || local(selector)
    return !task.needsWorktreeConfirmation && child === identity?.path &&
      (!selector || identify(selector).path === origin)
  }
  // A Bot can dispatch into a different checkout. Explicit collaboration
  // selectors, including those inherited by a helper, must still agree.
  function scoped(task: Record<string, unknown>) {
    if (!focus) return false
    let current = task
    let owner: Bot | undefined
    let inWorkspace: boolean | undefined
    for (let depth = 0; depth < 3; depth++) {
      const selector = str(current.collaborationWorkspaceId)
      const workspace = str(current.workspace), cwd = str(current.cwd)
      for (const id of [str(current.collaborationBot),str(current.collaborationSource),selector,workspace,cwd]) {
        if (!id) continue
        const {bot,conflict,path} = identify(id)
        if (conflict || (bot && ((focus.bot && bot !== focus.bot) || (owner && owner !== bot)))) return false
        // A stale task may be the only remaining reference to a foreign
        // home. Its Bot name alone cannot bridge two physical roots.
        if (focus.bot && path && botHome(path) && identity?.path && path !== identity.path) return false
        owner ??= bot
      }
      if (!selectedWorkspace(current,selector,workspace,cwd)) return false
      if (workspace || cwd || selector) inWorkspace ??= local(workspace) || local(cwd) || local(selector)
      if (!current.parent) break
      current = record(tasks[str(current.parent)])
    }
    return !!(focus.bot && owner) || !!inWorkspace
  }
  for (const [key, value] of Object.entries(tasks)) {
    const task = record(value)
    if (!scoped(task)) continue
    const id = str(task.id) || key
    localTasks.set(id, task)
    const status = str(task.status).toLowerCase()
    const gate = str(task.pendingGateId)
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
  const {hierarchy,roleActivity} = sidebarHierarchy({
    ...effective, tasks:localTasks, frozenIds, profiles:config.profiles,
    acceptsCheckout: ({id,paths},cwd) => (!id || checkoutMatches(id,cwd,false)) &&
      paths.every(path => checkoutPathMatches(cwd,path))
  })
  return {
    hierarchy, roleActivity, gates, frozenItems,
    workspaceMatrix: identity?.conflict ? [] : matrix(config, focus, workspaceList,id => !identify(id).conflict),
    runtimeCounts: { activeTasks:hierarchy.activeTaskCount, pendingReviews:hierarchy.pendingReviewCount, pendingGates, frozenLocks }
  }
}
