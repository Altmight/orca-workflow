import type { CollaborationProfile } from './collaboration.ts'
import { discoverBotHome, scopePath } from '../bundled/cli/src/bot-homes.mjs'
import { botName, isShortBotAlias, normalizeWorkspacePath, type Bot, type RuntimeConfig } from './policy.ts'
import type { AgentModelCatalog, FocusedWorkspaceInfo, SyncOrcaExpectedChange, SyncOrcaPreview } from './protocol.ts'

export type WorkspaceListing = {
  workspaces: { id: string; path: string; hostId: string | null; name: string }[]
  truncated: boolean
  skippedHosts?: unknown[]
}

export { scopePath }
export const botHome = (path: string) => botName(scopePath(path))

export const scopeConflict = '工作区身份冲突，已暂停本地覆盖和 Bot 同步。请核对工作区 ID、路径和 Bot 后刷新。'
export type HostRow = { id: string; path: string; name: string; hostId?: string | null }
const suffixOf = (id: string) => id.split('::').at(-1)!

// Keep a conflict distinct from an ordinary workspace with no Bot. Compare
// identities before mapping a selector to a canonical profile or collecting
// activity. A name may contradict an identity, but cannot establish one.
export function workspaceIdentity(paths: RuntimeConfig['workspacePaths'], focus: Partial<FocusedWorkspaceInfo>,
  rows: readonly HostRow[] = []) {
  const names = new Set<Bot>(), physical = new Set<string>()
  const id = focus.workspaceId || focus.key || focus.path
  const matches = id ? rows.filter(r => r.id === id) : []
  const host = matches[0]
  let conflict = !!focus.scopeConflict || matches.length > 1 ||
    (!!host && ((!!host.hostId && host.hostId !== 'local') || !normalizeWorkspacePath(host.path)))
  function add(value?: string | null) {
    if (!value) return
    const suffix = suffixOf(value)
    const normalized = scopePath(suffix)
    if (botName(suffix) && !isShortBotAlias(suffix) && !botName(normalized)) conflict = true
    for (const name of [botName(value),botName(suffix),botName(normalized)]) if (name) names.add(name)
    if (normalized) physical.add(normalized)
  }
  for (const key of [id,focus.path,focus.key,focus.bot,focus.leaderBot,host?.path]) {
    if (!key) continue
    add(key)
    for (const alias of [key,suffixOf(key),normalizeWorkspacePath(suffixOf(key))]) {
      if (alias && Object.hasOwn(paths,alias)) add(paths[alias])
    }
  }
  const [bot] = names
  if (bot) {
    for (const name of [focus.displayName,host?.name]) add(botName(name))
    if (host && !botName(host.path)) conflict = true
    for (const alias of [bot,'bot:'+bot]) if (Object.hasOwn(paths,alias)) add(paths[alias])
  }
  // An opaque ID is an alias, never permission to combine two checkouts.
  // Compare the stored mapping, selector suffix, panel key and raw host row
  // before any of them is allowed to replace the others.
  conflict ||= names.size > 1 || physical.size > 1
  const [path] = physical
  return {conflict,bot:conflict ? undefined : bot,path:conflict ? undefined : path}
}

// A host listing supplements the disk evidence. Even a single listed home
// can contradict an unindexed profile, legacy mode or selector suffix.
export function botScope(config: RuntimeConfig, bot: Bot, rows: readonly HostRow[] = [], extra: string[] = []) {
  const local = rows.filter(row => !row.hostId || row.hostId === 'local')
  const evidence = discoverBotHome(config,bot,[...extra,...local.flatMap(row => [row.id,row.path])])
  if (evidence.conflict) {
    const aliases = local.filter(row => evidence.members.has(row.path))
    for (const row of aliases) evidence.members.add(row.id)
  }
  return evidence
}

