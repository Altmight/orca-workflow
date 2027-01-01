// Synchronous callers need one bounded JSON response, even for noisy commands.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { hasPrivateData } from './privacy.mjs'

const limit = Number(process.env.ORCA_WF_VERIFY_TIMEOUT_MS)
const timeout = Number.isInteger(limit) && limit > 0 && limit <= 2147483647 ? limit : 120000
let head = '', tail = '', total = 0, timedOut = false, suppressed = false
function capture(chunk, previous = '') {
  // Detect markers even in the discarded middle, before retaining any tail.
  if (suppressed) return
  if (hasPrivateData(previous + chunk)) {
    suppressed = true
    head = tail = ''
    return
  }
  total += chunk.length
  if (head.length < 2048) head += chunk.slice(0,2048-head.length)
  tail = (tail + chunk).slice(-2048)
}
function captureStream(stream) {
  let previous = ''
  stream.setEncoding('utf8').on('data',chunk => {
    capture(chunk,previous)
    previous = suppressed ? '' : (previous + chunk).slice(-256)
  })
}
function report(exitCode, signal) {
  const output = suppressed ? '[sensitive diagnostics omitted]' :
    total > 4096 ? head + '\n...[truncated ' + (total - 4096) + ' chars]...\n' + tail :
    head + tail.slice(Math.max(0,tail.length + head.length - total))
  console.log(JSON.stringify({exitCode,timedOut,signal,output}))
}

function runPosix(command) {
  const child = spawn(command, {shell:true, detached:true, stdio:['ignore','pipe','pipe']})
  for (const stream of [child.stdout, child.stderr]) captureStream(stream)
  const timer = setTimeout(() => {
    timedOut = true
    if (child.pid) {
      try { process.kill(-child.pid,'SIGKILL') } catch { child.kill('SIGKILL') }
    }
    child.stdout.destroy()
    child.stderr.destroy()
  },timeout)
  child.on('error',error => capture(error.message))
  child.once('close',(code,signal) => {
    clearTimeout(timer)
    report(timedOut ? null : code,signal)
  })
}

