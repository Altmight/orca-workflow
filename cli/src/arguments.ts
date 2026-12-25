export const help = [
  'orca-wf <command> [--json]',
  '  mode [show|set team|duo|off] [--workspace path|id] [--bot lead|scholar]',
  '  dispatch research --cwd abs --task id --goal text [--item n] [--worktree selector]',
  '  dispatch dev --cwd abs --task id --goal text --writable paths... [--delegation auto|required|forbidden]',
  '    [--isolate] [--high-risk] [--from-bot] [--item n] [--worktree selector] [--name name]',
  '  dispatch sub-research --parent-task id --goal text [--cwd abs]',
  '  dispatch review --dev-task id [--criteria text]',
  '  Replace --goal text with --goal-file <path> (UTF-8). Dev accepts [--verify-cmd <cmd>].',
  '  All dispatches accept [--model id] [--effort level].',
  '  review-result --dev-task id --review-task id --verdict pass|fail|blocked --summary text',
  '  finish id [--review-task id] [--auto-rework] [--note text] [--report-file path]',
  '  accept id [--note text] | rework id --feedback text [--criteria text]',
  '  stop id [--reason text] | unfreeze id --reason text',
  '  status [--full] [--workspace path]',
  '  sync [--workspace path]',
  '  checkpoint --cwd abs --summary text [--next text]'
].join('\n')

export function parse(args: string[]) {
  const positionals: string[] = []
  const options: Record<string, string> = Object.create(null)
  const writable: string[] = []
  const booleans = ['isolate','high-risk','from-bot','full','json','auto-rework']
  const values = 'workspace bot task goal goal-file verify-cmd model effort cwd item worktree delegation name parent-task dev-task criteria review-task report-file verdict summary note feedback reason next'.split(' ')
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
  if (options['verify-cmd'] && (positionals[0] !== 'dispatch' || positionals[1] !== 'dev')) {
    throw new Error('--verify-cmd requires dispatch dev')
  }
  if (options['goal-file'] && options.goal) throw new Error('Choose --goal or --goal-file')
  return {positionals, options, writable, required}
}
