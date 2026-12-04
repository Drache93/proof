// End to end: the toy linking case, fixed and with each bug put back
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { runner } = require('../index')

const EXAMPLE = path.join(__dirname, '..', 'examples', 'linking')

function copyCase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-case-'))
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

test('fixed: met; the first run becomes the baseline', async () => {
  const dir = copyCase()
  const r = await withBug('', () => runner.run(dir, { seeds: 10 }))
  assert.deepStrictEqual(status(r.manifest), { 'LINK-01': 'pass', 'LINK-02': 'pass', 'LINK-03': 'human' })
  assert.strictEqual(r.baselined, true)
  assert.ok(fs.existsSync(path.join(dir, '.proof', 'manifest.md')))

  // A bug put back afterwards is reported as a regression against the baseline
  const bad = await withBug('lag', () => runner.run(dir, { seeds: 10 }))
  assert.strictEqual(bad.manifest.rules.find((x) => x.id === 'LINK-02').status, 'fail')
  assert.deepStrictEqual(
    bad.manifest.regressed.map((x) => x.id),
    ['LINK-02']
  )
  assert.match(bad.markdown, /Met in the baseline, not met now/)
  assert.strictEqual(bad.baselined, false)
})

test('the crash on a dropped connection is caught with its error', async () => {
  const dir = copyCase()
  const r = await withBug('no-error-listener', () => runner.run(dir, { seeds: 5, rules: ['LINK-01'] }))
  const rule = r.manifest.rules[0]
  assert.strictEqual(rule.status, 'fail')
  assert.match(rule.failures[0].reason, /Connection reset by peer/)
  // A partial run never becomes the baseline
  assert.strictEqual(r.baselined, false)
})

test('a seed replays to the same trace', async () => {
  const dir = copyCase()
  const r = await withBug('lag', () => runner.replay(dir, 'sync', 3, { times: 3 }))
  assert.strictEqual(r.distinctStrict, 1)
  assert.strictEqual(r.runs[0].crashed, null)
})

test('a missing scenario is cant-run, not pass', async () => {
  const dir = copyCase()
  fs.rmSync(path.join(dir, 'scenarios', 'sync.js'))
  const r = await runner.run(dir)
  assert.strictEqual(r.manifest.rules[0].status, 'cant-run')
  assert.match(r.manifest.rules[0].reason, /scenario not run: sync/)
})

test('a scenario that hangs is stopped and fails', async () => {
  const dir = copyCase()
  fs.writeFileSync(path.join(dir, 'scenarios', 'sync.js'), 'setInterval(() => {}, 1000)\n')
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify({ command: 'node scenarios/{scenario}.js', timeout: 500 }))
  const r = await runner.run(dir, { seeds: 1, rules: ['LINK-02'] })
  assert.strictEqual(r.manifest.rules[0].status, 'fail')
  assert.match(r.manifest.rules[0].failures[0].reason, /timed out/)
})
