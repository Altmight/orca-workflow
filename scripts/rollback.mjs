import { rmSync } from 'node:fs'
import { baseline } from './lib/paths.mjs'
import { hasTool, main, orca, tools } from './lib/io.mjs'
import { loadBackup, matchesBaseline, restore } from './lib/backup.mjs'

await main({backup:{type:'string'},apply:{type:'boolean'}}, (flags,apply) => {
  const {dir,manifest} = loadBackup(flags.backup)
  const {entries,addedZotero,baselineId} = manifest
  if (apply) {
    const clearBaseline = matchesBaseline(baselineId)
    for (const entry of entries) restore(dir,entry)
    if (addedZotero && hasTool(tools())) orca('bot','tools','rm','zotero-mcp','--bot','scholar')
    if (clearBaseline) rmSync(baseline,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  }
  return {backup:dir,restore:entries.filter(e => e.existed).map(e => e.file),
    remove:entries.filter(e => !e.existed).map(e => e.file),detachZotero:addedZotero}
})
