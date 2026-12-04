const test = require('brittle')
const { parseContract, checkRule } = require('../index')

const CONTRACT = `# Contract: t@0

## Events

| Event | Data |
|---|---|
| \`a.x\` | \`id\` |
| \`b.x\` | \`id\`, \`key\` (volatile) |
| \`c.x\` | |

## Rules

### T-01: anchored
- proof: determinism
- scenario: s1
- seeds: 3

\`\`\`ruby check
forall a.x {id: $i}:
  once b.x {id: $i}
\`\`\`

### T-02: never on a silent event
- proof: internals
- scenario: s1

\`\`\`check
never c.x
\`\`\`

### T-03: judgement
- proof: human

### T-04: everywhere
- proof: determinism
- scenario: every scenario

\`\`\`check
count b.x <= 5
\`\`\`
`

function traceOf(scenario, seed, rows) {
  return { scenario, seed, file: `${scenario}/${seed}`, events: rows.map(([actor, type, data], seq) => ({ v: 1, seq, actor, lseq: seq, type, data })) }
}

test('reads rules, fields, fences and the events table', (t) => {
  const c = parseContract(CONTRACT)
  t.is(c.name, 't@0')
  t.alike(c.rules.map((r) => r.id), ['T-01', 'T-02', 'T-03', 'T-04'])
  t.is(c.rules[0].seeds, 3)
  t.ok(c.rules[0].ast)
  t.ok(c.rules[1].ast)
  t.is(c.rules[2].human, true)
  t.is(c.rules[3].scenarios, '*')
  t.alike(c.events.volatile.get('b.x'), ['key'])
})

