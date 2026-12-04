const test = require('node:test')
const assert = require('node:assert')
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

test('expect, once, never, count', () => {
  const t = trace([
    ['a', 'x.ran', { id: 1 }],
    ['a', 'x.ran', { id: 1 }],
    ['b', 'x.ran', { id: 2 }]
  ])
  assert.strictEqual(check('expect x.ran {id: 2}', t).result, 'pass')
  assert.strictEqual(check('expect x.ran {id: 3}', t).result, 'fail')
  assert.strictEqual(check('once x.ran {id: 2}', t).result, 'pass')
  const twice = check('once x.ran {id: 1}', t)
  assert.strictEqual(twice.result, 'fail')
  assert.strictEqual(twice.failures[0].event.seq, 1)
  assert.strictEqual(check('never x.ran on c', t).result, 'pass')
  assert.strictEqual(check('never x.ran {id: 2} on b', t).failures[0].event.seq, 2)
  assert.strictEqual(check('count x.ran >= 3', t).result, 'pass')
  assert.strictEqual(check('count x.ran < 3', t).result, 'fail')
})

test('literals: numbers, booleans, strings and negation', () => {
  const t = trace([['a', 'x.y', { n: 1, ok: false, s: 'auto' }]])
  assert.strictEqual(check('expect x.y {n: 1, ok: false, s: auto}', t).result, 'pass')
  assert.strictEqual(check('expect x.y {s: !auto}', t).result, 'fail')
  assert.strictEqual(check('expect x.y {s: !manual}', t).result, 'pass')
  assert.strictEqual(check('expect x.y {missing: _}', t).result, 'fail')
  assert.strictEqual(check('expect x.y {missing: !auto}', t).result, 'pass')
})

test('nested fields with a dot path', () => {
  const t = trace([['a', 'x.y', { peer: { id: 'p1' } }]])
  assert.strictEqual(check('expect x.y {peer.id: p1}', t).result, 'pass')
})

test('forall binds and only looks after the anchor', () => {
  const t = trace([
    ['a', 'run.started', { run: 'r1' }],
    ['a', 'run.queued', { run: 'r1' }],
    ['a', 'run.queued', { run: 'r2' }],
    ['b', 'run.started', { run: 'r2' }]
  ])
  const r = check('forall run.queued {run: $r}:\n  expect run.started {run: $r}', t)
  assert.strictEqual(r.result, 'fail')
  assert.deepStrictEqual(r.failures[0].bindings, { r: 'r1' })
  assert.strictEqual(r.anchors[0].count, 2)
})

test('a negated variable from the same pattern', () => {
  const t = trace([
    ['p', 'inference.round', { provider: 'p' }],
    ['q', 'inference.round', { provider: 'p' }]
  ])
  const r = check('never inference.round {provider: $p} on !$p', t)
  assert.strictEqual(r.result, 'fail')
  assert.strictEqual(r.failures[0].event.actor, 'q')
})

test('a negated variable that is never bound is an error', () => {
  const t = trace([['p', 'a.b']])
  assert.throws(() => check('never a.b on !$p', t), /negated before it is bound/)
})

test('where keeps anchors with an earlier matching event', () => {
  const t = trace([
    ['s', 'device.offline', { device: 'L' }],
    ['a', 'send.routed', { run: 'r1', runner: 'L' }],
    ['a', 'send.routed', { run: 'r2', runner: 'D' }]
  ])
  const r = check('forall send.routed {run: $r, runner: $d} where device.offline {device: $d}:\n  expect run.waiting {run: $r}', t)
  assert.strictEqual(r.result, 'fail')
  assert.strictEqual(r.anchors[0].count, 1)
  assert.deepStrictEqual(r.failures[0].bindings, { r: 'r1', d: 'L' })
})

test('never ... until', () => {
  const ok = trace([
    ['s', 'device.online', { device: 'L' }],
    ['L', 'run.started', { run: 'r' }]
  ])
  const bad = trace([
    ['L', 'run.started', { run: 'r' }],
    ['s', 'device.online', { device: 'L' }]
  ])
  const src = 'never run.started {run: r} until device.online {device: L}'
  assert.strictEqual(check(src, ok).result, 'pass')
  assert.strictEqual(check(src, bad).result, 'fail')
  assert.strictEqual(check(src, trace([['L', 'run.started', { run: 'r' }]])).result, 'fail')
})

test('P before Q needs a matching earlier P for every Q', () => {
  const t = trace([
    ['a', 'conn.error_handled', { conn: 1 }],
    ['a', 'conn.closed', { conn: 1 }],
    ['a', 'conn.closed', { conn: 2 }]
  ])
  const r = check('conn.error_handled {conn: $c} before conn.closed {conn: $c}', t)
  assert.strictEqual(r.result, 'fail')
  assert.strictEqual(r.failures[0].event.seq, 2)
})

test('nested forall: nothing after the close', () => {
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
  assert.strictEqual(check(src, ok).result, 'pass')
  const r = check(src, bad)
  assert.strictEqual(r.result, 'fail')
  assert.strictEqual(r.failures[0].event.type, 'msg.sent')
  assert.strictEqual(r.failures[0].anchors.length, 2)
})

test('causal mode: unrelated events across devices are unproven, not failed', () => {
  // phone and laptop never exchanged anything, so their order is unknown
  const t = trace([
    ['laptop', 'run.started', { run: 'r' }],
    ['sim', 'device.online', { device: 'laptop' }]
  ])
  const src = 'never run.started {run: r} until device.online {device: laptop}'
  assert.strictEqual(check(src, t).result, 'fail')
  assert.strictEqual(check(src, t, { mode: 'causal' }).result, 'unproven')
})

test('causal mode: cause links order events across devices', () => {
  const t = trace([
    ['phone', 'msg.sent', { id: 'm' }],
    ['mac', 'msg.applied', { id: 'm' }, [['phone', 0]]],
    ['mac', 'msg.applied', { id: 'm' }]
  ])
  const r = check('forall msg.sent {id: $i}:\n  once msg.applied {id: $i}', t, { mode: 'causal' })
  assert.strictEqual(r.result, 'fail')
  const ok = check('msg.sent {id: $i} before msg.applied {id: $i}', t.slice(0, 2), { mode: 'causal' })
  assert.strictEqual(ok.result, 'pass')
  // Without the link, the mac's apply can't be shown to follow the send
  const unlinked = trace([
    ['phone', 'msg.sent', { id: 'm' }],
    ['mac', 'msg.applied', { id: 'm' }]
  ])
  assert.strictEqual(check('msg.sent {id: $i} before msg.applied {id: $i}', unlinked, { mode: 'causal' }).result, 'unproven')
})

test('causal mode: a long chain does not overflow the stack', () => {
  const rows = []
  for (let i = 0; i < 20000; i++) rows.push(['a', 'tick', { i }])
  rows.push(['b', 'done', {}, [['a', 19999]]])
  const t = trace(rows)
  assert.strictEqual(check('tick {i: 0} before done', t, { mode: 'causal' }).result, 'pass')
})

test('causal mode: a cycle in cause links is an error', () => {
  const t = trace([
    ['a', 'x', {}, [['b', 0]]],
    ['b', 'y', {}, [['a', 0]]]
  ])
  assert.throws(() => check('x before y', t, { mode: 'causal' }), /cycle/)
})
