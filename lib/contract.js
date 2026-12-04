// Reads a contract markdown file: rules (### ID: title, fields, a ```check
// block) and the event catalogue (the ## Events table).
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const { execFileSync } = require('child_process')
const lang = require('./lang')

const RULE = /^###\s+([A-Z][A-Z0-9]*-\d+[a-z]?)\s*:\s*(.+?)\s*$/
const FIELD = /^-\s+([a-z][a-z ]*?)\s*:\s*(.*)$/
const PROOFS = new Set(['determinism', 'internals', 'real-run', 'human'])

class ContractError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ContractError'
  }
}

function list(value) {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseEvents(lines, start) {
  const volatile = new Map()
  const declared = new Set()
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    if (/^#{1,2}\s/.test(line) && i > start) break
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1)
    const names = [...(cells[0] || '').matchAll(/`([A-Za-z][\w.-]*)`/g)].map((m) => m[1])
    if (!names.length) continue
    const vol = []
    for (const cell of cells.slice(1)) {
      for (const m of cell.matchAll(/`([\w.]+)`\s*\(volatile\)/g)) vol.push(m[1])
    }
    for (const n of names) {
      declared.add(n)
      if (vol.length) volatile.set(n, vol)
    }
  }
  return { declared, volatile }
}

function parseContract(text, file = 'contract.md') {
  const lines = text.split(/\r?\n/)
  const title = lines.find((l) => /^#\s/.test(l))
  const name = title ? (/([\w.-]+@[\w.-]+)/.exec(title) || [null, title.replace(/^#\s*/, '')])[1] : path.basename(file)
  const rules = []
  let events = { declared: new Set(), volatile: new Map() }
  let current = null
  let inCheck = null
  let inWaivers = false
  let inBugs = false
  const waivers = new Map()
  const bugs = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (inCheck) {
      if (/^```\s*$/.test(line)) {
        if (inCheck.kind === 'paths') current.pathList = inCheck.lines.map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
        else current.check = { source: inCheck.lines.join('\n'), line: inCheck.start }
        inCheck = null
      } else inCheck.lines.push(line)
      continue
    }
    if (/^##\s+Events\b/.test(line)) events = parseEvents(lines, i)
    if (/^##\s+Waivers\b/.test(line)) inWaivers = true
    else if (/^#{1,3}\s/.test(line)) inWaivers = false
    if (/^##\s+Bugs\b/.test(line)) inBugs = true
    else if (/^#{1,3}\s/.test(line)) inBugs = false
    if (inBugs) {
      current = null
      // | Bug | From | Caught by |: a known bug, where it comes from, and the rules that must catch it
      const bug = bugRow(line, i + 1)
      if (bug) bugs.push(bug)
      continue
    }
    if (inWaivers) {
      // - SET-03: why this part doesn't answer it
      const w = /^-\s+([A-Z][A-Z0-9]*-\d+[a-z]?)\s*:\s*(.+)$/.exec(line)
      if (w) waivers.set(w[1], w[2].trim())
      continue
    }
    const rule = RULE.exec(line)
    if (rule) {
      current = { id: rule[1], title: rule[2], line: i + 1, fields: {}, check: null }
      rules.push(current)
      continue
    }
    if (/^#{1,3}\s/.test(line)) {
      current = null
      continue
    }
    if (!current) continue
    // ```check, or ```ruby check so GitHub highlights it (the first word picks the highlighter)
    if (/^```(?:[\w+-]+\s+)?check\s*$/.test(line)) {
      if (current.check) throw new ContractError(`${file}:${i + 1}: ${current.id} has two check blocks`)
      inCheck = { kind: 'check', start: i + 2, lines: [] }
      continue
    }
    // ```text paths: every path a decision point may take, for a `check: paths` rule
    if (/^```(?:[\w+-]+\s+)?paths\s*$/.test(line)) {
      inCheck = { kind: 'paths', start: i + 2, lines: [] }
      continue
    }
    const f = FIELD.exec(line)
    if (f && !current.check) current.fields[f[1]] = f[2].trim()
  }
  if (inCheck) throw new ContractError(`${file}: unclosed check block in ${current.id}`)

  const ids = new Set()
  for (const r of rules) {
    if (ids.has(r.id)) throw new ContractError(`${file}:${r.line}: rule ${r.id} is defined twice`)
    ids.add(r.id)
    r.proof = list(r.fields.proof || '')
    for (const p of r.proof) {
      if (!PROOFS.has(p)) throw new ContractError(`${file}:${r.line}: ${r.id} has unknown proof "${p}"`)
    }
    r.human = r.proof.includes('human')
    const sc = r.fields.scenario || ''
    r.scenarios = /^every scenario$/i.test(sc) ? '*' : list(sc)
    r.seeds = r.fields.seeds ? Number(r.fields.seeds) : 1
    if (!Number.isInteger(r.seeds) || r.seeds < 1) throw new ContractError(`${file}:${r.line}: ${r.id} seeds must be a whole number`)
    r.blocked = r.fields['blocked on'] || null
    r.covers = list(r.fields.covers || '')
    // Rules in this contract (ID) or another part of the feature (part/ID) this one depends on
    r.relies = list(r.fields['relies on'] || '')
    // A guard is behaviour that existed before the change and must not break: met before it, and after
    r.guard = r.fields.guard || null
    const js = /^js\s+(\S+)$/.exec(r.fields.check || '')
    r.custom = js ? path.resolve(path.dirname(file), js[1]) : null
    // A command whose exit code is the evidence: a repo check, not a trace check
    const cmd = /^cmd\s+`?(.+?)`?$/.exec(r.fields.check || '')
    r.command = cmd ? cmd[1] : null
    // Path coverage across every run: each listed path taken somewhere, and no path taken that isn't listed
    r.chaos = /^chaos$/.test(r.fields.check || '')
    const paths = /^paths\s+(\S+)$/.exec(r.fields.check || '')
    r.paths = paths ? { type: paths[1], list: r.pathList || [] } : null
    if (r.paths && !r.paths.list.length) throw new ContractError(`${file}:${r.line}: ${r.id} is a paths check with no paths block`)
    if (r.paths && events.declared.size && !events.declared.has(r.paths.type)) throw new ContractError(`${file}: ${r.id} uses event "${r.paths.type}", which isn't in the Events table`)
    if (r.check) {
      try {
        r.ast = lang.parse(r.check.source, r.check.line)
      } catch (err) {
        throw new ContractError(`${file}: ${r.id}: ${err.message}`)
      }
      r.types = lang.eventTypes(r.ast)
      if (events.declared.size) {
        const all = new Set([...r.types.anchors, ...r.types.absent, ...r.types.present])
        for (const t of all) {
          if (t !== '*' && !events.declared.has(t)) throw new ContractError(`${file}: ${r.id} uses event "${t}", which isn't in the Events table`)
        }
      }
    }
    if (!r.human && !r.ast && !r.custom && !r.command && !r.paths && !r.chaos) {
      r.problem = 'no check block, and proof is not human'
    }
  }
  for (const [id] of waivers) if (rules.some((r) => r.id === id)) throw new ContractError(`${file}: ${id} is both a rule and waived`)
  return { file, name, rules, events, waivers, bugs }
}

// Where a bug comes from:
//   fix <sha>              the reverse of the commit that fixed it (git history is the store)
//   ref <name>             <name>.patch on the proof-bugs branch, under the case's folder
//   <path>.patch           a patch file in the repo, relative to the contract
//   wrn <path>.wrn.tar.gz  a rabbit-warren export (not supported yet)
function bugSource(text) {
  const s = text.replace(/`/g, '').trim()
  let m
  if ((m = /^fix\s+([0-9a-f]{7,40})$/i.exec(s))) return { kind: 'fix', sha: m[1].toLowerCase() }
  if ((m = /^ref\s+([\w.-]+)$/.exec(s))) return { kind: 'ref', name: m[1] }
  if ((m = /^wrn\s+(\S+)$/.exec(s))) return { kind: 'wrn', file: m[1] }
  if ((m = /^(\S+\.(?:patch|diff))$/.exec(s))) return { kind: 'patch', file: m[1] }
  return null
}

function bugRow(line, n) {
  if (!line.startsWith('|')) return null
  const cells = line
    .split('|')
    .slice(1, -1)
    .map((c) => c.replace(/`/g, '').trim())
  if (!cells.length || /^:?-+:?$/.test(cells[0]) || /^bug$/i.test(cells[0])) return null
  const bug = { name: cells[0], from: cells[1] || '', source: bugSource(cells[1] || ''), caughtBy: list(cells[2] || ''), line: n }
  if (!/^[\w.-]+$/.test(bug.name)) bug.problem = `bug "${bug.name}": a name is letters, digits, ".", "_" and "-"`
  else if (!bug.source) bug.problem = `bug ${bug.name}: "${bug.from}" isn't a source; use fix <sha>, ref <name> or <path>.patch`
  else if (!bug.caughtBy.length) bug.problem = `bug ${bug.name}: no rule says it catches it (Caught by)`
  return bug
}

// Rule sets: rule files a repo's config points at, kept outside the contract.
// Every proof.json from the contract's folder up to the repo root (the folder
// holding .git) may list "rulesets"; outermost first, each source once.
//   { "from": "<path or git url>", "ref": "<40-hex sha>", "path": "<file in that repo>", "as": "inherit" | "answer" }
// inherit: the set's rules join the part's. answer: the part answers each rule
// with its own rule of the same ID, or waives it under ## Waivers.
function configChain(dir) {
  const chain = []
  let d = path.resolve(dir)
  for (;;) {
    const f = path.join(d, 'proof.json')
    if (fs.existsSync(f)) chain.unshift(f)
    if (fs.existsSync(path.join(d, '.git')) || path.dirname(d) === d) return chain
    d = path.dirname(d)
  }
}

function rulesetEntries(dir) {
  const out = []
  const seen = new Set()
  for (const file of configChain(dir)) {
    let config
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      throw new ContractError(`${file}: ${err.message}`)
    }
    if (config.rulesets !== undefined && !Array.isArray(config.rulesets)) throw new ContractError(`${file}: "rulesets" must be a list`)
    const list = [...(config.rulesets || [])]
    // the old part-level "rules": "<path>" is an inherit entry
    if (typeof config.rules === 'string') list.push({ from: config.rules })
    for (const raw of list) {
      const e = typeof raw === 'string' ? { from: raw } : Object.assign({}, raw)
      if (!e || typeof e.from !== 'string' || !e.from) throw new ContractError(`${file}: a ruleset entry needs "from"`)
      e.as = e.as || 'inherit'
      if (e.as !== 'inherit' && e.as !== 'answer') throw new ContractError(`${file}: ruleset ${e.from} has "as": "${e.as}"; use "inherit" or "answer"`)
      e.config = file
      if (e.ref !== undefined) {
        if (!/^[0-9a-f]{40}$/.test(e.ref)) throw new ContractError(`${file}: ruleset ${e.from} has ref "${e.ref}"; pin a full 40-character commit sha, not a branch or tag`)
        if (!e.path) throw new ContractError(`${file}: ruleset ${e.from} needs "path", the file in that repo`)
        // a local repo path is relative to the config, like every other path in it
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(e.from) && !/^[\w.-]+@[^:]+:/.test(e.from)) e.from = path.resolve(path.dirname(file), e.from)
        e.source = `${e.from}#${e.ref}:${e.path}`
      } else {
        e.source = path.resolve(path.dirname(file), e.from, e.path || '')
      }
      if (seen.has(e.source)) continue
      seen.add(e.source)
      out.push(e)
    }
  }
  return out
}

function cacheDir(url) {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(base, 'proof', 'rulesets', crypto.createHash('sha256').update(url).digest('hex').slice(0, 16))
}

// A file at a pinned commit of a git repo, fetched once into the cache
function gitFile(e) {
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const dir = cacheDir(e.from)
  let have = false
  if (fs.existsSync(path.join(dir, '.git'))) {
    try {
      git(dir, 'cat-file', '-e', e.ref + '^{commit}')
      have = true
    } catch {}
  }
  if (!have) {
    if (process.env.PROOF_OFFLINE === '1') throw new ContractError(`${e.config}: ruleset ${e.from} at ${e.ref} isn't cached and PROOF_OFFLINE=1`)
    fs.mkdirSync(dir, { recursive: true })
    try {
      if (!fs.existsSync(path.join(dir, '.git'))) git(dir, 'init', '-q')
      git(dir, 'fetch', '-q', '--depth', '1', e.from, e.ref)
    } catch (err) {
      throw new ContractError(`${e.config}: can't fetch ruleset ${e.from} at ${e.ref}: ${String(err.stderr || err.message).trim()}`)
    }
  }
  try {
    return git(dir, 'show', `${e.ref}:${e.path}`)
  } catch (err) {
    throw new ContractError(`${e.config}: ruleset ${e.from} at ${e.ref} has no ${e.path}`)
  }
}

function readSet(e) {
  if (e.ref) return { text: gitFile(e), file: `${e.from}@${e.ref.slice(0, 12)}:${e.path}` }
  if (!fs.existsSync(e.source)) throw new ContractError(`${e.config}: ruleset ${e.source} doesn't exist`)
  return { text: fs.readFileSync(e.source, 'utf8'), file: e.source }
}

// An answer set is read for its IDs and titles only: its checks are the usual shape, not runnable as they stand
function headings(text, file) {
  const title = text.split('\n').find((l) => /^#\s/.test(l))
  const name = title ? (/([\w.-]+@[\w.-]+)/.exec(title) || [null, title.replace(/^#\s*/, '')])[1] : path.basename(file)
  const rules = []
  for (const line of text.split('\n')) {
    const m = RULE.exec(line)
    if (m) rules.push({ id: m[1], title: m[2] })
  }
  return { name, rules }
}

function applyRulesets(c, file) {
  c.rulesets = []
  const owner = new Map(c.rules.map((r) => [r.id, null]))
  for (const e of rulesetEntries(path.dirname(file))) {
    const { text, file: from } = readSet(e)
    const set = e.as === 'inherit' ? parseContract(text, from) : headings(text, from)
    c.rulesets.push({ name: set.name, as: e.as, source: e.source, titles: new Map(set.rules.map((r) => [r.id, r.title])) })
    if (e.as === 'answer') continue
    for (const r of set.rules) {
      if (owner.has(r.id)) {
        const other = owner.get(r.id)
        if (other === null) throw new ContractError(`${file}: ${r.id} is a rule of the ${set.name} rule set; waive it under ## Waivers instead of redefining it`)
        throw new ContractError(`${file}: ${r.id} is defined by both the ${other} and ${set.name} rule sets`)
      }
      owner.set(r.id, set.name)
      if (c.waivers.has(r.id)) continue
      r.inherited = set.name
      c.rules.push(r)
    }
    for (const t of set.events.declared) c.events.declared.add(t)
    for (const [t, v] of set.events.volatile) if (!c.events.volatile.has(t)) c.events.volatile.set(t, v)
  }
  // a part's rule answering an answer set is shown under that set
  for (const s of c.rulesets) if (s.as === 'answer') for (const r of c.rules) if (!r.inherited && !r.answers && s.titles.has(r.id)) r.answers = s.name
}

function loadContract(file) {
  const c = parseContract(fs.readFileSync(file, 'utf8'), file)
  applyRulesets(c, file)
  const req = path.join(path.dirname(file), 'requirements.md')
  if (fs.existsSync(req)) c.requirements = parseRequirements(fs.readFileSync(req, 'utf8'))
  else if (fs.existsSync(path.join(path.dirname(file), '..', 'requirements.md'))) c.feature = path.basename(path.resolve(path.dirname(file), '..'))
  return c
}

// The title of a rule some rule set defines, for a waiver of it
function setTitle(c, id) {
  for (const s of c.rulesets || []) if (s.titles.has(id)) return s.titles.get(id)
  return ''
}

// Acceptance criteria, written as **AC1:** ... in requirements.md
function parseRequirements(text) {
  const acs = []
  for (const m of text.matchAll(/\*\*(AC\d+[a-z]?)\s*:\*\*\s*(.*)/g)) acs.push({ id: m[1], text: m[2].trim() })
  return { acs }
}

// Problems a reviewer should see before any code is written
// inFeature: coverage and cross-part links are checked by lintFeature instead
function lintContract(c, { inFeature = false } = {}) {
  const errors = []
  const warnings = []
  const ids = new Set(c.rules.map((r) => r.id))
  for (const r of c.rules) {
    for (const dep of r.relies) {
      if (dep.includes('/')) {
        if (!inFeature) warnings.push(`${r.id}: relies on ${dep} in another part; lint the feature to check it`)
      } else if (!ids.has(dep)) errors.push(`${r.id}: relies on ${dep}, which isn't a rule here`)
    }
  }
  for (const r of c.rules) {
    if (r.problem) errors.push(`${r.id}: ${r.problem}`)
    if ((r.ast || r.custom || r.paths) && !r.command && Array.isArray(r.scenarios) && !r.scenarios.length) errors.push(`${r.id}: has a check but no scenario`)
    if (!r.proof.length) errors.push(`${r.id}: no proof kind`)
    if (r.blocked) warnings.push(`${r.id}: blocked on ${r.blocked}`)
  }
  if (inFeature) {
    // checked across every part by lintFeature
  } else if (c.requirements) {
    const ids = new Set(c.requirements.acs.map((a) => a.id))
    const covered = new Set()
    for (const r of c.rules) {
      for (const ac of r.covers) {
        if (!ids.has(ac)) errors.push(`${r.id}: covers ${ac}, which isn't in requirements.md`)
        covered.add(ac)
      }
    }
    for (const a of c.requirements.acs) if (!covered.has(a.id)) errors.push(`${a.id} is not covered by any rule: ${a.text}`)
  } else if (c.feature) {
    warnings.push(`part of feature ${c.feature}: run \`proof lint ${c.feature}\` to check coverage across its parts`)
  } else warnings.push('no requirements.md next to the contract, so coverage is not checked')
  for (const set of c.rulesets || []) {
    if (set.as !== 'answer') continue
    for (const [id, title] of set.titles) {
      if (!ids.has(id) && !(c.waivers && c.waivers.has(id))) errors.push(`${id} (${title}) from the ${set.name} rule set isn't answered: write it as a rule, or waive it with a reason under ## Waivers`)
    }
  }
  for (const [id] of c.waivers || []) if (!(c.rulesets || []).some((set) => set.titles.has(id))) warnings.push(`${id} is waived, but no rule set defines it`)
  const b = require('./bugs').lint(c, { inFeature })
  errors.push(...b.errors)
  warnings.push(...b.warnings)
  const used = new Set()
  for (const r of c.rules) if (r.types) for (const k of ['anchors', 'absent', 'present']) for (const t of r.types[k]) used.add(t)
  for (const r of c.rules) if (r.paths) used.add(r.paths.type)
  for (const t of c.events.declared) if (!used.has(t)) warnings.push(`event ${t} is declared but no rule uses it`)
  return { errors, warnings }
}

module.exports = { parseContract, loadContract, lintContract, parseRequirements, rulesetEntries, configChain, readSet, bugSource, setTitle, ContractError }
