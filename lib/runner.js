// Runs a case: every scenario its rules name, once per seed, then checks
// every rule against the traces and writes the manifest.
//
// A case is a folder with contract.md and proof.json:
//   { "command": "node scenarios/{scenario}.js", "scenarios": "scenarios",
//     "cwd": ".", "timeout": 60000, "mode": "strict", "parallel": 4 }
// The command gets PROOF_SCENARIO, PROOF_SEED and PROOF_TRACE (the file to
// write the trace to), and the same as {scenario}, {seed} and {trace}; {scenarios} is the
// scenarios folder. The command runs in cwd; scenarios and cwd are relative to proof.json. PROOF_LIB
// is this package's folder.
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { loadContract, setTitle } = require('./contract')
const { checkRule, scenariosFor } = require('./check')
const traces = require('./traces')
const manifest = require('./manifest')
const config = require('./config')
const lanes = require('./lanes')
const pinned = require('./pinned')
const git = require('./git')

// A scenario that exits with this says it can't run here (a build, tool or service it needs
// is missing): its rules come back can't run, not failed
const SKIP = 77

// Scenarios can require(process.env.PROOF_LIB + '/scenario') without installing proof
const LIB = path.join(__dirname, '..')
// idle: a run that writes no trace event for that long is stuck, and is stopped (twice that for its first event)
// slow: a run longer than this is named in a warning; a scenario without real models or I/O has no reason to be
// checkTimeout: a check: cmd is often a whole test suite, so it has its own, longer limit
const DEFAULTS = { scenarios: 'scenarios', cwd: '.', timeout: 60000, checkTimeout: 600000, idle: 30000, slow: 10000, mode: 'strict', parallel: 4 }

// Where cases are looked for: the working folder's ./proof and ./cases, every --with folder,
// then $PROOF_CASES (colon-separated). Contracts live in the repo they prove, under proof/<feature>/<part>/.
const scope = { cwd: null, with: [] }

// cwd: the folder to work from (-C); with: other repos, or their proof/ folders, a feature's parts may be in
function configure({ cwd = null, with: extra = [] } = {}) {
  scope.cwd = cwd ? path.resolve(cwd) : null
  scope.with = extra.map((d) => {
    const dir = path.resolve(d)
    return fs.existsSync(path.join(dir, 'proof')) && fs.statSync(path.join(dir, 'proof')).isDirectory() ? path.join(dir, 'proof') : dir
  })
}

function base() {
  return scope.cwd || process.cwd()
}

function caseRoots() {
  const roots = [path.resolve(base(), 'proof'), path.resolve(base(), 'cases')]
  // from a folder inside a repo, the repo's own proof/ and cases/ too
  const top = require('./modules').gitRoot(path.resolve(base()))
  if (top) roots.push(path.join(top, 'proof'), path.join(top, 'cases'))
  roots.push(...scope.with)
  roots.push(...(process.env.PROOF_CASES || '').split(path.delimiter).filter(Boolean))
  return [...new Set(roots.map((r) => path.resolve(base(), r)))]
}

// A feature spans repos: the same feature folder in several roots is one feature, its parts merged
function featureDirs(name) {
  const dirs = [path.resolve(base(), name), ...caseRoots().map((root) => path.join(root, name))]
  return [...new Set(dirs)].filter((dir) => partsOf(dir).length)
}

// The one resolver every command and MCP tool uses for a <case|feature|part> argument: a
// path to a case or feature folder (relative to where proof works from), or a name looked
// up in the case roots: a case, a feature, or a part as "feature/part"
function resolveTarget(nameOrDir) {
  const candidates = [path.resolve(base(), nameOrDir), ...caseRoots().map((root) => path.join(root, nameOrDir))]
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'contract.md'))) return { kind: 'case', dir }
    if (partsOf(dir).length) {
      const dirs = path.isAbsolute(nameOrDir) || nameOrDir.includes(path.sep) ? [dir] : featureDirs(nameOrDir)
      // the feature's home is the folder holding requirements.md, where its manifest is written
      const home = dirs.find((d) => fs.existsSync(path.join(d, 'requirements.md'))) || dirs[0]
      return { kind: 'feature', dir: home, dirs: [home, ...dirs.filter((d) => d !== home)] }
    }
  }
  throw new Error(`no case "${nameOrDir}": not a folder with contract.md or parts, and not a case, feature or feature/part in ${caseRoots().filter((r) => fs.existsSync(r)).join(', ') || caseRoots().join(', ')}`)
}

