import { readFileSync } from 'node:fs'
import { checked, getOuterEnvelope, reviewSettled, showWorker, type Adapter } from './orca-adapter.ts'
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

export function parseReviewVerdict(text: string): ReviewVerdict | undefined {
  const fences = new RegExp('^' + marker + String.raw`[ \t]*\r?\n([\s\S]*?)\r?\n` + '```[ \t]*$', 'gm')
  let last
  for (const match of text.matchAll(fences)) last = match
  if (!last) return
  if (opening.test(text.slice(last.index + last[0].length))) throw new Error('Malformed ORCA_WF_REVIEW_JSON fence')
  let data
  try { data = JSON.parse(last[1]) }
  catch { throw new Error('Invalid JSON in ORCA_WF_REVIEW_JSON block') }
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
  const outer = getOuterEnvelope(page)
  const result = page?.result && typeof page.result === 'object' && !Array.isArray(page.result) ? page.result : undefined
  return [page?.transcript,page,result?.transcript,result,outer?.transcript,outer]
    .filter((source): source is Page => Boolean(source && typeof source === 'object' && !Array.isArray(source)))
}
function messages(page: Page) {
  for (const source of pageSources(page)) if (Array.isArray(source.messages)) return source.messages
  return []
}
function warnings(page: Page) {
  return pageSources(page).flatMap(source => [source.warnings,source.transcript?.warnings])
}

export function extractReviewVerdict(pages: Page[]) {
  const texts: string[] = []
  const clipped = pages.some(page => warnings(page).some(w => /clipp(?:ed|ing)|truncated/i.test(String(w))))
  const clippingError = 'Orca transcript clipping interrupted ORCA_WF_REVIEW_JSON. Retry with --report-file <path> containing the complete fenced reply.'
  for (const page of pages) {
    for (const message of messages(page)) {
      if (message?.role !== 'assistant' || message.type === 'tool-call' || message.type === 'tool-result') continue
      // Structured blocks take precedence over any flattened tool output.
      const blocks = message.blocks ?? message.content
      if (Array.isArray(blocks) && blocks.length) {
        for (const block of blocks) {
          if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
        }
      } else if (typeof message.text === 'string') texts.push(message.text)
      else if (typeof message.content === 'string') texts.push(message.content)
    }
  }
  for (const text of texts.reverse()) {
    const truncated = /(?:…|\.\.\.)\s*\(truncated\)/i.test(text)
    if (!opening.test(text)) {
      if (truncated) throw new Error(clippingError)
      continue
    }
    try {
      const parsed = parseReviewVerdict(text)
      if (!parsed) throw new Error('Malformed ORCA_WF_REVIEW_JSON fence')
      return parsed
    } catch (error) {
      if (clipped || truncated) throw new Error(clippingError)
      throw error
    }
  }
  throw new Error(clipped ? clippingError : missing)
}

export function readReviewPages(call: Adapter, review: Task, maxPages = 200) {
  const pages: Page[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  while (pages.length < maxPages) {
    const page = checked(call(['worker-read','--dispatch',review.dispatchId,'--source','auto','--limit','50',
      ...(cursor ? ['--cursor',cursor] : [])],review.cwd))
    pages.push(page)
    const outer = getOuterEnvelope(page)
    const result = page.result && typeof page.result === 'object' && !Array.isArray(page.result) ? page.result : undefined
    const pick = (key: string) => page[key] ?? page.transcript?.[key] ?? outer?.[key] ?? outer?.transcript?.[key] ??
      result?.[key] ?? result?.transcript?.[key]
    const next = pick('nextCursor') ?? pick('cursor')
    const limited = pick('limited')
    // Orca echoes the last cursor at EOF. Legacy responses may omit limited.
    if (!next) return pages
    if (typeof next !== 'string') throw new Error('Invalid or repeated review cursor (pagination cycle)')
    if (seen.has(next)) {
      if (next === cursor && (limited === false || (limited === undefined && !messages(page).length))) return pages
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
  if (!reviewSettled(showWorker(call,review))) throw new Error('Review worker ' + review.id + ' is not settled yet')
  return readVerdict(call,review,report)
}

export function readVerdict(call: Adapter, review: Task, report?: string) {
  if (!report) return extractReviewVerdict(readReviewPages(call,review))
  const parsed = parseReviewVerdict(readFileSync(report,'utf8').replace(/^\uFEFF/,''))
  if (!parsed) throw new Error(missing)
  return parsed
}
