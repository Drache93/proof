// proof pr --evidence: the output drawn as a terminal, and screenshots, on a branch of their own
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const evidence = require('../lib/evidence')
const termsvg = require('../lib/termsvg')
const { linkingRepo } = require('./helpers/repo')

const BIN = path.join(__dirname, '..', 'bin.js')

function proof(cwd, args, env = {}) {
  const e = Object.assign({}, process.env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'GIT_DIR', 'GIT_INDEX_FILE', 'GITHUB_STEP_SUMMARY']) delete e[k]
  const r = spawnSync(process.execPath, [BIN, '-C', cwd, ...args], { env: Object.assign(e, env), encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

test('card: ANSI text as a still terminal, colour and spacing kept', (t) => {
  const svg = termsvg.card('\x1b[32m✔\x1b[39m \x1b[1mLINK-01\x1b[22m  met <ok>\n', { title: 'proof ci · abc' })
  t.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve"'), 'spaces are kept')
  t.ok(svg.includes('<tspan fill="#5fd38d">✔</tspan>'))
  t.ok(svg.includes('<tspan font-weight="bold">LINK-01</tspan><tspan>  met &lt;ok&gt;</tspan>'), 'escaped')
  t.ok(svg.includes('>proof ci · abc</text>'))
})

test('githubRepo and url', (t) => {
  t.is(evidence.githubRepo('git@github.com:acme/app.git'), 'acme/app')
  t.is(evidence.githubRepo('https://github.com/acme/app'), 'acme/app')
  t.is(evidence.githubRepo('/some/path'), null)
  t.is(evidence.url('acme/app', 'proof-evidence', 'abc/proof.svg'), 'https://github.com/acme/app/blob/proof-evidence/abc/proof.svg?raw=true')
})

test('pr --evidence: the card goes on its own branch, pushed only with --yes; the checkout is untouched', (t) => {
  const repo = linkingRepo(t)
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-remote-'))
  t.teardown(() => fs.rmSync(remote, { recursive: true, force: true }))
  spawnSync('git', ['init', '-q', '--bare', remote])
  proof(repo.root, ['ci', 'linking'])
  const head = repo.git('rev-parse', 'HEAD').trim()
  const status = repo.git('status', '--porcelain')
  const from = ['pr', '--from', '.proof/ci/report.json', '--evidence', 'proof-evidence', '--remote', remote, '--repo', 'acme/app']
  let r = proof(repo.root, from)
  t.is(r.code, 0, r.stderr)
  const sha = head.slice(0, 12)
  t.ok(r.stdout.startsWith('<!-- proof:start -->\n```diff\n'), 'the text first: it reads everywhere')
  t.ok(r.stdout.includes(`<details><summary>proof's output, as an image</summary>\n\n<a href="https://github.com/acme/app/blob/proof-evidence/${sha}/proof.svg?raw=true"><img src=`), 'the card folded under it')
  t.is(spawnSync('git', ['-C', remote, 'branch', '--list', 'proof-evidence'], { encoding: 'utf8' }).stdout.trim(), '', 'nothing pushed without --yes')
  // --yes goes with --update; a fake gh takes the body
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-gh-'))
  t.teardown(() => fs.rmSync(tools, { recursive: true, force: true }))
  const state = path.join(tools, 'body.md')
  fs.writeFileSync(state, 'Why: a fix.\n')
  const gh = path.join(tools, 'gh')
  fs.writeFileSync(gh, `#!${process.execPath}\nconst fs = require('fs')\nconst a = process.argv.slice(2)\nif (a[1] === 'view') process.stdout.write(JSON.stringify({ body: fs.readFileSync(${JSON.stringify(state)}, 'utf8') }))\nelse if (a[1] === 'edit') fs.copyFileSync(a[a.indexOf('--body-file') + 1], ${JSON.stringify(state)})\n`)
  fs.chmodSync(gh, 0o755)
  r = proof(repo.root, [...from, '--update', 'acme/app#7', '--yes'], { PROOF_GH: gh })
  t.is(r.code, 0, r.stderr)
  t.ok(/pushed the evidence to proof-evidence/.test(r.stdout), r.stdout)
  const files = spawnSync('git', ['-C', remote, 'ls-tree', '-r', '--name-only', 'proof-evidence'], { encoding: 'utf8' }).stdout.trim().split('\n')
  t.alike(files, [`${sha}/proof.svg`])
  const svg = spawnSync('git', ['-C', remote, 'show', `proof-evidence:${sha}/proof.svg`], { encoding: 'utf8' }).stdout
  t.ok(svg.includes('proof ci') && svg.includes('green'), 'the output, drawn')
  t.ok(fs.readFileSync(state, 'utf8').startsWith('<!-- proof:start -->\n```diff\n'), 'the block at the top of the body')
  t.ok(fs.readFileSync(state, 'utf8').endsWith('<!-- proof:end -->\n\nWhy: a fix.\n'), 'the rest kept under it')
  t.is(repo.git('rev-parse', 'HEAD').trim(), head, 'HEAD untouched')
  t.is(repo.git('status', '--porcelain'), status, 'the checkout untouched')
  // the same evidence again: nothing new on the branch
  const before = spawnSync('git', ['-C', remote, 'rev-parse', 'proof-evidence'], { encoding: 'utf8' }).stdout
  fs.writeFileSync(state, 'Why: a fix.\n')
  proof(repo.root, [...from, '--update', 'acme/app#7', '--yes'], { PROOF_GH: gh })
  t.is(spawnSync('git', ['-C', remote, 'rev-parse', 'proof-evidence'], { encoding: 'utf8' }).stdout, before, 'the branch only grows when something changed')
})
