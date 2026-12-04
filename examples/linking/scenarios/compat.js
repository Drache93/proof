// A mixed-version run: the same seeded sends and deliveries through the last build's link
// (PROOF_BUILD_OLD, a checkout of an older commit) and through the link as it is now. The old
// one's events are on the actors old-phone and old-mac. Like every scenario it asserts
// nothing; LINK-04 judges the trace. Outside the mixed lane there's no old build, so it says
// it can't run here (exit 77) rather than failing.
const path = require('path')
const scenario = require(process.env.PROOF_LIB + '/scenario')

if (!process.env.PROOF_BUILD_OLD) {
  console.error('PROOF_BUILD_OLD is not set: run it on the mixed lane')
  process.exit(77)
}
// this file's link.js, at the same place in the old checkout
const here = path.join(__dirname, '..', 'link.js')
const old = path.join(process.env.PROOF_BUILD_OLD, path.relative(process.env.PROOF_BUILD_HEAD, here))
if (!require('fs').existsSync(old)) {
  console.error(`the old build has no ${path.relative(process.env.PROOF_BUILD_HEAD, here)}`)
  process.exit(77)
}

const s = scenario()
const versions = [
  require(old)({ actor: (name) => s.trace.actor('old-' + name) }),
  require(here)(s.trace)
]
// one seed, one sequence of steps, played on both
const steps = []
for (let i = 0; i < 12; i++) steps.push(s.rng.pick(['send', 'send', 'deliver']))
for (const l of versions) {
  for (const step of steps) {
    if (step === 'send') l.send()
    else if (l.inflight) l.deliver()
  }
  l.flush()
}
s.close()
