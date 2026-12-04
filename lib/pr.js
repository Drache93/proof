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
const style = require('./style')
const termsvg = require('./termsvg')
const { term } = require('./term')
const evidence = require('./evidence')

const START = '<!-- proof:start -->'
const END = '<!-- proof:end -->'
const RANK = { fail: 5, gap: 4, 'cant-run': 3, unproven: 2, pass: 1, waived: 0 }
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

// Where to read a file in the PR: a link to it at the report's commit, when the repo is known
function link(file, from, repo, sha) {
  const at = shown(file, from)
  const root = repoRoot(path.dirname(file))
  if (!repo || !sha || !root) return `<code>${html(at)}</code>`
  const rel = path.relative(root, file).split(path.sep).join('/')
  return `<a href="https://github.com/${repo}/blob/${sha}/${rel.split('/').map(encodeURIComponent).join('/')}"><code>${html(at)}</code></a>`
}

function html(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// proof's own output for the report, as proof prints it: ci's stages, then each target's rules
// after the change, before it, and the bugs put back. ANSI colour; cols wide.
function transcript(report, cols = 110) {
  const s = style.create({ color: true, columns: cols, env: {} })
  const T = term(s)
  const names = report.stages.map((x) => x.name)
  const w = Math.max(...names.map((x) => x.length))
  const tw = Math.max(0, ...report.targets.map((x) => x.length))
  let t = T.ciTitle({ name: report.profile || 'pr', seeds: report.seeds, maxSeeds: report.maxSeeds, fresh: report.fresh }, report.targets.length, names, report.base) + '\n'
  for (const st of report.stages) t += T.stageLines(st, w, tw)
  for (const label of report.targets) {
    for (const st of report.stages) {
      const r = st.targets.find((x) => x.target === label)
      if (!r) continue
      if (st.kind === 'after' || st.kind === 'lane') for (const run of r.runs || []) t += T.afterSection(run, st.kind === 'lane' ? st.name : 'after')
      if (r.before) t += T.beforeSection(r.before)
      if (r.bugs) t += T.bugsSection(r.bugs)
    }
  }
  t += '\n' + T.ciVerdict(Object.assign({ warnings: [] }, report), require('./ci').redCount)
  return t
}

// The transcript as text GitHub colours: a diff block, ✔ lines green and ✘ lines red
function diffBlock(text) {
  const lines = termsvg.parse(text).map((runs) => runs.map((r) => r.text).join(''))
  const mark = (l) => (/^\s*(✔|✅)/.test(l) ? '+ ' : /^\s*(✘|❌|○)/.test(l) ? '- ' : '  ')
  return ['```diff', ...lines.map((l) => (mark(l) + l).replace(/\s+$/, '')), '```']
}

// A check's failure, "1 failing: sync seed 1: line 56 `expect …`: no matching event", as lines
function failure(evidence) {
  const m = /^(?:\d+ failing: )?(.+?) seed (\S+): line (\d+) `(.+)`: (.+)$/.exec(plain(evidence))
  if (!m) return { lines: ['- ' + plain(evidence)] }
  return { scenario: m[1], seed: m[2], lines: [`  ${m[1]} seed ${m[2]}, line ${m[3]}`, `- ${m[4]}`, `- ${m[5]}`] }
}

// The events of one trace a rule's check looks at, in order
function traceLines(dir, scenario, seed, rule) {
  if (!dir || !rule || !rule.types) return null
  const file = path.join(dir, scenario, `${seed}.ndjson`)
  if (!fs.existsSync(file)) return null
  const types = new Set([...rule.types.anchors, ...rule.types.present, ...rule.types.absent])
  let evs
  try {
    evs = traces.read(file)
  } catch {
    return null
  }
  const hit = evs.filter((e) => types.has('*') || types.has(e.type)).slice(0, EXCERPT * 2)
  return hit.length ? hit.map((e) => `${String(e.seq).padStart(4)}  ${e.actor.padEnd(8)} ${e.type.padEnd(20)} ${JSON.stringify(e.data)}`) : null
}


// The page's block: proof's output as proof prints it (an image when card is given, else a
// diff block GitHub colours), then the screenshots, then folded away: why each rule that's new
// or failing fails, from its trace; the events passing checks judged; the output as text.
// report: a proof ci report.json; from: where proof works from; images: a base URL (or a
// function of a shot) screenshots are served from; card: the URL of the output drawn as an
// image; repo: owner/repo, for links; stale: a reason the report isn't for this commit
function render(report, { from = runner.base(), images = null, card = null, repo = null, stale = null } = {}) {
  const base = report.base || null
  const cmd = ['proof ci', report.profile && report.profile !== 'pr' ? `--profile ${report.profile}` : null, report.targets.length === 1 ? report.targets[0] : null, base ? `--base ${base}` : null].filter(Boolean).join(' ')
  const text = transcript(report)
  const said = termsvg.parse(text).map((runs) => runs.map((r) => r.text).join(''))
  const out = [START]
  if (stale) out.push('> [!WARNING]', `> **Stale**: ${stale}`, '')
  if (card) out.push(`<a href="${card}"><img src="${card}" alt="${html(said[said.length - 1] || 'proof ci')}" width="100%"></a>`, '')
  else out.push(...diffBlock(text), '')

  const notes = []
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
    const ctx = gather(report, label)
    const beforeTraces = {}
    for (const st of report.stages) {
      const r = st.targets.find((x) => x.target === label)
      if (r && r.before && r.before.traces) Object.assign(beforeTraces, r.before.traces)
    }
    const rules = new Map()
    for (const p of parts) {
      contracts.push(link(p.contract.file, from, repo, report.commit))
      for (const r of p.contract.rules) rules.set(p.name ? `${p.name}/${r.id}` : r.id, Object.assign({ part: p.name || '' }, r))
    }
    for (const [id, list] of ctx.results) {
      const rule = rules.get(id) || null
      const short = id.includes('/') && parts.length === 1 ? id.split('/').slice(1).join('/') : id
      const st = worst(list)
      if (st === 'fail') {
        const bad = list.find((x) => x.result.status === 'fail')
        const f = failure(manifest.evidence(bad.result))
        notes.push({ id: short, on: 'this PR', lines: f.lines, trace: f.scenario && traceLines(bad.traces, f.scenario, f.seed, rule) })
      }
      const b = (ctx.before.get(id) || [])[0]
      if (b && b.verdict === 'new' && b.evidence) {
        const f = failure(b.evidence)
        const dir = beforeTraces[((rule && rule.part) || 'case') + (b.lane && b.lane !== 'after' ? '@' + b.lane : '')]
        notes.push({ id: short, on: `<code>${html(base)}</code>`, lines: f.lines, trace: f.scenario && traceLines(dir, f.scenario, f.seed, rule) })
      }
      const ex = st === 'pass' && excerpt(rule, list)
      if (ex) evidence.push({ id: short, ex })
    }
  }

  // screenshots: a reviewer looks at them, so they're inline when they're hosted somewhere
  const shots = [...(report.shots || [])].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  if (shots.length) {
    const label = (x) => `${x.part ? x.part + '/' : ''}${x.scenario}@${x.lane} seed ${x.seed}: ${x.name}`
    if (images) {
      const src = typeof images === 'function' ? images : (x) => `${images.replace(/\/+$/, '')}/${shown(x.file, from).split('/').map(encodeURIComponent).join('/')}`
      out.push('<table>')
      for (let i = 0; i < shots.length; i += 2) out.push('<tr>' + shots.slice(i, i + 2).map((x) => `<td><a href="${src(x)}"><img src="${src(x)}" alt="${html(label(x))}" width="420"></a><br><sub>${html(label(x))}</sub></td>`).join('') + '</tr>')
      out.push('</table>', '')
    } else {
      out.push('Screenshots:', '')
      for (const x of shots) out.push(`- ${label(x)}: \`${shown(x.file, from)}\``)
      out.push('', "_Not shown: the screenshots aren't hosted. Give `--evidence <branch>` (or `--images <base-url>`) to show them here._", '')
    }
  }

  // folded: why each rule that fails, or failed before the change, does; the rest of the evidence
  for (const n of [...notes.filter((x) => x.on === 'this PR'), ...notes.filter((x) => x.on !== 'this PR')]) {
    out.push(`<details><summary>Why ${html(n.id)} fails on ${n.on}</summary>`, '', '```diff', ...n.lines, '```', '')
    if (n.trace) out.push('What the code did there:', '', '```text', ...n.trace, '```', '')
    out.push('</details>', '')
  }
  if (evidence.length) {
    out.push('<details><summary>The trace events each passing check judged</summary>', '')
    for (const { id, ex } of evidence) out.push(`**${id}**, ${ex.where}:`, '', '```text', ...ex.lines, '```', '')
    out.push('</details>', '')
  }
  if (card) out.push("<details><summary>proof's output, as text</summary>", '', ...diffBlock(text), '', '</details>', '')
  out.push(`<sub>Rules: ${[...new Set(contracts)].join(', ')} · rerun: <code>${html(cmd)}</code> · proof ${html(report.proof || '')}</sub>`, END)
  return out.join('\n') + '\n'
}

