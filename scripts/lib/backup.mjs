import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { backups, baseline, directoryIds, targets } from './paths.mjs'
import { hasTool, orca, serialize, tools, write } from './io.mjs'

export const manifestPath = dir => join(dir,'manifest.json')
const sealPath = dir => join(dir,'manifest.sha256')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

// Paths in an inventory are relative to the entry root. Include empty directories
// and reject links so the snapshot never depends on files outside that root.
function inventory(root, id) {
  const files = [], directories = []
  function visit(path, relativePath) {
    const stat = lstatSync(path)
    if (relativePath === '.' && stat.isDirectory() !== directoryIds.has(id)) {
      throw Error('Unexpected target type: ' + path)
    }
    if (stat.isDirectory()) {
      directories.push(relativePath)
      for (const child of readdirSync(path).sort()) {
        visit(join(path,child),relativePath === '.' ? child : relativePath + '/' + child)
      }
    } else if (stat.isFile()) {
      const bytes = readFileSync(path)
      files.push({relativePath,size:bytes.length,sha256:sha256(bytes)})
    } else throw Error('Unsupported link or special file: ' + path)
  }
  visit(root,'.')
  return {files,directories}
}

function verify(root, entry) {
  const {id,existed,files,directories} = entry
  const present = !!lstatSync(root,{throwIfNoEntry:false})
  const actual = present ? inventory(root,id) : {files:[],directories:[]}
  if (present !== existed || !isDeepStrictEqual(actual,{files,directories})) {
    throw Error('Backup integrity mismatch: ' + id)
  }
}

function capture(id, source, dest, original) {
  const existed = !!lstatSync(source,{throwIfNoEntry:false})
  const entry = original ?? {id,file:targets[id],existed,
    ...(existed ? inventory(source,id) : {files:[],directories:[]})}
  if (entry.existed) cpSync(source,dest,{recursive:true,force:false,errorOnExist:true})
  verify(dest,entry)
  return entry
}

// Use the same UTF-8 serialization for the initial snapshot and later metadata
// changes. A partial update leaves a missing or stale seal and cannot be loaded.
export function writeManifest(dir, manifest) {
  const bytes = Buffer.from(serialize(manifest),'utf8')
  write(manifestPath(dir),bytes)
  write(sealPath(dir),sha256(bytes) + '\n')
}

function saveManifest(dir, entries, baselineId, createdAt = new Date().toISOString()) {
  const manifest = {version:2,createdAt,baselineId,entries,
    entriesSha256:sha256(JSON.stringify(entries)),addedZotero:false}
  writeManifest(dir,manifest)
  return manifest
}

function verifiedManifest(dir, root) {
  for (const file of [manifestPath(dir),sealPath(dir)]) {
    if (!lstatSync(file,{throwIfNoEntry:false})?.isFile()) throw Error('Missing or invalid file: ' + file)
  }
  const bytes = readFileSync(manifestPath(dir))
  if (sha256(bytes) !== readFileSync(sealPath(dir),'utf8').trim()) {
    throw Error('Manifest integrity mismatch with ' + sealPath(dir))
  }
  const manifest = JSON.parse(bytes.toString('utf8'))
  const {version,entries,entriesSha256,addedZotero} = manifest
  if (version !== 2 || !Array.isArray(entries) || !entries.length || typeof addedZotero !== 'boolean') {
    throw Error('Invalid or unverified snapshot: ' + dir)
  }
  const seen = new Set()
  for (const entry of entries) {
    const {id,file,existed} = entry
    if (typeof id !== 'string' || !Object.hasOwn(targets,id) || file !== targets[id] ||
        typeof existed !== 'boolean' || seen.has(id)) throw Error('Snapshot target mismatch')
    seen.add(id)
    verify(join(root,id),entry)
  }
  if (sha256(JSON.stringify(entries)) !== entriesSha256) throw Error('Snapshot inventory changed')
  return manifest
}

// A second bootstrap may add scholar. Never replace the first copy of an
// existing target with the already installed workflow version.
export function saveOriginals(ids) {
  const previous = existsSync(baseline) ? verifiedManifest(baseline,baseline) : null
  const entries = previous?.entries ?? []
  for (const id of ids) {
    if (entries.some(entry => entry.id === id)) continue
    entries.push(capture(id,targets[id],join(baseline,id)))
  }
  saveManifest(baseline,entries,previous?.baselineId ?? randomUUID(),previous?.createdAt)
}

