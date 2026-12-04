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
  t.is(lint.rules.length, 3)

  const run = await s.tool('proof_run', { case: dir, seeds: 5 })
  t.ok(/LINK-02 .* \| ✅ met \|/.test(run.markdown))
  t.is(run.baselined, true)

  const missing = await s.tool('proof_step', { trace: path.join(dir, 'nope.ndjson'), step: 1 })
  t.ok(/ENOENT/.test(missing.error))

  const unknown = await s.call('tools/call', { name: 'nope', arguments: {} })
  t.is(unknown.error.code, -32602)
})
