import { Badge, Row, Stack, Text } from 'orca'
import { runningLabel, treeRows, type CollaborationHierarchy } from './hierarchy'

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
      // Orca's success badge supplies the indicator dot.
      const running = runningLabel(node)
      const status = live && states[node.status]
      const secondary = [status, node.modelLabel, node.effort, live && node.reused && '复用'].filter(Boolean).join(' · ')
      const details = <Text truncate muted size="sm">{guide(row.indent) + secondary}</Text>
      const tags = [
        node.depthLock && <Badge key="depth">{node.depthLock}</Badge>,
        !live && node.delegationTag && <Badge key="delegation">{node.delegationTag}</Badge>,
        node.fallbackBadge && <Badge key="fallback" tone="warning">已回退</Badge>,
        live && !!node.outOfScopeCount && <Badge key="scope" tone="warning">越界</Badge>
      ]
      return <Stack key={String(index)} gap="none">
        <Row align="center" gap="xs">
          <Text truncate size="sm" weight="semibold">{prefix + title + '·' + node.agentLabel}</Text>
          <Badge tone="neutral">{node.permissions}</Badge>
          {running ? <Badge tone="success">{running}</Badge> : tags}
        </Row>
        {running && tags.some(Boolean) ? <Row align="center" gap="xs">{details}{tags}</Row> : details}
      </Stack>
    })}
  </Stack>
}
