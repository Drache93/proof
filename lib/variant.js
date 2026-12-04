// Variants: the same contract run against another version of the code, with what must
// fail stated in advance.
//
//   after   the code as it is: every rule met
//   before  the base ref's code, with the current contract and scenarios: the change's
//           new rules not met, its guards met
//   bug     the current code with one known bug put back: the rules that claim to catch
//           it not met
//
// Each variant runs in a scratch `git worktree add --detach` under the OS temp folder,
// removed afterwards. The user's working tree and index are only read. Outputs go under
// the case's .proof/variants/<name>/, apart from its manifest and baseline.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { git, root: repoRoot, commit, real, DIFF } = require('./git')
const bugs = require('./bugs')
const manifest = require('./manifest')

// Worktrees still on disk, removed on exit or Ctrl-C if a run is cut short
const live = new Set()
let hooked = false
function hook() {
  if (hooked) return
  hooked = true
  process.on('exit', () => {
    for (const w of live) remove(w)
  })
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      for (const w of live) remove(w)
      process.exit(130)
    })
  }
}

function posix(p) {
  return p.split(path.sep).join('/')
}

function skipped(rel) {
  return rel.split('/').some((part) => part === '.proof' || part === 'node_modules')
}

function copy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.cpSync(src, dst, { recursive: true, verbatimSymlinks: true, filter: (f) => !skipped(posix(path.relative(src, f))) })
}

