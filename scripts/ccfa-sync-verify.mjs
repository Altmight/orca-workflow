import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { codex, gemini } from './lib/paths.mjs'
import { inventoryIssues, validateRoots } from './lib/ccfa-validation.mjs'

const protectedName = /^(?:\.ccfa-release-receipt\.json|source-registry\.yaml)$/i
const text = new Set(['.md','.py','.yaml','.yml','.json','.js','.mjs','.ts'])
const hash = data => createHash('sha256').update(data).digest('hex')

// Inspect each component before descending, including dangling links and junctions.
function safe(path) {
  const parent = dirname(path)
  return (path === parent || safe(parent)) && !lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink()
}

function inventory(root, skills) {
  if (!safe(root)) throw Error('Unsafe root: ' + root)
  const files = new Map()
  function walk(name, selected) {
    const path = join(root,name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) throw Error('Symlink or junction refused: ' + name)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path).sort()) walk(name + '/' + entry, selected)
    } else if (!stat.isFile()) throw Error('Unsupported file: ' + name)
    else if (selected) files.set(name,hash(readFileSync(path)))
  }
  // check_v04 also inspects registered siblings, so check those for links too.
  if (existsSync(root)) {
    for (const name of readdirSync(root).sort()) {
      if (name.startsWith('ccf-') || name === 'tools') walk(name,skills.includes(name))
    }
  }
  return files
}

function copy(root, name, bytes) {
  const target = join(root,name)
  if (!safe(target)) throw Error('Unsafe destination: ' + name)
  mkdirSync(dirname(target),{recursive:true})
  const temp = target + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp,bytes,{flag:'wx'})
    for (let i=0; ; i++) {
      try { renameSync(temp,target); break }
      catch (error) {
        if (i >= 4 || !['EBUSY','EACCES','EPERM'].includes(error.code)) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50*(i+1))
      }
    }
  } finally { rmSync(temp,{force:true,maxRetries:4,retryDelay:50}) }
}

function compare(roots, skills, files, strict) {
  const issues = Object.keys(files).flatMap(side => inventoryIssues(side,skills,files[side]))
  const names = new Set([...files.agy.keys(),...files.codex.keys()])
  for (const name of names) {
    if (files.agy.get(name) !== files.codex.get(name)) issues.push('Different or missing: ' + name)
    if (!text.has(extname(name).toLowerCase()) || (!strict && name.startsWith('ccf-latex-templates/'))) continue
    for (const [side,root] of Object.entries(roots)) {
      if (!files[side].has(name)) continue
      const bytes = readFileSync(join(root,name))
      try {
        if (bytes.subarray(0,3).equals(Buffer.from([239,187,191]))) throw Error('BOM')
        new TextDecoder('utf-8',{fatal:true}).decode(bytes)
      } catch { issues.push(side + ' invalid UTF-8 or BOM: ' + name) }
    }
  }
  return {ok:!issues.length,files:names.size,errors:issues.length,issues:issues.slice(0,5)}
}

function verify(flags) {
  const roots = {
    agy:resolve(flags['agy-root'] || join(gemini,'plugins','ccfa-skills','skills')),
    codex:resolve(flags['codex-root'] || join(codex,'skills'))
  }
  const from = flags.from ?? 'agy'
  if (!Object.hasOwn(roots,from)) throw Error('Expected --from agy|codex')
  const to = from === 'agy' ? 'codex' : 'agy'
  if (!safe(roots[from]) || !safe(roots[to])) throw Error('Unsafe root')
  const source = roots[from]
  const available = readdirSync(source,{withFileTypes:true})
    .filter(d => d.isDirectory() && d.name.startsWith('ccf-'))
    .map(d => d.name)
  const skills = [...new Set(flags.skill ?? available.filter(name =>
    name !== 'ccf-latex-templates' || flags['strict-templates'] || existsSync(join(source,name,'SKILL.md'))))].sort()
  if (!skills.length || skills.some(s => !/^ccf-[a-z0-9_-]+$/i.test(s))) throw Error('Expected ccf-* skill directories')
  // Windows path lookups can succeed with a spelling that inventory() would skip.
  for (const name of skills) {
    if (available.includes(name)) continue
    const expected = available.find(dir => dir.toLowerCase() === name.toLowerCase())
    if (expected) throw Error(`Skill name case mismatch: "${name}" (expected "${expected}")`)
    throw Error('Missing source: ' + name)
  }
  const files = {agy:inventory(roots.agy,skills),codex:inventory(roots.codex,skills)}
  let synced = 0
  if (flags.sync && !inventoryIssues(from,skills,files[from]).length) {
    for (const [name,digest] of files[from]) {
      if (files[to].get(name) === digest || name.split('/').some(part => protectedName.test(part))) continue
      copy(roots[to],name,readFileSync(join(roots[from],name)))
      synced++
    }
    files[to] = inventory(roots[to],skills)
  }
  const suites = {
    byte_identity_and_encoding:compare(roots,skills,files,flags['strict-templates']),
    ...validateRoots(roots,skills,files,flags['all-links'],safe)
  }
  const ok = Object.values(suites).every(s => s.ok)
  const contractDraft = {
    'Routing impact':'Review selected skills: ' + skills.join(', '),
    'Handoff mode impact':'Review any changed handoff instructions',
    'Private-material safety':suites.check_path_privacy.ok ? 'Path privacy passed' : 'Review privacy findings',
    'Source-registry changes':'Registry excluded from writes',
    'Score-risk language changes':'Requires editorial review',
    'Validation result':ok ? 'Passed' : 'Failed: ' + Object.keys(suites).filter(k => !suites[k].ok).join(', ')
  }
  return {ok,mode:flags.sync ? 'sync' : 'check',synced,roots,skills,suites,contractDraft}
}

try {
  const string = {type:'string'}, boolean = {type:'boolean'}
  const {values} = parseArgs({options:{
    'agy-root':string,'codex-root':string,skill:{...string,multiple:true},from:string,
    sync:boolean,'strict-templates':boolean,'all-links':boolean,json:boolean
  }})
  const result = verify(values)
  console.log(JSON.stringify(result,null,values.json ? 0 : 2))
  if (!result.ok) process.exitCode = 1
} catch (error) {
  console.log(JSON.stringify({ok:false,error:error.message}))
  process.exitCode = 1
}
