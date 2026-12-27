import { collaborators, type CollaboratorId } from '../../plugin/src/collaboration.ts'
import { modelCatalog } from '../../plugin/src/models.ts'
import type { AgentModelCatalog } from '../../plugin/src/protocol.ts'
import { hostResult, orcaCli } from './orca-adapter.ts'

export function probeModels(agent?: string, workspace?: string, runCli = orcaCli) {
  const args = ['agent', 'models', ...(agent ? ['--agent', agent] : [])]
  function fetch(path?: string) {
    return hostResult(runCli(path ? [...args, '--worktree', 'path:' + path] : args))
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
