import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { checkFrozen, task, transaction, type Task } from './state.ts'
import { assertWritableScope, baseline } from './workspace.ts'

function identity(dev: Task) {
  return JSON.stringify([dev.dispatchId,dev.cwd,dev.verifyCmd,dev.rev,dev.reworkUsed,dev.latestReview,dev.writable])
}

// No state lock is held while the shell runs. Passes are bound to both
// the task and the exact pre-command workspace, including the Git HEAD.
export function prepareVerification(id: string) {
  const plan = transaction(state => {
    const dev = task(state,id)
    checkFrozen(state,dev.workspace,dev.cwd)
    if (dev.role !== 'dev' || dev.status !== 'active') throw new Error('Expected active dev task')
    if (!dev.verifyCmd) return
    assertWritableScope(dev)
    const baselineSha = baseline(dev.cwd).sha256
    const cached = dev.verifyResult?.ok && dev.verifyResult.baselineSha === baselineSha ? dev.verifyResult : undefined
    return {cwd:dev.cwd, cmd:dev.verifyCmd, key:identity(dev), baselineSha, cached}
  })
  if (!plan) return
  if (plan.cached) return {key:plan.key, result:plan.cached, cached:true}
  const run = spawnSync(process.execPath,[join(import.meta.dirname,'verify-runner.mjs')],{
    cwd:plan.cwd, input:plan.cmd, encoding:'utf8', windowsHide:true, timeout:125000, maxBuffer:65536
  })
  const {exitCode,summary} = run.status === 0 ? JSON.parse(run.stdout) :
    {exitCode:null,summary:run.error?.message || run.stderr.slice(-4096)}
  return {key:plan.key, cached:false, result:{ok:false,exitCode,baselineSha:plan.baselineSha,at:new Date().toISOString(),summary}}
}

export function enforceGates(dev: Task, pending: ReturnType<typeof prepareVerification>) {
  if (pending) {
    if (pending.key !== identity(dev)) throw new Error('Task changed during verification')
    if (!pending.cached) dev.verifyResult = pending.result
  }
  const failure = pending && pending.result.exitCode !== 0 ?
    'Verification failed (exit ' + pending.result.exitCode + '): ' + pending.result.summary : undefined
  // The state lock serializes CLI callers, not filesystem writers. Bracket
  // the scope scan with digests and reuse that very snapshot for the decision.
  const before = baseline(dev.cwd)
  try { assertWritableScope(dev) }
  catch (error) {
    if (failure) throw new Error(failure + '\n' + String(error))
    throw error
  }
  if (failure) throw new Error(failure)
  const current = baseline(dev.cwd)
  if (before.sha256 !== current.sha256) throw new Error('Workspace drift during writable scope check')
  if (!dev.verifyCmd) return current
  if (!pending || pending.result.baselineSha !== current.sha256 ||
      dev.verifyResult?.baselineSha !== current.sha256 || (pending.cached && !dev.verifyResult.ok)) {
    throw new Error('Workspace drift during verification. Retry on an unchanged baseline.')
  }
  dev.verifyResult.ok = true
  return current
}
