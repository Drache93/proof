// Evidence for a PR page: files (the terminal card, screenshots) committed to a branch of their own,
// so the PR body can show them as images. Written with git plumbing into a temporary index: the
// checkout, its index and its branches are never touched. Each commit's files go under its own
// folder, and the branch only grows.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

class EvidenceError extends Error {
  constructor(message) {
    super(message)
    this.name = 'EvidenceError'
  }
}

function git(dir, args, { env = {}, input } = {}) {
  const r = spawnSync('git', args, { cwd: dir, encoding: input && Buffer.isBuffer(input) ? 'buffer' : 'utf8', input, env: Object.assign({}, process.env, env) })
  if (r.error) throw new EvidenceError(`git ${args[0]}: ${r.error.message}`)
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() }
}

// owner/repo from a GitHub remote URL (https or ssh), or null
function githubRepo(url) {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(String(url || '').trim())
  return m ? `${m[1]}/${m[2]}` : null
}

// Where a file on the branch is shown from, for a reader signed in to GitHub (private repos too)
function url(repo, branch, file) {
  return `https://github.com/${repo}/blob/${branch.split('/').map(encodeURIComponent).join('/')}/${file.split('/').map(encodeURIComponent).join('/')}?raw=true`
}

// Commits files to branch on remote, under folder. files: [{ path, data }] (path relative to
// folder). With push false, the commit is made but nothing leaves the machine.
// { commit, pushed, unchanged }
function publish(dir, { remote = 'origin', branch, folder, files, push = false }) {
  if (!branch) throw new EvidenceError('give the branch evidence goes on')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-evidence-'))
  const env = { GIT_INDEX_FILE: path.join(tmp, 'index') }
  try {
    // the branch as the remote has it, if it exists yet
    const fetched = git(dir, ['fetch', '--quiet', '--no-tags', remote, `refs/heads/${branch}`])
    const tip = fetched.ok ? git(dir, ['rev-parse', 'FETCH_HEAD']).out : null
    if (!fetched.ok && !/couldn't find remote ref|not found/i.test(fetched.err)) throw new EvidenceError(`git fetch ${remote} ${branch}: ${fetched.err.split('\n').pop()}`)
    const read = tip ? git(dir, ['read-tree', tip], { env }) : git(dir, ['read-tree', '--empty'], { env })
    if (!read.ok) throw new EvidenceError(`git read-tree: ${read.err}`)
    for (const f of files) {
      const blob = git(dir, ['hash-object', '-w', '--stdin'], { input: Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data) })
      if (!blob.ok) throw new EvidenceError(`git hash-object: ${blob.err}`)
      const at = [folder, f.path].filter(Boolean).join('/')
      const add = git(dir, ['update-index', '--add', '--cacheinfo', `100644,${blob.out},${at}`], { env })
      if (!add.ok) throw new EvidenceError(`git update-index ${at}: ${add.err}`)
    }
    const tree = git(dir, ['write-tree'], { env })
    if (!tree.ok) throw new EvidenceError(`git write-tree: ${tree.err}`)
    if (tip && git(dir, ['rev-parse', `${tip}^{tree}`]).out === tree.out) return { commit: tip, pushed: false, unchanged: true }
    const made = git(dir, ['commit-tree', tree.out, ...(tip ? ['-p', tip] : []), '-m', `Evidence for ${folder || 'a PR'}`])
    if (!made.ok) throw new EvidenceError(`git commit-tree: ${made.err}`)
    if (!push) return { commit: made.out, pushed: false, unchanged: false }
    const sent = git(dir, ['push', '--quiet', remote, `${made.out}:refs/heads/${branch}`])
    if (!sent.ok) throw new EvidenceError(`git push ${remote} ${branch}: ${sent.err.split('\n').pop()}`)
    return { commit: made.out, pushed: true, unchanged: false }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

module.exports = { publish, url, githubRepo, EvidenceError }
