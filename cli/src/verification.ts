import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { activeDev, assertUnchanged, lastFailedCheck, transaction, type Task } from './state.ts'
import { baseline, writableScope } from './workspace.ts'
import { checkVerifyCommand, hasPrivateData } from './privacy.ts'

export const reproGuidance = 'For fixes, give a minimal safe repro or test file:line, expected vs observed, before and after exit codes or why unavailable. Omit raw logs and private data.'
export const riskGuidance = 'Blast radius: identify the safety invariant, affected callers and wire/JSON, storage or bundle boundaries. Cite executed checks vs inspection. Separate Cleared from Risks.'

// The command already lives on the dev task. Project only the evidence needed
// by the reviewer and coordinator, with no copy of command output or argv.
export function verificationEvidence(dev: Task) {
  const result = dev.verifyResult
  if (!result) return
  const before = result.before ? {source:'runner',...result.before} :
    dev.beforeExit ? {source:'reported',exitCode:dev.beforeExit} : undefined
  const {ok,exitCode,baselineSha,at} = result
  return {check:'verifyCmd',before,after:{ok,exitCode,baselineSha,at}}
}

function diagnostic(text: string) {
  return hasPrivateData(text) ? '[sensitive diagnostics omitted]' : excerpt(text)
}

export function excerpt(text: string, limit = 1600) {
  if (text.length <= limit) return text
  const marker = '\n...[truncated]...\n'
  const head = Math.floor((limit - marker.length) / 2)
  return text.slice(0,head) + marker + text.slice(head + marker.length - limit)
}

export function runnerResult(run: {status:number|null; signal:string|null; stdout:string; stderr:string; error?:Error}) {
  try {
    const data = JSON.parse(run.stdout)
    if (run.status === 0 && !run.error && !run.signal && typeof data.output === 'string' &&
        typeof data.timedOut === 'boolean' && (data.exitCode === null || Number.isInteger(data.exitCode))) {
      const exitCode = data.timedOut || data.signal ? null : data.exitCode
      const reason = data.timedOut ? 'Verification timed out. ' : data.signal ? 'Verification interrupted. ' : ''
      return {ok:exitCode === 0,exitCode,summary:reason + diagnostic(data.output.trim()).slice(0,1600-reason.length)}
    }
  } catch { /* Include runner diagnostics below. */ }
  const expired = (run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
  const summary = 'Verification runner failed (status ' + run.status + ', signal ' + run.signal + '): ' +
    (expired ? 'Outer deadline exceeded, process tree cleanup unconfirmed. ' : '') +
    diagnostic([run.error?.message,run.stderr,run.stdout].filter(Boolean).join('\n'))
  return {ok:false,exitCode:null,summary:excerpt(summary)}
}

export class GateFailure extends Error {
  reason: 'writable_violation' | 'empty_diff' | 'verify_failed'
  changedPaths: string[]
  violations: string[]
  verifySummary?: string
  baselineSha?: string
  constructor(reason: GateFailure['reason'], message: string, scope: ReturnType<typeof writableScope>, summary?: string, baselineSha?: string) {
    super(message)
    this.reason = reason
    this.changedPaths = scope.changedPaths
    this.violations = scope.violations
    this.verifySummary = summary
    this.baselineSha = baselineSha
  }
}

function enforceScope(scope: ReturnType<typeof writableScope>, failure = '') {
  if (scope.violations.length) throw new GateFailure('writable_violation',
    failure + 'Changes outside --writable scope: ' + scope.violations.join(', '),scope)
}

// A failed command may persist diagnostics. Reject all other task changes.
export function afterVerification(dev: Task) {
  const current = transaction(state => activeDev(state,dev.id))
  assertUnchanged({...current,verifyResult:dev.verifyResult,updatedAt:dev.updatedAt,updateSequence:dev.updateSequence},dev)
  return current
}

// Bracket the scope scan and command with digests. Only persist a pass after
// checking the same dev snapshot and the entire cumulative writable scope.
export function prepareVerification(dev: Task, requireChanges = false) {
  checkVerifyCommand(dev.verifyCmd)
  const initial = baseline(dev.cwd)
  const scope = writableScope(dev)
  enforceScope(scope)
  if (requireChanges && !scope.changedPaths.length) throw new GateFailure('empty_diff','No changes since dev started',scope,undefined,initial.sha256)
  const cached = dev.verifyResult?.ok && dev.verifyResult.baselineSha === initial.sha256
  let result
  if (dev.verifyCmd && !cached) {
    const ms = Number(process.env.ORCA_WF_VERIFY_TIMEOUT_MS)
    const timeout = Number.isInteger(ms) && ms > 0 && ms <= 2147483647 ? ms : 120000
    // Windows allows 10s for job setup and 5s for termination/confirmation
    // inside the runner. Keep the existing 5s for startup and JSON delivery.
    const grace = process.platform === 'win32' ? 20000 : 5000
    const run = spawnSync(process.execPath,[fileURLToPath(new URL('./verify-runner.mjs',import.meta.url))],{
      cwd:dev.cwd, input:dev.verifyCmd, encoding:'utf8', windowsHide:true, timeout:timeout + grace, maxBuffer:65536
    })
    const before = lastFailedCheck(dev)
    result = {...runnerResult(run),baselineSha:initial.sha256,at:new Date().toISOString(),before}
    transaction(state => activeDev(state,dev.id,dev))
  }
  const failure = result && !result.ok ? 'Verification failed (exit ' + result.exitCode + '): ' + result.summary : ''
  try {
    const finalScope = result ? writableScope(dev) : scope
    enforceScope(finalScope,failure ? failure + '\n' : '')
    if (failure) throw new GateFailure('verify_failed',failure,finalScope,result!.summary,initial.sha256)
    if (baseline(dev.cwd).sha256 !== initial.sha256) {
      throw new Error('Workspace drift during verification. Retry on an unchanged baseline.')
    }
  } catch (error) {
    if (result) result.ok = false
    throw error
  } finally {
    if (result) dev = transaction(state => {
      const current = activeDev(state,dev.id,dev)
      current.verifyResult = result
      return current
    })
  }
  return {dev,baseline:initial,changedPaths:scope.changedPaths}
}
