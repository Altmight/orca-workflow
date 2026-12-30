import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { checked, checkWorkerIdentity, scanOrcaValues, successful, showWorker, validReadMetadata, type Adapter } from './orca-adapter.ts'
import type { Task } from './state.ts'

const missing = 'Missing ORCA_WF_REVIEW_JSON block in review output'
const marker = '```ORCA_WF_REVIEW_JSON'
const opening = new RegExp('^' + marker,'m')
const schema = {
  verdict:'pass|fail|blocked', summary:'<concise evidence with file:line and checks>',
  checks:['<check>'], violations:['<defect or omit if empty>']
}
export const reviewContract = [
  'Keep the entire final assistant message under 900 characters to avoid Orca clipping.',
  'Return only this fenced block with compact single-line JSON and no prose preamble. Choose one verdict and omit violations if empty.',
  marker, JSON.stringify(schema), '```'
].join('\n')

function strings(value: unknown, field: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || !entry.trim())) {
    throw new Error('Invalid review ' + field)
  }
  return value.map(entry => entry.trim())
}

type ReviewVerdict = {
  verdict: 'pass' | 'fail' | 'blocked'
  summary: string
  checks: string[]
  violations: string[]
}

// JSON.parse validates the grammar. Tokenize the same source before using its
// result, since parsing alone discards shadowed object properties.
function rejectDuplicateKeys(raw: string) {
  const objects: Set<string>[] = []
  for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0,-1))
      const keys = objects.at(-1)!
      if (keys.has(key)) throw new Error('Duplicate key in ORCA_WF_REVIEW_JSON')
      keys.add(key)
    }
  }
}

export function parseReviewVerdict(text: string): ReviewVerdict | undefined {
  const fences = new RegExp('^' + marker + String.raw`[ \t]*\r?\n([\s\S]*?)\r?\n` + '```[ \t]*$', 'gm')
  let last
  for (const match of text.matchAll(fences)) last = match
  if (!last) return
  const trailing = text.slice(last.index + last[0].length)
  if (opening.test(trailing)) throw new Error('Malformed ORCA_WF_REVIEW_JSON fence')
  if (trailing.trim()) {
    throw new Error('Superseded or retracted ORCA_WF_REVIEW_JSON verdict (trailing text after the closing fence is disallowed; put only the fenced ORCA_WF_REVIEW_JSON block at the end of the reply or --report-file)')
  }
  let data
  try { data = JSON.parse(last[1]) }
  catch { throw new Error('Invalid JSON in ORCA_WF_REVIEW_JSON block') }
  rejectDuplicateKeys(last[1])
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).some(key => !Object.hasOwn(schema,key))) {
    throw new Error('Invalid review object')
  }
  const {verdict,summary} = data
  if (verdict !== 'pass' && verdict !== 'fail' && verdict !== 'blocked') throw new Error('Invalid review verdict')
  if (typeof summary !== 'string' || !summary.trim() || summary.trim().length > 4000) {
    throw new Error('Invalid review summary')
  }
  const checks = strings(data.checks,'checks')
  const violations = strings(data.violations,'violations')
  if (verdict === 'pass' && violations.length) {
    throw new Error('Contradictory review verdict: pass with non-empty violations')
  }
  return {verdict,summary:summary.trim(),checks,violations}
}

