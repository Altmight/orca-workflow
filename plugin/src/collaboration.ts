import type { Bot, RuntimeConfig } from './policy.ts'

export const collaborators = ['antigravity', 'codex', 'dsh'] as const
export type CollaboratorId = typeof collaborators[number]
export type RoleAgent = CollaboratorId | 'none'
export type CollaborationPreset = 'team' | 'duo' | 'custom'
export type DelegationPolicy = 'auto' | 'required' | 'forbidden'
export type Mode = 'team' | 'duo' | 'off'
export type RoleModelSelection = { model?: string; effort?: string }
export type RoleModels = Partial<Record<Role, RoleModelSelection>>
export type CollaborationProfile = {
  enabled: boolean
  preset: CollaborationPreset
  collaborators: CollaboratorId[]
  roles: { leader: RoleAgent; dev: RoleAgent; review: RoleAgent; research: RoleAgent }
  roleModels?: RoleModels
  delegation: DelegationPolicy
}
export type CollaborationStore = {
  version: 1
  // Until the first global save, bots inherit their own Settings defaults.
  globalSaved?: false
  global: CollaborationProfile
  workspaces: Record<string, CollaborationProfile>
}
export type ResolvedCollaboration = {
  profile: CollaborationProfile
  mode: Mode
  source: 'workspace' | 'global'
  hasWorkspaceOverride: boolean
}

export type Role = keyof CollaborationProfile['roles']
export const names = { antigravity: 'AGY', codex: 'Codex', dsh: 'DSH', none: 'None' } as const
export const eligible: Record<Role, CollaboratorId[]> = {
  leader: ['antigravity', 'codex', 'dsh'],
  dev: ['codex', 'dsh', 'antigravity'],
  review: ['codex', 'antigravity', 'dsh'],
  research: ['dsh', 'codex', 'antigravity']
}

export function presetProfile(preset: 'team' | 'duo', enabled = true): CollaborationProfile {
  return preset === 'duo' ? {
    enabled, preset, collaborators: ['antigravity', 'dsh'],
    roles: { leader: 'antigravity', dev: 'dsh', review: 'none', research: 'dsh' }, delegation: 'forbidden'
  } : {
    enabled, preset, collaborators: [...collaborators],
    roles: { leader: 'antigravity', dev: 'codex', review: 'codex', research: 'dsh' }, delegation: 'auto'
  }
}

export function profileFromMode(mode: Mode, fallback = presetProfile('team')): CollaborationProfile {
  const remembered = { ...normalizeProfile(fallback), enabled: mode !== 'off' }
  return mode === 'off' || deriveMode(remembered) === mode ? remembered : presetProfile(mode)
}

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {}
}

export function normalizeRoleModels(input: unknown, roles: CollaborationProfile['roles']): RoleModels | undefined {
  const data = record(input)
  const selections: RoleModels = {}
  for (const role of Object.keys(eligible) as Role[]) {
    if (roles[role] === 'none') continue
    const { model, effort } = record(data[role])
    const selection: RoleModelSelection = {}
    if (typeof model === 'string' && model.trim()) selection.model = model.trim()
    if (typeof effort === 'string' && effort.trim()) selection.effort = effort.trim()
    if (selection.model || selection.effort) selections[role] = selection
  }
  return Object.keys(selections).length ? selections : undefined
}

function withModels(profile: CollaborationProfile, input: unknown) {
  const next = { ...profile }
  const models = normalizeRoleModels(input, next.roles)
  if (models) next.roleModels = models
  else delete next.roleModels
  return next
}

export function applyRoleModelChange(profile: CollaborationProfile, role: Role, selection: RoleModelSelection) {
  if (profile.roles[role] === 'none') return profile
  return withModels(profile, { ...profile.roleModels, [role]: selection })
}

export function retainAssignedModels(previous: CollaborationProfile, next: CollaborationProfile) {
  const selections = { ...previous.roleModels }
  for (const role of Object.keys(eligible) as Role[]) {
    if (previous.roles[role] !== next.roles[role]) delete selections[role]
  }
  return withModels(next, selections)
}

