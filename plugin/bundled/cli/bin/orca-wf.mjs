#!/usr/bin/env node
import { execute } from '../src/commands.mjs'
import { help } from '../src/arguments.mjs'

const args = process.argv.slice(2)
const json = args.includes('--json')
try {
  if (!args.length || args.includes('--help') || args.includes('-h')) console.log(help)
  else {
    const result = execute(args)
    const filtered = args.includes('status') && (args.includes('--active') || args.includes('--limit'))
    if (json || args[0] === 'models' || args.includes('--full') || filtered) console.log(JSON.stringify(result, null, json ? 0 : 2))
    else if (result.text) console.log(result.text)
    else if (result.id) console.log([result.id, result.role, result.status, result.verdict, result.dispatchId].filter(Boolean).join(' '))
    else console.log(result.file ?? result.mode)
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  if (json) console.log(JSON.stringify({error:message}))
  else console.error(message)
  process.exitCode = 1
}
