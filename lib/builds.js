// Builds: named versions of the repo a lane's scenarios can load, such as the last release for
// a mixed-version run. Each is a scratch checkout (the same machinery as variants: a detached
// git worktree under the OS temp folder, node_modules linked, removed afterwards), with an
// optional build command run in it. A session makes each build once and shares it between
// lanes and parts; close() removes them all.
//
// ref forms: any commit, branch or tag; merge-base:<ref> (where HEAD and <ref> parted);
// latest-tag:<glob> (the highest-versioned tag matching <glob> reachable from HEAD).
const path = require('path')
const { spawn } = require('child_process')
const { git, commit } = require('./git')

// What a build's ref names in a repo: { sha, label } or { reason }
function resolve(root, ref) {
  let m
  if ((m = /^merge-base:(.+)$/.exec(ref))) {
    if (!commit(root, m[1])) return { reason: `no commit "${m[1]}" here (a shallow clone? fetch it, or fetch with depth 0)` }
    const out = git(root, ['merge-base', 'HEAD', m[1]], { allowFail: true })
    if (!out) return { reason: `HEAD and ${m[1]} share no history` }
    return { sha: out.trim(), label: `merge-base of HEAD and ${m[1]}` }
  }
  if ((m = /^latest-tag:(.+)$/.exec(ref))) {
    const out = git(root, ['tag', '--list', m[1], '--merged', 'HEAD', '--sort=-v:refname'], { allowFail: true }) || ''
    const tag = out.split('\n').map((s) => s.trim()).filter(Boolean)[0]
    if (!tag) return { reason: `no tag matches ${m[1]} reachable from HEAD (tags fetched? git fetch --tags)` }
    return { sha: commit(root, 'refs/tags/' + tag), label: tag }
  }
  const sha = commit(root, ref)
  if (!sha) return { reason: `no commit "${ref}" here` }
  return { sha, label: ref }
}

function sh(command, cwd, timeout, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, env, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const keep = (d) => {
      output = require('./manifest').tail(output + d.toString())
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }, timeout)
    child.on('error', (err) => keep('\n' + err.message))
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code: timedOut ? 'timeout' : code === null ? signal : code, output })
    })
  })
}

// One proof invocation's builds
function session() {
  const variant = require('./variant')
  const made = new Map()
  return {
    // def: a build from config.load; root: the repo it is a version of.
    // { status: 'ok', name, dir, sha, label } or { status: 'unavailable', name, reason }
    get(root, def) {
      const key = root + '\0' + def.name
      if (!made.has(key)) made.set(key, make(root, def))
      return made.get(key)
    },
    list() {
      return [...made.values()]
    },
    async close() {
      for (const p of made.values()) {
        const b = await p
        if (b.worktree) variant.remove(b.worktree)
      }
      made.clear()
    }
  }

  async function make(root, def) {
    const where = { name: def.name, ref: def.ref }
    const r = resolve(root, def.ref)
    if (r.reason) return Object.assign(where, { status: 'unavailable', reason: `build ${def.name} (${def.ref}): ${r.reason}` })
    let w
    try {
      w = variant.create(root, { at: r.sha, overlay: [] })
    } catch (err) {
      return Object.assign(where, { status: 'unavailable', reason: `build ${def.name}: ${err.message}` })
    }
    const out = Object.assign(where, { status: 'ok', dir: w.dir, sha: r.sha, label: r.label, worktree: w })
    if (def.run) {
      const done = await sh(def.run, w.dir, def.timeout)
      if (done.code !== 0) {
        const tail = done.output.trim().split('\n').slice(-3).join(' / ')
        return Object.assign(out, { status: 'unavailable', reason: `build ${def.name} (${r.label}): \`${def.run}\` ${done.code === 'timeout' ? `timed out after ${def.timeout} ms` : `exited with ${done.code}`}${tail ? ': ' + tail : ''}` })
      }
    }
    return out
  }
}

module.exports = { session, resolve, sh }