export function snapshot(ids) {
  const originals = existsSync(baseline) ? verifiedManifest(baseline,baseline) : null
  const saved = new Map(originals?.entries.map(entry => [entry.id,entry]))
  mkdirSync(backups,{recursive:true,mode:0o700})
  const dir = join(backups,new Date().toISOString().replace(/[:.]/g,'-'))
  mkdirSync(dir,{mode:0o700})
  const entries = []
  for (const id of new Set([...ids,...saved.keys()])) {
    const source = saved.has(id) ? join(baseline,id) : targets[id]
    entries.push(capture(id,source,join(dir,'files',id),saved.get(id)))
  }
  return {dir,manifest:saveManifest(dir,entries,originals?.baselineId)}
}

export function loadBackup(name) {
  if (!name && existsSync(backups)) {
    // UTC timestamp names sort chronologically. Select before validating so an
    // interrupted cutover never causes an implicit rollback to an older state.
    name = readdirSync(backups,{withFileTypes:true})
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort().at(-1)
  }
  if (!name) throw Error('No snapshot found')
  const dir = resolve(backups,name)
  try {
    return {dir,manifest:verifiedManifest(dir,join(dir,'files'))}
  } catch (error) {
    throw Error('Incomplete or invalid snapshot ' + dir + ': ' + error.message +
      '. Inspect this snapshot or pass --backup <name> to select another.',{cause:error})
  }
}

