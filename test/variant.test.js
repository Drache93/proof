// Variants: the same contract against the code before the change and with known bugs put
// back, in scratch worktrees of temporary git repos. The user's checkout is only read.
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { runner, variant, bugs, loadContract, lintContract } = require('../index')
const { linkingRepo, state } = require('./helpers/repo')

const BIN = path.join(__dirname, '..', 'bin.js')

function proof(cwd, args) {
  const env = Object.assign({}, process.env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'GIT_DIR', 'GIT_INDEX_FILE']) delete env[k]
  const r = spawnSync(process.execPath, [BIN, '-C', cwd, ...args], { env, encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

function scratch() {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('proof-variant-'))
}

function statuses(m) {
  return Object.fromEntries(m.rules.map((r) => [r.id, r.status]))
}

// Adds a row to the ## Bugs table
function addBug(dir, row) {
  const file = path.join(dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n$/, '') + '\n' + row + '\n')
}

test('--at runs the old code with the current contract: the new rule is not met, the guard is', async (t) => {
  const repo = linkingRepo(t)
  const before = state(repo.root)
  const r = await variant.runVariant([{ dir: repo.dir }], { at: 'HEAD~1' }, { seeds: 10 })
  t.is(r.status, 'ran')
  t.is(r.name, 'at-HEAD_1')
  const m = r.runs[0].result.manifest
  // LINK-02 isn't in HEAD~1's contract: the rules are the current contract's
  t.alike(statuses(m), { 'LINK-01': 'pass', 'LINK-02': 'fail', 'LINK-03': 'pass' })
  t.alike(state(repo.root), before, 'working tree, index, HEAD and worktrees as they were')
})

