// Runs a parsed check against one trace. Results are 'pass', 'fail' or
// 'unproven' (causal mode only: the order that decides it isn't known).

const { order } = require('./order')
const { canonical } = require('./canonical')

const MAX_FAILURES = 5

function get(data, key) {
  let v = data
  for (const part of key.split('.')) {
    if (v === null || typeof v !== 'object' || !Object.prototype.hasOwnProperty.call(v, part)) return undefined
    v = v[part]
  }
  return v
}

function same(a, b) {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  if (a === null || b === null) return false
  if (typeof a !== 'object' && typeof b !== 'object') return String(a) === String(b)
  return canonical(a) === canonical(b)
}

// Returns the bindings extended by this match, or null. Positive values
// are checked first so a negated variable can use one bound in the same pattern
function matchValue(spec, actual, b, deferred) {
  if (spec.kind === 'any') return actual !== undefined
  if (spec.negate) {
    deferred.push([spec, actual])
    return true
  }
  if (spec.kind === 'lit') return same(actual, spec.value)
  if (actual === undefined) return false
  if (Object.prototype.hasOwnProperty.call(b, spec.name)) return same(actual, b[spec.name])
  b[spec.name] = actual
  return true
}

function match(pattern, e, bindings) {
  if (pattern.type !== '*' && pattern.type !== e.type) return null
  const b = Object.assign({}, bindings)
  const deferred = []
  for (const f of pattern.fields) {
    if (!matchValue(f.value, get(e.data, f.key), b, deferred)) return null
  }
  if (pattern.actor && !matchValue(pattern.actor, e.actor, b, deferred)) return null
  for (const [spec, actual] of deferred) {
    let target
    if (spec.kind === 'lit') target = spec.value
    else if (Object.prototype.hasOwnProperty.call(b, spec.name)) target = b[spec.name]
    else throw new Error(`$${spec.name} is negated before it is bound`)
    if (actual !== undefined && same(actual, target)) return null
  }
  return b
}

function ref(e) {
  return { seq: e.seq, actor: e.actor, lseq: e.lseq, type: e.type, data: e.data }
}

function combine(results) {
  const out = { result: 'pass', failures: [], unproven: [] }
  for (const r of results) {
    if (r.result === 'fail') {
      out.result = 'fail'
      for (const f of r.failures) if (out.failures.length < MAX_FAILURES) out.failures.push(f)
    } else if (r.result === 'unproven') {
      if (out.result === 'pass') out.result = 'unproven'
      for (const u of r.unproven) if (out.unproven.length < MAX_FAILURES) out.unproven.push(u)
    }
  }
  if (out.result !== 'fail') out.failures = []
  return out
}

function pass() {
  return { result: 'pass', failures: [], unproven: [] }
}

function fail(node, ctx, event, reason) {
  return {
    result: 'fail',
    failures: [{ line: node.line, clause: node.text, reason, event: event ? ref(event) : null, anchors: ctx.anchors.map(ref), bindings: ctx.bindings }],
    unproven: []
  }
}

function unproven(node, ctx, reason) {
  return { result: 'unproven', failures: [], unproven: [{ line: node.line, clause: node.text, reason, anchors: ctx.anchors.map(ref) }] }
}

class Evaluator {
  constructor(events, mode) {
    this.events = events
    this.order = order(events, mode)
    this.anchorCounts = new Map()
  }

  rel(a, b) {
    return this.order.rel(a, b)
  }

  matches(pattern, scope, bindings) {
    const out = []
    for (const s of scope) {
      const b = match(pattern, s.e, bindings)
      if (b) out.push({ e: s.e, sure: s.sure, b })
    }
    return out
  }

  run(root) {
    const scope = this.events.map((e) => ({ e, sure: true }))
    return this.block(root.body, scope, { bindings: {}, anchors: [] })
  }

  block(nodes, scope, ctx) {
    return combine(nodes.map((n) => this.clause(n, scope, ctx)))
  }

