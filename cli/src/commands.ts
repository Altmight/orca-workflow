import { join } from 'node:path'
import { botName, isMode, resolveMode, type Bot } from '../../plugin/src/policy.ts'
import { atomicWrite, loadConfig, locked, updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import { parse } from './arguments.ts'
import { dispatch } from './dispatch.ts'
import { readSettledVerdict } from './finish.ts'
import { exitConfirmed, isSettledReclaimable, orca, requireRelease, settledState, type Adapter } from './orca-adapter.ts'
import { enforceGates, prepareVerification } from './verification.ts'
import { checkFrozen, freeze, inWorkspace, release, task, transaction, type State, type Task } from './state.ts'
import { baseline, directory, type Baseline } from './workspace.ts'

function assertIndependentReview(dev: Task, review: Task) {
  if (review.role !== 'review' || review.parent !== dev.id || dev.latestReview !== review.id ||
      review.agent !== 'codex' || review.dispatchId === dev.dispatchId || review.orcaTaskId === dev.orcaTaskId ||
      review.cwd !== dev.cwd || review.worktree !== dev.worktree ||
      review.status === 'stale' || review.status === 'stopped') throw new Error('Missing or stale independent review')
}

function verifyReview(dev: Task, review: Task, checked?: Baseline) {
  assertIndependentReview(dev,review)
  let current
  try { current = checked ?? baseline(dev.cwd) }
  catch (error) {
    review.status = 'stale'
    delete review.verdict
    throw new Error('Review is stale. Could not verify baseline: ' + String(error))
  }
  if (JSON.stringify(review.baseline) !== JSON.stringify(current)) {
    review.status = 'stale'
    delete review.verdict
    throw new Error('Workspace drift: review is stale')
  }
}

function stop(state: State, t: Task, call: Adapter, reason: string) {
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
      const detail = 'worker-release failed for ' + t.id + ': ' + String(error)
      freeze(state,t,detail)
      throw new Error('FROZEN: ' + detail)
    }
  }
  if (!confirmed) {
    freeze(state, t, reason || 'Stop unverifiable')
    throw new Error('FROZEN: stop unverifiable for ' + t.id + '. Check the worker before unfreezing.')
  }
  t.status = 'stopped'
  t.note = reason
  release(state,t)
  return t
}

export function reconcileActiveResearch(state: State, call: Adapter, workspaceFilter?: string) {
  let checked = 0, synced = 0
  for (const t of Object.values(state.tasks)) {
    if (t.status !== 'active' || !['research','sub-research'].includes(t.role) || !t.dispatchId?.trim() ||
        (workspaceFilter && !inWorkspace(t,workspaceFilter))) continue
    checked++
    let outcome
    try { outcome = settledState(call(['worker-show','--dispatch',t.dispatchId],t.cwd)) }
    catch { continue }
    if (!outcome) continue
    const reason = 'Synced: Orca worker ' + outcome
    t.status = outcome === 'stopped' ? 'stopped' : 'completed'
    t.note ||= reason
    release(state,t)
    state.audit.push({task:t.id,at:new Date().toISOString(),action:'sync',reason})
    synced++
  }
  return {synced,checked,text:'Synced ' + synced + ' of ' + checked + ' research workers'}
}

function summary(tasks: Task[], mode: string) {
  const active = tasks.filter(t => t.status === 'active')
  const pending = active.filter(t => t.role === 'review').length
  const remaining = active.filter(t => t.role === 'dev').reduce((sum,t) => sum + t.maxRework - t.reworkUsed, 0)
  const frozen = tasks.filter(t => t.status === 'FROZEN').length
  const text = [mode, 'active ' + active.length, 'pending reviews ' + pending, 'rework left ' + remaining,
    'frozen locks ' + frozen, active.map(t => t.id).join(', ')].join(' | ').slice(0,300)
  return {mode, active:active.length, pendingReviews:pending, reworkRemaining:remaining, frozen, text}
}

