import { join } from 'node:path'
import { botName, isMode, resolveMode, type Bot } from '../../plugin/src/policy.ts'
import { loadConfig, locked, updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import { resolveRuntimeCollaboration, type RuntimeContext } from '../../plugin/src/collaboration.ts'
import { recipeCatalog } from './recipes.ts'
import { probeModels } from './models.ts'
import { syncOrca } from './sync-orca.ts'
import { parse } from './arguments.ts'
import { dispatch } from './dispatch.ts'
import { advance, type Timing } from './advance.ts'
import { exitConfirmed, isSettledReclaimable, orca, orcaCli, requireRelease, settledState, showWorker, type Adapter } from './orca-adapter.ts'
import { assertUnchanged, atomicWrite, available, checkFrozen, clearReservation, failReservation, inWorkspace, isFrozen, release, reserve, task, transaction, type Task } from './state.ts'
import { authorize, manualRework } from './rework.ts'
import { accept, finish, recordVerdict } from './review.ts'
import { prune } from './prune.ts'
import { directory } from './workspace.ts'

function stop(id: string, call: Adapter, reason: string) {
  const t = transaction(state => {
    const t = available(task(state,id))
    if (t.status !== 'active') throw new Error('Cannot stop inactive task')
    return reserve(t,'stop')
  })
  let failure
  const args = ['--dispatch', t.dispatchId]
  function request(op: string) {
    try { return call([op,...args], t.cwd) }
    catch { return undefined }
  }
  const stopped = request('worker-stop')
  const shown = request('worker-show')
  let confirmed = exitConfirmed(stopped,shown)
  if (!confirmed && isSettledReclaimable(stopped,shown)) {
    try {
      const released = requireRelease(call(['worker-release',...args],t.cwd))
      confirmed = exitConfirmed(released,request('worker-show'))
    } catch (error) {
      failure = 'worker-release failed for ' + t.id + ': ' + String(error)
    }
  }
  if (failure || !confirmed) failReservation(t,failure || reason || 'Stop unverifiable',true)
  try {
    return transaction(state => {
      const current = task(state,id)
      assertUnchanged(current,t)
      clearReservation(current)
      current.status = 'stopped'
      current.note = reason
      release(state,current)
      return current
    })
  } catch (error) {
    failReservation(t,error,true)
  }
}

export function reconcileActiveResearch(call: Adapter, workspaceFilter?: string) {
  const workers = transaction(state => Object.values(state.tasks).filter(t =>
    t.status === 'active' && !t.operation && !isFrozen(state,t) && ['research','sub-research'].includes(t.role) &&
    t.dispatchId?.trim() && (!workspaceFilter || inWorkspace(t,workspaceFilter))))
  const errors: string[] = []
  const settled = new Map<Task,string>()
  for (const t of workers) {
    try {
      const outcome = settledState(showWorker(call,t))
      if (outcome) settled.set(t,outcome)
    } catch (error) { errors.push((t.id + ': ' + String(error)).slice(0,500)) }
  }
  let synced = 0
  if (settled.size) transaction(state => {
    for (const [snapshot,outcome] of settled) {
      const t = state.tasks[snapshot.id]
      if (!t || t.status !== 'active' || t.operation || t.dispatchId !== snapshot.dispatchId ||
          t.role !== snapshot.role || isFrozen(state,t)) continue
      const reason = 'Synced: Orca worker ' + outcome
      t.status = ['stopped','failed','errored','cancelled','canceled','error'].includes(outcome) ? 'stopped' : 'completed'
      t.note = reason
      release(state,t)
      state.audit.push({task:t.id,at:new Date().toISOString(),action:'sync',reason})
      synced++
    }
  })
  const checked = workers.length
  return {synced,checked,errors,text:'Synced ' + synced + ' of ' + checked + ' research workers'}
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
    expectedCurrent:o['expected-current'], expectedDesired:o['expected-desired']
  },hostCall)
  const envId = process.env.ORCA_WF_WORKSPACE || process.env.TRIAD_WF_WORKSPACE
  const envMode = process.env.ORCA_WF_MODE || process.env.TRIAD_WF_MODE
  const context = workspaceKey(o.workspace || envId || process.cwd())
  const workspace = config.workspacePaths[context] ?? context
  const contextFor = (cwd: string): RuntimeContext => {
    const workspaceId = cwd === workspace || (envId && cwd === workspaceKey(process.cwd())) ? context : undefined
    const bot = botName(o.bot) ?? botName(process.env.ORCA_BOT_NAME) ?? botName(envId) ??
      botName(config.workspacePaths[envId ?? '']) ?? botName(process.cwd())
    if (bot && !o.workspace && (o['from-bot'] || config.workspaceModes[cwd] === undefined ||
        cwd === workspace || cwd === workspaceKey(process.cwd()))) {
      return {workspace:cwd, bot, mode:resolveMode(config,cwd,bot)}
    }
    if (envId && config.workspaceModes[envId] && workspaceKey(process.cwd()) === cwd &&
        !config.workspaceModes[cwd]) return {workspace:cwd, workspaceId:envId, mode:resolveMode(config,envId)}
    if (!o.workspace && envId && isMode(envMode) && config.workspaceModes[cwd] === undefined &&
        config.workspaceModes[envId] === undefined && (config.workspacePaths[envId] ?? workspaceKey(process.cwd())) === cwd) {
      return {workspace:cwd, workspaceId:envId, mode:envMode}
    }
    return {workspace:cwd, workspaceId, mode:resolveMode(config,cwd)}
  }
  const modeFor = (cwd: string) => contextFor(cwd).mode
  const collaborationFor = (cwd: string) => resolveRuntimeCollaboration(config,contextFor(cwd))
  if (command === 'mode') {
    const bot = o.bot as Bot | undefined
    if (bot && bot !== 'lead' && bot !== 'scholar') throw new Error('Unknown bot')
    if (arg === 'set') {
      if (!isMode(value)) throw new Error('Expected team, duo or off')
      updateConfig(current => {
        if (bot) current.botOverrides[bot] = value
        else current.workspaceModes[workspace] = value
      })
      return {workspace,bot,mode:value}
    }
    if (arg && arg !== 'show') throw new Error('Expected mode show or set')
    const {mode,profile,source} = bot
      ? resolveRuntimeCollaboration(config,{workspace,bot,mode:resolveMode(config,workspace,bot)})
      : collaborationFor(workspace)
    return {workspace,bot,mode,collaboration:{...profile,source}}
  }
  if (command === 'prune') return prune(o,timing.now?.())
  if (command === 'advance') return advance(input,config,collaborationFor,call,timing,hostCall)
  if (command === 'dispatch') return dispatch(input,config,collaborationFor,call,hostCall)
  if (command === 'finish') return finish(arg,o,call,undefined,hostCall)
  if (command === 'rework') return manualRework(arg,o,call,hostCall)
  if (command === 'authorize-rework') return authorize(arg,required('gate'),required('reason'),call)
  if (command === 'accept') return accept(arg,o.note,modeFor)
  if (command === 'stop') return stop(arg,call,o.reason || '')
  if (command === 'review-result') return recordVerdict(required('dev-task'),required('review-task'),required('verdict'),required('summary'))
  if (command === 'sync' || command === 'status') {
    const result = reconcileActiveResearch(call,o.workspace ? workspace : undefined)
    if (command === 'sync') return result
    return transaction(state => {
      const limit = o.limit === undefined ? Infinity : Number(o.limit)
      const latest = <T>(items:T[]) => limit ? items.slice(-limit) : []
      const filtered = Object.values(state.tasks).filter(t => (!o.workspace || inWorkspace(t,workspace)) &&
        (!o.active || t.status === 'active' || isFrozen(state,t) || t.pendingGateId ||
          (t.role === 'review' && t.status === 'completed' && t.parent && state.tasks[t.parent]?.status === 'active' &&
            state.tasks[t.parent].latestReview === t.id)))
      const time = (t:Task) => Date.parse(t.updatedAt || t.completedAt || t.createdAt || '') || 0
      if (o.limit !== undefined) filtered.sort((a,b) => time(a) - time(b) ||
        (a.updateSequence ?? 0) - (b.updateSequence ?? 0) || a.id.localeCompare(b.id))
      const tasks = latest(filtered)
      const info = summary(tasks,modeFor(workspace))
      const errors = result.errors.length ? {errors:result.errors} : {}
      return o.full || o.active || o.limit !== undefined ?
        {...info,...state,tasks,audit:latest(state.audit),...errors} : {...info,...errors}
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
    if (t.status === 'stopped') release(state,t)
    state.audit.push({task:t.id, at:new Date().toISOString(), action:'unfreeze', reason})
    return t
  })
}
