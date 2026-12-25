import { readFileSync } from 'node:fs'
import { reviewSettled, type Adapter } from './orca-adapter.ts'
import type { Task } from './state.ts'

const missing = 'Missing ORCA_WF_REVIEW_JSON block in review output'
const opening = /^```ORCA_WF_REVIEW_JSON/m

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
  const fences = /^```ORCA_WF_REVIEW_JSON[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm
  let last
  for (const match of text.matchAll(fences)) last = match
  if (!last) return
  if (opening.test(text.slice(last.index + last[0].length))) throw new Error('Malformed ORCA_WF_REVIEW_JSON fence')
  let data
  try { data = JSON.parse(last[1]) }
  catch { throw new Error('Invalid JSON in ORCA_WF_REVIEW_JSON block') }
  if (!data || typeof data !== 'object' || Array.isArray(data) ||
      Object.keys(data).some(key => !['verdict','summary','checks','violations'].includes(key))) {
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
const messages = (page: Page) => page.transcript?.messages ?? page.messages ?? []

export function extractReviewVerdict(pages: Page[]) {
  const texts: string[] = []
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
    if (!opening.test(text)) continue
    const parsed = parseReviewVerdict(text)
    if (!parsed) throw new Error('Malformed ORCA_WF_REVIEW_JSON fence')
    return parsed
  }
  throw new Error(missing)
}

export function readReviewPages(call: Adapter, review: Task) {
  const pages: Page[] = []
  let cursor: string | undefined
  while (pages.length < 20) {
    const page = call(['worker-read','--dispatch',review.dispatchId,'--source','auto','--limit','50',
      ...(cursor ? ['--cursor',cursor] : [])],review.cwd)
    pages.push(page)
    if (!page.cursor || page.cursor === cursor || !messages(page).length) break
    cursor = page.cursor
  }
  return pages
}

export function readSettledVerdict(call: Adapter, review: Task, report?: string) {
  let shown
  try { shown = call(['worker-show','--dispatch',review.dispatchId],review.cwd) }
  catch { shown = undefined }
  if (!reviewSettled(shown)) throw new Error('Review worker ' + review.id + ' is not settled yet')
  if (!report) return extractReviewVerdict(readReviewPages(call,review))
  const parsed = parseReviewVerdict(readFileSync(report,'utf8').replace(/^\uFEFF/,''))
  if (!parsed) throw new Error(missing)
  return parsed
}
