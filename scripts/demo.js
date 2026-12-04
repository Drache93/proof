#!/usr/bin/env node
// Records the README's terminal demos (docs/demo-*.svg) as animated SVGs, from proof's real output.
// No recorder and no dependencies: each demo copies examples/linking to a temporary folder, makes
// it a git repo (two commits: the code before the fix, then the fix, so variants have a before),
// runs its commands there for real through /bin/sh (with `proof` on the PATH), and replays the coloured
// output line by line with CSS keyframes. Each scene has a caption saying what to look for, and
// may end in a callout. Rerun after a CLI change:
//
//   node scripts/demo.js          every demo
//   node scripts/demo.js debug    just docs/demo-debug.svg
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const BIN = path.join(ROOT, 'bin.js')
const DOCS = path.join(ROOT, 'docs')

// Each demo: a title, an optional hidden setup (commands whose output isn't shown), and scenes.
// A scene's cmd is exactly what runs; it may be a function of what setup found (ctx).
// `show` colours a plain file listing; `callout` is shown once the output is out.
// Seed 1 of the bug variant's one run, kept under the case's .proof/variants/
const LAG_TRACE = 'linking/.proof/variants/bug-lag/runs/*/sync/1.ndjson'

const DEMOS = {
  catch: {
    title: 'catch a bug',
    scenes: [
      {
        caption: ['A contract is a markdown file of numbered rules, written before the code.', 'proof lint checks it on its own: syntax, scenarios, events no rule uses.'],
        note: 'lint the contract',
        cmd: 'proof lint linking',
        callout: 'No errors. Patch files suit only an example; the other warnings are events no rule checks.'
      },
      {
        caption: ['proof run runs the seeded scenarios and checks every rule against their traces.', 'The first full run is saved as the baseline.'],
        note: 'run the seeded scenarios, check every rule',
        cmd: 'proof run linking --seeds 10',
        callout: 'LINK-03 needs a person to judge it, so it stays "human", never "met".'
      },
      {
        caption: ['--bug lag puts a real bug back from the contract\'s Bugs table: the mac saves what it applied', 'late, so a restart re-applies a message. It runs in a scratch worktree. Watch LINK-02.'],
        note: 'put a bug back',
        cmd: 'proof run linking --bug lag --seeds 10',
        callout: 'Caught: the failing seed, the check line and the event. Replay it with proof replay --bug lag'
      }
    ]
  },

  debug: {
    title: 'debug a failure',
    setup: (ctx) => {
      ctx.sh('proof run linking --seeds 10')
    },
    scenes: [
      {
        caption: ['The bug is back and LINK-02 fails. Every run is seeded, and its trace is kept:', 'the last line says where.'],
        note: 'just the rule that failed',
        cmd: 'proof run linking --bug lag --rule LINK-02 --seeds 10',
        callout: 'Seed 1 fails at event 8. Is it flaky, or does it fail every time?'
      },
      {
        caption: ['proof replay re-runs one seed. With --times it counts the distinct traces it gets:', '1 means the failure reproduces exactly.'],
        note: 'same seed, five times',
        cmd: 'proof replay linking sync 1 --bug lag --times 5',
        callout: 'One distinct hash over five runs: deterministic, so it can be fixed and checked.'
      },
      {
        caption: ['proof events queries a trace by type, actor or regular expression.', 'Everything that happened to message m0:'],
        note: 'what happened to m0',
        cmd: `proof events ${LAG_TRACE} --grep m0`,
        callout: 'm0 is applied at event 3, resent at 6, and applied again at 8.'
      },
      {
        caption: ['proof step shows the events around the one the failure names.'],
        note: 'the steps around event 8',
        cmd: `proof step ${LAG_TRACE} 8 --before 5 --after 1`,
        callout: 'The mac restarted, asked for sync with have: 0 (it saved nothing), so m0 came again.'
      }
    ]
  },

  contract: {
    title: 'rules and checks',
    setup: (ctx) => {
      fs.copyFileSync(ctx.lastTrace('proof run linking --seeds 1 --json'), path.join(ctx.dir, 'ok-seed-1.ndjson'))
      fs.copyFileSync(ctx.lastTrace('proof run linking --bug lag --seeds 1 --json'), path.join(ctx.dir, 'lag-seed-1.ndjson'))
    },
    scenes: [
      {
        caption: ['A rule is a heading, a few fields and a check block in a small language over events.', 'This one is from the example contract.'],
        note: 'one rule',
        cmd: 'sed -n 34,42p linking/contract.md',
        show: 'markdown',
        callout: 'forall binds $id to each msg.sent; once wants exactly one msg.applied with that id.'
      },
      {
        caption: ['proof check runs rules against traces you already have: a saved seed, a CI run,', 'a real device. This trace is seed 1 of a run with the bug back.'],
        note: 'check a trace you already have',
        cmd: 'proof check linking lag-seed-1.ndjson --rule LINK-02',
        callout: 'Two matching events where the rule wants one: the clause and the event that broke it.'
      },
      {
        caption: ['A rule never passes vacuously. Strip every msg.sent from a good trace and LINK-02', "has nothing to hold over: it can't run, it isn't met."],
        note: 'a trace with nothing to check',
        cmd: 'grep -v msg.sent ok-seed-1.ndjson > quiet.ndjson; proof check linking quiet.ndjson',
        callout: 'LINK-01 still has drops to check, so it is met; LINK-02 says why it has no evidence.'
      }
    ]
  },

  manifest: {
    title: 'the evidence',
    layout: 'cases',
    setup: (ctx) => {
      ctx.sh('proof prove linking --base HEAD~1 --seeds 10')
    },
    scenes: [
      {
        caption: ['proof cases lists the cases it finds in ./proof, ./cases and $PROOF_CASES,', 'with each one\'s last result.'],
        note: 'every case and its last run',
        cmd: 'proof cases',
        callout: 'Two rules met and one for a human, with every scenario written.'
      },
      {
        caption: ['Every run writes .proof/manifest.md: the evidence a pull request carries. After proof prove it also', 'says what the rules did before the change and which bugs they catch. GitHub renders the tables.'],
        note: 'the manifest for the PR',
        cmd: 'cat cases/linking/.proof/manifest.md',
        show: 'markdown',
        callout: 'Each rule says what backs it; each bug, the rule that caught it.'
      }
    ]
  },

  prove: {
    title: 'prove the rules have teeth',
    scenes: [
      {
        caption: ['HEAD~1 is the code before the fix: the mac saved what it applied in batches. The fix', 'commit saves each message at once, and adds LINK-02 to the contract.'],
        note: 'the change',
        cmd: 'git log --oneline',
        callout: 'A rule that would have passed before the change proves nothing about it.'
      },
      {
        caption: ['The contract lists the bugs its rules exist to catch. LINK-01 is marked as a guard:', 'behaviour from before the change that must not break.'],
        note: 'the bugs the rules must catch',
        cmd: "sed -n '/^## Bugs/,$p' linking/contract.md",
        show: 'markdown',
        callout: 'In a real repo a bug is the fix commit (fix <sha>), so main carries no patches.'
      },
      {
        caption: ['proof prove runs the contract three ways, each in a scratch git worktree: the code as it is,', 'the code before the change, and with each bug put back. It says in advance what must fail.'],
        note: 'after, before, and every bug',
        cmd: 'proof prove linking --base HEAD~1 --seeds 10',
        callout: 'LINK-02 fails before the fix and holds after; each bug is caught by the rule that claims it.'
      }
    ]
  },

  ci: {
    title: 'one command for CI',
    scenes: [
      {
        caption: ['The example\'s proof.json: a build (the commit before the fix), a mixed lane that runs the old', 'and new code side by side, and the pr profile: the stages a pull request must pass.'],
        note: 'builds, lanes and a ci profile',
        cmd: 'cat linking/proof.json',
        callout: 'LINK-04 says "- lane: mixed": it is judged only on that lane\'s runs.'
      },
      {
        caption: ['proof ci runs every stage in order and writes one report: lint, after, before the change,', 'each known bug put back, then the mixed lane with the old build checked out beside the new.'],
        note: 'every stage, one report',
        cmd: 'proof ci linking',
        callout: 'Green. .proof/ci/report.md is the PR\'s evidence, and goes to the GitHub job summary.'
      },
      {
        caption: ['Put the lag bug back in the working tree, and ci stops at the first stage that fails:', 'after. What it would have run next is skipped, and it exits 1.'],
        note: 'a regression: stop at the first red stage',
        cmd: 'git apply --directory=linking linking/bugs/lag.patch; proof ci linking',
        callout: 'LINK-02 not met, with the seed and the event: replay it with proof replay.'
      }
    ]
  },

  help: {
    title: 'commands',
    scenes: [
      {
        caption: ['run, prove, ci and check produce the evidence; bug lists the bugs rules must catch; replay, events,', 'step, diff and hash dig into traces; mcp serves the same tools to a coding agent.'],
        note: 'every command',
        cmd: 'proof --help'
      },
      {
        caption: ['Each command documents its own flags: proof <command> --help.', 'run takes a case, a part (feature/part) or a whole feature.'],
        note: 'the flags of one',
        cmd: 'proof run --help'
      }
    ]
  }
}

