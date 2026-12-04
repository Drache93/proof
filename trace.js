// The event emitter apps depend on. No dependencies and no I/O: a sink is
// attached by whoever wants the events (a debug build, a scenario runner).
// With no sink attached, emit() returns straight away.

const VERSION = 1

function create() {
  const sinks = []
  const lseqs = new Map()
  let seq = 0
  let clock = () => Date.now()

  const self = {
    VERSION,

    get enabled() {
      return sinks.length > 0
    },

    // write(line, event): line is one NDJSON line without the newline
    attach(write) {
      if (typeof write !== 'function') throw new TypeError('attach(write) needs a function')
      sinks.push(write)
      return function detach() {
        const i = sinks.indexOf(write)
        if (i >= 0) sinks.splice(i, 1)
      }
    },

    // Virtual time in a simulation; wall clock otherwise
    setClock(fn) {
      clock = fn
    },

    reset() {
      lseqs.clear()
      seq = 0
    },

    actor(name) {
      if (typeof name !== 'string' || !name) throw new TypeError('actor(name) needs a name')
      return {
        name,
        emit(type, data, opts) {
          return self.emit(name, type, data, opts)
        }
      }
    },

    // Returns [actor, lseq], to pass as a cause of a later event, possibly on another device
    emit(actor, type, data, opts) {
      if (sinks.length === 0) return null
      const lseq = lseqs.has(actor) ? lseqs.get(actor) + 1 : 0
      lseqs.set(actor, lseq)
      const event = { v: VERSION, seq: seq++, actor, lseq, type, data: data === undefined ? {} : data, at: clock() }
      if (opts && opts.cause) event.cause = normalizeCause(opts.cause)
      let line
      try {
        line = JSON.stringify(event)
      } catch (err) {
        event.data = { __unencodable: String(err && err.message) }
        line = JSON.stringify(event)
      }
      for (const write of sinks.slice()) {
        try {
          write(line, event)
        } catch {}
      }
      return [actor, lseq]
    }
  }
  return self
}

function normalizeCause(cause) {
  if (!Array.isArray(cause)) return []
  // One ref, or a list of them
  if (cause.length === 2 && typeof cause[0] === 'string' && Number.isInteger(cause[1])) return [cause]
  return cause.filter((c) => Array.isArray(c) && typeof c[0] === 'string' && Number.isInteger(c[1]))
}

// One shared instance per process, however many copies are loaded
if (!globalThis.__proofTrace) globalThis.__proofTrace = create()
module.exports = globalThis.__proofTrace
module.exports.create = create
