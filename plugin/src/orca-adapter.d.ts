// Use the same current-worker envelope and selector parser as the bundled CLI.
declare module '*/bundled/cli/src/orca-adapter.mjs' {
  export function workerWorktree(report: Record<string,unknown>): {
    ids: Set<string>
    paths: Map<string,string>
    invalid: boolean
  }
}