const COLS = 104
const CHAR_W = 8.43
const LINE_H = 19
const PAD = 16
const BAR = 30
const CAP_LINE = 21
const W = Math.ceil(COLS * CHAR_W + PAD * 2)

// Pace: readable, not rushed
const TYPE = 0.08 // per character typed
const TYPE_MAX = 4 // a long command types no slower than this in all
const TYPE_FRAMES = 30 // at most this many frames to type one command
const THINK = 1 // after typing, before the output
const LINE = 0.14 // between output lines
const CALLOUT = 0.8 // after the output, before the callout
const HOLD = 6 // a finished scene stays this long

const BG = '#0f1716'
const FG = '#d7e2e0'
const TEAL = '#26d7c4'
const MUTED = '#7a8a88'
const PALETTE = ['#2e3436', '#ff6b6b', '#5fd38d', '#ffd166', '#6ea8fe', '#c792ea', TEAL, FG]
const BRIGHT = [MUTED, '#ff8787', '#7ee2a8', '#ffe08a', '#9ec5fe', '#dab2ff', '#4de0d0', '#ffffff']

function xterm256(n) {
  if (n < 8) return PALETTE[n]
  if (n < 16) return BRIGHT[n - 8]
  if (n < 232) {
    const v = [0, 95, 135, 175, 215, 255]
    const i = n - 16
    return rgb(v[Math.floor(i / 36)], v[Math.floor(i / 6) % 6], v[i % 6])
  }
  const g = 8 + (n - 232) * 10
  return rgb(g, g, g)
}

