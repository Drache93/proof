const test = require('node:test')
const assert = require('node:assert')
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

function t(scenario, seed, rows) {
  return { scenario, seed, file: `${scenario}/${seed}`, events: rows.map(([actor, type, data], seq) => ({ v: 1, seq, actor, lseq: seq, type, data })) }
}

test('reads rules, fields, fences and the events table', () => {
  const c = parseContract(CONTRACT)
  assert.strictEqual(c.name, 't@0')
  assert.deepStrictEqual(
    c.rules.map((r) => r.id),
    ['T-01', 'T-02', 'T-03', 'T-04']
  )
  assert.strictEqual(c.rules[0].seeds, 3)
  assert.ok(c.rules[0].ast)
  assert.ok(c.rules[1].ast)
  assert.strictEqual(c.rules[2].human, true)
  assert.strictEqual(c.rules[3].scenarios, '*')
  assert.deepStrictEqual(c.events.volatile.get('b.x'), ['key'])
})

test('a rule using an undeclared event is refused', () => {
  assert.throws(() => parseContract(CONTRACT.replace('once b.x', 'once z.x')), /"z.x", which isn't in the Events table/)
})

test('bad check syntax names the rule and line', () => {
  assert.throws(() => parseContract(CONTRACT.replace('once b.x {id: $i}', 'once b.x {id $i}')), /T-01: line 20/)
})

test('pass, fail with seeds, human', () => {
  const c = parseContract(CONTRACT)
  const traces = [t('s1', 1, [['p', 'a.x', { id: 1 }], ['p', 'b.x', { id: 1 }], ['p', 'c.x', {}]]), t('s1', 2, [['p', 'a.x', { id: 1 }]])]
  const r = checkRule(c.rules[0], traces)
  assert.strictEqual(r.status, 'fail')
  assert.deepStrictEqual(r.seeds, [{ scenario: 's1', seed: 2 }])
  assert.strictEqual(checkRule(c.rules[0], traces.slice(0, 1)).status, 'pass')
  assert.strictEqual(checkRule(c.rules[2], traces).status, 'human')
})

test('no vacuous passes', () => {
  const c = parseContract(CONTRACT)
  // c.x never emitted: "never c.x" proves nothing
  const silent = checkRule(c.rules[1], [t('s1', 1, [['p', 'a.x', { id: 1 }], ['p', 'b.x', { id: 1 }]])])
  assert.strictEqual(silent.status, 'cant-run')
  assert.match(silent.reason, /never emitted in any run.*: c.x/)
  // The anchor never matched
  const noAnchor = checkRule(c.rules[0], [t('s1', 1, [['p', 'b.x', { id: 1 }]])])
  assert.strictEqual(noAnchor.status, 'cant-run')
  // An expected event that never happened is a failure, not can't-run
  const missing = checkRule(c.rules[0], [t('s1', 1, [['p', 'a.x', { id: 1 }], ['p', 'c.x', {}]])])
  assert.strictEqual(missing.status, 'fail')
  // "at most" over an event that never happened proves nothing
  const atMost = checkRule(c.rules[3], [t('s1', 1, [['p', 'a.x', { id: 1 }]])], { allScenarios: ['s1'] })
  assert.strictEqual(atMost.status, 'cant-run')
  // Scenario not run at all
  assert.match(checkRule(c.rules[0], []).reason, /scenario not run: s1/)
})

test('an anchor that never matches is cant-run', () => {
  const c = parseContract(CONTRACT.replace('forall a.x {id: $i}', 'forall a.x {id: 99}'))
  const r = checkRule(c.rules[0], [t('s1', 1, [['p', 'a.x', { id: 1 }], ['p', 'b.x', { id: 1 }]])])
  assert.strictEqual(r.status, 'cant-run')
  assert.match(r.reason, /never matched/)
})

test('a crashed scenario fails the rules that use it', () => {
  const c = parseContract(CONTRACT)
  const crashed = Object.assign(t('s1', 4, []), { crashed: 'exited with 1: Error: boom' })
  const r = checkRule(c.rules[0], [crashed])
  assert.strictEqual(r.status, 'fail')
  assert.match(r.failures[0].reason, /boom/)
})

test('every scenario means every scenario that was written', () => {
  const c = parseContract(CONTRACT)
  const r = checkRule(c.rules[3], [t('s1', 1, [['p', 'b.x', { id: 1 }]]), t('s2', 1, [['p', 'b.x', { id: 1 }]])], { allScenarios: ['s1', 's2'] })
  assert.strictEqual(r.status, 'pass')
  assert.strictEqual(r.runs, 2)
})

test('lint: acceptance criteria coverage', () => {
  const { lintContract, parseRequirements } = require('../lib/contract')
  const c = parseContract(CONTRACT.replace('- proof: determinism\n- scenario: s1\n- seeds: 3', '- proof: determinism\n- covers: AC1, AC9\n- scenario: s1\n- seeds: 3'))
  c.requirements = parseRequirements('- **AC1:** one\n- **AC2:** two\n')
  const l = lintContract(c)
  assert.ok(l.errors.some((e) => /covers AC9, which isn't in requirements.md/.test(e)))
  assert.ok(l.errors.some((e) => /AC2 is not covered/.test(e)))
  assert.ok(!l.errors.some((e) => /AC1 is not covered/.test(e)))
})

test('a command check passes on exit 0 and fails with its output', () => {
  const c = parseContract(CONTRACT.replace('### T-03: judgement\n- proof: human', '### T-03: repo\n- proof: determinism\n- check: cmd `git diff --quiet`'))
  const rule = c.rules[2]
  assert.strictEqual(rule.command, 'git diff --quiet')
  assert.strictEqual(checkRule(rule, [], { commands: new Map([['T-03', { code: 0 }]]) }).status, 'pass')
  const bad = checkRule(rule, [], { commands: new Map([['T-03', { code: 1, output: 'spec/mesh changed' }]]) })
  assert.strictEqual(bad.status, 'fail')
  assert.match(bad.failures[0].reason, /spec\/mesh changed/)
  assert.strictEqual(checkRule(rule, []).status, 'cant-run')
})

test('a paths check needs every listed path taken across runs, and no unlisted one', () => {
  const src = '# Contract: p@0\n\n## Rules\n\n### P-01: every path\n- proof: internals\n- scenario: a, b\n- check: paths decision\n\n```text paths\nrunner/here\nrunner/named   # a comment\n```\n'
  const rule = parseContract(src).rules[0]
  assert.deepStrictEqual(rule.paths, { type: 'decision', list: ['runner/here', 'runner/named'] })
  const ev = (path) => ({ seq: 0, actor: 'x', type: 'decision', data: { point: 'runner', path } })
  const tr = (scenario, ...paths) => ({ scenario, seed: 1, events: paths.map(ev) })
  assert.strictEqual(checkRule(rule, [tr('a', 'here'), tr('b', 'named')], { allScenarios: ['a', 'b'] }).status, 'pass')
  const missed = checkRule(rule, [tr('a', 'here'), tr('b', 'here')], { allScenarios: ['a', 'b'] })
  assert.strictEqual(missed.status, 'fail')
  assert.deepStrictEqual(missed.paths.missed, ['runner/named'])
  const extra = checkRule(rule, [tr('a', 'here', 'named'), tr('b', 'auto')], { allScenarios: ['a', 'b'] })
  assert.match(extra.failures[0].reason, /not in the contract: runner\/auto/)
})
