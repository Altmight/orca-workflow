import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'

const env = process.env
const root = (key, ...parts) => resolve(env[key] || join(homedir(), ...parts))
export const repo = fileURLToPath(new URL('../../', import.meta.url))
export const assets = join(repo, 'assets')
export const plugin = join(repo, 'plugin')
export const workflow = root('ORCA_WF_HOME', '.orca-workflow')
export const backups = join(workflow, 'backups')
export const orcaHome = root('ORCA_HOME', '.orca')
export const gemini = root('GEMINI_CONFIG_DIR', '.gemini', 'config')
export const codex = root('CODEX_HOME', '.codex')
export const dsh = root('DSH_HOME', '.dsh')
export const agents = root('AGENTS_HOME', '.agents')
export const cli = env.ORCA_CLI_COMMAND || 'orca'
export const zotero = env.ZOTERO_MCP_URL || 'http://127.0.0.1:23120/mcp'
export const skills = ['orca-triad-workflow', 'context-governance', 'tokless-shared']
export const guard = 'triad-local-guard'
export const bot = name => join(orcaHome, 'bots', name)
export const baseline = join(workflow, 'before-bootstrap')
export const shared = skills.map(name => 'skills/' + name)
export const legacy = [
  ...['dsh-cop','codex-orchestrator','dsh-routing'].map(name => 'plugins/' + name),
  ...['cop','cop-dsh','cop-off','cop-team','dsh-direct'].map(name => 'skills/' + name)
]

// Stable manifest IDs keep rollback destinations under the configured roots.
export const targets = {
  agy: join(gemini, 'config.json'),
  mcp: join(gemini, 'mcp_config.json'),
  toml: join(codex, 'config.toml'),
  hooks: join(codex, 'hooks.json'),
  lead: join(bot('lead'), 'SOUL.md'),
  scholar: join(bot('scholar'), 'SOUL.md'),
  guard: join(gemini, 'plugins', guard),
  bin: join(workflow,'bin',process.platform === 'win32' ? 'orca-wf.cmd' : 'orca-wf'),
  staged: join(workflow,'templates','scholar','SOUL.md'),
  ...Object.fromEntries(shared.map(id => [id, join(agents, id)])),
  ...Object.fromEntries(legacy.map(id => [id, join(gemini, id)]))
}
export const directoryIds = new Set(['guard', ...shared, ...legacy])