function rgb(r, g, b) {
  return '#' + [r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')
}

// ANSI text to lines of styled runs
function parse(text) {
  const lines = []
  let runs = []
  let style = { fg: null, bold: false, dim: false }
  const re = /\x1b\[([0-9;]*)m|\n|[^\x1b\n]+/g
  let m
  while ((m = re.exec(text))) {
    if (m[0] === '\n') {
      lines.push(runs)
      runs = []
    } else if (m[1] !== undefined) {
      const codes = m[1] === '' ? [0] : m[1].split(';').map(Number)
      style = Object.assign({}, style)
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i]
        if (c === 0) style = { fg: null, bold: false, dim: false }
        else if (c === 1) style.bold = true
        else if (c === 2) style.dim = true
        else if (c === 22) style.bold = style.dim = false
        else if (c === 39) style.fg = null
        else if (c >= 30 && c <= 37) style.fg = PALETTE[c - 30]
        else if (c >= 90 && c <= 97) style.fg = BRIGHT[c - 90]
        else if (c === 38 && codes[i + 1] === 5) (style.fg = xterm256(codes[i + 2])), (i += 2)
        else if (c === 38 && codes[i + 1] === 2) (style.fg = rgb(codes[i + 2], codes[i + 3], codes[i + 4])), (i += 4)
      }
    } else if (!m[0].startsWith('\x1b')) runs.push({ text: m[0].replace(/\r/g, ''), style })
  }
  if (runs.length) lines.push(runs)
  while (lines.length && !lines[lines.length - 1].some((r) => r.text.trim())) lines.pop()
  return lines
}

