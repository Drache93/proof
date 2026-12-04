// Checks one rule against a set of traces and decides its status.
//
// Statuses: pass, fail, unproven, cant-run, gap. A rule never passes
// vacuously: if a type it checks the absence of was never emitted in any
// trace, or a top-level forall never matched, it can't run.
const { evaluate } = require('./evaluate')

function baseOf(scenario) {
  return scenario.split('~')[0]
}

function chaos(base, wanted, traces) {
  const calm = wanted.filter((s) => !traces.some((t) => t.scenario === s + '~chaos'))
  if (calm.length === wanted.length) return Object.assign(base, { status: 'cant-run', reason: 'no scenario ran under chaos: set "chaos": true in proof.json, and have the world inject faults when PROOF_CHAOS=1' })
  if (calm.length) return Object.assign(base, { status: 'fail', seeds: [], failures: [{ reason: `never ran under chaos: ${calm.join(', ')}` }] })
  const runs = traces.filter((t) => t.scenario.endsWith('~chaos'))
  const quiet = runs.filter((t) => !t.events.some((e) => e.type.startsWith('fault.')))
  if (quiet.length === runs.length) return Object.assign(base, { status: 'fail', seeds: [], failures: [{ reason: 'chaos runs injected no faults' }] })
  return Object.assign(base, { status: 'pass', runs: runs.length, chaos: true })
}

// Where a trace came from: its scenario and seed, and its lane when that isn't after
function where(t) {
  return t.lane && t.lane !== 'after' ? { scenario: t.scenario, seed: t.seed, lane: t.lane } : { scenario: t.scenario, seed: t.seed }
}

// The scenarios a rule is judged on, on a lane that runs all: those of its scenarios the lane
// runs (a rule can be judged on a fake in after and on the real app on an e2e lane, each with its
// own scenario), or all it names when the lane runs none of them, so each is said to be missing
function scenariosFor(rule, all) {
  if (rule.scenarios === '*') return all
  const here = rule.scenarios.filter((s) => all.includes(s))
  return here.length ? here : rule.scenarios
}

// A rule with `- proof: human` has no check: it is a gap in the contract, not met until one is written
const GAP = 'no check: write one (a ```ruby check``` over trace events, a `check: cmd`, or a check on screenshots/e2e evidence)'

// traces: [{ scenario, seed, file, events, crashed? }]
function checkRule(rule, traces, { mode = 'strict', allScenarios = [], commands = null } = {}) {
  const base = { id: rule.id, title: rule.title, proof: rule.proof, blocked: rule.blocked, inherited: rule.inherited, answers: rule.answers }
  if (rule.scenarios && !rule.command) base.scenarios = rule.scenarios
  if (rule.shots && rule.shots.length) base.shots = rule.shots
  if (rule.noShots) base.noShots = rule.noShots
  if (rule.problem) return Object.assign(base, { status: 'cant-run', reason: rule.problem })
  if (rule.gap) return Object.assign(base, { status: 'gap', reason: GAP })
  if (rule.command) {
    const r = commands && commands.get(rule.id)
    if (!r) return Object.assign(base, { status: 'cant-run', command: rule.command, reason: 'command not run' })
    if (r.code === 0) return Object.assign(base, { status: 'pass', command: rule.command, runs: 1 })
    return Object.assign(base, { status: 'fail', command: rule.command, seeds: [], failures: [{ reason: `\`${rule.command}\` ${/^timeout /.test(String(r.code)) ? 'timed out' + String(r.code).slice(7) : 'exited with ' + r.code}${r.output ? ': ' + require('./manifest').gist(r.output) : ''}${r.log ? ` (all of it: ${r.log})` : ''}` }] })
  }

  const wanted = scenariosFor(rule, allScenarios)
  if (base.scenarios && base.scenarios !== '*') base.scenarios = wanted
  if (rule.chaos) return chaos(base, wanted, traces)
  // a <scenario>~chaos run is that scenario under faults, so every rule on the scenario checks it too
  const all = traces.filter((t) => wanted.includes(baseOf(t.scenario)))
  // a scenario that exits 77 says it can't run here (a build or tool it needs is missing): not evidence either way
  const mine = all.filter((t) => !t.skipped)
  const missing = wanted.filter((s) => !all.some((t) => baseOf(t.scenario) === s))
  if (!mine.length) {
    if (all.length) return Object.assign(base, { status: 'cant-run', skipped: true, reason: `can't run here (exit 77): ${all[0].skipped}` })
    return Object.assign(base, { status: 'cant-run', reason: missing.length ? `scenario not run: ${missing.join(', ')}` : rule.scenarios === '*' ? 'no scenarios written yet' : 'no scenario named' })
  }

  const crashed = mine.filter((t) => t.crashed)
  if (crashed.length) {
    return Object.assign(base, {
      status: 'fail',
      seeds: crashed.map((t) => where(t)),
      failures: crashed.slice(0, 5).map((t) => Object.assign(where(t), { reason: t.crashed }))
    })
  }

  if (rule.custom) return custom(rule, base, mine, mode)
  if (rule.paths) return coverage(rule, base, mine)

  const seen = new Set()
  for (const t of mine) for (const e of t.events) seen.add(e.type)
  const failures = []
  const unproven = []
  const failedSeeds = []
  const anchorTotals = new Map()
  for (const t of mine) {
    const out = evaluate(rule.ast, t.events, { mode })
    for (const a of out.anchors) anchorTotals.set(a.clause, (anchorTotals.get(a.clause) || 0) + a.count)
    if (out.result === 'fail') {
      failedSeeds.push(where(t))
      for (const f of out.failures) if (failures.length < 5) failures.push(Object.assign(where(t), { file: t.file }, f))
    } else if (out.result === 'unproven') {
      for (const u of out.unproven) if (unproven.length < 5) unproven.push(Object.assign(where(t), { file: t.file }, u))
    }
  }

  // A failure is evidence whatever else is missing; only a pass needs every check to have had something to check
  const runs = mine.length
  if (failures.length) return Object.assign(base, { status: 'fail', runs, seeds: failedSeeds, failures })
  // A clause that passes because its event never happened anywhere proves nothing
  const silent = [...rule.types.vacuous].filter((type) => type !== '*' && !seen.has(type))
  if (silent.length) {
    return Object.assign(base, { status: 'cant-run', reason: `never emitted in any run, so "never" and "at most" checks on it prove nothing: ${silent.join(', ')}. If a correct build never emits it, add a positive control: a step in the scenario where it must happen, so its absence elsewhere counts` })
  }

  const unmatched = [...anchorTotals].filter(([, n]) => n === 0).map(([clause]) => clause)
  if (unmatched.length) {
    return Object.assign(base, { status: 'cant-run', reason: `never matched in any run: ${unmatched.join('; ')}` })
  }

  if (unproven.length) return Object.assign(base, { status: 'unproven', runs, unproven })
  return Object.assign(base, { status: 'pass', runs })
}

