import {
  atom, read, set, update, plugin, on, type PanelContext,
  Badge, Button, Card, Checkbox, Collapsible, EmptyState, Heading, IconButton, RadioGroup,
  Row, Select, Spinner, Stack, Switch, Tab, Tabs, Text
} from 'orca'
import {
  applyCollaboratorToggle, applyRoleChange, collaborators, eligible, formatStatusBar, names, presetProfile,
  type CollaborationProfile, type DelegationPolicy, type RoleAgent
} from './collaboration'
import type { PanelStateSnapshot, Scope } from './protocol'

type Draft = { base: CollaborationProfile; profile: CollaborationProfile }
const state = atom<PanelStateSnapshot | null>('snapshot', null)
const scope = atom<Scope>('scope', 'workspace')
const drafts = atom<Record<string, Draft>>('drafts', {})
const details = atom<boolean | null>('details', null)
const saving = atom('saving', false)
const error = atom('error', '')
const success = atom('success', '')
const requestId = atom('requestId', 0)

function receive(next: PanelStateSnapshot) {
  update(requestId, n => n + 1)
  if (read(state)?.focusedWorkspace?.key !== next.focusedWorkspace?.key) set(details, null)
  set(state, next)
  set(error, '')
  set(success, '')
}

async function refresh() {
  const id = read(requestId) + 1
  set(requestId, id)
  set(error, '')
  try {
    const next = await plugin.request('triad.state.get')
    if (id === read(requestId)) receive(next)
  } catch (reason) {
    if (id === read(requestId)) set(error, String(reason))
  }
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('triad.state.changed', receive), on('workspace.changed', refresh))
  void refresh()
}

function discard(key: string) {
  update(drafts, current => {
    const next = { ...current }
    delete next[key]
    return next
  })
  set(details, null)
  set(error, '')
  set(success, '')
}

const presetLabels = { team: 'Team', duo: 'Duo', custom: 'Custom' }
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
    if (next.preset !== profile.preset) set(details, null)
    update(drafts, current => ({ ...current, [key]: { base: draft?.base ?? base, profile: next } }))
    set(success, '')
    set(error, '')
  }
  async function save(reset = false) {
    if (read(saving)) return
    set(saving, true)
    set(success, '')
    set(error, '')
    try {
      const next = reset
        ? await plugin.request('triad.workspace.reset', { workspaceKey: workspaceKey! })
        : await plugin.request('triad.config.save', local
            ? { scope: target, workspaceKey: workspaceKey!, profile } : { scope: target, profile })
      receive(next)
      discard(key)
      set(success, reset ? '已恢复继承全局默认' : '已保存并同步状态栏')
    } catch (reason) {
      set(error, String(reason))
    } finally {
      set(saving, false)
    }
  }
  return <Stack gap="md">
    {draft && <Row justify="between" wrap>
      <Text tone="warning">{changed ? '配置已在外部更新，仍显示未保存的草稿。' : '有未保存的更改'}</Text>
      <Button variant="ghost" size="sm" disabled={busy} onPress={() => discard(key)}>放弃草稿</Button>
    </Row>}
    <Card title="有没有协作">
      <Stack gap="xs">
        <Switch label="开启多智能体协作" checked={profile.enabled} disabled={busy}
          onChange={enabled => edit({ ...profile, enabled })} />
        <Text muted size="sm">{profile.enabled ? '开启后按下方协作者与角色分工执行' : '关闭时由当前代理独立完成，不派发协作代理'}</Text>
      </Stack>
    </Card>
    {profile.enabled && <Card title="协作者是谁">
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
        <Collapsible title="角色分工明细" open={read(details) ?? profile.preset === 'custom'}
          onChange={open => set(details, open)}>
          <Stack gap="sm">
            {(['leader', 'dev', 'review', 'research'] as const).map(role =>
              <Select key={role} label={roleLabels[role]} value={profile.roles[role]} disabled={busy}
                options={[...eligible[role].map(value => ({ value, label: labels[value] })), { value: 'none', label: '无' }]}
                onChange={value => edit(applyRoleChange(profile, role, value as RoleAgent))} />)}
            <Select label="调研委派策略 (Delegation)" value={profile.delegation} disabled={busy} options={[
              { value: 'auto', label: '自动 (auto)' }, { value: 'required', label: '必须 (required)' },
              { value: 'forbidden', label: '禁止 (forbidden)' }
            ]} onChange={value => edit({ ...profile, preset: 'custom', delegation: value as DelegationPolicy })} />
          </Stack>
        </Collapsible>
      </Stack>
    </Card>}
    <Row wrap>
      <Button tone="accent" variant="solid" disabled={busy} onPress={() => save()}>
        {local ? '保存当前工作区覆盖' : '保存全局默认'}
      </Button>
      {local && snapshot.effective.hasWorkspaceOverride &&
        <Button variant="outline" disabled={busy} onPress={() => save(true)}>恢复继承全局默认</Button>}
    </Row>
    {read(success) && <Text tone="success">{read(success)}</Text>}
  </Stack>
}

