import { closeSync, openSync, readSync } from 'node:fs'
import { rejectDuplicateKeys } from './finish.mjs'
import { hasPrivateData } from './privacy.mjs'

const brief = ['handoff_type','target_component','trigger_stage','problem_summary','minimal_repro',
  'domain_constraints','acceptance_criteria','non_goals']
const attestations = ['no_manuscript_text','no_zotero_data','synthetic_repro_only']
const result = ['verification_results','change_scope','residual_risks']

function exact(value         , fields          )                                          {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !fields.includes(key))) throw new Error('Expected an object with only the documented fields')
  for (const name of fields) if (!Object.hasOwn(value,name)) throw new Error('Missing ' + name)
}

function inspect(name        , value         ) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) {
    throw new Error('Expected compact nonempty text in ' + name)
  }
  const text = value.normalize('NFKC')
  // Reject opaque encodings and path expansions in prose as well as the target.
  if (hasPrivateData(text) || /[\p{Cc}\p{Cf}\p{Cs}\\]|%[\da-f]{2}|%[\w]+%|\$\w|\$\{|[\w+.-]+:\/|(?:^|[^\w.-])\/|\.\.\/|[a-z\d+/=_-]{64,}/iu.test(text) ||
      /(?:\b(?:draft|preprint|doi|bibliography|abstract)\b|author\s*[:=]|10\.\d{4,9}\/|未出版|摘要|作者[:：]|实验结果|实验数据|真实数据|真实样本)/i.test(text)) {
    throw new Error('Potentially sensitive or opaque content in ' + name)
  }
  return text.trim()
}

// Never surface JSON.parse diagnostics, filenames, field values or unknown keys.
export function validateHandoff(raw        , kind        , item         ) {
  if (kind !== 'check' && kind !== 'result') throw new Error('Expected handoff check or handoff result')
  let data
  try { data = JSON.parse(raw) } catch { throw new Error('Invalid handoff JSON') }
  rejectDuplicateKeys(raw,'handoff JSON')
  if (kind === 'check') {
    if (item !== undefined) throw new Error('Unexpected item for handoff check')
    exact(data,[...brief,'privacy_attestation'])
    exact(data.privacy_attestation,attestations)
    for (const name of attestations) {
      if (data.privacy_attestation[name] !== true) throw new Error('Expected literal true for ' + name)
    }
    for (const name of brief) inspect(name,data[name])
    const target = data.target_component
    if (!target.split('/').every(part => /^[\w.-]+$/.test(part) && !part.endsWith('.') &&
        !/^(?:users|home|appdata|\.git|\.ssh|\.env|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) {
      throw new Error('Expected a repository-relative target_component with simple slash-separated names')
    }
    const repro = (data.minimal_repro          ).normalize('NFKC').replace(/[-_‐-―\s]+/g,' ')
    if (!/^synthetic:\s*\S/i.test(repro) ||
        /\b(?:non ?synthetic|not (?:\w+ ){0,3}synthetic|(?:real(?: world)?|actual|original|production|live) (?:user |customer )?(?:data(?:set)?|inputs?|records?|samples?|files?|examples?|fixtures?|logs?|rows?))\b|非合成|不(?:是|用|使用)?合成|真实(?:输入|记录|样例|文件)|生产数据/i.test(repro)) {
      throw new Error('Start minimal_repro with synthetic: and describe a generated fixture')
    }
  } else {
    exact(data,[...result,'item'])
    if (!item || !/^[1-9]\d*$/.test(item) || !Number.isSafeInteger(data.item) || String(data.item) !== item) {
      throw new Error('Result item must match the original --item number')
    }
    const checks = inspect('verification_results',data.verification_results)
    inspect('change_scope',data.change_scope)
    inspect('residual_risks',data.residual_risks)
    const invalid = () => new Error('State the check and exit code or explain why it was not run in verification_results')
    let start = 0
    for (const match of checks.matchAll(/\bexit\b(?:\s+code\b)?/gi)) {
      const name = checks.slice(start,match.index)
      const code = /^\s+\d+(?:[.,;)](?=\s|$)|(?=\s|$))/.exec(checks.slice(match.index + match[0].length))
      if (!/\p{L}/u.test(name) || !code) throw invalid()
      start = match.index + match[0].length + code[0].length
    }
    if (!start && !/\bnot run:\s*\S/i.test(checks)) throw invalid()
  }
  return {ok:true,kind,item,humanReviewRequired:true,
    text:'Local checks passed. Inspect all content manually before sharing. Nothing was sent.'}
}

export function checkHandoff(kind        , file        , item         ) {
  const bytes = Buffer.alloc(16385)
  let n = 0, raw
  try {
    const fd = file === '-' ? 0 : openSync(file,'r')
    try {
      while (n < bytes.length) {
        const count = readSync(fd,bytes,n,bytes.length-n,null)
        if (!count) break
        n += count
      }
    } finally { if (file !== '-') closeSync(fd) }
    raw = new TextDecoder('utf8',{fatal:true}).decode(bytes.subarray(0,n))
  } catch { throw new Error('Cannot read UTF-8 handoff input') }
  if (n >= bytes.length) throw new Error('Handoff input exceeds 16 KiB')
  return validateHandoff(raw,kind,item)
}
