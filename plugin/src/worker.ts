import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { botName, fromSettings, isMode, modes, promptPolicy, resolveMode, taggedLaunch, type Bot, type RuntimeConfig as Config } from './policy.ts'
import { loadConfig as loadRuntime, readJson, runtimePaths, updateConfig, workspaceKey as canonicalPath } from './runtime.ts'
import {
  deriveMode, formatPromptPolicyAddendum, formatStatusBar, normalizeProfile, normalizeStore, profileFromMode,
  resolveRuntimeCollaboration, type CollaborationProfile, type CollaborationStore, type Mode
} from './collaboration.ts'
import { watch } from 'node:fs'
import { buildWorkbenchData, driftChanges, validateActionRequest, type WorkspaceList } from './workbench.ts'
import { readAgentModels, simulatedModels } from './models.ts'
import { runCli, simulate, type Runner } from './actions.ts'
import type { ActionRequest, PanelStateSnapshot, Scope, AgentModelsState, SyncOrcaPreview } from './protocol'

type Context = PluginEvents['workspace.changed']['context']
type Target = { id: string; bot?: Bot }
type ModeMaps = Pick<Config, 'workspaceModes' | 'botOverrides'>

function busyLock(error: unknown) {
  return error instanceof Error && error.message.startsWith('Busy lock:')
}

async function writeRuntime(change: (config: Config) => void): Promise<Config> {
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
  stopWatching?.()
  stopWatching = undefined
}

function watchRuntime(invalidate: (file: string | null) => void, refresh: () => Promise<unknown>,
  log: (message: string) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const watcher = watch(runtimePaths().home, (_, file) => {
      if (file && file !== 'state.json' && file !== 'runtime-config.json') return
      invalidate(file)
      clearTimeout(timer)
      timer = setTimeout(() => void refresh().catch(error => log(String(error))), 150)
    })
    const stop = () => { clearTimeout(timer); watcher.close() }
    watcher.on('error', error => { stop(); log(String(error)) })
    watcher.unref()
    return stop
  } catch (error) {
    log('Automatic refresh unavailable. ' + String(error))
  }
}

export default async function activate(orca: OrcaWorkerApi) {
  await activateWorker(orca, runCli)
}

