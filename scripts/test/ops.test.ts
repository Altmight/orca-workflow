import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { join, resolve, basename } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { disableTable, hasTool } from '../lib/io.mjs'
import { scholarTool } from '../lib/backup.mjs'

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

const mock = String.raw`
import {appendFileSync,existsSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
const [name,...args] = process.argv.slice(2)
const root = process.env.ORCA_WF_HOME
const tool = join(root,'attached')
appendFileSync(join(root,'calls'),JSON.stringify([name,...args])+'\n')
if(args[0] === '--version') { console.log('1.2.3'); process.exit(0) }
if(name === 'pnpm' || name === 'npm') {
  for (const dep of args.slice(2)) {
    const dir = join('node_modules',dep.slice(0,dep.lastIndexOf('@')))
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(dir,'package.json'),'{}')
  }
  process.exit(0)
}
const ok = result => console.log(JSON.stringify({ok:true,result}))
const cmd = [name,...args].join(' ')
if (cmd.startsWith('bot tools add')) {
  if (process.env.COLLIDE_GLOBAL_MCP) {
    const mcpPath = join(process.env.GEMINI_CONFIG_DIR,'mcp_config.json')
    if (existsSync(mcpPath) && JSON.parse(readFileSync(mcpPath,'utf8')).mcpServers?.['zotero-mcp']) {
      console.log(JSON.stringify({ok:false,error:{message:'Your Antigravity already has a tool named zotero-mcp, which this bot gets too. Pick another name with --name.'}}))
      process.exit(1)
    }
  }
  if (process.env.CAPTURE_RETRY) {
    const backup = join(root,'backups',readdirSync(join(root,'backups')).sort().at(-1))
    const read = path => readFileSync(path,'utf8')
    writeFileSync(join(root,'interrupted'),JSON.stringify({
      manifest:read(join(backup,'manifest.json')),seal:read(join(backup,'manifest.sha256')),
      mcp:read(join(process.env.GEMINI_CONFIG_DIR,'mcp_config.json')),
      toml:read(join(process.env.CODEX_HOME,'config.toml'))
    }))
  }
  if (process.env.FAIL_ADD) process.exit(2)
  if (!process.env.UNCONFIRMED) writeFileSync(tool,'1')
  if (process.env.LOST_ADD) process.exit(2)
  ok({})
} else if (cmd.startsWith('bot tools rm')) {
  if (!process.env.KEEP_TOOL) rmSync(tool)
  ok({})
} else if (cmd.startsWith('bot tools')) {
  if (process.env.FAIL_VERIFY && existsSync(tool) && !existsSync(join(root,'probed'))) {
    writeFileSync(join(root,'probed'),'1')
    process.exit(2)
  }
  const url = process.env.TOOL_URL || process.env.ZOTERO_MCP_URL
  const row = process.env.NATIVE_TOOL ? {name:'zotero-mcp',detail:url,remote:true} :
    {name:'zotero-mcp',bot:process.env.TOOL_OWNER || 'scholar',status:process.env.TOOL_STATUS,enabled:process.env.TOOL_STATUS !== 'disabled',id:process.env.TOOL_ID || 'original',url}
  if (process.env.TOOL_DETAIL) row.detail = process.env.TOOL_DETAIL
  ok({own:existsSync(tool)?[row]:[], inherited:[{name:'zotero-mcp'}]})
} else if (cmd.startsWith('agent hooks status')) {
  ok({agents:[{agentId:'dsh',status:'partial',missing:['@deepseek-ai/dsh-hook-protocol']}]})
} else if (cmd.startsWith('agent installed')) {
  ok({agents:[{id:'dsh'},{id:'codex'},{id:'antigravity'}]})
} else if (cmd.startsWith('plugin list')) {
  ok({plugins:[{pluginKey:'local.triad-workflow',enabled:true}]})
} else if (/^(status|plugin (validate|types)) /.test(cmd)) ok({valid:true})
else process.exit(3)
`

function fixture(t: TestContext) {
  const root = mkdtempSync(join(import.meta.dirname,'isolated home '))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const path = (file: string) => join(root,file)
  const put = (file: string, data: string | Buffer) => {
    mkdirSync(resolve(path(file),'..'),{recursive:true})
    writeFileSync(path(file),data,{mode:0o755})
  }
  const read = (file: string) => readFileSync(path(file),'utf8')
  const json = (file: string) => JSON.parse(read(file))
  const exists = (file: string) => existsSync(path(file))
  const env: NodeJS.ProcessEnv = {
    SystemRoot:process.env.SystemRoot, ComSpec:process.env.ComSpec,
    HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,PATH:path('bin'),
    TMP:root,TEMP:root,TMPDIR:root,
    ORCA_WF_HOME:path('wf'),ORCA_HOME:path('orca'),GEMINI_CONFIG_DIR:path('agy'),
    CODEX_HOME:path('codex'),DSH_HOME:path('dsh'),AGENTS_HOME:path('agents'),
    ORCA_CLI_COMMAND:path('bin/mock.mjs'),ZOTERO_MCP_URL:'http://127.0.0.1:1/mcp'
  }
  mkdirSync(path('wf'))
  put('bin/mock.mjs',mock)
  function command(name: string) {
    const base = '"' + process.execPath + '" "' + env.ORCA_CLI_COMMAND + '" ' + name
    if (process.platform === 'win32') put('bin/'+name+'.cmd','@echo off\r\n'+base+' %*\r\n')
    else put('bin/'+name,'#!/bin/sh\nexec '+base+' "$@"\n')
  }
  command('tokless')
  const run = (name: string, ...args: string[]) => {
    const result = spawnSync(process.execPath,[resolve(import.meta.dirname,'..',name+'.mjs'),'--json',...args],
      {env,encoding:'utf8',cwd:root,timeout:30000})
    assert.equal(result.status,0,result.stderr || String(result.error))
    return JSON.parse(result.stdout)
  }
  const calls = () => read('wf/calls').trim().split('\n').map(line => JSON.parse(line).join(' '))
  return {root,path,put,read,json,exists,env,command,run,calls}
}

