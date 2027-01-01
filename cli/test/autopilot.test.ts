import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from '../src/arguments.ts'
import { execute } from '../src/commands.ts'
import { extractReviewVerdict } from '../src/finish.ts'
import { alreadySettledExitConfirmed, classifyWorkerFailure, ConfirmedStartFailure, exitConfirmed, isSettledReclaimable, orcaCli, requireRelease, type Adapter } from '../src/orca-adapter.ts'
import type { State, Task } from '../src/state.ts'
import { runtimePaths, workspaceKey } from '../../plugin/src/runtime.ts'

const flag = (args: string[], name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const fence = (verdict: string, extra: Record<string,unknown> = {}) =>
  '\x60\x60\x60ORCA_WF_REVIEW_JSON\n' + JSON.stringify({ verdict, summary: 'Verified evidence', ...extra }) + '\n\x60\x60\x60'

function setup(t: TestContext) {
  const root = mkdtempSync(join(import.meta.dirname, 'fixture-ap-'))
  const home = join(root, 'home')
  const cwd = workspaceKey(join(root, 'work'))
  mkdirSync(cwd)
  const previous = process.env
  process.env = {
    ...previous,
    ORCA_WF_HOME: home,
    GIT_CEILING_DIRECTORIES: root,
    ORCA_WF_SKIP_PREFLIGHT: '1',
    ORCA_CLI_COMMAND: 'no-real-orca',
    ORCA_WF_START_RETRY_DELAY_MS: '0'
  }
  for (const key of [
    'GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','ORCA_WF_MODE','TRIAD_WF_MODE',
    'ORCA_WF_WORKSPACE','TRIAD_WF_WORKSPACE','ORCA_BOT_NAME'
  ]) delete process.env[key]
  t.after(() => {
    process.env = previous
    rmSync(root, { recursive: true, force: true, maxRetries: 6 })
  })
  const calls: string[][] = []
  const hostCalls: string[][] = []
  const mock: Record<string, (args: string[], dir: string) => Record<string,any>> = {}
  let now = Date.now()
  const timing = {
    now: () => now,
    sleep: (ms: number) => { now += ms },
    pollIntervalMs: 1,
    maxPollIntervalMs: 5
  }
  const adapter: Adapter = (args, dir) => {
    assert.equal(existsSync(runtimePaths().state + '.lock'), false, args[0])
    calls.push(args)
    const op = args[0]
    if (mock[op]) return mock[op](args, dir)
    if (op === 'worker-show') {
      const dispatchId = flag(args,'--dispatch')
      const worker = Object.values(state().tasks).find(w=>w.dispatchId===dispatchId)
      return { dispatchId, taskId:worker?.orcaTaskId, worktreeId:'repo::' + dir, followedBy:null,
        state: 'succeeded', stage: 'settled', liveness: 'exited', terminalState: 'released' }
    }
    if (op === 'worker-stop') return { ok: true, processAction: 'closed_agent_terminal' }
    if (op === 'worker-release') return { ok: true, released: true, state: 'released' }
    if (op === 'worker-read') return { messages: [{ role: 'assistant', text: fence('pass') }] }
    if (op === 'send') return { messageId: 'msg-' + calls.length }
    if (op === 'gate-create') return { gate: { id: 'gate-' + calls.length } }
    if (op === 'gate-resolve') return { ok: true, resolved: true, gateId: flag(args, '--id') }
    if (op === 'worker-start') {
      return {
        taskId: flag(args, '--task') ?? 'task_' + calls.length,
        dispatchId: 'ctx_' + calls.length,
        worktree: { path: dir, id: 'repo::' + dir }
      }
    }
    return { ok: true }
  }
  const host: typeof orcaCli = (args) => {
    hostCalls.push(args)
    const agent = flag(args, '--agent')
    if (agent === 'antigravity') {
      return {
        agent: 'antigravity',
        models: [{ id: 'gemini-4-neon', isDefault: true, efforts: ['low','medium','high','xhigh'] }]
      }
    }
    if (agent === 'codex') {
      return {
        agent: 'codex',
        models: [{ id: 'gpt-6-codex', isDefault: true, efforts: ['low','medium','high'] }]
      }
    }
    return {
      agent: agent ?? 'dsh',
      models: [{ id: 'deepseek-chat', isDefault: true, efforts: ['low','medium','high'] }]
    }
  }
  const run = (...args: string[]): any => execute(args, adapter, timing, host)
  const state = (): State => JSON.parse(readFileSync(runtimePaths().state, 'utf8'))
  const edit = (fn: (s: State) => void) => {
    const s = state()
    fn(s)
    writeFileSync(runtimePaths().state, JSON.stringify(s))
  }
  run('mode', 'set', 'team', '--workspace', cwd)
  const dev = (...extra: string[]): Task =>
    run('dispatch', 'dev', '--cwd', cwd, '--task', 'dev', '--goal', 'Implement feature', '--writable', 'src', ...extra)
  const write = (rel = 'src', body = 'updated') => writeFileSync(join(cwd, rel), body)
  return { root, home, cwd, calls, hostCalls, mock, timing, adapter, host, run, state, edit, dev, write,
    advanceNow: (ms: number) => { now += ms } }
}

// ============================================================================
// Deliverable 1: Item-level transcript clipping vs intact ORCA_WF_REVIEW_JSON
// ============================================================================
test('D1: item-level clipping warning on earlier message, tool block or final message allows intact ORCA_WF_REVIEW_JSON', () => {
  const intact = fence('pass', { checks: ['npm test'] })
  // 1. Earlier assistant message had item-level clipping warning, final message intact.
  const earlierClipped = extractReviewVerdict([{
    warnings: ['Oversized transcript text was clipped.'],
    messages: [
      { role: 'assistant', warnings: ['Oversized transcript text was clipped.'], text: 'Long tool dump … (truncated)' },
      { role: 'assistant', text: intact }
    ]
  }])
  assert.equal(earlierClipped.verdict, 'pass')

  // 2. Final assistant message has an earlier tool block with item-level clipping warning + intact text block.
  const toolBlockClipped = extractReviewVerdict([{
    messages: [{
      role: 'assistant',
      blocks: [
        { type: 'tool-call', name: 'read_file', warnings: ['Oversized tool input was clipped.'] },
        { type: 'tool-result', output: 'ok' },
        { type: 'text', text: intact }
      ]
    }]
  }])
  assert.equal(toolBlockClipped.verdict, 'pass')

  // 3. Final assistant message itself carries ONLY item-level clipping warning + intact fence.
  const messageItemClipped = extractReviewVerdict([{
    messages: [{
      role: 'assistant',
      warnings: [{ message: 'Oversized transcript text was clipped.' }],
      text: intact
    }]
  }])
  assert.equal(messageItemClipped.verdict, 'pass')
})

test('D1: clipped/truncated final ORCA_WF_REVIEW_JSON and hard clipping still fail closed', () => {
  const intact = fence('pass')
  // Truncated / broken final block with item-level warning -> STILL rejected with clippingError.
  for (const broken of [
    { messages: [{ role: 'assistant', warnings: ['Oversized transcript text was clipped.'], text: intact.slice(0, -4) }] },
    { messages: [{ role: 'assistant', warnings: ['Oversized tool input was clipped.'], text: intact + '\n… (truncated)' }] },
    { messages: [{ role: 'assistant', warnings: ['Oversized transcript text was clipped.'], text: '```ORCA_WF_REVIEW_JSON\n{"verdict":"pass","summary":"... (truncated)"}\n```' }] },
    { messages: [{ role: 'assistant', warnings: ['Oversized transcript text was clipped.'], text: '```ORCA_WF_REVIEW_JSON\n{broken\n```' }] }
  ]) {
    assert.throws(() => extractReviewVerdict([broken]), /Orca transcript clipping.*--report-file/)
  }

  // Hard clipping / truncation / incomplete / finishReason / limited without nextCursor -> STILL rejected.
  for (const hard of [
    { messages: [{ role: 'assistant', text: intact }], clipped: true },
    { messages: [{ role: 'assistant', text: intact }], truncated: true },
    { messages: [{ role: 'assistant', text: intact }], limited: true },
    { messages: [{ role: 'assistant', clipped: true, text: intact }] },
    { messages: [{ role: 'assistant', truncated: true, text: intact }] },
    { messages: [{ role: 'assistant', finishReason: 'length', text: intact }] },
    { messages: [{ role: 'assistant', stopReason: 'max_tokens', text: intact }] },
    { messages: [{ role: 'assistant', incomplete: true, text: intact }] },
    { messages: [{ role: 'assistant', warnings: [{ details: { code: 'TEXT_TRUNCATED' } }], text: intact }] },
    { messages: [{ role: 'assistant', blocks: [{ type: 'tool-call', clipped: true }, { type: 'text', text: intact }] }] }
  ]) {
    assert.throws(() => extractReviewVerdict([hard]), /clipping|Incomplete clipped|malformed/i)
  }
})

// ============================================================================
// Deliverable 2: stop with alreadySettled: true (no freeze) & contradiction freeze
// ============================================================================
test('D2: stop cleanly settles alreadySettled stopped, succeeded and already-released workers without freezing', t => {
  for (const scenario of ['stopped','succeeded','released','reclaimable-already-released','reclaimable-already-released-str'] as const) {
    const f = setup(t)
    const d = f.dev()
    let releasedCalled = false
    const proof = {ok:true,dispatchId:d.dispatchId,taskId:d.orcaTaskId,worktreeId:d.worktree.slice(3),
      stage:'settled',followedBy:null,liveness:'exited',terminalState:'released'}
    f.mock['worker-stop'] = () => ({ ok: true, alreadySettled: true, dispatchId: d.dispatchId, taskId: d.orcaTaskId })
    if (scenario === 'stopped') {
      f.mock['worker-show'] = () => ({...proof,state:'stopped'})
    } else if (scenario === 'succeeded') {
      f.mock['worker-show'] = () => ({...proof,state:'succeeded'})
    } else if (scenario === 'released') {
      f.mock['worker-show'] = () => ({...proof,state:'released'})
    } else {
      f.mock['worker-show'] = () => releasedCalled
        ? {...proof,state:'stopped'}
        : {...proof,state:'succeeded',liveness:'live',terminalState:'reclaimable'}
      f.mock['worker-release'] = () => {
        releasedCalled = true
        return scenario === 'reclaimable-already-released'
          ? { ok: true, alreadyReleased: true, dispatchId: d.dispatchId, taskId: d.orcaTaskId }
          : { ok: true, status: 'already_released', dispatchId: d.dispatchId, taskId: d.orcaTaskId }
      }
    }
    const stopped = f.run('stop', 'dev', '--reason', 'done')
    assert.equal(stopped.status, 'stopped', scenario)
    assert.deepEqual(f.state().frozen, {}, scenario)
    assert.deepEqual(f.state().locks, {}, scenario)
  }
})

test('D2: stop with alreadySettled still freezes on live, openSession, active or identity contradictions', t => {
  const cases = [
    { name: 'running-live', show: { state: 'running', liveness: 'live' } },
    { name: 'open-session', show: { state: 'stopped', next: 'Run worker-release to close the terminal.' } },
    { name: 'active-flag', show: { state: 'stopped', active: true } },
    { name: 'live-in-stop', stop: { ok: true, alreadySettled: true, liveness: 'live' }, show: { state: 'stopped' } },
    { name: 'live-after-release', show: { state: 'stopped', liveness: 'live', terminalState: 'reclaimable' },
      afterRelease: { state: 'stopped', liveness: 'live' } },
    { name: 'release-denied', show: { state: 'succeeded', stage: 'settled', liveness: 'live', terminalState: 'reclaimable' },
      release: { ok: true, released: false } },
    { name: 'stop-released-false', stop: { ok: true, alreadySettled: true, released: false }, show: { state: 'stopped' } },
    { name: 'show-released-false', show: { state: 'stopped', released: false } },
    { name: 'stop-released-false-exited', stop: { ok: true, alreadySettled: true, released: false }, show: { state: 'stopped', liveness: 'exited' } },
    { name: 'show-released-false-exited', show: { state: 'stopped', liveness: 'exited', released: false } }
  ]
  assert.equal(alreadySettledExitConfirmed({ ok: true, alreadySettled: true, released: false }, { state: 'stopped' }), false)
  assert.equal(alreadySettledExitConfirmed({ ok: true, alreadySettled: true }, { state: 'stopped', released: false }), false)
  assert.equal(isSettledReclaimable({ ok: true, alreadySettled: true, released: false }, { state: 'stopped' }), false)
  assert.equal(isSettledReclaimable({ ok: true, alreadySettled: true }, { state: 'stopped', released: false }), false)
  assert.equal(exitConfirmed({ ok: true, alreadySettled: true, released: false }, { state: 'stopped', liveness: 'exited' }), false)
  assert.equal(exitConfirmed({ ok: true, alreadySettled: true }, { state: 'stopped', liveness: 'exited', released: false }), false)
  for (const c of cases) {
    const f = setup(t)
    const d = f.dev()
    let released = false
    f.mock['worker-stop'] = () => ({ ok: true, alreadySettled: true, dispatchId: d.dispatchId, taskId: d.orcaTaskId, ...(c.stop ?? {}) })
    f.mock['worker-show'] = () => ({ ok: true, dispatchId: d.dispatchId, taskId: d.orcaTaskId, ...(released && c.afterRelease ? c.afterRelease : c.show) })
    f.mock['worker-release'] = () => {
      released = true
      return { ok: true, released: true, dispatchId: d.dispatchId, taskId: d.orcaTaskId, ...(c.release ?? {}) }
    }
    assert.throws(() => f.run('stop', 'dev'), /FROZEN/, c.name)
    assert.equal(f.state().tasks.dev.status, 'FROZEN', c.name)
    assert.equal(f.state().locks[f.cwd], 'dev', c.name)
  }
})

test('D2: stop with alreadySettled freezes on release-refusal statuses and refusal diagnostic text without false positives', t => {
  const refusalStatuses: Array<{ name: string; extra: Record<string, unknown> }> = []
  for (const field of ['status', 'releaseStatus', 'releaseState', 'outcome'] as const) {
    for (const value of ['refused', 'denied', 'rejected'] as const) {
      refusalStatuses.push({ name: `${field}:${value}`, extra: { [field]: value } })
    }
  }
  const refusalDiagnostics: Array<{ name: string; extra: Record<string, unknown> }> = [
    { name: 'detail-release-was-refused', extra: { detail: 'release was refused' } },
    { name: 'detail-release-refused-busy', extra: { detail: 'release refused terminal busy' } },
    { name: 'detail-release-rejected', extra: { detail: 'release rejected' } },
    { name: 'detail-release-denied', extra: { detail: 'release denied' } },
    { name: 'reason-refused-to-release', extra: { reason: 'refused to release terminal' } }
  ]
  const allRefusals = [...refusalStatuses, ...refusalDiagnostics]

  for (const r of allRefusals) {
    const stopWithRefusal = { ok: true, alreadySettled: true, ...r.extra }
    const showClean = { state: 'stopped' }
    const showExited = { state: 'stopped', liveness: 'exited' }
    const showWithRefusal = { state: 'stopped', ...r.extra }
    const showExitedWithRefusal = { state: 'stopped', liveness: 'exited', ...r.extra }

    // Direct helper fail-closed assertions on both stop and show payloads.
    assert.equal(alreadySettledExitConfirmed(stopWithRefusal, showClean), false, 'stop alreadySettledExitConfirmed ' + r.name)
    assert.equal(alreadySettledExitConfirmed({ ok: true, alreadySettled: true }, showWithRefusal), false, 'show alreadySettledExitConfirmed ' + r.name)
    assert.equal(isSettledReclaimable(stopWithRefusal, showClean), false, 'stop isSettledReclaimable ' + r.name)
    assert.equal(isSettledReclaimable({ ok: true, alreadySettled: true }, showWithRefusal), false, 'show isSettledReclaimable ' + r.name)
    assert.equal(exitConfirmed(stopWithRefusal, showExited), false, 'stop exitConfirmed ' + r.name)
    assert.equal(exitConfirmed({ ok: true, alreadySettled: true }, showExitedWithRefusal), false, 'show exitConfirmed ' + r.name)
    assert.throws(() => requireRelease({ ok: true, released: true, dispatchId: 'd', taskId: 't', ...r.extra }, { dispatchId: 'd', orcaTaskId: 't' }), /worker-release/, 'requireRelease ' + r.name)

    // End-to-end stop command MUST freeze when refusal appears on worker-stop or worker-show.
    for (const side of ['stop', 'show'] as const) {
      const f = setup(t)
      const d = f.dev()
      f.mock['worker-stop'] = () => ({
        ok: true, alreadySettled: true, dispatchId: d.dispatchId, taskId: d.orcaTaskId,
        ...(side === 'stop' ? r.extra : {})
      })
      f.mock['worker-show'] = () => ({
        ok: true, dispatchId: d.dispatchId, taskId: d.orcaTaskId, state: 'stopped',
        ...(side === 'show' ? r.extra : {})
      })
      assert.throws(() => f.run('stop', 'dev'), /FROZEN/, `${side}:${r.name}`)
      assert.equal(f.state().tasks.dev.status, 'FROZEN', `${side}:${r.name}`)
      assert.equal(f.state().locks[f.cwd], 'dev', `${side}:${r.name}`)
    }
  }

  // Clean release prose and clean statuses MUST NOT false-positive or freeze.
  for (const clean of [
    { name: 'clean-stopped-already-released-prose', stopExtra: { detail: 'already released' }, showExtra: { state: 'stopped', detail: 'terminal already released' } },
    { name: 'clean-succeeded-released-prose', stopExtra: { detail: 'released' }, showExtra: { state: 'succeeded', stage: 'settled', detail: 'worker released cleanly' } },
    { name: 'clean-released-status', stopExtra: { status: 'released' }, showExtra: { state: 'released', terminalState: 'released', status: 'released' } }
  ]) {
    const f = setup(t)
    const d = f.dev()
    f.mock['worker-stop'] = () => ({ ok: true, alreadySettled: true, dispatchId: d.dispatchId, taskId: d.orcaTaskId, ...clean.stopExtra })
    f.mock['worker-show'] = () => ({ ok:true,dispatchId:d.dispatchId,taskId:d.orcaTaskId,worktreeId:d.worktree.slice(3),
      followedBy:null,stage:'settled',liveness:'exited',terminalState:'released',...clean.showExtra })
    const stopped = f.run('stop', 'dev', '--reason', 'done')
    assert.equal(stopped.status, 'stopped', clean.name)
    assert.deepEqual(f.state().frozen, {}, clean.name)
    assert.deepEqual(f.state().locks, {}, clean.name)
  }
})

// ============================================================================
// Deliverable 3: classifyWorkerFailure()
// ============================================================================
test('D3: classifyWorkerFailure covers all kinds, precedence, live guard, prompt echo isolation and transcript fallback', () => {
  // 1. Cancelled beats usageLimitReached / notSignedIn / startFailed.
  for (const cancelledShow of [
    { state: 'cancelled', liveness: 'exited', failureKind: 'usageLimitReached', lastError: 'Codex reached its usage limit' },
    { state: 'failed', liveness: 'exited', userStopped: true, failureKind: 'notSignedIn' },
    { state: 'failed', liveness: 'exited', cancellation: { requested: true }, stopReason: 'start-failed' },
    { state: 'failed', liveness: 'exited', stopReason: 'user_cancelled', lastError: 'quota_exceeded' }
  ]) {
    const res = classifyWorkerFailure(cancelledShow)
    assert.equal(res.kind, 'cancelled')
    assert.equal(res.retryBlocked, true)
    assert.equal(res.safeToSwitch, false)
  }

  // 2. usageLimitReached on exited worker -> safeToSwitch: true.
  for (const show of [
    { state: 'failed', liveness: 'exited', failureKind: 'usageLimitReached' },
    { state: 'failed', liveness: 'exited', errorCode: 'usage_limit_reached' },
    { state: 'failed', liveness: 'exited', code: 'quota_exceeded' },
    { state: 'failed', liveness: 'exited', reason: 'rate_limit' },
    { state: 'failed', liveness: 'exited', lastError: 'Codex reached its usage limit for this plan' }
  ]) {
    const res = classifyWorkerFailure(show)
    assert.equal(res.kind, 'usageLimitReached', JSON.stringify(show))
    assert.equal(res.retryBlocked, false)
    assert.equal(res.safeToSwitch, true)
  }

  // 3. notSignedIn on exited worker -> safeToSwitch: true.
  for (const show of [
    { state: 'failed', liveness: 'exited', failureKind: 'notSignedIn' },
    { state: 'failed', liveness: 'exited', errorCode: 'not_signed_in' },
    { state: 'failed', liveness: 'exited', code: 'auth_required' },
    { state: 'failed', liveness: 'exited', reason: 'unauthenticated' },
    { state: 'failed', liveness: 'exited', lastError: "Antigravity isn't signed in" }
  ]) {
    const res = classifyWorkerFailure(show)
    assert.equal(res.kind, 'notSignedIn', JSON.stringify(show))
    assert.equal(res.retryBlocked, false)
    assert.equal(res.safeToSwitch, true)
  }

  // 4. startFailed on exited worker -> safeToSwitch: true.
  for (const show of [
    { state: 'failed', liveness: 'exited', terminalState: 'released', failureKind: 'startFailed' },
    { state: 'failed', liveness: 'exited', terminalState: 'released', stopReason: 'start-failed' },
    { state: 'failed', liveness: 'exited', terminalState: 'released', failedStage: 'dispatch_input', lastError: "Antigravity couldn't start" }
  ]) {
    const res = classifyWorkerFailure(show)
    assert.equal(res.kind, 'startFailed', JSON.stringify(show))
    assert.equal(res.retryBlocked, false)
    assert.equal(res.safeToSwitch, true)
  }

  // 5. Live / conflict / unsafe sets safeToSwitch: false even when error kind matches!
  const liveQuota = classifyWorkerFailure({ state: 'failed', liveness: 'live', failureKind: 'usageLimitReached' })
  assert.equal(liveQuota.kind, 'usageLimitReached')
  assert.equal(liveQuota.safeToSwitch, false)

  const reclaimableAuth = classifyWorkerFailure({ state: 'failed', terminalState: 'reclaimable', liveness: 'live', failureKind: 'notSignedIn' })
  assert.equal(reclaimableAuth.kind, 'notSignedIn')
  assert.equal(reclaimableAuth.safeToSwitch, false)

  // 6. Echoed prompt / tool output / request fields are ignored.
  const echoed = classifyWorkerFailure({
    state: 'failed', liveness: 'exited',
    prompt: 'Handle usageLimitReached and notSignedIn errors',
    spec: 'Codex reached its usage limit',
    toolOutput: "Antigravity isn't signed in",
    metadata: { prompt: 'quota_exceeded' }
  })
  assert.equal(echoed.kind, 'other')
  assert.equal(echoed.safeToSwitch, false)

  // 7. Transcript fallback ONLY when worker-show confirms exited + failed/exit-only + !retryBlocked.
  const fromPages = classifyWorkerFailure(
    { state: 'failed', liveness: 'exited' },
    [{ messages: [
      { role: 'user', text: "Antigravity isn't signed in" },
      { role: 'assistant', blocks: [{ type: 'tool-result', output: 'not_signed_in' }, { type: 'text', text: 'Codex reached its usage limit.' }] }
    ] }]
  )
  assert.equal(fromPages.kind, 'usageLimitReached')
  assert.equal(fromPages.safeToSwitch, true)

  // Transcript fallback NEVER overrides succeeded or cancelled or live!
  const succeeded = classifyWorkerFailure(
    { state: 'succeeded', liveness: 'exited' },
    [{ messages: [{ role: 'assistant', text: 'Codex reached its usage limit.' }] }]
  )
  assert.equal(succeeded.kind, 'none')
  assert.equal(succeeded.safeToSwitch, false)

  const cancelledWithPages = classifyWorkerFailure(
    { state: 'cancelled', liveness: 'exited' },
    [{ messages: [{ role: 'assistant', text: 'Codex reached its usage limit.' }] }]
  )
  assert.equal(cancelledWithPages.kind, 'cancelled')
  assert.equal(cancelledWithPages.retryBlocked, true)
  assert.equal(cancelledWithPages.safeToSwitch, false)

  // 8. Top-level tool-call / tool-result / role=tool messages and nested tool blocks are ignored.
  for (const toolMsg of [
    { role: 'assistant', type: 'tool-call', text: 'Codex reached its usage limit for this plan' },
    { role: 'assistant', type: 'tool-result', text: 'Codex reached its usage limit for this plan' },
    { role: 'assistant', type: 'tool-call', content: "Antigravity isn't signed in" },
    { role: 'assistant', type: 'tool-result', error: 'quota_exceeded' },
    { role: 'tool', text: 'Codex reached its usage limit for this plan' },
    { role: 'assistant', content: [
      { type: 'tool-call', text: 'Codex reached its usage limit' },
      { type: 'tool-result', text: "Antigravity isn't signed in" }
    ] }
  ]) {
    const res = classifyWorkerFailure({ state: 'failed', liveness: 'exited' }, [{ messages: [toolMsg] }])
    assert.equal(res.kind, 'other', JSON.stringify(toolMsg))
    assert.equal(res.safeToSwitch, false, JSON.stringify(toolMsg))
  }

  // 9. Cancellation markers inside error / failure / diagnostics branches and filtered pages beat quota/auth/startFailed.
  for (const branchCancelled of [
    { state: 'failed', liveness: 'exited', error: { code: 'cancelled' }, failureKind: 'usageLimitReached' },
    { state: 'failed', liveness: 'exited', error: { message: 'Cancelled by user' }, errorCode: 'not_signed_in' },
    { state: 'failed', liveness: 'exited', failure: { reason: 'user_cancelled' }, stopReason: 'start-failed' },
    { state: 'failed', liveness: 'exited', failure: { detail: 'aborted' }, lastError: 'Codex reached its usage limit' },
    { state: 'failed', liveness: 'exited', failure: 'cancelled', lastError: "Antigravity isn't signed in" },
    { state: 'failed', liveness: 'exited', errors: ['Task was cancelled'], failureKind: 'usageLimitReached' }
  ]) {
    const res = classifyWorkerFailure(branchCancelled)
    assert.equal(res.kind, 'cancelled', JSON.stringify(branchCancelled))
    assert.equal(res.retryBlocked, true, JSON.stringify(branchCancelled))
    assert.equal(res.safeToSwitch, false, JSON.stringify(branchCancelled))
  }

  const pageCancelled = classifyWorkerFailure(
    { state: 'failed', liveness: 'exited', failureKind: 'usageLimitReached' },
    [{ messages: [{ role: 'system', text: 'Worker was cancelled by user' }] }]
  )
  assert.equal(pageCancelled.kind, 'cancelled')
  assert.equal(pageCancelled.retryBlocked, true)
  assert.equal(pageCancelled.safeToSwitch, false)

  // Tool output echoing cancellation does NOT falsely mark a quota failure as cancelled.
  const toolEchoCancel = classifyWorkerFailure(
    { state: 'failed', liveness: 'exited', failureKind: 'usageLimitReached' },
    [{ messages: [{ role: 'assistant', type: 'tool-result', text: 'Cancelled by user' }] }]
  )
  assert.equal(toolEchoCancel.kind, 'usageLimitReached')
  assert.equal(toolEchoCancel.safeToSwitch, true)
})

// ============================================================================
// Deliverable 4: rework --agent switching & reopen startFailed -> fresh fallback
// ============================================================================
test('D4: rework --agent antigravity switches codex dev cleanly without leaking codex model IDs and allows finish/accept', t => {
  const f = setup(t)
  const initial = f.dev('--model', 'gpt-6-codex', '--effort', 'medium')
  assert.equal(initial.agent, 'codex')
  assert.equal(initial.model, 'gpt-6-codex')
  f.write('src', 'v1')

  // Live prior worker blocks switching (never duplicates a live worker).
  f.mock['worker-show'] = () => ({ state: 'running', liveness: 'live' })
  assert.throws(() => f.run('rework', 'dev', '--agent', 'antigravity', '--feedback', 'switch now'), /still active|unverifiable/)
  assert.equal(f.state().tasks.dev.agent, 'codex')

  // Once prior worker is settled/exited, rework --agent antigravity succeeds cleanly.
  f.mock['worker-show'] = () => ({
    dispatchId: initial.dispatchId, taskId: initial.orcaTaskId,
    state: 'succeeded', stage: 'settled', liveness: 'exited', terminalState: 'released',
    worktree: { path: f.cwd, id: 'repo::' + f.cwd }
  })
  const switched = f.run('rework', 'dev', '--agent', 'antigravity', '--feedback', 'switch to agy')
  assert.equal(switched.agent, 'antigravity')
  assert.equal(switched.reworkMode, 'fresh')
  assert.equal(switched.freshReason, 'agent_changed')
  assert.equal(switched.model, 'gemini-4-neon')
  assert.equal(switched.effort, 'high')
  assert.notEqual(switched.dispatchId, initial.dispatchId)
  const startCall = f.calls.findLast(c => c[0] === 'worker-start')!
  assert.equal(flag(startCall, '--agent'), 'antigravity')
  assert.equal(flag(startCall, '--model'), 'gemini-4-neon')
  assert.equal(flag(startCall, '--effort'), 'high')

  // Subsequent review + finish accepts the switched task cleanly.
  f.mock['worker-show'] = (args) => {
    const did = flag(args, '--dispatch')
    return { dispatchId: did, state: 'succeeded', stage: 'settled', liveness: 'exited', terminalState: 'released' }
  }
  const rev = f.run('dispatch', 'review', '--dev-task', 'dev')
  const finished = f.run('finish', 'dev')
  assert.equal(finished.action, 'accepted')
  assert.equal(finished.reviewTask, rev.id)
  assert.equal(f.state().tasks.dev.status, 'accepted')
  assert.deepEqual(f.state().locks, {})
})

test('D4: reopen startFailed with confirmed release automatically warms antigravity catalog and falls back to fresh launch', t => {
  const f = setup(t)
  // Configure workspace so dev uses antigravity
  f.run('mode', 'set', 'team', '--workspace', f.cwd)
  const initial = f.dev()
  f.edit(s => { s.tasks.dev.agent = 'antigravity'; s.tasks.dev.model = 'gemini-4-neon'; s.tasks.dev.effort = 'high' })
  const devState = f.state().tasks.dev
  const reopenDispatch = 'ctx_reopen_fail'
  const reopenTask = 'task_reopen_fail'
  const terminal = 'structworker_reopen_1'
  let reopenReleased = false

  f.mock.send = () => ({
    ok: false,
    result: {
      dispatchId: reopenDispatch, taskId: reopenTask, terminal,
      state: 'failed', failedStage: 'dispatch_input', failureKind: 'startFailed',
      lastError: "Antigravity couldn't start. Send your message to try again.",
      delivery: 'reopened', followUpOf: devState.dispatchId,
      workspace: devState.worktree, residualResources: ['terminal ' + terminal]
    }
  })
  f.mock['worker-show'] = (args) => {
    const did = flag(args, '--dispatch')
    if (did === reopenDispatch) {
      if (!reopenReleased) {
        return {
          ok: true,
          result: {
            dispatchId: reopenDispatch, taskId: reopenTask, terminal,
            state: 'failed', stage: 'dispatch_input', failedStage: 'dispatch_input',
            followUpOf: devState.dispatchId, workspace: devState.worktree,
            liveness: 'live', terminalState: 'reclaimable', exited: false, settled: true,
            residualResources: ['terminal ' + terminal]
          }
        }
      }
      return {
        ok: true,
        result: {
          dispatchId: reopenDispatch, taskId: reopenTask, terminal,
          state: 'failed', stage: 'dispatch_input', failedStage: 'dispatch_input',
          followUpOf: devState.dispatchId, workspace: devState.worktree,
          liveness: 'exited', terminalState: 'released', exited: true, released: true, settled: true,
          residualResources: []
        }
      }
    }
    return {
      ok: true,
      result: {
        dispatchId: devState.dispatchId, taskId: devState.orcaTaskId,
        state: 'succeeded', stage: 'settled', liveness: 'exited', terminalState: 'released',
        workspace: devState.worktree
      }
    }
  }
  f.mock['worker-release'] = (args) => {
    assert.equal(flag(args, '--dispatch'), reopenDispatch)
    reopenReleased = true
    return {
      ok: true,
      result: {
        dispatchId: reopenDispatch, taskId: reopenTask, terminal,
        state: 'released', released: true, terminalState: 'released',
        followUpOf: devState.dispatchId, workspace: devState.worktree
      }
    }
  }

  f.hostCalls.length = 0
  const recovered = f.run('rework', 'dev', '--feedback', 'retry after reopen failure')
  assert.equal(recovered.reworkMode, 'fresh')
  assert.equal(recovered.freshReason, 'reopen_start_failed')
  assert.notEqual(recovered.dispatchId, devState.dispatchId)
  assert.notEqual(recovered.dispatchId, reopenDispatch)
  assert.deepEqual(f.state().frozen, {})
  assert.ok(f.state().audit.some(a => a.action === 'reopen-start-failed-fallback'))
  assert.ok(f.hostCalls.some(c => c[0] === 'agent' && c[1] === 'models' && flag(c, '--agent') === 'antigravity'))
})

// ============================================================================
// Deliverable 5: Bounded unattended autopilot loop
// ============================================================================
test('D5: autopilot argument validation enforces bounds and valid collaborator agents', () => {
  assert.throws(() => parse(['autopilot', 'dev', '--max-rounds', '0']), /--max-rounds/)
  assert.throws(() => parse(['autopilot', 'dev', '--max-rounds', '21']), /--max-rounds/)
  assert.throws(() => parse(['autopilot', 'dev', '--poll-ms', '0']), /--poll-ms/)
  assert.throws(() => parse(['autopilot', 'dev', '--fallback-agent', 'claude']), /--fallback-agent/)
  assert.throws(() => parse(['autopilot', 'dev', '--review-agent', 'invalid']), /--review-agent/)
  assert.throws(() => parse(['autopilot', 'dev', '--review-fallback-agent', 'invalid']), /--review-fallback-agent/)
  assert.throws(() => parse(['autopilot', 'dev', '--total-timeout', '0']), /--total-timeout/)
  const ok = parse([
    'autopilot', 'dev', '--max-rounds', '4', '--timeout', '60', '--total-timeout', '600', '--poll-ms', '10',
    '--agent', 'codex', '--fallback-agent', 'antigravity', '--review-agent', 'codex', '--review-fallback-agent', 'antigravity',
    '--auto-authorize', '--json'
  ])
  assert.equal(ok.options['max-rounds'], '4')
  assert.equal(ok.options['auto-authorize'], 'true')
})

test('D5: autopilot runs dev -> fail review -> rework -> pass review -> accepted', t => {
  const f = setup(t)
  f.dev()
  f.write('src', 'v1')
  let reviewCount = 0
  let polls = 0
  f.mock['worker-show'] = (args) => {
    const did = flag(args, '--dispatch')
    polls++
    if (polls === 1) return { dispatchId: did, state: 'running', liveness: 'live' }
    return { dispatchId: did, taskId:did!.replace('ctx_', 'task_'), followedBy:null,
      state: 'succeeded', stage: 'settled', liveness: 'exited', terminalState: 'released', worktree: { path: f.cwd, id: 'repo::' + f.cwd } }
  }
  f.mock['worker-read'] = () => {
    reviewCount++
    if (reviewCount === 1) return { messages: [{ role: 'assistant', text: fence('fail', { violations: ['missing edge check'] }) }] }
    return { messages: [{ role: 'assistant', text: fence('pass', { checks: ['npm test'] }) }] }
  }
  const out = f.run('autopilot', 'dev', '--poll-ms', '1', '--json')
  assert.equal(out.action, 'accepted')
  assert.equal(out.rounds, 1)
  assert.equal(out.verdict, 'pass')
  assert.equal(out.devAgent, 'codex')
  assert.equal(out.reviewAgent, 'codex')
  assert.equal(f.state().tasks.dev.status, 'accepted')
  assert.deepEqual(f.state().locks, {})
  assert.ok(out.history.some((e: any) => e.step === 'rework_dispatched'))
})

test('identical failures on the same snapshot stop automation and still allow deliberate fresh rework',t => {
  const f = setup(t)
  f.dev('--item','67')
  f.mock.send = () => ({delivery:'follow_up',dispatchId:'fix',taskId:'fix_task',item:67})
  f.write()
  let reads = 0
  f.mock['worker-read'] = () => ({messages:[{role:'assistant',text:fence('fail',{
    summary:'review ' + ++reads, violations:reads === 1 ? ['bad input','bug'] : ['bug','bad  input']
  })}]})
  const out = f.run('autopilot','dev','--auto-authorize','--json')
  assert.equal(out.action,'blocked')
  assert.equal(out.reason,'repeated_failure')
  assert.equal(out.item,'67')
  assert.equal(f.state().tasks.dev.reworkUsed,1)
  assert.equal(f.calls.filter(row=>row[0]==='send').length,1)
  assert.equal(f.run('advance','dev','--auto-rework').reason,'repeated_failure')
  assert.equal(f.run('rework','dev','--feedback','Try a different fixture','--fresh').reworkMode,'fresh')
  assert.equal(flag(f.calls.at(-1)!,'--item'),'67')
  delete f.mock['worker-read']
  assert.equal(f.run('autopilot','dev').action,'accepted')
})

test('an unchanged finding on changed bytes allows another independent round',t => {
  const f = setup(t)
  f.dev()
  f.write()
  let reads = 0
  f.mock['worker-read'] = () => ({messages:[{role:'assistant',text:++reads <= 2 ? fence('fail') : fence('pass')}]})
  f.mock.send = () => {
    f.write('src','revision ' + reads)
    return {messageId:'changed'}
  }
  assert.equal(f.run('autopilot','dev').action,'accepted')
  assert.equal(reads,3)
})

test('same pre-review failure stops automatic rework across invocations',t => {
  const f = setup(t)
  f.dev('--verify-cmd','node -e "process.exit(4)"')
  f.write()
  assert.equal(f.run('advance','dev','--auto-rework').action,'rework_dispatched')
  const out = f.run('autopilot','dev','--auto-authorize')
  assert.equal(out.reason,'repeated_failure')
  assert.equal(f.run('advance','dev','--auto-rework').reason,'repeated_failure')
  assert.equal(f.calls.filter(args=>args[0]==='send').length,1)
})

test('D5: autopilot respects rework gate by default and auto-authorizes only with --auto-authorize', t => {
  // Without --auto-authorize -> gate_required + unlockCommand
  const f1 = setup(t)
  f1.dev('--max-rework', '1')
  f1.write('src', 'v1')
  f1.mock['worker-read'] = () => ({ messages: [{ role: 'assistant', text: fence('fail', { violations: ['bug'] }) }] })
  const gated = f1.run('autopilot', 'dev', '--poll-ms', '1', '--max-rounds', '4', '--json')
  assert.equal(gated.action, 'gate_required')
  assert.ok(gated.gateId)
  assert.match(gated.unlockCommand, /orca-wf authorize-rework dev --gate/)
  assert.equal(f1.state().tasks.dev.status, 'active')

  // With --auto-authorize -> authorizes gate, runs fresh rework, accepts on round 2!
  const f2 = setup(t)
  f2.dev('--max-rework', '1')
  f2.write('src', 'v1')
  let reads = 0
  f2.mock['worker-read'] = () => {
    reads++
    return { messages: [{ role: 'assistant', text: reads <= 2 ? fence('fail', { violations: ['bug ' + reads] }) : fence('pass') }] }
  }
  const auto = f2.run('autopilot', 'dev', '--poll-ms', '1', '--max-rounds', '4', '--auto-authorize', '--json')
  assert.equal(auto.action, 'accepted')
  assert.equal(auto.rounds, 2)
  assert.ok(auto.history.some((e: any) => e.step === 'auto_authorize' && e.reason === 'autopilot-authorize'))
  assert.equal(f2.state().tasks.dev.status, 'accepted')
  assert.equal(f2.state().tasks.dev.rev, 2)
})

test('D5: autopilot blocks immediately on writable_violation, frozen state, cancelled worker and review blocked verdict', t => {
  // 1. writable_violation
  const f1 = setup(t)
  f1.dev()
  f1.write('outside.txt', 'illegal edit')
  const wv = f1.run('autopilot', 'dev', '--poll-ms', '1', '--json')
  assert.equal(wv.action, 'blocked')
  assert.equal(wv.reason, 'writable_violation')
  assert.equal(f1.state().tasks.dev.status, 'active')

  // 2. frozen dev
  const f2 = setup(t)
  f2.dev()
  f2.edit(s => { s.tasks.dev.status = 'FROZEN'; s.frozen[f2.cwd] = ['dev'] })
  const fr = f2.run('autopilot', 'dev', '--poll-ms', '1', '--json')
  assert.equal(fr.action, 'blocked')
  assert.equal(fr.reason, 'frozen')

  // 3. user-cancelled dev worker -> NEVER restarted or switched even with --fallback-agent
  const f3 = setup(t)
  f3.dev()
  f3.mock['worker-show'] = () => ({ state: 'cancelled', liveness: 'exited', failureKind: 'usageLimitReached' })
  const startsBefore = f3.calls.filter(c => c[0] === 'worker-start').length
  const can = f3.run('autopilot', 'dev', '--poll-ms', '1', '--fallback-agent', 'antigravity', '--json')
  assert.equal(can.action, 'blocked')
  assert.equal(can.reason, 'dev_cancelled')
  assert.equal(f3.state().tasks.dev.freezeEvidence?.cancelled,true)
  f3.mock['worker-show'] = () => ({state:'failed',liveness:'exited',terminalState:'released'})
  assert.throws(()=>f3.run('resume','dev'),/FROZEN/)
  assert.equal(f3.calls.filter(c => c[0] === 'worker-start').length, startsBefore)

  // 4. review blocked verdict -> never accepted
  const f4 = setup(t)
  f4.dev()
  f4.write('src', 'ok')
  f4.mock['worker-read'] = () => ({ messages: [{ role: 'assistant', text: fence('blocked', { violations: ['needs spec'] }) }] })
  const blk = f4.run('autopilot', 'dev', '--poll-ms', '1', '--json')
  assert.equal(blk.action, 'blocked')
  assert.equal(blk.verdict, 'blocked')
  assert.equal(f4.state().tasks.dev.status, 'active')
})

test('D5: autopilot switches dev on usageLimitReached once without oscillating and switches review on quota/startFailed', t => {
  // 1. Dev hits usageLimitReached on codex -> switches to antigravity -> succeeds -> review hits usageLimitReached on codex -> stops cleanly & switches to antigravity -> pass!
  const f1 = setup(t)
  const initial = f1.dev()
  f1.write('src', 'v1')
  const dispatchAgents = new Map<string,string>([[initial.dispatchId, 'codex']])
  let codexReviewDispatch: string | undefined
  f1.mock['worker-start'] = (args, dir) => {
    const id = 'ctx_' + f1.calls.length
    const agent = flag(args, '--agent')!
    dispatchAgents.set(id, agent)
    if (agent === 'codex' && (flag(args, '--task-title') ?? '').includes('review')) codexReviewDispatch = id
    return { taskId: flag(args, '--task') ?? 'task_' + f1.calls.length, dispatchId: id, runId:'run_' + id,
      worktree: { path: dir, id: 'repo::' + dir } }
  }
  f1.mock['worker-stop'] = (args) => ({ ok: true, alreadySettled: true, dispatchId: flag(args, '--dispatch') })
  f1.mock['worker-show'] = (args) => {
    const did = flag(args, '--dispatch')!
    if (did === initial.dispatchId) {
      return {
        dispatchId: did, taskId: initial.orcaTaskId,
        state: 'failed', liveness: 'exited', terminalState: 'released',
        failureKind: 'usageLimitReached', lastError: 'Codex reached its usage limit',
        worktree: { path: f1.cwd, id: 'repo::' + f1.cwd }
      }
    }
    if (did === codexReviewDispatch) {
      return {
        dispatchId:did,taskId:did.replace('ctx_', 'task_'),runId:'run_' + did,worktreeId:'repo::' + f1.cwd,stage:'settled',followedBy:null,
        state: 'failed', liveness: 'exited', terminalState: 'released',
        failureKind: 'usageLimitReached', lastError: 'Codex reached its usage limit'
      }
    }
    return {
      dispatchId: did, runId:'run_' + did, state: 'succeeded', stage: 'settled', liveness: 'exited', terminalState: 'released',
      worktree: { path: f1.cwd, id: 'repo::' + f1.cwd }
    }
  }
  const out = f1.run('autopilot', 'dev', '--poll-ms', '1',
    '--fallback-agent', 'antigravity',
    '--review-fallback-agent', 'antigravity', '--json')
  assert.equal(out.action, 'accepted')
  assert.equal(out.devAgent, 'antigravity')
  assert.equal(out.reviewAgent, 'antigravity')
  assert.equal(out.switches.length, 2)
  assert.deepEqual(out.switches.map((s: any) => [s.role, s.from, s.to, s.reason]), [
    ['dev', 'codex', 'antigravity', 'usageLimitReached'],
    ['review', 'codex', 'antigravity', 'usageLimitReached']
  ])
  assert.deepEqual(f1.state().locks, {})

  // 2. Anti-oscillation: if fallback dev ALSO hits usageLimitReached, NEVER bounce back to codex!
  const f2 = setup(t)
  f2.dev()
  f2.mock['worker-show'] = (args) => ({
    dispatchId: flag(args, '--dispatch'),
    state: 'failed', liveness: 'exited', terminalState: 'released',
    failureKind: 'usageLimitReached', lastError: 'Usage limit reached',
    worktree: { path: f2.cwd, id: 'repo::' + f2.cwd }
  })
  const noOsc = f2.run('autopilot', 'dev', '--poll-ms', '1', '--fallback-agent', 'antigravity', '--json')
  assert.equal(noOsc.action, 'blocked')
  assert.equal(noOsc.reason, 'usageLimitReached')
  assert.equal(noOsc.switches.length, 1)
  assert.equal(noOsc.switches[0].to, 'antigravity')
})

test('D5: autopilot handles budget_exhausted, timeout, noop and pre-review verify_failed rework', t => {
  // 1. budget_exhausted
  const f1 = setup(t)
  f1.dev('--max-rework', '5')
  f1.write('src', 'v1')
  f1.mock['worker-read'] = () => ({ messages: [{ role: 'assistant', text: fence('fail', { violations: ['still failing'] }) }] })
  const exhausted = f1.run('autopilot', 'dev', '--poll-ms', '1', '--max-rounds', '2', '--json')
  assert.equal(exhausted.action, 'budget_exhausted')
  assert.equal(exhausted.rounds, 1)

  // 2. timeout
  const f2 = setup(t)
  f2.dev()
  f2.mock['worker-show'] = () => ({ state: 'running', liveness: 'live' })
  const timedOut = f2.run('autopilot', 'dev', '--poll-ms', '1', '--timeout', '1', '--total-timeout', '2', '--json')
  assert.equal(timedOut.action, 'timeout')
  assert.equal(timedOut.stage, 'dev')

  // 3. noop on already accepted task
  const f3 = setup(t)
  f3.dev()
  f3.edit(s => { s.tasks.dev.status = 'accepted'; delete s.locks[f3.cwd] })
  const noop = f3.run('autopilot', 'dev', '--json')
  assert.equal(noop.action, 'noop')

  // 4. pre-review verify_failed triggers rework, then passes!
  const f4 = setup(t)
  const flagFile = join(f4.root, 'pass.flag')
  const verifyScript = join(f4.cwd, 'check.cjs')
  writeFileSync(verifyScript, `const fs = require('node:fs'); process.exit(fs.existsSync(${JSON.stringify(flagFile)}) ? 0 : 1);\n`)
  f4.dev('--verify-cmd', 'node check.cjs')
  f4.write('src', 'v1')
  f4.mock.send = () => {
    writeFileSync(flagFile, 'ok')
    return { messageId: 'rework-sent' }
  }
  const fixed = f4.run('autopilot', 'dev', '--poll-ms', '1', '--json')
  assert.equal(fixed.action, 'accepted')
  assert.equal(fixed.rounds, 1)
  assert.ok(fixed.history.some((e: any) => e.step === 'pre_review_gate_blocked' && e.gateReason === 'verify_failed'))
})

test('D5: autopilot handles dev startFailed bounded resume -> fallback switch, review launch ConfirmedStartFailure fallback, and review cancellation', t => {
  // 1. Dev hits startFailed -> resumes twice -> 3rd startFailed switches to fallback agent -> accepts!
  const f1 = setup(t)
  f1.dev()
  f1.write('src', 'v1')
  let devStarts = 0
  const devDispatches = new Set<string>([f1.state().tasks.dev.dispatchId])
  f1.mock['worker-start'] = (args, dir) => {
    const id = 'ctx_' + f1.calls.length
    const agent = flag(args, '--agent')!
    const isReview = (flag(args, '--task-title') ?? '').includes('review')
    if (!isReview) {
      devStarts++
      if (agent === 'codex') devDispatches.add(id)
    }
    return { taskId: flag(args, '--task') ?? 'task_' + f1.calls.length, dispatchId: id, worktree: { path: dir, id: 'repo::' + dir } }
  }
  f1.mock['worker-show'] = (args) => {
    const did = flag(args, '--dispatch')!
    if (devDispatches.has(did)) {
      return {
        dispatchId: did, taskId: f1.state().tasks.dev.orcaTaskId,
        state: 'failed', liveness: 'exited', terminalState: 'released',
        failureKind: 'startFailed', failedStage: 'dispatch_input', lastError: "Codex couldn't start",
        worktree: { path: f1.cwd, id: 'repo::' + f1.cwd }
      }
    }
    return { dispatchId: did, state: 'succeeded', stage: 'settled', liveness: 'exited', terminalState: 'released', worktree: { path: f1.cwd, id: 'repo::' + f1.cwd } }
  }
  const res1 = f1.run('autopilot', 'dev', '--poll-ms', '1', '--fallback-agent', 'antigravity', '--json')
  assert.equal(res1.action, 'accepted')
  assert.equal(res1.devAgent, 'antigravity')
  assert.equal(res1.history.filter((e: any) => e.step === 'dev_resumed').length, 2)
  assert.equal(res1.switches.length, 1)
  assert.equal(res1.switches[0].reason, 'startFailed')
  assert.ok(devStarts >= 3)

  // 2. Review launch hits exhausted ConfirmedStartFailure -> switches to --review-fallback-agent -> accepts!
  const f2 = setup(t)
  f2.dev()
  f2.write('src', 'v1')
  f2.mock['worker-start'] = (args, dir) => {
    const agent = flag(args, '--agent')!
    if (agent === 'codex') {
      return {
        ok: false,
        result: {
          state: 'failed', failedStage: 'dispatch_input', failureKind: 'startFailed',
          lastError: "Codex couldn't start. Send your message to try again."
        }
      }
    }
    return { taskId: 'task_' + f2.calls.length, dispatchId: 'ctx_' + f2.calls.length, worktree: { path: dir, id: 'repo::' + dir } }
  }
  const res2 = f2.run('autopilot', 'dev', '--poll-ms', '1', '--review-fallback-agent', 'antigravity', '--json')
  assert.equal(res2.action, 'accepted')
  assert.equal(res2.reviewAgent, 'antigravity')
  assert.equal(res2.switches.length, 1)
  assert.deepEqual([res2.switches[0].role, res2.switches[0].from, res2.switches[0].to, res2.switches[0].reason],
    ['review', 'codex', 'antigravity', 'startFailed'])

  // 3. Review worker cancelled -> blocks immediately, NEVER restarts or switches!
  const f3 = setup(t)
  f3.dev()
  f3.write('src', 'v1')
  const rev = f3.run('dispatch', 'review', '--dev-task', 'dev')
  const startsBefore = f3.calls.filter(c => c[0] === 'worker-start').length
  f3.mock['worker-show'] = (args) => flag(args, '--dispatch') === rev.dispatchId
    ? { dispatchId: rev.dispatchId, state: 'cancelled', liveness: 'exited', failureKind: 'usageLimitReached' }
    : { dispatchId: flag(args, '--dispatch'), state: 'succeeded', stage: 'settled', liveness: 'exited', terminalState: 'released' }
  const res3 = f3.run('autopilot', 'dev', '--poll-ms', '1', '--review-fallback-agent', 'antigravity', '--json')
  assert.equal(res3.action, 'blocked')
  assert.equal(res3.reason, 'review_cancelled')
  assert.equal(f3.state().tasks[rev.id].freezeEvidence?.cancelled,true)
  assert.equal(f3.calls.filter(c => c[0] === 'worker-start').length, startsBefore)
})

test('D5: autopilot never records phantom fallback switches on gate_required or failed replacement launches', t => {
  // 1. Dev hits usageLimitReached at rework budget 2/2 (no --auto-authorize) -> gate_required with ZERO phantom switch.
  const f1 = setup(t)
  const d1 = f1.dev('--max-rework', '2')
  f1.edit(s => { s.tasks.dev.reworkUsed = 2; s.tasks.dev.rev = 2 })
  f1.mock['worker-show'] = () => ({
    dispatchId: d1.dispatchId, taskId: d1.orcaTaskId,
    state: 'failed', liveness: 'exited', terminalState: 'released',
    failureKind: 'usageLimitReached', lastError: 'Codex reached its usage limit',
    worktree: { path: f1.cwd, id: 'repo::' + f1.cwd }
  })
  const gated = f1.run('autopilot', 'dev', '--poll-ms', '1', '--fallback-agent', 'antigravity', '--json')
  assert.equal(gated.action, 'gate_required')
  assert.deepEqual(gated.switches, [])
  assert.equal(gated.devAgent, 'codex')
  assert.ok(gated.gateId)

  // 2. Dev hits usageLimitReached and fallback runRework fails (ConfirmedStartFailure) -> blocked with ZERO phantom switch.
  const f2 = setup(t)
  const d2 = f2.dev()
  f2.mock['worker-show'] = () => ({
    dispatchId: d2.dispatchId, taskId: d2.orcaTaskId,
    state: 'failed', liveness: 'exited', terminalState: 'released',
    failureKind: 'usageLimitReached', lastError: 'Codex reached its usage limit',
    worktree: { path: f2.cwd, id: 'repo::' + f2.cwd }
  })
  f2.mock['worker-start'] = () => ({
    ok: false,
    result: {
      state: 'failed', failedStage: 'dispatch_input', failureKind: 'startFailed',
      lastError: "Antigravity couldn't start."
    }
  })
  const devFailed = f2.run('autopilot', 'dev', '--poll-ms', '1', '--fallback-agent', 'antigravity', '--json')
  assert.equal(devFailed.action, 'blocked')
  assert.deepEqual(devFailed.switches, [])
  assert.equal(devFailed.devAgent, 'codex')

  // 3. Review fails -> normal rework hits ConfirmedStartFailure -> fallback also fails -> ZERO phantom switch.
  const f2b = setup(t)
  f2b.dev()
  f2b.write('src', 'v1')
  f2b.mock['worker-read'] = () => ({ messages: [{ role: 'assistant', text: fence('fail', { violations: ['bug'] }) }] })
  f2b.mock['worker-start'] = (args, dir) => {
    const isReview = (flag(args, '--task-title') ?? '').includes('review')
    if (isReview) return { taskId: 'task_' + f2b.calls.length, dispatchId: 'ctx_' + f2b.calls.length, worktree: { path: dir, id: 'repo::' + dir } }
    return {
      ok: false,
      result: {
        state: 'failed', failedStage: 'dispatch_input', failureKind: 'startFailed',
        lastError: "Rework couldn't start."
      }
    }
  }
  const rwStartFailed = f2b.run('autopilot', 'dev', '--poll-ms', '1', '--fresh', '--fallback-agent', 'antigravity', '--json')
  assert.equal(rwStartFailed.action, 'blocked')
  assert.equal(rwStartFailed.reason, 'startFailed')
  assert.deepEqual(rwStartFailed.switches, [])
  assert.equal(rwStartFailed.devAgent, 'codex')

  // 3. Review hits usageLimitReached, stops cleanly, then replacement review dispatch fails -> ZERO phantom switch.
  const f3 = setup(t)
  const d3 = f3.dev()
  f3.write('src', 'v1')
  let codexReviewDispatch: string | undefined
  f3.mock['worker-start'] = (args, dir) => {
    const agent = flag(args, '--agent')!
    if (agent === 'antigravity') {
      return {
        ok: false,
        result: {
          state: 'failed', failedStage: 'dispatch_input', failureKind: 'startFailed',
          lastError: "Antigravity couldn't start."
        }
      }
    }
    const id = 'ctx_' + f3.calls.length
    codexReviewDispatch = id
    return { taskId: 'task_' + f3.calls.length, dispatchId: id, worktree: { path: dir, id: 'repo::' + dir } }
  }
  f3.mock['worker-stop'] = (args) => ({ ok: true, alreadySettled: true, dispatchId: flag(args, '--dispatch') })
  f3.mock['worker-show'] = (args) => {
    const did = flag(args, '--dispatch')!
    if (did === codexReviewDispatch) {
      return {
        dispatchId:did,taskId:did.replace('ctx_', 'task_'),worktreeId:'repo::' + f3.cwd,stage:'settled',followedBy:null,
        state: 'failed', liveness: 'exited', terminalState: 'released',
        failureKind: 'usageLimitReached', lastError: 'Codex reached its usage limit'
      }
    }
    return {
      dispatchId: did, taskId: d3.orcaTaskId, state: 'succeeded', stage: 'settled',
      liveness: 'exited', terminalState: 'released', worktree: { path: f3.cwd, id: 'repo::' + f3.cwd }
    }
  }
  const revFailed = f3.run('autopilot', 'dev', '--poll-ms', '1', '--review-fallback-agent', 'antigravity', '--json')
  assert.equal(revFailed.action, 'blocked')
  assert.deepEqual(revFailed.switches, [])
  assert.equal(revFailed.reviewAgent, 'codex')

  // 4. Initial review dispatch hits ConfirmedStartFailure, replacement review dispatch also fails -> ZERO phantom switch.
  const f4 = setup(t)
  f4.dev()
  f4.write('src', 'v1')
  f4.mock['worker-start'] = () => ({
    ok: false,
    result: {
      state: 'failed', failedStage: 'dispatch_input', failureKind: 'startFailed',
      lastError: "Worker couldn't start."
    }
  })
  const revStartFailed = f4.run('autopilot', 'dev', '--poll-ms', '1', '--review-fallback-agent', 'antigravity', '--json')
  assert.equal(revStartFailed.action, 'blocked')
  assert.equal(revStartFailed.reason, 'review_start_failed')
  assert.deepEqual(revStartFailed.switches, [])
  assert.equal(revStartFailed.reviewAgent, 'codex')
})
