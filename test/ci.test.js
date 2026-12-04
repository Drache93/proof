// proof ci: profiles, stage order, stopping at the first failure, the report, exit codes
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')
const { runner, ci, variant } = require('../index')
const sandbox = require('../lib/sandbox')
const { linkingRepo, state } = require('./helpers/repo')
const { lanesRepo } = require('./helpers/lanes')

const BIN = path.join(__dirname, '..', 'bin.js')

function proof(cwd, args, env = {}) {
  const e = Object.assign({}, process.env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'GIT_DIR', 'GIT_INDEX_FILE', 'GITHUB_STEP_SUMMARY']) delete e[k]
  const r = spawnSync(process.execPath, [BIN, '-C', cwd, ...args], { env: Object.assign(e, env), encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

function stageLines(stdout) {
  return stdout
    .split('\n')
    .map((l) => /^ {2}(\w+)\s+[✔✘–⊘]/.exec(l))
    .filter(Boolean)
    .map((m) => m[1])
}

test('ci: the example\'s pr profile, every stage in order, one report, appended to the step summary', async (t) => {
  const repo = linkingRepo(t)
  const before = state(repo.root)
  const summary = path.join(repo.root, 'summary.md')
  fs.writeFileSync(summary, 'earlier step\n')
  const r = proof(repo.root, ['ci', 'linking'], { GITHUB_STEP_SUMMARY: summary })
  t.is(r.code, 0, r.stdout + r.stderr)
  t.ok(/^proof ci {2}pr · 1 target · lint → after → before \(HEAD~1\) → bugs → mixed · ≥10 seeds$/m.test(r.stdout), r.stdout)
  t.alike(stageLines(r.stdout), ['lint', 'after', 'before', 'bugs', 'mixed'])
  t.ok(/^ {2}before {2}✔ linking {2}1 new rule not met at HEAD~1 · 3 guards held$/m.test(r.stdout))
  t.ok(/^ {2}bugs {4}✔ linking {2}3 of 3 bugs caught$/m.test(r.stdout))
  t.ok(/^ {2}mixed {3}✔ linking {2}1 ✔ met {2}\(10 scenario runs\)$/m.test(r.stdout))
  t.ok(/^✔ green: 5 stages, 1 target, nothing failed · 6 warnings$/m.test(r.stdout), 'lint warnings are counted')
  t.ok(/^ +! event msg\.resent is declared but no rule uses it$/m.test(r.stdout), 'and listed under the stage')
  const md = fs.readFileSync(path.join(repo.root, '.proof', 'ci', 'report.md'), 'utf8')
  t.ok(/^### Warnings\n\n(- ⚠️ .*\n)*- ⚠️ lint: linking: event msg\.resent is declared but no rule uses it$/m.test(md), 'report.md lists the lint warnings')
  t.ok(/^## proof ci · pr$/m.test(md))
  t.ok(/^✅ \*\*Green\*\*: lint, after, before, bugs, mixed/m.test(md))
  t.ok(/^\| before \(HEAD~1\) \| linking \| ✅ 1 new rule not met at HEAD~1 · 3 guards held \|$/m.test(md))
  t.ok(/^\| renamed-ids \| bugs\/renamed-ids\.patch \| ✅ caught by LINK-04 on mixed \(not met: \d+ failing: compat@mixed seed \d+: /m.test(md), 'a bug only a mixed-version run shows, caught on the mixed lane')
  t.ok(/^#### Before the change \(HEAD~1\)$/m.test(md))
  t.ok(/^#### Bugs it catches$/m.test(md))
  t.ok(/^#### mixed$/m.test(md))
  t.ok(/^Builds: previous = HEAD~1 \([0-9a-f]{12}\)$/m.test(md))
  t.ok(/^\| LINK-04 The last version and this one apply the same messages \| ✅ met \| 10 runs \|$/m.test(md))
  const json = JSON.parse(fs.readFileSync(path.join(repo.root, '.proof', 'ci', 'report.json'), 'utf8'))
  t.is(json.ok, true)
  t.is(json.warnings.filter((w) => w.startsWith('lint: linking: ')).length, 6, 'report.json carries them')
  t.is(json.stages[0].targets[0].warnings.length, 6)
  t.alike(json.stages.map((s) => [s.name, s.status]), [['lint', 'passed'], ['after', 'passed'], ['before', 'passed'], ['bugs', 'passed'], ['mixed', 'passed']])
  t.is(fs.readFileSync(summary, 'utf8'), 'earlier step\n' + md + '\n', 'the report is appended to $GITHUB_STEP_SUMMARY')
  t.alike(state(repo.root).status.split('\n').filter((l) => !l.includes('summary.md')), before.status.split('\n'), 'nothing but the outputs written')
})

test('ci: a bug caught only on the mixed lane: put back, run there with the old build as OLD and the bugged code as HEAD', async (t) => {
  const repo = linkingRepo(t)
  const before = state(repo.root)
  // LINK-04 only on the mixed lane; renamed-ids is caught by it alone
  const r = await ci.ci({ targets: [repo.dir], profile: 'pr' })
  t.is(r.ok, true, r.problems.join('\n'))
  const bugs = r.stages.find((s) => s.name === 'bugs').targets[0].bugs
  const b = bugs.find((x) => x.name === 'renamed-ids')
  t.is(b.status, 'caught')
  t.alike(b.lanes, ['mixed'])
  t.alike(b.by, ['LINK-04'])
  t.alike(b.on, { 'LINK-04': ['mixed'] })
  t.ok(/^LINK-04 on mixed not met: \d+ failing: compat@mixed seed \d+: .*0 matching, expected == 1/.test(b.evidence), b.evidence)
  // before judged LINK-04 at the base on its lane too: a guard, held
  const rows = r.stages.find((s) => s.name === 'before').targets[0].before.rules
  const row = rows.find((x) => x.id === 'LINK-04')
  t.alike([row.lane, row.before, row.after, row.verdict], ['mixed', 'pass', null, 'held'])
  t.alike(state(repo.root), before, 'working tree, index, HEAD and worktrees as they were')
})

test('ci and prove: a bug whose lane can\'t run here is can\'t run, with the reason, not missed', async (t) => {
  const repo = linkingRepo(t)
  // the mixed lane's old build names a ref this clone doesn't have
  const cfg = path.join(repo.dir, 'proof.json')
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'))
  c.builds.previous.ref = 'v9.9.9'
  fs.writeFileSync(cfg, JSON.stringify(c))
  const r = proof(repo.root, ['ci', 'linking'])
  t.is(r.code, 0, r.stdout + r.stderr)
  t.ok(/^ {2}bugs {4}✔ linking {2}2 of 3 bugs caught · 1 can't run$/m.test(r.stdout), r.stdout)
  t.ok(/! bug renamed-ids can't run: LINK-04 can't run on mixed: lane mixed: build previous \(v9\.9\.9\): no commit "v9\.9\.9" here/.test(r.stdout))
  t.ok(/! LINK-04 on mixed can't run before the change \(HEAD~1\): lane mixed: build previous/.test(r.stdout))
  const json = JSON.parse(fs.readFileSync(path.join(repo.root, '.proof', 'ci', 'report.json'), 'utf8'))
  const b = json.stages.find((s) => s.name === 'bugs').targets[0].bugs.find((x) => x.name === 'renamed-ids')
  t.is(b.status, 'cant-run')
  const md = fs.readFileSync(path.join(repo.root, '.proof', 'ci', 'report.md'), 'utf8')
  t.ok(/^\| renamed-ids \| bugs\/renamed-ids\.patch \| ⛔ can't run: LINK-04 can't run on mixed: lane mixed: build previous/m.test(md))
  // prove: a warning, and a failure only with --strict
  const p = proof(repo.root, ['prove', 'linking', '--seeds', '3'])
  t.is(p.code, 0, p.stdout + p.stderr)
  t.ok(/^ {2}⊘ renamed-ids +can't run$/m.test(p.stdout), p.stdout)
  t.ok(/^! bug renamed-ids can't run: LINK-04 can't run on mixed: lane mixed: build previous/m.test(p.stdout))
  t.is(proof(repo.root, ['prove', 'linking', '--seeds', '3', '--strict']).code, 1)
  // a scenario that exits 77 on the lane is can't run too: here the old build has no link.js
  c.builds.previous = { ref: 'HEAD~1', run: 'rm linking/link.js' }
  fs.writeFileSync(cfg, JSON.stringify(c))
  const v = await variant.prove({ kind: 'case', dir: repo.dir }, { seeds: 2 })
  const b77 = v.bugs.find((x) => x.name === 'renamed-ids')
  t.is(b77.status, 'cant-run')
  t.ok(/^LINK-04 can't run on mixed: can't run here \(exit 77\): the old build has no linking\/link\.js$/.test(b77.reason), b77.reason)
  t.is(v.ok, true)
})

test('ci: stops at the first stage that fails, exits 1', async (t) => {
  const repo = linkingRepo(t)
  // the lag bug back in the working tree: after fails
  spawnSync('git', ['apply', '--directory=linking', 'linking/bugs/lag.patch'], { cwd: repo.root })
  const r = proof(repo.root, ['ci', 'linking'])
  t.is(r.code, 1)
  t.alike(stageLines(r.stdout), ['lint', 'after', 'before', 'bugs', 'mixed'])
  t.ok(/^ {2}after {3}✘ linking/m.test(r.stdout))
  t.ok(/✘ LINK-02 is not met on after: \d+ failing: sync seed \d+/.test(r.stdout))
  t.ok(/^ {2}before {2}– skipped: after failed$/m.test(r.stdout))
  t.ok(/^ {2}mixed {3}– skipped: after failed$/m.test(r.stdout))
  t.ok(/^✘ red: 1 problem at after; skipped before, bugs, mixed$/m.test(r.stdout))
  const json = JSON.parse(fs.readFileSync(path.join(repo.root, '.proof', 'ci', 'report.json'), 'utf8'))
  t.is(json.ok, false)
  t.is(json.stopped, 'after')
  const md = fs.readFileSync(path.join(repo.root, '.proof', 'ci', 'report.md'), 'utf8')
  t.ok(/^❌ \*\*Red\*\*: 1 problem, stopped at after/m.test(md))
  t.ok(/^\| bugs \| \| ➖ skipped: after failed \|$/m.test(md))
  t.ok(/^- ❌ after: linking: LINK-02 is not met on after/m.test(md))
})

test('ci: usage and config errors exit 2', (t) => {
  const repo = linkingRepo(t)
  const unknown = proof(repo.root, ['ci', 'linking', '--profile', 'weekly'])
  t.is(unknown.code, 2)
  t.ok(/no ci profile "weekly": the profiles are pr, nightly/.test(unknown.stderr))
  const cfg = path.join(repo.dir, 'proof.json')
  const c = JSON.parse(fs.readFileSync(cfg, 'utf8'))
  c.ci.pr.lanes.push('nowhere')
  fs.writeFileSync(cfg, JSON.stringify(c))
  const lane = proof(repo.root, ['ci', 'linking'])
  t.is(lane.code, 2)
  t.ok(/ci profile pr: no lane "nowhere"/.test(lane.stderr))
  const base = proof(repo.root, ['ci', 'linking', '--profile', 'nightly', '--base', 'nope'])
  t.is(base.code, 0, 'nightly has no before stage, so its base is never needed')
  c.ci.pr.lanes.pop()
  c.ci.pr.base = 'origin/main'
  fs.writeFileSync(cfg, JSON.stringify(c))
  const missing = proof(repo.root, ['ci', 'linking'])
  t.is(missing.code, 2)
  t.ok(/base origin\/main: no such commit in .* \(a shallow clone\? fetch with fetch-depth: 0\)/.test(missing.stderr))
  fs.writeFileSync(cfg, '{ "lanes": { "after": {} } }')
  const bad = proof(repo.root, ['ci', 'linking'])
  t.is(bad.code, 2)
  t.ok(/after is a built-in lane/.test(bad.stderr))
})

test('ci: with no ci config, pr is lint, after, before when there is a base, and bugs', (t) => {
  const repo = linkingRepo(t)
  const cfg = JSON.parse(fs.readFileSync(path.join(repo.dir, 'proof.json'), 'utf8'))
  delete cfg.ci
  fs.writeFileSync(path.join(repo.dir, 'proof.json'), JSON.stringify(cfg))
  const r = proof(repo.root, ['ci', 'linking'])
  t.is(r.code, 0, r.stdout + r.stderr)
  t.alike(stageLines(r.stdout), ['lint', 'after', 'before', 'bugs'])
  t.ok(/^ {2}before {2}– skipped: no base to compare with \(no origin\/HEAD\): give --base <ref>$/m.test(r.stdout))
  const based = proof(repo.root, ['ci', 'linking', '--base', 'HEAD~1'])
  t.is(based.code, 0)
  t.ok(/^ {2}before {2}✔ linking {2}1 new rule not met at HEAD~1/m.test(based.stdout))
})

test('ci: --e2e adds the e2e lanes last; lanes that can\'t run are warnings, not failures; a gap fails its lane; shots in the report', async (t) => {
  const { root } = lanesRepo(t, { ci: { pr: { lanes: ['svc', 'notag', 'skip', 'after', 'lint', 'mixed'] } } })
  runner.configure({ cwd: root })
  t.teardown(() => runner.configure({}))
  t.alike(ci.resolve({}).stages, ['lint', 'after', 'svc', 'notag', 'skip', 'mixed'], 'fixed stages first, then the profile\'s lanes in its order')
  t.alike(ci.resolve({ e2e: true }).stages, ['lint', 'after', 'svc', 'notag', 'skip', 'mixed', 'box', 'boxnone'])
  // no target: every case found
  const r = proof(root, ['ci', '--e2e'])
  // L-08, a human rule on the box lane, is a gap: it fails box, whether or not the lane can run here
  t.is(r.code, 1, r.stdout + r.stderr)
  t.alike(stageLines(r.stdout), ['lint', 'after', 'svc', 'notag', 'skip', 'mixed', 'box', 'boxnone'])
  t.ok(/✘ L-08 is a gap on box: no check: write one/.test(r.stdout), r.stdout)
  t.ok(/^ {2}boxnone\s+– skipped: box failed$/m.test(r.stdout))
  t.ok(/^✘ red: 1 gap at box; skipped boxnone$/m.test(r.stdout))
  t.ok(/^ {2}notag\s+⊘ lanes {2}can't run: lane notag: build gone/m.test(r.stdout))
  t.ok(/^ {2}skip\s+⊘ lanes {2}1 ⊘ can't run/m.test(r.stdout))
  t.ok(/! L-04 can't run on skip: can't run here \(exit 77\): PROOF_BUILD_OLD is not set/.test(r.stdout))
  const md = fs.readFileSync(path.join(root, '.proof', 'ci', 'report.md'), 'utf8')
  t.ok(/^#### box \(e2e\)$/m.test(md))
  t.ok(/^❌ \*\*Red\*\*: 1 gap, stopped at box/m.test(md))
  const json = JSON.parse(fs.readFileSync(path.join(root, '.proof', 'ci', 'report.json'), 'utf8'))
  t.is(json.gaps, 1)
  if (sandbox.available().ok) {
    t.ok(/^ {2}box\s+✘ lanes {2}1 ✔ met · 1 ○ gap/m.test(r.stdout))
    t.ok(/^#### Screenshots$/m.test(md))
    t.ok(/^\| probe@box \| 1 \| login \| !\[login\]\(\.\.\/\.\.\/proof\/lanes\/\.proof\/lanes\/box\/runs\/.+\/login\.png\) \|$/m.test(md))
    t.ok(/^\| L-08 The login screen reads well \| 🚧 gap \| no check: write one .* · shots: \[login\]\(\.\.\/\.\.\/proof\/lanes\/.+\.png\), settings \(not taken\) \|$/m.test(md))
    t.is(json.shots.length, 1)
    t.ok(fs.existsSync(json.shots[0].file))
  } else t.ok(/^ {2}box\s+✘ lanes {2}can't run/m.test(r.stdout))
})

test('ci: a fresh profile pins a failing seed, and the next run of any profile runs it', async (t) => {
  const { root, dir } = lanesRepo(t, { ci: { night: { lanes: ['after'], seeds: 2, fresh: true }, quick: { lanes: ['after'] } } })
  const file = path.join(dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('expect probe {lane: after}', 'expect probe {lane: after}\nnever probe {bad: true}'))
  const env = { PROBE_BAD_FRESH: '1' }
  const quick = proof(root, ['ci', '--profile', 'quick'], env)
  t.is(quick.code, 0, quick.stdout + quick.stderr)
  const night = proof(root, ['ci', '--profile', 'night'], env)
  t.is(night.code, 1)
  t.ok(/^! pinned 2 failing fresh seeds: commit pinned-seeds.json/m.test(night.stdout))
  const json = JSON.parse(fs.readFileSync(path.join(root, '.proof', 'ci', 'report.json'), 'utf8'))
  t.is(json.fresh, true)
  t.is(json.pinned.length, 2)
  const md = fs.readFileSync(path.join(root, '.proof', 'ci', 'report.md'), 'utf8')
  t.ok(/^### Pinned seeds$/m.test(md))
  t.ok(/^Fresh seeds: probe \d+, \d+$/m.test(md))
  t.is(JSON.parse(fs.readFileSync(path.join(dir, 'pinned-seeds.json'), 'utf8')).seeds.length, 2)
  const again = proof(root, ['ci', '--profile', 'quick'], env)
  t.is(again.code, 1, 'the pinned seeds run, and fail, on every profile after')
})

test('ci: a profile\'s maxSeeds caps every rule\'s seeds, and the header says so; a ceiling below the floor is refused', (t) => {
  const repo = linkingRepo(t)
  const file = path.join(repo.dir, 'proof.json')
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'))
  cfg.ci.pr.maxSeeds = 2
  fs.writeFileSync(file, JSON.stringify(cfg))
  let r = proof(repo.root, ['ci', 'linking'])
  t.is(r.code, 2, 'maxSeeds 2 is below seeds 10')
  t.ok(/"maxSeeds" is below "seeds"/.test(r.stderr), r.stderr)
  delete cfg.ci.pr.seeds
  fs.writeFileSync(file, JSON.stringify(cfg))
  repo.git('commit', '-q', '-am', 'A seed ceiling')
  r = proof(repo.root, ['ci', 'linking'])
  t.is(r.code, 0, r.stdout + r.stderr)
  t.ok(/^proof ci {2}pr · 1 target · .* · ≤2 seeds$/m.test(r.stdout), r.stdout.split('\n')[0])
  t.ok(/^ {2}after +✔ linking +3 ✔ met {2}\(2 scenario runs\)$/m.test(r.stdout), 'one scenario, 2 seeds, not 30')
  t.ok(/^ {2}mixed +✔ linking +1 ✔ met {2}\(2 scenario runs\)$/m.test(r.stdout), 'a lane\'s seeds are capped too')
  t.is(JSON.parse(fs.readFileSync(path.join(repo.root, '.proof', 'ci', 'report.json'), 'utf8')).maxSeeds, 2)
})

test('ci: a rule on every scenario runs the after lane without the scenarios a build lane owns', (t) => {
  const repo = linkingRepo(t)
  const file = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('## Bugs', '### LINK-09: Something is sent\n\n- proof: determinism\n- scenario: every scenario\n\n```check\nexpect msg.sent\n```\n\n## Bugs'))
  repo.git('commit', '-q', '-am', 'A rule on every scenario')
  const r = proof(repo.root, ['run', 'linking', '--seeds', '1'])
  t.is(r.code, 0, r.stdout + r.stderr)
  t.ok(/✔ LINK-09/.test(r.stdout))
  t.absent(/compat/.test(r.stdout.split('\n')[0]), 'compat, the mixed lane\'s, isn\'t run on after')
})

test('mcp: proof_ci returns the verdict, stages, problems and the report', async (t) => {
  const repo = linkingRepo(t)
  const child = spawn(process.execPath, [BIN, 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'] })
  t.teardown(() => child.kill())
  const reply = new Promise((resolve) => {
    let buf = ''
    child.stdout.on('data', (d) => {
      buf += d
      for (const line of buf.split('\n').slice(0, -1)) {
        const msg = JSON.parse(line)
        if (msg.id === 2) resolve(msg)
      }
    })
  })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n')
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'proof_ci', arguments: { cwd: repo.root, targets: ['linking'] } } }) + '\n')
  const msg = await reply
  const out = JSON.parse(msg.result.content[0].text)
  t.is(out.ok, true)
  t.is(out.verdict, 'green')
  t.alike(out.stages.map((s) => s.name), ['lint', 'after', 'before', 'bugs', 'mixed'])
  t.is(out.report, path.join(repo.root, '.proof', 'ci', 'report.md'))
  t.alike(out.shots, [])
  t.ok(out.warnings.includes('lint: linking: event msg.resent is declared but no rule uses it'), 'proof_ci returns the lint warnings')
  t.is(out.stages[0].targets[0].warnings.length, 6)
  const { INSTRUCTIONS } = require('../lib/mcp')
  t.ok(/proof_ci\. It is the green that counts/.test(INSTRUCTIONS))
})

test('ci: a gap (a human rule, no check) fails the stage of its lane, counted apart from failures', async (t) => {
  const repo = linkingRepo(t)
  const file = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('## Bugs', '### LINK-05: The link feels instant\n- proof: human\n\n## Bugs'))
  const r = proof(repo.root, ['ci', 'linking'])
  t.is(r.code, 1, r.stdout + r.stderr)
  t.ok(/^ {2}lint {4}✔ linking/m.test(r.stdout), 'lint only warns about a gap')
  t.ok(/^ {2}after {3}✘ linking {2}3 ✔ met · 1 ○ gap/m.test(r.stdout), r.stdout)
  t.ok(/✘ LINK-05 is a gap on after: no check: write one/.test(r.stdout))
  t.ok(/^✘ red: 1 gap at after; skipped before, bugs, mixed$/m.test(r.stdout))
  const md = fs.readFileSync(path.join(repo.root, '.proof', 'ci', 'report.md'), 'utf8')
  t.ok(/^❌ \*\*Red\*\*: 1 gap, stopped at after/m.test(md))
  t.ok(/^\| LINK-05 The link feels instant \| 🚧 gap \| no check: write one/m.test(md))
  // a failure as well: the two are counted apart
  spawnSync('git', ['apply', '--directory=linking', 'linking/bugs/lag.patch'], { cwd: repo.root })
  const both = await ci.ci({ targets: [repo.dir] })
  t.is(both.gaps, 1)
  t.ok(/^\d+ problems?, 1 gap$/.test(ci.redCount(both)), ci.redCount(both))
  // prove fails on it too
  spawnSync('git', ['checkout', '--', 'linking/link.js'], { cwd: repo.root })
  const p = await variant.prove({ kind: 'case', dir: repo.dir }, { seeds: 3 })
  t.is(p.ok, false)
  t.ok(p.failures.some((f) => /^LINK-05 is a gap: no check/.test(f)), p.failures.join('\n'))
})

test('PROOF_BASE: cmd checks and scenarios get the base the run compares against', async (t) => {
  const repo = linkingRepo(t)
  const file = path.join(repo.dir, 'contract.md')
  // a repo rule that records what it was given, and a scenario that does too
  const rule = '### LINK-06: The base is known\n- proof: internals\n- check: cmd `echo "${PROOF_BASE-unset}" > base.txt`\n\n'
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('## Bugs', rule + '## Bugs'))
  const sync = path.join(repo.dir, 'scenarios', 'sync.js')
  fs.writeFileSync(sync, `require('fs').writeFileSync(require('path').join(__dirname, '..', 'scenario-base.txt'), process.env.PROOF_BASE || 'unset')\n` + fs.readFileSync(sync, 'utf8'))
  const seen = () => [fs.readFileSync(path.join(repo.dir, 'base.txt'), 'utf8').trim(), fs.readFileSync(path.join(repo.dir, 'scenario-base.txt'), 'utf8').trim()]
  const prev = process.env.PROOF_BASE
  delete process.env.PROOF_BASE
  t.teardown(() => {
    if (prev !== undefined) process.env.PROOF_BASE = prev
  })

  await runner.run(repo.dir, { seeds: 1 })
  t.alike(seen(), ['unset', 'unset'], 'no base given and no origin/HEAD: unset')
  await runner.run(repo.dir, { seeds: 1, base: 'HEAD~1' })
  t.alike(seen(), ['HEAD~1', 'HEAD~1'], 'the base given')
  repo.git('update-ref', 'refs/remotes/origin/HEAD', repo.git('rev-parse', 'HEAD~1').trim())
  await runner.run(repo.dir, { seeds: 1 })
  t.alike(seen(), ['origin/HEAD', 'origin/HEAD'], 'else origin/HEAD, when the repo has it')
  // ci: --base, else the profile's base
  t.is(proof(repo.root, ['ci', 'linking', '--profile', 'nightly']).code, 0)
  t.alike(seen(), ['origin/HEAD', 'origin/HEAD'])
  proof(repo.root, ['ci', 'linking'])
  t.alike(seen()[0], 'HEAD~1', "the pr profile's base")
  proof(repo.root, ['ci', 'linking', '--base', 'main'])
  t.alike(seen()[0], 'main', '--base wins')
  // prove passes its --base too
  await variant.prove({ kind: 'case', dir: repo.dir }, { seeds: 1, base: 'HEAD~1' })
  t.is(seen()[0], 'HEAD~1')
})
