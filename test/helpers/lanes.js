// A git repo for lane tests. Its history, with marker.txt saying which commit is which:
//
//   one (tag v1.10.0) ── two (tag v1.2.0) ── main-tip (tag v2.0.0, on main)
//                         └── three (tag v1.9.0) ── four (HEAD, branch feature)
//
// so latest-tag:v* from HEAD is v1.10.0 (version order, not date, and v2.0.0 isn't reachable)
// and merge-base:main is two. proof/lanes is a case whose one scenario, probe, records what
// it saw in a `probe` event: its lane, every build's marker, a service, the network and files.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { git } = require('./repo')

const PROBE = `const fs = require('fs')
const path = require('path')
const net = require('net')
const os = require('os')
const env = process.env
if (env.PROBE_SKIP) {
  console.error('PROOF_BUILD_OLD is not set')
  process.exit(77)
}
const s = require(env.PROOF_LIB + '/scenario')()
const connect = (host, port) => new Promise((resolve) => {
  const c = net.connect({ host, port, timeout: 1500 })
  c.on('connect', () => { c.destroy(); resolve('ok') })
  c.on('error', (e) => resolve(e.code || 'error'))
  c.on('timeout', () => { c.destroy(); resolve('timeout') })
})
;(async () => {
  const d = { lane: env.PROOF_LANE || 'after' }
  for (const k of Object.keys(env)) {
    if (!k.startsWith('PROOF_BUILD_')) continue
    const m = path.join(env[k], 'marker.txt')
    d[k.slice(12).toLowerCase()] = fs.existsSync(m) ? fs.readFileSync(m, 'utf8').trim() : 'none'
    if (fs.existsSync(path.join(env[k], 'built.txt'))) d.built = true
  }
  if (env.SVC) d.service = await connect('127.0.0.1', JSON.parse(env.SVC).port)
  if (env.PROBE_NET) {
    d.internet = await connect('1.1.1.1', 443)
    d.ifaces = Object.keys(os.networkInterfaces()).sort().join(',')
  }
  if (env.PROBE_FS) {
    d.homeFresh = env.HOME !== os.userInfo().homedir
    try { fs.writeFileSync(path.join(env.HOME, 'x'), '1'); d.homeWritable = true } catch { d.homeWritable = false }
    try { fs.writeFileSync(path.join(__dirname, '..', 'written.txt'), '1'); d.repoWritable = true } catch { d.repoWritable = false }
    if (env.MOUNTED) d.mounted = fs.readFileSync(path.join(env.MOUNTED, 'data.txt'), 'utf8').trim()
  }
  if (env.PROOF_SHOTS_DIR) fs.writeFileSync(path.join(env.PROOF_SHOTS_DIR, 'login.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  if (env.PROBE_BAD_FRESH && s.seed > 1000) d.bad = true
  s.sim.emit('probe', d)
  s.close()
})()
`

// A service: listens on loopback, says where as its first line, and records its pid
const SERVICE = `const fs = require('fs')
const srv = require('net').createServer((c) => c.end()).listen(0, '127.0.0.1', () => {
  if (process.env.SVC_PIDS) fs.appendFileSync(process.env.SVC_PIDS, process.pid + '\\n')
  if (process.env.SVC_BAD) console.log('starting up')
  else console.log(JSON.stringify({ host: '127.0.0.1', port: srv.address().port }))
})
`

