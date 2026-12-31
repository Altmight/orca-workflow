// The shipped plugin includes the generated module, without the CLI's TS sources.
declare module '*/bundled/cli/src/bot-homes.mjs' {
  export function scopePath(value: string): string
  export function discoverBotHome(config: import('./policy.ts').RuntimeConfig, bot: import('./policy.ts').Bot,
    selectors?: readonly string[]): {
      home?: string
      conflict: boolean
      invalidMapping: boolean
      aliases: string[]
      members: Set<string>
    }
}
