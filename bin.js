#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const { command, flag, arg, summary, description, header, footer, bail, sloppy } = require('paparam')
const proof = require('./index')
const { create, fit, wrap, STATUS } = require('./lib/style')
const { version } = require('./package.json')

// Human output only: --json and the MCP server never go through these
const s = create({ stream: process.stdout })
const e = create({ stream: process.stderr })

function out(value, json, text) {
  process.stdout.write(json ? JSON.stringify(value, null, 2) + '\n' : text(value))
}

function title(cmd, ...rest) {
  return s.teal(s.bold('proof ' + cmd)) + '  ' + rest.filter(Boolean).join(s.dim(' · ')) + '\n'
}

function int(value, name, fallback) {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} takes a whole number, not "${value}"`)
  return n
}

// --rule ID,ID and --rules (the plural people type) may each be given more than once
function ruleIds(flags) {
  const ids = [...(flags.rule || []), ...(flags.rules || [])].flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean)
  return ids.length ? ids : null
}

// A contract file, a case folder, or a case name
function contractPath(p) {
  if (fs.existsSync(p) && fs.statSync(p).isFile()) return p
  return path.join(proof.runner.resolveCase(p), 'contract.md')
}

// Not met: a check that failed, or a gap (a rule with no check yet)
function notMet(r) {
  return r.status === 'fail' || r.status === 'gap'
}

function kind(r) {
  return r.ast ? 'check' : r.custom ? 'custom' : r.command ? 'cmd' : r.paths ? 'paths' : r.chaos ? 'chaos' : r.gap ? 'gap' : '-'
}

function line(ev) {
  return `${s.dim(String(ev.seq).padStart(5))}  ${ev.actor.padEnd(10)} ${s.bold(ev.type.padEnd(22))} ${s.dim(JSON.stringify(ev.data))}`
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
        for (const l of wrap(proof.manifest.evidence(r) + blocked, s.columns - pad, 3)) lines.push(' '.repeat(pad) + s.dim(l))
      }
    }
  }
  return lines.join('\n') + '\n'
}

function regressions(regressed, fixed = []) {
  let t = ''
  if (regressed.length) t += s.red(s.bold('✘ Met in the baseline, not met now: ') + regressed.map((d) => `${d.id} (${STATUS[d.now].label})`).join(', ')) + '\n'
  if (fixed.length) t += s.green('✔ Newly met since the baseline: ' + fixed.map((d) => d.id).join(', ')) + '\n'
  return t
}

// One updating line on a terminal while scenarios run; nothing anywhere else
function progress(stream) {
  if (!stream.isTTY) return { update() {}, stop() {} }
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
  let text = 'starting'
  let i = 0
  const draw = () => stream.write('\r\x1b[2K' + e.teal(frames[i++ % frames.length]) + ' ' + fit(text, (stream.columns || 80) - 3))
  const timer = setInterval(draw, 80)
  timer.unref()
  let crashed = 0
  return {
    update(ev) {
      const where = [ev.stage, ev.target, ev.part].filter(Boolean).join(' · ') + (ev.stage || ev.target || ev.part ? ' · ' : '')
      if (ev.type === 'stage') text = `${ev.stage}`
      else if (ev.type === 'lane') text = `${where}getting lane ${ev.lane} ready: builds, sandbox, services`
      else if (ev.type === 'command') text = `${where}${ev.id}: ${ev.command}`
      else {
        if (ev.type === 'done' && ev.crashed) crashed++
        text = `${where}${ev.scenario}${ev.lane && ev.lane !== 'after' ? '@' + ev.lane : ''} seed ${ev.seed} · ${ev.done}/${ev.total} runs${crashed ? ` · ${crashed} crashed` : ''}`
      }
      draw()
    },
    stop() {
      clearInterval(timer)
      stream.write('\r\x1b[2K')
    }
  }
}

function seedsOf(seeds) {
  if (!seeds.size) return 'no scenarios to run'
  return [...seeds].map(([scenario, n]) => `${scenario} ×${n}`).join(', ')
}

async function run({ args, flags }) {
  const asJson = flags.json
  const opts = { rules: ruleIds(flags), seeds: int(flags.seeds, 'seeds'), mode: flags.mode, rebaseline: !!flags.rebaseline, lane: flags.lane || 'after', fresh: !!flags.fresh }
  const target = proof.runner.resolveTarget(args.case)
  const bugNames = list(flags.bug)
  if (flags.at || bugNames.length || flags.bugs) return runVariants(target, flags, opts, bugNames)
  const live = asJson ? progress({}) : progress(process.stderr)
  opts.onProgress = live.update
  if (target.kind === 'feature') {
    if (!asJson) process.stdout.write(title('run', s.teal(path.basename(target.dir)), `feature: ${proof.feature.loadFeature(target.dirs || target.dir).parts.map((p) => p.name).join(', ')}`, opts.lane !== 'after' && `lane ${opts.lane}`, opts.mode && `${opts.mode} order`))
    let r
    try {
      r = await proof.feature.runFeature(target.dirs || target.dir, opts)
    } finally {
      live.stop()
    }
    out(r, asJson, (v) => {
      let t = ''
      for (const p of v.manifest.parts) {
        t += '\n' + s.teal(s.bold(p.part)) + '  ' + s.dim(`${p.manifest.contract} · ${p.manifest.mode} order · ${p.manifest.runs} scenario runs`) + '\n'
        if (p.manifest.unavailable) t += '  ' + s.dim(`⊘ lane ${opts.lane} can't run: ${p.manifest.unavailable}`) + '\n'
        t += ruleTable(p.manifest.rules, { contract: p.manifest.contract })
      }
      t += '\n' + regressions(v.manifest.regressed) + s.counts(v.manifest.counts) + '\n'
      for (const w of v.warnings || []) t += s.yellow('! ' + w) + '\n'
      t += s.dim(`manifest  ${v.files.md}`) + '\n'
      for (const p of v.manifest.parts) t += s.dim(`traces    ${p.part}: ${p.traces}`) + '\n'
      return t
    })
    process.exitCode = r.manifest.parts.some((p) => p.manifest.rules.some((x) => notMet(x))) || r.manifest.regressed.length ? 1 : 0
    return
  }
  let elsewhere = []
  if (!asJson) {
    const c = proof.runner.loadVariant(target.dir, null, opts.lane)
    const plan = proof.runner.plan(c, opts)
    process.stdout.write(title('run', s.teal(c.contract.name), opts.lane !== 'after' && `lane ${opts.lane}`, `${opts.mode || c.config.mode} order`, seedsOf(plan.seeds), opts.rules && `only ${opts.rules.join(', ')}`))
    // rules judged on other lanes aren't in this run: say where they are
    elsewhere = [...new Set(c.contract.rules.flatMap((r) => proof.lanes.ofRule(r)).filter((l) => l !== opts.lane))]
  }
  let r
  try {
    r = await proof.runner.run(target.dir, opts)
  } finally {
    live.stop()
  }
  out(r, asJson, (v) => {
    const m = v.manifest
    return (
      (m.unavailable ? '\n  ' + s.dim(`⊘ lane ${opts.lane} can't run: ${m.unavailable}`) + '\n' : '') +
      ruleTable(m.rules, { contract: m.contract }) +
      '\n' +
      regressions(m.regressed, m.fixed) +
      s.counts(m.counts) +
      s.dim(`  (${m.runs} scenario runs)`) +
      '\n' +
      s.dim(`manifest  ${v.files.md}`) +
      '\n' +
      s.dim(`traces    ${v.traces}`) +
      '\n' +
      (m.shots && m.shots.length ? s.dim(`shots     ${m.shots.length}: ${path.dirname(path.dirname(path.dirname(m.shots[0].file)))}`) + '\n' : '') +
      (v.pinned && v.pinned.length ? s.yellow(`! pinned ${v.pinned.length} failing fresh seed${v.pinned.length === 1 ? '' : 's'} in pinned-seeds.json: commit it`) + '\n' : '') +
      (v.warnings || []).map((w) => s.yellow('! ' + w) + '\n').join('') +
      (elsewhere.length ? s.dim(`other lanes: ${elsewhere.join(', ')} (proof run --lane <name>, or proof ci)`) + '\n' : '') +
      (v.baselined ? s.teal('Saved as the baseline.') + '\n' : '')
    )
  })
  process.exitCode = r.manifest.rules.some((x) => notMet(x)) || r.manifest.regressed.length > 0 ? 1 : 0
}

