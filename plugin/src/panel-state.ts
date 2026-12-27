import { atom, read, set, update, plugin } from 'orca'
import type { ActionRequest, PanelStateSnapshot } from './protocol'

export const state = atom<PanelStateSnapshot | null>('snapshot', null)
export const tab = atom('workbenchTab', 'overview', { persist: 'workspace' })
export const saving = atom('saving', false)
export const error = atom('error', '')
export const success = atom('success', '')
export const confirmingSync = atom('confirmBot', false)
const requestId = atom('requestId', 0)

export function clearNotice() {
  set(error, '')
  set(success, '')
}

export function receive(next: PanelStateSnapshot) {
  update(requestId, n => n + 1)
  if (!next.syncOrca || JSON.stringify(read(state)?.syncOrca) !== JSON.stringify(next.syncOrca)) {
    set(confirmingSync, false)
  }
  set(state, next)
}

export async function refresh() {
  const id = read(requestId) + 1
  set(requestId, id)
  clearNotice()
  try {
    const next = await plugin.request('triad.state.get')
    if (id === read(requestId)) receive(next)
  } catch (reason) {
    if (id === read(requestId)) set(error, String(reason))
  }
}

export async function submit(run: () => Promise<{ snapshot: PanelStateSnapshot; message: string }>) {
  if (read(saving)) return false
  set(saving, true)
  clearNotice()
  try {
    const result = await run()
    receive(result.snapshot)
    set(success, result.message)
    return true
  } catch (reason) {
    set(error, String(reason))
    return false
  } finally { set(saving, false) }
}

export function runAction(request: ActionRequest) {
  // A confirmed sync can run one preview and two scoped CLI calls.
  const timeoutMs = request.action === 'sync-orca' && request.apply ? 95000 : 35000
  return submit(() => plugin.request('triad.action.run', request, { timeoutMs }))
}
