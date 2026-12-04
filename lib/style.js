// Terminal styling for the command line's human output. No dependencies.
//
// Colour is on for a TTY and off otherwise; NO_COLOR (any value) turns it
// off, and FORCE_COLOR turns it on (FORCE_COLOR=0 off). The symbols stay
// either way, so piped output still reads.

const STATUS = {
  pass: { symbol: '✔', color: 'green', label: 'met' },
  fail: { symbol: '✘', color: 'red', label: 'not met' },
  unproven: { symbol: '?', color: 'yellow', label: 'unproven' },
  'cant-run': { symbol: '⊘', color: 'dim', label: "can't run" },
  human: { symbol: '◉', color: 'blue', label: 'human' },
  waived: { symbol: '–', color: 'grey', label: 'waived' }
}

function colorEnabled(stream = process.stdout, env = process.env) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false
  if (env.FORCE_COLOR !== undefined) return !['0', 'false'].includes(env.FORCE_COLOR)
  return !!(stream && stream.isTTY) && env.TERM !== 'dumb'
}

function create({ stream = process.stdout, env = process.env, color = colorEnabled(stream, env), columns } = {}) {
  const truecolor = /^(truecolor|24bit)$/i.test(env.COLORTERM || '')
  const wrap = (open, close = '\x1b[39m') => (s) => (color && s !== '' ? open + s + close : String(s))
  const s = {
    color,
    // Wrapping and truncating only make sense on a terminal; piped output keeps every character
    columns: columns !== undefined ? columns : stream && stream.isTTY ? stream.columns || 80 : Infinity,
    teal: wrap(truecolor ? '\x1b[38;2;38;215;196m' : '\x1b[38;5;43m'),
    green: wrap('\x1b[32m'),
    red: wrap('\x1b[31m'),
    yellow: wrap('\x1b[33m'),
    blue: wrap('\x1b[34m'),
    grey: wrap('\x1b[90m'),
    bold: wrap('\x1b[1m', '\x1b[22m'),
    dim: wrap('\x1b[2m', '\x1b[22m')
  }
  s.status = (status) => {
    const st = STATUS[status] || { symbol: '·', color: 'dim', label: status }
    return s[st.color](st.symbol)
  }
  // "3 ✔ met · 1 ✘ not met", in the order of STATUS
  s.counts = (counts, sep = ' · ') =>
    Object.keys(STATUS)
      .filter((k) => counts[k])
      .map((k) => s[STATUS[k].color](`${counts[k]} ${STATUS[k].symbol} ${STATUS[k].label}`))
      .join(sep)
  s.fit = (text, width) => fit(text, width)
  s.wrap = (text, width, max) => wrapText(text, width, max)
  return s
}

// Cut plain text to width characters, ending in an ellipsis
function fit(text, width) {
  text = String(text)
  if (!(width < Infinity) || [...text].length <= width) return text
  if (width <= 1) return '…'.slice(0, Math.max(0, width))
  return [...text].slice(0, width - 1).join('') + '…'
}

// Word-wrap plain text to width, at most max lines (the last one cut with an ellipsis)
function wrapText(text, width, max = Infinity) {
  text = String(text).replace(/\s+/g, ' ').trim()
  if (!(width < Infinity)) return [text]
  width = Math.max(10, width)
  const lines = []
  let line = ''
  for (const word of text.split(' ')) {
    if (!line) line = word
    else if ([...line].length + 1 + [...word].length <= width) line += ' ' + word
    else {
      lines.push(line)
      line = word
    }
  }
  if (line) lines.push(line)
  const out = lines.map((l) => fit(l, width))
  if (out.length > max) {
    const kept = out.slice(0, max)
    kept[max - 1] = fit(kept[max - 1] + ' ' + out.slice(max).join(' '), width)
    return kept
  }
  return out
}

module.exports = { create, colorEnabled, fit, wrap: wrapText, STATUS }
