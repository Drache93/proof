const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const { loadContract, lintContract, parseContract } = require('../lib/contract')
const { checkRule } = require('../lib/check')
const runner = require('../lib/runner')
const feature = require('../lib/feature')

const SET = '# Contract: shared@1\n\n## Rules\n\n### SET-01: Bad input is refused\n\n### SET-02: Holds under chaos\n'
const REPO = '# Contract: repo@1\n\n## Rules\n\n### QC-01: Lint passes\n- proof: determinism\n- check: cmd `true`\n\n### QC-02: Spec clean\n- proof: determinism\n- check: cmd `true`\n'

function tmpdir(t, prefix, parent = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(parent, prefix))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A repo (a folder with .git) holding proof/proof.json and a part at proof/feat/part
function repo(t, files, parent) {
  const root = tmpdir(t, 'proof-sets-', parent)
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

test('configs are read from the contract up to the repo root, outermost first, each source once', (t) => {
  // a proof.json above the repo root is not read
  const outer = tmpdir(t, 'proof-outer-')
  fs.writeFileSync(path.join(outer, 'proof.json'), '{ not json')
  const root = repo(t, {
    'proof.json': { rulesets: ['proof/repo.md'] },
    'proof/proof.json': { rulesets: [{ from: 'repo.md' }, { from: 'set.md', as: 'answer' }] },
    'proof/repo.md': REPO,
    'proof/set.md': SET,
    'proof/feat/part/proof.json': { command: 'true' },
    'proof/feat/part/contract.md': own('\n### SET-01: refused\n- proof: human\n', '- SET-02: nothing fails over\n')
  }, outer)
  const c = loadContract(part(root))
  t.alike(c.rulesets.map((s) => [s.name, s.as]), [['repo@1', 'inherit'], ['shared@1', 'answer']])
  t.alike(c.rules.map((r) => r.id), ['C-01', 'SET-01', 'QC-01', 'QC-02'])
  t.is(c.rules.find((r) => r.id === 'QC-01').inherited, 'repo@1')
  t.is(c.rules.find((r) => r.id === 'SET-01').answers, 'shared@1')
  t.alike(lintContract(c).errors, [])
})

test('an answer set: every rule answered by a rule or a waiver', (t) => {
  const root = repo(t, { 'proof/proof.json': { rulesets: [{ from: 'set.md', as: 'answer' }] }, 'proof/set.md': SET })
  const file = part(root)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, own('\n### SET-01: refused\n- proof: human\n'))
  const { errors } = lintContract(loadContract(file))
  t.is(errors.length, 1)
  t.ok(/SET-02 \(Holds under chaos\) from the shared@1 rule set isn't answered/.test(errors[0]))
  fs.appendFileSync(file, '\n## Waivers\n\n- SET-02: nothing here can fail over\n- NOPE-01: no such rule\n')
  const c = loadContract(file)
  const l = lintContract(c)
  t.alike(l.errors, [])
  t.ok(l.warnings.some((w) => /NOPE-01 is waived, but no rule set defines it/.test(w)))
  t.is(c.waivers.get('SET-02'), 'nothing here can fail over')
})

test('an inherit set joins the part, may be waived, not redefined; the waiver keeps its title', async (t) => {
  const root = repo(t, {
    'proof/proof.json': { rulesets: ['rules.md'] },
    'proof/rules.md': REPO,
    'proof/feat/part/proof.json': { command: 'true' },
    'proof/feat/part/contract.md': own('', '- QC-02: this part changes no schema\n')
  })
  const c = loadContract(part(root))
  t.alike(c.rules.map((r) => r.id), ['C-01', 'QC-01'])
  t.is(c.rules[1].inherited, 'repo@1')
  const r = await runner.run(path.dirname(part(root)))
  const waived = r.manifest.rules.find((x) => x.id === 'QC-02')
  t.alike([waived.status, waived.title, waived.reason], ['waived', 'Spec clean', 'this part changes no schema'])
  t.ok(/\| QC-01 \(repo@1\) Lint passes \| ✅ met/.test(r.markdown))
  fs.writeFileSync(part(root), '# Contract: c@0\n\n## Rules\n\n### QC-01: mine\n- proof: human\n')
  t.exception(() => loadContract(part(root)), /QC-01 is a rule of the repo@1 rule set; waive it/)
})

test('an ID defined in two inherit sets is an error', (t) => {
  const root = repo(t, {
    'proof/proof.json': { rulesets: ['a.md', 'b.md'] },
    'proof/a.md': REPO,
    'proof/b.md': REPO.replace('repo@1', 'other@2'),
    'proof/feat/part/contract.md': own()
  })
  t.exception(() => loadContract(part(root)), /QC-01 is defined by both the repo@1 and other@2 rule sets/)
})

test('a part-level "rules" still inherits (back-compat)', (t) => {
  const root = repo(t, { 'proof/feat/part/rules.md': REPO, 'proof/feat/part/proof.json': { rules: 'rules.md' }, 'proof/feat/part/contract.md': own() })
  const c = loadContract(part(root))
  t.alike(c.rules.map((r) => [r.id, r.inherited]), [['C-01', undefined], ['QC-01', 'repo@1'], ['QC-02', 'repo@1']])
})

test('bad entries are refused', (t) => {
  const root = repo(t, { 'proof/proof.json': { rulesets: [{ from: 'set.md', as: 'adopt' }] }, 'proof/feat/part/contract.md': own() })
  t.exception(() => loadContract(part(root)), /"as": "adopt"; use "inherit" or "answer"/)
  fs.writeFileSync(path.join(root, 'proof', 'proof.json'), JSON.stringify({ rulesets: ['missing.md'] }))
  t.exception(() => loadContract(part(root)), /missing\.md doesn't exist/)
  fs.writeFileSync(path.join(root, 'proof', 'proof.json'), JSON.stringify({ rulesets: [{ from: 'file:///x', ref: 'main', path: 'p.md' }] }))
  t.exception(() => loadContract(part(root)), /ref "main"; pin a full 40-character commit sha/)
})

// A local git repo holding a rule set, reached through file://
function gitRepo(t) {
  const dir = tmpdir(t, 'proof-rules-git-')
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

test('a git rule set pinned by sha is fetched once into the cache, then read offline', (t) => {
  const { url, sha } = gitRepo(t)
  const cache = tmpdir(t, 'proof-cache-')
  const root = repo(t, {
    'proof/proof.json': { rulesets: [{ from: url, ref: sha, path: 'p2p.md', as: 'answer' }] },
    'proof/feat/part/contract.md': own('', '- SET-01: none\n- SET-02: none\n')
  })
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: undefined }, () => {
    const c = loadContract(part(root))
    t.alike([...c.rulesets[0].titles.keys()], ['SET-01', 'SET-02'])
    t.alike(lintContract(c).errors, [])
    t.is(fs.readdirSync(path.join(cache, 'proof', 'rulesets')).length, 1)
  })
  // the second time it comes from the cache: offline works
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: '1' }, () => {
    t.is(loadContract(part(root)).rulesets[0].name, 'shared@1')
  })
  // an empty cache offline is an error, not a fetch
  withEnv({ XDG_CACHE_HOME: tmpdir(t, 'proof-cache-'), PROOF_OFFLINE: '1' }, () => {
    t.exception(() => loadContract(part(root)), /isn't cached and PROOF_OFFLINE=1/)
  })
})

