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

test('pr: green, from a report for this commit: claims, before, bugs, evidence; the same report, the same block', (t) => {
  const repo = linkingRepo(t)
  t.is(proof(repo.root, ['ci', 'linking']).code, 0)
  const r = proof(repo.root, FROM)
  t.is(r.code, 0, r.stderr)
  const md = r.stdout
  const sha = repo.git('rev-parse', 'HEAD').trim().slice(0, 12)
  t.ok(md.startsWith('<!-- proof:start -->\n## 🧾 Proof  ✅ green at ' + sha + ' · `proof ci --base HEAD~1`\n'))
  t.ok(md.endsWith("Review `linking/contract.md` first: if the rules say the right thing and they're green, the change is proven.\n<!-- proof:end -->\n"))
  t.ok(md.includes('**LINK-02: Every message is applied exactly once, even across a restart**  ✅  \nproven by LINK-02 on sync · 30 runs  \n↳ before this change: ❌ '), 'a new rule: not met before the change')
  t.ok(md.includes('↳ bug put back: lag caught ✅'))
  t.ok(md.includes('proven by LINK-01 on sync · 30 runs  \n↳ before this change: guard held ✅'), 'a guard held')
  t.ok(md.includes('proven by LINK-04 on compat · mixed lane vs HEAD~1 · 10 runs'), 'a mixed lane names its build')
  t.ok(md.includes('<details><summary>Evidence: the trace events each check judged</summary>'))
  t.ok(/\*\*LINK-03\*\*, sync seed 1:\n\n```text\n +\d+ +sim +fault\.restart/.test(md), 'a trace excerpt from the passing run')
  t.absent(md.includes('Not proven'))
  t.is(proof(repo.root, FROM).stdout, md, 'deterministic')
  t.is(proof(repo.root, [...FROM, '--out', 'proof.md']).code, 0)
  t.is(fs.readFileSync(path.join(repo.root, 'proof.md'), 'utf8'), md)
})

test('pr: red puts the failing claim first with its failing line, and exits 1', (t) => {
  const repo = linkingRepo(t)
  repo.git('apply', '--directory=linking', 'linking/bugs/lag.patch')
  repo.git('commit', '-q', '-am', 'The lag bug, back')
  t.is(proof(repo.root, ['ci', 'linking']).code, 1)
  const r = proof(repo.root, FROM)
  t.is(r.code, 1)
  t.ok(/^## 🧾 Proof {2}❌ red at [0-9a-f]{12} \(stopped at after\) · `proof ci --base HEAD~1`$/m.test(r.stdout), r.stdout.split('\n')[1])
  const first = r.stdout.split('\n\n')[1]
  t.ok(first.startsWith('**LINK-02: Every message is applied exactly once, even across a restart**  ❌  \n❌ LINK-02 not met: '), first)
})

test("pr: gaps and rules that can't run are listed plainly as not proven", (t) => {
  const repo = linkingRepo(t)
  addRules(repo, '### LINK-05: The link feels instant\n- proof: human\n\n### LINK-06: Messages are sent\n- proof: determinism\n- scenario: unwritten\n\n```check\nexpect msg.sent\n```\n')
  proof(repo.root, ['ci', 'linking'])
  const md = proof(repo.root, FROM).stdout
  const section = md.split('### ⚠️ Not proven\n\n')[1].split('\n\n')[0].split('\n')
  t.alike(section, ['- ⚠️ **LINK-05** The link feels instant: gap: no check: write one (a ```ruby check``` over trace events, a `check: cmd`, or a check on screenshots/e2e evidence)', "- ⚠️ **LINK-06** Messages are sent: can't run: scenario not run: unwritten"])
  t.ok(md.includes('**LINK-05: The link feels instant**  ⚠️'))
})

test('pr: a feature whose one part only waives: claims per acceptance criterion, waivers in details', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-pr-')))
  t.teardown(() => {
    runner.configure({})
    fs.rmSync(root, { recursive: true, force: true })
  })
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  fs.mkdirSync(path.join(root, '.git'))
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
        targets: [
          {
            target: 'feat',
            runs: [
              { label: 'app', traces: null, manifest: { rules: [{ id: 'APP-01', title: 'Applied once', status: 'pass', runs: 3 }, { id: 'QC-01', title: 'Lint passes', status: 'pass', command: 'true', runs: 1 }] } },
              { label: 'docs', traces: null, manifest: { rules: [{ id: 'QC-01', title: 'Lint passes', status: 'waived', reason: 'no code in this part' }] } }
            ]
          }
        ]
      }
    ]
  }
  const md = pr.render(report, { from: root })
  t.ok(md.includes('**AC1: A sent message arrives once.**  ✅  \nproven by app/APP-01 on sync · 3 runs\n'), 'an AC, proven by its rule')
  t.ok(md.includes('### Also proven\n\n**app/QC-01: Lint passes**  ✅  \nproven by app/QC-01 on `true`\n'))
  t.ok(md.includes('<details><summary>Not proven here: 1 rule waived</summary>\n\n- docs/QC-01 Lint passes: no code in this part\n\n</details>'))
  t.ok(md.includes('Review `proof/feat/app/contract.md`, `proof/feat/docs/contract.md` first'))
  t.ok(md.includes('- app/login@e2e seed 1: start: `proof/feat/app/.proof/lanes/e2e/runs/r/shots/login/1/start.png`'), 'screenshots listed, not linked')
  t.ok(md.includes("_Not shown: the screenshots aren't committed."))
  const linked = pr.render(report, { from: root, images: 'https://example.com/evidence/' })
  t.ok(linked.includes('![app/login@e2e seed 1: start](https://example.com/evidence/proof/feat/app/.proof/lanes/e2e/runs/r/shots/login/1/start.png)'))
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
  t.ok(r.stdout.includes(`> ⚠️ **Stale**: the report is for ${report}, but HEAD is`))
  t.ok(/^! stale: /m.test(r.stderr))
  // running ci itself on a dirty tree is refused too
  fs.appendFileSync(path.join(repo.dir, 'link.js'), '// dirty\n')
  r = proof(repo.root, ['pr', 'linking'])
  t.is(r.code, 2)
  t.ok(/commit them first/.test(r.stderr))
})

test('pr: the block replaces only what is between the markers, or goes after the first section', (t) => {
  const block = '<!-- proof:start -->\nnew\n<!-- proof:end -->\n'
  t.is(pr.replaceBlock('## Summary\nhi\n\n<!-- proof:start -->\nold\n<!-- proof:end -->\n\n## Testing\nran it\n', block), '## Summary\nhi\n\n<!-- proof:start -->\nnew\n<!-- proof:end -->\n\n## Testing\nran it\n')
  t.is(pr.replaceBlock('Intro\n\n## Summary\nhi\n\n## Testing\nran it\n', block), 'Intro\n\n## Summary\nhi\n\n<!-- proof:start -->\nnew\n<!-- proof:end -->\n\n## Testing\nran it\n')
  t.is(pr.replaceBlock('## Summary\nhi\n', block), '## Summary\nhi\n\n<!-- proof:start -->\nnew\n<!-- proof:end -->\n')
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
  t.ok(/^- old$/m.test(r.stdout) && /^\+ ## 🧾 Proof/m.test(r.stdout), 'the diff')
  t.ok(/not written: rerun with --yes/.test(r.stdout))
  t.ok(fs.readFileSync(state, 'utf8').includes('\nold\n'), 'nothing written')
  r = proof(repo.root, [...FROM, '--update', 'acme/app#7', '--yes'], env)
  t.is(r.code, 0, r.stderr)
  const body = fs.readFileSync(state, 'utf8')
  t.ok(body.startsWith('## Summary\nA fix.\n\n<!-- proof:start -->\n## 🧾 Proof  ✅ green'))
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
