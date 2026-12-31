import { collaborators } from './collaboration.ts'
import type { Bot } from './policy.ts'
import type { SyncOrcaChanges, SyncOrcaExpectedChange, SyncOrcaPreview } from './protocol.ts'

// Share the exact validation and ordering between the displayed preview and
// the worker's fresh comparison before apply. Host access stays in the worker.
export const unsafeArgument = /^\s*-|[\x00-\x1f\x7f;&|<>$%!"'^()*?{}\x60]/

export function checkedChanges(input: unknown, scope?: Bot): SyncOrcaChanges {
  if (!Array.isArray(input) || !input.length) throw new Error('Missing expectedChanges')
  const seen = new Set<Bot>()
  const changes: SyncOrcaExpectedChange[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid expectedChanges')
    const row: Record<string, unknown> = item
    const keys = Object.keys(row)
    const { bot, current } = row
    const selection: { model?: string; effort?: string } = {}
    for (const key of ['model','effort'] as const) {
      if (!Object.hasOwn(row,key)) continue
      const value = row[key]
      if (typeof value !== 'string' || !value || value !== value.trim() || unsafeArgument.test(value)) throw new Error('Invalid expectedChanges')
      selection[key] = value
    }
    const desired = collaborators.find(id => id === row.desired)
    if ((bot !== 'lead' && bot !== 'scholar') || (scope && bot !== scope) || seen.has(bot) ||
        typeof current !== 'string' || !current || current.trim() !== current || unsafeArgument.test(current) ||
        !desired || current === desired || keys.length !== 3 + Object.keys(selection).length ||
        keys.some(key => !['bot', 'current', 'desired', 'model', 'effort'].includes(key))) {
      throw new Error('Invalid expectedChanges')
    }
    seen.add(bot)
    changes.push({ bot, current, desired, ...selection })
  }
  const [first, ...rest] = changes.sort((a, b) => a.bot.localeCompare(b.bot))
  return [first, ...rest]
}

export function driftChanges(report: SyncOrcaPreview): SyncOrcaChanges | null {
  const drift = report.bots.filter(row => row.status === 'drift')
    .map(({ bot, current, desired, model, effort }) => ({ bot, current, desired,
      ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) }))
  return drift.length ? checkedChanges(drift) : null
}
