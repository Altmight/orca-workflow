import type { CollaborationStore } from './collaboration.ts'

export const modes = ['off', 'team', 'duo'] as const
export type Mode = typeof modes[number]
export type Bot = 'lead' | 'scholar'
export type Profile = { model?: string; effort?: string }
export type RuntimeConfig = {
  collaboration?: CollaborationStore
  maxReadonlyPerParent?: number
  maxWritablePerParent?: number
  defaultWorkspaceMode: Mode
  leadBotMode: Mode
  scholarBotMode: Mode
  workspaceModes: Record<string, Mode>
  workspacePaths: Record<string, string>
  botOverrides: Partial<Record<Bot, Mode>>
  profiles: Record<'research' | 'dev' | 'review' | 'duoDev', Profile>
}

export function isMode(value: unknown): value is Mode {
  return modes.some(m => m === value)
}

export function fromSettings(settings: Record<string, unknown> = {}): RuntimeConfig {
  function mode(key: string, fallback: Mode) {
    const value = settings[key]
    return isMode(value) ? value : fallback
  }
  function profile(suffix: string): Profile {
    const values: Profile = {}
    for (const key of ['model', 'effort'] as const) {
      const value = settings[key + suffix]
      if (typeof value === 'string' && value.trim()) values[key] = value.trim()
    }
    return values
  }
  return {
    maxReadonlyPerParent: 6, maxWritablePerParent: 3,
    defaultWorkspaceMode: mode('defaultWorkspaceMode', 'off'),
    leadBotMode: mode('leadBotMode', 'team'),
    scholarBotMode: mode('scholarBotMode', 'team'),
    workspaceModes: {}, workspacePaths: {}, botOverrides: {},
    profiles: {
      research: profile('Research'), dev: profile('Dev'),
      review: profile('Review'), duoDev: profile('DuoDev')
    }
  }
}

export function botName(value?: string | null): Bot | undefined {
  const text = value?.trim() ?? ''
  const match = /^(?:bot[:/ -]|@)?(lead|scholar)$/i.exec(text) ??
    /(?:^|[\\/])\.orca[\\/]bots[\\/](lead|scholar)(?:[\\/]|$)/i.exec(text)
  return match?.[1].toLowerCase() as Bot | undefined
}

const windowsHost = (globalThis as { process?: { platform?: string } }).process?.platform === 'win32'

// Pure path canonicalization for cross-host and browser-safe comparisons.
// Opaque Orca IDs (non-absolute strings) return '' and only match verbatim.
export function normalizeWorkspacePath(value: string) {
  const path = value.replaceAll('\\', '/')
  const drive = /^[a-z]:\//i.exec(path)
  const unc = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(path)
  if (!drive && !path.startsWith('/')) return ''
  const root = drive ? drive[0] : unc ? '//' + unc[1] + '/' + unc[2] + '/' : '/'
  const segments: string[] = []
  // The root lives outside the stack, so '..' cannot remove a drive or UNC share.
  const tail = path.slice(drive?.[0].length ?? unc?.[0].length ?? 1)
  for (const part of tail.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') segments.pop()
    else segments.push(part)
  }
  const result = root + segments.join('/')
  return drive || unc || windowsHost ? result.toLowerCase() : result
}

export function isBotHomePath(value: string, bot?: Bot) {
  const detected = /[\\/]bots[\\/]/i.test(value) ? botName(value) : undefined
  return !!detected && (!bot || detected === bot)
}

export type WorkspaceKeyQuery = {
  workspace?: string
  workspaceId?: string
  bot?: Bot
  botHome?: string
  canonicalize?: (value: string) => string
}

export function isShortBotAlias(value: string, bot?: Bot) {
  const detected = botName(value)
  return !!detected && (!bot || detected === bot) && !isBotHomePath(value, detected)
}

export type WorkspaceAliasRankOptions = {
  canonicalKey: string
  bot?: Bot
  preferredId?: string
  canonicalize?: (value: string) => string
}

// Single source of truth for 3-phase alias priority during migration/reconcile:
// canonical physical bot home > mapped non-bot workspace IDs > bot:<name> > bare <name>.
export function workspaceAliasRank(
  config: RuntimeConfig,
  alias: string,
  options: WorkspaceAliasRankOptions
): number {
  const { canonicalKey, preferredId } = options
  const canon = options.canonicalize ?? ((value: string) => normalizeWorkspacePath(value) || value)
  const same = (a: string, b: string) =>
    a === b || canon(a) === canon(b) ||
    (!!normalizeWorkspacePath(a) && normalizeWorkspacePath(a) === normalizeWorkspacePath(b))
  const targetBot = options.bot ?? resolveTargetBot(config, alias, canonicalKey, undefined, options.canonicalize)
  if (targetBot) {
    const botMapped = Object.hasOwn(config.workspacePaths, targetBot) && config.workspacePaths[targetBot] &&
      !isShortBotAlias(config.workspacePaths[targetBot])
      ? config.workspacePaths[targetBot]
      : undefined
    const isPhysical = (value?: string): boolean =>
      !!value && !isShortBotAlias(value) &&
      (isBotHomePath(value, targetBot) || (!!botMapped && same(botMapped, value)))
    // Phase 1: canonical physical bot home (exact canonical key > equivalent spelling > other bot home).
    if (isPhysical(alias)) return alias === canonicalKey ? 0 : same(alias, canonicalKey) ? 1 : 2
    // Phase 3: legacy short bot aliases (bot:<name> > other prefixed short aliases > bare <name>).
    if (isShortBotAlias(alias, targetBot)) {
      if (alias === 'bot:' + targetBot) return 5
      if (alias.toLowerCase() === 'bot:' + targetBot) return 6
      if (alias === targetBot) return 8
      if (alias.toLowerCase() === targetBot) return 9
      return 7
    }
    // Phase 2: mapped non-bot workspace IDs pointing to that bot home (explicit query ID first).
    return preferredId && alias === preferredId ? 3 : 4
  }
  // Non-bot workspace: canonical physical path > equivalent physical spellings > explicit ID > mapped IDs.
  if (alias === canonicalKey) return 0
  if (normalizeWorkspacePath(alias) && same(alias, canonicalKey)) return 1
  if (preferredId && alias === preferredId) return 2
  return 3
}

