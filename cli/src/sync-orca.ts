import { collaborators, normalizeStore, resolveRuntimeCollaboration, type CollaborationProfile, type RoleModelSelection } from '../../plugin/src/collaboration.ts'
import { resolveMode, type Bot, type RuntimeConfig } from '../../plugin/src/policy.ts'
import { discoverBotHome, scopePath } from './bot-homes.ts'
import { botHomeKey, workspaceKey } from '../../plugin/src/runtime.ts'
import { botChain, checkBotChain, collectBotIdentities, exactToken, getOuterEnvelope, hostResult, hostRows, orcaCli } from './orca-adapter.ts'
import { catalogDiagnostic, probeModels } from './models.ts'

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

// Profile lookup has a preferred path for legacy aliases. That preference
// cannot authorize a write: every mapping claiming this home must agree, and
// a formerly matching opaque ID must not silently disappear between reads.
function syncTarget(config: RuntimeConfig, bot: Bot, options: SyncOptions, previous?: string) {
  const stale = new Error('Stale sync-orca preview for ' + bot + '. 工作区映射已变化或不明确，请刷新后核对。')
  const {home,conflict,invalidMapping,aliases} = discoverBotHome(config,bot)
  if (conflict || invalidMapping) throw stale
  const workspace = workspaceKey(home || botHomeKey(bot))
  const expected = options.expectedWorkspaceId, canonical = scopePath(workspace)
  if ((options.expectedHome && scopePath(options.expectedHome) !== canonical) ||
      (expected && (!Object.hasOwn(config.workspacePaths,expected) ||
        scopePath(config.workspacePaths[expected]) !== canonical))) throw stale
  // A legacy short mapping may point inside the home. Prefer the actual
  // root profile, just like the worker's canonical profile migration.
  if (home && Object.hasOwn(config.workspacePaths,bot)) {
    config = {...config,workspacePaths:{...config.workspacePaths,[bot]:workspace}}
  }
  const {profile,source} = resolveRuntimeCollaboration(config, {
    bot, workspace:bot, mode:resolveMode(config,bot,bot), botHome:workspace, canonicalize:workspaceKey
  })
  const desired = desiredLeader(profile), selection = profile.roleModels?.leader
  const signature = JSON.stringify([canonical,aliases.sort(),desired,selection?.model,selection?.effort])
  if (previous && previous !== signature) throw stale
  return {bot,workspace,signature,source,desired,selection}
}

// Bot defaults are a replacement, not a patch. An omitted option would keep a
// stale value on same-agent saves. Bind effort-only choices to a real model.
function replacement(workspace: string, options: SyncOptions, runCli: typeof orcaCli) {
  const agent = collaborators.find(id => id === options.expectedDesired)
  if (!agent) throw new Error('Invalid leader agent')
  const catalog = probeModels(agent,workspace,runCli).agents[agent]
  const diagnostic = catalogDiagnostic(agent,catalog)
  if (diagnostic) throw new Error(diagnostic)
  const {expectedModel:model,expectedEffort:effort} = options
  const defaults = catalog.models.filter(m => m.isDefault)
  const entry = model ? catalog.models.find(m => m.id === model) : defaults.length === 1 ? defaults[0] : undefined
  if (model === 'default' || (model && !entry) || (effort && (!entry || effort === 'default' ||
      !entry.efforts.some(e => e.value === effort)))) throw new Error('Invalid leader model or effort for ' + agent)
  return {model: model ?? (effort ? entry!.id : 'default'), effort: effort ?? 'default'}
}

