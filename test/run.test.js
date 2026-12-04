// End to end: the toy linking case, fixed and with each bug put back
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { runner } = require('../index')

const EXAMPLE = path.join(__dirname, '..', 'examples', 'linking')

function copyCase(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-case-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.proof') })
  return dir
}

async function withBug(bug, fn) {
  const before = process.env.LINK_BUG
  if (bug) process.env.LINK_BUG = bug
  else delete process.env.LINK_BUG
  try {
    return await fn()
  } finally {
    if (before === undefined) delete process.env.LINK_BUG
    else process.env.LINK_BUG = before
  }
}

function status(m) {
  return Object.fromEntries(m.rules.filter((r) => r.status !== 'waived').map((r) => [r.id, r.status]))
}

test('fixed: met; the first run becomes the baseline', async (t) => {
  const dir = copyCase(t)
  const r = await withBug('', () => runner.run(dir, { seeds: 10 }))
  t.alike(status(r.manifest), { 'LINK-01': 'pass', 'LINK-02': 'pass', 'LINK-03': 'human' })
  t.is(r.baselined, true)
  t.ok(fs.existsSync(path.join(dir, '.proof', 'manifest.md')))

  // A bug put back afterwards is reported as a regression against the baseline
  const bad = await withBug('lag', () => runner.run(dir, { seeds: 10 }))
  t.is(bad.manifest.rules.find((x) => x.id === 'LINK-02').status, 'fail')
  t.alike(bad.manifest.regressed.map((x) => x.id), ['LINK-02'])
  t.ok(/Met in the baseline, not met now/.test(bad.markdown))
  t.is(bad.baselined, false)
})

test('the crash on a dropped connection is caught with its error', async (t) => {
  const dir = copyCase(t)
  const r = await withBug('no-error-listener', () => runner.run(dir, { seeds: 5, rules: ['LINK-01'] }))
  const rule = r.manifest.rules[0]
  t.is(rule.status, 'fail')
  t.ok(/Connection reset by peer/.test(rule.failures[0].reason))
  // A partial run never becomes the baseline
  t.is(r.baselined, false)
})

test('a seed replays to the same trace', async (t) => {
  const dir = copyCase(t)
  const r = await withBug('lag', () => runner.replay(dir, 'sync', 3, { times: 3 }))
  t.is(r.distinctStrict, 1)
  t.is(r.runs[0].crashed, null)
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
