import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { botName, findWorkspaceKey, fromSettings, isMode, isShortBotAlias, modes, promptPolicy, resolveMode, resolveTargetBot, taggedLaunch, workspaceAliasRank, type Bot, type RuntimeConfig as Config } from './policy.ts'
import { botHomeKey, botWorkspacePath, readJson, createStateReader, isMap, runtimePaths, updateConfig, workspaceKey as canonicalPath } from './runtime.ts'
import { normalizeRuntimeConfig } from './config.ts'
import {
  deriveMode, formatPromptPolicyAddendum, formatStatusBar, normalizeProfile, normalizeStore, profileFromMode,
  resolveRuntimeCollaboration, type CollaborationProfile, type CollaborationStore, type Mode
} from './collaboration.ts'
import { watch } from 'node:fs'
import { buildWorkbenchData, summarizeAgents, driftChanges, validateActionRequest, type WorkspaceList } from './workbench.ts'
import { readAgentModels, repairModelRows, simulatedModels } from './models.ts'
import { transient } from './transient.ts'
import { runCli, simulate, type Runner } from './actions.ts'
import type { ActionRequest, PanelStateSnapshot, Scope, AgentModelsState, SyncOrcaPreview } from './protocol'

type Context = PluginEvents['workspace.changed']['context']
type Target = { id: string; bot?: Bot }
type ModeMaps = Pick<Config, 'workspaceModes' | 'botOverrides'>
const repairWarning = 'runtime-config.json 部分配置无效，已临时修复或忽略。请检查文件后刷新。'

function busyLock(error: unknown) {
  return error instanceof Error && error.message.startsWith('Busy lock:')
}