function setBotAgent(runCli: typeof orcaCli, bot: Bot, desired: string, selection?: RoleModelSelection, replace = false) {
  const args = ['bot','set','--bot',bot,'--agent',desired]
  if (selection?.model) args.push('--model', selection.model)
  if (selection?.effort) args.push('--effort', selection.effort)
  const report = runCli(args)
  const result = hostResult(report)
  const failure = new Error('Orca did not confirm bot update for ' + bot)
  function checkOptions(row: Record<string,any>) {
    const reported = new Set<string>()
    for (const node of botChain(row,failure)) {
      for (const key of ['model','effort'] as const) {
        for (const field of [key,key === 'model' ? 'defaultModel' : 'defaultEffort']) {
          if (!Object.hasOwn(node,field)) continue
          if ((node[field] ?? 'default') !== selection?.[key]) throw failure
          reported.add(key)
        }
      }
    }
    return reported.size === 2
  }
  for (const layer of new Set([getOuterEnvelope(report) ?? report,result])) {
    validateBot(layer,bot,desired,failure)
    if (replace) checkOptions(layer)
  }
  const named = [result.name, result.botName, result.bot, result.bot?.name, result.bot?.botName].includes(bot)
  const assigned = [result.agent, result.bot?.agent].includes(desired)
  if (!replace && named && assigned) return
  // A same-agent list result alone cannot prove the host accepted a write.
  if (replace && !(named && assigned) && ![result,getOuterEnvelope(report) ?? report].some(row =>
    row.ok === true || row.success === true || row.updated === true || row.applied === true)) throw failure

  const rows = hostRows(runCli(['bot','list']), 'bots',[bot])
  if (listedAgent(rows,bot,failure) !== desired) throw failure
  if (replace) {
    const listed = rows.find(row => collectBotIdentities(row,failure).has(bot))!
    return checkOptions(listed) ? 'verified' : 'unavailable'
  }
}

type SyncOptions = {
  bot?: Bot; apply?: boolean; leaderOptions?: boolean; expectedCurrent?: string; expectedDesired?: string
  expectedModel?: string; expectedEffort?: string; expectedHome?: string; expectedWorkspaceId?: string
}

export function syncOrca(config: RuntimeConfig, options: SyncOptions, runCli = orcaCli, reload = () => config) {
  const {expectedCurrent,expectedDesired} = options
  const guarded = options.leaderOptions || options.expectedHome !== undefined || options.expectedWorkspaceId !== undefined ||
    options.expectedModel !== undefined || options.expectedEffort !== undefined || expectedCurrent !== undefined || expectedDesired !== undefined
  if (guarded && (!options.apply || !options.bot || !exactToken(expectedCurrent) || !exactToken(expectedDesired))) {
    throw new Error('Expected both agent IDs for a guarded single-bot apply')
  }
  const targets: Bot[] = options.bot ? [options.bot] : ['lead','scholar']
  // Scope applies to previews and manual sync too. Validate the whole batch
  // before the first write, then recheck after each external operation that
  // could otherwise leave a stale success or authorize the next Bot.
  const plans = targets.map(bot => syncTarget(config,bot,options))
  function recheck() {
    config = reload()
    for (const plan of plans) syncTarget(config,plan.bot,options,plan.signature)
  }
  // For a guarded write, make the live bot list the final host read before bot set.
  const installedAgents = () => hostRows(runCli(['agent','installed']), 'agents')
  const checkedAgents = guarded ? installedAgents() : undefined
  const replace = options.leaderOptions ? replacement(plans[0].workspace,options,runCli) : undefined
  const live = hostRows(runCli(['bot','list']), 'bots',targets)
  const installed = checkedAgents ?? installedAgents()
  recheck()
  const bots = plans.map(({bot,source,desired,selection}) => {
    const current = listedAgent(live,bot)
    const status = !desired ? 'skipped' : !current ? 'missing' : current === desired ? 'in_sync' : 'drift'
    return { bot, source, current, desired, status, applied: false, ...selection }
  })
  if (guarded) {
    const row = bots[0]
    if ((row.status !== 'drift' && !(replace && row.status === 'in_sync')) ||
        row.current !== expectedCurrent || row.desired !== expectedDesired ||
        row.model !== options.expectedModel || row.effort !== options.expectedEffort) {
      throw new Error('Stale sync-orca preview for ' + row.bot + '. Check the agent, model and effort again before applying.')
    }
  }
  const changes = bots.filter(bot => replace || bot.status === 'drift')
  const warning = replace ? 'Replaces both leader options. Agent readback alone cannot verify model or effort.' :
    changes.length ? 'Switching agents clears each changed bot’s previous model and options.' : undefined
  if (options.apply) {
    for (const {desired} of changes) {
      if (!installed.some(agent => agent.id === desired)) throw new Error('Orca agent not installed: ' + desired)
    }
    for (const change of changes) {
      const optionsReadback = setBotAgent(runCli, change.bot, change.desired!, replace ?? change, !!replace)
      try { recheck() }
      catch (error) {
        throw new Error(change.bot + ' 已提交，工作区或配置无法确认，请核对 Bot 后再重试。' + String(error))
      }
      if (replace) Object.assign(change,{optionsReadback,appliedModel:replace.model})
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
