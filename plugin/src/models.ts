import { collaborators, type CollaboratorId } from './collaboration.ts'
import type { AgentModelCatalog, AgentModelOption } from './protocol'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

// Model IDs are opaque. In particular, DSH passes a serialized provider/model pair.
export function modelCatalog(agent: CollaboratorId, row: unknown): AgentModelCatalog {
  const catalog: AgentModelCatalog = { agent, models: [] }
  if (!isRecord(row) || row.agent !== agent) return catalog
  if (row.modelsDifferByWorkspace === true) catalog.modelsDifferByWorkspace = true
  if (nonempty(row.error)) catalog.error = row.error
  if (!Array.isArray(row.models)) return catalog
  const ids = new Set<string>()
  for (const entry of row.models) {
    if (!isRecord(entry) || !nonempty(entry.id) || ids.has(entry.id)) continue
    ids.add(entry.id)
    const option: AgentModelOption = {
      id: entry.id, label: nonempty(entry.label) ? entry.label : entry.id,
      isDefault: entry.isDefault === true, efforts: []
    }
    if (nonempty(entry.description)) option.description = entry.description
    const values = new Set<string>()
    for (const e of Array.isArray(entry.efforts) ? entry.efforts : []) {
      if (!isRecord(e) || !nonempty(e.value) || values.has(e.value)) continue
      values.add(e.value)
      option.efforts.push({ value: e.value, label: nonempty(e.label) ? e.label : e.value })
    }
    if (nonempty(entry.defaultEffort) && values.has(entry.defaultEffort)) option.defaultEffort = entry.defaultEffort
    catalog.models.push(option)
  }
  return catalog
}

export function readAgentModels(output: Record<string, unknown>) {
  if (nonempty(output.error)) throw new Error(output.error)
  if (!isRecord(output.agents)) throw new Error('模型目录格式无效')
  const agents: Partial<Record<CollaboratorId, AgentModelCatalog>> = {}
  for (const id of collaborators) {
    if (Object.hasOwn(output.agents, id)) agents[id] = modelCatalog(id, output.agents[id])
  }
  if (!Object.values(agents).some(c => c.models.length)) {
    throw new Error(Object.values(agents).find(c => c.error)?.error ?? '未探测到可用模型')
  }
  return { agents, fetchedAt: nonempty(output.fetchedAt) ? output.fetchedAt : undefined }
}

export function simulatedModels() {
  const efforts = [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }]
  return {
    fetchedAt: '2026-12-27T02:05:00.000Z',
    agents: {
      antigravity: { agent: 'antigravity', models: [
        { id: 'gemini-4-neon', label: 'Gemini Neon', isDefault: true, efforts, defaultEffort: 'high' },
        { id: 'orchestrator', label: 'Orchestrator (Neon)', isDefault: false, efforts: [] }
      ] },
      codex: { agent: 'codex', modelsDifferByWorkspace: true, models: [
        { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', isDefault: true, efforts, defaultEffort: 'high' },
        { id: 'fast', label: 'Fast', isDefault: false, efforts: efforts.slice(0, 1) }
      ] },
      dsh: { agent: 'dsh', models: [
        { id: '["deepseek-account","deepseek-flash"]', label: 'DeepSeek Flash', isDefault: true, efforts }
      ] }
    }
  } as const
}