type Page = Record<string,any>
function pageSources(page: Page): Page[] {
  const sources: Page[] = []
  // The bounded scan includes shadowed outer fields from the real adapter.
  const complete = scanOrcaValues(page,value => {
    if (value && typeof value === 'object' && !Array.isArray(value)) sources.push(value)
  },(_owner,key) => key === 'result' || key === 'transcript' ? true : 'skip')
  if (!complete) throw new Error(invalidPage)
  return sources
}
const invalidPage = 'Failed or malformed review transcript page. Use --report-file <path> with the complete reply.'
function reviewPage(page: Page) {
  if (!validReadMetadata(page)) throw new Error(invalidPage)
  let rows: Page[] | undefined
  let limited: boolean | undefined
  const bookmarks = new Set<string | null>()
  let hasNextCursor = false
  for (const source of pageSources(page)) {
    if ([source.transcript,source.result].some(value => value != null && (typeof value !== 'object' || Array.isArray(value))) ||
        (source.limited !== undefined && typeof source.limited !== 'boolean') ||
        [source.nextCursor,source.cursor].some(value => value != null && (typeof value !== 'string' || !value.trim()))) {
      throw new Error(invalidPage)
    }
    // A wrapper cannot redirect a transcript to a different continuation
    // or declare EOF while the transcript still has pages.
    if (source.limited !== undefined) {
      if (limited !== undefined && limited !== source.limited) throw new Error(invalidPage)
      limited = source.limited
    }
    if (source.nextCursor !== undefined) bookmarks.add(source.nextCursor)
    if (source.cursor !== undefined) bookmarks.add(source.cursor)
    hasNextCursor ||= typeof source.nextCursor === 'string'
    if (bookmarks.size > 1) throw new Error('Conflicting review cursors. Use --report-file <path>.')
    if (!Object.hasOwn(source,'messages')) continue
    const values = source.messages
    if (!Array.isArray(values) || values.some(row => typeof row?.role !== 'string' || !row.role || row.role !== row.role.trim().toLowerCase()) ||
        (rows && !isDeepStrictEqual(rows,values))) throw new Error(invalidPage)
    rows = values
  }
  if (limited && !hasNextCursor) {
    throw new Error('Incomplete clipped review transcript: limited without nextCursor. Use --report-file <path>.')
  }
  return {rows,limited,next:bookmarks.values().next().value}
}
const PAGE_ITEM_CLIPPING_WARNING = /^Oversized (?:transcript text|tool input) was clipped\.?$/i
const NON_TEXT_BLOCKS = new Set(['tool-call','tool-result','image-ref','image','file','reasoning','thinking'])

function scanPageClipping(source?: Page) {
  if (source?.clipped || source?.truncated) return {hard:true, item:false}
  if (!source?.warnings && !source?.warning) return {hard:false, item:false}
  // Scan warning metadata only. A valid review can itself discuss clipping.
  let hard = false, item = false
  const complete = scanOrcaValues([source.warning,source.warnings],(value,key) => {
    if (typeof value === 'string') {
      if (PAGE_ITEM_CLIPPING_WARNING.test(value.trim())) item = true
      else if (/clipp(?:ed|ing)|truncat(?:ed|ion)/i.test(value)) hard = true
    } else if (value === true && /clipped|truncated/i.test(key)) {
      hard = true
    }
  })
  return {hard:hard || !complete, item}
}

const interrupted = /^(?:length|max_tokens|max_output_tokens|content_filter|error|failed|cancelled|canceled|aborted|interrupted|incomplete|truncated|clipped)$/i

function interruptedTurn(source?: Page) {
  if (source?.incomplete === true || source?.error) return true
  if (['finishReason','finish_reason','stopReason','stop_reason','status','state'].some(key => {
    const value = source?.[key]
    return typeof value === 'string' && interrupted.test(value.trim().replace(/[ -]/g,'_'))
  })) return true
  return scanPageClipping(source).hard
}

function itemClippedTurn(source?: Page) {
  return scanPageClipping(source).item
}

// Every representation must agree, including a block list with no prose.
function assistantText(message: Page): string {
  const views = new Set<string>()
  const add = (text: string) => views.add(text.replace(/\r\n/g,'\n').trimEnd())
  for (const field of ['blocks','content','text']) {
    const value = message[field]
    if (value === undefined) continue
    if (field !== 'blocks' && typeof value === 'string') {
      add(value)
      continue
    }
    if (field === 'text' || !Array.isArray(value)) throw new Error(invalidPage)
    const parts: string[] = []
    for (const block of value) {
      if (!block || typeof block !== 'object' || Array.isArray(block) || typeof block.type !== 'string') {
        throw new Error(invalidPage)
      }
      if (NON_TEXT_BLOCKS.has(block.type)) continue
      if (block.type !== 'text' || typeof block.text !== 'string') throw new Error(invalidPage)
      parts.push(block.text)
    }
    add(parts.join('\n'))
  }
  if (views.size > 1) throw new Error(invalidPage)
  // A tool event can echo a fence but cannot supply the reviewer's verdict.
  if (message.type === 'tool-call' || message.type === 'tool-result') return ''
  return views.values().next().value ?? ''
}

export function lastHelperReply(pages: Page[]) {
  for (const page of pages.slice().reverse()) {
    const message = reviewPage(page).rows?.findLast(row => row.role === 'assistant')
    if (message) return assistantText(message)
  }
  return ''
}