test('bootstrap previews, stages absent scholar, syncs assets and never approves consent', t => {
  const {put,run,read,exists,calls,path} = fixture(t)
  const preferences = '{"workspaceModes":{"project":"duo"}}\n'
  put('wf/runtime-config.json',preferences)
  put('orca/bots/lead/MEMORY.md','memo')
  put('orca/bots/lead/SOUL.md','old')
  for (const args of [[],['--dry-run'],['--dry-run','--apply']]) {
    const plan = run('bootstrap',...args)
    assert.ok(plan.dryRun && plan.next.some(s => s.includes('orca bot create')))
    assert.deepEqual(plan.commands.map((c: string) => c.split(' ')[2]),['validate'])
    assert.ok(plan.next.every((c: string) => c.includes('--environment local')))
    assert.equal(read('orca/bots/lead/SOUL.md'),'old')
    assert.ok(!exists('wf/bin') && !exists('wf/calls') && !exists('agy'))
  }
  const result = run('bootstrap','--apply')
  assert.ok(!result.dryRun)
  assert.match(readFileSync(result.bin,'utf8'),/cli[\\/]bin[\\/]orca-wf.mjs/)
  assert.ok(result.next.some(c => c.startsWith('orca plugin dev load')))
  assert.ok(result.next.some(c => c.startsWith('orca plugin install')))
  assert.match(read('wf/templates/scholar/SOUL.md'),/zotero-mcp/)
  assert.ok(!exists('orca/bots/scholar'))
  put('orca/bots/scholar/MEMORY.md','private')
  run('bootstrap','--apply')
  assert.match(read('orca/bots/scholar/SOUL.md'),/ccfa-skills/)
  assert.match(read('orca/bots/scholar/SOUL.md'),/--to bot:lead --type handoff/)
  assert.equal(read('orca/bots/scholar/MEMORY.md'),'private')
  assert.equal(read('orca/bots/lead/MEMORY.md'),'memo')
  assert.equal(read('wf/before-bootstrap/lead'),'old')
  assert.match(read('orca/bots/lead/SOUL.md'),/orca-wf dispatch review/)
  assert.match(read('orca/bots/lead/SOUL.md'),/--to bot:scholar --type question/)
  assert.match(read('agents/skills/orca-triad-workflow/SKILL.md'),/Bot collaboration/)
  assert.ok(exists('agy/plugins/triad-local-guard/hooks.json'))
  for (const name of ['context-governance','tokless-shared','orca-triad-workflow']) {
    assert.ok(exists('agents/skills/'+name+'/SKILL.md'))
  }
  const cg = path('agents/skills/context-governance')
  assert.equal(readdirSync(join(cg,'references')).length,5)
  assert.equal(readdirSync(join(cg,'templates')).length,2)
  assert.equal(read('wf/runtime-config.json'),preferences)
  // Generating plugin types changes the files covered by the installation fingerprint.
  assert.deepEqual(calls().map(c=>c.split(' ')[1]),['validate','validate'])
})

const toml = [
  '# keep','[plugins."dsh-orchestrator@local-plugins"]',' enabled  = true # old',
  '[plugins."unrelated"]','enabled = true',"[mcp_servers.'zotero-mcp'] # service",
  'url = "http://localhost"','[mcp_servers.other]','enabled = true',''
].join('\r\n')
const hook = {type:'command',command:'orca agent hook'}
const files = {
  'agy/config.json':'{ "plugins": {"tokless":{"enabled":true},"dsh-cop":{"enabled":true,"other":7}} }\r\n',
  'agy/mcp_config.json':'{ "mcpServers":{"zotero-mcp":{"url":"http://localhost"},"other":{"args":[]}}}\n',
  'codex/config.toml':toml,
  'codex/hooks.json':JSON.stringify({hooks:{PreToolUse:[
    {matcher:'a',hooks:[hook,{command:'python "C:\\hooks\\pre_dsh_send_hook.py"'}]},
    {matcher:'b',hooks:[{command:'python /hooks/pre_dsh_send_hook.py'}]},
    {matcher:'c',hooks:[{command:'python other_pre_dsh_send_hook.py'}]}],Stop:[hook]}}),
  'orca/bots/lead/SOUL.md':'old lead\r\n','orca/bots/scholar/SOUL.md':'old scholar\n',
  'orca/bots/lead/MEMORY.md':'untouched'
}

