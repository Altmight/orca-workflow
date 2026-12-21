import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { agents, assets, baseline, bot, guard, plugin, repo, skills, targets, workflow } from './lib/paths.mjs'
import { main, orca, syncTree, write } from './lib/io.mjs'

await main({apply:{type:'boolean'}}, (_, apply) => {
  const windows = process.platform === 'win32'
  const bin = join(workflow,'bin',windows ? 'orca-wf.cmd' : 'orca-wf')
  const entry = join(repo,'cli','bin','orca-wf.mjs')
  const shim = windows
    ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\nnode "' + entry.replaceAll('%','%%') + '" %*\r\n'
    : "#!/bin/sh\nexec node '" + entry.replaceAll("'", "'\\''") + "' \"$@\"\n"
  const scholar = existsSync(bot('scholar'))
  const staged = join(workflow,'templates','scholar','SOUL.md')
  const trees = skills.map(name => [join(assets,'skills',name),join(agents,'skills',name)])
  trees.push([join(assets,'agy-hooks',guard),targets.guard])
  const bots = ['lead', ...(scholar ? ['scholar'] : [])]
  const commands = ['validate','types'].map(action => 'orca plugin ' + action + ' "' + plugin + '" --json')
  const next = ['dev load','install'].map(action => 'orca plugin ' + action + ' "' + plugin + '"')
  if (!scholar) next.push('orca bot create --offer --name scholar --agent antigravity --purpose "Academic research and papers"')
  if (apply) {
    orca('plugin','validate',plugin)
    orca('plugin','types',plugin)
    write(bin,shim,0o755)
    for (const [from,to] of trees) syncTree(from,to)
    write(staged,readFileSync(join(assets,'bots','scholar','SOUL.md')))
    for (const name of bots) {
      const file = targets[name]
      const save = join(baseline,name)
      if (!existsSync(save) && !existsSync(save + '.absent')) {
        if (existsSync(file)) write(save,readFileSync(file))
        else write(save + '.absent','')
      }
      write(file,readFileSync(join(assets,'bots',name,'SOUL.md')))
    }
  }
  return {commands,bin,sync:trees.map(([,to]) => to),souls:bots.map(name => targets[name]),staged,
    next, note:'Choose one plugin command and review consent yourself.' +
      (scholar ? '' : ' Approve scholar creation in Orca and rerun bootstrap to install its template.')}
})
