const test = require('brittle')
const { parse, eventTypes, CheckSyntaxError } = require('../lib/lang')

test('parses every clause kind', (t) => {
  const ast = parse(`
forall run.queued {run: $r, device: $d} where device.offline {device: $d}:
  never run.started {run: $r} until device.online {device: $d}
  once run.started {run: $r} on $d
  expect run.done {run: $r, ok: true}
  run.taken {run: $r} before run.started {run: $r}
  count run.started {run: $r} <= 1
never * {peer: "a b"} on !$x # comment
`)
  t.is(ast.body.length, 2)
  const f = ast.body[0]
  t.is(f.kind, 'forall')
  t.is(f.where.type, 'device.offline')
  t.alike(f.body.map((n) => n.kind), ['never', 'once', 'expect', 'before', 'count'])
  t.is(f.body[0].until.type, 'device.online')
  t.alike(f.body[1].pattern.actor, { kind: 'var', name: 'd' })
  t.alike(f.body[2].pattern.fields[1].value, { kind: 'lit', value: true })
  t.is(f.body[4].op, '<=')
  const n = ast.body[1]
  t.is(n.pattern.type, '*')
  t.alike(n.pattern.fields[0].value, { kind: 'lit', value: 'a b' })
  t.alike(n.pattern.actor, { kind: 'var', name: 'x', negate: true })
})

test('a # inside quotes is not a comment', (t) => {
  const ast = parse('expect a.b {x: "#1"}')
  t.is(ast.body[0].pattern.fields[0].value.value, '#1')
})

test('nesting follows indentation', (t) => {
  const ast = parse(`forall a.x {id: $i}:
  forall b.y {id: $i}:
    never c.z {id: $i}
  expect d.w`)
  t.is(ast.body[0].body[0].body[0].kind, 'never')
  t.is(ast.body[0].body[1].kind, 'expect')
})

test('rejects bad input with a line number', (t) => {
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
    let err = null
    try {
      parse(src, 10)
    } catch (e) {
      err = e
    }
    t.ok(err instanceof CheckSyntaxError && re.test(err.message), JSON.stringify(src))
  }
  t.exception(() => parse('\n\nexpect', 10), /line 12/)
})

test('eventTypes groups types by use', (t) => {
  const types = eventTypes(parse(`forall a.x:
  never b.x until c.x
  d.x before e.x
  once f.x`))
  t.alike([...types.anchors], ['a.x'])
  t.alike([...types.absent], ['b.x'])
  t.alike([...types.present].sort(), ['c.x', 'd.x', 'e.x', 'f.x'])
})
