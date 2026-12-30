import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { agents, assets, bot, cli, dsh, plugin, skills, targets, zotero } from './lib/paths.mjs'
import { hasTool, json, main, orca, run, tools } from './lib/io.mjs'

const packages = ['@deepseek-ai/dsh-hooks-claude-code', '@deepseek-ai/dsh-hook-protocol']
const versionPattern = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
const directories = path => existsSync(path) ? readdirSync(path,{withFileTypes:true})
  .filter(d => d.isDirectory()).map(d => join(path,d.name)) : []

function versionOf(info) {
  for (const value of [info.dshVersion,info.installedVersion,info.dsh?.version,info.dsh?.profile?.version,
    info.dependencies?.['@deepseek-ai/dsh'],info.dependencies?.['@deepseek-ai/dsh-cli'],
    ...packages.map(pkg => info.dependencies?.[pkg]),info.version]) {
    if (typeof value === 'string' && versionPattern.test(value)) return value
  }
}

function metadata(dir) {
  for (const file of ['install.json','profile.json','metadata.json','version.json',
    'node_modules/@deepseek-ai/dsh/package.json','node_modules/@deepseek-ai/dsh-cli/package.json','package.json']) {
    const version = versionOf(json(join(dir,file)))
    if (version) return version
  }
}

// Orca may return a keyed agent map or a list of per-agent records.
function records(report, name) {
  const found = []
  function visit(value) {
    if (!value || typeof value !== 'object') return
    if ([value.id,value.agent,value.agentId,value.name,value.pluginKey].some(
      id => id === name || id === 'local.' + name)) found.push(value)
    for (const [key,child] of Object.entries(value)) {
      if (key === name || key === 'local.' + name) found.push(child)
      visit(child)
    }
  }
  visit(report)
  return found
}

function inspectProfiles(flags, fix, installed, check) {
  const profiles = directories(join(dsh,'profiles'))
  if (!profiles.length && existsSync(join(dsh,'package.json'))) profiles.push(dsh)
  const pinned = flags['dsh-version']
  if (pinned && !versionPattern.test(pinned)) throw Error('Expected an exact --dsh-version')
  let fallback = pinned || metadata(dsh) || metadata(join(dsh,'install')) ||
    records(installed,'dsh').filter(Boolean).map(versionOf).find(Boolean)
  if (!fallback) {
    try { fallback = versionOf({version:run('dsh',['--version']).replace(/^v/,'')}) }
    catch { /* Profile metadata may still supply an exact version. */ }
  }
  let manager
  for (const dir of profiles) {
    check('dsh profile ' + dir, () => {
      const missing = () => packages.filter(pkg => !existsSync(join(dir,'node_modules',pkg,'package.json')))
      const needed = missing()
      if (!needed.length) return {missing:[]}
      const version = pinned || metadata(dir) || fallback
      if (!fix) return {ok:false,missing:needed,version}
      if (!version) throw Error('Cannot identify DSH version. Supply --dsh-version <ver>')
      const deps = needed.map(name => name + '@' + version)
      let used = manager
      if (!used) {
        try { run('pnpm',['--version'],dir); manager = used = 'pnpm' }
        catch { manager = used = 'npm' }
      }
      if (used === 'npm' && existsSync(join(dir,'pnpm-lock.yaml'))) {
        try {
          run('npx',['--yes','pnpm','add','--save-exact',...deps],dir,180000)
          used = 'npx-pnpm'
        } catch {
          run('npm',['install','--save-exact',...deps],dir,120000)
        }
      } else {
        const args = used === 'pnpm' ? ['add','--save-exact'] : ['install','--save-exact']
        run(used,[...args,...deps],dir,120000)
      }
      const remaining = missing()
      return {ok:!remaining.length,manager:used,installed:deps,missing:remaining}
    })
  }
  return {ok:profiles.length > 0,profiles}
}

