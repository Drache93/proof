// proof ci: one command for a pull request or a nightly run. A profile names its stages, run
// in a fixed order and stopped at the first that fails:
//
//   lint → after → before → bugs → <the profile's other lanes> → <e2e lanes>
//
// and writes one report, .proof/ci/report.md (and report.json), appended to
// $GITHUB_STEP_SUMMARY when it is set. Profiles live under "ci" in proof/proof.json; without
// one, pr is lint, after, before (when the base exists) and bugs, and nightly is after with
// 50 fresh seeds. A fresh seed that fails is pinned (pinned-seeds.json), and runs every time after.
const fs = require('fs')
const path = require('path')
const config = require('./config')
const runner = require('./runner')
const manifest = require('./manifest')
const variant = require('./variant')
const feature = require('./feature')
const bugs = require('./bugs')
const lanes = require('./lanes')
const { commit, root: repoRoot, dirty } = require('./git')
const { version } = require('../package.json')

// A problem with how ci was asked for: exit 2, not 1
class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
    this.usage = true
  }
}

const BUILTIN = {
  pr: { name: 'pr', lanes: ['lint', 'after', 'before', 'bugs'], base: null, seeds: null, fresh: false, e2e: false, builtin: true },
  nightly: { name: 'nightly', lanes: ['after'], base: null, seeds: 50, fresh: true, e2e: false, builtin: true }
}
const FIXED = ['lint', 'after', 'before', 'bugs']

function plural(n, w) {
  return `${n} ${w}${n === 1 ? '' : 's'}`
}

// What ci will run: the profile, targets, stages in order and the base
function resolve({ targets = [], profile: name = 'pr', e2e = false, base = null } = {}) {
  const root = runner.base()
  const home = fs.existsSync(path.join(root, 'proof')) ? path.join(root, 'proof') : root
  let cfg
  try {
    cfg = config.load(home)
  } catch (err) {
    throw new UsageError(err.message)
  }
  let list
  if (targets.length) list = targets.map((t) => Object.assign({ label: t }, runner.resolveTarget(t)))
  else {
    list = runner.listCases().map((e) => (e.parts ? Object.assign({ label: e.name }, runner.resolveTarget(e.name)) : { label: e.name, kind: 'case', dir: e.dir }))
    if (!list.length) throw new UsageError(`no cases or features found in ${runner.caseRoots().join(', ')}`)
  }
  for (const t of list) {
    try {
      t.parts = variant.partsOf(t)
    } catch (err) {
      throw new UsageError(`${t.label}: ${err.message}`)
    }
  }

  // the lanes the targets define, by name; profiles from the repo's config, then the targets'
  const defs = new Map()
  const profiles = Object.assign({}, cfg.ci)
  for (const t of list) {
    for (const p of t.parts) {
      let c
      try {
        c = config.load(p.dir)
      } catch (err) {
        throw new UsageError(err.message)
      }
      for (const [n, l] of Object.entries(c.lanes)) if (!defs.has(n)) defs.set(n, l)
      for (const [n, pr] of Object.entries(c.ci)) if (!profiles[n]) profiles[n] = pr
    }
  }
  const profile = profiles[name] ? Object.assign({ builtin: false }, profiles[name]) : BUILTIN[name]
  if (!profile) throw new UsageError(`no ci profile "${name}": the profiles are ${[...new Set([...Object.keys(profiles), ...Object.keys(BUILTIN)])].join(', ')}`)
  const wanted = [...profile.lanes]
  if (e2e || profile.e2e) for (const [n, l] of defs) if (config.isE2e(l) && !wanted.includes(n)) wanted.push(n)
  for (const n of wanted) if (!FIXED.includes(n) && !defs.has(n)) throw new UsageError(`ci profile ${profile.name}: no lane "${n}" (stages: ${[...FIXED, ...defs.keys()].join(', ')})`)
  const others = wanted.filter((n) => !FIXED.includes(n))
  const stages = [...FIXED.filter((n) => wanted.includes(n)), ...others.filter((n) => !config.isE2e(defs.get(n))), ...others.filter((n) => config.isE2e(defs.get(n)))]

  // the base: --base, the profile's, or origin/HEAD for a built-in profile when there is one
  let ref = base || profile.base || null
  let baseNote = null
  if (stages.includes('before')) {
    const roots = [...new Set(list.flatMap((t) => t.parts.map((p) => bugs.context(p.dir).root)))]
    if (!ref && profile.builtin) {
      ref = roots.every((r) => r && commit(r, 'refs/remotes/origin/HEAD')) ? 'origin/HEAD' : null
      if (!ref) baseNote = 'no base to compare with (no origin/HEAD): give --base <ref>'
    } else if (!ref) throw new UsageError(`ci profile ${profile.name} runs before, but names no base: add "base" to it, or give --base <ref>`)
    if (ref) {
      for (const r of roots) {
        if (!r) throw new UsageError(`before needs a git repo: ${list[0].label} isn't in one`)
        if (!commit(r, ref)) {
          if (profile.builtin && !base) {
            baseNote = `no base: ${ref} isn't in ${r}`
            ref = null
            break
          }
          throw new UsageError(`base ${ref}: no such commit in ${r} (a shallow clone? fetch with fetch-depth: 0)`)
        }
      }
    }
  }
  // what scenarios and cmd checks get as PROOF_BASE: --base, else the profile's (each run falls
  // back to $PROOF_BASE, then origin/HEAD)
  const envBase = base || profile.base || ref || null
  return { root, profile, targets: list, stages, defs, base: ref, baseNote, envBase }
}

