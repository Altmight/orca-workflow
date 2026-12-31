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
        <Badge>{focusedWorkspace?.scopeConflict ? '仅显示全局默认' : focusedWorkspace?.displayName || '全局默认'}</Badge>
        <Badge tone={formatStatusBar(effective).tone}>
          {effective.mode === 'off' ? 'OFF' : profile.preset.toUpperCase()}
        </Badge>
        <Button size="sm" variant="ghost" disabled={read(saving)} onPress={refresh}>刷新</Button>
      </Row>
      <Text weight="semibold">协作层级蓝图</Text>
      {snapshot.workflowAvailable && <Text size="sm" muted={!activeTasks}>
        {!focusedWorkspace ? '未聚焦工作区' : activeTasks || pendingReviews ?
          '未结任务 ' + activeTasks + ' · 待审 ' + pendingReviews : '当前无未结任务'}
      </Text>}
      <HierarchyTreeView hierarchy={hierarchy} />
      {!!hierarchy.settledCount && <Text size="sm" tone="warning">{hierarchy.settledCount + ' 项派发已结束，任务记录待核对'}</Text>}
      {!!hierarchy.supersededCount && <Text size="sm" tone="warning">{hierarchy.supersededCount + ' 项旧派发已被替代，请核对后续派发'}</Text>}
      {!!hierarchy.unassignedCount && <Text size="sm" muted>{hierarchy.unassignedCount + ' 项未匹配当前分工'}</Text>}
      {!!hierarchy.unlinkedCount && <Text size="sm" muted>{hierarchy.unlinkedCount + ' 个工作进程未关联角色'}</Text>}
      {snapshot.agentsAvailable !== false && focusedWorkspace &&
      <Collapsible title={'代理进程 · 工作中 ' + activeAgents + ' / ' + totalAgents} defaultOpen={false}>
        {agents.map((row, i) => <Text key={String(i)} size="sm">
          {[row.name || row.id, row.agent, row.status || '状态未知'].filter(Boolean).join(' · ')}
        </Text>)}
        {totalAgents > agents.length && <Text muted size="sm">{'+' + (totalAgents - agents.length)}</Text>}
      </Collapsible>}
      {warnings.map(message => <Callout key={message} tone="warning"><Text>{message}</Text></Callout>)}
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
