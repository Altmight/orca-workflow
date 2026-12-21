import { join } from 'node:path'
import { botName, isMode, resolveMode, type Bot } from '../../plugin/src/policy.ts'
import { atomicWrite, loadConfig, locked, updateConfig, workspaceKey } from '../../plugin/src/runtime.ts'
import { parse } from './arguments.ts'
import { dispatch } from './dispatch.ts'
import { exitConfirmed, orca, type Adapter } from './orca-adapter.ts'
import { checkFrozen, freeze, inWorkspace, release, task, transaction, type State, type Task } from './state.ts'
import { baseline, directory } from './workspace.ts'

function verifyReview(dev: Task, review: Task) {
  if (review.role !== 'review' || review.parent !== dev.id || dev.latestReview !== review.id ||
      review.agent !== 'codex' || review.dispatchId === dev.dispatchId || review.orcaTaskId === dev.orcaTaskId ||
      review.cwd !== dev.cwd || review.worktree !== dev.worktree ||
      review.status === 'stale' || review.status === 'stopped') throw new Error('Missing or stale independent review')
  let current
  try { current = baseline(dev.cwd) }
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
  if (!stopped || !shown || !exitConfirmed(stopped,shown)) {
    freeze(state, t, reason || 'Stop unverifiable')
    throw new Error('FROZEN: stop unverifiable for ' + t.id + '. Check the worker before unfreezing.')
  }
  t.status = 'stopped'
  t.note = reason
  release(state,t)
  return t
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
  return transaction(state => {
    if (command === 'status') {
      const tasks = Object.values(state.tasks).filter(t => !o.workspace || inWorkspace(t,workspace))
      const info = summary(tasks,modeFor(workspace))
      return o.full ? {...info,...state,tasks} : info
    }
    if (command === 'dispatch') return dispatch(state,input,config,modeFor,call)
    if (command === 'checkpoint') {
      const cwd = directory(required('cwd'))
      checkFrozen(state,cwd)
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
      if (t.mode === 'team' || modeFor(t.workspace) === 'team') {
        if (!review || review.verdict !== 'pass' || review.status !== 'completed') {
          throw new Error('Latest independent review must pass')
        }
        verifyReview(t,review)
      }
      t.status = 'accepted'
      t.note = o.note
      release(state,t)
      return t
    }
    if (command !== 'rework') throw new Error('Cannot stop inactive task')
    const feedback = required('feedback')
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
      '--body',feedback + (o.criteria ? '\nCriteria: ' + o.criteria : '')],t.cwd)
    t.reworkUsed++
    if (review?.status === 'completed') {
      review.status = 'stale'
      delete review.verdict
    }
    return t
  })
}
