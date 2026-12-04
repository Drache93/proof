const test = require('node:test')
const assert = require('node:assert')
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

test('mcp: initialize, list, run, step and a tool error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-mcp-'))
  fs.cpSync(path.join(__dirname, '..', 'examples', 'linking'), dir, { recursive: true, filter: (src) => !src.includes('.proof') })
  const s = session()
  try {
    const init = await s.call('initialize', { protocolVersion: '2025-06-18' })
    assert.strictEqual(init.result.serverInfo.name, 'proof')
    assert.match(init.result.instructions, /never edit a check block/)
    const list = await s.call('tools/list', {})
    assert.ok(list.result.tools.some((t) => t.name === 'proof_run'))

    const lint = await s.tool('proof_lint', { contract: path.join(dir, 'contract.md') })
    assert.strictEqual(lint.rules.length, 3)

    const run = await s.tool('proof_run', { case: dir, seeds: 5 })
    assert.match(run.markdown, /LINK-02 .* \| ✅ met \|/)
    assert.strictEqual(run.baselined, true)

    const missing = await s.tool('proof_step', { trace: path.join(dir, 'nope.ndjson'), step: 1 })
    assert.match(missing.error, /ENOENT/)

    const unknown = await s.call('tools/call', { name: 'nope', arguments: {} })
    assert.strictEqual(unknown.error.code, -32602)
  } finally {
    await s.close()
  }
})
