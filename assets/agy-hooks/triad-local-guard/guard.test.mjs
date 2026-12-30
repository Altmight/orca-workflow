import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const malformed = {decision:'deny',reason:'Malformed tool input'}
const child = {rootConversationId:'conv-root',conversationId:'conv-worker'}
const run = (input, limit = '', env = {}) => {
  const p = spawnSync(process.execPath, ['guard.mjs'], {cwd:import.meta.dirname,
    input, encoding:'utf8', env:{...process.env, TRIAD_GUARD_MAX_LINES:limit,
      ORCA_WF_HOME:join(import.meta.dirname,'absent-home'), TRIAD_WF_INTERNAL_SUBAGENTS:'',
      TRIAD_WF_WORKSPACE:'', ORCA_BOT_NAME:'', ...env}})
  assert.equal(p.status, 0, p.stderr)
  return JSON.parse(p.stdout)
}
const check = (tool_name, tool_input, limit = '') => run(JSON.stringify({tool_name, tool_input}), limit)
const call = (env, name, args, context = {}) => run(JSON.stringify({toolCall:{name,args}, ...context}), '', env)

test('pre-tool matcher includes every guarded tool', () => {
  const matcher = new RegExp(JSON.parse(readFileSync(join(import.meta.dirname,'hooks.json'))).hooks.PreToolUse[0].matcher)
  for (const tool of ['invoke_subagent','define_subagent','run_workflow','swarm','manage_subagents','send_message','read_file']) {
    assert.ok(matcher.test(tool))
    assert.ok(!matcher.test(tool + '_other'))
  }
  assert.deepEqual(check('other',{}),{})
})

for (const [mode,decision] of [['deny','deny'],['ask','force_ask'],['allow',undefined]]) {
  test(mode + ' gates native delegation, management mutations and peer messages', () => {
    const env = {TRIAD_WF_INTERNAL_SUBAGENTS:mode}
    const gated = (name,args,event) => {
      const result = call(env,name,args,event)
      if (!decision) return assert.deepEqual(result,{})
      assert.equal(result.decision,decision,name)
      assert.ok(result.reason.includes('internalSubagents=' + mode))
      assert.match(result.reason,/image-generator.*orca-wf dispatch/)
    }
    for (const TypeName of ['self','research','custom','image-generator-extra']) gated('invoke_subagent',{TypeName})
    gated('invoke_subagent',{TypeName:'image-generator',typeName:'self'})
    for (const field of ['TypeName','typeName','type_name']) {
      assert.deepEqual(call(env,'invoke_subagent',{[field]:' IMAGE-Generator '}),{})
    }
    gated('define_subagent',{Name:'image-generator'})
    gated('run_workflow',{})
    gated('swarm',{})
    for (const action of ['list','get','status','inspect','wait']) assert.deepEqual(call(env,'manage_subagents',{action}),{})
    for (const Action of ['kill','kill_all','resume','DELETE']) gated('manage_subagents',{Action})
    gated('manage_subagents',{Action:'list',action:'delete'})
    for (const Recipient of ['root','/root','conv-root']) {
      assert.deepEqual(call(env,'send_message',{Recipient},child),{})
      gated('send_message',{Recipient},{...child,conversationId:'conv-root'})
    }
    gated('send_message',{to:'root'})
    gated('send_message',{to:'peer',RecipientAgentId:'root'},child)
  })
}

test('malformed events and args always fail closed, including under allow', () => {
  const env = {TRIAD_WF_INTERNAL_SUBAGENTS:'allow'}
  assert.deepEqual(run(JSON.stringify({toolCall:{name:'swarm',args:null},args:{}}),'',env),malformed)
  assert.deepEqual(run(JSON.stringify({tool_name:'swarm',tool_input:null,args:{}}),'',env),malformed)
  for (const input of ['','{','null','[]','{}','{"tool_name":"send_message","tool_input":[]}']) {
    assert.deepEqual(run(input,'',env),malformed)
  }
  for (const name of ['invoke_subagent','define_subagent','run_workflow','swarm','manage_subagents','send_message','read_file']) {
    for (const args of [undefined,null,[],'{}']) assert.deepEqual(call(env,name,args),malformed)
  }
  for (const [name,key] of [['invoke_subagent','TypeName'],['manage_subagents','Action'],['send_message','Recipient']]) {
    for (const value of [undefined,null,[],{},1,'','  ']) assert.deepEqual(call(env,name,{[key]:value}),malformed)
  }
  assert.deepEqual(call(env,'manage_subagents',{Action:null,action:'list'}),malformed)
  assert.deepEqual(call(env,'send_message',{to:1,Recipient:'root'},child),malformed)
})