async function writeRuntime(change: (config: Config, source: unknown) => void): Promise<Config> {
  for (let attempt = 1; ; attempt++) {
    try { return updateConfig(change) }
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
  await activateWorker(orca, runCli)
}

export async function activateWorker(orca: OrcaWorkerApi, runner: Runner) {
  // A broken watcher from an earlier activation must not block registration.
  let watchWarning = ''
  try { deactivate() } catch { watchWarning = '上次文件监听未能正常关闭。' }
  const { host, storage, settings, panels } = orca
  let fallback = fromSettings()
  // Start isolated. Only a successful host handshake can enable disk and CLI access.
  let memory: Config | null = fallback
  let startupWarning = ''
  const workspaceKey = (path: string) => memory ? path : canonicalPath(path)
  const readDiskState = createStateReader()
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
  let workspaceList: WorkspaceList = []
  let syncOrca: SyncOrcaPreview | null = null
  let agentModels: AgentModelsState = { status: 'idle', agents: {} }
  let focusedPath: string | undefined
  let requestedPath: string | undefined
  let probing: Promise<void> | undefined
  let disposed = false
  let active: Target = { id: '' }
  let focused: Context = null
  const terminals = new Map<string, Target>()
  const pendingPaths = new Map<string, string>()

  // Compare the CLI's two mode maps with our last successful write. A stale
  // alias on initial restore is not a new CLI edit.
  let last: ModeMaps | undefined
  const bots: Bot[] = ['lead', 'scholar']

  function useMemory(reason: string) {
    startupWarning ||= reason + '，本次仅使用内存配置，更改不会保存。请重新加载插件。'
    memory = fromSettings()
    agentModels = { status: 'error', agents: {}, error: '模型探测暂不可用。' }
  }

  function botFor(config: Config, key: string) {
    return resolveTargetBot(config, key, undefined, undefined, workspaceKey) ??
      (active.id === key ? active.bot : undefined)
  }

  function keyFor(config: Config, id: string) {
    const mapped = Object.hasOwn(config.workspacePaths, id) ? config.workspacePaths[id] : undefined
    const path = mapped && !isShortBotAlias(mapped) ? mapped : workspaceKey(id.split('::').at(-1) || id)
    const bot = botFor(config, id) ?? botName(mapped) ?? botName(path)
    return bot ? botWorkspacePath(config, bot) ?? bot : path
  }

  function aliasRank(config: Config, alias: string, canonicalKey: string, bot?: Bot) {
    return workspaceAliasRank(config, alias, {
      canonicalKey,
      bot: bot ?? botFor(config, alias) ?? botFor(config, canonicalKey),
      canonicalize: workspaceKey
    })
  }

  function applyPaths(config: Config) {
    const paths = config.workspacePaths
    for (const [id, path] of pendingPaths) {
      paths[id] = path
      const bot = botName(path) ?? botName(id)
      if (bot && !isShortBotAlias(path)) paths[bot] = path
    }
    // Use one physical key per bot once a canonical path is known. Retain
    // the short name as a lookup in workspacePaths, never as a second override.
    for (const bot of bots) {
      const path = botWorkspacePath(config, bot)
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

  function externalEdits(config: Config, baseline?: ModeMaps, locked = false) {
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

  function canonicalProfiles(config: Config, source: CollaborationStore['workspaces']) {
    const profiles: CollaborationStore['workspaces'] = Object.create(null)
    const ranks = new Map<string, number>()
    for (const [alias, profile] of Object.entries(source)) {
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
    applyPaths(config)
    const edits = externalEdits(config, baseline, locked)
    const edited = edits.size > 0
    const store = config.collaboration ??= normalizeStore(null, config.defaultWorkspaceMode)
    const profiles = canonicalProfiles(config, store.workspaces)
    // A read-only snapshot or first restore cannot rely on a previous mirror.
    // Overlay explicit CLI modes even when a structured profile already exists.
    // This projection alone must never schedule a write.
    if (locked || !last) {
      const modeEntries = Object.entries(config.workspaceModes).sort(([a], [b]) =>
        aliasRank(config, a, keyFor(config, a)) - aliasRank(config, b, keyFor(config, b))
      )
      const overlaid = new Set<string>()
      for (const [alias, mode] of modeEntries) {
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
    config.workspaceModes = {}
    config.botOverrides = {}
    for (const [key, profile] of Object.entries(config.collaboration!.workspaces)) {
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

  async function writeConfig(change?: (config: Config) => void, legacy?: unknown) {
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
    const config = memory ?? await writeRuntime(edit)
    fallback = config
    pendingPaths.clear()
    last = { workspaceModes: config.workspaceModes, botOverrides: config.botOverrides }
    if (!memory) await persist(config)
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

  // Keep asynchronous storage writes and broadcasts in the same order as the locked file edits.
  let pending = Promise.resolve()
  function enqueue<T>(action: () => Promise<T>) {
    const result = pending.then(action)
    pending = result.then(() => {}, () => {})
    return result
  }

  async function snapshot(readOnly = false): Promise<PanelStateSnapshot> {
    const warnings = startupWarning ? [startupWarning] : []
    if (watchWarning) warnings.push(watchWarning)
    let { config, edited, warning } = readCurrent(readOnly)
    if (warning) warnings.push(warning)
    else if (mirrorWarning) warnings.push(mirrorWarning)
    if (edited && !readOnly) {
      try { config = await writeConfig() }
      catch (error) {
        warnings.push('runtime-config.json 暂时无法同步，请稍后刷新。')
        config = readCurrent(true).config
        orca.log('CLI mode changes will sync on the next refresh. ' + String(error))
      }
    }
    const effective = resolve(config, active)
    const activePath = Object.hasOwn(config.workspacePaths, active.id) && !isShortBotAlias(config.workspacePaths[active.id])
      ? config.workspacePaths[active.id] : null
    const focusedWorkspace = focused ? {
      workspaceId: active.id, displayName: focused.displayName, branch: focused.branch,
      key: keyFor(config, active.id), path: activePath, bot: active.bot ?? null
    } : null
    let workflowAvailable = !startupWarning
    let state: unknown
    try {
      if (workflowAvailable) state = memory ? await storage.get('__triadCheckState') : readDiskState()
    } catch {
      workflowAvailable = false
      warnings.push(memory ? 'Orca 存储读取失败，流程状态暂不可用。' :
        'state.json 无法读取或格式损坏，流程状态暂不可用。请修复后刷新。')
    }
    let live
    try { live = await host.call('agents.list') } catch { /* Warn below. */ }
    if (!Array.isArray(live?.agents)) warnings.push('Orca 代理状态暂不可用。')
    const { activeAgents, agents, liveAgents, totalAgents } = summarizeAgents(live?.agents, focusedWorkspace)
    const { runtimeCounts, ...data } = buildWorkbenchData(state, config, focusedWorkspace, workspaceList,
      { ...effective, agentModels, runningAgentCount: activeAgents, liveAgents: focusedWorkspace ? liveAgents : [] })
    return {
      focusedWorkspace, effective, ...data, syncOrca, agentModels, warnings, workflowAvailable, agents, totalAgents,
      global: config.collaboration?.global ?? profileFromMode(config.defaultWorkspaceMode),
      workspaceOverride: effective.hasWorkspaceOverride ? effective.profile : null,
      runtime: { activeAgents, ...runtimeCounts }
    }
  }

  async function refresh(broadcast = true) {
    const state = await snapshot()
    try {
      await host.call('statusBar.update', {
        id: 'triad-mode', ...formatStatusBar(state.effective, state.focusedWorkspace?.displayName)
      })
    } catch { state.warnings.push('Orca 状态栏暂时无法更新。') }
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
          applyPaths(current)
          restored.workspaces = {
            ...canonicalProfiles(current, previous.workspaces), ...canonicalProfiles(current, disk.workspaces)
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

  async function focus(context: Context, initial = false) {
    const id = context?.workspaceId ?? context?.displayName ?? ''
    let list
    try { list = id ? await host.call('workspace.list') : null }
    catch { if (initial) useMemory('Orca 工作区列表读取失败') }
    if (list) workspaceList = list.workspaces.filter(row => !row.hostId || row.hostId === 'local')
    for (const row of list?.workspaces ?? []) {
      if (!row.hostId || row.hostId === 'local') pendingPaths.set(row.id, workspaceKey(row.path))
    }
    const path = id.split('::').at(-1) ?? id
    if (botName(path) && /[\\/]bots[\\/]/i.test(path)) pendingPaths.set(id, workspaceKey(path))
    if (initial) await restore()
    const switched = active.id !== id
    focused = context
    active = { id, bot: botName(id) ?? botName(context?.displayName) ?? botName(keyFor(loadConfig(), id)) }
    for (const terminal of context?.terminals ?? []) terminals.set(terminal.id, active)
    if (!initial && last && pendingPaths.size) {
      try { await writeConfig() }
      catch (error) {
        orca.log('Workspace paths will sync on the next write. ' + String(error))
      }
    }
    const mappedTarget = loadConfig().workspacePaths[id]
    const target = (mappedTarget && !isShortBotAlias(mappedTarget) ? mappedTarget : undefined) ?? (id || undefined)
    if (switched || target !== focusedPath || agentModels.status === 'idle') {
      focusedPath = target
      void probe()
    }
    await refresh()
  }

  async function change(scope: Scope, requestedKey: string | undefined, value: CollaborationProfile | Mode | null) {
    if (!last) await mirror()
    if (scope !== 'workspace' && scope !== 'global') throw new Error('Invalid scope')
    await writeConfig(current => {
      const key = keyFor(current, active.id)
      const sameBot = active.bot && requestedKey && botFor(current, requestedKey) === active.bot
      if (scope === 'workspace' && (!key || (requestedKey !== undefined && requestedKey !== key && !sameBot))) {
        throw new Error('Select a workspace first or refresh the panel')
      }
      const store = current.collaboration!
      const fallback = scope === 'global' ? store.global : resolve(current, active).profile
      if (value === null) {
        delete store.workspaces[key]
        return
      }
      const profile = isMode(value) ? profileFromMode(value, fallback) : normalizeProfile(value, fallback)
      const mode = deriveMode(profile)
      if (scope === 'global') {
        store.global = profile
        delete store.globalSaved
        current.defaultWorkspaceMode = current.leadBotMode = current.scholarBotMode = mode
      } else {
        store.workspaces[key] = profile
      }
    })
    syncOrca = null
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

  async function readSyncReport(request: Extract<ActionRequest, { action: 'sync-orca' }>) {
    const output = await execute(request)
    if (typeof output.error === 'string') throw new Error(output.error)
    if (output.dryRun !== !request.apply || !Array.isArray(output.bots) || !output.globalDefaultAgent) {
      throw new Error('Invalid sync-orca report')
    }
    const report = output as SyncOrcaPreview
    const seen = new Set<Bot>()
    for (const row of report.bots) {
      if (!bots.includes(row.bot) || seen.has(row.bot) || (request.bot && row.bot !== request.bot)) {
        throw new Error('Invalid sync-orca bot')
      }
      seen.add(row.bot)
    }
    driftChanges(report) // Check agent identities before publishing a preview to the panel.
    return report
  }

  async function syncBots(request: Extract<ActionRequest, { action: 'sync-orca' }>) {
    let fresh
    try {
      fresh = await readSyncReport(request.apply ? { action: 'sync-orca', bot: request.bot, apply: false } : request)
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

  async function runAction(input: unknown) {
    const request = validateActionRequest(input)
    if (request.action !== 'sync-orca') throw new Error('Invalid sync request')
    const output = await syncBots(request)
    return { snapshot: await refresh(), output, message: output.text ?? '已检查同步状态' }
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
    return refresh(broadcast)
  }

  orca.events.on('workspace.changed', ({ context }) => enqueue(() => focus(context)))
  settings.onDidChange(({ key }) => {
    void enqueue(async () => { await mirror(key); await refresh() }).catch(error => orca.log(String(error)))
  })
  panels.handle('triad.models.probe', manualProbe)
  panels.handle('triad.action.run', async input => {
    if (input?.action !== 'probe-models') return enqueue(() => runAction(input))
    validateActionRequest(input)
    const snapshot = await manualProbe({ workspace: input.workspace, force: true })
    return { snapshot, output: snapshot.agentModels, message: snapshot.agentModels.error ?? '已探测模型' }
  })
  // A manual refresh can also discover CLI changes to legacy modes.
  panels.handle('triad.state.get', () => enqueue(() => reload(false)))
  panels.handle('triad.config.save', ({ scope, workspaceKey, profile }) => {
    if (!profile || typeof profile.enabled !== 'boolean') throw new Error('Invalid collaboration profile')
    return enqueue(() => change(scope, workspaceKey, profile))
  })
  panels.handle('triad.workspace.reset', ({ workspaceKey }) => enqueue(() => change('workspace', workspaceKey, null)))
  panels.handle('triad.mode.set', ({ scope, workspaceKey, mode }) => {
    if (!isMode(mode)) throw new Error('Invalid mode')
    return enqueue(() => change(scope, workspaceKey, mode))
  })
  for (const action of ['cycle', ...modes] as const) {
    orca.commands.register('triad.mode.' + action, () => enqueue(async () => {
      const previous = resolve(loadConfig(), active).mode
      const mode = action === 'cycle' ? modes[(modes.indexOf(previous) + 1) % modes.length] : action
      const state = await change('workspace', undefined, mode)
      return 'Triad: ' + state.effective.mode.toUpperCase()
    }))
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
    const target = {
      id,
      bot: botName(event.env?.ORCA_BOT_NAME) ?? botName(id) ?? botName(config.workspacePaths[id]) ??
        (id === known?.id ? known.bot : undefined) ?? (id === active.id ? active.bot : undefined)
    }
    if (event.terminalId && (explicit || event.env)) terminals.set(event.terminalId, target)
    return target
  }

  orca.hooks.on('agent.launch.before', (event, next) => {
    const config = loadConfig()
    const target = terminalTarget(config, event)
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
    const resolved = resolve(config, terminalTarget(config, event))
    const decision = promptPolicy(resolved.mode, event.prompt)
    if (decision?.deny) return { deny: decision.deny }
    // A helper never needs the parent roster or its delegation policy.
    const addendum = /^\[triad-wf role=sub-helper\b/.test(event.prompt) ? null : formatPromptPolicyAddendum(resolved)
    const prompt = decision?.prompt ?? event.prompt
    if (addendum || decision?.prompt) return next({ ...event, prompt: addendum ? prompt + '\n' + addendum : prompt })
  })

  // Register the full API first, even when local files or the workspace host are unavailable.
  let stop: (() => void) | undefined
  stopWatching = () => { disposed = true; stop?.() }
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