// The run of one part on a lane, summarised: problems fail ci, warnings don't
function judgeRun(m, label, lane) {
  const problems = []
  const warnings = []
  let gaps = 0
  const q = (id) => (label ? `${label}/${id}` : id)
  for (const r of m.rules) {
    if (r.status === 'pass' || r.status === 'waived') continue
    // a rule with no check is a gap in the contract: it fails the stage of its lane, counted apart
    if (r.status === 'gap') {
      problems.push(`${q(r.id)} is a gap on ${lane}: ${r.reason}`)
      gaps++
      continue
    }
    // a lane or scenario that can't run here (no build, no sandbox, exit 77) says so, and isn't a failure
    if (r.status === 'cant-run' && r.skipped) warnings.push(`${q(r.id)} can't run on ${lane}: ${r.reason}`)
    else problems.push(`${q(r.id)} is ${manifest.LABEL[r.status]} on ${lane}: ${manifest.evidence(r)}`)
  }
  for (const d of m.regressed || []) problems.push(`${q(d.id)} was met in the baseline on ${lane}, and isn't now`)
  // slow is something done wrong (a wait that runs out its window), so it's named, once per lane
  if (m.slow) {
    const named = m.slow.runs.slice(0, 3).map((r) => `${r.scenario} seed ${r.seed} (${Math.round(r.ms / 1000)} s)`)
    warnings.push(`${plural(m.slow.runs.length, 'run')} on ${lane}${label ? ` (${label})` : ''} took over ${m.slow.budget / 1000} s: ${named.join(', ')}${m.slow.runs.length > 3 ? ', …' : ''}`)
  }
  return { problems, warnings, gaps }
}

function countsOf(runs) {
  const c = {}
  for (const r of runs) for (const [k, n] of Object.entries(r.manifest.counts)) c[k] = (c[k] || 0) + n
  return c
}

