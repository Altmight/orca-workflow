import { assert, test } from 'orca/testing'
import {
  activeRoleAgents, applyCollaboratorToggle, applyRoleChange, applyRoleModelChange, deriveMode, formatPromptPolicyAddendum, formatStatusBar,
  collaborators, eligible, normalizeProfile, normalizeStore, presetProfile, profileFromMode, resolveCollaboration,
  resolveRuntimeCollaboration, type CollaborationProfile
} from './collaboration.ts'
import { fromSettings, resolveMode, type RuntimeConfig } from './policy.ts'

const team = presetProfile('team')
const duo = presetProfile('duo')
const resolve = (global: CollaborationProfile) => resolveCollaboration({
  store: { version: 1, global, workspaces: {} }, fallbackMode: 'off'
})

test('presets enforce the canonical roster, roles and delegation and remember solo preferences', () => {
  assert.deepEqual(team, {
    enabled: true, preset: 'team', internalSubagents: 'deny', collaborators: ['antigravity', 'codex', 'dsh'],
    roles: { leader: 'antigravity', dev: 'codex', review: 'codex', research: 'dsh', helper: 'dsh' }, delegation: 'auto'
  })
  assert.deepEqual(duo, {
    enabled: true, preset: 'duo', internalSubagents: 'deny', collaborators: ['antigravity', 'dsh'],
    roles: { leader: 'antigravity', dev: 'dsh', review: 'none', research: 'dsh', helper: 'dsh' }, delegation: 'forbidden'
  })
  assert.deepEqual(normalizeProfile({ ...duo, preset: 'team' }), team)
  assert.deepEqual(normalizeProfile({ ...team, preset: 'duo' }), duo)
  const custom = applyRoleChange(team, 'review', 'antigravity')
  const solo = profileFromMode('off', custom)
  assert.equal(deriveMode(solo), 'off')
  assert.deepEqual({ ...solo, enabled: true }, custom)
})

test('normalization filters malformed values, sorts collaborators and repairs ineligible roles', () => {
  assert.deepEqual(normalizeProfile({ preset: 'bad', enabled: 1 }, duo), duo)
  const profile = normalizeProfile({
    preset: 'custom', collaborators: ['claude', 'dsh', null, 'claude', 'other'], delegation: 'bad',
    roles: { dev: 'claude', review: 'dsh', research: 'none' }
  })
  assert.deepEqual(profile.collaborators, ['antigravity', 'dsh'])
  assert.equal(profile.delegation, 'auto')
  assert.deepEqual(profile.roles, { leader: 'antigravity', dev: 'dsh', review: 'dsh', research: 'none', helper: 'dsh' })
  const store = normalizeStore({ workspaces: { x: profile, y: null, z: 'broken' } }, 'duo')
  assert.deepEqual(store.global, duo)
  assert.deepEqual(Object.keys(store.workspaces), ['x'])
  assert.deepEqual(store.workspaces.x, profile)
  assert.equal(deriveMode(normalizeStore(null).global), 'off')
})

test('partial custom profiles inherit omitted roles while legacy leaders and removed agents migrate', () => {
  const fallback = normalizeProfile({
    ...team, preset: 'custom',
    roles: { leader: 'codex', dev: 'dsh', review: 'none', research: 'antigravity' }
  })
  const partial = normalizeProfile({ preset: 'custom', roles: { leader: 'none' } }, fallback)
  assert.deepEqual(partial.roles, { ...fallback.roles, leader: 'none' })
  const legacy = normalizeProfile({ preset: 'custom', roles: { dev: 'claude' } }, fallback)
  assert.deepEqual(legacy.roles, { ...fallback.roles, leader: 'antigravity', dev: 'codex' })
  const limited = normalizeProfile({ preset: 'custom', collaborators: ['codex'], roles: { leader: 'codex' } }, fallback)
  assert.deepEqual(limited.roles, { leader: 'codex', dev: 'codex', review: 'none', research: 'codex', helper: 'dsh' })
})

test('roster edits reassign absent agents and fill available roles without mutating presets', () => {
  const light = applyCollaboratorToggle(team, 'codex', false)
  assert.equal(deriveMode(light), 'team')
  assert.equal(light.roles.review, 'antigravity')
  const withoutReview = applyRoleChange(light, 'review', 'none')
  assert.equal(deriveMode(withoutReview), 'duo')
  assert.deepEqual(withoutReview.roles, duo.roles)
  const soloDsh = applyCollaboratorToggle(duo, 'antigravity', false)
  assert.deepEqual(soloDsh.roles, { leader: 'dsh', dev: 'dsh', review: 'none', research: 'dsh', helper: 'dsh' })
  assert.deepEqual(soloDsh.collaborators, ['dsh'])
  assert.equal(deriveMode(soloDsh), 'duo')
  const empty = applyCollaboratorToggle(soloDsh, 'dsh', false)
  assert.equal(deriveMode(empty), 'team')
  assert.deepEqual(empty.roles, { leader: 'none', dev: 'none', review: 'none', research: 'none', helper: 'none' })
  const added = applyCollaboratorToggle(empty, 'antigravity', true)
  assert.deepEqual(added.roles, { leader: 'antigravity', dev: 'antigravity', review: 'antigravity', research: 'antigravity', helper: 'antigravity' })
  assert.deepEqual(team, presetProfile('team'))
})

