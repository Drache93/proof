// Lanes: how a part's scenarios run. `after` is the code as it is (the default); `before` and
// `bugs` run the after lane's rules against other code (proof prove's variants). A config
// lane names builds (each passed to the scenarios as PROOF_BUILD_<NAME>, the build's folder),
// may override the part's command, cwd, timeout, seeds and parallel, may run only some
// scenarios, and may start services, run in a sandbox, bind host folders in, and take
// screenshots. A rule names its lanes with `- lane:`, and is judged on those lanes' traces.
const fs = require('fs')
const path = require('path')
const config = require('./config')
const { root: repoRoot } = require('./git')

const LIB = path.join(__dirname, '..')

// The lanes a rule is judged on
function ofRule(r) {
  return r.lanes && r.lanes.length ? r.lanes : ['after']
}

// The rules of a contract on a lane (before and bugs judge the after lane's rules)
function rulesOn(rules, lane) {
  const l = lane === 'before' || lane === 'bugs' ? 'after' : lane
  return rules.filter((r) => ofRule(r).includes(l))
}

// Lint a contract's lanes against the config of its folder: { errors, warnings }
function lint(contract, cfg) {
  const errors = []
  const warnings = []
  for (const r of contract.rules) {
    const lanes = ofRule(r)
    for (const l of lanes) {
      if (l === 'before' || l === 'bugs') errors.push(`${r.id}: lane ${l} isn't a lane a rule names: before and bugs run every after rule against other code, so name after`)
      else if (l !== 'after' && !cfg.lanes[l]) errors.push(`${r.id}: lane ${l} isn't defined (lanes: after${Object.keys(cfg.lanes).length ? ', ' + Object.keys(cfg.lanes).join(', ') : ''}); define it under "lanes" in proof.json`)
      else if (cfg.lanes[l] && Array.isArray(r.scenarios)) {
        for (const s of r.scenarios) if (!config.runs(cfg.lanes[l], s)) errors.push(`${r.id}: scenario ${s} isn't run by lane ${l} (its scenarios: ${[].concat(cfg.lanes[l].scenarios).join(', ')})`)
      }
    }
    if (r.shots && r.shots.length && !lanes.some((l) => cfg.lanes[l] && cfg.lanes[l].shots)) errors.push(`${r.id}: names shots (${r.shots.join(', ')}), but none of its lanes takes screenshots ("shots": true)`)
  }
  for (const b of contract.bugs || []) {
    for (const id of b.caughtBy) {
      const r = contract.rules.find((x) => x.id === id)
      if (r && !ofRule(r).includes('after')) warnings.push(`bug ${b.name}: ${id} isn't on the after lane, and bugs run the after lane's rules only`)
    }
  }
  return { errors, warnings }
}

// Gets a lane ready to run a case's scenarios: its builds, mounts, sandbox and services.
// ctx: { c, lane, builds (a builds session), dir (this run's output folder) }
// Resolves to { status: 'ok', env, wrap, close, builds } or { status: 'cant-run', reason }
async function prepare({ c, lane, builds, dir }) {
  const cwd = path.resolve(c.dir, c.config.cwd)
  const root = repoRoot(cwd)
  const env = Object.assign({}, lane.env, { PROOF_LANE: lane.name, PROOF_BUILD_HEAD: root || cwd })
  const made = []
  const cleanup = []
  const close = async () => {
    for (const f of cleanup.reverse()) await f()
  }
  const cant = async (reason) => {
    await close()
    return { status: 'cant-run', reason }
  }
  const cfg = config.load(c.dir)
  for (const [name, b] of Object.entries(lane.builds)) {
    if (b === 'head') {
      env['PROOF_BUILD_' + name] = root || cwd
      continue
    }
    if (!root) return cant(`lane ${lane.name}: builds need a git repo, and ${cwd} isn't in one`)
    const got = await builds.get(root, cfg.builds[b])
    if (got.status !== 'ok') return cant(`lane ${lane.name}: ${got.reason}`)
    env['PROOF_BUILD_' + name] = got.dir
    made.push(got)
  }
  for (const m of lane.mounts) {
    if (!fs.existsSync(m.from)) return cant(`lane ${lane.name}: mount ${m.env}: ${m.from} doesn't exist`)
    env[m.env] = lane.sandbox ? m.to : m.from
  }
  let box = null
  if (lane.sandbox) {
    const sandbox = require('./sandbox')
    const ok = sandbox.available()
    if (!ok.ok) return cant(`lane ${lane.name}: ${ok.reason}`)
    const scratch = made.map((b) => path.dirname(b.dir))
    try {
      box = await sandbox.open(lane.sandbox, {
        readable: [root || cwd, cwd, c.dir, c.scenarioDir, LIB, path.dirname(process.execPath), lane.dir],
        writable: [dir, ...scratch, ...lane.sandbox.writable],
        binds: lane.mounts.map((m) => ({ from: m.from, to: m.to, ro: m.ro })),
        home: path.join(dir, 'home')
      })
    } catch (err) {
      return cant(`lane ${lane.name}: ${err.message}`)
    }
    cleanup.push(() => box.close())
    Object.assign(env, box.env)
  }
  const services = require('./services')
  const cfgServices = cfg.services
  for (const name of lane.services) {
    const def = cfgServices[name]
    const base = repoRoot(def.dir) || def.dir
    try {
      const s = await services.start(def, { env: Object.assign({}, process.env, env), cwd: base, wrap: box ? box.wrap : null })
      cleanup.push(() => s.stop())
      Object.assign(env, s.env)
    } catch (err) {
      return cant(`lane ${lane.name}: ${err.message}`)
    }
  }
  return { status: 'ok', env, wrap: box ? box.wrap : null, close, builds: made.map((b) => ({ name: b.name, ref: b.ref, label: b.label, sha: b.sha })) }
}

// The screenshots a lane's run took: every *.png under shots/<scenario>/<seed>/, named by file
function shots(dir) {
  const out = []
  const base = path.join(dir, 'shots')
  if (!fs.existsSync(base)) return out
  for (const scenario of fs.readdirSync(base).sort()) {
    const sdir = path.join(base, scenario)
    if (!fs.statSync(sdir).isDirectory()) continue
    const seeds = fs.readdirSync(sdir).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
    for (const seed of seeds) {
      const d = path.join(sdir, seed)
      if (!fs.statSync(d).isDirectory()) continue
      for (const f of fs.readdirSync(d).sort()) if (/\.png$/i.test(f)) out.push({ scenario, seed: Number(seed), name: f.replace(/\.png$/i, ''), file: path.join(d, f) })
    }
  }
  return out
}

module.exports = { ofRule, rulesOn, lint, prepare, shots }
