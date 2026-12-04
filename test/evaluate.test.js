const test = require('brittle')
const { check } = require('../index')

// Builds a trace from [actor, type, data, cause?] rows, numbering seq and lseq
function trace(rows) {
  const lseq = new Map()
  return rows.map(([actor, type, data = {}, cause], seq) => {
    const n = lseq.has(actor) ? lseq.get(actor) + 1 : 0
    lseq.set(actor, n)
    const e = { v: 1, seq, actor, lseq: n, type, data }
    if (cause) e.cause = cause
    return e
  })
}

test('expect, once, never, count', (t) => {
  const tr = trace([
    ['a', 'x.ran', { id: 1 }],
    ['a', 'x.ran', { id: 1 }],
    ['b', 'x.ran', { id: 2 }]
  ])
  t.is(check('expect x.ran {id: 2}', tr).result, 'pass')
  t.is(check('expect x.ran {id: 3}', tr).result, 'fail')
  t.is(check('once x.ran {id: 2}', tr).result, 'pass')
  const twice = check('once x.ran {id: 1}', tr)
  t.is(twice.result, 'fail')
  t.is(twice.failures[0].event.seq, 1)
  t.is(check('never x.ran on c', tr).result, 'pass')
  t.is(check('never x.ran {id: 2} on b', tr).failures[0].event.seq, 2)
  t.is(check('count x.ran >= 3', tr).result, 'pass')
  t.is(check('count x.ran < 3', tr).result, 'fail')
})

test('literals: numbers, booleans, strings and negation', (t) => {
  const tr = trace([['a', 'x.y', { n: 1, ok: false, s: 'auto' }]])
  t.is(check('expect x.y {n: 1, ok: false, s: auto}', tr).result, 'pass')
  t.is(check('expect x.y {s: !auto}', tr).result, 'fail')
  t.is(check('expect x.y {s: !manual}', tr).result, 'pass')
  t.is(check('expect x.y {missing: _}', tr).result, 'fail')
  t.is(check('expect x.y {missing: !auto}', tr).result, 'pass')
})

test('nested fields with a dot path', (t) => {
  const tr = trace([['a', 'x.y', { peer: { id: 'p1' } }]])
  t.is(check('expect x.y {peer.id: p1}', tr).result, 'pass')
})

test('forall binds and only looks after the anchor', (t) => {
  const tr = trace([
    ['a', 'run.started', { run: 'r1' }],
    ['a', 'run.queued', { run: 'r1' }],
    ['a', 'run.queued', { run: 'r2' }],
    ['b', 'run.started', { run: 'r2' }]
  ])
  const r = check('forall run.queued {run: $r}:\n  expect run.started {run: $r}', tr)
  t.is(r.result, 'fail')
  t.alike(r.failures[0].bindings, { r: 'r1' })
  t.is(r.anchors[0].count, 2)
})

test('a negated variable from the same pattern', (t) => {
  const tr = trace([
    ['p', 'inference.round', { provider: 'p' }],
    ['q', 'inference.round', { provider: 'p' }]
  ])
  const r = check('never inference.round {provider: $p} on !$p', tr)
  t.is(r.result, 'fail')
  t.is(r.failures[0].event.actor, 'q')
})

test('a negated variable that is never bound is an error', (t) => {
  const tr = trace([['p', 'a.b']])
  t.exception(() => check('never a.b on !$p', tr), /negated before it is bound/)
})

test('where keeps anchors with an earlier matching event', (t) => {
  const tr = trace([
    ['s', 'device.offline', { device: 'L' }],
    ['a', 'send.routed', { run: 'r1', runner: 'L' }],
    ['a', 'send.routed', { run: 'r2', runner: 'D' }]
  ])
  const r = check('forall send.routed {run: $r, runner: $d} where device.offline {device: $d}:\n  expect run.waiting {run: $r}', tr)
  t.is(r.result, 'fail')
  t.is(r.anchors[0].count, 1)
  t.alike(r.failures[0].bindings, { r: 'r1', d: 'L' })
})

