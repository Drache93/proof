// The command line: help, flags, and output that is pretty for people and plain for machines
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const style = require('../lib/style')
const manifest = require('../lib/manifest')

const BIN = path.join(__dirname, '..', 'bin.js')
const EXAMPLE = path.join(__dirname, '..', 'examples', 'linking')
const ESC = /\x1b\[/

function proof(args, env = {}) {
  const base = Object.assign({}, process.env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'LINK_BUG']) delete base[k]
  const r = spawnSync(process.execPath, [BIN, ...args], { env: Object.assign(base, env), encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

function copyCase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-cli-'))
  fs.cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.proof') })
  return dir
}

const COMMANDS = {
  cases: ['--json'],
  run: ['<case>', '--rule', '--seeds', '--mode', '--rebaseline', '--json'],
  check: ['<case|contract.md>', '<trace>', '--rule', '--mode', '--json'],
  replay: ['<case>', '<scenario>', '<seed>', '--times', '--json'],
  lint: ['<case|feature|contract.md>', '--json'],
  events: ['<trace>', '--type', '--actor', '--grep', '--limit', '--json'],
  step: ['<trace>', '<n>', '--before', '--after', '--json'],
  diff: ['<a>', '<b>', '--causal', '--contract', '--json'],
  hash: ['<trace>', '--contract', '--json'],
  mcp: []
}

test('every command has its own help, with --help and with proof help', () => {
  const top = proof(['--help'])
  assert.strictEqual(top.code, 0)
  for (const name of Object.keys(COMMANDS)) assert.match(top.stdout, new RegExp(`^\\s+${name}\\s+\\S`, 'm'), name + ' listed')

  for (const [name, wants] of Object.entries(COMMANDS)) {
    const h = proof([name, '--help'])
    assert.strictEqual(h.code, 0, name)
    assert.match(h.stdout, new RegExp(`proof ${name} `), name)
    for (const w of wants) assert.ok(h.stdout.includes(w), `${name} --help mentions ${w}`)
    assert.strictEqual(proof(['help', name]).stdout, h.stdout, `proof help ${name}`)
    assert.strictEqual(proof([name, '-h']).stdout, h.stdout, `proof ${name} -h`)
  }
  assert.strictEqual(proof([]).stdout, top.stdout)
})

test('usage mistakes exit 2 with a message on stderr', () => {
  const missing = proof(['run'])
  assert.strictEqual(missing.code, 2)
  assert.strictEqual(missing.stdout, '')
  assert.match(missing.stderr, /missing <case>/)
  assert.match(missing.stderr, /usage: proof run \[flags\] <case>/)
  assert.match(proof(['nope']).stderr, /unknown command "nope"/)
  assert.match(proof(['lint', 'x', '--bogus']).stderr, /unknown flag --bogus/)
  const mode = proof(['run', 'x', '--mode', 'loose'])
  assert.strictEqual(mode.code, 2)
  assert.match(mode.stderr, /--mode is one of strict, causal/)
  assert.match(proof(['run', EXAMPLE, '--seeds', 'many']).stderr, /--seeds takes a whole number/)
})

test('--rules is an alias of --rule, and both take ID,ID', () => {
  const dir = copyCase()
  const ids = (r) => JSON.parse(r.stdout).manifest.rules.map((x) => x.id)
  const plural = proof(['run', dir, '--rules', 'LINK-03', '--json'])
  assert.strictEqual(plural.code, 0, plural.stderr)
  assert.deepStrictEqual(ids(plural), ['LINK-03'])
  assert.strictEqual(JSON.parse(plural.stdout).baselined, false)
  assert.deepStrictEqual(ids(proof(['run', dir, '--rule', 'LINK-02,LINK-03', '--seeds', '1', '--json'])), ['LINK-02', 'LINK-03'])
  assert.deepStrictEqual(ids(proof(['run', dir, '--rule', 'LINK-02', '--rules', 'LINK-03', '--seeds', '1', '--json'])), ['LINK-02', 'LINK-03'])
  assert.match(proof(['run', dir, '--rules', 'NOPE-01']).stderr, /unknown rule: NOPE-01/)
})

test('--json is never coloured, even when colour is forced', () => {
  const dir = copyCase()
  for (const args of [['lint', dir, '--json'], ['run', dir, '--seeds', '2', '--json'], ['cases', '--json']]) {
    const r = proof(args, { FORCE_COLOR: '1', COLORTERM: 'truecolor' })
    assert.doesNotMatch(r.stdout, ESC, args.join(' '))
    assert.doesNotThrow(() => JSON.parse(r.stdout), args.join(' '))
  }
})

test('human output: coloured only when asked, symbols always', () => {
  const dir = copyCase()
  // an answer set: LINK-03 answers one of its rules, the other is waived
  fs.writeFileSync(path.join(dir, 'set.md'), '# Contract: demo-set@1\n\n### LINK-03: Feels right\n\n### DEMO-01: Holds at scale\n')
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'proof.json'), 'utf8'))
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify(Object.assign(config, { rulesets: [{ from: 'set.md', as: 'answer' }] })))
  fs.appendFileSync(path.join(dir, 'contract.md'), '\n## Waivers\n\n- DEMO-01: two peers have no scale\n')
  const piped = proof(['run', dir, '--seeds', '2'])
  assert.strictEqual(piped.code, 0)
  assert.doesNotMatch(piped.stdout + piped.stderr, ESC, 'no colour and no progress line when not a terminal')
  assert.match(piped.stdout, /^proof run {2}toy-linking@0 · strict order · sync ×2$/m)
  assert.match(piped.stdout, /^ {2}✔ LINK-01 {2,}A dropped connection/m)
  assert.match(piped.stdout, /^ {2}◉ LINK-03 {2,}The link feels instant/m)
  assert.match(piped.stdout, /^ {2}answer · demo-set@1\n {2}◉ LINK-03/m)
  assert.match(piped.stdout, /^ {2}waived\n {2}– DEMO-01 {2,}Holds at scale\n +two peers have no scale/m)
  assert.match(piped.stdout, /^2 ✔ met · 1 ◉ human · 1 – waived/m)
  assert.match(piped.stdout, /^manifest {2}.*manifest\.md$/m)

  const failing = proof(['run', dir, '--seeds', '2'], { LINK_BUG: 'lag' })
  assert.strictEqual(failing.code, 1)
  assert.match(failing.stdout, /✘ LINK-02 {2,}Every message/)
  assert.match(failing.stdout, /^ +2 failing: sync seed 1: /m)
  assert.match(failing.stdout, /✘ Met in the baseline, not met now: LINK-02 \(not met\)/)

  const forced = proof(['lint', dir], { FORCE_COLOR: '1' })
  assert.match(forced.stdout, ESC)
  assert.match(forced.stdout, /\x1b\[38;5;43m/, '256-colour teal without COLORTERM')
  assert.match(proof(['lint', dir], { FORCE_COLOR: '1', COLORTERM: 'truecolor' }).stdout, /\x1b\[38;2;38;215;196m/)
  assert.doesNotMatch(proof(['lint', dir], { FORCE_COLOR: '1', NO_COLOR: '1' }).stdout, ESC, 'NO_COLOR wins')
  assert.doesNotMatch(proof(['lint', dir], { FORCE_COLOR: '0' }).stdout, ESC)
})