async function ci(opts = {}) {
  const plan = resolve(opts)
  const { profile, targets, stages } = plan
  const progress = opts.onProgress || (() => {})
  const onStage = opts.onStage || (() => {})
  const session = require('./builds').session()
  const runOpts = { minSeeds: profile.seeds || undefined, maxSeeds: profile.maxSeeds || undefined, fresh: profile.fresh, builds: session, base: plan.envBase || undefined }
  // variants judge known code against the contract: their failures are expected, never pinned
  const variantOpts = { minSeeds: profile.seeds || undefined, maxSeeds: profile.maxSeeds || undefined, builds: session, base: plan.envBase || undefined }
  // the commit the report is for, and whether the tree had changes on top of it (proof pr checks both)
  const repo = repoRoot(plan.root)
  const out = { proof: version, profile: profile.name, commit: repo ? commit(repo, 'HEAD') : null, dirty: repo ? dirty(repo).length > 0 : null, base: plan.base, fresh: profile.fresh, seeds: profile.seeds, maxSeeds: profile.maxSeeds || null, stages: [], targets: targets.map((t) => t.label), ok: true, problems: [], gaps: 0, warnings: [], shots: [], pinned: [] }
  const after = new Map()

  const afterOf = async (t, record) => {
    if (after.has(t)) return after.get(t)
    const lp = (e) => progress(Object.assign({ stage: 'after', target: t.label }, e))
    let runs
    if (t.kind === 'feature') {
      const f = await feature.runFeature(t.dirs || t.dir, Object.assign({}, runOpts, { onProgress: lp }))
      runs = f.manifest.parts.map((p) => ({ label: p.part, manifest: p.manifest, traces: p.traces, pinned: [] }))
      for (const p of f.manifest.parts) if (p.manifest.pinnedNow) out.pinned.push(...p.manifest.pinnedNow.map((x) => Object.assign({ target: t.label, part: p.part }, x)))
    } else {
      const r = await runner.run(t.dir, Object.assign({}, runOpts, { onProgress: lp }))
      runs = [{ label: null, manifest: r.manifest, traces: r.traces }]
      out.pinned.push(...r.pinned.map((x) => Object.assign({ target: t.label }, x)))
    }
    after.set(t, runs)
    return runs
  }

  let stopped = null
  try {
    for (const name of stages) {
      const kind = FIXED.includes(name) ? name : 'lane'
      const stage = { name, kind, e2e: kind === 'lane' && config.isE2e(plan.defs.get(name)), status: 'passed', targets: [] }
      out.stages.push(stage)
      if (stopped) {
        stage.status = 'skipped'
        stage.note = `${stopped} failed`
        onStage(stage)
        continue
      }
      progress({ stage: name, type: 'stage' })
      if (name === 'before' && !plan.base) {
        stage.status = 'skipped'
        stage.note = plan.baseNote
        out.warnings.push(`before: skipped: ${plan.baseNote}`)
        onStage(stage)
        continue
      }
      if (name === 'before') stage.base = plan.base
      for (const t of targets) {
        const r = { target: t.label, problems: [], warnings: [] }
        if (name === 'lint') {
          let l
          if (t.kind === 'feature') l = feature.lintFeature(feature.loadFeature(t.dirs || t.dir))
          else l = require('./contract').lintContract(t.parts[0].contract)
          // a part judged alone can't check what it shares with its feature's other parts, which
          // may be in another repo: lint says so, but in ci it's nothing to act on
          const warnings = l.warnings.filter((w) => !/in another part; lint the feature to check it$|^part of feature .+: run `proof lint/.test(w))
          r.problems.push(...l.errors)
          r.warnings.push(...warnings)
          r.lint = { errors: l.errors.length, warnings: warnings.length }
          r.summary = l.errors.length ? plural(l.errors.length, 'error') : 'no errors' + (warnings.length ? ` · ${plural(warnings.length, 'warning')}` : '')
        } else if (name === 'after') {
          const runs = await afterOf(t)
          for (const run of runs) {
            const j = judgeRun(run.manifest, run.label, 'after')
            r.problems.push(...j.problems)
            r.warnings.push(...j.warnings)
            r.gaps = (r.gaps || 0) + j.gaps
          }
          r.runs = runs.map((x) => ({ label: x.label, manifest: x.manifest, traces: x.traces }))
          r.counts = countsOf(runs)
          r.scenarioRuns = runs.reduce((n, x) => n + x.manifest.runs, 0)
          // nothing met or failed, and something couldn't run: the lane says so
          r.cantRun = !!(r.counts['cant-run'] && !r.counts.pass && !r.counts.fail && !r.counts.unproven)
        } else if (name === 'before') {
          const runs = await afterOf(t)
          const b = await variant.runBefore(t.parts, plan.base, variant.ruleMap(runs), Object.assign({}, variantOpts, { onProgress: (e) => progress(Object.assign({ stage: name, target: t.label }, e)) }), stages.filter((n) => !FIXED.includes(n)))
          r.before = b
          for (const x of b.rules) {
            const m = variant.beforeMessages(x, plan.base)
            r.problems.push(...m.failures)
            r.warnings.push(...m.warnings)
            if (x.verdict === 'regressed') r.problems.push(`${x.lane ? `${x.id} on ${x.lane}` : x.id} was met before the change (${plan.base}) and isn't now`)
          }
          r.warnings.push(...variant.cantRunMessages(b.rules, plan.base))
          const n = (v) => b.rules.filter((x) => x.verdict === v).length
          r.summary = `${plural(n('new'), 'new rule')} not met at ${plan.base} · ${plural(n('held'), 'guard')} held` + (n('standing') ? ` · ${n('standing')} standing` : '') + (n('not-run') ? ` · ${n('not-run')} on ${[...new Set(b.rules.filter((x) => x.verdict === 'not-run').map((x) => x.lane))].join(', ')} only` : '') + (n('repo') ? ` · ${n('repo')} repo ${n('repo') === 1 ? 'rule' : 'rules'} on the change alone` : '') + (n('flagged') ? ` · ${n('flagged')} met before too` : '') + (n('broken') ? ` · ${n('broken')} guard broken` : '') + (n('cant-run') ? ` · ${n('cant-run')} can't run` : '')
        } else if (name === 'bugs') {
          const list = await variant.runBugs(t.parts, Object.assign({}, variantOpts, { onProgress: (e) => progress(Object.assign({ stage: name, target: t.label }, e)) }))
          r.bugs = list.map((b) => ({ name: b.name, from: b.from, lanes: b.lanes, status: b.status, by: b.by, on: b.on, met: b.met, reason: b.reason, evidence: b.evidence }))
          for (const b of list) {
            if (b.status === 'missed') r.problems.push(`bug ${b.name} is missed: ${b.met.join(', ')} met with the bug put back`)
            if (b.status === 'stale' || b.status === 'unavailable') r.warnings.push(`bug ${b.name} is ${b.status}: ${b.reason}`)
            if (b.status === 'cant-run') r.warnings.push(`bug ${b.name} can't run: ${b.reason}`)
          }
          const blocked = list.filter((b) => b.status === 'cant-run').length
          r.summary = list.length ? `${list.filter((b) => b.status === 'caught').length} of ${plural(list.length, 'bug')} caught` + (blocked ? ` · ${blocked} can't run` : '') : 'no bugs listed under ## Bugs'
        } else {
          // a config lane: every part with a rule on it
          const runs = []
          for (const p of t.parts) {
            if (!lanes.rulesOn(p.contract.rules, name).length) continue
            const res = await runner.run(p.dir, Object.assign({}, runOpts, { lane: name, onProgress: (e) => progress(Object.assign({ stage: name, target: t.label, part: p.name }, e)) }))
            runs.push({ label: p.name, manifest: res.manifest, traces: res.traces, md: res.files.md })
            out.pinned.push(...res.pinned.map((x) => Object.assign({ target: t.label, part: p.name }, x)))
          }
          if (!runs.length) {
            r.summary = 'no rules on this lane'
            r.none = true
          }
          for (const run of runs) {
            const j = judgeRun(run.manifest, run.label, name)
            r.problems.push(...j.problems)
            r.warnings.push(...j.warnings)
            r.gaps = (r.gaps || 0) + j.gaps
            if (run.manifest.unavailable) r.unavailable = run.manifest.unavailable
            for (const s of run.manifest.shots || []) out.shots.push(Object.assign({ target: t.label, part: run.label, lane: name }, s))
          }
          r.runs = runs.map((x) => ({ label: x.label, manifest: x.manifest, traces: x.traces }))
          r.counts = countsOf(runs)
          r.scenarioRuns = runs.reduce((n, x) => n + x.manifest.runs, 0)
          // nothing met or failed, and something couldn't run: the lane says so
          r.cantRun = !!(r.counts['cant-run'] && !r.counts.pass && !r.counts.fail && !r.counts.unproven)
        }
        stage.targets.push(r)
        out.gaps += r.gaps || 0
        out.problems.push(...r.problems.map((p) => `${name}: ${t.label}: ${p}`))
        out.warnings.push(...r.warnings.map((p) => `${name}: ${t.label}: ${p}`))
      }
      if (stage.targets.some((r) => r.problems.length)) {
        stage.status = 'failed'
        stopped = name
      } else if (stage.kind === 'lane' && stage.targets.every((r) => r.none)) stage.status = 'empty'
      else if (stage.kind === 'lane' && stage.targets.every((r) => r.none || r.unavailable)) stage.status = 'cant-run'
      onStage(stage)
    }
  } finally {
    await session.close()
  }
  out.ok = !out.problems.length
  out.stopped = stopped
  write(out, plan)
  return out
}

