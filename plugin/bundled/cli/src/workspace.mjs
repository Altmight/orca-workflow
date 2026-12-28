import { spawnSync } from 'node:child_process'
import { createHash,           } from 'node:crypto'
import { openSync, readSync, closeSync, readdirSync, readlinkSync, lstatSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { workspaceKey } from '../../plugin/src/runtime.mjs'

export function directory(path        ) {
  if (!isAbsolute(path) || !statSync(path).isDirectory()) throw new Error('Expected absolute directory: ' + path)
  return workspaceKey(path)
}

export function contains(x        , y        ) {
  const rel = relative(x, y)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

export function overlaps(a        , b        )          {
  return contains(a,b) || contains(b,a)
}

function git(cwd        , args          , optional = false) {
  const result = spawnSync('git', ['--no-optional-locks', ...args], {
    cwd, windowsHide: true, maxBuffer: 128 * 1024 * 1024,
    env: {...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0'}
  })
  if (result.error) throw result.error
  if (result.status === 0) return result.stdout
  const message = result.stderr.toString()
  if (optional && (/not a git repository/i.test(message) || (args.includes('--verify') && result.status === 1))) return
  throw new Error(message || 'Cannot verify Git workspace')
}

export function gitRoot(cwd        ) {
  const root = git(cwd, ['rev-parse', '--show-toplevel'], true)
  return root && directory(root.toString().trimEnd())
}

function hashEntry(hash      , root        , name        ) {
  const path = join(root, name)
  const stat = lstatSync(path)
  hash.update(JSON.stringify([name, stat.mode]))
  if (stat.isSymbolicLink()) hash.update(JSON.stringify(readlinkSync(path)))
  else if (stat.isFile()) {
    const fd = openSync(path, 'r')
    const block = Buffer.allocUnsafe(65536)
    const contents = createHash('sha256')
    try {
      let n
      while ((n = readSync(fd, block)) > 0) contents.update(block.subarray(0, n))
    } finally { closeSync(fd) }
    hash.update(contents.digest())
  } else if (stat.isDirectory()) {
    for (const child of readdirSync(path).sort()) {
      if (!['.git','node_modules','.handoff'].includes(child)) hashEntry(hash, root, join(name, child))
    }
  }
}



export function gitHead(root        ) {
  return git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], true)?.toString().trim() ?? 'unborn'
}

export function baseline(cwd        )           {
  const root = gitRoot(cwd)
  const hash = createHash('sha256')
  if (!root) {
    hashEntry(hash, cwd, '')
    return {kind: 'directory', sha256: hash.digest('hex')}
  }
  const head = gitHead(root)
  hash.update(head)
  for (const args of [['status','--porcelain=v1','-z','-uall'], ['diff','--binary','--no-ext-diff'],
    ['diff','--cached','--binary','--no-ext-diff']]) {
    hash.update(createHash('sha256').update(git(root, args) ).digest())
  }
  // Status alone won't detect editing an already untracked file.
  const others = git(root, ['ls-files','-z','--others','--exclude-standard'])
  for (const name of others.toString().split('\0').filter(Boolean).sort()) hashEntry(hash, root, name)
  return {kind:'git', head, sha256: hash.digest('hex')}
}

function digest(root        , path        ) {
  const hash = createHash('sha256')
  hashEntry(hash,root,path)
  return hash.digest('hex')
}

// An explicit undefined keeps directory snapshots comparable even after git init.
export function baselineManifest(cwd        , root                    , allFiles = false)                        {
  const entries = new Map               ()
  if (root) {
    const status = git(root,['status','--porcelain=v1','-z','-uall']) .toString().split('\0')
    for (let i = 0; i < status.length && status[i]; i++) {
      const code = status[i].slice(0,2)
      const path = status[i].slice(3)
      const from = /[RC]/.test(code) ? status[++i] : undefined
      const content = lstatSync(join(root,path),{throwIfNoEntry:false}) ? digest(root,path) : 'deleted'
      entries.set(path,JSON.stringify([code,content,from]))
      if (from && code.includes('R')) entries.set(from,JSON.stringify(['renamed',path]))
    }
    // A changed index can otherwise hide behind unchanged worktree bytes and XY status.
    if (entries.size) {
      for (const entry of git(root,['ls-files','--stage','-z']) .toString().split('\0')) {
        const tab = entry.indexOf('\t')
        const path = entry.slice(tab+1)
        if (entries.has(path)) entries.set(path,entries.get(path) + entry.slice(0,tab))
      }
    }
  }
  // Helper scope covers ignored files too. Keep Git status and index hashes
  // alongside on-disk entries so an index-only edit still counts.
  if (!root || allFiles) {
    function visit(dir        ) {
      for (const item of readdirSync(join(cwd,dir),{withFileTypes:true})) {
        if (item.name === '.git' || !allFiles && ['node_modules','.handoff'].includes(item.name)) continue
        const path = dir ? dir + '/' + item.name : item.name
        if (item.isDirectory()) visit(path)
        else if (!entries.has(path)) entries.set(path,digest(cwd,path))
      }
    }
    visit('')
  }
  return Object.fromEntries([...entries.keys()].sort().map(name => [name,entries.get(name) ]))
}

function startedOutsideGit(dev      ) {
  return !dev.initialHead && dev.manifest !== undefined
}

export function changedPathsSinceDev(dev      , root = gitRoot(dev.cwd)) {
  if (!root && dev.initialHead) throw new Error('Git workspace lost during development')
  if (!root && !dev.manifest) return []
  const before = dev.manifest ?? {}
  const becameGit = root && startedOutsideGit(dev)
  const after = baselineManifest(dev.cwd,becameGit ? undefined : root,dev.role === 'sub-helper')
  const changed = new Set        ()
  if (becameGit) changed.add('.git')
  for (const name of [...Object.keys(before), ...Object.keys(after)]) {
    if (before[name] !== after[name]) changed.add(name)
  }
  if (root && dev.initialHead && gitHead(root) !== dev.initialHead) {
    // Disabling rename detection reports the old and new names separately.
    const args = dev.initialHead === 'unborn' ? ['ls-tree','-r','--name-only','-z','HEAD'] :
      ['diff','--no-renames','--name-only','-z',dev.initialHead + '..HEAD']
    for (const name of git(root,args) .toString().split('\0')) if (name) changed.add(name)
  }
  return [...changed].sort()
}

export function allowedTargets(dev      , base        ) {
  return dev.writable.map(entry => {
    const target = resolve(dev.cwd,entry)
    if (entry.split(/[\\/]/).includes('..') || (!isAbsolute(entry) && !contains(base,target))) {
      throw new Error('Writable path escapes workspace: ' + entry)
    }
    return target
  })
}

export function writableScope(dev      ) {
  const root = gitRoot(dev.cwd)
  const base = startedOutsideGit(dev) ? dev.cwd : root ?? dev.cwd
  const allowed = allowedTargets(dev,base)
  const changedPaths = changedPathsSinceDev(dev,root)
  const violations = changedPaths.filter(path =>
    !allowed.some(dir => contains(dir,resolve(base,path))))
  return {changedPaths,violations}
}

export function assertWritableScope(dev      ) {
  const {violations} = writableScope(dev)
  if (violations.length) throw new Error('Changes outside --writable scope: ' + violations.join(', '))
}
