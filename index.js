const lang = require('./lib/lang')
const { evaluate } = require('./lib/evaluate')
const contract = require('./lib/contract')
const { parseContract, loadContract, lintContract } = contract
const { checkRule } = require('./lib/check')
const traces = require('./lib/traces')
const runner = require('./lib/runner')
const manifest = require('./lib/manifest')
const feature = require('./lib/feature')
const variant = require('./lib/variant')
const bugs = require('./lib/bugs')
const config = require('./lib/config')
const lanes = require('./lib/lanes')
const ci = require('./lib/ci')
const modules = require('./lib/modules')
const pr = require('./lib/pr')

// Check one rule's source (or a parsed rule) against one trace's events
function check(source, events, opts) {
  return evaluate(typeof source === 'string' ? lang.parse(source) : source, events, opts)
}

module.exports = { lang, check, evaluate, parseContract, loadContract, lintContract, checkRule, traces, runner, manifest, feature, variant, bugs, config, lanes, ci, modules, contract, pr }