test('cutover and rollback round-trip, including pre-bootstrap souls, mixed hooks and binary archives', t => {
  const {put,read,run,json,path,exists,calls} = fixture(t)
  const archived = ['plugins/dsh-cop','plugins/dsh-routing','plugins/codex-orchestrator',
    'skills/cop','skills/cop-off','skills/cop-team','skills/cop-dsh','skills/dsh-direct']
  const binary = Buffer.from([0,1,2,255,13,10])
  for (const id of archived) put('agy/'+id+'/nested/blob',binary)
  const keep = ['tokless','ccfa-skills','zotero-retrieval','obsidian-prism']
  for (const id of keep) put('agy/plugins/'+id+'/file','retained')
  for (const [file,data] of Object.entries(files)) put(file,data)
  run('bootstrap','--apply')
  assert.ok(run('cutover').dryRun)
  assert.ok(run('cutover','--dry-run').dryRun)
  assert.ok(!exists('wf/backups') && !exists('wf/attached'))
  assert.equal(read('codex/config.toml'),toml)
  const {backup} = run('cutover','--apply')
  assert.ok(existsSync(join(backup,'manifest.json')))
  const manifest = JSON.parse(readFileSync(join(backup,'manifest.json'),'utf8'))
  assert.equal(manifest.addedZotero,true)
  assert.equal(readFileSync(join(backup,'manifest.sha256'),'utf8').trim(),
    digest(readFileSync(join(backup,'manifest.json'))))
  assert.equal(manifest.entries.find(e=>e.id==='guard').existed,false)
  assert.ok(exists('wf/attached'))
  assert.equal(read('codex/config.toml'),toml.replace('true # old','false # old')
    .replace('url =','enabled = false\r\nurl ='))
  assert.deepEqual(json('codex/hooks.json').hooks,{PreToolUse:[{matcher:'a',hooks:[hook]},
    {matcher:'c',hooks:[{command:'python other_pre_dsh_send_hook.py'}]}],Stop:[hook]})
  assert.deepEqual(json('agy/mcp_config.json'),{mcpServers:{other:{args:[]}}})
  const settings = json('agy/config.json').plugins
  assert.deepEqual(settings['dsh-cop'],{enabled:false,other:7})
  assert.ok(settings['triad-local-guard'].enabled && settings.tokless.enabled)
  for (const id of archived) assert.ok(!exists('agy/'+id))
  for (const id of keep) assert.equal(read('agy/plugins/'+id+'/file'),'retained')
  run('cutover','--apply')
  assert.equal(readdirSync(path('wf/backups')).length,1)
  assert.ok(run('rollback','--backup',basename(backup),'--dry-run').dryRun)
  assert.ok(exists('wf/attached') && !exists('agy/skills/cop'))
  run('rollback','--apply')
  run('rollback','--apply','--backup',backup)
  assert.ok(!exists('wf/attached') && !exists('agy/plugins/triad-local-guard'))
  assert.ok(!exists('agents/skills/tokless-shared'))
  for (const [file,data] of Object.entries(files)) assert.equal(read(file),data)
  for (const id of archived) assert.deepEqual(readFileSync(path('agy/'+id+'/nested/blob')),binary)
  assert.equal(calls().filter(c=>c.startsWith('bot tools add')).length,1)
  assert.equal(calls().filter(c=>c.startsWith('bot tools rm')).length,1)
})

