// Keep execute() synchronous while draining arbitrarily verbose build output.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

const child = spawn(readFileSync(0,'utf8'), {
  shell:true, windowsHide:true, stdio:['ignore','pipe','pipe'], timeout:120000, killSignal:'SIGKILL'
})
let tail = ''
for (const stream of [child.stdout,child.stderr]) {
  stream.setEncoding('utf8')
  stream.on('data', chunk => { tail = (tail + chunk).slice(-4096) })
}
let error
child.on('error', e => { error = e.message })
child.on('exit', (_, signal) => {
  if (signal || child.killed) {
    error = 'Verification timed out or was terminated'
    child.stdout.destroy()
    child.stderr.destroy()
  }
})
child.on('close', exitCode => console.log(JSON.stringify({exitCode,summary:error || tail.trim()})))
