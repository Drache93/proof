// The repo's run config beyond one part: builds, lanes, services and ci profiles.
//
// Read from every proof.json from a folder up to the repo root, like rule sets: outermost
// first, a name defined again further in replaces the outer one. Paths are relative to the
// config file that names them, and `~/` is the home folder.
//
//   "builds":   { "<name>": { "ref": "<ref> | merge-base:<ref> | latest-tag:<glob>", "run": "<cmd>", "timeout": ms } }
//   "lanes":    { "<name>": { "builds": { "<NAME>": "<build>" }, "scenarios": "<glob>" | [..],
//                             "command", "cwd", "timeout", "idle", "slow", "seeds", "parallel", "env": {..},
//                             "services": [..], "sandbox": { "network", "writable", "home" },
//                             "mounts": [{ "from", "env", "ro", "to" }], "shots": true, "e2e": true,
//                             "build": "<cmd>" | { "run", "timeout" }, "before": false } }
//   "services": { "<name>": { "run": "<cmd>", "ready": "json", "env": "<VAR>", "cwd", "timeout": ms } }
//   "ci":       { "<profile>": { "lanes": [..], "base": "<ref>", "seeds": n, "maxSeeds": n, "fresh": true, "e2e": true } }
const fs = require('fs')
const os = require('os')
const path = require('path')

// Lanes every part has: after is the code as it is; before and bugs run every rule, on its
// own lanes, against other code (proof prove's variants)
const BUILTIN = ['after', 'before', 'bugs']
const NETWORKS = ['none', 'dummy', 'host']
const NAME = /^[A-Za-z][\w.-]*$/

class ConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConfigError'
  }
}

function expand(p, base) {
  if (p === '~' || p.startsWith('~/')) return path.join(os.homedir(), p.slice(1))
  return path.resolve(base, p)
}

// Every proof.json from dir up to the folder holding .git (or the filesystem root), outermost first
function chain(dir) {
  const out = []
  let d = path.resolve(dir)
  for (;;) {
    const f = path.join(d, 'proof.json')
    if (fs.existsSync(f)) out.unshift(f)
    if (fs.existsSync(path.join(d, '.git')) || path.dirname(d) === d) return out
    d = path.dirname(d)
  }
}

function read(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new ConfigError(`${file}: ${err.message}`)
  }
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function envName(name) {
  return String(name).toUpperCase().replace(/[^A-Z0-9_]/g, '_')
}

function build(name, raw, file) {
  const where = `${file}: build "${name}"`
  if (name === 'head') throw new ConfigError(`${where}: "head" is the code as it is, and can't be redefined`)
  if (!isObject(raw) || typeof raw.ref !== 'string' || !raw.ref) throw new ConfigError(`${where} needs "ref": a commit, merge-base:<ref> or latest-tag:<glob>`)
  if (raw.run !== undefined && typeof raw.run !== 'string') throw new ConfigError(`${where}: "run" is a command`)
  return { name, ref: raw.ref, run: raw.run || null, timeout: raw.timeout || 600000, config: file, dir: path.dirname(file) }
}

function service(name, raw, file) {
  const where = `${file}: service "${name}"`
  if (!isObject(raw) || typeof raw.run !== 'string' || !raw.run) throw new ConfigError(`${where} needs "run": the command that starts it`)
  const ready = raw.ready || 'json'
  if (ready !== 'json') throw new ConfigError(`${where}: "ready" is "json" (its first line of output is JSON once it is ready)`)
  if (raw.env !== undefined && (typeof raw.env !== 'string' || !/^[A-Za-z_]\w*$/.test(raw.env))) throw new ConfigError(`${where}: "env" is the name of an environment variable`)
  return { name, run: raw.run, ready, env: raw.env || null, cwd: raw.cwd ? expand(raw.cwd, path.dirname(file)) : null, timeout: raw.timeout || 30000, config: file, dir: path.dirname(file) }
}

