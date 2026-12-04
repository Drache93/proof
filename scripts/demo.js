#!/usr/bin/env node
// Records docs/demo.svg: a scripted terminal session with proof's real output, as an animated SVG.
// No recorder needed: each command runs for real in a copy of examples/linking, and its coloured
// output is replayed line by line. Rerun after a CLI change: node scripts/demo.js
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const BIN = path.join(ROOT, 'bin.js')
const OUT = process.argv[2] || path.join(ROOT, 'docs', 'demo.svg')

const SCENES = [
  { note: 'A contract: numbered rules, each with a check', cmd: 'proof lint linking', args: ['lint', 'linking'] },
  { note: 'Run the seeded scenarios and check every rule', cmd: 'proof run linking --seeds 10', args: ['run', 'linking', '--seeds', '10'] },
  { note: 'Put a bug back: the rule that catches it says where', cmd: 'LINK_BUG=lag proof run linking --seeds 10', args: ['run', 'linking', '--seeds', '10'], env: { LINK_BUG: 'lag' } },
  { note: 'The evidence a pull request carries', cmd: 'cat linking/.proof/manifest.md', file: 'linking/.proof/manifest.md' }
]

const COLS = 104
const ROWS = 22
const CHAR_W = 8.43
const LINE_H = 19
const PAD = 16
const BAR = 30
const W = Math.ceil(COLS * CHAR_W + PAD * 2)
const H = BAR + ROWS * LINE_H + PAD * 2

const BG = '#0f1716'
const FG = '#d7e2e0'
const PALETTE = ['#2e3436', '#ff6b6b', '#5fd38d', '#ffd166', '#6ea8fe', '#c792ea', '#26d7c4', '#d7e2e0']
const BRIGHT = ['#7a8a88', '#ff8787', '#7ee2a8', '#ffe08a', '#9ec5fe', '#dab2ff', '#4de0d0', '#ffffff']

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
    } else if (!m[0].startsWith('\x1b')) runs.push({ text: m[0], style })
  }
  if (runs.length) lines.push(runs)
  while (lines.length && !lines[lines.length - 1].some((r) => r.text.trim())) lines.pop()
  return lines
}

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function clip(runs, cols) {
  const out = []
  let n = 0
  for (const r of runs) {
    if (n >= cols) break
    const t = [...r.text].slice(0, cols - n).join('')
    n += [...t].length
    out.push({ text: t, style: r.style })
  }
  return out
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

function record() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-demo-'))
  fs.cpSync(path.join(ROOT, 'examples', 'linking'), path.join(tmp, 'linking'), { recursive: true, filter: (f) => !f.includes('.proof') })
  const scenes = []
  for (const s of SCENES) {
    let out
    if (s.file) out = fs.readFileSync(path.join(tmp, s.file), 'utf8')
    else try {
      out = execFileSync(process.execPath, [BIN, ...s.args], { cwd: tmp, env: Object.assign({}, process.env, { FORCE_COLOR: '1', COLORTERM: 'truecolor', COLUMNS: String(COLS), NO_COLOR: '' }, s.env || {}), encoding: 'utf8' })
    } catch (err) {
      out = err.stdout || ''
    }
    // paths in the output point at the temporary copy; show them relative to it
    out = out.split(tmp + path.sep).join('').split(tmp).join('.')
    scenes.push(Object.assign({}, s, { lines: parse(out) }))
  }
  fs.rmSync(tmp, { recursive: true, force: true })
  return scenes
}

// Timeline: each scene types its command, then prints its output a line at a time, then holds
function render(scenes) {
  const TYPE = 0.045
  const LINE = 0.05
  const HOLD = 3.2
  const items = []
  let t = 0
  const visible = []
  for (const s of scenes) {
    const start = t
    const els = []
    const prompt = [{ text: '$ ', style: { fg: '#26d7c4', bold: true } }]
    const comment = [{ text: '# ' + s.note, style: { fg: '#7a8a88' } }]
    els.push({ row: 0, at: t, runs: comment })
    t += 0.5
    const chars = [...s.cmd]
    for (let i = 1; i <= chars.length; i++) {
      els.push({ row: 1, at: t, until: i < chars.length ? t + TYPE : null, runs: prompt.concat([{ text: chars.slice(0, i).join(''), style: {} }]) })
      t += TYPE
    }
    t += 0.35
    const lines = s.lines.slice(0, ROWS - 3)
    lines.forEach((runs, i) => {
      els.push({ row: i + 2, at: t, runs: clip(runs, COLS) })
      t += LINE
    })
    t += HOLD
    for (const e of els) e.until = e.until || t
    visible.push({ start, end: t })
    items.push(...els)
  }
  const total = t
  const pct = (x) => ((x / total) * 100).toFixed(3)
  const css = []
  const texts = []
  items.forEach((e, i) => {
    const a = pct(e.at)
    const b = pct(e.until)
    // step-end holds each value until the next keyframe: hidden, shown from a, hidden again from b
    const frames = a === '0.000' ? `0%{opacity:1}${b}%{opacity:0}` : `0%{opacity:0}${a}%{opacity:1}${b}%{opacity:0}`
    css.push(`@keyframes k${i}{${frames}}.l${i}{animation:k${i} ${total.toFixed(2)}s step-end infinite}`)
    const y = BAR + PAD + (e.row + 1) * LINE_H - 5
    texts.push(`<text class="l${i}" x="${PAD}" y="${y}" opacity="0">${tspans(e.runs)}</text>`)
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="A terminal session: proof lint, proof run with every rule met, then a bug put back and caught">
<style>
text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'DejaVu Sans Mono',monospace;font-size:14px;fill:${FG};white-space:pre;font-variant-ligatures:none}
${css.join('\n')}
</style>
<rect width="${W}" height="${H}" rx="10" fill="${BG}"/>
<rect width="${W}" height="${BAR}" rx="10" fill="#16211f"/><rect y="${BAR - 10}" width="${W}" height="10" fill="#16211f"/>
<circle cx="20" cy="15" r="6" fill="#ff5f57"/><circle cx="40" cy="15" r="6" fill="#febc2e"/><circle cx="60" cy="15" r="6" fill="#28c840"/>
<text x="${W / 2}" y="20" text-anchor="middle" fill="#7a8a88" style="font-size:12px">proof</text>
${texts.join('\n')}
</svg>
`
}

const svg = render(record())
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, svg)
console.log(`wrote ${path.relative(process.cwd(), OUT)} (${(svg.length / 1024).toFixed(0)} KB)`)
