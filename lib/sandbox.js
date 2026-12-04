// A lane's sandbox (Linux, bubblewrap): the filesystem read-only, a fresh /tmp and HOME, only
// the paths the run writes made writable, and no way out to the network.
//
//   network none   loopback only
//   network dummy  loopback, plus a dummy interface with an address and no route: apps that
//                  ask "am I online" (Chromium's navigator.onLine is false with only loopback)
//                  see a network, but nothing can leave
//   network host   the host's network (only the filesystem is sandboxed)
//
// Services and scenarios of one lane share one network namespace, so a service on loopback
// is reachable from the scenarios: a holder process (`unshare --user --map-root-user --net`)
// keeps the namespace, and each command enters it with nsenter, then runs under bwrap as the
// user's own uid. The holder ends with the lane.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const TOOLS = ['bwrap', 'unshare', 'nsenter', 'ip']

function which(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const f = path.join(dir, name)
    try {
      fs.accessSync(f, fs.constants.X_OK)
      return f
    } catch {}
  }
  return null
}

let cached = null
// { ok: true } or { ok: false, reason }: a lane that can't have its sandbox can't run
function available() {
  if (cached) return cached
  if (process.platform !== 'linux') return (cached = { ok: false, reason: `the sandbox needs Linux (bubblewrap); this is ${process.platform}` })
  const missing = TOOLS.filter((t) => !which(t))
  if (missing.length) return (cached = { ok: false, reason: `the sandbox needs ${missing.join(', ')} on the PATH (bubblewrap, util-linux, iproute2)` })
  const probe = spawnSync('unshare', ['--user', '--map-root-user', '--net', 'true'], { encoding: 'utf8', timeout: 10000 })
  if (probe.status !== 0) return (cached = { ok: false, reason: `unprivileged user namespaces are off here: unshare --user --net failed (${(probe.stderr || '').trim().split('\n').pop()})` })
  const bw = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', 'true'], { encoding: 'utf8', timeout: 10000 })
  if (bw.status !== 0) return (cached = { ok: false, reason: `bwrap can't make a sandbox here: ${(bw.stderr || '').trim().split('\n').pop()}` })
  return (cached = { ok: true })
}

function real(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

const SETUP = {
  none: 'ip link set lo up',
  dummy: 'ip link set lo up && ip link add d0 type dummy && ip addr add 10.255.0.1/24 dev d0 && ip link set d0 up'
}

// spec: { network, home }; paths: { writable: [..], readable: [..], binds: [{ from, to, ro }] }; home: the fresh HOME folder
async function open(spec, { writable = [], readable = [], binds = [], home }) {
  const ok = available()
  if (!ok.ok) throw new Error(ok.reason)
  fs.mkdirSync(home, { recursive: true })
  for (const p of writable) fs.mkdirSync(p, { recursive: true })
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    TMPDIR: '/tmp'
  }
  // read-only first, then writable, each outermost first, so a writable folder inside a
  // readable one stays writable; then the mounts, at their own paths
  const sort = (list) => [...new Set(list.filter((p) => fs.existsSync(p)).map(real))].sort((a, b) => a.length - b.length)
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--unshare-pid', '--die-with-parent']
  for (const p of sort(readable)) args.push('--ro-bind', p, p)
  for (const p of sort([...writable, home])) args.push('--bind', p, p)
  for (const b of binds) args.push(b.ro ? '--ro-bind' : '--bind', real(b.from), b.to)

  let holder = null
  if (spec.network !== 'host') {
    holder = spawn('unshare', ['--user', '--map-root-user', '--net', '/bin/sh', '-c', `${SETUP[spec.network]} && echo ready && exec cat`], { stdio: ['pipe', 'pipe', 'pipe'] })
    await new Promise((resolve, reject) => {
      let out = ''
      let err = ''
      const timer = setTimeout(() => fail('timed out'), 10000)
      const fail = (why) => {
        clearTimeout(timer)
        try {
          holder.kill('SIGKILL')
        } catch {}
        reject(new Error(`the sandbox's network (${spec.network}) couldn't be set up: ${why}${err.trim() ? ': ' + err.trim().split('\n').pop() : ''}`))
      }
      holder.stderr.on('data', (d) => (err += d))
      holder.stdout.on('data', (d) => {
        out += d
        if (out.includes('ready\n')) {
          clearTimeout(timer)
          resolve()
        }
      })
      holder.on('error', (e) => fail(e.message))
      holder.on('exit', (code) => fail(`exited with ${code}`))
    })
    holder.removeAllListeners('exit')
  }
  const uid = String(process.getuid())
  const gid = String(process.getgid())
  return {
    env,
    network: spec.network,
    // the argv that runs a shell command in the sandbox, from cwd
    wrap(command, cwd) {
      const inner = ['--chdir', real(cwd), '--', '/bin/sh', '-c', command]
      if (!holder) return ['bwrap', [...args, ...inner]]
      return ['nsenter', ['-t', String(holder.pid), '-U', '-n', '--preserve-credentials', 'bwrap', '--unshare-user', '--uid', uid, '--gid', gid, ...args, ...inner]]
    },
    close() {
      if (!holder) return
      try {
        holder.stdin.end()
        holder.kill('SIGKILL')
      } catch {}
      holder = null
    }
  }
}

module.exports = { available, open, which }
