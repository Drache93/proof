// proof's human output, as text with ANSI colour: the rule table, the before and bugs sections,
// ci's stage lines and verdict. The CLI prints it; proof pr draws the same text as a terminal
// card for the PR, so what a reviewer sees is exactly what proof printed.
const { fit, wrap, STATUS } = require('./style')
const manifest = require('./manifest')
const variant = require('./variant')

const BUGSTYLE = { caught: ['✔', 'green'], missed: ['✘', 'red'], stale: ['?', 'yellow'], unavailable: ['⊘', 'dim'], 'cant-run': ['⊘', 'dim'] }
const VERDICTSTYLE = { held: ['✔', 'green'], new: ['✔', 'green'], flagged: ['!', 'yellow'], broken: ['✘', 'red'], regressed: ['✘', 'red'], 'cant-run': ['⊘', 'dim'] }
const STAGESTYLE = { passed: ['✔', 'green'], failed: ['✘', 'red'], skipped: ['–', 'grey'], 'cant-run': ['⊘', 'dim'], empty: ['–', 'grey'] }

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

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

  return { title, ruleTable, bugLine, afterSection, beforeSection, bugsSection, provenLine, ciTitle, stageLines, ciVerdict, STATUS }
}

module.exports = { term, BUGSTYLE, VERDICTSTYLE, STAGESTYLE }
