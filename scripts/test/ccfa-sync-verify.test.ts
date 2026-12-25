import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'

const family = [
  "def check_skills(errors): return ['ccf-a']",
  'def check_registry(names,errors): assert names == ["ccf-a"]',
  'def check_text_encodings(errors): assert ROOT.name == "ccf-a"',
  ...['venue_guides','resources_and_scripts','encoding_regressions','prose_regressions','review_regressions',
    'artifact_regressions','path_privacy_regressions','markdown_link_regressions'].map(name=>'def check_'+name+'(errors): pass')
].join('\n')

function fixture(t:TestContext) {
  const root = mkdtempSync(join(import.meta.dirname,'ccfa fixture-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const path = (file:string) => join(root,file)
  const put = (file:string,data:string|Buffer) => {
    mkdirSync(dirname(path(file)),{recursive:true})
    writeFileSync(path(file),data)
  }
  for (const side of ['agy','codex']) {
    put(side+'/ccf-a/SKILL.md','[local](page.md)')
    put(side+'/ccf-a/page.md','你好')
    put(side+'/ccf-common/scripts/check_path_privacy.py','print("0 findings")')
    put(side+'/ccf-common/scripts/check_v04.py',family)
  }
  function run(...args:string[]) {
    const r = spawnSync(process.execPath,[join(import.meta.dirname,'../ccfa-sync-verify.mjs'),
      '--agy-root',path('agy'),'--codex-root',path('codex'),'--json',...args],
      {cwd:root,encoding:'utf8',env:{...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:root,GEMINI_CONFIG_DIR:root}})
    assert.ok(r.stdout,r.stderr)
    const report = JSON.parse(r.stdout)
    assert.equal(r.status,report.ok ? 0 : 1)
    return report
  }
  return {path,put,run}
}

test('check mode is read-only, then atomic sync copies selected bytes only and supports reverse direction',t => {
  const {path,put,run} = fixture(t)
  const bytes = Buffer.from([255,0,13,10,254])
  put('agy/ccf-a/data.bin',bytes)
  put('agy/ccf-b/SKILL.md','b')
  put('agy/other/file','leave me')
  const check = run('--skill','ccf-a')
  assert.equal(check.ok,false)
  assert.equal(check.synced,0)
  assert.ok(!existsSync(path('codex/ccf-a/data.bin')))
  const result = run('--sync','--skill','ccf-a')
  assert.ok(result.ok,JSON.stringify(result))
  assert.equal(result.synced,1)
  assert.equal(Object.keys(result.suites).length,5)
  assert.equal(Object.keys(result.contractDraft).length,6)
  assert.ok(result.suites.quick_validate.skipped)
  assert.deepEqual(readFileSync(path('codex/ccf-a/data.bin')),bytes)
  assert.ok(!existsSync(path('codex/ccf-b')) && !existsSync(path('codex/other')))
  assert.deepEqual(readdirSync(path('codex/ccf-a')).sort(),['SKILL.md','data.bin','page.md'])
  put('codex/ccf-a/page.md','reverse')
  const reverse = run('--from','codex','--sync','--skill','ccf-a','--skill','ccf-common')
  assert.ok(reverse.ok)
  assert.equal(readFileSync(path('agy/ccf-a/page.md'),'utf8'),'reverse')
  assert.ok(!existsSync(path('agy/ccf-common/scripts/__pycache__')))
})

test('check and sync reject wrong-case and missing source skills before copying',t => {
  const {path,put,run} = fixture(t)
  put('agy/ccf-paper-writer/SKILL.md','writer')
  put('agy/ccf-a/new.md','pending')
  for (const mode of [[],['--sync']]) {
    const report = run(...mode,'--skill','ccf-Paper-Writer')
    assert.equal(report.ok,false)
    assert.equal(report.error,'Skill name case mismatch: "ccf-Paper-Writer" (expected "ccf-paper-writer")')
    const missing = run(...mode,'--skill','ccf-a','--skill','ccf-missing')
    assert.equal(missing.ok,false)
    assert.match(missing.error,/Missing source: ccf-missing/)
  }
  assert.ok(!existsSync(path('codex/ccf-paper-writer')))
  assert.ok(!existsSync(path('codex/ccf-a/new.md')))
})

test('empty source skills fail byte identity even alongside populated skills and block sync',t => {
  const {path,put,run} = fixture(t)
  for (const side of ['agy','codex']) mkdirSync(path(side+'/ccf-empty'))
  put('agy/ccf-a/new.md','pending')
  for (const args of [[],['--sync','--skill','ccf-a']]) {
    const report = run('--skill','ccf-empty',...args)
    assert.equal(report.ok,false)
    assert.equal(report.synced,0)
    const identity = report.suites.byte_identity_and_encoding
    assert.equal(identity.ok,false)
    assert.match(identity.issues.join('\n'),/ccf-empty/)
  }
  assert.ok(!existsSync(path('codex/ccf-a/new.md')))
})

test('protected differences fail identity but never overwrite registries or receipts',t => {
  const {path,put,run} = fixture(t)
  for (const file of ['source-registry.yaml','.ccfa-release-receipt.json']) {
    put('agy/ccf-a/'+file,'new')
    put('codex/ccf-a/'+file,'original')
  }
  const report = run('--sync')
  assert.equal(report.ok,false)
  assert.equal(report.synced,0)
  assert.equal(report.suites.byte_identity_and_encoding.errors,2)
  for (const file of ['source-registry.yaml','.ccfa-release-receipt.json']) {
    assert.equal(readFileSync(path('codex/ccf-a/'+file),'utf8'),'original')
  }
})

test('sync rejects traversal and source or destination junctions before writing',t => {
  const {path,put,run} = fixture(t)
  for (const name of ['other','ccf-a/../other','ccf-a\\..\\other']) {
    assert.equal(run('--sync','--skill',name).ok,false)
  }
  put('outside/file','original')
  put('agy/ccf-a/sub/file','new')
  symlinkSync(path('outside'),path('codex/ccf-a/sub'),'junction')
  assert.match(run('--sync').error,/junction/)
  assert.equal(readFileSync(path('outside/file'),'utf8'),'original')
  symlinkSync(path('outside'),path('agy/ccf-a/alias'),'junction')
  assert.match(run('--sync').error,/alias/)
})

test('exemplar PDF placeholders are optional, ordinary document links remain required',t => {
  const {put,run} = fixture(t)
  for (const side of ['agy','codex']) put(side+'/ccf-a/references/exemplars/index.md','[pack](missing.pdf)')
  assert.ok(run().ok)
  assert.equal(run('--all-links').suites.check_markdown_links.errors,2)
  put('agy/ccf-a/references/exemplars/index.md','[docs](missing.md)')
  assert.equal(run().suites.check_markdown_links.errors,1)
})

test('only exemplar links to repository docs are optional by default',t => {
  const {put,run} = fixture(t)
  const file = 'ccf-a/references/exemplars/index.md'
  const docs = '[profiles](../../../docs/INSTALLATION_MATRIX.md#lean)'
  for (const side of ['agy','codex']) put(side+'/'+file,docs)
  assert.ok(run().ok)
  assert.equal(run('--all-links').suites.check_markdown_links.errors,2)
  put('agy/'+file,[docs,'[local](../../docs/local.md)','[other](../../../docs-other/x.md)',
    '[escape](../../../docs/../missing.md)','[outside](../../../../docs/missing.md)'].join('\n'))
  put('codex/ccf-a/page.md','[non-exemplar](../docs/INSTALLATION_MATRIX.md)')
  assert.equal(run().suites.check_markdown_links.errors,5)
})

test('UTF-8, BOM, optional templates and each Python suite report failures on either root',t => {
  const {put,run} = fixture(t)
  for (const side of ['agy','codex']) put(side+'/ccf-latex-templates/legacy.md',Buffer.from([255]))
  assert.ok(run().ok)
  assert.equal(run('--strict-templates').suites.byte_identity_and_encoding.errors,2)
  put('codex/ccf-a/page.md','\uFEFFbad')
  put('agy/ccf-common/scripts/check_v04.py',family + '\ndef check_review_regressions(errors): errors.append("bad review")')
  put('codex/ccf-common/scripts/check_path_privacy.py','print("1 findings")')
  put('codex/.system/skill-creator/scripts/quick_validate.py','import sys\nsys.exit(int("agy" in sys.argv[1]))')
  const report = run('--skill','ccf-a')
  assert.equal(report.ok,false)
  for (const name of ['byte_identity_and_encoding','check_v04_skills','check_path_privacy','quick_validate']) {
    assert.equal(report.suites[name].ok,false,name)
  }
})