test('all roles support all collaborators in role-specific fallback order', () => {
  assert.deepEqual(eligible.leader, ['antigravity', 'codex', 'dsh'])
  assert.deepEqual(eligible.dev, ['codex', 'dsh', 'antigravity'])
  assert.deepEqual(eligible.review, ['codex', 'antigravity', 'dsh'])
  assert.deepEqual(eligible.research, ['dsh', 'codex', 'antigravity'])
})

test('DSH leadership preserves duo until an independent reviewer is assigned', () => {
  const led = applyRoleChange(duo, 'leader', 'dsh')
  assert.equal(led.preset, 'custom')
  assert.deepEqual(led.roles, { ...duo.roles, leader: 'dsh' })
  assert.equal(deriveMode(led), 'duo')
  const reviewed = applyRoleChange(led, 'review', 'dsh')
  assert.deepEqual(reviewed.roles, { ...led.roles, review: 'dsh' })
  assert.equal(deriveMode(reviewed), 'team')
  assert.equal(deriveMode(applyRoleChange(reviewed, 'review', 'none')), 'duo')
})

test('role changes add the agent and disabling a sole role removes its agent', () => {
  const custom = applyRoleChange(duo, 'review', 'codex')
  assert.equal(custom.preset, 'custom')
  assert.deepEqual(custom.collaborators, [...collaborators])
  assert.equal(custom.roles.review, 'codex')
  const without = applyRoleChange(custom, 'review', 'none')
  assert.equal(without.roles.review, 'none')
  assert.deepEqual(without.collaborators, duo.collaborators)
})

test('status tracks occupied roles, including custom rosters with a staged checkbox', () => {
  const next = applyRoleChange(applyRoleChange(team, 'research', 'codex'), 'helper', 'codex')
  assert.deepEqual(next.collaborators, ['antigravity', 'codex'])
  const staged = applyCollaboratorToggle(next, 'dsh', true)
  assert.deepEqual(staged.collaborators, [...collaborators])
  assert.deepEqual(activeRoleAgents(staged), next.collaborators)
  assert.equal(formatStatusBar(resolve(staged)).text, 'Triad: CUSTOM · AGY+Codex')
  const shared = applyRoleChange(duo, 'research', 'codex')
  assert.ok(shared.collaborators.includes('dsh'))
  let empty = next
  for (const role of ['helper', 'research', 'leader', 'review', 'dev'] as const) empty = applyRoleChange(empty, role, 'none')
  assert.deepEqual(empty.collaborators, [])
  assert.equal(formatStatusBar(resolve(empty)).text, 'Triad: CUSTOM · Solo')
  assert.equal(formatStatusBar(resolve({ ...empty, collaborators: ['dsh'] })).text, 'Triad: CUSTOM · DSH')
})

test('migration recognizes AGY aliases, keeps an explicit empty leader and repairs removed agents', () => {
  assert.deepEqual(collaborators, ['antigravity', 'codex', 'dsh'])
  const input = { preset: 'custom', collaborators: ['codex', 'agy', 'claude', 'agy'],
    roles: { leader: 'none', dev: 'agy', review: 'agy', research: 'claude' } }
  const profile = normalizeProfile(input)
  assert.deepEqual(profile.collaborators, ['antigravity', 'codex'])
  assert.deepEqual(profile.roles, { leader: 'none', dev: 'antigravity', review: 'antigravity', research: 'codex', helper: 'dsh' })
  assert.equal(normalizeProfile({ ...input, roles: { leader: 'agy' } }).roles.leader, 'antigravity')
  const repaired = normalizeProfile({ preset: 'custom', collaborators: ['claude', 'dsh'],
    roles: { leader: 'claude', dev: 'claude', review: 'claude', research: 'claude' } })
  assert.deepEqual(repaired.collaborators, ['dsh'])
  assert.deepEqual(repaired.roles, { leader: 'dsh', dev: 'dsh', review: 'dsh', research: 'dsh', helper: 'dsh' })
  assert.equal(deriveMode(applyRoleChange(duo, 'research', 'none')), 'duo')
  assert.equal(deriveMode(applyRoleChange(duo, 'research', 'antigravity')), 'team')
  assert.equal(deriveMode(applyRoleChange(duo, 'leader', 'codex')), 'team')
  assert.equal(formatPromptPolicyAddendum(resolve(applyRoleChange(team, 'leader', 'codex'))),
    'Triad leader=codex collaborators=codex+dsh dev=codex review=codex research=dsh helper=dsh researchDelegation=auto')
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
    [team, 'Triad: TEAM · AGY+Codex+DSH', 'accent'], [duo, 'Triad: DUO · AGY+DSH', 'success'],
    [profileFromMode('off'), 'Triad: OFF (Solo)', 'neutral'],
    [normalizeProfile({ preset: 'custom', collaborators: [], roles: { leader: 'none' } }), 'Triad: CUSTOM · Solo', 'accent']
  ] as const) {
    const status = formatStatusBar(resolve(profile), 'x'.repeat(400))
    assert.equal(status.text, text)
    assert.equal(status.tone, tone)
    assert.ok(status.text.length <= 64 && status.tooltip.length <= 256)
    assert.match(status.tooltip, /Global default.*Leader: .*Dev: .*Review: .*Research: .*Triad Collaboration/)
  }
})

