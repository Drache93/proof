# proof: spec v0 (draft for review)

`proof` turns a feature's contract into checks an agent can run. It's the sibling to bugbear: bugbear answers *why did this happen*; proof answers *does this rule hold, and what's the evidence*. Both are built the same way: a small library, a command line, and an MCP server whose instructions tell agents when to reach for it.

proof ships no rules and no project data. A repo keeps its contracts beside the code they prove, under `proof/<feature>/<part>/`, and points at the rule sets it holds itself to (see [Rule sets](#rule-sets)).

## Pieces

| Piece | What it is | Who depends on it |
|---|---|---|
| `proof/trace` | An event emitter, a few dozen lines with no dependencies. Off by default, and close to free when off. | The code under test and the scenarios |
| `proof` | The checker: reads traces, runs rules, diffs, writes manifests. Command line and MCP. | Agents, CI and developers. The app never depends on it. |
| bugbear | Unchanged. Its logs carry the trace position when one exists, so a probe line can be lined up with a trace step. | Developers and agents while debugging |

## 1. Events

### Emitting

```js
const trace = require('proof/trace')
const t = trace.actor('laptop')        // a logical name for this device or process
t.emit('run.claimed', { chat, run })   // does nothing unless a sink is attached
```

- **Sinks are injected, never opened by the module.** `trace.attach(write)` receives one encoded line per event. The app wires a file sink in debug builds, and the scenario runner wires an in-memory one. The module never touches the file system, so it runs unchanged on Bare and Node.
- **Events are permanent instrumentation**, unlike bugbear probes. They're named in the contract and reviewed like an API. Renaming one is a contract change.
- **Event names are `area.verb` in the past tense** (`run.queued`, `device.offline`), because an event records something that already happened.

### Format (trace v1)

A trace is NDJSON, one event per line:

```json
{"v":1,"seq":12,"actor":"laptop","lseq":4,"type":"run.claimed","data":{"chat":"c1","run":"r7"},"cause":[["phone",9]],"at":1733230000123}
```

| Field | Meaning | In the hash |
|---|---|---|
| `v` | Format version | yes |
| `seq` | Position in this file. In a simulation it's the true global order; in a real run it's only the order lines were merged in | strict hash only |
| `actor` | Logical device or process name. A real run maps real device ids onto the contract's actor names (`phone`, `laptop`, …) | yes |
| `lseq` | Position within the actor. This order is always meaningful | yes |
| `type` | Event name, declared in the contract's event catalogue | yes |
| `data` | Plain JSON values. Fields the catalogue marks `volatile` (keys, ids that aren't seeded yet) are left out of the hash | yes, minus volatile fields |
| `cause` | Optional `[actor, lseq]` links: "this happened because of that one" (a message was received, a replicated entry was applied) | no, but used for ordering |
| `at` | Milliseconds: virtual in a simulation, wall clock in a real run | no |

JSON is used rather than compact-encoding while the event types are still settling. The hash runs over a canonical form instead: keys sorted, no whitespace, volatile fields removed. Moving the bytes to compact-encoding later changes the file format, not the hash rules.

### Two hashes

- **Strict hash:** SHA-256 over every hashed event in `seq` order. "Same seed, same hash" is checked with this, and it only means something for simulated runs.
- **Causal hash:** a SHA-256 per actor over that actor's events in `lseq` order, then a SHA-256 over those hashes sorted by actor name. Interleaving across devices doesn't change it, so it can be compared between a real run and a simulated one.

## 2. Ordering

"A before B" means:
- **Simulated run (`mode: strict`):** A has a lower `seq`.
- **Real run (`mode: causal`):** A happens-before B, meaning the same actor with a lower `lseq`, or B reachable from A through `cause` links and actor order.

When two events in a real run aren't causally related, an ordering clause on them comes back **unproven**, never pass and never fail. That honest middle result is what keeps real-run evidence from looking stronger than it is.

## 3. Rules

A contract is a markdown file. Each rule is an `###` heading followed by fields and, for rules that can be checked mechanically, a `check` block:

````markdown
### JOB-07: A job sent to an offline device waits, then runs there
- proof: internals, determinism
- applies: a job whose target device is offline when it is sent
- scenario: offline-target
- seeds: 50

```ruby check
forall run.queued {run: $r, device: $d} where device.offline {device: $d}:
  never run.started {run: $r} until device.online {device: $d}
  once run.started {run: $r} on $d
```
````

- The fence is ```` ```ruby check ```` (or plain ```` ```check ````). GitHub picks the highlighter from the first word, and Ruby's highlighter suits the syntax: `key:` comes out like a symbol, `$var` like a global, and `#` starts a comment. proof only looks for the word `check`.
- `proof` is one or more of `determinism`, `internals`, `real-run` or `human`. A `human` rule has no check block and appears in the manifest as judgement.
- `guard: <what it guards>` marks a rule about behaviour that existed before the change and must not break. `proof prove --base` expects a guard to be met before the change as well as after, and every other rule not to be (see [Bugs and variants](#3c-bugs-and-variants)).
- `check: js <file>` instead of a check block is the escape hatch: a JS function that gets each trace's events and returns `{ result, reason }`. The manifest marks it as custom, because the protections below (no vacuous passes, unproven ordering) can't apply to it.
- `check: cmd <command>` is for a rule about the repo, not a run: `git diff --quiet origin/main -- spec/local` for "storage doesn't change", or an existing test file. It runs once in the case's `cwd`, needs no scenario, and exit 0 is met. Its output's last lines are the evidence when it fails.
- `check: paths <event>` with a ```` ```text paths ```` block is path coverage across every run of the rule's scenarios. The code reports each branch it takes as `<event> {point, path}`. Every listed `point/path` must be taken somewhere, and a taken path the list doesn't have fails too, so a new branch can't land unnoticed.
- `check: chaos` is met once every scenario has also run as `<scenario>~chaos`: `"chaos": true` in `proof.json` runs each one again with `PROOF_CHAOS=1`, and the world injects faults it reports as `fault.*` events. Every rule on a scenario checks its chaos runs too.

### Rule sets

proof ships no rules. Rules shared across features live in **rule sets**, markdown files written like a contract (`# Contract: <name>@<version>`, then `### ID: title` rules), that a repo's config points at.

**Config.** Every `proof.json` from the contract's folder upward, up to the folder holding `.git` (or the filesystem root), is read. Their `rulesets` lists are combined, outermost first, and a source listed twice counts once. So a repo puts its rule sets in `proof/proof.json`, and each part's `proof.json` keeps only its run config (command, cwd, scenarios…). Paths in a config are relative to that config file.

```json
{
  "rulesets": [
    { "from": "rules.md" },
    { "from": "https://example.com/team/proof-rules.git", "ref": "<40-hex sha>", "path": "p2p.md", "as": "answer" }
  ]
}
```

| Field | Meaning |
|---|---|
| `from` | A path to the set's file, or with `ref`, a git URL |
| `ref` | A full 40-character commit sha. A branch or tag is refused: a set must not change under a contract without a PR |
| `path` | The set's file in that repo |
| `as` | `inherit` (the default) or `answer` |

A bare string is short for `{ "from": <string> }`.

**inherit.** The set's rules join every part's as they are, marked with the set's name (in the manifest as `QC-01 (myapp-core@1)`). A part may waive one under `## Waivers` but not redefine it; an ID defined by two sets, or by a set and the part, is an error.

**answer.** Every rule in the set is answered by each part: with its own rule of the same ID (its scenarios, routes and specifics), or a waiver with a reason a reviewer can disagree with, `- GLOBAL-03: <reason>`. Lint fails a part that does neither, naming the set. Only the set's IDs and titles are read; its checks are the usual shape to adapt.

**Waivers.** The manifest lists each waiver with its reason on every run, partial (`--rule`) or not, titled from the set that defines it. A waiver of an ID no set defines is a lint warning.

**Git sets and the cache.** A pinned set is fetched once into `${XDG_CACHE_HOME:-~/.cache}/proof/rulesets/<first 16 hex of sha256(url)>` (`git init`, then `git fetch --depth 1 <url> <sha>` unless the commit is already there) and read with `git show <sha>:<path>`. With `PROOF_OFFLINE=1`, a set not in the cache is an error instead of a fetch.

- `scenario` names a script in the case's `scenarios/` folder. `seeds` says how many seeded runs to check, and the default is 1.

### Check language

Patterns:

```
type {field: value, field: $var, field: _} on actor-or-$var
```

- `$var` binds on first use and must match afterwards. `_` matches anything. Fields that aren't mentioned aren't checked.
- `on` limits the pattern to one actor.
- `!` negates a value, a variable or an actor: `on !$d` means any actor except `$d`, and `{choice: !auto}` means any choice except `auto`. A negated variable must already be bound.
- Actor `sim` is reserved for the scenario runner's own events: faults it injects (`fault.offline`, `fault.online`, `fault.restart`) and what a scenario reads back through the API. Those are the ground truth that the app's own events are checked against.

Clauses, each on its own line. All of them must hold.

| Clause | Holds when |
|---|---|
| `expect P` | P happens at least once |
| `once P` | P happens exactly once |
| `never P` | P never happens |
| `never P until Q` | No P before the first Q. If Q never happens, there's no P at all |
| `P before Q` | Every Q has an earlier P with the same bindings |
| `count P <op> n` | The number of P compares as given (`== <= >=`) |

Scopes:

- **`forall P [where Q]:`** runs the clauses beneath once for every event matching P, keeping P's bindings, looking only at events after it. `where Q` keeps only the P events for which a matching Q came before them.
- Without `forall`, the clauses look at the whole trace.

A type of `*` matches any event type. Scopes nest, which covers an example like "error handled, then the connection closed, then nothing after":

```ruby check
forall peer.dropped {peer: $p}:
  conn.error_handled {peer: $p} before conn.closed {peer: $p}
  once conn.closed {peer: $p}
  forall conn.closed {peer: $p}:
    never * {peer: $p}
```

"Applied exactly once" is `once feed.applied {entry: $e}` under a `forall` on the entry. The language is meant to stay this small: a rule it can't express should be split, or is a human rule.

### Results

Each rule gets one result per run:

| Result | Meaning |
|---|---|
| `pass` | Every clause holds on every seed |
| `fail` | At least one seed breaks a clause. The result gives the seed, the clause, and the first event that breaks it (or the end of the trace for `expect`/`once`) |
| `unproven` | Real-run ordering couldn't be established (see section 2) |
| `cant-run` | The scenario doesn't exist, or the run is vacuous (below) |
| `human` | Not mechanical; needs a reviewer's tick |

**No vacuous passes.** A rule is `cant-run`, not `pass`, when its `forall` anchor never matched, or when an event it checks the *absence* of (`never P`, `count P <= n`, the Q in `P before Q`) was never emitted in any run. Without this, a missing event would make `never X` pass for free. An event missing from `expect` or `once` is different: that clause fails, and the failure is the evidence.

## 3b. Where contracts live, and features with parts

Contracts live in the repo they prove, under `proof/<feature>/<part>/` (a `contract.md` and a `proof.json` each), with the feature's `requirements.md` in `proof/<feature>/`. A case is a folder with `contract.md`, or its name, looked for in the case roots: `$PROOF_CASES` (colon-separated), then `./proof` and `./cases`.

A feature is a folder with `requirements.md` and one subfolder per part, each a case. `covers:` is counted across all parts, `relies on: part/ID` must name a real rule, and `proof run <feature>` runs every part and writes one manifest with rules named `part/ID`. A part is addressed as `<feature>/<part>`.

**A feature split across repos.** Each repo holds the parts it proves, in a feature folder of the same name: `core` in one repo's `proof/<feature>/`, `app` in another's. The same feature folder name in several case roots is one feature, its parts merged (a part name may appear only once). Its home is the folder holding `requirements.md`, where the feature's manifest is written. To lint or run the whole feature from one repo, name the other with `--with <repo>` (repeatable; a repo's `proof/` folder is found, or give the folder itself). `$PROOF_CASES` (colon-separated) adds roots too, for CI. `-C <dir>` runs any command as if proof was started in `<dir>`, like `git -C`; `--with` paths stay relative to where proof was started. The MCP tools take the same two options as `cwd` and `with`.

## 3c. Bugs and variants

A rule that passes might have passed before the change too, or pass whatever the code does. **Variants** run the same contract against another version of the code, with what must fail stated in advance. It's mutation testing with real, curated bugs.

| Variant | The code | The contract and scenarios | Expected |
|---|---|---|---|
| after | as it is | as they are | every rule met |
| before | the base ref's | as they are now, laid over the old code | the change's new rules not met (fail, crash or can't run); guards met. A rule that isn't a guard and is met before and after "tests nothing this change adds" and is flagged |
| bug | as it is, with one known bug put back | as they are | the rules that claim to catch it not met. A bug whose rules are all met is **missed** |

### The Bugs table

```markdown
## Bugs

| Bug | From | Caught by |
|---|---|---|
| lost-ack | fix 3e1a9c0b72d4 | SYNC-02 |
| double-close | ref double-close | CONN-01, app/APP-03 |
```

- **Bug**: a name (letters, digits, `.`, `_`, `-`), unique in the contract.
- **Caught by**: rule IDs of the part, or `part/ID` for a rule of another part of the same feature. The bug is caught when at least one of them is not met with it put back (failing, crashing or unable to run); rules that stay met anyway are noted. A part named this way must run in the same repo, since it runs in the same scratch checkout.
- **From**, where the patch comes from. **Git history is the store**, so main stays small:

| From | Is | Stored |
|---|---|---|
| `fix <sha>` | The reverse of the commit that fixed the bug: `git diff <sha> <sha>^`, leaving out the contract's own files (below). The default and the recommendation | Nothing: worked out each time it runs |
| `ref <name>` | `<name>.patch` on the `proof-bugs` branch, at `<feature>/<part>/<name>.patch` (or `<case>/<name>.patch`), read with `git show`. For a bug that isn't one commit's reverse: made by hand, or a fix whose reverse no longer applies | An orphan branch, off main. `"bugsRef"` in the part's `proof.json` names another branch |
| `<path>.patch` | A patch file in the repo, relative to the contract | In main: lint warns that it grows main with every bug, and errors above 64 KB. Fit for an example, not a real repo |
| `wrn <path>.wrn.tar.gz` | A rabbit-warren export | Not supported: lint errors (see the backlog for what wrn would need) |

A `ref` or file patch's paths are relative to the part's `cwd` (normally the repo root), so they apply wherever the repo is checked out. A `fix` is applied from the repo root.

**Results of a bug:** ✅ caught, ❌ missed, ⚠️ **stale** (the patch no longer applies to the code, or the fix's reverse changes nothing outside the contract; neither caught nor missed: refresh it with `proof bug save`), ⛔ **unavailable** (the commit isn't in this clone, or the `proof-bugs` branch or its file isn't here: nothing is fetched, so `git fetch origin proof-bugs:proof-bugs`).

**Squash merges.** A fix commit on a PR branch disappears when the PR is squash-merged. Name the commit on the main line: `proof bug add` warns when the sha isn't reachable from `--base` (or `origin/HEAD`), and lint warns for a sha that isn't, or that this clone doesn't have.

**Lint** (`proof lint`): a bug listed twice, a Caught-by ID that isn't a rule (or is a human rule), a missing patch file, a patch file over 64 KB, a source that isn't one of the above, and a `wrn` source are errors. A patch file in the repo, an unreachable or missing fix commit, and an unavailable `ref` are warnings.

### Writing entries

- `proof bug add <case> <name> --fix <sha> --caught-by ID[,ID] [--base <ref>]` checks the commit and the rules, warns when the fix isn't on the main line or its reverse no longer applies to the code, and appends `| <name> | fix <12-hex sha> | IDs |` to `## Bugs` (making the section if there is none). No file is written.
- `proof bug save <case> <name> (--from <patch> | --staged | --diff <ref>) [--caught-by ID[,ID]] [--ref <branch>]` writes the patch to the `proof-bugs` branch and adds (or, saving again, replaces) the `ref <name>` row. `--staged` and `--diff <ref>` take the bug as it stands in the code, leaving out the contract's own files. The commit is made with plumbing against a scratch index (`read-tree` of the branch, `hash-object -w`, `update-index --cacheinfo`, `write-tree`, `commit-tree`, `update-ref` with the old value), so the branch is never checked out, and the working tree, the index and HEAD are never touched. Saving the same name again is how a stale bug is refreshed.

### How a variant runs

1. The repo is the one holding the part's `cwd` from `proof.json`. Variants need a git repo with at least one commit.
2. `git worktree add --detach` makes a scratch checkout under the OS temp folder, with the repo's hooks turned off. For **after** and **bug** it's HEAD, then `git diff HEAD` applied and untracked files (not ignored, outside `.proof/` and `node_modules/`) copied, so it matches what you see. For **before** (`--at <ref>`) it's `<ref>`, then the current **contract's own files** copied over it from the working tree: the contract, `requirements.md`, every `proof.json` up to the repo root, local rule sets, custom checks, patch files, and the scenarios folder. The same list is what a `fix` reverse leaves out.
3. `node_modules` is linked from the original checkout by symlink: at the root, and in top-level folders one or two levels down that have their own. They're read, never written; the links are removed before the worktree is.
4. A bug's patch is applied with `git apply`. One that doesn't apply makes the bug stale.
5. The part's scenarios run there: its `cwd` and scenarios folder point into the worktree, everything else (contract, rule sets, seeds) is the part's own. `check: cmd` rules run in the worktree too.
6. The manifest and traces go under the original part's `.proof/variants/<name>/` (`bug-<name>`, `at-<ref>`), never compared with the baseline and never becoming it. Replays go under `.proof/variants/<name>/replays/`.
7. The worktree is always removed (`git worktree remove --force`, then `git worktree prune`), also on Ctrl-C.

**What "before" needs.** The scenarios run against the old code, so a guard's scenarios must work without the feature: a scenario that calls an API the change adds crashes before the change, and its guard reports not met. Give guards scenarios (or steps) that only use what existed, and keep the change's new rules on scenarios of their own where they need new API. A new rule that crashes or can't run before the change counts as not met, which is what's expected of it.

## 4. Scenarios

A scenario is any command that drives the real code under test and writes a trace. The case's `proof.json` says how to start one:

```json
{
  "command": "bare test/proof/{scenario}.ts",
  "cwd": "../../..",
  "scenarios": "../../../test/proof",
  "timeout": 180000,
  "parallel": 2
}
```

- The runner starts the command once per seed, with `PROOF_SCENARIO`, `PROOF_SEED` and `PROOF_TRACE` (the file to write) in the environment, and `{scenario}`, `{seed}` and `{trace}` replaced in the command. A scenario that exits non-zero or times out fails every rule that uses it, with its last error line as the evidence.
- The scenarios live with the code they drive (for example under its `test/proof/`), because they use its test helpers. The case only points at them.
- Node scenarios can use `require(process.env.PROOF_LIB + '/scenario')`, which attaches a file sink and gives a seeded `rng` and the `sim` actor. A Bare scenario attaches its own sink with `trace.attach()`.
- Every choice a scenario makes (when a device drops, which device sends first) goes through the seeded `rng`, so one seed is one replayable run.
- **v0 doesn't make the stack deterministic.** Timers and the network inside the stack are still real. `proof replay <case> <scenario> <seed> --times 10` reruns a seed and reports how many distinct traces it produced, so a flaky seed shows up as "4 distinct over 10 runs". Full determinism (an injected clock and an in-process transport) comes later, once rules have shown they catch bugs. Faults and checks do the bug-finding before that.

## 5. The manifest

`proof run <case>` writes a manifest, `manifest.md` and `manifest.json`:

```markdown
## Evidence

Contracts: myapp-core@0, jobs-offline-core@0 · proof 0.1 · trace v1

| Rule | Status | Proof |
|---|---|---|
| JOB-04 choice is per device, not synced | ✅ met | 50 seeds, causal hash 3e1a… |
| JOB-07 offline target waits | ❌ not met | seed 12: run.started on phone before device.online (event 31) |
| JOB-01 picker sits below composer | 👀 human | — |
```

The Status column carries an emoji GitHub renders beside the label: ✅ met, ❌ not met, ⚠️ unproven, ⛔ can't run, 👀 human, ➖ waived. The counts line under the table uses them too.

A second run is compared with the first: a rule that was met and now isn't gets called out at the top. That's "turn red to green without turning anything green red".

`proof prove` writes the same manifest with two more sections:

```markdown
### Before the change (origin/main)

| Rule | Before | After | Verdict |
| --- | --- | --- | --- |
| LINK-01 A dropped connection is handled… | ✅ met | ✅ met | ✅ guard: met before and after |
| LINK-02 Every message is applied exactly once… | ❌ not met | ✅ met | ✅ new: not met before the change: 9 failing: … |
| LINK-04 … | ✅ met | ✅ met | ⚠️ met before the change too: tests nothing this change adds |

### Bugs it catches

| Bug | From | Result |
| --- | --- | --- |
| lag | fix 3e1a9c0b72d4 | ✅ caught by LINK-02 (not met: 9 failing: …) |
| stuck | ref stuck | ❌ missed: LINK-01 met with the bug put back |

✅ 1 caught, ❌ 1 missed
```

`manifest.json` gets the same under `prove`: `before`, `bugs`, `ok`, `failures` and `warnings`.

## 6. Command line and MCP

| Command line | MCP tool | Does |
|---|---|---|
| `proof cases` | `proof_cases` | Lists cases and features, and the counts of each one's last run |
| `proof run <case> [--rule ID,ID] [--seeds n] [--mode strict\|causal] [--rebaseline]` | `proof_run` | Runs scenarios and checks, writes the manifest, returns the summary and every failure with its seed. Exits 1 when a rule is not met or regressed |
| `proof run <case> --at <ref> \| --bug <name> (repeatable) \| --bugs` | `proof_run` with `at`, `bug`, `bugs` | Runs a variant: the code as of `<ref>` with the current contract, or with a bug from `## Bugs` put back. Prints each variant's rules and, for a bug, caught or missed. Exits 1 when a rule is not met or a bug is stale or unavailable |
| `proof prove <case\|feature> [--base <ref>] [--strict] [--seeds n] [--mode]` | `proof_prove` | After, before (with `--base`) and every bug, in one manifest. Exits 1 when a rule isn't met after, a rule regressed, a guard isn't met before, or a bug is missed; with `--strict`, also for a rule met before the change and a stale or unavailable bug (otherwise warnings) |
| `proof bug add <case> <name> --fix <sha> --caught-by ID[,ID] [--base <ref>]` | `proof_bug_add` | Adds a `fix <sha>` row to `## Bugs` |
| `proof bug save <case> <name> --from <patch> \| --staged \| --diff <ref> [--caught-by] [--ref <branch>]` | `proof_bug_save` | Saves the patch to the `proof-bugs` branch and adds a `ref <name>` row |
| `proof check <case\|contract.md> <trace...> [--rule ID] [--mode]` | `proof_check` | Checks rules against existing traces, for example from a real run |
| `proof replay <case> <scenario> <seed> [--times n] [--at <ref> \| --bug <name>]` | `proof_replay` | Reruns one seed and returns its trace path and hashes; with `--at` or `--bug`, in that variant |
| `proof lint <case\|feature\|contract.md>` | `proof_lint` | Parses a contract and lists its rules, errors and warnings. Exits 1 on an error |
| `proof step <trace> <n> [--before k --after k]` | `proof_step` | Events around step n. With a `state` reducer declared in the contract, also the state at that step |
| `proof diff <a> <b> [--causal] [--contract <case>]` | `proof_diff` | The first event where two traces differ, per actor in causal mode. Exits 1 when they differ |
| `proof events <trace> [--type --actor --grep --limit]` | `proof_events` | Queries a trace, in the same shape as `bugbear query` |
| `proof hash <trace> [--contract <case>]` | | The strict and causal hashes |
| `proof mcp` | | The MCP server over stdio. It writes nothing but protocol to stdout |

The parser is [paparam](https://github.com/holepunchto/paparam), proof's only dependency.

- **Help everywhere.** `proof --help`, `proof <command> --help` (or `-h`) and `proof help <command>` print the command's arguments and flags. `proof help --json` prints them all as JSON.
- **Strict flags.** An unknown flag, a missing argument or a bad `--mode` exits 2 with one line on stderr and the command's usage. `--rules` is accepted as an alias of `--rule`, and either may be repeated.
- **`--json`** on every command but `mcp` prints the result as JSON: never coloured, never mixed with progress, the same bytes whatever the terminal.
- **Human output** uses symbols and colour: ✔ met (green), ✘ not met (red), ? unproven (yellow), ⊘ can't run (dim), ◉ human (blue), – waived (grey), with the contract name and headings in teal. `proof run` prints a header (contract, order, scenarios and seeds), then the rule table grouped as the part's own rules, then one group per rule set (`inherit · <set>` for the rules it inherits, `answer · <set>` for its own rules answering a set), then waivers, with the evidence under each rule not met, unproven, can't run or waived; then the rules that regressed since the baseline, in red, the counts, and the manifest path.
- **Terminals only.** Colour is on when stdout is a terminal. `NO_COLOR` (any value) turns it off and wins over everything; otherwise `FORCE_COLOR=1` turns it on and `FORCE_COLOR=0` off. Truecolor is used when `COLORTERM` is `truecolor` or `24bit`, else 256 colours. The symbols stay when colour is off. On a terminal, `proof run` shows one updating progress line on stderr (part, scenario, seed, runs done) and clears it before the results; long titles are cut and evidence wrapped to the terminal's width. Piped output is never cut.

What the MCP instructions tell agents:
1. When starting work on an issue that has a case: `proof_run` first and keep the manifest as the baseline.
2. When a rule fails: `proof_replay` the seed, then debug with bugbear. Don't edit the check to make it pass. A wrong rule is a contract amendment for a human to review.
3. When fixing a bug a rule should have caught: add it under `## Bugs` with `proof_bug_add` (the fix's commit on the main line), or `proof_bug_save` for a bug that isn't one commit's reverse. Never commit patch files to main. If no rule catches it, propose one.
4. Before declaring a PR done: `proof_prove` with `base` set to the branch the PR targets. Paste the manifest, and explain every rule that was met before and isn't now, and every warning.

## Deliberately left out of v0

- Fuzzing harnesses per layer (parser and so on) come once there's a layer to reuse.
- An injected clock and an in-process transport for the code under test, after this proves useful.
- Capturing real-device traces: the format supports it (actor mapping, causal mode), but the capture is wired up later.
