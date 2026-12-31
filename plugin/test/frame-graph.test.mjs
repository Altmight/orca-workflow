import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('orca-plugin.json', root), 'utf8'))
const source = new URL('src/', root).href
const worker = new URL(manifest.main, root).href
const frameApi = new Set(['orca', 'orca/jsx-runtime'])

// Listen to Orca's actual TS/TSX loader in this isolated test file. ESM links
// side effects and re-exports too, after type-only references have disappeared.
// Deferred loads could escape this traversal, so require static imports here.
const deferredLoad = /\b(?:import|require)(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*\(/

test('manifest panel entries have only frame-compatible runtime imports', async () => {
  const entries = manifest.contributes.panels.map(panel => new URL(panel.entry, root).href)
  assert.ok(entries.length)
  const reachable = new Set(entries)
  const loaded = new Set()
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (!reachable.has(context.parentURL) || frameApi.has(specifier)) return next(specifier, context)
      const edge = context.parentURL.slice(root.href.length) + ' -> ' + specifier
      assert.match(specifier, /^\.\.?\//, 'Unsupported frame import: ' + edge)
      const result = next(specifier, context)
      assert.ok(result.url.startsWith(source) && result.url !== worker, 'Outside frame sources: ' + edge)
      reachable.add(result.url)
      return result
    },
    load(url, context, next) {
      const result = next(url, context)
      if (reachable.has(url)) {
        assert.equal(result.format, 'module', url)
        assert.doesNotMatch(Buffer.from(result.source).toString(), deferredLoad, 'Non-static frame import: ' + url)
        loaded.add(url)
      }
      return result
    }
  })
  try {
    for (const entry of entries) {
      assert.ok(entry.startsWith(source) && entry !== worker)
      await import(entry)
    }
    assert.deepEqual(loaded, reachable)
  } finally {
    hooks.deregister()
  }
})
