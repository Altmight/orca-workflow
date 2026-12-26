import type { CollaborationStore } from './collaboration.ts'

export const modes = ['off', 'team', 'duo'] as const
export type Mode = typeof modes[number]
export type Bot = 'lead' | 'scholar'
export type Profile = { model?: string; effort?: string }
export type RuntimeConfig = {
  collaboration?: CollaborationStore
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

export function resolveMode(config: RuntimeConfig, workspace: string, bot?: Bot): Mode {
  if (bot) return config.botOverrides[bot] ?? (bot === 'lead' ? config.leadBotMode : config.scholarBotMode)
  const value = config.workspaceModes[config.workspacePaths[workspace] ?? workspace] ?? config.workspaceModes[workspace]
  return isMode(value) ? value : config.defaultWorkspaceMode
}

export function taggedLaunch(command: string, env: Record<string, string>) {
  return /\[triad-wf\b|--orchestration\b|\borca orchestration\b/i.test(command) ||
    Object.entries(env).some(([k, v]) =>
      /^(?:ORCA_(?:ORCHESTRATION(?:_\w+)?|DISPATCH_ID|WF_(?:ROLE|TASK|ORCHESTRATION))|TRIAD_WF)$/i.test(k) &&
      !!v && !/^(?:0|false)$/i.test(v))
}

export const reviewHeader = '[triad-wf role=review delegation=forbidden READ-ONLY]'

const yamlField = /^(?:"([^"]+)"|'([^']+)'|([^:=\[\]"']+?))\s*:\s*(.*)$/

// A marker can contain the fields, introduce a list of fields, or accompany
// YAML front matter. Stop at prose so examples in the body don't change roles.
function metadata(prompt: string) {
  const fields: string[] = []
  let tagged = false
  let reading = false
  let front = false
  let start = true
  let parent: {indent: number; mayMap: boolean; inSeq?: boolean} | undefined
  for (const raw of prompt.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const indent = raw.length - raw.trimStart().length
    let yaml = yamlField.exec(line)
    // An empty key can introduce a mapping or a same-indent sequence (- item).
    // A scalar (including | or >) owns all deeper lines, even if they look like fields or markers.
    if (parent) {
      if (indent > parent.indent) {
        if (line.startsWith('#')) continue
        if (parent.inSeq || !yaml) parent.mayMap = false
        if (!parent.mayMap) continue
      } else if (indent === parent.indent && (parent.mayMap || parent.inSeq) && /^-(?:\s|$)/.test(line)) {
        parent.mayMap = false
        parent.inSeq = true
        continue
      }
    }
    parent = undefined
    const marker = yaml && (reading || front) ? -1 : line.search(/\[triad-wf\b[^\]]*\]/i)
    if (marker >= 0) {
      tagged = reading = true
      fields.push(line.slice(marker))
      yaml = yamlField.exec(line.slice(marker).replace(/^\[triad-wf\]\s*/i, ''))
    } else if ((start || reading || front) && /^(?:---|\x60{3}(?:ya?ml)?)$/i.test(line)) {
      front = !front
      reading = false
    } else if (front || (reading && (yaml || /^(?:#|READ-ONLY\b|[\w.-]+\s*=)/i.test(line)))) {
      if (!line.startsWith('#')) fields.push(raw.trimEnd())
    } else {
      reading = false
    }
    if (yaml && (reading || front) && !line.startsWith('#')) {
      parent = {indent, mayMap: !yaml[4] || yaml[4].startsWith('#')}
    }
    start = false
  }
  return tagged ? fields.join('\n') : undefined
}

function hasReadOnlyDirective(header: string) {
  const directive = (key: string, value: string) =>
    /^(mode|access|sandbox)$/i.test(key) && /^(["']?)read-only\1$/i.test(value.trim())
  for (const line of header.split('\n')) {
    if (line === 'READ-ONLY') return true
    // A YAML value owns the whole remainder of its line.
    const yaml = yamlField.exec(line.replace(/^\[triad-wf\]\s*/i, ''))
    if (yaml) {
      if (directive(yaml[1] || yaml[2] || yaml[3], yaml[4])) return true
      continue
    }
    if (!/^(?:\[triad-wf\b|[\w.-]+\s*=)/i.test(line)) continue
    const fields = /(?:^|\s)(?:([\w.-]+)\s*[:=]\s*)?("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s\]]+)(?=\s|\]|$)/g
    for (const [, key, value] of line.matchAll(fields)) {
      if (key ? directive(key, value) : /^\[triad-wf\b/i.test(line) && value === 'READ-ONLY') return true
    }
  }
  return false
}

export function promptPolicy(mode: Mode, prompt: string) {
  const header = metadata(prompt)
  if (!header) return
  if (mode === 'off') return { deny: 'Triad is OFF for this workspace. Enable team or duo first.' }
  if (!/\brole["']?\s*[:=]\s*["']?review\b/i.test(header)) return
  if ([
    /\bdelegation["']?\s*[:=]\s*["']?(?!forbidden\b)[\w-]+/i,
    /\b(?:write|writes|writable|allow[_-]?write|delegate)["']?\s*[:=]\s*["']?(?:true|yes|1|allow(?:ed)?|required|enabled)\b/i,
    /\bread[_-]?only["']?\s*[:=]\s*["']?(?:false|no|0)\b/i,
    /--writable\b|\bwritable\s*[:=]\s*(?!none\b|false\b|\[\])\S+/i,
    /\b(?:read[- ]write|write[- ]enabled|workspace-write|you may (?:write|delegate)|(?:write|edit|modify) files|delegate to)\b/i
  ].some(pattern => pattern.test(prompt))) {
    return { deny: 'Review must be READ-ONLY with delegation=forbidden. Remove conflicting directives.' }
  }
  if (!hasReadOnlyDirective(header) || !/\bdelegation=forbidden\b/.test(header)) {
    return { prompt: reviewHeader + '\n' + prompt }
  }
}
