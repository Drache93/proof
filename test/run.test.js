// End to end: the toy linking case, fixed and with each bug put back
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { runner, variant } = require('../index')
const { linkingRepo } = require('./helpers/repo')

const EXAMPLE = path.join(__dirname, '..', 'examples', 'linking')

function copyCase(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-case-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.proof') })
  return dir
}

function status(m) {
  return Object.fromEntries(m.rules.filter((r) => r.status !== 'waived').map((r) => [r.id, r.status]))
}

test('fixed: met; the first run becomes the baseline', async (t) => {
  const dir = copyCase(t)
  const r = await runner.run(dir, { seeds: 10 })
  t.alike(status(r.manifest), { 'LINK-01': 'pass', 'LINK-02': 'pass', 'LINK-03': 'pass' })
  t.is(r.baselined, true)
  t.ok(fs.existsSync(path.join(dir, '.proof', 'manifest.md')))

  // A bug put back afterwards is reported as a regression against the baseline
  execFileSync('git', ['apply', 'bugs/lag.patch'], { cwd: dir })
  const bad = await runner.run(dir, { seeds: 10 })
  t.is(bad.manifest.rules.find((x) => x.id === 'LINK-02').status, 'fail')
  t.alike(bad.manifest.regressed.map((x) => x.id), ['LINK-02'])
  t.ok(/Met in the baseline, not met now/.test(bad.markdown))
  t.is(bad.baselined, false)
})

test('a bug variant runs apart from the manifest and the baseline', async (t) => {
  const { dir } = linkingRepo(t)
  const first = await runner.run(dir, { seeds: 5 })
  const baseline = fs.readFileSync(path.join(dir, '.proof', 'baseline.json'), 'utf8')
  const lag = (await runner.loadCase(dir)).contract.bugs.find((b) => b.name === 'lag')
  const r = await variant.runVariant([{ dir }], { bug: lag }, { seeds: 5 })
  t.is(r.status, 'ran')
  const m = r.runs[0].result.manifest
  t.is(m.variant, 'bug-lag')
  t.is(m.rules.find((x) => x.id === 'LINK-02').status, 'fail')
  t.alike(m.regressed, [], 'a variant is never compared with the baseline')
  t.ok(r.runs[0].result.files.md.startsWith(path.join(dir, '.proof', 'variants', 'bug-lag') + path.sep))
  t.ok(r.runs[0].result.traces.startsWith(path.join(dir, '.proof', 'variants', 'bug-lag', 'runs')))
  t.is(fs.readFileSync(path.join(dir, '.proof', 'baseline.json'), 'utf8'), baseline)
  t.is(fs.readFileSync(path.join(dir, '.proof', 'manifest.md'), 'utf8'), first.markdown)
  t.alike(variant.verdict(lag, r), { status: 'caught', by: ['LINK-02'], met: [], evidence: variant.verdict(lag, r).evidence })
})

test('the crash on a dropped connection is caught with its error', async (t) => {
  const { dir } = linkingRepo(t)
  const bug = runner.loadCase(dir).contract.bugs.find((b) => b.name === 'no-error-listener')
  const r = await variant.runVariant([{ dir }], { bug }, { seeds: 5, rules: ['LINK-01'] })
  const rule = r.runs[0].result.manifest.rules[0]
  t.is(rule.status, 'fail')
  t.ok(/Connection reset by peer/.test(rule.failures[0].reason))
})

test('a seed replays to the same trace, with a bug put back too', async (t) => {
  const { dir } = linkingRepo(t)
  const bug = runner.loadCase(dir).contract.bugs.find((b) => b.name === 'lag')
  const r = await variant.replayVariant(dir, { bug }, 'sync', 3, { times: 3 })
  t.is(r.distinctStrict, 1)
  t.is(r.runs[0].crashed, null)
  t.is(r.variant, 'bug-lag')
  t.ok(r.runs[0].file.startsWith(path.join(dir, '.proof', 'variants', 'bug-lag', 'replays')))
  t.ok(fs.existsSync(r.runs[0].file), 'the trace outlives the scratch checkout')
})

test('a missing scenario is cant-run, not pass', async (t) => {
  const dir = copyCase(t)
  fs.rmSync(path.join(dir, 'scenarios', 'sync.js'))
  const r = await runner.run(dir)
  t.is(r.manifest.rules[0].status, 'cant-run')
  t.ok(/scenario not run: sync/.test(r.manifest.rules[0].reason))
})

test('a scenario that hangs is stopped and fails', async (t) => {
  const dir = copyCase(t)
  fs.writeFileSync(path.join(dir, 'scenarios', 'sync.js'), 'setInterval(() => {}, 1000)\n')
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ command: 'node scenarios/{scenario}.js', timeout: 500 }))
  const r = await runner.run(dir, { seeds: 1, rules: ['LINK-02'] })
  t.is(r.manifest.rules[0].status, 'fail')
  t.ok(/timed out/.test(r.manifest.rules[0].failures[0].reason))
})

