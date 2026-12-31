// Loaded only in the isolated runner process by p3.test.ts.
import { EventEmitter, once } from 'node:events'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { PassThrough } from 'node:stream'
import { writeFileSync } from 'node:fs'
import { mock } from 'node:test'

const mode = process.argv[2]
const schedule = globalThis.setTimeout
if (mode === 'tree' || mode === 'detached') {
  // Each process holds one connection for its entire lifetime. Unlike a PID
  // probe, EOF can't refer to a different process after Windows reuses a PID.
  const gate = Promise.withResolvers()
  let expired = false
  const sockets = new Set()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('error',error => {
      if (error.code !== 'ECONNRESET') console.error(error)
    })
    socket.once('close',() => {
      if (!expired) console.error('client exited before the deadline')
      sockets.delete(socket)
      if (!sockets.size) {
        clearTimeout(watchdog)
        console.error('both disconnected')
      }
    })
    if (sockets.size === 2) {
      server.close()
      console.error('both ready')
      gate.resolve()
    }
  })
  const watchdog = schedule(() => {
    console.error('tree did not become ready or exit')
    gate.resolve()
    server.close()
    server.unref()
    for (const socket of sockets) socket.destroy()
  },15000)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  writeFileSync('../port',String(server.address().port))
  // Hold just the configured deadline callback until both clients have
  // connected. The real setup/cleanup watchdogs keep their original clocks.
  globalThis.setTimeout = (fn,delay,...args) => {
    if (delay !== Number(process.env.ORCA_WF_VERIFY_TIMEOUT_MS)) return schedule(fn,delay,...args)
    globalThis.setTimeout = schedule
    return schedule(async () => {
      await gate.promise
      expired = true
      console.error('deadline')
      fn(...args)
    },delay)
  }
} else if (mode === 'bootstrap' || mode === 'localized' || mode === 'suspended') {
  // Exercise the real Windows PowerShell encoder, even on machines whose
  // default code page is UTF-8. Only the isolated job host sees this change.
  const spawn = childProcess.spawn
  childProcess.spawn = (file,args,options) => {
    const index = args.indexOf('-EncodedCommand') + 1
    const script = Buffer.from(args[index],'base64').toString('utf16le')
    const injected = {
      bootstrap:script.replace('using System;', '#error 编译失败 Ω\nusing System;'),
      localized:script.replace('"launch in job"', '"启动失败 π"'),
      suspended:script.replace('ResumeThread(info.thread) == 1', 'false')
    }[mode]
    const source = '[Console]::OutputEncoding = [Text.Encoding]::ASCII\n' + injected
    args[index] = Buffer.from(source,'utf16le').toString('base64')
    return spawn(file,args,options)
  }
  syncBuiltinESMExports()
} else {
  // Exercise the Windows host protocol on every platform, without starting
  // PowerShell or running the supplied command.
  mock.timers.enable({apis:['setTimeout']})
  Object.defineProperty(process,'platform',{value:'win32'})
  process.env.SystemRoot ||= '/'
  childProcess.spawn = () => {
    if (mode === 'throw') throw Error('host unavailable')
    const child = Object.assign(new EventEmitter(),{
      stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
      exitCode:null, signalCode:null, pid:1, unref() {},
      kill() { console.error('closed host handle'); return true }
    })
    const finish = (status,code,signal=null) => {
      child.stdout.write(status)
      child.exitCode = code
      child.signalCode = signal
      child.emit('close',code,signal)
    }
    setImmediate(() => {
      if (mode === 'missing') return child.emit('error',Error('spawn ENOENT'))
      if (mode === 'setup') return mock.timers.tick(10000)
      if (mode === 'denied') return finish('error set job list failed\n',1)
      if (mode === 'crash') return finish('ready\nexit 0 1\n',1)
      if (mode === 'signal') return finish('ready\nexit 0 1\n',null,'SIGTERM')
      if (mode === 'trailing') return finish('ready\nexit 0 1\nerror\n',0)
      if (mode === 'noClock') return finish('ready\nexit 0\n',0)
      if (mode === 'overflow') return finish('ready\nexit 0 9007199254740992\n',0)
      if (mode === 'invalid') return finish('ready\n',0)
      if (mode === 'unexpected') return finish('ready\ntimeout\n',0)
      if (mode === 'drain') {
        child.stdout.write('ready\nexit 0 1\n')
        return mock.timers.tick(5000)
      }
      if (mode === 'boundary' || mode === 'inflight') {
        // Move the Node clock independently of the host's launch-to-empty
        // measurement. Split the status across reads, then drain past 60 ms.
        child.stdout.write('ready\r\nexit ')
        mock.timers.tick(mode === 'inflight' ? 61 : 52)
        child.stdout.write(process.argv[3] + '\r\n')
        mock.timers.tick(30)
        if (child.stdin.writableEnded) console.error('cancelled')
        child.stderr.write('final output')
        return finish('',0)
      }
      child.stdout.write('ready\n')
      child.stdin.once('finish',() => {
        if (mode === 'stuck') return mock.timers.tick(5000)
        if (mode === 'pipe') return child.stdin.emit('error',Error('broken pipe'))
        finish('error ' + mode + ' job failed\n',1)
      })
      mock.timers.tick(Number(process.env.ORCA_WF_VERIFY_TIMEOUT_MS))
    })
    return child
  }
  syncBuiltinESMExports()
}
