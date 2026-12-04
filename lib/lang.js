// Parser for the check language (docs/spec.md, section 3).
//
//   block   := line*                       (one per line, nesting by indent)
//   line    := 'forall' pattern ['where' pattern] ':'
//            | 'expect' pattern | 'once' pattern
//            | 'never' pattern ['until' pattern]
//            | pattern 'before' pattern
//            | 'count' pattern ('==' | '<=' | '>=' | '<' | '>') number
//   pattern := type ['{' field ':' value (',' field ':' value)* '}'] ['on' value]
//   value   := ['!'] ($var | _ | word | number | true | false | null | "string")

class CheckSyntaxError extends Error {
  constructor(message, line) {
    super(line ? `line ${line}: ${message}` : message)
    this.name = 'CheckSyntaxError'
    this.line = line
  }
}

function tokenize(text, lineNo) {
  const tokens = []
  const re = /\s*(?:("(?:[^"\\]|\\.)*")|(==|<=|>=|[{}:,!<>])|([^\s{}:,!<>="]+))/y
  let i = 0
  while (i < text.length) {
    re.lastIndex = i
    const m = re.exec(text)
    if (!m || m[0].length === 0) {
      if (/^\s*$/.test(text.slice(i))) break
      throw new CheckSyntaxError(`unexpected "${text.slice(i).trim()}"`, lineNo)
    }
    i = re.lastIndex
    if (m[1] !== undefined) tokens.push({ kind: 'str', value: JSON.parse(m[1]) })
    else if (m[2] !== undefined) tokens.push({ kind: 'punct', value: m[2] })
    else if (m[3] !== undefined) tokens.push({ kind: 'word', value: m[3] })
  }
  return tokens
}

class Cursor {
  constructor(tokens, lineNo) {
    this.tokens = tokens
    this.i = 0
    this.lineNo = lineNo
  }

  peek() {
    return this.tokens[this.i]
  }

  next() {
    const t = this.tokens[this.i++]
    if (!t) throw new CheckSyntaxError('unexpected end of line', this.lineNo)
    return t
  }

  isWord(value) {
    const t = this.peek()
    return !!t && t.kind === 'word' && t.value === value
  }

  isPunct(value) {
    const t = this.peek()
    return !!t && t.kind === 'punct' && t.value === value
  }

  expectPunct(value) {
    const t = this.next()
    if (t.kind !== 'punct' || t.value !== value) {
      throw new CheckSyntaxError(`expected "${value}", got "${t.value}"`, this.lineNo)
    }
  }

  done() {
    return this.i >= this.tokens.length
  }
}

const KEYWORDS = new Set(['forall', 'where', 'expect', 'once', 'never', 'until', 'before', 'count', 'on'])

function literal(word) {
  if (word === 'true') return true
  if (word === 'false') return false
  if (word === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(word)) return Number(word)
  return word
}

function parseValue(c) {
  let negate = false
  if (c.isPunct('!')) {
    c.next()
    negate = true
  }
  const t = c.next()
  let value
  if (t.kind === 'str') value = { kind: 'lit', value: t.value }
  else if (t.kind !== 'word') throw new CheckSyntaxError(`expected a value, got "${t.value}"`, c.lineNo)
  else if (t.value === '_') value = { kind: 'any' }
  else if (t.value.startsWith('$')) {
    if (!/^\$[A-Za-z_][\w]*$/.test(t.value)) throw new CheckSyntaxError(`bad variable "${t.value}"`, c.lineNo)
    value = { kind: 'var', name: t.value.slice(1) }
  } else value = { kind: 'lit', value: literal(t.value) }
  if (negate) {
    if (value.kind === 'any') throw new CheckSyntaxError('"!_" matches nothing', c.lineNo)
    value.negate = true
  }
  return value
}

function parsePattern(c) {
  const t = c.next()
  if (t.kind !== 'word' || KEYWORDS.has(t.value)) {
    throw new CheckSyntaxError(`expected an event type, got "${t.value}"`, c.lineNo)
  }
  if (t.value !== '*' && !/^[A-Za-z][\w-]*(\.[A-Za-z][\w-]*)*$/.test(t.value)) {
    throw new CheckSyntaxError(`bad event type "${t.value}"`, c.lineNo)
  }
  const pattern = { type: t.value, fields: [], actor: null }
  if (c.isPunct('{')) {
    c.next()
    while (!c.isPunct('}')) {
      const key = c.next()
      if (key.kind !== 'word') throw new CheckSyntaxError(`expected a field name, got "${key.value}"`, c.lineNo)
      c.expectPunct(':')
      pattern.fields.push({ key: key.value, value: parseValue(c) })
      if (c.isPunct(',')) c.next()
      else if (!c.isPunct('}')) throw new CheckSyntaxError('expected "," or "}"', c.lineNo)
    }
    c.next()
  }
  if (c.isWord('on')) {
    c.next()
    pattern.actor = parseValue(c)
    if (pattern.actor.kind === 'any') pattern.actor = null
  }
  return pattern
}

