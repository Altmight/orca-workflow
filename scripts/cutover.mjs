import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { bot, guard, legacy, targets, zotero } from './lib/paths.mjs'
import { disableTable, hasTool, json, main, orca, read, serialize, tools, write } from './lib/io.mjs'
import { snapshot, writeManifest } from './lib/backup.mjs'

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
    try { attach = !hasTool(tools()) }
    catch (error) { return unavailable(error.message) }
  }
  const report = {archive,update:[...changes.keys()].map(id => targets[id]),
    zoteroMigrated:!!(apply && migrate && !attach),
    warning:!keep && !scholar ? 'Scholar bot absent. Global Zotero retained.' : undefined,
    zotero:!migrate ? 'keep global' : attach ? 'ensure scholar has zotero-mcp' : 'already attached'}
  if (!apply || (!changes.size && !archive.length && !attach)) return report

  const {dir,manifest} = snapshot([...changes.keys(),...archive,'guard','lead'])
  if (attach) {
    const staged = []
    const stage = (id) => {
      if (!changes.has(id)) return
      const original = existsSync(targets[id]) ? readFileSync(targets[id]) : undefined
      write(targets[id], changes.get(id))
      staged.push([id, original])
    }
    const addZotero = () => orca('bot','tools','add',url,'--name','zotero-mcp','--bot','scholar')
    try {
      if (!/^https?:\/\//i.test(url)) throw Error('Set ZOTERO_MCP_URL to the scholar endpoint')
      try {
        addZotero()
      } catch (error) {
        // Orca refuses adding a bot-owned tool whose name collides with an inherited global MCP.
        // Transactionally remove global zotero-mcp first and immediately restore on any failure.
        if (/already has a tool named/i.test(String(error?.message ?? error)) && (changes.has('mcp') || changes.has('toml'))) {
          stage('mcp')
          stage('toml')
          addZotero()
        } else {
          throw error
        }
      }
      manifest.addedZotero = true
      writeManifest(dir,manifest)
      if (!hasTool(tools())) throw Error('Cannot verify scholar Zotero attachment')
    } catch (error) {
      for (const [id, original] of staged) {
        if (original !== undefined) write(targets[id], original)
      }
      return unavailable(error.message,dir)
    }
    report.zoteroMigrated = true
  }
  for (const [id,data] of changes) write(targets[id],data)
  for (const id of archive) rmSync(targets[id],{recursive:true,force:true,maxRetries:5,retryDelay:100})
  return {...report,backup:dir}
})
