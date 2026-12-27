import {
  read, plugin, on, type PanelContext, Callout, Spinner, Stack, Text
} from 'orca'
import { receive, refresh, refreshStatus, state, error, success } from './panel-state'
import { statusCard } from './panel-status'
import { collaboration } from './panel-collaboration'

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('triad.state.changed', receive), on('workspace.changed', refresh),
    on('agent.status.changed', refreshStatus))
  void refresh()
}

export default function Panel() {
  const snapshot = read(state)
  return <Stack gap="md">
    {snapshot && statusCard(snapshot)}
    {read(error) && <Callout tone="danger"><Text tone="danger">{read(error)}</Text></Callout>}
    {read(success) && <Callout tone="success"><Text tone="success">{read(success)}</Text></Callout>}
    {snapshot ? collaboration(snapshot) : !read(error) && <Spinner label="正在加载工作台" />}
  </Stack>
}
