// The command line: help, flags, and output that is pretty for people and plain for machines
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync, execFileSync } = require('child_process')
const style = require('../lib/style')
const manifest = require('../lib/manifest')

const BIN = path.join(__dirname, '..', 'bin.js')
const EXAMPLE = path.join(__dirname, '..', 'examples', 'linking')
const ESC = /\x1b\[/

function proof(args, env = {}) {
  const base = Object.assign({}, process.env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM']) delete base[k]
  const r = spawnSync(process.execPath, [BIN, ...args], { env: Object.assign(base, env), encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

function copyCase(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-cli-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.proof') })
  return dir
}

const COMMANDS = {
  cases: ['--json'],
  run: ['<case>', '--rule', '--seeds', '--mode', '--rebaseline', '--at', '--bug', '--bugs', '--lane', '--fresh', '--json'],
  ci: ['[target]', '--profile', '--e2e', '--base', '--json'],
  prove: ['<case>', '--base', '--strict', '--seeds', '--mode', '--json'],
  bug: ['add', 'save'],
  check: ['<case|contract.md>', '<trace>', '--rule', '--mode', '--json'],
  replay: ['<case>', '<scenario>', '<seed>', '--times', '--at', '--bug', '--lane', '--json'],
  lint: ['<case|feature|contract.md>', '--json'],
  events: ['<trace>', '--type', '--actor', '--grep', '--limit', '--json'],
  step: ['<trace>', '<n>', '--before', '--after', '--json'],
  diff: ['<a>', '<b>', '--causal', '--contract', '--json'],
  hash: ['<trace>', '--contract', '--json'],
  mcp: []
}

test('every command has its own help, with --help and with proof help', (t) => {
  const top = proof(['--help'])
  t.is(top.code, 0)
  for (const name of Object.keys(COMMANDS)) t.ok(new RegExp(`^\\s+${name}\\s+\\S`, 'm').test(top.stdout), name + ' listed')

  for (const [name, wants] of Object.entries(COMMANDS)) {
    const h = proof([name, '--help'])
    t.is(h.code, 0, name)
    t.ok(new RegExp(`proof ${name} `).test(h.stdout), name)
    for (const w of wants) t.ok(h.stdout.includes(w), `${name} --help mentions ${w}`)
    t.is(proof(['help', name]).stdout, h.stdout, `proof help ${name}`)
    t.is(proof([name, '-h']).stdout, h.stdout, `proof ${name} -h`)
  }
  t.is(proof([]).stdout, top.stdout)
})

test('usage mistakes exit 2 with a message on stderr', (t) => {
  const missing = proof(['run'])
  t.is(missing.code, 2)
  t.is(missing.stdout, '')
  t.ok(/missing <case>/.test(missing.stderr))
  t.ok(/usage: proof run \[flags\] <case>/.test(missing.stderr))
  t.ok(/unknown command "nope"/.test(proof(['nope']).stderr))
  t.ok(/unknown flag --bogus/.test(proof(['lint', 'x', '--bogus']).stderr))
  const mode = proof(['run', 'x', '--mode', 'loose'])
  t.is(mode.code, 2)
  t.ok(/--mode is one of strict, causal/.test(mode.stderr))
  t.ok(/--seeds takes a whole number/.test(proof(['run', EXAMPLE, '--seeds', 'many']).stderr))
})

test('--rules is an alias of --rule, and both take ID,ID', (t) => {
  const dir = copyCase(t)
  const ids = (r) => JSON.parse(r.stdout).manifest.rules.map((x) => x.id)
  const plural = proof(['run', dir, '--rules', 'LINK-03', '--json'])
  t.is(plural.code, 0, plural.stderr)
  t.alike(ids(plural), ['LINK-03'])
  t.is(JSON.parse(plural.stdout).baselined, false)
  t.alike(ids(proof(['run', dir, '--rule', 'LINK-02,LINK-03', '--seeds', '1', '--json'])), ['LINK-02', 'LINK-03'])
  t.alike(ids(proof(['run', dir, '--rule', 'LINK-02', '--rules', 'LINK-03', '--seeds', '1', '--json'])), ['LINK-02', 'LINK-03'])
  t.ok(/unknown rule: NOPE-01/.test(proof(['run', dir, '--rules', 'NOPE-01']).stderr))
})

test('--json is never coloured, even when colour is forced', (t) => {
  const dir = copyCase(t)
  for (const args of [['lint', dir, '--json'], ['run', dir, '--seeds', '2', '--json'], ['cases', '--json']]) {
    const r = proof(args, { FORCE_COLOR: '1', COLORTERM: 'truecolor' })
    t.absent(ESC.test(r.stdout), args.join(' '))
    t.execution(() => JSON.parse(r.stdout), args.join(' '))
  }
})

test('human output: coloured only when asked, symbols always', (t) => {
  const dir = copyCase(t)
  // an answer set: LINK-03 answers one of its rules, the other is waived
  fs.writeFileSync(path.join(dir, 'set.md'), '# Contract: demo-set@1\n\n### LINK-03: Feels right\n\n### DEMO-01: Holds at scale\n')
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'proof.json'), 'utf8'))
  fs.writeFileSync(path.join(dir, 'proof.json'), JSON.stringify(Object.assign(config, { rulesets: [{ from: 'set.md', as: 'answer' }] })))
  fs.appendFileSync(path.join(dir, 'contract.md'), '\n## Waivers\n\n- DEMO-01: two peers have no scale\n')
  const piped = proof(['run', dir, '--seeds', '2'])
  t.is(piped.code, 0)
  t.absent(ESC.test(piped.stdout + piped.stderr), 'no colour and no progress line when not a terminal')
  t.ok(/^proof run {2}toy-linking@0 · strict order · sync ×2$/m.test(piped.stdout))
  t.ok(/^ {2}✔ LINK-01 {2,}A dropped connection/m.test(piped.stdout))
  t.ok(/^ {2}answer · demo-set@1\n {2}✔ LINK-03 {2,}A restarted mac asks once/m.test(piped.stdout))
  t.ok(/^ {2}waived\n {2}– DEMO-01 {2,}Holds at scale\n +two peers have no scale/m.test(piped.stdout))
  t.ok(/^3 ✔ met · 1 – waived/m.test(piped.stdout))
  t.ok(/^manifest {2}.*manifest\.md$/m.test(piped.stdout))

  // the bug put back in this copy itself, so the run is compared with the baseline
  execFileSync('git', ['apply', 'bugs/lag.patch'], { cwd: dir })
  const failing = proof(['run', dir, '--seeds', '2'])
  t.is(failing.code, 1)
  t.ok(/✘ LINK-02 {2,}Every message/.test(failing.stdout))
  t.ok(/^ +2 failing: sync seed 1: /m.test(failing.stdout))
  t.ok(/✘ Met in the baseline, not met now: LINK-02 \(not met\)/.test(failing.stdout))

  const forced = proof(['lint', dir], { FORCE_COLOR: '1' })
  t.ok(ESC.test(forced.stdout))
  t.ok(/\x1b\[38;5;43m/.test(forced.stdout), '256-colour teal without COLORTERM')
  t.ok(/\x1b\[38;2;38;215;196m/.test(proof(['lint', dir], { FORCE_COLOR: '1', COLORTERM: 'truecolor' }).stdout))
  t.absent(ESC.test(proof(['lint', dir], { FORCE_COLOR: '1', NO_COLOR: '1' }).stdout), 'NO_COLOR wins')
  t.absent(ESC.test(proof(['lint', dir], { FORCE_COLOR: '0' }).stdout))
})

test('lint styles kinds, warnings and errors', (t) => {
  const dir = copyCase(t)
  const r = proof(['lint', dir])
  t.is(r.code, 0)
  t.ok(/^ {2}LINK-01 {2}check {3}A dropped connection/m.test(r.stdout))
  t.ok(/^! event conn\.opened is declared but no rule uses it$/m.test(r.stdout))
  t.ok(/^✔ no errors · \d+ warnings$/m.test(r.stdout))
  fs.appendFileSync(path.join(dir, 'contract.md'), '\n### LINK-05: nothing proves it\n')
  const bad = proof(['lint', dir])
  t.is(bad.code, 1)
  t.ok(/^✘ LINK-05: no proof kind$/m.test(bad.stdout))
  t.ok(/^✘ 2 errors · 6 warnings$/m.test(bad.stdout))
})

test('a human rule is a gap: not met in run, a lint warning, an error with --strict', (t) => {
  const dir = copyCase(t)
  fs.appendFileSync(path.join(dir, 'contract.md'), '\n### LINK-05: The link feels instant\n- proof: human\n')
  const run = proof(['run', dir, '--seeds', '2'])
  t.is(run.code, 1, 'a gap counts as not met')
  t.ok(/^ {2}○ LINK-05 {2,}The link feels instant\n +no check: write one \(a ```ruby check``` over trace events, a `check: cmd`, or a check on screenshots\/e2e evidence\)$/m.test(run.stdout), run.stdout)
  t.ok(/^3 ✔ met · 1 ○ gap/m.test(run.stdout))
  const md = fs.readFileSync(path.join(dir, '.proof', 'manifest.md'), 'utf8')
  t.ok(/^\| LINK-05 The link feels instant \| 🚧 gap \| no check: write one/m.test(md))
  const json = JSON.parse(proof(['run', dir, '--seeds', '2', '--json']).stdout)
  t.alike(json.manifest.counts, { pass: 3, gap: 1 })
  const lint = proof(['lint', dir])
  t.is(lint.code, 0)
  t.ok(/^ {2}LINK-05 {2}gap {5}The link feels instant/m.test(lint.stdout), lint.stdout)
  t.ok(/^! LINK-05: gap: no check \(proof: human\); write one/m.test(lint.stdout))
  const strict = proof(['lint', dir, '--strict'])
  t.is(strict.code, 1)
  t.ok(/^✘ LINK-05: gap: no check/m.test(strict.stdout))
  // a human rule with a check is checked: only a rule with no check is a gap
  fs.appendFileSync(path.join(dir, 'contract.md'), '- scenario: sync\n\n```ruby check\nexpect msg.sent\n```\n')
  t.is(proof(['run', dir, '--seeds', '2']).code, 0)
})

test('check takes many traces, with flags after them', (t) => {
  const dir = copyCase(t)
  const run = JSON.parse(proof(['run', dir, '--seeds', '2', '--json']).stdout)
  const traces = [1, 2].map((seed) => path.join(run.traces, 'sync', seed + '.ndjson'))
  const r = proof(['check', path.join(dir, 'contract.md'), ...traces, '--rules', 'LINK-02', '--json'])
  t.is(r.code, 0, r.stderr)
  const m = JSON.parse(r.stdout)
  t.is(m.runs, 2)
  t.alike(m.rules.map((x) => [x.id, x.status]), [['LINK-02', 'pass']])
})

test('the manifest shows a GitHub emoji beside each status', (t) => {
  const contract = { name: 'c@0' }
  const results = ['pass', 'fail', 'unproven', 'cant-run', 'gap', 'waived'].map((status, i) => ({ id: `C-0${i + 1}`, title: status, status, runs: 1, seeds: [{}], failures: [{ reason: 'boom' }], unproven: [{ reason: 'maybe' }], reason: 'why' }))
  const md = manifest.markdown(manifest.build({ contract, results, runs: 1, mode: 'strict', runId: 'x' }), { regressed: [], fixed: [] })
  for (const cell of ['✅ met', '❌ not met', '⚠️ unproven', "⛔ can't run", '🚧 gap', '➖ waived']) t.ok(md.includes(`| ${cell} |`), cell)
  t.ok(/✅ 1 met, ❌ 1 not met, ⚠️ 1 unproven, ⛔ 1 can't run, 🚧 1 gap, ➖ 1 waived\n$/.test(md))
})

test('style: colour follows NO_COLOR, FORCE_COLOR and the terminal', (t) => {
  const tty = { isTTY: true, columns: 40 }
  t.is(style.colorEnabled(tty, {}), true)
  t.is(style.colorEnabled({}, {}), false)
  t.is(style.colorEnabled({}, { FORCE_COLOR: '1' }), true)
  t.is(style.colorEnabled(tty, { FORCE_COLOR: '0' }), false)
  t.is(style.colorEnabled(tty, { NO_COLOR: '1' }), false)
  t.is(style.colorEnabled(tty, { TERM: 'dumb' }), false)
  const plain = style.create({ stream: {}, env: {} })
  t.is(plain.status('fail'), '✘')
  t.is(plain.columns, Infinity)
  t.is(style.create({ stream: tty, env: {} }).columns, 40)
  t.is(style.fit('abcdef', 4), 'abc…')
  t.alike(style.wrap('one two three four five', 10, 2), ['one two', 'three fou…'])
})

test('-C works from another folder, and --with finds a feature split across repos', (t) => {
  const contract = (name, rules) => `# Contract: ${name}@0\n\n## Events\n\n| Event | Data |\n|---|---|\n| \`a.x\` | |\n\n## Rules\n\n` + rules.join('\n')
  const rule = (id, extra) => `### ${id}: r\n- proof: determinism\n${extra}- scenario: s\n\n\`\`\`check\nexpect a.x\n\`\`\`\n`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-scope-'))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  const app = path.join(root, 'app')
  const core = path.join(root, 'core')
  fs.mkdirSync(path.join(app, 'proof', 'feat', 'app'), { recursive: true })
  fs.mkdirSync(path.join(core, 'proof', 'feat', 'core'), { recursive: true })
  fs.writeFileSync(path.join(app, 'proof', 'feat', 'requirements.md'), '- **AC1:** one\n- **AC2:** two')
  fs.writeFileSync(path.join(app, 'proof', 'feat', 'app', 'contract.md'), contract('app', [rule('APP-01', '- covers: AC2\n- relies on: core/CORE-01\n')]))
  fs.writeFileSync(path.join(core, 'proof', 'feat', 'core', 'contract.md'), contract('core', [rule('CORE-01', '- covers: AC1\n')]))

  // from the app repo alone, core's part is missing
  const alone = proof(['-C', app, 'lint', 'feat', '--json'])
  t.is(alone.code, 1)
  // --with names the other repo (its proof/ folder is found), -C may come after the command
  const both = proof(['lint', 'feat', '-C', app, '--with', core, '--json'])
  t.is(both.code, 0, both.stderr)
  const out = JSON.parse(both.stdout)
  t.alike(out.parts.map((p) => p.part), ['app', 'core'])

  const missing = proof(['-C', path.join(root, 'nope'), 'lint', 'feat'])
  t.is(missing.code, 2)
  t.ok(/no such folder/.test(missing.stderr))
})
