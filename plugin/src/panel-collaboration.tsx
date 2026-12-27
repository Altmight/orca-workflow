import {
  atom, read, set, update, plugin, Box, Button, Card, Checkbox, Collapsible, EmptyState, Grid,
  RadioGroup, Row, Select, Stack, Switch, Tab, Table, Tabs, Text
} from 'orca'
import {
  applyCollaboratorToggle, applyRoleChange, collaborators, eligible, names, presetProfile,
  type CollaborationProfile, type DelegationPolicy, type RoleAgent
} from './collaboration'
import type { PanelStateSnapshot, Scope } from './protocol'
import { clearNotice, saving, submit } from './panel-state'

type Draft = { base: CollaborationProfile; profile: CollaborationProfile }
const scope = atom<Scope>('scope', 'workspace')
const drafts = atom<Record<string, Draft>>('drafts', {})

function discard(key: string) {
  update(drafts, current => {
    const next = { ...current }
    delete next[key]
    return next
  })
  clearNotice()
}

const labels = { ...names, antigravity: 'AGY (Antigravity)' }
const descriptions = {
  antigravity: '领袖 / 计划者，统筹决策与验收（亦可参与开发或调研）',
  codex: '代码实现、独立审阅或规划协作',
  dsh: '只读源码调研 / 轻量开发（亦可担任领袖或独立审阅）'
}
const roleLabels = { leader: '领袖 / 计划者 (Leader / Planner)', dev: '开发协作者 (Dev)', review: '独立审阅协作者 (Review)', research: '只读调研协作者 (Research)' }

function form(snapshot: PanelStateSnapshot, target: Scope) {
  const local = target === 'workspace'
  const workspaceKey = snapshot.focusedWorkspace?.key
  if (local && !workspaceKey) {
    return <EmptyState icon="folder" title="未聚焦工作区" description="请先聚焦工作区，或切换到「全局默认」编辑配置。" />
  }
  const key = local ? 'workspace:' + workspaceKey : 'global'
  const base = local ? snapshot.effective.profile : snapshot.global
  const draft = read(drafts)[key]
  const profile = draft?.profile ?? base
  const changed = draft && JSON.stringify(draft.base) !== JSON.stringify(base)
  const busy = read(saving)
  function edit(next: CollaborationProfile) {
    update(drafts, current => ({ ...current, [key]: { base: draft?.base ?? base, profile: next } }))
    clearNotice()
  }
  async function save(reset = false) {
    await submit(async () => {
      const snapshot = reset
        ? await plugin.request('triad.workspace.reset', { workspaceKey: workspaceKey! })
        : await plugin.request('triad.config.save', local
            ? { scope: target, workspaceKey: workspaceKey!, profile } : { scope: target, profile })
      discard(key)
      return { snapshot, message: reset ? '已恢复继承全局默认' : '已保存并同步状态栏' }
    })
  }
  return <Stack gap="md">
    {draft && <Row justify="between" wrap>
      <Text tone="warning">{changed ? '配置已在外部更新，仍显示未保存的草稿。' : '有未保存的更改'}</Text>
      <Button variant="ghost" size="sm" disabled={busy} onPress={() => discard(key)}>放弃草稿</Button>
    </Row>}
    <Card title="协作模式">
      <Stack gap="xs">
        <Switch label="开启多智能体协作" checked={profile.enabled} disabled={busy}
          onChange={enabled => edit({ ...profile, enabled })} />
        <Text muted size="sm">{profile.enabled ? '开启后按下方协作者与角色分工执行' : '关闭时由当前代理独立完成，不派发协作代理'}</Text>
      </Stack>
    </Card>
    {profile.enabled && <Card title="预设与分工">
      <Stack gap="md">
        <RadioGroup label="协作预设" value={profile.preset} disabled={busy} options={[
          { value: 'team', label: '三代理全协作 (AGY + Codex + DSH)' },
          { value: 'duo', label: '双代理轻协作 (AGY + DSH)' },
          { value: 'custom', label: '自定义协作者分工' }
        ]} onChange={value => edit(value === 'team' || value === 'duo'
          ? presetProfile(value) : { ...profile, preset: 'custom' })} />
        <Stack gap="sm">
          <Text weight="semibold">选择参与协作者</Text>
          {collaborators.map(id => <Checkbox key={id} label={id === 'dsh' ? 'DSH (DeepSeek Harness)' : labels[id]}
            description={descriptions[id]} checked={profile.collaborators.includes(id)} disabled={busy}
            onChange={checked => edit(applyCollaboratorToggle(profile, id, checked))} />)}
        </Stack>
        <Grid columns={2} gap="sm">
          {(['leader', 'dev', 'review', 'research'] as const).map(role =>
            <Box key={role} border padding="sm" radius="md"><Select label={roleLabels[role]} value={profile.roles[role]} disabled={busy}
              options={[...eligible[role].map(value => ({ value, label: labels[value] })), { value: 'none', label: '无' }]}
              onChange={value => edit(applyRoleChange(profile, role, value as RoleAgent))} /></Box>)}
        </Grid>
        <Select label="调研委派策略 (Delegation)" value={profile.delegation} disabled={busy} options={[
          { value: 'auto', label: '自动 (auto)' }, { value: 'required', label: '必须 (required)' },
          { value: 'forbidden', label: '禁止 (forbidden)' }
        ]} onChange={value => edit({ ...profile, preset: 'custom', delegation: value as DelegationPolicy })} />
        <Text muted size="sm">auto 按需委派，required 必须委派，forbidden 禁止委派。</Text>
      </Stack>
    </Card>}
    <Row wrap>
      <Button tone="accent" variant="solid" disabled={busy} onPress={() => save()}>
        {local ? '保存当前工作区覆盖' : '保存全局默认'}
      </Button>
      {local && snapshot.effective.hasWorkspaceOverride &&
        <Button variant="outline" disabled={busy} onPress={() => save(true)}>恢复继承全局默认</Button>}
    </Row>
  </Stack>
}

export function collaboration(snapshot: PanelStateSnapshot) {
  const target = read(scope)
  return <Stack gap="md">
    <Tabs label="配置范围" value={target} onChange={value => {
      set(scope, value as Scope)
      clearNotice()
    }}>
      <Tab value="workspace" label="当前工作区" disabled={read(saving)}>{target === 'workspace' && form(snapshot, target)}</Tab>
      <Tab value="global" label="全局默认" disabled={read(saving)}>{target === 'global' && form(snapshot, target)}</Tab>
    </Tabs>
    <Text muted size="sm">保存后，状态栏、TRIAD_WF_* 钩子与 CLI 共用 runtime-config.json。</Text>
    <Collapsible title="工作区与 Bot 覆盖" defaultOpen>
      <Table label="工作区与 Bot 覆盖" columns={[
        { key: 'name', label: '目标' }, { key: 'mode', label: '模式 / 预设' }, { key: 'roles', label: '分工', minWidth: 'md' }
      ]} rows={snapshot.workspaceMatrix.map(r => ({ key: r.key, cells: {
        name: (r.isFocused ? '● ' : '') + r.label + (r.source === 'workspace' ? ' · 覆盖' : ' · 默认'),
        mode: r.mode.toUpperCase() + ' / ' + r.preset, roles: r.rolesSummary
      } }))} />
    </Collapsible>
  </Stack>
}
