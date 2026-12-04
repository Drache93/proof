// node_modules and the checkout being tested.
//
// A workspace package (npm, yarn or bun workspaces, pnpm) is a symlink in node_modules into
// the repo's own folders: node_modules/@app/core -> ../packages/core. When node_modules is
// shared between checkouts (a git worktree whose node_modules links to the main checkout's,
// or a scratch checkout of proof's), such a link resolves to the other checkout's source,
// and a scenario importing the package runs code from neither commit.
//
// linkModules gives a scratch checkout its own node_modules folders: real folders whose
// entries link to the original's, except workspace packages, which point at the same
// folder inside the scratch checkout. foreign finds links that leave the checkout being
// tested, for a warning.
const fs = require('fs')
const path = require('path')
const { git } = require('./git')

// The folder holding .git (a folder, or a worktree's file) above p, real, or null
function gitRoot(p) {
  let d = p
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return d
    if (path.dirname(d) === d) return null
    d = path.dirname(d)
  }
}

// A package installed in some node_modules (a pnpm store entry, say), not a workspace folder
function installed(p) {
  return p.split(path.sep).includes('node_modules')
}

// Two checkouts of the same repository: the same folder, or worktrees sharing a git dir
const commonDirs = new Map()
function commonDir(root) {
  if (!commonDirs.has(root)) {
    const out = git(root, ['rev-parse', '--git-common-dir'], { allowFail: true })
    let dir = null
    if (out) {
      try {
        dir = fs.realpathSync(path.resolve(root, out.trim()))
      } catch {}
    }
    commonDirs.set(root, dir)
  }
  return commonDirs.get(root)
}

function sameRepo(a, b) {
  if (a === b) return true
  const x = commonDir(a)
  return x !== null && x === commonDir(b)
}

// Every entry of a node_modules folder, scoped packages (@x/y) included: [{ name, file }]
function entries(dir) {
  const out = []
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return out
  }
  for (const name of names) {
    const file = path.join(dir, name)
    if (name.startsWith('@')) {
      let st
      try {
        st = fs.lstatSync(file)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        for (const sub of fs.readdirSync(file)) out.push({ name: name + '/' + sub, file: path.join(file, sub) })
        continue
      }
    }
    out.push({ name, file })
  }
  return out
}

// Where a symlink entry resolves, when it is a folder of some checkout rather than an
// installed package: { target, root } (both real), or null
function workspaceLink(file) {
  let st
  try {
    st = fs.lstatSync(file)
  } catch {
    return null
  }
  if (!st.isSymbolicLink()) return null
  let target
  try {
    target = fs.realpathSync(file)
  } catch {
    return null
  }
  if (installed(target)) return null
  const root = gitRoot(target)
  return root ? { target, root } : null
}

// Copies entries into a folder as clones (copy on write: no space, and nothing written in the
// copy reaches the original), where the filesystem can: btrfs and XFS on Linux, APFS on macOS.
// A bundler that refuses modules outside the project (bare-stow, Rollup's) then finds the
// packages inside the scratch checkout. False when it can't, and the caller links them.
function clone(sources, dst) {
  if (!sources.length) return true
  const { spawnSync } = require('child_process')
  const args = process.platform === 'darwin' ? ['-R', '-c', ...sources, dst + '/'] : process.platform === 'linux' ? ['-r', '--reflink=always', '-t', dst, ...sources] : null
  if (!args || process.env.PROOF_LINK_MODULES) return false
  const r = spawnSync('cp', args, { stdio: 'ignore' })
  if (r.status === 0) return true
  for (const s of sources) fs.rmSync(path.join(dst, path.basename(s)), { recursive: true, force: true })
  return false
}

// Mirrors the node_modules folder src as a real folder dst: each entry a clone of the
// original's where the filesystem can clone, else a link to it, except workspace packages of
// the repo at root, which point to the same path inside dir (the scratch checkout) when it has
// that folder
function mirror(src, dst, root, dir) {
  fs.mkdirSync(dst)
  const rest = []
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name)
    const d = path.join(dst, name)
    let st
    try {
      st = fs.lstatSync(s)
    } catch {
      continue
    }
    if (st.isDirectory() && name.startsWith('@')) {
      mirror(s, d, root, dir)
      continue
    }
    // .bin's links are relative (../pkg/cli.js): kept as they are, they reach this folder's packages
    if (st.isDirectory() && name === '.bin') {
      fs.mkdirSync(d)
      for (const b of fs.readdirSync(s)) {
        const link = fs.lstatSync(path.join(s, b)).isSymbolicLink() ? fs.readlinkSync(path.join(s, b)) : null
        fs.symlinkSync(link && !path.isAbsolute(link) ? link : path.join(s, b), path.join(d, b))
      }
      continue
    }
    const ws = workspaceLink(s)
    if (ws && sameRepo(ws.root, root)) {
      const mine = path.join(dir, path.relative(ws.root, ws.target))
      if (fs.existsSync(mine)) {
        fs.symlinkSync(mine, d, 'dir')
        continue
      }
    }
    rest.push(s)
  }
  if (!clone(rest, dst)) for (const s of rest) fs.symlinkSync(s, path.join(dst, path.basename(s)), fs.statSync(s, { throwIfNoEntry: false })?.isDirectory() ? 'dir' : 'file')
}

// node_modules come from the original checkout: at the root, and in top-level packages (one
// or two folders down) that have their own. Returns the folders made, removed before the
// checkout is (removing them removes clones and links only, never the originals).
function linkModules(root, dir, made = []) {
  const link = (rel) => {
    const src = path.join(root, rel, 'node_modules')
    const dst = path.join(dir, rel, 'node_modules')
    if (fs.existsSync(src) && fs.existsSync(path.join(dir, rel)) && !fs.existsSync(dst)) {
      made.push(dst)
      mirror(src, dst, root, dir)
    }
  }
  link('')
  const dirs = (base) => {
    try {
      return fs.readdirSync(path.join(root, base), { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map((d) => path.join(base, d.name))
    } catch {
      return []
    }
  }
  for (const a of dirs('')) {
    link(a)
    for (const b of dirs(a)) link(b)
  }
  return made
}

// Packages a scenario run in cwd would import from another checkout: node_modules entries
// (in cwd and each folder up to its repo root) that are symlinks resolving into a different
// git checkout than cwd's. [{ name, link, target, root, home }]
function foreign(cwd) {
  let d
  try {
    d = fs.realpathSync(cwd)
  } catch {
    return []
  }
  const home = gitRoot(d)
  if (!home) return []
  const out = []
  for (;;) {
    for (const e of entries(path.join(d, 'node_modules'))) {
      const ws = workspaceLink(e.file)
      if (ws && ws.root !== home) out.push({ name: e.name, link: e.file, target: ws.target, root: ws.root, home })
    }
    if (d === home || path.dirname(d) === d) break
    d = path.dirname(d)
  }
  return out
}

function foreignWarnings(cwd) {
  return foreign(cwd).map((f) => `node_modules/${f.name} resolves to ${f.target}, in another checkout (${f.root}), not ${f.home} being tested: a scenario importing ${f.name} runs that code. Install or link it in this checkout`)
}

module.exports = { linkModules, foreign, foreignWarnings, gitRoot }
