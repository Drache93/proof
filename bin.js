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

function kind(r) {
  return r.ast ? 'check' : r.custom ? 'custom' : r.command ? 'cmd' : r.paths ? 'paths' : r.chaos ? 'chaos' : r.human ? 'human' : '-'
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
      if (['fail', 'cant-run', 'unproven', 'waived'].includes(r.status)) {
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
      const where = ev.part ? ev.part + ' · ' : ''
      if (ev.type === 'command') text = `${where}${ev.id}: ${ev.command}`
      else {
        if (ev.type === 'done' && ev.crashed) crashed++
        text = `${where}${ev.scenario} seed ${ev.seed}/${ev.seeds} · ${ev.done}/${ev.total} runs${crashed ? ` · ${crashed} crashed` : ''}`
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
  const opts = { rules: ruleIds(flags), seeds: int(flags.seeds, 'seeds'), mode: flags.mode, rebaseline: !!flags.rebaseline }
  const target = proof.runner.resolveTarget(args.case)
  const bugNames = list(flags.bug)
  if (flags.at || bugNames.length || flags.bugs) return runVariants(target, flags, opts, bugNames)
  const live = asJson ? progress({}) : progress(process.stderr)
  opts.onProgress = live.update
  if (target.kind === 'feature') {
    if (!asJson) process.stdout.write(title('run', s.teal(path.basename(target.dir)), `feature: ${proof.feature.loadFeature(target.dirs || target.dir).parts.map((p) => p.name).join(', ')}`, opts.mode && `${opts.mode} order`))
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
        t += ruleTable(p.manifest.rules, { contract: p.manifest.contract })
      }
      t += '\n' + regressions(v.manifest.regressed) + s.counts(v.manifest.counts) + '\n'
      t += s.dim(`manifest  ${v.files.md}`) + '\n'
      for (const p of v.manifest.parts) t += s.dim(`traces    ${p.part}: ${p.traces}`) + '\n'
      return t
    })
    process.exitCode = r.manifest.parts.some((p) => p.manifest.rules.some((x) => x.status === 'fail')) || r.manifest.regressed.length ? 1 : 0
    return
  }
  if (!asJson) {
    const c = proof.runner.loadCase(target.dir)
    const plan = proof.runner.plan(c, opts)
    process.stdout.write(title('run', s.teal(c.contract.name), `${opts.mode || c.config.mode} order`, seedsOf(plan.seeds), opts.rules && `only ${opts.rules.join(', ')}`))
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
      (v.baselined ? s.teal('Saved as the baseline.') + '\n' : '')
    )
  })
  process.exitCode = r.manifest.rules.some((x) => x.status === 'fail') || r.manifest.regressed.length > 0 ? 1 : 0
}

// --bug a --bug b,c
function list(values) {
  return [...(values || [])].flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean)
}

const BUGSTYLE = { caught: ['✔', 'green'], missed: ['✘', 'red'], stale: ['?', 'yellow'], unavailable: ['⊘', 'dim'] }
const VERDICTSTYLE = { held: ['✔', 'green'], new: ['✔', 'green'], flagged: ['!', 'yellow'], broken: ['✘', 'red'], regressed: ['✘', 'red'] }

// One line per bug: its verdict, then (dim) why
function bugLine(b, width, evidence = true) {
  const [sym, color] = BUGSTYLE[b.status]
  const pad = 2 + 2 + width + 2
  const text = b.status === 'caught' ? `caught by ${b.by.join(', ')}${b.met.length ? s.dim(` · ${b.met.join(', ')} met anyway`) : ''}` : b.status === 'missed' ? s.red(`missed: ${b.met.join(', ')} met with the bug put back`) : s[color](b.status) + s.dim(': ' + b.reason)
  let t = `  ${s[color](sym)} ${s.bold(b.name)}${' '.repeat(Math.max(0, width - b.name.length))}  ${b.status === 'caught' || b.status === 'missed' ? text : ''}`
  if (b.status !== 'caught' && b.status !== 'missed') t += s[color](b.status)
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
      const c = proof.runner.loadCase(job.part.dir)
      process.stdout.write((results.length ? '\n' : '') + title('run', where + s.teal(c.contract.name), job.label, `${opts.mode || c.config.mode} order`, seedsOf(proof.runner.plan(c, opts).seeds), opts.rules && `only ${opts.rules.join(', ')}`))
    }
    let ran
    try {
      ran = await proof.variant.runVariant([{ dir: job.part.dir, label: job.part.name }], job.spec, Object.assign({}, opts, { onProgress: live.update }))
    } finally {
      live.stop()
    }
    const r = ran.runs[0] && ran.runs[0].result
    const v = job.entry ? proof.variant.verdict(job.entry.bug, ran) : null
    if (ran.status !== 'ran' || r.manifest.rules.some((x) => x.status === 'fail')) failed = true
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
      const idw = Math.max(0, ...v.before.rules.map((x) => x.id.length))
      const pad = 2 + 2 + idw + 2
      for (const x of v.before.rules) {
        const [sym, color] = VERDICTSTYLE[x.verdict]
        t += `  ${s[color](sym)} ${s.bold(x.id)}${' '.repeat(idw - x.id.length)}  ${s[color === 'green' ? 'bold' : color](proof.variant.VERDICT[x.verdict][1])}\n`
        if (x.guard) t += ' '.repeat(pad) + s.dim(fit('guard: ' + x.guard, s.columns - pad)) + '\n'
        if (x.evidence && x.verdict !== 'held') for (const l of wrap(`${proof.manifest.LABEL[x.before]} before: ${x.evidence}`, s.columns - pad, 2)) t += ' '.repeat(pad) + s.dim(l) + '\n'
      }
    }
    t += '\n' + s.teal(s.bold('bugs')) + '  ' + s.dim('each put back into the code as it is') + '\n\n'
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
    .map((r) => proof.checkRule(Object.assign({}, r, { scenarios: r.human ? r.scenarios : all }), ts, { mode, allScenarios: all }))
  const m = proof.manifest.build({ contract, results, runs: ts.length, mode, runId: 'check' })
  out(m, flags.json, (v) => title('check', s.teal(v.contract), `${mode} order`, `${ts.length} trace${ts.length === 1 ? '' : 's'}`) + ruleTable(v.rules, { contract: v.contract }) + '\n' + s.counts(v.counts) + '\n')
  process.exitCode = results.some((r) => r.status === 'fail') ? 1 : 0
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
    const l = proof.feature.lintFeature(f)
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
  const l = proof.lintContract(c)
  out({ name: c.name, rules: c.rules.map((r) => ({ id: r.id, title: r.title, proof: r.proof, covers: r.covers, relies: r.relies })), errors: l.errors, warnings: l.warnings }, flags.json, () =>
    title('lint', s.teal(c.name), `${c.rules.length} rules`, `${c.events.declared.size} events`, c.requirements && `${c.requirements.acs.length} acceptance criteria`) + '\n' + lintRows(c.rules, '  ') + '\n' + problems(l)
  )
  process.exitCode = l.errors.length ? 1 : 0
}

