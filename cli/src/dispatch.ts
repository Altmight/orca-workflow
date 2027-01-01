import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { workspaceKey } from '../../plugin/src/runtime.ts'
import { botName, helperReviewHeader, reviewHeader, type RuntimeConfig } from '../../plugin/src/policy.ts'
import { collaborators, missingTeamReviewer, type ResolvedCollaboration } from '../../plugin/src/collaboration.ts'
import type { parse } from './arguments.ts'
import { dispatchModel, effortAdvice, lowerEfforts } from './models.ts'
import { resolveRecipe } from './recipes.ts'
import { type Adapter, AmbiguousRepo, ConfirmedStartFailure, currentWorktree, orca, orcaCli, resolveOrcaRepoForCwd, selectorPath, startWorker, UncertainStart, UnsupportedEffort } from './orca-adapter.ts'
import { reviewContract } from './finish.ts'
import { checkAntigravityPreflight, checkCodexPreflight, checkDshPreflight } from './preflight.ts'
import { prepareVerification, reproGuidance, riskGuidance, verificationEvidence } from './verification.ts'
import { checkPrompt, checkVerifyCommand } from './privacy.ts'
import { checkSettledChildren } from './recovery.ts'
import { activeDev, assertUnchanged, assertWorkerAvailable, checkFrozen, failReservation, installWorker, isFrozen, priorReviewers, reserve, startGuards, task, transaction, type Task, type State } from './state.ts'
import { baseline, baselineManifest, directory, gitHead, gitRoot, overlaps } from './workspace.ts'

function resolveDeps(state: State, id: string, refs: string[]) {
  return [...new Set(refs.map(ref => {
    if (ref === id) throw new Error('Task cannot depend on itself: ' + id)
    if (Object.hasOwn(state.tasks,ref)) {
      const native = state.tasks[ref].orcaTaskId
      if (typeof native !== 'string' || !native.trim()) throw new Error('Dependency task ' + ref + ' has no orcaTaskId')
      return native
    }
    if (/^task_[A-Za-z0-9_-]+$/.test(ref)) return ref
    throw new Error('Unknown dependency task: ' + ref + ' (must match an existing orca-wf task with orcaTaskId or a native Orca task_* ID)')
  }))]
}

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

export function preflight(agent: Task['agent'], call: Adapter, model?: string, hostCall: Adapter = orcaCli) {
  if ((call === orca || process.env.ORCA_WF_PREFLIGHT === '1') && process.env.ORCA_WF_SKIP_PREFLIGHT !== '1') {
    if (agent === 'claude') return
    const check = agent === 'antigravity' ? checkAntigravityPreflight(args => hostCall(args,process.cwd()))
      : agent === 'codex' ? checkCodexPreflight() : checkDshPreflight(process.env,model)
    if (!check.ok) throw new Error('Preflight failed: ' + check.detail)
  }
}

export type CollaborationFor = (cwd: string, parent?: Task) => ResolvedCollaboration &
  Pick<Task,'collaborationSource' | 'collaborationBot' | 'collaborationWorkspaceId'>

