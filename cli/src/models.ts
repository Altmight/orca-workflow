import { collaborators, type CollaboratorId } from '../../plugin/src/collaboration.ts'
import { modelCatalog } from '../../plugin/src/models.ts'
import type { AgentModelCatalog } from '../../plugin/src/protocol.ts'
import { hostResult, orcaCli, type Adapter } from './orca-adapter.ts'

export function probeModels(agent?: string, workspace?: string, runCli: Adapter = orcaCli) {
  const args = ['agent', 'models', ...(agent ? ['--agent', agent] : [])]
  function fetch(path?: string) {
    return hostResult(runCli(path ? [...args, '--worktree', 'path:' + path] : args,process.cwd()))
  }
  let result
  try { result = fetch(workspace) }
  catch (error) {
    if (!workspace) throw error
    result = fetch()
  }
  const rows = Array.isArray(result) ? result : [result]
  const agents = {} as Record<CollaboratorId, AgentModelCatalog>
  for (const id of collaborators) {
    const row = !agent || id === agent ? rows.find(item => item?.agent === id) : undefined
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