// --bug a --bug b,c
function list(values) {
  return [...(values || [])].flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean)
}

const BUGSTYLE = { caught: ['✔', 'green'], missed: ['✘', 'red'], stale: ['?', 'yellow'], unavailable: ['⊘', 'dim'], 'cant-run': ['⊘', 'dim'] }
const VERDICTSTYLE = { held: ['✔', 'green'], new: ['✔', 'green'], flagged: ['!', 'yellow'], broken: ['✘', 'red'], regressed: ['✘', 'red'], 'cant-run': ['⊘', 'dim'] }

// One line per bug: its verdict, then (dim) why
function bugLine(b, width, evidence = true) {
  const [sym, color] = BUGSTYLE[b.status]
  const pad = 2 + 2 + width + 2
  const text = b.status === 'caught' ? `caught by ${proof.variant.caughtBy(b)}${b.met.length ? s.dim(` · ${b.met.join(', ')} met anyway`) : ''}` : b.status === 'missed' ? s.red(`missed: ${b.met.join(', ')} met with the bug put back`) : s[color](b.status) + s.dim(': ' + b.reason)
  let t = `  ${s[color](sym)} ${s.bold(b.name)}${' '.repeat(Math.max(0, width - b.name.length))}  ${b.status === 'caught' || b.status === 'missed' ? text : ''}`
  if (b.status !== 'caught' && b.status !== 'missed') t += s[color](b.status === 'cant-run' ? "can't run" : b.status)
  t += '\n'
  const why = b.status === 'caught' ? evidence && b.evidence : b.status === 'missed' ? null : b.reason
  if (why) for (const l of wrap(why, s.columns - pad, 2)) t += ' '.repeat(pad) + s.dim(l) + '\n'
  return t
}

// proof run --at <ref> | --bug <name> | --bugs: the same contract against another version of the code
async function runVariants(target, flags, opts, bugNames) {
  if (flags.at && (bugNames.length || flags.bugs)) throw new Error('--at and --bug are different variants: give one or the other')
  if (opts.rebaseline) throw new Error('--rebaseline: a variant never becomes the baseline')
  const asJson = flags.json
  const parts = proof.variant.partsOf(target)
  const jobs = []
  if (flags.at) for (const p of parts) jobs.push({ part: p, spec: { at: flags.at }, label: `at ${flags.at}` })
  else {
    const found = proof.variant.findBugs(parts, bugNames, !!flags.bugs)
    if (!found.length) throw new Error(`no bugs listed under ## Bugs in ${parts.map((p) => path.relative(process.cwd(), p.contract.file) || p.contract.file).join(', ')}`)
    for (const e of found) jobs.push({ part: e.part, spec: { bug: e.bug }, entry: e, label: `bug ${e.bug.name} (${e.bug.from})` })
  }
  const results = []
  let failed = false
  for (const job of jobs) {
    const live = asJson ? progress({}) : progress(process.stderr)
    const where = job.part.name ? s.teal(s.bold(job.part.name)) + ' ' : ''
    if (!asJson) {
      const c = proof.runner.loadVariant(job.part.dir, null, opts.lane)
      process.stdout.write((results.length ? '\n' : '') + title('run', where + s.teal(c.contract.name), job.label, opts.lane !== 'after' && `lane ${opts.lane}`, `${opts.mode || c.config.mode} order`, seedsOf(proof.runner.plan(c, opts).seeds), opts.rules && `only ${opts.rules.join(', ')}`))
    }
    let ran
    try {
      ran = await proof.variant.runVariant([{ dir: job.part.dir, label: job.part.name }], job.spec, Object.assign({}, opts, { onProgress: live.update }))
    } finally {
      live.stop()
    }
    const r = ran.runs[0] && ran.runs[0].result
    const v = job.entry ? proof.variant.verdict(job.entry.bug, ran, (id, label) => (label && label !== job.part.name ? `${label}/${id}` : id)) : null
    if (ran.status !== 'ran' || r.manifest.rules.some((x) => notMet(x))) failed = true
    results.push({ name: ran.name, part: job.part.name, status: ran.status, reason: ran.reason || null, at: flags.at || null, bug: job.entry ? job.entry.bug.name : null, verdict: v, manifest: r ? r.manifest : null, traces: r ? r.traces : null, files: r ? r.files : null })
    if (asJson) continue
    if (!r) {
      const st = ran.status === 'stale' ? s.yellow('? stale') : s.dim('⊘ unavailable')
      process.stdout.write(`\n${st}${s.dim(': ' + ran.reason)}\n`)
      continue
    }
    const m = r.manifest
    let t = ruleTable(m.rules, { contract: m.contract }) + '\n'
    if (v) t += bugLine(Object.assign({ name: job.entry.bug.name }, v), job.entry.bug.name.length, false).replace(/^ {2}/, '')
    t += s.counts(m.counts) + s.dim(`  (${m.runs} scenario runs)`) + '\n'
    t += s.dim(`manifest  ${r.files.md}`) + '\n' + s.dim(`traces    ${r.traces}`) + '\n'
    process.stdout.write(t)
  }
  if (asJson) out({ variants: results }, true)
  process.exitCode = failed ? 1 : 0
}

