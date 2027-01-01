import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateHandoff } from '../src/handoff.ts'
import { execute } from '../src/commands.ts'

const privacy = {no_manuscript_text:true,no_zotero_data:true,synthetic_repro_only:true}
const brief = {
  handoff_type:'tooling_fix',target_component:'cli/src/parser.ts',trigger_stage:'import',
  problem_summary:'The parser drops zero.',minimal_repro:'synthetic: parse a generated row with count 0',
  domain_constraints:'Keep null distinct.',acceptance_criteria:'The output retains zero.',
  non_goals:'No format migration.',privacy_attestation:privacy
}
const result = {item:67,verification_results:'node --test test/zero.ts exit 0',
  change_scope:'cli/src/parser.ts and test/zero.ts',residual_risks:'Only integer rows checked.'}
const check = (payload: unknown) => validateHandoff(JSON.stringify(payload),'check')

test('handoff rejects private keys, Chinese manuscript text and contradictory provenance without echoing input',() => {
  const safeError = (error:Error) => !/canary/.test(error.message)
  for (const marker of ['PRIVATE_KEY=canary','"privateKey": "canary"','-----BEGIN OPENSSH PRIVATE KEY----- canary',
    '论文正文：canary','论文初稿 canary','https://example.invalid/x?sig=canary']) {
    assert.throws(()=>check({...brief,domain_constraints:marker}),safeError)
    assert.throws(()=>validateHandoff(JSON.stringify({...result,residual_risks:marker}),'result','67'),safeError)
  }
  for (const input of ['not synthetic','non-synthetic input','not a synthetic fixture','real production data',
    'real user records','use the original dataset','真实输入','非合成数据','不是合成样例']) {
    assert.throws(()=>check({...brief,minimal_repro:'synthetic: ' + input + ' canary'}),safeError)
  }
  assert.ok(check({...brief,minimal_repro:'synthetic: generate two rows with real numbers'}).ok)
  assert.throws(()=>validateHandoff(JSON.stringify(brief),'check','canary'),safeError)
})

test('handoff requires integer exit tokens throughout a result',() => {
  const verify = (verification_results:string) => validateHandoff(JSON.stringify({...result,verification_results}),'result','67')
  for (const invalid of ['exit 0.5','exit code 12.34','exit 0e2','exit ０．５','exit 0, then exit 1.5','exit 0x1']) {
    assert.throws(()=>verify('node --test ' + invalid))
  }
  assert.ok(verify('node --test exit 7, fixed fixture exit code 0.').ok)
})

test('handoff rejects an exit without an identified check',() => {
  const verify = (verification_results:string) => validateHandoff(JSON.stringify({...result,verification_results}),'result','67')
  for (const invalid of ['exit 0',' EXIT code 1.','(exit 0)','exit 7, exit 0','exit 0 then node --test',
    'exit 0, npm test exit 1','... exit 2','0 exit 7','npm test exit 1; exit code 0']) {
    assert.throws(()=>verify(invalid),/check and exit code/)
  }
  assert.ok(verify('npm test exit 1; npm test exit 0').humanReviewRequired)
  assert.ok(verify('单元测试 exit 0').ok)
})

test('the anonymous brief requires all nine fields, literal attestations and a synthetic fixture',() => {
  assert.ok(check(brief).humanReviewRequired)
  for (const name of Object.keys(brief)) {
    for (const value of [undefined,' ',{},['unexpected'],false]) assert.throws(()=>check({...brief,[name]:value}))
  }
  for (const name of Object.keys(privacy)) {
    for (const value of [undefined,false,1,'true']) assert.throws(()=>check({...brief,privacy_attestation:{...privacy,[name]:value}}))
  }
  for (const minimal_repro of ['use real data','synthetic:  ','synthetic: use real data']) assert.throws(()=>check({...brief,minimal_repro}))
  const duplicate = JSON.stringify(brief).replace('"no_zotero_data":true','"no_zotero_dat\\u0061":false,"no_zotero_data":true')
  assert.throws(()=>validateHandoff(duplicate,'check'),/Duplicate/)
  assert.throws(()=>check({...brief,privacy_attestation:{...privacy,source:'hidden'}}))
  assert.throws(()=>check({...brief,extra:'hidden'}))
})

