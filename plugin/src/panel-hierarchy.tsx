import { Badge, Row, Stack, Text } from 'orca'
import { treeRows, type CollaborationHierarchy } from './hierarchy'

// The host collapses ordinary spaces. Keep tree guides narrow and aligned.
const guide = (prefix: string) => prefix.replaceAll(' ', '\u2009')
const states: Record<string, string> = { frozen: '冻结', gated: '待授权', pending: '等待中', 'pending-review': '待处理' }

export function HierarchyTreeView({ hierarchy, view = hierarchy.view }: {
  hierarchy: CollaborationHierarchy
  view?: CollaborationHierarchy['view']
}) {
  const rows = treeRows(view === 'live' ? hierarchy.liveRoots : [hierarchy.blueprint])
  return <Stack gap="xs">
    {rows.map((row, index) => {
      const prefix = guide(row.prefix)
      if ('summary' in row) return <Text key={String(index)} muted size="sm">{prefix + row.summary}</Text>
      const { node } = row
      const live = node.kind === 'task'
      const title = live ? node.shortLabel : node.role === 'helper' ? '助手' : node.label
      const active = live ? node.status === 'active' : node.active
      const status = live && states[node.status]
      const secondary = [status, node.modelLabel, node.effort, live && node.reused && '复用'].filter(Boolean).join(' · ')
      return <Stack key={String(index)} gap="none">
        <Row align="center" gap="xs">
          <Text truncate size="sm" weight="semibold">{prefix + title + '·' + node.agentLabel}</Text>
          <Badge tone={active ? 'success' : 'neutral'}>{node.permissions}</Badge>
          {node.depthLock && <Badge>{node.depthLock}</Badge>}
          {!live && node.delegationTag && <Badge>{node.delegationTag}</Badge>}
          {node.fallbackBadge && <Badge tone="warning">已回退</Badge>}
          {live && !!node.outOfScopeCount && <Badge tone="warning">越界</Badge>}
        </Row>
        <Text truncate muted size="sm">{guide(row.indent) + secondary}</Text>
      </Stack>
    })}
  </Stack>
}
