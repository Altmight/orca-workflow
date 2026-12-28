import { appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runtimePaths } from '../../plugin/src/runtime.mjs'
import { isFrozen, previewState, transaction,                       } from './state.mjs'

function components(state       ) {
  const links = new Map(Object.keys(state.tasks).map(id => [id,new Set        ()]))
  for (const t of Object.values(state.tasks)) {
    for (const id of [t.parent,...(t.children ?? [])]) {
      if (!id || !links.has(id)) continue
      links.get(id) .add(t.id)
      links.get(t.id) .add(id)
    }
  }
  const groups           = []
  for (const id of links.keys()) {
    const group = new Set([id])
    for (const member of group) {
      for (const next of links.get(member) ) group.add(next)
      links.delete(member)
    }
    groups.push([...group].map(key => state.tasks[key]))
  }
  return groups
}

export function prune(o                       , now = Date.now()) {
  const match = /^(\d+(?:\.\d+)?)([dhm])$/.exec(o['older-than'] ?? '7d')
  const age = match && Number(match[1]) * (match[2] === 'd' ? 86400000 : match[2] === 'h' ? 3600000 : 60000)
  if (!age || !Number.isFinite(age)) throw new Error('Expected a positive --older-than duration in d, h or m')
  const keep = Number(o['keep-audit'] ?? 100)
  const dryRun = Boolean(o['dry-run'])
  const archivePath = join(dirname(runtimePaths().state),'state-archive.jsonl')
  const withState = dryRun ? previewState : transaction
  return withState(state => {
    const leases = new Set(Object.values(state.locks))
    const auditTimes = new Map               ()
    for (const entry of state.audit) {
      const at = Date.parse(entry.at)
      if (Number.isFinite(at)) auditTimes.set(entry.task,Math.max(at,auditTimes.get(entry.task) ?? -Infinity))
    }
    let skippedNoTimestamp = 0, archivedGroups = 0
    const tasks         = []
    for (const group of components(state)) {
      if (group.some(t => isFrozen(state,t) || t.operation || leases.has(t.id) ||
          (t.status !== 'stopped' && (t.pendingGateId || t.gateId)) ||
          !(t.role === 'dev' ? ['accepted','stopped'] : ['accepted','stopped','completed','stale']).includes(t.status))) continue
      if (!o.all) {
        let latest = -Infinity
        for (const t of group) {
          const time = Date.parse(t.completedAt || t.updatedAt || t.createdAt || '')
          if (Number.isFinite(time)) latest = Math.max(latest,time)
        }
        if (!Number.isFinite(latest)) {
          for (const t of group) latest = Math.max(latest,auditTimes.get(t.id) ?? -Infinity)
        }
        if (!Number.isFinite(latest)) { skippedNoTimestamp++; continue }
        if (latest > now - age) continue
      }
      archivedGroups++
      tasks.push(...group)
    }
    const audit = state.audit.slice(0,Math.max(0,state.audit.length - keep))
    const prunedTaskIds = tasks.map(t => t.id)
    const result = {dryRun,archivePath,archivedGroups,archivedTasks:tasks.length,archivedAudit:audit.length,
      keptTasks:Object.keys(state.tasks).length - tasks.length,keptAudit:state.audit.length - audit.length,
      skippedNoTimestamp,prunedTaskIds,text:(dryRun ? 'Would archive ' : 'Archived ') +
        tasks.length + ' tasks and ' + audit.length + ' audit entries. No timestamp: ' + skippedNoTimestamp}
    if (!dryRun && (tasks.length || audit.length)) {
      const archivedAt = new Date(now).toISOString()
      const lines = (kind        , records           ) => records.map(record => JSON.stringify({archivedAt,kind,record}))
      appendFileSync(archivePath,[...lines('task',tasks),...lines('audit',audit)].join('\n') + '\n',{mode:0o600,flush:true})
      for (const id of prunedTaskIds) delete state.tasks[id]
      state.audit.splice(0,audit.length)
    }
    return result
  })
}