// A bare rules repo served through file://, allowing filters and any sha, with a big data
// folder no rule set reads, and a folder of two set files
function bareRules(t) {
  const work = tmpdir(t, 'proof-rules-work-')
  const bare = tmpdir(t, 'proof-rules-bare-')
  const env = Object.assign({}, process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' })
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env }).trim()
  git(work, 'init', '-q')
  fs.writeFileSync(path.join(work, 'p2p.md'), SET)
  fs.mkdirSync(path.join(work, 'sets'))
  fs.writeFileSync(path.join(work, 'sets', 'a.md'), '# Contract: split@1\n\n## Rules\n\n### SP-01: one\n- proof: determinism\n- check: cmd `true`\n')
  fs.writeFileSync(path.join(work, 'sets', 'b.md'), '# Contract: split@1\n\n## Rules\n\n### SP-02: two\n- proof: determinism\n- check: cmd `true`\n')
  fs.writeFileSync(path.join(work, 'sets', 'notes.txt'), 'not a rule set\n')
  fs.mkdirSync(path.join(work, 'data'))
  fs.writeFileSync(path.join(work, 'data', 'big.bin'), Buffer.alloc(256 * 1024, 7))
  git(work, 'add', '.')
  git(work, 'commit', '-qm', 'one')
  const sha = git(work, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(work, 'p2p.md'), SET + '\n### SET-03: Later\n')
  git(work, 'commit', '-qam', 'two')
  execFileSync('git', ['clone', '-q', '--bare', work, bare], { env })
  git(bare, 'config', 'uploadpack.allowFilter', 'true')
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  return { url: 'file://' + bare, sha, blob: (p) => git(bare, 'rev-parse', `${sha}:${p}`) }
}