// Bot-owned attachments are the only entries this workflow may remove.
// Treat an unrecognized tools response as unknown, never as proof of absence.
export function scholarTool(report) {
  function checkOwner(data) {
    for (const name of [data?.botName,typeof data?.bot === 'string' ? data.bot : data?.bot?.name]) {
      if (name !== undefined && name !== 'scholar') throw Error('Cannot verify scholar ownership of replacement')
    }
  }
  checkOwner(report)
  const rows = Array.isArray(report) ? report :
    report?.own ?? report?.ownTools ?? report?.botTools ?? report?.tools ?? report?.servers ?? report?.mcpServers
  if (!rows || typeof rows !== 'object') throw Error('Cannot verify scholar tool inventory')
  const list = Array.isArray(rows) ? rows : Object.entries(rows).map(([name,row]) => ({name,...row}))
  const matches = list.filter(row => {
    // Ownership survives a tool becoming disabled or unhealthy. Health is
    // checked when migrating, never when deciding whether removal succeeded.
    if (typeof row === 'string') {
      if (row === 'zotero-mcp') throw Error('Cannot verify scholar Zotero identity')
      return false
    }
    if (!row || row.inherited === true ||
        [row.source,row.scope,row.origin].some(v => /^(inherited|global|codex|claude)/i.test(v))) return false
    if (![row.name,row.id,row.serverName].includes('zotero-mcp')) return false
    checkOwner(row)
    if (row.name && row.name !== 'zotero-mcp') throw Error('Cannot verify scholar Zotero identity')
    return true
  })
  if (matches.length > 1) throw Error('Ambiguous scholar Zotero ownership')
  if (!matches.length) return
  const row = matches[0]
  const endpoints = new Set([row.serverUrl,row.url,row.endpoint,row.config?.url,row.config?.serverUrl].filter(v => v != null))
  // Orca's own entries use detail for both remote URLs and local commands.
  // Keep the exact URL so conflicting aliases cannot authorize removal.
  if (row.remote !== undefined && row.remote !== true) throw Error('Cannot verify scholar Zotero remote endpoint')
  // Without a remote flag, detail can corroborate an endpoint but cannot establish one alone.
  if (row.detail !== undefined && (row.remote === true || endpoints.size > 0)) {
    const {detail} = row
    if (typeof detail !== 'string' || !/^https?:\/\/[^/\\\s?#][^\\\s]*$/i.test(detail) || !URL.canParse(detail)) {
      throw Error('Cannot verify scholar Zotero remote endpoint')
    }
    endpoints.add(detail)
  }
  if (endpoints.size !== 1) throw Error('Cannot verify scholar Zotero endpoint')
  const [url] = endpoints
  const available = hasTool(row) && !row.error && row.ok !== false && !/^(errored|unavailable)$/i.test(row.status)
  return {bot:'scholar',name:'zotero-mcp',url,toolId:row.toolId ?? row.id,available}
}

export function phase(dir, manifest, phase) {
  if (phase === 'committed') delete manifest.zotero.staged
  manifest.zotero.phase = phase
  manifest.addedZotero = ['added','verified','committed','removing'].includes(phase)
  writeManifest(dir,manifest)
}

export function verifyTool(expected, actual) {
  if (typeof expected?.url !== 'string' || !expected.url || expected.bot !== 'scholar' || expected.name !== 'zotero-mcp' ||
      actual?.url !== expected.url || (expected.toolId !== undefined && actual.toolId !== expected.toolId)) {
    throw Error('Cannot verify scholar Zotero ownership or endpoint. Refusing to remove a replacement.')
  }
}

export function detachTool(dir, manifest) {
  const expected = manifest.zotero
  if (!manifest.addedZotero && expected?.phase !== 'adding') return
  const current = scholarTool(tools())
  if (current) {
    verifyTool(expected,current)
    expected.toolId ??= current.toolId
    phase(dir,manifest,'removing')
    orca('bot','tools','rm','zotero-mcp','--bot','scholar')
    if (scholarTool(tools())) throw Error('Cannot verify Zotero removal')
  }
  if (expected) phase(dir,manifest,'detached')
}

// Global staging and remote attachment have independent lifetimes. Record
// the intended file hashes before the first write, across all add/remove phases.
export function stageGlobals(dir, manifest, changes) {
  const staged = {}
  for (const id of ['mcp','toml']) {
    if (!changes.has(id)) continue
    const entry = manifest.entries.find(e => e.id === id)
    verify(targets[id],entry)
    staged[id] = sha256(changes.get(id))
  }
  manifest.zotero.staged = staged
  phase(dir,manifest,'staging')
  for (const id of Object.keys(staged)) write(targets[id],changes.get(id))
}

export function restoreStagedGlobals(dir, manifest) {
  const staged = manifest.zotero?.staged
  if (!staged) return
  // Validate every file before restoring any. A partially completed restore
  // can be retried, but a later edit must never be overwritten automatically.
  const pending = []
  for (const [id,digest] of Object.entries(staged)) {
    const entry = manifest.entries.find(e => e.id === id)
    if (!['mcp','toml'].includes(id) || !entry?.existed ||
        !lstatSync(entry.file,{throwIfNoEntry:false})?.isFile()) throw Error('Staged configuration changed: ' + id)
    const actual = sha256(readFileSync(entry.file))
    if (actual === entry.files[0].sha256) continue
    if (actual !== digest) throw Error('Staged configuration changed: ' + id)
    verify(join(dir,'files',id),entry)
    pending.push(entry)
  }
  for (const entry of pending) restore(dir,entry)
  delete manifest.zotero.staged
  if (manifest.zotero.phase === 'staging') phase(dir,manifest,'refused')
  else writeManifest(dir,manifest)
}

export function reconcileAddition() {
  if (!existsSync(backups) || !readdirSync(backups,{withFileTypes:true}).some(e => e.isDirectory())) return
  const {dir,manifest} = loadBackup()
  restoreStagedGlobals(dir,manifest)
  if (['adding','added','removing'].includes(manifest.zotero?.phase)) detachTool(dir,manifest)
  if (['verified','staging'].includes(manifest.zotero?.phase)) throw Error('Interrupted cutover. Roll back before retrying: ' + dir)
}

export function matchesBaseline(baselineId) {
  return !!baselineId && existsSync(baseline) && verifiedManifest(baseline,baseline).baselineId === baselineId
}

export function restore(dir, entry) {
  const {id,file,existed} = entry
  const source = join(dir,'files',id)
  if (!existed) {
    rmSync(file,{force:true,recursive:directoryIds.has(id),maxRetries:5,retryDelay:100})
    return
  }
  if (!directoryIds.has(id)) {
    write(file,readFileSync(source),lstatSync(source).mode)
    return
  }
  // Replace the directory as a unit so bootstrap-only files do not survive.
  mkdirSync(dirname(file),{recursive:true})
  const stage = mkdtempSync(file + '.restore-')
  const prior = join(stage,'prior'), next = join(stage,'next')
  try {
    cpSync(source,next,{recursive:true})
    verify(next,entry)
    if (existsSync(file)) renameSync(file,prior)
    try { renameSync(next,file) }
    catch (error) {
      if (existsSync(prior)) renameSync(prior,file)
      throw error
    }
  } catch (error) {
    if (!existsSync(prior)) rmSync(stage,{recursive:true,force:true,maxRetries:5,retryDelay:100})
    throw error
  }
  rmSync(stage,{recursive:true,force:true,maxRetries:5,retryDelay:100})
}
