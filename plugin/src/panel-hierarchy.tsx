import { Badge, Collapsible, Row, Stack, Text } from 'orca'
import { runningLabel, type RoleNode } from './hierarchy'
import { branchKey, type SidebarHierarchy } from './activity'

// Keep all labels readable at sidebar widths. Long opaque model IDs can break
// between chunks without changing the stored option or its selection value.
const wrap = (text: string) => text.replace(/[^\s\u200b]{10}(?=\S)/gu, '$&\u200b')
const count = (text: string, n: number) => text + (n > 1 ? '×' + n : '')

export function HierarchyTreeView({hierarchy}: {hierarchy: SidebarHierarchy}) {
  const rows: {node: RoleNode; key: string; prefix: string; title: string; path: string}[] = []
  function visit(node: RoleNode, prefix = '', indent = '', parent?: RoleNode) {
    const title = node.role === 'helper' ? '助手' : node.label
    const path = parent && node.depth === 2 ? parent.label + ' › ' + title : title
    rows.push({node, key:branchKey(node,parent), prefix, title, path})
    node.children.forEach((child,i) => {
      const last = i === node.children.length - 1
      visit(child,indent + (last ? '└ ' : '├ '),indent + (last ? '\u2009\u2009' : '│\u2009'),node)
    })
  }
  visit(hierarchy.blueprint)
  return <Stack gap="xs">
    {rows.map(({node,key,title,prefix}) => {
      const indicator = hierarchy.indicators?.[key]
      const running = runningLabel(node)
      return <Row key={key} align="center" gap="xs" wrap>
        <Text size="sm" weight="semibold">{prefix + title + '·' + node.agentLabel}</Text>
        <Badge tone="neutral">{node.permissions}</Badge>
        {running && <Badge tone="success">{running}</Badge>}
        {!!indicator?.pending && <Badge tone="warning">{count('待处理',indicator.pending)}</Badge>}
        {!!indicator?.unknown && <Badge>{count('待核实',indicator.unknown)}</Badge>}
        {node.fallbackBadge && <Badge tone="warning">已回退</Badge>}
        {indicator?.violation && <Badge tone="warning">越界</Badge>}
      </Row>
    })}
    <Collapsible title="模型与分工详情" defaultOpen={false}>
      <Stack gap="sm">
        {rows.map(({node,key,path}) => <Stack key={key} gap="none">
          <Text size="sm" weight="semibold">{[path,node.depthLock,node.delegationTag].filter(Boolean).join(' · ')}</Text>
          <Text size="sm" muted>{wrap(['分配',node.agentLabel,node.modelLabel,node.effort].filter(Boolean).join(' · '))}</Text>
          {node.fallbackBadge && <Text size="sm" tone="warning">{wrap('回退 · ' + node.fallbackBadge)}</Text>}
          {hierarchy.indicators?.[key]?.details.map(detail => <Text key={detail} size="sm">{wrap(detail)}</Text>)}
        </Stack>)}
      </Stack>
    </Collapsible>
  </Stack>
}
