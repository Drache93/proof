// Terminal text with ANSI colour, drawn as SVG: proof's own output as an image, for places that
// can't show a terminal (a PR body). Also the README demos' palette and parser. No dependencies.

const BG = '#0f1716'
const FG = '#d7e2e0'
const TEAL = '#26d7c4'
const MUTED = '#7a8a88'
const PALETTE = ['#2e3436', '#ff6b6b', '#5fd38d', '#ffd166', '#6ea8fe', '#c792ea', TEAL, FG]
const BRIGHT = [MUTED, '#ff8787', '#7ee2a8', '#ffe08a', '#9ec5fe', '#dab2ff', '#4de0d0', '#ffffff']
const FONT = "ui-monospace,SFMono-Regular,Menlo,Consolas,'DejaVu Sans Mono','Liberation Mono',monospace"
const CHAR_W = 8.43
const LINE_H = 19
const PAD = 16
const BAR = 30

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

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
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

// A still terminal window showing text (ANSI colour kept), lines wrapped at cols.
// { title, cols, prompt }: prompt is a command shown first, after a "$ "
function card(text, { title = 'proof', cols = 110, prompt = null } = {}) {
  const lines = parse(text).flatMap((runs) => wrap(runs, cols))
  if (prompt) lines.unshift([{ text: '$ ', style: { fg: TEAL, bold: true } }, { text: prompt, style: {} }], [])
  const W = Math.ceil(cols * CHAR_W + PAD * 2)
  const H = BAR + PAD * 2 + lines.length * LINE_H
  const y = (row) => BAR + PAD + (row + 1) * LINE_H - 5
  const body = lines.map((runs, i) => (runs.length ? `<text x="${PAD}" y="${y(i)}">${tspans(runs)}</text>` : '')).filter(Boolean)
  const label = parse(text).map((runs) => runs.map((r) => r.text).join('')).join('\n')
  return `<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label).replace(/"/g, '&quot;')}">
<style>
text{font-family:${FONT};font-size:14px;fill:${FG};white-space:pre;font-variant-ligatures:none}
</style>
<rect width="${W}" height="${H}" rx="10" fill="${BG}"/>
<rect width="${W}" height="${BAR}" rx="10" fill="#16211f"/><rect y="${BAR - 10}" width="${W}" height="10" fill="#16211f"/>
<circle cx="20" cy="15" r="6" fill="#ff5f57"/><circle cx="40" cy="15" r="6" fill="#febc2e"/><circle cx="60" cy="15" r="6" fill="#28c840"/>
<text x="${W / 2}" y="20" text-anchor="middle" fill="${MUTED}" style="font-size:12px">${esc(title)}</text>
${body.join('\n')}
</svg>
`
}

module.exports = { card, parse, wrap, tspans, esc, xterm256, rgb, BG, FG, TEAL, MUTED, PALETTE, BRIGHT, FONT, CHAR_W, LINE_H, PAD, BAR }
