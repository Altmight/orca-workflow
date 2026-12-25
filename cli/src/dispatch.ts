import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { workspaceKey } from '../../plugin/src/runtime.ts'
import { reviewHeader, type RuntimeConfig, type Mode } from '../../plugin/src/policy.ts'
import type { parse } from './arguments.ts'
import { type Adapter, currentWorktree, orca, receipt, selectorPath } from './orca-adapter.ts'
import { checkCodexPreflight, checkDshPreflight } from './preflight.ts'
import { enforceGates, type prepareVerification } from './verification.ts'
import { checkFrozen, freeze, task, type Task, type State } from './state.ts'
import { baseline, baselineManifest, directory, gitHead, gitRoot, overlaps } from './workspace.ts'

function sanitize(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0,60).replace(/^-+|-+$/g,'') || 'triad-' + randomUUID().slice(0,8)
}

function createsWorktree(selector: string) {
  return selector === 'new-child' || selector === 'new-top-level'
}

function preflightSelector(state: State, config: RuntimeConfig, selector: string, call: Adapter) {
  if (createsWorktree(selector)) return
  const frozen = Object.keys(state.frozen)
  let targets = [selector]
  if (selector === 'current') {
    if (!frozen.length) return
    try { targets = currentWorktree(call) }
    catch (error) {
      throw new Error('Cannot resolve current worktree while a workspace is FROZEN: ' + String(error))
    }
  }
  const paths = new Set<string>()
  const identity = (value: string) => value.replace(/^(?:id|identity):/,'')
  for (const target of targets) {
    const id = identity(target)
    if (frozen.length && (frozen.some(key => identity(key) === id) || Object.values(state.tasks).some(t =>
      t.status === 'FROZEN' && identity(t.worktree) === id))) {
      throw new Error('FROZEN worktree: ' + target)
    }
    for (const path of [selectorPath(target), selectorPath(id), config.workspacePaths[target], config.workspacePaths[id]]) {
      if (typeof path === 'string' && isAbsolute(path)) paths.add(workspaceKey(path))
    }
  }
  checkFrozen(state,...paths)
  if (frozen.length && paths.size !== 1) {
    throw new Error('Cannot verify worktree while a workspace is FROZEN. Use path:<absolute directory>.')
  }
  return paths.values().next().value
}

