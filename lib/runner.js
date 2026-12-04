// Runs a case: every scenario its rules name, once per seed, then checks
// every rule against the traces and writes the manifest.
//
// A case is a folder with contract.md and proof.json:
//   { "command": "node scenarios/{scenario}.js", "scenarios": "scenarios",
//     "cwd": ".", "timeout": 60000, "mode": "strict", "parallel": 4 }
// The command gets PROOF_SCENARIO, PROOF_SEED and PROOF_TRACE (the file to
// write the trace to), and the same as {scenario}, {seed} and {trace}. PROOF_LIB
// is this package's folder.
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { loadContract, setTitle } = require('./contract')
const { checkRule, scenariosFor } = require('./check')
const traces = require('./traces')
const manifest = require('./manifest')

// Scenarios can require(process.env.PROOF_LIB + '/scenario') without installing proof
const LIB = path.join(__dirname, '..')
const DEFAULTS = { scenarios: 'scenarios', cwd: '.', timeout: 60000, mode: 'strict', parallel: 4 }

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
  const roots = [path.resolve(base(), 'proof'), path.resolve(base(), 'cases'), ...scope.with]
  roots.push(...(process.env.PROOF_CASES || '').split(path.delimiter).filter(Boolean))
  return [...new Set(roots.map((r) => path.resolve(base(), r)))]
}

// A feature spans repos: the same feature folder in several roots is one feature, its parts merged
function featureDirs(name) {
  const dirs = [path.resolve(base(), name), ...caseRoots().map((root) => path.join(root, name))]
  return [...new Set(dirs)].filter((dir) => partsOf(dir).length)
}

// A path to a case or feature folder, or just its name (a part as "feature/part")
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
  throw new Error(`no case "${nameOrDir}": not a folder with contract.md or parts, and not in ${caseRoots().join(', ')}`)
}

function resolveCase(nameOrDir) {
  const t = resolveTarget(nameOrDir)
  if (t.kind !== 'case') throw new Error(`${t.dir} is a feature with parts (${partsOf(t.dir).join(', ')}): name a part, e.g. ${path.basename(t.dir)}/${partsOf(t.dir)[0]}`)
  return t.dir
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
// the case's own manifest and baseline
function loadVariant(dir, variant) {
  const c = loadCase(dir)
  if (!variant) return Object.assign(c, { out: path.join(c.dir, '.proof') })
  c.config = Object.assign({}, c.config, { cwd: variant.cwd })
  c.scenarioDir = variant.scenarioDir
  c.written = scenariosIn(variant.scenarioDir)
  c.out = path.join(c.dir, '.proof', 'variants', variant.name)
  return c
}

function substitute(command, vars) {
  return command.replace(/\{(scenario|seed|trace)\}/g, (_, k) => vars[k])
}

function runScenario(c, scenario, seed, outDir) {
  const file = path.join(outDir, scenario, seed + '.ndjson')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try {
    fs.unlinkSync(file)
  } catch {}
  const [name, variant] = scenario.split('~')
  const vars = { scenario: name, seed: String(seed), trace: file }
  const command = substitute(c.config.command, vars)
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: path.resolve(c.dir, c.config.cwd),
      shell: true,
      detached: process.platform !== 'win32',
      env: Object.assign({}, process.env, { PROOF_SCENARIO: name, PROOF_SEED: String(seed), PROOF_TRACE: file, PROOF_LIB: LIB }, variant === 'chaos' ? { PROOF_CHAOS: '1' } : {}),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    const keep = (d) => {
      output = (output + d.toString()).slice(-4000)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      kill(child)
    }, c.config.timeout)
    child.on('error', (err) => keep('\n' + err.message))
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      let events = []
      let crashed = null
      try {
        events = fs.existsSync(file) ? traces.read(file) : []
      } catch (err) {
        crashed = 'unreadable trace: ' + err.message
      }
      if (timedOut) crashed = `timed out after ${c.config.timeout} ms`
      else if (code !== 0) crashed = `exited with ${signal || code}`
      if (crashed && output.trim()) {
        const lines = output.trim().split('\n')
        const err = lines.filter((l) => /\b\w*Error\b/.test(l)).pop()
        if (err && !timedOut) crashed += ': ' + err.trim()
        crashed += '\n' + lines.slice(-15).join('\n')
      }
      resolve({ scenario, seed, file, events, crashed })
    })
  })
}

