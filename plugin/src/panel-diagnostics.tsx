import { atom, read, set, Button, Card, CodeView, KeyValue, Row, Stack, Table, Text } from 'orca'
import { runAction, saving } from './panel-state'
import type { PanelStateSnapshot } from './protocol'

const confirming = atom('confirmArchive', '')

export function diagnostics({ doctor, audit, prunePreview: preview }: PanelStateSnapshot) {
  const busy = read(saving)
  const signature = JSON.stringify(preview)
  const confirm = read(confirming) === signature
  return <Stack gap="md">
    <Card title="环境体检">
      <Stack gap="sm">
        <Button disabled={busy} onPress={() => runAction({ action: 'doctor' })}>运行环境体检</Button>
        {doctor && <Stack gap="sm">
          <Text tone={doctor.healthy ? 'success' : 'warning'}>
            {'通过 ' + doctor.checks.filter(c => c.ok).length + ' / ' + doctor.checks.length + ' 项'}
          </Text>
          <Table label="体检结果" columns={[
            { key: 'name', label: '检查项' }, { key: 'status', label: '状态', width: 'xs' }, { key: 'detail', label: '详情' }
          ]} rows={doctor.checks.map((c, i) => ({ key: String(i), cells: {
            name: c.name, status: c.ok ? '通过' : '告警', detail: c.error || c.detail || c.version || '—'
          } }))} />
          {doctor.checks.filter(c => !c.ok).map((c, i) =>
            <Text key={i} tone="warning">{c.name + ' · ' + (c.error || c.detail || '请检查安装状态')}</Text>)}
        </Stack>}
      </Stack>
    </Card>
    <Card title="审计日志">
      <Table label="近期审计" emptyText="暂无审计记录" columns={[
        { key: 'at', label: '时间' }, { key: 'task', label: '任务' },
        { key: 'action', label: '动作' }, { key: 'reason', label: '摘要', minWidth: 'sm' }
      ]} rows={audit.map((entry, i) => ({
        key: String(i), cells: { ...entry, at: Number.isFinite(Date.parse(entry.at))
          ? { type: 'relative', at: Date.parse(entry.at), format: 'short' } : '—' }
      }))} />
    </Card>
    <Card title="历史任务归档清理" description="归档已结束超过 7 天的任务组，保留最近 100 条审计记录。">
      <Stack gap="sm">
        <Button disabled={busy} onPress={() => {
          set(confirming, '')
          return runAction({ action: 'prune', dryRun: true })
        }}>预览可清理项</Button>
        {preview && <Stack gap="sm">
          <KeyValue items={[
            { label: '任务组', value: preview.archivedGroups ?? '—' },
            { label: '任务', value: preview.archivedTasks }, { label: '审计', value: preview.archivedAudit },
            { label: '无时间戳，已跳过', value: preview.skippedNoTimestamp }, { label: '归档文件', value: preview.archivePath }
          ]} />
          {preview.prunedTaskIds.length > 0 && <CodeView label="任务编号" code={preview.prunedTaskIds.join('\n')} maxHeight="sm" />}
          {(preview.archivedTasks > 0 || preview.archivedAudit > 0) && <Row wrap>
            <Button tone="danger" disabled={busy} onPress={() => {
              set(confirming, confirm ? '' : signature)
              if (confirm) return runAction({ action: 'prune', dryRun: false })
            }}>{confirm ? '确认归档清理' : '执行归档清理'}</Button>
            {confirm && <Button onPress={() => set(confirming, '')}>取消</Button>}
          </Row>}
        </Stack>}
      </Stack>
    </Card>
  </Stack>
}
