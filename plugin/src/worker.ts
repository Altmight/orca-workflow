import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { botName, fromSettings, isMode, modes, promptPolicy, taggedLaunch, type Bot, type RuntimeConfig } from './policy.ts'
import { loadConfig as loadRuntime, readJson, runtimePaths, updateConfig, workspaceKey as canonicalPath } from './runtime.ts'
import {
  deriveMode, formatPromptPolicyAddendum, formatStatusBar, normalizeProfile, normalizeStore, profileFromMode,
  resolveCollaboration, type CollaborationProfile, type CollaborationStore, type Mode
} from './collaboration.ts'
import type { PanelStateSnapshot, Scope } from './protocol'

type Context = PluginEvents['workspace.changed']['context']
type Target = { id: string; bot?: Bot }
// Until the first global save, lead and scholar still inherit their own Settings defaults.
type Store = CollaborationStore & { globalSaved?: false }
type Config = RuntimeConfig & { collaboration?: Store }
type ModeMaps = Pick<RuntimeConfig, 'workspaceModes' | 'botOverrides'>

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

function runtimeCounts() {
  const { tasks } = readJson<{ tasks: Record<string, { status: string; role?: string }> }>(
    runtimePaths().state, { tasks: {} })
  const rows = Object.values(tasks)
  const active = rows.filter(t => t.status === 'active')
  return {
    activeTasks: active.length,
    pendingReviews: active.filter(t => t.role === 'review').length,
    frozen: rows.filter(t => t.status === 'FROZEN').length
  }
}

export default async function activate(orca: OrcaWorkerApi) {
  const { host, storage, settings, panels } = orca
  // Orca activates the real worker when rendering panel.check.ts scenarios.
  let memory: Config | null = await storage.get('__triadCheckMemoryOnly') === true ? fromSettings() : null
  const workspaceKey = memory ? (path: string) => path : canonicalPath
  const taskCounts = memory ? () => ({ activeTasks: 0, pendingReviews: 0, frozen: 0 }) : runtimeCounts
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
    const fallbackMode = bot ? config[bot === 'lead' ? 'leadBotMode' : 'scholarBotMode'] : config.defaultWorkspaceMode
    const store: Store = config.collaboration ?? normalizeStore(null, fallbackMode)
    return resolveCollaboration({
      store: bot && store.globalSaved === false ? { ...store, global: profileFromMode(fallbackMode) } : store,
      workspaceKey: key, fallbackMode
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
    const { activeTasks, pendingReviews } = taskCounts()
    const { agents } = await host.call('agents.list').catch(() => ({ agents: [] }))
    return {
      focusedWorkspace: focused ? {
        workspaceId: active.id, displayName: focused.displayName, branch: focused.branch,
        key: keyFor(config, active.id), path: config.workspacePaths[active.id] ?? null, bot: active.bot ?? null
      } : null,
      global: config.collaboration?.global ?? profileFromMode(config.defaultWorkspaceMode),
      workspaceOverride: effective.hasWorkspaceOverride ? effective.profile : null,
      effective,
      runtime: { activeAgents: agents.filter(agent => agent.state !== 'done').length, activeTasks, pendingReviews }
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
        const restored: Store = normalizeStore(input, defaults.defaultWorkspaceMode)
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
  }

  async function focus(context: Context) {
    const id = context?.workspaceId ?? context?.displayName ?? ''
    const list = id ? await host.call('workspace.list').catch(() => null) : null
    for (const row of list?.workspaces ?? []) {
      if (!row.hostId || row.hostId === 'local') pendingPaths.set(row.id, workspaceKey(row.path))
    }
    const path = id.split('::').at(-1) ?? id
    if (botName(path) && /[\\/]bots[\\/]/i.test(path)) pendingPaths.set(id, workspaceKey(path))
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
    return refresh()
  }

  await mirror()
  await focus(await host.call('workspace.readContext').catch(() => null))
  orca.events.on('workspace.changed', ({ context }) => enqueue(() => focus(context)))
  settings.onDidChange(({ key }) => {
    void enqueue(async () => { await mirror(key); await refresh() }).catch(error => orca.log(String(error)))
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
    const { activeTasks, frozen } = taskCounts()
    const { agents } = await host.call('agents.list')
    const body = formatStatusBar(resolve(loadConfig(), active)).text + ' | active ' + activeTasks +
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
    const { mode } = resolve(config, target)
    if (mode === 'duo' && event.agent === 'codex' && taggedLaunch(event.command, event.env)) {
      return { deny: 'DUO orchestration requires a dsh worker. Switch to TEAM for Codex.' }
    }
    if (event.terminalId) terminals.set(event.terminalId, target)
    // Orca reserves ORCA_* in hook env. Pass a portable alias and the opaque
    // workspace identity, avoiding injection of local paths into WSL/SSH.
    return next({ ...event, env: { ...event.env, TRIAD_WF_MODE: mode, TRIAD_WF_WORKSPACE: id } })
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