export function normalizeProfile(input: unknown, fallback = presetProfile('team')): CollaborationProfile {
  const data = record(input)
  const enabled = typeof data.enabled === 'boolean' ? data.enabled : fallback.enabled
  const preset = data.preset === 'team' || data.preset === 'duo' || data.preset === 'custom'
    ? data.preset : fallback.preset
  if (preset !== 'custom') return withModels(presetProfile(preset, enabled), data.roleModels)

  const selected = Array.isArray(data.collaborators) ? data.collaborators : fallback.collaborators
  const roles = record(data.roles)
  const legacy = !Object.hasOwn(roles, 'leader')
  const canonical = (id: unknown) => id === 'agy' ? 'antigravity' : id
  const ids = new Set(selected.map(canonical))
  if (legacy) ids.add('antigravity')
  const roster = collaborators.filter(id => ids.has(id))
  function assign(role: Role): RoleAgent {
    const value = role === 'leader' && legacy ? 'antigravity' : canonical(roles[role] ?? fallback.roles[role])
    if (value === 'none') return 'none'
    const options = eligible[role].filter(id => roster.includes(id))
    return options.find(id => id === value) ?? options[0] ?? 'none'
  }
  const { delegation } = data
  return withModels({
    enabled, preset, collaborators: roster,
    roles: { leader: assign('leader'), dev: assign('dev'), review: assign('review'), research: assign('research') },
    delegation: delegation === 'auto' || delegation === 'required' || delegation === 'forbidden'
      ? delegation : fallback.delegation
  }, data.roleModels)
}

export function normalizeStore(input: unknown, defaultMode: Mode = 'off'): CollaborationStore {
  const data = record(input)
  const global = normalizeProfile(data.global, profileFromMode(defaultMode))
  const workspaces: CollaborationStore['workspaces'] = Object.create(null)
  for (const [key, profile] of Object.entries(record(data.workspaces))) {
    if (key && typeof record(profile).enabled === 'boolean') workspaces[key] = normalizeProfile(profile, global)
  }
  return { version: 1, global, workspaces }
}

export function deriveMode(profile: CollaborationProfile): Mode {
  if (!profile.enabled) return 'off'
  const { collaborators: roster, roles } = profile
  if (profile.preset !== 'custom') return profile.preset
  return !roster.includes('codex') && roles.review === 'none' && roles.dev === 'dsh' &&
    (roles.research === 'dsh' || roles.research === 'none') &&
    (roles.leader === 'antigravity' || roles.leader === 'dsh' || roles.leader === 'none') ? 'duo' : 'team'
}

export function missingTeamReviewer(profile: CollaborationProfile, mode = deriveMode(profile)) {
  return mode === 'team' && profile.roles.review === 'none'
}

export function applyCollaboratorToggle(profile: CollaborationProfile, id: CollaboratorId, included: boolean) {
  if (profile.collaborators.includes(id) === included) return profile
  const roles = { ...profile.roles }
  if (included) {
    for (const role of Object.keys(roles) as Role[]) {
      if (roles[role] === 'none' && eligible[role].includes(id)) roles[role] = id
    }
  }
  return retainAssignedModels(profile, normalizeProfile({
    ...profile, preset: 'custom', roles,
    collaborators: included ? [...profile.collaborators, id] : profile.collaborators.filter(item => item !== id)
  }))
}

export function activeRoleAgents(profile: CollaborationProfile): CollaboratorId[] {
  const assigned = Object.values(profile.roles)
  return collaborators.filter(id => assigned.includes(id))
}

export function applyRoleChange(profile: CollaborationProfile, role: Role, agent: RoleAgent) {
  if (profile.roles[role] === agent || (agent !== 'none' && !eligible[role].includes(agent))) return profile
  const next = { ...profile, roles: { ...profile.roles, [role]: agent } }
  return retainAssignedModels(profile, normalizeProfile({ ...next, preset: 'custom', collaborators: activeRoleAgents(next) }))
}