function resolveCase(nameOrDir) {
  const t = resolveTarget(nameOrDir)
  if (t.kind !== 'case') throw new Error(`${t.dir} is a feature with parts (${partsOf(t.dir).join(', ')}): name a part, e.g. ${path.basename(t.dir)}/${partsOf(t.dir)[0]}`)
  return t.dir
}

// The parts a target names, without loading them: [{ name, dir }] (a case is its own one part)
function targetParts(nameOrDir) {
  const t = resolveTarget(nameOrDir)
  if (t.kind === 'case') return [{ name: path.basename(t.dir), dir: t.dir }]
  return (t.dirs || [t.dir]).flatMap((d) => partsOf(d).map((name) => ({ name, dir: path.join(d, name) })))
}

// A feature is a folder without its own contract whose subfolders each hold one
function partsOf(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory() || fs.existsSync(path.join(dir, 'contract.md'))) return []
  return fs
    .readdirSync(dir)
    .filter((n) => !n.startsWith('.') && fs.existsSync(path.join(dir, n, 'contract.md')))
    .sort()
}

function summary(dir) {
  const entry = {}
  for (const [key, file] of [['last', 'manifest.json'], ['baseline', 'baseline.json']]) {
    const f = path.join(dir, '.proof', file)
    if (!fs.existsSync(f)) continue
    try {
      const m = JSON.parse(fs.readFileSync(f, 'utf8'))
      entry[key] = { runId: m.runId, counts: m.counts, regressed: (m.regressed || []).length }
    } catch {}
  }
  return entry
}

function caseEntry(name, dir) {
  const entry = { name, dir }
  try {
    const c = loadCase(dir)
    entry.contract = c.contract.name
    entry.rules = c.contract.rules.length
    entry.scenarios = { named: c.named.length, written: c.named.filter((s) => c.written.includes(s)).length }
  } catch (err) {
    entry.error = err.message
  }
  return Object.assign(entry, summary(dir))
}

function listCases() {
  const out = []
  const seen = new Set()
  for (const root of caseRoots()) {
    if (!fs.existsSync(root)) continue
    for (const name of fs.readdirSync(root).sort()) {
      const dir = path.join(root, name)
      if (seen.has(dir)) continue
      if (fs.existsSync(path.join(dir, 'contract.md'))) {
        seen.add(dir)
        out.push(caseEntry(name, dir))
      } else if (partsOf(dir).length) {
        seen.add(dir)
        const parts = partsOf(dir).map((p) => caseEntry(name + '/' + p, path.join(dir, p)))
        const same = out.find((e) => e.parts && e.name === name)
        if (same) same.parts.push(...parts.filter((p) => !same.parts.some((q) => q.name === p.name)))
        else out.push(Object.assign({ name, dir, parts }, summary(dir)))
      }
    }
  }
  return out
}

function loadCase(dir) {
  dir = resolveCase(dir)
  const contractFile = path.join(dir, 'contract.md')
  if (!fs.existsSync(contractFile)) throw new Error(`no contract.md in ${dir}`)
  let config = {}
  const configFile = path.join(dir, 'proof.json')
  if (fs.existsSync(configFile)) config = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  config = Object.assign({}, DEFAULTS, config)
  const contract = loadContract(contractFile)
  const scenarioDir = path.resolve(dir, config.scenarios)
  const named = new Set()
  for (const r of contract.rules) if (Array.isArray(r.scenarios)) for (const s of r.scenarios) named.add(s)
  return { dir, config, contract, scenarioDir, named: [...named], written: scenariosIn(scenarioDir) }
}