// A plain contract excerpt, coloured the way an editor would: headings, fields, the check language
function markdown(text) {
  const c = (fg, extra) => Object.assign({ fg, bold: false, dim: false }, extra)
  const KW = /\b(forall|where|once|never|until|before|expect|count)\b/
  let fenced = false
  return text
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => {
      if (l.startsWith('```')) {
        fenced = !fenced
        return [{ text: l, style: c(MUTED) }]
      }
      if (!fenced && !/^\s*$/.test(l) && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('**') && !/^- [\w ]+:/.test(l)) return [{ text: l, style: c(FG) }]
      if (l.startsWith('#')) return [{ text: l, style: c(TEAL, { bold: true }) }]
      // a table row: pipes and rules dim, the status emoji left as they are
      if (l.startsWith('|')) return l.split(/(\|)/).filter(Boolean).map((x) => ({ text: x, style: c(x === '|' || /^[\s-]+$/.test(x) ? MUTED : FG) }))
      if (l.startsWith('**')) return l.split(/(\*\*[^*]+\*\*)/).filter(Boolean).map((x) => ({ text: x, style: c(x.startsWith('**') ? '#ff6b6b' : FG, { bold: x.startsWith('**') }) }))
      const field = l.match(/^(- )([\w ]+:)(.*)$/)
      if (field) return [{ text: field[1] + field[2], style: c(MUTED) }, { text: field[3], style: c(FG) }]
      // the check language: keywords, event names, $variables
      const runs = []
      for (const tok of l.split(/(\s+|[{}:,])/)) {
        if (!tok) continue
        const fg = KW.test(tok) && tok.match(KW)[0] === tok ? '#c792ea' : tok.startsWith('$') ? '#ffd166' : /^[a-z_]+\.[a-z_]+$/.test(tok) ? TEAL : FG
        runs.push({ text: tok, style: c(fg) })
      }
      return runs
    })
}

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Wrap a line of runs at cols, at a space where there is one, continuing under its own indent
function wrap(runs, cols) {
  const chars = []
  for (const r of runs) for (const ch of r.text) chars.push({ ch, style: r.style })
  const indent = (runs.map((r) => r.text).join('').match(/^ */)[0].length) % cols
  const spans = []
  let start = 0
  while (start < chars.length) {
    const room = spans.length ? cols - indent : cols
    let end = Math.min(chars.length, start + room)
    if (end < chars.length) {
      for (let i = end; i > start + room / 2; i--) {
        if (chars[i].ch === ' ') {
          end = i
          break
        }
      }
    }
    spans.push([start, end])
    start = end
    while (start < chars.length && chars[start].ch === ' ') start++
  }
  if (!spans.length) return [[]]
  return spans.map(([a, b], n) => {
    const line = n ? [{ text: ' '.repeat(indent), style: {} }] : []
    for (let i = a; i < b; i++) {
      const last = line[line.length - 1]
      if (last && last.style === chars[i].style) last.text += chars[i].ch
      else line.push({ text: chars[i].ch, style: chars[i].style })
    }
    return line
  })
}

function tspans(runs) {
  return runs
    .map(({ text, style }) => {
      const a = []
      if (style.fg) a.push(`fill="${style.fg}"`)
      if (style.bold) a.push('font-weight="bold"')
      if (style.dim) a.push('opacity="0.6"')
      return `<tspan${a.length ? ' ' + a.join(' ') : ''}>${esc(text)}</tspan>`
    })
    .join('')
}

// The copy as a git repo, so variants have code to run: the code before the fix (the mac saved
// what it applied in batches, and the contract had no LINK-02), then the fix. Fixed names and
// dates, so the commits are the same every time.
const GIT_ENV = { GIT_AUTHOR_NAME: 'proof demo', GIT_AUTHOR_EMAIL: 'demo@example.invalid', GIT_COMMITTER_NAME: 'proof demo', GIT_COMMITTER_EMAIL: 'demo@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T12:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T12:00:00Z' }

