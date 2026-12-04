// An MCP session with proof's server over stdio, for tests
const path = require('path')
const { spawn } = require('child_process')

const BIN = path.join(__dirname, '..', '..', 'bin.js')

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

module.exports = { session }
