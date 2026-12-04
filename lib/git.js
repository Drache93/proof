// The few git calls variants and bugs need. Every call names its repo with -C and
// ignores GIT_DIR, GIT_INDEX_FILE and the like from the environment (a hook may set
// them), so it reads the repo it's given and nothing else.
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const INHERITED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR']

// A diff any git can apply, whatever the user's diff config says
const DIFF = ['diff', '--binary', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/']

class GitError extends Error {}

function git(cwd, args, { input, env = {}, allowFail = false } = {}) {
  const e = Object.assign({}, process.env)
  for (const k of INHERITED) delete e[k]
  const r = spawnSync('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], { input, env: Object.assign(e, env), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.error) {
    if (allowFail) return null
    throw new GitError(`git: ${r.error.message}`)
  }
  if (r.status !== 0) {
    if (allowFail) return null
    throw new GitError(`git ${args[0]}: ${(r.stderr || '').trim().split('\n').slice(-2).join(' / ')}`)
  }
  return r.stdout
}

// The real path of the repo a folder is in, or null
function root(dir) {
  let d = path.resolve(dir)
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d)
  const out = git(d, ['rev-parse', '--show-toplevel'], { allowFail: true })
  return out ? fs.realpathSync(out.trim()) : null
}

// A commit's full sha, or null when this clone doesn't have it
function commit(repo, ref) {
  const out = git(repo, ['rev-parse', '--verify', '-q', ref + '^{commit}'], { allowFail: true })
  return out ? out.trim() : null
}

function isAncestor(repo, a, b) {
  return git(repo, ['merge-base', '--is-ancestor', a, b], { allowFail: true }) !== null
}

// Whether git ignores a path (it need not exist): true, false, or null when it can't say
// (the path is outside the repo, say)
function ignored(repo, file) {
  const e = Object.assign({}, process.env)
  for (const k of INHERITED) delete e[k]
  const r = spawnSync('git', ['-C', repo, 'check-ignore', '-q', '--no-index', file], { env: e, encoding: 'utf8' })
  return r.status === 0 ? true : r.status === 1 ? false : null
}

// Uncommitted changes in a repo (tracked or untracked, not ignored), leaving out proof's own
// output under .proof/: the paths, [] when clean
function dirty(repo) {
  const out = git(repo, ['status', '--porcelain=v1', '--untracked-files=all'], { allowFail: true }) || ''
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((f) => !f.split('/').includes('.proof'))
}

// A path's real form, for paths that may not exist yet (their nearest existing folder is resolved)
function real(p) {
  p = path.resolve(p)
  if (fs.existsSync(p)) return fs.realpathSync(p)
  return path.join(real(path.dirname(p)), path.basename(p))
}

module.exports = { git, root, commit, isAncestor, ignored, dirty, real, DIFF, GitError }
