import { helperSelection, names, type CollaborationProfile, type Mode, type Role, type RoleAgent } from './collaboration.ts'
import { flashModel } from './models.ts'
import type { AgentModelsState, LiveAgent } from './protocol'
import { botName, type RuntimeConfig } from './policy.ts'

// Hosts resolve paths and pass only scoped tasks to the tree builders.
type TaskRow = Record<string, unknown>
export type HierarchyInput = {
  mode: Mode
  profile: CollaborationProfile
  tasks?: ReadonlyMap<string, TaskRow>
  frozenIds?: ReadonlySet<string>
  runningAgentCount?: number
  liveAgents?: LiveAgent[]
  agentModels?: AgentModelsState
  profiles?: RuntimeConfig['profiles']
}

type Details = {
  agent: string
  agentLabel: string
  modelLabel: string
  effort: string
  depthLock?: 'd=1'
  fallbackBadge?: string
}

export type RoleNode = Details & {
  kind: 'role'
  role: Role | 'sub-research'
  label: string
  permissions: '统筹' | 'RO' | 'RW' | 'RO/子RW'
  depth: 0 | 1 | 2
  delegationTag?: 'auto' | 'required'
  active: boolean
  activeCount?: number
  children: RoleNode[]
}

export type LiveNode = Details & {
  kind: 'task'
  taskId: string
  shortLabel: string
  role: 'leader' | 'dev' | 'research' | 'review' | 'sub-research' | 'sub-helper'
  permissions: '统筹' | 'RO' | 'RW' | '子路径RW'
  depth: number
  status: string
  reused?: boolean
  outOfScopeCount?: number
  children: LiveNode[]
  collapsedCompletedCount: number
  overflowChildrenCount: number
}

export type CollaborationHierarchy = {
  view: 'live' | 'blueprint'
  mode: Mode
  preset: CollaborationProfile['preset']
  blueprint: RoleNode
  liveRoots: LiveNode[]
  activeTaskCount: number
  pendingReviewCount: number
  runningAgentCount: number
}

const labels = {
  leader: '领袖', dev: '开发', research: '调研', review: '审阅',
  'sub-research': '子调研', helper: '轻量执行', 'sub-helper': '助手'
}
const maxVisibleChildren = 6
const str = (value: unknown) => typeof value === 'string' ? value : ''
const active = (row: TaskRow) => str(row.status).toLowerCase() === 'active'
const length = (value: unknown) => Array.isArray(value) ? value.length : 0

export function isWorkingStatus(status: string): boolean {
  return /^(working|running|busy|thinking|in[_-]progress|active|streaming)$/i.test(status.trim())
}

function engine(agent: string) {
  const id = agent.trim().toLowerCase()
  if (id === 'agy') return 'antigravity'
  if (id === 'deepseek') return 'dsh'
  return id === 'antigravity' || id === 'codex' || id === 'dsh' || id === 'claude' ? id : ''
}

export function runningLabel(node: RoleNode | LiveNode) {
  if (node.kind === 'task') return node.status === 'active' ? '● 运行中' : ''
  if (!node.active) return ''
  return node.activeCount && node.activeCount > 1 ? '● 运行中×' + node.activeCount : '● 运行中'
}

// Helpers inherit their parent's selector even when a global profile supplied
// the assignment. Older state may record only a source or bot directory.
export function taskBot(task: TaskRow, tasks: Record<string, unknown>) {
  let current = task
  for (let depth = 0; depth < 3; depth++) {
    const bot = botName(str(current.collaborationBot)) ?? botName(str(current.collaborationSource))
    if (bot) return bot
    const parent = current.parent && tasks[str(current.parent)]
    if (!parent || typeof parent !== 'object') break
    current = parent as TaskRow
  }
  return botName(str(current.workspace)) ?? botName(str(current.cwd))
}

function details(input: HierarchyInput, agent: string, model = '', effort = ''): Details {
  const id = Object.hasOwn(names, agent) ? agent as RoleAgent : 'none'
  const models = id === 'none' ? [] : input.agentModels?.agents[id]?.models ?? []
  const flash = agent === 'dsh' && model && flashModel([{ id: model, label: model }])
  const modelLabel = models.find(m => m.id === model)?.label ||
    (flash ? flashModel(models)?.label || 'DeepSeek-V4.1-Flash' : model || '默认')
  return { agent, agentLabel: id === 'none' ? '未分配' : names[id], modelLabel, effort }
}