// ---- the report ----

const STAGE = { passed: '✅', failed: '❌', skipped: '➖', 'cant-run': '⛔', empty: '➖' }

function rows(runs, from) {
  const out = []
  for (const run of runs) {
    for (const r of run.manifest.rules) {
      const blocked = r.blocked && r.status !== 'pass' ? ` (blocked on ${r.blocked})` : ''
      out.push(`| ${run.label ? run.label + '/' : ''}${r.id} ${manifest.cell(r.title)} | ${manifest.status(r.status)} | ${manifest.cell(manifest.evidence(r) + blocked)}${manifest.ruleShots(r, run.manifest.shots, from)} |`)
    }
  }
  return out
}

function stageCell(stage, r) {
  if (r.summary) return r.summary
  if (r.unavailable) return `can't run: ${r.unavailable}`
  const c = Object.entries(r.counts || {})
  return (c.length ? c.map(([k, n]) => `${n} ${manifest.LABEL[k] || k}`).join(', ') : 'nothing to run') + (r.scenarioRuns ? ` (${plural(r.scenarioRuns, 'scenario run')})` : '')
}

// "2 problems", or "1 problem, 2 gaps": rules with no check are counted apart from failures
function redCount(out) {
  const failed = out.problems.length - out.gaps
  return [failed && plural(failed, 'problem'), out.gaps && plural(out.gaps, 'gap')].filter(Boolean).join(', ')
}

