// Workspace packages in scratch checkouts: node_modules entries that are symlinks into the
// repo's own folders must resolve inside the checkout being run, never the original's
const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { variant, modules, loadContract, lintContract } = require('../index')
const { git } = require('./helpers/repo')

const BIN = path.join(__dirname, '..', 'bin.js')

function proof(cwd, args) {
  const env = Object.assign({}, process.env)
  for (const k of ['NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'GIT_DIR', 'GIT_INDEX_FILE']) delete env[k]
  const r = spawnSync(process.execPath, [BIN, '-C', cwd, ...args], { env, encoding: 'utf8' })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr }
}

const CONTRACT = `# Contract: ws@0

## Events

| Event | Emitted by | Data |
| --- | --- | --- |
| \`core.loaded\` | app | \`version\` |

## Rules

### WS-01: The workspace package is this commit's

- proof: determinism
- scenario: load

\`\`\`ruby check
expect core.loaded {version: v2}
\`\`\`
`

// A repo with two workspace packages (core, @app/ui) linked from node_modules the way npm,
// yarn and bun do it, an installed package (left), and a .bin link. Commit 1 has core v1,
// commit 2 core v2.
function workspaceRepo(t, { ignore = '.proof/\nnode_modules/\n' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-ws-')))
  t.teardown(() => fs.rmSync(root, { recursive: true, force: true }))
  const g = (...a) => git(root, ...a)
  g('init', '-q', '-b', 'main')
  g('config', 'user.name', 'proof test')
  g('config', 'user.email', 'test@example.invalid')
  g('config', 'commit.gpgsign', 'false')
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  write('.gitignore', ignore)
  write('package.json', '{ "name": "app", "workspaces": ["packages/*"] }\n')
  write('packages/core/package.json', '{ "name": "core", "main": "index.js" }\n')
  write('packages/core/index.js', "module.exports = 'v1'\n")
  write('packages/core/cli.js', "console.log('cli')\n")
  write('packages/ui/package.json', '{ "name": "@app/ui", "main": "index.js" }\n')
  write('packages/ui/index.js', "module.exports = 'ui1'\n")
  write('proof/ws/contract.md', CONTRACT)
  write('proof/ws/proof.json', '{ "command": "node {scenarios}/{scenario}.js", "cwd": "../.." }\n')
  write('proof/ws/scenarios/load.js', "const s = require(process.env.PROOF_LIB + '/scenario')()\ns.trace.actor('app').emit('core.loaded', { version: require('core') })\ns.close()\n")
  g('add', '-A')
  g('commit', '-q', '-m', 'core v1')
  const v1 = g('rev-parse', 'HEAD').trim()
  write('packages/core/index.js', "module.exports = 'v2'\n")
  write('packages/ui/index.js', "module.exports = 'ui2'\n")
  g('commit', '-q', '-am', 'core v2')
  // node_modules, as an install leaves it
  fs.mkdirSync(path.join(root, 'node_modules', '@app'), { recursive: true })
  fs.mkdirSync(path.join(root, 'node_modules', 'left'))
  fs.writeFileSync(path.join(root, 'node_modules', 'left', 'index.js'), "module.exports = 'left'\n")
  fs.symlinkSync('../packages/core', path.join(root, 'node_modules', 'core'))
  fs.symlinkSync('../../packages/ui', path.join(root, 'node_modules', '@app', 'ui'))
  fs.mkdirSync(path.join(root, 'node_modules', '.bin'))
  fs.symlinkSync('../core/cli.js', path.join(root, 'node_modules', '.bin', 'core-cli'))
  return { root, v1, g }
}

test('a scratch checkout gets its own node_modules: workspace packages point into it', (t) => {
  const { root, v1 } = workspaceRepo(t)
  const w = variant.create(root, { at: v1 })
  let removed = false
  t.teardown(() => removed || variant.remove(w))
  const nm = path.join(w.dir, 'node_modules')
  t.ok(fs.lstatSync(nm).isDirectory() && !fs.lstatSync(nm).isSymbolicLink(), 'node_modules is a real folder')
  t.is(fs.realpathSync(path.join(nm, 'core')), path.join(w.dir, 'packages', 'core'), 'core resolves inside the scratch checkout')
  t.is(fs.realpathSync(path.join(nm, '@app', 'ui')), path.join(w.dir, 'packages', 'ui'), 'so does a scoped workspace package')
  t.is(fs.readFileSync(path.join(nm, 'core', 'index.js'), 'utf8'), "module.exports = 'v1'\n", "and it is that commit's code")
  // cloned where the filesystem can (inside the checkout, the same files), else linked
  const left = fs.realpathSync(path.join(nm, 'left'))
  const original = path.join(root, 'node_modules', 'left')
  t.ok(left === original || (left.startsWith(w.dir) && fs.readFileSync(path.join(left, 'package.json'), 'utf8') === fs.readFileSync(path.join(original, 'package.json'), 'utf8')), 'an installed package is the original: cloned, or linked')
  t.is(fs.realpathSync(path.join(nm, '.bin', 'core-cli')), path.join(w.dir, 'packages', 'core', 'cli.js'), '.bin reaches the checkout too')
  variant.remove(w)
  removed = true
  t.ok(fs.existsSync(path.join(root, 'node_modules', 'left', 'index.js')), 'removing it leaves the original node_modules alone')
  t.ok(fs.lstatSync(path.join(root, 'node_modules', 'core')).isSymbolicLink())
  t.is(fs.readFileSync(path.join(root, 'packages', 'core', 'index.js'), 'utf8'), "module.exports = 'v2'\n")
})

test('run --at imports the workspace package from the old commit, not the checkout', (t) => {
  const { root, v1 } = workspaceRepo(t)
  const now = proof(root, ['run', 'ws', '--json'])
  t.is(now.code, 0, 'met on the code as it is (v2)' + (now.code ? ': ' + now.stdout + now.stderr : ''))
  const at = proof(root, ['run', 'ws', '--at', v1, '--json'])
  const v = JSON.parse(at.stdout).variants[0]
  t.is(v.manifest.rules[0].status, 'fail', 'not met at v1: the scenario loaded v1')
  t.ok(/core\.loaded/.test(JSON.stringify(v.manifest.rules[0])), JSON.stringify(v.manifest.rules[0]))
})

test('a worktree whose node_modules is the main checkout\'s: run and lint warn, variants run their own code', (t) => {
  const { root, v1, g } = workspaceRepo(t)
  const wt = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'proof-wt-'))), 'wt')
  t.teardown(() => fs.rmSync(path.dirname(wt), { recursive: true, force: true }))
  g('worktree', 'add', '-q', '--detach', wt, 'HEAD')
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(wt, 'node_modules'))

  const found = modules.foreign(wt)
  t.alike(found.map((f) => f.name).sort(), ['@app/ui', 'core'], 'both workspace packages resolve into the main checkout')
  t.is(found.find((f) => f.name === 'core').target, path.join(root, 'packages', 'core'))
  t.is(modules.foreign(root).length, 0, 'the main checkout itself is fine')

  const l = lintContract(loadContract(path.join(wt, 'proof', 'ws', 'contract.md')))
  const w = l.warnings.find((x) => x.includes('node_modules/core'))
  t.ok(w, 'lint warns')
  t.ok(w.includes(path.join(root, 'packages', 'core')) && w.includes(wt), 'naming both paths')

  const run = proof(wt, ['run', 'ws'])
  t.ok(/node_modules\/core resolves to/.test(run.stdout), 'proof run warns too')

  // a variant of the worktree: its packages are its own, not the main checkout's
  const v = variant.create(wt, { at: v1 })
  t.teardown(() => variant.remove(v))
  t.is(fs.realpathSync(path.join(v.dir, 'node_modules', 'core')), path.join(v.dir, 'packages', 'core'))
  t.is(modules.foreign(v.dir).length, 0)
})