  clause(node, scope, ctx) {
    switch (node.kind) {
      case 'forall':
        return this.forall(node, scope, ctx)
      case 'expect': {
        const m = this.matches(node.pattern, scope, ctx.bindings)
        if (m.some((x) => x.sure)) return pass()
        if (m.length) return unproven(node, ctx, 'only matches are concurrent with the scope')
        return fail(node, ctx, null, 'no matching event')
      }
      case 'once':
      case 'count': {
        const m = this.matches(node.pattern, scope, ctx.bindings)
        const sure = m.filter((x) => x.sure).length
        const maybe = m.length - sure
        const op = node.kind === 'once' ? '==' : node.op
        const n = node.kind === 'once' ? 1 : node.n
        const ok = (k) => (op === '==' ? k === n : op === '<=' ? k <= n : op === '>=' ? k >= n : op === '<' ? k < n : k > n)
        let any = false
        let all = true
        for (let k = sure; k <= sure + maybe; k++) {
          if (ok(k)) any = true
          else all = false
        }
        if (all) return pass()
        if (any) return unproven(node, ctx, `${sure} matching, ${maybe} more concurrent with the scope`)
        const extra = m.filter((x) => x.sure)[n] || m[0]
        return fail(node, ctx, op === '==' || op === '<=' || op === '<' ? extra && extra.e : null, `${sure + maybe} matching, expected ${op} ${n}`)
      }
      case 'never':
        return node.until ? this.neverUntil(node, scope, ctx) : this.never(node, scope, ctx)
      case 'before':
        return this.before(node, scope, ctx)
      default:
        throw new Error('Unknown clause: ' + node.kind)
    }
  }

  never(node, scope, ctx) {
    const m = this.matches(node.pattern, scope, ctx.bindings)
    const hit = m.find((x) => x.sure)
    if (hit) return fail(node, ctx, hit.e, 'matching event')
    if (m.length) return unproven(node, ctx, 'a matching event is concurrent with the scope')
    return pass()
  }

  neverUntil(node, scope, ctx) {
    const results = []
    for (const p of this.matches(node.pattern, scope, ctx.bindings)) {
      const qs = this.matches(node.until, scope, p.b)
      const rels = qs.map((q) => this.rel(q.e, p.e))
      if (qs.some((q, i) => q.sure && rels[i] === 'before')) continue
      if (p.sure && !rels.some((r) => r === 'before' || r === 'concurrent')) {
        results.push(fail(node, ctx, p.e, 'happened before any matching "until" event'))
      } else {
        results.push(unproven(node, ctx, 'order against the "until" event is unknown'))
      }
    }
    return combine(results)
  }

  before(node, scope, ctx) {
    const all = this.events.map((e) => ({ e, sure: true }))
    const results = []
    for (const q of this.matches(node.then, scope, ctx.bindings)) {
      const rels = this.matches(node.first, all, q.b).map((p) => this.rel(p.e, q.e))
      if (rels.includes('before')) continue
      if (q.sure && !rels.includes('concurrent')) results.push(fail(node, ctx, q.e, 'no matching earlier event'))
      else results.push(unproven(node, ctx, 'order against the earlier event is unknown'))
    }
    return combine(results)
  }

  forall(node, scope, ctx) {
    const results = []
    let anchors = 0
    for (const a of this.matches(node.anchor, scope, ctx.bindings)) {
      let sure = a.sure
      let b = a.b
      if (node.where) {
        const all = this.events.map((e) => ({ e, sure: true }))
        const ws = this.matches(node.where, all, b).map((w) => ({ w, r: this.rel(w.e, a.e) }))
        const hit = ws.find((x) => x.r === 'before')
        if (hit) b = hit.w.b
        else {
          const maybe = ws.find((x) => x.r === 'concurrent')
          if (!maybe) continue
          b = maybe.w.b
          sure = false
        }
      }
      anchors++
      const inner = []
      for (const s of scope) {
        const r = this.rel(a.e, s.e)
        if (r === 'before') inner.push({ e: s.e, sure: s.sure && sure })
        else if (r === 'concurrent') inner.push({ e: s.e, sure: false })
      }
      const res = this.block(node.body, inner, { bindings: b, anchors: ctx.anchors.concat(a.e) })
      if (!sure && res.result === 'fail') {
        results.push(unproven(node, ctx, 'the anchor itself is only possibly in scope'))
      } else results.push(res)
    }
    this.anchorCounts.set(node, (this.anchorCounts.get(node) || 0) + anchors)
    return combine(results)
  }
}

function evaluate(root, events, { mode = 'strict' } = {}) {
  const ev = new Evaluator(events, mode)
  const out = ev.run(root)
  out.anchors = root.body.filter((n) => n.kind === 'forall').map((n) => ({ line: n.line, clause: n.text, count: ev.anchorCounts.get(n) || 0 }))
  return out
}

module.exports = { evaluate, match }
