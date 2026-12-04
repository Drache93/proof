// Lanes: how a part's scenarios run. `after` is the code as it is (the default); `before` and
// `bugs` run the rules against other code (proof prove's variants), each on its own lanes:
// a config lane's builds stay as configured, and HEAD is the variant's scratch checkout. A config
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

// The rules of a contract on a lane
function rulesOn(rules, lane) {
  return rules.filter((r) => ofRule(r).includes(lane))
}

// Every lane a contract's rules name, after first
function named(rules) {
  return [...new Set(['after', ...rules.flatMap(ofRule)])]
}

// Lint a contract's lanes against the config of its folder: { errors, warnings }
function lint(contract, cfg) {
  const errors = []
  const warnings = []
  for (const r of contract.rules) {
    const lanes = ofRule(r)
    for (const l of lanes) {
      if (l === 'before' || l === 'bugs') errors.push(`${r.id}: lane ${l} isn't a lane a rule names: before and bugs run every rule on its own lanes against other code`)
      else if (l !== 'after' && !cfg.lanes[l]) errors.push(`${r.id}: lane ${l} isn't defined (lanes: after${Object.keys(cfg.lanes).length ? ', ' + Object.keys(cfg.lanes).join(', ') : ''}); define it under "lanes" in proof.json`)
      else if (cfg.lanes[l] && Array.isArray(r.scenarios) && r.scenarios.length && !r.scenarios.some((s) => config.runs(cfg.lanes[l], s))) {
        // a rule is judged on each lane by those of its scenarios the lane runs: one it runs none of judges nothing there
        const which = r.scenarios.length === 1 ? `scenario ${r.scenarios[0]} isn't` : `none of its scenarios (${r.scenarios.join(', ')}) is`
        errors.push(`${r.id}: ${which} run by lane ${l} (its scenarios: ${[].concat(cfg.lanes[l].scenarios).join(', ')})`)
      }
    }
    if (r.shots && r.shots.length && !lanes.some((l) => cfg.lanes[l] && cfg.lanes[l].shots)) errors.push(`${r.id}: names shots (${r.shots.join(', ')}), but none of its lanes takes screenshots ("shots": true)`)
  }
  // Where a lane takes screenshots, a person can see the feature: every rule of the contract's
  // own shows itself met in a picture, or says why no picture can. Silence is how a rule about
  // the screen gets proven only on a fake, with nothing anyone looked at.
  const shooting = Object.keys(cfg.lanes).filter((l) => cfg.lanes[l].shots)
  if (shooting.length) {
    for (const r of contract.rules) {
      if (r.inherited || r.answers || (r.shots && r.shots.length) || r.noShots) continue
      errors.push(`${r.id}: ${shooting.length === 1 ? 'lane ' + shooting[0] + ' takes' : 'lanes ' + shooting.join(', ') + ' take'} screenshots, and this rule names none: name the shots that show it met (- shots: <names>, taken on that lane), or say why no picture can (- shots: none: <why>)`)
    }
  }
  // a bug is put back and run on each of its catching rules' lanes: an undefined one is the rule's error above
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
    // in a variant (before, a bug), HEAD is the scratch checkout and every other build is
    // resolved in the repo itself, as on a normal run
    const got = await builds.get(c.home || root, cfg.builds[b])
    if (got.status !== 'ok') return cant(`lane ${lane.name}: ${got.reason}`)
    env['PROOF_BUILD_' + name] = got.dir
    made.push(got)
  }
  // the code under test, built where the lane runs it: a lane never runs a build left from earlier
  if (lane.build) {
    const out = await require('./builds').sh(lane.build.run, cwd, lane.build.timeout, Object.assign({}, process.env, env))
    if (out.code !== 0) return cant(`lane ${lane.name}: its build failed (${out.code === 'timeout' ? 'timed out' : 'exit ' + out.code}): ${require('./manifest').gist(out.output)}`)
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

// The screenshots and recordings a lane's run took: every picture (png) or recording (gif, webm,
// mp4) under shots/<scenario>/<seed>/, named by file
const SHOT = /\.(png|gif|webm|mp4)$/i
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
      for (const f of fs.readdirSync(d).sort()) {
        const m = SHOT.exec(f)
        if (m) out.push(Object.assign({ scenario, seed: Number(seed), name: f.slice(0, -m[0].length), file: path.join(d, f) }, m[1].toLowerCase() === 'png' ? {} : { recording: true }))
      }
    }
  }
  return out
}

module.exports = { ofRule, rulesOn, named, lint, prepare, shots }
