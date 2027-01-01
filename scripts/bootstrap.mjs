import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assets, bot, guard, plugin, repo, shared, targets } from './lib/paths.mjs'
import { main, orca, syncTree, write } from './lib/io.mjs'
import { saveOriginals } from './lib/backup.mjs'

await main({apply:{type:'boolean'}}, (_, apply) => {
  const windows = process.platform === 'win32'
  const {bin, staged} = targets
  const entry = join(repo,'cli','bin','orca-wf.mjs')
  const shim = windows
    ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "' + entry.replaceAll('%','%%') + '" %*\r\n'
    : "#!/bin/sh\nexec node '" + entry.replaceAll("'", "'\\''") + "' \"$@\"\n"
  const scholar = existsSync(bot('scholar'))
  const trees = shared.map(id => [join(assets,id),targets[id]])
  trees.push([join(assets,'agy-hooks',guard),targets.guard])
  const bots = ['lead', ...(scholar ? ['scholar'] : [])]
  // Development typings would change the file set and hash shown by plugin inspect.
  const commands = ['orca plugin validate "' + plugin + '" --json']
  const next = ['dev load','install'].map(action => 'orca plugin ' + action + ' "' + plugin + '" --environment local')
  if (!scholar) next.push('orca bot create --offer --name scholar --agent antigravity --purpose "Academic research and papers" --environment local')
  if (apply) {
    orca('plugin','validate',plugin)
    saveOriginals(['bin','staged','guard',...shared,...bots])
    write(bin,shim,0o755)
    for (const [from,to] of trees) syncTree(from,to)
    write(staged,readFileSync(join(assets,'bots','scholar','SOUL.md')))
    for (const name of bots) {
      write(targets[name],readFileSync(join(assets,'bots',name,'SOUL.md')))
    }
  }
  return {commands,bin,sync:trees.map(([,to]) => to),souls:bots.map(name => targets[name]),staged,
    next, note:'Choose one plugin command and review consent yourself.' +
      (scholar ? '' : ' Approve scholar creation in Orca and rerun bootstrap to install its template.')}
})
