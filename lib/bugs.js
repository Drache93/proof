// Known bugs a contract's rules must catch: the ## Bugs table, where each bug's
// patch comes from, and writing new entries.
//
// Git history is the store. The usual source is `fix <sha>`: the reverse of the
// commit that fixed the bug, computed when it runs, so nothing is kept anywhere.
// A bug that isn't one commit's reverse is a patch on the proof-bugs branch
// (`ref <name>`, written by `proof bug save` with plumbing, never checked out), so
// main never carries a growing pile of patches. A patch file in the repo works too,
// with a warning.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { git, root: repoRoot, commit, isAncestor, real, DIFF } = require('./git')

const MAX_PATCH = 64 * 1024
const DEFAULT_REF = 'proof-bugs'

function posix(p) {
  return p.split(path.sep).join('/')
}

function inside(rel) {
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

// Where a case's code is: the repo its scenarios run in (from proof.json's cwd), and
// the case's folder on the proof-bugs branch: <feature>/<part>, or <case>
function context(dir) {
  dir = path.resolve(dir)
  let config = {}
  try {
    config = JSON.parse(fs.readFileSync(path.join(dir, 'proof.json'), 'utf8'))
  } catch {}
  const cwd = real(path.resolve(dir, config.cwd || '.'))
  const root = repoRoot(cwd)
  const parent = path.dirname(dir)
  const key = fs.existsSync(path.join(parent, 'requirements.md')) ? `${path.basename(parent)}/${path.basename(dir)}` : path.basename(dir)
  return { dir, root, cwd, rel: root ? posix(path.relative(root, cwd)) : null, ref: config.bugsRef || DEFAULT_REF, key }
}

// The contract's own files in the repo: the contract, requirements, every proof.json up
// to the repo root, local rule sets, custom checks, patch files and the scenarios folder.
// A run --at <ref> lays the current ones over the old code; a fix's reverse leaves them out.
function contractPaths(c) {
  const { configChain, rulesetEntries } = require('./contract')
  const out = [c.contract.file, ...configChain(c.dir), c.scenarioDir]
  for (const f of [path.join(c.dir, 'requirements.md'), path.join(c.dir, '..', 'requirements.md')]) if (fs.existsSync(f)) out.push(f)
  for (const e of rulesetEntries(c.dir)) if (!e.ref) out.push(e.source)
  for (const r of c.contract.rules) if (r.custom) out.push(r.custom)
  for (const b of c.contract.bugs || []) if (b.source && b.source.kind === 'patch') out.push(path.resolve(c.dir, b.source.file))
  const pinned = path.join(c.dir, 'pinned-seeds.json')
  if (fs.existsSync(pinned)) out.push(pinned)
  return [...new Set(out.map((p) => real(p)))]
}

// The contract paths inside the repo, relative to its root
function relPaths(root, paths) {
  return [...new Set(paths.map((p) => posix(path.relative(root, p))).filter(inside))]
}

// The proof-bugs branch, local first, then origin's copy. Nothing is fetched.
function bugsRef(root, ref) {
  for (const r of [`refs/heads/${ref}`, `refs/remotes/origin/${ref}`]) if (commit(root, r)) return r
  return null
}

// The base a fix commit should be on: --base, else origin/HEAD when there is one
function mainLine(root, base) {
  if (base) return commit(root, base) ? base : null
  return commit(root, 'refs/remotes/origin/HEAD') ? 'origin/HEAD' : null
}

// Where a fix commit stands. On the base, or on HEAD's branch (an open PR): fine. Otherwise a
// squash merge may have replaced it: the newest commit on the base (or HEAD) whose message
// holds the commit's subject, or the row's (#NNN), is where it moved to.
//   { status: 'base' | 'head' | 'moved' | 'off' | 'missing', sha, line, moved, by }
function resolveFix(root, src, base = null) {
  const line = mainLine(root, base)
  const full = commit(root, src.sha)
  if (full && line && isAncestor(root, full, line)) return { status: 'base', sha: full, line }
  if (full && isAncestor(root, full, 'HEAD')) return { status: 'head', sha: full, line }
  const search = line || 'HEAD'
  const subject = full ? (git(root, ['log', '-1', '--format=%s', full], { allowFail: true }) || '').trim() : ''
  const keys = [subject && ['its subject', subject], src.pr && [`#${src.pr}`, `(#${src.pr})`]].filter(Boolean)
  for (const [by, key] of keys) {
    const hits = git(root, ['log', '--format=%H', '--fixed-strings', '--grep=' + key, search], { allowFail: true })
    const hit = hits && hits.split('\n').find((h) => h && h !== full)
    if (hit) return { status: 'moved', sha: full, moved: hit, by, line: search }
  }
  return { status: full ? 'off' : 'missing', sha: full, line }
}

// A bug's patch, ready to apply in a checkout of the repo:
//   { patch, directory }  directory: where its paths are relative to (the case's cwd), for git apply
//   { status: 'unavailable' | 'stale', reason }
function patchFor(bug, ctx, excludes = []) {
  const src = bug.source
  if (!src) return { status: 'unavailable', reason: bug.problem || `"${bug.from}" isn't a bug source` }
  if (!ctx.root && src.kind !== 'patch') return { status: 'unavailable', reason: `${ctx.cwd} isn't in a git repo` }
  if (src.kind === 'wrn') return { status: 'unavailable', reason: "wrn archives aren't supported yet (see proof's docs/backlog.md)" }
  if (src.kind === 'fix') {
    // the commit itself when this clone has it; else where a squash merge moved it, found by its PR number
    const where = commit(ctx.root, src.sha) ? null : resolveFix(ctx.root, src)
    const full = where ? (where.status === 'moved' ? where.moved : null) : commit(ctx.root, src.sha)
    if (!full) return { status: 'unavailable', reason: `commit ${src.sha} isn't in this clone: fetch it, or name the fix's commit on the main line (a squash merge drops a branch's commits)` }
    if (!commit(ctx.root, full + '^')) return { status: 'unavailable', reason: `${src.sha} is the first commit, so it has nothing to reverse to` }
    const patch = git(ctx.root, [...DIFF, full, full + '^', '--', '.', ...excludes.map((e) => ':(exclude)' + e)])
    if (!patch.trim()) return { status: 'stale', reason: `fix ${src.sha} changes nothing outside the contract and scenarios, so reversing it puts nothing back` }
    return { patch, directory: '' }
  }
  if (src.kind === 'ref') {
    const ref = bugsRef(ctx.root, ctx.ref)
    if (!ref) return { status: 'unavailable', reason: `no ${ctx.ref} branch here: fetch it (git fetch origin ${ctx.ref}:${ctx.ref})` }
    const file = `${ctx.key}/${src.name}.patch`
    const patch = git(ctx.root, ['show', `${ref}:${file}`], { allowFail: true })
    if (patch === null) return { status: 'unavailable', reason: `${file} isn't on ${ctx.ref}: fetch ${ctx.ref}, or save it there with proof bug save` }
    return { patch, directory: ctx.rel }
  }
  const file = path.resolve(ctx.dir, src.file)
  if (!fs.existsSync(file)) return { status: 'unavailable', reason: `${src.file} doesn't exist` }
  return { patch: fs.readFileSync(file, 'utf8'), directory: ctx.rel }
}

// Puts a bug's patch into a checkout. A patch that no longer applies is stale, not caught or missed.
function applyPatch(dir, p, ctx) {
  const args = ['apply', '--binary', '--whitespace=nowarn']
  if (p.directory) args.push('--directory=' + p.directory)
  const check = (() => {
    try {
      git(dir, [...args, '--check', '-'], { input: p.patch })
      return null
    } catch (err) {
      return err.message.replace(/^git apply: /, '')
    }
  })()
  if (check) return { status: 'stale', reason: `no longer applies to the code (${check}); refresh it with proof bug save onto ${ctx.ref}` }
  git(dir, [...args, '-'], { input: p.patch })
  return { ok: true }
}

// Lint for the ## Bugs table. Git is only read: whether a commit exists and where.
function lint(contract, { inFeature = false } = {}) {
  const errors = []
  const warnings = []
  const bugs = contract.bugs || []
  if (!bugs.length) return { errors, warnings }
  const dir = path.dirname(contract.file)
  const rules = new Map(contract.rules.map((r) => [r.id, r]))
  const seen = new Set()
  let ctx = null
  const gitContext = () => (ctx = ctx || context(dir))
  for (const b of bugs) {
    if (seen.has(b.name)) errors.push(`bug ${b.name} is listed twice`)
    seen.add(b.name)
    if (b.problem) {
      errors.push(b.problem)
      continue
    }
    for (const id of b.caughtBy) {
      if (id.includes('/')) {
        if (!inFeature) warnings.push(`bug ${b.name}: caught by ${id} in another part; lint the feature to check it`)
      } else if (!rules.has(id)) errors.push(`bug ${b.name}: caught by ${id}, which isn't a rule here`)
      else if (rules.get(id).gap) errors.push(`bug ${b.name}: ${id} is a gap (a human rule with no check), so no run can catch a bug with it`)
    }
    const src = b.source
    if (src.kind === 'wrn') {
      errors.push(`bug ${b.name}: wrn archives aren't supported: wrn can't yet apply one into a scratch checkout without touching the original repo (see proof's docs/backlog.md). Use fix <sha>, or ref <name> with proof bug save`)
    } else if (src.kind === 'patch') {
      const file = path.resolve(dir, src.file)
      if (!fs.existsSync(file)) errors.push(`bug ${b.name}: ${src.file} doesn't exist`)
      else {
        const size = fs.statSync(file).size
        if (size > MAX_PATCH) errors.push(`bug ${b.name}: ${src.file} is ${Math.ceil(size / 1024)} KB, over 64 KB: save it to the proof-bugs branch instead (proof bug save)`)
        else warnings.push(`bug ${b.name}: a patch file in the repo grows main with every bug; prefer fix <sha>, or the proof-bugs branch (proof bug save)`)
      }
    } else if (!gitContext().root) {
      warnings.push(`bug ${b.name}: ${ctx.cwd} isn't in a git repo, so the bug can't be put back`)
    } else if (src.kind === 'fix') {
      const w = fixWarning(resolveFix(ctx.root, src), src.sha)
      if (w) warnings.push(`bug ${b.name}: ${w}`)
    } else if (src.kind === 'ref') {
      const p = patchFor(b, ctx)
      if (p.status) warnings.push(`bug ${b.name}: unavailable: ${p.reason}`)
    }
  }
  return { errors, warnings }
}

// What to say about a fix commit, or null: nothing while it's on the base or HEAD's branch
function fixWarning(r, sha) {
  if (r.status === 'base' || r.status === 'head') return null
  if (r.status === 'moved') return `fix ${sha} moved to ${r.moved.slice(0, 12)} on ${r.line} (a squash merge; found by ${r.by}): update the row to fix ${r.moved.slice(0, 12)}`
  if (r.status === 'missing') return `commit ${sha} isn't in this clone: fetch it, or name the fix's commit on the main line (with its PR number, fix <sha> (#NNN), proof finds it again after a squash merge)`
  return `commit ${sha} isn't on ${r.line ? r.line + ' or ' : ''}HEAD, and no commit there carries its subject: name the fix's commit on the main line`
}

// Adds a row to the contract's ## Bugs table (making the section if it has none), or
// replaces the row of a bug with the same name when replace is set
function writeRow(contractFile, { name, from, caughtBy }, { replace = false } = {}) {
  const row = `| ${name} | ${from} | ${caughtBy.join(', ')} |`
  const lines = fs.readFileSync(contractFile, 'utf8').replace(/\n+$/, '').split('\n')
  const head = lines.findIndex((l) => /^##\s+Bugs\b/.test(l))
  if (head === -1) {
    lines.push('', '## Bugs', '', '| Bug | From | Caught by |', '| --- | --- | --- |', row)
  } else {
    let end = lines.findIndex((l, i) => i > head && /^#{1,3}\s/.test(l))
    if (end === -1) end = lines.length
    const same = lines.findIndex((l, i) => i > head && i < end && l.startsWith('|') && l.split('|')[1].replace(/`/g, '').trim() === name)
    if (same !== -1) {
      if (!replace) throw new Error(`bug ${name} is already in ${contractFile}`)
      lines[same] = row
    } else {
      let last = -1
      for (let i = head + 1; i < end; i++) if (lines[i].startsWith('|')) last = i
      if (last !== -1) lines.splice(last + 1, 0, row)
      else {
        while (end > head + 1 && !lines[end - 1].trim()) end--
        lines.splice(end, 0, '', '| Bug | From | Caught by |', '| --- | --- | --- |', row, ...(end < lines.length ? [''] : []))
      }
    }
  }
  fs.writeFileSync(contractFile, lines.join('\n') + '\n')
  return row
}

function checkIds(c, caughtBy) {
  if (!caughtBy.length) throw new Error('say which rules catch it: --caught-by ID[,ID]')
  for (const id of caughtBy) {
    if (id.includes('/')) continue
    const r = c.contract.rules.find((x) => x.id === id)
    if (!r) throw new Error(`${id} isn't a rule of ${c.contract.name}`)
    if (r.gap) throw new Error(`${id} is a gap (a human rule with no check), so no run can catch a bug with it`)
  }
}

function checkName(c, name) {
  if (!/^[\w.-]+$/.test(name)) throw new Error(`"${name}": a bug name is letters, digits, ".", "_" and "-"`)
}

// proof bug add <case> <name> --fix <sha>: one table row, nothing stored. The patch is the
// fix's reverse, worked out each time it runs.
function add(caseDir, name, { fix, caughtBy = [], base = null }) {
  const runner = require('./runner')
  if (!fix) throw new Error('name the commit that fixed it: --fix <sha>')
  const c = runner.loadCase(caseDir)
  checkName(c, name)
  checkIds(c, caughtBy)
  if ((c.contract.bugs || []).some((b) => b.name === name)) throw new Error(`bug ${name} is already in ${c.contract.file}`)
  const ctx = context(c.dir)
  if (!ctx.root) throw new Error(`${ctx.cwd} isn't in a git repo, so a fix commit can't be named`)
  const full = commit(ctx.root, fix)
  if (!full) throw new Error(`no commit "${fix}" in ${ctx.root}`)
  const warnings = []
  const line = mainLine(ctx.root, base)
  if (base && !line) throw new Error(`no commit "${base}" in ${ctx.root}`)
  const w = fixWarning(resolveFix(ctx.root, { sha: full }, base), full.slice(0, 12))
  if (w) warnings.push(w)
  const bug = { name, source: { kind: 'fix', sha: full.slice(0, 12) }, from: `fix ${full.slice(0, 12)}` }
  const p = patchFor(bug, ctx, relPaths(ctx.root, contractPaths(c)))
  if (p.status) warnings.push(`${p.status}: ${p.reason}`)
  else if (git(ctx.root, ['apply', '--check', '-'], { input: p.patch, allowFail: true }) === null) {
    warnings.push(`the reverse of ${full.slice(0, 12)} doesn't apply to the code as it is now, so it will report stale: save a patch that does with proof bug save`)
  }
  const row = writeRow(c.contract.file, { name, from: bug.from, caughtBy })
  return { name, from: bug.from, caughtBy, row, contract: c.contract.file, warnings }
}

// proof bug save <case> <name> --from <patch> | --staged | --diff <ref>: the patch goes to the
// proof-bugs branch as <feature>/<part>/<name>.patch, in a commit made with plumbing against a
// scratch index, so the branch is never checked out and the working tree and index are
// never touched. The table row is `ref <name>`; saving again replaces the patch (a refresh).
function save(caseDir, name, { from = null, staged = false, diff = null, caughtBy = [], ref = null }) {
  const runner = require('./runner')
  const c = runner.loadCase(caseDir)
  checkName(c, name)
  const existing = (c.contract.bugs || []).find((b) => b.name === name)
  if (!caughtBy.length && existing) caughtBy = existing.caughtBy
  checkIds(c, caughtBy)
  const ctx = context(c.dir)
  if (ref) ctx.ref = ref
  if (!ctx.root) throw new Error(`${ctx.cwd} isn't in a git repo, so there's no branch to save to`)
  if ([from, staged || null, diff].filter((x) => x !== null && x !== false).length !== 1) throw new Error('give one of --from <patch>, --staged or --diff <ref>')
  let patch
  if (from !== null) patch = fs.readFileSync(path.resolve(from), 'utf8')
  else {
    // the bug as it stands in the code: staged, or since <ref>; paths relative to the case's cwd
    const args = [...DIFF, ...(ctx.rel ? ['--relative=' + ctx.rel] : []), ...(staged ? ['--cached'] : [diff]), '--', '.', ...relPaths(ctx.root, contractPaths(c)).map((e) => ':(exclude)' + e)]
    patch = git(ctx.root, args)
  }
  if (!patch.trim()) throw new Error('the patch is empty: nothing to save')
  const file = `${ctx.key}/${name}.patch`
  const branch = `refs/heads/${ctx.ref}`
  const parent = commit(ctx.root, branch) || commit(ctx.root, `refs/remotes/origin/${ctx.ref}`)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-bugs-'))
  let made
  try {
    const env = { GIT_INDEX_FILE: path.join(tmp, 'index') }
    if (parent) git(ctx.root, ['read-tree', parent], { env })
    const blob = git(ctx.root, ['hash-object', '-w', '--stdin'], { input: patch }).trim()
    git(ctx.root, ['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env })
    const tree = git(ctx.root, ['write-tree'], { env }).trim()
    made = git(ctx.root, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `proof bug: ${file}`]).trim()
    git(ctx.root, ['update-ref', '-m', `proof bug save ${file}`, branch, made, commit(ctx.root, branch) || ''])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  const from2 = `ref ${name}`
  const row = writeRow(c.contract.file, { name, from: from2, caughtBy }, { replace: true })
  return { name, from: from2, caughtBy, row, contract: c.contract.file, ref: ctx.ref, file, commit: made, bytes: Buffer.byteLength(patch), warnings: [] }
}

module.exports = { context, contractPaths, relPaths, patchFor, applyPatch, lint, resolveFix, writeRow, add, save, bugsRef, MAX_PATCH, DEFAULT_REF }
