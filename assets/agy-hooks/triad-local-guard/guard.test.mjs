import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function run(input, limit = '') {
  const p = spawnSync(process.execPath, ['guard.mjs'], {cwd:import.meta.dirname,
    input, encoding:'utf8', env:{...process.env, TRIAD_GUARD_MAX_LINES:limit}})
  assert.equal(p.status, 0, p.stderr)
  return JSON.parse(p.stdout)
}
const check = (tool_name, tool_input, limit = '') => run(JSON.stringify({tool_name, tool_input}), limit)

test('native dispatch asks except root replies and passive management', () => {
  for (const action of 'list get status inspect wait'.split(' ')) {
    assert.deepEqual(check('manage_subagents',{Action:action}), {})
  }
  assert.deepEqual(check('send_message',{Recipient:'root'}), {})
  assert.deepEqual(check('send_message',{to:'/root'}), {})
  assert.deepEqual(check('send_message',{RecipientAgentId:'root'}), {})
  assert.deepEqual(run(JSON.stringify({
    toolCall:{name:'send_message', args:{Recipient:'conv-root'}},
    rootConversationId:'conv-root', conversationId:'conv-worker'
  })), {})
  assert.equal(run(JSON.stringify({
    toolCall:{name:'send_message', args:{Recipient:'conv-root'}},
    rootConversationId:'conv-root', conversationId:'conv-root'
  })).decision, 'force_ask')
  assert.deepEqual(run(JSON.stringify({
    toolCall:{name:'read_file', args:{Path:'foo.ts', StartLine:1, EndLine:10}}
  })), {})
  assert.equal(check('send_message',{to:'peer',Recipient:'root'}).decision,'force_ask')
  assert.deepEqual(check('other',{}), {})
  for (const tool of ['invoke_subagent','manage_subagents','send_message']) {
    const result = check(tool,{Action:'resume',Recipient:'peer'})
    assert.equal(result.decision,'force_ask')
    assert.match(result.reason,/orca-wf/)
  }
})

test('management mutations ask and malformed actions fail closed', () => {
  for (const action of ['kill','kill_all','delete','terminate','stop','cancel','close','DELETE']) {
    assert.equal(check('manage_subagents',{action}).decision,'force_ask',action)
  }
  assert.equal(check('manage_subagents',{Action:'list',action:'delete'}).decision,'force_ask')
  assert.deepEqual(check('manage_subagents',{action:'status'}),{})
  for (const input of [{},{Action:0},{action:{}},{Action:[]},{action:''},{Action:'  '},{Action:null,action:'list'}]) {
    assert.equal(check('manage_subagents',input).decision,'deny')
  }
})

test('malformed events fail closed', () => {
  for (const input of ['','{','null','[]','{}','{"tool_name":"send_message","tool_input":[]}']) {
    assert.equal(run(input).decision,'deny')
  }
})

test('blind code reads respect line limits, ranges, extension and existence', t => {
  const dir = mkdtempSync(join(import.meta.dirname,'guard-'))
  t.after(() => rmSync(dir,{recursive:true}))
  const Path = join(dir,'文件.TSX')
  const read = (opts = {}, limit = '') => check('read_file',{Path,...opts},limit)
  assert.deepEqual(read(),{})
  writeFileSync(Path,'a\r\n'.repeat(200))
  assert.deepEqual(read(),{})
  assert.equal(read({},'199').decision,'force_ask')
  writeFileSync(Path,'a\n'.repeat(200)+'last')
  assert.match(read().reason,/tokless skeleton.*tokless slice/)
  assert.deepEqual(read({StartLine:2}),{})
  assert.deepEqual(read({EndLine:3}),{})
  for (const opts of [{StartLine:1},{StartLine:1,EndLine:201},{EndLine:99999},{StartLine:5,EndLine:206}]) {
    assert.equal(read(opts).decision,'force_ask')
  }
  assert.deepEqual(read({StartLine:2,EndLine:201}),{})
  writeFileSync(Path,'a\n'.repeat(202))
  assert.equal(read({StartLine:2}).decision,'force_ask')
  writeFileSync(Path+'.md','a\n'.repeat(201))
  assert.deepEqual(read({Path:Path+'.md'}),{})
})
