import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

// Use the family validator shipped with each root. Scope only its encoding
// walk, restoring ROOT before the independent regression fixtures run.
const family = String.raw`
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import check_v04 as v
from unittest.mock import patch
errors = []
names = v.check_skills(errors)
v.check_registry(names, errors)
v.check_venue_guides(errors)
v.check_resources_and_scripts(errors)
root = Path(sys.argv[1]).parents[1]
for name in sorted(set(names)):
    if not name.startswith('ccf-') or Path(name).name != name:
        raise ValueError('Invalid registered skill name')
    with patch.object(v, 'ROOT', root / name, create=True):
        v.check_text_encodings(errors)
for check in (v.check_encoding_regressions, v.check_prose_regressions,
              v.check_review_regressions, v.check_artifact_regressions,
              v.check_path_privacy_regressions, v.check_markdown_link_regressions):
    check(errors)
if errors:
    print('\n'.join(map(str, errors[:5])))
    sys.exit(1)
`

function python(args) {
  const run = spawnSync(process.platform === 'win32' ? 'python' : 'python3',['-B',...args],{
    encoding:'utf8', timeout:120000, windowsHide:true, maxBuffer:1024*1024,
    env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',PYTHONIOENCODING:'utf-8',PYTHONUTF8:'1'}
  })
  if (run.status !== 0 || /^\[ERROR\]|(?:findings\s*:\s*[1-9]|\b[1-9]\d* findings)/im.test(run.stdout)) {
    return run.error?.message || (run.stderr || run.stdout).trim().slice(-600) || 'exit ' + run.status
  }
}

function brokenLinks(root, name, allLinks, safe) {
  const file = join(root,name)
  const markdown = readFileSync(file,'utf8').replace(/^(?:\s*)(\x60{3,}|~{3,}).*?^\s*\1\s*$/gms,'')
    .replace(/\x60[^\x60\n]*\x60/g,'')
  const broken = []
  for (const match of markdown.matchAll(/(?:\[[^\]\n]*\]\(\s*|^\s*\[[^\]\n]+\]:\s*)(?:<([^>\n]+)>|((?:[^\s()]|\([^()\n]*\))+))/gm)) {
    let link = (match[1] ?? match[2]).split(/[?#]/)[0]
    if (!link || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(link) && !isAbsolute(link)) continue
    try { link = decodeURIComponent(link) } catch { broken.push(link); continue }
    const target = resolve(dirname(file),link)
    const rel = relative(root,target)
    // Installed skill trees omit the repository's sibling docs directory.
    // Match the resolved destination, never just a "docs" substring.
    if (!allLinks && /^ccf-[^/]+\/references\/exemplars\//i.test(name) &&
        (/\.pdf$/i.test(link) || (!isAbsolute(link) && rel.startsWith('docs' + sep)))) continue
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || !safe(target) || !existsSync(target)) broken.push(link)
  }
  return broken.map(link => name + ' -> ' + link)
}

export function inventoryIssues(side, skills, files) {
  const empty = new Set(skills)
  for (const name of files.keys()) empty.delete(name.split('/',1)[0])
  return [...empty].map(skill => side + ' has no inventoried files for ' + skill)
}

export function validateRoots(roots, skills, files, allLinks, safe) {
  const quick = join(roots.codex,'.system','skill-creator','scripts','quick_validate.py')
  const checks = {
    check_v04_skills: [],
    check_path_privacy: [],
    check_markdown_links: [],
    quick_validate: []
  }
  const skip = !safe(quick) || !existsSync(quick)
  if (!safe(quick)) checks.quick_validate.push('Unsafe validator path')
  for (const [side,root] of Object.entries(roots)) {
    const scripts = join(root,'ccf-common','scripts')
    const record = (suite, label, error) => {
      if (error) checks[suite].push(side + ' ' + label + ': ' + error)
    }
    record('check_v04_skills','family',existsSync(join(scripts,'check_v04.py')) ?
      python(['-c',family,scripts]) : 'Missing ccf-common/scripts/check_v04.py')
    for (const skill of skills) {
      const dir = join(root,skill)
      record('check_path_privacy',skill,python([join(scripts,'check_path_privacy.py'),dir]))
      if (!skip) record('quick_validate',skill,python([quick,dir]))
    }
    for (const name of files[side].keys()) {
      if (!/\.md$/i.test(name)) continue
      for (const issue of brokenLinks(root,name,allLinks,safe)) checks.check_markdown_links.push(side + ' ' + issue)
    }
  }
  return Object.fromEntries(Object.entries(checks).map(([suite,issues]) => [suite,{
    ok:!issues.length,errors:issues.length,...(issues.length && {issues:issues.slice(0,5)}),
    ...(suite === 'quick_validate' && skip && !issues.length && {skipped:true})
  }]))
}