test('a scenario whose trace stops growing is stuck: stopped long before its timeout, naming its last event', async (t) => {
  const dir = copyCase(t)
  // one event, then nothing: a wait on a peer that never shows
  fs.writeFileSync(path.join(dir, 'scenarios', 'sync.js'), "require('fs').writeFileSync(process.env.PROOF_TRACE, JSON.stringify({ v: 1, actor: 'phone', lseq: 0, type: 'msg.sent', data: { id: 'm1' } }) + '\\n')\nsetInterval(() => {}, 1000)\n")
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ command: 'node scenarios/{scenario}.js', timeout: 60000, idle: 300 }))
  const started = Date.now()
  const r = await runner.run(dir, { seeds: 1, rules: ['LINK-02'] })
  t.ok(Date.now() - started < 10000, 'stopped at its idle window, not its 60 s timeout')
  t.is(r.manifest.rules[0].status, 'fail')
  t.ok(/stuck: no trace event for 0.3 s after msg.sent from phone/.test(r.manifest.rules[0].failures[0].reason), r.manifest.rules[0].failures[0].reason)
  // no event at all: stuck after twice the window, as it starts
  fs.writeFileSync(path.join(dir, 'scenarios', 'sync.js'), 'setInterval(() => {}, 1000)\n')
  const none = await runner.run(dir, { seeds: 1, rules: ['LINK-02'] })
  t.ok(/stuck: no trace event in its first 0.6 s/.test(none.manifest.rules[0].failures[0].reason), none.manifest.rules[0].failures[0].reason)
  // idle false: only the timeout stops it
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ command: 'node scenarios/{scenario}.js', timeout: 1500, idle: false }))
  const off = await runner.run(dir, { seeds: 1, rules: ['LINK-02'] })
  t.ok(/timed out after 1500 ms/.test(off.manifest.rules[0].failures[0].reason), off.manifest.rules[0].failures[0].reason)
})

test('a run over the slow budget is named, slowest first; under it, nothing', async (t) => {
  const dir = copyCase(t)
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ command: 'node scenarios/{scenario}.js', slow: 1 }))
  const r = await runner.run(dir, { seeds: 2, rules: ['LINK-02'] })
  t.is(r.manifest.slow.budget, 1)
  t.is(r.manifest.slow.runs.length, 2)
  t.ok(r.manifest.slow.runs[0].ms >= r.manifest.slow.runs[1].ms)
  t.is(r.manifest.slow.runs[0].scenario, 'sync')
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ command: 'node scenarios/{scenario}.js' }))
  t.absent((await runner.run(dir, { seeds: 2, rules: ['LINK-02'] })).manifest.slow)
})

test('a check: cmd has its own time limit, apart from a scenario run, and says it timed out', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-cmd-'))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'contract.md'), '# Contract: cmd@0\n\n## Rules\n\n### CMD-01: slow suite\n\n- proof: determinism\n- check: cmd `sleep 1`\n')
  fs.writeFileSync(path.join(root, 'proof.json'), JSON.stringify({ timeout: 100 }))
  t.is((await runner.run(root, {})).manifest.rules[0].status, 'pass', 'a scenario timeout of 100 ms leaves a 1 s check alone')
  fs.writeFileSync(path.join(root, 'proof.json'), JSON.stringify({ checkTimeout: 200 }))
  const r = await runner.run(root, {})
  t.is(r.manifest.rules[0].status, 'fail')
  t.ok(/`sleep 1` timed out after 200 ms/.test(r.manifest.rules[0].failures[0].reason), r.manifest.rules[0].failures[0].reason)
})

test('a scenario in any runtime writes NDJSON to PROOF_TRACE; {scenarios} finds it whatever the cwd', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-sh-'))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, 'proof', 'shell')
  fs.mkdirSync(path.join(dir, 'scenarios'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'contract.md'), '# Contract: shell@0\n\n## Rules\n\n### SH-01: sent, then applied\n\n- proof: determinism\n- scenario: plain\n\n```check\nmsg.sent {id: $i} before msg.applied {id: $i}\nonce msg.applied\n```\n')
  // the command runs in cwd (the root, two folders up); scenarios is relative to proof.json
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ command: 'sh "{scenarios}/{scenario}.sh"', cwd: '../..', scenarios: 'scenarios' }))
  // no seq, no data on one line: both optional; the seed isn't used, so seeds stays 1
  fs.writeFileSync(path.join(dir, 'scenarios', 'plain.sh'), 'printf \'%s\\n\' \'{"v":1,"actor":"phone","lseq":0,"type":"msg.sent","data":{"id":"m1"}}\' \'{"v":1,"actor":"mac","lseq":0,"type":"msg.applied","data":{"id":"m1"},"cause":[["phone",0]]}\' > "$PROOF_TRACE"\n')
  const r = await runner.run(dir, {})
  t.alike(status(r.manifest), { 'SH-01': 'pass' }, JSON.stringify(r.manifest.rules[0].reason || ''))
  t.is(r.manifest.runs, 1)
})

test('a failing check: cmd keeps all its output in a log the failure names, where the reason has its gist', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-cmd-'))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  const many = 'for i in $(seq 1 400); do echo line $i; done; echo boom >&2; exit 3'
  fs.writeFileSync(path.join(root, 'contract.md'), '# Contract: cmd@0\n\n## Rules\n\n### CMD-01: noisy\n\n- proof: determinism\n- check: cmd `' + many + '`\n')
  const r = await runner.run(root, {})
  const reason = r.manifest.rules[0].failures[0].reason
  const log = reason.match(/\(all of it: (\S+)\)$/)
  t.ok(log, reason)
  t.absent(path.isAbsolute(log[1]), 'named relative to the contract, so a published report holds no local path')
  const text = fs.readFileSync(path.join(root, log[1]), 'utf8')
  t.ok(text.includes('line 1\n') && text.includes('line 400\n') && text.includes('boom'), 'every line, stdout and stderr')
})
