import { collaborators, helperAgents } from '../../plugin/src/collaboration.mjs'

export const help = [
  'orca-wf <command> [--json]',
  '  models [--agent antigravity|codex|dsh] [--workspace path] [--json]',
  '  recipes [--cwd path] [--json]',
  '  handoff check --file <path|-> [--json] (local anonymous brief check, human inspection required)',
  '  handoff result --item n --file <path|-> [--json] (local check only, never sends)',
  '  mode [show] [--workspace path|id OR --bot lead|scholar]',
  '  mode set [team|duo|off] [--internal-subagents deny|ask|allow] [--workspace path|id OR --bot lead|scholar OR --global]',
  '  dispatch research --cwd abs --task id --goal text [--item n] [--worktree selector]',
  '  dispatch dev --cwd abs --task id --goal text [--recipe name] [--writable paths...] [--delegation auto|required|forbidden]',
  '    [--max-rework n] [--criteria text]',
  '    [--isolate] [--high-risk] [--from-bot] [--item n] [--worktree selector] [--name name]',
  '  dispatch sub-research --parent-task id --goal text [--cwd abs]',
  '  dispatch review --dev-task id [--criteria text] [--delegation helper-readonly|forbidden]',
  '  dispatch sub-helper --parent-task id [--readonly | --writable paths...] (--goal text | --goal-file path)',
  '    [--wait] [--timeout ms] [--agent dsh|codex|antigravity|claude] [--model id] [--effort level]',
  '  settle helperTaskId [--json]',
  '  Replace --goal text with --goal-file <path> (UTF-8). Dev accepts [--verify-cmd <cmd> [--before-exit 1..255]].',
  '  All dispatches accept [--model id] [--effort level]. Only non-helper dispatches accept repeatable [--deps ref[,ref] ...].',
  '  New child worktrees accept [--repo selector] (defaults to the registered Git root).',
  '  review-result --dev-task id --review-task id --verdict pass|fail|blocked --summary text',
  '  finish id [--review-task id] [--auto-rework] [--note text] [--report-file path]',
  '  advance id [--wait] [--timeout seconds] [--allow-empty] [--criteria text] [--auto-rework] [--report-file path] [--note text]',
  '    --review-model id and --review-effort level select only the independent reviewer.',
  '  autopilot id [--max-rounds n] [--timeout seconds] [--total-timeout seconds] [--poll-ms ms]',
  '    [--agent id] [--model id] [--effort level] [--fallback-agent id] [--fallback-model id] [--fallback-effort level]',
  '    [--review-agent id] [--review-model id] [--review-effort level] [--review-fallback-agent id] [--review-fallback-model id] [--review-fallback-effort level]',
  '    [--auto-authorize] [--criteria text] [--allow-empty] [--note text] [--escalate] [--fresh] [--json]',
  '  resume id (retry an exited dev, research, sub-research or review worker in its original workspace)',
  '  reconcile id --reason text (freeze an abandoned reservation before manual unfreeze)',
  '  reconcile id --abandon --reason text (retire a verified closed dev or obsolete review as stopped)',
  '  accept id [--note text] [--manual-override --reason text] | rework id (--feedback text | --feedback-file path) [--agent id] [--criteria text]',
  '  Rework, finish and advance accept [--fresh] [--escalate] [--model id] [--effort level].',
  '  authorize-rework id --gate id --reason text',
  '  stop id [--reason text] | unfreeze id [--continue] --reason text',
  '  status [--tree] [--full] [--workspace path OR --bot lead|scholar] [--active] [--limit n] [--json]',
  '    --tree shows live tasks and the role blueprint. Add --json for a structured hierarchy.',
  '  prune [--older-than 7d|24h|30m] [--all] [--dry-run] [--keep-audit n]',
  '  sync [--workspace path]',
  '  sync-orca [--bot lead|scholar] [--apply] [--json] (read-only unless --apply)',
  '    With --apply --bot, guard a preview with --expected-current id --expected-desired id [--expected-model id] [--expected-effort level].',
  '    Add --leader-options to replace both options (including default resets) even for the same agent.',
  '    A guarded apply can pin --expected-home path and --expected-workspace-id id to check the saved mapping.',
  '  checkpoint --cwd abs --summary text [--next text]',
  '',
  'advance waits for one stage only (--timeout defaults to 1800 seconds).',
  'Rework reuses the session unless forced fresh, newly authorized, changed model/effort or unresumable.',
  'Orca calls, waits and verification run outside the state lock. Verification retains head and tail output.',
  'Unsupported command options are rejected. Acceptance requires successful workers and complete final review output.'
].join('\n')