function assignment(input: HierarchyInput, role: Role) {
  const { profile, profiles } = input
  const saved = role === 'helper' ? helperSelection(profile) : profile.roleModels?.[role]
  const defaults = role === 'dev' ? profiles?.[input.mode === 'duo' ? 'duoDev' : 'dev']
    : role === 'research' || role === 'review' ? profiles?.[role] : undefined
  return details(input, profile.roles[role], saved?.model || defaults?.model, saved?.effort || defaults?.effort)
}

function fallback(row: TaskRow) {
  if (row.fallbackUsed !== true) return undefined
  return [str(row.effectiveAgent) || str(row.agent), str(row.effectiveModel) || str(row.model) || '默认'].join(' · ')
}

function roleActivity({ mode, profile: { roles }, tasks, liveAgents = [] }: HierarchyInput) {
  const running = new Map<string, number>()
  const remaining = new Map<string, number>()
  const dispatches = new Set<string>()
  const working = liveAgents.filter(a => isWorkingStatus(a.status))
  // Reserve exact matches first, even if a direct session precedes its worker.
  const workingIds = new Set(working.map(a => a.dispatchId || a.id))
  function mark(role: string) {
    running.set(role, (running.get(role) ?? 0) + 1)
  }
  const latestHelper = new Map<string, TaskRow>()
  for (const row of tasks?.values() ?? []) {
    const role = str(row.role)
    let key = role
    if (role === 'sub-helper') {
      const parent = tasks?.get(str(row.parent))?.role === 'review' ? 'review' : 'dev'
      key = parent + '-helper'
      const last = latestHelper.get(parent)
      if (!last || (active(row) && !active(last)) || (active(row) === active(last) &&
          Number(row.updateSequence ?? 0) >= Number(last.updateSequence ?? 0))) latestHelper.set(parent, row)
    } else if (!['dev', 'review', 'research', 'sub-research', 'leader'].includes(role)) continue
    if (!active(row)) continue
    mark(key)
    const dispatch = str(row.dispatchId)
    if (dispatch) {
      dispatches.add(dispatch)
      if (workingIds.has(dispatch)) continue
    }
    const assigned = role === 'sub-helper' ? 'helper' : role === 'sub-research' ? 'research' : role as Role
    const id = engine(str(row.effectiveAgent) || str(row.agent) || roles[assigned])
    if (id) remaining.set(id, (remaining.get(id) ?? 0) + 1)
  }

  for (const agent of working) {
    if (dispatches.has(agent.dispatchId || agent.id)) continue
    const id = engine(agent.agent)
    const count = remaining.get(id) ?? 0
    if (count) {
      remaining.set(id, count - 1)
      continue
    }
    if (mode === 'off' || id === roles.leader) mark('leader')
    else if (id === roles.dev) mark('dev')
    else if (id === roles.research) mark('research')
    else if (mode === 'team' && id === roles.review) mark('review')
    else if (mode === 'team' && id === roles.helper) {
      // An unparented helper gets one visible branch, preferring development.
      if (roles.dev !== 'none') mark('dev-helper')
      else if (roles.review !== 'none') mark('review-helper')
    }
  }
  return { running, latestHelper }
}

