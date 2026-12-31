import {
  atom, read, set, update, plugin, Badge, Box, Button, Callout, Card, Checkbox, Collapsible, EmptyState, KeyValue,
  RadioGroup, Row, Select, Stack, Table, Text
} from 'orca'
import {
  helperModel, missingTeamReviewer, applyCollaboratorToggle, applyRoleChange, applyRoleModelChange, retainAssignedModels, collaborators, eligible, names, presetProfile,
  type CollaborationProfile, type DelegationPolicy, type InternalSubagentPolicy, type Role, type RoleAgent
} from './collaboration'
import type { PanelStateSnapshot, Scope, SyncOrcaPreview, AgentModelsState } from './protocol'
import { flashModel } from './models'
import { driftChanges } from './sync-preview'
import { clearNotice, confirmingSync, runAction, saving, submit, receive, error } from './panel-state'

type Draft = { base: CollaborationProfile; profile: CollaborationProfile; leaderScope?: string; workspaceBinding?: string }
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
const roleLabels = { leader: '领袖 / 计划者', dev: '开发协作者', review: '独立审阅协作者', research: '只读调研协作者', helper: '轻量执行协作者' }

async function reprobe() {
  try {
    receive(await plugin.request('triad.models.probe', { force: true }, { timeoutMs: 65000 }))
  } catch (reason) { set(error, String(reason)) }
}

function probeHeader({ status, agents, error }: AgentModelsState) {
  const catalogs = Object.values(agents)
  const count = catalogs.reduce((n, row) => n + row.models.length, 0)
  return <Stack gap="xs">
    <Row justify="between" align="center" wrap>
      <Text weight="semibold">可用模型</Text>
      <Button size="sm" variant="ghost" disabled={status === 'loading'} onPress={reprobe}>刷新模型</Button>
    </Row>
    <Text muted size="sm">{status === 'loading' ? '正在探测可用模型...' :
      error ? '探测失败 · ' + error : '已探测 ' + count + ' 个模型'}</Text>
    {catalogs.map(row => row.error && <Text key={row.agent} muted size="sm">{names[row.agent] + ' · ' + row.error}</Text>)}
  </Stack>
}

function roleCard(role: Role, profile: CollaborationProfile, catalog: AgentModelsState,
  edit: (next: CollaborationProfile) => void) {
  const title = roleLabels[role]
  const agent = profile.roles[role]
  const models = agent === 'none' ? [] : catalog.agents[agent]?.models ?? []
  const selection = profile.roleModels?.[role]
  const flash = role === 'helper' && agent === 'dsh' ? flashModel(models) : undefined
  const saved = flash && selection?.model === helperModel ? { ...selection, model: flash.id } : selection
  const defaultModel = role === 'helper' && agent === 'dsh' ? flash : models.find(m => m.isDefault) ?? models[0]
  const selected = (value?: string) => value ? models.find(m => m.id === value) : defaultModel
  const efforts = selected(saved?.model)?.efforts ?? []
  // Orca rejects empty Select IDs. Keep the UI-only ID distinct from opaque saved values.
  let inherit = '__inherit__'
  while (models.some(m => m.id === inherit) || efforts.some(e => e.value === inherit) ||
      saved?.model === inherit || saved?.effort === inherit) inherit += '_'
  const options = [
    { value: inherit, label: defaultModel ? '跟随默认 (' + defaultModel.label + ')' : '跟随默认' },
    ...models.map(m => ({ value: m.id, label: m.label + (m.isDefault ? ' · 默认' : '') }))
  ]
  if (saved?.model && !selected(saved.model)) options.push({ value: saved.model, label: saved.model + ' (已保存)' })
  const effortOptions = [{ value: inherit, label: '跟随默认' }, ...efforts]
  if (saved?.effort && !efforts.some(e => e.value === saved.effort)) {
    effortOptions.push({ value: saved.effort, label: saved.effort + ' (已保存)' })
  }
  const busy = read(saving)
  return <Box key={role} border padding="sm" radius="md" gap="xs">
    <Select label={title} value={agent} disabled={busy}
      options={[...eligible[role].map(value => ({ value, label: labels[value] })), { value: 'none', label: '无' }]}
      onChange={value => edit(applyRoleChange(profile, role, value as RoleAgent))} />
    {agent !== 'none' && <Select label={title + ' · 模型'} value={saved?.model ?? inherit} options={options}
      disabled={busy} onChange={value => {
        const model = value === inherit ? undefined : value
        const effort = selected(model)?.efforts.find(e => e.value === saved?.effort)?.value
        edit(applyRoleModelChange(profile, role, { model, effort }))
      }} />}
    {(efforts.length > 0 || !!saved?.effort) && <Select label={title + ' · 思考深度'} value={saved?.effort ?? inherit}
      options={effortOptions} disabled={busy}
      onChange={value => edit(applyRoleModelChange(profile, role, {
        model: saved?.model, effort: value === inherit ? undefined : value
      }))} />}
    {agent !== 'none' && !saved?.model && saved?.effort && <Text size="sm" muted>
      {role === 'leader' ? '同步 Bot 时会指定当前默认模型，以应用此思考深度。' : '派发时会自动填入该代理的默认模型，使所选思考深度生效。'}
    </Text>}
  </Box>
}

