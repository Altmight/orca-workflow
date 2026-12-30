import { normalizeStore, resolveRuntimeCollaboration, type CollaborationProfile, type RoleModelSelection } from '../../plugin/src/collaboration.ts'
import { resolveMode, type Bot, type RuntimeConfig } from '../../plugin/src/policy.ts'
import { botHomeKey, workspaceKey } from '../../plugin/src/runtime.ts'
import { checkBotChain, collectBotIdentities, exactToken, getOuterEnvelope, hostResult, hostRows, orcaCli } from './orca-adapter.ts'

function desiredLeader(profile: CollaborationProfile) {
  return profile.enabled && profile.roles.leader !== 'none' ? profile.roles.leader : null
}

function validateBot(row: Record<string,any>, bot: Bot, agent: string, failure: Error) {
  checkBotChain(row,'write',[bot],agent,failure)
  for (const name of collectBotIdentities(row,failure)) if (name !== bot) throw failure
}

function listedAgent(rows: ReturnType<typeof hostRows>, bot: Bot, failure?: Error) {
  const invalid = failure ?? new Error('Invalid Orca agent for ' + bot)
  const matches = rows.filter(row => collectBotIdentities(row,invalid).has(bot))
  if (matches.length > 1) throw failure ?? new Error('Ambiguous Orca bot: ' + bot)
  if (!matches.length) return null
  const row = matches[0]
  if (!exactToken(row.agent)) throw invalid
  return row.agent
}

function setBotAgent(runCli: typeof orcaCli, bot: Bot, desired: string, selection?: RoleModelSelection) {
  const args = ['bot','set','--bot',bot,'--agent',desired]
  if (selection?.model) args.push('--model', selection.model)
  if (selection?.effort) args.push('--effort', selection.effort)
  const report = runCli(args)
  const result = hostResult(report)
  const failure = new Error('Orca did not confirm bot update for ' + bot)
  for (const layer of new Set([getOuterEnvelope(report) ?? report,result])) {
    validateBot(layer,bot,desired,failure)
  }
  const named = [result.name, result.botName, result.bot, result.bot?.name, result.bot?.botName].includes(bot)
  const assigned = [result.agent, result.bot?.agent].includes(desired)
  if (named && assigned) return

  const rows = hostRows(runCli(['bot','list']), 'bots',[bot])
  if (listedAgent(rows,bot,failure) !== desired) throw failure
}

type SyncOptions = { bot?: Bot; apply?: boolean; expectedCurrent?: string; expectedDesired?: string; expectedModel?: string; expectedEffort?: string }

export function syncOrca(config: RuntimeConfig, options: SyncOptions, runCli = orcaCli, reload = () => config) {
  const {expectedCurrent,expectedDesired} = options
  const guarded = options.expectedModel !== undefined || options.expectedEffort !== undefined || expectedCurrent !== undefined || expectedDesired !== undefined
  if (guarded && (!options.apply || !options.bot || !exactToken(expectedCurrent) || !exactToken(expectedDesired))) {
    throw new Error('Expected both agent IDs for a guarded single-bot apply')
  }
  const targets: Bot[] = options.bot ? [options.bot] : ['lead','scholar']
  // For a guarded write, make the live bot list the final host read before bot set.
  const installedAgents = () => hostRows(runCli(['agent','installed']), 'agents')
  const checkedAgents = guarded ? installedAgents() : undefined
  const live = hostRows(runCli(['bot','list']), 'bots',targets)
  const installed = checkedAgents ?? installedAgents()
  if (guarded) config = reload()
  const selections = new Map<Bot, RoleModelSelection>()
  const bots = targets.map(bot => {
    const { profile, source } = resolveRuntimeCollaboration(config, {
      bot, workspace: bot, mode: resolveMode(config,bot,bot), botHome: botHomeKey(bot), canonicalize: workspaceKey
    })
    if (profile.roleModels?.leader) selections.set(bot, profile.roleModels.leader)
    const desired = desiredLeader(profile)
    const current = listedAgent(live,bot)
    const status = !desired ? 'skipped' : !current ? 'missing' : current === desired ? 'in_sync' : 'drift'
    return { bot, source, current, desired, status, applied: false, ...selections.get(bot) }
  })
  if (guarded) {
    const row = bots[0]
    if (row.status !== 'drift' || row.current !== expectedCurrent || row.desired !== expectedDesired ||
        row.model !== options.expectedModel || row.effort !== options.expectedEffort) {
      throw new Error('Stale sync-orca preview for ' + row.bot + '. Check the agent, model and effort again before applying.')
    }
  }
  const changes = bots.filter(bot => bot.status === 'drift')
  const warning = changes.length ? 'Switching agents clears each changed bot’s previous model and options.' : undefined
  if (options.apply) {
    for (const {desired} of changes) {
      if (!installed.some(agent => agent.id === desired)) throw new Error('Orca agent not installed: ' + desired)
    }
    for (const change of changes) {
      setBotAgent(runCli, change.bot, change.desired!, selections.get(change.bot))
      change.status = 'synced'
      change.applied = true
    }
  }
  const desired = desiredLeader(normalizeStore(config.collaboration, config.defaultWorkspaceMode).global)
  const current = installed.find(agent => agent.default === true)?.id ?? null
  const globalDefaultAgent = {
    current, desired, writable: false,
    status: !desired ? 'skipped' : !current ? 'missing' : current === desired ? 'in_sync' : 'drift',
    detail: 'Orca has no public plugin or CLI write API for the global/new-tab default agent. Use Orca Settings.'
  }
  return {
    dryRun: !options.apply,
    cliDispatch: {status:'synced', via:'runtime-config.json'},
    pluginHooks: {status:'synced', via:'Triad Workflow plugin hooks, status bar and settings'},
    bots, globalDefaultAgent, warning,
    text: [options.apply ? 'Apply' : 'Dry run', ...bots.map(b => b.bot + ' ' + b.status +
      ' (' + (b.current ?? 'missing') + ' -> ' + (b.desired ?? 'none') + ')'),
      'Global default ' + globalDefaultAgent.status + ' (read-only, use Orca Settings)', warning].filter(Boolean).join(' | ')
  }
}
