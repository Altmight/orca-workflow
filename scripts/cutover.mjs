import { existsSync, rmSync, statSync } from 'node:fs'
import { bot, guard, legacy, targets, zotero } from './lib/paths.mjs'
import { disableTable, json, main, orca, read, serialize, tools, write } from './lib/io.mjs'
import { detachTool, phase, reconcileAddition, restoreStagedGlobals, scholarTool, snapshot, stageGlobals, verifyTool } from './lib/backup.mjs'

function configure(config) {
  const disabled = legacy.filter(id => id.startsWith('plugins/')).map(id => id.slice(8))
  const plugins = config.plugins ??= {}
  if (Array.isArray(plugins) || typeof plugins !== 'object') throw Error('Unexpected AGY plugins format')
  for (const name of [...disabled,guard]) {
    const enabled = name === guard
    const entry = plugins[name]
    plugins[name] = typeof entry === 'boolean' ? enabled : {...entry, enabled}
  }
  for (const [obj,key,on] of [[plugins,'disabled',false],[plugins,'enabled',true],
    [config,'disabledPlugins',false],[config,'enabledPlugins',true]]) {
    if (!Array.isArray(obj[key])) continue
    const rest = obj[key].filter(name => name !== guard && !disabled.includes(name))
    obj[key] = [...rest,...(on ? [guard] : disabled)]
  }
}

function pruneHooks(value) {
  if (Array.isArray(value)) {
    return value.filter(entry => {
      const command = typeof entry === 'string' ? entry : entry?.command
      if (typeof command === 'string' && /(?:^|[\\/\s'"])pre_dsh_send_hook\.py(?=$|[\s'"])/.test(command)) return false
      if (!Array.isArray(entry?.hooks) || !entry.hooks.length) return true
      entry.hooks = pruneHooks(entry.hooks)
      return entry.hooks.length > 0
    })
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) value[key] = pruneHooks(value[key])
  }
  return value
}

await main({apply:{type:'boolean'},'keep-global-zotero':{type:'boolean'},
  'require-zotero-migration':{type:'boolean'}}, (flags,apply) => {
  const keep = flags['keep-global-zotero']
  const required = flags['require-zotero-migration']
  if (keep && required) throw Error('Cannot both keep and require migration of Zotero')
  // Recover globals before reading configuration or creating a new snapshot.
  if (apply) reconcileAddition()
  const scholar = statSync(bot('scholar'),{throwIfNoEntry:false})?.isDirectory()
  const migrate = !keep && scholar
  function unavailable(reason, backup) {
    const warning = reason + '. Global Zotero retained. Cutover skipped.'
    if (required) throw Error(warning)
    return {zoteroMigrated:false,warning,backup,archive:[],update:[]}
  }
  if (!keep && !scholar && required) return unavailable('Scholar bot absent')
  const changes = new Map()
  function edit(id, update) {
    const data = json(targets[id])
    const before = serialize(data)
    update(data)
    if (serialize(data) !== before) changes.set(id,serialize(data))
  }
  edit('agy',configure)
  let url = zotero
  if (migrate) edit('mcp',config => {
    const server = config.mcpServers?.['zotero-mcp']
    if (server) {
      url = process.env.ZOTERO_MCP_URL || server.serverUrl || server.url || url
      delete config.mcpServers['zotero-mcp']
    }
  })
  edit('hooks',config => {
    if (config.hooks) config.hooks = pruneHooks(config.hooks)
    else pruneHooks(config)
  })
  const before = read(targets.toml)
  let toml = disableTable(before,'plugins','dsh-orchestrator@local-plugins')
  if (migrate) toml = disableTable(toml,'mcp_servers','zotero-mcp')
  if (toml !== before) changes.set('toml',toml)

  const archive = legacy.filter(id => existsSync(targets[id]))
  let attach = migrate
  if (apply && migrate) {
    try {
      const current = scholarTool(tools())
      if (current && !current.available) throw Error('Existing scholar Zotero tool is disabled or unhealthy')
      if (current && current.url !== url) throw Error('Cannot verify existing scholar Zotero endpoint')
      attach = !current
    }
    catch (error) { return unavailable(error.message) }
  }
  const report = {archive,update:[...changes.keys()].map(id => targets[id]),
    zoteroMigrated:!!(apply && migrate && !attach),
    warning:!keep && !scholar ? 'Scholar bot absent. Global Zotero retained.' : undefined,
    zotero:!migrate ? 'keep global' : attach ? 'ensure scholar has zotero-mcp' : 'already attached'}
  if (!apply || (!changes.size && !archive.length && !attach)) return report

  const {dir,manifest} = snapshot([...changes.keys(),...archive,'guard','lead'])
  if (attach) {
    manifest.zotero = {bot:'scholar',name:'zotero-mcp',url}
    const addZotero = () => {
      phase(dir,manifest,'adding')
      let result
      try { result = orca('bot','tools','add',url,'--name','zotero-mcp','--bot','scholar') }
      catch (error) {
        // A definite duplicate rejection never grants removal authority.
        if (/already has a tool named/i.test(error.message)) phase(dir,manifest,'refused')
        throw error
      }
      manifest.zotero.toolId = result.toolId ?? result.tool?.id
      phase(dir,manifest,'added')
    }
    try {
      if (!/^https?:\/\//i.test(url)) throw Error('Set ZOTERO_MCP_URL to the scholar endpoint')
      try {
        addZotero()
      } catch (error) {
        // Orca refuses adding a bot-owned tool whose name collides with an inherited global MCP.
        // Transactionally remove global zotero-mcp first and immediately restore on any failure.
        if (/already has a tool named/i.test(String(error?.message ?? error)) && (changes.has('mcp') || changes.has('toml'))) {
          if (scholarTool(tools())) throw Error('Cannot verify absence after inherited tool collision')
          stageGlobals(dir,manifest,changes)
          addZotero()
        } else {
          throw error
        }
      }
      const verified = scholarTool(tools())
      verifyTool(manifest.zotero,verified)
      manifest.zotero.toolId ??= verified.toolId
      if (!verified.available) throw Error('Cannot verify scholar Zotero availability')
      phase(dir,manifest,'verified')
    } catch (error) {
      try {
        restoreStagedGlobals(dir,manifest)
        detachTool(dir,manifest)
      }
      catch (recovery) {
        throw Error('Scholar Zotero change unresolved. Reconcile before retry or rollback: ' + dir + '. ' + recovery.message)
      }
      return unavailable(error.message,dir)
    }
    report.zoteroMigrated = true
  }
  for (const [id,data] of changes) write(targets[id],data)
  for (const id of archive) rmSync(targets[id],{recursive:true,force:true,maxRetries:5,retryDelay:100})
  if (attach) phase(dir,manifest,'committed')
  return {...report,backup:dir}
})