test('live workspace, alias, launch ID, bot and global precedence with no restart', t => {
  const home = mkdtempSync(join(import.meta.dirname,'policy-'))
  t.after(() => rmSync(home,{recursive:true}))
  const env = {HOME:home,USERPROFILE:home,ORCA_WF_HOME:home,TRIAD_WF_INTERNAL_SUBAGENTS:'allow'}
  const file = join(home,'runtime-config.json')
  const invoke = (cwd,extra) => call({...env,...extra},'invoke_subagent',{TypeName:'research'},{cwd}).decision
  assert.equal(invoke(),undefined)
  assert.equal(invoke(null,{TRIAD_WF_INTERNAL_SUBAGENTS:'yes'}),'deny')
  const key = path => process.platform === 'win32' ? path.toLowerCase() : path
  const path = key(home)
  const profile = internalSubagents => ({enabled:false,internalSubagents})
  const workspaces = {[path]:profile('ask'), launch:profile('allow'), alias:profile('ask'),
    [key(join(home,'.orca','bots','lead'))]:profile('ask'), scholar:profile('allow')}
  const config = {workspacePaths:{project:path,alias:join(home,'other')},collaboration:{global:profile('deny'),workspaces}}
  const save = () => writeFileSync(file,JSON.stringify(config))
  save()
  const launch = {TRIAD_WF_WORKSPACE:'launch',ORCA_BOT_NAME:'lead'}
  assert.equal(invoke(home,launch),'force_ask')
  assert.equal(invoke('project'),'force_ask')
  assert.equal(invoke(join(home,'other')),'force_ask')
  assert.equal(invoke('unknown',launch),undefined)
  assert.equal(invoke('unknown',{ORCA_BOT_NAME:'lead'}),'force_ask')
  assert.equal(invoke('unknown',{ORCA_BOT_NAME:'scholar'}),undefined)
  assert.equal(invoke('unknown'),'deny')
  config.collaboration.global = profile('allow')
  for (const value of ['allow','deny',undefined,'yes',true,123]) {
    workspaces[path] = profile(value)
    save()
    assert.equal(invoke(home),value === 'allow' ? undefined : 'deny')
    assert.equal(invoke('unknown'),undefined)
  }
  for (const value of [undefined,'ALLOW',false]) {
    config.collaboration.global = profile(value)
    save()
    assert.equal(invoke('unknown'),'deny')
  }
  for (const data of ['{','null','{}','[]']) {
    writeFileSync(file,data)
    assert.equal(invoke(home),'deny')
  }
  rmSync(file)
  mkdirSync(file)
  assert.equal(invoke(home),'deny')
  mkdirSync(join(home,'.orca-workflow'))
  writeFileSync(join(home,'.orca-workflow','runtime-config.json'),JSON.stringify({collaboration:{global:profile('ask')}}))
  assert.equal(invoke(home,{ORCA_WF_HOME:''}),'force_ask')
})

