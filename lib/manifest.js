// The evidence manifest: one line per rule, compared with the baseline run.
const fs = require('fs')
const path = require('path')
const { version } = require('../package.json')

const LABEL = { pass: 'met', fail: 'not met', unproven: 'unproven', 'cant-run': "can't run", gap: 'gap', waived: 'waived' }
// Emoji GitHub renders in the Status column; the label stays beside it
const SYMBOL = { pass: '✅', fail: '❌', unproven: '⚠️', 'cant-run': '⛔', gap: '🚧', waived: '➖' }
// Statuses no run can change: a gap (no check to run) and a waiver. Neither catches a bug nor
// says anything before the change
const UNCHECKED = ['gap', 'waived']

function status(s) {
  return SYMBOL[s] ? `${SYMBOL[s]} ${LABEL[s]}` : LABEL[s] || s
}

function counts(c) {
  return Object.entries(c)
    .map(([k, n]) => `${SYMBOL[k] ? SYMBOL[k] + ' ' : ''}${n} ${LABEL[k] || k}`)
    .join(', ')
}

function build({ contract, results, runs, mode, runId }) {
  return {
    proof: version,
    trace: 1,
    contract: contract.name,
    runId,
    mode,
    runs,
    rules: results,
    counts: results.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] || 0) + 1
      return acc
    }, {})
  }
}

function describe(f) {
  const where = f.scenario ? `${f.scenario}${f.lane ? '@' + f.lane : ''} seed ${f.seed}` : ''
  const ev = f.event ? `, ${f.event.type} on ${f.event.actor} (event ${f.event.seq})` : ''
  const line = f.line ? `line ${f.line} \`${f.clause}\`: ` : ''
  return `${where}: ${line}${f.reason}${ev}`.split('\n')[0]
}

// What a command's output says went wrong: its first error lines (not stack frames), else its
// last lines. The first error said is usually the cause; later ones are the chain reporting it.
// The last 4000 characters of a command's output, from the start of a line
function tail(text, max = 4000) {
  return text.length > max ? text.slice(-max).replace(/^[^\n]*\n/, '') : text
}

function gist(output, n = 2) {
  const lines = String(output || '').split('\n').map((l) => l.trim()).filter(Boolean)
  const errors = lines.filter((l) => !/^at\s/.test(l) && /(\berror\b|Error\b|ERR_|\bE[A-Z]{3,}\b|×|✘|✖|\bFAIL|\bfailed\b|not found|[Cc]annot )/.test(l))
  return (errors.length ? errors.slice(0, n) : lines.slice(-n)).map((l) => (l.length > 220 ? l.slice(0, 220) + '…' : l)).join(' / ')
}

function evidence(r) {
  switch (r.status) {
    case 'pass':
      if (r.command) return `\`${r.command}\` exited 0`
      if (r.chaos) return `every scenario ran under chaos, ${r.runs} runs`
      if (r.paths) return `all ${r.paths.taken.length} paths taken over ${r.runs} runs`
      return `${r.runs} run${r.runs === 1 ? '' : 's'}${r.custom ? ', custom check' : ''}`
    case 'fail':
      if (r.command || r.unshown) return r.failures[0].reason
      if (r.paths) return `${r.paths.taken.length} of ${r.paths.taken.length + r.paths.missed.length} paths taken; ` + r.failures.map((f) => f.reason).join('; ')
      return `${r.seeds.length} failing: ${describe(r.failures[0])}`
    case 'unproven':
      return describe(r.unproven[0])
    case 'cant-run':
      return r.reason
    case 'gap':
      return r.reason
    case 'waived':
      return r.reason
    default:
      return ''
  }
}

function compare(m, baseline) {
  if (!baseline) return { regressed: [], fixed: [] }
  const before = new Map(baseline.rules.map((r) => [r.id, r.status]))
  const regressed = []
  const fixed = []
  for (const r of m.rules) {
    const was = before.get(r.id)
    if (was === 'pass' && r.status !== 'pass') regressed.push({ id: r.id, was, now: r.status })
    if (was && was !== 'pass' && r.status === 'pass') fixed.push({ id: r.id, was, now: r.status })
  }
  return { regressed, fixed }
}