// Node's Windows child.kill() only stops the direct child. Use a private,
// non-inheritable job handle instead of enumerating or reopening numeric PIDs.
// JOB_LIST makes containment atomic with CreateProcess, even if the shell
// exits immediately. Only the two handles listed below reach the command.
// This host also works with the bundled CLI on Node 22/24 without native addons.
const supervisor = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
# Match the runner's UTF-8 decoder even for Add-Type failures. A BOM would
# corrupt the first status line. The command writes directly to its own pipe.
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public static class VerifyJob {
    const string K = "kernel32.dll";
    const int JobObjectExtendedLimitInformation = 9, JobObjectBasicAccountingInformation = 1, JobObjectAssociateCompletionPortInformation = 7;
    const uint KILL_ON_JOB_CLOSE = 0x2000, EXTENDED_STARTUPINFO_PRESENT = 0x80000, CREATE_NO_WINDOW = 0x08000000, CREATE_SUSPENDED = 4;
    const int HANDLE_LIST = 0x20002, JOB_LIST = 0x2000d;

    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr min, max;
        public uint active;
        public UIntPtr affinity;
        public uint priority, scheduling;
        public ulong reads, writes, other, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long user, kernel, periodUser, periodKernel;
        public uint faults, total, active, terminated;
    }
    [StructLayout(LayoutKind.Sequential)] struct Association {
        public IntPtr key, port;
    }
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, bytes;
        public IntPtr data, input, output, error, attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr process, thread;
        public uint pid, tid;
    }

    [DllImport(K, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport(K, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref Limits limits, int size);
    [DllImport(K, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref Association port, int size);
    [DllImport(K, SetLastError=true)] static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, uint threads);
    [DllImport(K, SetLastError=true)] static extern bool GetQueuedCompletionStatus(IntPtr port, out uint message, out IntPtr key, out IntPtr value, uint ms);
    [DllImport(K)] static extern bool PostQueuedCompletionStatus(IntPtr port, uint message, IntPtr key, IntPtr value);
    [DllImport(K, SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int type, out Accounting info, int size, IntPtr bytes);
    [DllImport(K, SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport(K, SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport(K, SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr key, IntPtr value, IntPtr size, IntPtr old, IntPtr bytes);
    [DllImport(K)] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport(K)] static extern IntPtr GetStdHandle(int id);
    [DllImport(K, SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, int share, IntPtr security, int mode, int flags, IntPtr template);
    [DllImport(K, SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr ps, IntPtr ts, bool inherit, uint flags, IntPtr env, string cwd, ref Startup startup, out ProcessInfo info);
    [DllImport(K, SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport(K, SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport(K)] static extern bool CloseHandle(IntPtr handle);

    static void Check(bool ok, string operation) {
        if (ok) return;
        int code = Marshal.GetLastWin32Error();
        throw new Win32Exception(code, operation + " failed, Win32 error " + code);
    }

    static string Shell() {
        var shell = Environment.GetEnvironmentVariable("ComSpec");
        // Never search the work directory for a bare executable. CreateProcess
        // with an explicit application name does not append the .exe suffix.
        if (String.IsNullOrEmpty(shell) || Regex.IsMatch(shell, @"(?i)\Acmd(\.exe)?\z"))
            return Environment.SystemDirectory + @"\cmd.exe";
        shell = shell.Replace('/', '\\');
        if (!Regex.IsMatch(shell, @"\A[A-Za-z]:\\"))
            throw new ArgumentException("ComSpec must be cmd or an absolute executable path");
        foreach (var part in shell.Substring(3).Split('\\')) {
            if (part.Length == 0 || part.EndsWith(" ") || part.EndsWith(".") ||
                part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
                throw new ArgumentException("Invalid ComSpec path");
        }
        if (Path.GetFileName(shell).Equals("cmd", StringComparison.OrdinalIgnoreCase)) shell += ".exe";
        if (!Path.GetExtension(shell).Equals(".exe", StringComparison.OrdinalIgnoreCase) ||
            Path.GetFileName(shell).Length <= 4)
            throw new ArgumentException("ComSpec must name an .exe file");
        return shell;
    }

    static ProcessInfo Prepare(IntPtr job, string command) {
        var shell = Shell();
        // Use the same normalized path for application, argv[0] and switch
        // selection. In particular, cmd interprets -c as an interactive launch.
        var args = Path.GetFileName(shell).Equals("cmd.exe", StringComparison.OrdinalIgnoreCase)
            ? "/d /s /c \"" + command + "\""
            : "-c \"" + Regex.Replace(command, @"(\\+)(?=""|\z)", "$1$1").Replace("\"","\\\"") + "\"";
        var line = new StringBuilder("\"" + shell + "\" " + args);
        var zero = IntPtr.Zero;
        var size = zero;
        InitializeProcThreadAttributeList(zero, 2, 0, ref size);
        var list = Marshal.AllocHGlobal(size);
        var handles = Marshal.AllocHGlobal(3 * IntPtr.Size);
        var input = CreateFile("NUL", 0x80000000, 3, zero, 3, 0, zero);
        Check(input != new IntPtr(-1), "open NUL");
        var output = GetStdHandle(-12); // Both streams go to stderr. stdout is private.
        Check(SetHandleInformation(input, 1, 1) && SetHandleInformation(output, 1, 1), "inherit stdio");
        Check(InitializeProcThreadAttributeList(list, 2, 0, ref size), "initialize attributes");
        try {
            Marshal.WriteIntPtr(handles, input);
            Marshal.WriteIntPtr(handles, IntPtr.Size, output);
            Marshal.WriteIntPtr(handles, 2 * IntPtr.Size, job);
            Check(UpdateProcThreadAttribute(list, 0, (IntPtr)HANDLE_LIST, handles, (IntPtr)(2 * IntPtr.Size), zero, zero), "set handle list");
            Check(UpdateProcThreadAttribute(list, 0, (IntPtr)JOB_LIST, handles + 2 * IntPtr.Size, (IntPtr)IntPtr.Size, zero, zero), "set job list");
            var startup = new Startup { size=Marshal.SizeOf(typeof(Startup)), flags=0x101, input=input, output=output, error=output, attributes=list };
            ProcessInfo info;
            Check(CreateProcess(shell, line, zero, zero, true, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED, zero, null, ref startup, out info), "launch in job");
            return info;
        } finally {
            DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);
            Marshal.FreeHGlobal(handles);
            CloseHandle(input);
        }
    }

    static bool Active(IntPtr job) {
        Accounting info;
        Check(QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "query job");
        return info.active != 0;
    }

    public static void Run() {
        var command = Encoding.Unicode.GetString(Convert.FromBase64String(Console.ReadLine()));
        var job = CreateJobObject(IntPtr.Zero, null);
        Check(job != IntPtr.Zero, "create job");
        var process = IntPtr.Zero;
        var port = IntPtr.Zero;
        var gate = new object();
        bool cancelled = false;
        try {
            var limits = new Limits { flags=KILL_ON_JOB_CLOSE };
            Check(SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)), "set kill on close");
            port = CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
            Check(port != IntPtr.Zero, "create job notification port");
            var notifications = new Association { port=port };
            Check(SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, ref notifications, Marshal.SizeOf(notifications)), "associate job port");
            // EOF also covers runner death. Serialize wakeup with port closure.
            ThreadPool.QueueUserWorkItem(delegate {
                try { Console.ReadLine(); } finally {
                    lock (gate) {
                        cancelled = true;
                        if (port != IntPtr.Zero) PostQueuedCompletionStatus(port, 0, IntPtr.Zero, IntPtr.Zero);
                    }
                }
            });
            // Separate setup from execution without giving the command a head start.
            var info = Prepare(job, command);
            process = info.process;
            var clock = Stopwatch.StartNew();
            try { Check(ResumeThread(info.thread) == 1, "resume command"); }
            finally { CloseHandle(info.thread); }
            Console.WriteLine("ready");
            // Wake on job events, including the last descendant's exit. Messages
            // may be lost, so periodically recheck. Only accounting proves exit.
            while (Active(job)) {
                lock (gate) { if (cancelled) break; }
                uint message;
                IntPtr key, value;
                bool received = GetQueuedCompletionStatus(port, out message, out key, out value, 100);
                Check(received || Marshal.GetLastWin32Error() == 258, "wait for job");
            }
            if (Active(job)) {
                Check(TerminateJobObject(job, 1), "terminate job");
                var wait = Stopwatch.StartNew();
                while (Active(job)) {
                    if (wait.ElapsedMilliseconds >= 3000) throw new TimeoutException("job still active after termination");
                    Thread.Sleep(10);
                }
                Console.WriteLine("timeout");
                return;
            }
            // Time through confirmed job completion, excluding status delivery,
            // output drainage and PowerShell teardown.
            clock.Stop();
            int code;
            Check(GetExitCodeProcess(process, out code), "read exit code");
            Console.WriteLine("exit " + code + " " + clock.ElapsedMilliseconds);
        } finally {
            CloseHandle(job);
            if (process != IntPtr.Zero) CloseHandle(process);
            lock (gate) {
                if (port != IntPtr.Zero) CloseHandle(port);
                port = IntPtr.Zero;
            }
        }
    }
}
'@
[VerifyJob]::Run()
exit 0
} catch {
    [Console]::WriteLine("error " + $_.Exception.GetBaseException().Message)
    exit 1
}
`

function jobExit(status) {
  const fields = /^ready\r?\nexit (-?\d+) (\d+)\r?\n$/.exec(status)
  if (!fields) return
  const exitCode = Number(fields[1]), elapsed = Number(fields[2])
  if (exitCode >= -2147483648 && exitCode <= 2147483647 && Number.isSafeInteger(elapsed)) {
    return {exitCode,elapsed}
  }
}

function runWindows(command) {
  const root = process.env.SystemRoot
  if (!root || !isAbsolute(root)) throw Error('missing Windows system root')
  if (!command || command.includes('\0')) throw Error('invalid verification command')
  const host = join(root,'System32','WindowsPowerShell','v1.0','powershell.exe')
  // Leave headroom under CreateProcess's command-line limit after base64.
  const encoded = Buffer.from(supervisor.replace(/^[ \t]+/gm,''),'utf16le').toString('base64')
  const child = spawn(host,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encoded],
    {windowsHide:true,stdio:'pipe'})
  let ready = false, cancelling = false, done = false, status = ''
  // Separate host startup, configured command deadline and cleanup budgets.
  let timer = setTimeout(() => fail('job setup timed out'),10000)
  function fail(reason) {
    if (done) return
    done = true
    clearTimeout(timer)
    // Terminating the supervisor closes its sole kill-on-close handle. Never
    // claim a clean timeout if we couldn't confirm an empty job.
    child.stdin.destroy()
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      try {
        if (!child.kill('SIGKILL')) reason += ', could not stop job host'
      } catch (error) { reason += ': ' + error.message }
    }
    child.stdout.destroy()
    child.stderr.destroy()
    child.unref()
    process.exitCode = 1
    // Add-Type prefixes compiler diagnostics with a private temporary
    // filename. Keep the line number and localized error when safe.
    const detail = reason.replace(/(^|error )[a-z]:[\\/][^\r\n]*?\.cs(?=\(\d+\)\s*:)/gim,'$1[supervisor]')
    console.error((cancelling ? 'Verification timed out. ' : '') +
      'Windows verification job failed, cleanup unconfirmed: ' +
      (hasPrivateData(detail) ? '[sensitive diagnostics omitted]' : detail.slice(0,1024)))
    report(null,null)
  }
  child.on('error',error => fail(error.message))
  for (const stream of [child.stdin,child.stdout,child.stderr]) stream.on('error',error => fail(error.message))
  captureStream(child.stderr)
  child.stdout.setEncoding('utf8').on('data',chunk => {
    status += chunk
    if (status.length > 1024) return fail('invalid job status')
    if (!ready && /^ready\r?\n/.test(status)) {
      ready = true
      clearTimeout(timer)
      timer = setTimeout(() => {
        cancelling = true
        timer = setTimeout(() => fail('job cleanup timed out'),5000)
        child.stdin.end()
      },timeout)
    }
    // A complete exit record stops cancellation, but never constitutes
    // success on its own. Require bounded drain and a clean host close too.
    if (!cancelling && jobExit(status)) {
      clearTimeout(timer)
      timer = setTimeout(() => fail('job host close timed out'),5000)
    }
  })
  child.once('close',(code,signal) => {
    if (done) return
    const result = jobExit(status)
    const terminated = cancelling && /^ready\r?\ntimeout\r?\n$/.test(status)
    if (code !== 0 || signal || (!terminated && !result)) {
      return fail('host exit ' + code + ', signal ' + signal + ': ' + status.trim())
    }
    done = true
    clearTimeout(timer)
    // The Node timer can run late, or race an already completed job's pipe.
    // Only the host can measure the actual time from launch to an empty job.
    timedOut = terminated || result.elapsed >= timeout
    report(timedOut ? null : result.exitCode,null)
  })
  child.stdin.write(Buffer.from(command,'utf16le').toString('base64') + '\n')
}

try {
  const command = readFileSync(0,'utf8')
  if (process.platform === 'win32') runWindows(command)
  else runPosix(command)
} catch (error) {
  capture(error.message)
  if (process.platform === 'win32') process.exitCode = 1
  report(null,null)
}
