// Orca's typeRoots cover the plugin API only. These are the built-ins used
// by the trusted worker and its Node test fixture.
declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function statSync(path: string, options: { throwIfNoEntry: false }): { isFile(): boolean; mtimeMs: number; size: number; ino: number } | undefined
  export function utimesSync(path: string, atime: Date, mtime: Date): void
  export function watch(path: string, callback: (event: string, file: string | null) => void): {
    unref(): void
    close(): void
    on(event: 'error', callback: (error: Error) => void): void
  }
  export function readdirSync(path: string): string[]
  export function mkdirSync(path: string, options: { recursive: true }): string | undefined
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function writeFileSync(path: string, value: string, options: { flag: 'wx'; mode: number }): void
  export function renameSync(from: string, to: string): void
  export function unlinkSync(path: string): void
  export namespace realpathSync {
    function native(path: string): string
  }
  export function mkdtempSync(prefix: string): string
  export function rmSync(path: string, options: { recursive: true }): void
}
declare module 'node:path' {
  export const delimiter: string
  export function basename(path: string): string
  export function dirname(path: string): string
  export function isAbsolute(path: string): boolean
  export function join(...paths: string[]): string
  export function normalize(path: string): string
  export function resolve(...paths: string[]): string
}
declare module 'node:os' {
  export function homedir(): string
}
declare module 'node:crypto' {
  export function randomBytes(size: number): { toString(encoding: 'hex'): string }
  export function randomUUID(): string
}
declare module 'node:process' {
  const process: { execPath: string; pid: number; kill(pid: number, signal: 0): boolean; platform: string; env: Record<string, string | undefined> }
  export default process
}
interface ImportMeta { readonly dirname: string }
declare module 'node:url' {
  export function fileURLToPath(url: URL): string
}
declare module 'node:child_process' {
  export function execFile(executable: string, args: string[], options: {
    shell: false; windowsHide: true; timeout: number; maxBuffer: number; env: Record<string, string | undefined>
  }, callback: (error: Error | null, stdout: string, stderr: string) => void): void
}