export function parse(args          ) {
  const positionals           = []
  const options                         = Object.create(null)
  const writable           = []
  const deps = new Set        ()
  const booleans = ['readonly','manual-override','isolate','high-risk','from-bot','full','json','auto-rework','auto-authorize','escalate','wait','allow-empty','fresh','all','active','dry-run','apply','tree','global','leader-options','abandon','continue']
  const expectations = ['expected-current','expected-desired']
  const guards = [...expectations,'expected-model','expected-effort','expected-home','expected-workspace-id']
  const unique = [...guards,'repo','recipe','internal-subagents','before-exit','item','file']
  const values = 'review-agent review-model review-effort review-fallback-agent review-fallback-model review-fallback-effort fallback-agent fallback-model fallback-effort max-rounds total-timeout poll-ms agent workspace bot task goal goal-file verify-cmd model effort cwd worktree delegation name parent-task dev-task criteria review-task report-file verdict summary note feedback reason next timeout max-rework feedback-file gate older-than keep-audit limit'.split(' ')
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) { positionals.push(arg); continue }
    const key = arg.slice(2)
    if (booleans.includes(key)) options[key] = 'true'
    else {
      if (!values.includes(key) && !unique.includes(key) && !['writable','deps'].includes(key)) {
        throw new Error(args[0] === 'handoff' ? 'Unknown handoff option' : 'Unknown option ' + arg)
      }
      if (!args[i+1]?.trim() || args[i+1].startsWith('--')) throw new Error('Missing value for ' + arg)
      if (key === 'deps') {
        for (const token of args[++i].split(',')) {
          if (!token.trim()) throw new Error('Empty dependency in --deps')
          deps.add(token.trim())
        }
      } else if (unique.includes(key)) {
        const value = args[++i]
        if (value !== value.trim() || key in options) throw new Error('Invalid or duplicate ' + arg)
        options[key] = value
      } else if (key === 'writable') {
        while (args[i+1] && !args[i+1].startsWith('--')) writable.push(args[++i])
      } else options[key] = args[++i]
    }
  }
  function required(key        ) {
    if (!options[key]?.trim()) throw new Error('Missing --' + key)
    return options[key]
  }
  if (positionals.length > (positionals[0] === 'mode' ? 3 : 2)) throw new Error('Unexpected argument')
  if (deps.size && positionals[0] !== 'dispatch') throw new Error('--deps requires dispatch')
  if (options.repo && positionals[0] !== 'dispatch') throw new Error('--repo requires dispatch')
  if (options.recipe && (positionals[0] !== 'dispatch' || positionals[1] !== 'dev')) {
    throw new Error('--recipe requires dispatch dev')
  }
  if (positionals[0] === 'recipes' && (positionals.length !== 1 || writable.length ||
      Object.keys(options).some(key => !['cwd','json'].includes(key)))) {
    throw new Error('Expected recipes [--cwd path] [--json]')
  }
  const helper = positionals[0] === 'dispatch' && positionals[1] === 'sub-helper'
  if (helper && options.agent && !helperAgents.some(id => id === options.agent)) throw new Error('Invalid helper --agent')
  if (!helper && options.agent && (!['models','rework','autopilot'].includes(positionals[0]) || !collaborators.some(id => id === options.agent))) {
    throw new Error('Expected --agent antigravity|codex|dsh for models, rework or autopilot')
  }
  for (const key of ['fallback-agent','review-agent','review-fallback-agent']) {
    if (options[key] && !collaborators.some(id => id === options[key])) {
      throw new Error('Expected --' + key + ' antigravity|codex|dsh')
    }
  }
  if (positionals[0] === 'models' && (positionals.length !== 1 || writable.length ||
      Object.keys(options).some(key => !['workspace','agent','json'].includes(key)))) {
    throw new Error('Expected models [--agent antigravity|codex|dsh] [--workspace path] [--json]')
  }
  if ((options['leader-options'] || guards.some(key => key in options)) &&
      (positionals[0] !== 'sync-orca' || !options.apply || !options.bot || !expectations.every(key => key in options))) {
    throw new Error('--expected-current and --expected-desired require each other and sync-orca --apply --bot')
  }
  if (positionals[0] === 'sync-orca') {
    if (positionals.length !== 1) throw new Error('Unexpected argument')
    if (args.filter(arg => arg === '--bot').length > 1) throw new Error('Duplicate --bot')
    if (writable.length || Object.keys(options).some(key => !['bot','apply','json','leader-options',...guards].includes(key))) {
      throw new Error('Expected sync-orca [--bot lead|scholar] [--apply] [--json]')
    }
  } else if (options.apply) throw new Error('--apply requires sync-orca')
  if (options['verify-cmd'] && (positionals[0] !== 'dispatch' || positionals[1] !== 'dev')) {
    throw new Error('--verify-cmd requires dispatch dev')
  }
  if (options['goal-file'] && options.goal) throw new Error('Choose --goal or --goal-file')
  if (options['feedback-file'] && options.feedback) throw new Error('Choose --feedback or --feedback-file')
  for (const key of ['max-rework','keep-audit','limit']) {
    const value = options[key]
    if (value !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) {
      throw new Error('--' + key + ' must be a non-negative integer')
    }
  }
  if (options.timeout && (!(Number(options.timeout) > 0) || !Number.isFinite(Number(options.timeout) * 1000))) {
    throw new Error('--timeout must be a positive finite number of ' + (helper ? 'milliseconds' : 'seconds'))
  }
  if (options['total-timeout'] && (!(Number(options['total-timeout']) > 0) || !Number.isFinite(Number(options['total-timeout']) * 1000))) {
    throw new Error('--total-timeout must be a positive finite number of seconds')
  }
  if (options['max-rounds'] !== undefined) {
    const n = Number(options['max-rounds'])
    if (!/^\d+$/.test(options['max-rounds']) || !Number.isSafeInteger(n) || n < 1 || n > 20) {
      throw new Error('--max-rounds must be an integer from 1 to 20')
    }
  }
  if (options['poll-ms'] !== undefined) {
    const ms = Number(options['poll-ms'])
    if (!/^\d+$/.test(options['poll-ms']) || !Number.isSafeInteger(ms) || ms < 1 || ms > 60000) {
      throw new Error('--poll-ms must be an integer from 1 to 60000')
    }
  }
  const allowed                        = {
    mode:positionals[1] === 'set' ? 'workspace bot global internal-subagents' : 'workspace bot',
    models:'agent workspace',recipes:'cwd',
    handoff:positionals[1] === 'result' ? 'file item' : 'file',
    'dispatch dev':'task cwd goal goal-file writable verify-cmd before-exit recipe max-rework criteria delegation escalate isolate high-risk from-bot item worktree name repo model effort deps bot workspace',
    'dispatch research':'task cwd goal goal-file item worktree name repo model effort deps bot workspace',
    'dispatch sub-research':'parent-task goal goal-file cwd model effort deps bot workspace',
    'dispatch sub-helper':'parent-task goal goal-file readonly writable wait timeout agent model effort workspace bot',
    settle:'',
    'dispatch review':'dev-task delegation criteria model effort deps bot workspace',
    'review-result':'dev-task review-task verdict summary',
    advance:'wait timeout allow-empty criteria auto-rework report-file note fresh escalate model effort review-model review-effort bot workspace',
    autopilot:'max-rounds timeout total-timeout poll-ms agent model effort fallback-agent fallback-model fallback-effort review-agent review-model review-effort review-fallback-agent review-fallback-model review-fallback-effort auto-authorize criteria allow-empty note escalate fresh bot workspace',
    finish:'review-task auto-rework note report-file fresh escalate model effort criteria',
    accept:'note manual-override reason workspace bot',resume:'',reconcile:'reason abandon',
    rework:'feedback feedback-file criteria fresh escalate agent model effort',
    'authorize-rework':'gate reason',stop:'reason',unfreeze:'reason continue',status:'full workspace bot active limit tree',
    prune:'older-than all dry-run keep-audit',sync:'workspace',
    'sync-orca':'bot apply leader-options ' + guards.join(' '),checkpoint:'cwd summary next'
  }
  const command = positionals[0] === 'dispatch' ? positionals.slice(0,2).join(' ') : positionals[0]
  if (options.bot && options.workspace) {
    throw new Error('Choose one scope. Use --bot <name> for a bot-level override or --workspace <path> for a workspace override.')
  }
  if (options.bot && !['lead','scholar'].includes(options.bot)) throw new Error('Unknown bot')
  if (options.global && (options.bot || options.workspace)) throw new Error('Choose only one of --global, --bot or --workspace')
  if (command === 'dispatch review' && options['goal-file']) throw new Error('Unsupported option --goal-file for review. Use --criteria')
  if (Object.hasOwn(allowed,command)) {
    const keys = new Set(['json',...allowed[command].split(' ')])
    for (const key of [...Object.keys(options),...(writable.length ? ['writable'] : []),...(deps.size ? ['deps'] : [])]) {
      if (!keys.has(key)) throw new Error('Unsupported option --' + key + ' for ' + command)
    }
  }
  if (command === 'accept' && Boolean(options.reason) !== Boolean(options['manual-override'])) {
    throw new Error('--manual-override requires --reason and vice versa')
  }
  const lists                    = deps.size ? {deps:[...deps]} : {}
  const parsed = Object.assign(options,lists)
  return {positionals, options:parsed, writable, required}
}