export function resolveCollaboration(params: {
  store: CollaborationStore
  workspaceKey?: string | null
  legacyMode?: Mode | null
  hasLegacyWorkspaceOverride?: boolean
  fallbackMode: Mode
}): ResolvedCollaboration {
  const { store, workspaceKey: key, legacyMode, hasLegacyWorkspaceOverride, fallbackMode } = params
  const global = store.global ?? profileFromMode(fallbackMode)
  const override = key && Object.hasOwn(store.workspaces, key) ? store.workspaces[key] : undefined
  const legacy = key && hasLegacyWorkspaceOverride && legacyMode ? profileFromMode(legacyMode, global) : null
  const profile = override ?? legacy ?? global
  const hasWorkspaceOverride = !!(override || legacy)
  return { profile, mode: deriveMode(profile), source: hasWorkspaceOverride ? 'workspace' : 'global', hasWorkspaceOverride }
}

export type RuntimeContext = { workspace: string; workspaceId?: string; bot?: Bot; mode: Mode }

export function resolveRuntimeCollaboration(config: RuntimeConfig, context: RuntimeContext): ResolvedCollaboration {
  const { workspace, workspaceId, bot, mode } = context
  if (!config.collaboration) {
    return { profile: profileFromMode(mode), mode, source: 'global', hasWorkspaceOverride: false }
  }
  const store = normalizeStore(config.collaboration, config.defaultWorkspaceMode)
  if (bot && config.collaboration.globalSaved === false) {
    store.global = profileFromMode(bot === 'lead' ? config.leadBotMode : config.scholarBotMode)
  }
  // The plugin migrates short bot names to physical paths once focus supplies one.
  const keys = bot ? ['bot:' + bot, config.workspacePaths[bot], bot]
    : [workspace, config.workspacePaths[workspace], workspaceId]
  const workspaceKey = keys.find(key => key && Object.hasOwn(store.workspaces, key))
  const resolved = resolveCollaboration({ store, workspaceKey, fallbackMode: mode })
  const matched = resolved.profile
  const profile = mode === 'off' ? { ...matched, enabled: false }
    : deriveMode(matched) === mode ? matched : profileFromMode(mode, matched)
  return { ...resolved, profile, mode }
}

export function formatStatusBar(resolved: ResolvedCollaboration, workspaceLabel?: string) {
  const { mode, profile, source } = resolved
  const { leader, dev, review, research } = profile.roles
  const assigned = activeRoleAgents(profile)
  const tag = profile.preset === 'custom' ? 'CUSTOM' : mode.toUpperCase()
  const roster = (assigned.length ? assigned : profile.collaborators).map(id => names[id]).join('+') || 'Solo'
  const text = mode === 'off' ? 'Triad: OFF (Solo)' : 'Triad: ' + tag + ' · ' + roster
  const scope = source === 'workspace' ? 'Workspace override' : 'Global default'
  const tooltip = scope + ' · ' + profile.preset + ' | Leader: ' + names[leader] + ' | Dev: ' + names[dev] +
    ' | Review: ' + names[review] + ' | Research: ' + names[research] + ' | Configure collaborators in Triad Collaboration (right sidebar)' +
    (workspaceLabel ? ' · ' + workspaceLabel : '')
  const tone = mode === 'off' ? 'neutral' : mode === 'team' ? 'accent' : 'success'
  return { text: text.slice(0, 64), tone, tooltip: tooltip.slice(0, 256) } as const
}

export function formatPromptPolicyAddendum({ profile, mode }: ResolvedCollaboration): string | null {
  if (!profile.enabled || mode === 'off') return null
  const defaults = presetProfile(mode)
  const { leader, dev, review, research } = profile.roles
  if (profile.delegation === defaults.delegation && profile.collaborators.join() === defaults.collaborators.join() &&
      leader === defaults.roles.leader && dev === defaults.roles.dev &&
      review === defaults.roles.review && research === defaults.roles.research) return null
  return 'Triad leader=' + leader + ' collaborators=' + (profile.collaborators.join('+') || 'none') +
    ' dev=' + dev + ' review=' + review + ' research=' + research + ' researchDelegation=' + profile.delegation
}
