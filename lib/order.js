// Ordering between events (docs/spec.md, section 2).
//
// strict: the file order (seq) is the true order, as in a simulated run.
// causal: only happens-before counts: same actor and lower lseq, or reachable
// through cause links. Unrelated events are 'concurrent'.

function strictOrder(events) {
  return {
    mode: 'strict',
    rel(a, b) {
      if (a === b) return 'same'
      return a.seq < b.seq ? 'before' : 'after'
    }
  }
}

function causalOrder(events) {
  const byRef = new Map()
  for (const e of events) byRef.set(e.actor + '\0' + e.lseq, e)
  const byActor = new Map()
  for (const e of events) {
    if (!byActor.has(e.actor)) byActor.set(e.actor, [])
    byActor.get(e.actor).push(e)
  }
  const prev = new Map()
  for (const list of byActor.values()) {
    list.sort((a, b) => a.lseq - b.lseq)
    for (let i = 1; i < list.length; i++) prev.set(list[i], list[i - 1])
  }

  const clocks = new Map()
  const visiting = new Set()
  // Iterative, so a long chain of events can't overflow the stack
  function clock(start) {
    const todo = [start]
    while (todo.length) {
      const e = todo[todo.length - 1]
      if (clocks.has(e)) {
        todo.pop()
        continue
      }
      const deps = []
      if (prev.has(e)) deps.push(prev.get(e))
      for (const [actor, lseq] of e.cause || []) {
        const c = byRef.get(actor + '\0' + lseq)
        if (c) deps.push(c)
      }
      const pending = deps.filter((d) => !clocks.has(d))
      if (pending.length) {
        if (visiting.has(e)) throw new Error(`cause links form a cycle at ${e.actor}#${e.lseq}`)
        visiting.add(e)
        todo.push(...pending)
        continue
      }
      visiting.delete(e)
      const vc = new Map()
      for (const d of deps) {
        for (const [actor, n] of clocks.get(d)) {
          if (!vc.has(actor) || vc.get(actor) < n) vc.set(actor, n)
        }
      }
      vc.set(e.actor, e.lseq)
      clocks.set(e, vc)
      todo.pop()
    }
    return clocks.get(start)
  }

  function hb(a, b) {
    const vb = clock(b)
    return vb.has(a.actor) && vb.get(a.actor) >= a.lseq
  }

  return {
    mode: 'causal',
    rel(a, b) {
      if (a === b) return 'same'
      if (hb(a, b)) return 'before'
      if (hb(b, a)) return 'after'
      return 'concurrent'
    }
  }
}

function order(events, mode = 'strict') {
  if (mode === 'strict') return strictOrder(events)
  if (mode === 'causal') return causalOrder(events)
  throw new Error('Unknown order mode: ' + mode)
}

module.exports = { order }
