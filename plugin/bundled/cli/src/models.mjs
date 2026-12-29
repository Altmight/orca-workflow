import { collaborators, helperAgents,                     } from '../../plugin/src/collaboration.mjs'
import { flashModel, modelCatalog } from '../../plugin/src/models.mjs'

import { errorSignals, transient } from '../../plugin/src/transient.mjs'
import { hostResult, orcaCli, orcaTimeoutMs,              } from './orca-adapter.mjs'

// The CLI translates --workspace to --worktree. Accept a rejection of either
// spelling only when it accounts for the entire diagnostic. Extra text could
// describe an invalid selector, a missing argument or an unrelated failure.
function scopeRejection(line        ) {
  const text = line.replace(/(['"\x60])((?:--)?(?:workspace|worktree))\1/gi, '$2')
    .replace(/\s+/g, ' ').replace(/\.$/, '')
  if (/^unsupported (?:option|flag):? (?:workspace|worktree)$/i.test(text)) return true
  const flag = /(?:^|[: ])--(?:workspace|worktree)(?=[: ]|$)/i.exec(text)
  if (!flag) return false
  const before = text.slice(0, flag.index).replace(/:?\s*$/, '')
  const after = text.slice(flag.index + flag[0].length).replace(/^:?\s*/, '')
  if (!before) {
    return /^(?:(?:option|flag|argument) )?(?:is )?(?:not supported|unsupported|unknown|unrecogni[sz]ed)(?: (?:option|flag|argument))?$/i.test(after)
  }
  if (/^(?:unknown|unrecogni[sz]ed|unexpected) (?:command[- ]line )?(?:option|flag|arguments?)$/i.test(before)) {
    return !after || /^found$/i.test(after)
  }
  if (/^(?:unsupported|invalid) (?:option|flag)$/i.test(before)) return !after
  return /^(?:(?:orca|this command|agent models) )?does not (?:support|accept)(?: the)?(?: (?:option|flag|argument))?$/i.test(before) &&
    (!after || /^(?:option|flag|argument)$/i.test(after))
}

function unsupportedScopeOption(error         ) {
  let rejected = false
  for (const line of errorSignals(error).split(/\r?\n/)) {
    // A generic code may accompany the explicit message, but cannot by
    // itself justify selecting a global model.
    const detail = line.trim().replace(/^error:\s*/i, '')
      .replace(/^(?:invalid_argument|unsupported|(?:unsupported|unknown)_(?:option|flag))(?::\s*|$)/i, '')
    if (!detail) continue
    if (!scopeRejection(detail)) return false
    rejected = true
  }
  return rejected
}

export function probeModels(agent         , workspace         , runCli          = orcaCli) {
  const deadline = Date.now() + orcaTimeoutMs(['agent','models'])
  function fetch(target         , path         , singleAttempt = false) {
    const args = ['agent', 'models', ...(target ? ['--agent', target] : [])]
    const result = hostResult(runCli(path ? [...args, '--worktree', 'path:' + path] : args, process.cwd(), {deadline, singleAttempt}))
    return Array.isArray(result) ? result : [result]
  }
  let rows
  try { rows = fetch(agent, workspace) }
  catch (error) {
    if (!workspace || !unsupportedScopeOption(error)) throw error
    workspace = undefined
    rows = fetch(agent)
  }
  const agents = {}
  const ids                            = agent
    ? [agent                  ]
    : rows.some(row => row?.agent === 'claude') ? helperAgents : collaborators
  for (const id of ids) {
    let row = rows.find(item => item?.agent === id)
    if (process.env.ORCA_WF_NO_RETRY !== '1' && transient(row?.error, 'model-row') && Date.now() < deadline) {
      // The repair is itself the retry. Keep the original deadline and scope.
      try { row = fetch(id, workspace, true).find(item => item?.agent === id) ?? row }
      catch { /* Retain the original diagnostic alongside healthy rows. */ }
    }
    agents[id] = modelCatalog(id, row)
  }
  return { agents, fetchedAt: new Date().toISOString() }
}

export function catalogDiagnostic(agent                , catalog                    )                     {
  if (!catalog) return 'host returned an empty model catalog for ' + agent
  if (catalog.error) {
    return (transient(catalog.error, 'model-row')
      ? 'transient host model catalog failure for ' : 'host model catalog error for ') + agent + ': ' + catalog.error
  }
  if (!catalog.models.length) return 'host returned an empty model catalog for ' + agent
}

function modelOptions(model                    , options                             ) {
  const entry = options.find(m => m.id === model)
  const supported = entry?.efforts.map(e => e.value) ?? []
  const preferred = entry?.defaultEffort
  const safeEffort = !supported.length ? undefined
    : preferred && !['xhigh','ultra','max','persistent'].includes(preferred) && supported.includes(preferred)
      ? preferred : ['high','medium','low'].find(level => supported.includes(level)) ??
        supported.find(level => !['xhigh','ultra','max','persistent'].includes(level)) ?? supported.at(0)
  return {model,supported,safeEffort}
}

export function helperCatalog(agent                , requested                    , fallback         ,
  host         , cwd        ) {
  const catalog = probeModels(agent,cwd,host).agents[agent]
  if (catalog.error) throw new Error(catalogDiagnostic(agent,catalog))
  const options = catalog.models
  const model = fallback ? (['gpt-6-luna','gpt-6.2-sol'].find(id => options.some(m => m.id === id)) ?? defaultModel(catalog))
    : agent === 'dsh' && requested === 'deepseek-flash' ? flashModel(options)?.id ?? requested
    : requested ?? defaultModel(catalog)
  if (fallback && !model) throw new Error('Codex fallback unavailable: ' + (catalogDiagnostic(agent,catalog) ?? 'no models in catalog'))
  return modelOptions(model,options)
}

function defaultModel(catalog                   ) {
  if (catalog.error) throw new Error(catalog.error)
  return (catalog.models.find(m => m.isDefault) ?? catalog.models[0])?.id
}

export function resolveDefaultModel(agent                , hostCall          = orcaCli, workspace         )                     {
  return defaultModel(probeModels(agent,workspace,hostCall).agents[agent])
}

// A failed read-only lookup cannot create an uncertain worker launch.
export class ModelLookupError extends Error {}

export function launchModel(agent                , model                    , effort                    ,
  hostCall         , cwd        , catalog                    ) {
  if (model?.trim() || !effort?.trim()) return model?.trim() || undefined
  try {
    const resolved = catalog ?? probeModels(agent,cwd,hostCall).agents[agent]
    const id = resolved ? defaultModel(resolved) : undefined
    if (id) return id
    throw new Error(catalogDiagnostic(agent,resolved) ?? 'empty model catalog')
  } catch (error) {
    const detail = catalog?.error
      ? catalogDiagnostic(agent,catalog)
      : error instanceof Error && /^(?:transient host|host (?:returned|model))/.test(error.message)
        ? error.message
        : transient(error,'model-row')
          ? 'transient host model catalog failure for ' + agent + ': ' + String(error)
          : String(error)
    throw new ModelLookupError('Cannot use --effort "' + effort + '" for agent "' + agent +
      '" without --model: could not resolve a default model from Orca (' + detail +
      '). Run orca-wf models --agent ' + agent + ' --json.')
  }
}

const ladder = ['persistent','ultra','max','xhigh','high','medium','low']

export function lowerEfforts(effort        , supported          ) {
  const index = ladder.indexOf(effort)
  return index < 0 ? [] : ladder.slice(index+1).filter(level => !supported.length || supported.includes(level))
}

export function effortAdvice(effort        , supported          ) {
  const alternatives = supported.length ? supported.filter(level => level !== effort) : lowerEfforts(effort,[])
  return (alternatives.length ? ' Try --effort ' + alternatives.join(' or ') + '.' : '') +
    ' Check orca-wf models or clear the effort to use the model default.'
}

export function dispatchModel(agent                , selected                    , effort                    ,
  hostCall         , cwd        , explicitModel         ) {
  let catalog
  let lookupFailed = false
  const bareAntigravity = agent === 'antigravity' && !selected?.trim() && !effort?.trim()
  if (effort || selected?.trim() || bareAntigravity) {
    try { catalog = probeModels(agent,cwd,hostCall).agents[agent] }
    catch (error) {
      // Named models and bare Antigravity defaults can still be launched on hosts without catalog support.
      lookupFailed = true
      catalog = {agent,models:[],error:String(error)}
    }
  }
  const choices = catalog && !catalog.error ? catalog.models : []
  let model = launchModel(agent,selected,effort,hostCall,cwd,catalog)
  if (bareAntigravity && choices.length) {
    const fallbackId = defaultModel(catalog )
    const entry = choices.find(m => m.id === fallbackId)
    if (fallbackId && entry?.efforts.length) model = fallbackId
  }
  if (effort && !explicitModel && choices.length && !choices.some(entry => entry.id === model)) {
    throw new ModelLookupError('Saved model ' + model + ' is missing from the Orca catalog. Check orca-wf models --agent ' + agent + ' --json or pass --model.')
  }
  const catalogWarning = !bareAntigravity && catalog && !choices.length && (!lookupFailed || transient(catalog.error, 'model-row'))
    ? catalogDiagnostic(agent, catalog) : undefined
  return {...modelOptions(model,choices), catalogWarning}
}
