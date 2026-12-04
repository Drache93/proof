// Services a lane needs while its scenarios run, such as a local DHT testnet: proof starts
// each one, waits for its first line of output to be JSON (ready), hands that line to the
// scenarios in the environment variable the service names, and stops it (its whole process
// group) after the lane. In a sandboxed lane a service runs in the sandbox too.
const { spawn } = require('child_process')

function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {}
  }
}

// def: from config.load; opts: { env, cwd, wrap(command, cwd) -> [file, args] }
// Resolves to { name, value, env: { VAR: value }, stop() }, or rejects with why it isn't ready
function start(def, { env = process.env, cwd, wrap = null } = {}) {
  const dir = def.cwd || cwd
  const [file, args] = wrap ? wrap(def.run, dir) : [def.run, []]
  const child = spawn(file, args, { cwd: dir, env, shell: !wrap, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
  let exited = null
  const gone = new Promise((resolve) => child.on('close', (code, signal) => resolve((exited = code === null ? signal : code))))
  const stop = async () => {
    if (exited !== null) return
    killGroup(child, 'SIGTERM')
    const t = setTimeout(() => killGroup(child, 'SIGKILL'), 2000)
    await gone
    clearTimeout(t)
  }
  return new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    let done = false
    const fail = async (why) => {
      if (done) return
      done = true
      clearTimeout(timer)
      await stop()
      const tail = (err.trim() || out.trim()).split('\n').slice(-3).join(' / ')
      reject(new Error(`service ${def.name} (\`${def.run}\`) ${why}${tail ? ': ' + tail : ''}`))
    }
    const timer = setTimeout(() => fail(`wasn't ready within ${def.timeout} ms (its first line of output must be JSON)`), def.timeout)
    child.stderr.on('data', (d) => {
      err = require('./manifest').tail(err + d)
    })
    child.stdout.on('data', (d) => {
      if (done) return
      out += d
      const nl = out.indexOf('\n')
      if (nl === -1) return
      const line = out.slice(0, nl).trim()
      try {
        JSON.parse(line)
      } catch {
        fail(`printed "${line.slice(0, 80)}" first, which isn't JSON`)
        return
      }
      done = true
      clearTimeout(timer)
      resolve({ name: def.name, value: line, env: def.env ? { [def.env]: line } : {}, stop })
    })
    child.on('error', (e) => fail(e.message))
    gone.then((code) => fail(`exited with ${code} before it was ready`))
  })
}

module.exports = { start }
