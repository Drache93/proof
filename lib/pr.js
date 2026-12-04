// proof pr: the block a reviewer reads first in a pull request. Built from the contracts
// (requirements.md's acceptance criteria, rules, ## Bugs) and a proof ci report for the commit
// being reviewed: each claim, whether it's proven, what it was before the change, and which
// known bug it would have caught. The same report gives the same block, byte for byte, so CI
// can render it on every push; --update puts it between markers in the PR body with gh.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const runner = require('./runner')
const variant = require('./variant')
const manifest = require('./manifest')
const traces = require('./traces')
const { root: repoRoot, commit, dirty } = require('./git')

const START = '<!-- proof:start -->'
const END = '<!-- proof:end -->'
const BREAK = '  \n'
const RANK = { fail: 5, gap: 4, 'cant-run': 3, unproven: 2, pass: 1, waived: 0 }
const MARK = { pass: '✅', fail: '❌', gap: '⚠️', 'cant-run': '⚠️', unproven: '⚠️', waived: '➖' }
const EXCERPT = 8

class PrError extends Error {
  constructor(message) {
    super(message)
    this.name = 'PrError'
  }
}

// Is the report for the code being reviewed: HEAD, with no changes on top?
// { stale: false } or { stale: true, reason }
function freshness(report, dir) {
  const repo = repoRoot(dir)
  if (!repo) return { stale: true, reason: `${dir} isn't in a git repo, so the report can't be tied to a commit` }
  const head = commit(repo, 'HEAD')
  if (!report.commit) return { stale: true, reason: "the report doesn't say which commit it is for (made by an older proof): rerun proof ci" }
  if (report.commit !== head) return { stale: true, reason: `the report is for ${report.commit.slice(0, 12)}, but HEAD is ${String(head).slice(0, 12)}: rerun proof ci` }
  if (report.dirty) return { stale: true, reason: `the report was made with uncommitted changes on top of ${report.commit.slice(0, 12)}: commit them and rerun proof ci` }
  const changed = dirty(repo)
  if (changed.length) return { stale: true, reason: `the tree has uncommitted changes (${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ', …' : ''}): commit them and rerun proof ci` }
  return { stale: false }
}

function plain(s) {
  return String(s || '')
    .split('\n')[0]
    .replace(/\s+/g, ' ')
    .trim()
}