test('a git rule set fetches only the files it reads, and nothing at all offline', (t) => {
  const { url, sha, blob } = bareRules(t)
  const cache = tmpdir(t, 'proof-cache-')
  const root = repo(t, {
    'proof/proof.json': { rulesets: [{ from: url, ref: sha, path: 'p2p.md', as: 'answer' }] },
    'proof/feat/part/contract.md': own('', '- SET-01: none\n- SET-02: none\n')
  })
  const missing = (dir, oid) => {
    try {
      execFileSync('git', ['-C', dir, 'cat-file', '-e', oid], { env: Object.assign({}, process.env, { GIT_NO_LAZY_FETCH: '1' }), stdio: 'ignore' })
      return false
    } catch {
      return true
    }
  }
  let dir
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: undefined }, () => {
    t.alike([...loadContract(part(root)).rulesets[0].titles.keys()], ['SET-01', 'SET-02'])
    dir = path.join(cache, 'proof', 'rulesets', fs.readdirSync(path.join(cache, 'proof', 'rulesets'))[0])
  })
  t.is(missing(dir, blob('p2p.md')), false, 'the file read is in the cache')
  t.is(missing(dir, blob('data/big.bin')), true, 'the big blob no rule set names was never downloaded')
  t.is(missing(dir, blob('sets/a.md')), true)
  t.is(execFileSync('git', ['-C', dir, 'config', 'remote.origin.partialclonefilter'], { encoding: 'utf8' }).trim(), 'blob:none')

  // every fetch from the remote goes through this upload-pack, which logs it
  const log = path.join(dir, '..', 'fetches.log')
  const hook = path.join(dir, '..', 'upload-pack.sh')
  fs.writeFileSync(hook, `#!/bin/sh\necho fetch >> "${log}"\nexec git-upload-pack "$@"\n`, { mode: 0o755 })
  execFileSync('git', ['-C', dir, 'config', 'remote.origin.uploadpack', hook])
  const fetches = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0)

  // a folder at the same commit: every *.md in it, one set; its blobs fetched lazily
  const folder = { rulesets: [{ from: url, ref: sha, path: 'sets' }] }
  fs.writeFileSync(path.join(root, 'proof', 'proof.json'), JSON.stringify(folder))
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: '1' }, () => {
    t.exception(() => loadContract(part(root)), /sets\/a\.md isn't cached and PROOF_OFFLINE=1/)
  })
  t.is(fetches(), 0, 'offline, not even a lazy blob fetch reaches the remote')
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: undefined }, () => {
    const c = loadContract(part(root))
    t.alike(c.rules.map((r) => [r.id, r.inherited || null]), [['C-01', null], ['SP-01', 'split@1'], ['SP-02', 'split@1']])
  })
  t.ok(fetches() > 0, 'online, the folder files were fetched')
  t.is(missing(dir, blob('data/big.bin')), true, 'still not the big blob')
  const before = fetches()
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: '1' }, () => {
    t.is(loadContract(part(root)).rules.length, 3, 'read from the cache offline')
  })
  t.is(fetches(), before)
})