function lane(name, raw, file) {
  const where = `${file}: lane "${name}"`
  if (BUILTIN.includes(name)) throw new ConfigError(`${where}: ${name} is a built-in lane and can't be redefined`)
  if (name === 'lint') throw new ConfigError(`${where}: "lint" is a ci stage, not a lane name`)
  if (!NAME.test(name)) throw new ConfigError(`${where}: a lane name is letters, digits, ".", "_" and "-"`)
  if (!isObject(raw)) throw new ConfigError(`${where} must be an object`)
  const dir = path.dirname(file)
  const l = { name, config: file, dir, builds: {}, services: [], mounts: [], env: {}, sandbox: null, shots: !!raw.shots, e2e: !!raw.e2e }
  if (raw.builds !== undefined) {
    if (!isObject(raw.builds)) throw new ConfigError(`${where}: "builds" maps an env name to a build: { "OLD": "release" }`)
    for (const [k, v] of Object.entries(raw.builds)) {
      if (typeof v !== 'string') throw new ConfigError(`${where}: build ${k} must name a build`)
      l.builds[envName(k)] = v
    }
  }
  if (raw.scenarios !== undefined) {
    const s = raw.scenarios
    if (!(typeof s === 'string' || (Array.isArray(s) && s.every((x) => typeof x === 'string')))) throw new ConfigError(`${where}: "scenarios" is a glob or a list of names`)
    l.scenarios = s
  }
  for (const k of ['command', 'cwd']) {
    if (raw[k] !== undefined && typeof raw[k] !== 'string') throw new ConfigError(`${where}: "${k}" is a string`)
  }
  for (const k of ['timeout', 'seeds', 'parallel']) {
    if (raw[k] !== undefined && !(Number.isInteger(raw[k]) && raw[k] > 0)) throw new ConfigError(`${where}: "${k}" is a whole number`)
  }
  // the code under test built before the lane runs: in the checkout the lane runs (HEAD, or the
  // scratch checkout of before or a bug), outside any sandbox, once per run
  if (raw.build !== undefined) {
    const b = typeof raw.build === 'string' ? { run: raw.build } : raw.build
    if (!isObject(b) || typeof b.run !== 'string' || (b.timeout !== undefined && !(Number.isInteger(b.timeout) && b.timeout > 0))) throw new ConfigError(`${where}: "build" is a command, or { "run": "<cmd>", "timeout": ms }`)
    l.build = { run: b.run, timeout: b.timeout || 20 * 60 * 1000 }
  }
  // false: the lane isn't run before the change (an e2e whose harness and test are new with it)
  if (raw.before !== undefined && typeof raw.before !== 'boolean') throw new ConfigError(`${where}: "before" is true or false`)
  l.before = raw.before !== false
  l.command = raw.command || null
  l.cwd = raw.cwd ? expand(raw.cwd, dir) : null
  l.timeout = raw.timeout || null
  // ms without a trace event before a run is stuck; false turns it off for the lane
  if (raw.idle !== undefined && raw.idle !== false && !(Number.isInteger(raw.idle) && raw.idle > 0)) throw new ConfigError(`${where}: "idle" is a whole number of ms, or false`)
  if (raw.idle !== undefined) l.idle = raw.idle
  if (raw.slow !== undefined && raw.slow !== false && !(Number.isInteger(raw.slow) && raw.slow > 0)) throw new ConfigError(`${where}: "slow" is a whole number of ms, or false`)
  if (raw.slow !== undefined) l.slow = raw.slow
  l.seeds = raw.seeds || null
  l.parallel = raw.parallel || null
  if (raw.env !== undefined) {
    if (!isObject(raw.env)) throw new ConfigError(`${where}: "env" maps names to values`)
    for (const [k, v] of Object.entries(raw.env)) l.env[k] = String(v)
  }
  if (raw.services !== undefined) {
    if (!Array.isArray(raw.services) || !raw.services.every((x) => typeof x === 'string')) throw new ConfigError(`${where}: "services" is a list of service names`)
    l.services = raw.services
  }
  if (raw.sandbox !== undefined && raw.sandbox !== false) {
    const s = raw.sandbox === true ? {} : raw.sandbox
    if (!isObject(s)) throw new ConfigError(`${where}: "sandbox" is an object: { "network": "none" | "dummy" | "host", "writable": [..], "home": "fresh" }`)
    const network = s.network || 'none'
    if (!NETWORKS.includes(network)) throw new ConfigError(`${where}: sandbox network is one of ${NETWORKS.join(', ')}`)
    if (s.writable !== undefined && !(Array.isArray(s.writable) && s.writable.every((x) => typeof x === 'string'))) throw new ConfigError(`${where}: sandbox "writable" is a list of paths`)
    if (s.home !== undefined && s.home !== 'fresh') throw new ConfigError(`${where}: sandbox "home" is "fresh"`)
    l.sandbox = { network, writable: (s.writable || []).map((p) => expand(p, dir)), home: s.home || 'fresh' }
  }
  if (raw.mounts !== undefined) {
    if (!Array.isArray(raw.mounts)) throw new ConfigError(`${where}: "mounts" is a list`)
    for (const m of raw.mounts) {
      if (!isObject(m) || typeof m.from !== 'string' || typeof m.env !== 'string' || !/^[A-Za-z_]\w*$/.test(m.env)) throw new ConfigError(`${where}: a mount is { "from": "<host folder>", "env": "<VAR>", "ro": true }`)
      const from = expand(m.from, dir)
      l.mounts.push({ from, to: m.to ? expand(m.to, dir) : from, env: m.env, ro: m.ro !== false })
    }
  }
  return l
}