function scenariosIn(scenarioDir) {
  const written = fs.existsSync(scenarioDir)
    ? fs
        .readdirSync(scenarioDir)
        .filter((f) => !f.startsWith('.') && !f.startsWith('_'))
        .map((f) => f.replace(/\.[^.]+$/, ''))
    : []
  return [...new Set(written)]
}

// A variant runs the same contract against another copy of the code (a scratch worktree):
// its scenarios run there, and what it writes goes under .proof/variants/<name>/, apart from
// the case's own manifest and baseline. A variant on a config lane writes under
// .proof/variants/<name>/lanes/<lane>/, with HEAD the scratch checkout. A config lane writes under .proof/lanes/<lane>/, with
// its overrides of the part's command, cwd, timeout and parallel.
function loadVariant(dir, variant, lane = 'after') {
  const c = loadCase(dir)
  c.lane = { name: lane, def: null }
  if (!variant) c.out = path.join(c.dir, '.proof')
  else {
    c.config = Object.assign({}, c.config, { cwd: variant.cwd })
    c.scenarioDir = variant.scenarioDir
    c.written = scenariosIn(variant.scenarioDir)
    c.out = path.join(c.dir, '.proof', 'variants', variant.name)
    // a lane's builds are versions of the repo itself, not of the scratch checkout; only HEAD is the variant
    c.home = variant.root || null
  }
  if (lane === 'after') {
    // "every scenario" on after leaves out a scenario only lanes with builds name: it needs their builds
    const lanes = Object.values(laneDefs(c.dir))
    const named = new Set(c.contract.rules.filter((r) => Array.isArray(r.scenarios) && (r.lanes || ['after']).includes('after')).flatMap((r) => r.scenarios))
    c.every = c.written.filter((s) => named.has(s) || !lanes.some((l) => l.builds && Object.keys(l.builds).length && l.scenarios !== undefined && config.runs(l, s)))
    return c
  }
  if (lane === 'before' || lane === 'bugs') throw new Error(`lane ${lane} runs every rule on its own lanes against other code: use proof prove, or run --at <ref> / --bug <name>`)
  const def = config.load(c.dir).lanes[lane]
  if (!def) throw new Error(`no lane "${lane}" for ${c.contract.name}: the lanes are after${laneNames(c.dir).map((n) => ', ' + n).join('')}`)
  c.lane.def = def
  for (const k of ['command', 'timeout', 'parallel']) if (def[k]) c.config[k] = def[k]
  if (def.idle !== undefined) c.config.idle = def.idle
  if (def.slow !== undefined) c.config.slow = def.slow
  // a variant's lane: its cwd is the same place in the scratch checkout
  if (def.cwd) c.config.cwd = variant && variant.map ? variant.map(def.cwd) : def.cwd
  // a lane with its own command and a list of scenarios runs those, file or not
  if (def.command && Array.isArray(def.scenarios)) c.written = [...new Set([...c.written, ...def.scenarios])]
  c.written = c.written.filter((s) => config.runs(def, s))
  c.out = path.join(c.out, 'lanes', lane)
  return c
}

function laneDefs(dir) {
  try {
    return config.load(dir).lanes || {}
  } catch {
    return {}
  }
}

function laneNames(dir) {
  try {
    return Object.keys(config.load(dir).lanes)
  } catch {
    return []
  }
}

function substitute(command, vars) {
  return command.replace(/\{(scenarios|scenario|seed|trace)\}/g, (_, k) => vars[k])
}