test('a rule set folder with one ID in two files is an error', (t) => {
  const root = repo(t, {
    'proof/proof.json': { rulesets: ['sets'] },
    'proof/sets/a.md': REPO,
    'proof/sets/b.md': REPO.replace('repo@1', 'repo@1'),
    'proof/feat/part/contract.md': own()
  })
  t.exception(() => loadContract(part(root)), /QC-01 is defined in both .*a\.md and .*b\.md/)
  fs.rmSync(path.join(root, 'proof', 'sets', 'b.md'))
  t.alike(loadContract(part(root)).rules.map((r) => r.id), ['C-01', 'QC-01', 'QC-02'])
})

test('a chaos check needs every scenario to have run under chaos, with faults', (t) => {
  const rule = { id: 'G-1', title: 't', proof: ['determinism'], chaos: true, scenarios: '*' }
  const tr = (scenario, ...types) => ({ scenario, seed: 1, events: types.map((type) => ({ type })) })
  t.is(checkRule(rule, [tr('a')], { allScenarios: ['a'] }).status, 'cant-run')
  t.is(checkRule({ ...rule }, [tr('a'), tr('a~chaos', 'fault.offline'), tr('b')], { allScenarios: ['a', 'b'] }).status, 'fail')
  t.is(checkRule({ ...rule }, [tr('a~chaos', 'x')], { allScenarios: ['a'] }).status, 'fail')
  t.is(checkRule({ ...rule }, [tr('a~chaos', 'fault.offline')], { allScenarios: ['a'] }).status, 'pass')
})

test('a rule on a scenario checks its chaos runs too', (t) => {
  const c = parseContract('# Contract: c@0\n\n## Rules\n\n### C-01: never boom\n- proof: determinism\n- scenario: a\n\n```check\nnever boom {}\n```\n')
  const ev = (type) => ({ seq: 0, actor: 'x', type, data: {} })
  const out = checkRule(c.rules[0], [{ scenario: 'a', seed: 1, events: [ev('ok')] }, { scenario: 'a~chaos', seed: 1, events: [ev('boom')] }], { allScenarios: ['a'] })
  t.is(out.status, 'fail')
  t.is(out.seeds[0].scenario, 'a~chaos')
})

const FULL = `# Contract: shared@2

Rules every part answers in its own words.

## Rules

### SET-01: Bad input is refused

- proof: determinism
- scenario: fuzz

Every route refuses input it can't parse, with an error code, and never crashes.

\`\`\`ruby check
forall api.call {route: $r}:
  never crash.happened
\`\`\`

### SET-02: Holds under chaos

- proof: determinism
- check: chaos
`

test('proof rules: every rule of a set in full, and where each part stands on it', (t) => {
  const root = repo(t, {
    'proof/proof.json': { rulesets: [{ from: 'full.md', as: 'answer' }, 'repo.md'] },
    'proof/full.md': FULL,
    'proof/repo.md': REPO,
    'proof/feat/part/contract.md': own('\n### SET-01: refused\n- proof: human\n', '- SET-02: nothing fails over\n- QC-02: no spec here\n'),
    'proof/feat/other/contract.md': own()
  })
  const parts = [{ name: 'part', dir: path.join(root, 'proof', 'feat', 'part') }, { name: 'other', dir: path.join(root, 'proof', 'feat', 'other') }]
  const r = require('../lib/contract').rulesFor(parts)
  t.alike(r.rulesets.map((s) => [s.name, s.as]), [['shared@2', 'answer'], ['repo@1', 'inherit']])
  const set = r.rulesets[0]
  t.is(set.intro, 'Rules every part answers in its own words.')
  const one = set.rules[0]
  t.is(one.title, 'Bad input is refused')
  t.alike(one.fields, { proof: 'determinism', scenario: 'fuzz' })
  t.is(one.body, "Every route refuses input it can't parse, with an error code, and never crashes.")
  t.is(one.check, 'forall api.call {route: $r}:\n  never crash.happened')
  t.alike(one.parts, { part: 'answered', other: 'not answered' })
  t.alike(set.rules[1].fields, { proof: 'determinism', check: 'chaos' })
  t.alike(set.rules[1].parts, { part: 'waived: nothing fails over', other: 'not answered' })
  t.alike(r.rulesets[1].rules[1].parts, { part: 'waived: no spec here', other: 'inherited' })

  const only = require('../lib/contract').rulesFor(parts, 'QC-01')
  t.alike(only.rulesets.map((s) => s.rules.map((x) => x.id)), [['QC-01']])
  t.exception(() => require('../lib/contract').rulesFor(parts, 'NOPE-01'), /no rule NOPE-01 in the rule sets shared@2, repo@1/)

  // the command line: a feature, and one rule
  const bin = path.join(__dirname, '..', 'bin.js')
  const env = Object.assign({}, process.env, { NO_COLOR: '1' })
  const cli = execFileSync(process.execPath, [bin, '-C', root, 'rules', 'feat', 'SET-01'], { encoding: 'utf8', env })
  t.ok(cli.includes('SET-01: Bad input is refused'))
  t.ok(cli.includes('other: not answered'))
  t.ok(cli.includes('    Every route refuses input'))
  t.ok(cli.includes('    forall api.call {route: $r}:'))
  const json = JSON.parse(execFileSync(process.execPath, [bin, '-C', root, 'rules', 'feat/part', '--json'], { encoding: 'utf8', env }))
  t.is(json.rulesets[0].rules[0].parts.part, 'answered')
})