function markdown(out, from) {
  const L = []
  const ran = out.stages.filter((s) => s.status !== 'skipped').map((s) => s.name)
  L.push(`## proof ci · ${out.profile}`, '')
  if (out.ok) L.push(`✅ **Green**: ${ran.join(', ')} · ${plural(out.targets.length, 'target')}${out.fresh ? ' · fresh seeds' : ''} · proof ${out.proof}`, '')
  else L.push(`❌ **Red**: ${redCount(out)}, stopped at ${out.stopped} · ${plural(out.targets.length, 'target')} · proof ${out.proof}`, '')
  L.push('| Stage | Target | Result |', '| --- | --- | --- |')
  for (const s of out.stages) {
    const label = s.name + (s.base ? ` (${s.base})` : '')
    if (!s.targets.length) {
      L.push(`| ${label} | | ${STAGE[s.status]} ${s.status === 'skipped' ? 'skipped' : s.status}${s.note ? ': ' + manifest.cell(s.note) : ''} |`)
      continue
    }
    for (const r of s.targets) {
      const sym = r.problems.length ? '❌' : r.unavailable || r.cantRun ? '⛔' : r.none ? '➖' : '✅'
      L.push(`| ${label} | ${r.target} | ${sym} ${manifest.cell(stageCell(s, r))} |`)
    }
  }
  if (out.problems.length) {
    L.push('', '### Problems', '')
    for (const p of out.problems) L.push(`- ❌ ${p}`)
  }
  const warn = out.warnings
  if (warn.length) {
    L.push('', '### Warnings', '')
    for (const w of warn) L.push(`- ⚠️ ${w}`)
  }
  if (out.pinned.length) {
    L.push('', '### Pinned seeds', '', 'Fresh seeds that failed, now in pinned-seeds.json: commit it, and every run after runs them too.', '')
    for (const p of out.pinned) L.push(`- ${p.target}${p.part ? '/' + p.part : ''}: ${p.scenario}${p.lane && p.lane !== 'after' ? '@' + p.lane : ''} seed ${p.seed} (${p.rule})`)
  }
  for (const label of out.targets) {
    const parts = []
    for (const s of out.stages) {
      const r = s.targets.find((x) => x.target === label)
      if (!r) continue
      if (r.runs && r.runs.length) {
        parts.push('', `#### ${s.name}${s.e2e ? ' (e2e)' : ''}`, '')
        const builds = r.runs.flatMap((x) => x.manifest.builds || [])
        if (builds.length) parts.push('Builds: ' + [...new Map(builds.map((b) => [b.name, b])).values()].map((b) => `${b.name} = ${b.label} (${String(b.sha).slice(0, 12)})`).join(', '), '')
        if (r.unavailable) parts.push(`⛔ This lane couldn't run: ${r.unavailable}`, '')
        parts.push('| Rule | Status | Proof |', '| --- | --- | --- |', ...rows(r.runs, from), '', manifest.counts(countsOf(r.runs)))
        const fresh = r.runs.filter((x) => x.manifest.fresh)
        for (const x of fresh) parts.push('', `Fresh seeds${x.label ? ' (' + x.label + ')' : ''}: ` + Object.entries(x.manifest.fresh).map(([sc, list]) => `${sc} ${list.join(', ')}`).join('; '))
      }
      if (r.before) parts.push(variant.sections({ before: r.before, bugs: null }).replace(/^### /gm, '#### ').replace(/\n+$/, ''))
      if (r.bugs) parts.push(variant.sections({ before: null, bugs: r.bugs }).replace(/^### /gm, '#### ').replace(/\n+$/, ''))
    }
    const shots = out.shots.filter((x) => x.target === label).map((x) => Object.assign({}, x, { scenario: `${x.part ? x.part + '/' : ''}${x.scenario}@${x.lane}` }))
    if (shots.length) parts.push(manifest.screenshots(shots, from, '####').replace(/\n+$/, ''))
    if (parts.length) L.push('', `### ${label}`, ...parts)
  }
  return L.join('\n') + '\n'
}

function write(out, plan) {
  const dir = path.join(plan.root, '.proof', 'ci')
  fs.mkdirSync(dir, { recursive: true })
  const md = markdown(out, dir)
  const files = { md: path.join(dir, 'report.md'), json: path.join(dir, 'report.json') }
  fs.writeFileSync(files.md, md)
  fs.writeFileSync(files.json, JSON.stringify(Object.assign({}, out, { files }), null, 2) + '\n')
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n')
  out.files = files
  out.markdown = md
}

module.exports = { ci, resolve, markdown, redCount, UsageError, BUILTIN }
