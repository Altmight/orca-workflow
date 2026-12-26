import { assert, test } from 'orca/testing'
import {
  applyCollaboratorToggle, applyRoleChange, deriveMode, formatPromptPolicyAddendum, formatStatusBar,
  normalizeProfile, normalizeStore, presetProfile, profileFromMode, resolveCollaboration,
  type CollaborationProfile
} from './collaboration.ts'

const team = presetProfile('team')
const duo = presetProfile('duo')
const resolve = (global: CollaborationProfile) => resolveCollaboration({
  store: { version: 1, global, workspaces: {} }, fallbackMode: 'off'
})

test('presets enforce the canonical roster, roles and delegation and remember solo preferences', () => {
  assert.deepEqual(team, {
    enabled: true, preset: 'team', collaborators: ['codex', 'dsh'],
    roles: { dev: 'codex', review: 'codex', research: 'dsh' }, delegation: 'auto'
  })
  assert.deepEqual(duo, {
    enabled: true, preset: 'duo', collaborators: ['dsh'],
    roles: { dev: 'dsh', review: 'none', research: 'dsh' }, delegation: 'forbidden'
  })
  assert.deepEqual(normalizeProfile({ ...duo, preset: 'team' }), team)
  assert.deepEqual(normalizeProfile({ ...team, preset: 'duo' }), duo)
  const custom = applyRoleChange(team, 'review', 'claude')
  const solo = profileFromMode('off', custom)
  assert.equal(deriveMode(solo), 'off')
  assert.deepEqual({ ...solo, enabled: true }, custom)
})

test('normalization filters malformed values, sorts collaborators and repairs ineligible roles', () => {
  assert.deepEqual(normalizeProfile({ preset: 'bad', enabled: 1 }, duo), duo)
  const profile = normalizeProfile({
    preset: 'custom', collaborators: ['claude', 'dsh', null, 'claude', 'other'], delegation: 'bad',
    roles: { dev: 'codex', review: 'dsh', research: 'none' }
  })
  assert.deepEqual(profile.collaborators, ['dsh', 'claude'])
  assert.equal(profile.delegation, 'auto')
  assert.deepEqual(profile.roles, { dev: 'dsh', review: 'claude', research: 'none' })
  const store = normalizeStore({ workspaces: { x: profile, y: null, z: 'broken' } }, 'duo')
  assert.deepEqual(store.global, duo)
  assert.deepEqual(Object.keys(store.workspaces), ['x'])
  assert.deepEqual(store.workspaces.x, profile)
  assert.equal(deriveMode(normalizeStore(null).global), 'off')
})

test('roster edits reassign absent agents and fill available roles without mutating presets', () => {
  const light = applyCollaboratorToggle(team, 'codex', false)
  assert.equal(deriveMode(light), 'duo')
  assert.deepEqual(light.roles, duo.roles)
  const empty = applyCollaboratorToggle(light, 'dsh', false)
  assert.equal(deriveMode(empty), 'team')
  assert.deepEqual(empty.roles, { dev: 'none', review: 'none', research: 'none' })
  const added = applyCollaboratorToggle(empty, 'claude', true)
  assert.deepEqual(added.roles, { dev: 'claude', review: 'claude', research: 'claude' })
  assert.deepEqual(team, presetProfile('team'))
})

test('role changes add the agent and never allow DSH review', () => {
  const custom = applyRoleChange(duo, 'review', 'claude')
  assert.equal(custom.preset, 'custom')
  assert.deepEqual(custom.collaborators, ['dsh', 'claude'])
  assert.equal(custom.roles.review, 'claude')
  assert.deepEqual(applyRoleChange(custom, 'review', 'dsh'), custom)
  const without = applyRoleChange(custom, 'review', 'none')
  assert.equal(without.roles.review, 'none')
  assert.deepEqual(without.collaborators, custom.collaborators)
})

test('explicit structured overrides win over legacy overrides then global settings', () => {
  const store = normalizeStore({ global: team, workspaces: { project: duo } })
  const params = { store, workspaceKey: 'project', legacyMode: 'off', hasLegacyWorkspaceOverride: true, fallbackMode: 'off' } as const
  assert.deepEqual(resolveCollaboration(params), { profile: duo, mode: 'duo', source: 'workspace', hasWorkspaceOverride: true })
  const legacy = resolveCollaboration({ ...params, workspaceKey: 'other' })
  assert.equal(legacy.mode, 'off')
  assert.equal(legacy.hasWorkspaceOverride, true)
  assert.deepEqual(resolveCollaboration({ ...params, hasLegacyWorkspaceOverride: false, workspaceKey: 'other' }), resolve(team))
  assert.deepEqual(resolveCollaboration({ ...params, workspaceKey: null }), resolve(team))
})

test('bounded status bar preserves scope, roles and panel hint even with long workspace names', () => {
  for (const [profile, text, tone] of [
    [team, 'Triad: TEAM · Codex+DSH', 'accent'], [duo, 'Triad: DUO · DSH', 'success'],
    [profileFromMode('off'), 'Triad: OFF (Solo)', 'neutral'],
    [normalizeProfile({ preset: 'custom', collaborators: [] }), 'Triad: TEAM · Solo', 'accent']
  ] as const) {
    const status = formatStatusBar(resolve(profile), 'x'.repeat(400))
    assert.equal(status.text, text)
    assert.equal(status.tone, tone)
    assert.ok(status.text.length <= 64 && status.tooltip.length <= 256)
    assert.match(status.tooltip, /Global default.*Dev: .*Review: .*Research: .*Triad Collaboration/)
  }
})

test('only nonstandard enabled policies add a single line to orchestration prompts', () => {
  for (const profile of [team, duo, profileFromMode('off'), normalizeProfile({ ...team, preset: 'custom' })]) {
    assert.equal(formatPromptPolicyAddendum(resolve(profile)), null)
  }
  const custom = normalizeProfile({ ...team, preset: 'custom', delegation: 'required' })
  const line = formatPromptPolicyAddendum(resolve(custom))
  assert.ok(line && !line.includes('\n'))
  assert.match(line, /required/)
  assert.equal(formatPromptPolicyAddendum(resolve(profileFromMode('off', custom))), null)
})
