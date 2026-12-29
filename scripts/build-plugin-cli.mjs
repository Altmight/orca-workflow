import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import module from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

if (!module.stripTypeScriptTypes) throw Error('Building the plugin CLI requires Node with module.stripTypeScriptTypes (use Node 26).')
if (process.argv.slice(2).some(arg => arg !== '--check')) throw Error('Usage: build-plugin-cli.mjs [--check]')
// Use Node's ESM parser to enumerate dependencies without executing any CLI code.
if (!vm.SourceTextModule) {
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning',
    ...process.argv.slice(1)], { stdio: 'inherit' })
  if (child.error) throw child.error
  process.exit(child.status ?? 1)
}
const check = process.argv.includes('--check')
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const out = join(root, 'plugin', 'bundled')
const files = new Map()
const pathKey = path => relative(root, path).split(sep).join('/')
const allowed = key => /^(?:cli\/|plugin\/src\/).+\.(?:ts|mjs)$/.test(key)
const js = name => name.replace(/\.ts$/, '.mjs')
const imports = source => new vm.SourceTextModule(source).dependencySpecifiers

function visit(path) {
  const name = pathKey(path)
  if (!allowed(name) || !allowed(pathKey(realpathSync(path)))) throw Error('Outside CLI source roots: ' + name)
  const dest = js(name)
  if (files.has(dest)) return
  let code = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (name.endsWith('.ts')) code = module.stripTypeScriptTypes(code, { mode: 'strip' })
  if (/\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*\(/.test(code)) throw Error('Dynamic import in ' + name)
  const deps = imports(code)
  for (const spec of deps) {
    if (spec.startsWith('node:') && module.isBuiltin(spec)) continue
    if (!/^\.\.?\/[\w./-]+\.(?:ts|mjs)$/.test(spec)) throw Error('Unexpected dependency in ' + name + ': ' + spec)
  }
  code = code.replace(/(\b(?:from|import)\s*['"])(\.\.?\/[\w./-]+\.ts)(?=['"])/g,
    (_, prefix, spec) => prefix + js(spec)).replace(/[ \t]+$/gm, '')
  if (JSON.stringify(imports(code)) !== JSON.stringify(deps.map(js))) throw Error('Unrewritten import in ' + name)
  files.set(dest, Buffer.from(code))
  for (const spec of deps) if (spec.startsWith('.')) visit(resolve(dirname(path), spec))
}

visit(join(root, 'cli/bin/orca-wf.mjs'))
if (!files.has('cli/src/sub-helper.mjs')) throw Error('Missing sub-helper in CLI dependency graph')
if (!files.has('cli/src/resume.mjs')) throw Error('Missing resume command in CLI dependency graph')
if (!files.has('plugin/src/hierarchy.mjs')) throw Error('Missing collaboration hierarchy in CLI dependency graph')
if (!files.has('cli/src/status-tree.mjs')) throw Error('Missing status tree renderer in CLI dependency graph')
// verification launches this sibling in another process.
visit(join(root, 'cli/src/verify-runner.mjs'))

function inventory(dir) {
  const info = lstatSync(dir, { throwIfNoEntry: false })
  if (!info) return []
  if (!info.isDirectory()) throw Error('Expected real bundle directory: ' + dir)
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return inventory(path)
    if (!entry.isFile()) throw Error('Unexpected bundle entry: ' + path)
    return [relative(out, path).split(sep).join('/')]
  })
}
const existing = new Set(inventory(out))
const diff = []
for (const name of [...new Set([...existing, ...files.keys()])].sort()) {
  const path = join(out, name)
  const expected = files.get(name)
  if (!expected) diff.push('extra ' + name)
  else if (!existing.has(name)) diff.push('missing ' + name)
  else if (!readFileSync(path).equals(expected)) diff.push('changed ' + name)
}
if (check && diff.length) {
  console.error(diff.join('\n') + '\nRun npm run build:plugin-cli')
  process.exitCode = 1
} else {
  if (!check && diff.length) {
    rmSync(out, { recursive: true, force: true })
    for (const [name, content] of files) {
      const path = join(out, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
  }
  console.log((check ? 'Verified ' : 'Built ') + files.size + ' standalone plugin CLI modules')
}