// extra: { env, wrap, shots, lane } from a prepared lane
function runScenario(c, scenario, seed, outDir, extra = {}) {
  const file = path.join(outDir, scenario, seed + '.ndjson')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fs.unlinkSync(file)
  } catch {}
  const [name, variant] = scenario.split('~')
  // {scenarios}: the scenarios folder, absolute, so a command works whatever its cwd
  const vars = { scenario: name, seed: String(seed), trace: file, scenarios: c.scenarioDir }
  const command = substitute(c.config.command, vars)
  const cwd = path.resolve(c.dir, c.config.cwd)
  const env = Object.assign({}, process.env, extra.env || {}, { PROOF_SCENARIO: name, PROOF_SEED: String(seed), PROOF_TRACE: file, PROOF_LIB: LIB }, variant === 'chaos' ? { PROOF_CHAOS: '1' } : {})
  if (extra.shots) {
    env.PROOF_SHOTS_DIR = path.join(outDir, 'shots', scenario, String(seed))
    fs.mkdirSync(env.PROOF_SHOTS_DIR, { recursive: true })
  }
  const lane = extra.lane || 'after'
  const began = Date.now()
  return new Promise((done) => {
    const resolve = (r) => done(Object.assign(r, { ms: Date.now() - began }))
    const opts = { cwd, detached: process.platform !== 'win32', env, stdio: ['ignore', 'pipe', 'pipe'] }
    const child = extra.wrap ? spawn(...extra.wrap(command, cwd), opts) : spawn(command, Object.assign(opts, { shell: true }))
    let output = ''
    const keep = (d) => {
      output = require('./manifest').tail(output + d.toString())
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      kill(child)
    }, c.config.timeout)
    // stuck: the trace stopped growing, so the run is stopped now, not when its timeout comes
    const idle = c.config.idle
    let stuck = false
    let size = -1
    let moved = Date.now()
    const watch = idle
      ? setInterval(() => {
          let now = 0
          try {
            now = fs.statSync(file).size
          } catch {}
          if (now !== size) {
            size = now
            moved = Date.now()
          } else if (Date.now() - moved >= (now ? idle : 2 * idle)) {
            stuck = true
            clearInterval(watch)
            kill(child)
          }
        }, Math.min(1000, Math.max(50, idle / 4)))
      : null
    child.on('error', (err) => keep('\n' + err.message))
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (watch) clearInterval(watch)
      if (code === SKIP && !timedOut) {
        const why = output.trim().split('\n').filter((l) => l.trim()).pop()
        resolve({ scenario, seed, lane, file, events: [], crashed: null, skipped: (why || 'exited with 77').trim() })
        return
      }
      let events = []
      let crashed = null
      try {
        events = fs.existsSync(file) ? traces.read(file) : []
      } catch (err) {
        crashed = 'unreadable trace: ' + err.message
      }
      if (stuck && !timedOut) {
        const last = events[events.length - 1]
        crashed = last ? `stuck: no trace event for ${idle / 1000} s after ${last.type} from ${last.actor}` : size > 0 ? `stuck: no trace event for ${idle / 1000} s` : `stuck: no trace event in its first ${(2 * idle) / 1000} s`
      } else if (timedOut) crashed = `timed out after ${c.config.timeout} ms`
      else if (code !== 0) crashed = `exited with ${signal || code}`
      if (crashed && output.trim()) {
        const lines = output.trim().split('\n')
        const err = lines.filter((l) => /\b\w*Error\b/.test(l)).pop() || manifest.gist(output, 1)
        if (err && !timedOut && !stuck) crashed += ': ' + err.trim()
        crashed += '\n' + lines.slice(-15).join('\n')
      }
      resolve({ scenario, seed, lane, file, events, crashed })
    })
  })
}

// The ref a run compares against, for scenarios and cmd checks as PROOF_BASE: the one given
// (--base, a ci profile's base), else $PROOF_BASE, else origin/HEAD when the repo has it
function baseRef(c, given) {
  if (given) return given
  if (process.env.PROOF_BASE) return process.env.PROOF_BASE
  const root = git.root(path.resolve(c.dir, c.config.cwd))
  return root && git.commit(root, 'refs/remotes/origin/HEAD') ? 'origin/HEAD' : null
}

function baseEnv(ref) {
  return ref ? { PROOF_BASE: ref } : {}
}