const CONTRACT = `# Contract: lanes@0

## Rules

### L-01: The after lane runs the probe
- proof: determinism
- scenario: probe
- shots: none: a probe draws nothing

\`\`\`ruby check
expect probe {lane: after}
\`\`\`

### L-02: The mixed lane sees each build
- proof: determinism
- lane: mixed
- scenario: probe
- shots: none: a probe draws nothing

\`\`\`ruby check
expect probe {lane: mixed, old: one, base: two, head: four, built: true}
\`\`\`

### L-03: A lane whose build has no tag
- proof: determinism
- lane: notag
- scenario: probe
- shots: none: a probe draws nothing

\`\`\`ruby check
expect probe {}
\`\`\`

### L-04: A scenario that can't run here
- proof: determinism
- lane: skip
- scenario: probe
- shots: none: a probe draws nothing

\`\`\`ruby check
expect probe {}
\`\`\`

### L-05: A service is ready before the scenarios
- proof: determinism
- lane: svc
- scenario: probe
- shots: none: a probe draws nothing

\`\`\`ruby check
expect probe {service: ok}
\`\`\`

### L-06: In the dummy-network sandbox, nothing leaves and loopback works
- proof: determinism
- lane: box
- scenario: probe
- shots: login

\`\`\`ruby check
expect probe {lane: box, service: ok, internet: !ok, ifaces: "d0,lo", homeFresh: true, homeWritable: true, repoWritable: false, mounted: hello}
\`\`\`

### L-07: In the no-network sandbox, there's only loopback
- proof: determinism
- lane: boxnone
- scenario: probe
- shots: none: a probe draws nothing

\`\`\`ruby check
expect probe {internet: !ok, ifaces: lo}
\`\`\`

### L-08: The login screen reads well
- proof: human
- lane: box
- shots: login, settings
`

function lanesRepo(t, { contract = CONTRACT, lanes = {}, ci } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-lanes-')))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  const g = (...args) => git(root, ...args)
  g('init', '-q', '-b', 'main')
  g('config', 'user.name', 'proof test')
  g('config', 'user.email', 'test@example.invalid')
  g('config', 'commit.gpgsign', 'false')
  g('config', 'tag.gpgsign', 'false')
  fs.writeFileSync(path.join(root, '.gitignore'), '.proof/\n')
  const mark = (m, tag) => {
    fs.writeFileSync(path.join(root, 'marker.txt'), m + '\n')
    g('add', '-A')
    g('commit', '-q', '-m', m)
    if (tag) g('tag', tag)
  }
  const dir = path.join(root, 'proof', 'lanes')
  fs.mkdirSync(path.join(dir, 'scenarios'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'scenarios', 'probe.js'), PROBE)
  fs.writeFileSync(path.join(root, 'svc.js'), SERVICE)
  fs.writeFileSync(path.join(dir, 'contract.md'), contract)
  const mounted = path.join(root, 'cache')
  fs.mkdirSync(mounted)
  fs.writeFileSync(path.join(mounted, 'data.txt'), 'hello\n')
  const config = {
    command: 'node scenarios/{scenario}.js',
    builds: {
      old: { ref: 'latest-tag:v*', run: 'echo built > built.txt' },
      base: { ref: 'merge-base:main' },
      gone: { ref: 'latest-tag:nope-*' }
    },
    services: { echo: { run: 'node svc.js', env: 'SVC' } },
    lanes: Object.assign(
      {
        mixed: { builds: { OLD: 'old', BASE: 'base' }, scenarios: 'pro*' },
        notag: { builds: { OLD: 'gone' } },
        skip: { env: { PROBE_SKIP: '1' } },
        svc: { services: ['echo'] },
        box: { sandbox: { network: 'dummy' }, services: ['echo'], shots: true, env: { PROBE_NET: '1', PROBE_FS: '1' }, mounts: [{ from: '../../cache', env: 'MOUNTED' }] },
        boxnone: { sandbox: { network: 'none' }, env: { PROBE_NET: '1' } }
      },
      lanes
    )
  }
  if (ci) config.ci = ci
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify(config, null, 2))
  mark('one', 'v1.10.0')
  mark('two', 'v1.2.0')
  g('checkout', '-q', '-b', 'feature')
  mark('three', 'v1.9.0')
  g('checkout', '-q', 'main')
  mark('main-tip', 'v2.0.0')
  g('checkout', '-q', 'feature')
  mark('four')
  return { root, dir, git: g }
}

module.exports = { lanesRepo, CONTRACT }