for (const bootstrap of [false,true]) test('preserve existing guard before ' + (bootstrap ? 'bootstrap' : 'cutover'), t => {
  const {put,path,run,exists,read} = fixture(t)
  const guard = 'agy/plugins/triad-local-guard'
  const skill = 'agents/skills/context-governance'
  const bytes = Buffer.from([0xff,0,10,13,1,2])
  put(guard+'/guard.mjs',bytes)
  put(guard+'/nested/old.txt','custom\r\n')
  mkdirSync(path(guard+'/empty'))
  put(skill+'/SKILL.md','prior skill')
  put('orca/bots/lead/SOUL.md','prior lead')
  if (bootstrap) {
    run('bootstrap','--apply')
    run('bootstrap','--apply')
    assert.notEqual(read(skill+'/SKILL.md'),'prior skill')
  }
  const {backup} = run('cutover','--apply','--keep-global-zotero')
  const manifest = JSON.parse(readFileSync(join(backup,'manifest.json'),'utf8'))
  const entry = manifest.entries.find(e=>e.id==='guard')
  assert.equal(entry.existed,true)
  assert.deepEqual(entry.files.find(f=>f.relativePath==='guard.mjs'),
    {relativePath:'guard.mjs',size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')})
  put(guard+'/temporary.txt','after')
  put(guard+'/guard.mjs','replacement')
  rmSync(path(guard+'/nested/old.txt'))
  put('orca/bots/lead/SOUL.md','replacement')
  run('rollback','--apply')
  assert.deepEqual(readFileSync(path(guard+'/guard.mjs')),bytes)
  assert.deepEqual(readdirSync(path(guard)).sort(),['empty','guard.mjs','nested'])
  assert.equal(read(guard+'/nested/old.txt'),'custom\r\n')
  assert.equal(read(skill+'/SKILL.md'),'prior skill')
  assert.ok(!exists(skill+'/references'))
  assert.equal(read('orca/bots/lead/SOUL.md'),'prior lead')
})

test('an incomplete newest directory blocks implicit rollback even with an older valid snapshot', t => {
  const {put,run,read,path,exists} = fixture(t)
  put('agy/config.json',files['agy/config.json'])
  put('agy/skills/cop/file','archived')
  const {backup} = run('cutover','--apply','--keep-global-zotero')
  const current = read('agy/config.json')
  const newest = '9999-12-31T23-59-59-999Z'
  const dir = path('wf/backups/'+newest)
  mkdirSync(dir)
  put('wf/backups/zzz.txt','not a directory')
  function rejected() {
    for (const flag of ['--dry-run','--apply']) {
      assert.throws(()=>run('rollback',flag),new RegExp(newest + '.*--backup <name>'))
      assert.equal(read('agy/config.json'),current)
      assert.ok(!exists('agy/skills/cop'))
    }
  }
  rejected()
  const invalid = Buffer.from('{broken')
  writeFileSync(join(dir,'manifest.json'),invalid)
  writeFileSync(join(dir,'manifest.sha256'),digest(invalid))
  rejected()
  run('rollback','--apply','--backup',basename(backup))
  assert.equal(read('agy/config.json'),files['agy/config.json'])
  assert.equal(read('agy/skills/cop/file'),'archived')
})

test('a missing seal or changed manifest bytes block rollback before writes and Zotero calls', t => {
  const {put,run,read,calls,exists} = fixture(t)
  for (const [file,data] of Object.entries(files)) put(file,data)
  put('wf/attached','1')
  put('agy/skills/cop/file','archived')
  const {backup} = run('cutover','--apply')
  const file = join(backup,'manifest.json'), seal = join(backup,'manifest.sha256')
  const original = readFileSync(file)
  const live = Object.keys(files).map(read), before = calls()
  assert.equal(JSON.parse(original.toString()).addedZotero,false)
  assert.equal(readFileSync(seal,'utf8').trim(),digest(original))
  function rejected() {
    assert.throws(()=>run('rollback','--apply'),/manifest\.sha256/)
    assert.deepEqual(Object.keys(files).map(read),live)
    assert.deepEqual(calls(),before)
    assert.ok(exists('wf/attached') && !exists('agy/skills/cop'))
  }
  writeFileSync(file,original.toString().replace('"addedZotero": false','"addedZotero": true'))
  assert.equal(JSON.parse(readFileSync(file,'utf8')).addedZotero,true)
  rejected()
  writeFileSync(file,Buffer.concat([original,Buffer.from('\n')]))
  rejected()
  writeFileSync(file,original)
  rmSync(seal)
  rejected()
  writeFileSync(seal,'0'.repeat(64))
  rejected()
})

test('verify every backup before the first live change or tool removal', t => {
  const {put,read,run,exists,calls} = fixture(t)
  for (const [file,data] of Object.entries(files)) put(file,data)
  put('agy/plugins/dsh-cop/nested/a','data')
  put('agy/skills/cop/last','last')
  const {backup,zoteroMigrated} = run('cutover','--apply')
  assert.equal(zoteroMigrated,true)
  const live = Object.keys(files).map(read)
  const archived = join(backup,'files','skills/cop/last')
  const config = join(backup,'files','agy')
  const before = calls()
  function rejected() {
    assert.throws(()=>run('rollback','--apply'),/integrity mismatch/)
    assert.deepEqual(Object.keys(files).map(read),live)
    assert.ok(!exists('agy/plugins/dsh-cop') && !exists('agy/skills/cop'))
    assert.ok(exists('wf/attached'))
    assert.deepEqual(calls(),before)
  }
  writeFileSync(archived,'lost') // same size
  rejected()
  rmSync(archived)
  rejected()
  writeFileSync(archived,'last')
  writeFileSync(archived+'.extra','unlisted')
  rejected()
  rmSync(archived+'.extra')
  writeFileSync(config,'corrupted')
  rejected()
  writeFileSync(config,files['agy/config.json'])
  run('rollback','--apply')
  assert.equal(read('agy/skills/cop/last'),'last')
})

test('keep-global-zotero leaves both global registrations and tool state intact', t => {
  const {put,read,run,exists} = fixture(t)
  for (const [file,data] of Object.entries(files)) put(file,data)
  run('cutover','--apply','--keep-global-zotero')
  assert.equal(read('agy/mcp_config.json'),files['agy/mcp_config.json'])
  assert.equal(read('codex/config.toml'),toml.replace('true # old','false # old'))
  assert.ok(!exists('wf/calls'))
})

test('only a confirmed scholar registration permits Zotero migration', () => {
  assert.ok(!hasTool({missing:['zotero-mcp'],inherited:['zotero-mcp']}))
  assert.ok(!hasTool({tools:[{name:'zotero-mcp',source:'codex'}]}))
  assert.ok(!hasTool({own:[{name:'zotero-mcp',enabled:false}]}))
  assert.ok(hasTool({own:[{name:'zotero-mcp'}]}))
})

test('absent scholar keeps both global Zotero registrations and reports a warning', t => {
  const {put,run,read,exists} = fixture(t)
  put('agy/mcp_config.json',files['agy/mcp_config.json'])
  put('codex/config.toml',toml)
  assert.throws(()=>run('cutover','--apply','--require-zotero-migration'),/Scholar bot absent/)
  assert.equal(read('codex/config.toml'),toml)
  for (const flag of ['--dry-run','--apply']) {
    const result = run('cutover',flag)
    assert.equal(result.zoteroMigrated,false)
    assert.match(result.warning,/Global Zotero retained/)
    assert.equal(read('agy/mcp_config.json'),files['agy/mcp_config.json'])
    assert.equal(read('codex/config.toml'),flag === '--apply' ? toml.replace('true # old','false # old') : toml)
    assert.ok(!exists('wf/calls'))
  }
})

for (const failure of ['FAIL_ADD','UNCONFIRMED']) test(failure+' leaves original configs and archives in place', t => {
  const {put,read,run,env} = fixture(t)
  for (const [file,data] of Object.entries(files)) put(file,data)
  put('agy/skills/cop/file','data')
  env[failure] = '1'
  const report = run('cutover','--apply')
  assert.equal(report.zoteroMigrated,false)
  assert.match(report.warning,/Global Zotero retained/)
  assert.throws(()=>run('cutover','--apply','--require-zotero-migration'),/exited 2|Cannot verify/)
  for (const [file,data] of Object.entries(files)) assert.equal(read(file),data)
  assert.equal(read('agy/skills/cop/file'),'data')
})

test('inherited zotero-mcp name collision migrates transactionally and restores on retry failure', t => {
  const {put,read,run,json,exists,env} = fixture(t)
  for (const [file,data] of Object.entries(files)) put(file,data)
  env.COLLIDE_GLOBAL_MCP = '1'
  env.FAIL_ADD = '1'
  const failed = run('cutover','--apply')
  assert.equal(failed.zoteroMigrated,false)
  assert.equal(read('agy/mcp_config.json'),files['agy/mcp_config.json'])
  assert.equal(read('codex/config.toml'),toml)
  assert.ok(!exists('wf/attached'))
  delete env.FAIL_ADD
  const ok = run('cutover','--apply','--require-zotero-migration')
  assert.equal(ok.zoteroMigrated,true)
  assert.ok(exists('wf/attached'))
  assert.deepEqual(json('agy/mcp_config.json'),{mcpServers:{other:{args:[]}}})
})

function interruptedRetry(t: TestContext) {
  const f = fixture(t)
  for (const [file,data] of Object.entries(files)) f.put(file,data)
  Object.assign(f.env,{COLLIDE_GLOBAL_MCP:'1',CAPTURE_RETRY:'1',FAIL_ADD:'1'})
  const {backup} = f.run('cutover','--apply')
  const interrupted = f.json('wf/interrupted')
  delete f.env.CAPTURE_RETRY
  // Replay exactly the bytes captured by the mock during the second add.
  writeFileSync(join(backup,'manifest.json'),interrupted.manifest)
  writeFileSync(join(backup,'manifest.sha256'),interrupted.seal)
  f.put('agy/mcp_config.json',interrupted.mcp)
  f.put('codex/config.toml',interrupted.toml)
  assert.notEqual(interrupted.mcp,files['agy/mcp_config.json'])
  assert.notEqual(interrupted.toml,toml)
  return f
}

for (const attached of [false,true]) test('interrupted collision retry restores globals before another add ' + attached,t => {
  const f = interruptedRetry(t)
  if (attached) f.put('wf/attached','1')
  const result = f.run('cutover','--apply')
  assert.equal(result.zoteroMigrated,false)
  assert.equal(f.read('agy/mcp_config.json'),files['agy/mcp_config.json'])
  assert.equal(f.read('codex/config.toml'),toml)
  assert.equal(f.exists('wf/attached'),false)
  assert.equal(f.calls().filter(call=>call.startsWith('bot tools add')).length,4)
})

test('interrupted collision retry refuses to overwrite newer configuration',t => {
  const f = interruptedRetry(t)
  const changed = toml + '# later user edit'
  f.put('codex/config.toml',changed)
  assert.throws(()=>f.run('cutover','--apply'),/changed|modified/i)
  assert.equal(f.read('codex/config.toml'),changed)
  assert.equal(f.calls().filter(call=>call.startsWith('bot tools add')).length,2)
})

test('TOML editing preserves unrelated tables and missing final newline', () => {
  const text = '[mcp_servers.zotero-mcp]\nurl = "x"\n[[something]]\nenabled=true'
  const updated = disableTable(text,'mcp_servers','zotero-mcp')
  assert.equal(updated,text.replace('url','enabled = false\nurl'))
  assert.equal(disableTable(updated,'mcp_servers','zotero-mcp'),updated)
  assert.equal(disableTable(text,'plugins','absent'),text)
  const example = 'help = """\n[mcp_servers.zotero-mcp]\nenabled = true\n"""\n'
  assert.equal(disableTable(example+text,'mcp_servers','zotero-mcp'),example+updated)
})

test('rollback preserves pre-existing scholar tools and rejects mismatched manifest paths before writing', t => {
  const {put,run,read,exists,path,calls} = fixture(t)
  for (const [file,data] of Object.entries(files)) put(file,data)
  put('wf/attached','1')
  const {backup} = run('cutover','--apply')
  const manifest = join(backup,'manifest.json')
  const original = readFileSync(manifest)
  const data = JSON.parse(original.toString())
  const changed = read('agy/config.json')
  const invalid = structuredClone(data)
  invalid.entries.at(-1).file = path('orca/bots/lead/MEMORY.md')
  writeFileSync(manifest,JSON.stringify(invalid))
  // Exercise destination validation independently of the outer seal.
  const seal = join(backup,'manifest.sha256')
  writeFileSync(seal,digest(readFileSync(manifest)))
  assert.throws(()=>run('rollback','--apply'),/target mismatch/)
  assert.equal(read('agy/config.json'),changed)
  writeFileSync(manifest,original)
  writeFileSync(seal,digest(original))
  run('rollback','--apply')
  assert.ok(exists('wf/attached'))
  assert.ok(calls().every(c=>!/^bot tools (add|rm)/.test(c)))
})

for (const manager of ['pnpm','npm']) test('doctor detects partial hooks and repairs missing profiles with '+manager, t => {
  const {put,command,run,calls,exists} = fixture(t)
  command(manager)
  put('dsh/install.json','{"version":"7.8.9"}')
  put('dsh/profiles/a/package.json','{}')
  put('dsh/profiles/b/profile.json','{"dshVersion":"2.3.4"}')
  put('dsh/profiles/b/node_modules/@deepseek-ai/dsh-hook-protocol/package.json','{}')
  put('orca/bots/scholar/SOUL.md','ok')
  put('wf/attached','1')
  const result = run('doctor','--fix','--dry-run')
  const get = name => result.checks.find(c=>c.name===name)
  assert.equal(get('orca agent hooks status').dsh,'partial')
  assert.ok(get('triad-workflow').ok && get('orca agent installed').ok && get('tokless').ok)
  assert.ok(get('scholar zotero-mcp').ok && !get('zotero-mcp').ok)
  assert.ok(!exists('dsh/profiles/a/node_modules'))
  const version = manager === 'npm' ? ['--dsh-version','3.4.5'] : []
  run('doctor','--fix',...version)
  run('doctor','--fix',...version)
  const installs = calls().filter(c=>/^(npm install|pnpm add) /.test(c))
  assert.equal(installs.length,2)
  assert.ok(installs[0].includes('@deepseek-ai/dsh-hook-protocol@'+(version[1] || '7.8.9')))
  assert.ok(!installs[1].includes('dsh-hook-protocol'))
  assert.ok(installs[1].includes('dsh-hooks-claude-code@'+(version[1] || '2.3.4')))
})

test('doctor requires an enabled guard and byte-identical hook files', t => {
  const {run,put,read} = fixture(t)
  const inspect = () => run('doctor').checks.find(c => c.name === 'triad-local-guard')
  const enable = (enabled: unknown) => put('agy/config.json',JSON.stringify({plugins:{'triad-local-guard':{enabled}}}))
  run('bootstrap','--apply')
  enable(true)
  assert.equal(inspect().ok,true)
  for (const enabled of [false,'true',undefined]) {
    enable(enabled)
    const check = inspect()
    assert.deepEqual([check.ok,check.enabled,check.drift],[false,false,false])
  }
  enable(true)
  for (const name of ['guard.mjs','hooks.json','plugin.json']) {
    const file = 'agy/plugins/triad-local-guard/' + name
    const original = read(file)
    put(file,original + ' ')
    const check = inspect()
    assert.deepEqual([check.ok,check.enabled,check.drift],[false,true,true])
    assert.deepEqual(check.files.filter(f => f.drift).map(f => f.name),[name])
    assert.equal(read(file),original + ' ')
    put(file,original)
  }
})

test('doctor compares template hashes without overwriting customizations', t => {
  const {put,run,read} = fixture(t)
  const lead = 'orca/bots/lead/SOUL.md'
  const skill = 'skills/orca-triad-workflow/SKILL.md'
  for (const name of ['dsh-hooks-claude-code','dsh-hook-protocol']) {
    put('dsh/profiles/local/node_modules/@deepseek-ai/' + name + '/package.json','{}')
  }
  put(lead,'custom lead')
  put('agents/' + skill,readFileSync(resolve(import.meta.dirname,'../../assets',skill)))
  const checks = run('doctor','--fix').checks
  const warning = checks.find(c => c.name === 'template bots/lead/SOUL.md')
  assert.equal(warning.ok,true)
  assert.equal(warning.drift,true)
  assert.match(warning.warning,/Template drift/)
  assert.equal(read(lead),'custom lead')
  assert.equal(checks.find(c => c.name === 'template ' + skill).drift,false)
})

test('doctor flags even disabled dsh-baton MCP entries without modifying the config',t => {
  const {put,path,read,run} = fixture(t)
  put('dsh/install.json','{"version":"7.8.9"}')
  const file = 'agy/mcp_config.json'
  const inspect = () => run('doctor').checks.find(c => c.name === 'idle dsh-baton mcp')
  assert.equal(inspect().ok,true)
  const config = '{"mcpServers":{"dsh-baton":{"disabled":true}}}'
  put(file,config)
  const issue = inspect()
  assert.equal(issue.ok,false)
  assert.equal(issue.path,path(file))
  assert.match(issue.detail,/disabled:true/)
  assert.equal(read(file),config)
  put(file,'{"mcpServers":{"other":{}}}')
  assert.equal(inspect().ok,true)
})

test('doctor statically reports missing hosts and route credentials without exposing values',t => {
  const {put,run} = fixture(t)
  put('dsh/install.json','{"version":"7.8.9"}')
  const inspect = () => run('doctor').checks
  const minimal = inspect()
  assert.ok(minimal.find(c=>c.name==='dsh acp route').skipped)
  assert.ok(minimal.find(c=>c.name==='codex host binary').ok)
  put('codex/.sandbox-bin/codex.exe','')
  put('dsh/profiles/acp/cordis.patch.yml','- id: acp\n  provider: deepseek-account')
  put('dsh/.credentials.yaml','refs:\n  DEEPSEEK_API_KEY: do-not-print')
  const report = inspect()
  assert.equal(report.find(c=>c.name==='codex host binary').ok,process.platform !== 'win32')
  assert.equal(report.find(c=>c.name==='dsh acp route').ok,false)
  assert.doesNotMatch(JSON.stringify(report),/do-not-print/)
})

test('nested arrays do not split a TOML table or duplicate enabled', () => {
  const text = '[mcp_servers.zotero-mcp]\nargs = [\n [1, 2],\n ["a]", "#["] # ]\n]\nenabled = true # keep\n[next]\nenabled = true\n'
  const updated = disableTable(text,'mcp_servers','zotero-mcp')
  assert.equal(updated,text.replace('true','false'))
  assert.equal(disableTable(updated,'mcp_servers','zotero-mcp'),updated)
})

for (const quote of ['"',"'"]) for (const count of [4,5]) {
  test('TOML nested multiline string ending with ' + quote.repeat(count) + ' preserves table boundaries', () => {
    const text = [
      '[mcp_servers.zotero-mcp]',
      'args = [',
      '  [' + quote.repeat(3) + 'value',
      '[example]',
      'enabled = true',
      'tail' + quote.repeat(count) + '], # keep',
      ']',
      'enabled = true # target',
      '[next]',
      'enabled = true'
    ].join('\r\n')
    const updated = disableTable(text,'mcp_servers','zotero-mcp')
    assert.equal(updated,text.replace('true # target','false # target'))
    assert.equal(disableTable(updated,'mcp_servers','zotero-mcp'),updated)
  })
}

test('native bot tools detail must be a remote HTTP endpoint consistent with every alias', () => {
  const url = 'https://example.invalid/mcp'
  const row = {name:'zotero-mcp',detail:url,remote:true}
  const read = (fields:object) => scholarTool({own:[{...row,...fields}]})
  assert.equal(read({})?.url,url)
  assert.equal(read({url})?.url,url)
  assert.equal(scholarTool({own:[],inherited:[row]}),undefined)
  for (const fields of [
    {remote:false},{remote:undefined},{remote:'true'},{remote:false,url},
    {detail:'node server.js'},{detail:'file:///mcp'},{detail:'http://'},
    {detail:'https://example.invalid/mcp (inactive)'},{detail:42},
    {url:url + '/replacement'},{config:{serverUrl:url + '/replacement'}}
  ]) assert.throws(()=>read(fields),/endpoint/)
})

test('tool detail must agree with endpoint aliases even without a remote flag',() => {
  const url = 'https://old.invalid/mcp'
  const read = (fields:object) => scholarTool({own:[{name:'zotero-mcp',detail:url,...fields}]})
  assert.equal(read({url})?.url,url)
  for (const fields of [{url},{config:{serverUrl:url}}]) {
    assert.throws(()=>read({...fields,detail:'https://replacement.invalid/mcp'}),/endpoint/)
    assert.throws(()=>read({...fields,detail:'node server.js'}),/endpoint/)
  }
})

test('native bot tools cutover preserves a pre-existing remote attachment',t => {
  const f = fixture(t)
  for (const [file,data] of Object.entries(files)) f.put(file,data)
  f.env.NATIVE_TOOL = '1'
  f.put('wf/attached','1')
  assert.equal(f.run('cutover','--apply').zoteroMigrated,true)
  f.run('rollback','--apply')
  assert.ok(f.exists('wf/attached'))
  assert.ok(!f.calls().some(call=>/^bot tools (add|rm)/.test(call)))
})

test('native bot tools rollback verifies the exact detail before removal',t => {
  const f = fixture(t)
  for (const [file,data] of Object.entries(files)) f.put(file,data)
  f.env.NATIVE_TOOL = '1'
  const {backup,zoteroMigrated} = f.run('cutover','--apply')
  assert.equal(zoteroMigrated,true)
  const manifest = JSON.parse(readFileSync(join(backup,'manifest.json'),'utf8'))
  assert.deepEqual(manifest.zotero,{bot:'scholar',name:'zotero-mcp',url:f.env.ZOTERO_MCP_URL,phase:'committed'})
  f.env.TOOL_URL = f.env.ZOTERO_MCP_URL + '/replacement'
  assert.throws(()=>f.run('rollback','--apply'),/replacement/)
  assert.ok(f.exists('wf/attached'))
  assert.ok(!f.calls().some(call=>call.startsWith('bot tools rm')))
  delete f.env.TOOL_URL
  f.run('rollback','--apply')
  assert.ok(!f.exists('wf/attached'))
  assert.equal(f.read('agy/mcp_config.json'),files['agy/mcp_config.json'])
})

test('native bot tools can reconcile a lost add receipt',t => {
  const f = fixture(t)
  for (const [file,data] of Object.entries(files)) f.put(file,data)
  f.env.NATIVE_TOOL = f.env.LOST_ADD = '1'
  const result = f.run('cutover','--apply')
  assert.equal(result.zoteroMigrated,false)
  assert.equal(f.exists('wf/attached'),false)
  assert.equal(f.calls().filter(call=>call.startsWith('bot tools rm')).length,1)
  assert.equal(f.read('agy/mcp_config.json'),files['agy/mcp_config.json'])
})

for (const failure of ['FAIL_VERIFY','LOST_ADD']) test('compensate a confirmed addition after ' + failure, t => {
  const f = fixture(t)
  for (const [file,data] of Object.entries(files)) f.put(file,data)
  f.env[failure] = '1'
  const result = f.run('cutover','--apply')
  assert.equal(result.zoteroMigrated,false)
  assert.equal(f.exists('wf/attached'),false)
  assert.equal(f.calls().filter(call=>call.startsWith('bot tools rm')).length,1)
  assert.equal(f.read('agy/mcp_config.json'),files['agy/mcp_config.json'])
  const manifest = JSON.parse(readFileSync(join(result.backup,'manifest.json'),'utf8'))
  assert.equal(manifest.zotero.phase,'detached')
  assert.equal(manifest.addedZotero,false)
})

for (const status of ['disabled','error']) {
  test('unhealthy pre-existing tool prevents migration without ownership transfer ' + status,t => {
    const f = fixture(t)
    for (const [file,data] of Object.entries(files)) f.put(file,data)
    f.put('wf/attached','1')
    f.env.TOOL_STATUS = status
    const result = f.run('cutover','--apply')
    assert.equal(result.zoteroMigrated,false)
    assert.equal(f.exists('wf/attached'),true)
    assert.ok(!f.calls().some(call=>/^bot tools (add|rm)/.test(call)))
    assert.equal(f.read('agy/mcp_config.json'),files['agy/mcp_config.json'])
  })

  test('unhealthy owned tool is compensated after failed verification ' + status,t => {
    const f = fixture(t)
    for (const [file,data] of Object.entries(files)) f.put(file,data)
    f.env.TOOL_STATUS = status
    const result = f.run('cutover','--apply')
    assert.equal(result.zoteroMigrated,false)
    assert.equal(f.exists('wf/attached'),false)
    assert.equal(f.calls().filter(call=>call.startsWith('bot tools rm')).length,1)
    assert.equal(f.read('agy/mcp_config.json'),files['agy/mcp_config.json'])
  })

  test('rollback never treats an unhealthy owned tool as absent ' + status,t => {
    const f = fixture(t)
    for (const [file,data] of Object.entries(files)) f.put(file,data)
    const {backup} = f.run('cutover','--apply')
    const phase = () => JSON.parse(readFileSync(join(backup,'manifest.json'),'utf8')).zotero.phase
    f.env.TOOL_STATUS = status
    f.env.TOOL_ID = 'replacement'
    assert.throws(()=>f.run('rollback','--apply'),/replacement/)
    assert.equal(phase(),'committed')
    assert.ok(!f.calls().some(call=>call.startsWith('bot tools rm')))
    delete f.env.TOOL_ID
    f.env.KEEP_TOOL = '1'
    assert.throws(()=>f.run('rollback','--apply'),/Cannot verify Zotero removal/)
    assert.equal(phase(),'removing')
    delete f.env.KEEP_TOOL
    f.run('rollback','--apply')
    assert.equal(phase(),'detached')
    assert.equal(f.exists('wf/attached'),false)
  })
}

test('rollback checks endpoint and tool ID before removing or restoring files', t => {
  const f = fixture(t)
  for (const [file,data] of Object.entries(files)) f.put(file,data)
  const {backup} = f.run('cutover','--apply')
  const manifest = JSON.parse(readFileSync(join(backup,'manifest.json'),'utf8'))
  assert.deepEqual(manifest.zotero,{bot:'scholar',name:'zotero-mcp',url:f.env.ZOTERO_MCP_URL,toolId:'original',phase:'committed'})
  f.env.TOOL_DETAIL = 'https://replacement.invalid/mcp'
  assert.throws(()=>f.run('rollback','--apply'),/endpoint/)
  assert.ok(f.exists('wf/attached'))
  assert.ok(!f.calls().some(call=>call.startsWith('bot tools rm')))
  delete f.env.TOOL_DETAIL
  for (const key of ['TOOL_URL','TOOL_ID','TOOL_OWNER']) {
    f.env[key] = 'replacement'
    assert.throws(()=>f.run('rollback','--apply'),/replacement/)
    assert.ok(f.exists('wf/attached'))
    assert.ok(!f.calls().some(call=>call.startsWith('bot tools rm')))
    delete f.env[key]
  }
})