// A repo-level check: its exit code is the evidence
// log: a file that gets the command's whole output, where the result keeps only its tail
function runCommand(c, command, env = {}, log = null) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: path.resolve(c.dir, c.config.cwd), env: Object.assign({}, process.env, env), shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    if (log) fs.mkdirSync(path.dirname(log), { recursive: true })
    const fd = log ? fs.openSync(log, 'w') : null
    const keep = (d) => {
      if (fd !== null) fs.writeSync(fd, d)
      output = require('./manifest').tail(output + d.toString())
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      kill(child)
    }, c.config.checkTimeout)
    child.on('error', (err) => keep('\n' + err.message))
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (fd !== null) fs.closeSync(fd)
      resolve({ code: timedOut ? `timeout after ${c.config.checkTimeout} ms` : code === null ? signal : code, output, log: log && path.relative(c.dir, log) })
    })
  })
}

function kill(child) {
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

async function pool(jobs, n) {
  const out = new Array(jobs.length)
  let next = 0
  async function worker() {
    while (next < jobs.length) {
      const i = next++
      out[i] = await jobs[i]()
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, jobs.length)) }, worker))
  return out
}

// What to run: each scenario the selected rules need, with the most seeds any of them asks for.
// Only the rules on the case's lane; a lane's seeds replace each rule's, --seeds replaces both,
// minSeeds (a ci profile's "seeds") is a floor, and maxSeeds (its "maxSeeds") a ceiling: a PR
// runs every rule on a few seeds, and nightly runs them all.
function plan(c, { rules: only, seeds: forced, minSeeds, maxSeeds } = {}) {
  const lane = c.lane ? c.lane.name : 'after'
  const onLane = lanes.rulesOn(c.contract.rules, lane)
  if (only) {
    const unknown = only.filter((id) => !c.contract.rules.some((r) => r.id === id))
    if (unknown.length) throw new Error('unknown rule: ' + unknown.join(', '))
    const off = only.filter((id) => !onLane.some((r) => r.id === id))
    if (off.length) throw new Error(off.map((id) => `${id} isn't on lane ${lane} (its lanes: ${lanes.ofRule(c.contract.rules.find((r) => r.id === id)).join(', ')})`).join('; ') + ': pick its lane with --lane')
  }
  const rules = onLane.filter((r) => !only || only.includes(r.id))
  const laneSeeds = c.lane && c.lane.def ? c.lane.def.seeds : null
  const seeds = new Map()
  const want = (r) => {
    const n = Math.max(forced || laneSeeds || r.seeds, forced ? 0 : minSeeds || 0)
    return !forced && maxSeeds ? Math.min(n, maxSeeds) : n
  }
  for (const r of rules) {
    if (r.gap || r.problem) continue
    for (const s of scenariosFor(r, c.every || c.written)) {
      if (!c.written.includes(s)) continue
      seeds.set(s, Math.max(seeds.get(s) || 0, want(r)))
      if (c.config.chaos) seeds.set(s + '~chaos', Math.max(seeds.get(s + '~chaos') || 0, want(r)))
    }
  }
  return { rules, seeds }
}

// A rule is met on a lane that takes screenshots only if every shot it names was taken: the
// pictures are its claim to a reviewer, and one that's missing shows nothing
function shown(r, taken) {
  if (r.status !== 'pass' || !r.shots || !r.shots.length) return r
  const names = new Set(taken.map((x) => x.name))
  const missing = r.shots.filter((n) => !names.has(n))
  if (!missing.length) return r
  return Object.assign({}, r, { status: 'fail', unshown: missing, seeds: [], failures: [{ reason: `${missing.length === 1 ? 'shot' : 'shots'} ${missing.join(', ')} not taken: the run never showed it` }] })
}

// The rules of a run that couldn't run at all: a lane whose build, sandbox or service isn't there
function unavailable(rules, reason) {
  return rules.map((r) => {
    const base = { id: r.id, title: r.title, proof: r.proof, blocked: r.blocked, inherited: r.inherited, answers: r.answers }
    if (r.shots && r.shots.length) base.shots = r.shots
    if (r.noShots) base.noShots = r.noShots
    if (r.gap) return Object.assign(base, { status: 'gap', reason: require('./check').GAP })
    return Object.assign(base, { status: 'cant-run', skipped: true, reason })
  })
}