test('relative targets and actual text are checked even under true attestations',() => {
  for (const target_component of ['C:/repo/x','C:repo','/src/test','../test','a/..','x/../y','./x','a//b',
    'src\\..\\x','a/%2e%2e/x','~/.ssh/config','\\\\server\\share','//server/x','x:y','src/.env','src/.. /x']) {
    assert.throws(()=>check({...brief,target_component}))
  }
  for (const marker of ['Zotero://select/library/items/ABCD1234','itemKey=XY123','library_id 10','DOI 10.5555/example',
    'D:\\local\\draft.txt','/opt/fixture','/Users/demo/x','\\\\host\\share','file:///tmp/x','~/data','%USERPROFILE%','%2Fhome',
    '$HOME/foo','token=fixture','Authorization: Bearer fixture','sk-abcdef1234','person@example.org','unpublished results',
    'manuscript text','private draft','文献库','私稿','未公开结果','Zot\u200bero','Ｚｏｔｅｒｏ']) {
    for (const name of ['trigger_stage','problem_summary','minimal_repro','domain_constraints','acceptance_criteria','non_goals']) {
      assert.throws(()=>check({...brief,[name]:'synthetic: ' + marker}))
    }
  }
})

test('same-item return requires verification, scope and risks and checks all three for leaks',() => {
  const verify = (data: unknown,item='67') => validateHandoff(JSON.stringify(data),'result',item)
  assert.equal(verify(result).item,'67')
  assert.ok(verify({...result,verification_results:'not run: environment unavailable'}).ok)
  for (const item of ['68','-1','0','067']) assert.throws(()=>verify(result,item))
  for (const name of Object.keys(result)) {
    assert.throws(()=>verify({...result,[name]:undefined}))
    assert.throws(()=>verify({...result,[name]:'exit 0 at /Users/demo/file'}))
  }
  assert.throws(()=>verify({...result,verification_results:'all good'}))
  assert.throws(()=>verify({...result,extra:'data'}))
})

test('both shared workflow examples work through the standalone bundle',() => {
  const template = readFileSync(join(import.meta.dirname,'../../assets/skills/orca-triad-workflow/SKILL.md'),'utf8')
  const samples = [...template.matchAll(/\x60{3}json\r?\n([\s\S]*?)\r?\n\x60{3}/g)]
  assert.equal(samples.length,2)
  for (const [i,args] of [['check'],['result','--item','67']].entries()) {
    const run = spawnSync(process.execPath,[join(import.meta.dirname,'../../plugin/bundled/cli/bin/orca-wf.mjs'),
      'handoff',...args,'--file','-','--json'],{input:samples[i][1],encoding:'utf8',env:{...process.env,ORCA_CLI_COMMAND:'no-real-orca'}})
    assert.equal(run.status,0,run.stdout)
    assert.equal(JSON.parse(run.stdout).humanReviewRequired,true)
  }
})

test('CLI checks files and stdin locally and never echoes sensitive fields, malformed data or paths',t => {
  const root = mkdtempSync(join(import.meta.dirname,'fixture-brief-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file = join(root,'brief.json')
  const never = ():never => assert.fail('No Orca calls allowed')
  writeFileSync(file,JSON.stringify(brief))
  assert.ok('humanReviewRequired' in execute(['handoff','check','--file',file],never,{},never))
  assert.throws(()=>execute(['handoff','check','--item','67','--file',file],never,{},never))
  const home = join(root,'no-state')
  const cli = (input:string,...args:string[]) => spawnSync(process.execPath,
    [join(import.meta.dirname,'../bin/orca-wf.mjs'),'handoff',...args,'--json'],{
      encoding:'utf8',input,env:{...process.env,ORCA_CLI_COMMAND:'no-real-orca',ORCA_WF_HOME:home}
    })
  const good = cli(JSON.stringify(result),'result','--item','67','--file','-')
  assert.equal(good.status,0,good.stdout)
  assert.equal(JSON.parse(good.stdout).humanReviewRequired,true)
  assert.doesNotMatch(good.stdout,/parser\.ts/)
  const invalidOption = cli('{}','check','--PRIVATE_KEY=canary')
  assert.equal(invalidOption.status,1)
  assert.doesNotMatch(invalidOption.stdout+invalidOption.stderr,/canary/)
  for (const input of ['{canary',JSON.stringify({...brief,canary:1}),JSON.stringify({...brief,problem_summary:'token=canary'}),
    JSON.stringify({...brief,problem_summary:'PRIVATE_KEY=canary'}),
    'canary'.repeat(3000),'']) {
    const bad = cli(input,'check','--file',input ? '-' : join(root,'canary'))
    assert.equal(bad.status,1)
    assert.doesNotMatch(bad.stdout+bad.stderr,/canary/)
  }
  assert.equal(existsSync(home),false)
})
