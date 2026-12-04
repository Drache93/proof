const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const BIN = path.join(__dirname, '..', 'bin.js')

function session() {
  const child = spawn(process.execPath, [BIN, 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const waiting = new Map()
  let buf = ''
  child.stdout.on('data', (d) => {
    buf += d
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buf.slice(0, nl))
      buf = buf.slice(nl + 1)
      waiting.get(msg.id)?.(msg)
    }
  })
  let id = 0
  return {
    call(method, params) {
      const n = ++id
      return new Promise((resolve) => {
        waiting.set(n, resolve)
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
      })
    },
    async tool(name, args) {
      const r = await this.call('tools/call', { name, arguments: args })
      const text = r.result.content[0].text
      return r.result.isError ? { error: text } : JSON.parse(text)
    },
    close() {
      child.stdin.end()
      return new Promise((resolve) => child.on('close', resolve))
    }
  }
}

test('mcp: initialize, list, run, step and a tool error', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-mcp-'))
  fs.cpSync(path.join(__dirname, '..', 'examples', 'linking'), dir, { recursive: true, filter: (src) => !src.includes('.proof') })
  const s = session()
  t.teardown(() => s.close(), { force: true })
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }), { force: true })
  const init = await s.call('initialize', { protocolVersion: '2025-06-18' })
  t.is(init.result.serverInfo.name, 'proof')
  t.ok(/never edit a check block/.test(init.result.instructions))
  const list = await s.call('tools/list', {})
  t.ok(list.result.tools.some((tool) => tool.name === 'proof_run'))

  const lint = await s.tool('proof_lint', { contract: path.join(dir, 'contract.md') })
  t.is(lint.rules.length, 4)

  const run = await s.tool('proof_run', { case: dir, seeds: 5 })
  t.ok(/LINK-02 .* \| ✅ met \|/.test(run.markdown))
  t.is(run.baselined, true)

  const missing = await s.tool('proof_step', { trace: path.join(dir, 'nope.ndjson'), step: 1 })
  t.ok(/ENOENT/.test(missing.error))

  const unknown = await s.call('tools/call', { name: 'nope', arguments: {} })
  t.is(unknown.error.code, -32602)
})

test('mcp: run a bug variant, add a bug, prove', async (t) => {
  const { linkingRepo } = require('./helpers/repo')
  const repo = linkingRepo(t)
  const s = session()
  t.teardown(() => s.close(), { force: true })
  const init = await s.call('initialize', { protocolVersion: '2025-06-18' })
  t.ok(/proof_prove/.test(init.result.instructions), 'agents are told to prove before a PR is done')
  t.ok(/## Bugs/.test(init.result.instructions), 'and to add the bugs they fix')
  const names = (await s.call('tools/list', {})).result.tools.map((x) => x.name)
  for (const n of ['proof_prove', 'proof_bug_add', 'proof_bug_save']) t.ok(names.includes(n), n)

  const run = await s.tool('proof_run', { case: 'linking', cwd: repo.root, bug: ['lag'], seeds: 3 })
  t.is(run.variants[0].verdict.status, 'caught')
  t.alike(run.variants[0].problems.map((p) => p.id), ['LINK-02'])

  const add = await s.tool('proof_bug_add', { case: 'linking', cwd: repo.root, name: 'late-save', fix: repo.fix, caught_by: ['LINK-02'] })
  t.is(add.from, `fix ${repo.fix.slice(0, 12)}`)

  const prove = await s.tool('proof_prove', { case: 'linking', cwd: repo.root, base: 'HEAD~1', seeds: 5 })
  t.is(prove.ok, true, JSON.stringify(prove.failures))
  t.alike(prove.bugs.map((b) => [b.name, b.status]), [['lag', 'caught'], ['no-error-listener', 'caught'], ['renamed-ids', 'caught'], ['late-save', 'caught']])
  t.ok(/### Bugs it catches/.test(prove.markdown))
})

test('mcp: a gap is a problem in proof_run and proof_ci, and lint warns (errors with strict)', async (t) => {
  const { linkingRepo } = require('./helpers/repo')
  const repo = linkingRepo(t)
  const file = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('## Bugs', '### LINK-05: The link feels instant\n- proof: human\n\n## Bugs'))
  const s = session()
  t.teardown(() => s.close(), { force: true })
  const init = await s.call('initialize', { protocolVersion: '2025-06-18' })
  t.ok(/a rule you can't check yet is a gap/.test(init.result.instructions))
  t.ok(/PROOF_BASE/.test(init.result.instructions))
  const run = await s.tool('proof_run', { case: 'linking', cwd: repo.root, seeds: 2 })
  const gap = run.problems.find((p) => p.id === 'LINK-05')
  t.is(gap.status, 'gap')
  t.ok(/^no check: write one/.test(gap.reason))
  const lint = await s.tool('proof_lint', { contract: 'linking', cwd: repo.root })
  t.ok(lint.warnings.some((w) => /^LINK-05: gap: no check/.test(w)))
  t.is(lint.rules.find((r) => r.id === 'LINK-05').kind, 'gap')
  const strict = await s.tool('proof_lint', { contract: 'linking', cwd: repo.root, strict: true })
  t.ok(strict.errors.some((w) => /^LINK-05: gap: no check/.test(w)))
  const c = await s.tool('proof_ci', { targets: ['linking'], cwd: repo.root })
  t.is(c.ok, false)
  t.is(c.verdict, 'red: 1 gap at after')
  t.is(c.gaps, 1)
})
