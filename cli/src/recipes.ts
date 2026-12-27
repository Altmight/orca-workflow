import { join, resolve } from 'node:path'
import { readJson, runtimePaths } from '../../plugin/src/runtime.ts'
import { exactToken } from './orca-adapter.ts'
import { directory, gitRoot } from './workspace.ts'

export type TaskRecipe = {
  name: string
  description: string
  writable?: string[]
  verifyCmd?: string
  criteria?: string
  delegation?: 'auto' | 'required' | 'forbidden'
  maxRework?: number
  escalate?: boolean
  model?: string
  effort?: string
  source: 'builtin' | 'global' | 'project'
  sourcePath?: string
}

const builtins: TaskRecipe[] = [
  {
    name:'orca-plugin', source:'builtin', description:'Orca sidebar plugin changes',
    writable:['plugin/src','plugin/README.md'], verifyCmd:'npm run test:plugin', delegation:'auto', maxRework:2,
    criteria:'Stage 1 (Spec & Scope): verify requirements, writable paths and unchanged plugin/orca-plugin.json SHA-256 and capabilities.\n' +
      'Stage 2 (Quality & Regressions): verify plugin tests pass and isolated orca plugin check creates 0 files in a fresh ORCA_WF_HOME.'
  },
  {
    name:'node-cli', source:'builtin', description:'Node CLI implementation and regression tests',
    writable:['cli/src','cli/test','README.md','cli/README.md'], verifyCmd:'npm test', delegation:'auto', maxRework:2,
    criteria:'Stage 1 (Spec & Scope): verify the requested CLI behavior and writable scope.\n' +
      'Stage 2 (Quality & Regressions): check edge cases, backward compatibility and passing regression tests.'
  },
  {
    name:'ccfa-skill', source:'builtin', description:'CCFA skill changes and parity checks',
    writable:['skills'], verifyCmd:'python skills/ccf-common/scripts/check_v04.py --skills-root skills',
    delegation:'forbidden', maxRework:2,
    criteria:'Stage 1 (Spec & Scope): verify dual-root parity and unchanged metadata controls.\n' +
      'Stage 2 (Quality & Regressions): verify zero personal paths and zero bytecode caches.'
  }
]

function object(value: unknown): value is Record<string,unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function layer(source: 'global' | 'project', sourcePath: string): TaskRecipe[] {
  function invalid(field: string): never {
    throw new Error('Invalid recipe file ' + sourcePath + ': ' + field)
  }
  let data: unknown
  try { data = readJson(sourcePath,undefined) }
  catch (error) { return invalid(String(error)) }
  if (data === undefined) return []
  if (!object(data) || !Object.hasOwn(data,'recipes') || !object(data.recipes)) {
    return invalid('expected an object with a recipes object')
  }
  for (const key of Object.keys(data)) if (key !== 'recipes') invalid('unknown field ' + key)
  return Object.entries(data.recipes).map(([name,row]) => {
    const field = 'recipes.' + name
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name) || ['constructor','prototype'].includes(name)) {
      invalid('invalid recipe name ' + JSON.stringify(name))
    }
    if (!object(row)) return invalid(field + ' must be an object')
    if (typeof row.description !== 'string' || !row.description.trim()) {
      return invalid(field + '.description must be a non-empty string')
    }
    for (const [key,value] of Object.entries(row)) {
      const path = field + '.' + key
      switch (key) {
        case 'description': break
        case 'writable':
          if (!Array.isArray(value) || !value.length || !value.every(exactToken)) {
            invalid(path + ' must be a non-empty array of trimmed paths')
          } else row.writable = [...new Set(value)]
          break
        case 'verifyCmd': case 'criteria':
          if (typeof value !== 'string' || !value.trim()) invalid(path + ' must be a non-empty string')
          break
        case 'model': case 'effort':
          if (!exactToken(value)) invalid(path + ' must be a non-empty trimmed string')
          break
        case 'delegation':
          if (value !== 'auto' && value !== 'required' && value !== 'forbidden') invalid(path + ' must be auto, required or forbidden')
          break
        case 'maxRework':
          if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(path + ' must be a non-negative integer')
          break
        case 'escalate':
          if (typeof value !== 'boolean') invalid(path + ' must be boolean')
          break
        default: invalid('unknown field ' + path)
      }
    }
    return {...row,name,source,sourcePath,description:row.description}
  })
}

export function recipeCatalog(path = process.cwd()) {
  const cwd = directory(resolve(path))
  const sources = {
    global:join(runtimePaths().home,'recipes.json'),
    project:join(gitRoot(cwd) ?? cwd,'.orca-workflow','recipes.json')
  }
  const byName = new Map<string,TaskRecipe>()
  for (const recipe of [...builtins,...layer('global',sources.global),...layer('project',sources.project)]) {
    byName.set(recipe.name,recipe)
  }
  const recipes = [...byName.keys()].sort().map(name => structuredClone(byName.get(name)!))
  return {cwd,sources,recipes}
}

export function loadRecipes(cwd?: string): TaskRecipe[] {
  return recipeCatalog(cwd).recipes
}

export function resolveRecipe(name: string, cwd?: string): TaskRecipe {
  const recipes = loadRecipes(cwd)
  const recipe = recipes.find(r => r.name === name)
  if (!recipe) throw new Error('Unknown recipe: ' + name + '. Available: ' + recipes.map(r => r.name).join(', '))
  return recipe
}