export function buildRoleBlueprint(input: HierarchyInput): RoleNode {
  const { mode, profile } = input
  const { roles, delegation } = profile
  const { running, latestHelper } = roleActivity(input)

  function node(role: RoleNode['role'], depth: RoleNode['depth'], permissions: RoleNode['permissions'],
    parent?: 'dev' | 'review'): RoleNode {
    const assigned = role === 'sub-research' ? 'research' : role
    const latest = parent && latestHelper.get(parent)
    const badge = latest && fallback(latest)
    const activeCount = running.get(parent ? parent + '-helper' : role) ?? 0
    return {
      kind: 'role', role, label: labels[role], ...assignment(input, assigned), permissions, depth,
      ...(depth === 2 && { depthLock: 'd=1' }),
      ...(badge && { fallbackBadge: badge }),
      active: activeCount > 0, activeCount, children: []
    }
  }

  const root = node('leader', 0, '统筹')
  if (mode === 'off') return { ...root, label: 'Solo · 协作关闭' }
  if (roles.research !== 'none') root.children.push(node('research', 1, 'RO'))
  if (roles.dev !== 'none') {
    const dev = node('dev', 1, 'RW')
    root.children.push(dev)
    if (mode === 'team') {
      if (delegation !== 'forbidden') {
        dev.delegationTag = delegation
        if (roles.research !== 'none') dev.children.push(node('sub-research', 2, 'RO'))
      }
      if (roles.helper !== 'none') dev.children.push(node('helper', 2, 'RO/子RW', 'dev'))
    }
  }
  if (mode === 'team' && roles.review !== 'none') {
    const review = node('review', 1, 'RO')
    root.children.push(review)
    if (roles.helper !== 'none') review.children.push(node('helper', 2, 'RO', 'review'))
  }
  return root
}

// Child IDs are generated. Prefer a brief description, never the dispatch ID,
// the review prompt containing a parent ID, or a full multi-line goal.
function shortLabel(role: LiveNode['role'], id: string, row: TaskRow) {
  const clean = (s: string) => s.replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi, '')
    .replace(/\b(?:task|ctx|dispatch)_[a-f0-9]{8,}\b/gi, '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim()
  const goal = str(row.goal).split(/\r?\n/, 1)[0]
  const title = clean(str(row.title)) || (!row.parent && clean(id)) ||
    (role === 'review' && goal.startsWith('Independently review ') ? clean(str(row.parent)) : clean(goal))
  const chars = Array.from(title)
  return labels[role] + (title ? '·' + (chars.length > 18 ? chars.slice(0, 17).join('') + '…' : title) : '')
}

function violationCount(row: TaskRow) {
  const result = row.helperResult as TaskRow | undefined
  return length(result?.outOfScopePaths) || length(row.outOfScopePaths) || (row.scopeViolationPending === true ? 1 : 0)
}

function liveStatus(input: HierarchyInput, id: string, row: TaskRow) {
  const status = str(row.status).toLowerCase()
  if (status === 'frozen' || input.frozenIds?.has(id)) return 'frozen'
  if (status !== 'stopped' && str(row.pendingGateId)) return 'gated'
  if (row.role === 'review' && status === 'completed' && row.parent) {
    const parent = input.tasks?.get(str(row.parent))
    if (parent && active(parent) && parent.latestReview === id) return 'pending-review'
  }
  return status
}