export function workspaceScope(config: RuntimeConfig, focus: Partial<FocusedWorkspaceInfo>,
  rows: readonly HostRow[] = []) {
  const paths = config.workspacePaths
  const identity = workspaceIdentity(paths,focus,rows)
  const {bot} = identity
  if (!bot) return identity
  const evidence = botScope(config,bot,rows,[focus.workspaceId ?? '',focus.key ?? '',focus.path ?? ''])
  const conflict = {conflict:true,bot:undefined,path:undefined}
  if (evidence.conflict) return conflict
  function consistent(alias: string, target: string) {
    const selector = suffixOf(alias)
    const claimed = botName(selector), actual = botName(target)
    if (claimed !== bot && actual !== bot) return true
    if (claimed && actual && claimed !== actual) return false
    return !(botHome(selector) === bot && !actual)
  }
  if (!consistent(focus.workspaceId ?? '',focus.key ?? focus.path ?? bot)) return conflict
  for (const row of rows) {
    if ((!row.hostId || row.hostId === 'local') && !consistent(row.id,row.path)) return conflict
  }
  for (const [alias,path] of Object.entries(paths)) if (!consistent(alias,path)) return conflict
  return {...identity,path:identity.path ?? evidence.home}
}

// Check the original host rows, before reducing IDs or Bot names to a map.
// A display name or an old mapping can contradict a selection, never prove it.
export function leaderBot(config: RuntimeConfig, id: string | undefined, display: string, key: string,
  list?: WorkspaceListing | null) {
  if (!id || list?.truncated !== false || list.skippedHosts?.length ||
      workspaceScope(config,{workspaceId:id,displayName:display,key},list.workspaces).conflict) return
  const matches = list.workspaces.filter(r => r.id === id)
  const host = matches[0]
  if (matches.length > 1 || (host?.hostId && host.hostId !== 'local')) return
  const suffix = suffixOf(id)
  const bot = host ? botHome(host.path) : isShortBotAlias(id) ? botName(id) : botHome(suffix)
  if (!bot || (botName(display) && botName(display) !== bot)) return
  const canonical = scopePath(key)
  const agrees = (path: string) => isShortBotAlias(path,bot) ||
    (botHome(path) === bot && scopePath(path) === canonical)
  if (!agrees(key) || (host && !agrees(host.path)) ||
      ((botName(suffix) || normalizeWorkspacePath(suffix)) && !agrees(suffix))) return

  // Bare legacy names may point at ordinary folders. This is insufficient
  // evidence to overwrite a Bot even when local collaboration can resolve it.
  for (const [alias,target] of Object.entries(config.workspacePaths)) {
    if ((alias === id || isShortBotAlias(suffixOf(alias),bot)) && !agrees(target)) return
  }
  if (list.workspaces.some(r => (!r.hostId || r.hostId === 'local') &&
      isShortBotAlias(suffixOf(r.id),bot) && !agrees(r.path))) return
  return bot
}

export function leaderKey(profile: CollaborationProfile) {
  const selection = profile.roleModels?.leader
  return JSON.stringify([profile.roles.leader, selection?.model, selection?.effort])
}

export function validateLeader(profile: CollaborationProfile, catalog?: AgentModelCatalog) {
  const { model, effort } = profile.roleModels?.leader ?? {}
  if (!catalog || catalog.error || !catalog.models.length) throw new Error('无法核对领袖模型目录，请刷新模型后重试。')
  const defaults = catalog.models.filter(m => m.isDefault)
  const entry = model ? catalog.models.find(m => m.id === model) : defaults.length === 1 ? defaults[0] : undefined
  if (model === 'default' || (model && !entry)) throw new Error('领袖模型已不可用，请重新选择或恢复默认。')
  if (effort && (!entry || effort === 'default' || !entry.efforts.some(e => e.value === effort))) {
    throw new Error('无法确认领袖模型支持此思考深度，请重新选择或恢复默认。')
  }
}

export function leaderChange(bot: Bot, profile: CollaborationProfile, report: SyncOrcaPreview): SyncOrcaExpectedChange {
  const row = report.bots[0]
  const desired = profile.roles.leader
  const selection = profile.roleModels?.leader
  if (!profile.enabled || desired === 'none' || report.bots.length !== 1 || row.bot !== bot ||
      !row.current || !/^[\w.:-]+$/.test(row.current) || row.desired !== desired ||
      row.status !== (row.current === desired ? 'in_sync' : 'drift') || row.applied !== false ||
      row.model !== selection?.model || row.effort !== selection?.effort) {
    throw new Error('Bot 缺失或领袖配置已变化，请刷新后核对。')
  }
  return {bot, current: row.current, desired, ...selection}
}
