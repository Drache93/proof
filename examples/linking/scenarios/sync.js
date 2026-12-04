// A toy phone-to-mac link with the shape of two real linking bugs, so the
// checker can be shown catching them. LINK_BUG picks a bug to put back:
//   no-error-listener  a dropped connection throws instead of being handled
//   lag                the mac saves what it applied late, so a restart re-applies
const scenario = require(process.env.PROOF_LIB + '/scenario')

const s = scenario()
const BUG = process.env.LINK_BUG || ''
const phone = s.trace.actor('phone')
const mac = s.trace.actor('mac')
const TOTAL = 8

let conn = 0
let inflight = []
const sent = []
let durable = new Set() // what the mac has saved
let applied = new Set() // what the mac has applied in memory
let sinceSave = 0
let dropped = false
let restarted = false

function open() {
  conn++
  phone.emit('conn.opened', { conn, peer: 'mac' })
}

function apply(msg) {
  if (applied.has(msg.id)) return
  applied.add(msg.id)
  mac.emit('msg.applied', { id: msg.id }, { cause: msg.ref })
  if (BUG === 'lag') {
    if (++sinceSave >= 3) {
      durable = new Set(applied)
      sinceSave = 0
    }
  } else durable.add(msg.id)
}

open()
for (let step = 0; step < 200; step++) {
  const choices = []
  if (sent.length < TOTAL) choices.push('send')
  if (inflight.length) choices.push('deliver', 'deliver')
  if (!dropped && sent.length > 0) choices.push('drop')
  if (!restarted && applied.size > 0) choices.push('restart')
  if (!choices.length) break
  const action = s.rng.pick(choices)

  if (action === 'send') {
    const id = 'm' + sent.length
    const ref = phone.emit('msg.sent', { id, conn })
    sent.push(id)
    inflight.push({ id, ref })
  } else if (action === 'deliver') {
    apply(inflight.shift())
  } else if (action === 'drop') {
    dropped = true
    s.fault('drop', { conn })
    if (BUG === 'no-error-listener') throw new Error('Connection reset by peer')
    phone.emit('conn.error_handled', { conn })
    phone.emit('conn.closed', { conn })
    // Whatever was on the wire is lost; the phone resends it on the new connection
    const lost = inflight
    inflight = []
    open()
    for (const m of lost) inflight.push({ id: m.id, ref: phone.emit('msg.resent', { id: m.id, conn }) })
  } else if (action === 'restart') {
    restarted = true
    s.fault('restart', { device: 'mac' })
    applied = new Set(durable)
    sinceSave = 0
    // The mac asks for everything it hasn't saved, and the phone sends it again
    const ref = mac.emit('sync.requested', { have: durable.size })
    for (const id of sent) {
      if (!durable.has(id) && !inflight.some((m) => m.id === id)) inflight.push({ id, ref: phone.emit('msg.resent', { id, conn }, { cause: ref }) })
    }
  }
}
while (inflight.length) apply(inflight.shift())
s.close()
