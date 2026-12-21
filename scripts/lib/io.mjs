import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync
} from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { backups, cli, targets } from './paths.mjs'

export async function main(options, action) {
  try {
    const {values} = parseArgs({options: {
      json:{type:'boolean'}, 'dry-run':{type:'boolean'}, ...options
    }})
    const apply = !!(values.apply || values.fix) && !values['dry-run']
    const report = await action(values, apply)
    console.log(JSON.stringify({dryRun:!apply, ...report}, null, values.json ? 0 : 2))
  } catch (error) {
    console.error(JSON.stringify({error:error.message}))
    process.exitCode = 1
  }
}

export function read(file, fallback = '') {
  try { return readFileSync(file, 'utf8') }
  catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}
export function json(file) {
  const value = JSON.parse(read(file, '{}').replace(/^\uFEFF/, ''))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected JSON object in ' + file)
  return value
}
export const serialize = value => JSON.stringify(value, null, 2) + '\n'
export function write(file, data, mode) {
  mkdirSync(dirname(file), {recursive:true, mode:0o700})
  const current = lstatSync(file, {throwIfNoEntry:false})
  if (current && !current.isFile()) throw Error('Expected regular file: ' + file)
  if (current && readFileSync(file).equals(Buffer.from(data))) {
    if (mode) chmodSync(file, mode)
    return
  }
  const temp = file + '.' + randomUUID()
  try {
    writeFileSync(temp, data, {flag:'wx', mode:mode ?? current?.mode ?? 0o600})
    renameSync(temp, file)
  } finally {
    rmSync(temp, {force:true})
  }
}

export function syncTree(from, to) {
  for (const item of readdirSync(from, {withFileTypes:true})) {
    const source = join(from,item.name), dest = join(to,item.name)
    if (item.isDirectory()) syncTree(source,dest)
    else if (item.isFile()) write(dest,readFileSync(source))
    else throw Error('Unexpected asset: ' + source)
  }
}

// Skip header-shaped lines and example settings inside TOML multiline strings.
function multilineState(line, quote) {
  for (let i = 0; i < line.length; i++) {
    if (quote) {
      if (quote[0] === '"' && line[i] === '\\') i++
      else if (line.startsWith(quote,i)) {
        i += quote.length - 1
        quote = ''
      }
    } else if (line[i] === '#') break
    else if (line[i] === '"' || line[i] === "'") {
      quote = line.startsWith(line[i].repeat(3),i) ? line[i].repeat(3) : line[i]
      i += quote.length - 1
    }
  }
  return quote
}

// Edit just the boolean, preserving comments, quotes, neighboring tables and EOLs.
export function disableTable(text, table, key) {
  const lines = text.split(/(?<=\n)/)
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  let start = -1, quote = ''
  for (let i = 0; i < lines.length; i++) {
    const inside = !!quote
    quote = multilineState(lines[i],quote)
    if (inside) continue
    if (!/^\s*\[/.test(lines[i])) {
      const enabled = /^(\s*(?:enabled|"enabled"|'enabled')\s*=\s*)(true|false)\b/
      if (start >= 0 && enabled.test(lines[i])) {
        lines[i] = lines[i].replace(enabled, '$1false')
        return lines.join('')
      }
      continue
    }
    if (start >= 0) break
    const parts = lines[i].trim().match(/^\[\s*([\w-]+)\s*\.\s*(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*\]\s*(?:#.*)?$/)
    if (parts?.[1] === table && (parts[2] ?? parts[3] ?? parts[4]) === key) start = i
  }
  if (start < 0) return text
  if (!lines[start].endsWith('\n')) lines[start] += newline
  lines.splice(start + 1, 0, 'enabled = false' + newline)
  return lines.join('')
}

export function run(command, args, cwd, timeout = 10000) {
  if (process.platform === 'win32' && !/[\\/]/.test(command)) {
    const candidates = process.env.PATH.split(delimiter).flatMap(dir =>
      ['.exe','.cmd','.bat'].map(ext => join(dir, command + ext)))
    command = candidates.find(file => existsSync(file)) ?? command
  }
  if (/\.[cm]?js$/i.test(command)) {
    args = [command, ...args]
    command = process.execPath
  } else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const words = [command, ...args]
    if (words.some(word => /[%!"\r\n&|<>^]/.test(word))) throw Error('Unsafe batch argument')
    args = ['/d','/s','/c','"' + words.map(word => '"' + word + '"').join(' ') + '"']
    command = process.env.ComSpec || 'cmd.exe'
  }
  const p = spawnSync(command,args,{cwd,timeout,windowsHide:true,encoding:'utf8',maxBuffer:8*1024*1024,
    windowsVerbatimArguments: process.platform === 'win32' && args[0] === '/d'})
  if (p.error) throw p.error
  if (p.status !== 0) {
    let message
    try { message = JSON.parse(p.stdout).error?.message } catch {}
    throw Error(message || p.stderr.trim().slice(0,300) || command + ' exited ' + p.status)
  }
  return p.stdout.trim()
}

export function orca(...args) {
  const local = args[0] !== 'plugin' || args[1] === 'list'
  const response = JSON.parse(run(cli,[...args,...(local ? ['--environment','local'] : []),'--json']))
  if (response.ok === false || response.result?.valid === false) throw Error(response.error?.message || 'Orca rejected ' + args[0])
  return response.result ?? response
}

export function hasTool(report) {
  if (Array.isArray(report)) return report.some(hasTool)
  if (!report || typeof report !== 'object') return report === 'zotero-mcp'
  if (report.inherited === true || /^(inherited|global|codex|claude)$/i.test(report.source ?? report.scope)) return false
  return Object.entries(report).some(([key,value]) =>
    !/inherited|global/i.test(key) && (key === 'zotero-mcp' || hasTool(value)))
}

export const tools = () => orca('bot','tools','--bot','scholar')
export const manifestPath = dir => join(dir,'manifest.json')
export function snapshot(ids, original = {}) {
  mkdirSync(backups,{recursive:true,mode:0o700})
  const dir = join(backups,new Date().toISOString().replace(/[:.]/g,'-'))
  mkdirSync(dir,{mode:0o700})
  const entries = ids.map(id => {
    const file = targets[id]
    const source = Object.hasOwn(original,id) ? original[id] : file
    const present = source !== null && existsSync(source)
    if (present) {
      if (lstatSync(source).isSymbolicLink()) throw Error('Refusing linked target: ' + source)
      cpSync(source,join(dir,'files',id),{recursive:true,verbatimSymlinks:true})
    }
    return {id,file,present}
  })
  const manifest = {version:1, entries, addedZotero:false}
  write(manifestPath(dir),serialize(manifest))
  return {dir,manifest}
}

export function loadBackup(name) {
  if (!name && existsSync(backups)) {
    name = readdirSync(backups).sort().reverse().find(n => existsSync(manifestPath(join(backups,n))))
  }
  if (!name) throw Error('No snapshot found')
  const dir = resolve(backups,name)
  const manifest = json(manifestPath(dir))
  if (manifest.version !== 1 || !Array.isArray(manifest.entries) || typeof manifest.addedZotero !== 'boolean') {
    throw Error('Invalid snapshot')
  }
  for (const {id,file,present} of manifest.entries) {
    if (!Object.hasOwn(targets,id) || file !== targets[id] || typeof present !== 'boolean') throw Error('Snapshot target mismatch')
    if (present && !existsSync(join(dir,'files',id))) throw Error('Missing backup: ' + id)
  }
  return {dir,manifest}
}
