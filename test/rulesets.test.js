const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { loadContract, lintContract, parseContract } = require('../lib/contract')
const { checkRule } = require('../lib/check')
const runner = require('../lib/runner')

const SET = '# Contract: shared@1\n\n## Rules\n\n### SET-01: Bad input is refused\n\n### SET-02: Holds under chaos\n'
const REPO = '# Contract: repo@1\n\n## Rules\n\n### QC-01: Lint passes\n- proof: determinism\n- check: cmd `true`\n\n### QC-02: Spec clean\n- proof: determinism\n- check: cmd `true`\n'

// A repo (a folder with .git) holding proof/proof.json and a part at proof/feat/part
function repo(files, parent = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(parent, 'proof-sets-'))
  fs.mkdirSync(path.join(root, '.git'))
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), typeof text === 'string' ? text : JSON.stringify(text))
  }
  return root
}

const part = (root) => path.join(root, 'proof', 'feat', 'part', 'contract.md')
const own = (body = '', waivers = '') => '# Contract: c@0\n\n## Rules\n\n### C-01: own\n- proof: human\n' + body + (waivers ? '\n## Waivers\n\n' + waivers : '')

function withEnv(env, fn) {
  const was = {}
  for (const k of Object.keys(env)) {
    was[k] = process.env[k]
    if (env[k] === undefined) delete process.env[k]
    else process.env[k] = env[k]
  }
  try {
    return fn()
  } finally {
    for (const k of Object.keys(was)) {
      if (was[k] === undefined) delete process.env[k]
      else process.env[k] = was[k]
    }
  }
}

test('configs are read from the contract up to the repo root, outermost first, each source once', () => {
  // a proof.json above the repo root is not read
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-outer-'))
  fs.writeFileSync(path.join(outer, 'proof.json'), '{ not json')
  const root = repo({
    'proof.json': { rulesets: ['proof/repo.md'] },
    'proof/proof.json': { rulesets: [{ from: 'repo.md' }, { from: 'set.md', as: 'answer' }] },
    'proof/repo.md': REPO,
    'proof/set.md': SET,
    'proof/feat/part/proof.json': { command: 'true' },
    'proof/feat/part/contract.md': own('\n### SET-01: refused\n- proof: human\n', '- SET-02: nothing fails over\n')
  }, outer)
  const c = loadContract(part(root))
  assert.deepStrictEqual(c.rulesets.map((s) => [s.name, s.as]), [['repo@1', 'inherit'], ['shared@1', 'answer']])
  assert.deepStrictEqual(c.rules.map((r) => r.id), ['C-01', 'SET-01', 'QC-01', 'QC-02'])
  assert.strictEqual(c.rules.find((r) => r.id === 'QC-01').inherited, 'repo@1')
  assert.strictEqual(c.rules.find((r) => r.id === 'SET-01').answers, 'shared@1')
  assert.deepStrictEqual(lintContract(c).errors, [])
})