// node_modules come from the original checkout, by symlink: at the root, and in
// top-level packages (one or two folders down) that have their own
function linkModules(root, dir) {
  const links = []
  const link = (rel) => {
    const src = path.join(root, rel, 'node_modules')
    const dst = path.join(dir, rel, 'node_modules')
    if (fs.existsSync(src) && fs.existsSync(path.join(dir, rel)) && !fs.existsSync(dst)) {
      fs.symlinkSync(src, dst, 'dir')
      links.push(dst)
    }
  }
  link('')
  const dirs = (base) => {
    try {
      return fs.readdirSync(path.join(root, base), { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map((d) => path.join(base, d.name))
    } catch {
      return []
    }
  }
  for (const a of dirs('')) {
    link(a)
    for (const b of dirs(a)) link(b)
  }
  return links
}

// A scratch checkout of the repo:
//   at null   HEAD plus the working tree's uncommitted changes and untracked files (what the user sees)
//   at <ref>  <ref>, with the current contract paths (relative to the root) laid over it
function create(root, { at = null, overlay = [] } = {}) {
  hook()
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-variant-')))
  const w = { root, dir: path.join(tmp, 'tree'), tmp, links: [] }
  live.add(w)
  try {
    const sha = commit(root, at || 'HEAD')
    if (!sha) throw new Error(at ? `no commit "${at}" in ${root}` : `${root} has no commits yet: variants need one`)
    // the repo's hooks (a post-checkout that installs packages, say) don't run in a scratch checkout
    git(root, ['-c', 'core.hooksPath=' + os.devNull, 'worktree', 'add', '--detach', '-q', w.dir, sha])
    if (!at) {
      const changes = git(root, [...DIFF, 'HEAD'])
      if (changes.trim()) git(w.dir, ['apply', '--binary', '--whitespace=nowarn', '-'], { input: changes })
      const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
      for (const rel of untracked) if (!skipped(rel)) copy(path.join(root, rel), path.join(w.dir, rel))
    } else {
      for (const rel of overlay) {
        const dst = path.join(w.dir, rel)
        fs.rmSync(dst, { recursive: true, force: true })
        if (fs.existsSync(path.join(root, rel))) copy(path.join(root, rel), dst)
      }
    }
    w.links = linkModules(root, w.dir)
  } catch (err) {
    remove(w)
    throw err
  }
  return w
}

function remove(w) {
  if (!live.has(w)) return
  live.delete(w)
  // the links go first, so nothing below can ever reach the original node_modules
  for (const l of w.links) {
    try {
      fs.unlinkSync(l)
    } catch {}
  }
  git(w.root, ['worktree', 'remove', '--force', w.dir], { allowFail: true })
  fs.rmSync(w.tmp, { recursive: true, force: true })
  git(w.root, ['worktree', 'prune'], { allowFail: true })
}

function slug(s) {
  return String(s).replace(/[^\w.-]+/g, '_')
}

// Runs parts of a feature (or one case) as a variant. parts: [{ dir, rules, label }], all in
// the repo of the first. spec: { at: <ref> } or { bug } (a parsed ## Bugs entry of the first part).
// Returns { name, status: 'ran' | 'stale' | 'unavailable', reason, runs: [{ dir, label, result }] }
async function runVariant(parts, spec, opts = {}) {
  const runner = require('./runner')
  const cases = parts.map((p) => Object.assign({}, p, { c: runner.loadCase(p.dir) }))
  const ctx = bugs.context(cases[0].c.dir)
  const name = spec.bug ? 'bug-' + slug(spec.bug.name) : 'at-' + slug(spec.at)
  const out = { name, status: 'ran', runs: [] }
  if (!ctx.root) return Object.assign(out, { status: 'unavailable', reason: `${ctx.cwd} isn't in a git repo: variants run the code in a scratch git worktree` })
  for (const p of cases) {
    const other = bugs.context(p.c.dir)
    if (other.root !== ctx.root) return Object.assign(out, { status: 'unavailable', reason: `${p.label || p.dir} runs in another repo (${other.root}), so it can't share this variant` })
  }
  const owned = cases.flatMap((p) => bugs.contractPaths(p.c))
  const excludes = bugs.relPaths(ctx.root, owned)
  let patch = null
  if (spec.bug) {
    patch = bugs.patchFor(spec.bug, ctx, excludes)
    if (patch.status) return Object.assign(out, patch)
  }
  const w = create(ctx.root, spec.at ? { at: spec.at, overlay: excludes } : {})
  try {
    if (patch) {
      const applied = bugs.applyPatch(w.dir, patch, ctx)
      if (applied.status) return Object.assign(out, applied)
    }
    const map = (p) => {
      const rel = path.relative(ctx.root, real(p))
      return rel.startsWith('..') || path.isAbsolute(rel) ? p : path.join(w.dir, rel)
    }
    for (const p of opts.replay ? [] : cases) {
      const variant = { name, cwd: map(path.resolve(p.c.dir, p.c.config.cwd)), scenarioDir: map(p.c.scenarioDir) }
      const onProgress = opts.onProgress && ((e) => opts.onProgress(Object.assign({}, e, { part: [p.label, spec.bug ? 'bug ' + spec.bug.name : 'at ' + spec.at].filter(Boolean).join(' · ') })))
      const result = await runner.run(p.dir, Object.assign({}, opts, { rules: p.rules || opts.rules || null, onProgress, variant }))
      out.runs.push({ dir: p.dir, label: p.label || null, result })
    }
    if (opts.replay) out.replay = await runner.replay(cases[0].dir, opts.replay.scenario, opts.replay.seed, { times: opts.replay.times, variant: { name, cwd: map(path.resolve(cases[0].c.dir, cases[0].c.config.cwd)), scenarioDir: map(cases[0].c.scenarioDir) } })
    return out
  } finally {
    remove(w)
  }
}

// Replays one seed in a variant (proof replay --bug / --at)
async function replayVariant(dir, spec, scenario, seed, { times = 1 } = {}) {
  const r = await runVariant([{ dir, rules: [] }], spec, { replay: { scenario, seed, times } })
  if (r.status !== 'ran') throw new Error(`${r.name}: ${r.status}: ${r.reason}`)
  return Object.assign(r.replay, { variant: r.name })
}

// Did a bug variant catch the bug? Each caught-by rule's status with the bug in:
// caught when any is not met (failing, crashing or unable to run); missed when all are met
function verdict(bug, ran, qualify = (id) => id) {
  if (ran.status !== 'ran') return { status: ran.status, reason: ran.reason, by: [], met: [] }
  const statuses = new Map()
  for (const run of ran.runs) for (const r of run.result.manifest.rules) statuses.set(qualify(r.id, run.label), r)
  const by = []
  const met = []
  const evidence = []
  for (const id of bug.caughtBy) {
    const r = statuses.get(id)
    if (!r) continue
    if (r.status === 'pass') met.push(id)
    else if (r.status !== 'human' && r.status !== 'waived') {
      by.push(id)
      evidence.push(`${id} ${manifest.LABEL[r.status]}: ${manifest.evidence(r)}`)
    }
  }
  return { status: by.length ? 'caught' : 'missed', by, met, evidence: evidence[0] || null }
}

// Finds bugs by name: "name" in any part, or "part/name"
function findBugs(parts, names, all) {
  const out = []
  for (const p of parts) {
    for (const b of p.contract.bugs || []) {
      const q = p.name ? `${p.name}/${b.name}` : b.name
      if (all || names.includes(b.name) || names.includes(q)) out.push({ part: p, bug: b, id: q })
    }
  }
  for (const n of names) if (!out.some((x) => x.bug.name === n || x.id === n)) throw new Error(`no bug "${n}" in the ## Bugs table${parts.length > 1 ? ' of any part' : ''}`)
  return out
}

// The parts a bug runs in: its own part (the rules it names there), and any other part
// whose rule it names as part/ID
function bugParts(entry, parts) {
  const own = entry.part
  const byPart = new Map()
  for (const id of entry.bug.caughtBy) {
    const [pn, rid] = id.includes('/') ? id.split('/') : [own.name, id]
    if (!byPart.has(pn)) byPart.set(pn, [])
    byPart.get(pn).push(rid)
  }
  const list = [{ dir: own.dir, label: own.name, rules: byPart.get(own.name) || [] }]
  for (const [pn, rules] of byPart) {
    if (pn === own.name) continue
    const p = parts.find((x) => x.name === pn)
    if (p) list.push({ dir: p.dir, label: p.name, rules })
  }
  return list
}

// The parts of a target: [{ name, dir, contract }]; name is null for a lone case
function partsOf(target) {
  const { loadContract } = require('./contract')
  if (target.kind === 'feature') return require('./feature').loadFeature(target.dirs || target.dir).parts
  return [{ name: null, dir: target.dir, contract: loadContract(path.join(target.dir, 'contract.md')) }]
}

// The rules of a run, keyed as the manifest shows them: ID, or part/ID in a feature
function ruleMap(runs) {
  const m = new Map()
  for (const { label, manifest: man } of runs) for (const r of man.rules) m.set(label ? `${label}/${r.id}` : r.id, r)
  return m
}

// proof prove: after, before (with base) and every bug, judged together, written as one manifest
async function prove(target, opts = {}) {
  const runner = require('./runner')
  const feature = require('./feature')
  const parts = partsOf(target)
  const runOpts = { seeds: opts.seeds, mode: opts.mode, onProgress: opts.onProgress }
  const out = { target: target.dir, base: opts.base || null, strict: !!opts.strict }

  // after: the code as it is, an ordinary run (the case's manifest and baseline as usual)
  let afterRuns
  let written
  if (target.kind === 'feature') {
    const f = await feature.runFeature(target.dirs || target.dir, runOpts)
    afterRuns = f.manifest.parts.map((p) => ({ label: p.part, manifest: p.manifest, traces: p.traces }))
    written = { markdown: f.markdown, json: f.manifest, files: f.files, regressed: f.manifest.regressed }
  } else {
    const r = await runner.run(target.dir, runOpts)
    afterRuns = [{ label: null, manifest: r.manifest, traces: r.traces }]
    written = { markdown: r.markdown, json: r.manifest, files: r.files, regressed: r.manifest.regressed }
  }
  const after = ruleMap(afterRuns)
  out.after = { runs: afterRuns, regressed: written.regressed }

  out.before = opts.base ? await runBefore(parts, opts.base, after, runOpts) : null
  out.bugs = await runBugs(parts, runOpts)

  judge(out)
  const md = written.markdown.replace(/\n+$/, '\n') + sections(out)
  const json = Object.assign({}, written.json, { prove: { base: out.base, before: out.before, bugs: out.bugs, ok: out.ok, failures: out.failures, warnings: out.warnings } })
  fs.writeFileSync(written.files.md, md)
  fs.writeFileSync(written.files.json, JSON.stringify(json, null, 2) + '\n')
  return Object.assign(out, { markdown: md, files: written.files })
}

// before: the base's code with the current contract, each after rule judged against its
// result after: new (not met before), held or broken (a guard), flagged (met before too)
async function runBefore(parts, base, after, runOpts = {}) {
  const rows = []
  const runs = []
  for (const p of parts) {
    const ran = await runVariant([{ dir: p.dir, label: p.name }], { at: base }, runOpts)
    if (ran.status !== 'ran') throw new Error(`before (${base}): ${ran.reason}`)
    runs.push({ label: p.name, manifest: ran.runs[0].result.manifest, traces: ran.runs[0].result.traces })
  }
  const before = ruleMap(runs)
  const guards = new Map()
  for (const p of parts) for (const r of p.contract.rules) guards.set(p.name ? `${p.name}/${r.id}` : r.id, r.guard)
  for (const [id, a] of after) {
    if (a.status === 'human' || a.status === 'waived') continue
    const b = before.get(id)
    const was = b ? b.status : 'cant-run'
    const guard = guards.get(id) || null
    let v
    if (guard) v = was === 'pass' ? 'held' : 'broken'
    else if (was !== 'pass') v = 'new'
    else v = a.status === 'pass' ? 'flagged' : 'regressed'
    rows.push({ id, title: a.title, guard, before: was, after: a.status, verdict: v, evidence: b && was !== 'pass' ? manifest.evidence(b) : null })
  }
  return { ref: base, rules: rows, traces: Object.fromEntries(runs.map((r) => [r.label || 'case', r.traces])) }
}

// bugs: each put back into the current code, judged by the rules that claim to catch it
async function runBugs(parts, runOpts = {}) {
  const out = []
  for (const entry of findBugs(parts, [], true)) {
    const list = bugParts(entry, parts)
    const ran = await runVariant(list, { bug: entry.bug }, runOpts)
    const qualify = (id, label) => (label && label !== entry.part.name ? `${label}/${id}` : id)
    const v = verdict(entry.bug, ran, qualify)
    out.push(Object.assign({ name: entry.id, from: entry.bug.from, caughtBy: entry.bug.caughtBy, traces: ran.runs.map((r) => r.result.traces) }, v))
  }
  return out
}

// What makes prove fail: a rule not met after, a regression, a guard not met before, a bug
// missed; with strict, also a rule met before the change, a stale or unavailable bug
function judge(out) {
  const failures = []
  const warnings = []
  for (const run of out.after.runs) {
    for (const r of run.manifest.rules) {
      if (['pass', 'human', 'waived'].includes(r.status)) continue
      failures.push(`${run.label ? run.label + '/' : ''}${r.id} is ${manifest.LABEL[r.status]} after the change`)
    }
  }
  for (const d of out.after.regressed || []) failures.push(`${d.id} was met in the baseline and isn't now`)
  if (out.before) {
    for (const r of out.before.rules) {
      if (r.verdict === 'broken') failures.push(`guard ${r.id} isn't met before the change (${out.before.ref}): its scenarios need code the change adds, or it isn't a guard`)
      if (r.verdict === 'flagged') (out.strict ? failures : warnings).push(`${r.id} is met before the change too: it tests nothing this change adds (mark it - guard: if it guards old behaviour)`)
    }
  }
  for (const b of out.bugs) {
    if (b.status === 'missed') failures.push(`bug ${b.name} is missed: ${b.met.join(', ')} met with the bug put back`)
    if (b.status === 'stale' || b.status === 'unavailable') (out.strict ? failures : warnings).push(`bug ${b.name} is ${b.status}: ${b.reason}`)
  }
  if (!out.bugs.length) warnings.push('no ## Bugs table: list the bugs these rules exist to catch, so prove can show they do')
  out.failures = failures
  out.warnings = warnings
  out.ok = !failures.length
}

const VERDICT = {
  held: ['✅', 'guard: met before and after'],
  new: ['✅', 'new: not met before the change'],
  flagged: ['⚠️', 'met before the change too: tests nothing this change adds'],
  broken: ['❌', 'guard not met before the change'],
  regressed: ['❌', 'met before the change, not now']
}
const BUG = { caught: '✅', missed: '❌', stale: '⚠️', unavailable: '⛔' }

function cell(s) {
  return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function sections(out) {
  const lines = []
  if (out.before) {
    lines.push('', `### Before the change (${out.before.ref})`, '', 'The same contract and scenarios, run against the code before the change: its new rules must not be met there, and its guards must be.', '')
    lines.push('| Rule | Before | After | Verdict |', '| --- | --- | --- | --- |')
    for (const r of out.before.rules) {
      const [sym, text] = VERDICT[r.verdict]
      const why = r.verdict === 'broken' || r.verdict === 'new' ? (r.evidence ? `: ${r.evidence}` : '') : ''
      lines.push(`| ${r.id} ${cell(r.title)} | ${manifest.status(r.before)} | ${manifest.status(r.after)} | ${sym} ${cell(text + why)} |`)
    }
  }
  if (!out.bugs) return lines.join('\n') + '\n'
  lines.push('', '### Bugs it catches', '')
  if (!out.bugs.length) lines.push('No bugs are listed under ## Bugs in the contract.')
  else {
    lines.push('Each bug put back into the current code: the rules that claim to catch it must not be met.', '')
    lines.push('| Bug | From | Result |', '| --- | --- | --- |')
    for (const b of out.bugs) lines.push(`| ${b.name} | ${cell(b.from)} | ${BUG[b.status]} ${cell(bugText(b))} |`)
    const n = {}
    for (const b of out.bugs) n[b.status] = (n[b.status] || 0) + 1
    lines.push('', Object.entries(n).map(([k, v]) => `${BUG[k]} ${v} ${k}`).join(', '))
  }
  return lines.join('\n') + '\n'
}

function bugText(b) {
  if (b.status === 'caught') return `caught by ${b.by.join(', ')}${b.evidence ? ` (${b.evidence.replace(/^\S+ /, '')})` : ''}${b.met.length ? `; ${b.met.join(', ')} met anyway` : ''}`
  if (b.status === 'missed') return `missed: ${b.met.join(', ')} met with the bug put back`
  return `${b.status}: ${b.reason}`
}

module.exports = { create, remove, runVariant, replayVariant, verdict, findBugs, bugParts, partsOf, ruleMap, prove, runBefore, runBugs, judge, sections, bugText, VERDICT, BUG }
