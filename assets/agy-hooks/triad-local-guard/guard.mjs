import { openSync, closeSync, readSync, statSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, normalize, resolve } from 'node:path'
import { homedir } from 'node:os'

const passive = new Set(['list', 'get', 'status', 'inspect', 'wait'])
const code = /\.(?:[jt]sx?|[mc]js|py|go|rs|java|[ch](?:pp)?)$/i
const deny = {decision:'deny', reason:'Malformed tool input'}
const object = x => x && typeof x === 'object' && !Array.isArray(x)
const nonempty = x => typeof x === 'string' && !!x.trim()
const policy = value => value === 'ask' || value === 'allow' ? value : 'deny'

// Keep in sync with plugin/src/policy.ts and plugin/src/runtime.ts. Opaque workspace IDs are case-sensitive.
function botName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const match = /^(?:bot[:/ -]|@)?(lead|scholar)$/i.exec(text) ??
    /(?:^|[\\/])\.orca[\\/]bots[\\/](lead|scholar)(?:[\\/]|$)/i.exec(text)
  return match?.[1].toLowerCase()
}

function isBotHomePath(value, bot) {
  const detected = nonempty(value) && /[\\/]bots[\\/]/i.test(value) ? botName(value) : undefined
  return !!detected && (!bot || detected === bot)
}

function isShortBotAlias(value, bot) {
  const detected = botName(value)
  return !!detected && (!bot || detected === bot) && !isBotHomePath(value, detected)
}

function workspaceKey(input) {
  if (!isAbsolute(input)) return input
  let path = normalize(input)
  try { path = realpathSync.native(path) } catch { /* A registered path may be offline. */ }
  return process.platform === 'win32' ? path.toLowerCase() : path
}

function livePolicy(cwd) {
  const home = process.env.ORCA_WF_HOME || join(homedir(), '.orca-workflow')
  let config
  try {
    config = JSON.parse(readFileSync(join(home, 'runtime-config.json'), 'utf8'))
  } catch (error) {
    return error.code === 'ENOENT' ? policy(process.env.TRIAD_WF_INTERNAL_SUBAGENTS) : 'deny'
  }
  const store = config?.collaboration
  if (!object(store) || (store.workspaces !== undefined && !object(store.workspaces))) return 'deny'
  const profiles = store.workspaces ?? {}
  const paths = object(config.workspacePaths) ? config.workspacePaths : {}
  const modes = object(config.workspaceModes) ? config.workspaceModes : {}
  const same = (a, b) => a === b || workspaceKey(a) === workspaceKey(b)
  const mappedOf = value => {
    if (!nonempty(value)) return undefined
    if (Object.hasOwn(paths, value) && nonempty(paths[value])) return paths[value]
    const key = workspaceKey(value)
    return Object.hasOwn(paths, key) && nonempty(paths[key]) ? paths[key] : undefined
  }
  const lookup = id => {
    if (!nonempty(id)) return undefined
    if (Object.hasOwn(profiles, id)) return id
    const normalized = workspaceKey(id)
    if (Object.hasOwn(profiles, normalized)) return normalized
    if (isAbsolute(id)) {
      for (const existing of Object.keys(profiles)) {
        if (isAbsolute(existing) && workspaceKey(existing) === normalized) return existing
      }
    }
    return undefined
  }
  const resolveTargetBot = candidate => {
    if (!nonempty(candidate)) return undefined
    const direct = botName(candidate)
    if (direct) return direct
    const mapped = mappedOf(candidate)
    const mappedBot = botName(mapped)
    if (mappedBot) return mappedBot
    const target = mapped ?? candidate
    return ['lead', 'scholar'].find(name =>
      Object.hasOwn(paths, name) && nonempty(paths[name]) && !isShortBotAlias(paths[name]) && same(paths[name], target))
  }
  const resolveBot = (targetBot, candidate) => {
    const defaultHome = join(homedir(), '.orca', 'bots', targetBot)
    const discovered = [...Object.values(paths), ...Object.keys(profiles), ...Object.keys(modes)]
      .filter(path => isBotHomePath(path, targetBot))
    const preferredDiscovered = [
      ...discovered.filter(path => same(path, defaultHome)),
      ...discovered.filter(path => !same(path, defaultHome))
    ]
    const botMapped = Object.hasOwn(paths, targetBot) && nonempty(paths[targetBot]) && !isShortBotAlias(paths[targetBot])
      ? paths[targetBot] : undefined
    const isBotPhysical = value =>
      nonempty(value) && !isShortBotAlias(value) && (isBotHomePath(value, targetBot) || (!!botMapped && same(botMapped, value)))
    const explicitPhysical = [candidate, mappedOf(candidate)].filter(isBotPhysical)
    const physicalCandidates = [botMapped, ...explicitPhysical, defaultHome, ...preferredDiscovered].filter(nonempty)
    // Phase 1: canonical physical bot home keys win over ID aliases and legacy short names.
    for (const entry of physicalCandidates) {
      const mapped = mappedOf(entry)
      const hit = (mapped && !isShortBotAlias(mapped) ? lookup(mapped) : undefined) ?? lookup(entry)
      if (hit) return hit
    }
    // Phase 2: non-bot workspace IDs mapped to a bot home (explicit candidate first, then reverse aliases).
    if (nonempty(candidate) && !isBotPhysical(candidate) && !isShortBotAlias(candidate, targetBot) &&
        isBotPhysical(mappedOf(candidate))) {
      const hit = lookup(candidate)
      if (hit) return hit
    }
    for (const entry of physicalCandidates) {
      const mapped = mappedOf(entry)
      const target = workspaceKey(mapped && !isShortBotAlias(mapped) ? mapped : entry)
      for (const [id, value] of Object.entries(paths)) {
        if (!nonempty(value) || isShortBotAlias(id, targetBot) || isShortBotAlias(value) || !same(value, target)) continue
        const hit = lookup(id)
        if (hit) return hit
      }
    }
    // Phase 3: legacy short bot aliases (bot:<name> before bare <name>).
    return lookup('bot:' + targetBot) ?? lookup(targetBot)
  }
  const resolveNonBot = candidate => {
    const key = workspaceKey(candidate)
    const mapped = mappedOf(candidate)
    const target = mapped ? workspaceKey(mapped) : key
    // Either side of an ID -> path mapping may hold a pre-migration override; canonical physical keys win.
    for (const id of [mapped, target, key, candidate]) {
      const hit = lookup(id)
      if (hit) return hit
    }
    for (const [id, value] of Object.entries(paths)) {
      if (nonempty(value) && same(value, target)) {
        const hit = lookup(id)
        if (hit) return hit
      }
    }
    return undefined
  }
  const launchId = process.env.TRIAD_WF_WORKSPACE
  const envBot = !resolveTargetBot(cwd) && !resolveTargetBot(launchId) ? botName(process.env.ORCA_BOT_NAME) : undefined
  for (const candidate of [cwd, launchId, envBot].filter(nonempty)) {
    const targetBot = resolveTargetBot(candidate)
    const hit = targetBot ? resolveBot(targetBot, candidate) : resolveNonBot(candidate)
    if (hit) return policy(profiles[hit]?.internalSubagents)
  }
  return policy(store.global?.internalSubagents)
}

