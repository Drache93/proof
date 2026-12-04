// The code the linking example proves: a toy phone-to-mac link. The phone sends
// messages over a connection and resends what a dropped connection lost; the mac
// applies each message once and saves what it applied, so after a restart it asks
// only for what it hasn't got. bugs/*.patch put back two bugs with the shape of
// ones a real linking review found.
module.exports = function link(trace) {
  const phone = trace.actor('phone')
  const mac = trace.actor('mac')
  let conn = 0
  let inflight = []
  const sent = []
  let durable = new Set() // what the mac has saved
  let applied = new Set() // what the mac has applied in memory

  function open() {
    conn++
    phone.emit('conn.opened', { conn, peer: 'mac' })
  }

  function apply(msg) {
    if (applied.has(msg.id)) return
    applied.add(msg.id)
    mac.emit('msg.applied', { id: msg.id }, { cause: msg.ref })
    durable.add(msg.id)
  }

  open()
  return {
    get conn() {
      return conn
    },
    get sent() {
      return sent.length
    },
    get inflight() {
      return inflight.length
    },
    get applied() {
      return applied.size
    },
    send() {
      const id = 'm' + sent.length
      const ref = phone.emit('msg.sent', { id, conn })
      sent.push(id)
      inflight.push({ id, ref })
    },
    deliver() {
      apply(inflight.shift())
    },
    // The connection dropped under the phone
    dropped() {
      phone.emit('conn.error_handled', { conn })
      phone.emit('conn.closed', { conn })
      // Whatever was on the wire is lost; the phone resends it on a new connection
      const lost = inflight
      inflight = []
      open()
      for (const m of lost) inflight.push({ id: m.id, ref: phone.emit('msg.resent', { id: m.id, conn }) })
    },
    // The mac restarted: it keeps only what it saved
    restarted() {
      applied = new Set(durable)
      // The mac asks for everything it hasn't saved, and the phone sends it again
      const ref = mac.emit('sync.requested', { have: durable.size })
      for (const id of sent) {
        if (!durable.has(id) && !inflight.some((m) => m.id === id)) inflight.push({ id, ref: phone.emit('msg.resent', { id, conn }, { cause: ref }) })
      }
    },
    flush() {
      while (inflight.length) apply(inflight.shift())
    }
  }
}