export default function Panel() {
  const snapshot = read(state)
  const target = read(scope)
  const workspace = snapshot?.focusedWorkspace
  const effective = snapshot?.effective
  const status = effective && formatStatusBar(effective)
  const runtime = snapshot?.runtime
  return <Stack gap="md">
    <Row align="center" justify="between" wrap>
      <Heading level={2}>Triad 协作配置</Heading>
      {effective && <Badge tone={status?.tone}>{effective.profile.enabled ? presetLabels[effective.profile.preset] : '无协作'}</Badge>}
      <IconButton label="刷新配置" icon="refresh" disabled={read(saving)} onPress={refresh} />
    </Row>
    {read(error) && <Text tone="danger">{read(error)}</Text>}
    {snapshot && runtime && effective ? <Stack gap="md">
      <Card>
        <Stack gap="sm">
          <Text weight="semibold">{workspace
            ? workspace.displayName + (workspace.branch ? ' · ' + workspace.branch : '')
            : '未聚焦工作区（仅编辑全局默认）'}</Text>
          <Row wrap>
            <Text>{status?.text}</Text>
            <Badge tone={effective.hasWorkspaceOverride ? 'accent' : 'neutral'}>
              {effective.hasWorkspaceOverride ? '当前工作区覆盖' : '继承全局默认'}
            </Badge>
          </Row>
          <Text muted size="sm">{'活跃代理 ' + runtime.activeAgents + ' · 进行中任务 ' + runtime.activeTasks + ' · 待审阅 ' + runtime.pendingReviews}</Text>
        </Stack>
      </Card>
      <Tabs label="配置范围" value={target} onChange={value => {
        set(scope, value as Scope)
        set(details, null)
        set(success, '')
        set(error, '')
      }}>
        <Tab value="workspace" label="当前工作区" disabled={read(saving)}>{target === 'workspace' && form(snapshot, target)}</Tab>
        <Tab value="global" label="全局默认" disabled={read(saving)}>{target === 'global' && form(snapshot, target)}</Tab>
      </Tabs>
      <Card title="Orca 配置同步">
        <Stack gap="xs">
          <Text size="sm">实时同步：保存后，Orca 状态栏、启动与提示词钩子（TRIAD_WF_*）和 orca-wf 命令行角色派发共用 ~/.orca-workflow/runtime-config.json。</Text>
          <Text size="sm">按需同步：终端运行 orca-wf sync-orca 预览，运行 orca-wf sync-orca --apply 可通过官方 orca bot set 将 lead / scholar 对齐各自的领袖角色。切换代理会清除该机器人原有的模型和选项。</Text>
          <Text muted size="sm">平台边界：Orca 全局和新标签默认代理无插件写入接口，请在 Orca 设置中修改。</Text>
        </Stack>
      </Card>
    </Stack> : !read(error) && <Spinner label="正在加载协作配置" />}
  </Stack>
}
