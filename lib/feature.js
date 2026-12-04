// A feature spans several repos: one requirements.md, and one part per repo,
// each a case with its own contract and scenarios. Acceptance criteria are
// covered across parts, and a rule can rely on a rule in another part.
const fs = require('fs')
const path = require('path')
const { loadContract, lintContract, parseRequirements } = require('./contract')
const runner = require('./runner')
const manifest = require('./manifest')

// dir is one feature folder, or several (the same feature in several repos); the first is its home
function loadFeature(dir) {
  const dirs = Array.isArray(dir) ? dir : [dir]
  const parts = []
  for (const d of dirs) {
    for (const name of runner.partsOf(d)) {
      if (parts.some((p) => p.name === name)) throw new Error(`part ${name} of ${path.basename(d)} is in both ${parts.find((p) => p.name === name).dir} and ${path.join(d, name)}`)
      parts.push({ name, dir: path.join(d, name), contract: loadContract(path.join(d, name, 'contract.md')) })
    }
  }
  parts.sort((a, b) => a.name.localeCompare(b.name))
  const req = dirs.map((d) => path.join(d, 'requirements.md')).find((f) => fs.existsSync(f))
  const requirements = req ? parseRequirements(fs.readFileSync(req, 'utf8')) : null
  return { name: path.basename(dirs[0]), dir: dirs[0], dirs, parts, requirements }
}

function lintFeature(f, { strict = false } = {}) {
  const errors = []
  const warnings = []
  const rules = new Map()
  for (const p of f.parts) for (const r of p.contract.rules) rules.set(p.name + '/' + r.id, r)
  for (const p of f.parts) {
    const l = lintContract(p.contract, { inFeature: true, strict })
    for (const e of l.errors) errors.push(`${p.name}: ${e}`)
    for (const w of l.warnings) warnings.push(`${p.name}: ${w}`)
    for (const r of p.contract.rules) {
      for (const dep of r.relies) {
        if (!dep.includes('/')) continue
        if (!rules.has(dep)) errors.push(`${p.name}: ${r.id} relies on ${dep}, which doesn't exist`)
        else if (dep.split('/')[0] === p.name) warnings.push(`${p.name}: ${r.id} relies on ${dep}; write it as ${dep.split('/')[1]}`)
      }
    }
    // a bug caught by another part's rule runs that part in the same scratch checkout, so it must share the repo
    for (const b of p.contract.bugs || []) {
      for (const id of b.caughtBy) {
        if (!id.includes('/')) continue
        const other = f.parts.find((x) => x.name === id.split('/')[0])
        if (!rules.has(id)) errors.push(`${p.name}: bug ${b.name}: caught by ${id}, which doesn't exist`)
        else if (other && other !== p && require('./bugs').context(other.dir).root !== require('./bugs').context(p.dir).root) errors.push(`${p.name}: bug ${b.name}: caught by ${id}, but ${other.name} runs in another repo, so it can't run with this part's bug`)
      }
    }
  }
  if (f.requirements) {
    const ids = new Set(f.requirements.acs.map((a) => a.id))
    const covered = new Map()
    for (const [qid, r] of rules) {
      for (const ac of r.covers) {
        if (!ids.has(ac)) errors.push(`${qid}: covers ${ac}, which isn't in requirements.md`)
        if (!covered.has(ac)) covered.set(ac, [])
        covered.get(ac).push(qid)
      }
    }
    for (const a of f.requirements.acs) if (!covered.has(a.id)) errors.push(`${a.id} is not covered by any rule: ${a.text}`)
    return { errors, warnings, coverage: f.requirements.acs.map((a) => ({ id: a.id, text: a.text, rules: covered.get(a.id) || [] })) }
  }
  // each part checks its covers against requirements pinned in another repo, which owns their coverage
  if (f.parts.length && f.parts.every((p) => p.contract.requirementsFrom)) return { errors, warnings, coverage: null }
  warnings.push('no requirements.md in the feature folder, so coverage is not checked')
  return { errors, warnings, coverage: null }
}

async function runFeature(dir, opts = {}) {
  const f = loadFeature(dir)
  // Rules may be given as part/ID, or as a bare ID matched in every part
  const only = opts.rules || null
  const lane = opts.lane || 'after'
  const results = []
  for (const p of f.parts) {
    // a part with no rule on a config lane has nothing to run there
    if (lane !== 'after' && !require('./lanes').rulesOn(p.contract.rules, lane).length) continue
    let rules = null
    if (only) {
      rules = only.filter((id) => !id.includes('/') || id.startsWith(p.name + '/')).map((id) => id.split('/').pop())
      rules = rules.filter((id) => p.contract.rules.some((r) => r.id === id))
      if (!rules.length) continue
    }
    const onProgress = opts.onProgress && ((e) => opts.onProgress(Object.assign({ part: p.name }, e)))
    const r = await runner.run(p.dir, Object.assign({}, opts, { rules: rules && rules.filter((id) => require('./lanes').rulesOn(p.contract.rules, lane).some((x) => x.id === id)), onProgress }))
    results.push({ part: p.name, result: r })
  }
  const merged = {
    feature: f.name,
    lane: lane === 'after' ? undefined : lane,
    parts: results.map(({ part, result }) => ({ part, manifest: result.manifest, traces: result.traces, file: result.files.md })),
    regressed: [],
    counts: {}
  }
  for (const { part, manifest: m } of merged.parts) {
    for (const x of m.regressed) merged.regressed.push(Object.assign({}, x, { id: part + '/' + x.id }))
    for (const [k, n] of Object.entries(m.counts)) merged.counts[k] = (merged.counts[k] || 0) + n
  }
  const outDir = lane === 'after' ? path.join(f.dir, '.proof') : path.join(f.dir, '.proof', 'lanes', lane)
  const md = featureMarkdown(merged, outDir)
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(merged, null, 2) + '\n')
  fs.writeFileSync(path.join(outDir, 'manifest.md'), md)
  const warnings = [...new Set(results.flatMap(({ part, result }) => (result.warnings || []).map((w) => `${part}: ${w}`)))]
  return { manifest: merged, markdown: md, files: { md: path.join(outDir, 'manifest.md'), json: path.join(outDir, 'manifest.json') }, warnings }
}

function featureMarkdown(merged, from = null) {
  const out = ['## Evidence', '']
  const LABEL = manifest.LABEL
  out.push(`Feature: ${merged.feature} · ` + merged.parts.map((p) => `${p.part}: ${p.manifest.contract}`).join(' · ') + (merged.lane ? ` · lane ${merged.lane}` : ''), '')
  if (merged.regressed.length) out.push('**Met in the baseline, not met now:** ' + merged.regressed.map((d) => `${d.id} (${LABEL[d.now]})`).join(', '), '')
  out.push('| Rule | Status | Proof |', '| --- | --- | --- |')
  for (const p of merged.parts) {
    const part = manifest.markdown(p.manifest, { regressed: [], fixed: [] }, from)
    for (const line of part.split('\n')) {
      const m = /^\| ([A-Z][A-Z0-9]*-\d+[a-z]?) (.*)$/.exec(line)
      if (m) out.push(`| ${p.part}/${m[1]} ${m[2]}`)
    }
  }
  out.push('', manifest.counts(merged.counts))
  const shots = from ? manifest.screenshots(merged.parts.flatMap((p) => (p.manifest.shots || []).map((x) => Object.assign({}, x, { scenario: `${p.part}/${x.scenario}` }))), from) : ''
  return out.join('\n') + '\n' + shots
}

module.exports = { loadFeature, lintFeature, runFeature, featureMarkdown }
