// Seeded random numbers for scenarios: one seed, one replayable run.
// sfc32, seeded through splitmix32 so nearby seeds give unrelated streams.
function splitmix32(a) {
  return function () {
    a |= 0
    a = (a + 0x9e3779b9) | 0
    let t = a ^ (a >>> 16)
    t = Math.imul(t, 0x21f0aaad)
    t ^= t >>> 15
    t = Math.imul(t, 0x735a2d97)
    return (t ^ (t >>> 15)) >>> 0
  }
}

function rng(seed) {
  if (!Number.isInteger(seed)) throw new TypeError('rng(seed) needs a whole number')
  const sm = splitmix32(seed)
  let a = sm()
  let b = sm()
  let c = sm()
  let d = sm()
  function next() {
    a >>>= 0
    b >>>= 0
    c >>>= 0
    d >>>= 0
    let t = (a + b) | 0
    a = b ^ (b >>> 9)
    b = (c + (c << 3)) | 0
    c = (c << 21) | (c >>> 11)
    d = (d + 1) | 0
    t = (t + d) | 0
    c = (c + t) | 0
    return (t >>> 0) / 4294967296
  }
  const r = () => next()
  r.int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1))
  r.bool = (p = 0.5) => next() < p
  r.pick = (list) => list[Math.floor(next() * list.length)]
  r.shuffle = (list) => {
    const out = list.slice()
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1))
      ;[out[i], out[j]] = [out[j], out[i]]
    }
    return out
  }
  return r
}

module.exports = rng
