const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { feature, runner } = require('../index')

function contract(name, rules) {
  return `# Contract: ${name}@0\n\n## Events\n\n| Event | Data |\n|---|---|\n| \`a.x\` | |\n\n## Rules\n\n` + rules.join('\n')
}

function rule(id, { covers, relies } = {}) {
  return `### ${id}: r\n- proof: determinism\n${covers ? `- covers: ${covers}\n` : ''}${relies ? `- relies on: ${relies}\n` : ''}- scenario: s\n\n\`\`\`check\nexpect a.x\n\`\`\`\n`
}

function tmpdir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

// Sets an env var for the rest of the test, restoring it afterwards
function setEnv(t, key, value) {
  const before = process.env[key]
  process.env[key] = value
  t.teardown(
    () => {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    },
    { force: true }
  )
}

function make(t, parts, acs = ['AC1', 'AC2']) {
  const dir = tmpdir(t, 'proof-feature-')
  fs.writeFileSync(path.join(dir, 'requirements.md'), acs.map((a) => `- **${a}:** thing`).join('\n'))
  for (const [name, text] of Object.entries(parts)) {
    fs.mkdirSync(path.join(dir, name))
    fs.writeFileSync(path.join(dir, name, 'contract.md'), text)
  }
  return dir
}

test('coverage is counted across parts, and relies on must exist', (t) => {
  const dir = make(t, {
    core: contract('core', [rule('CORE-01', { covers: 'AC1' })]),
    app: contract('app', [rule('APP-01', { covers: 'AC2', relies: 'core/CORE-01' }), rule('APP-02', { relies: 'core/CORE-99, APP-01' })])
  })
  t.is(runner.resolveTarget(dir).kind, 'feature')
  const l = feature.lintFeature(feature.loadFeature(dir))
  t.alike(l.errors, ['app: APP-02 relies on core/CORE-99, which doesn\'t exist'])
  t.alike(
    l.coverage.map((c) => [c.id, c.rules]),
    [
      ['AC1', ['core/CORE-01']],
      ['AC2', ['app/APP-01']]
    ]
  )
})

test('an AC no part covers is an error', (t) => {
  const dir = make(t, { core: contract('core', [rule('CORE-01', { covers: 'AC1' })]) })
  const l = feature.lintFeature(feature.loadFeature(dir))
  t.ok(l.errors.some((e) => /AC2 is not covered/.test(e)))
})

test('a part can be named feature/part, and a feature is not a case', (t) => {
  const dir = make(t, { core: contract('core', [rule('CORE-01', { covers: 'AC1, AC2' })]) })
  setEnv(t, 'PROOF_CASES', path.dirname(dir))
  t.is(runner.resolveCase(path.basename(dir) + '/core'), path.join(dir, 'core'))
  t.exception(() => runner.resolveCase(path.basename(dir)), /is a feature with parts \(core\)/)
})

test('running a feature merges its parts into one manifest', async (t) => {
  const dir = make(t, {
    core: contract('core', [rule('CORE-01', { covers: 'AC1' })]),
    app: contract('app', [rule('APP-01', { covers: 'AC2' })])
  })
  const r = await feature.runFeature(dir)
  t.ok(/\| app\/APP-01 r \| ⛔ can't run \|/.test(r.markdown))
  t.ok(/\| core\/CORE-01 r \| ⛔ can't run \|/.test(r.markdown))
  t.ok(fs.existsSync(path.join(dir, '.proof', 'manifest.md')))
})

test('a feature split across repos is one feature, found through $PROOF_CASES', (t) => {
  const repoA = tmpdir(t, 'proof-repo-a-')
  const repoB = tmpdir(t, 'proof-repo-b-')
  fs.mkdirSync(path.join(repoA, 'feat', 'app'), { recursive: true })
  fs.mkdirSync(path.join(repoB, 'feat', 'core'), { recursive: true })
  fs.writeFileSync(path.join(repoA, 'feat', 'requirements.md'), '- **AC1:** thing\n- **AC2:** other')
  fs.writeFileSync(path.join(repoA, 'feat', 'app', 'contract.md'), contract('app', [rule('APP-01', { covers: 'AC2', relies: 'core/CORE-01' })]))
  fs.writeFileSync(path.join(repoB, 'feat', 'core', 'contract.md'), contract('core', [rule('CORE-01', { covers: 'AC1' })]))
  setEnv(t, 'PROOF_CASES', [repoB, repoA].join(path.delimiter))
  const target = runner.resolveTarget('feat')
  t.is(target.kind, 'feature')
  // the home is where requirements.md is, even when another root comes first
  t.is(target.dir, path.join(repoA, 'feat'))
  const f = feature.loadFeature(target.dirs)
  t.alike(f.parts.map((p) => p.name), ['app', 'core'])
  const l = feature.lintFeature(f)
  t.alike(l.errors, [])
  t.is(runner.resolveTarget('feat/core').dir, path.join(repoB, 'feat', 'core'))
  const listed = runner.listCases().find((c) => c.name === 'feat')
  t.alike(listed.parts.map((p) => p.name).sort(), ['feat/app', 'feat/core'])
})
