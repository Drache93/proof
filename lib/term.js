// proof's human output, as text with ANSI colour: the rule table, the before and bugs sections,
// ci's stage lines and verdict. The CLI prints it; proof pr draws the same text as a terminal
// card for the PR, so what a reviewer sees is exactly what proof printed.
const os = require('os')
const { fit, wrap, STATUS } = require('./style')
const manifest = require('./manifest')
const variant = require('./variant')

const BUGSTYLE = { caught: ['✔', 'green'], missed: ['✘', 'red'], stale: ['?', 'yellow'], unavailable: ['⊘', 'dim'], 'cant-run': ['⊘', 'dim'] }
const VERDICTSTYLE = { held: ['✔', 'green'], new: ['✔', 'green'], flagged: ['!', 'yellow'], standing: ['✔', 'green'], repo: ['–', 'grey'], 'not-run': ['–', 'grey'], broken: ['✘', 'red'], regressed: ['✘', 'red'], 'cant-run': ['⊘', 'dim'] }
const STAGESTYLE = { passed: ['✔', 'green'], failed: ['✘', 'red'], skipped: ['–', 'grey'], 'cant-run': ['⊘', 'dim'], empty: ['–', 'grey'] }


// Text for people: scratch checkouts and the home folder left out of paths, so a path reads as
// it does in the repo ('app-runtime/src/index.ts')
function clean(text, root = process.cwd()) {
  let t = String(text || '').replace(/[^\s'"`(]*\/proof-variant-[^/\s]+\/tree\//g, '')
  if (root && root !== '/') t = t.split(root.replace(/\/+$/, '') + '/').join('')
  const home = os.homedir()
  if (home && home !== '/') t = t.split(home).join('~')
  return t
}

// Why a rule wasn't met, without what the line already says: "20 failing: picker-rows seed 1:
// exited with 1: SyntaxError: X" is "picker-rows seed 1: SyntaxError: X"
// "picker-rows seed 1: X" as where it happened and why: rules failing on the same why share it
function split(text) {
  const m = /^([\w.~-]+(?:@[\w.-]+)?) seed \d+: (.+)$/.exec(text)
  return m ? { where: m[1], why: m[2] } : { where: null, why: text }
}
const MARKS = '①②③④⑤⑥⑦⑧⑨'

function reason(evidence) {
  return clean(evidence)
    .replace(/^\d+ failing: /, '')
    .replace(/^`[^`]*` exited with (\d+)(?::\s*)?/, (m, code) => `exited with ${code}: `)
    .replace(/(?:\s*\/\s*){2,}/g, ' / ')
    .replace(/: \/ /, ': ')
    .replace(/(?:\s*\/\s*)+$/, '')
    .replace(/: $/, '')
    .replace(/: exited with \d+: (?=\S)/, ': ')
    .replace(/\s+/g, ' ')
    .trim()
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const RANK = { fail: 5, gap: 4, 'cant-run': 3, unproven: 2, pass: 1, waived: 0 }

// s: a style from lib/style's create()
function term(s) {
  function title(cmd, ...rest) {
    return s.teal(s.bold('proof ' + cmd)) + '  ' + rest.filter(Boolean).join(s.dim(' · ')) + '\n'
  }

  // The rule table: the part's own rules, then one group per rule set (rules it
  // inherits, or its own rules answering the set), then what it waived
  function ruleTable(rules, { contract } = {}) {
    const live = rules.filter((r) => r.status !== 'waived')
    const sets = []
    for (const r of live) {
      const key = r.inherited ? 'inherit · ' + r.inherited : r.answers ? 'answer · ' + r.answers : null
      if (key && !sets.includes(key)) sets.push(key)
    }
    const groups = [
      [contract || 'rules', live.filter((r) => !r.inherited && !r.answers)],
      ...sets.map((key) => [key, live.filter((r) => (r.inherited ? 'inherit · ' + r.inherited : r.answers ? 'answer · ' + r.answers : null) === key)]),
      ['waived', rules.filter((r) => r.status === 'waived')]
    ].filter(([, list]) => list.length)
    const idw = Math.max(0, ...rules.map((r) => r.id.length))
    const pad = 2 + 2 + idw + 2
    const lines = []
    for (const [name, list] of groups) {
      lines.push('', '  ' + s.dim(name))
      for (const r of list) {
        const head = `  ${s.status(r.status)} ${s.bold(r.id)}${' '.repeat(idw - r.id.length)}  `
        // A waiver of a rule whose title isn't known reads best as one line: the ID and why
        if (!r.title && r.status === 'waived') {
          lines.push(head + s.dim(fit(r.reason, s.columns - pad)))
          continue
        }
        lines.push(head + fit(r.title, s.columns - pad))
        if (['fail', 'gap', 'cant-run', 'unproven', 'waived'].includes(r.status)) {
          const blocked = r.blocked ? ` (blocked on ${r.blocked})` : ''
          for (const l of wrap(manifest.evidence(r) + blocked, s.columns - pad, 3)) lines.push(' '.repeat(pad) + s.dim(l))
        }
      }
    }
    return lines.join('\n') + '\n'
  }

  // One line per bug: its verdict, then (dim) why
  function bugLine(b, width, evidence = true) {
    const [sym, color] = BUGSTYLE[b.status]
    const pad = 2 + 2 + width + 2
    const text = b.status === 'caught' ? `caught by ${variant.caughtBy(b)}${b.met.length ? s.dim(` · ${b.met.join(', ')} met anyway`) : ''}` : b.status === 'missed' ? s.red(`missed: ${b.met.join(', ')} met with the bug put back`) : s[color](b.status) + s.dim(': ' + b.reason)
    let t = `  ${s[color](sym)} ${s.bold(b.name)}${' '.repeat(Math.max(0, width - b.name.length))}  ${b.status === 'caught' || b.status === 'missed' ? text : ''}`
    if (b.status !== 'caught' && b.status !== 'missed') t += s[color](b.status === 'cant-run' ? "can't run" : b.status)
    t += '\n'
    const why = b.status === 'caught' ? evidence && b.evidence : b.status === 'missed' ? null : b.reason
    if (why) for (const l of wrap(why, s.columns - pad, 2)) t += ' '.repeat(pad) + s.dim(l) + '\n'
    return t
  }

  // "after desktop  the code as it is · 1 scenario runs", then its rule table
  function afterSection(run, lane = 'after') {
    const what = lane === 'after' ? 'the code as it is' : `lane ${lane}`
    return '\n' + s.teal(s.bold('after')) + (run.label ? ' ' + s.bold(run.label) : '') + '  ' + s.dim(`${what} · ${run.manifest.runs} scenario runs`) + '\n' + ruleTable(run.manifest.rules, { contract: run.manifest.contract })
  }

  // The rules against the code before the change: new, guard held, or a problem
  function beforeSection(before) {
    let t = '\n' + s.teal(s.bold('before')) + '  ' + s.dim(`the code at ${before.ref}, the contract as it is now`) + '\n\n'
    const name = (x) => x.id + (x.lane ? ` on ${x.lane}` : '')
    const idw = Math.max(0, ...before.rules.map((x) => name(x).length))
    const pad = 2 + 2 + idw + 2
    for (const x of before.rules) {
      const [sym, color] = VERDICTSTYLE[x.verdict]
      t += `  ${s[color](sym)} ${s.bold(name(x))}${' '.repeat(idw - name(x).length)}  ${s[color === 'green' ? 'bold' : color](variant.verdictText(x))}\n`
      if (x.guard) t += ' '.repeat(pad) + s.dim(fit('guard: ' + x.guard, s.columns - pad)) + '\n'
      if (x.evidence && x.verdict !== 'held') for (const l of wrap(`${manifest.LABEL[x.before]} before: ${x.evidence}`, s.columns - pad, 2)) t += ' '.repeat(pad) + s.dim(l) + '\n'
    }
    return t
  }

  function bugsSection(bugs) {
    let t = '\n' + s.teal(s.bold('bugs')) + '  ' + s.dim("each put back into the code as it is, on its catching rules' lanes") + '\n\n'
    if (!bugs.length) t += '  ' + s.dim('none listed under ## Bugs') + '\n'
    const bw = Math.max(0, ...bugs.map((b) => b.name.length))
    for (const b of bugs) t += bugLine(b, bw)
    return t
  }

  // "✔ proven: every rule met after the change, 1 new rule not met before it, …"
  function provenLine(v) {
    const caught = v.bugs.filter((b) => b.status === 'caught').length
    const isNew = v.before ? v.before.rules.filter((x) => x.verdict === 'new').length : 0
    const held = v.before ? v.before.rules.filter((x) => x.verdict === 'held').length : 0
    const summary = [`every rule met after the change`, v.before && `${isNew} new rule${isNew === 1 ? '' : 's'} not met before it, ${plural(held, 'guard')} held`, `${caught} of ${plural(v.bugs.length, 'bug')} caught`].filter(Boolean).join(', ')
    return v.ok ? s.green(s.bold('✔ proven: ') + summary) + '\n' : s.red(s.bold(`✘ not proven: ${plural(v.failures.length, 'problem')}`)) + '\n'
  }

  // proof ci's header: the profile, targets and stages
  function ciTitle(profile, targets, stages, base) {
    return title('ci', s.teal(profile.name || profile), plural(targets, 'target'), stages.map((x) => (x === 'before' && base ? `before (${base})` : x)).join(' → '), profile.seeds && `≥${profile.seeds} seeds`, profile.maxSeeds && `≤${profile.maxSeeds} seeds`, profile.fresh && 'fresh seeds')
  }

  // One stage of proof ci: a line per target, with its problems and warnings under it.
  // w: the widest stage name; tw: the widest target
  function stageLines(st, w, tw) {
    const pad = 2 + w + 2 + 2 + tw + 2
    const name = st.name.padEnd(w)
    if (!st.targets.length) {
      const [sym, color] = STAGESTYLE[st.status]
      return `  ${s.bold(name)}  ${s[color](sym)} ${s.dim(st.status === 'skipped' ? 'skipped' + (st.note ? ': ' + st.note : '') : st.note || st.status)}\n`
    }
    let t = ''
    st.targets.forEach((r, i) => {
      const problems = r.problems || []
      const warnings = r.warnings || []
      const [sym, color] = problems.length ? ['✘', 'red'] : r.unavailable || r.cantRun ? ['⊘', 'dim'] : r.none ? ['–', 'grey'] : ['✔', 'green']
      const detail = r.summary ? r.summary : r.unavailable ? "can't run: " + r.unavailable : s.counts(r.counts || {}) + (r.scenarioRuns ? s.dim(`  (${r.scenarioRuns} scenario runs)`) : '')
      t += `  ${i ? ' '.repeat(w) : s.bold(name)}  ${s[color](sym)} ${r.target.padEnd(tw)}  ${r.unavailable || r.none ? s.dim(fit(detail, s.columns - pad)) : detail}\n`
      for (const x of problems) for (const l of wrap('✘ ' + x, s.columns - pad, 3)) t += ' '.repeat(pad) + s.red(l) + '\n'
      for (const x of warnings) for (const l of wrap('! ' + x, s.columns - pad, 2)) t += ' '.repeat(pad) + s.yellow(l) + '\n'
    })
    return t
  }

  // "✔ green: 4 stages, 1 target, nothing failed" or "✘ red: … at <stage>"
  function ciVerdict(v, redCount) {
    const ran = v.stages.filter((x) => x.status !== 'skipped').length
    const skipped = v.stages.filter((x) => x.status === 'skipped' && x.note && /failed$/.test(x.note)).map((x) => x.name)
    if (v.ok) return s.green(s.bold('✔ green: ') + `${plural(ran, 'stage')}, ${plural(v.targets.length, 'target')}, nothing failed`) + (v.warnings.length ? s.yellow(` · ${plural(v.warnings.length, 'warning')}`) : '') + '\n'
    return s.red(s.bold(`✘ red: ${redCount(v)} at ${v.stopped}`) + (skipped.length ? `; skipped ${skipped.join(', ')}` : '')) + '\n'
  }


  // Every rule of a ci report, once each, as a short story: what it says, how it's met now (its
  // scenarios and runs, its command, or its lane), and what it was before the change and why.
  // report: a proof ci report (or ci's result); root: the repo, for paths
  function story(report, { root = process.cwd() } = {}) {
    let t = ''
    for (const label of report.targets) {
      const rows = new Map()
      const order = []
      let before = null
      let bugs = []
      for (const st of report.stages) {
        const r = st.targets.find((x) => x.target === label)
        if (!r) continue
        if (r.before) before = r.before
        if (r.bugs) bugs = r.bugs
        if (st.kind !== 'after' && st.kind !== 'lane') continue
        const lane = st.kind === 'lane' ? st.name : 'after'
        for (const run of r.runs || []) {
          for (const x of run.manifest.rules) {
            const key = (run.label ? run.label + '/' : '') + x.id
            if (!rows.has(key)) {
              rows.set(key, { key, part: run.label, contract: run.manifest.contract, x, lanes: [] })
              order.push(key)
            }
            const row = rows.get(key)
            if (x.status === 'waived') continue
            if (row.x.status === 'waived' || RANK[x.status] > RANK[row.x.status]) row.x = Object.assign({}, x, { scenarios: x.scenarios || row.x.scenarios })
            row.lanes.push({ lane, x })
          }
        }
      }
      const beforeOf = (row) => (before ? before.rules.filter((b) => b.id === row.key || (!row.part && b.id === row.x.id)) : [])
      const bugsOf = (row) =>
        bugs.filter((b) => {
          const part = b.name.includes('/') ? b.name.split('/')[0] : null
          const q = (id) => (part && !id.includes('/') ? `${part}/${id}` : id)
          return (b.by || []).map(q).includes(row.key) || (b.status === 'missed' && (b.met || []).map(q).includes(row.key))
        })
      const group = (row) => (row.x.status === 'waived' ? 'waived' : row.x.inherited ? 'inherit · ' + row.x.inherited : row.x.answers ? 'answer · ' + row.x.answers : row.contract || 'rules')
      const parts = [...new Set(order.map((k) => rows.get(k).part || ''))]
      if (report.targets.length > 1) t += '\n' + s.teal(s.bold(label)) + '\n'
      // a why that stopped several rules before the change is said once, and each rule points to it
      const failedBefore = (before ? before.rules : []).filter((b) => b.evidence && ['new', 'broken', 'cant-run'].includes(b.verdict))
      const count = new Map()
      for (const b of failedBefore) {
        const why = split(reason(b.evidence)).why
        count.set(why, (count.get(why) || 0) + 1)
      }
      const marks = new Map([...count].filter(([, n]) => n > 1).slice(0, MARKS.length).map(([why], i) => [why, MARKS[i]]))
      if (marks.size) {
        t += '\n  ' + s.dim(`before the change, at ${before.ref}: what stopped more than one rule`) + '\n'
        for (const [why, mark] of marks) {
          const lines = wrap(why, s.columns - 6, 3)
          t += `  ${mark}  ${s.red(lines[0])}\n` + lines.slice(1).map((l) => '     ' + s.red(l) + '\n').join('')
        }
      }
      const said = (b) => {
        const { where, why } = split(reason(b.evidence))
        const at = where && b.lane ? where.replace('@' + b.lane, '') : where
        return marks.has(why) ? `${marks.get(why)}${at ? ' in ' + at : ''}` : b.lane ? reason(b.evidence).replace('@' + b.lane + ' ', ' ') : reason(b.evidence)
      }
      for (const part of parts) {
        const list = order.map((k) => rows.get(k)).filter((r) => (r.part || '') === part)
        const groups = []
        for (const r of list) if (!groups.includes(group(r))) groups.push(group(r))
        groups.sort((a, b) => (a === 'waived') - (b === 'waived'))
        const idw = Math.max(0, ...list.map((r) => r.x.id.length))
        const pad = 2 + 2 + idw + 2
        const w = s.columns - pad - 8
        if (part) t += '\n' + s.teal(s.bold(part)) + '\n'
        for (const g of groups) {
          t += '\n  ' + s.dim(g) + '\n'
          const byId = (a, b) => a.x.id.localeCompare(b.x.id, 'en', { numeric: true })
          for (const r of list.filter((x) => group(x) === g).sort(byId)) {
            const x = r.x
            t += `  ${s.status(x.status)} ${s.bold(x.id)}${' '.repeat(idw - x.id.length)}  ${fit(x.title || '', s.columns - pad)}\n`
            const line = (label, text, color) => {
              const lines = wrap(text, w, 3)
              t += ' '.repeat(pad) + s.dim(label.padEnd(8)) + (color ? s[color](lines[0]) : lines[0]) + '\n'
              for (const l of lines.slice(1)) t += ' '.repeat(pad + 8) + (color ? s[color](l) : s.dim(l)) + '\n'
            }
            if (x.status === 'waived') {
              line('waived', clean(x.reason, root), 'grey')
              continue
            }
            // now: met or not, and how
            const how = r.lanes.map(({ lane, x: y }) => {
              const parts = []
              if (lane !== 'after') parts.push(`${lane} lane`)
              if (y.command) parts.push(`cmd ${fit(clean(y.command, root), Math.max(20, w - 12))}`)
              else if (y.scenarios) parts.push(y.scenarios === '*' ? 'every scenario' : `${y.scenarios.length === 1 ? 'scenario' : 'scenarios'} ${y.scenarios.join(', ')}`)
              if (!y.command && y.runs) parts.push(plural(y.runs, 'run'))
              if (lane !== 'after' && y.shots && y.shots.length) parts.push(`shows ${y.shots.join(', ')}`)
              return parts.join(' · ')
            })
            const label = STATUS[x.status] ? STATUS[x.status].label : x.status
            const sym = STATUS[x.status] ? STATUS[x.status].symbol : ''
            if (x.status === 'pass') line('now', `${sym} ${label} · ${how.join('; ')}`, 'green')
            else line('now', `${sym} ${label} · ${reason(manifest.evidence(x))}`, x.status === 'fail' || x.status === 'gap' ? 'red' : 'yellow')
            if (x.noShots) line('shots', `none · ${clean(x.noShots, root)}`, 'grey')
            // before: what it was at the base, and why
            // not met before on each of its lanes: one line, each lane's why
            const fresh = beforeOf(r).filter((b) => b.verdict === 'new')
            if (fresh.length) line('before', '✘ not met · ' + fresh.map((b) => (fresh.length > 1 ? `${b.lane || 'after'}: ` : '') + said(b)).join('; '), 'red')
            for (const b of beforeOf(r)) {
              const on = b.lane ? ` (${b.lane} lane)` : ''
              if (b.verdict === 'new') continue
              else if (b.verdict === 'held') line('before', `✔ met${on} · guard: ${clean(b.guard, root)}`, 'green')
              else if (b.verdict === 'standing') line('before', `✔ met${on} · a standing rule, held on every change`, 'green')
              else if (b.verdict === 'not-run') line('before', `– not run before: lane ${b.lane} runs on the change only`, 'grey')
              else if (b.verdict === 'repo') line('before', `– a repo rule: judged on this change, not the base`, 'grey')
              else if (b.verdict === 'flagged') line('before', `! met too${on} · so it tests nothing this change adds`, 'yellow')
              else if (b.verdict === 'broken') line('before', `✘ not met${on} · a guard, so it broke: ${said(b)}`, 'red')
              else if (b.verdict === 'regressed') line('before', `✘ met${on} · and not now: it regressed`, 'red')
              else if (b.verdict === 'cant-run') line('before', `⊘ can't run${on} · ${said(b)}`, 'yellow')
            }
            for (const b of bugsOf(r)) {
              const name = b.name.split('/').pop()
              if (b.status === 'caught') line('bug', `catches ${name} (${b.from}): put back, this rule fails`, 'green')
              else line('bug', `misses ${name} (${b.from}): put back, this rule still holds`, 'red')
            }
          }
        }
      }
    }
    return t
  }

  return { story, title, ruleTable, bugLine, afterSection, beforeSection, bugsSection, provenLine, ciTitle, stageLines, ciVerdict, STATUS }
}

module.exports = { term, clean, reason, BUGSTYLE, VERDICTSTYLE, STAGESTYLE }