function cell(s, max = 160) {
  const t = plain(s)
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

// Where a contract file is, for the reader: relative to where proof works from, or to its own repo
function shown(file, from) {
  const rel = path.relative(from, file)
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/')
  const repo = repoRoot(path.dirname(file))
  return repo ? path.basename(repo) + '/' + path.relative(repo, file).split(path.sep).join('/') : file
}

// Everything the report says about one target, keyed by rule (part/ID in a feature)
function gather(report, label) {
  const results = new Map()
  const before = new Map()
  const bugs = []
  for (const st of report.stages) {
    const r = st.targets.find((x) => x.target === label)
    if (!r) continue
    for (const run of r.runs || []) {
      for (const x of run.manifest.rules) {
        const id = run.label ? `${run.label}/${x.id}` : x.id
        if (!results.has(id)) results.set(id, [])
        // a waiver is listed on every lane's run: once is enough
        if (x.status === 'waived' && results.get(id).length) continue
        results.get(id).push({ lane: st.kind === 'lane' ? st.name : 'after', result: x, traces: run.traces, builds: run.manifest.builds || [] })
      }
    }
    if (r.before) for (const x of r.before.rules) {
      if (!before.has(x.id)) before.set(x.id, [])
      before.get(x.id).push(Object.assign({ ref: r.before.ref || st.base }, x))
    }
    if (r.bugs) {
      for (const b of r.bugs) {
        // a bug in a part catches with its part's rules (ID) or another's (part/ID)
        const part = b.name.includes('/') ? b.name.split('/')[0] : null
        const q = (id) => (part && !id.includes('/') ? `${part}/${id}` : id)
        bugs.push(Object.assign({}, b, { by: (b.by || []).map(q), met: (b.met || []).map(q), caughtBy: (b.caughtBy || []).map(q) }))
      }
    }
  }
  return { results, before, bugs }
}

function worst(list) {
  return list.reduce((a, x) => (RANK[x.result.status] > RANK[a] ? x.result.status : a), 'waived')
}

// "sync, restart · mixed lane vs v1.2.1 · 40 runs"
function summary(rule, list) {
  const live = list.filter((x) => x.result.status !== 'waived')
  const cmd = live.find((x) => x.result.command)
  if (cmd) return `\`${cmd.result.command}\``
  const scen = !rule ? '' : rule.scenarios === '*' ? 'every scenario' : rule.scenarios.join(', ')
  const lanes = [...new Set(live.filter((x) => x.lane !== 'after').map((x) => {
    const b = x.builds.map((y) => y.label).filter(Boolean)
    return `${x.lane} lane${b.length ? ' vs ' + [...new Set(b)].join(', ') : ''}`
  }))]
  const runs = live.reduce((n, x) => n + (x.result.runs || 0), 0)
  return [scen, ...lanes, runs ? `${runs} run${runs === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ')
}

// The lines under a rule: how it's proven, before the change, the bugs it catches
function ruleLines(id, rule, list, ctx) {
  const st = worst(list)
  const lines = []
  const sum = summary(rule, list)
  if (st === 'pass') lines.push(`proven by ${id}${sum ? ' on ' + sum : ''}`)
  else {
    const bad = list.find((x) => x.result.status === st)
    const lane = bad.lane !== 'after' ? ` on the ${bad.lane} lane` : ''
    lines.push(`${MARK[st]} ${id} ${manifest.LABEL[st]}${lane}: ${cell(manifest.evidence(bad.result))}`)
  }
  for (const b of ctx.before.get(id) || []) {
    const on = b.lane && b.lane !== 'after' ? ` (${b.lane} lane)` : ''
    if (b.verdict === 'new') lines.push(`↳ before this change${on}: ❌ ${cell(b.evidence) || manifest.LABEL[b.before]}`)
    else if (b.verdict === 'held') lines.push(`↳ before this change${on}: guard held ✅`)
    else if (b.verdict === 'flagged') lines.push(`↳ before this change${on}: ⚠️ met too, so it tests nothing this change adds`)
    else if (b.verdict === 'broken') lines.push(`↳ before this change${on}: ❌ guard not met: ${cell(b.evidence)}`)
    else if (b.verdict === 'regressed') lines.push(`↳ before this change${on}: met, and not met now ❌`)
    else if (b.verdict === 'cant-run') lines.push(`↳ before this change${on}: ⚠️ couldn't run at the base`)
  }
  for (const b of ctx.bugs) {
    if (b.by.includes(id)) lines.push(`↳ bug put back: ${b.name} caught ✅`)
    else if (b.status === 'missed' && b.met.includes(id)) lines.push(`↳ bug put back: ${b.name} missed ❌ (still met with it)`)
  }
  return { status: st, lines }
}

function claim(title, status, body) {
  return `**${title}**  ${MARK[status]}` + BREAK + body.join(BREAK)
}

// A short run of the trace events that satisfied a rule's check, from its first passing run
function excerpt(rule, list) {
  if (!rule || !rule.ast || !rule.types) return null
  const types = new Set([...rule.types.anchors, ...rule.types.present, ...rule.types.absent])
  const scenarios = rule.scenarios === '*' ? null : rule.scenarios
  for (const x of list) {
    if (x.result.status !== 'pass' || !x.traces || !fs.existsSync(x.traces)) continue
    const names = fs.readdirSync(x.traces).filter((n) => (scenarios ? scenarios.includes(n.split('~')[0]) : true) && fs.statSync(path.join(x.traces, n)).isDirectory()).sort()
    for (const n of names) {
      const seeds = fs.readdirSync(path.join(x.traces, n)).filter((f) => f.endsWith('.ndjson')).sort((a, b) => parseInt(a) - parseInt(b))
      if (!seeds.length) continue
      let evs
      try {
        evs = traces.read(path.join(x.traces, n, seeds[0]))
      } catch {
        continue
      }
      const hit = evs.filter((e) => types.has('*') || types.has(e.type)).slice(0, EXCERPT)
      if (!hit.length) continue
      const where = `${n}${x.lane !== 'after' ? '@' + x.lane : ''} seed ${seeds[0].replace(/\.ndjson$/, '')}`
      return { where, lines: hit.map((e) => `${String(e.seq).padStart(4)}  ${e.actor.padEnd(8)} ${e.type.padEnd(20)} ${JSON.stringify(e.data)}`) }
    }
  }
  return null
}

// The markdown block. report: a proof ci report.json; from: where proof works from (paths are
// shown relative to it); images: a base URL screenshots are served from; stale: a reason to say
// the report isn't for this commit
function render(report, { from = runner.base(), images = null, stale = null } = {}) {
  const ok = !!report.ok
  const sha = report.commit ? report.commit.slice(0, 12) : 'an unknown commit'
  const cmd = ['proof ci', report.profile && report.profile !== 'pr' ? `--profile ${report.profile}` : null, report.base ? `--base ${report.base}` : null].filter(Boolean).join(' ')
  const head = ok ? `✅ green at ${sha}` : `❌ red at ${sha}${report.stopped ? ` (stopped at ${report.stopped})` : ''}`
  const out = [START, `## 🧾 Proof  ${head} · \`${cmd}\``, '']
  if (stale) out.push(`> ⚠️ **Stale**: ${stale}`, '')

  const claims = []
  const also = []
  const unproven = []
  const waived = []
  const evidence = []
  const contracts = []
  for (const label of report.targets) {
    let target
    try {
      target = runner.resolveTarget(label)
    } catch (err) {
      throw new PrError(`${label}: ${err.message}`)
    }
    const parts = variant.partsOf(target)
    const feature = target.kind === 'feature' ? require('./feature').loadFeature(target.dirs || target.dir) : null
    const acs = feature ? (feature.requirements ? feature.requirements.acs : []) : parts[0].contract.requirements ? parts[0].contract.requirements.acs : []
    const ctx = gather(report, label)
    const rules = new Map()
    for (const p of parts) {
      contracts.push(shown(p.contract.file, from))
      for (const r of p.contract.rules) rules.set(p.name ? `${p.name}/${r.id}` : r.id, r)
    }
    const placed = new Set()
    for (const ac of acs) {
      const ids = [...rules.keys()].filter((id) => rules.get(id).covers.includes(ac.id))
      const body = []
      let st = 'pass'
      for (const id of ids) {
        placed.add(id)
        const list = ctx.results.get(id) || []
        if (!list.length) continue
        const r = ruleLines(id, rules.get(id), list, ctx)
        if (r.status === 'waived') continue
        if (RANK[r.status] > RANK[st]) st = r.status
        body.push(...r.lines)
        const ex = r.status === 'pass' && excerpt(rules.get(id), list)
        if (ex) evidence.push({ id, ex })
      }
      if (!body.length) {
        st = 'cant-run'
        body.push(`⚠️ no rule proves it here`)
      }
      claims.push({ status: st, text: claim(`${ac.id}: ${plain(ac.text)}`, st, body) })
    }
    for (const [id, list] of ctx.results) {
      const rule = rules.get(id) || null
      const st = worst(list)
      if (st === 'waived') {
        waived.push(`- ${id}${list[0].result.title ? ' ' + plain(list[0].result.title) : ''}: ${plain(list[0].result.reason)}`)
        continue
      }
      if (st === 'gap' || st === 'cant-run' || st === 'unproven') {
        const bad = list.find((x) => x.result.status === st)
        unproven.push(`- ⚠️ **${id}** ${plain(bad.result.title)}: ${manifest.LABEL[st]}: ${cell(manifest.evidence(bad.result))}`)
      }
      if (placed.has(id)) continue
      const r = ruleLines(id, rule, list, ctx)
      also.push({ status: r.status, text: claim(`${id}: ${plain(list[0].result.title)}`, r.status, r.lines) })
      const ex = r.status === 'pass' && !acs.length && excerpt(rule, list)
      if (ex) evidence.push({ id, ex })
    }
  }

  // failing claims first, then the rest in the contract's order
  const order = (list) => [...list.filter((c) => c.status === 'fail'), ...list.filter((c) => c.status !== 'fail')]
  for (const c of order(claims)) out.push(c.text, '')
  if (also.length) {
    if (claims.length) out.push('### Also proven', '')
    for (const c of order(also)) out.push(c.text, '')
  }
  if (!claims.length && !also.length) out.push('_No rules ran._', '')

  // screenshots: a reviewer looks at them, so they're inline when they're hosted somewhere
  const shots = [...(report.shots || [])].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  if (shots.length) {
    out.push('### Screenshots', '')
    const label = (x) => `${x.part ? x.part + '/' : ''}${x.scenario}@${x.lane} seed ${x.seed}: ${x.name}`
    if (images) {
      const base = images.replace(/\/+$/, '')
      for (const x of shots) out.push(`![${label(x)}](${base}/${shown(x.file, from).split('/').map(encodeURIComponent).join('/')})`)
    } else {
      for (const x of shots) out.push(`- ${label(x)}: \`${shown(x.file, from)}\``)
      out.push('', "_Not shown: the screenshots aren't committed. Give `--images <base-url>` where they're hosted (an evidence branch, an artifact) to show them here._")
    }
    out.push('')
  }

  if (unproven.length) {
    out.push('### ⚠️ Not proven', '')
    out.push(...unproven)
    out.push('')
  }
  if (evidence.length) {
    out.push('<details><summary>Evidence: the trace events each check judged</summary>', '')
    for (const { id, ex } of evidence) out.push(`**${id}**, ${ex.where}:`, '', '```text', ...ex.lines, '```', '')
    out.push('</details>', '')
  }
  if (waived.length) {
    out.push(`<details><summary>Not proven here: ${waived.length} rule${waived.length === 1 ? '' : 's'} waived</summary>`, '', ...waived, '', '</details>', '')
  }
  const list = [...new Set(contracts)].map((c) => '`' + c + '`').join(', ')
  out.push(`Review ${list} first: if the rules say the right thing and they're green, the change is proven.`, END)
  return out.join('\n') + '\n'
}

// Replaces the block between the markers in a PR body, or puts it after the body's first
// "## " section when there are none (at the end when there's no such section). The rest of
// the body is never touched.
function replaceBlock(body, block) {
  block = block.replace(/\n+$/, '')
  body = body || ''
  const a = body.indexOf(START)
  const b = body.indexOf(END)
  if (a !== -1 && b > a) return body.slice(0, a) + block + body.slice(b + END.length)
  const lines = body.split('\n')
  const first = lines.findIndex((l) => /^## /.test(l))
  if (first !== -1) {
    const next = lines.findIndex((l, i) => i > first && /^## /.test(l))
    if (next !== -1) {
      const head = lines.slice(0, next).join('\n').replace(/\n+$/, '')
      return head + '\n\n' + block + '\n\n' + lines.slice(next).join('\n')
    }
  }
  return (body.replace(/\n+$/, '') ? body.replace(/\n+$/, '') + '\n\n' : '') + block + '\n'
}

// The lines that change between two bodies: the parts before and after that are the same are left out
function diff(a, b) {
  const x = a.split('\n')
  const y = b.split('\n')
  let i = 0
  while (i < x.length && i < y.length && x[i] === y[i]) i++
  let j = 0
  while (j < x.length - i && j < y.length - i && x[x.length - 1 - j] === y[y.length - 1 - j]) j++
  const out = []
  for (const l of x.slice(i, x.length - j)) out.push('- ' + l)
  for (const l of y.slice(i, y.length - j)) out.push('+ ' + l)
  return out.join('\n')
}

// gh, for the PR body: owner/repo#n
function ghTarget(spec) {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(spec || '')
  if (!m) throw new PrError(`--update takes <owner>/<repo>#<number>, not "${spec}"`)
  return { repo: m[1], number: m[2] }
}

function gh(args, input) {
  const r = spawnSync(process.env.PROOF_GH || 'gh', args, { encoding: 'utf8', input })
  if (r.error) throw new PrError(`gh: ${r.error.message}`)
  if (r.status !== 0) throw new PrError(`gh ${args.slice(0, 2).join(' ')}: ${(r.stderr || '').trim().split('\n').pop()}`)
  return r.stdout
}

// Reads the PR body, puts the block in, and (with write) writes it back.
// { changed, diff, written }
function update(spec, block, { write = false } = {}) {
  const t = ghTarget(spec)
  const body = JSON.parse(gh(['pr', 'view', t.number, '--repo', t.repo, '--json', 'body'])).body || ''
  const next = replaceBlock(body, block)
  const out = { changed: next !== body, diff: diff(body, next), written: false }
  if (write && out.changed) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-pr-'))
    try {
      fs.writeFileSync(path.join(tmp, 'body.md'), next)
      gh(['pr', 'edit', t.number, '--repo', t.repo, '--body-file', path.join(tmp, 'body.md')])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
    out.written = true
  }
  return out
}

// The block for the current commit: from a report (from), or by running proof ci.
// opts: targets, base, profile, from, staleOk, images, onProgress
// { markdown, ok, stale, report }
async function pr(opts = {}) {
  const here = runner.base()
  let report
  let stale = null
  if (opts.from) {
    const file = path.resolve(here, opts.from)
    try {
      report = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      throw new PrError(`--from ${opts.from}: ${err.message}`)
    }
    const f = freshness(report, here)
    if (f.stale) {
      if (!opts.staleOk) throw new PrError(`${f.reason} (or give --stale-ok to render it with a stale banner)`)
      stale = f.reason
    }
    if (opts.targets && opts.targets.length) report = Object.assign({}, report, { targets: report.targets.filter((t) => opts.targets.includes(t)) })
  } else {
    const repo = repoRoot(here)
    const changed = repo ? dirty(repo) : []
    if (changed.length) throw new PrError(`the tree has uncommitted changes (${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ', …' : ''}): commit them first, so the proof is for a commit`)
    report = await require('./ci').ci({ targets: opts.targets || [], profile: opts.profile || 'pr', base: opts.base || null, onProgress: opts.onProgress })
  }
  return { markdown: render(report, { from: here, images: opts.images || null, stale }), ok: !!report.ok, stale, report }
}

module.exports = { pr, render, freshness, replaceBlock, diff, update, START, END, PrError }