test('only nonstandard enabled policies add a single line to orchestration prompts', () => {
  for (const profile of [team, duo, normalizeProfile({ ...team, preset: 'custom' })]) {
    for (const internalSubagents of ['ask', 'allow'] as const) {
      const saved = normalizeProfile({ ...profile, internalSubagents })
      const line = formatPromptPolicyAddendum(resolve(saved))
      assert.ok(line && !line.includes('\n') && line.endsWith('internalSubagents=' + internalSubagents))
      assert.equal(formatPromptPolicyAddendum(resolve(profileFromMode('off', saved))), null)
      assert.equal(profileFromMode('duo', saved).internalSubagents, internalSubagents)
      for (const invalid of [undefined, 'yes', 'ALLOW', true, 123]) {
        assert.equal(normalizeProfile({ ...profile, internalSubagents: invalid }, saved).internalSubagents, 'deny')
      }
    }
  }
  for (const profile of [team, duo, profileFromMode('off'), normalizeProfile({ ...team, preset: 'custom' })]) {
    assert.equal(formatPromptPolicyAddendum(resolve(profile)), null)
  }
  const custom = normalizeProfile({ ...team, preset: 'custom', delegation: 'required' })
  const line = formatPromptPolicyAddendum(resolve(custom))
  assert.ok(line && !line.includes('\n'))
  assert.match(line, /required/)
  assert.equal(formatPromptPolicyAddendum(resolve(profileFromMode('off', custom))), null)
})

test('role selections stay normalized across presets and never affect mode or policy', () => {
  for (const profile of [team, duo, { ...team, preset: 'custom' as const }]) {
    const result = normalizeProfile({ ...profile, roleModels: {
      dev: { model: ' model ', effort: ' high ' }, review: { effort: ' low ' },
      leader: { model: 1, effort: '  ' }, research: { model: ' ', effort: false }, bogus: { model: 'x' }
    } })
    assert.deepEqual(result, { ...profile, roleModels: { dev: { model: 'model', effort: 'high' },
      ...(profile === duo ? {} : { review: { effort: 'low' } }) } })
    assert.equal(formatPromptPolicyAddendum(resolve(result)), null)
    assert.deepEqual(formatStatusBar(resolve(result)), formatStatusBar(resolve(profile)))
    assert.deepEqual(normalizeProfile({ ...profile, roleModels: { dev: {} } }), profile)
  }
  assert.equal(applyRoleModelChange(duo, 'review', { model: 'ignored' }), duo)
})

test('changing a role or removing an agent clears only the affected selections', () => {
  const dev = applyRoleModelChange(team, 'dev', { model: ' code ', effort: ' high ' })
  assert.deepEqual(dev, { ...team, roleModels: { dev: { model: 'code', effort: 'high' } } })
  assert.deepEqual(applyRoleModelChange(dev, 'dev', { model: '  ' }), team)
  const profile = applyRoleModelChange(applyRoleModelChange(dev, 'review', { model: 'judge' }), 'leader', { effort: 'low' })
  assert.deepEqual(applyRoleChange(profile, 'dev', 'dsh').roleModels, { review: { model: 'judge' }, leader: { effort: 'low' } })
  assert.deepEqual(applyCollaboratorToggle(profile, 'codex', false).roleModels, { leader: { effort: 'low' } })
  assert.equal(applyRoleChange(profile, 'dev', 'codex'), profile)
  assert.deepEqual(profile.roleModels?.dev, { model: 'code', effort: 'high' })
  assert.equal(Object.hasOwn(team, 'roleModels'), false)
})

