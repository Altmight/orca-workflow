import { collaborators, DEFAULT_INTERNAL_SUBAGENTS, normalizeStore, type CollaborationProfile, type CollaborationStore } from './collaboration.ts'
import { fromSettings, isMode, type RuntimeConfig } from './policy.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function map(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

// Compare against the bounded, normalized shape. JSON property order is immaterial.
function matches(input: unknown, normalized: unknown): boolean {
  if (input === normalized) return true
  if (Array.isArray(normalized)) {
    return Array.isArray(input) && input.length === normalized.length &&
      normalized.every((item, index) => matches(input[index], item))
  }
  if (!isRecord(normalized) || !isRecord(input)) return false
  return Object.keys(input).length === Object.keys(normalized).length &&
    Object.entries(normalized).every(([key, value]) => Object.hasOwn(input, key) && matches(input[key], value))
}

const legacyAgents = new Set<unknown>(['agy', 'claude'])
const savedAgents = new Set<unknown>([...collaborators, ...legacyAgents])

// normalizeProfile fills omitted roles, adds the legacy leader and migrates the
// roster. Accept those changes only for known IDs, keeping other fields strict.
function matchesProfile(input: unknown, profile: CollaborationProfile) {
  if (matches(input, profile)) return true
  if (!isRecord(input) || !isRecord(input.roles) || !Array.isArray(input.collaborators)) return false
  if (!Object.hasOwn(input, 'internalSubagents')) {
    return matchesProfile({ ...input, internalSubagents: DEFAULT_INTERNAL_SUBAGENTS }, profile)
  }
  if (!Object.hasOwn(input.roles, 'helper') && Object.hasOwn(input.roles, 'leader')) {
    // Only fill the new fields. Other malformed metadata must still trigger repair.
    const models = input.roleModels === undefined || isRecord(input.roleModels)
      ? { helper: profile.roleModels?.helper, ...map(input.roleModels) } : input.roleModels
    return matchesProfile({ ...input, roles: { ...input.roles, helper: profile.roles.helper }, roleModels: models }, profile)
  }
  const roles = Object.entries(input.roles)
  if (!input.collaborators.every(id => savedAgents.has(id))) return false
  for (const [role, id] of roles) {
    if (!Object.hasOwn(profile.roles, role) || (id !== 'none' && !savedAgents.has(id))) return false
  }
  const omittedRoles = profile.preset === 'custom' && roles.length < Object.keys(profile.roles).length
  const hasAlias = input.collaborators.some(id => legacyAgents.has(id)) || roles.some(([, id]) => legacyAgents.has(id))
  if (Object.hasOwn(input.roles, 'leader') && !omittedRoles && !hasAlias) return false
  return matches({ ...input, roles: profile.roles, collaborators: profile.collaborators }, profile)
}

function matchesStore(input: unknown, store: CollaborationStore) {
  if (!isRecord(input) || !isRecord(input.workspaces)) return false
  const { global, workspaces, ...metadata } = input
  const { global: normalizedGlobal, workspaces: normalizedWorkspaces, ...normalizedMetadata } = store
  return matches(metadata, normalizedMetadata) && matchesProfile(global, normalizedGlobal) &&
    Object.keys(workspaces).length === Object.keys(normalizedWorkspaces).length &&
    Object.entries(normalizedWorkspaces).every(([key, profile]) => matchesProfile(workspaces[key], profile))
}

// Run before reconciling CLI edits, so neither hooks nor the workspace matrix
// ever operate on unchecked profiles. Partial legacy files may omit top-level keys.
export function normalizeRuntimeConfig(input: unknown) {
  const data = map(input)
  const config: RuntimeConfig = fromSettings()
  for (const key of ['defaultWorkspaceMode', 'leadBotMode', 'scholarBotMode'] as const) {
    if (isMode(data[key])) config[key] = data[key]
  }
  config.workspacePaths = Object.create(null)
  config.workspaceModes = Object.create(null)
  for (const [key, path] of Object.entries(map(data.workspacePaths))) {
    if (key && typeof path === 'string' && path.trim()) config.workspacePaths[key] = path
  }
  for (const [key, mode] of Object.entries(map(data.workspaceModes))) {
    if (key && isMode(mode)) config.workspaceModes[key] = mode
  }
  for (const bot of ['lead', 'scholar'] as const) {
    const mode = map(data.botOverrides)[bot]
    if (isMode(mode)) config.botOverrides[bot] = mode
  }
  for (const role of ['research', 'dev', 'review', 'duoDev'] as const) {
    const profile = map(map(data.profiles)[role])
    for (const field of ['model', 'effort'] as const) {
      const value = profile[field]
      if (typeof value === 'string' && value.trim()) config.profiles[role][field] = value.trim()
    }
  }
  for (const field of ['maxReadonlyPerParent', 'maxWritablePerParent'] as const) {
    const limit = data[field]
    if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0) config[field] = limit
  }
  let repaired = !isRecord(input) || Object.entries(config).some(([key, value]) =>
    Object.hasOwn(data, key) && !matches(data[key], value))
  if ('collaboration' in data) {
    config.collaboration = normalizeStore(data.collaboration, config.defaultWorkspaceMode)
    if (map(data.collaboration).globalSaved === false) config.collaboration.globalSaved = false
    repaired ||= !matchesStore(data.collaboration, config.collaboration)
  }
  return { config, repaired }
}
