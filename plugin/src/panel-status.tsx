import { Badge, Button, Callout, Card, read, Row, Stack, Text } from 'orca'
import { flashModel } from './models'
import { helperModel, helperSelection, formatStatusBar, names, type Role } from './collaboration'
import { refresh, saving } from './panel-state'
import type { PanelStateSnapshot } from './protocol'

const roles = [
  ['leader', '领袖', '统筹中'], ['dev', '开发', '执行中'],
  ['review', '审阅', '审阅中'], ['research', '调研', '调研中'], ['helper', '轻量执行', '执行中']
] as const

function modelLabel(snapshot: PanelStateSnapshot, role: Role) {
  const { roles, roleModels } = snapshot.effective.profile
  const agent = roles[role]
  const { model, effort } = (role === 'helper' ? helperSelection(snapshot.effective.profile) : roleModels?.[role]) ?? {}
  const catalog = agent === 'none' ? undefined : snapshot.agentModels.agents[agent]
  const label = role === 'helper' && model === helperModel && agent === 'dsh'
    ? flashModel(catalog?.models ?? [])?.label ?? 'DeepSeek-V4.1-Flash'
    : catalog?.models.find(m => m.id === model)?.label || model || '默认'
  return (label.length > 28 ? label.slice(0, 27) + '…' : label) + (effort ? ' · ' + effort : '')
}

export function statusCard(snapshot: PanelStateSnapshot) {
  const { focusedWorkspace, effective, roleActivity, agents, totalAgents, runtime, gates, frozenItems, warnings } = snapshot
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
      <Stack gap="xs">
        {roles.map(([role, title, active]) => {
          const agent = profile.roles[role]
          return <Row key={role} align="center" wrap>
            <Text weight="semibold">{title + ' · ' + (agent === 'none' ? '未分配' : names[agent])}</Text>
            {agent !== 'none' && <Text muted size="sm">{modelLabel(snapshot, role)}</Text>}
            {role === 'helper' && snapshot.helperFallback && <Badge tone="warning">{'已回退 · ' + snapshot.helperFallback}</Badge>}
            {!!roleActivity[role] && <Badge tone="success">{active}</Badge>}
          </Row>
        })}
      </Stack>
      <Stack gap="xs">
        <Text weight="semibold">{'Orca 实时运行代理 · ' + activeAgents +
          (totalAgents !== activeAgents ? ' / 共 ' + totalAgents : '')}</Text>
        {agents.map((row, i) => <Text key={String(i)} size="sm">
          {[row.name || row.id, row.agent, row.status || '状态未知'].filter(Boolean).join(' · ')}
        </Text>)}
        {activeAgents > agents.length && <Text muted size="sm">{'+' + (activeAgents - agents.length)}</Text>}
      </Stack>
      {warnings.map(message => <Callout key={message} tone="warning"><Text>{message}</Text></Callout>)}
      {snapshot.workflowAvailable && <Text muted={!activeTasks}>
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