// Replaces the block between the markers in a PR body, or puts it at the top when there are
// none: proof's output is the first thing a reviewer reads. The rest of the body is never touched.
function replaceBlock(body, block) {
  block = block.replace(/\n+$/, '')
  body = body || ''
  const a = body.indexOf(START)
  const b = body.indexOf(END)
  if (a !== -1 && b > a) return body.slice(0, a) + block + body.slice(b + END.length)
  const rest = body.replace(/^\n+/, '').replace(/\n+$/, '')
  return block + '\n' + (rest ? '\n' + rest + '\n' : '')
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
// opts: targets, base, profile, from, staleOk, images, evidence (a branch), remote, repo, push, update, onProgress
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
  let repo = opts.repo || (opts.update ? ghTarget(opts.update).repo : null)
  let card = null
  let images = opts.images || null
  let published = null
  if (opts.evidence) {
    const root = repoRoot(here)
    if (!root) throw new PrError('--evidence needs a git repo')
    const remote = opts.remote || 'origin'
    if (!repo) {
      const r = spawnSync('git', ['remote', 'get-url', remote], { cwd: root, encoding: 'utf8' })
      repo = evidence.githubRepo(r.stdout) || evidence.githubRepo(remote)
    }
    if (!repo) throw new PrError(`--evidence: can't tell the GitHub repo from ${remote}: give --repo <owner>/<repo>`)
    const folder = report.commit ? report.commit.slice(0, 12) : 'uncommitted'
    const files = [{ path: 'proof.svg', data: termsvg.card(transcript(report), { title: `proof ci · ${folder}` }) }]
    const shots = new Map()
    for (const x of report.shots || []) {
      if (!fs.existsSync(x.file)) continue
      const rel = 'shots/' + [x.part, x.scenario, x.lane, String(x.seed), path.basename(x.file)].filter(Boolean).join('-').replace(/[^\w.-]+/g, '_')
      files.push({ path: rel, data: fs.readFileSync(x.file) })
      shots.set(x.file, rel)
    }
    published = evidence.publish(root, { remote, branch: opts.evidence, folder, files, push: !!opts.push })
    card = evidence.url(repo, opts.evidence, `${folder}/proof.svg`)
    images = (x) => (shots.has(x.file) ? evidence.url(repo, opts.evidence, `${folder}/${shots.get(x.file)}`) : '')
  }
  return { markdown: render(report, { from: here, images, card, repo, stale }), ok: !!report.ok, stale, report, evidence: published }
}

module.exports = { pr, render, transcript, freshness, replaceBlock, diff, update, START, END, PrError }
