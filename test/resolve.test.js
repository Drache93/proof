// A part is named <feature>/<part> everywhere: every command and MCP tool that takes a case
// resolves it the same way (runner.resolveTarget), from the repo root or a folder inside it
const test = require('brittle')
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { linkingRepo } = require('./helpers/repo')
const { session } = require('./helpers/mcp')

const BIN = path.join(__dirname, '..', 'bin.js')

function proof(cwd, args) {
  const env = Object.assign({}, process.env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'GIT_DIR', 'GIT_INDEX_FILE']) delete env[k]
  const r = spawnSync(process.execPath, [BIN, '-C', cwd, ...args], { env, encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

const PART = 'feat/desktop'
const why = (o) => (o && o.error) || 'ok'

test('cli: every part-taking command accepts <feature>/<part>, from the root or inside the repo', (t) => {
  const repo = linkingRepo(t, { at: 'proof/feat/desktop' })
  const inside = path.join(repo.dir, 'scenarios')
  for (const cwd of [repo.root, inside]) {
    const lint = proof(cwd, ['lint', PART, '--json'])
    t.is(lint.code, 0, `lint from ${path.relative(repo.root, cwd) || 'the root'}: ${lint.stderr}`)
    t.is(JSON.parse(lint.stdout).name, 'toy-linking@0')
  }
  const run = proof(inside, ['run', PART, '--rule', 'LINK-02', '--seeds', '2', '--json'])
  t.is(run.code, 0, run.stderr)
  const add = proof(repo.root, ['bug', 'add', PART, 'late-save', '--fix', repo.fix, '--caught-by', 'LINK-02', '--json'])
  t.is(add.code, 0, add.stderr)
  t.is(JSON.parse(add.stdout).contract, path.join(repo.dir, 'contract.md'))
  fs.writeFileSync(path.join(repo.root, 'bug.patch'), repo.git('diff', repo.fix, repo.fix + '^', '--', 'proof/feat/desktop/link.js').replace(/proof\/feat\/desktop\//g, ''))
  const save = proof(inside, ['bug', 'save', PART, 'saved', '--from', path.join(repo.root, 'bug.patch'), '--caught-by', 'LINK-02', '--json'])
  t.is(save.code, 0, save.stderr)
  t.is(JSON.parse(save.stdout).file, 'feat/desktop/saved.patch')
  const replay = proof(repo.root, ['replay', PART, 'sync', '1', '--json'])
  t.is(replay.code, 0, replay.stderr)
  const missing = proof(repo.root, ['bug', 'add', 'feat/nope', 'x', '--fix', repo.fix, '--caught-by', 'LINK-02'])
  t.is(missing.code, 2)
  t.ok(/no case "feat\/nope"/.test(missing.stderr))
})

test('mcp: every part-taking tool accepts <feature>/<part>', async (t) => {
  const repo = linkingRepo(t, { at: 'proof/feat/desktop' })
  const s = session()
  t.teardown(() => s.close(), { force: true })
  await s.call('initialize', { protocolVersion: '2025-06-18' })
  const cwd = repo.root

  const lint = await s.tool('proof_lint', { contract: PART, cwd })
  t.is(lint.name, 'toy-linking@0', why(lint))

  const run = await s.tool('proof_run', { case: PART, cwd, rules: ['LINK-02'], seeds: 2 })
  t.ok(run.manifest, why(run))

  const bug = await s.tool('proof_run', { case: PART, cwd, bug: ['lag'], seeds: 2 })
  t.is(bug.variants[0].verdict.status, 'caught', why(bug))

  const add = await s.tool('proof_bug_add', { case: PART, cwd, name: 'late-save', fix: repo.fix, caught_by: ['LINK-02'] })
  t.is(add.from, `fix ${repo.fix.slice(0, 12)}`, why(add))

  fs.writeFileSync(path.join(repo.root, 'bug.patch'), repo.git('diff', repo.fix, repo.fix + '^', '--', 'proof/feat/desktop/link.js').replace(/proof\/feat\/desktop\//g, ''))
  const save = await s.tool('proof_bug_save', { case: PART, cwd, name: 'saved', from: 'bug.patch', caught_by: ['LINK-02'] })
  t.is(save.file, 'feat/desktop/saved.patch', why(save))

  const replay = await s.tool('proof_replay', { case: PART, cwd, scenario: 'sync', seed: 1 })
  t.is(replay.seed, 1, why(replay))

  const trace = replay.runs[0].file
  const check = await s.tool('proof_check', { contract: PART, cwd, traces: [trace], rules: ['LINK-02'] })
  t.is(check.rules[0].id, 'LINK-02', why(check))

  const diff = await s.tool('proof_diff', { a: trace, b: trace, contract: PART, cwd })
  t.is(diff.same, true, why(diff))

  const rules = await s.tool('proof_rules', { case: PART, cwd })
  t.ok(Array.isArray(rules.rulesets), why(rules))

  const prove = await s.tool('proof_prove', { case: PART, cwd, seeds: 2 })
  t.ok(prove.bugs.length >= 3, why(prove))

  const ci = await s.tool('proof_ci', { targets: [PART], cwd, profile: 'nightly' })
  t.ok(ci.stages, why(ci))

  // inside the repo, the repo's proof/ is still searched
  const inside = await s.tool('proof_lint', { contract: PART, cwd: path.join(repo.dir, 'scenarios') })
  t.is(inside.name, 'toy-linking@0', why(inside))
})
