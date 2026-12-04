const test = require('node:test')
const assert = require('node:assert')
const { parse, eventTypes, CheckSyntaxError } = require('../lib/lang')

test('parses every clause kind', () => {
  const ast = parse(`
forall run.queued {run: $r, device: $d} where device.offline {device: $d}:
  never run.started {run: $r} until device.online {device: $d}
  once run.started {run: $r} on $d
  expect run.done {run: $r, ok: true}
  run.taken {run: $r} before run.started {run: $r}
  count run.started {run: $r} <= 1
never * {peer: "a b"} on !$x # comment
`)
  assert.strictEqual(ast.body.length, 2)
  const f = ast.body[0]
  assert.strictEqual(f.kind, 'forall')
  assert.strictEqual(f.where.type, 'device.offline')
  assert.deepStrictEqual(
    f.body.map((n) => n.kind),
    ['never', 'once', 'expect', 'before', 'count']
  )
  assert.strictEqual(f.body[0].until.type, 'device.online')
  assert.deepStrictEqual(f.body[1].pattern.actor, { kind: 'var', name: 'd' })
  assert.deepStrictEqual(f.body[2].pattern.fields[1].value, { kind: 'lit', value: true })
  assert.strictEqual(f.body[4].op, '<=')
  const n = ast.body[1]
  assert.strictEqual(n.pattern.type, '*')
  assert.deepStrictEqual(n.pattern.fields[0].value, { kind: 'lit', value: 'a b' })
  assert.deepStrictEqual(n.pattern.actor, { kind: 'var', name: 'x', negate: true })
})

test('a # inside quotes is not a comment', () => {
  const ast = parse('expect a.b {x: "#1"}')
  assert.strictEqual(ast.body[0].pattern.fields[0].value.value, '#1')
})

test('nesting follows indentation', () => {
  const ast = parse(`forall a.x {id: $i}:
  forall b.y {id: $i}:
    never c.z {id: $i}
  expect d.w`)
  assert.strictEqual(ast.body[0].body[0].body[0].kind, 'never')
  assert.strictEqual(ast.body[0].body[1].kind, 'expect')
})

test('rejects bad input with a line number', () => {
  const bad = [
    ['forall a.b:', /needs at least one indented clause/],
    ['expect', /unexpected end/],
    ['a.b', /expected a clause/],
    ['expect a.b {x 1}', /expected ":"/],
    ['count a.b == x', /whole number/],
    ['expect a.b\n    expect c.d', /inconsistent indentation/],
    ['expect a.b {x: !_}', /matches nothing/],
    ['expect forall', /expected an event type/],
    ['', /empty check/]
  ]
  for (const [src, re] of bad) {
    assert.throws(() => parse(src, 10), (err) => err instanceof CheckSyntaxError && re.test(err.message), src)
  }
  assert.throws(() => parse('\n\nexpect', 10), /line 12/)
})

test('eventTypes groups types by use', () => {
  const t = eventTypes(parse(`forall a.x:
  never b.x until c.x
  d.x before e.x
  once f.x`))
  assert.deepStrictEqual([...t.anchors], ['a.x'])
  assert.deepStrictEqual([...t.absent], ['b.x'])
  assert.deepStrictEqual([...t.present].sort(), ['c.x', 'd.x', 'e.x', 'f.x'])
})
