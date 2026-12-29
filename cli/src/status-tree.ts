import { buildCollaborationHierarchy, runningLabel, treeRows, type HierarchyInput, type LiveNode, type RoleNode } from '../../plugin/src/hierarchy.ts'
import type { State, Task } from './state.ts'

// Scope by ownership, since bots can share directories and a freeze can
// reference multiple owners or be keyed directly by the affected task.
export function scopedTreeMetadata(state: State, tasks: Task[]) {
  const ids = new Set(tasks.map(t => t.id))
  const audit = state.audit.filter(event => ids.has(event.task))
  const locks = Object.fromEntries(Object.entries(state.locks).filter(([, owner]) => ids.has(owner)))
  const frozen = Object.fromEntries(Object.entries(state.frozen).flatMap<[string, string[]]>(([key, owners]) => {
    const local = owners.filter(id => ids.has(id))
    return local.length || ids.has(key) ? [[key, local]] : []
  }))
  return { audit, locks, frozen }
}

function render(roots: (RoleNode | LiveNode)[]) {
  return treeRows(roots).map(row => {
    if ('summary' in row) return row.prefix + row.summary
    const { node } = row
    const live = node.kind === 'task'
    const running = runningLabel(node)
    const tags = [
      node.permissions, node.depthLock, !live && node.delegationTag,
      live && node.status, running && '● ' + running, live && node.reused && '复用',
      node.fallbackBadge && '已回退 ' + node.fallbackBadge,
      live && node.outOfScopeCount && '越界 ' + node.outOfScopeCount
    ].filter(Boolean)
    return row.prefix + node.role + ' · ' + (live ? node.shortLabel : node.label) + ' · ' +
      node.agentLabel + ' [' + tags.join(' · ') + '] ' + node.modelLabel + (node.effort ? ' · ' + node.effort : '')
  }).join('\n')
}

export function statusTree(input: HierarchyInput, tasks: Task[], frozen: State['frozen']) {
  const frozenIds = new Set(Object.keys(frozen))
  for (const ids of Object.values(frozen)) for (const id of ids) frozenIds.add(id)
  const hierarchy = buildCollaborationHierarchy({ ...input, tasks: new Map(tasks.map(t => [t.id, t])), frozenIds })
  const lines = []
  if (hierarchy.view === 'live') {
    lines.push('实时执行树 · 进行中 ' + hierarchy.activeTaskCount + ' · 待审 ' + hierarchy.pendingReviewCount,
      render(hierarchy.liveRoots), '')
  }
  lines.push('协作层级蓝图 · ' + (input.mode === 'off' ? 'OFF' : hierarchy.preset.toUpperCase()), render([hierarchy.blueprint]))
  return { hierarchy, treeText: lines.join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '') }
}
