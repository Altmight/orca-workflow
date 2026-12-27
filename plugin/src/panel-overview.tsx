import {
  atom, read, set, update, Badge, Box, Button, Callout, Card, CodeView, Collapsible, EmptyState, Grid,
  Input, KeyValue, Progress, RelativeTime, Row, Stack, Text, Toolbar
} from 'orca'
import { formatStatusBar } from './collaboration'
import { formatRoleChain } from './workbench'
import { runAction, saving, tab } from './panel-state'
import type { PanelStateSnapshot, WorkbenchTask } from './protocol'

const all = atom('allTasks', false)
const stopping = atom('stopping', '')
const reasons = atom<Record<string, string>>('reasons', {})

function alert(taskId: string, workspace: string, detail: string, gateId?: string) {
  const key = JSON.stringify([taskId, gateId])
  const reason = read(reasons)[key] ?? ''
  const busy = read(saving)
  async function confirm() {
    const ok = await runAction(gateId ? { action: 'authorize-rework', taskId, gateId, reason }
      : { action: 'unfreeze', taskId, reason })
    if (ok) update(reasons, values => ({ ...values, [key]: '' }))
  }
  return <Callout key={key} tone={gateId ? 'warning' : 'danger'}
    title={(gateId ? '待批准 · ' : '已冻结 · ') + taskId}>
    <Stack gap="sm">
      <Text size="sm">{workspace}</Text>
      <Text>{detail}</Text>
      <Input label={gateId ? '批准理由' : '解冻理由'} value={reason} disabled={busy}
        placeholder={gateId ? '说明为什么需要新一轮返工' : '说明已核实的恢复条件'}
        onChange={value => update(reasons, values => ({ ...values, [key]: value }))} />
      <Button disabled={busy || !reason.trim()} onPress={confirm}>{gateId ? '批准开启下一轮' : '确认解冻'}</Button>
    </Stack>
  </Callout>
}

function taskCard(t: WorkbenchTask) {
  const deps = t.deps ?? t.orcaDeps
  const active = t.status === 'active'
  const confirming = read(stopping) === t.id
  const verified = t.verifyResult
  const updated = Date.parse(t.updatedAt)
  const progress = t.maxRework ? Math.min(1, t.reworkUsed / t.maxRework) : 0
  const tone = active ? 'accent' : t.status.toLowerCase() === 'frozen' ? 'danger' : 'neutral'
  return <Card key={t.id} title={t.id}>
    <Stack gap="sm">
      <Row wrap>
        <Badge tone={tone}>{t.status}</Badge>
        {t.recipe && <Badge tone="neutral">{t.recipe}</Badge>}
        <Text weight="semibold">{t.role + ' · ' + t.agent}</Text>
        {Number.isFinite(updated) && <RelativeTime at={updated} format="short" />}
      </Row>
      {t.orcaTaskId && <Text size="sm" muted>{'Orca · ' + t.orcaTaskId}</Text>}
      {deps && <Text size="sm" muted>{'依赖 ' + deps.length + ' · ' + deps.slice(0, 3).join('、') + (deps.length > 3 ? '…' : '')}</Text>}
      {t.parent && <Text size="sm" muted>{'父任务 · ' + t.parent}</Text>}
      <Progress label={'第 ' + t.rev + ' 轮 · 返工 ' + t.reworkUsed + ' / ' + t.maxRework} value={progress} />
      <Collapsible title="任务详情">
        <Stack gap="sm">
          {t.orcaDeps && t.deps && <Text size="sm" muted>{'Orca 依赖 · ' + t.orcaDeps.join('、')}</Text>}
          {t.summary && <Text>{t.summary}</Text>}
          <KeyValue items={[
            { label: '工作区', value: t.workspace }, { label: '目录', value: t.cwd },
            { label: '模式', value: t.mode }, { label: '审阅结论', value: t.verdict ?? '—' },
            { label: '返工记录', value: t.reworkHistoryCount }
          ]} />
          {verified && <Badge tone={verified.ok ? 'success' : 'danger'}>
            {(verified.ok ? '验证通过' : '验证失败') + ' · ' + (verified.exitCode ?? '无退出码')}
          </Badge>}
          {verified?.summary && <CodeView code={verified.summary} wrap label="验证摘要" maxHeight="sm" />}
          {active && <Row wrap>
            <Button tone="danger" disabled={read(saving)} onPress={async () => {
              set(stopping, confirming ? '' : t.id)
              if (confirming) await runAction({ action: 'stop', taskId: t.id })
            }}>{confirming ? '确认停止' : '停止任务'}</Button>
            {confirming && <Button onPress={() => set(stopping, '')}>取消</Button>}
          </Row>}
        </Stack>
      </Collapsible>
    </Stack>
  </Card>
}