// A decision event's path is "point/path", or just "path" when it names no point
function pathOf(e) {
  const d = e.data || {}
  return d.point ? `${d.point}/${d.path}` : String(d.path)
}

function coverage(rule, base, traces) {
  const taken = new Map()
  for (const t of traces) {
    for (const e of t.events) {
      if (e.type !== rule.paths.type) continue
      const p = pathOf(e)
      if (!taken.has(p)) taken.set(p, { scenario: t.scenario, seed: t.seed, file: t.file, event: e })
    }
  }
  const listed = new Set(rule.paths.list)
  const missed = rule.paths.list.filter((p) => !taken.has(p))
  const unknown = [...taken].filter(([p]) => !listed.has(p))
  const failures = []
  if (unknown.length) failures.push(Object.assign({ reason: `taken but not in the contract: ${unknown.map(([p]) => p).join(', ')}` }, unknown[0][1]))
  if (missed.length) failures.push({ reason: `never taken in any run: ${missed.join(', ')}` })
  const covered = { taken: rule.paths.list.filter((p) => taken.has(p)), missed, unknown: unknown.map(([p]) => p) }
  if (failures.length) return Object.assign(base, { status: 'fail', paths: covered, runs: traces.length, seeds: [], failures })
  return Object.assign(base, { status: 'pass', paths: covered, runs: traces.length })
}

function custom(rule, base, traces, mode) {
  let fn
  try {
    fn = require(rule.custom)
  } catch (err) {
    return Object.assign(base, { status: 'cant-run', custom: true, reason: 'custom check failed to load: ' + err.message })
  }
  const failures = []
  const failedSeeds = []
  for (const t of traces) {
    let out
    try {
      out = fn(t.events, { mode, scenario: t.scenario, seed: t.seed })
    } catch (err) {
      out = { result: 'fail', reason: 'custom check threw: ' + err.message }
    }
    if (!out || out.result !== 'pass') {
      failedSeeds.push(where(t))
      if (failures.length < 5) failures.push(Object.assign(where(t), { reason: (out && out.reason) || 'custom check did not pass' }))
    }
  }
  if (failures.length) return Object.assign(base, { status: 'fail', custom: true, runs: traces.length, seeds: failedSeeds, failures })
  return Object.assign(base, { status: 'pass', custom: true, runs: traces.length })
}

module.exports = { GAP, checkRule, scenariosFor }
