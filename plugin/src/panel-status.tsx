import { Badge, Button, Callout, Card, Collapsible, read, Row, Stack, Text } from 'orca'
import { formatStatusBar } from './collaboration'
import { HierarchyTreeView } from './panel-hierarchy'
import { refresh, saving } from './panel-state'
import type { PanelStateSnapshot } from './protocol'

export function statusCard(snapshot: PanelStateSnapshot) {
  const { focusedWorkspace, effective, hierarchy, agents, totalAgents, runtime, gates, frozenItems, warnings } = snapshot
  const { activeAgents, activeTasks, pendingReviews, pendingGates, frozenLocks } = runtime
  const { profile } = effective
  const overflow = pendingGates + frozenLocks - gates.length - frozenItems.length
  return <Card title="分工与状态">
    <Stack gap="sm">
      <Row align="center" justify="between" wrap>
        <Badge>{focusedWorkspace?.displayName || '全局默认'}</Badge>
        <Badge tone={formatStatusBar(effective).tone}>
          {effective.mode === 'off' ? 'OFF' : profile.preset.toUpperCase()}
        </Badge>
        <Button size="sm" variant="ghost" disabled={read(saving)} onPress={refresh}>刷新</Button>
      </Row>
      {hierarchy.view === 'live' ? <Stack gap="xs">
        <Text weight="semibold">实时执行树</Text>
        <Text muted size="sm">{'进行中 ' + hierarchy.activeTaskCount + ' · 待审 ' + hierarchy.pendingReviewCount}</Text>
        <HierarchyTreeView hierarchy={hierarchy} />
        <Collapsible title="协作层级蓝图" defaultOpen={false}>
          <HierarchyTreeView hierarchy={hierarchy} view="blueprint" />
        </Collapsible>
      </Stack> : <Stack gap="xs">
        <Text weight="semibold">协作层级蓝图</Text>
        <HierarchyTreeView hierarchy={hierarchy} />
      </Stack>}
      <Collapsible title={'底层代理进程 · 运行中 ' + activeAgents +
        (totalAgents !== activeAgents ? ' / 共 ' + totalAgents : '')} defaultOpen={false}>
        {agents.map((row, i) => <Text key={String(i)} size="sm">
          {[row.name || row.id, row.agent, row.status || '状态未知'].filter(Boolean).join(' · ')}
        </Text>)}
        {activeAgents > agents.length && <Text muted size="sm">{'+' + (activeAgents - agents.length)}</Text>}
      </Collapsible>
      {warnings.map(message => <Callout key={message} tone="warning"><Text>{message}</Text></Callout>)}
      {snapshot.workflowAvailable && hierarchy.view === 'blueprint' && <Text muted={!activeTasks}>
        {!focusedWorkspace ? '未聚焦工作区' : activeTasks ? '进行中 ' + activeTasks + ' · 待审 ' + pendingReviews : '当前无进行中任务'}
      </Text>}
      {!!(pendingGates || frozenLocks) && <Callout tone="warning">
        <Stack gap="xs">
          {gates.map(({ id, reason }, i) => <Text key={'gate' + i}>{'待授权 · ' + id + ' · ' + reason}</Text>)}
          {frozenItems.map(({ id, reason }, i) => <Text key={'lock' + i}>{'已冻结 · ' + id + ' · ' + reason}</Text>)}
          {overflow > 0 && <Text>{'另有 ' + overflow + ' 项待处理'}</Text>}
          <Text weight="semibold">由 Leader 在主聊天/CLI 处理</Text>
        </Stack>
      </Callout>}
    </Stack>
  </Card>
}