async function replay({ args, flags }) {
  const times = int(flags.times, 'times', 1)
  const seed = int(args.seed, 'seed')
  let r
  if (flags.at && flags.bug) throw new Error('--at and --bug are different variants: give one or the other')
  if (flags.at || flags.bug) {
    const dir = proof.runner.resolveCase(args.case)
    const spec = flags.at ? { at: flags.at } : { bug: proof.variant.findBugs(proof.variant.partsOf({ kind: 'case', dir }), [flags.bug], false)[0].bug }
    r = await proof.variant.replayVariant(dir, spec, args.scenario, seed, { times })
  } else r = await proof.runner.replay(args.case, args.scenario, seed, { times })
  out(r, flags.json, (v) => {
    const crashes = v.runs.filter((x) => x.crashed).length
    const same = v.distinctStrict === 1
    return (
      v.runs.map((x, i) => `${s.dim(String(i) + ':')} ${x.events} events, strict ${x.strict.slice(0, 12)}, causal ${x.causal.slice(0, 12)}${x.crashed ? s.red(' CRASHED: ' + x.crashed.split('\n')[0]) : ''}\n  ${s.dim(x.file)}`).join('\n') +
      '\n' +
      (same ? s.green('✔ ') : s.yellow('? ')) +
      `${s.bold(v.scenario)} seed ${v.seed}: ${v.distinctStrict} distinct strict / ${v.distinctCausal} distinct causal hashes over ${v.times} run(s)${crashes ? s.red(`, ${crashes} crashed`) : ''}\n`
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
      "Runs every scenario the case's rules need, once per seed, checks each rule against\nthe traces and writes .proof/manifest.md and manifest.json. The first full run is saved\nas the baseline; later runs call out rules met then and not now.\nExits 1 when a rule is not met or a rule regressed."
    ),
    arg('<case>', 'Case name or folder, a part (feature/part), or a feature'),
    ...ruleFlags(),
    flag('--seeds <n>', 'Seeds per scenario, overriding each rule'),
    mode(),
    flag('--rebaseline', 'Save this run as the new baseline'),
    flag('--at <ref>', "Run the code as of <ref> (a commit, branch or tag) with the current contract and scenarios"),
    flag('--bug <name>', 'Put a bug from the ## Bugs table back into the code and run with it; repeatable').multiple(),
    flag('--bugs', 'Run once with each bug in the ## Bugs table put back'),
    json(),
    run
  ),
  command(
    'prove',
    summary('Prove the rules have teeth: after, before and every known bug'),
    description(
      'Runs the contract against the code as it is (every rule must be met), against the code\nat --base with the current contract (the new rules must not be met, guards must be), and\nwith each bug in the ## Bugs table put back (the rules that claim to catch it must not be\nmet). Each variant runs in a scratch git worktree; the working tree is never touched.\nWrites one manifest with every section. Exits 1 when a rule isn\'t met, a guard isn\'t met\nbefore, or a bug is missed; with --strict, also when a rule is met before the change too\nor a bug is stale or unavailable.'
    ),
    arg('<case>', 'Case name or folder, a part (feature/part), or a feature'),
    flag('--base <ref>', 'The code before the change, e.g. origin/main'),
    flag('--strict', 'Fail on warnings too: rules met before the change, stale or unavailable bugs'),
    flag('--seeds <n>', 'Seeds per scenario, overriding each rule'),
    mode(),
    json(),
    prove
  ),
  command(
    'bug',
    summary('Add a known bug to a contract: the rules that must catch it'),
    description('Bugs live in git, not in main: name the commit that fixed one (bug add --fix),\nor save a patch to the proof-bugs branch (bug save). Both add a row to ## Bugs.'),
    command(
      'add',
      summary('Add a bug as the reverse of the commit that fixed it'),
      description('Writes only the table row: the patch is worked out from the commit each time it runs.\nName the commit on the main line: a squash merge drops a branch\'s commits.'),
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
    json(),
    replay
  ),
  command(
    'lint',
    summary('Parse a contract and list its rules'),
    description('Checks a contract before any code: syntax, scenarios, acceptance criteria coverage\n(across parts for a feature), links between rules, rule sets answered, unused events.\nExits 1 on an error.'),
    arg('<case|feature|contract.md>', 'Case, feature, or a contract file'),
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