test('an answer set: every rule answered by a rule or a waiver', () => {
  const root = repo({ 'proof/proof.json': { rulesets: [{ from: 'set.md', as: 'answer' }] }, 'proof/set.md': SET })
  const file = part(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, own('\n### SET-01: refused\n- proof: human\n'))
  const { errors } = lintContract(loadContract(file))
  assert.strictEqual(errors.length, 1)
  assert.match(errors[0], /SET-02 \(Holds under chaos\) from the shared@1 rule set isn't answered/)
  fs.appendFileSync(file, '\n## Waivers\n\n- SET-02: nothing here can fail over\n- NOPE-01: no such rule\n')
  const c = loadContract(file)
  const l = lintContract(c)
  assert.deepStrictEqual(l.errors, [])
  assert.ok(l.warnings.some((w) => /NOPE-01 is waived, but no rule set defines it/.test(w)))
  assert.strictEqual(c.waivers.get('SET-02'), 'nothing here can fail over')
})

test('an inherit set joins the part, may be waived, not redefined; the waiver keeps its title', async () => {
  const root = repo({
    'proof/proof.json': { rulesets: ['rules.md'] },
    'proof/rules.md': REPO,
    'proof/feat/part/proof.json': { command: 'true' },
    'proof/feat/part/contract.md': own('', '- QC-02: this part changes no schema\n')
  })
  const c = loadContract(part(root))
  assert.deepStrictEqual(c.rules.map((r) => r.id), ['C-01', 'QC-01'])
  assert.strictEqual(c.rules[1].inherited, 'repo@1')
  const r = await runner.run(path.dirname(part(root)))
  const waived = r.manifest.rules.find((x) => x.id === 'QC-02')
  assert.deepStrictEqual([waived.status, waived.title, waived.reason], ['waived', 'Spec clean', 'this part changes no schema'])
  assert.match(r.markdown, /\| QC-01 \(repo@1\) Lint passes \| ✅ met/)
  fs.writeFileSync(part(root), '# Contract: c@0\n\n## Rules\n\n### QC-01: mine\n- proof: human\n')
  assert.throws(() => loadContract(part(root)), /QC-01 is a rule of the repo@1 rule set; waive it/)
})

test('an ID defined in two inherit sets is an error', () => {
  const root = repo({
    'proof/proof.json': { rulesets: ['a.md', 'b.md'] },
    'proof/a.md': REPO,
    'proof/b.md': REPO.replace('repo@1', 'other@2'),
    'proof/feat/part/contract.md': own()
  })
  assert.throws(() => loadContract(part(root)), /QC-01 is defined by both the repo@1 and other@2 rule sets/)
})

test('a part-level "rules" still inherits (back-compat)', () => {
  const root = repo({ 'proof/feat/part/rules.md': REPO, 'proof/feat/part/proof.json': { rules: 'rules.md' }, 'proof/feat/part/contract.md': own() })
  const c = loadContract(part(root))
  assert.deepStrictEqual(c.rules.map((r) => [r.id, r.inherited]), [['C-01', undefined], ['QC-01', 'repo@1'], ['QC-02', 'repo@1']])
})

test('bad entries are refused', () => {
  const root = repo({ 'proof/proof.json': { rulesets: [{ from: 'set.md', as: 'adopt' }] }, 'proof/feat/part/contract.md': own() })
  assert.throws(() => loadContract(part(root)), /"as": "adopt"; use "inherit" or "answer"/)
  fs.writeFileSync(path.join(root, 'proof', 'proof.json'), JSON.stringify({ rulesets: ['missing.md'] }))
  assert.throws(() => loadContract(part(root)), /missing\.md doesn't exist/)
  fs.writeFileSync(path.join(root, 'proof', 'proof.json'), JSON.stringify({ rulesets: [{ from: 'file:///x', ref: 'main', path: 'p.md' }] }))
  assert.throws(() => loadContract(part(root)), /ref "main"; pin a full 40-character commit sha/)
})

// A local git repo holding a rule set, reached through file://
function gitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-rules-git-'))
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: Object.assign({}, process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }) }).trim()
  git('init', '-q')
  fs.writeFileSync(path.join(dir, 'p2p.md'), SET)
  git('add', '.')
  git('commit', '-qm', 'one')
  const sha = git('rev-parse', 'HEAD')
  // a later commit changes the set; the pinned sha still reads the first
  fs.writeFileSync(path.join(dir, 'p2p.md'), SET + '\n### SET-03: Later\n')
  git('commit', '-qam', 'two')
  return { url: 'file://' + dir, sha }
}

test('a git rule set pinned by sha is fetched once into the cache, then read offline', () => {
  const { url, sha } = gitRepo()
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-cache-'))
  const root = repo({
    'proof/proof.json': { rulesets: [{ from: url, ref: sha, path: 'p2p.md', as: 'answer' }] },
    'proof/feat/part/contract.md': own('', '- SET-01: none\n- SET-02: none\n')
  })
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: undefined }, () => {
    const c = loadContract(part(root))
    assert.deepStrictEqual([...c.rulesets[0].titles.keys()], ['SET-01', 'SET-02'])
    assert.deepStrictEqual(lintContract(c).errors, [])
    assert.strictEqual(fs.readdirSync(path.join(cache, 'proof', 'rulesets')).length, 1)
  })
  // the second time it comes from the cache: offline works
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: '1' }, () => {
    assert.strictEqual(loadContract(part(root)).rulesets[0].name, 'shared@1')
  })
  // an empty cache offline is an error, not a fetch
  withEnv({ XDG_CACHE_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'proof-cache-')), PROOF_OFFLINE: '1' }, () => {
    assert.throws(() => loadContract(part(root)), /isn't cached and PROOF_OFFLINE=1/)
  })
})

test('a chaos check needs every scenario to have run under chaos, with faults', () => {
  const rule = { id: 'G-1', title: 't', proof: ['determinism'], chaos: true, scenarios: '*' }
  const tr = (scenario, ...types) => ({ scenario, seed: 1, events: types.map((type) => ({ type })) })
  assert.strictEqual(checkRule(rule, [tr('a')], { allScenarios: ['a'] }).status, 'cant-run')
  assert.strictEqual(checkRule({ ...rule }, [tr('a'), tr('a~chaos', 'fault.offline'), tr('b')], { allScenarios: ['a', 'b'] }).status, 'fail')
  assert.strictEqual(checkRule({ ...rule }, [tr('a~chaos', 'x')], { allScenarios: ['a'] }).status, 'fail')
  assert.strictEqual(checkRule({ ...rule }, [tr('a~chaos', 'fault.offline')], { allScenarios: ['a'] }).status, 'pass')
})

test('a rule on a scenario checks its chaos runs too', () => {
  const c = parseContract('# Contract: c@0\n\n## Rules\n\n### C-01: never boom\n- proof: determinism\n- scenario: a\n\n```check\nnever boom {}\n```\n')
  const ev = (type) => ({ seq: 0, actor: 'x', type, data: {} })
  const out = checkRule(c.rules[0], [{ scenario: 'a', seed: 1, events: [ev('ok')] }, { scenario: 'a~chaos', seed: 1, events: [ev('boom')] }], { allScenarios: ['a'] })
  assert.strictEqual(out.status, 'fail')
  assert.strictEqual(out.seeds[0].scenario, 'a~chaos')
})
