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
const { linkModules } = require('./modules')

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
    linkModules(root, w.dir, w.links)
  } catch (err) {
    remove(w)
    throw err
  }
  return w
}

function remove(w) {
  if (!live.has(w)) return
  live.delete(w)
  // the node_modules folders go first: removing them removes links, never what they point to
  for (const l of w.links) fs.rmSync(l, { recursive: true, force: true })
  git(w.root, ['worktree', 'remove', '--force', w.dir], { allowFail: true })
  fs.rmSync(w.tmp, { recursive: true, force: true })
  git(w.root, ['worktree', 'prune'], { allowFail: true })
}

function slug(s) {
  return String(s).replace(/[^\w.-]+/g, '_')
}

// Runs parts of a feature (or one case) as a variant. parts: [{ dir, rules, label, lane }], all
// in the repo of the first; a part may be listed once per lane (lane defaults to opts.lane, or
// after). On a config lane the lane's builds are made from the repo as usual, and HEAD
// (PROOF_BUILD_HEAD) is the scratch checkout. spec: { at: <ref> } or { bug } (a parsed ## Bugs
// entry of the first part).
// Returns { name, status: 'ran' | 'stale' | 'unavailable', reason, runs: [{ dir, label, lane, result }] }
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
  const owned = [...new Set(cases.flatMap((p) => bugs.contractPaths(p.c)))]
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
    const variantOf = (c) => ({ name, cwd: map(path.resolve(c.dir, c.config.cwd)), scenarioDir: map(c.scenarioDir), root: ctx.root, map })
    for (const p of opts.replay ? [] : cases) {
      const lane = p.lane || opts.lane || 'after'
      const onProgress = opts.onProgress && ((e) => opts.onProgress(Object.assign({}, e, { part: [p.label, spec.bug ? 'bug ' + spec.bug.name : 'at ' + spec.at, lane !== 'after' && 'lane ' + lane].filter(Boolean).join(' · ') })))
      const result = await runner.run(p.dir, Object.assign({}, opts, { rules: p.rules || opts.rules || null, lane, onProgress, variant: variantOf(p.c) }))
      out.runs.push({ dir: p.dir, label: p.label || null, lane, result })
    }
    if (opts.replay) out.replay = await runner.replay(cases[0].dir, opts.replay.scenario, opts.replay.seed, { times: opts.replay.times, lane: opts.replay.lane || null, builds: opts.builds || null, variant: variantOf(cases[0].c) })
    return out
  } finally {
    remove(w)
  }
}

// Replays one seed in a variant (proof replay --bug / --at)
async function replayVariant(dir, spec, scenario, seed, { times = 1, lane = null } = {}) {
  const r = await runVariant([{ dir, rules: [] }], spec, { replay: { scenario, seed, times, lane } })
  if (r.status !== 'ran') throw new Error(`${r.name}: ${r.status}: ${r.reason}`)
  return Object.assign(r.replay, { variant: r.name })
}