function form(snapshot: PanelStateSnapshot, target: Scope) {
  const local = target === 'workspace'
  const workspaceKey = snapshot.focusedWorkspace?.key
  if (local && snapshot.focusedWorkspace?.scopeConflict) {
    return <EmptyState icon="folder" title="工作区身份冲突" description="核对工作区后刷新，或切换到「全局默认」编辑配置。" />
  }
  if (local && !workspaceKey) {
    return <EmptyState icon="folder" title="未聚焦工作区" description="请先聚焦工作区，或切换到「全局默认」编辑配置。" />
  }
  const key = local ? 'workspace:' + workspaceKey : 'global'
  const base = local ? snapshot.effective.profile : snapshot.global
  const draft = read(drafts)[key]
  const profile = draft?.profile ?? base
  const changed = draft && JSON.stringify(draft.base) !== JSON.stringify(base)
  const leaderScope = local ? snapshot.focusedWorkspace?.leaderScope : undefined
  const workspaceBinding = local ? snapshot.focusedWorkspace?.workspaceBinding : undefined
  const bot = leaderScope && snapshot.focusedWorkspace?.leaderBot
  const staleScope = !!draft && (draft.leaderScope !== leaderScope || draft.workspaceBinding !== workspaceBinding)
  const receipt = bot && snapshot.leaderSync?.bot === bot ? snapshot.leaderSync : undefined
  const busy = read(saving)
  function edit(next: CollaborationProfile) {
    update(drafts, current => ({ ...current, [key]: {
      base: draft?.base ?? base, profile: next, leaderScope: draft ? draft.leaderScope : leaderScope,
      workspaceBinding: draft ? draft.workspaceBinding : workspaceBinding
    } }))
    clearNotice()
  }
  async function save(reset = false) {
    if (staleScope) return
    await submit(async () => {
      const guard = {
        ...(workspaceBinding && {workspaceBinding}),
        ...(bot && leaderScope && { leaderGuard: { bot, leaderScope, base: reset ? base : draft?.base ?? base,
          ...(reset && {inherited:snapshot.global}) } })
      }
      const next = reset
        ? await plugin.request('triad.workspace.reset', { workspaceKey: workspaceKey!, ...guard }, {timeoutMs:100000})
        : await plugin.request('triad.config.save', local
            ? { scope: target, workspaceKey: workspaceKey!, profile, ...guard } : { scope: target, profile }, {timeoutMs:100000})
      const focus = next.focusedWorkspace
      if (local && (focus?.scopeConflict || focus?.key !== workspaceKey ||
          (workspaceBinding && focus?.workspaceBinding !== workspaceBinding) ||
          (reset && (next.workspaceOverride || next.effective.hasWorkspaceOverride || next.effective.source !== 'global')))) {
        const warning = reset ? '未确认恢复继承，请刷新后核对当前工作区。' : '未确认工作区保存结果，请刷新后核对。'
        return {snapshot:{...next,warnings:[...next.warnings,warning]},message:''}
      }
      discard(key)
      return { snapshot:next, message: next.leaderSync?.retry || next.warnings.some(w => /保存失败|不会保存|默认值未确认/.test(w))
        ? '' : reset ? '已恢复继承全局默认' : '已保存并同步状态栏' }
    })
  }
  return <Stack gap="md">
    <Text size="sm" muted>{bot
      ? '更改领袖或恢复继承时，仅同步 ' + bot + ' 的默认代理、模型和深度。新聊天和自动化使用新默认值。支持同步的已有聊天下轮生效，手动选择保留。'
      : (local ? '仅保存当前工作区配置。未唯一识别本机 Bot，不会同步。' : '仅保存 Triad 全局配置，不更改 Bot 或 Orca 默认代理。')}</Text>
    {receipt && <Callout tone={receipt.retry ? 'warning' : 'success'}><Text>{receipt.message}</Text></Callout>}
    {bot && leaderScope && !draft && base.enabled && base.roles.leader !== 'none' &&
      <Button variant="outline" size="sm" disabled={busy} onPress={() => submit(async () => ({
        snapshot:await plugin.request('triad.leader.retry',{workspaceKey:workspaceKey!,bot,leaderScope,base},{timeoutMs:70000}), message:''
      }))}>{receipt?.retry ? '重试同步 ' + bot : '重新应用已保存领袖到 ' + bot}</Button>}
    {draft && <Row justify="between" wrap>
      <Text tone="warning">{staleScope ? '工作区或同步范围已变化，请放弃草稿后重新编辑。' :
        changed ? '配置已在外部更新，仍显示未保存的草稿。' : '有未保存的更改'}</Text>
      <Button variant="ghost" size="sm" disabled={busy} onPress={() => discard(key)}>放弃草稿</Button>
    </Row>}
    <RadioGroup label="协作预设" value={profile.enabled ? profile.preset : 'off'} disabled={busy} options={[
      { value: 'team', label: 'Team · 三代理全协作' }, { value: 'duo', label: 'Duo · 双代理轻协作' },
      { value: 'custom', label: 'Custom · 自定义' }, { value: 'off', label: 'Off · 独立完成' }
    ]} onChange={value => {
      if (value === 'off') edit({ ...profile, enabled: false })
      else if (value === profile.preset) edit({ ...profile, enabled: true })
      else if (value === 'team' || value === 'duo') {
        edit(retainAssignedModels(profile, { ...presetProfile(value), internalSubagents: profile.internalSubagents }))
      } else edit({ ...profile, enabled: true, preset: 'custom' })
    }} />
    <Select label="AGY 内部子代理" value={profile.internalSubagents} disabled={busy} options={[
      { value: 'deny', label: '禁止（仅放行图片生成）' },
      { value: 'ask', label: '每次询问确认' },
      { value: 'allow', label: '允许调用' }
    ]} onChange={value => edit({ ...profile, internalSubagents: value as InternalSubagentPolicy })} />
    <Text muted size="sm">保存后 triad-local-guard 立即生效。「禁止」会拦截 invoke_subagent、define_subagent、run_workflow 和 swarm，仅放行 invoke_subagent 调用 image-generator。</Text>
    {profile.enabled && <Card title="参与协作者">
      <Stack gap="md">
        <Stack gap="sm">
          {collaborators.map(id => <Checkbox key={id} label={id === 'dsh' ? 'DSH (DeepSeek Harness)' : labels[id]}
            description={descriptions[id]} checked={profile.collaborators.includes(id)} disabled={busy}
            onChange={checked => edit(applyCollaboratorToggle(profile, id, checked))} />)}
        </Stack>
        {missingTeamReviewer(profile) && <Callout tone="warning">Team 模式必须独立审阅。请先分配审阅协作者，否则无法启动开发任务。</Callout>}
        {probeHeader(snapshot.agentModels)}
        {(['leader', 'dev', 'review', 'research', 'helper'] as const).map(role => roleCard(role, profile, snapshot.agentModels, edit))}
        <Select label="调研委派策略 (Delegation)" value={profile.delegation} disabled={busy} options={[
          { value: 'auto', label: '自动 (auto)' }, { value: 'required', label: '必须 (required)' },
          { value: 'forbidden', label: '禁止 (forbidden)' }
        ]} onChange={value => edit({ ...profile, preset: 'custom', delegation: value as DelegationPolicy })} />
        <Text muted size="sm">自动时按需委派调研，必须时每次都委派，禁止时由当前代理自行调研。</Text>
      </Stack>
    </Card>}
    <Row wrap>
      <Button tone="accent" variant="solid" disabled={busy || staleScope} onPress={() => save()}>
        {local ? '保存当前工作区覆盖' : '保存全局默认'}
      </Button>
      {local && snapshot.effective.hasWorkspaceOverride &&
        <Button variant="outline" disabled={busy || staleScope} onPress={() => save(true)}>恢复继承全局默认</Button>}
    </Row>
  </Stack>
}