async function prove({ args, flags }) {
  const asJson = flags.json
  const target = proof.runner.resolveTarget(args.case)
  const parts = proof.variant.partsOf(target)
  const live = asJson ? progress({}) : progress(process.stderr)
  const nbugs = parts.reduce((n, p) => n + (p.contract.bugs || []).length, 0)
  if (!asJson) {
    const name = target.kind === 'feature' ? path.basename(target.dir) : parts[0].contract.name
    process.stdout.write(title('prove', s.teal(name), 'after', flags.base && `before (${flags.base})`, `${nbugs} bug${nbugs === 1 ? '' : 's'}`, flags.mode && `${flags.mode} order`, flags.strict && 'strict'))
  }
  let r
  try {
    r = await proof.variant.prove(target, { base: flags.base, strict: !!flags.strict, seeds: int(flags.seeds, 'seeds'), mode: flags.mode, onProgress: live.update })
  } finally {
    live.stop()
  }
  out(r, asJson, (v) => {
    let t = ''
    for (const run of v.after.runs) {
      t += '\n' + s.teal(s.bold('after')) + (run.label ? ' ' + s.bold(run.label) : '') + '  ' + s.dim(`the code as it is · ${run.manifest.runs} scenario runs`) + '\n'
      t += ruleTable(run.manifest.rules, { contract: run.manifest.contract })
    }
    if (v.before) {
      t += '\n' + s.teal(s.bold('before')) + '  ' + s.dim(`the code at ${v.before.ref}, the contract as it is now`) + '\n\n'
      const name = (x) => x.id + (x.lane ? ` on ${x.lane}` : '')
      const idw = Math.max(0, ...v.before.rules.map((x) => name(x).length))
      const pad = 2 + 2 + idw + 2
      for (const x of v.before.rules) {
        const [sym, color] = VERDICTSTYLE[x.verdict]
        t += `  ${s[color](sym)} ${s.bold(name(x))}${' '.repeat(idw - name(x).length)}  ${s[color === 'green' ? 'bold' : color](proof.variant.verdictText(x))}\n`
        if (x.guard) t += ' '.repeat(pad) + s.dim(fit('guard: ' + x.guard, s.columns - pad)) + '\n'
        if (x.evidence && x.verdict !== 'held') for (const l of wrap(`${proof.manifest.LABEL[x.before]} before: ${x.evidence}`, s.columns - pad, 2)) t += ' '.repeat(pad) + s.dim(l) + '\n'
      }
    }
    t += '\n' + s.teal(s.bold('bugs')) + '  ' + s.dim("each put back into the code as it is, on its catching rules' lanes") + '\n\n'
    if (!v.bugs.length) t += '  ' + s.dim('none listed under ## Bugs') + '\n'
    const bw = Math.max(0, ...v.bugs.map((b) => b.name.length))
    for (const b of v.bugs) t += bugLine(b, bw)
    t += '\n'
    for (const f of v.failures) t += s.red('✘ ' + f) + '\n'
    for (const w of v.warnings) t += s.yellow('! ' + w) + '\n'
    const caught = v.bugs.filter((b) => b.status === 'caught').length
    const summary = [`every rule met after the change`, v.before && `${v.before.rules.filter((x) => x.verdict === 'new').length} new rule${v.before.rules.filter((x) => x.verdict === 'new').length === 1 ? '' : 's'} not met before it, ${v.before.rules.filter((x) => x.verdict === 'held').length} guard${v.before.rules.filter((x) => x.verdict === 'held').length === 1 ? '' : 's'} held`, `${caught} of ${v.bugs.length} bug${v.bugs.length === 1 ? '' : 's'} caught`].filter(Boolean).join(', ')
    t += v.ok ? s.green(s.bold('✔ proven: ') + summary) + '\n' : s.red(s.bold(`✘ not proven: ${v.failures.length} problem${v.failures.length === 1 ? '' : 's'}`)) + '\n'
    t += s.dim(`manifest  ${v.files.md}`) + '\n'
    return t
  })
  process.exitCode = r.ok ? 0 : 1
}

const STAGESTYLE = { passed: ['✔', 'green'], failed: ['✘', 'red'], skipped: ['–', 'grey'], 'cant-run': ['⊘', 'dim'], empty: ['–', 'grey'] }