export function extractReviewVerdict(pages: Page[]) {
  let text = ''
  let finalClipped = false
  let pageHardClipped = false, pageItemClipped = false
  for (const page of pages) {
    for (const source of pageSources(page)) {
      const clipping = scanPageClipping(source)
      if (clipping.hard) pageHardClipped = true
      if (clipping.item) pageItemClipped = true
    }
  }
  const clippingError = 'Orca transcript clipping interrupted ORCA_WF_REVIEW_JSON. Retry with --report-file <path> containing the complete fenced reply.'
  for (const [index,page] of pages.entries()) {
    const {rows,limited} = reviewPage(page)
    if (index === pages.length - 1 && (!rows || limited)) {
      throw new Error(invalidPage)
    }
    for (const message of rows ?? []) {
      if (message?.role !== 'assistant') continue
      const nested = [message.blocks,message.content].filter(Array.isArray).flat()
      if (itemClippedTurn(message) || nested.some(itemClippedTurn)) pageItemClipped = true
      // A clipped turn may have lost all of its text, leaving only tool events.
      if (interruptedTurn(message) || nested.some(interruptedTurn)) {
        text = '… (truncated)'
        finalClipped = true
        continue
      }
      // Every assistant message supersedes the prior turn, even across pages
      // and even when it contains only non-text blocks and no review text.
      finalClipped = false
      text = assistantText(message)
    }
  }
  if (finalClipped || pageHardClipped || /(?:…|\.\.\.)\s*\(truncated\)/i.test(text)) throw new Error(clippingError)
  if (!opening.test(text)) {
    throw new Error(missing + ' in final assistant turn (superseded or retracted). ' +
      (pageItemClipped ? clippingError : 'Use --report-file <path>.'))
  }
  if (!text.trimEnd().endsWith('```')) throw new Error('Malformed or superseded review verdict. ' + clippingError)
  let parsed: ReviewVerdict | undefined
  try { parsed = parseReviewVerdict(text) }
  catch (error) {
    if (pageItemClipped) {
      throw new Error((error instanceof Error ? error.message : String(error)) + '. ' + clippingError, {cause:error})
    }
    throw error
  }
  if (!parsed) throw new Error('Malformed ORCA_WF_REVIEW_JSON fence. ' + clippingError)
  return parsed
}

export function readReviewPages(call: Adapter, review: Task, maxPages = 200) {
  const pages: Page[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  while (pages.length < maxPages) {
    let page: Page
    try {
      page = checked(call(['worker-read','--dispatch',review.dispatchId,'--source','auto','--limit','50',
        ...(cursor ? ['--cursor',cursor] : [])],review.cwd),'worker-read')
      for (const source of pageSources(page)) checkWorkerIdentity(source,review.dispatchId,review.orcaTaskId)
    } catch (error) {
      throw new Error(invalidPage + ' ' + String(error),{cause:error})
    }
    pages.push(page)
    const {rows,limited,next} = reviewPage(page)
    // Cursor-only bookmarks may lead to another page, but cannot establish EOF.
    if (!rows && (!next || next === cursor || limited === false)) throw new Error(invalidPage)
    // Orca echoes the last cursor at EOF. Legacy responses may omit limited.
    if (!next) return pages
    if (seen.has(next)) {
      if (next === cursor && (limited === false || (limited === undefined && !rows?.length))) return pages
      throw new Error('Invalid or repeated review cursor (pagination cycle)')
    }
    // An unseen bookmark at the hard cap leaves the transcript unverifiable.
    if (pages.length === maxPages) break
    if (limited === false) return pages
    seen.add(next)
    cursor = next
  }
  throw new Error('Review transcript exceeded pagination limit (' + maxPages + ' pages); refusing to parse incomplete transcript')
}

export function readSettledVerdict(call: Adapter, review: Task, report?: string) {
  if (!successful(showWorker(call,review),review)) throw new Error('Review worker ' + review.id + ' is not settled yet')
  return readVerdict(call,review,report)
}

export function readVerdict(call: Adapter, review: Task, report?: string) {
  if (!report) return extractReviewVerdict(readReviewPages(call,review))
  const parsed = parseReviewVerdict(readFileSync(report,'utf8').replace(/^\uFEFF/,''))
  if (!parsed) throw new Error(missing)
  return parsed
}
