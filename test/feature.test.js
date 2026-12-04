const test = require('node:test')
const assert = require('node:assert')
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

function make(parts, acs = ['AC1', 'AC2']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-feature-'))
  fs.writeFileSync(path.join(dir, 'requirements.md'), acs.map((a) => `- **${a}:** thing`).join('\n'))
  for (const [name, text] of Object.entries(parts)) {
    fs.mkdirSync(path.join(dir, name))
    fs.writeFileSync(path.join(dir, name, 'contract.md'), text)
  }
  return dir
}

test('coverage is counted across parts, and relies on must exist', () => {
  const dir = make({
    core: contract('core', [rule('CORE-01', { covers: 'AC1' })]),
    app: contract('app', [rule('APP-01', { covers: 'AC2', relies: 'core/CORE-01' }), rule('APP-02', { relies: 'core/CORE-99, APP-01' })])
  })
  assert.strictEqual(runner.resolveTarget(dir).kind, 'feature')
  const l = feature.lintFeature(feature.loadFeature(dir))
  assert.deepStrictEqual(l.errors, ['app: APP-02 relies on core/CORE-99, which doesn\'t exist'])
  assert.deepStrictEqual(
    l.coverage.map((c) => [c.id, c.rules]),
    [
      ['AC1', ['core/CORE-01']],
      ['AC2', ['app/APP-01']]
    ]
  )
})

test('an AC no part covers is an error', () => {
  const dir = make({ core: contract('core', [rule('CORE-01', { covers: 'AC1' })]) })
  const l = feature.lintFeature(feature.loadFeature(dir))
  assert.ok(l.errors.some((e) => /AC2 is not covered/.test(e)))
})

test('a part can be named feature/part, and a feature is not a case', () => {
  const dir = make({ core: contract('core', [rule('CORE-01', { covers: 'AC1, AC2' })]) })
  process.env.PROOF_CASES = path.dirname(dir)
  try {
    assert.strictEqual(runner.resolveCase(path.basename(dir) + '/core'), path.join(dir, 'core'))
    assert.throws(() => runner.resolveCase(path.basename(dir)), /is a feature with parts \(core\)/)
  } finally {
    delete process.env.PROOF_CASES
  }
})

test('running a feature merges its parts into one manifest', async () => {
  const dir = make({
    core: contract('core', [rule('CORE-01', { covers: 'AC1' })]),
    app: contract('app', [rule('APP-01', { covers: 'AC2' })])
  })
  const r = await feature.runFeature(dir)
  assert.match(r.markdown, /\| app\/APP-01 r \| ⛔ can't run \|/)
  assert.match(r.markdown, /\| core\/CORE-01 r \| ⛔ can't run \|/)
  assert.ok(fs.existsSync(path.join(dir, '.proof', 'manifest.md')))
})

test('a feature split across repos is one feature, found through $PROOF_CASES', () => {
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-repo-a-'))
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-repo-b-'))
  fs.mkdirSync(path.join(repoA, 'feat', 'app'), { recursive: true })
  fs.mkdirSync(path.join(repoB, 'feat', 'core'), { recursive: true })
  fs.writeFileSync(path.join(repoA, 'feat', 'requirements.md'), '- **AC1:** thing\n- **AC2:** other')
  fs.writeFileSync(path.join(repoA, 'feat', 'app', 'contract.md'), contract('app', [rule('APP-01', { covers: 'AC2', relies: 'core/CORE-01' })]))
  fs.writeFileSync(path.join(repoB, 'feat', 'core', 'contract.md'), contract('core', [rule('CORE-01', { covers: 'AC1' })]))
  const before = process.env.PROOF_CASES
  process.env.PROOF_CASES = [repoB, repoA].join(path.delimiter)
  try {
    const t = runner.resolveTarget('feat')
    assert.strictEqual(t.kind, 'feature')
    // the home is where requirements.md is, even when another root comes first
    assert.strictEqual(t.dir, path.join(repoA, 'feat'))
    const f = feature.loadFeature(t.dirs)
    assert.deepStrictEqual(f.parts.map((p) => p.name), ['app', 'core'])
    const l = feature.lintFeature(f)
    assert.deepStrictEqual(l.errors, [])
    assert.strictEqual(runner.resolveTarget('feat/core').dir, path.join(repoB, 'feat', 'core'))
    const listed = runner.listCases().find((c) => c.name === 'feat')
    assert.deepStrictEqual(listed.parts.map((p) => p.name).sort(), ['feat/app', 'feat/core'])
  } finally {
    if (before === undefined) delete process.env.PROOF_CASES
    else process.env.PROOF_CASES = before
  }
})