test('resolveRuntimeCollaboration and resolveMode match unmapped bot homes and reverse workspace ID aliases', () => {
  const allow = normalizeProfile({ ...team, internalSubagents: 'allow' })
  const ask = normalizeProfile({ ...duo, internalSubagents: 'ask' })
  const deny = normalizeProfile({ ...team, internalSubagents: 'deny' })

  // Unmapped physical bot home (no workspacePaths.lead)
  const leadHome = '/Users/alice/.orca/bots/lead'
  const botConfig = {
    ...fromSettings(),
    collaboration: { version: 1 as const, global: deny, workspaces: { [leadHome]: allow } }
  }
  const byBot = resolveRuntimeCollaboration(botConfig, { workspace: '/other/repo', bot: 'lead', mode: 'team' })
  assert.equal(byBot.profile.internalSubagents, 'allow')
  assert.equal(byBot.source, 'workspace')
  assert.equal(byBot.hasWorkspaceOverride, true)
  const byHome = resolveRuntimeCollaboration(botConfig, { workspace: leadHome, mode: 'team' })
  assert.equal(byHome.profile.internalSubagents, 'allow')
  assert.equal(byHome.source, 'workspace')

  // Explicit botHome beats a stale physical home from another user; physical home beats stale short alias
  const multiBotConfig = {
    ...fromSettings(),
    collaboration: {
      version: 1 as const, global: deny,
      workspaces: { lead: deny, 'bot:lead': deny, '/Users/other/.orca/bots/lead': ask, [leadHome]: allow }
    }
  }
  assert.equal(
    resolveRuntimeCollaboration(multiBotConfig, { workspace: 'lead', bot: 'lead', botHome: leadHome, mode: 'team' }).profile.internalSubagents,
    'allow'
  )

  // Mapped workspace ID queried by physical path (including Windows slash/case equivalence)
  const physical = 'c:\\work\\repo'
  const id = 'identity:wt2:demo'
  const wsConfig: RuntimeConfig = {
    ...fromSettings(),
    workspacePaths: { [id]: physical },
    workspaceModes: { [id]: 'duo' },
    collaboration: { version: 1, global: deny, workspaces: { [id]: ask } }
  }
  assert.equal(resolveMode(wsConfig, physical), 'duo')
  assert.equal(resolveMode(wsConfig, 'C:/Work/Repo'), 'duo')
  for (const queryPath of [physical, 'C:/Work/Repo', id]) {
    const resolved = resolveRuntimeCollaboration(wsConfig, { workspace: queryPath, mode: resolveMode(wsConfig, queryPath) })
    assert.equal(resolved.mode, 'duo', queryPath)
    assert.equal(resolved.profile.internalSubagents, 'ask', queryPath)
    assert.equal(resolved.source, 'workspace', queryPath)
  }

  // Canonical physical override wins over a stale mapped ID
  wsConfig.workspaceModes[physical] = 'team'
  wsConfig.collaboration!.workspaces[physical] = deny
  assert.equal(resolveMode(wsConfig, id), 'team')
  assert.equal(resolveRuntimeCollaboration(wsConfig, { workspace: id, mode: 'team' }).profile.internalSubagents, 'deny')

  // Opaque workspace ID mapped to a bot home follows canonical > ID > bot:<name> > <name>
  const botFolderId = 'folder:c624a82f-2448-43f4-95de-a0aea4e22942'
  const makeBotIdConfig = (workspaces: Record<string, CollaborationProfile>, extraPaths: Record<string, string> = {}): RuntimeConfig => ({
    ...fromSettings(),
    workspacePaths: { [botFolderId]: leadHome, ...extraPaths },
    collaboration: { version: 1, global: deny, workspaces }
  })
  for (const query of [
    { workspace: botFolderId, mode: 'team' as const, botHome: leadHome },
    { workspace: leadHome, mode: 'team' as const, botHome: leadHome },
    { workspace: 'lead', mode: 'team' as const, botHome: leadHome },
    { workspace: 'bot:lead', mode: 'team' as const, botHome: leadHome }
  ]) {
    assert.equal(
      resolveRuntimeCollaboration(makeBotIdConfig({ [leadHome]: deny, [botFolderId]: allow, 'bot:lead': allow, lead: allow }), query).profile.internalSubagents,
      'deny'
    )
    assert.equal(
      resolveRuntimeCollaboration(makeBotIdConfig({ [botFolderId]: allow, 'bot:lead': ask, lead: deny }), query).profile.internalSubagents,
      'allow'
    )
    assert.equal(
      resolveRuntimeCollaboration(makeBotIdConfig({ 'bot:lead': ask, lead: allow }, { lead: leadHome }), query).profile.internalSubagents,
      'ask'
    )
    assert.equal(
      resolveRuntimeCollaboration(makeBotIdConfig({ lead: allow }), query).profile.internalSubagents,
      'allow'
    )
  }
})
