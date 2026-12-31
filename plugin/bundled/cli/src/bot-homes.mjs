import { botName, isShortBotAlias, normalizeWorkspacePath,                              } from '../../plugin/src/policy.mjs'

// Policy associates descendants with the Bot at this directory boundary.
// Compare that home for scope only. Ordinary paths retain every component,
// and the original selector remains the key for workspacePaths lookups.
export function scopePath(value        ) {
  const path = normalizeWorkspacePath(value)
  const home = /\/\.orca\/bots\/(?:lead|scholar)(?=\/|$)/i.exec(path)
  return home ? path.slice(0,home.index + home[0].length) : path
}

// The plugin uses this module from the standalone CLI bundle. Inspect the
// original keys before alias ranking, mode projection or profile migration.
// workspacePaths is a lookup cache, not an inventory of every saved home.
export function discoverBotHome(config               , bot     , selectors                    = []) {
  const homes = new Set        ()
  const aliases           = []
  const members = new Set        ([bot])
  let conflict = false, invalidMapping = false
  function identify(value        ) {
    const suffix = value.split('::').at(-1)
    const path = scopePath(suffix)
    const normalized = botName(path)
    const names = new Set([botName(value),botName(suffix),normalized].filter(Boolean))
    const short = isShortBotAlias(suffix)
    if (names.has(bot)) {
      members.add(value)
      if (names.size > 1 || (path && normalized !== bot)) conflict = true
      if (normalized) homes.add(path)
      // A relative path can contain a policy marker, but has no verified
      // physical root. Never silently treat it as a short Bot selector.
      else if (!short) invalidMapping = true
    }
    const [name] = names
    return {path,name,claims:!!normalized || short}
  }
  for (const [id,target] of Object.entries(config.workspacePaths)) {
    const key = identify(id), mapped = identify(target)
    if (mapped.name === bot) members.add(id)
    if (!(key.claims && key.name === bot) && !(mapped.claims && mapped.name === bot)) continue
    if ((key.name && key.name !== bot) || !mapped.claims || mapped.name !== bot ||
        (key.path && key.path !== mapped.path) || target.includes('::')) invalidMapping = true
    aliases.push(JSON.stringify([id,mapped.path || bot]))
  }
  for (const id of Object.keys(config.workspaceModes)) identify(id)
  for (const id of Object.keys(config.collaboration?.workspaces ?? {})) identify(id)
  for (const id of selectors) identify(id)
  // A legacy short selector may map to an ordinary folder. It cannot
  // coexist with a different physical home for the same Bot.
  conflict ||= homes.size > 1 || (homes.size > 0 && invalidMapping)
  return {home:conflict ? undefined : homes.values().next().value,conflict,invalidMapping,aliases,members}
}
