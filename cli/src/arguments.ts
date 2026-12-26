export const help = [
  'orca-wf <command> [--json]',
  '  mode [show|set team|duo|off] [--workspace path|id] [--bot lead|scholar]',
  '  dispatch research --cwd abs --task id --goal text [--item n] [--worktree selector]',
  '  dispatch dev --cwd abs --task id --goal text --writable paths... [--delegation auto|required|forbidden]',
  '    [--max-rework n] [--criteria text]',
  '    [--isolate] [--high-risk] [--from-bot] [--item n] [--worktree selector] [--name name]',
  '  dispatch sub-research --parent-task id --goal text [--cwd abs]',
  '  dispatch review --dev-task id [--criteria text]',
  '  Replace --goal text with --goal-file <path> (UTF-8). Dev accepts [--verify-cmd <cmd>].',
  '  All dispatches accept [--model id] [--effort level].',
  '  review-result --dev-task id --review-task id --verdict pass|fail|blocked --summary text',
  '  finish id [--review-task id] [--auto-rework] [--note text] [--report-file path]',
  '  advance id [--wait] [--timeout seconds] [--allow-empty] [--criteria text] [--auto-rework] [--report-file path] [--note text]',
  '  accept id [--note text] | rework id (--feedback text | --feedback-file path) [--criteria text]',
  '  Rework, finish and advance accept [--fresh] [--model id] [--effort level].',
  '  authorize-rework id --gate id --reason text',
  '  stop id [--reason text] | unfreeze id --reason text',
  '  status [--full] [--workspace path] [--active] [--limit n]',
  '  prune [--older-than 7d|24h|30m] [--all] [--dry-run] [--keep-audit n]',
  '  sync [--workspace path]',
  '  sync-orca [--bot lead|scholar] [--apply] [--json] (read-only unless --apply)',
  '  checkpoint --cwd abs --summary text [--next text]',
  '',
  'advance waits for one stage only (--timeout defaults to 1800 seconds).',
  'Rework reuses the session unless forced fresh, newly authorized, changed model/effort or unresumable.',
  'Orca calls, waits and verification run outside the state lock. Verification retains head and tail output.',
  'Incomplete or cyclic review pagination blocks acceptance.'
].join('\n')

export function parse(args: string[]) {
  const positionals: string[] = []
  const options: Record<string, string> = Object.create(null)
  const writable: string[] = []
  const booleans = ['isolate','high-risk','from-bot','full','json','auto-rework','wait','allow-empty','fresh','all','active','dry-run','apply']
  const values = 'workspace bot task goal goal-file verify-cmd model effort cwd item worktree delegation name parent-task dev-task criteria review-task report-file verdict summary note feedback reason next timeout max-rework feedback-file gate older-than keep-audit limit'.split(' ')
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) { positionals.push(arg); continue }
    const key = arg.slice(2)
    if (booleans.includes(key)) options[key] = 'true'
    else {
      if (!args[i+1]?.trim() || args[i+1].startsWith('--')) throw new Error('Missing value for ' + arg)
      if (key === 'writable') {
        while (args[i+1] && !args[i+1].startsWith('--')) writable.push(args[++i])
      } else if (values.includes(key)) options[key] = args[++i]
      else throw new Error('Unknown option ' + arg)
    }
  }
  function required(key: string) {
    if (!options[key]?.trim()) throw new Error('Missing --' + key)
    return options[key]
  }
  if (positionals.length > (positionals[0] === 'mode' ? 3 : 2)) throw new Error('Unexpected argument')
  if (positionals[0] === 'sync-orca') {
    if (positionals.length !== 1) throw new Error('Unexpected argument')
    if (options.bot && !['lead','scholar'].includes(options.bot)) throw new Error('Unknown bot')
    if (writable.length || Object.keys(options).some(key => !['bot','apply','json'].includes(key))) {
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
    throw new Error('--timeout must be a positive finite number of seconds')
  }
  return {positionals, options, writable, required}
}