test('proof rules reads a git set through the cache, and offline from it', (t) => {
  const { url, sha } = gitRepo(t)
  const cache = tmpdir(t, 'proof-cache-')
  const root = repo(t, {
    'proof/proof.json': { rulesets: [{ from: url, ref: sha, path: 'p2p.md', as: 'answer' }] },
    'proof/feat/part/contract.md': own('', '- SET-01: none\n')
  })
  const parts = [{ name: 'part', dir: path.join(root, 'proof', 'feat', 'part') }]
  const { rulesFor } = require('../lib/contract')
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: undefined }, () => {
    t.alike(rulesFor(parts).rulesets[0].rules.map((r) => [r.id, r.parts.part]), [['SET-01', 'waived: none'], ['SET-02', 'not answered']])
  })
  withEnv({ XDG_CACHE_HOME: cache, PROOF_OFFLINE: '1' }, () => {
    t.is(rulesFor(parts).rulesets[0].name, 'shared@1')
  })
  withEnv({ XDG_CACHE_HOME: tmpdir(t, 'proof-cache-'), PROOF_OFFLINE: '1' }, () => {
    t.exception(() => rulesFor(parts), /isn't cached and PROOF_OFFLINE=1/)
  })
})

test('a contract reads the same before and after a markdown formatter (prettier, oxfmt)', (t) => {
  const compact = `# Contract: fmt@1

## Events

| Event | Emitted by | Data |
|---|---|---|
| \`msg.sent\` | phone | \`id\` |
| \`msg.applied\` | mac | \`id\`, \`key\` (volatile) |

## Rules

### FMT-01: Every message is applied once
- proof: determinism
- scenario: sync
- seeds: 5

\`\`\`ruby check
forall msg.sent {id: $id}:
  once msg.applied {id: $id}
\`\`\`

### SET-02: answered elsewhere
- proof: human

## Waivers
- SET-03: no chaos here

## Bugs

| Bug | From | Caught by |
|---|---|---|
| lost | fix 3e1a9c0b72d4 | FMT-01 |
`
  // what prettier and oxfmt leave: blank lines after headings, padded and aligned tables
  const formatted = `# Contract: fmt@1

## Events

| Event         | Emitted by | Data                       |
| ------------- | ---------- | -------------------------- |
| \`msg.sent\`    | phone      | \`id\`                       |
| \`msg.applied\` | mac        | \`id\`, \`key\` (volatile)     |

## Rules

### FMT-01: Every message is applied once

- proof: determinism
- scenario: sync
- seeds: 5

\`\`\`ruby check
forall msg.sent {id: $id}:
  once msg.applied {id: $id}
\`\`\`

### SET-02: answered elsewhere

* proof: human

## Waivers

- SET-03: no chaos here

## Bugs

| Bug  | From             | Caught by |
| :--- | ---------------- | --------- |
| lost | fix 3e1a9c0b72d4 | FMT-01    |
`
  const shape = (c) => ({
    name: c.name,
    events: [...c.events.declared],
    volatile: [...c.events.volatile],
    rules: c.rules.map((r) => ({ id: r.id, title: r.title, fields: r.fields, check: r.check && r.check.source, seeds: r.seeds, gap: r.gap })),
    waivers: [...c.waivers],
    bugs: c.bugs.map((b) => ({ name: b.name, from: b.from, caughtBy: b.caughtBy, problem: b.problem }))
  })
  t.alike(shape(parseContract(formatted, 'formatted.md')), shape(parseContract(compact, 'compact.md')))
  t.is(parseContract(formatted).bugs.length, 1)
  t.alike(parseContract(formatted).rules[0].fields, { proof: 'determinism', scenario: 'sync', seeds: '5' })

  // proof bug add writes its rows in the padded form a formatter keeps
  const dir = tmpdir(t, 'proof-fmt-')
  const file = path.join(dir, 'contract.md')
  fs.writeFileSync(file, '# Contract: fmt@1\n')
  require('../lib/bugs').writeRow(file, { name: 'lost', from: 'fix 3e1a9c0b72d4', caughtBy: ['FMT-01'] })
  t.ok(fs.readFileSync(file, 'utf8').endsWith('## Bugs\n\n| Bug | From | Caught by |\n| --- | --- | --- |\n| lost | fix 3e1a9c0b72d4 | FMT-01 |\n'))
})

