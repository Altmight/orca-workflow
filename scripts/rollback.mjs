import { cpSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { baseline, legacy } from './lib/paths.mjs'
import { hasTool, loadBackup, main, orca, tools, write } from './lib/io.mjs'

await main({backup:{type:'string'},apply:{type:'boolean'}}, (flags,apply) => {
  const {dir,manifest} = loadBackup(flags.backup)
  const {entries,addedZotero} = manifest
  if (apply) {
    for (const {id,file,present} of entries) {
      const source = join(dir,'files',id)
      if (!present) rmSync(file,{force:true,recursive:id === 'guard'})
      else if (legacy.includes(id)) cpSync(source,file,{recursive:true,verbatimSymlinks:true})
      else write(file,readFileSync(source))
      if (id === 'lead' || id === 'scholar') {
        rmSync(join(baseline,id),{force:true})
        rmSync(join(baseline,id + '.absent'),{force:true})
      }
    }
    if (addedZotero && hasTool(tools())) orca('bot','tools','rm','zotero-mcp','--bot','scholar')
  }
  return {backup:dir,restore:entries.filter(e => e.present).map(e => e.file),
    remove:entries.filter(e => !e.present).map(e => e.file),detachZotero:addedZotero}
})