// proof ci: every stage of a profile, one line per stage and target as each finishes, then the verdict
async function ciCommand({ flags, positionals }) {
  const asJson = flags.json
  const opts = { targets: positionals, profile: flags.profile || 'pr', e2e: !!flags.e2e, base: flags.base || null }
  let plan
  try {
    plan = proof.ci.resolve(opts)
  } catch (err) {
    if (err.usage) throw err
    throw Object.assign(err, { usage: true })
  }
  const live = asJson ? progress({}) : progress(process.stderr)
  const w = Math.max(...plan.stages.map((x) => x.length))
  const tw = Math.max(...plan.targets.map((t) => t.label.length))
  if (!asJson) {
    const p = plan.profile
    process.stdout.write(title('ci', s.teal(p.name), `${plan.targets.length} target${plan.targets.length === 1 ? '' : 's'}`, plan.stages.map((x) => (x === 'before' && plan.base ? `before (${plan.base})` : x)).join(' → '), p.seeds && `≥${p.seeds} seeds`, p.fresh && 'fresh seeds') + '\n')
  }
  const pad = 2 + w + 2 + 2 + tw + 2
  const stageLines = (st) => {
    const name = st.name.padEnd(w)
    if (!st.targets.length) {
      const [sym, color] = STAGESTYLE[st.status]
      return `  ${s.bold(name)}  ${s[color](sym)} ${s.dim(st.status === 'skipped' ? 'skipped' + (st.note ? ': ' + st.note : '') : st.note || st.status)}\n`
    }
    let t = ''
    st.targets.forEach((r, i) => {
      const [sym, color] = r.problems.length ? ['✘', 'red'] : r.unavailable || r.cantRun ? ['⊘', 'dim'] : r.none ? ['–', 'grey'] : ['✔', 'green']
      const detail = r.summary ? r.summary : r.unavailable ? "can't run: " + r.unavailable : s.counts(r.counts || {}) + (r.scenarioRuns ? s.dim(`  (${r.scenarioRuns} scenario runs)`) : '')
      t += `  ${i ? ' '.repeat(w) : s.bold(name)}  ${s[color](sym)} ${r.target.padEnd(tw)}  ${r.unavailable || r.none ? s.dim(fit(detail, s.columns - pad)) : detail}\n`
      for (const x of r.problems) for (const l of wrap('✘ ' + x, s.columns - pad, 3)) t += ' '.repeat(pad) + s.red(l) + '\n'
      for (const x of r.warnings) for (const l of wrap('! ' + x, s.columns - pad, 2)) t += ' '.repeat(pad) + s.yellow(l) + '\n'
    })
    return t
  }
  let r
  try {
    r = await proof.ci.ci(Object.assign({}, opts, {
      onProgress: live.update,
      onStage: (st) => {
        if (asJson) return
        live.stop()
        process.stdout.write(stageLines(st))
      }
    }))
  } finally {
    live.stop()
  }
  out(r, asJson, (v) => {
    let t = '\n'
    if (v.pinned.length) t += s.yellow(`! pinned ${v.pinned.length} failing fresh seed${v.pinned.length === 1 ? '' : 's'}: commit pinned-seeds.json, and every run after runs them`) + '\n'
    const ran = v.stages.filter((x) => x.status !== 'skipped').length
    const skipped = v.stages.filter((x) => x.status === 'skipped' && x.note && /failed$/.test(x.note)).map((x) => x.name)
    if (v.ok) t += s.green(s.bold('✔ green: ') + `${ran} stage${ran === 1 ? '' : 's'}, ${v.targets.length} target${v.targets.length === 1 ? '' : 's'}, nothing failed`) + (v.warnings.length ? s.yellow(` · ${v.warnings.length} warning${v.warnings.length === 1 ? '' : 's'}`) : '') + '\n'
    else t += s.red(s.bold(`✘ red: ${proof.ci.redCount(v)} at ${v.stopped}`) + (skipped.length ? `; skipped ${skipped.join(', ')}` : '')) + '\n'
    t += s.dim(`report  ${path.relative(process.cwd(), v.files.md) || v.files.md}`) + '\n'
    if (v.shots.length) t += s.dim(`shots   ${v.shots.length}`) + '\n'
    return t
  })
  process.exitCode = r.ok ? 0 : 1
}

// proof pr: the PR's proof block, from a ci report for this commit (or a ci run)
async function prCommand({ flags, positionals }) {
  if (flags.staleOk && !flags.from) throw new Error('--stale-ok only goes with --from: a ci run proof starts itself is always for this commit')
  if (flags.yes && !flags.update) throw new Error('--yes confirms --update: give --update <owner>/<repo>#<n>')
  const live = flags.json || flags.from ? progress({}) : progress(process.stderr)
  let r
  try {
    r = await proof.pr.pr({ targets: positionals, base: flags.base || null, from: flags.from || null, staleOk: !!flags.staleOk, images: flags.images || null, onProgress: live.update })
  } finally {
    live.stop()
  }
  if (flags.out) fs.writeFileSync(flags.out, r.markdown)
  let up = null
  if (flags.update) up = proof.pr.update(flags.update, r.markdown, { write: !!flags.yes })
  if (flags.json) {
    out({ markdown: r.markdown, ok: r.ok, stale: r.stale, out: flags.out || null, update: up }, true)
  } else if (up) {
    if (!up.changed) process.stdout.write(s.green('✔ ') + `the proof block in ${flags.update} is already up to date\n`)
    else {
      process.stdout.write(up.diff.split('\n').map((l) => (l.startsWith('+') ? s.green(l) : s.red(l))).join('\n') + '\n\n')
      process.stdout.write(up.written ? s.green('✔ ') + `updated the proof block in ${flags.update}\n` : s.yellow('! ') + `not written: rerun with --yes to update ${flags.update}\n`)
    }
  } else if (flags.out) process.stdout.write(s.green('✔ ') + `wrote ${flags.out}\n`)
  else process.stdout.write(r.markdown)
  if (r.stale && !flags.json) process.stderr.write(e.yellow('! stale: ' + r.stale) + '\n')
  process.exitCode = r.ok ? 0 : 1
}

function bugAdd({ args, flags }) {
  const r = proof.bugs.add(args.case, args.name, { fix: flags.fix, caughtBy: list(flags.caughtBy), base: flags.base })
  out(r, flags.json, (v) => s.green('✔ ') + `added bug ${s.bold(v.name)} to ${v.contract}\n  ${s.dim(v.row)}\n` + v.warnings.map((w) => s.yellow('! ' + w) + '\n').join(''))
}

function bugSave({ args, flags }) {
  const r = proof.bugs.save(args.case, args.name, { from: flags.from === undefined ? null : flags.from, staged: !!flags.staged, diff: flags.diff === undefined ? null : flags.diff, caughtBy: list(flags.caughtBy), ref: flags.ref || null })
  out(r, flags.json, (v) => s.green('✔ ') + `saved ${s.bold(v.ref + ':' + v.file)} ${s.dim(`(commit ${v.commit.slice(0, 12)}, ${v.bytes} bytes; nothing checked out)`)}\n  ${s.dim(v.row)}  ${s.dim('in ' + v.contract)}\n`)
}

function check({ args, flags, positionals }) {
  const rules = ruleIds(flags)
  const mode = flags.mode || 'strict'
  const contract = proof.loadContract(contractPath(args.case))
  const files = positionals.slice(1)
  const ts = files.map((file) => ({ scenario: path.basename(path.dirname(file)), seed: path.basename(file).replace(/\..*$/, ''), file, events: proof.traces.read(file) }))
  const all = [...new Set(ts.map((t) => t.scenario))]
  const results = contract.rules
    .filter((r) => !rules || rules.includes(r.id))
    // A trace given by hand counts for every scenario the rule names
    .map((r) => proof.checkRule(Object.assign({}, r, { scenarios: r.gap ? r.scenarios : all }), ts, { mode, allScenarios: all }))
  const m = proof.manifest.build({ contract, results, runs: ts.length, mode, runId: 'check' })
  out(m, flags.json, (v) => title('check', s.teal(v.contract), `${mode} order`, `${ts.length} trace${ts.length === 1 ? '' : 's'}`) + ruleTable(v.rules, { contract: v.contract }) + '\n' + s.counts(v.counts) + '\n')
  process.exitCode = results.some(notMet) ? 1 : 0
}

