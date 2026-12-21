import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { backups, baseline, directoryIds, targets } from './paths.mjs'
import { serialize, write } from './io.mjs'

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