export function overview(s: PanelStateSnapshot) {
  const r = s.runtime
  const status = formatStatusBar(s.effective)
  const workspace = s.focusedWorkspace?.key
  const local = !!workspace && !read(all)
  const tasks = s.tasks.filter(t => !local || t.isCurrentWorkspace).slice(0, 15)
  return <Stack gap="md">
    {s.gates.map(g => alert(g.taskId, g.workspace,
      (g.orcaGateId ? '本地 ' + g.gateId + ' · Orca ' + g.orcaGateId : g.gateId) + ' · 第 ' + g.rev + ' 轮 · 返工 ' + g.reworkUsed + ' / ' + g.maxRework + ' · ' + g.summary, g.gateId))}
    {s.frozenItems.map(f => alert(f.id, f.workspace, f.reason))}
    <Grid columns={2} gap="sm">
      <Box border padding="sm" radius="md" gap="xs">
        <Text size="sm" muted>当前状态</Text>
        <Text weight="semibold">{status.text}</Text>
        <Badge tone={status.tone}>{s.effective.hasWorkspaceOverride ? '工作区覆盖' : '继承全局'}</Badge>
      </Box>
      <Box border padding="sm" radius="md" gap="xs">
        <Text size="sm" muted>活跃任务 / 代理</Text>
        <Text weight="semibold">{r.activeTasks + ' / ' + r.activeAgents}</Text>
      </Box>
      <Box border padding="sm" radius="md" gap="xs">
        <Text size="sm" muted>待独立审阅</Text>
        <Text weight="semibold">{String(r.pendingReviews)}</Text>
      </Box>
      <Box border padding="sm" radius="md" gap="xs">
        <Text size="sm" muted>门禁 / 冻结</Text>
        <Text weight="semibold" tone={r.frozenLocks ? 'danger' : r.pendingGates ? 'warning' : 'neutral'}>
          {r.pendingGates + ' / ' + r.frozenLocks}
        </Text>
      </Box>
    </Grid>
    <Box background="muted" padding="sm" radius="md">
      <Text>{formatRoleChain(s.effective.profile)}</Text>
      <Button size="sm" variant="ghost" onPress={() => set(tab, 'collaboration')}>编辑角色分工</Button>
    </Box>
    <Toolbar label="任务操作">
      <Button disabled={read(saving)} onPress={() => runAction(local ? { action: 'sync', workspace } : { action: 'sync' })}>
        同步任务状态
      </Button>
      <Button disabled={!workspace} onPress={() => set(all, local)}>{local ? '查看全部任务' : '仅当前工作区'}</Button>
    </Toolbar>
    <Text muted size="sm">{(local ? '当前工作区' : '全部工作区') + ' · 活跃优先，最多显示 15 项'}</Text>
    {tasks.length ? <Box scroll="y" maxHeight={540} gap="sm">{tasks.map(taskCard)}</Box>
      : <EmptyState title="暂无任务" description="任务启动后将在这里显示进度。" />}
  </Stack>
}
