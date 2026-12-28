import { openSync, closeSync, readSync, statSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const passive = new Set(['list', 'get', 'status', 'inspect', 'wait'])
const code = /\.(?:[jt]sx?|[mc]js|py|go|rs|java|[ch](?:pp)?)$/i
const deny = {decision:'deny', reason:'Malformed tool input'}
const object = x => x && typeof x === 'object' && !Array.isArray(x)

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
  const call = object(event.toolCall) ? event.toolCall : undefined
  const tool = call?.name ?? event.tool_name ?? event.toolName ?? event.name
  const input = call?.args ?? event.tool_input ?? event.toolInput ?? event.arguments ?? event.args ?? event.input
  if (typeof tool !== 'string' || !tool.trim() || !object(input)) return deny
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
  if (tool === 'manage_subagents') {
    const actions = ['Action','action'].filter(key => Object.hasOwn(input,key)).map(key => input[key])
    if (!actions.length || actions.some(value => typeof value !== 'string' || !value.trim())) return deny
    if (actions.every(value => passive.has(value.toLowerCase()))) return {}
  }
  if (tool === 'send_message') {
    const targets = Object.entries(input).filter(([key]) =>
      /^(?:recipient|to|target|agent)(?:_?agent)?(?:_?id|_?name)?$/i.test(key))
    const root = typeof event.rootConversationId === 'string' && event.rootConversationId ? event.rootConversationId : undefined
    const current = typeof event.conversationId === 'string' && event.conversationId ? event.conversationId : undefined
    const isWorkerReplyToRoot = !!(root && current && current !== root)
    if (targets.length && targets.every(([,id]) => typeof id === 'string' &&
      (/^\/?root$/i.test(id) || (isWorkerReplyToRoot && id === root)))) return {}
  }
  if (['invoke_subagent','manage_subagents','send_message'].includes(tool)) {
    return {decision:'force_ask', reason:'Use orca-wf dispatch for tracked work. Approve native subagent use?'}
  }
  return {}
}

try {
  console.log(JSON.stringify(guard(JSON.parse(readFileSync(0, 'utf8')))))
} catch {
  console.log(JSON.stringify(deny))
}
