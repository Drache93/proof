# proof

Executable contracts. A feature's contract is a markdown file of numbered rules; each rule has a small check that runs against event traces from seeded scenario runs. `proof run` turns that into an evidence manifest for the PR: met, not met (with the failing seed and event), unproven, can't run, or human.

![A terminal session: proof lint, proof run with every rule met, then a bug put back and caught, and the manifest a PR carries](docs/demo.svg)

It's the sibling to [bugbear](https://github.com/Drache93/bugbear): proof says *what broke*, bugbear shows *why*.

proof is a generic tool: it ships no rules and no project data. A repo keeps its contracts under `proof/<feature>/<part>/`, beside the code they prove, and its `proof/proof.json` lists the rule sets it holds itself to.

- [docs/spec.md](docs/spec.md): trace format, check language, rule sets, results, CLI and MCP
- [examples/linking](examples/linking): a toy phone-to-mac link with the shape of two real linking bugs, to see it work

## Try it

`bin.js` is linked as `proof` (`ln -s /path/to/proof/bin.js ~/.local/bin/proof`). A case is a folder with `contract.md`, or just its name: cases are found in `$PROOF_CASES` (colon-separated), `./proof` and `./cases`. A feature split across repos (the same feature folder in several of those roots) is one feature.

```sh
proof cases                                  # every case and its last result
proof lint my-feature                        # check a feature before code: AC coverage across parts, rule sets, links, events, syntax
proof run my-feature                         # run every part's scenarios, one manifest
proof run my-feature/core                    # just one part

proof run examples/linking                   # the toy: all met, saved as the baseline
LINK_BUG=lag proof run examples/linking      # LINK-02 not met: seed, clause and event
proof replay examples/linking sync 1 --times 5
proof step <trace> 8                         # the events around the failure
proof run examples/linking --rule LINK-02 --json   # machine-readable, never coloured
proof --help                                 # every command; proof <command> --help for its flags
node scripts/demo.js                         # re-record docs/demo.svg from the real CLI
npm test                                     # the tests, under brittle (brittle-node test/*.test.js)
```

Output on a terminal is coloured (✔ met, ✘ not met, ? unproven, ⊘ can't run, ◉ human, – waived), with a live progress line while scenarios run. `NO_COLOR` turns colour off, `FORCE_COLOR=1` forces it on; piped output keeps the symbols without colour. Its one dependency is the command line parser, [paparam](https://github.com/holepunchto/paparam) (`npm install`); the tests use [brittle](https://github.com/holepunchto/brittle), a dev dependency.

## Rule sets

Rules shared across features live in rule sets: markdown files of rules, in the repo or in a rules repo pinned by commit. `proof/proof.json`:

```json
{
  "rulesets": [
    { "from": "rules.md" },
    { "from": "https://example.com/team/proof-rules.git", "ref": "<40-hex sha>", "path": "p2p.md", "as": "answer" }
  ]
}
```

An `inherit` set's rules (the default) join every part. An `answer` set's rules must each be answered by a part's own rule with the same ID, or waived under `## Waivers` with a reason. See [docs/spec.md](docs/spec.md#rule-sets).

## Writing a contract

The `proof-contract` skill in [skills/proof-contract](skills/proof-contract/SKILL.md) walks an agent from requirements to a reviewed contract. Install it with `ln -s /path/to/proof/skills/proof-contract ~/.claude/skills/`.

## Emitting events

```js
const trace = require('proof/trace')   // no dependencies, no I/O, works on Bare and Node
trace.attach((line) => sink.write(line + '\n'))
const ref = trace.actor('phone').emit('msg.sent', { id })
trace.actor('mac').emit('msg.applied', { id }, { cause: ref })
```

## MCP

```sh
claude mcp add proof -- node /path/to/proof/bin.js mcp
```

Tools: `proof_cases`, `proof_run`, `proof_check`, `proof_replay`, `proof_step`, `proof_events`, `proof_diff`, `proof_lint`.

## Status and disclaimer

proof is experimental: its commands, contract syntax and trace format may change without notice. It is a personal project, not affiliated with or endorsed by any employer or company.

proof runs the scenario and check commands your contracts and configs name, with your permissions, so only point it at repos you trust. It reads the traces and repos you give it, and fetches a rule set from a git URL only when that rule set is pinned to a commit hash; `PROOF_OFFLINE=1` stops it fetching at all. It sends nothing anywhere else.

A met rule is evidence that the rule held in the runs proof made, not a guarantee that the code is correct. Review what the rules say, and what they don't.

## License

Apache-2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). Provided "as is", without warranties or conditions of any kind.
