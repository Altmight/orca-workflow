import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { presetProfile } from '../../plugin/src/collaboration.ts'

test('bundled guarded applies recheck all target aliases after the last host read', t => {
  const cwd = mkdtempSync(join(import.meta.dirname,'guarded bot '))
  t.after(() => rmSync(cwd,{recursive:true,force:true,maxRetries:3}))
  const cli = resolve(import.meta.dirname,'../../plugin/bundled/cli/bin/orca-wf.mjs')
  const env = {...process.env, HOME:cwd, USERPROFILE:cwd, ORCA_WF_HOME:cwd, ORCA_CLI_COMMAND:process.execPath}
  const lead = join(cwd,'.orca','bots','lead'), scholar = join(cwd,'.orca','bots','scholar')
  const other = join(cwd,'other','.orca','bots','lead')
  const paths = {lead,opaque:lead, ['folder::'+lead]:lead,scholar}
  writeFileSync(join(cwd,'agent'),[
    "const rows = process.argv[2] === 'models' ? [{agent:'antigravity',models:[{id:'m'}]}] : [{id:'antigravity'}]",
    "console.log(JSON.stringify({ok:true,result:rows}))"
  ].join('\n'))
  writeFileSync(join(cwd,'bot'),[
    "import fs from 'node:fs'",
    "const op = process.argv[2]",
    "fs.appendFileSync('operations',op+'\\n')",
    "if (op === 'list') fs.copyFileSync('next.json','runtime-config.json')",
    "console.log(JSON.stringify({ok:true,result:[{name:'lead',agent:'codex'}]}))"
  ].join('\n'))
  const config = (workspacePaths:Record<string,string>) => JSON.stringify({workspacePaths,leadBotMode:'team',
    collaboration:{version:1,global:presetProfile('team'),workspaces:{}}})
  for (const next of [
    {...paths,opaque:scholar}, {...paths,['folder::'+lead]:scholar}, {...paths,['folder::'+lead]:other},
    {...paths,second:other}, {...paths,['bot:lead']:scholar}, {...paths,[lead]:scholar},
    {lead,scholar}
  ]) for (const flags of [[],['--leader-options']]) {
    writeFileSync(join(cwd,'runtime-config.json'),config(paths))
    writeFileSync(join(cwd,'next.json'),config(next))
    writeFileSync(join(cwd,'operations'),'')
    assert.throws(() => execFileSync(process.execPath,[cli,'sync-orca','--bot','lead','--apply',
      '--expected-current','codex','--expected-desired','antigravity',...flags,'--json'],
    {cwd,env,encoding:'utf8',stdio:'pipe'}),{stdout:/Stale sync-orca preview/})
    assert.equal(readFileSync(join(cwd,'operations'),'utf8'),'list\n')
  }
})

test('copied plugin resolves and runs its own JS CLI with only a fake host', t => {
  const cwd = mkdtempSync(join(tmpdir(),'triad plugin '))
  t.after(() => rmSync(cwd,{recursive:true,force:true,maxRetries:3}))
  const plugin = join(cwd,'plugin')
  cpSync(resolve(import.meta.dirname,'../../plugin'),plugin,{recursive:true})
  const env = {...process.env, HOME:cwd, USERPROFILE:cwd, ORCA_WF_HOME:join(cwd,'home'),
    ORCA_WF_CLI:'', ORCA_CLI_COMMAND:process.execPath, ORCA_WF_NODE:process.execPath}
  assert.equal(existsSync(join(cwd,'cli')),false)
  assert.equal(existsSync(join(env.ORCA_WF_HOME,'bin')),false)
  const cli = join(plugin,'bundled/cli/bin/orca-wf.mjs')
  const run = (...args: string[]) => execFileSync(process.execPath,args,{cwd,env,encoding:'utf8'})
  writeFileSync(join(cwd,'agent'), [
    "const rows = process.argv[2] === 'models' ? [{agent:'codex',models:[{id:'fake'}]}] : [{id:'codex',default:true}]",
    'console.log(JSON.stringify({ok:true,result:rows}))'
  ].join('\n'))
  writeFileSync(join(cwd,'bot'),"console.log(JSON.stringify({ok:true,result:[{name:'lead',agent:'codex'}]}))")
  assert.match(run(cli,'--help'),/orca-wf/)
  assert.match(run(cli,'status','--tree','--bot','lead'),/├─ dev .*RW/)
  assert.equal(JSON.parse(run(cli,'status','--tree','--json')).hierarchy.view,'blueprint')
  assert.ok(JSON.parse(run(cli,'recipes','--cwd','.','--json')).recipes.length)
  assert.equal(JSON.parse(run(cli,'models','--json')).agents.codex.models[0].id,'fake')
  assert.equal(JSON.parse(run(cli,'sync-orca','--json')).dryRun,true)
  const module = pathToFileURL(join(plugin,'src/actions.ts')).href
  const output = run('--input-type=module','-e',[
    'import {resolveCliScript, runCli} from ' + JSON.stringify(module),
    "const models = await runCli({action:'probe-models'})",
    "const preview = await runCli({action:'sync-orca'})",
    'console.log(JSON.stringify([resolveCliScript(),models.agents.codex.models[0].id,preview.dryRun]))'
  ].join('\n'))
  assert.deepEqual(JSON.parse(output),[cli,'fake',true])

  // Go through both JSON boundaries. The sidebar disables CLI retries and
  // needs the row diagnostic to decide which agent to request a second time.
  writeFileSync(join(cwd,'agent'), [
    "const args = process.argv.slice(2,process.argv.indexOf('--environment'))",
    "require('node:fs').appendFileSync('calls',args.join(' ') + '\\n')",
    "const rows = args.includes('--agent') ? [{agent:'antigravity',models:[{id:'recovered'}]}] : [",
    "  {agent:'antigravity',error:{code:'ECONNRESET'}},",
    "  {agent:'codex',models:[{id:'healthy'}]},",
    "  {agent:'dsh',error:{code:'permission_denied',cause:{code:'EPIPE'},stdout:'hidden'}}]",
    "console.log(JSON.stringify({ok:true,result:rows}))"
  ].join('\n'))
  const repaired = run('--input-type=module','-e',[
    'import {runCli} from ' + JSON.stringify(module),
    'import {repairModelRows} from ' + JSON.stringify(pathToFileURL(join(plugin,'src/models.ts')).href),
    "const request = {action:'probe-models',workspace:'project'}",
    "const initial = await runCli(request)",
    "const {agents} = await repairModelRows(initial,agent => runCli({...request,agent}))",
    "console.log(JSON.stringify([agents.antigravity.models[0]?.id,agents.codex.models[0].id,agents.dsh.error]))"
  ].join('\n'))
  assert.deepEqual(JSON.parse(repaired),['recovered','healthy','permission_denied\nEPIPE'])

  // A flag rejection paired with a value error must not select a global model.
  writeFileSync(join(cwd,'agent'), [
    "require('node:fs').appendFileSync('calls',process.argv.slice(2,process.argv.indexOf('--environment')).join(' ') + '\\n')",
    "console.error('option --agent requires an argument')",
    "console.log(JSON.stringify({ok:false,error:{code:'invalid_argument',message:'unknown option --worktree'}}))",
    "process.exitCode = 1"
  ].join('\n'))
  assert.throws(() => run(cli,'models','--workspace','project','--json'), {stdout:/requires an argument/})
  assert.deepEqual(readFileSync(join(cwd,'calls'),'utf8').trim().split('\n'),[
    'models --worktree path:project', 'models --agent antigravity --worktree path:project',
    'models --worktree path:project'
  ])
})