test('a rule using an undeclared event is refused', (t) => {
  t.exception(() => parseContract(CONTRACT.replace('once b.x', 'once z.x')), /"z.x", which isn't in the Events table/)
})

test('bad check syntax names the rule and line', (t) => {
  t.exception(() => parseContract(CONTRACT.replace('once b.x {id: $i}', 'once b.x {id $i}')), /T-01: line 20/)
})

test('pass, fail with seeds, and a human rule is a gap', (t) => {
  const c = parseContract(CONTRACT)
  const traces = [traceOf('s1', 1, [['p', 'a.x', { id: 1 }], ['p', 'b.x', { id: 1 }], ['p', 'c.x', {}]]), traceOf('s1', 2, [['p', 'a.x', { id: 1 }]])]
  const r = checkRule(c.rules[0], traces)
  t.is(r.status, 'fail')
  t.alike(r.seeds, [{ scenario: 's1', seed: 2 }])
  t.is(checkRule(c.rules[0], traces.slice(0, 1)).status, 'pass')
  const gap = checkRule(c.rules[2], traces)
  t.is(gap.status, 'gap')
  t.is(gap.reason, 'no check: write one (a ```ruby check``` over trace events, a `check: cmd`, or a check on screenshots/e2e evidence)')
})

test('no vacuous passes', (t) => {
  const c = parseContract(CONTRACT)
  // c.x never emitted: "never c.x" proves nothing
  const silent = checkRule(c.rules[1], [traceOf('s1', 1, [['p', 'a.x', { id: 1 }], ['p', 'b.x', { id: 1 }]])])
  t.is(silent.status, 'cant-run')
  t.ok(/never emitted in any run.*: c.x/.test(silent.reason))
  // The anchor never matched
  const noAnchor = checkRule(c.rules[0], [traceOf('s1', 1, [['p', 'b.x', { id: 1 }]])])
  t.is(noAnchor.status, 'cant-run')
  // An expected event that never happened is a failure, not can't-run
  const missing = checkRule(c.rules[0], [traceOf('s1', 1, [['p', 'a.x', { id: 1 }], ['p', 'c.x', {}]])])
  t.is(missing.status, 'fail')
  // "at most" over an event that never happened proves nothing
  const atMost = checkRule(c.rules[3], [traceOf('s1', 1, [['p', 'a.x', { id: 1 }]])], { allScenarios: ['s1'] })
  t.is(atMost.status, 'cant-run')
  // Scenario not run at all
  t.ok(/scenario not run: s1/.test(checkRule(c.rules[0], []).reason))
})

test('an anchor that never matches is cant-run', (t) => {
  const c = parseContract(CONTRACT.replace('forall a.x {id: $i}', 'forall a.x {id: 99}'))
  const r = checkRule(c.rules[0], [traceOf('s1', 1, [['p', 'a.x', { id: 1 }], ['p', 'b.x', { id: 1 }]])])
  t.is(r.status, 'cant-run')
  t.ok(/never matched/.test(r.reason))
})

test('a crashed scenario fails the rules that use it', (t) => {
  const c = parseContract(CONTRACT)
  const crashed = Object.assign(traceOf('s1', 4, []), { crashed: 'exited with 1: Error: boom' })
  const r = checkRule(c.rules[0], [crashed])
  t.is(r.status, 'fail')
  t.ok(/boom/.test(r.failures[0].reason))
})

test('every scenario means every scenario that was written', (t) => {
  const c = parseContract(CONTRACT)
  const r = checkRule(c.rules[3], [traceOf('s1', 1, [['p', 'b.x', { id: 1 }]]), traceOf('s2', 1, [['p', 'b.x', { id: 1 }]])], { allScenarios: ['s1', 's2'] })
  t.is(r.status, 'pass')
  t.is(r.runs, 2)
})

test('lint: acceptance criteria coverage', (t) => {
  const { lintContract, parseRequirements } = require('../lib/contract')
  const c = parseContract(CONTRACT.replace('- proof: determinism\n- scenario: s1\n- seeds: 3', '- proof: determinism\n- covers: AC1, AC9\n- scenario: s1\n- seeds: 3'))
  c.requirements = parseRequirements('- **AC1:** one\n- **AC2:** two\n')
  const l = lintContract(c)
  t.ok(l.errors.some((e) => /covers AC9, which isn't in requirements.md/.test(e)))
  t.ok(l.errors.some((e) => /AC2 is not covered/.test(e)))
  t.absent(l.errors.some((e) => /AC1 is not covered/.test(e)))
})

test('a command check passes on exit 0 and fails with its output', (t) => {
  const c = parseContract(CONTRACT.replace('### T-03: judgement\n- proof: human', '### T-03: repo\n- proof: determinism\n- check: cmd `git diff --quiet`'))
  const rule = c.rules[2]
  t.is(rule.command, 'git diff --quiet')
  t.is(checkRule(rule, [], { commands: new Map([['T-03', { code: 0 }]]) }).status, 'pass')
  const bad = checkRule(rule, [], { commands: new Map([['T-03', { code: 1, output: 'spec/mesh changed' }]]) })
  t.is(bad.status, 'fail')
  t.ok(/spec\/mesh changed/.test(bad.failures[0].reason))
  t.is(checkRule(rule, []).status, 'cant-run')
})

test('a paths check needs every listed path taken across runs, and no unlisted one', (t) => {
  const src = '# Contract: p@0\n\n## Rules\n\n### P-01: every path\n- proof: internals\n- scenario: a, b\n- check: paths decision\n\n```text paths\nrunner/here\nrunner/named   # a comment\n```\n'
  const rule = parseContract(src).rules[0]
  t.alike(rule.paths, { type: 'decision', list: ['runner/here', 'runner/named'] })
  const ev = (path) => ({ seq: 0, actor: 'x', type: 'decision', data: { point: 'runner', path } })
  const tr = (scenario, ...paths) => ({ scenario, seed: 1, events: paths.map(ev) })
  t.is(checkRule(rule, [tr('a', 'here'), tr('b', 'named')], { allScenarios: ['a', 'b'] }).status, 'pass')
  const missed = checkRule(rule, [tr('a', 'here'), tr('b', 'here')], { allScenarios: ['a', 'b'] })
  t.is(missed.status, 'fail')
  t.alike(missed.paths.missed, ['runner/named'])
  const extra = checkRule(rule, [tr('a', 'here', 'named'), tr('b', 'auto')], { allScenarios: ['a', 'b'] })
  t.ok(/not in the contract: runner\/auto/.test(extra.failures[0].reason))
})
