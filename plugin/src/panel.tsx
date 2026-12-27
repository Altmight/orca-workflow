import {
  read, set, plugin, on, type PanelContext, Badge, Callout, Heading, IconButton, Row, Spinner, Stack, Tab, Tabs, Text
} from 'orca'
import { formatStatusBar } from './collaboration'
import { receive, refresh, state, tab, saving, error, success } from './panel-state'
import { overview } from './panel-overview'
import { collaboration } from './panel-collaboration'
import { sync } from './panel-sync'
import { diagnostics } from './panel-diagnostics'

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('triad.state.changed', receive), on('workspace.changed', refresh))
  void refresh()
}

export default function Panel() {
  const snapshot = read(state)
  const workspace = snapshot?.focusedWorkspace
  const effective = snapshot?.effective
  const selected = read(tab)
  return <Stack gap="md">
    <Row align="center" justify="between" wrap>
      <Heading level={2}>Triad 工作台</Heading>
      {effective && <Badge tone={formatStatusBar(effective).tone}>
        {effective.mode === 'off' ? 'Solo' : effective.profile.preset.toUpperCase()}
      </Badge>}
      <IconButton label="刷新配置" icon="refresh" disabled={read(saving)} onPress={refresh} />
    </Row>
    {snapshot && <Text muted>{workspace ? workspace.displayName + (workspace.branch ? ' · ' + workspace.branch : '')
      : '未聚焦工作区（仅编辑全局默认）'}</Text>}
    {read(error) && <Callout tone="danger"><Text tone="danger">{read(error)}</Text></Callout>}
    {read(success) && <Callout tone="success"><Text tone="success">{read(success)}</Text></Callout>}
    {snapshot ? <Tabs label="工作台" value={selected} onChange={v => set(tab, v)}>
      <Tab value="overview" label="总览">{selected === 'overview' && overview(snapshot)}</Tab>
      <Tab value="collaboration" label="协作">{selected === 'collaboration' && collaboration(snapshot)}</Tab>
      <Tab value="sync" label="模型与同步">{selected === 'sync' && sync(snapshot)}</Tab>
      <Tab value="diagnostics" label="诊断">{selected === 'diagnostics' && diagnostics(snapshot)}</Tab>
    </Tabs> : !read(error) && <Spinner label="正在加载工作台" />}
  </Stack>
}