export function dispatch(state: State, input: ReturnType<typeof parse>, config: RuntimeConfig,
  modeFor: (cwd: string) => Mode, call: Adapter, pending?: ReturnType<typeof prepareVerification>) {
  const {positionals, options: o, required, writable} = input
  const role = positionals[1]
  if (role !== 'dev' && role !== 'research' && role !== 'sub-research' && role !== 'review') {
    throw new Error('Expected dev, research, sub-research or review')
  }
  const review = role === 'review'
  const sub = role === 'sub-research'
  const dev = role === 'dev'
  const parent = review || sub ? task(state, required(review ? 'dev-task' : 'parent-task')) : undefined
  if (parent) {
    checkFrozen(state, parent.workspace, parent.cwd)
    if (parent.role !== 'dev' || (sub && parent.delegation === 'forbidden')) {
      throw new Error('Only a dev parent may authorize this request. Check delegation=forbidden.')
    }
    if (parent.status !== 'active') throw new Error('Dev task is not active')
  }
  const cwd = directory(parent ? (sub && o.cwd ? o.cwd : parent.cwd) : required('cwd'))
  const workspace = parent?.workspace ?? cwd
  checkFrozen(state, workspace, cwd)
  const id = parent ? parent.id + '-' + role + '-' + randomUUID().slice(0,8) : required('task')
  if (id in state.tasks) throw new Error('Task ID already used: ' + id)
  const mode = modeFor(workspace)
  if (mode === 'off' || (review && mode !== 'team')) throw new Error('Mode ' + mode + ' does not permit ' + role)
  if (dev && (!writable.length || writable.some(x => !x.trim()))) throw new Error('Missing --writable paths')
  const delegation = dev && mode === 'team' ? o.delegation || 'auto' : 'forbidden'
  if (!['auto','required','forbidden'].includes(delegation)) throw new Error('Invalid delegation')
  const agent = review || (dev && mode === 'team') ? 'codex' : 'dsh'
  const profile = config.profiles[dev ? (mode === 'duo' ? 'duoDev' : 'dev') : review ? 'review' : 'research']
  const model = o.model ?? profile?.model
  const effort = o.effort ?? profile?.effort
  const item = parent?.item ?? o.item
  if (item && !/^\d+$/.test(item)) throw new Error('Invalid --item')
  if (o['goal-file']) {
    if (review) throw new Error('Use --criteria for review')
    o.goal = readFileSync(o['goal-file'],'utf8').replace(/^\uFEFF/,'')
  }
  const goal = review ? 'Independently review ' + parent!.id + '. Goal: ' + parent!.goal +
    '\nCriteria: ' + (o.criteria || 'Correctness, scope, tests and regressions.') : required('goal')
  const header = review ? reviewHeader : '[triad-wf role=' + role + ' delegation=' + delegation + (dev ? '' : ' READ-ONLY') + ']'
  const spec = [header, 'Task: ' + id, goal, dev ? 'Writable paths only: ' + JSON.stringify(writable) : 'Inspect only. No changes.',
    review ? [
      'End your final assistant reply with this fenced block. Choose one verdict and omit violations if empty.',
      '```ORCA_WF_REVIEW_JSON',
      '{"verdict":"pass|fail|blocked","summary":"<concise evidence with file:line and checks>","checks":["<check>"],"violations":["<defect or omit if empty>"]}',
      '```'
    ].join('\n') :
      'Return a compact brief: outcome, evidence (file:line), checks, blockers. Omit raw logs.'].join('\n')

  const explicitWorktree = !review && !sub && Boolean(o.worktree && o.worktree !== 'current')
  let selector = review ? parent!.worktree : sub ? 'current' : o.worktree || 'current'
  const root = gitRoot(cwd)
  if (root) checkFrozen(state,root)
  const requested = preflightSelector(state,config,selector,call)
  if (dev && root && explicitWorktree && !createsWorktree(selector) && !requested) {
    throw new Error('Cannot resolve --worktree before launch. Use path:<abs> or id:<repo>::<abs>.')
  }
  if (selector === 'current' && requested) {
    if (requested !== cwd && requested !== root) {
      throw new Error('Coordinator worktree does not match --cwd. Use an explicit path selector.')
    }
    // Pin the verified path so a coordinator switch cannot redirect worker-start.
    selector = 'path:' + requested
  }
  if (dev && root) {
    const target = requested ?? root
    const busy = Object.values(state.tasks).some(t => t.role === 'dev' && t.status === 'active' &&
      (overlaps(target,t.workspace) || overlaps(target,t.cwd)))
    if (busy || o.isolate || o['high-risk'] || (o['from-bot'] && !explicitWorktree)) selector = 'new-child'
  }
  if (dev && !root && Object.keys(state.locks).some(path => overlaps(path,cwd))) {
    throw new Error('Exclusive path write lock already held')
  }
  const creating = createsWorktree(selector)
  if (dev && !root && creating) throw new Error('New worktree requires Git')
  if (dev && !root && requested && workspaceKey(requested) !== cwd) {
    throw new Error('Non-Git worktree must match the locked directory')
  }
  const args = ['worker-start','--agent',agent,'--worktree',selector,'--spec',spec,'--task-title',id]
  if (creating) args.push('--name',sanitize(o.name || id))
  if (sub) args.push('--parent',parent!.orcaTaskId)
  if (item) args.push('--item',item)
  if (model?.trim()) args.push('--model',model.trim())
  if (effort?.trim()) args.push('--effort',effort.trim())

  if ((call === orca || process.env.ORCA_WF_PREFLIGHT === '1') && process.env.ORCA_WF_SKIP_PREFLIGHT !== '1') {
    const check = agent === 'codex' ? checkCodexPreflight() : checkDshPreflight(process.env,model)
    if (!check.ok) throw new Error('Preflight failed: ' + check.detail)
  }

  // The state lock covers preflight, snapshot, launch and acquisition of the durable path lease.
  const snapshot = review ? enforceGates(parent!,pending) : dev && !root ? baseline(cwd) : undefined
  const record: Task = {
    id, role, agent, mode, delegation, goal, writable: dev ? writable : [], item, workspace, cwd,
    worktree: selector, dispatchId: '', orcaTaskId: '', verifyCmd:o['verify-cmd'],
    status:'active', parent:parent?.id, children:[], baseline:snapshot, rev:1, reworkUsed:0, maxRework:2
  }
  function snapshotDev(path: string) {
    const base = gitRoot(path)
    record.initialHead = base ? gitHead(base) : undefined
    record.manifest = baselineManifest(path,base)
    return base ?? path
  }
  // A worker can write or advance HEAD before its receipt arrives. Only the
  // parent's pre-launch HEAD and a clean tree are trusted for new worktrees.
  let captured
  if (dev && creating) {
    record.initialHead = gitHead(root!)
    record.manifest = {}
  } else if (dev) captured = snapshotDev(requested ?? cwd)
  let received = false
  try {
    const result = call(args,cwd)
    received = true
    const started = receipt(result)
    record.dispatchId = started.dispatchId
    record.orcaTaskId = started.taskId
    const treePath = started.path || selectorPath(started.worktreeId ?? '') || (!creating && requested)
    if (treePath && isAbsolute(treePath)) record.cwd = directory(treePath)
    else if (dev && (creating || (selector !== 'current' && root))) {
      throw new Error('Orca did not confirm the selected worktree path')
    }
    if (review && (record.cwd !== cwd || started.dispatchId === parent!.dispatchId ||
      started.taskId === parent!.orcaTaskId ||
      (selector.startsWith('id:') && started.worktreeId && selector !== 'id:' + started.worktreeId))) {
      throw new Error('Review worker is not independent in the dev worktree')
    }
    if (!creating && requested && record.cwd !== requested) {
      throw new Error('Orca returned a different worktree than the verified selector')
    }
    if (dev && !root && record.cwd !== cwd) throw new Error('Non-Git worker started outside its lock')
    const actualRoot = dev && root ? gitRoot(record.cwd) : undefined
    if (dev && creating && (!actualRoot || actualRoot === root)) throw new Error('Orca did not isolate the worker')
    if (dev && !creating && captured !== (actualRoot ?? record.cwd)) {
      throw new Error('Worker worktree does not match the pre-launch snapshot')
    }
    if (selector === 'current' && record.cwd !== cwd &&
        (!root || (dev ? actualRoot : gitRoot(record.cwd)) !== root)) {
      throw new Error('Orca started in a different worktree')
    }
    record.worktree = review ? selector : started.worktreeId ? 'id:' + started.worktreeId :
      (selector === 'current' || creating ? 'path:' + (gitRoot(record.cwd) ?? record.cwd) : selector)
  } catch (error) {
    // An explicit refusal did not launch a worker. An ambiguous receipt may have.
    if (!received && !/outcome_unknown|Invalid Orca response/i.test(String(error))) throw error
    freeze(state, record, String(error))
    throw new Error('FROZEN: verify ' + id + ' before unfreezing. ' + String(error))
  } finally {
    if (received || record.status === 'FROZEN') {
      state.tasks[id] = record
      if (dev && !root) state.locks[cwd] = id
      if (parent) parent.children.push(id)
      if (review) parent!.latestReview = id
    }
  }
  return record
}