// opts: rules, seeds, minSeeds, maxSeeds, mode, rebaseline, variant, lane, fresh, builds (a session to share), onProgress
async function run(dir, opts = {}) {
  const c = loadVariant(dir, opts.variant, opts.lane || 'after')
  const lane = c.lane.name
  const { rules, seeds } = plan(c, opts)
  const runId = new Date().toISOString().replace(/[:.]/g, '-')
  const outDir = path.join(c.out, 'runs', runId)
  // opts.onProgress hears each scenario seed and command start and finish, for a live progress line
  const progress = opts.onProgress || (() => {})
  const jobs = []
  const fresh = new Set()
  const pins = pinned.read(c.dir).filter((p) => (p.lane || 'after') === lane)
  for (const [scenario, n] of seeds) {
    const list = opts.fresh ? pinned.random(n) : Array.from({ length: n }, (_, i) => i + 1)
    for (const seed of list) {
      jobs.push({ scenario, seed })
      if (opts.fresh) fresh.add(scenario + '\0' + seed)
    }
    // seeds that once failed run every time, whatever the seeds
    for (const p of pins) if (p.scenario === scenario && !list.includes(p.seed)) jobs.push({ scenario, seed: p.seed, pinned: true })
  }
  const counts = new Map()
  for (const j of jobs) counts.set(j.scenario, (counts.get(j.scenario) || 0) + 1)
  let done = 0
  const total = jobs.length
  const session = opts.builds || require('./builds').session()
  let ready = { status: 'ok', env: {}, wrap: null, close: async () => {}, builds: [] }
  let checked
  let results = []
  const commands = new Map()
  const mode = opts.mode || c.config.mode
  try {
    if (c.lane.def && (jobs.length || rules.some((r) => r.command))) {
      progress({ type: 'lane', lane, done, total })
      ready = await lanes.prepare({ c, lane: c.lane.def, builds: session, dir: outDir })
    }
    if (ready.status !== 'ok') checked = unavailable(rules, ready.reason)
    else {
      const base = baseEnv(baseRef(c, opts.base))
      const extra = { env: Object.assign({}, base, ready.env), wrap: ready.wrap, shots: !!(c.lane.def && c.lane.def.shots), lane }
      try {
        results = await pool(
          jobs.map(({ scenario, seed }) => async () => {
            progress({ type: 'start', scenario, seed, seeds: counts.get(scenario), done, total, lane })
            const r = await runScenario(c, scenario, seed, outDir, extra)
            progress({ type: 'done', scenario, seed, seeds: counts.get(scenario), done: ++done, total, crashed: !!r.crashed, lane })
            return r
          }),
          c.config.parallel
        )
        for (const r of rules) {
          if (!r.command) continue
          progress({ type: 'command', id: r.id, command: r.command, done, total })
          commands.set(r.id, await runCommand(c, r.command, base, path.join(outDir, 'checks', r.id + '.log')))
        }
      } finally {
        await ready.close()
      }
      checked = rules.map((r) => checkRule(r, results, { mode, allScenarios: c.every || c.written, commands }))
      if (c.lane.def && c.lane.def.shots) checked = checked.map((r) => shown(r, lanes.shots(outDir)))
    }
  } finally {
    if (!opts.builds) await session.close()
  }
  // waivers are listed on every run, partial or not: they are part of what the PR claims
  for (const [id, reason] of c.contract.waivers || []) checked.push({ id, title: setTitle(c.contract, id), status: 'waived', reason })
  const m = manifest.build({ contract: c.contract, results: checked, runs: results.length, mode, runId, dir: c.dir })
  if (opts.variant) m.variant = opts.variant.name
  const budget = c.config.slow
  if (budget) {
    const slow = results.filter((r) => r.ms > budget).sort((a, b) => b.ms - a.ms)
    if (slow.length) m.slow = { budget, runs: slow.map((r) => ({ scenario: r.scenario, seed: r.seed, ms: r.ms })) }
  }
  if (lane !== 'after') m.lane = lane
  if (ready.status !== 'ok') m.unavailable = ready.reason
  if (ready.builds && ready.builds.length) m.builds = ready.builds
  if (c.lane.def && c.lane.def.shots) m.shots = lanes.shots(outDir)
  if (opts.fresh) m.fresh = Object.fromEntries([...seeds.keys()].map((s) => [s, jobs.filter((j) => j.scenario === s && !j.pinned).map((j) => j.seed)]))
  if (jobs.some((j) => j.pinned)) m.pinned = jobs.filter((j) => j.pinned).map((j) => ({ scenario: j.scenario, seed: j.seed }))
  // a fresh seed that fails is pinned: every later run runs it too
  let added = []
  if (opts.fresh) {
    const failing = []
    for (const r of checked) for (const s of r.status === 'fail' ? r.seeds || [] : []) if (fresh.has(s.scenario + '\0' + s.seed)) failing.push({ lane, scenario: s.scenario, seed: s.seed, rule: r.id })
    added = pinned.add(c.dir, failing)
    if (added.length) m.pinnedNow = added
  }
  const written = manifest.write(c.dir, m, { partial: !!opts.rules, rebaseline: !!opts.rebaseline, outDir: c.out, compare: !opts.variant })
  // a workspace package linked from another checkout runs that checkout's code, not this one's
  const warnings = require('./modules').foreignWarnings(path.resolve(c.dir, c.config.cwd))
  return Object.assign(written, { traces: outDir, pinned: added, warnings })
}