function decision(value) {
  if (value === 'allow') return {}
  if (value === 'ask') return {decision:'force_ask', reason:'Internal AGY subagents/workflows require explicit approval (internalSubagents=ask; image-generator is exempt). Use orca-wf dispatch for tracked work, or approve this native subagent call?'}
  return {decision:'deny', reason:'Internal AGY subagents/workflows are blocked by Triad Collaboration policy (internalSubagents=deny; only image-generator is exempt). Use orca-wf dispatch for tracked work, or explicitly allow internal subagents in Triad Collaboration settings.'}
}

// Count logical lines, ignoring a final newline. Stop as soon as the limit is crossed.
function large(file, limit) {
  let fd
  try {
    if (!statSync(file).isFile()) return false
    fd = openSync(file, 'r')
    const buffer = Buffer.alloc(8192)
    let lines = 0, previous, n
    while ((n = readSync(fd, buffer)) > 0) {
      for (let i = 0; i < n; i++) {
        const b = buffer[i]
        if (b === 13 || (b === 10 && previous !== 13)) lines++
        if (lines > limit || (lines === limit && b !== 13 && b !== 10)) return true
        previous = b
      }
    }
    return false
  } catch (error) {
    if (!['ENOENT','ENOTDIR'].includes(error.code)) throw error
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function guard(event) {
  if (!object(event)) return deny
  const internalSubagents = livePolicy(event.cwd)
  const call = event.toolCall
  if (call !== undefined && !object(call)) return deny
  const tool = call ? call.name : event.tool_name ?? event.toolName ?? event.name
  // A malformed primary payload must not fall through to a different argument alias.
  const input = call ? call.args : [event.tool_input,event.toolInput,event.arguments,event.args,event.input]
    .find(value => value !== undefined)
  if (!nonempty(tool) || !object(input)) return deny
  if (tool === 'read_file') {
    const path = input.Path ?? input.FilePath ?? input.AbsolutePath ?? input.TargetFile ?? input.file_path ?? input.path
    if (!path || typeof path !== 'string') return deny
    if (!code.test(path)) return {}
    const configured = Number(process.env.TRIAD_GUARD_MAX_LINES)
    const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 200
    const start = input.StartLine ?? 1, end = input.EndLine
    const valid = Number.isSafeInteger(start) && start > 0
    if (valid && Number.isSafeInteger(end) && end >= start && end - start < limit) return {}
    const skipped = valid && end == null ? start - 1 : 0
    if (large(resolve(event.cwd ?? '.', path), limit + skipped)) {
      return {decision:'force_ask', reason:'Run tokless skeleton or tokless slice first, then read the relevant line range.'}
    }
  }
  if (tool === 'invoke_subagent') {
    const types = ['TypeName','typeName','type_name'].filter(key => Object.hasOwn(input,key)).map(key => input[key])
    if (!types.length || !types.every(nonempty)) return deny
    if (types.every(value => value.trim().toLowerCase() === 'image-generator')) return {}
  }
  if (tool === 'manage_subagents') {
    const actions = ['Action','action'].filter(key => Object.hasOwn(input,key)).map(key => input[key])
    if (!actions.length || !actions.every(nonempty)) return deny
    if (actions.every(value => passive.has(value.toLowerCase()))) return {}
  }
  if (tool === 'send_message') {
    const targets = Object.entries(input).filter(([key]) =>
      /^(?:recipient|to|target|agent)(?:_?agent)?(?:_?id|_?name)?$/i.test(key))
    if (!targets.length || targets.some(([,id]) => !nonempty(id))) return deny
    const {rootConversationId:root, conversationId:current} = event
    if (nonempty(root) && nonempty(current) && current !== root &&
        targets.every(([,id]) => /^\/?root$/i.test(id) || id === root)) return {}
  }
  if (['invoke_subagent','define_subagent','run_workflow','swarm','manage_subagents','send_message'].includes(tool)) {
    return decision(internalSubagents)
  }
  return {}
}

try {
  console.log(JSON.stringify(guard(JSON.parse(readFileSync(0, 'utf8')))))
} catch {
  console.log(JSON.stringify(deny))
}