function dispatchRework(state: State, t: Task, review: Task | undefined, call: Adapter, feedback: string, criteria?: string) {
  const running = Object.values(state.tasks).find(child =>
    child.role === 'review' && child.status === 'active' &&
    (child.parent === t.id || t.children.includes(child.id) || child.id === t.latestReview))
  if (running) {
    throw new Error('Active review ' + running.id + '. Wait for its result or run orca-wf stop ' +
      running.id + ' before rework.')
  }
  if (t.reworkUsed >= t.maxRework) {
    if (!t.gateId) {
      const result = call(['gate-create','--task',t.orcaTaskId,'--question',
        'Rework limit reached for ' + t.id + '. Decide next revision: ' + feedback],t.cwd)
      const id = result.gateId ?? result.gate?.id ?? result.gate?.gateId ?? result.id
      if (!id) throw new Error('Gate created without an ID')
      t.gateId = id
    }
    throw new Error('Rework limit reached. Human gate ' + t.gateId)
  }
  call(['send','--to','dispatch:' + t.dispatchId,'--type','handoff','--subject','Rework ' + t.id,
    '--body',feedback + (criteria ? '\nCriteria: ' + criteria : '')],t.cwd)
  t.reworkUsed++
  if (review?.status === 'completed') {
    review.status = 'stale'
    delete review.verdict
  }
}

function finishPair(state: State, id: string, reviewId?: string) {
  const dev = task(state,id)
  checkFrozen(state,dev.workspace,dev.cwd)
  if (dev.status !== 'active' || dev.role !== 'dev') throw new Error('Expected active dev task')
  const latest = reviewId || dev.latestReview
  if (!latest) throw new Error('Missing or stale independent review')
  const review = task(state,latest)
  if (review.status !== 'active') throw new Error('Review already settled or stale')
  assertIndependentReview(dev,review)
  return {dev,review}
}

function finish(id: string, options: Record<string,string>, call: Adapter) {
  const snapshot = transaction(state => finishPair(state,id,options['review-task']))
  const parsed = readSettledVerdict(call,snapshot.review,options['report-file'])
  function currentPair(state: State) {
    const {dev,review} = finishPair(state,id,snapshot.review.id)
    if (dev.dispatchId !== snapshot.dev.dispatchId || review.dispatchId !== snapshot.review.dispatchId) {
      throw new Error('Dispatch changed during finish')
    }
    verifyReview(dev,review)
    return {dev,review}
  }
  let pending: ReturnType<typeof prepareVerification>
  if (parsed.verdict === 'pass') {
    try { pending = prepareVerification(id) }
    catch (error) {
      // An out-of-scope edit can fail verification preflight before the final transaction.
      // Still persist staleness if the reviewed workspace has changed.
      transaction(currentPair)
      throw error
    }
  }

  return transaction(state => {
    const {dev,review} = currentPair(state)
    Object.assign(review,parsed)
    review.status = 'completed'

    const result = (action: string, audit: string) => {
      state.audit.push({task:id,at:new Date().toISOString(),action:audit,reason:parsed.summary.slice(0,200)})
      return {id,role:dev.role,status:dev.status,action,reviewTask:review.id,...parsed,
        text:id + ' ' + action + ' (' + review.id + ') ' + parsed.summary}
    }
    if (parsed.verdict === 'pass') {
      // Bind acceptance to the exact snapshot used for scope and verification.
      verifyReview(dev,review,enforceGates(dev,pending))
      dev.status = 'accepted'
      dev.note = options.note || parsed.summary
      release(state,dev)
      return result('accepted','finish-accept')
    }
    if (parsed.verdict === 'blocked') return result('blocked','finish-blocked')

    if (options['auto-rework']) {
      const feedback = [parsed.summary,...parsed.violations.map(item => '- ' + item)].join('\n')
      dispatchRework(state,dev,review,call,feedback)
    }
    const outcome = options['auto-rework'] ? result('rework-dispatched','finish-rework') : result('review-failed','finish-fail')
    return {...outcome,reworkUsed:dev.reworkUsed,reworkRemaining:dev.maxRework - dev.reworkUsed}
  })
}