// A repo-level check: its exit code is the evidence
function runCommand(c, command) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: path.resolve(c.dir, c.config.cwd), shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const keep = (d) => {
      output = (output + d.toString()).slice(-4000)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    const timer = setTimeout(() => kill(child), c.config.timeout)
    child.on('error', (err) => keep('\n' + err.message))
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code: code === null ? signal : code, output })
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

// What to run: each scenario the selected rules need, with the most seeds any of them asks for
function plan(c, { rules: only, seeds: forced } = {}) {
  const rules = c.contract.rules.filter((r) => !only || only.includes(r.id))
  if (only) {
    const unknown = only.filter((id) => !c.contract.rules.some((r) => r.id === id))
    if (unknown.length) throw new Error('unknown rule: ' + unknown.join(', '))
  }
  const seeds = new Map()
  for (const r of rules) {
    if (r.human || r.problem) continue
    for (const s of scenariosFor(r, c.written)) {
      if (!c.written.includes(s)) continue
      seeds.set(s, Math.max(seeds.get(s) || 0, forced || r.seeds))
      if (c.config.chaos) seeds.set(s + '~chaos', Math.max(seeds.get(s + '~chaos') || 0, forced || r.seeds))
    }
  }
  return { rules, seeds }
}

async function run(dir, opts = {}) {
  const c = loadVariant(dir, opts.variant)
  const { rules, seeds } = plan(c, opts)
  const runId = new Date().toISOString().replace(/[:.]/g, '-')
  const outDir = path.join(c.out, 'runs', runId)
  // opts.onProgress hears each scenario seed and command start and finish, for a live progress line
  const progress = opts.onProgress || (() => {})
  const jobs = []
  for (const [scenario, n] of seeds) {
    for (let seed = 1; seed <= n; seed++) jobs.push({ scenario, seed })
  }
  let done = 0
  const total = jobs.length
  const results = await pool(
    jobs.map(({ scenario, seed }) => async () => {
      progress({ type: 'start', scenario, seed, seeds: seeds.get(scenario), done, total })
      const r = await runScenario(c, scenario, seed, outDir)
      progress({ type: 'done', scenario, seed, seeds: seeds.get(scenario), done: ++done, total, crashed: !!r.crashed })
      return r
    }),
    c.config.parallel
  )
  const commands = new Map()
  for (const r of rules) {
    if (!r.command) continue
    progress({ type: 'command', id: r.id, command: r.command, done, total })
    commands.set(r.id, await runCommand(c, r.command))
  }
  const mode = opts.mode || c.config.mode
  const checked = rules.map((r) => checkRule(r, results, { mode, allScenarios: c.written, commands }))
  // waivers are listed on every run, partial or not: they are part of what the PR claims
  for (const [id, reason] of c.contract.waivers || []) checked.push({ id, title: setTitle(c.contract, id), status: 'waived', reason })
  const m = manifest.build({ contract: c.contract, results: checked, runs: results.length, mode, runId, dir: c.dir })
  if (opts.variant) m.variant = opts.variant.name
  const written = manifest.write(c.dir, m, { partial: !!opts.rules, rebaseline: !!opts.rebaseline, outDir: c.out, compare: !opts.variant })
  return Object.assign(written, { traces: outDir })
}

// Re-runs one seed several times: how often does it reproduce the same trace?
async function replay(dir, scenario, seed, { times = 1, variant = null } = {}) {
  const c = loadVariant(dir, variant)
  if (!c.written.includes(scenario)) throw new Error(`no scenario "${scenario}" in ${c.scenarioDir}`)
  const outDir = path.join(c.out, 'replays', `${scenario}-${seed}-${Date.now()}`)
  const out = []
  for (let i = 0; i < times; i++) {
    const r = await runScenario(c, scenario, seed, path.join(outDir, String(i)))
    out.push({
      file: r.file,
      crashed: r.crashed,
      events: r.events.length,
      strict: traces.strictHash(r.events, { volatile: c.contract.events.volatile }),
      causal: traces.causalHash(r.events, { volatile: c.contract.events.volatile })
    })
  }
  const strict = new Set(out.map((r) => r.strict))
  return { scenario, seed, times, distinctStrict: strict.size, distinctCausal: new Set(out.map((r) => r.causal)).size, runs: out }
}

module.exports = { configure, loadCase, loadVariant, resolveCase, resolveTarget, partsOf, featureDirs, listCases, caseRoots, run, replay, runScenario, plan }
