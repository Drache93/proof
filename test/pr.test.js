// proof pr: the PR's proof block, from a ci report for the current commit
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { runner, pr } = require('../index')
const { linkingRepo } = require('./helpers/repo')
const { session } = require('./helpers/mcp')

const BIN = path.join(__dirname, '..', 'bin.js')

function proof(cwd, args, env = {}) {
  const e = Object.assign({}, process.env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'GIT_DIR', 'GIT_INDEX_FILE', 'GITHUB_STEP_SUMMARY']) delete e[k]
  const r = spawnSync(process.execPath, [BIN, '-C', cwd, ...args], { env: Object.assign(e, env), encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

const FROM = ['pr', '--from', '.proof/ci/report.json']

function addRules(repo, rules) {
  const file = path.join(repo.dir, 'contract.md')
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('## Bugs', rules + '\n## Bugs'))
  repo.git('commit', '-q', '-am', 'More rules')
}

test("pr: green, from a report for this commit: proof's output as it prints it, then why new rules failed; the same report, the same block", (t) => {
  const repo = linkingRepo(t)
  t.is(proof(repo.root, ['ci', 'linking']).code, 0)
  const r = proof(repo.root, FROM)
  t.is(r.code, 0, r.stderr)
  const md = r.stdout
  t.ok(md.startsWith('<!-- proof:start -->\n```diff\n  proof ci  pr · 1 target · lint → after → before (HEAD~1) → bugs → mixed'), 'opens with proof ci as it prints')
  t.ok(md.includes('\n+   ✔ LINK-02  Every message is applied exactly once, even across a restart\n'), 'met lines are green')
  t.ok(md.includes('\n+              now     ✔ met · scenario sync · 30 runs\n-              before  ✘ not met · sync seed 1: line 41 `once msg.applied {id: $id}`: 2 matching, expected == 1,\n'), 'how it is met now, and why it failed before')
  t.ok(md.includes('               bug     catches lag (bugs/lag.patch): put back, this rule fails\n'), 'the bugs it catches')
  t.ok(md.includes('+              before  ✔ met · guard: dropped connections were handled'), 'a guard')
  t.ok(md.includes('+              now     ✔ met · mixed lane · scenario compat · 10 runs\n'), 'a lane')
  t.ok(md.includes('\n+ ✔ green: 5 stages, 1 target, nothing failed'))
  t.absent(md.includes('Why LINK-02'), 'before is in the output, once')
  t.ok(/\*\*LINK-03\*\*, sync seed 1:\n\n```text\n +\d+ +sim +fault\.restart/.test(md), 'a trace excerpt from the passing run')
  t.ok(/<sub>Rules: <code>linking\/contract\.md<\/code> · rerun: <code>proof ci linking --base HEAD~1<\/code> · proof [\d.]+<\/sub>\n<!-- proof:end -->\n$/.test(md))
  t.is(proof(repo.root, FROM).stdout, md, 'deterministic')
  t.is(proof(repo.root, [...FROM, '--out', 'proof.md']).code, 0)
  t.is(fs.readFileSync(path.join(repo.root, 'proof.md'), 'utf8'), md)
})

test('pr: red shows the failing rule red, says why it fails, and exits 1', (t) => {
  const repo = linkingRepo(t)
  repo.git('apply', '--directory=linking', 'linking/bugs/lag.patch')
  repo.git('commit', '-q', '-am', 'The lag bug, back')
  t.is(proof(repo.root, ['ci', 'linking']).code, 1)
  const r = proof(repo.root, FROM)
  t.is(r.code, 1)
  t.ok(r.stdout.includes('\n-   ✘ LINK-02  Every message is applied exactly once, even across a restart\n'), 'not met lines are red')
  t.ok(/\n- ✘ red: \d+ problems? at after/.test(r.stdout))
  t.ok(r.stdout.includes('-   ✘ LINK-02  Every message is applied exactly once, even across a restart\n-              now     ✘ not met · sync seed 1: line 41 `once msg.applied {id: $id}`'), 'why it fails, under it')
})

test("pr: gaps and rules that can't run show as proof prints them", (t) => {
  const repo = linkingRepo(t)
  addRules(repo, '### LINK-05: The link feels instant\n- proof: human\n\n### LINK-06: Messages are sent\n- proof: determinism\n- scenario: unwritten\n\n```check\nexpect msg.sent\n```\n')
  proof(repo.root, ['ci', 'linking'])
  const md = proof(repo.root, FROM).stdout
  t.ok(md.includes('\n-   ○ LINK-05  The link feels instant\n'), 'a gap is red')
  t.ok(md.includes("\n    ⊘ LINK-06  Messages are sent\n"), "can't run is plain")
})

test('pr: a feature: contracts linked at the commit, screenshots inline when hosted', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-pr-')))
  t.teardown(() => {
    runner.configure({})
    fs.rmSync(root, { recursive: true, force: true })
  })
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  spawnSync('git', ['init', '-q', root])
  write('proof/proof.json', JSON.stringify({ rulesets: ['rules.md'] }))
  write('proof/rules.md', '# Contract: repo@1\n\n## Rules\n\n### QC-01: Lint passes\n\n- proof: determinism\n- check: cmd `true`\n')
  write('proof/feat/requirements.md', '# Feat\n\n**AC1:** A sent message arrives once.\n')
  write('proof/feat/app/contract.md', '# Contract: app@0\n\n## Rules\n\n### APP-01: Applied once\n\n- proof: determinism\n- covers: AC1\n- scenario: sync\n\n```check\nexpect msg.applied\n```\n')
  write('proof/feat/docs/contract.md', '# Contract: docs@0\n\n## Waivers\n\n- QC-01: no code in this part\n')
  runner.configure({ cwd: root })
  const report = {
    proof: '0.1.0',
    profile: 'pr',
    commit: 'a'.repeat(40),
    base: 'origin/main',
    ok: true,
    targets: ['feat'],
    shots: [{ target: 'feat', part: 'app', lane: 'e2e', scenario: 'login', seed: 1, name: 'start', file: path.join(root, 'proof/feat/app/.proof/lanes/e2e/runs/r/shots/login/1/start.png') }],
    stages: [
      {
        name: 'after',
        kind: 'after',
        status: 'passed',
        targets: [
          {
            target: 'feat',
            counts: { pass: 2, waived: 1 },
            runs: [
              { label: 'app', traces: null, manifest: { contract: 'app@0', runs: 3, rules: [{ id: 'APP-01', title: 'Applied once', status: 'pass', runs: 3 }, { id: 'QC-01', title: 'Lint passes', status: 'pass', command: 'true', runs: 1, inherited: 'repo@1' }] } },
              { label: 'docs', traces: null, manifest: { contract: 'docs@0', runs: 0, rules: [{ id: 'QC-01', title: 'Lint passes', status: 'waived', reason: 'no code in this part' }] } }
            ]
          }
        ]
      }
    ]
  }
  const md = pr.render(report, { from: root })
  t.ok(md.includes('+   ✔ APP-01  Applied once\n+             now     ✔ met · scenario sync · 3 runs\n'), 'each part as proof prints it, with how')
  t.ok(md.includes('    inherit · repo@1\n+   ✔ QC-01   Lint passes\n+             now     ✔ met · cmd true\n'))
  t.ok(md.includes('    – QC-01  Lint passes\n             waived  no code in this part'), 'a waiver and why')
  t.ok(md.includes('<sub>Rules: <code>proof/feat/app/contract.md</code>, <code>proof/feat/docs/contract.md</code>'))
  t.ok(md.includes('- app/login@e2e seed 1: start: `proof/feat/app/.proof/lanes/e2e/runs/r/shots/login/1/start.png`'), 'screenshots listed, not linked')
  t.ok(md.includes("_Not shown: the screenshots aren't hosted."))
  const linked = pr.render(report, { from: root, images: 'https://example.com/evidence/' })
  t.ok(linked.includes('<img src="https://example.com/evidence/proof/feat/app/.proof/lanes/e2e/runs/r/shots/login/1/start.png" alt="app/login@e2e seed 1: start" width="420">'))
  const repoLinked = pr.render(report, { from: root, repo: 'acme/app' })
  t.ok(repoLinked.includes('<a href="https://github.com/acme/app/blob/' + 'a'.repeat(40) + '/proof/feat/app/contract.md"><code>proof/feat/app/contract.md</code></a>'), 'contracts link to the commit')
  const carded = pr.render(report, { from: root, card: 'https://example.com/card.svg' })
  t.ok(carded.startsWith('<!-- proof:start -->\n```diff\n'), 'the output as text first: it reads everywhere')
  t.ok(carded.includes('<details><summary>proof\'s output, as an image</summary>\n\n<a href="https://example.com/card.svg"><img src="https://example.com/card.svg" alt="✔ green: 1 stage, 1 target, nothing failed" width="100%"></a>\n'), 'and as an image, folded')
  t.is(pr.render(report, { from: root }), md, 'deterministic')
})

test('pr: a report for another commit, or a dirty tree, is refused; --stale-ok says so', (t) => {
  const repo = linkingRepo(t)
  proof(repo.root, ['ci', 'linking'])
  const report = repo.git('rev-parse', 'HEAD').trim().slice(0, 12)
  fs.appendFileSync(path.join(repo.dir, 'link.js'), '// later\n')
  let r = proof(repo.root, FROM)
  t.is(r.code, 2)
  t.ok(/the tree has uncommitted changes \(linking\/link\.js\)/.test(r.stderr), r.stderr)
  repo.git('commit', '-q', '-am', 'Later')
  r = proof(repo.root, FROM)
  t.is(r.code, 2)
  t.ok(new RegExp(`the report is for ${report}, but HEAD is [0-9a-f]{12}: rerun proof ci \\(or give --stale-ok`).test(r.stderr), r.stderr)
  r = proof(repo.root, [...FROM, '--stale-ok'])
  t.is(r.code, 0)
  t.ok(r.stdout.includes(`> [!WARNING]\n> **Stale**: the report is for ${report}, but HEAD is`))
  t.ok(/^! stale: /m.test(r.stderr))
  // running ci itself on a dirty tree is refused too
  fs.appendFileSync(path.join(repo.dir, 'link.js'), '// dirty\n')
  r = proof(repo.root, ['pr', 'linking'])
  t.is(r.code, 2)
  t.ok(/commit them first/.test(r.stderr))
})

test('pr: the block replaces only what is between the markers, or goes at the top', (t) => {
  const block = '<!-- proof:start -->\nnew\n<!-- proof:end -->\n'
  t.is(pr.replaceBlock('## Summary\nhi\n\n<!-- proof:start -->\nold\n<!-- proof:end -->\n\n## Testing\nran it\n', block), '## Summary\nhi\n\n<!-- proof:start -->\nnew\n<!-- proof:end -->\n\n## Testing\nran it\n')
  t.is(pr.replaceBlock('Intro\n\n## Summary\nhi\n', block), '<!-- proof:start -->\nnew\n<!-- proof:end -->\n\nIntro\n\n## Summary\nhi\n')
  t.is(pr.replaceBlock('', block), '<!-- proof:start -->\nnew\n<!-- proof:end -->\n')
})

test('pr --update: prints the diff, writes the PR body with gh only with --yes', (t) => {
  const repo = linkingRepo(t)
  proof(repo.root, ['ci', 'linking'])
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-gh-'))
  t.teardown(() => fs.rmSync(tools, { recursive: true, force: true }))
  const state = path.join(tools, 'body.md')
  const log = path.join(tools, 'calls')
  fs.writeFileSync(state, '## Summary\nA fix.\n\n<!-- proof:start -->\nold\n<!-- proof:end -->\n\n## Notes\nby hand\n')
  const gh = path.join(tools, 'gh')
  fs.writeFileSync(gh, `#!${process.execPath}\nconst fs = require('fs')\nconst a = process.argv.slice(2)\nfs.appendFileSync(${JSON.stringify(log)}, a.join(' ') + '\\n')\nif (a[1] === 'view') process.stdout.write(JSON.stringify({ body: fs.readFileSync(${JSON.stringify(state)}, 'utf8') }))\nelse if (a[1] === 'edit') fs.copyFileSync(a[a.indexOf('--body-file') + 1], ${JSON.stringify(state)})\n`)
  fs.chmodSync(gh, 0o755)
  const env = { PROOF_GH: gh }
  let r = proof(repo.root, [...FROM, '--update', 'acme/app#7'], env)
  t.is(r.code, 0, r.stderr)
  t.ok(/^- old$/m.test(r.stdout) && /^\+ ```diff$/m.test(r.stdout), 'the diff')
  t.ok(/not written: rerun with --yes/.test(r.stdout))
  t.ok(fs.readFileSync(state, 'utf8').includes('\nold\n'), 'nothing written')
  r = proof(repo.root, [...FROM, '--update', 'acme/app#7', '--yes'], env)
  t.is(r.code, 0, r.stderr)
  const body = fs.readFileSync(state, 'utf8')
  t.ok(body.startsWith('## Summary\nA fix.\n\n<!-- proof:start -->\n```diff\n  proof ci'))
  t.ok(body.endsWith('<!-- proof:end -->\n\n## Notes\nby hand\n'), 'the rest of the body is untouched')
  t.ok(fs.readFileSync(log, 'utf8').includes('pr edit 7 --repo acme/app --body-file '))
  r = proof(repo.root, [...FROM, '--update', 'acme/app#7', '--yes'], env)
  t.ok(/already up to date/.test(r.stdout), 'the same report again changes nothing')
  t.is(proof(repo.root, [...FROM, '--update', 'nope']).code, 2)
})

test('mcp: proof_pr returns the markdown and never updates a PR', async (t) => {
  const repo = linkingRepo(t)
  proof(repo.root, ['ci', 'linking'])
  const s = session()
  t.teardown(() => s.close(), { force: true })
  const init = await s.call('initialize', { protocolVersion: '2025-06-18' })
  t.ok(/proof_pr/.test(init.result.instructions))
  const tool = (await s.call('tools/list', {})).result.tools.find((x) => x.name === 'proof_pr')
  t.absent('update' in tool.inputSchema.properties)
  t.ok(/Show the markdown to the user/.test(tool.description))
  const out = await s.tool('proof_pr', { cwd: repo.root, from: '.proof/ci/report.json' })
  t.is(out.markdown, proof(repo.root, FROM).stdout)
  t.is(out.ok, true)
  t.is(out.stale, null)
})

test('story: a why that stopped several rules before the change is said once, and each rule points to it', (t) => {
  const plain = { columns: 120, bold: (x) => x, dim: (x) => x, red: (x) => x, green: (x) => x, yellow: (x) => x, grey: (x) => x, teal: (x) => x, status: () => '✔', counts: () => '' }
  const T = require('../lib/term').term(plain)
  const rule = (id) => ({ id, title: id + ' title', status: 'pass', runs: 1, scenarios: ['a'] })
  const why = 'SyntaxError: Export named x not found'
  const report = {
    targets: ['f'],
    stages: [
      { kind: 'after', targets: [{ target: 'f', runs: [{ label: null, manifest: { contract: 'f@0', rules: [rule('R-01'), rule('R-02'), rule('R-03')] } }] }] },
      { kind: 'lane', name: 'e2e', targets: [{ target: 'f', runs: [{ label: null, manifest: { contract: 'f@0', rules: [rule('R-01')] } }] }] },
      {
        kind: 'before',
        targets: [{
          target: 'f',
          before: {
            ref: 'main',
            rules: [
              { id: 'R-01', verdict: 'new', before: 'fail', evidence: `1 failing: a seed 1: ${why}` },
              { id: 'R-01', lane: 'e2e', verdict: 'new', before: 'fail', evidence: '1 failing: b@e2e seed 1: no row for B' },
              { id: 'R-02', verdict: 'new', before: 'fail', evidence: `1 failing: c seed 2: ${why}` },
              { id: 'R-03', verdict: 'new', before: 'fail', evidence: '1 failing: a seed 1: only this one' }
            ]
          }
        }]
      }
    ]
  }
  const out = T.story(report)
  t.is(out.split(why).length - 1, 1, 'the shared why once')
  t.ok(out.includes('before the change, at main: what stopped more than one rule\n  ①  ' + why))
  t.ok(/R-01[^\n]*\n(?:.*\n)*?\s+before\s+✘ not met · after: ① in a; e2e: b seed 1: no row for B\n/.test(out), out)
  t.ok(/before\s+✘ not met · ① in c\n/.test(out))
  t.ok(/before\s+✘ not met · a seed 1: only this one\n/.test(out), 'a why only one rule had stays with it')
})

test('the text block: met lines green, not met red, before the change too; wrapped lines keep their colour', (t) => {
  const { diffBlock } = require('../lib/pr')
  const text = [
    '  ✔ APP-02  The picker lists every device',
    '            now     ✔ met · scenario picker-rows · 3 runs',
    '            before  ✘ not met · ① in picker-rows; e2e: B\'s row',
    '                    can\'t be picked',
    '            shots   none · no picture',
    '  ✔ QA-03   Commits read as a person\'s',
    '            before  ✔ met · a standing rule, held on every change',
    '  ①  SyntaxError: Export named x not found'
  ].join('\n')
  const lines = diffBlock(text).slice(1, -1).map((l) => l.slice(0, 2))
  t.alike(lines, ['+ ', '+ ', '- ', '- ', '  ', '+ ', '+ ', '- '])
})