export function collaboration(snapshot: PanelStateSnapshot) {
  const target = read(scope)
  return <Stack gap="md">
    <Text weight="semibold">角色分工与模型</Text>
    <RadioGroup label="配置范围" value={target} disabled={read(saving)} options={[
      { value: 'workspace', label: '当前工作区' }, { value: 'global', label: '全局默认' }
    ]} onChange={value => {
      set(scope, value as Scope)
      clearNotice()
    }} />
    {form(snapshot, target)}
    {!snapshot.focusedWorkspace?.scopeConflict && <Collapsible title="多工作区与 Bot 覆盖" defaultOpen={false}>
      <Table label="工作区与 Bot 覆盖" columns={[
        { key: 'name', label: '目标' }, { key: 'mode', label: '模式 / 预设' }, { key: 'roles', label: '分工', minWidth: 'md' }
      ]} rows={snapshot.workspaceMatrix.map(r => ({ key: r.key, cells: {
        name: (r.isFocused ? '● ' : '') + r.label + (r.source === 'workspace' ? ' · 覆盖' : ' · 默认'),
        mode: r.mode.toUpperCase() + ' / ' + r.preset, roles: r.rolesSummary
      } }))} />
    </Collapsible>}
    {!snapshot.focusedWorkspace?.scopeConflict && botSync(snapshot)}
  </Stack>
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

function botSync(s: PanelStateSnapshot) {
  const report = s.syncOrca
  const expectedChanges = report && driftChanges(report)
  const confirm = read(confirmingSync)
  const busy = read(saving)
  const binding = s.focusedWorkspace?.workspaceBinding
  return <Collapsible title="Orca Bot 同步" defaultOpen={false}>
    <Stack gap="sm">
      <Text size="sm" muted>仅比较 lead 与 scholar 的代理，不核对模型或深度。全局及新标签默认代理只读，请在 Orca 设置中修改。</Text>
      <Button disabled={busy} onPress={() => {
        set(confirmingSync, false)
        return runAction({ action: 'sync-orca' },binding)
      }}>检查同步状态</Button>
      {report?.bots.map(row => comparison(row.bot, row))}
      {report && comparison('全局默认代理 · 只读', report.globalDefaultAgent)}
      {expectedChanges && <Callout tone="warning">
        <Stack gap="sm">
          <Text>切换代理会清除原有模型与选项，并应用已保存的领袖模型与思考深度。</Text>
          {expectedChanges.map(({ bot, current, desired, model, effort }) =>
            <Text key={bot}>{bot + ': ' + current + ' -> ' + [desired, model, effort].filter(Boolean).join(' / ')}</Text>)}
          <Row wrap>
            <Button disabled={busy} tone="warning" onPress={() => {
              set(confirmingSync, !confirm)
              if (confirm) return runAction({ action: 'sync-orca', apply: true, expectedChanges },binding)
            }}>{confirm ? '确认应用同步' : '应用同步到 Orca Bot'}</Button>
            {confirm && <Button onPress={() => set(confirmingSync, false)}>取消</Button>}
          </Row>
        </Stack>
      </Callout>}
    </Stack>
  </Collapsible>
}
