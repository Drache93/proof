// Temporary git repos for variant tests: the linking example, committed in two steps
// so there is a "before the change" to run against
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const EXAMPLE = path.join(__dirname, '..', '..', 'examples', 'linking')

function env() {
  const e = Object.assign({}, process.env)
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete e[k]
  return e
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=' + os.devNull, ...args], { encoding: 'utf8', env: env(), stdio: ['pipe', 'pipe', 'pipe'] })
}

// What a test must leave as it was: the working tree, the index, HEAD and the worktrees
function state(root) {
  return {
    // everything but the outputs proof writes under .proof/
    status: git(root, 'status', '--porcelain=v1', '--untracked-files=all', '--ignored')
      .split('\n')
      .filter((l) => !l.includes('.proof/'))
      .join('\n'),
    index: git(root, 'ls-files', '--stage'),
    head: git(root, 'rev-parse', 'HEAD') + git(root, 'symbolic-ref', '-q', 'HEAD'),
    worktrees: git(root, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length
  }
}

// root/linking is the case. Commit 1 is before the change: the mac saved what it applied
// late, and the contract had no LINK-02. Commit 2 is the fix, with LINK-02.
// at: where the case goes (default linking; proof/feat/desktop makes it a part of feature feat)
function linkingRepo(t, { at = 'linking' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-repo-')))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'proof test')
  git(root, 'config', 'user.email', 'test@example.invalid')
  git(root, 'config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(root, '.gitignore'), '.proof/\n')
  const dir = path.join(root, at)
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  fs.cpSync(EXAMPLE, dir, { recursive: true, filter: (src) => !src.includes('.proof') })
  if (at.includes('/')) fs.writeFileSync(path.join(path.dirname(dir), 'requirements.md'), '# Requirements\n')
  const contract = fs.readFileSync(path.join(dir, 'contract.md'), 'utf8')
  git(root, 'apply', '--directory=' + at, at + '/bugs/lag.patch')
  fs.writeFileSync(path.join(dir, 'contract.md'), contract.replace(/### LINK-02[\s\S]*?(?=### LINK-03)/, ''))
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'A toy phone-to-mac link')
  fs.cpSync(path.join(EXAMPLE, 'link.js'), path.join(dir, 'link.js'))
  fs.writeFileSync(path.join(dir, 'contract.md'), contract)
  git(root, 'commit', '-q', '-am', 'Save each message as the mac applies it')
  return { root, dir, git: (...args) => git(root, ...args), fix: git(root, 'rev-parse', 'HEAD').trim() }
}

module.exports = { linkingRepo, state, git, EXAMPLE }
