// Lanes and builds: rules name the lane they're judged on; a lane's builds, services,
// sandbox and screenshots; exit 77; fresh and pinned seeds
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { runner, loadContract, lintContract, lanes, config, variant } = require('../index')
const builds = require('../lib/builds')
const sandbox = require('../lib/sandbox')
const services = require('../lib/services')
const { lanesRepo, CONTRACT } = require('./helpers/lanes')
const { state } = require('./helpers/repo')

const BIN = path.join(__dirname, '..', 'bin.js')

function proof(cwd, args, env = {}) {
  const e = Object.assign({}, process.env, env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'GIT_DIR', 'GIT_INDEX_FILE', 'GITHUB_STEP_SUMMARY']) if (!(k in env)) delete e[k]
  const r = spawnSync(process.execPath, [BIN, '-C', cwd, ...args], { env: e, encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

function scratch() {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('proof-variant-'))
}

const statuses = (m) => Object.fromEntries(m.rules.map((r) => [r.id, r.status]))
const probe = (r) => r.events.find((e) => e.type === 'probe')

test('builds: a ref, merge-base:<ref> and latest-tag:<glob> (version order, reachable from HEAD)', (t) => {
  const { root, git } = lanesRepo(t)
  const sha = (ref) => git('rev-parse', ref + '^{commit}').trim()
  t.is(builds.resolve(root, 'merge-base:main').sha, sha('feature~2'))
  t.is(builds.resolve(root, 'latest-tag:v*').sha, sha('v1.10.0'))
  t.is(builds.resolve(root, 'latest-tag:v*').label, 'v1.10.0', 'v1.10.0 over v1.9.0 and v1.2.0; v2.0.0 is on main only')
  t.is(builds.resolve(root, 'v1.9.0').sha, sha('v1.9.0'))
  t.ok(/no tag matches nope-\* reachable from HEAD/.test(builds.resolve(root, 'latest-tag:nope-*').reason))
  t.ok(/no commit "nowhere"/.test(builds.resolve(root, 'merge-base:nowhere').reason))
})

test('a lane passes each build as PROOF_BUILD_<NAME>, runs its build command once, and cleans up', async (t) => {
  const { root, dir } = lanesRepo(t)
  const before = state(root)
  const left = scratch()
  const r = await runner.run(dir, { lane: 'mixed' })
  t.alike(statuses(r.manifest), { 'L-02': 'pass' }, 'only the rules on the mixed lane')
  t.is(r.manifest.lane, 'mixed')
  t.alike(r.manifest.builds.map((b) => [b.name, b.label]), [['old', 'v1.10.0'], ['base', 'merge-base of HEAD and main']])
  t.ok(r.files.md.startsWith(path.join(dir, '.proof', 'lanes', 'mixed') + path.sep), 'a lane writes under .proof/lanes/<lane>/')
  t.ok(/lane mixed · builds old \(v1\.10\.0\)/.test(r.markdown))
  t.alike(state(root), before, 'the working tree as it was')
  t.alike(scratch(), left, 'the build checkouts are removed')
  // the after lane: the rules with no lane field, and nothing else
  const a = await runner.run(dir, {})
  t.alike(statuses(a.manifest), { 'L-01': 'pass' })
  t.ok(a.files.md.startsWith(path.join(dir, '.proof', 'manifest.md')))
})

test('a lane whose build can\'t be made: its rules can\'t run, with the reason; not failed', async (t) => {
  const { root, dir } = lanesRepo(t)
  const r = await runner.run(dir, { lane: 'notag' })
  const rule = r.manifest.rules[0]
  t.is(rule.status, 'cant-run')
  t.ok(rule.skipped)
  t.ok(/build gone \(latest-tag:nope-\*\): no tag matches nope-\*/.test(rule.reason))
  t.is(r.manifest.runs, 0)
  const cli = proof(root, ['run', 'lanes', '--lane', 'notag'])
  t.is(cli.code, 0, 'can\'t run is not a failure')
  t.ok(/lane notag can't run: lane notag: build gone/.test(cli.stdout))
})

test('a scenario that exits 77 can\'t run here; its reason is the evidence', async (t) => {
  const { dir } = lanesRepo(t)
  const r = await runner.run(dir, { lane: 'skip' })
  t.is(r.manifest.rules[0].status, 'cant-run')
  t.is(r.manifest.rules[0].reason, "can't run here (exit 77): PROOF_BUILD_OLD is not set")
  const rep = await runner.replay(dir, 'probe@skip', 1)
  t.is(rep.lane, 'skip')
  t.is(rep.runs[0].skipped, 'PROOF_BUILD_OLD is not set')
})

test('services: started before the lane, ready on a JSON line, handed over as env, stopped after', async (t) => {
  const { root, dir } = lanesRepo(t)
  const pids = path.join(root, 'pids.txt')
  process.env.SVC_PIDS = pids
  t.teardown(() => delete process.env.SVC_PIDS)
  const r = await runner.run(dir, { lane: 'svc' })
  t.is(r.manifest.rules[0].status, 'pass', JSON.stringify(r.manifest.rules[0]))
  const pid = Number(fs.readFileSync(pids, 'utf8').trim())
  t.exception(() => process.kill(pid, 0), 'the service is gone after the lane')
  // a service whose first line isn't JSON never becomes ready: the lane can't run
  process.env.SVC_BAD = '1'
  t.teardown(() => delete process.env.SVC_BAD)
  const bad = await runner.run(dir, { lane: 'svc' })
  t.is(bad.manifest.rules[0].status, 'cant-run')
  t.ok(/service echo \(`node svc.js`\) printed "starting up" first, which isn't JSON/.test(bad.manifest.rules[0].reason))
  const pid2 = Number(fs.readFileSync(pids, 'utf8').trim().split('\n').pop())
  t.exception(() => process.kill(pid2, 0), 'and it is stopped')
})

test('services.start: a service that exits before it is ready, or takes too long', async (t) => {
  await t.exception(services.start({ name: 'x', run: 'exit 3', timeout: 5000 }, { cwd: os.tmpdir() }), /exited with 3 before it was ready/)
  await t.exception(services.start({ name: 'y', run: 'sleep 5', timeout: 300 }, { cwd: os.tmpdir() }), /wasn't ready within 300 ms/)
  const s = await services.start({ name: 'z', run: 'echo \'{"a":1}\'; sleep 30', env: 'Z', timeout: 5000 }, { cwd: os.tmpdir() })
  t.alike(s.env, { Z: '{"a":1}' })
  await s.stop()
})

const box = sandbox.available()

test('sandbox, dummy network: the internet is unreachable, loopback and the service work, d0 is up, HOME is fresh, the repo is read-only', { skip: !box.ok }, async (t) => {
  const { dir } = lanesRepo(t)
  const r = await runner.run(dir, { lane: 'box' })
  const rule = r.manifest.rules.find((x) => x.id === 'L-06')
  t.is(rule.status, 'pass', JSON.stringify(rule))
  const ev = probe({ events: require('../lib/traces').read(path.join(r.traces, 'probe', '1.ndjson')) })
  t.is(ev.data.internet, 'ENETUNREACH', 'a TCP connect to 1.1.1.1:443 fails')
  t.is(ev.data.service, 'ok', 'the service on loopback, in the same sandbox, answers')
  t.is(ev.data.ifaces, 'd0,lo', 'a dummy interface besides loopback, so "am I online" says yes')
  t.is(fs.existsSync(path.join(dir, 'written.txt')), false)
  // screenshots: listed in the manifest, and the shot a rule names is linked next to it
  t.alike(r.manifest.shots.map((s) => [s.scenario, s.seed, s.name]), [['probe', 1, 'login']])
  t.ok(fs.existsSync(r.manifest.shots[0].file))
  t.ok(/^\| L-06 .*\[login\]\(runs\/[^)]+\/shots\/probe\/1\/login\.png\) \|$/m.test(r.markdown))
  t.ok(/^\| L-08 .* 🚧 gap \| no check: write one .* · shots: \[login\]\([^)]+\), settings \(not taken\) \|$/m.test(r.markdown), 'a gap still links the shots its check would judge')
  t.ok(/^### Screenshots$/m.test(r.markdown))
  t.ok(/^\| probe \| 1 \| login \| !\[login\]\(runs\/.+\/login\.png\) \|$/m.test(r.markdown))
})

test('sandbox, no network: only loopback', { skip: !box.ok }, async (t) => {
  const { dir } = lanesRepo(t)
  const r = await runner.run(dir, { lane: 'boxnone' })
  t.is(r.manifest.rules[0].status, 'pass', JSON.stringify(r.manifest.rules[0]))
})

test('sandbox missing: a sandboxed lane can\'t run, with why', { skip: box.ok }, async (t) => {
  const { dir } = lanesRepo(t)
  const r = await runner.run(dir, { lane: 'boxnone' })
  t.is(r.manifest.rules[0].status, 'cant-run')
  t.ok(r.manifest.rules[0].reason.includes(box.reason))
})

test('lint: unknown lanes, before and bugs as a lane, a scenario the lane doesn\'t run, shots with no shots lane', (t) => {
  const { dir } = lanesRepo(t)
  t.alike(lintContract(loadContract(path.join(dir, 'contract.md'))).errors, [])
  const bad = CONTRACT.replace('- lane: notag', '- lane: nowhere').replace('- lane: skip', '- lane: before').replace('- lane: mixed\n- scenario: probe', '- lane: mixed\n- scenario: other').replace('- lane: svc\n- scenario: probe\n- shots: none: a probe draws nothing', '- lane: svc\n- scenario: probe\n- shots: x')
  fs.writeFileSync(path.join(dir, 'contract.md'), bad)
  const errors = lintContract(loadContract(path.join(dir, 'contract.md'))).errors
  t.ok(errors.some((e) => /^L-03: lane nowhere isn't defined \(lanes: after, mixed, notag, skip, svc, box, boxnone\)/.test(e)), errors.join('\n'))
  t.ok(errors.some((e) => /^L-04: lane before isn't a lane a rule names/.test(e)))
  t.ok(errors.some((e) => /^L-02: scenario other isn't run by lane mixed \(its scenarios: pro\*\)/.test(e)))
  t.ok(errors.some((e) => /^L-05: names shots \(x\), but none of its lanes takes screenshots/.test(e)))
  // a bug caught by a rule on a config lane is fine (it runs there); one on a lane that isn't defined is the rule's error
  const bugs = '\n## Bugs\n\n| Bug | From | Caught by |\n|---|---|---|\n| mixed-only | fix 0123456789ab | L-02 |\n| nowhere | fix 0123456789ab | L-03 |\n'
  fs.writeFileSync(path.join(dir, 'contract.md'), CONTRACT.replace('- lane: notag', '- lane: nowhere') + bugs)
  const l = lintContract(loadContract(path.join(dir, 'contract.md')))
  t.absent(l.warnings.some((w) => /mixed-only/.test(w) && /lane/.test(w)), 'no warning that bugs run the after lane only')
  t.ok(l.errors.some((e) => /^L-03: lane nowhere isn't defined/.test(e)))
  // a config error is a lint error
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ lanes: { x: { builds: { OLD: 'missing' } } } }))
  t.ok(lintContract(loadContract(path.join(dir, 'contract.md'))).errors.some((e) => /lane "x": build OLD is "missing", which isn't under "builds"/.test(e)))
})

test('config: lanes are checked, merged outermost first, and a lane picks its scenarios', (t) => {
  const { root, dir } = lanesRepo(t)
  fs.writeFileSync(path.join(root, 'proof', 'proof.json'), JSON.stringify({ lanes: { mixed: { scenarios: ['nope'] }, outer: { seeds: 2 } } }))
  const cfg = config.load(dir)
  t.alike(Object.keys(cfg.lanes).sort(), ['box', 'boxnone', 'mixed', 'notag', 'outer', 'skip', 'svc'])
  t.is(cfg.lanes.mixed.scenarios, 'pro*', 'the part\'s own lane replaces the repo\'s')
  t.ok(config.runs(cfg.lanes.mixed, 'probe'))
  t.absent(config.runs(cfg.lanes.mixed, 'other'))
  t.ok(config.isE2e(cfg.lanes.box))
  t.absent(config.isE2e(cfg.lanes.mixed))
  for (const [lanesValue, re] of [
    [{ after: {} }, /after is a built-in lane/],
    [{ x: { sandbox: { network: 'wifi' } } }, /sandbox network is one of none, dummy, host/],
    [{ x: { services: ['nope'] } }, /service "nope" isn't under "services"/]
  ]) {
    fs.writeFileSync(path.join(root, 'proof', 'proof.json'), JSON.stringify({ lanes: lanesValue }))
    t.exception(() => config.load(dir), re)
  }
})

test('a variant on a config lane: HEAD is the scratch checkout, every other build is the repo\'s own', async (t) => {
  const { root, dir, git } = lanesRepo(t)
  // a build one commit back from the repo's HEAD, and a lane that gets it
  const cfg = path.join(dir, 'proof.json')
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'))
  c.builds.prev = { ref: 'HEAD~1' }
  c.lanes.mixed.builds = { OLD: 'old', PREV: 'prev' }
  fs.writeFileSync(cfg, JSON.stringify(c, null, 2))
  fs.writeFileSync(path.join(root, 'marker.txt'), 'five\n')
  git('commit', '-q', '-am', 'five')
  const fix = git('rev-parse', 'HEAD').trim()
  const before = state(root)
  const probes = (ran) => {
    const traces = ran.runs[0].result.traces
    const file = path.join(traces, 'probe', '1.ndjson')
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === 'probe').data
  }
  // a bug: the reverse of "five", so HEAD's marker says four again
  const bug = { name: 'back', from: 'fix ' + fix, caughtBy: ['L-02'], source: { kind: 'fix', sha: fix } }
  const b = await variant.runVariant([{ dir, rules: ['L-02'], lane: 'mixed' }], { bug }, { seeds: 1 })
  t.is(b.status, 'ran', b.reason)
  t.is(b.runs[0].lane, 'mixed')
  t.alike(probes(b), { lane: 'mixed', head: 'four', old: 'one', prev: 'four', built: true }, 'HEAD is the bugged checkout; the builds are as configured')
  t.ok(b.runs[0].result.files.md.startsWith(path.join(dir, '.proof', 'variants', 'bug-back', 'lanes', 'mixed') + path.sep))
  // before: HEAD is the base's checkout, and HEAD~1 is still the repo's HEAD~1 (four), not the base's (three)
  const a = await variant.runVariant([{ dir, rules: ['L-02'], lane: 'mixed' }], { at: 'HEAD~2' }, { seeds: 1 })
  t.alike(probes(a), { lane: 'mixed', head: 'three', old: 'one', prev: 'four', built: true })
  t.alike(state(root), before, 'the working tree as it was')
})

test('--rule picks a rule on another lane: an error naming its lane', async (t) => {
  const { dir } = lanesRepo(t)
  await t.exception(runner.run(dir, { rules: ['L-02'] }), /L-02 isn't on lane after \(its lanes: mixed\)/)
  t.alike(lanes.named(loadContract(path.join(dir, 'contract.md')).rules), ['after', 'mixed', 'notag', 'skip', 'svc', 'box', 'boxnone'], 'before and bugs run each rule on its own lanes')
})

test('fresh seeds: a failing one is pinned, and every later run runs it', async (t) => {
  const { dir } = lanesRepo(t, { contract: CONTRACT.replace('expect probe {lane: after}', 'expect probe {lane: after}\nnever probe {bad: true}') })
  process.env.PROBE_BAD_FRESH = '1'
  t.teardown(() => delete process.env.PROBE_BAD_FRESH)
  const ok = await runner.run(dir, { seeds: 3 })
  t.is(ok.manifest.rules[0].status, 'pass', 'seeds 1..3 are fine')
  const r = await runner.run(dir, { seeds: 3, fresh: true })
  t.is(r.manifest.rules[0].status, 'fail')
  t.is(r.manifest.fresh.probe.length, 3)
  t.ok(r.manifest.fresh.probe.every((s) => s > 1000))
  const pinned = JSON.parse(fs.readFileSync(path.join(dir, 'pinned-seeds.json'), 'utf8')).seeds
  t.alike(pinned.map((p) => [p.lane, p.scenario, p.rule]), [['after', 'probe', 'L-01'], ['after', 'probe', 'L-01'], ['after', 'probe', 'L-01']])
  t.alike(pinned.map((p) => p.seed).sort(), [...r.manifest.fresh.probe].sort())
  // an ordinary run, seeds 1..3, runs the pinned seeds too, and fails on them
  const again = await runner.run(dir, { seeds: 3 })
  t.is(again.manifest.runs, 6)
  t.is(again.manifest.rules[0].status, 'fail')
  t.alike(again.manifest.pinned.map((p) => p.seed).sort(), pinned.map((p) => p.seed).sort())
  t.ok(again.manifest.rules[0].seeds.every((s) => s.seed > 1000))
})

const PICS = `# Contract: pics@0

## Rules

### P-01: The login screen shows
- proof: determinism
- lane: pics
- scenario: probe
- shots: login

\`\`\`ruby check
expect probe {lane: pics}
\`\`\`

### P-02: The settings screen shows
- proof: determinism
- lane: pics
- scenario: probe
- shots: login, settings

\`\`\`ruby check
expect probe {lane: pics}
\`\`\`

### P-03: The probe is quiet
- proof: determinism
- lane: pics
- scenario: probe
- shots: none: the probe's quiet is in its events, not on a screen

\`\`\`ruby check
expect probe {lane: pics}
\`\`\`
`

test('shots: a lane that takes them needs every rule to name its shots or say why none; a shot not taken fails its rule', async (t) => {
  const { dir } = lanesRepo(t, { contract: PICS, lanes: { pics: { shots: true } } })
  t.alike(lintContract(loadContract(path.join(dir, 'contract.md'))).errors.filter((e) => /^P-/.test(e)), [])
  // silence is an error
  fs.writeFileSync(path.join(dir, 'contract.md'), PICS.replace("- shots: none: the probe's quiet is in its events, not on a screen\n", ''))
  t.ok(lintContract(loadContract(path.join(dir, 'contract.md'))).errors.some((e) => /^P-03: lanes box, pics take screenshots, and this rule names none/.test(e)))
  // none needs a why
  fs.writeFileSync(path.join(dir, 'contract.md'), PICS.replace(": the probe's quiet is in its events, not on a screen", ''))
  t.exception(() => loadContract(path.join(dir, 'contract.md')), /P-03 shots: none needs a reason/)
  fs.writeFileSync(path.join(dir, 'contract.md'), PICS)
  const r = await runner.run(dir, { lane: 'pics' })
  const by = Object.fromEntries(r.manifest.rules.map((x) => [x.id, x]))
  t.is(by['P-01'].status, 'pass')
  t.is(by['P-02'].status, 'fail')
  t.is(require('../lib/manifest').evidence(by['P-02']), 'shot settings not taken: the run never showed it')
  t.is(by['P-03'].status, 'pass')
  t.is(by['P-03'].noShots, "the probe's quiet is in its events, not on a screen")
})

test('shots: recordings (gif, webm, mp4) are collected with the pictures', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-shots-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  const d = path.join(dir, 'shots', 'flow', '1')
  fs.mkdirSync(d, { recursive: true })
  for (const f of ['a.png', 'flow.gif', 'flow.webm', 'notes.txt']) fs.writeFileSync(path.join(d, f), 'x')
  t.alike(lanes.shots(dir).map((x) => [x.name, !!x.recording]), [['a', false], ['flow', true], ['flow', true]])
})

const BUILT = `# Contract: built@0

## Rules

### B-01: The lane runs on what it built
- proof: determinism
- lane: built
- scenario: probe

\`\`\`ruby check
expect probe {lane: built}
\`\`\`

### B-02: A lane whose build fails
- proof: determinism
- lane: broken
- scenario: probe

\`\`\`ruby check
expect probe {}
\`\`\`
`

test('build: a lane builds the code under test where it runs it, first; a failed build is can\'t run, with its error', async (t) => {
  const { root, dir } = lanesRepo(t, {
    contract: BUILT,
    lanes: {
      built: { build: 'echo made > made.txt' },
      broken: { build: { run: 'echo "warming up"; echo "error: no compiler here" >&2; exit 3', timeout: 60000 } }
    }
  })
  const ok = await runner.run(dir, { lane: 'built' })
  t.is(ok.manifest.rules.find((r) => r.id === 'B-01').status, 'pass')
  t.is(fs.readFileSync(path.join(root, 'proof', 'lanes', 'made.txt'), 'utf8').trim(), 'made', 'built in the lane\'s cwd')
  const bad = await runner.run(dir, { lane: 'broken' })
  const r = bad.manifest.rules.find((x) => x.id === 'B-02')
  t.is(r.status, 'cant-run')
  t.is(r.reason, 'lane broken: its build failed (exit 3): error: no compiler here')
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ command: 'node scenarios/{scenario}.js', lanes: { x: { build: { run: 1 } } } }))
  t.exception(() => config.load(dir), /"build" is a command, or \{ "run": "<cmd>", "timeout": ms \}/)
})

test('before: false: a lane that isn\'t run before the change; a rule only on it says so', async (t) => {
  const contract = BUILT.replace('- lane: broken', '- lane: built, later').replace('- lane: built\n', '- lane: later\n')
  const { dir } = lanesRepo(t, { contract, lanes: { built: {}, later: { before: false } } })
  const parts = [{ dir, name: null, contract: loadContract(path.join(dir, 'contract.md')) }]
  const b = await variant.runBefore(parts, 'HEAD~1', new Map())
  const of = (id) => b.rules.filter((r) => r.id === id)
  t.alike(of('B-01').map((r) => [r.verdict, r.lane]), [['not-run', 'later']], 'only on the lane: says it runs on the change only')
  t.absent(of('B-02').some((r) => r.lane === 'later'), 'on another lane too: judged there, not marked')
})