function mappedPath(paths: Record<string, string>, value: string | undefined, canon: (input: string) => string) {
  if (!value) return undefined
  if (Object.hasOwn(paths, value) && paths[value]) return paths[value]
  const key = canon(value)
  return Object.hasOwn(paths, key) && paths[key] ? paths[key] : undefined
}

export function resolveTargetBot(
  config: RuntimeConfig,
  workspace?: string,
  workspaceId?: string,
  bot?: Bot,
  canonicalize?: (value: string) => string
): Bot | undefined {
  if (bot) return bot
  const canon = canonicalize ?? ((value: string) => normalizeWorkspacePath(value) || value)
  const same = (a: string, b: string) => a === b || canon(a) === canon(b)
  const paths = config.workspacePaths
  for (const candidate of [workspace, workspaceId]) {
    if (!candidate) continue
    const direct = botName(candidate)
    if (direct) return direct
    const mapped = mappedPath(paths, candidate, canon)
    const mappedBot = botName(mapped)
    if (mappedBot) return mappedBot
    const target = mapped ?? candidate
    const matched = (['lead', 'scholar'] as const).find(name => {
      const botPath = Object.hasOwn(paths, name) ? paths[name] : undefined
      return !!botPath && !isShortBotAlias(botPath) && same(botPath, target)
    })
    if (matched) return matched
  }
  return undefined
}

export function findWorkspaceKey<T>(
  config: RuntimeConfig,
  map: Record<string, T> | undefined,
  query: WorkspaceKeyQuery
): string | undefined {
  if (!map) return undefined
  const canon = query.canonicalize ?? ((value: string) => normalizeWorkspacePath(value) || value)
  const same = (a: string, b: string) => a === b || canon(a) === canon(b)
  const paths = config.workspacePaths
  const lookup = (candidate?: string): string | undefined => {
    if (!candidate) return undefined
    if (Object.hasOwn(map, candidate)) return candidate
    const normalized = canon(candidate)
    if (Object.hasOwn(map, normalized)) return normalized
    if (normalizeWorkspacePath(candidate)) {
      for (const key of Object.keys(map)) if (same(key, candidate)) return key
    }
    return undefined
  }
  const targetBot = resolveTargetBot(config, query.workspace, query.workspaceId, query.bot, query.canonicalize)
  if (targetBot) {
    const discovered = [
      ...Object.values(paths), ...Object.keys(map),
      ...Object.keys(config.collaboration?.workspaces ?? {}), ...Object.keys(config.workspaceModes)
    ].filter(path => isBotHomePath(path, targetBot))
    const preferredDiscovered = query.botHome
      ? [
          ...discovered.filter(path => same(path, query.botHome!)),
          ...discovered.filter(path => !same(path, query.botHome!))
        ]
      : discovered
    const botMapped = Object.hasOwn(paths, targetBot) && paths[targetBot] && !isShortBotAlias(paths[targetBot])
      ? paths[targetBot] : undefined
    const isBotPhysical = (value?: string): value is string =>
      !!value && !isShortBotAlias(value) && (isBotHomePath(value, targetBot) || (!!botMapped && same(botMapped, value)))
    const explicitPhysical = [
      query.workspace, mappedPath(paths, query.workspace, canon),
      query.workspaceId, mappedPath(paths, query.workspaceId, canon)
    ].filter(isBotPhysical)
    const physicalCandidates = [botMapped, ...explicitPhysical, query.botHome, ...preferredDiscovered]
      .filter((value): value is string => !!value)
    // Phase 1: canonical physical bot home keys win over ID aliases and legacy short names.
    for (const candidate of physicalCandidates) {
      const mapped = mappedPath(paths, candidate, canon)
      const hit = (mapped && !isShortBotAlias(mapped) ? lookup(mapped) : undefined) ?? lookup(candidate)
      if (hit) return hit
    }
    // Phase 2: non-bot workspace IDs mapped to a bot home (explicit query IDs first, then reverse aliases).
    for (const candidate of [query.workspace, query.workspaceId]) {
      if (!candidate || isBotPhysical(candidate) || isShortBotAlias(candidate, targetBot)) continue
      if (!isBotPhysical(mappedPath(paths, candidate, canon))) continue
      const hit = lookup(candidate)
      if (hit) return hit
    }
    for (const candidate of physicalCandidates) {
      const mapped = mappedPath(paths, candidate, canon)
      const target = canon(mapped && !isShortBotAlias(mapped) ? mapped : candidate)
      for (const [id, value] of Object.entries(paths)) {
        if (!value || isShortBotAlias(id, targetBot) || isShortBotAlias(value) || !same(value, target)) continue
        const hit = lookup(id)
        if (hit) return hit
      }
    }
    // Phase 3: legacy short bot aliases (bot:<name> before bare <name>).
    return lookup('bot:' + targetBot) ?? lookup(targetBot)
  }
  const lookupNonBot = (candidate?: string): string | undefined => {
    if (!candidate) return undefined
    const key = canon(candidate)
    const mapped = mappedPath(paths, candidate, canon)
    const target = mapped ? canon(mapped) : key
    // Canonical physical keys win over mapped IDs; reverse aliases resolve pre-migration overrides.
    for (const id of [mapped, target, key, candidate]) {
      const found = lookup(id)
      if (found) return found
    }
    for (const [id, value] of Object.entries(paths)) {
      if (value && same(value, target)) {
        const found = lookup(id)
        if (found) return found
      }
    }
    return undefined
  }
  for (const candidate of [query.workspace, query.workspaceId]) {
    const found = lookupNonBot(candidate)
    if (found) return found
  }
  return undefined
}

