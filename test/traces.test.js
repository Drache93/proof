const test = require('brittle')
const traces = require('../lib/traces')
const { create } = require('../trace')
const rng = require('../rng')

function record(fn) {
  const tc = create()
  const lines = []
  tc.attach((line) => lines.push(line))
  tc.setClock(() => 0)
  fn(tc)
  return traces.parse(lines.join('\n'))
}

test('the emitter numbers events per actor and links causes', (t) => {
  const evs = record((tc) => {
    const a = tc.actor('a')
    const b = tc.actor('b')
    const ref = a.emit('x.sent', { id: 1 })
    b.emit('x.got', { id: 1 }, { cause: ref })
    a.emit('x.sent', { id: 2 })
  })
  t.alike(
    evs.map((e) => [e.seq, e.actor, e.lseq]),
    [
      [0, 'a', 0],
      [1, 'b', 0],
      [2, 'a', 1]
    ]
  )
  t.alike(evs[1].cause, [['a', 0]])
})

test('emit does nothing without a sink, and a throwing sink is ignored', (t) => {
  const tc = create()
  t.is(tc.actor('a').emit('x'), null)
  tc.attach(() => {
    throw new Error('nope')
  })
  t.alike(tc.actor('a').emit('x'), ['a', 0])
})

test('an unencodable value does not throw', (t) => {
  const evs = record((tc) => {
    const loop = {}
    loop.loop = loop
    tc.actor('a').emit('x', loop)
  })
  t.ok(/circular/i.test(evs[0].data.__unencodable))
})

test('strict hash: same events same hash; time, causes and volatile fields ignored', (t) => {
  const a = record((tc) => tc.actor('a').emit('k.made', { id: 1, key: 'abc' }))
  const b = record((tc) => {
    tc.setClock(() => 999)
    tc.actor('a').emit('k.made', { key: 'zzz', id: 1 })
  })
  const volatile = new Map([['k.made', ['key']]])
  t.not(traces.strictHash(a), traces.strictHash(b))
  t.is(traces.strictHash(a, { volatile }), traces.strictHash(b, { volatile }))
})

test('causal hash ignores interleaving across actors, strict does not', (t) => {
  const a = record((tc) => {
    tc.actor('p').emit('x', { n: 1 })
    tc.actor('q').emit('y', { n: 2 })
  })
  const b = record((tc) => {
    tc.actor('q').emit('y', { n: 2 })
    tc.actor('p').emit('x', { n: 1 })
  })
  t.not(traces.strictHash(a), traces.strictHash(b))
  t.is(traces.causalHash(a), traces.causalHash(b))
})

test('diff finds the first difference, per actor in causal mode', (t) => {
  const a = record((tc) => {
    tc.actor('p').emit('x', { n: 1 })
    tc.actor('q').emit('y', { n: 2 })
    tc.actor('p').emit('x', { n: 3 })
  })
  const b = record((tc) => {
    tc.actor('q').emit('y', { n: 2 })
    tc.actor('p').emit('x', { n: 1 })
    tc.actor('p').emit('x', { n: 4 })
  })
  t.is(traces.diff(a, b).at, 0)
  const d = traces.diff(a, b, { causal: true })
  t.alike(d.actors.map((x) => [x.actor, x.at]), [['p', 1]])
  t.is(traces.diff(a, a).same, true)
})

test('parse rejects bad traces and tolerates a cut-off last line', (t) => {
  t.exception(() => traces.parse('{"v":2,"type":"x","actor":"a","lseq":0}'), /unsupported trace version/)
  t.exception(() => traces.parse('{"v":1,"type":"x","actor":"a"}'), /needs type, actor and lseq/)
  t.exception(() => traces.parse('nope\n{"v":1,"type":"x","actor":"a","lseq":0}'), /not JSON/)
  t.exception(() => traces.parse('{"v":1,"type":"x","actor":"a","lseq":0}\n{"v":1,"type":"y","actor":"a","lseq":0}'), /two events numbered 0/)
  t.is(traces.parse('{"v":1,"type":"x","actor":"a","lseq":0}\n{"v":1,"ty').length, 1)
})

test('step and select', (t) => {
  const evs = record((tc) => {
    for (let i = 0; i < 10; i++) tc.actor(i % 2 ? 'b' : 'a').emit(i % 3 ? 'x.one' : 'x.two', { i })
  })
  const s = traces.step(evs, 5, { before: 2, after: 1 })
  t.alike(s.before.map((e) => e.seq), [3, 4])
  t.is(s.after[0].seq, 6)
  t.is(traces.select(evs, { type: 'x', actor: 'a' }).length, 5)
  t.is(traces.select(evs, { type: 'x.two' }).length, 4)
  t.is(traces.select(evs, { grep: '"i":7' }).length, 1)
})

test('rng is seeded and spread', (t) => {
  const a = rng(1)
  const b = rng(1)
  const c = rng(2)
  const xs = Array.from({ length: 5 }, a)
  t.alike(xs, Array.from({ length: 5 }, b))
  t.unlike(xs, Array.from({ length: 5 }, c))
  const r = rng(7)
  for (let i = 0; i < 1000; i++) {
    const n = r.int(3, 5)
    t.ok(n >= 3 && n <= 5)
  }
  t.exception.all(() => rng(1.5), /whole number/)
})
