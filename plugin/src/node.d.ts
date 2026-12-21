// Orca's typeRoots cover the plugin API only. These are the built-ins used
// by the trusted worker and its Node test fixture.
declare module 'node:fs' {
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
  export function randomUUID(): string
}
declare module 'node:process' {
  const process: { pid: number; platform: string; env: Record<string, string | undefined> }
  export default process
}
interface ImportMeta { readonly dirname: string }