function cases({ flags }) {
  const list = proof.runner.listCases()
  const last = (c) => (c.last ? s.counts(c.last.counts) + (c.last.regressed ? s.red(` · ${c.last.regressed} regressed`) : '') : s.dim('never run'))
  const one = (c, indent) =>
    c.error
      ? `${indent}${s.bold(c.name)}  ${s.red('✘ ' + c.error)}\n`
      : `${indent}${s.bold(c.name)}  ${s.dim('case')}  ${c.contract} · ${c.rules} rules · ${c.scenarios.written}/${c.scenarios.named} scenarios written\n` + `${indent}  ${s.dim('last run:')} ${last(c)}\n`
  out(list, flags.json, (v) =>
    v.length
      ? v
          .map((c) => (c.parts ? `${s.teal(s.bold(c.name))}  ${s.dim('feature')}  ${c.parts.length} parts\n` + c.parts.map((p) => one(p, '  ')).join('') : one(c, '').replace(c.name, s.teal(c.name))) + s.dim(`  ${c.dir}`) + '\n')
          .join('\n')
      : s.yellow('no cases found in ' + proof.runner.caseRoots().join(', ')) + '\n'
  )
}

function lintRows(rules, indent) {
  const idw = Math.max(0, ...rules.map((r) => r.id.length))
  return rules
    .map((r) => {
      const tags = [r.inherited ? 'inherit · ' + r.inherited : r.answers ? 'answer · ' + r.answers : null, r.covers.length ? r.covers.join(', ') : null].filter(Boolean).join(' · ')
      const room = s.columns - indent.length - idw - 2 - 6 - 2 - (tags ? tags.length + 2 : 0)
      return `${indent}${s.bold(r.id)}${' '.repeat(idw - r.id.length)}  ${s.dim(kind(r).padEnd(6))}  ${fit(r.title, Math.max(10, room))}${tags ? '  ' + s.dim(tags) : ''}`
    })
    .join('\n')
}

