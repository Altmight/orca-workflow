import { join } from 'node:path'
import { botName, isMode, resolveMode, type Bot } from '../../plugin/src/policy.ts'
import { loadConfig, locked, updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import { resolveRuntimeCollaboration, type RuntimeContext } from '../../plugin/src/collaboration.ts'
import { taskBot } from '../../plugin/src/hierarchy.ts'
import { scopedTreeMetadata, statusTree } from './status-tree.ts'
import type { State } from './state.ts'
import { recipeCatalog } from './recipes.ts'
import { probeModels } from './models.ts'
import { syncOrca } from './sync-orca.ts'
import { parse } from './arguments.ts'
import { dispatch } from './dispatch.ts'
import { dispatchHelper, helperDiff, recordHelperResult, retireHelpers, settleHelper, syncHelpers } from './sub-helper.ts'
import { resume } from './resume.ts'
import { advance, type Timing } from './advance.ts'
import { checkWorkerIdentity, exitConfirmed, isSettledReclaimable, orca, orcaCli, requireRelease, researchSettlement, showWorker, type Adapter } from './orca-adapter.ts'
import { assertNoHelperWriter, assertWorkerLease, atomicWrite, available, checkFrozen, clearReservation, failReservation, inWorkspace, isFrozen, reconcile, release, reserve, task, transaction, type Task } from './state.ts'
import { authorize, confirmResolution, manualRework } from './rework.ts'
import { accept, finish, recordVerdict } from './review.ts'
import { prune } from './prune.ts'
import { directory } from './workspace.ts'

function stop(id: string, call: Adapter, reason: string) {
  const t = transaction(state => {
    const t = available(task(state,id))
    if (t.role === 'dev') assertNoHelperWriter(state,t.id)
    if (t.status !== 'active' && !(t.status === 'completed' && t.helperBound && t.dispatchId)) throw new Error('Cannot stop inactive task')
    return reserve(t,'stop')
  })
  let failure
  const args = ['--dispatch', t.dispatchId]
  let stopped, shown
  try { transaction(state => assertWorkerLease(state,t)) }
  catch (error) { failReservation(t,error,true) }
  try {
    stopped = call(['worker-stop',...args],t.cwd)
    checkWorkerIdentity(stopped,t.dispatchId,t.orcaTaskId)
  } catch (error) {
    failure = 'worker-stop failed for ' + t.id + ': ' + String(error)
  }
  try { shown = showWorker(call,t) }
  catch (error) { failure ??= String(error) }
  let confirmed = exitConfirmed(stopped,shown)
  if (!failure && !confirmed && isSettledReclaimable(stopped,shown)) {
    try {
      transaction(state => assertWorkerLease(state,t))
      const released = requireRelease(call(['worker-release',...args],t.cwd),t)
      confirmed = exitConfirmed(released,showWorker(call,t))
    } catch (error) {
      failure = 'worker-release failed for ' + t.id + ': ' + String(error)
    }
  }
  if (failure || !confirmed) failReservation(t,failure || reason || 'Stop unverifiable',true)
  let diff
  try { diff = t.role === 'sub-helper' ? helperDiff(t) : undefined }
  catch (error) { failReservation(t,error,true) }
  let gateError: string | undefined
  if (t.gateId) {
    try {
      confirmResolution(call(['gate-resolve','--id',t.gateId,'--resolution','Cancelled: worker stopped. ' + reason],t.cwd),t.gateId)
    } catch (error) { gateError = String(error).slice(0,500) }
  }
  try {
    return transaction(state => {
      const current = task(state,id)
      assertWorkerLease(state,t)
      clearReservation(current)
      if (diff) return recordHelperResult(state,current,{...diff,ok:false,reason:reason || 'Stopped',exitCode:null,summary:'',evidence:[]})
      current.status = 'stopped'
      current.note = reason
      if (t.pendingGateId || t.gateId) {
        state.audit.push({task:id,at:new Date().toISOString(),action:'gate-cancelled',reason:reason || 'Worker stopped',
          gateId:t.pendingGateId,orcaGateId:t.gateId,orcaGateResolved:t.gateId ? !gateError : undefined,orcaGateError:gateError})
        delete current.pendingGateId
        delete current.gateId
      }
      release(state,current)
      return current
    })
  } catch (error) {
    failReservation(t,error,true)
  }
}

export function reconcileActiveResearch(call: Adapter, workspaceFilter?: string,
  inScope?: (task: Task, state: State) => boolean) {
  const workers = transaction(state => Object.values(state.tasks).filter(t =>
    t.status === 'active' && !t.operation && !isFrozen(state,t) && ['research','sub-research'].includes(t.role) &&
    t.dispatchId?.trim() && (!workspaceFilter || inWorkspace(t,workspaceFilter)) && (!inScope || inScope(t,state))))
  const errors: string[] = []
  const recovery: string[] = []
  const settled = new Map<Task,NonNullable<ReturnType<typeof researchSettlement>>>()
  for (const t of workers) {
    try {
      const outcome = researchSettlement(showWorker(call,t))
      if (outcome) settled.set(t,outcome)
    } catch (error) { errors.push((t.id + ': ' + String(error)).slice(0,500)) }
  }
  let synced = 0
  if (settled.size) transaction(state => {
    for (const [snapshot,outcome] of settled) {
      const t = state.tasks[snapshot.id]
      if (!t || t.status !== 'active' || t.operation || t.dispatchId !== snapshot.dispatchId ||
          t.role !== snapshot.role || isFrozen(state,t)) continue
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

export function execute(argv: string[], call: Adapter = orca, timing: Timing = {}, hostCall = orcaCli) {
  const input = parse(argv)
  const {positionals:[command, arg, value], options:o, required} = input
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
    bot:o.bot as Bot | undefined, apply:!!o.apply,
    expectedCurrent:o['expected-current'], expectedDesired:o['expected-desired'],
    expectedModel:o['expected-model'], expectedEffort:o['expected-effort']
  },hostCall,loadConfig)
  const envId = process.env.ORCA_WF_WORKSPACE || process.env.TRIAD_WF_WORKSPACE
  const envMode = process.env.ORCA_WF_MODE || process.env.TRIAD_WF_MODE
  const context = workspaceKey(o.workspace || envId || process.cwd())
  const workspace = config.workspacePaths[context] ?? context
  const contextFor = (cwd: string, parent?: Task): RuntimeContext & {source:string} => {
    // Preserve the original selector across worker environments. The source
    // alone can be global even when the parent was dispatched under a bot.
    if (parent && !o.bot && !o.workspace) {
      const bot = parent.collaborationBot ?? botName(parent.collaborationSource)
      if (bot) return {workspace:cwd,bot,mode:resolveMode(config,cwd,bot),source:'bot:' + bot}
      const workspaceId = parent.collaborationWorkspaceId
      if (workspaceId || parent.collaborationSource === 'workspace') {
        const key = workspaceId ?? cwd
        const fromEnv = envId === key && isMode(envMode) && config.workspaceModes[cwd] === undefined &&
          config.workspaceModes[key] === undefined && (config.workspacePaths[key] ?? workspaceKey(process.cwd())) === cwd
        return {workspace:cwd,workspaceId,mode:fromEnv ? envMode : resolveMode(config,key),source:fromEnv ? 'environment' : 'workspace'}
      }
    }
    const workspaceId = cwd === workspace || (envId && cwd === workspaceKey(process.cwd())) ? context : undefined
    const bot = botName(o.bot) ?? botName(process.env.ORCA_BOT_NAME) ?? botName(envId) ??
      botName(config.workspacePaths[envId ?? '']) ?? botName(process.cwd())
    if (bot && !o.workspace && (o.bot || o['from-bot'] || config.workspaceModes[cwd] === undefined ||
        cwd === workspace || cwd === workspaceKey(process.cwd()))) {
      return {workspace:cwd, bot, mode:resolveMode(config,cwd,bot),source:config.botOverrides[bot] ? 'bot:' + bot : 'default'}
    }
    if (!o.workspace && envId && config.workspaceModes[envId] && workspaceKey(process.cwd()) === cwd &&
        !config.workspaceModes[cwd]) return {workspace:cwd, workspaceId:envId, mode:resolveMode(config,envId),source:'workspace'}
    if (!o.workspace && envId && isMode(envMode) && config.workspaceModes[cwd] === undefined &&
        config.workspaceModes[envId] === undefined && (config.workspacePaths[envId] ?? workspaceKey(process.cwd())) === cwd) {
      return {workspace:cwd, workspaceId:envId, mode:envMode,source:'environment'}
    }
    const key = workspaceId && config.workspacePaths[workspaceId] === cwd ? workspaceId : cwd
    return {workspace:cwd, workspaceId, mode:resolveMode(config,key),
      source:config.workspaceModes[cwd] || config.workspaceModes[key] ? 'workspace' : 'default'}
  }
  const modeFor = (cwd: string) => contextFor(cwd).mode
  const collaborationFor = (cwd: string, parent?: Task) => {
    const ctx = contextFor(cwd,parent)
    const resolved = resolveRuntimeCollaboration(config,ctx)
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
      if (!isMode(value)) throw new Error('Expected team, duo or off')
      updateConfig(current => {
        if (bot) current.botOverrides[bot] = value
        else current.workspaceModes[workspace] = value
      })
      const scope = bot ? 'bot:' + bot : 'workspace'
      return {workspace,bot,mode:value,scope,source:scope}
    }
    if (arg && arg !== 'show') throw new Error('Expected mode show or set')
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
  if (command === 'dispatch' && arg === 'review') return retiring(required('dev-task'),() => dispatch(input,config,collaborationFor,call,hostCall))
  if (command === 'dispatch') return dispatch(input,config,collaborationFor,call,hostCall)
  if (command === 'finish') return retiring(arg,() => finish(arg,o,call,undefined,hostCall))
  if (command === 'rework') return manualRework(arg,o,call,hostCall)
  if (command === 'authorize-rework') return authorize(arg,required('gate'),required('reason'),call)
  if (command === 'resume') return resume(arg,call,hostCall)
  if (command === 'reconcile') return reconcile(arg,required('reason'))
  if (command === 'accept') return retiring(arg,() => accept(arg,o.note,modeFor,call,o.reason))
  if (command === 'stop') return retiring(arg,() => stop(arg,call,o.reason || ''))
  if (command === 'review-result') return retiring(required('review-task'),() => recordVerdict(required('dev-task'),required('review-task'),required('verdict'),required('summary')))
  if (command === 'sync' || command === 'status') {
    // Legacy --bot selects the summary profile only. A tree also scopes
    // reconciliation so another bot's workers and alerts stay untouched.
    const inScope = o.tree && o.bot ? (t: Task, state: State) => {
      const bot = taskBot(t, state.tasks)
      const path = config.workspacePaths[o.bot]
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
  if (command !== 'unfreeze') throw new Error('Unknown command. See --help')
  return transaction(state => {
    const t = task(state,arg)
    const reason = required('reason')
    if (!isFrozen(state,t)) throw new Error('Task is not frozen')
    delete state.frozen[t.id]
    for (const [key, ids] of Object.entries(state.frozen)) {
      state.frozen[key] = ids.filter(id => id !== t.id)
      if (!state.frozen[key].length) delete state.frozen[key]
    }
    t.status = t.dispatchId ? 'active' : 'stopped'
    if (t.status === 'stopped') {
      if (t.role === 'sub-helper') t.helperBound = false
      release(state,t)
    }
    state.audit.push({task:t.id, at:new Date().toISOString(), action:'unfreeze', reason})
    return t
  })
}
