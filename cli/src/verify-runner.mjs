// Synchronous callers need one bounded JSON response, even for noisy commands.
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const limit = Number(process.env.ORCA_WF_VERIFY_TIMEOUT_MS)
const timeout = Number.isInteger(limit) && limit > 0 && limit <= 2147483647 ? limit : 120000
const windows = process.platform === 'win32'
let head = '', tail = '', total = 0, timedOut = false
function capture(chunk) {
  total += chunk.length
  if (head.length < 2048) head += chunk.slice(0,2048-head.length)
  tail = (tail + chunk).slice(-2048)
}
function report(exitCode, signal) {
  const output = total > 4096 ? head + '\n...[truncated ' + (total - 4096) + ' chars]...\n' + tail :
    head + tail.slice(Math.max(0,tail.length + head.length - total))
  console.log(JSON.stringify({exitCode,timedOut,signal,output}))
}

try {
  const child = spawn(readFileSync(0,'utf8'), {
    shell:true, windowsHide:true, detached:!windows, stdio:['ignore','pipe','pipe']
  })
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data',capture)
  const timer = setTimeout(() => {
    timedOut = true
    try {
      if (windows) {
        const kill = spawnSync('taskkill',['/PID',String(child.pid),'/T','/F'],{
          windowsHide:true, stdio:'ignore', timeout:3000
        })
        if (kill.status !== 0) child.kill('SIGKILL')
      } else process.kill(-child.pid,'SIGKILL')
    } catch { child.kill('SIGKILL') }
    child.stdout.destroy()
    child.stderr.destroy()
  },timeout)
  child.on('error',error => capture(error.message))
  child.once('close',(code,signal) => {
    clearTimeout(timer)
    report(timedOut ? null : code,signal)
  })
} catch (error) {
  capture(error.message)
  report(null,null)
}