// Did a bug variant catch the bug? Each caught-by rule's status with the bug in, on each of
// its lanes: caught when any is not met on any lane (failing, crashing, or a check that can't
// be judged); can't run when none is, and a lane couldn't run (a build missing, no sandbox,
// exit 77); missed when every one ran and is met. on: the lanes each catching rule caught it
// on, for those on a config lane.
function verdict(bug, ran, qualify = (id) => id) {
  if (ran.status !== 'ran') return { status: ran.status, reason: ran.reason, by: [], met: [] }
  const results = new Map()
  for (const run of ran.runs) {
    for (const r of run.result.manifest.rules) {
      const id = qualify(r.id, run.label)
      if (!results.has(id)) results.set(id, [])
      results.get(id).push({ lane: run.lane || 'after', r })
    }
  }
  const by = []
  const met = []
  const on = {}
  const evidence = []
  const blocked = []
  const where = (lane) => (lane === 'after' ? '' : ` on ${lane}`)
  for (const id of bug.caughtBy) {
    const list = (results.get(id) || []).filter((x) => !manifest.UNCHECKED.includes(x.r.status))
    if (!list.length) continue
    const caught = list.filter((x) => x.r.status !== 'pass' && !(x.r.status === 'cant-run' && x.r.skipped))
    if (caught.length) {
      by.push(id)
      if (caught.some((x) => x.lane !== 'after')) on[id] = caught.map((x) => x.lane)
      evidence.push(`${id}${where(caught[0].lane)} ${manifest.LABEL[caught[0].r.status]}: ${manifest.evidence(caught[0].r)}`)
      continue
    }
    const skipped = list.filter((x) => x.r.status === 'cant-run')
    if (skipped.length) blocked.push(`${id} can't run${where(skipped[0].lane)}: ${skipped[0].r.reason}`)
    else met.push(id)
  }
  const out = { status: by.length ? 'caught' : blocked.length ? 'cant-run' : 'missed', by, met, evidence: evidence[0] || null }
  if (Object.keys(on).length) out.on = on
  if (!by.length && blocked.length) out.reason = blocked.join('; ')
  if (!by.length && !blocked.length && !met.length) {
    const lanesRun = [...new Set(ran.runs.map((r) => r.lane || 'after'))].join(', ')
    Object.assign(out, { status: 'cant-run', reason: `${bug.caughtBy.join(', ')} didn't run on ${lanesRun || 'any lane'}: run it on its lane (--lane), or use proof prove` })
  }
  return out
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

// The runs a bug needs: each part whose rule it names (its own, or another as part/ID), once
// per lane those rules are on, with the rules it names there. Its own part always runs, on
// the after lane when none of its catching rules is.
function bugParts(entry, parts) {
  const lanes = require('./lanes')
  const own = entry.part
  const byPart = new Map([[own.name, []]])
  for (const id of entry.bug.caughtBy) {
    const [pn, rid] = id.includes('/') ? id.split('/') : [own.name, id]
    if (!byPart.has(pn)) byPart.set(pn, [])
    byPart.get(pn).push(rid)
  }
  const list = []
  for (const [pn, ids] of byPart) {
    const p = pn === own.name ? own : parts.find((x) => x.name === pn)
    if (!p) continue
    const byLane = new Map()
    for (const id of ids) {
      const r = p.contract.rules.find((x) => x.id === id)
      for (const lane of r ? lanes.ofRule(r) : ['after']) {
        if (!byLane.has(lane)) byLane.set(lane, [])
        byLane.get(lane).push(id)
      }
    }
    if (!byLane.size && p === own) byLane.set('after', [])
    for (const [lane, rules] of byLane) list.push({ dir: p.dir, label: p.name, rules, lane })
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
  const runOpts = { seeds: opts.seeds, mode: opts.mode, onProgress: opts.onProgress, base: opts.base || undefined }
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

  // before and bugs share one builds session: a lane's builds are made once
  const session = require('./builds').session()
  try {
    const variantOpts = Object.assign({}, runOpts, { builds: session })
    out.before = opts.base ? await runBefore(parts, opts.base, after, variantOpts) : null
    out.bugs = await runBugs(parts, variantOpts)
  } finally {
    await session.close()
  }

  judge(out)
  const md = written.markdown.replace(/\n+$/, '\n') + sections(out)
  const json = Object.assign({}, written.json, { prove: { base: out.base, before: out.before, bugs: out.bugs, ok: out.ok, failures: out.failures, warnings: out.warnings } })
  fs.writeFileSync(written.files.md, md)
  fs.writeFileSync(written.files.json, JSON.stringify(json, null, 2) + '\n')
  return Object.assign(out, { markdown: md, files: written.files })
}

// before: the base's code with the current contract, each rule judged on each of its lanes
// (a config lane's builds as configured, HEAD the base's checkout) against its result after:
// new (not met before), held or broken (a guard), standing (a rule set's rule, met before too:
// a repo-wide rule holds on every change), repo (a rule set's command, not run before), flagged (met before too), regressed (met
// before, not after), can't run (its lane or scenario can't run at the base). after has the
// after lane's results; a config lane's rule with no result there is judged on the base alone
// (its own lane stage, or proof run --lane, says whether it's met now).
// only: the config lanes to judge (ci's: the lanes its profile runs); all of them by default.
async function runBefore(parts, base, after, runOpts = {}, only = null) {
  const lanes = require('./lanes')
  const rows = []
  const runs = []
  const repo = new Set()
  const notRun = []
  for (const p of parts) {
    // A rule set's command (a lint, a typecheck) is about the repo, not this change, and isn't run
    // before: the base would be judged with this checkout's packages and this change's scenarios on
    // it, so a failure there says nothing about the change. It's judged on the change alone.
    const plain = p.contract.rules.filter((r) => r.command && (r.inherited || r.answers) && (r.lanes || ['after']).includes('after')).map((r) => r.id)
    for (const id of plain) repo.add(p.name ? `${p.name}/${id}` : id)
    const rest = p.contract.rules.filter((r) => (r.lanes || ['after']).includes('after') && !plain.includes(r.id)).map((r) => r.id)
    const defs = require('./config').load(p.dir).lanes
    const list = lanes
      .named(p.contract.rules)
      .filter((lane) => lane === 'after' || !only || only.includes(lane))
      .filter((lane) => {
        if (lane === 'after' || !defs[lane] || defs[lane].before) return true
        // a lane that isn't run before: its rules say so, where no other lane judges them before
        for (const r of lanes.rulesOn(p.contract.rules, lane)) notRun.push({ id: p.name ? `${p.name}/${r.id}` : r.id, title: r.title, lane })
        return false
      })
      .map((lane) => (lane === 'after' && plain.length ? { dir: p.dir, label: p.name, lane, rules: rest } : { dir: p.dir, label: p.name, lane }))
    const ran = await runVariant(list.filter((x) => x.lane === 'after' || lanes.rulesOn(p.contract.rules, x.lane).length), { at: base }, runOpts)
    if (ran.status !== 'ran') throw new Error(`before (${base}): ${ran.reason}`)
    for (const r of ran.runs) runs.push({ label: p.name, lane: r.lane, manifest: r.result.manifest, traces: r.result.traces })
  }
  const guards = new Map()
  for (const p of parts) for (const r of p.contract.rules) guards.set(p.name ? `${p.name}/${r.id}` : r.id, r.guard)
  const verdictOf = (id, lane, b, a) => {
    if ((a && manifest.UNCHECKED.includes(a.status)) || (b && manifest.UNCHECKED.includes(b.status))) return
    if (repo.has(id)) return rows.push({ id, title: a ? a.title : b.title, guard: null, before: null, after: a ? a.status : null, verdict: 'repo', evidence: null })
    const was = b ? b.status : 'cant-run'
    const guard = guards.get(id) || null
    let v
    if (b && b.status === 'cant-run' && b.skipped) v = 'cant-run'
    else if (guard) v = was === 'pass' ? 'held' : 'broken'
    else if (was !== 'pass') v = 'new'
    else if (a && a.status !== 'pass') v = 'regressed'
    else v = a && (a.inherited || a.answers) ? 'standing' : 'flagged'
    const row = { id, title: (a || b).title, guard, before: was, after: a ? a.status : null, verdict: v, evidence: b && was !== 'pass' ? manifest.evidence(b) : null }
    if (lane !== 'after') row.lane = lane
    rows.push(row)
  }
  const at = ruleMap(runs.filter((r) => r.lane === 'after'))
  for (const [id, a] of after) verdictOf(id, 'after', at.get(id), a)
  for (const run of runs) {
    if (run.lane === 'after') continue
    for (const b of run.manifest.rules) verdictOf(run.label ? `${run.label}/${b.id}` : b.id, run.lane, b, null)
  }
  for (const n of notRun) if (!rows.some((r) => r.id === n.id)) rows.push({ id: n.id, title: n.title, guard: null, before: null, after: null, verdict: 'not-run', lane: n.lane, evidence: null })
  const key = (r) => r.label || 'case'
  return { ref: base, rules: rows, traces: Object.fromEntries(runs.map((r) => [r.lane === 'after' ? key(r) : `${key(r)}@${r.lane}`, r.traces])) }
}

// bugs: each put back into the current code, judged by the rules that claim to catch it, on
// each of their lanes
async function runBugs(parts, runOpts = {}) {
  const out = []
  for (const entry of findBugs(parts, [], true)) {
    const list = bugParts(entry, parts)
    const ran = await runVariant(list, { bug: entry.bug }, runOpts)
    const qualify = (id, label) => (label && label !== entry.part.name ? `${label}/${id}` : id)
    const v = verdict(entry.bug, ran, qualify)
    out.push(Object.assign({ name: entry.id, from: entry.bug.from, caughtBy: entry.bug.caughtBy, lanes: [...new Set(list.map((x) => x.lane))], traces: ran.runs.map((r) => r.result.traces) }, v))
  }
  return out
}

// What makes prove fail: a rule not met after, a regression, a guard not met before, a bug
// missed; with strict, also a rule met before the change, a stale, unavailable or can't-run bug
function judge(out) {
  const failures = []
  const warnings = []
  for (const run of out.after.runs) {
    for (const r of run.manifest.rules) {
      if (r.status === 'pass' || r.status === 'waived') continue
      if (r.status === 'gap') failures.push(`${run.label ? run.label + '/' : ''}${r.id} is a gap: ${r.reason}`)
      else failures.push(`${run.label ? run.label + '/' : ''}${r.id} is ${manifest.LABEL[r.status]} after the change`)
    }
  }
  for (const d of out.after.regressed || []) failures.push(`${d.id} was met in the baseline and isn't now`)
  if (out.before) {
    for (const r of out.before.rules) {
      for (const m of beforeMessages(r, out.before.ref).failures) failures.push(m)
      for (const m of beforeMessages(r, out.before.ref).warnings) (out.strict ? failures : warnings).push(m)
    }
    for (const m of cantRunMessages(out.before.rules, out.before.ref)) {
      (out.strict ? failures : warnings).push(m)
    }
  }
  for (const b of out.bugs) {
    if (b.status === 'missed') failures.push(`bug ${b.name} is missed: ${b.met.join(', ')} met with the bug put back`)
    if (b.status === 'stale' || b.status === 'unavailable') (out.strict ? failures : warnings).push(`bug ${b.name} is ${b.status}: ${b.reason}`)
    if (b.status === 'cant-run') (out.strict ? failures : warnings).push(`bug ${b.name} can't run: ${b.reason}`)
  }
  if (!out.bugs.length) warnings.push('no ## Bugs table: list the bugs these rules exist to catch, so prove can show they do')
  out.failures = failures
  out.warnings = warnings
  out.ok = !failures.length
}

// A before row's messages, shared by prove and ci: { failures, warnings } (regressed is ci's)
function beforeMessages(r, ref) {
  const id = r.lane ? `${r.id} on ${r.lane}` : r.id
  const failures = []
  const warnings = []
  if (r.verdict === 'broken') failures.push(`guard ${id} isn't met before the change (${ref}): its scenarios need code the change adds, or it isn't a guard`)
  if (r.verdict === 'flagged') warnings.push(`${id} is met before the change too: it tests nothing this change adds (mark it - guard: if it guards old behaviour)`)
  return { failures, warnings }
}

// The rules that can't run before the change, one note per reason: they usually share one (a
// lane's build, a missing tool), and the note names them all
function cantRunMessages(rows, ref) {
  const by = new Map()
  for (const r of rows.filter((x) => x.verdict === 'cant-run')) {
    const key = r.evidence || ''
    if (!by.has(key)) by.set(key, [])
    by.get(key).push(r)
  }
  return [...by].map(([why, list]) => {
    const lanes = [...new Set(list.map((r) => r.lane || null))]
    const ids = list.map((r) => r.id).join(', ')
    const on = lanes.length === 1 && lanes[0] ? ` on ${lanes[0]}` : ''
    const names = lanes.length === 1 ? ids + on : list.map((r) => (r.lane ? `${r.id} on ${r.lane}` : r.id)).join(', ')
    return `${names} can't run before the change (${ref}): ${why}`
  })
}

const VERDICT = {
  held: ['✅', 'guard: met before and after'],
  new: ['✅', 'new: not met before the change'],
  flagged: ['⚠️', 'met before the change too: tests nothing this change adds'],
  standing: ['✅', 'a standing rule: met before and after'],
  repo: ['➖', "a repo rule: judged on the change, not the base"],
  'not-run': ['➖', "its lane isn't run before the change"],
  broken: ['❌', 'guard not met before the change'],
  regressed: ['❌', 'met before the change, not now'],
  'cant-run': ['⛔', "can't run before the change"]
}
const BUG = { caught: '✅', missed: '❌', stale: '⚠️', unavailable: '⛔', 'cant-run': '⛔' }

// A before row's verdict in words: a config lane's rule wasn't run after here, so a held
// guard is only known to be met before
function verdictText(r) {
  if (r.verdict === 'held' && !r.after) return 'guard: met before the change'
  return VERDICT[r.verdict][1]
}

function cell(s) {
  return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function sections(out) {
  const lines = []
  if (out.before) {
    lines.push('', `### Before the change (${out.before.ref})`, '', 'The same contract and scenarios, run against the code before the change, each rule on its lanes: its new rules must not be met there, and its guards must be.', '')
    lines.push('| Rule | Before | After | Verdict |', '| --- | --- | --- | --- |')
    for (const r of out.before.rules) {
      const sym = VERDICT[r.verdict][0]
      const text = verdictText(r)
      const why = r.verdict === 'broken' || r.verdict === 'new' || r.verdict === 'cant-run' ? (r.evidence ? `: ${r.evidence}` : '') : ''
      const after = r.after ? manifest.status(r.after) : `on lane ${r.lane}`
      lines.push(`| ${r.id}${r.lane ? ` (${r.lane})` : ''} ${cell(r.title)} | ${manifest.status(r.before)} | ${after} | ${sym} ${cell(text + why)} |`)
    }
  }
  if (!out.bugs) return lines.join('\n') + '\n'
  lines.push('', '### Bugs it catches', '')
  if (!out.bugs.length) lines.push('No bugs are listed under ## Bugs in the contract.')
  else {
    lines.push('Each bug put back into the current code, and run on the lanes of the rules that claim to catch it: they must not be met.', '')
    lines.push('| Bug | From | Result |', '| --- | --- | --- |')
    for (const b of out.bugs) lines.push(`| ${b.name} | ${cell(b.from)} | ${BUG[b.status]} ${cell(bugText(b))} |`)
    const n = {}
    for (const b of out.bugs) n[b.status] = (n[b.status] || 0) + 1
    lines.push('', Object.entries(n).map(([k, v]) => `${BUG[k]} ${v} ${k === 'cant-run' ? "can't run" : k}`).join(', '))
  }
  return lines.join('\n') + '\n'
}

// The rules that caught a bug, with the lanes they caught it on when that isn't after
function caughtBy(b) {
  return b.by.map((id) => (b.on && b.on[id] ? `${id} on ${b.on[id].join(', ')}` : id)).join(', ')
}

function bugText(b) {
  if (b.status === 'caught') return `caught by ${caughtBy(b)}${b.evidence ? ` (${b.evidence.replace(/^\S+ (on \S+ )?/, '')})` : ''}${b.met.length ? `; ${b.met.join(', ')} met anyway` : ''}`
  if (b.status === 'missed') return `missed: ${b.met.join(', ')} met with the bug put back`
  if (b.status === 'cant-run') return `can't run: ${b.reason}`
  return `${b.status}: ${b.reason}`
}

module.exports = { create, remove, runVariant, replayVariant, verdict, findBugs, bugParts, partsOf, ruleMap, prove, runBefore, runBugs, judge, beforeMessages, cantRunMessages, sections, bugText, caughtBy, verdictText, VERDICT, BUG }