test("a part's requirements may live in another repo, pinned: the ACs it covers must be there, the rest are the other parts'", (t) => {
  const dir = tmpdir(t, 'proof-req-git-')
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: Object.assign({}, process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }) }).trim()
  git('init', '-q')
  fs.mkdirSync(path.join(dir, 'proof', 'feat'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'proof', 'feat', 'requirements.md'), '# Feat\n\n- **AC1:** One thing.\n- **AC2:** Another, the other part covers it.\n')
  git('add', '.')
  git('commit', '-qm', 'one')
  const sha = git('rev-parse', 'HEAD')
  const rules = (covers) => '# Contract: c@0\n\n## Rules\n\n### C-01: own\n- proof: determinism\n- covers: ' + covers + '\n- check: cmd `true`\n'
  const at = (covers, requirements) => repo(t, { 'proof/feat/part/proof.json': { requirements }, 'proof/feat/part/contract.md': rules(covers) })
  withEnv({ XDG_CACHE_HOME: tmpdir(t, 'proof-cache-'), PROOF_OFFLINE: undefined }, () => {
    const pinned = { from: 'file://' + dir, ref: sha, path: 'proof/feat/requirements.md' }
    const root = at('AC1', pinned)
    const met = lintContract(loadContract(part(root)))
    t.alike(met.errors, [])
    t.absent(met.warnings.some((w) => /requirements/.test(w)), 'no warning about missing requirements')
    const whole = feature.lintFeature(feature.loadFeature(path.join(root, 'proof', 'feat')))
    t.absent(whole.warnings.some((w) => /requirements/.test(w)), 'nor from the feature its parts pin them for')
    const typo = lintContract(loadContract(part(at('AC1, AC9', pinned))))
    t.alike(typo.errors, [`C-01: covers AC9, which isn't in file://${dir}@${sha.slice(0, 12)}:proof/feat/requirements.md`])
  })
  // a local path, relative to the part's proof.json
  const local = repo(t, { 'proof/feat/part/proof.json': { requirements: '../../../reqs/requirements.md' }, 'proof/feat/part/contract.md': rules('AC3'), 'reqs/requirements.md': '- **AC1:** One.\n' })
  t.alike(lintContract(loadContract(part(local))).errors, [`C-01: covers AC3, which isn't in ${path.join(local, 'reqs', 'requirements.md')}`])
  t.exception(() => loadContract(part(at('AC1', { from: 'file://' + dir, ref: 'main', path: 'x.md' }))), /requirements file:.* has ref "main"; pin a full 40-character commit sha/)
})
