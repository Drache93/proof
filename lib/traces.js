// Reading, hashing, diffing and stepping through trace files (trace v1).
const fs = require('fs')
const crypto = require('crypto')
const { canonical } = require('./canonical')

const VERSION = 1

class TraceError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TraceError'
  }
}

function parse(text, file = 'trace') {
  const events = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    let e
    try {
      e = JSON.parse(line)
    } catch {
      // The last line of a trace that is still being written may be cut off
      if (i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim())) continue
      throw new TraceError(`${file}:${i + 1}: not JSON`)
    }
    if (e.v !== VERSION) throw new TraceError(`${file}:${i + 1}: unsupported trace version ${e.v}`)
    if (typeof e.type !== 'string' || typeof e.actor !== 'string' || !Number.isInteger(e.lseq)) {
      throw new TraceError(`${file}:${i + 1}: an event needs type, actor and lseq`)
    }
    if (e.data === undefined) e.data = {}
    if (!Number.isInteger(e.seq)) e.seq = events.length
    events.push(e)
  }
  events.sort((a, b) => a.seq - b.seq)
  const seen = new Set()
  for (const e of events) {
    const k = e.actor + '\0' + e.lseq
    if (seen.has(k)) throw new TraceError(`${file}: ${e.actor} has two events numbered ${e.lseq}`)
    seen.add(k)
  }
  return events
}

function read(file) {
  return parse(fs.readFileSync(file, 'utf8'), file)
}

// What the hash covers: everything but the position in the file, time,
// cause links and the fields the contract marks volatile
function hashed(e, volatile) {
  const drop = volatile && volatile.get(e.type)
  let data = e.data
  if (drop && data && typeof data === 'object') {
    data = Object.assign({}, data)
    for (const k of drop) delete data[k]
  }
  return canonical({ v: e.v, actor: e.actor, lseq: e.lseq, type: e.type, data })
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex')
}

function filtered(events, types) {
  return types ? events.filter((e) => types.has(e.type)) : events
}

function strictHash(events, { volatile, types } = {}) {
  const h = crypto.createHash('sha256')
  for (const e of filtered(events, types)) h.update(hashed(e, volatile) + '\n')
  return h.digest('hex')
}

function causalHash(events, { volatile, types } = {}) {
  const byActor = new Map()
  for (const e of filtered(events, types)) {
    if (!byActor.has(e.actor)) byActor.set(e.actor, [])
    byActor.get(e.actor).push(e)
  }
  const per = [...byActor.keys()].sort().map((actor) => {
    // Re-number per actor after filtering, so dropping unhashed events
    // in between doesn't change the result
    const list = byActor.get(actor).sort((a, b) => a.lseq - b.lseq)
    const h = crypto.createHash('sha256')
    list.forEach((e, i) => h.update(hashed(Object.assign({}, e, { lseq: i }), volatile) + '\n'))
    return actor + ':' + h.digest('hex')
  })
  return sha256(per.join('\n'))
}

function sameEvent(a, b, volatile) {
  return a.actor === b.actor && a.type === b.type && hashed(Object.assign({}, a, { lseq: 0 }), volatile) === hashed(Object.assign({}, b, { lseq: 0 }), volatile)
}

// The first point two traces differ. strict: in file order. causal: per actor
function diff(a, b, { causal = false, volatile, types } = {}) {
  a = filtered(a, types)
  b = filtered(b, types)
  if (!causal) {
    const n = Math.max(a.length, b.length)
    for (let i = 0; i < n; i++) {
      if (!a[i] || !b[i] || !sameEvent(a[i], b[i], volatile)) {
        return { same: false, at: i, a: a[i] || null, b: b[i] || null }
      }
    }
    return { same: true }
  }
  const actors = new Set([...a, ...b].map((e) => e.actor))
  const out = []
  for (const actor of [...actors].sort()) {
    const la = a.filter((e) => e.actor === actor).sort((x, y) => x.lseq - y.lseq)
    const lb = b.filter((e) => e.actor === actor).sort((x, y) => x.lseq - y.lseq)
    const n = Math.max(la.length, lb.length)
    for (let i = 0; i < n; i++) {
      if (!la[i] || !lb[i] || !sameEvent(la[i], lb[i], volatile)) {
        out.push({ actor, at: i, a: la[i] || null, b: lb[i] || null })
        break
      }
    }
  }
  return out.length ? { same: false, actors: out } : { same: true }
}

function step(events, n, { before = 3, after = 3 } = {}) {
  const i = events.findIndex((e) => e.seq === n)
  if (i < 0) throw new TraceError(`no event at step ${n}`)
  return { event: events[i], before: events.slice(Math.max(0, i - before), i), after: events.slice(i + 1, i + 1 + after) }
}

function select(events, { type, actor, grep, limit } = {}) {
  let out = events
  if (type) out = out.filter((e) => e.type === type || e.type.startsWith(type + '.'))
  if (actor) out = out.filter((e) => e.actor === actor)
  if (grep) {
    const re = new RegExp(grep, 'i')
    out = out.filter((e) => re.test(e.type + ' ' + JSON.stringify(e.data)))
  }
  if (limit) out = out.slice(-limit)
  return out
}

module.exports = { VERSION, TraceError, parse, read, strictHash, causalHash, diff, step, select }