function parseLine(text, lineNo) {
  const c = new Cursor(tokenize(text, lineNo), lineNo)
  let node
  if (c.isWord('forall')) {
    c.next()
    node = { kind: 'forall', anchor: parsePattern(c), where: null, body: [] }
    if (c.isWord('where')) {
      c.next()
      node.where = parsePattern(c)
    }
    c.expectPunct(':')
  } else if (c.isWord('expect') || c.isWord('once')) {
    node = { kind: c.next().value, pattern: parsePattern(c) }
  } else if (c.isWord('never')) {
    c.next()
    node = { kind: 'never', pattern: parsePattern(c), until: null }
    if (c.isWord('until')) {
      c.next()
      node.until = parsePattern(c)
    }
  } else if (c.isWord('count')) {
    c.next()
    node = { kind: 'count', pattern: parsePattern(c) }
    const op = c.next()
    if (op.kind !== 'punct' || !['==', '<=', '>=', '<', '>'].includes(op.value)) {
      throw new CheckSyntaxError(`expected a comparison, got "${op.value}"`, lineNo)
    }
    const n = c.next()
    if (n.kind !== 'word' || !/^\d+$/.test(n.value)) throw new CheckSyntaxError('expected a whole number', lineNo)
    node.op = op.value
    node.n = Number(n.value)
  } else {
    const first = parsePattern(c)
    if (!c.isWord('before')) throw new CheckSyntaxError('expected a clause (expect, once, never, count, forall or "P before Q")', lineNo)
    c.next()
    node = { kind: 'before', first, then: parsePattern(c) }
  }
  if (!c.done()) throw new CheckSyntaxError(`unexpected "${c.peek().value}"`, lineNo)
  node.line = lineNo
  node.text = text.trim()
  return node
}

// A # outside a quoted string starts a comment
function stripComment(line) {
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted && ch === '\\') i++
    else if (ch === '"') quoted = !quoted
    else if (ch === '#' && !quoted) return line.slice(0, i)
  }
  return line
}

function parse(source, firstLine = 1) {
  const root = { kind: 'root', body: [] }
  const stack = [{ indent: -1, node: root }]
  const lines = source.split(/\r?\n/)
  let pendingForall = null
  for (let i = 0; i < lines.length; i++) {
    const raw = stripComment(lines[i])
    if (!raw.trim()) continue
    const lineNo = firstLine + i
    if (/^\s*\t/.test(raw)) throw new CheckSyntaxError('indent with spaces, not tabs', lineNo)
    const indent = raw.length - raw.trimStart().length
    if (pendingForall) {
      if (indent <= pendingForall.indent) throw new CheckSyntaxError('a forall needs at least one indented clause', pendingForall.node.line)
      stack.push(pendingForall)
      pendingForall = null
    }
    while (indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1]
    const siblings = parent.node.body
    if (siblings.length && siblings.indent !== undefined && siblings.indent !== indent) {
      throw new CheckSyntaxError('inconsistent indentation', lineNo)
    }
    siblings.indent = indent
    const node = parseLine(raw, lineNo)
    siblings.push(node)
    if (node.kind === 'forall') pendingForall = { indent, node }
  }
  if (pendingForall) throw new CheckSyntaxError('a forall needs at least one indented clause', pendingForall.node.line)
  if (!root.body.length) throw new CheckSyntaxError('empty check')
  return root
}

// Every event type a check mentions, by how it is used. `vacuous` holds the
// types whose absence would make a clause pass without proving anything:
// never P, P in count P <= n, Q in P before Q. A missing type in expect or
// once makes the clause fail, which is evidence, so those aren't listed.
function eventTypes(node, out = { anchors: new Set(), absent: new Set(), present: new Set(), vacuous: new Set() }) {
  for (const n of node.body) {
    if (n.kind === 'forall') {
      out.anchors.add(n.anchor.type)
      if (n.where) out.present.add(n.where.type)
      eventTypes(n, out)
    } else if (n.kind === 'never') {
      out.absent.add(n.pattern.type)
      out.vacuous.add(n.pattern.type)
      if (n.until) out.present.add(n.until.type)
    } else if (n.kind === 'before') {
      out.present.add(n.first.type)
      out.present.add(n.then.type)
      out.vacuous.add(n.then.type)
    } else {
      out.present.add(n.pattern.type)
      if (n.kind === 'count' && (n.op === '<=' || n.op === '<' || (n.op === '==' && n.n === 0))) out.vacuous.add(n.pattern.type)
    }
  }
  return out
}

module.exports = { parse, eventTypes, CheckSyntaxError }