await main({fix:{type:'boolean'},'dsh-version':{type:'string'}}, async (flags,fix) => {
  const checks = []
  function check(name, fn) {
    try { checks.push({name,ok:true,...fn()}) }
    catch (error) { checks.push({name,ok:false,error:error.message}) }
  }
  check('node',() => ({version:process.version,ok:parseInt(process.versions.node,10) >= 22}))
  if (!checks[0].ok) return {healthy:false,checks}
  const { checkCodexPreflight, checkDshPreflight } = await import('../plugin/bundled/cli/src/preflight.mjs')
  check('orca',() => ({version:run(cli,['--version'])}))
  check('orca status',() => {
    const status = orca('status')
    return {ok:status.ready !== false && status.running !== false}
  })
  let installed
  check('orca agent installed',() => {
    installed = orca('agent','installed')
    const ids = ['antigravity','codex','dsh']
    const missing = ids.filter(id => !records(installed,id).length && !JSON.stringify(installed).includes('"' + id + '"'))
    return {ok:!missing.length,missing}
  })
  check('dsh profiles',() => inspectProfiles(flags,fix,installed,check))
  check('idle dsh-baton mcp',() => {
    if (!Object.hasOwn(json(targets.mcp).mcpServers ?? {},'dsh-baton')) return {ok:true}
    return {ok:false,path:targets.mcp,
      detail:'dsh-baton MCP entry still present in mcp_config.json (AGY spawns it even when disabled:true); remove entry to stop idle Electron processes.'}
  })
  check('codex host binary',() => checkCodexPreflight())
  check('dsh acp route',() => existsSync(join(dsh,'profiles','acp')) ? checkDshPreflight() :
    {skipped:true,detail:'No DSH ACP profile installed'})
  check('orca agent hooks status',() => {
    const report = orca('agent','hooks','status')
    const rows = records(report,'dsh')
    const data = JSON.stringify(rows)
    const partial = /"partial"/i.test(data)
    const missing = packages.filter(name => data.includes(name) && /missing|not found|partial/i.test(data))
    const bad = rows.some(row => row == null || row === false || row.enabled === false ||
      /^(disabled|missing|failed|error)$/i.test(row.status ?? row.state ?? row))
    return {ok:rows.length > 0 && !partial && !missing.length && !bad,
      dsh:rows.length === 0 ? 'unknown' : partial ? 'partial' : 'detected',missing}
  })
  check('tokless',() => ({version:run('tokless',['--version']).split('\n')[0]}))
  try {
    const response = await fetch(zotero,{method:'HEAD',signal:AbortSignal.timeout(2500),redirect:'manual'})
    checks.push({name:'zotero-mcp',ok:response.ok || response.status === 405,status:response.status})
  } catch (error) {
    checks.push({name:'zotero-mcp',ok:false,error:error.message})
  }
  check('plugin validate',() => { orca('plugin','validate',plugin) })
  check('triad-workflow',() => {
    const report = orca('plugin','list')
    const matches = records(report,'triad-workflow')
    return {ok:matches.some(item => item && item.enabled !== false && item.status !== 'disabled')}
  })
  for (const name of skills) check(name,() => ({ok:existsSync(join(agents,'skills',name,'SKILL.md'))}))
  const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
  check('triad-local-guard',() => {
    const enabled = json(targets.agy).plugins?.['triad-local-guard']?.enabled === true
    const files = ['guard.mjs','hooks.json','plugin.json'].map(name => {
      const expected = hash(join(assets,'agy-hooks','triad-local-guard',name))
      const path = join(targets.guard,name)
      const actual = existsSync(path) ? hash(path) : null
      return {name,expected,actual,drift:expected !== actual}
    })
    const drift = files.some(file => file.drift)
    return {ok:enabled && !drift,enabled,drift,files}
  })
  for (const name of ['lead','scholar']) check(name,() => ({ok:existsSync(join(bot(name),'SOUL.md'))}))
  for (const [template,installed] of [
    ['bots/lead/SOUL.md',targets.lead],
    ['skills/orca-triad-workflow/SKILL.md',join(targets['skills/orca-triad-workflow'],'SKILL.md')]
  ]) {
    if (!existsSync(installed)) continue // Presence is reported by the checks above.
    check('template ' + template, () => {
      const expected = hash(join(assets,template)), actual = hash(installed)
      const drift = expected !== actual
      return {expected,actual,drift,...(drift && {warning:'Template drift. Review local customizations before syncing.'})}
    })
  }
  check('scholar zotero-mcp',() => ({ok:existsSync(bot('scholar')) && hasTool(tools())}))
  if (fix && checks.some(c => c.name.startsWith('dsh profile') && !c.ok)) process.exitCode = 1
  return {healthy:checks.every(c => c.ok),checks}
})