// Re-runs one seed several times: how often does it reproduce the same trace?
// scenario may be <scenario>@<lane>, the way a failure on a lane names it
async function replay(dir, scenario, seed, { times = 1, variant = null, lane = null, builds = null, base: given = null } = {}) {
  if (scenario.includes('@')) {
    const [name, l] = scenario.split('@')
    if (lane && lane !== l) throw new Error(`${scenario} is on lane ${l}, not ${lane}`)
    scenario = name
    lane = l
  }
  lane = lane || 'after'
  const c = loadVariant(dir, variant, lane)
  const base = scenario.split('~')[0]
  if (!c.written.includes(base)) throw new Error(`no scenario "${base}" ${lane === 'after' ? 'in ' + c.scenarioDir : 'on lane ' + lane}`)
  const outDir = path.join(c.out, 'replays', `${scenario}-${seed}-${Date.now()}`)
  const session = builds || require('./builds').session()
  const out = []
  try {
    let ready = { status: 'ok', env: {}, wrap: null, close: async () => {} }
    if (c.lane.def) ready = await lanes.prepare({ c, lane: c.lane.def, builds: session, dir: outDir })
    if (ready.status !== 'ok') throw new Error(`lane ${lane} can't run: ${ready.reason}`)
    try {
      for (let i = 0; i < times; i++) {
        const r = await runScenario(c, scenario, seed, path.join(outDir, String(i)), { env: Object.assign(baseEnv(baseRef(c, given)), ready.env), wrap: ready.wrap, shots: !!(c.lane.def && c.lane.def.shots), lane })
        out.push({
          file: r.file,
          crashed: r.crashed,
          skipped: r.skipped || null,
          events: r.events.length,
          strict: traces.strictHash(r.events, { volatile: c.contract.events.volatile }),
          causal: traces.causalHash(r.events, { volatile: c.contract.events.volatile })
        })
      }
    } finally {
      await ready.close()
    }
  } finally {
    if (!builds) await session.close()
  }
  const strict = new Set(out.map((r) => r.strict))
  return { scenario, seed, lane, times, distinctStrict: strict.size, distinctCausal: new Set(out.map((r) => r.causal)).size, runs: out }
}

module.exports = { configure, loadCase, loadVariant, resolveCase, resolveTarget, targetParts, partsOf, featureDirs, listCases, caseRoots, run, replay, runScenario, plan, base, SKIP }