export function dispatch(input: ReturnType<typeof parse>, config: RuntimeConfig,
  collaborationFor: CollaborationFor, call: Adapter, hostCall = orcaCli, advancing?: Task) {
  const state = transaction(state => state)
  const {positionals, options: o, required} = input
  const role = positionals[1]
  if (role !== 'dev' && role !== 'research' && role !== 'sub-research' && role !== 'review') {
    throw new Error('Expected dev, research, sub-research or review')
  }
  const review = role === 'review'
  const sub = role === 'sub-research'
  const dev = role === 'dev'
  let parent = review || sub ? task(state, required(review ? 'dev-task' : 'parent-task')) : undefined
  if (parent) {
    checkFrozen(state, parent.workspace, parent.cwd)
    if (parent.role !== 'dev' || (sub && parent.delegation === 'forbidden')) {
      throw new Error('Only a dev parent may authorize this request. Check delegation=forbidden.')
    }
    if (parent.status !== 'active') throw new Error('Dev task is not active')
    activeDev(state,parent.id,advancing)
    if (review && parent.pendingGateId) throw new Error('Human gate required: ' + parent.pendingGateId)
  }
  const reviewers = review ? priorReviewers(state,parent!) : []
  const cwd = directory(parent ? (sub && o.cwd ? o.cwd : parent.cwd) : required('cwd'))
  const workspace = parent?.workspace ?? cwd
  checkFrozen(state, workspace, cwd)
  const id = parent ? parent.id + '-' + role + '-' + randomUUID().slice(0,8) : required('task')
  if (id in state.tasks) throw new Error('Task ID already used: ' + id)
  const orcaDeps = o.deps?.length ? resolveDeps(state,id,o.deps) : undefined
  const recipe = dev && o.recipe ? resolveRecipe(o.recipe,cwd) : undefined
  const verifyCmd = o['verify-cmd'] ?? recipe?.verifyCmd
  checkVerifyCommand(verifyCmd)
  const beforeExit = o['before-exit']
  if (beforeExit && (!verifyCmd || !/^[1-9]\d{0,2}$/.test(beforeExit) || Number(beforeExit) > 255)) {
    throw new Error('--before-exit requires --verify-cmd and a reported failing exit code from 1 to 255')
  }
  const highRisk = dev ? Boolean(o['high-risk']) : review && parent!.highRisk
  const writable = input.writable.length ? input.writable : recipe?.writable ?? []
  const resolved = collaborationFor(workspace,parent)
  const { mode, profile: collaboration, collaborationSource = resolved.source } = resolved
  if (mode === 'off' || (review && mode !== 'team')) throw new Error('Mode ' + mode + ' does not permit ' + role + ' (collaborationSource=' + collaborationSource + ')')
  if (dev && collaboration.roles.dev !== 'none' && missingTeamReviewer(collaboration,mode)) {
    throw new Error('Team mode requires an independent reviewer. Assign the disabled review role in Triad Collaboration.')
  }
  if (dev && (!writable.length || writable.some(x => !x.trim()))) throw new Error('Missing --writable paths')
  const assignment = sub ? 'research' : role
  const overrideAgent = review && o['review-agent'] ? o['review-agent'] : undefined
  const rawAgent = overrideAgent ?? collaboration.roles[assignment]
  if (rawAgent === 'none') throw new Error('Disabled role: ' + assignment + '. Assign it in Triad Collaboration.')
  if (!collaborators.some(id => id === rawAgent)) throw new Error('Invalid agent for ' + role + ': ' + rawAgent)
  const agent = rawAgent as Task['agent']
  const delegation = review ? o.delegation ?? 'helper-readonly' : dev && mode === 'team' ? o.delegation ?? recipe?.delegation ?? collaboration.delegation ?? 'auto' : 'forbidden'
  if (!(review ? ['helper-readonly','forbidden'] : ['auto','required','forbidden']).includes(delegation)) throw new Error('Invalid delegation')
  const profileKey = dev ? (mode === 'duo' ? 'duoDev' : 'dev') : review ? 'review' : 'research'
  const profile = config.profiles[profileKey]
  const agentOverridden = Boolean(overrideAgent && overrideAgent !== collaboration.roles[assignment])
  const roleSel = agentOverridden ? undefined : collaboration.roleModels?.[assignment]
  const selected = o.model ?? recipe?.model ?? roleSel?.model ?? (agentOverridden ? undefined : profile?.model)
  let effort = (o.effort ?? recipe?.effort ?? roleSel?.effort ?? (agentOverridden ? undefined : profile?.effort))?.trim() || undefined
  let effortSource = o.effort ? 'cli' : recipe?.effort ? 'recipe:' + recipe.name :
    roleSel?.effort ? collaborationSource : effort ? 'profiles.' + profileKey : undefined
  const item = parent?.item ?? o.item
  if (item && (!/^[1-9]\d*$/.test(item) || !Number.isSafeInteger(Number(item)))) throw new Error('Invalid --item')
  if (o['goal-file']) {
    if (review) throw new Error('Use --criteria for review')
    o.goal = readFileSync(o['goal-file'],'utf8').replace(/^\uFEFF/,'')
  }
  const goal = review ? 'Independently review ' + parent!.id : required('goal')
  checkPrompt(goal,o.criteria,recipe?.criteria,review ? parent!.goal : undefined, parent?.criteria,parent?.reviewCriteria)
  const collaborationBot = resolved.collaborationBot ?? botName(collaborationSource)
  const narrow = review && delegation === 'helper-readonly'
  const header = review ? (narrow ? helperReviewHeader : reviewHeader) : '[triad-wf role=' + role + ' delegation=' + delegation + (dev ? '' : ' READ-ONLY') + ']'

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
  let repo: string | undefined = o.repo
  if (repo && selector !== 'new-child') {
    throw new Error('--repo can only be used when creating a new child worktree (--worktree new-child or --from-bot)')
  }
  if (!repo && selector === 'new-child') {
    try { repo = resolveOrcaRepoForCwd(cwd,hostCall) }
    catch (error) {
      if (error instanceof AmbiguousRepo) throw error
      // Older or offline hosts can still infer the repository from their context.
    }
  }
  let model: string | undefined = selected
  let supported: string[]
  let catalogWarning: string | undefined
  const description = (level?:string) => 'collaborationSource=' + collaborationSource + ' agent=' + agent +
    ' model=' + (model || 'default') + ' effort=' + (level || 'default') + ' effortSource=' + (effortSource ?? 'default') +
    (catalogWarning ? ' catalogWarning="' + catalogWarning + '"' : '')
  try {
    const choice = dispatchModel(agent,selected,effort,hostCall,cwd,!!o.model)
    model = choice.model
    supported = choice.supported
    catalogWarning = choice.catalogWarning
    if (!effort && choice.safeEffort) {
      effort = choice.safeEffort
      effortSource = 'model-default'
    }
    if (o.effort && effort && supported.length && !supported.includes(effort)) {
      throw new Error('Orca catalog does not support effort ' + effort + '.' + effortAdvice(effort,supported))
    }
    preflight(agent,call,model,hostCall)
  } catch (error) {
    throw new Error((error instanceof Error ? error.message : String(error)) + ' (' + description(effort) + ')',{cause:error})
  }
  let criteria = dev ? o.criteria ?? recipe?.criteria : undefined
  let reviewScope = ''
  let verification
  let snapshot, changedPaths: string[] = []
  const recheckReviewers = checkSettledChildren(call,reviewers)
  if (review) {
    const current = transaction(s => activeDev(s,parent!.id,parent))
    const verified = prepareVerification(current,Boolean(advancing && !o['allow-empty']))
    parent = verified.dev
    verification = verificationEvidence(parent)
    snapshot = verified.baseline
    changedPaths = verified.changedPaths
    criteria = o.criteria ?? parent.criteria ?? parent.reviewCriteria
    const scope = 'Scope to audit (dev only): ' + JSON.stringify(parent.writable)
    if (criteria) reviewScope = '\n' + scope + (parent.verifyCmd ? '\nVerify: ' + parent.verifyCmd : '')
    criteria ??= [
      'Review ' + parent.id,
      'Stage 1 (Spec & Scope): verify goal requirements, writable scope boundaries, and zero unintended edits.',
      scope, 'Changed: ' + JSON.stringify(changedPaths.slice(0,50)),
      'Stage 2 (Quality & Regressions): verify edge cases, tests, verification results, and residual risk.',
      parent.verifyCmd && 'Verify: ' + parent.verifyCmd
    ].filter(Boolean).join('\n')
    if (highRisk) criteria += '\n' + riskGuidance
  } else if (dev && !root) snapshot = baseline(cwd)
  const prompt = review ? goal + '. Goal: ' + parent!.goal + reviewScope + '\nCriteria: ' + criteria : goal
  const spec = [header, 'Task: ' + id, prompt, dev ? 'Writable paths only: ' + JSON.stringify(writable) : 'Inspect only. No changes.',
    ...(dev && verifyCmd ? ['Verify: ' + verifyCmd + (beforeExit ? ' (reported before exit ' + beforeExit + ')' : '')] : []),
    ...(dev || review ? [reproGuidance] : []),
    ...(dev && highRisk ? [riskGuidance] : []),
    ...(verification ? ['Verification: ' + JSON.stringify(verification)] : []),
    ...(narrow ? [
      'For repetitive read-only searches or probes you may run orca-wf dispatch sub-helper --parent-task ' + id +
        (collaborationBot ? ' --bot ' + collaborationBot : '') +
        ' --readonly --goal "..." --wait --json. Cite helper exit codes and file:line evidence.',
      'Personally verify high-risk findings and every core fail conclusion before returning ORCA_WF_REVIEW_JSON.'
    ] : []),
    review ? reviewContract : 'Return a compact brief: outcome, evidence (file:line), checks, blockers. Omit raw logs.'].join('\n')
  const args = ['worker-start','--agent',agent,'--worktree',selector,'--spec',spec,'--task-title',id]
  if (repo) args.push('--repo',repo)
  if (orcaDeps) args.push('--deps',JSON.stringify(orcaDeps))
  if (creating) args.push('--name',sanitize(o.name || id))
  if (sub) args.push('--parent',parent!.orcaTaskId)
  if (item) args.push('--item',item)
  if (model) args.push('--model',model)

  const record: Task = {
    id, role, agent, mode, delegation, goal, writable: dev ? writable : [], item, workspace, cwd,
    worktree: selector, dispatchId: '', orcaTaskId: '', verifyCmd,highRisk:highRisk || undefined,
    beforeExit:beforeExit ? Number(beforeExit) : undefined,
    deps:o.deps,orcaDeps,recipe:recipe?.name,escalate:dev && o.escalate ? true : recipe?.escalate,
    collaborationBot,collaborationWorkspaceId:resolved.collaborationWorkspaceId,
    model,effort,effortSource,collaborationSource,criteria,reviewCriteria:dev ? criteria : undefined,
    status:'active', parent:parent?.id, children:[], baseline:snapshot, rev:1, reworkUsed:0,
    maxRework:dev ? Number(o['max-rework'] ?? recipe?.maxRework ?? 2) : 2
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
  // Reserve task and writer before leaving the lock. A competing dispatcher
  // sees the lease even when Orca has not returned an ID yet.
  let reservation = transaction(s => {
    if (id in s.tasks) throw new Error('Task ID already used: ' + id)
    checkFrozen(s,workspace,cwd,requested ?? cwd,root ?? cwd)
    if (parent) activeDev(s,parent.id,sub ? undefined : parent)
    if (review) priorReviewers(s,parent!,undefined,reviewers)
    const target = requested ?? root ?? cwd
    if (dev && !creating && (Object.keys(s.locks).some(path => overlaps(path,target)) ||
        Object.values(s.tasks).some(t => t.role === 'dev' && t.status === 'active' && overlaps(t.cwd,target)))) {
      throw new Error('Exclusive path write lock already held')
    }
    if (dev && !root) s.locks[cwd] = id
    return s.tasks[id] = reserve({...record,cwd:dev && requested ? requested : cwd},'worker-start')
  })
  record.createdAt = reservation.createdAt
  function validateLaunch(s: State) {
    checkFrozen(s,workspace,cwd,requested ?? cwd,root ?? cwd)
    if (dev && !root && s.locks[cwd] !== id) throw new Error('Lost write lock during launch')
    if (parent) activeDev(s,parent.id,sub ? undefined : parent,id)
    if (review) priorReviewers(s,parent!,id,reviewers)
    if (review && baseline(cwd).sha256 !== snapshot!.sha256) throw new Error('Workspace drift during review launch')
  }
  function downgrade(reason:string, useDefault = false) {
    const next = useDefault ? undefined : lowerEfforts(record.effort!,supported)[0]
    const effortFallback = {requested:effort!,applied:next ?? null,reason,source:effortSource!}
    // Keep the same lease throughout. Persist the actual launch options even
    // if the next attempt loses its receipt or the CLI exits unexpectedly.
    reservation = transaction(s => {
      const pending = task(s,id)
      assertUnchanged(pending,reservation)
      validateLaunch(s)
      pending.effort = next
      pending.effortFallback = effortFallback
      s.audit.push({at:new Date().toISOString(),task:id,action:'effort-fallback',reason,effortFallback})
      return pending
    })
    record.effort = next
    record.effortFallback = effortFallback
  }
  let started: ReturnType<typeof startWorker> | undefined
  try {
    if (effort && supported.length && !supported.includes(effort)) {
      downgrade('Orca catalog does not support effort ' + effort + ' for ' + model)
    }
    for (let attempt = 0; ; attempt++) {
      try {
        const guards = startGuards(reservation,validateLaunch,recheckReviewers)
        started = startWorker(call,record.effort ? [...args,'--effort',record.effort] : args,cwd,
          {...guards,beforeStart:review ? guards.verify : undefined})
        break
      } catch (error) {
        if (!(error instanceof UnsupportedEffort) || !record.effort) throw error
        if (o.effort || attempt >= 2) {
          const detail = error.cause instanceof Error && 'code' in error.cause && error.cause.code === 'invalid_argument'
            ? 'invalid_argument: ' + error.message : error.message
          throw new Error(detail + effortAdvice(record.effort,supported) +
            (catalogWarning ? ' (' + catalogWarning + ')' : ''))
        }
        downgrade(error.message,attempt === 1)
      }
    }
    installWorker(record,started.dispatchId,started.taskId,started.reviewStart)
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
    if (review && baseline(cwd).sha256 !== snapshot!.sha256) throw new Error('Workspace drift during review launch')
    transaction(s => {
      assertUnchanged(task(s,id),reservation)
      assertWorkerAvailable(s,reservation,record.dispatchId,record.orcaTaskId)
      checkFrozen(s,workspace,record.cwd,actualRoot ?? record.cwd)
      if (dev && !root && s.locks[cwd] !== id) throw new Error('Lost write lock during launch')
      if (dev && Object.values(s.tasks).some(t => t.id !== id && t.role === 'dev' && t.status === 'active' &&
          overlaps(t.cwd,actualRoot ?? record.cwd))) throw new Error('Concurrent worktree writer')
      if (parent) {
        const current = sub ? task(s,parent.id) : activeDev(s,parent.id,parent,id)
        if (review) priorReviewers(s,current,id,reviewers)
        if (sub && (current.role !== 'dev' || current.status !== 'active' || isFrozen(s,current))) {
          throw new Error('Sub-research parent no longer active: ' + parent.id)
        }
        if (!current.children.includes(id)) current.children.push(id)
        if (review) current.latestReview = id
      }
      s.tasks[id] = record
    })
  } catch (error) {
    if (!record.dispatchId && error instanceof ConfirmedStartFailure) {
      const detail = error.message + ' (' + description(record.effort) + ')'
      failReservation(reservation,new Error(detail,{cause:error}),false,undefined,undefined,
        {action:'start-failed-clean',reason:detail})
    }
    const uncertain = Boolean(record.dispatchId) || error instanceof UncertainStart
    failReservation(reservation,error,uncertain,{dispatchId:record.dispatchId,taskId:record.orcaTaskId,path:record.cwd,
      reviewStart:started?.reviewStart},
      description(record.effort))
  }
  if (!advancing && !o.json) {
    const parts = [id,role,record.status,record.dispatchId,description(record.effort)]
    if (record.effortFallback) parts.push(effort + ' -> ' + (record.effort ?? 'default'),record.effortFallback.reason)
    return {...record,text:parts.join(' ')}
  }
  return advancing ? {...record,changedPaths,verification} : verification ? {...record,verification} : record
}