function profile(name, raw, file) {
  const where = `${file}: ci profile "${name}"`
  if (!isObject(raw)) throw new ConfigError(`${where} must be an object`)
  if (raw.lanes !== undefined && !(Array.isArray(raw.lanes) && raw.lanes.every((x) => typeof x === 'string'))) throw new ConfigError(`${where}: "lanes" is a list of stages: lint, after, before, bugs or a lane`)
  if (raw.seeds !== undefined && !(Number.isInteger(raw.seeds) && raw.seeds > 0)) throw new ConfigError(`${where}: "seeds" is a whole number`)
  if (raw.maxSeeds !== undefined && !(Number.isInteger(raw.maxSeeds) && raw.maxSeeds > 0)) throw new ConfigError(`${where}: "maxSeeds" is a whole number`)
  if (raw.seeds && raw.maxSeeds && raw.maxSeeds < raw.seeds) throw new ConfigError(`${where}: "maxSeeds" is below "seeds"`)
  if (raw.base !== undefined && typeof raw.base !== 'string') throw new ConfigError(`${where}: "base" is a ref`)
  return { name, lanes: raw.lanes || ['lint', 'after', 'before', 'bugs'], base: raw.base || null, seeds: raw.seeds || null, maxSeeds: raw.maxSeeds || null, fresh: !!raw.fresh, e2e: !!raw.e2e, config: file }
}

// The merged config for a folder: { builds, lanes, services, ci, files }
function load(dir) {
  const out = { builds: {}, lanes: {}, services: {}, ci: {}, files: chain(dir) }
  for (const file of out.files) {
    const raw = read(file)
    for (const [key, make] of [['builds', build], ['lanes', lane], ['services', service], ['ci', profile]]) {
      if (raw[key] === undefined) continue
      if (!isObject(raw[key])) throw new ConfigError(`${file}: "${key}" must be an object of named entries`)
      for (const [name, v] of Object.entries(raw[key])) out[key][name] = make(name, v, file)
    }
  }
  // what a lane names must exist
  for (const l of Object.values(out.lanes)) {
    for (const [k, b] of Object.entries(l.builds)) if (b !== 'head' && !out.builds[b]) throw new ConfigError(`${l.config}: lane "${l.name}": build ${k} is "${b}", which isn't under "builds"`)
    for (const s of l.services) if (!out.services[s]) throw new ConfigError(`${l.config}: lane "${l.name}": service "${s}" isn't under "services"`)
  }
  return out
}

// Does a lane run this scenario? A glob (* and ?) or a list of names; no "scenarios" runs every one
function runs(l, scenario) {
  if (!l || l.scenarios === undefined) return true
  if (Array.isArray(l.scenarios)) return l.scenarios.includes(scenario)
  const re = new RegExp('^' + l.scenarios.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
  return re.test(scenario)
}

// A lane people look at, or that needs a machine set up for it: run by proof ci --e2e
function isE2e(l) {
  return !!(l && (l.e2e || l.shots || l.sandbox))
}

module.exports = { load, chain, runs, isE2e, envName, expand, BUILTIN, ConfigError }