function problems(l) {
  const t = l.errors.map((x) => s.red('✘ ' + x) + '\n').join('') + l.warnings.map((x) => s.yellow('! ' + x) + '\n').join('')
  const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`
  const verdict = l.errors.length ? s.red(s.bold(`✘ ${n(l.errors.length, 'error')}`)) + (l.warnings.length ? s.yellow(` · ${n(l.warnings.length, 'warning')}`) : '') : l.warnings.length ? s.green('✔ no errors') + s.yellow(` · ${n(l.warnings.length, 'warning')}`) : s.green('✔ no problems')
  return (t ? '\n' + t : '') + '\n' + verdict + '\n'
}

function lint({ args, flags }) {
  const p = args.case
  const isFile = fs.existsSync(p) && fs.statSync(p).isFile()
  const target = isFile ? { kind: 'case', dir: path.dirname(p) } : proof.runner.resolveTarget(p)
  if (target.kind === 'feature') {
    const f = proof.feature.loadFeature(target.dirs || target.dir)
    const l = proof.feature.lintFeature(f, { strict: !!flags.strict })
    out(Object.assign({ feature: f.name, parts: f.parts.map((x) => ({ part: x.name, contract: x.contract.name, rules: x.contract.rules.map((r) => r.id) })) }, l), flags.json, () => {
      let t = title('lint', s.teal(f.name), `feature, ${f.parts.length} parts`, f.requirements && `${f.requirements.acs.length} acceptance criteria`)
      for (const x of f.parts) t += '\n' + `  ${s.teal(s.bold(x.name))}  ${s.dim(`${x.contract.name} · ${x.contract.rules.length} rule${x.contract.rules.length === 1 ? '' : 's'}`)}\n` + lintRows(x.contract.rules, '    ') + '\n'
      if (l.coverage) {
        const acw = Math.max(0, ...l.coverage.map((c) => c.id.length))
        t += '\n  ' + s.dim('coverage') + '\n' + l.coverage.map((c) => `    ${s.bold(c.id.padEnd(acw))}  ${c.rules.length ? s.green('✔') + ' ' + c.rules.join(', ') : s.red('✘ not covered')}`).join('\n') + '\n'
      }
      return t + problems(l)
    })
    process.exitCode = l.errors.length ? 1 : 0
    return
  }
  const c = proof.loadContract(isFile ? p : path.join(target.dir, 'contract.md'))
  const l = proof.lintContract(c, { strict: !!flags.strict })
  out({ name: c.name, rules: c.rules.map((r) => ({ id: r.id, title: r.title, proof: r.proof, covers: r.covers, relies: r.relies })), errors: l.errors, warnings: l.warnings }, flags.json, () =>
    title('lint', s.teal(c.name), `${c.rules.length} rules`, `${c.events.declared.size} events`, c.requirements && `${c.requirements.acs.length} acceptance criteria`) + '\n' + lintRows(c.rules, '  ') + '\n' + problems(l)
  )
  process.exitCode = l.errors.length ? 1 : 0
}

// proof rules <case|feature> [RULE-ID]: each rule set's rules in full, and where each part stands
function rules({ args, flags }) {
  const parts = proof.runner.targetParts(args.case)
  const r = proof.contract.rulesFor(parts, args.rule || null)
  out(r, flags.json, (v) => {
    let t = title('rules', s.teal(args.case), `${v.rulesets.length} rule set${v.rulesets.length === 1 ? '' : 's'}`, args.rule)
    if (!v.rulesets.length) return t + '\n  ' + s.dim("no rule sets: no proof.json from here to the repo root lists any") + '\n'
    for (const set of v.rulesets) {
      t += '\n' + s.teal(s.bold(`${set.as} · ${set.name}`)) + '  ' + s.dim(set.source) + '\n'
      if (set.intro && !args.rule) t += '\n' + set.intro.split('\n').map((l) => '  ' + s.dim(l)).join('\n') + '\n'
      for (const rule of set.rules) {
        const where = Object.entries(rule.parts).map(([name, st]) => (parts.length > 1 ? name + ': ' : '') + st)
        t += '\n  ' + s.bold(`${rule.id}: ${rule.title}`) + (where.length ? '  ' + s.dim(where.join(' · ')) : '') + '\n'
        t += rule.text.split('\n').slice(1).join('\n').replace(/^\n+/, '').split('\n').map((l) => (l ? '    ' + l : '')).join('\n') + '\n'
      }
    }
    return t
  })
}

async function replay({ args, flags }) {
  const times = int(flags.times, 'times', 1)
  const seed = int(args.seed, 'seed')
  let r
  if (flags.at && flags.bug) throw new Error('--at and --bug are different variants: give one or the other')
  if (flags.at || flags.bug) {
    const dir = proof.runner.resolveCase(args.case)
    const spec = flags.at ? { at: flags.at } : { bug: proof.variant.findBugs(proof.variant.partsOf({ kind: 'case', dir }), [flags.bug], false)[0].bug }
    r = await proof.variant.replayVariant(dir, spec, args.scenario, seed, { times, lane: flags.lane || null })
  } else r = await proof.runner.replay(args.case, args.scenario, seed, { times, lane: flags.lane || null })
  out(r, flags.json, (v) => {
    const crashes = v.runs.filter((x) => x.crashed).length
    const same = v.distinctStrict === 1
    return (
      v.runs.map((x, i) => `${s.dim(String(i) + ':')} ${x.events} events, strict ${x.strict.slice(0, 12)}, causal ${x.causal.slice(0, 12)}${x.crashed ? s.red(' CRASHED: ' + x.crashed.split('\n')[0]) : ''}${x.skipped ? s.dim(" can't run here (exit 77): " + x.skipped) : ''}\n  ${s.dim(x.file)}`).join('\n') +
      '\n' +
      (same ? s.green('✔ ') : s.yellow('? ')) +
      `${s.bold(v.scenario)}${v.lane && v.lane !== 'after' ? '@' + v.lane : ''} seed ${v.seed}: ${v.distinctStrict} distinct strict / ${v.distinctCausal} distinct causal hashes over ${v.times} run(s)${crashes ? s.red(`, ${crashes} crashed`) : ''}\n`
    )
  })
}

function events({ args, flags }) {
  const evs = proof.traces.select(proof.traces.read(args.trace), { type: flags.type, actor: flags.actor, grep: flags.grep, limit: int(flags.limit, 'limit') })
  out(evs, flags.json, (v) => v.map(line).join('\n') + '\n')
}

function step({ args, flags }) {
  const st = proof.traces.step(proof.traces.read(args.trace), int(args.n, 'n'), { before: int(flags.before, 'before', 3), after: int(flags.after, 'after', 3) })
  out(st, flags.json, (v) => [...v.before.map((x) => '  ' + line(x)), s.teal('>') + ' ' + line(v.event), ...v.after.map((x) => '  ' + line(x))].join('\n') + '\n')
}

function diff({ args, flags }) {
  const volatile = flags.contract ? proof.loadContract(contractPath(flags.contract)).events.volatile : undefined
  const d = proof.traces.diff(proof.traces.read(args.a), proof.traces.read(args.b), { causal: !!flags.causal, volatile })
  out(d, flags.json, (v) => {
    if (v.same) return s.green('✔ same') + '\n'
    const show = (x) => (x ? line(x) : s.dim('  (none)'))
    if (v.actors) return v.actors.map((x) => `${s.red('✘')} ${s.bold(x.actor)} differs at its event ${x.at}\n  a: ${show(x.a)}\n  b: ${show(x.b)}`).join('\n') + '\n'
    return `${s.red('✘')} differs at event ${v.at}\n  a: ${show(v.a)}\n  b: ${show(v.b)}\n`
  })
  process.exitCode = d.same ? 0 : 1
}

function hash({ args, flags }) {
  const volatile = flags.contract ? proof.loadContract(contractPath(flags.contract)).events.volatile : undefined
  const evs = proof.traces.read(args.trace)
  out({ strict: proof.traces.strictHash(evs, { volatile }), causal: proof.traces.causalHash(evs, { volatile }), events: evs.length }, flags.json, (v) => `${s.dim('strict')} ${v.strict}\n${s.dim('causal')} ${v.causal}\n${v.events} events\n`)
}

// Parse errors and thrown errors: one red line on stderr, then the command's usage; exit 2
function onbail(b) {
  process.exitCode = 2
  if (b.err) {
    process.stderr.write(e.red('✘ ' + (b.err.message || String(b.err))) + '\n')
    return
  }
  const c = b.command
  const name = b.flag ? (b.flag.long ? '--' : '-') + b.flag.name : ''
  const def = b.flag && c._definedFlags.get(b.flag.name)
  let msg = b.reason
  if (b.reason === 'UNKNOWN_FLAG') msg = `unknown flag ${name}`
  else if (b.reason === 'INVALID_FLAG') msg = def && def.boolean ? `${name} takes no value` : def && def.valueChoices ? `${name} is one of ${def.valueChoices.join(', ')}` : `${name} needs a value`
  else if (b.reason === 'UNKNOWN_ARG') msg = c.parent ? `unexpected argument "${b.arg.value}"` : `unknown command "${String(b.arg.value).split(' ')[0]}"`
  else if (b.reason === 'MISSING_ARG') msg = `missing ${b.arg.value}`
  process.stderr.write(e.red('✘ ' + msg) + '\n' + `  usage: ${c._oneliner(false)}\n` + e.dim(`  proof ${c.parent ? c.name + ' ' : ''}--help for more`) + '\n')
}

const json = () => flag('--json', 'Print JSON instead (never coloured)')
const ruleFlags = () => [flag('--rule <ids>', 'Only these rules: ID,ID (or part/ID in a feature); repeatable; --rules works too').multiple(), flag('--rules <ids>', 'Alias of --rule').multiple().hide()]
const mode = () => flag('--mode <mode>', 'How "before" is decided').choices(['strict', 'causal'])

const commands = [
  command('cases', summary('List cases and their last results'), description('Cases are found in ./proof and ./cases, every --with repo, and $PROOF_CASES\n(colon-separated). A feature is listed with its parts.'), json(), cases),
  command(
    'run',
    summary('Run scenarios, check every rule, write the manifest'),
    description(
      "Runs every scenario the case's rules need, once per seed, checks each rule against\nthe traces and writes .proof/manifest.md and manifest.json. The first full run is saved\nas the baseline; later runs call out rules met then and not now. A rule with no check\n(proof: human) is a gap, and counts as not met.\nScenarios and cmd checks get PROOF_BASE: $PROOF_BASE, else origin/HEAD when there is one.\nExits 1 when a rule is not met, is a gap, or regressed."
    ),
    arg('<case>', 'Case name or folder, a part (feature/part), or a feature'),
    ...ruleFlags(),
    flag('--seeds <n>', 'Seeds per scenario, overriding each rule'),
    mode(),
    flag('--rebaseline', 'Save this run as the new baseline'),
    flag('--at <ref>', "Run the code as of <ref> (a commit, branch or tag) with the current contract and scenarios"),
    flag('--bug <name>', 'Put a bug from the ## Bugs table back into the code and run with it; repeatable').multiple(),
    flag('--bugs', 'Run once with each bug in the ## Bugs table put back'),
    flag('--lane <name>', 'Run the rules on this lane (default after): a lane from proof.json; with --at or --bug, against that variant'),
    flag('--fresh', 'Random seeds instead of 1..n; a failing one is pinned in pinned-seeds.json'),
    json(),
    run
  ),
  command(
    'prove',
    summary('Prove the rules have teeth: after, before and every known bug'),
    description(
      'Runs the contract against the code as it is (every rule must be met), against the code\nat --base with the current contract (the new rules must not be met, guards must be), and\nwith each bug in the ## Bugs table put back (the rules that claim to catch it must not be\nmet). Before and bugs run each rule on its own lanes: a mixed lane gets its builds as\nconfigured, with the other code as HEAD. Each variant runs in a scratch git worktree; the\nworking tree is never touched. Writes one manifest with every section. Exits 1 when a rule\nisn\'t met, a guard isn\'t met before, or a bug is missed; with --strict, also when a rule\nis met before the change too or a bug is stale, unavailable or can\'t run.'
    ),
    arg('<case>', 'Case name or folder, a part (feature/part), or a feature'),
    flag('--base <ref>', 'The code before the change, e.g. origin/main'),
    flag('--strict', "Fail on warnings too: rules met before the change, stale, unavailable or can't-run bugs"),
    flag('--seeds <n>', 'Seeds per scenario, overriding each rule'),
    mode(),
    json(),
    prove
  ),
  command(
    'ci',
    summary('Every check a PR or a nightly run needs, as one command with one report'),
    description(
      'Runs a profile\'s stages in order, stopping at the first that fails:\n  lint → after → before → bugs → its other lanes → e2e lanes\nProfiles are under "ci" in proof/proof.json; without one, pr is lint, after, before\n(when the base exists) and bugs, and nightly is after with 50 fresh seeds.\nNo target runs every case and feature found. Writes .proof/ci/report.md and\nreport.json, and appends the report to $GITHUB_STEP_SUMMARY when set.\nA rule with no check (proof: human) is a gap: it fails the stage of its lane.\nScenarios and cmd checks get PROOF_BASE: --base, the profile\'s base, or origin/HEAD.\nExits 0 green, 1 when a rule isn\'t met or is a gap, regressed, a guard broke or a\nbug was missed, 2 for a usage or config error.'
    ),
    arg('[target]', 'Feature, part or case; give as many as you like (default: every one found)'),
    sloppy({ args: true }),
    flag('--profile <name>', 'The profile: pr (default), nightly, or one from proof.json'),
    flag('--e2e', 'Add every e2e lane: lanes with shots, a sandbox, or "e2e": true'),
    flag('--base <ref>', 'The code before the change, for the before stage (e.g. origin/main)'),
    json(),
    ciCommand
  ),
  command(
    'pr',
    summary("The PR's proof block: each claim, proven, before the change, and the bugs it catches"),
    description(
      "Renders the markdown block a reviewer reads first, from the contracts (acceptance\ncriteria, rules, ## Bugs) and a proof ci report for the current commit: --from reads\none, else proof ci runs. A report for another commit, or a dirty tree, is refused\n(--stale-ok renders it with a stale banner). The same report gives the same block.\n--update puts it between <!-- proof:start --> and <!-- proof:end --> in a PR body\nwith gh (after its first ## section if there are no markers): it prints the diff,\nand writes only with --yes. Exits 1 when the report is red."
    ),
    arg('[target]', 'Feature, part or case; give as many as you like (default: every one the report has)'),
    sloppy({ args: true }),
    flag('--base <ref>', 'The code before the change, when proof ci runs here'),
    flag('--from <report>', 'A proof ci report.json for this commit (e.g. .proof/ci/report.json)'),
    flag('--stale-ok', 'With --from: render a report for another commit or a dirty tree, with a stale banner'),
    flag('--images <url>', 'Where the screenshots are hosted (an evidence branch, say): shown inline from there'),
    flag('--out <file>', 'Write the block to a file'),
    flag('--update <pr>', "Put the block in a PR's body: <owner>/<repo>#<number>, with gh"),
    flag('--yes', 'With --update: write it (without, only the diff is printed)'),
    json(),
    prCommand
  ),
  command(
    'bug',
    summary('Add a known bug to a contract: the rules that must catch it'),
    description('Bugs live in git, not in main: name the commit that fixed one (bug add --fix),\nor save a patch to the proof-bugs branch (bug save). Both add a row to ## Bugs.'),
    command(
      'add',
      summary('Add a bug as the reverse of the commit that fixed it'),
      description('Writes only the table row: the patch is worked out from the commit each time it runs.\nIn an open PR, the fix commit on its branch is fine; after a squash merge, lint finds\nthe commit it moved to on the base (by subject, or a recorded (#NNN)): update the row.'),
      arg('<case>', 'Case name or folder, or a part (feature/part)'),
      arg('<name>', 'A short name for the bug'),
      flag('--fix <sha>', 'The commit that fixed it (required)'),
      flag('--caught-by <ids>', 'The rules that must catch it: ID,ID; repeatable').multiple(),
      flag('--base <ref>', 'Warn unless the fix is on this ref (default origin/HEAD)'),
      json(),
      bugAdd
    ),
    command(
      'save',
      summary('Save a bug as a patch on the proof-bugs branch'),
      description('Commits <feature>/<part>/<name>.patch to the branch with git plumbing: it is never\nchecked out, and the working tree and index are untouched. Saving again refreshes it.'),
      arg('<case>', 'Case name or folder, or a part (feature/part)'),
      arg('<name>', 'A short name for the bug'),
      flag('--from <patch>', 'A patch file that puts the bug in'),
      flag('--staged', 'The staged changes put the bug in'),
      flag('--diff <ref>', 'The changes since <ref> put the bug in'),
      flag('--caught-by <ids>', 'The rules that must catch it: ID,ID; repeatable (kept when refreshing)').multiple(),
      flag('--ref <branch>', 'The branch to save to (default proof-bugs, or "bugsRef" in proof.json)'),
      json(),
      bugSave
    )
  ),
  command(
    'check',
    summary('Check rules against traces you already have'),
    description('For a real run or a saved seed. Each trace counts for every scenario a rule names.\nMore traces may follow the first. Exits 1 when a rule is not met.'),
    arg('<case|contract.md>', 'Case name or folder, or a contract file'),
    arg('<trace>', 'A trace (.ndjson); give as many as you like'),
    sloppy({ args: true }),
    ...ruleFlags(),
    mode(),
    json(),
    check
  ),
  command(
    'replay',
    summary('Re-run one seed'),
    description('With --times, reports how many distinct traces the seed gives: 1 means it reproduces.'),
    arg('<case>', 'Case name or folder'),
    arg('<scenario>', 'Scenario name'),
    arg('<seed>', 'Seed number'),
    flag('--times <n>', 'Run it this many times (default 1)'),
    flag('--at <ref>', 'Replay it on the code as of <ref>'),
    flag('--bug <name>', 'Replay it with a bug from the ## Bugs table put back'),
    flag('--lane <name>', 'Replay it on this lane (or give the scenario as <scenario>@<lane>)'),
    json(),
    replay
  ),
  command(
    'rules',
    summary("Print the rule sets a case or feature holds itself to, every rule in full"),
    description("Reads the rulesets every proof.json from the part up to the repo root lists (local,\nor pinned git sets through the cache; PROOF_OFFLINE=1 fetches nothing), and prints each\nrule's title, fields, body and check, and whether each part inherits, answers or waives it.\nRead a rule here before answering or waiving it: lint shows titles only."),
    arg('<case>', 'Case name or folder, a part (feature/part), or a feature'),
    arg('[rule]', 'Only this rule ID'),
    json(),
    rules
  ),
  command(
    'lint',
    summary('Parse a contract and list its rules'),
    description('Checks a contract before any code: syntax, scenarios, acceptance criteria coverage\n(across parts for a feature), links between rules, rule sets answered, unused events.\nA rule with proof: human and no check is a gap: a warning, an error with --strict.\nExits 1 on an error.'),
    arg('<case|feature|contract.md>', 'Case, feature, or a contract file'),
    flag('--strict', 'Gaps (rules with no check) are errors, not warnings'),
    json(),
    lint
  ),
  command(
    'events',
    summary('Query a trace'),
    arg('<trace>', 'A trace (.ndjson)'),
    flag('--type <t>', 'Event type, or a prefix of it'),
    flag('--actor <a>', 'Only this actor'),
    flag('--grep <re>', 'Regular expression over the event'),
    flag('--limit <n>', 'At most this many events'),
    json(),
    events
  ),
  command('step', summary('The events around one step of a trace'), arg('<trace>', 'A trace (.ndjson)'), arg('<n>', 'The step (the "event N" a failure names)'), flag('--before <k>', 'Events before it (default 3)'), flag('--after <k>', 'Events after it (default 3)'), json(), step),
  command(
    'diff',
    summary('The first event where two traces differ'),
    description("The contract's volatile fields are ignored. Exits 1 when they differ."),
    arg('<a>', 'A trace'),
    arg('<b>', 'Another trace'),
    flag('--causal', 'Compare each actor separately (a real run against a simulated one)'),
    flag('--contract <case>', 'Case or contract whose volatile fields to ignore'),
    json(),
    diff
  ),
  command('hash', summary("A trace's strict and causal hashes"), arg('<trace>', 'A trace (.ndjson)'), flag('--contract <case>', 'Case or contract whose volatile fields to leave out'), json(), hash),
  command('mcp', summary('MCP server over stdio'), description('Writes nothing but protocol to stdout. Add it with:\n  claude mcp add proof -- node /path/to/proof/bin.js mcp'), () => require('./lib/mcp').serve())
]

const cli = command(
  'proof',
  header(s.teal(s.bold('proof')) + ' ' + version + s.dim(' · executable contracts')),
  summary('Run a feature\'s contract against seeded scenario runs, and prove each rule'),
  description('<case> is a case folder or its name; a feature is a folder of cases (parts),\nand a part is named feature/part.'),
  footer(s.dim('proof <command> --help for its flags · docs/spec.md for the contract language')),
  flag('--version|-v', 'Print the version'),
  flag('-C <dir>', 'Run as if proof was started in <dir>, like git -C (any command)'),
  flag('--with <repo>', "Another repo (or its proof/ folder) holding parts of the same features; repeatable (any command)"),
  bail(onbail),
  ...commands,
  command('help', summary('Help for a command'), arg('[command]', 'The command'), ({ args }) => {
    const sub = args.command ? cli._definedCommands.get(args.command) : cli
    if (!sub) return onbail({ command: cli, reason: 'UNKNOWN_ARG', arg: { value: args.command } })
    process.stdout.write(sub.help() + '\n')
  }),
  ({ flags }) => process.stdout.write(flags.version ? version + '\n' : cli.help() + '\n')
)

// -C and --with apply to every command, so they're taken out before the command parses its own flags.
// --with paths are relative to where proof was started, -C or not.
function scoped(argv) {
  const rest = []
  const extra = []
  let dir = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = (name) => {
      if (a.startsWith(name + '=')) return a.slice(name.length + 1)
      if (i + 1 >= argv.length) throw new Error(`${name} needs a value`)
      return argv[++i]
    }
    if (a === '-C' || a === '--cwd' || a.startsWith('--cwd=')) dir = value(a.startsWith('--cwd') ? '--cwd' : '-C')
    else if (a === '--with' || a.startsWith('--with=')) extra.push(path.resolve(value('--with')))
    else rest.push(a)
  }
  return { rest, dir, extra }
}

try {
  const { rest, dir, extra } = scoped(process.argv.slice(2))
  if (dir) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`-C ${dir}: no such folder`)
    process.chdir(dir)
  }
  proof.runner.configure({ with: extra })
  cli.parse(rest)
} catch (err) {
  onbail({ err })
}
