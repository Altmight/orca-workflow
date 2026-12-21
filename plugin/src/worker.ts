import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import { botName, fromSettings, isMode, modes, promptPolicy, resolveMode, taggedLaunch, type Bot } from './policy.ts'
import { loadConfig, readJson, runtimePaths, updateConfig, workspaceKey } from './runtime.ts'

type Context = PluginEvents['workspace.changed']['context']
type Target = { id: string; bot?: Bot }

export default async function activate(orca: OrcaWorkerApi) {
  const { host, storage, settings } = orca
  let active: Target = { id: '' }
  const terminals = new Map<string, Target>()
  const modeOf = (target: Target) => {
    const config = loadConfig()
    const path = target.id.split('::').at(-1)
    const id = path && path !== target.id && !config.workspacePaths[target.id] &&
      !config.workspaceModes[target.id] ? workspaceKey(path) : target.id
    const resolvedBot = target.bot ?? botName(config.workspacePaths[target.id]) ?? botName(id)
    return resolveMode(config, id, resolvedBot)
  }
  const label = () => 'Triad: ' + modeOf(active).toUpperCase()
  async function refresh() {
    await host.call('statusBar.update', { id: 'triad-mode', text: label() })
  }

  async function mirror(changed?: string) {
    const defaults = fromSettings(await settings.get())
    const saved = await storage.get('workspaceModes')
    updateConfig(config => {
      const { workspaceModes, workspacePaths, botOverrides } = config
      if (saved && typeof saved === 'object') {
        for (const [key, mode] of Object.entries(saved)) {
          if (isMode(mode) && !Object.hasOwn(workspaceModes, key)) workspaceModes[key] = mode
        }
      }
      if (changed === 'leadBotMode') delete botOverrides.lead
      if (changed === 'scholarBotMode') delete botOverrides.scholar
      Object.assign(config, defaults, { workspaceModes, workspacePaths, botOverrides })
    })
  }

  async function focus(context: Context) {
    const id = context?.workspaceId ?? context?.displayName ?? ''
    active = { id, bot: botName(id) ?? botName(context?.displayName) }
    for (const terminal of context?.terminals ?? []) terminals.set(terminal.id, active)
    if (id) {
      const list = await host.call('workspace.list').catch(() => null)
      if (list?.workspaces) updateConfig(config => {
        for (const row of list.workspaces) {
          if (row.hostId && row.hostId !== 'local') continue
          const key = workspaceKey(row.path)
          config.workspacePaths[row.id] = key
          if (isMode(config.workspaceModes[row.id])) {
            config.workspaceModes[key] = config.workspaceModes[row.id]
            delete config.workspaceModes[row.id]
          }
        }
      })
      active.bot ??= botName(loadConfig().workspacePaths[id])
    }
    await refresh()
  }

  await mirror()
  await focus(await host.call('workspace.readContext').catch(() => null))
  orca.events.on('workspace.changed', ({ context }) => focus(context))
  settings.onDidChange(({ key }) => {
    void mirror(key).then(refresh).catch(error => orca.log(String(error)))
  })
  for (const action of ['cycle', ...modes] as const) {
    orca.commands.register('triad.mode.' + action, async () => {
      const { id, bot } = active
      if (!id) throw new Error('Select a workspace first')
      const mode = action === 'cycle' ? modes[(modes.indexOf(modeOf(active)) + 1) % modes.length] : action
      const config = updateConfig(current => {
        if (bot) current.botOverrides[bot] = mode
        else current.workspaceModes[current.workspacePaths[id] ?? id] = mode
      })
      await storage.set('workspaceModes', config.workspaceModes)
      await refresh()
      return label()
    })
  }
  orca.commands.register('triad.status', async () => {
    const {tasks} = readJson<{tasks: Record<string, {status: string}>}>(runtimePaths().state, {tasks: {}})
    const agents = await host.call('agents.list')
    const rows = Object.values(tasks)
    const body = label() + ' | active ' + rows.filter(t => t.status === 'active').length +
      ' | frozen ' + rows.filter(t => t.status === 'FROZEN').length + ' | agents ' + agents.agents.length
    await host.call('notifications.show', { title: 'Triad Workflow', body })
    return body
  })

  orca.hooks.on('agent.launch.before', (event, next) => {
    const id = event.workspaceId ?? active.id
    const mapped = loadConfig().workspacePaths[id]
    const target = {
      id,
      bot: botName(event.env.ORCA_BOT_NAME) ?? botName(id) ?? botName(mapped) ?? (id === active.id ? active.bot : undefined)
    }
    const mode = modeOf(target)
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
    const decision = promptPolicy(modeOf(terminals.get(event.terminalId) ?? active), event.prompt)
    if (decision?.deny) return { deny: decision.deny }
    if (decision?.prompt) return next({ ...event, prompt: decision.prompt })
  })
}