test('lint styles kinds, warnings and errors', () => {
  const dir = copyCase()
  const r = proof(['lint', dir])
  assert.strictEqual(r.code, 0)
  assert.match(r.stdout, /^ {2}LINK-01 {2}check {3}A dropped connection/m)
  assert.match(r.stdout, /^! event conn\.opened is declared but no rule uses it$/m)
  assert.match(r.stdout, /^✔ no errors · \d+ warnings$/m)
  fs.appendFileSync(path.join(dir, 'contract.md'), '\n### LINK-04: nothing proves it\n')
  const bad = proof(['lint', dir])
  assert.strictEqual(bad.code, 1)
  assert.match(bad.stdout, /^✘ LINK-04: no proof kind$/m)
  assert.match(bad.stdout, /^✘ 2 errors · 5 warnings$/m)
})

test('check takes many traces, with flags after them', () => {
  const dir = copyCase()
  const run = JSON.parse(proof(['run', dir, '--seeds', '2', '--json']).stdout)
  const traces = [1, 2].map((seed) => path.join(run.traces, 'sync', seed + '.ndjson'))
  const r = proof(['check', path.join(dir, 'contract.md'), ...traces, '--rules', 'LINK-02', '--json'])
  assert.strictEqual(r.code, 0, r.stderr)
  const m = JSON.parse(r.stdout)
  assert.strictEqual(m.runs, 2)
  assert.deepStrictEqual(m.rules.map((x) => [x.id, x.status]), [['LINK-02', 'pass']])
})

test('the manifest shows a GitHub emoji beside each status', () => {
  const contract = { name: 'c@0' }
  const results = ['pass', 'fail', 'unproven', 'cant-run', 'human', 'waived'].map((status, i) => ({ id: `C-0${i + 1}`, title: status, status, runs: 1, seeds: [{}], failures: [{ reason: 'boom' }], unproven: [{ reason: 'maybe' }], reason: 'why' }))
  const md = manifest.markdown(manifest.build({ contract, results, runs: 1, mode: 'strict', runId: 'x' }), { regressed: [], fixed: [] })
  for (const cell of ['✅ met', '❌ not met', '⚠️ unproven', "⛔ can't run", '👀 human', '➖ waived']) assert.ok(md.includes(`| ${cell} |`), cell)
  assert.match(md, /✅ 1 met, ❌ 1 not met, ⚠️ 1 unproven, ⛔ 1 can't run, 👀 1 human, ➖ 1 waived\n$/)
})

test('style: colour follows NO_COLOR, FORCE_COLOR and the terminal', () => {
  const tty = { isTTY: true, columns: 40 }
  assert.strictEqual(style.colorEnabled(tty, {}), true)
  assert.strictEqual(style.colorEnabled({}, {}), false)
  assert.strictEqual(style.colorEnabled({}, { FORCE_COLOR: '1' }), true)
  assert.strictEqual(style.colorEnabled(tty, { FORCE_COLOR: '0' }), false)
  assert.strictEqual(style.colorEnabled(tty, { NO_COLOR: '1' }), false)
  assert.strictEqual(style.colorEnabled(tty, { TERM: 'dumb' }), false)
  const plain = style.create({ stream: {}, env: {} })
  assert.strictEqual(plain.status('fail'), '✘')
  assert.strictEqual(plain.columns, Infinity)
  assert.strictEqual(style.create({ stream: tty, env: {} }).columns, 40)
  assert.strictEqual(style.fit('abcdef', 4), 'abc…')
  assert.deepStrictEqual(style.wrap('one two three four five', 10, 2), ['one two', 'three fou…'])
})