function history(dir, rel) {
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'core.hooksPath=' + os.devNull, '-c', 'commit.gpgsign=false', ...args], { env: Object.assign({}, process.env, GIT_ENV), stdio: ['ignore', 'pipe', 'pipe'] })
  const caseDir = path.join(dir, rel)
  const contract = fs.readFileSync(path.join(caseDir, 'contract.md'), 'utf8')
  const fixed = fs.readFileSync(path.join(caseDir, 'link.js'), 'utf8')
  fs.writeFileSync(path.join(dir, '.gitignore'), '.proof/\n')
  git('init', '-q', '-b', 'main')
  git('apply', '--directory=' + rel, path.join(rel, 'bugs', 'lag.patch'))
  fs.writeFileSync(path.join(caseDir, 'contract.md'), contract.replace(/### LINK-02[\s\S]*?(?=### LINK-03)/, ''))
  git('add', '-A')
  git('commit', '-q', '-m', 'A toy phone-to-mac link')
  fs.writeFileSync(path.join(caseDir, 'link.js'), fixed)
  fs.writeFileSync(path.join(caseDir, 'contract.md'), contract)
  git('commit', '-q', '-am', 'Save each message as the mac applies it')
}

function record(demo) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-demo-')))
  const dir = path.join(tmp, 'work')
  const bin = path.join(tmp, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.symlinkSync(BIN, path.join(bin, 'proof'))
  const caseDir = demo.layout === 'cases' ? path.join(dir, 'cases', 'linking') : path.join(dir, 'linking')
  fs.cpSync(path.join(ROOT, 'examples', 'linking'), caseDir, { recursive: true, filter: (f) => !f.includes('.proof') })
  history(dir, path.relative(dir, caseDir))

  // Paths in the output point at the temporary copy: show them relative to it
  const scrub = (out) => out.split(dir + path.sep).join('').split(dir).join('.').split(tmp).join('.')
  const ctx = {
    dir,
    sh(cmd, env = {}, { color = false } = {}) {
      const e = Object.assign({}, process.env, GIT_ENV, { PATH: bin + path.delimiter + process.env.PATH, NO_COLOR: '' }, env)
      delete e.FORCE_COLOR
      if (color) Object.assign(e, { FORCE_COLOR: '1', COLORTERM: 'truecolor', COLUMNS: String(COLS) })
      else e.NO_COLOR = '1'
      try {
        return scrub(execFileSync('/bin/sh', ['-c', cmd], { cwd: dir, env: e, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
      } catch (err) {
        return scrub((err.stdout || '') + (err.stderr || ''))
      }
    },
    // The first trace of a --json run, as an absolute path
    lastTrace(cmd, env) {
      const r = JSON.parse(ctx.sh(cmd, env))
      return path.join(dir, r.variants ? r.variants[0].traces : r.traces, 'sync', '1.ndjson')
    }
  }

  if (demo.setup) demo.setup(ctx)
  const scenes = []
  for (const s of demo.scenes) {
    const cmd = typeof s.cmd === 'function' ? s.cmd(ctx) : s.cmd
    const out = ctx.sh(cmd, {}, { color: true })
    const lines = s.show === 'markdown' ? markdown(out) : parse(out)
    if (s.after) s.after(ctx, out)
    scenes.push(Object.assign({}, s, { cmd, lines: lines.flatMap((l) => wrap(l, COLS)) }))
  }
  fs.rmSync(tmp, { recursive: true, force: true })

  // Nothing private may leak into a published SVG
  const text = JSON.stringify(scenes)
  for (const p of [os.homedir(), os.tmpdir(), tmp]) {
    if (text.includes(p)) throw new Error(`demo output still contains ${p}`)
  }
  return scenes
}

// Timeline: each scene shows its caption, types its command, prints its output a line at a time,
// shows its callout, then holds
function render(demo, scenes) {
  const capLines = Math.max(...scenes.map((s) => s.caption.length))
  const CAP = capLines * CAP_LINE + 18
  const rows = Math.max(...scenes.map((s) => 2 + s.lines.length + (s.callout ? 2 : 0)))
  const TOP = BAR + CAP
  const H = TOP + PAD * 2 + rows * LINE_H - 4
  const y = (row) => TOP + PAD + (row + 1) * LINE_H - 5

  const items = []
  let t = 0
  scenes.forEach((s, n) => {
    const els = []
    // the caption and the scene counter stay for the whole scene
    // a shorter caption sits in the middle of the strip
    const off = BAR + 9 + ((capLines - s.caption.length) * CAP_LINE) / 2
    const cap = s.caption.map((l, i) => `<text class="cap" x="${PAD + 10}" y="${off + (i + 1) * CAP_LINE - 5}">${esc(l)}</text>`).join('')
    els.push({ at: t, svg: cap })
    els.push({ at: t, svg: `<text class="ctr" x="${W - PAD}" y="20" text-anchor="end">${n + 1} / ${scenes.length}</text>` })
    els.push({ at: t, svg: `<text x="${PAD}" y="${y(0)}"><tspan fill="${MUTED}">${esc('# ' + s.note)}</tspan></text>` })
    t += 0.6
    // a long command types a few characters per frame, so the file stays small
    const chars = [...s.cmd]
    const step = Math.ceil(chars.length / TYPE_FRAMES)
    const per = Math.min(TYPE, TYPE_MAX / chars.length) * step
    for (let i = step; i < chars.length + step; i += step) {
      const last = i >= chars.length
      const typed = esc(chars.slice(0, i).join('')) + (last ? '' : `<tspan fill="${TEAL}">▌</tspan>`)
      els.push({ at: t, until: last ? null : t + per, svg: `<text x="${PAD}" y="${y(1)}"><tspan fill="${TEAL}" font-weight="bold">$ </tspan>${typed}</text>` })
      t += per
    }
    t += THINK
    s.lines.forEach((runs, i) => {
      els.push({ at: t, svg: `<text x="${PAD}" y="${y(i + 2)}">${tspans(runs)}</text>` })
      t += LINE
    })
    if (s.callout) {
      t += CALLOUT
      const row = s.lines.length + 3
      const top = y(row) - LINE_H + 5
      els.push({
        at: t,
        svg: `<rect x="${PAD - 6}" y="${top - 3}" width="${W - PAD * 2 + 12}" height="${LINE_H + 6}" rx="4" fill="${TEAL}" fill-opacity="0.14"/><rect x="${PAD - 6}" y="${top - 3}" width="3" height="${LINE_H + 6}" fill="${TEAL}"/><text class="call" x="${PAD + 6}" y="${y(row)}">→ ${esc(s.callout)}</text>`
      })
    }
    t += HOLD
    for (const e of els) e.until = e.until || t
    items.push(...els)
  })

  const total = t
  const pct = (x) => ((x / total) * 100).toFixed(3)
  const css = []
  const body = []
  items.forEach((e, i) => {
    const a = pct(e.at)
    const b = pct(e.until)
    // step-end holds each value until the next keyframe: hidden, shown from a, hidden again from b
    const frames = a === '0.000' ? `0%{opacity:1}${b}%{opacity:0}` : `0%{opacity:0}${a}%{opacity:1}${b}%{opacity:0}`
    css.push(`@keyframes k${i}{${frames}}.l${i}{animation:k${i} ${total.toFixed(2)}s step-end infinite}`)
    body.push(`<g class="l${i}" opacity="0">${e.svg}</g>`)
  })
  const label = `A terminal session, ${demo.title}: ` + scenes.map((s) => s.cmd).join('; ')
  return {
    seconds: total,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label).replace(/"/g, '&quot;')}">
<style>
text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'DejaVu Sans Mono','Liberation Mono',monospace;font-size:14px;fill:${FG};white-space:pre;font-variant-ligatures:none}
.cap{font-family:system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;fill:${TEAL};white-space:normal}
.ctr{font-size:12px;fill:${MUTED}}
.call{fill:#4de0d0;font-weight:bold}
${css.join('\n')}
</style>
<rect width="${W}" height="${H}" rx="10" fill="${BG}"/>
<rect width="${W}" height="${BAR}" rx="10" fill="#16211f"/><rect y="${BAR - 10}" width="${W}" height="10" fill="#16211f"/>
<rect y="${BAR}" width="${W}" height="${CAP}" fill="#0a100f"/><rect x="${PAD}" y="${BAR + 10}" width="3" height="${CAP - 20}" fill="${TEAL}"/><rect y="${TOP - 1}" width="${W}" height="1" fill="#1f2d2b"/>
<circle cx="20" cy="15" r="6" fill="#ff5f57"/><circle cx="40" cy="15" r="6" fill="#febc2e"/><circle cx="60" cy="15" r="6" fill="#28c840"/>
<text x="${W / 2}" y="20" text-anchor="middle" fill="${MUTED}" style="font-size:12px">proof · ${esc(demo.title)}</text>
${body.join('\n')}
</svg>
`
  }
}

const only = process.argv[2]
if (only && !DEMOS[only]) {
  console.error(`no demo "${only}": one of ${Object.keys(DEMOS).join(', ')}`)
  process.exit(2)
}
for (const name of only ? [only] : Object.keys(DEMOS)) {
  const { svg, seconds } = render(DEMOS[name], record(DEMOS[name]))
  const out = path.join(DOCS, `demo-${name}.svg`)
  fs.writeFileSync(out, svg)
  console.log(`wrote ${path.relative(process.cwd(), out)} (${(svg.length / 1024).toFixed(0)} KB, ${seconds.toFixed(0)} s)`)
}