function cell(s) {
  return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

// The shots a rule names, as links from the folder the markdown is in; a name no run took is said so
function ruleShots(r, shots, from) {
  if (!r.shots || !r.shots.length) return ''
  const list = r.shots.map((name) => {
    const s = (shots || []).find((x) => x.name === name)
    return s ? `[${name}](${link(s.file, from)})` : `${name} (not taken)`
  })
  return ` · shots: ${list.join(', ')}`
}

function link(file, from) {
  return path.relative(from, file).split(path.sep).join('/').replace(/ /g, '%20')
}

// ### Screenshots: every shot a lane took, by scenario and seed, linked from the folder `from`
function screenshots(shots, from, heading = '###') {
  if (!shots || !shots.length) return ''
  const out = ['', `${heading} Screenshots`, '', '| Scenario | Seed | Step | Shot |', '| --- | --- | --- | --- |']
  for (const s of shots) out.push(`| ${cell(s.scenario)} | ${s.seed} | ${cell(s.name)} | ![${cell(s.name)}](${link(s.file, from)}) |`)
  return out.join('\n') + '\n'
}

// from: the folder the markdown is written in, for links to screenshots
function markdown(m, delta, from = null) {
  const out = []
  out.push('## Evidence', '')
  const extra = [m.variant && `variant ${m.variant}`, m.lane && `lane ${m.lane}`, m.builds && m.builds.length && 'builds ' + m.builds.map((b) => `${b.name} (${b.label})`).join(', ')].filter(Boolean)
  out.push(`Contract: ${m.contract} · proof ${m.proof} · trace v${m.trace} · ${m.mode} order · ${m.runs} scenario runs${extra.map((x) => ' · ' + x).join('')}`, '')
  if (m.unavailable) out.push(`**This lane couldn't run:** ${m.unavailable}`, '')
  if (delta.regressed.length) {
    out.push('**Met in the baseline, not met now:** ' + delta.regressed.map((d) => `${d.id} (${LABEL[d.now]})`).join(', '), '')
  }
  if (delta.fixed.length) out.push('Newly met since the baseline: ' + delta.fixed.map((d) => d.id).join(', '), '')
  out.push('| Rule | Status | Proof |', '| --- | --- | --- |')
  for (const r of m.rules) {
    const blocked = r.blocked && r.status !== 'pass' ? ` (blocked on ${r.blocked})` : ''
    const set = r.inherited || r.answers
    const shots = from ? ruleShots(r, m.shots, from) : ''
    out.push(`| ${r.id}${set ? ` (${set})` : ''} ${cell(r.title)} | ${status(r.status)} | ${cell(evidence(r) + blocked)}${shots} |`)
  }
  out.push('', counts(m.counts))
  return out.join('\n') + '\n' + (from ? screenshots(m.shots, from) : '')
}

// compare: false for a variant run, which has no baseline and never becomes one
function write(dir, m, { partial = false, rebaseline = false, outDir = path.join(dir, '.proof'), compare: withBaseline = true } = {}) {
  fs.mkdirSync(outDir, { recursive: true })
  const baselineFile = path.join(outDir, 'baseline.json')
  let baseline = null
  if (withBaseline && fs.existsSync(baselineFile)) baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'))
  const delta = compare(m, baseline)
  m.regressed = delta.regressed
  m.fixed = delta.fixed
  m.baseline = baseline ? baseline.runId : m.runId
  const md = markdown(m, delta, outDir)
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n')
  fs.writeFileSync(path.join(outDir, 'manifest.md'), md)
  // The first full run is the baseline the PR is measured against
  let baselined = false
  if (withBaseline && (!baseline || rebaseline) && !partial) {
    fs.writeFileSync(baselineFile, JSON.stringify(m, null, 2) + '\n')
    baselined = true
  }
  return { manifest: m, markdown: md, baselined, files: { json: path.join(outDir, 'manifest.json'), md: path.join(outDir, 'manifest.md') } }
}

module.exports = { tail, gist, build, write, markdown, compare, evidence, status, counts, screenshots, ruleShots, link, cell, LABEL, SYMBOL, UNCHECKED }