test('never ... until', (t) => {
  const ok = trace([
    ['s', 'device.online', { device: 'L' }],
    ['L', 'run.started', { run: 'r' }]
  ])
  const bad = trace([
    ['L', 'run.started', { run: 'r' }],
    ['s', 'device.online', { device: 'L' }]
  ])
  const src = 'never run.started {run: r} until device.online {device: L}'
  t.is(check(src, ok).result, 'pass')
  t.is(check(src, bad).result, 'fail')
  t.is(check(src, trace([['L', 'run.started', { run: 'r' }]])).result, 'fail')
})

test('P before Q needs a matching earlier P for every Q', (t) => {
  const tr = trace([
    ['a', 'conn.error_handled', { conn: 1 }],
    ['a', 'conn.closed', { conn: 1 }],
    ['a', 'conn.closed', { conn: 2 }]
  ])
  const r = check('conn.error_handled {conn: $c} before conn.closed {conn: $c}', tr)
  t.is(r.result, 'fail')
  t.is(r.failures[0].event.seq, 2)
})

test('nested forall: nothing after the close', (t) => {
  const src = `forall fault.drop {conn: $c}:
  once conn.closed {conn: $c}
  forall conn.closed {conn: $c}:
    never * {conn: $c}`
  const ok = trace([
    ['s', 'fault.drop', { conn: 1 }],
    ['a', 'conn.closed', { conn: 1 }],
    ['a', 'msg.sent', { conn: 2 }]
  ])
  const bad = trace([
    ['s', 'fault.drop', { conn: 1 }],
    ['a', 'conn.closed', { conn: 1 }],
    ['a', 'msg.sent', { conn: 1 }]
  ])
  t.is(check(src, ok).result, 'pass')
  const r = check(src, bad)
  t.is(r.result, 'fail')
  t.is(r.failures[0].event.type, 'msg.sent')
  t.is(r.failures[0].anchors.length, 2)
})

test('causal mode: unrelated events across devices are unproven, not failed', (t) => {
  // phone and laptop never exchanged anything, so their order is unknown
  const tr = trace([
    ['laptop', 'run.started', { run: 'r' }],
    ['sim', 'device.online', { device: 'laptop' }]
  ])
  const src = 'never run.started {run: r} until device.online {device: laptop}'
  t.is(check(src, tr).result, 'fail')
  t.is(check(src, tr, { mode: 'causal' }).result, 'unproven')
})

test('causal mode: cause links order events across devices', (t) => {
  const tr = trace([
    ['phone', 'msg.sent', { id: 'm' }],
    ['mac', 'msg.applied', { id: 'm' }, [['phone', 0]]],
    ['mac', 'msg.applied', { id: 'm' }]
  ])
  const r = check('forall msg.sent {id: $i}:\n  once msg.applied {id: $i}', tr, { mode: 'causal' })
  t.is(r.result, 'fail')
  const ok = check('msg.sent {id: $i} before msg.applied {id: $i}', tr.slice(0, 2), { mode: 'causal' })
  t.is(ok.result, 'pass')
  // Without the link, the mac's apply can't be shown to follow the send
  const unlinked = trace([
    ['phone', 'msg.sent', { id: 'm' }],
    ['mac', 'msg.applied', { id: 'm' }]
  ])
  t.is(check('msg.sent {id: $i} before msg.applied {id: $i}', unlinked, { mode: 'causal' }).result, 'unproven')
})

test('causal mode: a long chain does not overflow the stack', (t) => {
  const rows = []
  for (let i = 0; i < 20000; i++) rows.push(['a', 'tick', { i }])
  rows.push(['b', 'done', {}, [['a', 19999]]])
  const tr = trace(rows)
  t.is(check('tick {i: 0} before done', tr, { mode: 'causal' }).result, 'pass')
})

test('causal mode: a cycle in cause links is an error', (t) => {
  const tr = trace([
    ['a', 'x', {}, [['b', 0]]],
    ['b', 'y', {}, [['a', 0]]]
  ])
  t.exception(() => check('x before y', tr, { mode: 'causal' }), /cycle/)
})
