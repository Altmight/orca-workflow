import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { botName, findWorkspaceKey, fromSettings, isMode, isShortBotAlias, modes, normalizeWorkspacePath, promptPolicy, resolveMode, resolveTargetBot, taggedLaunch, workspaceAliasRank, type Bot, type RuntimeConfig as Config } from './policy.ts'
import { botHomeKey, botWorkspacePath, readJson, createStateReader, isMap, loadConfig as loadRuntimeConfig, locked, runtimePaths, updateConfig, workspaceKey as canonicalPath } from './runtime.ts'
import { normalizeRuntimeConfig } from './config.ts'
import {
  deriveMode, formatPromptPolicyAddendum, formatStatusBar, normalizeProfile, normalizeStore, profileFromMode,
  resolveRuntimeCollaboration, type CollaborationProfile, type CollaborationStore, type Mode
} from './collaboration.ts'
import { watch } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { buildWorkbenchData, summarizeAgents, validateActionRequest } from './workbench.ts'
import { driftChanges } from './sync-preview.ts'
import { readAgentModels, repairModelRows, simulatedModels } from './models.ts'
import { transient } from './transient.ts'
import { readDispatch, runCli, simulate, type ReadDispatch, type Runner } from './actions.ts'
import { readActivity, type Dispatch, type ActivityOptions } from './activity.ts'
import type { ActionRequest, PanelStateSnapshot, Scope, AgentModelsState, SyncOrcaPreview, LeaderGuard } from './protocol'
import { botHome, botScope, leaderBot, leaderChange, leaderKey, scopeConflict, scopePath, validateLeader, workspaceIdentity, workspaceScope, type WorkspaceListing } from './leader.ts'

type Context = PluginEvents['workspace.changed']['context']
type Target = { id: string; bot?: Bot; conflict?: boolean }
type ModeMaps = Pick<Config, 'workspaceModes' | 'botOverrides'>
class WorkspaceConflict extends Error {}
const repairWarning = 'runtime-config.json 部分配置无效，已临时修复或忽略。请检查文件后刷新。'

function busyLock(error: unknown) {
  return error instanceof Error && error.message.startsWith('Busy lock:')
}

async function withConfigRetry(run: () => Config, beforeWrite?: () => Promise<void>): Promise<Config> {
  for (let attempt = 1; ; attempt++) {
    // A lock retry may outlive the original selection. Never perform IPC
    // while holding the lock, or reuse evidence from before the wait.
    if (beforeWrite) await beforeWrite()
    try { return run() }
    catch (error) {
      if (attempt >= 5 || !busyLock(error)) throw error
      await new Promise(resolve => setTimeout(resolve, attempt * 10))
    }
  }
}

let stopWatching: (() => void) | undefined
export function deactivate() {
  const stop = stopWatching
  stopWatching = undefined
  stop?.()
}

export function watchRuntime(invalidate: (file: string | null) => void, refresh: () => Promise<unknown>,
  log: (message: string) => void, subscribe = watch) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let watcher: ReturnType<typeof watch> | undefined
  let delay = 250
  let stopped = false

  function changed(file: string | null) {
    if (stopped || (file && file !== 'state.json' && file !== 'runtime-config.json')) return
    invalidate(file)
    clearTimeout(timer)
    timer = setTimeout(() => void refresh().catch(error => log(String(error))), 150)
  }
  function restart(error: unknown) {
    if (stopped || retry) return
    log('Automatic refresh will retry. ' + String(error))
    retry = setTimeout(start, delay)
    delay = Math.min(delay * 2, 10_000)
    watcher?.close()
    watcher = undefined
  }
  function start() {
    const recovering = !!retry
    retry = undefined
    if (stopped) return
    try {
      const next = subscribe(runtimePaths().home, (_, file) => {
        delay = 250
        changed(file)
      })
      watcher = next
      next.on('error', error => { if (watcher === next) restart(error) })
      next.unref()
      if (recovering) changed(null) // Catch up on changes missed during the outage.
    } catch (error) { restart(error) }
  }
  start()
  return () => {
    stopped = true
    clearTimeout(timer)
    clearTimeout(retry)
    watcher?.close()
    watcher = undefined
  }
}

export default async function activate(orca: OrcaWorkerApi) {
  await activateWorker(orca, runCli, readDispatch)
}

