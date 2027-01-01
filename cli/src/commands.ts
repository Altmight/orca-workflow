import { join } from 'node:path'
import { botName, findWorkspaceKey, isMode, isShortBotAlias, resolveMode, resolveTargetBot, workspaceAliasRank, type Bot, type RuntimeConfig } from '../../plugin/src/policy.ts'
import { botHomeKey, botWorkspacePath, isMap, loadConfig, locked, updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import {
  deriveMode, isInternalSubagentPolicy, normalizeStore, profileFromMode,
  resolveRuntimeCollaboration, type RuntimeContext
} from '../../plugin/src/collaboration.ts'
import { taskBot } from '../../plugin/src/hierarchy.ts'
import { scopedTreeMetadata, statusTree } from './status-tree.ts'
import type { State } from './state.ts'
import { recipeCatalog } from './recipes.ts'
import { probeModels } from './models.ts'
import { syncOrca } from './sync-orca.ts'
import { discoverBotHome, scopePath } from './bot-homes.ts'
import { parse } from './arguments.ts'
import { checkHandoff } from './handoff.ts'
import { dispatch } from './dispatch.ts'
import { dispatchHelper, helperDiff, recordHelperResult, retireHelpers, settleHelper, syncHelpers } from './sub-helper.ts'
import { resume } from './resume.ts'
import { advance, type Timing } from './advance.ts'
import { autopilot } from './autopilot.ts'
import { checkWorkerIdentity, orca, orcaCli, recoveryHints, recoveryVeto, researchSettlement, showWorker, type Adapter } from './orca-adapter.ts'
import { checkCandidates, checkSettledChildren, inspectStop, recoverTask, retirementScope, showTrackedWorker } from './recovery.ts'
import { assertNoHelperWriter, assertWorkerLease, atomicWrite, available, checkFrozen, clearReservation, failReservation, inWorkspace, isFrozen, previewState, reconcile, release, reserve, task, transaction, type Task } from './state.ts'
import { authorize, manualRework } from './rework.ts'
import { accept, finish, recordVerdict } from './review.ts'
import { prune } from './prune.ts'
import { directory } from './workspace.ts'

function stop(id: string, call: Adapter, reason: string) {
  const snapshot = previewState(state=>state)
  function validate(state: State) {
    const t = available(task(state,id))
    if (t.operationId !== undefined || t.lease !== undefined || isFrozen(state,t)) throw new Error('Task busy or frozen: ' + id)
    if (t.role === 'dev') assertNoHelperWriter(state,t.id)
    if (t.status !== 'active' && !(t.status === 'completed' && t.helperBound && t.dispatchId)) throw new Error('Cannot stop inactive task')
    return retirementScope(state,t,[],true)
  }
  const recheckChildren = checkSettledChildren(call,validate(snapshot))
  const before = transaction(state => {
    validate(state)
    reserve(task(state,id),'stop')
    return state
  },snapshot)
  const t = task(before,id)
  const reports: unknown[] = []
  const tracked: Adapter = (...args) => {
    if (args[0][0] === 'worker-release') {
      const hints = recoveryHints(...reports)
      if (recoveryVeto(hints,t.dispatchId)) throw new Error('Unsafe release')
    }
    let report
    try { report = call(...args) }
    catch (error) { reports.push(error); throw error }
    reports.push(report)
    return report
  }
  try {
    transaction(state=>assertWorkerLease(state,t),before)
    let stopped
    try {
      stopped = tracked(['worker-stop','--dispatch',t.dispatchId],t.cwd)
      checkWorkerIdentity(stopped,t.dispatchId,t.orcaTaskId)
    } catch (error) {
      // Capture cancellation and follow-up evidence even after a lost receipt.
      try { showWorker(tracked,t) } catch { /* the failed stop remains authoritative */ }
      throw new Error('worker-stop failed for ' + t.id + ': ' + String(error),{cause:error})
    }
    const shown = showWorker(tracked,t)
    const chain = inspectStop(t,tracked,stopped,shown,before)
    const hints = recoveryHints(...reports)
    if (!hints.complete || hints.cancelled) throw new Error('Incomplete or cancelled stop')
    checkCandidates(chain,hints.dispatches,hints.bindings)
    recheckChildren()
    return transaction(state => {
      const current = task(state,id)
      assertWorkerLease(state,t)
      retirementScope(state,current,chain,true)
      const diff = t.role === 'sub-helper' ? helperDiff(t) : undefined
      clearReservation(current)
      if (diff) return recordHelperResult(state,current,{...diff,ok:false,reason:reason || 'Stopped',exitCode:null,summary:'',evidence:[]})
      current.status = 'stopped'
      current.note = reason
      release(state,current)
      return current
    },before)
  } catch (error) {
    failReservation(t,error,true,undefined,undefined,undefined,reports)
  }
}

export function reconcileActiveResearch(call: Adapter, workspaceFilter?: string,
  inScope?: (task: Task, state: State) => boolean) {
  const workers = transaction(state => Object.values(state.tasks).filter(t =>
    t.status === 'active' && !t.operation && t.operationId === undefined && t.lease === undefined &&
    !isFrozen(state,t) && ['research','sub-research'].includes(t.role) &&
    t.dispatchId?.trim() && (!workspaceFilter || inWorkspace(t,workspaceFilter)) && (!inScope || inScope(t,state))))
  const errors: string[] = []
  const recovery: string[] = []
  const settled = new Map<Task,NonNullable<ReturnType<typeof researchSettlement>>>()
  for (const t of workers) {
    try {
      const child = t.role === 'sub-research'
      const outcome = researchSettlement(child ? showTrackedWorker(call,t) : showWorker(call,t),child)
      if (outcome) settled.set(t,outcome)
    } catch (error) { errors.push((t.id + ': ' + String(error)).slice(0,500)) }
  }
  let synced = 0
  if (settled.size) transaction(state => {
    for (const [snapshot,outcome] of settled) {
      const t = state.tasks[snapshot.id]
      if (!t || isFrozen(state,t)) continue
      try { assertWorkerLease(state,snapshot) }
      catch (error) { errors.push((t.id + ': ' + String(error)).slice(0,500)); continue }
      // Preserve active ownership for resume, including across status refreshes.
      if (outcome.status === 'retryable') {
        recovery.push(t.id + ' ' + outcome.reason + '. Run orca-wf resume ' + t.id + ' or orca-wf stop ' + t.id + ' and dispatch again.')
        continue
      }
      const reason = 'Synced: Orca worker ' + outcome.reason
      t.status = outcome.status
      t.note = reason
      release(state,t)
      state.audit.push({task:t.id,at:new Date().toISOString(),action:'sync',reason})
      synced++
    }
  })
  const checked = workers.length
  return {synced,checked,errors,text:['Synced ' + synced + ' of ' + checked + ' research workers',...recovery].join(' | ')}
}

function summary(tasks: Task[], mode: string) {
  const active = tasks.filter(t => t.status === 'active')
  const pending = active.filter(t => t.role === 'review').length
  const remaining = active.filter(t => t.role === 'dev').reduce((sum,t) => sum + t.maxRework - t.reworkUsed, 0)
  const frozen = tasks.filter(t => t.status === 'FROZEN' || t.status === 'frozen').length
  const text = [mode, 'active ' + active.length, 'pending reviews ' + pending, 'rework left ' + remaining,
    'frozen locks ' + frozen, active.map(t => t.id).join(', ')].join(' | ').slice(0,300)
  return {mode, active:active.length, pendingReviews:pending, reworkRemaining:remaining, frozen, text}
}

// updateConfig writes both legacy maps. On restart a missing key in a saved
// map means deletion, so seed omitted maps for *all* profiles before editing
// one scope. Never backfill a supplied map, even if it is empty.
function seedMissingModes(config: RuntimeConfig, source: unknown) {
  if (!config.collaboration || !isMap(source)) return
  const workspacesMissing = !Object.hasOwn(source, 'workspaceModes')
  const botsMissing = !Object.hasOwn(source, 'botOverrides')
  if (!workspacesMissing && !botsMissing) return

  const { workspaces } = normalizeStore(config.collaboration, config.defaultWorkspaceMode)
  const scopes = {lead:discoverBotHome(config,'lead'), scholar:discoverBotHome(config,'scholar')}
  const homes = {lead:scopes.lead.home ?? botWorkspacePath(config,'lead'), scholar:scopes.scholar.home ?? botWorkspacePath(config,'scholar')}
  const botRanks = new Map<Bot, number>()
  for (const [key, profile] of Object.entries(workspaces)) {
    const mapped = Object.hasOwn(config.workspacePaths, key) ? config.workspacePaths[key] : undefined
    const path = mapped && !isShortBotAlias(mapped) ? mapped : key
    const bot = resolveTargetBot(config, key, path, undefined, workspaceKey) ??
      (['lead','scholar'] as const).find(name => homes[name] && workspaceKey(homes[name]!) === workspaceKey(path))
    if (bot && scopes[bot].conflict) continue
    const mode = deriveMode(profile)
    // Follow the same 3-phase bot priority as the worker and guard.
    if (bot && botsMissing) {
      const canonicalKey = homes[bot] ? workspaceKey(homes[bot]!) : bot
      const rank = workspaceAliasRank(config, key, { canonicalKey, bot, canonicalize: workspaceKey })
      const currentRank = botRanks.get(bot)
      if (currentRank === undefined || rank < currentRank) {
        const modeKey = !workspacesMissing
          ? findWorkspaceKey(config, config.workspaceModes, { workspace: key, bot, botHome: botHomeKey(bot), canonicalize: workspaceKey })
          : undefined
        const saved = modeKey ? config.workspaceModes[modeKey] : undefined
        config.botOverrides[bot] = isMode(saved) ? saved : mode
        botRanks.set(bot, rank)
      }
    }
    if (workspacesMissing) {
      const mirrored = bot && !botsMissing ? config.botOverrides[bot] : mode
      if (isMode(mirrored)) config.workspaceModes[key] = mirrored
    }
  }
}

// Mode-only edits keep their full workspace key. A policy edit can migrate
// aliases, so discover conflicts before seeding or removing any of them.
function modeScope(config: RuntimeConfig, context: string, bot?: Bot) {
  const suffix = context.split('::').at(-1)!
  const target = resolveTargetBot(config,context,undefined,bot,workspaceKey) ?? botName(scopePath(suffix))
  if (!target) return
  const scope = discoverBotHome(config,target,bot ? [] : [context])
  if (scope.conflict) throw new Error('Ambiguous Bot home for ' + target + '. 工作区身份冲突，请核对路径和 Bot 后重试。')
  return scope.home
}

// Resolve the selector under the write lock. The mode and profile may have
// been saved under different IDs before the plugin learned the physical path.
function policyWorkspace(config: RuntimeConfig, context: string, bot?: Bot, home?: string) {
  const paths = config.workspacePaths
  const mappedContext = Object.hasOwn(paths, context) ? paths[context] : undefined
  const workspace = workspaceKey(mappedContext && !isShortBotAlias(mappedContext) ? mappedContext : context)
  const target = resolveTargetBot(config, workspace, context, bot, workspaceKey)
  let key = workspace
  const candidates = new Set<string>()
  if (target) {
    const path = home ?? botWorkspacePath(config, target) ??
      (!bot && !isShortBotAlias(workspace) ? workspace : undefined)
    if (path) paths[target] = workspaceKey(path)
    else if (Object.hasOwn(paths, target) && isShortBotAlias(paths[target])) delete paths[target]
    key = path ? paths[target] : target
    candidates.add('bot:' + target)
    candidates.add(target)
  }
  candidates.add(key)
  if (!bot) candidates.add(context)
  for (const [id, path] of Object.entries(paths)) {
    if (path !== key && workspaceKey(path) !== key) continue
    paths[id] = key
    candidates.add(id)
  }
  for (const existing of [
    ...Object.keys(config.workspaceModes),
    ...Object.keys(config.collaboration?.workspaces ?? {})
  ]) {
    if (existing === key || workspaceKey(existing) === key) candidates.add(existing)
    else if (target && resolveTargetBot(config, existing, undefined, undefined, workspaceKey) === target) {
      candidates.add(existing)
    }
  }
  const preferredId = !bot ? context : undefined
  const aliases = [...candidates].sort((a, b) =>
    workspaceAliasRank(config, a, { canonicalKey: key, bot: target, preferredId, canonicalize: workspaceKey }) -
    workspaceAliasRank(config, b, { canonicalKey: key, bot: target, preferredId, canonicalize: workspaceKey })
  )
  return {key, target, aliases}
}

export function execute(argv: string[], call: Adapter = orca, timing: Timing = {}, hostCall = orcaCli) {
  const input = parse(argv)
  const {positionals:[command, arg, value], options:o, required} = input
  if (command === 'handoff') {
    if (arg !== 'check' && arg !== 'result') throw new Error('Expected handoff check or handoff result')
    return checkHandoff(arg,required('file'),arg === 'result' ? required('item') : undefined)
  }
  if (command === 'dispatch' && [process.env.TRIAD_WF_ROLE,process.env.ORCA_WF_ROLE].some(
    role => role === 'sub-helper' || role === 'helper')) throw new Error('Helper delegation=forbidden. Nested dispatch is disabled.')
  if (command === 'models') return probeModels(o.agent, o.workspace, hostCall)
  if (command === 'recipes') {
    const catalog = recipeCatalog(o.cwd)
    if (o.json) return catalog
    const width = Math.max(...catalog.recipes.map(r => r.name.length))
    const text = catalog.recipes.map(r => [r.name.padEnd(width),r.source.padEnd(7),r.description.replace(/\s+/g,' ')].join('  ')).join('\n')
    return {...catalog,text}
  }
  const config = loadConfig()
  if (command === 'sync-orca') return syncOrca(config,{
    bot:o.bot as Bot | undefined, apply:!!o.apply, leaderOptions:!!o['leader-options'],
    expectedCurrent:o['expected-current'], expectedDesired:o['expected-desired'],
    expectedModel:o['expected-model'], expectedEffort:o['expected-effort'],
    expectedHome:o['expected-home'], expectedWorkspaceId:o['expected-workspace-id']
  },hostCall,loadConfig)
  const envId = process.env.ORCA_WF_WORKSPACE || process.env.TRIAD_WF_WORKSPACE
  const envMode = process.env.ORCA_WF_MODE || process.env.TRIAD_WF_MODE
  const context = workspaceKey(o.workspace || envId || process.cwd())
  const mappedContext = Object.hasOwn(config.workspacePaths, context) ? config.workspacePaths[context] : undefined
  const workspace = mappedContext && !isShortBotAlias(mappedContext) ? mappedContext : context
  const contextFor = (cwd: string, parent?: Task): RuntimeContext & {source:string} => {
    const modeKeyFor = (ws: string, id?: string) =>
      findWorkspaceKey(config, config.workspaceModes, { workspace: ws, workspaceId: id, canonicalize: workspaceKey })
    // Preserve the original selector across worker environments. The source
    // alone can be global even when the parent was dispatched under a bot.
    if (parent && !o.bot && !o.workspace) {
      const bot = parent.collaborationBot ?? botName(parent.collaborationSource)
      if (bot) return {workspace:cwd,bot,mode:resolveMode(config,cwd,bot),source:'bot:' + bot}
      const workspaceId = parent.collaborationWorkspaceId
      if (workspaceId || parent.collaborationSource === 'workspace') {
        const key = workspaceId ?? cwd
        const fromEnv = envId === key && isMode(envMode) && !modeKeyFor(cwd, workspaceId) &&
          (config.workspacePaths[key] ?? workspaceKey(process.cwd())) === cwd
        return {workspace:cwd,workspaceId,mode:fromEnv ? envMode : resolveMode(config,key),source:fromEnv ? 'environment' : 'workspace'}
      }
    }
    const workspaceId = cwd === workspace || (envId && cwd === workspaceKey(process.cwd())) ? context : undefined
    const explicitBot = o.workspace ? resolveTargetBot(config, cwd, context, undefined, workspaceKey) : undefined
    const bot = explicitBot ?? (!o.workspace ? (botName(o.bot) ?? botName(process.env.ORCA_BOT_NAME) ??
      resolveTargetBot(config, cwd, envId, undefined, workspaceKey) ?? botName(process.cwd())) : undefined)
    if (bot && (explicitBot || o.bot || o['from-bot'] || !modeKeyFor(cwd) ||
        cwd === workspace || cwd === workspaceKey(process.cwd()))) {
      return {workspace:cwd, workspaceId:explicitBot ? workspaceId : undefined, bot, mode:resolveMode(config,cwd,bot),source:config.botOverrides[bot] ? 'bot:' + bot : 'default'}
    }
    if (!o.workspace && envId && workspaceKey(process.cwd()) === cwd && !modeKeyFor(cwd) &&
        modeKeyFor(envId)) return {workspace:cwd, workspaceId:envId, mode:resolveMode(config,envId),source:'workspace'}
    if (!o.workspace && envId && isMode(envMode) && !modeKeyFor(cwd, envId) &&
        (config.workspacePaths[envId] ?? workspaceKey(process.cwd())) === cwd) {
      return {workspace:cwd, workspaceId:envId, mode:envMode,source:'environment'}
    }
    const key = workspaceId && config.workspacePaths[workspaceId] === cwd ? workspaceId : cwd
    const matchedModeKey = modeKeyFor(key, workspaceId)
    return {workspace:cwd, workspaceId, mode:matchedModeKey ? config.workspaceModes[matchedModeKey] : resolveMode(config,key),
      source:matchedModeKey ? 'workspace' : 'default'}
  }
  const modeFor = (cwd: string) => contextFor(cwd).mode
  const collaborationFor = (cwd: string, parent?: Task) => {
    const ctx = contextFor(cwd,parent)
    const resolved = resolveRuntimeCollaboration(config,{
      ...ctx, botHome:ctx.bot ? botHomeKey(ctx.bot) : undefined, canonicalize:workspaceKey
    })
    const scope = ctx.bot ? 'bot:' + ctx.bot : 'workspace'
    const collaborationSource = resolved.hasWorkspaceOverride ? scope :
      config.collaboration && !(ctx.bot && config.collaboration.globalSaved === false) ? 'global' : 'default'
    return {...resolved,scope,modeSource:ctx.source,collaborationSource,collaborationBot:ctx.bot,
      collaborationWorkspaceId:ctx.workspaceId}
  }
  const modeInfo = () => {
    const {mode,profile,source,scope,modeSource,collaborationSource} = collaborationFor(workspace)
    return {mode,scope,source:modeSource,collaborationSource,collaboration:{...profile,source}}
  }
  if (command === 'mode') {
    const bot = o.bot as Bot | undefined
    if (arg === 'set') {
      const policy = o['internal-subagents']
      if (policy !== undefined && !isInternalSubagentPolicy(policy)) throw new Error('Expected --internal-subagents deny, ask or allow')
      if (!isMode(value) && (value !== undefined || !policy)) throw new Error('Expected team, duo or off')
      const scope = o.global ? 'global' : bot ? 'bot:' + bot : 'workspace'
      const updated = updateConfig((current, source) => {
        const home = o.global ? undefined : modeScope(current,context,bot)
        seedMissingModes(current, source)
        // Keep mode-only edits on the legacy maps.
        if (!o.global && !policy) {
          if (bot) current.botOverrides[bot] = value
          else current.workspaceModes[workspace] = value
          return
        }
        const store = current.collaboration ??= { ...normalizeStore(null, current.defaultWorkspaceMode), globalSaved:false }
        if (o.global) {
          if (value) {
            store.global = profileFromMode(value, store.global)
            delete store.globalSaved
            current.defaultWorkspaceMode = current.leadBotMode = current.scholarBotMode = value
          }
          if (policy) store.global.internalSubagents = policy
          return
        }
        const {key,target,aliases} = policyWorkspace(current, context, bot, home)
        // Migrate each map independently in strict 3-phase priority order before
        // resolving the effective profile, retaining the ID-to-path mappings.
        const modeWinner = aliases.find(alias => Object.hasOwn(current.workspaceModes,alias))
        const profileWinner = aliases.find(alias => Object.hasOwn(store.workspaces,alias))
        const migratedMode = modeWinner ? current.workspaceModes[modeWinner] : undefined
        const migratedProfile = profileWinner ? store.workspaces[profileWinner] : undefined
        for (const alias of aliases) {
          if (alias === key) continue
          delete store.workspaces[alias]
          delete current.workspaceModes[alias]
        }
        if (migratedMode !== undefined) current.workspaceModes[key] = migratedMode
        if (migratedProfile !== undefined) store.workspaces[key] = migratedProfile
        const mode = value ?? (target && current.botOverrides[target]) ?? current.workspaceModes[key] ??
          resolveMode(current, key, target)
        const {profile} = resolveRuntimeCollaboration(current, {
          workspace:key, bot:target, mode, botHome:target ? botHomeKey(target) : undefined, canonicalize:workspaceKey
        })
        if (target) current.botOverrides[target] = mode
        current.workspaceModes[key] = mode
        store.workspaces[key] = { ...profile, internalSubagents:policy }
      })
      const mode = o.global ? updated.defaultWorkspaceMode : resolveMode(updated, context, bot)
      return {workspace,bot,mode,scope,source:scope,...(policy && {internalSubagents:policy})}
    }
    if (arg && arg !== 'show') throw new Error('Expected mode show or set')
    modeScope(config,context,bot)
    return {workspace,bot,...modeInfo()}
  }
  if (command === 'prune') return prune(o,timing.now?.())
  if (command === 'settle') return settleHelper(arg,call)
  function retiring<T>(id: string, perform: () => T) {
    try { return perform() }
    finally {
      // A busy mirror must never mask the original command or recovery receipt.
      try { retireHelpers(call,id) } catch { /* Retry on sync. */ }
    }
  }
  if (command === 'dispatch' && arg === 'sub-helper') {
    return retiring(required('parent-task'),() => dispatchHelper(input,config,collaborationFor,call,hostCall,timing))
  }
  if (command === 'advance') return retiring(arg,() => advance(input,config,collaborationFor,call,timing,hostCall))
  if (command === 'autopilot') return retiring(arg,() => autopilot(input,config,collaborationFor,call,timing,hostCall,(targetId,reason) => stop(targetId,call,reason)))
  if (command === 'dispatch' && arg === 'review') return retiring(required('dev-task'),() => dispatch(input,config,collaborationFor,call,hostCall))
  if (command === 'dispatch') return dispatch(input,config,collaborationFor,call,hostCall)
  if (command === 'finish') return retiring(arg,() => finish(arg,o,call,undefined,hostCall))
  if (command === 'rework') return manualRework(arg,o,call,hostCall,collaborationFor)
  if (command === 'authorize-rework') return authorize(arg,required('gate'),required('reason'),call)
  if (command === 'resume') return resume(arg,call,hostCall)
  if (command === 'reconcile') return o.abandon ? recoverTask(arg,'abandon',required('reason'),call) : reconcile(arg,required('reason'))
  if (command === 'accept') return retiring(arg,() => accept(arg,o.note,modeFor,call,o.reason))
  if (command === 'stop') return stop(arg,call,o.reason || '')
  if (command === 'review-result') return retiring(required('review-task'),() => recordVerdict(required('dev-task'),required('review-task'),required('verdict'),required('summary'),call))
  if (command === 'sync' || command === 'status') {
    // Legacy --bot selects the summary profile only. A tree also scopes
    // reconciliation so another bot's workers and alerts stay untouched.
    const inScope = o.tree && o.bot ? (t: Task, state: State) => {
      const bot = taskBot(t, state.tasks)
      const mapped = Object.hasOwn(config.workspacePaths, o.bot) ? config.workspacePaths[o.bot] : undefined
      const path = mapped && !isShortBotAlias(mapped) ? mapped : undefined
      return bot ? bot === o.bot : !!path && inWorkspace(t, path)
    } : undefined
    const result = reconcileActiveResearch(call,o.workspace ? workspace : undefined,inScope)
    if (command === 'sync') retireHelpers(call,undefined,o.workspace ? workspace : undefined)
    const helpers = syncHelpers(call,o.workspace ? workspace : undefined,command === 'sync',inScope)
    const violations = helpers.filter(h => h.outOfScopePaths.length)
    const warning = violations.length ? {
      ok:false, outOfScopePaths:violations.flatMap(h => h.outOfScopePaths),
      reason:violations.map(h => h.text).join(' | ')
    } : undefined
    if (command === 'sync') {
      if (!helpers.length) return result
      const failed = helpers.find(h => !h.ok && h.reason !== 'Helper still pending')
      return {...result,helpers,ok:!failed,changedPaths:helpers.flatMap(h => h.changedPaths),
        outOfScopePaths:helpers.flatMap(h => h.outOfScopePaths),reason:warning?.reason ?? failed?.reason,
        text:[warning?.reason ?? failed?.text,result.text].filter(Boolean).join(' | ')}
    }
    for (const h of helpers) if (!h.ok && h.reason !== 'Helper still pending') result.errors.push(h.text)
    return transaction(state => {
      const limit = o.limit === undefined ? Infinity : Number(o.limit)
      const latest = <T>(items:T[]) => limit ? items.slice(-limit) : []
      const scoped = Object.values(state.tasks).filter(t => (!o.workspace || inWorkspace(t,workspace)) &&
        (!inScope || inScope(t,state)))
      const filtered = scoped.filter(t =>
        !o.active || t.status === 'active' || isFrozen(state,t) || (t.status !== 'stopped' && t.pendingGateId) ||
          (t.role === 'review' && t.status === 'completed' && t.parent && state.tasks[t.parent]?.status === 'active' &&
            state.tasks[t.parent].latestReview === t.id))
      const time = (t:Task) => Date.parse(t.updatedAt || t.completedAt || t.createdAt || '') || 0
      if (o.limit !== undefined) filtered.sort((a,b) => time(a) - time(b) ||
        (a.updateSequence ?? 0) - (b.updateSequence ?? 0) || a.id.localeCompare(b.id))
      const tasks = latest(filtered)
      const {mode,scope,source,collaborationSource,collaboration} = modeInfo()
      const info = {...summary(tasks,mode),scope,source,collaborationSource,...warning}
      if (warning) info.text += ' | ' + warning.reason
      const errors = result.errors.length ? {errors:result.errors} : {}
      const detailed = o.full || o.active || o.limit !== undefined
      const metadata = detailed && o.tree && (o.workspace || o.bot) ? scopedTreeMetadata(state,scoped) : state
      const status = detailed ?
        {...info,...metadata,tasks,audit:latest(metadata.audit),...errors} : {...info,...errors}
      if (!o.tree) return status
      const tree = statusTree({ mode, profile: collaboration, profiles: config.profiles }, scoped, metadata.frozen)
      return { ...status, ...tree, text: o.json ? status.text : tree.treeText }
    })
  }
  if (command === 'checkpoint') {
    const cwd = directory(required('cwd'))
    transaction(state => checkFrozen(state,cwd))
    const {errors} = reconcileActiveResearch(call,cwd)
    return transaction(state => {
      checkFrozen(state,cwd)
      if (Object.values(state.tasks).some(t => t.status === 'active' && inWorkspace(t,cwd))) {
        throw new Error('Active worker: cannot transfer write authority')
      }
      const file = join(cwd,'.handoff','handoff.md')
      const text = ['# Handoff', '', required('summary'), '', '## Next', '', o.next || '', ''].join('\n')
      locked(file, () => atomicWrite(file,text))
      return errors.length ? {file,errors} : {file}
    })
  }
  if (command === 'unfreeze') return recoverTask(arg,o.continue ? 'continue' : 'unfreeze',required('reason'),call)
  throw new Error('Unknown command. See --help')
}
