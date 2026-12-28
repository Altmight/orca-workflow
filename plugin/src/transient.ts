// An Orca error's message can serialize its entire response, including
// transcripts. Prefer structured error fields and never traverse result/stdout.
export function errorSignals(error: unknown) {
  const seen = new Set<object>()
  const parts: string[] = []
  function collect(value: unknown) {
    if (typeof value === 'string') {
      parts.push(value)
      return
    }
    if (!value || typeof value !== 'object' || seen.has(value) || seen.size >= 16) return
    seen.add(value)
    const row = value as Record<string, unknown>
    if (row.timeout === true || row.timedOut === true) parts.push('ETIMEDOUT')
    for (const key of ['code','errno','stderr','cause','error']) collect(row[key])
    if (row.payload) collect(row.payload)
    // A wrapper may add its own plain diagnostic alongside a host payload.
    if (typeof row.message === 'string' && (!row.payload || !/^\s*[\[{]/.test(row.message))) parts.push(row.message)
  }
  collect(error)
  return parts.join('\n')
}

function permanent(signals: string) {
  // Match diagnostic tokens regardless of word order, punctuation or code
  // spelling (missingOptionValue, MISSING_VALUE, "option requires a value").
  const diagnostic = signals.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[\t _-]+/g, ' ')
  return /permission|denied|forbidden|unauthori[sz]ed|unauthenticated|\bauth(?:entication|ori[sz]ation)?\b|EACCES|EPERM/i.test(diagnostic) ||
    /invalid|validation|schema|config|unsupported|ENOENT|EINVAL/i.test(diagnostic) ||
    /bad request|not found|consumer fenced|run required|conflict|unrecogni[sz]ed|syntax error/i.test(diagnostic) ||
    /\b(?:arg(?:ument)?s?|options?|flags?|values?|param(?:eter)?s?|operands?|positionals?|usage)\b/i.test(diagnostic) ||
    /\b(?:missing|required|requires?|must be|too many|too few|not enough|out of range)\b/i.test(diagnostic) ||
    /(?:\b(?:duplicate|unknown|unexpected|expected)\s+['"\x60]?--|--[\w-]+['"\x60]?\s+(?:expects?|needs?|must|takes?|provided twice)\b)/i.test(signals)
}

export function transient(error: unknown, context?: 'model-row') {
  const signals = errorSignals(error)
  // Permanent codes and their prose equivalents take precedence over a
  // timeout or startup diagnostic elsewhere in the same error chain.
  if (permanent(signals)) return false
  // A model row already identifies its agent. Other host errors must name it.
  if (context === 'model-row' && /^\s*couldn['\u2019]?t start\b/im.test(signals)) return true
  return /\b(?:ETIMEDOUT|ECONNRESET|EPIPE|ECONNREFUSED|runtime_unavailable)\b|socket hang up|transport channel closed|\bantigravity (?:lost track of its models|couldn['\u2019]t start)\b/i.test(signals)
}
