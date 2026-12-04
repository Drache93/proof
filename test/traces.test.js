const test = require('node:test')
const assert = require('node:assert')
const traces = require('../lib/traces')
const { create } = require('../trace')
const rng = require('../rng')

function record(fn) {
  const t = create()
  const lines = []
  t.attach((line) => lines.push(line))
  t.setClock(() => 0)
  fn(t)
  return traces.parse(lines.join('\n'))
}

test('the emitter numbers events per actor and links causes', () => {
  const evs = record((t) => {
    const a = t.actor('a')
    const b = t.actor('b')
    const ref = a.emit('x.sent', { id: 1 })
    b.emit('x.got', { id: 1 }, { cause: ref })
    a.emit('x.sent', { id: 2 })
  })
  assert.deepStrictEqual(
    evs.map((e) => [e.seq, e.actor, e.lseq]),
    [
      [0, 'a', 0],
      [1, 'b', 0],
      [2, 'a', 1]
    ]
  )
  assert.deepStrictEqual(evs[1].cause, [['a', 0]])
})

test('emit does nothing without a sink, and a throwing sink is ignored', () => {
  const t = create()
  assert.strictEqual(t.actor('a').emit('x'), null)
  t.attach(() => {
    throw new Error('nope')
  })
  assert.deepStrictEqual(t.actor('a').emit('x'), ['a', 0])
})

test('an unencodable value does not throw', () => {
  const evs = record((t) => {
    const loop = {}
    loop.loop = loop
    t.actor('a').emit('x', loop)
  })
  assert.match(evs[0].data.__unencodable, /circular/i)
})

test('strict hash: same events same hash; time, causes and volatile fields ignored', () => {
  const a = record((t) => t.actor('a').emit('k.made', { id: 1, key: 'abc' }))
  const b = record((t) => {
    t.setClock(() => 999)
    t.actor('a').emit('k.made', { key: 'zzz', id: 1 })
  })
  const volatile = new Map([['k.made', ['key']]])
  assert.notStrictEqual(traces.strictHash(a), traces.strictHash(b))
  assert.strictEqual(traces.strictHash(a, { volatile }), traces.strictHash(b, { volatile }))
})

test('causal hash ignores interleaving across actors, strict does not', () => {
  const a = record((t) => {
    t.actor('p').emit('x', { n: 1 })
    t.actor('q').emit('y', { n: 2 })
  })
  const b = record((t) => {
    t.actor('q').emit('y', { n: 2 })
    t.actor('p').emit('x', { n: 1 })
  })
  assert.notStrictEqual(traces.strictHash(a), traces.strictHash(b))
  assert.strictEqual(traces.causalHash(a), traces.causalHash(b))
})

test('diff finds the first difference, per actor in causal mode', () => {
  const a = record((t) => {
    t.actor('p').emit('x', { n: 1 })
    t.actor('q').emit('y', { n: 2 })
    t.actor('p').emit('x', { n: 3 })
  })
  const b = record((t) => {
    t.actor('q').emit('y', { n: 2 })
    t.actor('p').emit('x', { n: 1 })
    t.actor('p').emit('x', { n: 4 })
  })
  assert.strictEqual(traces.diff(a, b).at, 0)
  const d = traces.diff(a, b, { causal: true })
  assert.deepStrictEqual(
    d.actors.map((x) => [x.actor, x.at]),
    [['p', 1]]
  )
  assert.strictEqual(traces.diff(a, a).same, true)
})

test('parse rejects bad traces and tolerates a cut-off last line', () => {
  assert.throws(() => traces.parse('{"v":2,"type":"x","actor":"a","lseq":0}'), /unsupported trace version/)
  assert.throws(() => traces.parse('{"v":1,"type":"x","actor":"a"}'), /needs type, actor and lseq/)
  assert.throws(() => traces.parse('nope\n{"v":1,"type":"x","actor":"a","lseq":0}'), /not JSON/)
  assert.throws(() => traces.parse('{"v":1,"type":"x","actor":"a","lseq":0}\n{"v":1,"type":"y","actor":"a","lseq":0}'), /two events numbered 0/)
  assert.strictEqual(traces.parse('{"v":1,"type":"x","actor":"a","lseq":0}\n{"v":1,"ty').length, 1)
})

test('step and select', () => {
  const evs = record((t) => {
    for (let i = 0; i < 10; i++) t.actor(i % 2 ? 'b' : 'a').emit(i % 3 ? 'x.one' : 'x.two', { i })
  })
  const s = traces.step(evs, 5, { before: 2, after: 1 })
  assert.deepStrictEqual(
    s.before.map((e) => e.seq),
    [3, 4]
  )
  assert.strictEqual(s.after[0].seq, 6)
  assert.strictEqual(traces.select(evs, { type: 'x', actor: 'a' }).length, 5)
  assert.strictEqual(traces.select(evs, { type: 'x.two' }).length, 4)
  assert.strictEqual(traces.select(evs, { grep: '"i":7' }).length, 1)
})

test('rng is seeded and spread', () => {
  const a = rng(1)
  const b = rng(1)
  const c = rng(2)
  const xs = Array.from({ length: 5 }, a)
  assert.deepStrictEqual(xs, Array.from({ length: 5 }, b))
  assert.notDeepStrictEqual(xs, Array.from({ length: 5 }, c))
  const r = rng(7)
  for (let i = 0; i < 1000; i++) {
    const n = r.int(3, 5)
    assert.ok(n >= 3 && n <= 5)
  }
  assert.throws(() => rng(1.5), /whole number/)
})
