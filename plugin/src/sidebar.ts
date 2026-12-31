import type { CollaborationHierarchy, RoleNode } from './hierarchy.ts'

export type Indicator = { pending: number; unknown: number; details: string[]; violation?: boolean }
export type SidebarHierarchy = CollaborationHierarchy & {
  indicators?: Record<string, Indicator>
  settledCount?: number
  supersededCount?: number
  unassignedCount?: number
  unlinkedCount?: number
}

// The worker and frame must address the same helper branch in the blueprint.
export function branchKey(node: RoleNode, parent?: RoleNode) {
  return node.role === 'helper' ? parent?.role + '-helper' : node.role
}
