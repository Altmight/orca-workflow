import { collaborators, type CollaboratorId } from '../../plugin/src/collaboration.ts'
import { modelCatalog } from '../../plugin/src/models.ts'
import type { AgentModelCatalog } from '../../plugin/src/protocol.ts'
import { errorSignals, transient } from '../../plugin/src/transient.ts'
import { hostResult, orcaCli, orcaTimeoutMs, type Adapter } from './orca-adapter.ts'

// The CLI translates --workspace to --worktree. Accept a rejection of either
// spelling only when it accounts for the entire diagnostic. Extra text could
// describe an invalid selector, a missing argument or an unrelated failure.
function scopeRejection(line: string) {
  const text = line.replace(/(['"\x60])((?:--)?(?:workspace|worktree))\1/gi, '$2')
    .replace(/\s+/g, ' ').replace(/\.$/, '')
  if (/^unsupported (?:option|flag):? (?:workspace|worktree)$/i.test(text)) return true
  const flag = /(?:^|[: ])--(?:workspace|worktree)(?=[: ]|$)/i.exec(text)
  if (!flag) return false
  const before = text.slice(0, flag.index).replace(/:?\s*$/, '')
  const after = text.slice(flag.index + flag[0].length).replace(/^:?\s*/, '')
  if (!before) {
    return /^(?:(?:option|flag|argument) )?(?:is )?(?:not supported|unsupported|unknown|unrecogni[sz]ed)(?: (?:option|flag|argument))?$/i.test(after)
  }
  if (/^(?:unknown|unrecogni[sz]ed|unexpected) (?:command[- ]line )?(?:option|flag|arguments?)$/i.test(before)) {
    return !after || /^found$/i.test(after)
  }
  if (/^(?:unsupported|invalid) (?:option|flag)$/i.test(before)) return !after
  return /^(?:(?:orca|this command|agent models) )?does not (?:support|accept)(?: the)?(?: (?:option|flag|argument))?$/i.test(before) &&
    (!after || /^(?:option|flag|argument)$/i.test(after))
}

function unsupportedScopeOption(error: unknown) {
  let rejected = false
  for (const line of errorSignals(error).split(/\r?\n/)) {
    // A generic code may accompany the explicit message, but cannot by
    // itself justify selecting a global model.
    const detail = line.trim().replace(/^error:\s*/i, '')
      .replace(/^(?:invalid_argument|unsupported|(?:unsupported|unknown)_(?:option|flag))(?::\s*|$)/i, '')
    if (!detail) continue
    if (!scopeRejection(detail)) return false
    rejected = true
  }
  return rejected
}

export function probeModels(agent?: string, workspace?: string, runCli: Adapter = orcaCli) {
  const deadline = Date.now() + orcaTimeoutMs(['agent','models'])
  function fetch(target?: string, path?: string, singleAttempt = false) {
    const args = ['agent', 'models', ...(target ? ['--agent', target] : [])]
    const result = hostResult(runCli(path ? [...args, '--worktree', 'path:' + path] : args, process.cwd(), {deadline, singleAttempt}))
    return Array.isArray(result) ? result : [result]
  }
  let rows
  try { rows = fetch(agent, workspace) }
  catch (error) {
    if (!workspace || !unsupportedScopeOption(error)) throw error
    workspace = undefined
    rows = fetch(agent)
  }
  const agents = {} as Record<CollaboratorId, AgentModelCatalog>
  for (const id of collaborators) {
    let row = !agent || id === agent ? rows.find(item => item?.agent === id) : undefined
    if (process.env.ORCA_WF_NO_RETRY !== '1' && transient(row?.error, 'model-row') && Date.now() < deadline) {
      // The repair is itself the retry. Keep the original deadline and scope.
      try { row = fetch(id, workspace, true).find(item => item?.agent === id) ?? row }
      catch { /* Retain the original diagnostic alongside healthy rows. */ }
    }
    agents[id] = modelCatalog(id, row)
  }
  return { agents, fetchedAt: new Date().toISOString() }
}

export function resolveDefaultModel(agent: CollaboratorId, hostCall: Adapter = orcaCli, workspace?: string): string | undefined {
  const catalog = probeModels(agent, workspace, hostCall).agents[agent]
  if (catalog.error) throw new Error(catalog.error)
  return (catalog.models.find(m => m.isDefault) ?? catalog.models[0])?.id
}

// A failed read-only lookup cannot create an uncertain worker launch.
export class ModelLookupError extends Error {}

export function launchModel(agent: CollaboratorId, model: string | undefined, effort: string | undefined,
  hostCall: Adapter, cwd: string) {
  if (model?.trim() || !effort?.trim()) return model?.trim() || undefined
  try {
    const id = resolveDefaultModel(agent,hostCall,cwd)
    if (id) return id
    throw new Error('empty model catalog')
  } catch (error) {
    throw new ModelLookupError('Cannot use --effort "' + effort + '" for agent "' + agent +
      '" without --model: could not resolve a default model from Orca (' + String(error) + ')')
  }
}