test('guard resolves unmapped physical bot homes, legacy bot aliases and mapped workspace IDs with canonical precedence', t => {
  const home = mkdtempSync(join(import.meta.dirname,'parity-'))
  t.after(() => rmSync(home,{recursive:true}))
  const env = {HOME:home,USERPROFILE:home,ORCA_WF_HOME:home}
  const file = join(home,'runtime-config.json')
  const key = path => process.platform === 'win32' ? path.toLowerCase() : path
  const profile = internalSubagents => ({enabled:true,internalSubagents})
  const swarm = (cwd,extra = {}) => call({...env,...extra},'swarm',{},{cwd}).decision
  const leadHome = key(join(home,'.orca','bots','lead'))
  const repo = key(join(home,'repo'))

  // Unmapped physical bot home queried directly or via ORCA_BOT_NAME
  writeFileSync(file,JSON.stringify({workspacePaths:{},collaboration:{global:profile('deny'),workspaces:{[leadHome]:profile('allow')}}}))
  assert.equal(swarm(leadHome),undefined)
  assert.equal(swarm('unrelated',{ORCA_BOT_NAME:'lead'}),undefined)

  // Legacy bot:lead override queried from physical bot home even without ORCA_BOT_NAME
  writeFileSync(file,JSON.stringify({workspacePaths:{},collaboration:{global:profile('deny'),workspaces:{'bot:lead':profile('allow')}}}))
  assert.equal(swarm(leadHome),undefined)

  // Mapped workspacePaths.lead beats stale bot:lead even from unrelated cwd
  const customLead = key(join(home,'custom-lead'))
  writeFileSync(file,JSON.stringify({
    workspacePaths:{lead:customLead},
    collaboration:{global:profile('deny'),workspaces:{'bot:lead':profile('allow'),[customLead]:profile('ask')}}
  }))
  assert.equal(swarm('unrelated',{ORCA_BOT_NAME:'lead'}),'force_ask')
  assert.equal(swarm(customLead),'force_ask')

  // Mapped workspace ID queried by physical path; canonical physical key wins over stale ID
  const id = 'identity:wt2:guard-parity'
  writeFileSync(file,JSON.stringify({
    workspacePaths:{[id]:repo},
    collaboration:{global:profile('deny'),workspaces:{[id]:profile('allow')}}
  }))
  assert.equal(swarm(repo),undefined)
  writeFileSync(file,JSON.stringify({
    workspacePaths:{[id]:repo},
    collaboration:{global:profile('deny'),workspaces:{[id]:profile('allow'),[repo]:profile('deny')}}
  }))
  assert.equal(swarm(repo),'deny')
  assert.equal(swarm(id),'deny')

  // Round 5 Defect 1: canonical physical bot home beats stale lead / bot:lead across cwd and TRIAD_WF_WORKSPACE
  for (const workspacePaths of [{}, {lead:leadHome}]) {
    writeFileSync(file,JSON.stringify({
      workspacePaths,
      collaboration:{
        global:profile('allow'),
        workspaces:{[leadHome]:profile('deny'), 'bot:lead':profile('allow'), lead:profile('allow')}
      }
    }))
    assert.equal(swarm('lead'),'deny')
    assert.equal(swarm('bot:lead'),'deny')
    assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:'lead'}),'deny')
    assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:'bot:lead'}),'deny')
    assert.equal(swarm('unrelated',{ORCA_BOT_NAME:'lead'}),'deny')
    assert.equal(swarm(leadHome),'deny')
  }

  // Round 8 regression: short bot aliases in workspacePaths[bot] or workspacePaths['bot:'+bot] must never beat canonical physical bot home
  for (const workspacePaths of [
    {lead:'lead'},
    {lead:'bot:lead'},
    {lead:' Bot:Lead '},
    {'bot:lead':'lead'},
    {'bot:lead':'bot:lead'},
    {[leadHome]:'bot:lead'}
  ]) {
    writeFileSync(file,JSON.stringify({
      workspacePaths,
      collaboration:{
        global:profile('allow'),
        workspaces:{[leadHome]:profile('deny'), 'bot:lead':profile('allow'), lead:profile('allow')}
      }
    }))
    const tag = JSON.stringify(workspacePaths)
    assert.equal(swarm('lead'),'deny',tag + ' cwd=lead')
    assert.equal(swarm('bot:lead'),'deny',tag + ' cwd=bot:lead')
    assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:'lead'}),'deny',tag + ' TRIAD_WF_WORKSPACE=lead')
    assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:'bot:lead'}),'deny',tag + ' TRIAD_WF_WORKSPACE=bot:lead')
    assert.equal(swarm('unrelated',{ORCA_BOT_NAME:'lead'}),'deny',tag + ' ORCA_BOT_NAME=lead')
    assert.equal(swarm(leadHome),'deny',tag + ' cwd=leadHome')
  }

  // Round 5 Defect 2: opaque workspace ID mapped to a bot home resolves canonical > ID > bot:<name> > <name>
  const botFolderId = 'folder:c624a82f-2448-43f4-95de-a0aea4e22942'
  // (i) Canonical home beats ID, bot:lead and lead
  writeFileSync(file,JSON.stringify({
    workspacePaths:{[botFolderId]:leadHome},
    collaboration:{
      global:profile('allow'),
      workspaces:{[leadHome]:profile('deny'),[botFolderId]:profile('allow'),'bot:lead':profile('allow'),lead:profile('allow')}
    }
  }))
  assert.equal(swarm(botFolderId),'deny')
  assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:botFolderId}),'deny')
  assert.equal(swarm(leadHome),'deny')

  // (ii) ID override beats legacy bot:lead and lead when canonical home is absent
  writeFileSync(file,JSON.stringify({
    workspacePaths:{[botFolderId]:leadHome},
    collaboration:{
      global:profile('deny'),
      workspaces:{[botFolderId]:profile('allow'),'bot:lead':profile('ask'),lead:profile('deny')}
    }
  }))
  assert.equal(swarm(botFolderId),undefined)
  assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:botFolderId}),undefined)
  assert.equal(swarm(leadHome),undefined)
  assert.equal(swarm('unrelated',{ORCA_BOT_NAME:'lead'}),undefined)

  // (iii) Legacy bot:lead override resolved via opaque workspace ID mapped to bot home
  writeFileSync(file,JSON.stringify({
    workspacePaths:{[botFolderId]:leadHome},
    collaboration:{global:profile('deny'),workspaces:{'bot:lead':profile('allow'),lead:profile('ask')}}
  }))
  assert.equal(swarm(botFolderId),undefined)
  assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:botFolderId}),undefined)

  // (iv) Legacy bare lead override resolved via opaque workspace ID mapped to bot home
  writeFileSync(file,JSON.stringify({
    workspacePaths:{[botFolderId]:leadHome},
    collaboration:{global:profile('deny'),workspaces:{lead:profile('allow')}}
  }))
  assert.equal(swarm(botFolderId),undefined)
  assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:botFolderId}),undefined)

  // (v) Custom non-.orca/bots/ bot home mapped by both workspacePaths.lead and opaque ID
  const customBotId = 'folder:custom-lead-id'
  writeFileSync(file,JSON.stringify({
    workspacePaths:{lead:customLead,[customBotId]:customLead},
    collaboration:{global:profile('deny'),workspaces:{'bot:lead':profile('allow'),lead:profile('deny')}}
  }))
  assert.equal(swarm(customBotId),undefined)
  assert.equal(swarm('unrelated',{TRIAD_WF_WORKSPACE:customBotId}),undefined)
  assert.equal(swarm(customLead),undefined)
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
