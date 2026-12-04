// Drives the toy link (../link.js) through a seeded run: messages sent and
// delivered in a random order, one dropped connection and one mac restart at a
// moment the seed picks. It records what happens and asserts nothing; the
// contract judges the trace.
const scenario = require(process.env.PROOF_LIB + '/scenario')
const link = require('../link')

const s = scenario()
const l = link(s.trace)
const TOTAL = 8
let dropped = false
let restarted = false

for (let step = 0; step < 200; step++) {
  const choices = []
  if (l.sent < TOTAL) choices.push('send')
  if (l.inflight) choices.push('deliver', 'deliver')
  if (!dropped && l.sent > 0) choices.push('drop')
  if (!restarted && l.applied > 0) choices.push('restart')
  if (!choices.length) break
  const action = s.rng.pick(choices)

  if (action === 'send') l.send()
  else if (action === 'deliver') l.deliver()
  else if (action === 'drop') {
    dropped = true
    s.fault('drop', { conn: l.conn })
    l.dropped()
  } else if (action === 'restart') {
    restarted = true
    s.fault('restart', { device: 'mac' })
    l.restarted()
  }
}
l.flush()
s.close()