test('the variant is HEAD plus the uncommitted and untracked changes; nothing is left behind', async (t) => {
  const repo = linkingRepo(t)
  // the fix undone in the working tree, not committed: the variant must see it
  spawnSync('git', ['apply', '--directory=linking', 'linking/bugs/lag.patch'], { cwd: repo.root })
  fs.writeFileSync(path.join(repo.dir, 'notes.txt'), 'untracked\n')
  fs.writeFileSync(path.join(repo.dir, 'staged.txt'), 'staged\n')
  repo.git('add', 'linking/staged.txt')
  fs.mkdirSync(path.join(repo.root, 'node_modules', 'dep'), { recursive: true })
  fs.writeFileSync(path.join(repo.root, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
  fs.appendFileSync(path.join(repo.root, '.gitignore'), 'node_modules/\n')
  fs.appendFileSync(path.join(repo.dir, 'scenarios', 'sync.js'), "require('fs').writeFileSync(process.env.PROOF_TRACE + '.seen', JSON.stringify({ dep: require('dep'), notes: require('fs').existsSync(require('path').join(__dirname, '..', 'notes.txt')), staged: require('fs').existsSync(require('path').join(__dirname, '..', 'staged.txt')) }))\n")
  const before = state(repo.root)
  const left = scratch()
  // a bug that changes only a comment, put in on top of the uncommitted change
  const harmless = path.join(os.tmpdir(), `proof-harmless-${process.pid}.patch`)
  t.teardown(() => fs.rmSync(harmless, { force: true }))
  fs.writeFileSync(harmless, ['diff --git a/link.js b/link.js', '--- a/link.js', '+++ b/link.js', '@@ -1,2 +1,2 @@', '-// The code the linking example proves: a toy phone-to-mac link. The phone sends', '+// The code the linking example proves: a toy phone-to-mac link! The phone sends', ' // messages over a connection and resends what a dropped connection lost; the mac', ''].join('\n'))
  const bug = { name: 'harmless', from: 'x', caughtBy: ['LINK-02'], source: { kind: 'patch', file: harmless } }
  const r = await variant.runVariant([{ dir: repo.dir }], { at: null, bug: { name: 'probe', from: 'x', caughtBy: [], source: { kind: 'patch', file: path.join(repo.dir, 'empty.patch') } } }, { seeds: 2 }).catch((err) => err)
  t.ok(r.status === 'unavailable', 'a missing patch file is unavailable, not a crash')
  const ran = await variant.runVariant([{ dir: repo.dir }], { bug }, { seeds: 2, rules: ['LINK-02'] })
  t.is(ran.status, 'ran')
  // LINK-02 fails because the working tree has the lag bug back, though HEAD is fixed
  t.is(ran.runs[0].result.manifest.rules[0].status, 'fail')
  t.ok(/once msg\.applied/.test(ran.runs[0].result.manifest.rules[0].failures[0].clause))
  const at = await variant.runVariant([{ dir: repo.dir }], { at: 'HEAD' }, { seeds: 2, rules: ['LINK-02'] })
  t.is(at.runs[0].result.manifest.rules[0].status, 'pass', '--at HEAD is the committed code, with the current scenarios laid over it')
  const seen = JSON.parse(fs.readFileSync(path.join(ran.runs[0].result.traces, 'sync', '1.ndjson.seen'), 'utf8'))
  t.alike(seen, { dep: 1, notes: true, staged: true }, 'node_modules linked, untracked and staged files carried over')
  t.alike(state(repo.root), before, 'working tree, index, HEAD and worktrees as they were')
  t.alike(scratch(), left, 'the scratch checkout is removed')
  t.ok(fs.existsSync(path.join(repo.root, 'node_modules', 'dep', 'index.js')), 'the linked node_modules is untouched')
})

test('prove: after, before and bugs; the manifest has every section', async (t) => {
  const repo = linkingRepo(t)
  const before = state(repo.root)
  const r = proof(repo.root, ['prove', 'linking', '--base', 'HEAD~1', '--seeds', '10'])
  t.is(r.code, 0, r.stdout + r.stderr)
  t.ok(/^ {2}✔ LINK-01 {11}guard: met before and after$/m.test(r.stdout), r.stdout)
  t.ok(/^ {2}✔ LINK-02 {11}new: not met before the change$/m.test(r.stdout))
  t.ok(/^ {2}✔ LINK-04 on mixed {2}guard: met before the change$/m.test(r.stdout), 'a mixed-lane guard, judged at the base on its lane')
  t.ok(/^ {2}✔ lag {16}caught by LINK-02$/m.test(r.stdout))
  t.ok(/^ {2}✔ no-error-listener {2}caught by LINK-01$/m.test(r.stdout))
  t.ok(/^ {2}✔ renamed-ids {8}caught by LINK-04 on mixed$/m.test(r.stdout))
  t.ok(/^✔ proven: every rule met after the change, 1 new rule not met before it, 3 guards held, 3 of 3 bugs caught$/m.test(r.stdout))
  const md = fs.readFileSync(path.join(repo.dir, '.proof', 'manifest.md'), 'utf8')
  t.ok(/^## Evidence$/m.test(md))
  t.ok(/^### Before the change \(HEAD~1\)$/m.test(md))
  t.ok(/^\| LINK-01 .* \| ✅ met \| ✅ met \| ✅ guard: met before and after \|$/m.test(md))
  t.ok(/^\| LINK-02 .* \| ❌ not met \| ✅ met \| ✅ new: not met before the change: /m.test(md))
  t.ok(/^### Bugs it catches$/m.test(md))
  t.ok(/^\| lag \| bugs\/lag\.patch \| ✅ caught by LINK-02 /m.test(md))
  t.ok(/^\| LINK-04 \(mixed\) .* \| ✅ met \| on lane mixed \| ✅ guard: met before the change \|$/m.test(md))
  t.ok(/^\| renamed-ids \| bugs\/renamed-ids\.patch \| ✅ caught by LINK-04 on mixed \(not met: \d+ failing: compat@mixed seed \d+: /m.test(md))
  t.ok(/^✅ 3 caught$/m.test(md))
  const json = JSON.parse(fs.readFileSync(path.join(repo.dir, '.proof', 'manifest.json'), 'utf8'))
  t.is(json.prove.ok, true)
  t.alike(json.prove.bugs.map((b) => [b.name, b.status, b.lanes]), [['lag', 'caught', ['after']], ['no-error-listener', 'caught', ['after']], ['renamed-ids', 'caught', ['mixed']]])
  t.alike(json.prove.bugs[2].on, { 'LINK-04': ['mixed'] })
  t.alike(state(repo.root), before)
})

test('prove: a rule met before the change too is flagged, and fails only with --strict', async (t) => {
  const repo = linkingRepo(t)
  // LINK-01 without its guard line: met before and after, so it tests nothing the change adds
  const file = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^- guard: .*\n/m, ''))
  const r = await variant.prove({ kind: 'case', dir: repo.dir }, { base: 'HEAD~1', seeds: 5 })
  t.is(r.ok, true)
  t.is(r.before.rules.find((x) => x.id === 'LINK-01').verdict, 'flagged')
  t.ok(r.warnings.some((w) => /LINK-01 is met before the change too/.test(w)))
  const strict = proof(repo.root, ['prove', 'linking', '--base', 'HEAD~1', '--seeds', '5', '--strict'])
  t.is(strict.code, 1)
  t.ok(/^✘ LINK-01 is met before the change too/m.test(strict.stdout))
})

test('prove: a guard not met before the change fails', async (t) => {
  const repo = linkingRepo(t)
  const file = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('- scenario: sync\n- seeds: 30\n\n```ruby check\nforall msg.sent', '- guard: claims too much\n- scenario: sync\n- seeds: 30\n\n```ruby check\nforall msg.sent'))
  const r = await variant.prove({ kind: 'case', dir: repo.dir }, { base: 'HEAD~1', seeds: 10 })
  t.is(r.ok, false)
  t.is(r.before.rules.find((x) => x.id === 'LINK-02').verdict, 'broken')
  t.ok(r.failures.some((f) => /^guard LINK-02 isn't met before the change/.test(f)))
})

test('prove: a missed bug fails', async (t) => {
  const repo = linkingRepo(t)
  // a "bug" that changes nothing the rules can see
  fs.writeFileSync(path.join(repo.dir, 'bugs', 'harmless.patch'), ['diff --git a/link.js b/link.js', '--- a/link.js', '+++ b/link.js', '@@ -1,2 +1,2 @@', '-// The code the linking example proves: a toy phone-to-mac link. The phone sends', '+// The code the linking example proves: a toy phone-to-mac link! The phone sends', ' // messages over a connection and resends what a dropped connection lost; the mac', ''].join('\n'))
  addBug(repo.dir, '| harmless | bugs/harmless.patch | LINK-02 |')
  const r = proof(repo.root, ['prove', 'linking', '--seeds', '5'])
  t.is(r.code, 1)
  t.ok(/^ {2}✘ harmless +missed: LINK-02 met with the bug put back$/m.test(r.stdout), r.stdout)
  t.ok(/^✘ bug harmless is missed: LINK-02 met with the bug put back$/m.test(r.stdout))
  t.ok(/^✘ not proven: 1 problem$/m.test(r.stdout))
  t.ok(/\| harmless \| bugs\/harmless\.patch \| ❌ missed: LINK-02 met with the bug put back \|/.test(fs.readFileSync(path.join(repo.dir, '.proof', 'manifest.md'), 'utf8')))
})

test('bug add --fix: a table row, no file; the reverse of the fix leaves the contract out', async (t) => {
  const repo = linkingRepo(t)
  const before = state(repo.root)
  const r = proof(repo.root, ['bug', 'add', 'linking', 'late-save', '--fix', repo.fix.slice(0, 9), '--caught-by', 'LINK-02', '--json'])
  t.is(r.code, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  t.is(out.row, `| late-save | fix ${repo.fix.slice(0, 12)} | LINK-02 |`)
  t.alike(out.warnings, [])
  t.ok(fs.readFileSync(path.join(repo.dir, 'contract.md'), 'utf8').includes(out.row + '\n'))
  t.alike(fs.readdirSync(path.join(repo.dir, 'bugs')).sort(), ['lag.patch', 'no-error-listener.patch', 'renamed-ids.patch'], 'no patch file written')
  // the only change is the contract's new row
  t.is(repo.git('status', '--porcelain'), ' M linking/contract.md\n')
  t.is(repo.git('ls-files', '--stage'), before.index)

  const c = runner.loadCase(repo.dir)
  const bug = c.contract.bugs.find((b) => b.name === 'late-save')
  const ctx = bugs.context(repo.dir)
  const p = bugs.patchFor(bug, ctx, bugs.relPaths(ctx.root, bugs.contractPaths(c)))
  t.ok(/^diff --git a\/linking\/link\.js b\/linking\/link\.js$/m.test(p.patch))
  t.absent(/contract\.md/.test(p.patch), 'the fix commit also changed the contract, which stays out')

  const ran = await variant.runVariant([{ dir: repo.dir }], { bug }, { seeds: 5 })
  t.alike(variant.verdict(bug, ran).status, 'caught')

  t.ok(/already in/.test(proof(repo.root, ['bug', 'add', 'linking', 'late-save', '--fix', repo.fix, '--caught-by', 'LINK-02']).stderr))
  t.ok(/isn't a rule of/.test(proof(repo.root, ['bug', 'add', 'linking', 'x', '--fix', repo.fix, '--caught-by', 'LINK-09']).stderr))
  const contract = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(contract, fs.readFileSync(contract, 'utf8').replace('## Bugs', '### LINK-05: The link feels instant\n- proof: human\n\n## Bugs'))
  t.ok(/LINK-05 is a gap \(a human rule with no check\), so no run can catch a bug with it/.test(proof(repo.root, ['bug', 'add', 'linking', 'x', '--fix', repo.fix, '--caught-by', 'LINK-05']).stderr))
  t.ok(/no commit "nope"/.test(proof(repo.root, ['bug', 'add', 'linking', 'x', '--fix', 'nope', '--caught-by', 'LINK-02']).stderr))
  // a fix on HEAD's branch but not yet on the base is an open PR: nothing to say
  repo.git('update-ref', 'refs/remotes/origin/HEAD', repo.git('rev-parse', 'HEAD~1').trim())
  const open = JSON.parse(proof(repo.root, ['bug', 'add', 'linking', 'in-pr', '--fix', repo.fix, '--caught-by', 'LINK-02', '--json']).stdout)
  t.alike(open.warnings, [])
  const lint = lintContract(loadContract(path.join(repo.dir, 'contract.md')))
  t.absent(lint.warnings.some((w) => /^bug in-pr:/.test(w)))
})

test('a fix commit after a squash merge: found on the base by its subject or PR number, and reported as moved', async (t) => {
  const repo = linkingRepo(t)
  const g = repo.git
  // the PR: a branch with a fix commit
  g('checkout', '-q', '-b', 'pr')
  fs.appendFileSync(path.join(repo.dir, 'link.js'), '// applied once after a restart\n')
  g('commit', '-q', '-am', 'Apply each message once after a restart')
  const fix = g('rev-parse', 'HEAD').trim()
  g('update-ref', 'refs/remotes/origin/HEAD', g('rev-parse', 'main').trim())
  addBug(repo.dir, `| restart | fix ${fix.slice(0, 12)} | LINK-02 |`)
  g('commit', '-q', '-am', 'Add the bug')
  const warns = () => lintContract(loadContract(path.join(repo.dir, 'contract.md'))).warnings.filter((w) => /^bug (restart|by-pr):/.test(w))
  t.alike(warns(), [], 'open PR: the fix is on HEAD, not yet on the base, and that is fine')

  // squash-merged: main gets one commit carrying the PR's subjects; the branch is gone
  g('checkout', '-q', 'main')
  g('merge', '-q', '--squash', 'pr')
  g('commit', '-q', '-m', 'Restart fix (#42)\n\n* Apply each message once after a restart\n* Add the bug')
  const squash = g('rev-parse', 'HEAD').trim()
  g('update-ref', 'refs/remotes/origin/HEAD', squash)
  g('branch', '-q', '-D', 'pr')
  t.alike(warns(), [`bug restart: fix ${fix.slice(0, 12)} moved to ${squash.slice(0, 12)} on origin/HEAD (a squash merge; found by its subject): update the row to fix ${squash.slice(0, 12)}`])

  // a commit this clone doesn't have, with its PR number recorded, is found the same way
  const file = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\| restart \|.*\n/, '| by-pr | fix 0123456789ab (#42) | LINK-02 |\n'))
  t.alike(warns(), [`bug by-pr: fix 0123456789ab moved to ${squash.slice(0, 12)} on origin/HEAD (a squash merge; found by #42): update the row to fix ${squash.slice(0, 12)}`])
  const bug = loadContract(file).bugs.find((b) => b.name === 'by-pr')
  t.alike(bug.source, { kind: 'fix', sha: '0123456789ab', pr: 42 })
  const p = bugs.patchFor(bug, bugs.context(repo.dir), [])
  t.ok(p.patch && /link\.js/.test(p.patch), 'and runs as the reverse of the commit it moved to')

  // without a match, it says so
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('fix 0123456789ab (#42)', 'fix 0123456789ab'))
  t.ok(/^bug by-pr: commit 0123456789ab isn't in this clone/.test(warns()[0]))
})

test('bug save: the patch goes to the proof-bugs branch, with no checkout, and runs from there', async (t) => {
  const repo = linkingRepo(t)
  const head = repo.git('symbolic-ref', 'HEAD')
  // the bug, made by hand in the working tree, then saved and undone
  spawnSync('git', ['apply', '--directory=linking', 'linking/bugs/lag.patch'], { cwd: repo.root })
  const before = state(repo.root)
  const r = proof(repo.root, ['bug', 'save', 'linking', 'lag-ref', '--diff', 'HEAD', '--caught-by', 'LINK-02', '--json'])
  t.is(r.code, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  t.is(out.ref, 'proof-bugs')
  t.is(out.file, 'linking/lag-ref.patch')
  t.is(out.row, '| lag-ref | ref lag-ref | LINK-02 |')
  // the working tree changed only in the contract's new row; the index, HEAD and branch are as they were
  const after = state(repo.root)
  t.is(after.index, before.index)
  t.is(after.head, before.head)
  t.is(repo.git('symbolic-ref', 'HEAD'), head)
  const lines = (x) => x.split('\n').filter(Boolean).sort()
  t.alike(lines(after.status), lines(before.status + ' M linking/contract.md\n'), 'only the contract changed')
  t.ok(/^diff --git a\/link\.js b\/link\.js$/m.test(repo.git('show', 'proof-bugs:linking/lag-ref.patch')), 'paths relative to the case cwd')
  t.is(repo.git('ls-tree', '-r', '--name-only', 'proof-bugs'), 'linking/lag-ref.patch\n', 'an orphan branch with only the patch')

  // undo the hand-made bug; the saved one runs from the branch
  repo.git('checkout', '--', 'linking/link.js')
  const c = runner.loadCase(repo.dir)
  const bug = c.contract.bugs.find((b) => b.name === 'lag-ref')
  const ran = await variant.runVariant([{ dir: repo.dir }], { bug }, { seeds: 5 })
  t.is(variant.verdict(bug, ran).status, 'caught')

  // saving again refreshes it: a second commit on the branch, the same row
  const again = JSON.parse(proof(repo.root, ['bug', 'save', 'linking', 'lag-ref', '--from', path.join(repo.dir, 'bugs', 'lag.patch'), '--json']).stdout)
  t.is(repo.git('rev-list', '--count', 'proof-bugs').trim(), '2')
  t.is(again.row, '| lag-ref | ref lag-ref | LINK-02 |', 'caught-by kept')
  t.is(fs.readFileSync(path.join(repo.dir, 'contract.md'), 'utf8').split('| lag-ref |').length, 2, 'one row')
})

test('a stale bug is neither caught nor missed; it fails prove only with --strict', async (t) => {
  const repo = linkingRepo(t)
  const stale = path.join(os.tmpdir(), `proof-stale-${process.pid}.patch`)
  t.teardown(() => fs.rmSync(stale, { force: true }))
  fs.writeFileSync(stale, ['diff --git a/link.js b/link.js', '--- a/link.js', '+++ b/link.js', '@@ -1,1 +1,1 @@', '-// a line that is not there', '+// another', ''].join('\n'))
  t.is(proof(repo.root, ['bug', 'save', 'linking', 'old', '--from', stale, '--caught-by', 'LINK-02']).code, 0)
  const r = await variant.prove({ kind: 'case', dir: repo.dir }, { seeds: 3 })
  const b = r.bugs.find((x) => x.name === 'old')
  t.is(b.status, 'stale')
  t.ok(/no longer applies to the code .*refresh it with proof bug save onto proof-bugs/.test(b.reason))
  t.is(r.ok, true)
  t.ok(r.warnings.some((w) => /^bug old is stale/.test(w)))
  t.ok(/\| old \| ref old \| ⚠️ stale: /.test(r.markdown))
  const strict = proof(repo.root, ['prove', 'linking', '--seeds', '3', '--strict'])
  t.is(strict.code, 1)
  t.ok(/^ {2}\? old +stale$/m.test(strict.stdout))
})

test('a bug on a branch that was never fetched is unavailable, not a failure', async (t) => {
  const repo = linkingRepo(t)
  addBug(repo.dir, '| ghost | ref ghost | LINK-02 |')
  const r = await variant.prove({ kind: 'case', dir: repo.dir }, { seeds: 3 })
  const b = r.bugs.find((x) => x.name === 'ghost')
  t.is(b.status, 'unavailable')
  t.ok(/no proof-bugs branch here: fetch it/.test(b.reason))
  t.is(r.ok, true)
  t.ok(/\| ghost \| ref ghost \| ⛔ unavailable: /.test(r.markdown))
  const lint = lintContract(loadContract(path.join(repo.dir, 'contract.md')))
  t.ok(lint.warnings.some((w) => /^bug ghost: unavailable: no proof-bugs branch/.test(w)))
  // a fix commit this clone doesn't have is unavailable too
  addBug(repo.dir, '| gone | fix 0123456789ab | LINK-02 |')
  const again = await variant.prove({ kind: 'case', dir: repo.dir }, { seeds: 3 })
  t.ok(/isn't in this clone/.test(again.bugs.find((x) => x.name === 'gone').reason))
})

test('run --bug and --bugs from the command line, as JSON', (t) => {
  const repo = linkingRepo(t)
  const one = proof(repo.root, ['run', 'linking', '--bug', 'lag', '--seeds', '3', '--json'])
  t.is(one.code, 1, 'a rule is not met')
  const v = JSON.parse(one.stdout).variants
  t.is(v.length, 1)
  t.is(v[0].name, 'bug-lag')
  t.is(v[0].verdict.status, 'caught')
  t.ok(fs.existsSync(path.join(v[0].traces, 'sync', '1.ndjson')))
  const all = JSON.parse(proof(repo.root, ['run', 'linking', '--bugs', '--seeds', '3', '--json']).stdout).variants
  t.alike(all.map((x) => [x.bug, x.verdict.status]), [['lag', 'caught'], ['no-error-listener', 'caught'], ['renamed-ids', 'cant-run']], 'renamed-ids is caught on the mixed lane, which --bugs alone does not run')
  t.ok(/LINK-04 didn't run on after: run it on its lane \(--lane\)/.test(all[2].verdict.reason))
  const mixed = JSON.parse(proof(repo.root, ['run', 'linking', '--bug', 'renamed-ids', '--lane', 'mixed', '--seeds', '3', '--json']).stdout).variants
  t.is(mixed[0].verdict.status, 'caught', 'run --bug --lane runs that lane against the bugged code')
  t.is(mixed[0].manifest.lane, 'mixed')
  const text = proof(repo.root, ['run', 'linking', '--bug', 'lag', '--seeds', '3'])
  t.ok(/^proof run {2}toy-linking@0 · bug lag \(bugs\/lag\.patch\) · strict order · sync ×3$/m.test(text.stdout))
  t.ok(/^✔ lag {2}caught by LINK-02$/m.test(text.stdout))
  t.ok(/no bug "nope"/.test(proof(repo.root, ['run', 'linking', '--bug', 'nope']).stderr))
  t.ok(/different variants/.test(proof(repo.root, ['run', 'linking', '--bug', 'lag', '--at', 'HEAD']).stderr))
  const replay = proof(repo.root, ['replay', 'linking', 'sync', '1', '--bug', 'lag', '--times', '2', '--json'])
  t.is(JSON.parse(replay.stdout).distinctStrict, 1)
})

test('variants need a git repo', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-nogit-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.cpSync(path.join(__dirname, '..', 'examples', 'linking'), dir, { recursive: true, filter: (src) => !src.includes('.proof') })
  const bug = runner.loadCase(dir).contract.bugs[0]
  const r = await variant.runVariant([{ dir }], { bug }, { seeds: 1 })
  t.is(r.status, 'unavailable')
  t.ok(/isn't in a git repo/.test(r.reason))
})

test('lint: a bad ## Bugs table', (t) => {
  const repo = linkingRepo(t)
  const file = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(path.join(repo.dir, 'bugs', 'big.patch'), 'x'.repeat(65 * 1024))
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('## Bugs', '### LINK-05: The link feels instant\n- proof: human\n\n## Bugs'))
  addBug(repo.dir, ['| lag | fix 0123456 | LINK-02 |', '| typo | bugs/lag.patch | LINK-09 |', '| missing | bugs/none.patch | LINK-02 |', '| eyes | bugs/lag.patch | LINK-05 |', '| archive | wrn state.wrn.tar.gz | LINK-02 |', '| what | somewhere | LINK-02 |', '| orphan | bugs/lag.patch | |', '| huge | bugs/big.patch | LINK-02 |'].join('\n'))
  const l = lintContract(loadContract(file))
  const has = (re) => l.errors.some((e) => re.test(e))
  t.ok(has(/^bug lag is listed twice$/), 'duplicate')
  t.ok(has(/^bug typo: caught by LINK-09, which isn't a rule here$/), 'unknown rule')
  t.ok(has(/^bug missing: bugs\/none\.patch doesn't exist$/), 'missing patch')
  t.ok(has(/^bug eyes: LINK-05 is a gap/), 'a gap catches nothing')
  t.ok(has(/^bug archive: wrn archives aren't supported/), 'wrn')
  t.ok(has(/^bug what: "somewhere" isn't a source/), 'bad source')
  t.ok(has(/^bug orphan: no rule says it catches it/), 'no rule')
  t.ok(has(/^bug huge: bugs\/big\.patch is 65 KB, over 64 KB/), 'too big')
  t.ok(l.warnings.some((w) => /^bug no-error-listener: a patch file in the repo grows main/.test(w)))
  const cli = proof(repo.root, ['lint', 'linking'])
  t.is(cli.code, 1)
})

test('a feature: prove every part, a bug caught by another part\'s rule', async (t) => {
  const { git } = require('./helpers/repo')
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-feat-')))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'proof test')
  git(root, 'config', 'user.email', 'test@example.invalid')
  git(root, 'config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(root, '.gitignore'), '.proof/\n')
  fs.writeFileSync(path.join(root, 'lib.js'), 'module.exports = { ok: false }\n')
  const feat = path.join(root, 'proof', 'feat')
  fs.mkdirSync(feat, { recursive: true })
  fs.writeFileSync(path.join(feat, 'requirements.md'), '- **AC1:** it works\n')
  for (const [part, id] of [['core', 'CORE-01'], ['app', 'APP-01']]) {
    fs.mkdirSync(path.join(feat, part, 'scenarios'), { recursive: true })
    fs.writeFileSync(path.join(feat, part, 'proof.json'), JSON.stringify({ command: 'node {scenario}.js', cwd: '../../..', scenarios: 'scenarios' }))
    fs.writeFileSync(path.join(feat, part, 'scenarios', `${part}.js`), "const s = require(process.env.PROOF_LIB + '/scenario')()\nif (require('../../../../lib').ok) s.trace.actor('x').emit('a.x', {})\ns.close()\n")
    fs.writeFileSync(path.join(root, `${part}.js`), `require('./proof/feat/${part}/scenarios/${part}.js')\n`)
    fs.writeFileSync(path.join(feat, part, 'contract.md'), `# Contract: ${part}@0\n\n## Events\n\n| Event | Data |\n|---|---|\n| \`a.x\` | |\n\n## Rules\n\n### ${id}: it works\n- proof: determinism\n- covers: AC1\n- scenario: ${part}\n\n\`\`\`check\nexpect a.x\n\`\`\`\n`)
  }
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'broken')
  fs.writeFileSync(path.join(root, 'lib.js'), 'module.exports = { ok: true }\n')
  git(root, 'commit', '-q', '-am', 'fix')
  const sha = git(root, 'rev-parse', 'HEAD').trim()
  fs.appendFileSync(path.join(feat, 'core', 'contract.md'), `\n## Bugs\n\n| Bug | From | Caught by |\n|---|---|---|\n| off | fix ${sha.slice(0, 12)} | CORE-01, app/APP-01 |\n`)

  const lint = proof(root, ['lint', 'feat', '--json'])
  t.is(lint.code, 0, lint.stdout)
  const r = proof(root, ['prove', 'feat', '--base', 'HEAD~1', '--json'])
  t.is(r.code, 0, r.stdout + r.stderr)
  const out = JSON.parse(r.stdout)
  t.alike(out.before.rules.map((x) => [x.id, x.verdict]), [['app/APP-01', 'new'], ['core/CORE-01', 'new']])
  t.alike(out.bugs.map((b) => [b.name, b.status, b.by]), [['core/off', 'caught', ['CORE-01', 'app/APP-01']]])
  const md = fs.readFileSync(path.join(feat, '.proof', 'manifest.md'), 'utf8')
  t.ok(/^\| core\/off \| fix \w{12} \| ✅ caught by CORE-01, app\/APP-01 /m.test(md))

  fs.appendFileSync(path.join(feat, 'core', 'contract.md'), '| typo | fix ' + sha.slice(0, 12) + ' | app/APP-09 |\n')
  t.ok(/bug typo: caught by app\/APP-09, which doesn't exist/.test(proof(root, ['lint', 'feat']).stdout))
})

test('lint warns when git does not ignore proof\'s run output', (t) => {
  const repo = linkingRepo(t)
  const warn = () => lintContract(loadContract(path.join(repo.dir, 'contract.md'))).warnings.filter((w) => /run output/.test(w))
  t.alike(warn(), [], '.proof/ in .gitignore: nothing to say')
  fs.writeFileSync(path.join(repo.root, '.gitignore'), '/.proof/\n')
  t.alike(warn(), ["git doesn't ignore proof's run output (linking/.proof): add the line `.proof/` to the repo's .gitignore"], 'only the root ignored: the part is named')
  fs.writeFileSync(path.join(repo.root, '.gitignore'), '')
  t.alike(warn(), ["git doesn't ignore proof's run output (linking/.proof, .proof): add the line `.proof/` to the repo's .gitignore"])
  const cli = proof(repo.root, ['lint', 'linking'])
  t.ok(/add the line `\.proof\/` to the repo's \.gitignore/.test(cli.stdout))
})