export function resolveMode(config: RuntimeConfig, workspace: string, bot?: Bot): Mode {
  if (bot) return config.botOverrides[bot] ?? (bot === 'lead' ? config.leadBotMode : config.scholarBotMode)
  const key = findWorkspaceKey(config, config.workspaceModes, { workspace })
  const value = key ? config.workspaceModes[key] : undefined
  return isMode(value) ? value : config.defaultWorkspaceMode
}

export function taggedLaunch(command: string, env: Record<string, string>) {
  return /\[(?:triad-wf|orca-wf)\b|--orchestration\b|\borca orchestration\b/i.test(command) ||
    Object.entries(env).some(([k, v]) =>
      /^(?:ORCA_(?:ORCHESTRATION(?:_\w+)?|DISPATCH_ID|WF_(?:ROLE|TASK|ORCHESTRATION))|TRIAD_WF)$/i.test(k) &&
      !!v && !/^(?:0|false)$/i.test(v))
}

export const helperReviewHeader = '[triad-wf role=review delegation=helper-readonly READ-ONLY]'
export const reviewHeader = '[triad-wf role=review delegation=forbidden READ-ONLY]'

const yamlField = /^("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|<<|[\w.-]+)\s*:\s*(.*)$/
const plainField = /^([^:\r\n]+):\s*(.*)$/
const marker = /^\[(?:triad-wf|orca-wf)(?=\s|\])(?=.*\])/i
const codeFence = /^\x60{3}(?:ya?ml)?$/i
const yamlStart = /^---(?:\s+|$)/
const yamlEnd = /^(?:---|\.\.\.)(?:\s+#.*)?$/
// Lowercase task: is also a legacy YAML metadata field.
const bodyStart = (line: string) => !/^task\s*:/.test(line) &&
  /^(?:task|goal|criteria|scope|prompt|instructions|body)\s*:/i.test(line)
const flowStart = /^(?:\{|\[)/
const blockIndicator = /^[|>](?:[+-]?[1-9]?|[1-9][+-])$/
const indentation = (line: string) => line.length - line.trimStart().length
const singleKeyDirective = /^("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|<<|[\w.-]+)\s*[:=]\s*/
// Limit lookahead while scanning prose word by word. The longest permission
// name (allowDelegation) has 15 letters even if each is a separate word.
const spacedDirective = /^([\w.-]+(?:[ \t]+[\w.-]+){1,14})\s*[:=]\s*/
function directive(line: string) {
  const pair = singleKeyDirective.exec(line)
  if (pair) return pair
  // Only known permission names can span unquoted inline words.
  const spaced = spacedDirective.exec(line)
  return spaced && isPermission(spaced[1]) ? spaced : null
}
const scalar = /^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^\s,\]]+)/
// Tokenize the opening scalar before stripping a YAML comment. In particular,
// a space followed by # inside a quoted string is part of the value.
function withoutComment(value: string) {
  if (value.startsWith('#')) return ''
  const first = scalar.exec(value)?.[0] ?? ''
  return first + value.slice(first.length).replace(/\s+#.*$/, '')
}
// A comma cannot truncate a permission to an otherwise valid prefix. Keep
// suffixes after quoted tokens too, so "forbidden",auto is not accepted.
const permissionToken = /^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*')?[^\s\]}]*/
// Recognize the same inline flags before a free-form YAML key can absorb
// them and the directive that follows, as in "(read-only) access: write".
const readOnlyFlag = /^(?:read-?only|\(read-only\))(?=[,\s\]]|$)/i
const writeFlag = /^(?:--writable|workspace-write|read-write|write-enabled)(?=[,\s\]]|$)/i
function bracketHeader(line: string) {
  if (!line.startsWith('[')) return
  const prefix = marker.exec(line)
  const content = line.slice(prefix?.[0].length ?? 1).trimStart()
  if (prefix || readOnlyFlag.test(content) || directive(content)) return content
}
// Both key=value and key: value own all words until the next directive,
// flag, heading or comment. A trailing qualifier changes the permission.
function hasQualifier(tail: string) {
  const rest = tail.trimStart()
  return !!rest && !directive(rest) && !readOnlyFlag.test(rest) && !rest.startsWith('#') && !bracketHeader(rest)
}
// A plain metadata value may span several words before the next field or
// body heading. Use the inline tokenizer so quoted examples stay opaque.
function directiveTail(value: string) {
  while (value) {
    const word = scalar.exec(value)?.[0]
    if (!word) return false
    value = value.slice(word.length).replace(/^[,\s]+/, '')
    if (value.startsWith('#')) return false
    if (directive(value) || flowStart.test(value) || writeFlag.test(value)) return true
  }
  return false
}
// Node properties describe the following YAML value, including a collection
// that starts on the next line. Quoted strings retain their literal prefix.
const yamlProperties = /^(?:[!&]\S*(?:\s+|$))+/
const yamlValue = (value: string) => value.trim().replace(yamlProperties, '')
const normalizeKey = (name: string) => name.toLowerCase().replace(/[-_\s]/g, '')
const accessKeys = new Set([
  'access', 'mode', 'sandbox', 'permission', 'permissions', 'grant', 'grants',
  'capability', 'capabilities', 'filesystem', 'fs', 'fileaccess'
])
const disabledKeys = new Set([
  'write', 'writes', 'edit', 'edits', 'allowwrite', 'allowwrites', 'canwrite', 'allowedit', 'allowedits', 'canedit', 'editable',
  'delegate', 'allowdelegate', 'candelegate', 'allowdelegation'
])
const permissionKeys = new Set([...accessKeys, ...disabledKeys, 'delegation', 'readonly', 'writable'])
const isPermission = (name: string) => permissionKeys.has(normalizeKey(name))
const workflowMode = /^(?:team|duo|custom)$/
const sequenceItem = /^-(?:\s+|$)/
const explicitKey = /^\?(?:\s+|$)/
const simpleKey = /^(?:[\w.-]+|<<|"[\w.-]+"|'[\w.-]+')$/
const readAccess = /^(?:read|read[-_]?only|ro)$/
const modeKey = (key: string) => key === 'mode' || key === 'sandbox'
const readOnlyLabel = /^(?:read-?only|"read-?only"|'read-?only')$/i
const permissionWord = /^(?:\w*write\w*|writable|writing|rw|edits?|editing|editable|modif\w*|full|admin\w*|unrestricted|permissive|allow\w*|enabled?|disabled?|off|none|false|auto|required|except|unless)$/i

// A mode label followed by ordinary words is descriptive, never a grant.
// Keep YAML syntax, permission changes and ambiguous values fail-closed.
function descriptiveMode(token: string) {
  const [label, ...words] = token.split(/\s+/)
  if (!readOnlyLabel.test(label) || !words.length) return false
  return words.every(word => /^[a-z]+[.,;]?$/i.test(word) && !permissionWord.test(word.replace(/[.,;]$/, '')))
}
const disabled = /^(?:none|false|no|0|off|disabled|forbidden)$/
const reviewRole = /^(?:review|"review"|'review')(?=$|[\s,])/i

// Read only the opening marker and adjacent directives. YAML scalar values
// (including indented continuations) are data, never another header.
function metadata(prompt: string) {
  let tagged = false, front = '', started = false
  let standaloneYaml = false, rootIndent: number | undefined
  let helper = false, helperReadonly = false, nestedHelper = false
  let review = false, readOnly = false, forbidden = false, conflict = false
  let parent: { indent: number; mapping: boolean; writable: boolean } | undefined
  // The immediate parent changes on each field. Keep the outer mapping
  // across siblings until a dedent, even after a nested block ends.
  let mappingIndent: number | undefined
  const bodyHeading = (line: string, indent: number) =>
    (mappingIndent === undefined || indent <= mappingIndent) && bodyStart(line)

  // Decode only after tokenization, so escaped delimiters never become syntax.
  function decode(token: string): string {
    if (!token.startsWith('"')) return token.replace(/^'(.*)'$/, (_, text: string) => text.replace(/''/g, "'"))
    try {
      return JSON.parse(token)
    } catch {
      conflict = true
      return ''
    }
  }

  // Permission values must stand on their own, without tags or anchors.
  function fieldValue(name: string, raw: string) {
    if (isPermission(name) && yamlProperties.test(raw.trimStart())) conflict = true
    return yamlValue(raw)
  }

  function field(name: string, raw: string, {item = false, literal = false, root = false} = {}) {
    const key = normalizeKey(name)
    // A block scalar already contains the string. Its quotes, brackets and
    // property-like prefixes are content and must not be parsed a second time.
    const token = literal ? raw : fieldValue(key, raw)
    if (!literal && !item && modeKey(key) && descriptiveMode(token)) return
    const decoded = literal ? token : decode(token)
    const value = decoded.toLowerCase()
    const access = accessKeys.has(key)
    // The hook does not expand YAML references. Even a merge or alias on
    // an unrelated key can introduce a second set of permissions.
    if (key === '<<' || (!literal && (token.startsWith('*') || explicitKey.test(token)))) conflict = true
    if (key === 'writable' && !token && raw.trim()) conflict = true
    if (item) {
      conflict ||= !access || !readAccess.test(value)
      return
    }
    if (!literal && permissionKeys.has(key) && token.startsWith('[') && token.endsWith(']') && !/^\[\s*\]$/.test(token)) {
      // Every accepted item is a single token without embedded commas.
      for (const entry of token.slice(1,-1).replace(/,\s*$/, '').split(',')) field(name, entry, {item:true})
      return
    }
    if (key === 'parentrole' && /^(?:sub-)?helper$/.test(value)) nestedHelper = true
    if (key === 'role') {
      if (/^(?:sub-)?helper(?:$|[\s,])/i.test(decoded)) {
        helper = true
        if (root) tagged = true
      }
      const first = reviewRole.exec(decoded)
      if (root && standaloneYaml && /^(?:dev|research|sub-research)$/.test(value)) tagged = true
      // A malformed quoted role must not evade review by hiding its identity.
      if (first || (token.startsWith('"') && token !== '""' && !decoded)) {
        review = true
        if (root) tagged = true
      }
      // Flow maps and folded scalars can carry qualifiers in the role value.
      if (first && decoded.length > first[0].length) {
        inline(decoded.slice(first[0].length).replace(/^[,\s]+/, ''), {roleLine:true})
      }
    }
    if (key === 'delegation') {
      if (decoded === 'forbidden') forbidden = true
      else if (decoded === 'helper-readonly') helperReadonly = true
      else conflict = true
    }
    // Only a scalar mode can select a workflow. Lists always describe access.
    if (access && !(key === 'mode' && workflowMode.test(value))) {
      readOnly ||= value === 'read-only' || (modeKey(key) && readAccess.test(value))
      conflict ||= !readAccess.test(value)
    }
    if (key === 'readonly') conflict ||= !/^(?:true|yes|1)$/.test(value)
    if (key === 'writable') {
      // Empty-path sentinels have no special meaning inside a string.
      const pathString = literal || /^["']/.test(token)
      conflict ||= pathString ? value !== '' : !/^(?:none|null|~|\[\s*\])?$/.test(value)
    }
    if (disabledKeys.has(key)) conflict ||= !disabled.test(value)
  }

  const lines = prompt.split(/\r?\n/)
  let index = 0

  // Both header forms permit plain YAML keys containing spaces. Keep
  // prefix directives and collections distinct from those keys.
  function headerField(line: string) {
    const pair = yamlField.exec(line)
    if (pair) return {key: decode(pair[1]), raw: pair[2]}
    if (/^["'*]/.test(line) || flowStart.test(line) || singleKeyDirective.test(line) || readOnlyFlag.test(line)) return
    const plain = plainField.exec(line)
    if (plain) return {key: plain[1].trim(), raw: plain[2]}
  }

  // All lookahead must honor the same header boundary as the outer loop.
  // Only explicit YAML front matter can span blank lines.
  const bodyGap = (line: string) => front === '---' ? yamlEnd.test(line.trimEnd()) :
    !line.trim() || (!front && bodyHeading(line.trimStart(), indentation(line)))
  function nextIndented(minIndent: number, skipComments: boolean) {
    for (let i = index + 1; i < lines.length; i++) {
      if (bodyGap(lines[i])) break
      const text = lines[i].trimStart()
      if (!text || (skipComments && text.startsWith('#'))) continue
      return indentation(lines[i]) >= minIndent ? i : undefined
    }
  }

  // Consume a block as a single value. Only the owning field can grant or
  // deny permissions, never examples inside a task title or description.
  function blockValue(indicator: string, indent: number) {
    const parts: string[] = []
    const explicit = indicator.match(/[1-9]/)?.[0]
    let contentIndent = explicit ? indent + Number(explicit) : undefined
    while (index + 1 < lines.length) {
      const next = nextIndented(contentIndent ?? indent + 1, false)
      if (next === undefined) break
      contentIndent ??= indentation(lines[next])
      while (index < next) parts.push(lines[++index].trim())
    }
    return parts.join(indicator.startsWith('>') ? ' ' : '\n').trim()
  }

  // Fold plain scalars whether they start beside the key or below it.
  // Look ahead before consuming a blank that may separate the prompt body.
  function plainValue(key: string, indent: number, first = '', equals = false) {
    if (/^['"]/.test(first)) return first
    const parts: string[] = first ? [first] : []
    while (index + 1 < lines.length) {
      const next = nextIndented(indent + 1, true)
      if (next === undefined) break
      // Once a permission scalar starts, indented indicators and keys are
      // part of its text, including lines that look like sequence items.
      const raw = lines[next].trim()
      const value = withoutComment(parts.length ? raw : fieldValue(key, raw))
      // Prefix flags on their own line stay separate from a key=value
      // directive. The inline parser checks indentation before trusting them.
      if (equals && /^read-?only$/i.test(value)) break
      if (!parts.length || !isPermission(key)) {
        if (directive(value) || headerField(value) || explicitKey.test(value) || sequenceItem.test(value) || marker.test(value) ||
            (flowStart.test(value) && !/^\[\s*\]$/.test(value))) break
      }
      if (value && !value.startsWith('#')) parts.push(value)
      index = next
    }
    return parts.join(' ')
  }

  function blockSequence(key: string, indent: number) {
    let column: number | undefined
    while (true) {
      const next = nextIndented(column ?? indent, true)
      if (next === undefined) break
      const depth = indentation(lines[next])
      const line = yamlValue(lines[next])
      if (!sequenceItem.test(line) || (column !== undefined && depth !== column)) break
      column = depth
      index = next
      fieldValue(key, lines[next])
      const item = withoutComment(fieldValue(key, line.replace(sequenceItem, '')))
      const literal = blockIndicator.test(item)
      field(key, literal ? blockValue(item, depth) : plainValue(key, depth, item), {item:true, literal})
    }
    return column !== undefined
  }

  // Support only scalar explicit keys. Unknown complex keys cannot be
  // resolved safely without a full YAML loader, so reject them for reviews.
  function explicitField(line: string, indent: number) {
    const entry = line.replace(explicitKey, '')
    const pair = yamlField.exec(entry)
    if (pair && simpleKey.test(decode(pair[1]))) return entry
    const key = entry.replace(/\s+#.*$/, '').trim()
    if (simpleKey.test(decode(key))) {
      const next = nextIndented(indent, true)
      if (next !== undefined && indentation(lines[next]) === indent && lines[next].trimStart().startsWith(':')) {
        index = next
        return key + lines[next].trimStart()
      }
    }
    conflict = true
    return ''
  }

  function flowEntry(raw: string, mapping: boolean, nested: boolean, root: boolean) {
    const entry = yamlValue(raw)
    const explicit = explicitKey.test(entry)
    const pair = headerField(entry.replace(explicitKey, ''))
    if (pair) {
      const name = pair.key
      if (explicit && !simpleKey.test(name)) conflict = true
      field(name, pair.raw, {root})
    } else if (mapping || explicit) conflict = true
    else if (entry.startsWith('"')) decode(entry)
    const value = pair ? yamlValue(pair.raw) : entry
    // A nested collection must occupy the whole value. Reject a second
    // field hidden behind a missing comma, including after quoted scalars.
    if (nested) conflict ||= !flowStart.test(value)
    else if (/^['"]/.test(value)) conflict ||= !/^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*')$/.test(value)
    else conflict ||= /^<<|:\s|:$|(?:^|\s)[?*]/.test(value)
  }

  // Split each flow collection at its own commas. Nested maps, including
  // maps inside lists, use the same permission checks as block fields.
  function flow(text: string, root = false) {
    const stack: { end: string; start: number; nested: boolean }[] = []
    let quote = ''
    for (let i = 0; ; i++) {
      if (i >= text.length) {
        const next = lines[index + 1]
        if (next === undefined || bodyGap(next) || yamlStart.test(next.trim()) || codeFence.test(next.trim())) break
        text += ' ' + next.trim()
        index++
      }
      const ch = text[i]
      const current = stack[stack.length-1]
      if (current?.nested && !/[\s,\]}#]/.test(ch)) conflict = true
      if (quote) {
        if (quote === '"' && ch === '\\') i++
        else if (ch === "'" && quote === "'" && text[i+1] === "'") i++
        else if (ch === quote) quote = ''
      } else if ((ch === '"' || ch === "'") && /[\s:{\[,]/.test(text[i-1])) quote = ch
      else if (ch === '#' && /\s/.test(text[i-1])) {
        text = text.slice(0,i)
        i--
      } else if (ch === '{' || ch === '[') {
        stack.push({end: ch === '{' ? '}' : ']', start:i+1, nested:false})
      } else if (ch === ',' || ch === '}' || ch === ']') {
        const entry = text.slice(current.start,i).trim()
        if (entry) flowEntry(entry, current.end === '}', current.nested, root && stack.length === 1)
        else if (ch === ',') conflict = true
        if (ch === ',') {
          current.start = i+1
          current.nested = false
        } else {
          if (ch !== current.end) break
          stack.pop()
          if (!stack.length) return {value:text.slice(0,i+1), rest:text.slice(i+1)}
          stack[stack.length-1].nested = true
        }
      }
    }
    conflict = true
    return {value:text, rest:''}
  }

  // Standalone fields and trailing inline keys share one continuation
  // parser so the same field owns block, flow and plain scalar values.
  function mappingField(key: string, raw: string, indent: number, opening = false, root = false): boolean {
    const rawValue = fieldValue(key, raw)
    let value = flowStart.test(rawValue) ? rawValue : withoutComment(rawValue)
    if (!value) {
      if (isPermission(key) && blockSequence(key, indent)) return true
      const next = nextIndented(indent + 1, true)
      if (next !== undefined) {
        const child = fieldValue(key, lines[next])
        // An indicator below the key starts the same literal as one beside
        // it. Keep the key's indentation as the base for explicit digits.
        const indicator = withoutComment(child)
        if (blockIndicator.test(indicator)) {
          index = next
          value = indicator
        } else if (isPermission(key) && flowStart.test(child) && !marker.test(child)) {
          index = next
          value = child
        }
      }
    }
    const collection = flowStart.test(value) ? flow(value) : undefined
    if (collection) {
      if (/^\S/.test(collection.rest) || (isPermission(key) && hasQualifier(collection.rest))) conflict = true
      value = collection.value
    } else if (!blockIndicator.test(value) && (isPermission(key) || (!value && /^role$/i.test(key)))) {
      value = plainValue(key, indent, value)
      if (value) {
        // Only the original line can introduce another inline permission.
        if (directiveTail(isPermission(key) ? rawValue : value)) {
          if (!inline(key + ': ' + value, {root})) return false
        } else field(key, value, {root})
        return true
      }
    }
    const mapping = !value
    if (mapping) {
      // Empty permission directives accept scalar/list values, not metadata blocks.
      if (!isPermission(key)) mappingIndent ??= indent
      const child = nextIndented(indent + 1, true)
      if (child !== undefined) index = child - 1 // The outer loop processes the child.
    }
    parent = { indent, mapping, writable: mapping && normalizeKey(key) === 'writable' }
    // Legacy prefix metadata permits a task title before role=...
    if (opening && key === 'task') {
      const suffix = /\s+(role\s*=.*)$/i.exec(value)
      if (suffix && !inline(suffix[1])) return false
    }
    const literal = blockIndicator.test(value)
    const resolved = literal ? blockValue(value, indent) : value
    field(key, !resolved && /^[!&]/.test(raw) ? raw : resolved, {literal, root})
    return !collection || inline(collection.rest.trim())
  }

  // A dedicated role field or a bracketed header may include qualifiers.
  // Words after an opening marker can precede more directives on that line.
  // An explicit body heading ends the scan immediately, even mid-line.
  function inline(line: string, {onMarker = false, inBracket = false, roleLine = false, root = false} = {}): boolean {
    const leadingFlag = readOnlyFlag.test(line) && !indentation(lines[index])
    let prose = false, plainMetadata = false
    while (line) {
      if (inBracket && line.startsWith(']')) {
        inBracket = false
        line = line.slice(1).trimStart()
        continue
      }
      if (!inBracket && line.startsWith('#')) break
      // Prose can end an inline prefix, but only a document delimiter
      // ends YAML front matter. Keep scanning its subsequent lines.
      if (!inBracket && bodyHeading(line, indentation(lines[index]))) return front === '---'
      const explicit = explicitKey.test(line)
      if (explicit && !inBracket) {
        line = explicitField(line, indentation(lines[index]))
        if (!line) return true
      }
      if (/^[}\]]|^<<|^\*[^*\s]/.test(line)) conflict = true
      const bracket = !inBracket && bracketHeader(line)
      if (bracket) {
        inBracket = true
        line = bracket
        continue
      }
      const key = directive(line)
      const name = key && decode(key[1])
      if (inBracket && !key) {
        // Bare words are flags, never free-form qualifiers. Keep parsing
        // after a conflict so a later role=review cannot evade the guard.
        const flag = /^(READ-ONLY|read-only|readonly|ORCA-WF|triad-wf)(?=[,\s\]]|$)/.exec(line)
        if (flag) {
          if (/^read/i.test(flag[1])) readOnly = true
          line = line.slice(flag[0].length).replace(/^[,\s]+/, '')
          continue
        }
        conflict = true
      }
      if (key) {
        line = line.slice(key[0].length)
        if (!name) conflict = true
        if (onMarker && !inBracket && bodyStart(line)) {
          if (name) field(name, '')
          return front === '---'
        }
        if (name && !inBracket && (explicit || /^(?:#.*)?$/.test(yamlValue(line)))) {
          return mappingField(name, line, indentation(lines[index]), onMarker, root)
        }
        if (name) line = fieldValue(name, line) || line
      }
      if (flowStart.test(line)) {
        if (name) plainMetadata = false
        const {value,rest} = flow(line)
        if (name) field(name, value)
        if (/^\S/.test(rest) && !(inBracket && rest.startsWith(']'))) conflict = true
        if (name && !inBracket && isPermission(name) && hasQualifier(rest)) conflict = true
        line = rest
      } else {
        const pattern = name && isPermission(name) ? permissionToken : scalar
        let value = pattern.exec(line)?.[0] ?? ''
        line = line.slice(value.length)
        if (key && name) {
          if (inBracket && (!value || /^[^\s,\]]/.test(line))) conflict = true
          // Keep the full permission scalar up to the next directive, flag
          // or heading. Only a mode or sandbox label may include prose.
          const permission = !inBracket && isPermission(name)
          if (permission) {
            while (/^\s/.test(line) && hasQualifier(line)) {
              const rest = line.trimStart()
              const word = scalar.exec(rest)?.[0]
              if (!word) break
              value += ' ' + word
              line = rest.slice(word.length)
            }
          }
          const indent = indentation(lines[index])
          const continues = permission && /^\s*(?:#.*)?$/.test(line)
          const literal = blockIndicator.test(value)
          // A plain title can span several words. Keep tokenizing so an
          // adjacent directive or body heading still takes effect immediately.
          plainMetadata = !inBracket && !permission && normalizeKey(name) !== 'role' &&
            !literal && !/^['"]/.test(value)
          field(name, literal ? blockValue(value, indent) :
            continues ? plainValue(name, indent, value, key[0].includes('=')) : value, {root, literal})
        } else if (readOnlyFlag.test(value)) {
          // A flag in an example or task title cannot satisfy the guard.
          const rest = line.replace(/^[,\s]+/, '')
          if (!plainMetadata && ((onMarker && !prose) || roleLine ||
              (leadingFlag && (!rest || directive(rest) || rest.startsWith('#'))))) readOnly = true
        } else if (!prose && writeFlag.test(value)) conflict = true
        else if (!inBracket && (!value || !plainMetadata)) {
          if (onMarker && value) prose = true
          else if (!value || !roleLine) return front === '---'
        }
      }
      root = false
      line = line.replace(/^[,\s]+/, '')
    }
    if (inBracket) conflict = true
    return !prose || front === '---'
  }

  for (; index < lines.length; index++) {
    const raw = lines[index]
    let line = raw.trim()
    if (!line) {
      if (!started || front === '---') continue
      break
    }
    let indent = indentation(raw)
    // YAML allows a list's dashes to align with its owning key. Its item
    // mappings still belong to that key, even when they start with "Scope:".
    if (mappingIndent !== undefined && !line.startsWith('#') &&
        (indent < mappingIndent || (indent === mappingIndent && !sequenceItem.test(line)))) {
      mappingIndent = undefined
    }
    if (!front && bodyHeading(line, indent)) break
    if (front === '---' ? yamlEnd.test(line) : codeFence.test(line)) {
      standaloneYaml = false
      front = front ? '' : line
      parent = undefined
      mappingIndent = undefined
      started = true
      continue
    }
    if (!front && yamlStart.test(line)) {
      standaloneYaml = !started
      front = '---'
      parent = undefined
      mappingIndent = undefined
      started = true
      // Parse an inline document root just like the next line of a header.
      line = line.replace(yamlStart, '')
      if (!line || line.startsWith('#')) continue
    }
    if (parent) {
      if (line.startsWith('#')) continue
      if (parent.mapping && indent > parent.indent) {
        line = yamlValue(line)
        if (/^(?:\*|<<|:)/.test(line)) conflict = true
        if (!line) continue
      }
      const item = sequenceItem.test(line)
      if (parent.writable && (indent > parent.indent || (indent === parent.indent && item))) conflict = true
      if (indent > parent.indent && (!parent.mapping || marker.test(line) ||
          (!item && !explicitKey.test(line) && !flowStart.test(line) && !directive(line) && !headerField(line) && !readOnlyFlag.test(line)))) continue
      parent = undefined
    }
    // Only a document root can opt an unmarked prompt into Triad. Nested
    // mappings and examples still cannot tag an ordinary markdown document.
    if (standaloneYaml && !line.startsWith('#')) rootIndent ??= indent
    const yamlRoot = standaloneYaml && indent === rootIndent
    const opening = marker.exec(line)
    if ((!started || yamlRoot) && line.startsWith('{')) {
      const {rest} = flow(line, true)
      if (!started && !tagged) break
      started = true
      if (!inline(rest.trim())) break
      continue
    }
    if (!started && !opening) break
    started = true
    if (opening) {
      tagged = true
      line = line.slice(opening[0].length)
      if (!line.startsWith(']')) {
        if (!inline(line.trim(), {onMarker:true, inBracket:true})) break
        continue
      }
      line = line.slice(1).trim()
      if (!line) continue
      if (!directive(line) && !flowStart.test(line) && !explicitKey.test(line)) {
        if (!inline(line, {onMarker:true})) break
        continue
      }
    }
    if (line.startsWith('#')) continue
    // A compact sequence mapping starts at its key's column, so a sibling
    // key on the following line stays outside the previous scalar.
    line = yamlValue(line)
    const sequence = /^(?:-(?:\s+|$))+/.exec(line)
    if (sequence) {
      indent += sequence[0].length
      line = yamlValue(line.slice(sequence[0].length))
      if (marker.test(line)) continue
    }
    const explicit = explicitKey.test(line)
    if (explicit) {
      line = explicitField(line, indent)
      if (!line) continue
    }
    if (/^<<|^\*[^*\s]|^:/.test(line)) conflict = true
    const yaml = headerField(line)
    if (sequence && !flowStart.test(line) && !yaml) {
      if (blockIndicator.test(line)) blockValue(line, indent - 1)
      else if (line.startsWith('"')) decode(scalar.exec(line)?.[0] ?? line)
      continue
    }
    if (!front && !explicit && bodyHeading(line, indent)) break
    if (yaml) {
      const key = yaml.key
      const rawValue = yamlValue(yaml.raw)
      const rootRole = yamlRoot && !sequence && /^role$/i.test(key)
      if (!opening && /^role$/i.test(key) && (reviewRole.test(rawValue) || rawValue.startsWith('"'))) {
        if (!inline(line, {roleLine:true, root:rootRole})) break
        continue
      }
      if (rawValue && !flowStart.test(rawValue) && !/^[|>#]/.test(rawValue) &&
          ((opening && !explicit && key !== 'task') || directiveTail(rawValue))) {
        // Quote a free-form YAML key so inline parsing starts with one
        // complete field even for keys such as "display name".
        const prefix = directive(line) ? line : JSON.stringify(key) + ': ' + yaml.raw
        if (!inline(prefix, {onMarker:!!opening, root:rootRole})) break
        continue
      }
      if (!mappingField(key, yaml.raw, indent, !!opening, rootRole)) break
      continue
    }
    if (!inline(line, {onMarker:!!opening, roleLine:!opening && /^role\s*=\s*review\b/i.test(line)})) break
  }
  return tagged ? { review, helper, helperReadonly, nestedHelper, conflict, readOnly, forbidden } : undefined
}

export function promptPolicy(mode: Mode, prompt: string) {
  const header = metadata(prompt)
  if (!header) return
  if (mode === 'off') return { deny: 'Triad is OFF for this workspace. Enable team or duo first.' }
  if (header.nestedHelper || header.helper && (header.conflict || header.helperReadonly || !header.forbidden || header.review)) {
    return { deny: 'Helpers require delegation=forbidden. Nested dispatch is disabled.' }
  }
  if (header.helperReadonly && (!header.review || header.forbidden || !header.readOnly)) {
    return { deny: 'helper-readonly requires explicit READ-ONLY review and no other delegation directive.' }
  }
  if (!header.review) return
  if (header.conflict) {
    return { deny: 'Review must be READ-ONLY with delegation=forbidden. Remove conflicting directives.' }
  }
  if (!header.readOnly || (!header.forbidden && !header.helperReadonly)) return { prompt: reviewHeader + '\n' + prompt }
}
