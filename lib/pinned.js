// Pinned seeds: a seed a fresh (random) run found failing is kept in the part's
// pinned-seeds.json, committed by the user, and every later run of its lane runs it too,
// so a failure found once at night is checked on every PR after.
//
//   { "seeds": [{ "lane": "after", "scenario": "sync", "seed": 1938475, "rule": "LINK-02", "found": "2026-12-04" }] }
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const FILE = 'pinned-seeds.json'

function read(dir) {
  const f = path.join(dir, FILE)
  if (!fs.existsSync(f)) return []
  let j
  try {
    j = JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch (err) {
    throw new Error(`${f}: ${err.message}`)
  }
  return (j.seeds || []).filter((p) => p && typeof p.scenario === 'string' && Number.isInteger(p.seed))
}

// Adds what isn't pinned yet; returns the entries added
function add(dir, entries) {
  if (!entries.length) return []
  const have = read(dir)
  const key = (p) => `${p.lane || 'after'}\0${p.scenario}\0${p.seed}`
  const seen = new Set(have.map(key))
  const found = new Date().toISOString().slice(0, 10)
  const added = []
  for (const e of entries) {
    if (seen.has(key(e))) continue
    seen.add(key(e))
    added.push(Object.assign({}, e, { found }))
  }
  if (added.length) fs.writeFileSync(path.join(dir, FILE), JSON.stringify({ seeds: [...have, ...added] }, null, 2) + '\n')
  return added
}

// n distinct random seeds
function random(n) {
  const out = new Set()
  while (out.size < n) out.add(crypto.randomInt(1, 2 ** 31 - 1))
  return [...out]
}

module.exports = { read, add, random, FILE }
