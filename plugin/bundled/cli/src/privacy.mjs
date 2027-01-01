// Conservative, local tripwires. A negative match is never a privacy guarantee.
function normalize(value        ) {
  return value.normalize('NFKC').replace(/\p{Cf}/gu,'')
}

// Free-form engineering feedback can discuss a field by name. Reject both
// assignments and shell flags followed by a separate argument.
const credential = /(?:private[_ -]?key|password|passwd|api[_ -]?key|access[_ -]?key|secret|token|authorization|cookie|credential)s?/.source
const assignment = new RegExp(credential + String.raw`["']?\s*[:=]\s*\S`,'i')
const flagValue = new RegExp('--?' + credential + String.raw`["']?\s+\S`,'i')
function hasSensitiveValue(text        ) {
  return assignment.test(text) || flagValue.test(text) ||
    /-----\s*(?:begin|end)[A-Z0-9 -]*private key|[?&](?:[\w.-]+[-_])?(?:sig|signature|key|auth)=|https?:\/\/[^\s"'<>?]*\?/i.test(text) ||
    /\b(?:bearer|basic)\s+[\w.+/=-]{6,}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}/i.test(text)
}

export function checkPrompt(...values                        ) {
  if (values.some(value=>value && hasSensitiveValue(normalize(value)))) {
    throw new Error('Remove credentials and query URLs before sharing task text.')
  }
}

export function hasCredential(text        ) {
  return hasSensitiveValue(text) || /private[_ -]?key|(?:password|passwd|api[_ -]?key|access[_ -]?key|secret|token|authorization|cookie|credential)s?["']?(?:\s*[:=]|\s+\S)/i.test(text) ||
    text.includes('@') && /[\w.+-]{1,64}:[^\s/]+@[\w.-]+/i.test(text)
}

export function hasPrivateData(value        ) {
  const text = normalize(value)
  return hasCredential(text) ||
    /zotero|item[_ -]?key|library[_ -]?(?:key|id|data)|cite[_ -]?key|citationItems|manuscript|unpublished|private (?:draft|path|result)|paper draft|私稿|未发表|未公开|文献库|稿件|手稿|草稿|论文\s*(?:原文|正文|初稿|全文|内容)|私有路径/i.test(text) ||
    /[A-Za-z]:[\\/]|(?:^|[\s"'=:([,])[/\\]\S|[\\/](?:home|users|private|root|mnt|var|tmp)[\\/]|~[\\/]|file:\/|\\\\|%userprofile%|\$(?:env:|\{)?(?:home|userprofile)\b/i.test(text) ||
    text.includes('@') && /[\w.+-]{1,64}@[\w.-]+\.\w+/.test(text)
}

export function checkVerifyCommand(command         ) {
  if (command && hasPrivateData(command)) {
    throw new Error('Remove credentials, private data and absolute paths from --verify-cmd. Use a trusted project script.')
  }
}
