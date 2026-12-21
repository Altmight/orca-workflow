import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { baseline, bot, guard, legacy, targets, zotero } from './lib/paths.mjs'
import { disableTable, hasTool, json, main, manifestPath, orca, read, serialize, snapshot, tools, write } from './lib/io.mjs'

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

await main({apply:{type:'boolean'},'keep-global-zotero':{type:'boolean'}}, (flags,apply) => {
  const migrate = !flags['keep-global-zotero']
  const scholar = existsSync(bot('scholar'))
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
  const attach = migrate && scholar && (!apply || !hasTool(tools()))
  const report = {archive,update:[...changes.keys()].map(id => targets[id]),
    zotero:!migrate ? 'keep global' : !scholar ? 'scholar absent; global Zotero will be disabled, set up scholar first' :
      attach ? 'ensure scholar has zotero-mcp' : 'already attached'}
  if (!apply || (!changes.size && !archive.length && !attach)) return report

  const original = {guard:null}
  const ids = [...changes.keys(),...archive,'guard','lead']
  for (const name of ['lead','scholar']) {
    const save = join(baseline,name)
    if (existsSync(save)) original[name] = save
    else if (existsSync(save + '.absent')) original[name] = null
    else continue
    if (!ids.includes(name)) ids.push(name)
  }
  const {dir,manifest} = snapshot(ids,original)
  if (attach) {
    if (!/^https?:\/\//i.test(url)) throw Error('Set ZOTERO_MCP_URL to the scholar endpoint')
    orca('bot','tools','add',url,'--name','zotero-mcp','--bot','scholar')
    manifest.addedZotero = true
    write(manifestPath(dir),serialize(manifest))
    if (!hasTool(tools())) throw Error('Cannot verify scholar Zotero attachment. Global configuration retained.')
  }
  for (const [id,data] of changes) write(targets[id],data)
  for (const id of archive) rmSync(targets[id],{recursive:true})
  return {...report,backup:dir}
})