export function buildLiveExecutionTree(input: HierarchyInput): LiveNode[] {
  if (!input.tasks?.size) return []
  const { tasks } = input
  const children = new Map<string, string[]>()
  const parents = new Map<string, string>()
  const priority = new Map<string, number>()
  const statuses = new Map<string, string>()
  let coordinating = false
  for (const [id, row] of tasks) {
    if (!id) continue
    const parentId = str(row.parent)
    const parent = parentId ? tasks.get(parentId) : undefined
    // Valid edges bound recursion even for corrupted or cyclic state.
    const linked = (parent?.role === 'dev' && ['review', 'sub-helper', 'sub-research'].includes(str(row.role))) ||
      (parent?.role === 'review' && row.role === 'sub-helper')
    const key = linked ? parentId : ''
    if (linked) parents.set(id, key)
    const siblings = children.get(key) ?? []
    siblings.push(id)
    children.set(key, siblings)
    const status = liveStatus(input, id, row)
    statuses.set(id, status)
    if (status === 'active') coordinating = true
    if (status === 'frozen' || status === 'gated' || row.scopeViolationPending === true ||
        (violationCount(row) && parent && active(parent))) priority.set(id, 3)
    else if (status === 'pending' || status === 'pending-review') priority.set(id, 2)
    else if (status === 'active') priority.set(id, 1)
  }
  // Carry each alert's priority up to the root before capping siblings.
  // This also retains the path through a completed review to a live helper.
  for (const [id, rank] of priority) {
    let parent = parents.get(id)
    while (parent && (priority.get(parent) ?? 0) < rank) {
      priority.set(parent, rank)
      parent = parents.get(parent)
    }
  }
  if (!priority.size) return []

  function branch(id: string, depth: number): LiveNode {
    const row = id ? tasks.get(id)! : {}
    const role = !depth ? 'leader' : row.role === 'review' || row.role === 'sub-helper' ||
      row.role === 'sub-research' || row.role === 'research' ? row.role : 'dev'
    const assigned = role === 'sub-helper' ? 'helper' : role === 'sub-research' ? 'research' : role
    const agent = str(row.effectiveAgent) || str(row.agent)
    const selected = agent ? details(input, agent, str(row.effectiveModel) || str(row.model), str(row.effort))
      : assignment(input, assigned)
    const all = children.get(id) ?? []
    const shown = all.filter(key => priority.has(key)).sort((a, b) => priority.get(b)! - priority.get(a)!)
    const badge = fallback(row)
    const outOfScopeCount = violationCount(row)
    return {
      kind: 'task', taskId: id, shortLabel: shortLabel(role, id, row), role, depth, ...selected,
      status: depth ? statuses.get(id)! : coordinating ? 'active' : 'idle',
      permissions: role === 'leader' ? '统筹' : role === 'dev' ? 'RW' :
        role === 'sub-helper' && length(row.writable) && tasks.get(str(row.parent))?.role !== 'review' ? '子路径RW' : 'RO',
      ...(role.startsWith('sub-') && { depthLock: 'd=1' }),
      ...(Number(row.helperUses) > 1 && { reused: true }),
      ...(badge && { fallbackBadge: badge }),
      ...(outOfScopeCount && { outOfScopeCount }),
      children: shown.slice(0, maxVisibleChildren).map(key => branch(key, depth + 1)),
      collapsedCompletedCount: depth ? all.length - shown.length : 0,
      overflowChildrenCount: Math.max(0, shown.length - maxVisibleChildren)
    }
  }
  return [branch('', 0)]
}

export function buildCollaborationHierarchy(input: HierarchyInput): CollaborationHierarchy {
  const blueprint = buildRoleBlueprint(input)
  const liveRoots = buildLiveExecutionTree(input)
  let activeTaskCount = 0, pendingReviewCount = 0
  const dispatches = new Set<string>()
  // Count the entire scoped set, including reviews hidden by the child cap.
  for (const [id, task] of input.tasks ?? []) {
    if (liveStatus(input, id, task) === 'pending-review' || (task.role === 'review' && active(task))) pendingReviewCount++
    if (!active(task)) continue
    activeTaskCount++
    if (str(task.dispatchId)) dispatches.add(str(task.dispatchId))
  }
  return {
    view: liveRoots.length ? 'live' : 'blueprint', mode: input.mode, preset: input.profile.preset,
    blueprint, liveRoots, activeTaskCount, pendingReviewCount,
    runningAgentCount: input.runningAgentCount ?? dispatches.size
  }
}

export type TreeRow = { prefix: string; indent: string; node: LiveNode | RoleNode } |
  { prefix: string; summary: string }

// Include folded rows when deciding where the last branch ends.
export function treeRows(roots: (LiveNode | RoleNode)[]): TreeRow[] {
  const rows: TreeRow[] = []
  function visit(node: RoleNode | LiveNode, prefix: string, indent: string) {
    rows.push({ node, prefix, indent })
    const children: (RoleNode | LiveNode | string)[] = [...node.children]
    if (node.kind === 'task') {
      if (node.collapsedCompletedCount) children.push('+' + node.collapsedCompletedCount + ' 已完成')
      if (node.overflowChildrenCount) children.push('+' + node.overflowChildrenCount + ' 更多')
    }
    children.forEach((child, i) => {
      const last = i === children.length - 1
      const branch = indent + (last ? '└─ ' : '├─ ')
      if (typeof child === 'string') rows.push({ prefix: branch, summary: child })
      else visit(child, branch, indent + (last ? '   ' : '│  '))
    })
  }
  for (const root of roots) visit(root, '', '')
  return rows
}
