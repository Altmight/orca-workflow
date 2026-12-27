import {
  atom, read, set, plugin, Badge, Box, Button, Callout, Card, Input, KeyValue, Row, Select, Stack, Text
} from 'orca'
import type { PanelStateSnapshot, Profiles, SyncOrcaPreview } from './protocol'
import { driftChanges, normalizeProfiles, profileKeys, profileNames } from './workbench'
import { clearNotice, confirmingSync, runAction, saving, submit } from './panel-state'

// Orca rejects empty option IDs. Translate the default to an omitted effort on save.
const inherit = '__inherit__'
const draft = atom<Profiles | null>('modelDraft', null)

function models(snapshot: PanelStateSnapshot) {
  const profiles = read(draft) ?? snapshot.profiles
  const busy = read(saving)
  function edit(key: keyof Profiles, field: 'model' | 'effort', value: string) {
    set(draft, { ...profiles, [key]: { ...profiles[key], [field]: value } })
    clearNotice()
  }
  async function save(reset = false) {
    await submit(async () => {
      const snapshot = await plugin.request('triad.profiles.save', { profiles: normalizeProfiles(reset ? {} : profiles) })
      set(draft, null)
      return { snapshot, message: reset ? '已恢复代理默认值' : '已保存模型配置' }
    })
  }
  return <Card title="角色模型与推理强度" description="留空沿用代理默认值。保存时同步 Orca 设置与 runtime-config.json。">
    <Stack gap="sm">
      {profileKeys.map(key => {
        const title = profileNames[key]
        const effort = profiles[key].effort || inherit
        const options = [inherit, 'low', 'medium', 'high']
        if (!options.includes(effort)) options.push(effort)
        return <Box key={key} columns={2} gap="sm">
          <Input label={title + ' 模型'} placeholder="代理默认" value={profiles[key].model ?? ''} disabled={busy}
            onChange={value => edit(key, 'model', value)} />
          <Select label={title + ' 强度'} value={effort} disabled={busy}
            options={options.map(value => ({ value, label: value === inherit ? '代理默认' : value }))}
            onChange={value => edit(key, 'effort', value === inherit ? '' : value)} />
        </Box>
      })}
      <Row wrap>
        <Button tone="accent" variant="solid" disabled={busy} onPress={() => save()}>保存模型配置</Button>
        <Button disabled={busy} onPress={() => save(true)}>恢复默认</Button>
      </Row>
    </Stack>
  </Card>
}

function comparison(label: string, row: SyncOrcaPreview['globalDefaultAgent'] | SyncOrcaPreview['bots'][number]) {
  const ok = row.status === 'in_sync' || row.status === 'synced'
  return <Box key={label} border radius="md" padding="sm" gap="xs">
    <Row justify="between" wrap>
      <Text weight="semibold">{label}</Text>
      <Badge tone={ok ? 'success' : row.status === 'skipped' ? 'neutral' : 'warning'}>{row.status}</Badge>
    </Row>
    <KeyValue items={[
      { label: row.status === 'synced' ? '切换前' : '当前', value: row.current ?? '—' },
      { label: '目标', value: row.desired ?? '—' }
    ]} />
  </Box>
}

export function sync(s: PanelStateSnapshot) {
  const report = s.syncOrca
  const expectedChanges = report && driftChanges(report)
  const confirm = read(confirmingSync)
  const busy = read(saving)
  return <Stack gap="md">
    {models(s)}
    <Card title="Orca 配置同步">
      <Stack gap="sm">
        <Text size="sm" muted>检查 lead 与 scholar 是否使用各自的领袖代理。全局及新标签默认代理只读，请在 Orca 设置中修改。</Text>
        <Button disabled={busy} onPress={() => {
          set(confirmingSync, false)
          return runAction({ action: 'sync-orca' })
        }}>检查同步状态</Button>
        {report?.bots.map(row => comparison(row.bot, row))}
        {report && comparison('全局默认代理 · 只读', report.globalDefaultAgent)}
        {expectedChanges && <Callout tone="warning">
          <Stack gap="sm">
            <Text>切换代理会清除该机器人原有模型与选项。</Text>
            {expectedChanges.map(({ bot, current, desired }) =>
              <Text key={bot}>{bot + ': ' + current + ' -> ' + desired}</Text>)}
            <Row wrap>
              <Button disabled={busy} tone="warning" onPress={() => {
                set(confirmingSync, !confirm)
                if (confirm) return runAction({ action: 'sync-orca', apply: true, expectedChanges })
              }}>{confirm ? '确认应用同步' : '应用同步到 Orca Bot'}</Button>
              {confirm && <Button onPress={() => set(confirmingSync, false)}>取消</Button>}
            </Row>
          </Stack>
        </Callout>}
      </Stack>
    </Card>
  </Stack>
}