export function execute(argv: string[], call: Adapter = orca) {
  const input = parse(argv)
  const {positionals:[command, arg, value], options:o, required} = input
  const config = loadConfig()
  const envId = process.env.ORCA_WF_WORKSPACE || process.env.TRIAD_WF_WORKSPACE
  const envMode = process.env.ORCA_WF_MODE || process.env.TRIAD_WF_MODE
  const context = workspaceKey(o.workspace || envId || process.cwd())
  const workspace = config.workspacePaths[context] ?? context
  const modeFor = (cwd: string) => {
    const bot = botName(o.bot) ?? botName(process.env.ORCA_BOT_NAME) ?? botName(envId) ??
      botName(config.workspacePaths[envId ?? '']) ?? botName(process.cwd())
    if (bot && !o.workspace && (o['from-bot'] || config.workspaceModes[cwd] === undefined ||
        cwd === workspace || cwd === workspaceKey(process.cwd()))) {
      return resolveMode(config,cwd,bot)
    }
    if (envId && config.workspaceModes[envId] && workspaceKey(process.cwd()) === cwd &&
        !config.workspaceModes[cwd]) return resolveMode(config,envId)
    if (!o.workspace && envId && isMode(envMode) && config.workspaceModes[cwd] === undefined &&
        config.workspaceModes[envId] === undefined && (config.workspacePaths[envId] ?? workspaceKey(process.cwd())) === cwd) return envMode
    return resolveMode(config,cwd)
  }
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
    return {workspace,bot,mode:bot ? resolveMode(config,workspace,bot) : modeFor(workspace)}
  }
  if (command === 'finish') return finish(arg,o,call)
  const gateId = command === 'accept' ? arg :
    command === 'dispatch' && arg === 'review' ? required('dev-task') : undefined
  const pending = gateId ? prepareVerification(gateId) : undefined
  return transaction(state => {
    if (command === 'status' || command === 'sync') {
      const result = reconcileActiveResearch(state,call,o.workspace ? workspace : undefined)
      if (command === 'sync') return result
      const tasks = Object.values(state.tasks).filter(t => !o.workspace || inWorkspace(t,workspace))
      const info = summary(tasks,modeFor(workspace))
      return o.full ? {...info,...state,tasks} : info
    }
    if (command === 'dispatch') return dispatch(state,input,config,modeFor,call,pending)
    if (command === 'checkpoint') {
      const cwd = directory(required('cwd'))
      checkFrozen(state,cwd)
      reconcileActiveResearch(state,call,cwd)
      if (Object.values(state.tasks).some(t => t.status === 'active' && inWorkspace(t,cwd))) {
        throw new Error('Active worker: cannot transfer write authority')
      }
      const file = join(cwd,'.handoff','handoff.md')
      const text = ['# Handoff', '', required('summary'), '', '## Next', '', o.next || '', ''].join('\n')
      locked(file, () => atomicWrite(file,text))
      return {file}
    }
    if (!['stop','accept','rework','unfreeze','review-result'].includes(command)) throw new Error('Unknown command. See --help')
    const t = task(state, command === 'review-result' ? required('dev-task') : arg)
    if (command === 'unfreeze') {
      const reason = required('reason')
      if (t.status !== 'FROZEN') throw new Error('Task is not frozen')
      for (const [key, ids] of Object.entries(state.frozen)) {
        state.frozen[key] = ids.filter(id => id !== t.id)
        if (!state.frozen[key].length) delete state.frozen[key]
      }
      t.status = t.dispatchId ? 'active' : 'stopped'
      if (t.status === 'stopped') release(state,t)
      state.audit.push({task:t.id, at:new Date().toISOString(), action:'unfreeze', reason})
      return t
    }
    if (command === 'stop' && t.status === 'active') return stop(state,t,call,o.reason || '')
    checkFrozen(state, t.workspace, t.cwd)
    if (t.status !== 'active' || t.role !== 'dev') throw new Error('Expected active dev task')
    if (command === 'review-result') {
      const review = task(state, required('review-task'))
      const verdict = required('verdict')
      if (!['pass','fail','blocked'].includes(verdict)) throw new Error('Invalid verdict')
      if (review.status !== 'active') throw new Error('Review already settled or stale')
      verifyReview(t,review)
      review.summary = required('summary')
      review.verdict = verdict
      review.status = 'completed'
      return review
    }
    const review = t.latestReview ? task(state,t.latestReview) : undefined
    if (command === 'accept') {
      const current = enforceGates(t,pending)
      if (t.mode === 'team' || modeFor(t.workspace) === 'team') {
        if (!review || review.verdict !== 'pass' || review.status !== 'completed') {
          throw new Error('Latest independent review must pass')
        }
        verifyReview(t,review,current)
      }
      t.status = 'accepted'
      t.note = o.note
      release(state,t)
      return t
    }
    if (command !== 'rework') throw new Error('Cannot stop inactive task')
    const feedback = required('feedback')
    dispatchRework(state,t,review,call,feedback,o.criteria)
    return t
  })
}