export async function activateWorker(orca: OrcaWorkerApi, runner: Runner, inspect?: ReadDispatch) {
  // A broken watcher from an earlier activation must not block registration.
  let watchWarning = ''
  try { deactivate() } catch { watchWarning = '上次文件监听未能正常关闭。' }
  const { host, storage, settings, panels } = orca
  let fallback = fromSettings()
  // Start isolated. Only a successful host handshake can enable disk and CLI access.
  let memory: Config | null = fallback
  let startupWarning = ''
  const workspaceKey = (path: string) => memory ? path : canonicalPath(path)
  let readDiskState = createStateReader()
  const execute: Runner = async request => {
    if (startupWarning) throw new Error(startupWarning)
    if (memory) return simulate(request)
    if (request.action === 'sync-orca' && request.apply) return runner(request)
    const deadline = Date.now() + 30000
    const retry = async (next: ActionRequest) => {
      await new Promise(resolve => setTimeout(resolve, 150))
      return runner(next, deadline)
    }
    let result
    try {
      result = await runner(request, deadline)
      if (typeof result.error === 'string') throw new Error(result.error)
    } catch (error) {
      if (!transient(error)) throw error
      return retry(request)
    }
    return request.action === 'probe-models'
      ? repairModelRows(result, agent => retry({ ...request, agent })) : result
  }
  let mirrorWarning = ''
  let syncOrca: SyncOrcaPreview | null = null
  const receipts = new Map<Bot, { scope: string; key: string; result: NonNullable<PanelStateSnapshot['leaderSync']> }>()
  let listing: WorkspaceListing | undefined
  let selection: { id: string; key: string; bot?: Bot; listed: boolean; scope: string } | undefined
  // Keep the last verified physical root through temporary list failures,
  // conflicting refreshes and terminal-change events for this same ID.
  let pinnedPath: string | undefined
  let focusVersion = 0
  let agentModels: AgentModelsState = { status: 'idle', agents: {} }
  let focusedPath: string | undefined
  let requestedPath: string | undefined
  let probing: Promise<void> | undefined
  let disposed = false
  let activityTimer: ReturnType<typeof setTimeout> | undefined
  let active: Target = { id: '' }
  let focusMismatch = false
  let focused: Context = null
  const terminals = new Map<string, Target>()
  const pendingPaths = new Map<string, { path: string; inferred?: boolean }>()

  // Compare the CLI's two mode maps with our last successful write. A stale
  // alias on initial restore is not a new CLI edit.
  let last: ModeMaps | undefined
  const bots: Bot[] = ['lead', 'scholar']

  function useMemory(reason: string) {
    startupWarning ||= reason + '，本次仅使用内存配置，更改不会保存。请重新加载插件。'
    memory = fromSettings()
    agentModels = { status: 'error', agents: {}, error: '模型探测暂不可用。' }
  }

  // Never let the focused Bot or a contradictory ID influence migration of
  // other disk profiles. Keep ambiguous aliases under their own original keys.
  function aliasIdentity(config: Config, id: string) {
    const bot = resolveTargetBot(config,id,undefined,undefined,workspaceKey)
    const identity = workspaceIdentity(config.workspacePaths,{workspaceId:id,bot})
    // Canonical profiles still belong to their own Bot even if a host row
    // misuses its name. A conflicting opaque alias cannot displace one.
    if (identity.conflict || isShortBotAlias(id) || botHome(id) || !listing) return identity
    const host = workspaceIdentity(config.workspacePaths,{workspaceId:id,bot},listing.workspaces)
    return host.conflict ? host : identity
  }

  const botFor = (config: Config, id: string) => aliasIdentity(config,id).bot
  function physicalKey(config: Config, bot: Bot) {
    const path = botWorkspacePath(config,bot)
    // The shared legacy lookup also considers profile IDs that contain
    // a home path. Keep opaque selectors out of the physical path map.
    if (!path || aliasIdentity(config,path).conflict) return
    const root = scopePath(path.split('::').at(-1)!)
    if (botName(root) === bot) return workspaceKey(root)
    return path.includes('::') ? undefined : path
  }

  function keyFor(config: Config, id: string) {
    const {bot,conflict} = aliasIdentity(config,id)
    if (conflict) return id
    const mapped = Object.hasOwn(config.workspacePaths, id) ? config.workspacePaths[id] : undefined
    const path = mapped && !isShortBotAlias(mapped) ? mapped : workspaceKey(id.split('::').at(-1) || id)
    return bot ? physicalKey(config,bot) ?? bot : path
  }

  function workspaceTarget(config: Config) {
    const id = active.id
    const key = keyFor(config,id)
    const listed = !!listing?.workspaces.some(row => row.id === id)
    // An old absolute mapping alone cannot prove where an opaque ID points.
    // Keep offline self-identifying paths and short Bot selectors usable.
    const suffix = id.split('::').at(-1)!
    const needsRow = !!pinnedPath || (!!normalizeWorkspacePath(key) && !normalizeWorkspacePath(suffix) && !isShortBotAlias(id))
    const identity = workspaceScope(config,
      {workspaceId:id,displayName:focused?.displayName,key,path:pinnedPath,bot:botFor(config,id),
        scopeConflict:focusMismatch || (needsRow && !listed)},listing?.workspaces)
    return {id,key,listed,...identity}
  }

  function requireTarget(config: Config) {
    const target = workspaceTarget(config)
    if (target.conflict) {
      selection = undefined
      syncOrca = null
      throw new WorkspaceConflict(scopeConflict)
    }
    return target
  }

  function aliasRank(config: Config, alias: string, canonicalKey: string, bot?: Bot) {
    return workspaceAliasRank(config, alias, {
      canonicalKey,
      bot: bot ?? botFor(config, alias) ?? botFor(config, canonicalKey),
      canonicalize: workspaceKey
    })
  }

  // A conflicting home cannot participate in migration. Keep its raw
  // profiles, mode-only entries and short aliases intact even when another
  // workspace or the global profile is saved. Check before reducing maps.
  function protectedAliases(config: Config, legacy?: unknown) {
    const keys = isMap(legacy) ? Object.keys(legacy).filter(key => isMode(legacy[key])) : []
    if (active.id) keys.push(active.id)
    if (pinnedPath) keys.push(pinnedPath)
    for (const [id,row] of pendingPaths) if (row.inferred) keys.push(id,row.path)
    const blocked = new Set<string>()
    for (const bot of bots) {
      const {conflict,members} = botScope(config,bot,listing?.workspaces,keys)
      if (conflict) for (const key of members) blocked.add(key)
    }
    return (key: string) => blocked.has(key)
  }

  function applyPaths(config: Config, preserve = protectedAliases(config)) {
    const paths = config.workspacePaths
    for (const [id, {path,inferred}] of pendingPaths) {
      if (preserve(id) || preserve(path) || workspaceIdentity(paths,{workspaceId:id,path}).conflict) continue
      if (!inferred || !Object.hasOwn(paths,id)) paths[id] = path
    }
    // Use one physical key per bot once a canonical path is known. Retain
    // the short name as a lookup in workspacePaths, never as a second override.
    for (const bot of bots) {
      if (preserve(bot) || aliasIdentity(config,bot).conflict) continue
      const path = physicalKey(config,bot)
      const current = Object.hasOwn(paths, bot) ? paths[bot] : undefined
      if (path && (!current || isShortBotAlias(current))) paths[bot] = workspaceKey(path)
      else if (!path && current && isShortBotAlias(current)) delete paths[bot]
    }
  }

  // Mode-only CLI edits leave structured profiles untouched. After a restart the disk
  // profiles still describe the last mirrored modes. Unmatched legacy aliases
  // have no such baseline and must not override a restored profile.
  function diskBaseline(config: Config, source: unknown): ModeMaps | undefined {
    if (!config.collaboration || memory || !isMap(source)) return
    const workspaceModes = { ...config.workspaceModes }
    const botOverrides = { ...config.botOverrides }
    // Only a missing key in a supplied map means deletion. An omitted map
    // or an invalid entry discarded by normalization carries no such signal.
    const tracked = (map: unknown, key: string) =>
      isMap(map) && (!Object.hasOwn(map, key) || isMode(map[key]))
    const botRanks = new Map<Bot, number>()
    for (const [key, profile] of Object.entries(config.collaboration.workspaces)) {
      const bot = botFor(config, key)
      const mode = deriveMode(profile)
      if (tracked(source.workspaceModes, key)) workspaceModes[key] = mode
      if (bot && tracked(source.botOverrides, bot)) {
        const rank = aliasRank(config, key, keyFor(config, bot), bot)
        const currentRank = botRanks.get(bot)
        if (currentRank === undefined || rank < currentRank) {
          botOverrides[bot] = mode
          botRanks.set(bot, rank)
        }
      }
    }
    return { workspaceModes, botOverrides }
  }

  function externalEdits(config: Config, baseline: ModeMaps | undefined, locked: boolean, preserve: (key:string) => boolean) {
    const edits = new Map<string, Mode | undefined>()
    if (memory || !baseline) return edits
    for (const key of Object.keys(baseline.workspaceModes)) {
      if (botFor(config, key)) continue
      if (!Object.hasOwn(config.workspaceModes, key)) edits.set(keyFor(config, key), undefined)
    }
    const editRanks = new Map<string, number>()
    for (const [key, mode] of Object.entries(config.workspaceModes)) {
      if (!isMode(mode) || botFor(config, key)) continue
      if (mode !== baseline.workspaceModes[key]) {
        const canonical = keyFor(config, key)
        const rank = aliasRank(config, key, canonical)
        const currentRank = editRanks.get(canonical)
        if (currentRank === undefined || rank < currentRank) {
          edits.set(canonical, mode)
          editRanks.set(canonical, rank)
        }
      }
    }
    for (const bot of bots) {
      // An edit projected from a descendant can synthesize a home key
      // absent from the raw maps. Skip ambiguous Bots before projection.
      if (preserve(bot)) continue
      const key = keyFor(config, bot)
      const disk = config.botOverrides[bot]
      const before = baseline.botOverrides[bot]
      let changedAlias: { mode: Mode; rank: number } | undefined
      for (const [alias, mode] of Object.entries(config.workspaceModes)) {
        if (!isMode(mode) || botFor(config, alias) !== bot) continue
        if (mode !== baseline.workspaceModes[alias]) {
          const rank = aliasRank(config, alias, key, bot)
          if (!changedAlias || rank < changedAlias.rank) changedAlias = { mode, rank }
        }
      }
      if (disk !== before) {
        // A direct --bot edit wins if both CLI maps changed for the same bot.
        if (isMode(disk)) edits.set(key, disk)
        else if (changedAlias && !locked) edits.set(key, changedAlias.mode)
        else edits.set(key, undefined)
      } else if (changedAlias && !locked) {
        // Propagate alias-only edits only when the mirror can persist them.
        // While locked, botOverrides remains the authoritative CLI mode.
        edits.set(key, changedAlias.mode)
      }
    }
    return edits
  }

  function canonicalProfiles(config: Config, source: CollaborationStore['workspaces'], preserve = protectedAliases(config)) {
    const profiles: CollaborationStore['workspaces'] = Object.create(null)
    const ranks = new Map<string, number>()
    for (const [alias, profile] of Object.entries(source)) {
      if (preserve(alias)) {
        profiles[alias] = profile
        continue
      }
      const key = keyFor(config, alias)
      const rank = aliasRank(config, alias, key)
      const currentRank = ranks.get(key)
      if (currentRank === undefined || rank < currentRank) {
        profiles[key] = profile
        ranks.set(key, rank)
      }
    }
    return profiles
  }

  function reconcile(config: Config, baseline: ModeMaps | undefined, legacy?: unknown, locked = false) {
    const preserve = protectedAliases(config,legacy)
    applyPaths(config,preserve)
    const edits = externalEdits(config, baseline, locked, preserve)
    for (const key of edits.keys()) if (preserve(key)) edits.delete(key)
    const edited = edits.size > 0
    const store = config.collaboration ??= normalizeStore(null, config.defaultWorkspaceMode)
    const profiles = canonicalProfiles(config, store.workspaces,preserve)
    // A read-only snapshot or first restore cannot rely on a previous mirror.
    // Overlay explicit CLI modes even when a structured profile already exists.
    // This projection alone must never schedule a write.
    if (locked || !last) {
      const modeEntries = Object.entries(config.workspaceModes).sort(([a], [b]) =>
        aliasRank(config, a, keyFor(config, a)) - aliasRank(config, b, keyFor(config, b))
      )
      const overlaid = new Set<string>()
      for (const [alias, mode] of modeEntries) {
        if (preserve(alias)) continue
        const key = keyFor(config, alias)
        if (botFor(config, alias)) {
          // Only a writable first restore can migrate an unmatched legacy bot alias.
          if (!locked) profiles[key] ??= profileFromMode(mode, store.global)
        } else if (!overlaid.has(key)) {
          overlaid.add(key)
          edits.set(key, config.workspaceModes[key] ?? mode)
        }
      }
      for (const bot of bots) {
        if (preserve(bot)) continue
        const key = keyFor(config, bot)
        const mode = config.botOverrides[bot]
        // A writable mirror can propagate a changed alias. Until then the CLI
        // always uses the live bot override, regardless of the workspace map.
        if (isMode(mode) && (locked || !edits.has(key))) edits.set(key, mode)
      }
    }
    // Storage's legacy mode map is only a lowest-priority fallback for keys
    // not already restored, present in the disk baseline, or externally edited.
    if (!last && legacy && typeof legacy === 'object') {
      const legacyEntries = Object.entries(legacy).sort(([a], [b]) =>
        aliasRank(config, a, keyFor(config, a)) - aliasRank(config, b, keyFor(config, b))
      )
      for (const [alias, mode] of legacyEntries) {
        if (!isMode(mode)) continue
        if (preserve(alias)) {
          config.workspaceModes[alias] ??= mode
          continue
        }
        const key = keyFor(config, alias)
        if (Object.hasOwn(profiles, key) || edits.has(key)) continue
        const bot = botFor(config, alias)
        if (baseline && (Object.hasOwn(baseline.workspaceModes, alias) ||
            Object.hasOwn(baseline.workspaceModes, key) ||
            (bot && Object.hasOwn(baseline.botOverrides, bot)))) continue
        profiles[key] = profileFromMode(mode, store.global)
      }
    }
    for (const [key, mode] of edits) {
      if (mode === undefined) delete profiles[key]
      else if (!profiles[key] || deriveMode(profiles[key]) !== mode) {
        const bot = botFor(config, key)
        const fallbackKey = !profiles[key] ? findWorkspaceKey(config, fallback.collaboration?.workspaces, {
          workspace: key, bot, botHome: bot ? botHomeKey(bot) : undefined, canonicalize: workspaceKey
        }) : undefined
        const previous = profiles[key] ?? (fallbackKey ? fallback.collaboration?.workspaces[fallbackKey] : undefined) ?? store.global
        profiles[key] = profileFromMode(mode, previous)
      }
    }
    store.workspaces = profiles
    return edited
  }

  function syncModes(config: Config) {
    const preserve = protectedAliases(config)
    config.workspaceModes = Object.fromEntries(Object.entries(config.workspaceModes).filter(([key]) => preserve(key)))
    config.botOverrides = Object.fromEntries(Object.entries(config.botOverrides).filter(([key]) => preserve(key)))
    for (const [key, profile] of Object.entries(config.collaboration!.workspaces)) {
      if (preserve(key)) continue
      const mode = deriveMode(profile)
      config.workspaceModes[key] = mode
      const bot = botFor(config, key)
      if (bot) config.botOverrides[bot] = mode
    }
  }

  function readCurrent(locked = false) {
    try {
      const source = memory ?? readJson<unknown>(runtimePaths().config, {})
      const { config, repaired } = normalizeRuntimeConfig(source)
      // A blocked first mirror or partial repair can still see CLI deletions
      // against the disk profiles. Keep this projection strictly read-only.
      const readOnly = locked || repaired || !last
      const baseline = repaired || !last ? diskBaseline(config, source) : last
      const edited = reconcile(config, baseline, undefined, readOnly)
      syncModes(config)
      return { config, edited: edited && !readOnly, warning: repaired ? repairWarning : '' }
    } catch {
      // Hooks can use the last successful mirror. Writes always re-read under lock.
      const config = structuredClone(fallback)
      applyPaths(config)
      if (config.collaboration) {
        config.collaboration.workspaces = canonicalProfiles(config, config.collaboration.workspaces)
        syncModes(config)
      }
      return { config, edited: false, warning: 'runtime-config.json 无法读取或格式损坏，暂用上次配置或默认值。请修复后刷新。' }
    }
  }

  function loadConfig() {
    // Read-only consumers resolve the same CLI-effective mode as the disk: an
    // uncommitted canonical workspaceModes edit cannot override a live bot override.
    return readCurrent(true).config
  }

  async function writeConfig(change?: (config: Config) => void, legacy?: unknown, onMirrorFailure?: (error: unknown) => void,
    beforeWrite?: () => Promise<void>, reset = false) {
    const edit = (current: Config, source: unknown = current) => {
      // Never silently persist fallback values over a damaged file during
      // activation, workspace switches or background synchronization.
      const { config, repaired } = normalizeRuntimeConfig(current)
      if (repaired) throw new Error(repairWarning)
      Object.assign(current, config)
      // Re-read edits under the runtime lock, before any explicit panel edit.
      const baseline = last ?? diskBaseline(current, source)
      if (last) reconcile(current, baseline)
      change?.(current)
      if (!last) reconcile(current, baseline, legacy)
      syncModes(current)
    }
    if (memory) {
      const next = structuredClone(memory)
      edit(next)
      memory = next
    }
    // Startup imports storage-only profiles and legacy modes. Remove both
    // copies before deleting the authoritative disk entry. A failed or
    // interrupted preparation leaves the original override on disk.
    let beforeReset: string | undefined
    if (reset && !memory) {
      const next = await withConfigRetry(() => locked(runtimePaths().config, () => {
        const current = loadRuntimeConfig()
        beforeReset = JSON.stringify(current)
        edit(current)
        return current
      }),beforeWrite)
      try {
        // Keep the complete profile until even the legacy fallback is gone.
        await storage.set('workspaceModes',next.workspaceModes)
        await storage.set('collaborationConfig',next.collaboration!)
      }
      catch (error) {
        throw new Error('插件存储保存失败，未重置工作区，未提交 Bot 设置。请检查权限后再试。' + String(error).slice(0,120))
      }
    }
    // Storage IPC runs without a lock. Check the host again and compare the
    // original disk snapshot under lock, including edits to other workspaces.
    const config = memory ?? await withConfigRetry(() => updateConfig((current,source) => {
      if (beforeReset !== undefined && JSON.stringify(current) !== beforeReset) throw new Error(stale)
      edit(current,source)
    }),beforeWrite)
    fallback = config
    pendingPaths.clear()
    last = { workspaceModes: config.workspaceModes, botOverrides: config.botOverrides }
    if (!memory && !reset) {
      try { await persist(config) }
      catch (error) {
        if (!onMirrorFailure) throw error
        onMirrorFailure(error)
      }
    }
    return config
  }

  function resolve(config: Config, target: Target) {
    const key = keyFor(config, target.bot ?? target.id)
    const bot = target.bot ?? botFor(config, key) ?? botFor(config, target.id)
    return resolveRuntimeCollaboration(config, {
      workspace: key, workspaceId: target.id, bot, mode: resolveMode(config, key, bot),
      botHome: bot ? botHomeKey(bot) : undefined, canonicalize: canonicalPath
    })
  }

  function writableBot(config: Config) {
    if (!focused || memory || workspaceTarget(config).conflict) return
    return leaderBot(config, focused.workspaceId, focused.displayName, keyFor(config, active.id), listing)
  }

  // A manual preview may include Bots other than the focused workspace.
  // The CLI can inspect disk aliases but cannot see these live host rows.
  function syncScopeConflict(config: Config, bot: Bot) {
    return workspaceScope(config,{workspaceId:bot,bot},listing?.workspaces).conflict
  }

  // Keep asynchronous storage writes and broadcasts in the same order as the locked file edits.
  let pending = Promise.resolve()
  function enqueue<T>(action: () => Promise<T>) {
    const result = pending.then(action).catch(async error => {
      // Rejections have no response snapshot. Revoke stale controls and
      // activity on open panels after the lock has been released.
      if (error instanceof WorkspaceConflict && !disposed) {
        try { await refresh(true,undefined,true) }
        catch (refreshError) { orca.log(String(refreshError)) }
      }
      throw error
    })
    pending = result.then(() => {}, () => {})
    return result
  }

  async function snapshot(readOnly = false, fresh = false, updateBar = false): Promise<PanelStateSnapshot> {
    const version = focusVersion
    if (!fresh && !memory && active.id) updateFocus(await readFocusedHost())
    const warnings = startupWarning ? [startupWarning] : []
    if (watchWarning) warnings.push(watchWarning)
    let { config, edited, warning } = readCurrent(readOnly)
    if (warning) warnings.push(warning)
    else if (mirrorWarning) warnings.push(mirrorWarning)
    if (edited && !readOnly && !workspaceTarget(config).conflict) {
      try { config = await writeConfig() }
      catch (error) {
        warnings.push('runtime-config.json 暂时无法同步，请稍后刷新。')
        config = readCurrent(true).config
        orca.log('CLI mode changes will sync on the next refresh. ' + String(error))
      }
    }
    const target = workspaceTarget(config)
    const {key,conflict} = target
    if (conflict) {
      warnings.push(scopeConflict)
      syncOrca = null
    }
    const effective = resolve(config,conflict ? {id:''} : target)
    const activePath = Object.hasOwn(config.workspacePaths, active.id) && !isShortBotAlias(config.workspacePaths[active.id])
      ? config.workspacePaths[active.id] : null
    const bot = warning || conflict ? undefined : writableBot(config)
    const {listed} = target
    if (!conflict && listed) pinnedPath = target.path
    if (conflict || !active.id) selection = undefined
    else if (selection?.id !== active.id || selection.key !== key || selection.bot !== bot || selection.listed !== listed) {
      syncOrca = null
      selection = { id:active.id, key, bot, listed, scope:randomUUID() }
    }
    const receipt = bot && receipts.get(bot)
    const focusedWorkspace = focused ? {
      workspaceId: active.id, displayName: focused.displayName, branch: focused.branch,
      key:conflict ? null : key, path:conflict ? null : activePath, bot:target.bot ?? null,
      ...(conflict && {scopeConflict:true}), ...(selection && {workspaceBinding:selection.scope}),
      ...(selection?.bot && {leaderBot:selection.bot,leaderScope:selection.scope})
    } : null
    let workflowAvailable = !startupWarning && !conflict
    let state: unknown
    try {
      if (workflowAvailable) state = memory ? await storage.get('__triadCheckState') : readDiskState()
    } catch {
      workflowAvailable = false
      warnings.push(memory ? 'Orca 存储读取失败，流程状态暂不可用。' :
        'state.json 无法读取或格式损坏，流程状态暂不可用。请修复后刷新。')
    }
    let live
    if (!conflict) {
      try { live = await host.call('agents.list', focused?.workspaceId ? {workspaceId:focused.workspaceId} : undefined) } catch { /* Warn below. */ }
      if (!Array.isArray(live?.agents)) warnings.push('Orca 代理状态暂不可用。')
    }
    const { activeAgents, agents, liveAgents, totalAgents } = summarizeAgents(live?.agents, focusedWorkspace)
    const build = (options: ActivityOptions, current = config) => buildWorkbenchData(state, current, focusedWorkspace, listing?.workspaces,
      { ...effective, agentModels, runningAgentCount: activeAgents, liveAgents, ...options })
    const targets: Dispatch[] = []
    let summary = build({collect:request => targets.push(request)})
    let observations: Awaited<ReturnType<typeof readActivity>> | undefined
    clearTimeout(activityTimer)
    if (inspect && !memory && targets.length && !disposed) {
      observations = await readActivity(targets.reverse(),inspect)
    }
    if (updateBar) {
      try {
        await host.call('statusBar.update', {
          id: 'triad-mode', ...(conflict ?
            {text:'Triad · 工作区冲突',tooltip:scopeConflict,tone:'neutral' as const} :
            formatStatusBar(effective, focusedWorkspace?.displayName))
        })
      } catch { warnings.push('Orca 状态栏暂时无法更新。') }
    }
    // A worker-show call can take seconds. Do not publish activity, controls
    // or authorizations after the workspace moved while those reads ran.
    if (!memory && !conflict && active.id && (listed || targets.length || totalAgents)) {
      updateFocus(await readFocusedHost())
      const current = loadConfig()
      const latest = workspaceTarget(current)
      if (version !== focusVersion || latest.conflict || latest.key !== key || latest.listed !== listed ||
          latest.bot !== target.bot || (!warning && writableBot(current) !== bot)) {
        focusMismatch = true
        return snapshot(true,true,updateBar)
      }
      // A follow-up can replace the file during the final host call, even
      // with identical size and mtime. Rebind each observation to this read
      // and the final workspace list, preserving unrelated dispatches.
      if (workflowAvailable && (targets.length || totalAgents)) {
        readDiskState = createStateReader()
        try { state = readDiskState() } catch {
          state = undefined
          workflowAvailable = false
          warnings.push('state.json 读取失败，流程状态暂不可用。')
        }
      }
      summary = build({observations},current)
    }
    if (observations) {
      const reports = [...observations.values()]
      if (observations.size < targets.length || reports.some(o => o.state === 'unknown' || o.state === 'mismatch')) {
        warnings.push('部分派发状态无法确认，请刷新或用 worker-show 核对。')
      }
      if (!disposed && (observations.size === 0 || reports.some(o => o.state === 'running' || o.state === 'pending'))) {
        activityTimer = setTimeout(() => {
          if (!disposed) void enqueue(() => refresh()).catch(error => orca.log(String(error)))
        }, 12000)
      }
    }
    const { runtimeCounts, ...data } = summary
    if (syncOrca?.bots.some(row => syncScopeConflict(config,row.bot))) syncOrca = null
    return {
      focusedWorkspace, effective, ...data, syncOrca, agentModels, warnings, workflowAvailable, agents, totalAgents,
      agentsAvailable:Array.isArray(live?.agents),
      ...(receipt && receipt.scope === selection?.scope && effective.profile.enabled &&
        receipt.key === leaderKey(effective.profile) && {leaderSync:receipt.result}),
      global: config.collaboration?.global ?? profileFromMode(config.defaultWorkspaceMode),
      workspaceOverride: effective.hasWorkspaceOverride ? effective.profile : null,
      runtime: { activeAgents, ...runtimeCounts }
    }
  }

  async function refresh(broadcast = true, leaderWarning?: string, fresh = false) {
    const state = await snapshot(false,fresh,true)
    // A concurrent edit can make the saved selection disappear before
    // snapshot(). Preserve the warning without offering retry for a new target.
    if (leaderWarning && !state.leaderSync?.retry) state.warnings.push(leaderWarning)
    if (broadcast) panels.post('triad.state.changed', state)
    return state
  }

  async function persist(config: Config) {
    if (config.collaboration) await storage.set('collaborationConfig', config.collaboration)
    await storage.set('workspaceModes', config.workspaceModes)
  }

  async function mirror(changed?: string) {
    let defaults: Config
    let saved: unknown, legacy: unknown
    try {
      defaults = startupWarning ? fromSettings() : fromSettings(await settings.get())
      if (!last && !startupWarning) {
        saved = await storage.get('collaborationConfig')
        legacy = await storage.get('workspaceModes')
      }
    } catch (error) {
      if (last) throw error
      useMemory('Orca 设置或存储读取失败')
      defaults = fromSettings()
      saved = undefined
    }
    // A mode-only disk file can still reuse saved role assignments while the
    // initial mirror is blocked. Never use those assignments to infer a mode.
    if (!last) {
      fallback = saved ? { ...defaults, collaboration: normalizeStore(saved, defaults.defaultWorkspaceMode) } : defaults
    }
    await writeConfig(current => {
      if (!last) {
        // A CLI global mode save clears globalSaved:false. Restore its complete
        // profile, including the enabled flag, before consulting Settings.
        const disk = current.collaboration
        const input = disk && disk.globalSaved !== false ? disk : saved ?? disk
        const restored = normalizeStore(input, defaults.defaultWorkspaceMode)
        current.collaboration = restored
        if (saved && disk) {
          const previous = normalizeStore(saved, defaults.defaultWorkspaceMode)
          restored.global.internalSubagents = disk.global.internalSubagents
          // Discover paths from both sources, then give disk precedence even
          // when storage used a physical path and the CLI used a short name.
          restored.workspaces = { ...previous.workspaces, ...disk.workspaces }
          const preserve = protectedAliases(current,legacy)
          applyPaths(current,preserve)
          restored.workspaces = {
            ...canonicalProfiles(current, previous.workspaces,preserve), ...canonicalProfiles(current, disk.workspaces,preserve)
          }
        }
        if (!input || (typeof input === 'object' && 'globalSaved' in input && input.globalSaved === false)) {
          restored.globalSaved = false
        }
      }
      const store = current.collaboration!
      if ((changed === 'defaultWorkspaceMode' || store.globalSaved === false) &&
          defaults.defaultWorkspaceMode !== deriveMode(store.global)) {
        store.global = profileFromMode(defaults.defaultWorkspaceMode, store.global)
      }
      current.profiles = defaults.profiles
      current.defaultWorkspaceMode = deriveMode(store.global)
      current.leadBotMode = store.globalSaved === false ? defaults.leadBotMode : current.defaultWorkspaceMode
      current.scholarBotMode = store.globalSaved === false ? defaults.scholarBotMode : current.defaultWorkspaceMode
    }, legacy)
    mirrorWarning = ''
    syncOrca = null
  }

  function setListing(list: WorkspaceListing | undefined, context: Context) {
    const id = context?.workspaceId ?? ''
    listing = list && {...list,workspaces:list.workspaces.map(row =>
      !row.hostId || row.hostId === 'local' ? {...row,path:workspaceKey(row.path)} : row)}
    const workspaceList = listing?.workspaces.filter(row => !row.hostId || row.hostId === 'local') ?? []
    pendingPaths.clear()
    // Never choose a Bot's canonical home by list order. Preserve the original
    // rows for authorization even when a path cannot safely be mirrored.
    const counts = new Map<string,number>()
    for (const row of list?.workspaces ?? []) counts.set(row.id,(counts.get(row.id) ?? 0) + 1)
    const homes = new Map(bots.map(bot => [bot,new Set(workspaceList.filter(row => botHome(row.path) === bot)
      .map(row => scopePath(row.path)))]))
    for (const row of workspaceList) {
      const bot = botHome(row.path)
      if (counts.get(row.id) !== 1 || (bot && homes.get(bot)!.size > 1) ||
          workspaceIdentity({},{workspaceId:row.id,path:row.id === id ? pinnedPath : undefined,
            displayName:row.id === id ? context?.displayName : undefined},[row]).conflict) continue
      pendingPaths.set(row.id,{path:row.path})
    }
    const path = id.split('::').at(-1) ?? id
    if (!counts.has(id) && botHome(path) && !pendingPaths.has(id)) {
      pendingPaths.set(id,{path:workspaceKey(path),inferred:true})
    }
  }

  async function focus(context: Context, initial = false) {
    const id = context?.workspaceId ?? ''
    const switched = active.id !== id
    if (switched) {
      pinnedPath = undefined
      selection = undefined
      syncOrca = null
    }
    let list
    try { list = id ? await host.call('workspace.list') : undefined }
    catch { if (initial) useMemory('Orca 工作区列表读取失败') }
    setListing(list,context)
    if (initial) await restore()
    focused = context
    active = { id }
    focusMismatch = !!context && (!id || (!memory && !list))
    for (const terminal of context?.terminals ?? []) terminals.set(terminal.id, active)
    if (!initial && last && pendingPaths.size && !workspaceTarget(loadConfig()).conflict) {
      try { await writeConfig() }
      catch (error) {
        orca.log('Workspace paths will sync on the next write. ' + String(error))
      }
    }
    const config = loadConfig()
    const mappedTarget = config.workspacePaths[id]
    const target = workspaceTarget(config).conflict ? undefined :
      (mappedTarget && !isShortBotAlias(mappedTarget) ? mappedTarget : undefined) ?? (id || undefined)
    if (switched || target !== focusedPath || agentModels.status === 'idle') {
      focusedPath = target
      void probe()
    }
    await refresh(true,undefined,true)
  }

  const stale = '工作区或领袖配置已变化，请刷新后重新核对。'

  async function readFocusedHost() {
    try {
      const [context,list] = await Promise.all([host.call('workspace.readContext'),host.call('workspace.list')])
      if (context?.workspaceId === active.id && Array.isArray(list?.workspaces) &&
          list.workspaces.every(row => typeof row?.id === 'string' && typeof row.path === 'string')) return {context,list}
      return null
    } catch { /* A failed host read cannot authorize a Bot write. */ }
  }

  function updateFocus(fresh: Awaited<ReturnType<typeof readFocusedHost>>) {
    if (fresh) {
      focusMismatch = false
      focused = fresh.context
      setListing(fresh.list,fresh.context)
    } else {
      // Revoking write access must not discard known contradictory rows.
      focusMismatch = true
      pendingPaths.clear()
      selection = undefined
      if (listing) listing = {...listing,truncated:true}
    }
  }

  async function readWorkspaceForEdit() {
    const fresh = await readFocusedHost()
    updateFocus(fresh)
    const {config,warning} = readCurrent(true)
    requireTarget(config)
    return {fresh,config,warning}
  }

  // Local-only edits still need a consistent target. Compare newly listed
  // paths to the original mapping before entering the config lock.
  function checkBinding(config: Config, version: number, binding?: string) {
    const target = requireTarget(config)
    if (disposed || version !== focusVersion || (binding !== undefined &&
        (!selection || selection.scope !== binding || selection.id !== target.id ||
          selection.key !== target.key || selection.listed !== target.listed))) throw new Error(stale)
    return target
  }

  async function checkWorkspace(version: number, binding?: string) {
    const previous = checkBinding(loadConfig(),version,binding)
    if (memory || !active.id) return
    const {fresh,config} = await readWorkspaceForEdit()
    const current = checkBinding(config,version,binding)
    if (!fresh || previous.key !== current.key || previous.bot !== current.bot || previous.listed !== current.listed) throw new Error(stale)
  }

  function checkSelection(config: Config, bot: Bot, key: string, scope: string, version: number) {
    const target = checkBinding(config,version,scope)
    // The legacy local edit API can omit a binding. A Bot write never can.
    if (!scope || !selection?.bot || selection.bot !== bot || target.key !== key ||
        target.bot !== bot || writableBot(config) !== bot) {
      throw new Error(stale)
    }
  }

  // A workspace can move or become ambiguous without a focus event. Never
  // authorize from the mirrored path map alone, or hold its lock across IPC.
  async function revalidate(bot: Bot, key: string, scope: string, version: number) {
    checkSelection(loadConfig(),bot,key,scope,version)
    const {fresh,config,warning} = await readWorkspaceForEdit()
    if (warning || !fresh || writableBot(config) !== bot) {
      selection = undefined
      throw new Error(stale)
    }
    checkSelection(config,bot,key,scope,version)
    return config
  }

  async function applyLeader(bot: Bot, key: string, scope: string, profile: CollaborationProfile, version: number, retry = false) {
    const expected = leaderKey(profile)
    function checked() {
      const {config, warning} = readCurrent(true)
      checkSelection(config,bot,key,scope,version)
      const current = resolve(config,requireTarget(config)).profile
      if (warning || !current.enabled || JSON.stringify(current) !== JSON.stringify(profile)) throw new Error(stale)
      return config
    }
    const record = (message: string, retry: boolean) =>
      receipts.set(bot, {scope,key:expected, result:{bot,message,retry}})
    syncOrca = null
    try {
      const config = checked()
      if (retry) {
        await persist(config)
        mirrorWarning = ''
      }
      const preview = await readSyncReport({action:'sync-orca',bot,apply:false}, true)
      const change = leaderChange(bot,profile,preview)
      await revalidate(bot,key,scope,version)
      const {workspacePaths} = checked()
      // Bind the child process to this selection even if an opaque ID is
      // remapped between the last worker check and the CLI's first read.
      const result = await readSyncReport({action:'sync-orca',bot,apply:true,expectedChanges:[change],leaderOptions:true,
        expectedHome:isShortBotAlias(key) ? botHomeKey(bot) : key,
        ...(Object.hasOwn(workspacePaths,active.id) && !isShortBotAlias(workspacePaths[active.id]) &&
          {expectedWorkspaceId:active.id})}, true)
      const row = result.bots[0]
      if (!row || row.applied !== true || row.status !== 'synced' || row.current !== change.current ||
          row.desired !== change.desired || row.model !== change.model || row.effort !== change.effort ||
          !['verified','unavailable'].includes(row.optionsReadback ?? '') ||
          (change.model ? row.appliedModel !== change.model : change.effort ? !row.appliedModel || row.appliedModel === 'default' :
            row.appliedModel !== 'default')) throw new Error('Bot 回执与提交内容不符。')
      checked()
      const submitted = [change.desired, row.appliedModel, change.effort ?? 'default'].join(' / ')
      record(bot + ' 上次已提交 ' + submitted + (row.optionsReadback === 'verified' ? '，已回读。' : '。仅代理已回读，模型与深度无法核实。'), false)
    } catch (error) {
      const detail = String(error).slice(0,180)
      const advice = /denied|not_permitted|unauthorized|forbidden|EACCES|EPERM/i.test(detail) ?
        '请核对 Orca 权限后重试。' : '请核对后再重试。'
      const warning = 'Triad 已保存，' + bot + ' 默认值未确认。' + advice + detail
      record(warning, true)
      return warning
    }
  }

  async function change(scope: Scope, requestedKey: string | undefined, value: CollaborationProfile | Mode | null,
    guard?: LeaderGuard, version = focusVersion, binding = selection?.scope) {
    if (scope !== 'workspace' && scope !== 'global') throw new Error('Invalid scope')
    if (!last) {
      if (scope === 'workspace') requireTarget(loadConfig())
      await mirror()
    }
    function edit(current: Config) {
      const target = scope === 'workspace' ? checkBinding(current,version,binding) : {id:'',key:'',bot:undefined}
      const {key,bot} = target
      const sameBot = bot && requestedKey && isShortBotAlias(requestedKey,bot) && botFor(current,requestedKey) === bot
      if (scope === 'workspace' && (!key || (requestedKey !== undefined && requestedKey !== key && !sameBot))) {
        throw new Error('Select a workspace first or refresh the panel')
      }
      const store = current.collaboration!
      const fallback = scope === 'global' ? store.global : resolve(current, target).profile
      // Absence of a guard is an explicit local-only save, even if the
      // workspace list has since completed or this key now names a Bot.
      if (guard) {
        if (scope !== 'workspace' || isMode(value) || requestedKey !== key ||
            JSON.stringify(guard.base) !== JSON.stringify(fallback) ||
            (value === null && JSON.stringify(guard.inherited) !== JSON.stringify(store.global))) throw new Error(stale)
        checkSelection(current,guard.bot,key,guard.leaderScope,version)
      }
      if (value === null) {
        delete store.workspaces[key]
      } else {
        const profile = isMode(value) ? profileFromMode(value, fallback) : normalizeProfile(value, fallback)
        if (scope === 'global') {
          store.global = profile
          delete store.globalSaved
          current.defaultWorkspaceMode = current.leadBotMode = current.scholarBotMode = deriveMode(profile)
        } else store.workspaces[key] = profile
      }
      if (!guard && value !== null) return
      syncModes(current)
      const resolved = resolve(current,target)
      if (value === null && resolved.hasWorkspaceOverride) {
        throw new Error('仍有工作区覆盖，未重置。请核对工作区和 Bot 后刷新。')
      }
      if (!guard) return
      const next = resolved.profile
      if (!next.enabled || next.roles.leader === 'none' || leaderKey(next) === leaderKey(fallback)) return
      if (value && !isMode(value) && (value.roles?.leader !== next.roles.leader ||
          leaderKey(value) !== leaderKey(next))) throw new Error('领袖配置无效，请重新选择。')
      return {bot:guard.bot,scope:guard.leaderScope,key,profile:next,before:leaderKey(fallback)}
    }
    // No host calls while the runtime file is locked. Recompute the plan under
    // that lock after probing, including for resets to inherited settings.
    const plan = edit(structuredClone(readCurrent().config))
    if (plan) {
      const agent = plan.profile.roles.leader
      if (agent === 'none') throw new Error(stale)
      const output = await execute({action:'probe-models',agent,workspace:isShortBotAlias(plan.key) ? botHomeKey(plan.bot) : plan.key})
      validateLeader(plan.profile, readAgentModels(output).agents[agent])
    }
    const beforeWrite = scope === 'workspace' ? async () => {
      if (plan) await revalidate(plan.bot,plan.key,plan.scope,version)
      else await checkWorkspace(version,binding)
    } : undefined
    let partial = ''
    await writeConfig(current => {
      if (scope === 'workspace' && version !== focusVersion) throw new Error(stale)
      if (JSON.stringify(edit(current)) !== JSON.stringify(plan)) throw new Error(stale)
    }, undefined, error => { partial = '运行配置已写入，插件存储保存失败。' + String(error).slice(0,120) }, beforeWrite, value === null)
    syncOrca = null
    if (partial) {
      mirrorWarning = partial
      if (plan) receipts.set(plan.bot,{scope:plan.scope,key:leaderKey(plan.profile), result:{
        bot:plan.bot, message:partial + ' 未提交 Bot 设置。', retry:true}})
    } else {
      mirrorWarning = ''
      if (plan) return refresh(true,await applyLeader(plan.bot, plan.key, plan.scope, plan.profile, version))
    }
    return refresh()
  }

  // Keep host I/O outside the serialized config queue. While one probe runs,
  // coalesce all workspace changes into a single latest target.
  async function probeLoop() {
    while (!disposed) {
      const workspace = requestedPath
      let next: AgentModelsState
      try {
        const result = await execute({ action: 'probe-models', ...(workspace && { workspace }) })
        next = { status: 'ready', ...readAgentModels(result) }
      } catch (error) {
        next = { ...agentModels, status: 'error', error: String(error).slice(0, 240) }
      }
      if (disposed) return
      if (workspace !== requestedPath) continue
      agentModels = next
      probing = undefined
      void enqueue(() => refresh()).catch(error => orca.log(String(error)))
      return
    }
  }

  function probe(workspace = focusedPath, force = false) {
    if (startupWarning || !last) return
    const changed = requestedPath !== workspace
    const scoped = Object.values(agentModels.agents).some(row => row.modelsDifferByWorkspace)
    if (!force && agentModels.status === 'ready' && (!changed || !scoped)) return
    requestedPath = workspace
    if (memory) {
      agentModels = { status: 'ready', ...readAgentModels(simulatedModels()) }
      return
    }
    agentModels = { status: 'loading', agents: changed && scoped ? {} : agentModels.agents }
    probing ??= Promise.resolve().then(probeLoop)
    return probing
  }

  async function manualProbe({ workspace, force = false }: { workspace?: string; force?: boolean } = {}) {
    if (typeof force !== 'boolean') throw new Error('Invalid force')
    if (workspace !== undefined) validateActionRequest({ action: 'probe-models', workspace })
    const previous = probing
    const result = probe(workspace?.trim(), force)
    if (result && result !== previous) void enqueue(() => refresh()).catch(error => orca.log(String(error)))
    await result
    return enqueue(() => refresh(!!memory && force))
  }

  async function readSyncReport(request: Extract<ActionRequest, { action: 'sync-orca' }>, leader = false) {
    const output = await execute(request)
    if (typeof output.error === 'string') throw new Error(output.error)
    if (output.dryRun !== !request.apply || !Array.isArray(output.bots) || !output.globalDefaultAgent) {
      throw new Error('Invalid sync-orca report')
    }
    const report = output as SyncOrcaPreview
    if (report.globalDefaultAgent.writable !== false) throw new Error('Invalid global default scope')
    const seen = new Set<Bot>()
    for (const row of report.bots) {
      if (!bots.includes(row.bot) || seen.has(row.bot) || (request.bot && row.bot !== request.bot)) {
        throw new Error('Invalid sync-orca bot')
      }
      seen.add(row.bot)
    }
    if (!leader) driftChanges(report) // Public previews only allow agent transitions.
    return report
  }

  async function syncBots(request: Extract<ActionRequest, { action: 'sync-orca' }>, version: number, binding?: string) {
    const targets = request.bot ? [request.bot] : bots
    const checkTargets = async () => {
      await checkWorkspace(version,binding)
      const config = loadConfig()
      if (targets.some(bot => syncScopeConflict(config,bot))) throw new WorkspaceConflict(scopeConflict)
    }
    let fresh
    try {
      await checkTargets()
      fresh = await readSyncReport(request.apply ? { action: 'sync-orca', bot: request.bot, apply: false } : request)
      await checkTargets()
    } catch (error) {
      syncOrca = null
      await refresh()
      throw error
    }
    if (!request.apply) {
      syncOrca = fresh
      return syncOrca
    }
    const expected = request.expectedChanges
    // Validation constructs both lists in canonical bot and field order.
    if (JSON.stringify(driftChanges(fresh)) !== JSON.stringify(expected)) {
      syncOrca = fresh
      await refresh()
      throw new Error('同步预览已过期，配置或机器人状态已变化，请重新核对最新预览后再确认应用。')
    }
    const merged = [...fresh.bots]
    try {
      for (const change of expected) {
        const result = await readSyncReport({
          action: 'sync-orca', bot: change.bot, apply: true, expectedChanges: [change]
        })
        await checkTargets()
        const row = result.bots.find(b => b.bot === change.bot)
        if (!row || !row.applied || row.status !== 'synced' ||
            row.current !== change.current || row.desired !== change.desired ||
            row.model !== change.model || row.effort !== change.effort) {
          throw new Error('机器人同步结果与确认内容不符，请重新检查同步状态。')
        }
        merged[merged.findIndex(b => b.bot === change.bot)] = row
      }
    } catch (error) {
      // A prior bot might already have changed. Never offer the old preview again.
      syncOrca = null
      await refresh()
      throw error
    }
    syncOrca = { ...fresh, dryRun: false, bots: merged, text: '已同步 ' + expected.map(b => b.bot).join('、') }
    return syncOrca
  }

  async function runAction(input: unknown, version: number, binding?: string) {
    const request = validateActionRequest(input)
    if (request.action !== 'sync-orca') throw new Error('Invalid sync request')
    const output = await syncBots(request,version,binding)
    const snapshot = await refresh()
    if (!snapshot.syncOrca) throw new Error(stale)
    return { snapshot, output, message: output.text ?? '已检查同步状态' }
  }

  async function restore() {
    try { await mirror() }
    catch (error) {
      mirrorWarning = busyLock(error)
        ? 'runtime-config.json 写入锁被占用，暂时无法同步，请稍后刷新。'
        : 'runtime-config.json 暂时无法同步，请稍后刷新。'
      orca.log(String(error))
    }
  }
  async function reload(broadcast: boolean) {
    if (!last) {
      await restore()
      if (last) void probe()
    }
    // Recover after incomplete evidence without promoting a draft from the
    // previous selection. Refreshing does not replay a save or retry.
    return refresh(broadcast)
  }

  orca.events.on('workspace.changed', ({ context }) => {
    focusVersion++
    return enqueue(() => focus(context))
  })
  settings.onDidChange(({ key }) => {
    void enqueue(async () => { await mirror(key); await refresh() }).catch(error => orca.log(String(error)))
  })
  panels.handle('triad.models.probe', manualProbe)
  panels.handle('triad.action.run', async input => {
    if (input?.action !== 'probe-models') {
      const {workspaceBinding = selection?.scope,...request} = input ?? {}
      const version = focusVersion
      return enqueue(() => runAction(request,version,workspaceBinding))
    }
    validateActionRequest(input)
    const snapshot = await manualProbe({ workspace: input.workspace, force: true })
    return { snapshot, output: snapshot.agentModels, message: snapshot.agentModels.error ?? '已探测模型' }
  })
  // A manual refresh can also discover CLI changes to legacy modes.
  panels.handle('triad.state.get', () => enqueue(() => reload(false)))
  panels.handle('triad.config.save', ({ scope, workspaceKey, profile, leaderGuard, workspaceBinding = selection?.scope }) => {
    if (!profile || typeof profile.enabled !== 'boolean') throw new Error('Invalid collaboration profile')
    const version = focusVersion
    return enqueue(() => change(scope, workspaceKey, profile, leaderGuard, version, workspaceBinding))
  })
  panels.handle('triad.workspace.reset', ({ workspaceKey, leaderGuard, workspaceBinding = selection?.scope }) => {
    const version = focusVersion
    return enqueue(() => change('workspace', workspaceKey, null, leaderGuard, version, workspaceBinding))
  })
  panels.handle('triad.leader.retry', ({ workspaceKey, bot, leaderScope, base }) => {
    const version = focusVersion
    return enqueue(async () => {
      const config = await revalidate(bot,workspaceKey,leaderScope,version)
      const current = resolve(config,requireTarget(config)).profile
      if (!current.enabled || current.roles.leader === 'none' || JSON.stringify(current) !== JSON.stringify(base)) throw new Error(stale)
      return refresh(true,await applyLeader(bot,workspaceKey,leaderScope,current,version,true))
    })
  })
  panels.handle('triad.mode.set', ({ scope, workspaceKey, mode, workspaceBinding = selection?.scope }) => {
    if (!isMode(mode)) throw new Error('Invalid mode')
    const version = focusVersion
    return enqueue(() => change(scope, workspaceKey, mode, undefined, version, workspaceBinding))
  })
  for (const action of ['cycle', ...modes] as const) {
    orca.commands.register('triad.mode.' + action, () => {
      const version = focusVersion, binding = selection?.scope
      return enqueue(async () => {
        const config = loadConfig()
        const previous = resolve(config,checkBinding(config,version,binding)).mode
        const mode = action === 'cycle' ? modes[(modes.indexOf(previous) + 1) % modes.length] : action
        const state = await change('workspace', undefined, mode, undefined, version, binding)
        return 'Triad: ' + state.effective.mode.toUpperCase()
      })
    })
  }
  orca.commands.register('triad.status', async () => {
    const state = await enqueue(() => snapshot(true))
    const { activeTasks, frozenLocks, activeAgents } = state.runtime
    const body = formatStatusBar(state.effective).text + ' | active ' + activeTasks +
      ' | frozen ' + frozenLocks + ' | agents ' + activeAgents + (state.warnings.length ? ' · ' + state.warnings.join(' ') : '')
    await host.call('notifications.show', { title: 'Triad Workflow', body })
    return body
  })

  // Some host versions provide workspace fields only on launch. A reused
  // terminal must take its identity from the latest explicit event.
  function terminalTarget(config: Config, event: {
    terminalId?: string; workspaceId?: string | null; workspacePath?: string | null
    env?: Record<string, string>
  }): Target {
    const known = terminals.get(event.terminalId ?? '')
    const explicit = event.workspaceId || event.workspacePath || event.env?.TRIAD_WF_WORKSPACE || event.env?.ORCA_WF_WORKSPACE
    const id = explicit || known?.id || active.id
    const bot = botName(event.env?.ORCA_BOT_NAME) ?? (explicit ? undefined : known?.bot)
    const identity = workspaceScope(config,{
      workspaceId:id, path:event.workspacePath, key:keyFor(config,id),
      ...(id === active.id && {displayName:focused?.displayName,scopeConflict:workspaceTarget(config).conflict})
    },listing?.workspaces)
    const conflict = identity.conflict || !!(identity.bot && bot && bot !== identity.bot) || (!explicit && known?.conflict)
    const target = {id,bot:bot ?? identity.bot,conflict}
    if (event.terminalId && (explicit || event.env)) terminals.set(event.terminalId, target)
    return target
  }

  orca.hooks.on('agent.launch.before', (event, next) => {
    const config = loadConfig()
    const target = terminalTarget(config, event)
    if (target.conflict) return taggedLaunch(event.command,event.env) ? {deny:scopeConflict} : undefined
    const { mode, profile } = resolve(config, target)
    if (mode === 'duo' && event.agent === 'codex' && taggedLaunch(event.command, event.env)) {
      return { deny: 'DUO orchestration requires a dsh worker. Switch to TEAM for Codex.' }
    }
    // Orca reserves ORCA_* in hook env. Pass a portable alias and the opaque
    // workspace identity, avoiding injection of local paths into WSL/SSH.
    return next({ ...event, env: {
      ...event.env,
      ...(/\[(?:triad-wf|orca-wf) role=(?:sub-)?helper\b/i.test(event.command) ? { TRIAD_WF_ROLE: 'sub-helper' } : {}),
      TRIAD_WF_MODE: mode, TRIAD_WF_WORKSPACE: target.id,
      TRIAD_WF_INTERNAL_SUBAGENTS: profile.internalSubagents,
      TRIAD_WF_LEADER: profile.roles.leader, TRIAD_WF_COLLABORATORS: profile.collaborators.join(',')
    } })
  })
  orca.hooks.on('agent.prompt.before', (event, next) => {
    if (event.inputKind !== 'orchestration') return
    const config = loadConfig()
    const target = terminalTarget(config,event)
    if (target.conflict) return {deny:scopeConflict}
    const resolved = resolve(config,target)
    const decision = promptPolicy(resolved.mode, event.prompt)
    if (decision?.deny) return { deny: decision.deny }
    // A helper never needs the parent roster or its delegation policy.
    const addendum = /^\[triad-wf role=sub-helper\b/.test(event.prompt) ? null : formatPromptPolicyAddendum(resolved)
    const prompt = decision?.prompt ?? event.prompt
    if (addendum || decision?.prompt) return next({ ...event, prompt: addendum ? prompt + '\n' + addendum : prompt })
  })

  // Register the full API first, even when local files or the workspace host are unavailable.
  let stop: (() => void) | undefined
  stopWatching = () => { disposed = true; clearTimeout(activityTimer); stop?.() }
  await enqueue(async () => {
    // Orca activates the real worker when rendering panel.check.ts scenarios.
    // A failed check flag read must never be interpreted as permission to run live.
    try {
      if (await storage.get('__triadCheckMemoryOnly') !== true) memory = null
    } catch { useMemory('Orca 存储读取失败') }
    let context: Context = null
    try { context = await host.call('workspace.readContext') }
    catch { useMemory('Orca 工作区上下文读取失败') }
    try { await focus(context, true) }
    catch (error) {
      useMemory('Orca 工作区初始化失败')
      orca.log(String(error))
      await refresh().catch(error => orca.log(String(error)))
    }
    if (!memory && !disposed) {
      try {
        stop = watchRuntime(file => {
          watchWarning = ''
          if (!file || file === 'runtime-config.json') void enqueue(async () => { syncOrca = null })
        }, () => enqueue(() => reload(true)), message => {
          watchWarning = '文件监听中断，正在重试。可手动刷新。'
          orca.log(message)
        })
      } catch (error) {
        watchWarning = '文件监听启动失败，请手动刷新。'
        orca.log(String(error))
      }
    }
  })
}
