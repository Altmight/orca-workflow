import { collaborators, helperAgents, type CollaboratorId } from './collaboration.ts'
import { errorSignals, transient } from './transient.ts'
import type { AgentModelCatalog, AgentModelOption } from './protocol'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

// Model IDs are opaque. In particular, DSH passes a serialized provider/model pair.
export function flashModel<T extends { id: string; label: string }>(models: readonly T[]) {
  return models.find(m => m.id === 'deepseek-flash') ??
    models.find(m => {
      try { const pair = JSON.parse(m.id); return Array.isArray(pair) && pair[1] === 'deepseek-flash' }
      catch { return /^DeepSeek-V4\.1-Flash$/i.test(m.label) }
    })
}

export function modelCatalog(agent: CollaboratorId, row: unknown): AgentModelCatalog {
  const catalog: AgentModelCatalog = { agent, models: [] }
  if (!isRecord(row) || row.agent !== agent) return catalog
  if (row.modelsDifferByWorkspace === true) catalog.modelsDifferByWorkspace = true
  // Keep structured diagnostics across the CLI's string-only catalog boundary.
  // Use the retry classifier's own inputs so stdout and results stay excluded.
  const diagnostic = errorSignals(row.error)
  if (nonempty(diagnostic)) catalog.error = diagnostic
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
      const value = isRecord(e) ? e.value : e
      if (!nonempty(value) || values.has(value)) continue
      values.add(value)
      option.efforts.push({ value, label: isRecord(e) && nonempty(e.label) ? e.label : value })
    }
    if (nonempty(entry.defaultEffort) && values.has(entry.defaultEffort)) option.defaultEffort = entry.defaultEffort
    catalog.models.push(option)
  }
  return catalog
}

export async function repairModelRows(output: Record<string, unknown>, retry: (id: CollaboratorId) => Promise<Record<string, unknown>>) {
  if (!isRecord(output.agents)) return output
  const agents = { ...output.agents }
  await Promise.all(collaborators.map(async id => {
    const row = agents[id]
    if (!isRecord(row) || row.agent !== id || !transient(row.error, 'model-row')) return
    try {
      const next = (await retry(id)).agents
      if (isRecord(next) && modelCatalog(id, next[id]).models.length) agents[id] = next[id]
    } catch { /* Keep this row's original error and all healthy catalogs. */ }
  }))
  return { ...output, agents }
}

export function readAgentModels(output: Record<string, unknown>) {
  if (nonempty(output.error)) throw new Error(output.error)
  if (!isRecord(output.agents)) throw new Error('模型目录格式无效')
  const agents: Partial<Record<CollaboratorId, AgentModelCatalog>> = {}
  for (const id of helperAgents) {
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