export async function activateWorker(orca: OrcaWorkerApi, runner: Runner) {
  deactivate() // A reactivation in the same process replaces the previous subscription.
  const { host, storage, settings, panels } = orca
  // Orca activates the real worker when rendering panel.check.ts scenarios.
  let memory: Config | null = await storage.get('__triadCheckMemoryOnly') === true ? fromSettings() : null
  const workspaceKey = memory ? (path: string) => path : canonicalPath
  const execute = memory ? simulate : runner
  const readState = () => memory ? storage.get('__triadCheckState') : readJson(runtimePaths().state, {})
  let workspaceList: WorkspaceList = []
  let syncOrca: SyncOrcaPreview | null = null
  let agentModels: AgentModelsState = memory
    ? { status: 'ready', ...readAgentModels(simulatedModels()) } : { status: 'idle', agents: {} }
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

  function botFor(config: Config, key: string) {
    return botName(key) ?? botName(config.workspacePaths[key]) ??
      bots.find(bot => config.workspacePaths[bot] === key) ??
      (active.id === key ? active.bot : undefined)
  }

  function keyFor(config: Config, id: string) {
    const path = config.workspacePaths[id] ?? workspaceKey(id.split('::').at(-1) || id)
    const bot = botFor(config, id) ?? botName(path)
    return bot ? config.workspacePaths[bot] ?? bot : path
  }

  function applyPaths(config: Config) {
    const paths = config.workspacePaths
    for (const [id, path] of pendingPaths) {
      paths[id] = path
      const bot = botName(path) ?? botName(id)
      if (bot) paths[bot] = path
    }
    // Use one physical key per bot once a canonical path is known. Retain
    // the short name as a lookup in workspacePaths, never as a second override.
    for (const path of [...Object.values(paths), ...Object.keys(config.collaboration?.workspaces ?? {}),
                        ...Object.keys(config.workspaceModes)]) {
      const bot = botName(path)
      if (bot && /[\\/]bots[\\/]/i.test(path)) paths[bot] ??= workspaceKey(path)
    }
  }

  // The CLI updates only mode fields. After a restart the structured disk
  // profiles still describe the last mirrored modes. Unmatched legacy aliases
  // have no such baseline and must not override a restored profile.
  function diskBaseline(config: Config): ModeMaps | undefined {
    if (!config.collaboration || memory) return
    const workspaceModes = { ...config.workspaceModes }
    const botOverrides = { ...config.botOverrides }
    const store = normalizeStore(config.collaboration, config.defaultWorkspaceMode)
    for (const [key, profile] of Object.entries(store.workspaces)) {
      const bot = botFor(config, key)
      const mode = deriveMode(profile)
      // Unconditionally record the last mirrored state so deleting both CLI
      // mode entries still reads as a deletion instead of disappearing.
      workspaceModes[key] = mode
      if (bot) botOverrides[bot] = mode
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
    for (const [key, mode] of Object.entries(config.workspaceModes)) {
      if (!isMode(mode) || botFor(config, key)) continue
      if (mode !== baseline.workspaceModes[key]) edits.set(keyFor(config, key), mode)
    }
    for (const bot of bots) {
      const key = keyFor(config, bot)
      const disk = config.botOverrides[bot]
      const before = baseline.botOverrides[bot]
      const changedAliases: Mode[] = []
      for (const [alias, mode] of Object.entries(config.workspaceModes)) {
        if (!isMode(mode) || botFor(config, alias) !== bot) continue
        if (mode !== baseline.workspaceModes[alias]) changedAliases.push(mode)
      }
      if (disk !== before) {
        // A direct --bot edit wins if both CLI maps changed for the same bot.
        if (isMode(disk)) edits.set(key, disk)
        else if (changedAliases.length && !locked) for (const mode of changedAliases) edits.set(key, mode)
        else edits.set(key, undefined)
      } else if (changedAliases.length && !locked) {
        // Propagate alias-only edits only when the mirror can persist them.
        // While locked, botOverrides remains the authoritative CLI mode.
        for (const mode of changedAliases) edits.set(key, mode)
      }
    }
    return edits
  }

  function reconcile(config: Config, baseline = last, legacy?: unknown, locked = false) {
    applyPaths(config)
    const edits = externalEdits(config, baseline, locked)
    const store = config.collaboration ??= normalizeStore(null, config.defaultWorkspaceMode)
    const profiles: CollaborationStore['workspaces'] = Object.create(null)
    for (const [alias, profile] of Object.entries(store.workspaces)) {
      const key = keyFor(config, alias)
      if (alias === key || !profiles[key]) profiles[key] = profile
    }
    // Only initial restoration imports legacy data wholesale. Later reads
    // adopt just the changed keys, including deletions, from the CLI.
    if (!last) {
      for (const [bot, mode] of Object.entries(config.botOverrides)) {
        if (isMode(mode)) profiles[keyFor(config, bot)] ??= profileFromMode(mode, store.global)
      }
      for (const [alias, mode] of Object.entries(config.workspaceModes)) {
        if (isMode(mode)) profiles[keyFor(config, alias)] ??= profileFromMode(mode, store.global)
      }
      // Storage's legacy mode map is only a lowest-priority fallback for keys
      // not already restored, present in the disk baseline, or externally edited.
      if (legacy && typeof legacy === 'object') {
        for (const [alias, mode] of Object.entries(legacy)) {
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
    }
    for (const [key, mode] of edits) {
      if (mode === undefined) delete profiles[key]
      else profiles[key] = profileFromMode(mode, profiles[key] ?? store.global)
    }
    // While a locked read cannot propagate workspaceModes into botOverrides,
    // a live bot override is the exact mode the CLI resolves for that bot.
    if (locked) {
      for (const bot of bots) {
        const mode = config.botOverrides[bot]
        if (!isMode(mode)) continue
        const key = keyFor(config, bot)
        profiles[key] = profileFromMode(mode, profiles[key] ?? store.global)
      }
    }
    store.workspaces = profiles
    return edits.size > 0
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
    const config: Config = memory ? structuredClone(memory) : loadRuntime()
    const edited = reconcile(config, last, undefined, locked)
    syncModes(config)
    return { config, edited }
  }

  function loadConfig() {
    // Read-only consumers resolve the same CLI-effective mode as the disk: an
    // uncommitted canonical workspaceModes edit cannot override a live bot override.
    return readCurrent(true).config
  }

  async function writeConfig(change?: (config: Config) => void, legacy?: unknown) {
    const edit = (current: Config) => {
      // Re-read edits under the runtime lock, before any explicit panel edit.
      const baseline = last ?? diskBaseline(current)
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
    pendingPaths.clear()
    last = { workspaceModes: config.workspaceModes, botOverrides: config.botOverrides }
    await persist(config)
    return config
  }

  function resolve(config: Config, target: Target) {
    const key = keyFor(config, target.bot ?? target.id)
    const bot = target.bot ?? botName(key)
    return resolveRuntimeCollaboration(config, {
      workspace: key, workspaceId: target.id, bot, mode: resolveMode(config, key, bot)
    })
  }

  // Keep asynchronous storage writes and broadcasts in the same order as the locked file edits.
  let pending = Promise.resolve()
  function enqueue<T>(action: () => Promise<T>) {
    const result = pending.then(action)
    pending = result.then(() => {}, () => {})
    return result
  }

  async function snapshot(): Promise<PanelStateSnapshot> {
    let { config, edited } = readCurrent()
    if (edited) {
      try { config = await writeConfig() }
      catch (error) {
        if (!busyLock(error)) throw error
        config = readCurrent(true).config
        orca.log('CLI mode changes will sync on the next refresh. ' + String(error))
      }
    }
    const effective = resolve(config, active)
    const focusedWorkspace = focused ? {
      workspaceId: active.id, displayName: focused.displayName, branch: focused.branch,
      key: keyFor(config, active.id), path: config.workspacePaths[active.id] ?? null, bot: active.bot ?? null
    } : null
    const { runtimeCounts, ...data } = buildWorkbenchData(await readState(), config, focusedWorkspace, workspaceList)
    const { agents } = await host.call('agents.list').catch(() => ({ agents: [] }))
    return {
      focusedWorkspace, effective, ...data, syncOrca, agentModels,
      global: config.collaboration?.global ?? profileFromMode(config.defaultWorkspaceMode),
      workspaceOverride: effective.hasWorkspaceOverride ? effective.profile : null,
      runtime: { activeAgents: agents.filter(agent => agent.state !== 'done').length, ...runtimeCounts }
    }
  }

  async function refresh(broadcast = true) {
    const state = await snapshot()
    await host.call('statusBar.update', {
      id: 'triad-mode', ...formatStatusBar(state.effective, state.focusedWorkspace?.displayName)
    })
    if (broadcast) panels.post('triad.state.changed', state)
    return state
  }

  async function persist(config: Config) {
    if (config.collaboration) await storage.set('collaborationConfig', config.collaboration)
    await storage.set('workspaceModes', config.workspaceModes)
  }

  async function mirror(changed?: string) {
    const defaults = fromSettings(await settings.get())
    const saved = last ? null : await storage.get('collaborationConfig')
    const legacy = last ? null : await storage.get('workspaceModes')
    await writeConfig(current => {
      if (!last) {
        const input = saved ?? current.collaboration
        const restored = normalizeStore(input, defaults.defaultWorkspaceMode)
        if (saved && current.collaboration) {
          const previous = normalizeStore(current.collaboration, defaults.defaultWorkspaceMode)
          restored.workspaces = { ...previous.workspaces, ...restored.workspaces }
        }
        if (!input || (typeof input === 'object' && 'globalSaved' in input && input.globalSaved === false)) {
          restored.globalSaved = false
        }
        current.collaboration = restored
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
    syncOrca = null
  }

  async function focus(context: Context) {
    const id = context?.workspaceId ?? context?.displayName ?? ''
    const list = id ? await host.call('workspace.list').catch(() => null) : null
    if (list) workspaceList = list.workspaces.filter(row => !row.hostId || row.hostId === 'local')
    for (const row of list?.workspaces ?? []) {
      if (!row.hostId || row.hostId === 'local') pendingPaths.set(row.id, workspaceKey(row.path))
    }
    const path = id.split('::').at(-1) ?? id
    if (botName(path) && /[\\/]bots[\\/]/i.test(path)) pendingPaths.set(id, workspaceKey(path))
    const switched = active.id !== id
    focused = context
    active = { id, bot: botName(id) ?? botName(context?.displayName) ?? botName(keyFor(loadConfig(), id)) }
    for (const terminal of context?.terminals ?? []) terminals.set(terminal.id, active)
    if (pendingPaths.size) {
      try { await writeConfig() }
      catch (error) {
        if (!busyLock(error)) throw error
        orca.log('Workspace paths will sync on the next write. ' + String(error))
      }
    }
    const target = loadConfig().workspacePaths[id] ?? (id || undefined)
    if (switched || target !== focusedPath || agentModels.status === 'idle') {
      focusedPath = target
      void probe()
    }
    await refresh()
  }

  async function change(scope: Scope, requestedKey: string | undefined, value: CollaborationProfile | Mode | null) {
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
    if (!request.apply) {
      syncOrca = await readSyncReport(request)
      return syncOrca
    }
    const expected = request.expectedChanges
    const fresh = await readSyncReport({ action: 'sync-orca', bot: request.bot, apply: false })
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
            row.current !== change.current || row.desired !== change.desired) {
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
    const output: Record<string, unknown> = request.action === 'sync-orca'
      ? await syncBots(request) : await execute(request)
    if (typeof output.error === 'string') throw new Error(output.error)
    if (request.action === 'sync' && Array.isArray(output.errors) && output.errors.length) {
      await refresh()
      throw new Error('部分调研任务同步失败 · ' + output.errors.slice(0, 3).join(' / '))
    }
    let message = typeof output.text === 'string' ? output.text : request.action + ' 已完成'
    if (request.action === 'authorize-rework') {
      message = output.orcaGateResolved === true ? '已批准返工并同步解除 Orca 门禁'
        : output.orcaGateResolved === false ? '本地返工已批准，但 Orca 门禁未同步解除: ' +
          (typeof output.orcaGateError === 'string' && output.orcaGateError.trim() || '未收到解除确认')
        : '已批准返工'
    }
    return { snapshot: await refresh(), output, message }
  }

  await mirror()
  await focus(await host.call('workspace.readContext').catch(() => null))
  const stop = memory ? undefined : watchRuntime(file => {
    // Invalidate every event, even when changes to both files share one debounce window.
    void enqueue(async () => {
      if (!file || file === 'runtime-config.json') syncOrca = null
    })
  }, () => enqueue(() => refresh(true)), message => orca.log(message))
  stopWatching = () => { disposed = true; stop?.() }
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
  panels.handle('triad.state.get', () => enqueue(() => refresh(false)))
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
    const config = loadConfig()
    const { activeTasks, frozenLocks: frozen } = buildWorkbenchData(await readState(), config, null).runtimeCounts
    const { agents } = await host.call('agents.list')
    const body = formatStatusBar(resolve(config, active)).text + ' | active ' + activeTasks +
      ' | frozen ' + frozen + ' | agents ' + agents.length
    await host.call('notifications.show', { title: 'Triad Workflow', body })
    return body
  })

  orca.hooks.on('agent.launch.before', (event, next) => {
    const id = event.workspaceId ?? active.id
    const config = loadConfig()
    const target = {
      id,
      bot: botName(event.env.ORCA_BOT_NAME) ?? botName(id) ?? botName(config.workspacePaths[id]) ??
        (id === active.id ? active.bot : undefined)
    }
    const { mode, profile } = resolve(config, target)
    if (mode === 'duo' && event.agent === 'codex' && taggedLaunch(event.command, event.env)) {
      return { deny: 'DUO orchestration requires a dsh worker. Switch to TEAM for Codex.' }
    }
    if (event.terminalId) terminals.set(event.terminalId, target)
    // Orca reserves ORCA_* in hook env. Pass a portable alias and the opaque
    // workspace identity, avoiding injection of local paths into WSL/SSH.
    return next({ ...event, env: {
      ...event.env, TRIAD_WF_MODE: mode, TRIAD_WF_WORKSPACE: id,
      TRIAD_WF_LEADER: profile.roles.leader, TRIAD_WF_COLLABORATORS: profile.collaborators.join(',')
    } })
  })
  orca.hooks.on('agent.prompt.before', (event, next) => {
    if (event.inputKind !== 'orchestration') return
    const resolved = resolve(loadConfig(), terminals.get(event.terminalId) ?? active)
    const decision = promptPolicy(resolved.mode, event.prompt)
    if (decision?.deny) return { deny: decision.deny }
    const addendum = formatPromptPolicyAddendum(resolved)
    const prompt = decision?.prompt ?? event.prompt
    if (addendum || decision?.prompt) return next({ ...event, prompt: addendum ? prompt + '\n' + addendum : prompt })
  })
}
