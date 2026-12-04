# proof: spec v0 (draft for review)

`proof` turns a feature's contract into checks an agent can run. It's the sibling to bugbear: bugbear answers *why did this happen*; proof answers *does this rule hold, and what's the evidence*. Both are built the same way: a small library, a command line, and an MCP server whose instructions tell agents when to reach for it.

proof ships no rules and no project data. A repo keeps its contracts beside the code they prove, under `proof/<feature>/<part>/`, and points at the rule sets it holds itself to (see [Rule sets](#rule-sets)).

## Pieces

| Piece | What it is | Who depends on it |
| --- | --- | --- |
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
| --- | --- | --- |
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

- A contract is ordinary markdown and may be formatted by the repo's formatter (prettier, oxfmt): a blank line between a heading and its fields, `-`, `*` or `+` bullets, and padded or aligned table separators (`| --- | --- |`) all read the same. `proof bug add` and `bug save` write rows in that padded form.
- The fence is ```` ```ruby check ```` (or plain ```` ```check ````). GitHub picks the highlighter from the first word, and Ruby's highlighter suits the syntax: `key:` comes out like a symbol, `$var` like a global, and `#` starts a comment. proof only looks for the word `check`.
- `proof` is one or more of `determinism`, `internals`, `real-run` or `human`. A `human` rule with no check is a **gap** in the contract: it is reported as not met (see [Results](#results)) until its check is written. A rule needing a person's eyes is closed by naming what they'd look for and checking that: an event, a command's exit code, a check on screenshots or e2e evidence. A `human` rule that does have a check is checked like any other.
- `guard: <what it guards>` marks a rule about behaviour that existed before the change and must not break. `proof prove --base` expects a guard to be met before the change as well as after, and every other rule not to be (see [Bugs and variants](#3c-bugs-and-variants)).
- `lane: <name>[, <name>]` names the lanes the rule is judged on (see [Lanes](#3d-lanes-builds-and-ci)); the default is `after`, the code as it is. A rule is judged only on traces from its lanes, once per lane.
- `shots: <name>[, <name>]` names screenshots or recordings, taken by a lane with `"shots": true`; the manifest links them next to the rule. On that lane, a rule met by its checks is still **not met** when a shot it names wasn't taken ("shot settings not taken: the run never showed it"). `shots: none: <why>` says why no picture can show the rule; the why is printed with it. When the part has a lane that takes screenshots, every rule of its own (not one inherited from or answering a rule set) must have one or the other: lint errors on silence. A rule about what's seen ("the login screen shows the error") names its shots and checks them with a `check: cmd` or `check: js` over the files, or checks the e2e events behind them.
- `check: js <file>` instead of a check block is the escape hatch: a JS function that gets each trace's events and returns `{ result, reason }`. The manifest marks it as custom, because the protections below (no vacuous passes, unproven ordering) can't apply to it.
- `check: cmd <command>` is for a rule about the repo, not a run: `git diff --quiet origin/main -- spec/local` for "storage doesn't change", or an existing test file. It runs once in the case's `cwd`, needs no scenario, and exit 0 is met. It has its own limit, `checkTimeout` in `proof.json` (default 10 minutes), since a check is often a whole test suite; past it the rule fails with "timed out after N ms". When it fails, the gist of its output is the evidence, and all of it is in `checks/<rule>.log` in the run's folder, which the failure names. It gets **`PROOF_BASE`**, the ref the run compares against: `--base` (`proof prove`, `proof ci`), else the ci profile's `base`, else `$PROOF_BASE` from the environment, else `origin/HEAD` when the repo has it, else unset. Scenarios get it too. Write repo rules against it, `git log ${PROOF_BASE:-origin/main}..HEAD`, so a stacked PR is judged against the branch below it rather than main.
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
| --- | --- |
| `from` | A path to the set's file, or with `ref`, a git URL |
| `ref` | A full 40-character commit sha. A branch or tag is refused: a set must not change under a contract without a PR |
| `path` | The set's file in that repo |
| `as` | `inherit` (the default) or `answer` |

A bare string is short for `{ "from": <string> }`.

**inherit.** The set's rules join every part's as they are, marked with the set's name (in the manifest as `QC-01 (myapp-core@1)`). A part may waive one under `## Waivers` but not redefine it; an ID defined by two sets, or by a set and the part, is an error.

**answer.** Every rule in the set is answered by each part: with its own rule of the same ID (its scenarios, routes and specifics), or a waiver with a reason a reviewer can disagree with, `- GLOBAL-03: <reason>`. Lint fails a part that does neither, naming the set. Only the set's IDs and titles are read; its checks are the usual shape to adapt.

**Reading a set.** `proof rules <case|feature> [RULE-ID]` (MCP `proof_rules`) prints every rule of every set a case or feature's parts hold themselves to in full (title, fields, body and check), read through the same loader (git sets through the cache; with `PROOF_OFFLINE=1` nothing is fetched), and where each part stands on each rule: inherited, answered, waived (with the reason) or not answered. Lint shows a set's titles only; read the rule before answering or waiving it.

**Waivers.** The manifest lists each waiver with its reason on every run, partial (`--rule`) or not, titled from the set that defines it. A waiver of an ID no set defines is a lint warning.

**Git sets and the cache.** A pinned set is a partial clone in `${XDG_CACHE_HOME:-~/.cache}/proof/rulesets/<first 16 hex of sha256(url)>`: `git init`, the URL as remote `origin` (marked a promisor with `partialclonefilter blob:none`), then `git fetch --depth 1 --filter=blob:none origin <sha>` unless the commit is already there. That fetches the commit and its trees, never file contents; `git show <sha>:<path>` then fetches just the blob it reads. **Only the files a rule set names are downloaded**, so a rules repo with big data or benchmark folders costs a few kilobytes. With `PROOF_OFFLINE=1` nothing is fetched at all, lazy blob fetches included (`GIT_NO_LAZY_FETCH=1`): a commit or file not in the cache is an error.

**A folder as a set.** `path` (or a local `from`) may name a folder: the set is then every `*.md` file directly in it, sorted by name, read as one set. Its files' rules join one set, and an ID defined in two of them is an error. Only the folder's listing and its `.md` files are fetched.

- `scenario` names a script in the case's `scenarios/` folder. `seeds` says how many seeded runs to check, and the default is 1. Seeds only matter when the scenario's choices come from `PROOF_SEED`: a scenario that uses no seed (deterministic, or driven by a fixed fixture) gets `seeds: 1`, since every further seed is the same run again.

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
| --- | --- |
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

"Applied exactly once" is `once feed.applied {entry: $e}` under a `forall` on the entry. The language is meant to stay this small: a rule it can't express should be split, checked with `check: cmd` or `check: js`, or stays a gap until it can be.

### Results

Each rule gets one result per run:

| Result | Meaning |
| --- | --- |
| `pass` | Every clause holds on every seed |
| `fail` | At least one seed breaks a clause. The result gives the seed, the clause, and the first event that breaks it (or the end of the trace for `expect`/`once`) |
| `unproven` | Real-run ordering couldn't be established (see section 2) |
| `cant-run` | The scenario doesn't exist, or the run is vacuous (below) |
| `gap` | The rule has no check (`proof: human`): nothing proves it. Counted as not met: `proof run` exits 1, `proof prove` fails, and `proof ci` fails the stage of the rule's lane, counting gaps apart from failures. The evidence is "no check: write one (a \`\`\`ruby check\`\`\` over trace events, a \`check: cmd\`, or a check on screenshots/e2e evidence)". Lint warns about each gap, and errors with `--strict` |

**No vacuous passes.** A rule is `cant-run`, not `pass`, when its `forall` anchor never matched, or when an event it checks the *absence* of (`never P`, `count P <= n`, the Q in `P before Q`) was never emitted in any run. Without this, a missing event would make `never X` pass for free. An event missing from `expect` or `once` is different: that clause fails, and the failure is the evidence.

## 3b. Where contracts live, and features with parts

Contracts live in the repo they prove, under `proof/<feature>/<part>/` (a `contract.md` and a `proof.json` each), with the feature's `requirements.md` in `proof/<feature>/`. A part in another repo than its feature's requirements names them in its own `proof.json`: `"requirements": { "from": "<git url>", "ref": "<40-hex sha>", "path": "proof/<feature>/requirements.md" }`, fetched and cached like a git rule set, or `"requirements": "<path>"`. Lint then errors on a `covers` naming an AC that isn't there; covering every AC is checked where the requirements live, across that repo's parts. A case is a folder with `contract.md`, or its name, looked for in the case roots: `./proof` and `./cases`, the same two at the root of the repo the working folder is in (so a name works from any folder inside the repo), every `--with` repo, then `$PROOF_CASES` (colon-separated).

A feature is a folder with `requirements.md` and one subfolder per part, each a case. `covers:` is counted across all parts, `relies on: part/ID` must name a real rule, and `proof run <feature>` runs every part and writes one manifest with rules named `part/ID`. A part is addressed as `<feature>/<part>`, by every command and MCP tool that takes a case (`run`, `prove`, `ci`, `bug add`, `bug save`, `replay`, `check`, `lint`, `rules`, and `--contract`): they all resolve the argument through one resolver, which takes a path to a case or feature folder (relative to where proof works from), or a name in the case roots (a case, a feature, or `<feature>/<part>`).

**A feature split across repos.** Each repo holds the parts it proves, in a feature folder of the same name: `core` in one repo's `proof/<feature>/`, `app` in another's. The same feature folder name in several case roots is one feature, its parts merged (a part name may appear only once). Its home is the folder holding `requirements.md`, where the feature's manifest is written. To lint or run the whole feature from one repo, name the other with `--with <repo>` (repeatable; a repo's `proof/` folder is found, or give the folder itself). `$PROOF_CASES` (colon-separated) adds roots too, for CI. `-C <dir>` runs any command as if proof was started in `<dir>`, like `git -C`; `--with` paths stay relative to where proof was started. The MCP tools take the same two options as `cwd` and `with`.

## 3c. Bugs and variants

A rule that passes might have passed before the change too, or pass whatever the code does. **Variants** run the same contract against another version of the code, with what must fail stated in advance. It's mutation testing with real, curated bugs.

| Variant | The code | The contract and scenarios | Expected |
| --- | --- | --- | --- |
| after | as it is | as they are | every rule met |
| before | the base ref's | as they are now, laid over the old code | the change's new rules not met (fail, crash or can't run); guards met. A rule that isn't a guard and is met before and after "tests nothing this change adds" and is flagged |
| bug | as it is, with one known bug put back | as they are | the rules that claim to catch it not met. A bug whose rules are all met is **missed** |

### The Bugs table

```markdown
## Bugs

| Bug | From | Caught by |
| --- | --- | --- |
| lost-ack | fix 3e1a9c0b72d4 | SYNC-02 |
| double-close | ref double-close | CONN-01, app/APP-03 |
```

- **Bug**: a name (letters, digits, `.`, `_`, `-`), unique in the contract.
- **Caught by**: rule IDs of the part, or `part/ID` for a rule of another part of the same feature. The bug is put back and each of these rules runs on each of its lanes (see [Lanes](#lanes-in-variants) below). The bug is caught when at least one of them is not met on at least one lane with it put back (failing, crashing, or a check that can't be judged); rules that stay met anyway are noted. A part named this way must run in the same repo, since it runs in the same scratch checkout.
- **From**, where the patch comes from. **Git history is the store**, so main stays small:

| From | Is | Stored |
| --- | --- | --- |
| `fix <sha>` or `fix <sha> (#NNN)` | The reverse of the commit that fixed the bug: `git diff <sha> <sha>^`, leaving out the contract's own files (below). The default and the recommendation. A recorded PR number finds the commit again after a squash merge (below) | Nothing: worked out each time it runs |
| `ref <name>` | `<name>.patch` on the `proof-bugs` branch, at `<feature>/<part>/<name>.patch` (or `<case>/<name>.patch`), read with `git show`. For a bug that isn't one commit's reverse: made by hand, or a fix whose reverse no longer applies | An orphan branch, off main. `"bugsRef"` in the part's `proof.json` names another branch |
| `<path>.patch` | A patch file in the repo, relative to the contract | In main: lint warns that it grows main with every bug, and errors above 64 KB. Fit for an example, not a real repo |
| `wrn <path>.wrn.tar.gz` | A rabbit-warren export | Not supported: lint errors (see the backlog for what wrn would need) |

A `ref` or file patch's paths are relative to the part's `cwd` (normally the repo root), so they apply wherever the repo is checked out. A `fix` is applied from the repo root.

**Results of a bug:** ✅ caught, ❌ missed, ⚠️ **stale** (the patch no longer applies to the code, or the fix's reverse changes nothing outside the contract; neither caught nor missed: refresh it with `proof bug save`), ⛔ **unavailable** (the commit isn't in this clone, or the `proof-bugs` branch or its file isn't here: nothing is fetched, so `git fetch origin proof-bugs:proof-bugs`), ⛔ **can't run** (no catching rule caught it, and a lane one of them is on couldn't run here: its build can't be made, no sandbox, a service never got ready, or its scenario exited 77; the reason is the rule's. Neither caught nor missed). Stale, unavailable and can't run are warnings, and fail `proof prove --strict`.

**Squash merges.** While the PR is open, its fix commit is on HEAD's branch and not yet on the base: that's fine, and nothing warns. A squash merge then replaces it with a new commit on the base. When a `fix <sha>` is on neither the base (`--base`, or `origin/HEAD`) nor HEAD, proof looks for where it went: the newest commit on the base (HEAD when there is no base) whose message holds the old commit's subject (`git log --fixed-strings --grep`; GitHub's squash message lists the PR's commit subjects), or, when the row records the PR number as `fix <sha> (#NNN)`, the text `(#NNN)` (which also works when this clone no longer has the old commit). Found, lint (and `bug add`) warns **"fix <sha> moved to <newsha> on <base>: update the row to fix <newsha>"**, and a run reverses the old commit while the clone has it, else the one it moved to. Not found, it warns that the commit isn't on the base or HEAD (or isn't in this clone).

**Lint** (`proof lint`): a bug listed twice, a Caught-by ID that isn't a rule (or is a gap), a missing patch file, a patch file over 64 KB, a source that isn't one of the above, and a `wrn` source are errors. A patch file in the repo, a fix commit on neither the base nor HEAD (or one that moved, see above) or missing, and an unavailable `ref` are warnings.

### Writing entries

- `proof bug add <case> <name> --fix <sha> --caught-by ID[,ID] [--base <ref>]` checks the commit and the rules, warns when the fix is on neither the base nor HEAD's branch (or moved, see above) or its reverse no longer applies to the code, and appends `| <name> | fix <12-hex sha> | IDs |` to `## Bugs` (making the section if there is none). No file is written.
- `proof bug save <case> <name> (--from <patch> | --staged | --diff <ref>) [--caught-by ID[,ID]] [--ref <branch>]` writes the patch to the `proof-bugs` branch and adds (or, saving again, replaces) the `ref <name>` row. `--staged` and `--diff <ref>` take the bug as it stands in the code, leaving out the contract's own files. The commit is made with plumbing against a scratch index (`read-tree` of the branch, `hash-object -w`, `update-index --cacheinfo`, `write-tree`, `commit-tree`, `update-ref` with the old value), so the branch is never checked out, and the working tree, the index and HEAD are never touched. Saving the same name again is how a stale bug is refreshed.

### How a variant runs

1. The repo is the one holding the part's `cwd` from `proof.json`. Variants need a git repo with at least one commit.
2. `git worktree add --detach` makes a scratch checkout under the OS temp folder, with the repo's hooks turned off. For **after** and **bug** it's HEAD, then `git diff HEAD` applied and untracked files (not ignored, outside `.proof/` and `node_modules/`) copied, so it matches what you see. For **before** (`--at <ref>`) it's `<ref>`, then the current **contract's own files** copied over it from the working tree: the contract, `requirements.md`, every `proof.json` up to the repo root, local rule sets, custom checks, patch files, and the scenarios folder. The same list is what a `fix` reverse leaves out. A rule from a rule set judged by a command (a lint, a typecheck) is about the repo, not the change, so before judges it on `<ref>` as it was, without those files: the change's scenarios would trip the base's own checks.
3. The worktree gets its own `node_modules` folders (at the root, and in top-level folders one or two levels down that have one in the original): real folders whose entries are symlinks to the original checkout's, read and never written. **Workspace packages are the exception**: an entry (scoped `@x/y` included) that is a symlink into a checkout of the same repository (npm, yarn, bun or pnpm workspaces link `node_modules/<name>` to `packages/<name>`) points at the same folder inside the worktree instead, so a scenario that imports a workspace package runs the variant's code, not the original checkout's. `.bin` keeps its relative links, so it reaches the worktree's packages too. The folders are removed before the worktree is; removing them removes links, never what they point to.

   The same trap catches a plain run: in a git worktree whose `node_modules` is linked from the main checkout, `node_modules/<workspace package>` resolves to the main checkout's source. `proof run` and `proof lint` warn when a part's `cwd` (or a folder above it, up to its repo root) has a `node_modules` entry that is a symlink into another checkout, naming the package and both paths. Install in the worktree, or link those packages to its own folders.
4. A bug's patch is applied with `git apply`. One that doesn't apply makes the bug stale.
5. The part's scenarios run there: its `cwd` and scenarios folder point into the worktree, everything else (contract, rule sets, seeds) is the part's own. `check: cmd` rules run in the worktree too.
6. The manifest and traces go under the original part's `.proof/variants/<name>/` (`bug-<name>`, `at-<ref>`), never compared with the baseline and never becoming it. Replays go under `.proof/variants/<name>/replays/`.
7. The worktree is always removed (`git worktree remove --force`, then `git worktree prune`), also on Ctrl-C.

<a id="lanes-in-variants"></a>**Lanes.** Mixed versions are first class: a variant runs each rule on its own lanes (see [Lanes](#lanes)), not just the after lane.

- **bug**: the bug is laid over the code in the scratch checkout as above, then each lane a catching rule is on runs there, with only those rules. A config lane runs as it would on a normal run (its builds, services, sandbox, mounts, env, seeds and scenarios), except that **HEAD is the bugged checkout**: `PROOF_BUILD_HEAD`, the lane's `head` builds, and the part's `cwd` and scenarios point into it. Every other build (`OLD` = `latest-tag:v*`, `HEAD~1`, `merge-base:…`) is resolved and made from the repo itself, exactly as configured, so the old version meets the bugged one. A rule on several lanes catches the bug if any of its lanes does. A lane that can't run makes the bug can't run, with the reason, not missed.
- **before**: the same, with the base's checkout as HEAD. Each rule is judged at the base on each of its lanes: a guard on a `mixed` lane must hold between the configured old build and the base, and a new mixed rule must not. The verdicts are the after lane's, with one more: ⛔ **can't run before the change** (its lane or scenario can't run at the base: exit 77, a build missing), a warning. `proof prove` doesn't run config lanes on the code as it is (`proof run --lane`, or ci's lane stages do), so a config lane's rule is judged on the base alone: not met is new, met is held (a guard) or flagged. `proof ci`'s before stage judges the config lanes its profile runs; `proof prove --base` judges them all.
- **Services** start from their own folder as configured (they're the lane's environment, not the code under test); mounts and sandboxes are the lane's. A variant's lane output goes under `.proof/variants/<name>/lanes/<lane>/`.
- `proof run --bug <name> --lane <lane>` (and `--at`, and `proof replay --bug/--at --lane`) runs one lane against a variant. `proof run --bug` without `--lane` runs the after lane: a bug whose catching rules are all on other lanes comes back can't run there, pointing at `--lane` or `proof prove`.

The example's `renamed-ids` bug is the smallest form: it changes the message id format, which the after lane's rules can't see (one version agrees with itself), and only `LINK-04` on the `mixed` lane, where the last build's link meets the bugged one, catches it.

**What "before" needs.** The scenarios run against the old code, so a guard's scenarios must work without the feature: a scenario that calls an API the change adds crashes before the change, and its guard reports not met. Give guards scenarios (or steps) that only use what existed, and keep the change's new rules on scenarios of their own where they need new API. A new rule that crashes or can't run before the change counts as not met, which is what's expected of it.

## 3d. Lanes, builds and ci

One model: **rules × lanes × builds.** A rule says what must hold; a lane says how scenarios run; a build is a version of the code a lane can load.

### Builds

Named versions of the repo, in `proof.json` (the same config walk as rule sets: every `proof.json` from the part's folder up to the repo root, outermost first, a name defined again further in replacing the outer one; paths relative to the config file):

```jsonc
"builds": {
  "base":    { "ref": "merge-base:origin/main", "run": "npm run build:lib" },
  "release": { "ref": "latest-tag:v*" }
}
```

| `ref` | Is |
| --- | --- |
| any commit, branch or tag | that commit |
| `merge-base:<ref>` | where HEAD and `<ref>` parted: the code the PR started from |
| `latest-tag:<glob>` | the highest-versioned tag matching `<glob>` (version order, so `v1.10.0` beats `v1.9.0`) reachable from HEAD |
| `head` (implicit) | the code as it is, the working state |

Each build is a scratch checkout made the way variants are (a detached `git worktree` under the OS temp folder, the repo's hooks off, its own `node_modules` folders linking to your checkout's, with workspace packages pointing into the build itself; removed afterwards; your working tree is only read). `run` is an optional build command run in it (`timeout`, default 10 minutes). Builds are made once per proof invocation and shared by every lane and part that names them. A build that can't be made (no tag matches, the ref isn't in a shallow clone, the build command fails) makes its lanes' rules **can't run**, with the reason, never failed.

### Lanes

How scenarios run. Every part has three built-in lanes: **after** (the default: the code as it is, today's `proof run`), and **before** and **bugs**, which run every rule on its own lanes against other code with [prove's semantics](#3c-bugs-and-variants) (a config lane's builds as configured, HEAD the other code). A rule names its lanes with `- lane:`; before and bugs can't be named (they aren't how scenarios run, but which code runs). Config lanes:

```jsonc
"lanes": {
  "mixed": { "builds": { "OLD": "release" }, "scenarios": "mixed-*" },
  "e2e":   { "command": "npx playwright test e2e/{scenario}.spec.ts", "scenarios": ["e2e-offline-send"],
             "sandbox": { "network": "dummy" }, "services": ["dht"],
             "mounts": [{ "from": "~/.cache/models", "env": "MODELS_DIR", "ro": true }], "shots": true }
}
```

| Field | Means |
| --- | --- |
| `builds` | `{ "<NAME>": "<build>" }`: each build's folder (the repo root of its checkout) goes to the scenarios as `PROOF_BUILD_<NAME>`. `PROOF_BUILD_HEAD` is always the code as it is, so a scenario finds a file in an old build with `path.join(PROOF_BUILD_OLD, path.relative(PROOF_BUILD_HEAD, file))` |
| `scenarios` | a glob (`*`, `?`) or a list: the scenarios the lane runs. A lane with its own `command` and a list runs those names whether or not a file exists |
| `command`, `cwd`, `timeout`, `idle`, `slow`, `seeds`, `parallel` | override the part's. A lane's `seeds` replaces each rule's. An e2e lane whose app takes long to start can raise `idle` |
| `env` | extra environment for its scenarios |
| `services` | services to start first (below) |
| `sandbox` | run in a sandbox (below) |
| `mounts` | `[{ "from", "env", "ro", "to" }]`: a host folder bound into the sandbox (read-only unless `"ro": false`, at its own path unless `to`), its path exported as `env`. Without a sandbox, the env is the host path |
| `build` | a command (or `{ "run", "timeout" }`, 20 minutes by default) that builds the code under test before the lane runs: in the lane's `cwd` in the checkout it runs (HEAD, or the scratch checkout of before or a bug), outside any sandbox, once per run. An e2e lane that launches a built app needs one, so it never runs a build left from earlier. A build that fails makes the lane's rules can't run, with its first error lines as the reason |
| `before` | `false`: the lane isn't run before the change, for an e2e whose harness or test is new with the change (the base has nothing to run). Its rules are judged before on their other lanes; a rule on no other lane says its lane runs on the change only |
| `shots` | `true`: screenshots (below) |
| `e2e` | `true`: an end-to-end lane for `proof ci --e2e`, also implied by `shots` or `sandbox` |

Scenarios on a config lane also get `PROOF_LANE`. A lane's traces, manifest and baseline go under `.proof/lanes/<lane>/`, apart from the after lane's. `proof run <case> --lane <name>` runs one lane: only the rules on it, judged only on its traces. A failure on a lane names its scenario `<scenario>@<lane>` (`compat@mixed seed 3`), and `proof replay <case> compat@mixed 3` (or `--lane mixed`) replays it there.

**Lint:** a rule naming a lane that isn't defined, or naming `before` or `bugs`, is an error; so is a rule none of whose scenarios one of its lanes runs (a rule on several lanes is judged on each by those of its scenarios that lane runs: `- lane: after, e2e` with `- scenario: offline-send, run-on-offline` is judged on a fake in after and on the real app in e2e), a rule with `shots:` none of whose lanes takes screenshots, and, in a part with a lane that takes screenshots, a rule of its own with neither `shots:` nor `shots: none: <why>`. A config error (a lane naming a build or service that isn't defined, a bad field) is an error too. A bug's catching rule on a config lane is fine: the bug runs on that lane. One on a lane that isn't defined is the rule's error above.

**Mixed versions.** A repo with replicated state (a log, a database other devices read) needs rules about versions meeting: a new writer and an old reader, an upgrade mid-run. A `mixed` lane with `"builds": { "OLD": "release" }` gives a scenario both versions at once; it runs the old one through `PROOF_BUILD_OLD` and the new one as usual, on the same seed, and the rule checks what they agree on. The example's `LINK-04` is the smallest form of it.

### Services

```jsonc
"services": { "dht": { "run": "node proof/services/dht.mjs", "ready": "json", "env": "SOME_BOOTSTRAP_ENV" } }
```

Before a lane that names it runs, proof starts the service (from the repo root, or `cwd`), waits for its **first line of output to be JSON** (within `timeout`, default 30 s), exports that line as the variable `env` to the lane's scenarios, and after the lane stops it: SIGTERM to its whole process group, then SIGKILL. A service that exits, prints something else first, or isn't ready in time makes the lane's rules can't run, with its last output as the reason. In a sandboxed lane the service runs inside the same sandbox, so a service on loopback is reachable from the scenarios and nothing else.

### Sandbox

Linux only, with bubblewrap; elsewhere, or without `bwrap`, `unshare`, `nsenter` and `ip`, or with unprivileged user namespaces off, a sandboxed lane's rules are can't run with that reason.

```jsonc
"sandbox": { "network": "none" | "dummy" | "host", "writable": ["../build-cache"], "home": "fresh" }
```

- The filesystem is visible **read-only** (`bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --unshare-pid --die-with-parent`); writable are only the run's output folder under `.proof/`, the builds' scratch checkouts, a fresh `HOME`, and the `writable` paths. `HOME` and the `XDG_*` folders point into the fresh home; `TMPDIR` is the sandbox's own `/tmp`. The sandbox stops writes and the network, not reads.
- `network: "none"`: loopback only.
- `network: "dummy"`: loopback, plus a dummy interface `d0` (10.255.0.1/24) with no route. Apps that ask "am I online" see a network (Chromium's `navigator.onLine` is false with loopback alone) while nothing can leave: a connect to the internet fails with `ENETUNREACH`.
- `network: "host"` (or no network key: the default is `none`): the host's network, only the filesystem sandboxed.

One lane's services and scenarios share one network namespace: a holder process (`unshare --user --map-root-user --net`) sets up the interfaces and lives as long as the lane, and every command enters it with `nsenter --preserve-credentials`, then runs under `bwrap --unshare-user --uid <your uid> --gid <your gid>`, so files are written as you.

### Shots

A lane with `"shots": true` gives each scenario run `PROOF_SHOTS_DIR` (`.proof/lanes/<lane>/runs/<run>/shots/<scenario>/<seed>/`). After the run, every picture (`*.png`) and recording (`*.gif`, `*.webm`, `*.mp4`, marked `recording: true`) there is listed in the manifest with its scenario, seed and step name (the file name without its extension): in `manifest.json` under `shots`, and in `manifest.md` and the ci report as a **Screenshots** table with relative links. A rule's `- shots: login, settings` links those shots next to the rule, and says `settings (not taken)` for one no run took.

### Fresh and pinned seeds

Seeds are `1..n` unless a run is **fresh** (`proof run --fresh`, or a ci profile's `"fresh": true`): then each scenario gets `n` random seeds, recorded in the manifest (`fresh`) and the ci report. A fresh seed that fails is written to the part's **`pinned-seeds.json`** (`proof/<feature>/<part>/pinned-seeds.json`), with its lane, scenario, the rule it broke and the date:

```json
{ "seeds": [{ "lane": "after", "scenario": "sync", "seed": 1938475, "rule": "LINK-02", "found": "2026-12-04" }] }
```

**Commit it.** Every later run of that lane, fresh or not, in any profile, also runs the pinned seeds, so a failure a nightly run found once is checked on every PR after. It is one of the contract's own files, so `--at` lays it over old code too. Remove an entry only when the rule it broke changes.

### proof ci

One command for a pull request and for a nightly run. Profiles live under `"ci"` in `proof/proof.json` (or any config the targets read):

```jsonc
"ci": {
  "pr":      { "lanes": ["lint", "after", "before", "bugs", "mixed"], "base": "origin/main" },
  "nightly": { "lanes": ["after", "mixed", "e2e"], "seeds": 50, "fresh": true }
}
```

`proof ci [<feature|case>...] [--profile pr|nightly|<name>] [--e2e] [--base <ref>] [--with <repo>] [-C <dir>]`. No target runs every feature and case found. The default profile is `pr`. Without a `ci` config, `pr` is lint, after, before (with `--base`, or `origin/HEAD` when there is one; otherwise skipped with a note) and bugs, and `nightly` is after with 50 fresh seeds. A profile's `seeds` is a floor (at least that many per scenario), `maxSeeds` a ceiling (at most that many, whatever a rule's `seeds` say: a PR runs a few seeds of a rule its nightly runs fifty of; it may not be below `seeds`, and the report's header names it), `base` the ref for before, `fresh` random seeds, and `"e2e": true` is `--e2e` always. `--e2e` adds every lane with `shots`, a `sandbox`, or `"e2e": true`.

Stages run in a fixed order, and the first that fails stops the rest (they're reported as skipped):

```
lint → after → before → bugs → the profile's other lanes, in its order → e2e lanes
```

| Stage | Fails when |
| --- | --- |
| lint | a contract has a lint error (lanes included). Its warnings are ci warnings: under the stage, in report.json's `warnings`, in report.md's Warnings and in `proof_ci`'s result |
| after | a rule on the after lane isn't met or is a gap (can't run counts, as in prove, except a scenario that exits 77), or a rule regressed from the baseline |
| before | a guard isn't met before the change, or a rule was met before and isn't now; a rule met before too, or one whose lane can't run at the base, is a warning. Rules on the after lane and on the profile's other lanes are judged, each on its lane |
| bugs | a bug is missed; stale, unavailable and can't-run bugs are warnings. Each bug runs on every lane its catching rules are on, whether or not the profile runs that lane as a stage |
| a lane | a rule on it isn't met or is a gap. A lane that can't run here (no build, no sandbox, exit 77) is a warning, not a failure; a gap on it still fails |

Outputs: `.proof/ci/report.md` (one report: a stage table per target, the problems and warnings, then per target each lane's rule table, before and bugs sections, builds, fresh seeds and screenshots), `.proof/ci/report.json`, and when `GITHUB_STEP_SUMMARY` is set, report.md appended to it. Each lane's own manifest is written as usual. A gap fails the stage of its lane like a rule not met; the verdict counts the two apart (`✘ red: 1 problem, 2 gaps at after`, and `gaps` in report.json). **Exit codes:** 0 green; 1 a rule not met, a gap, a regression, a missed bug or a broken guard; 2 a usage or config error (an unknown profile or lane, a base that isn't there, a bad `proof.json`).

### proof pr

`proof pr [<feature|case>...] [--base <ref>] [--from <report.json>] [--stale-ok] [--evidence <branch> [--remote <remote>]] [--repo <owner/repo>] [--images <base-url>] [--out <file>] [--update <owner>/<repo>#<n> [--yes]]` (MCP `proof_pr`) renders the block a reviewer reads first. It comes from a `proof ci` report for the **current commit**: `--from` reads one (`.proof/ci/report.json`), or without it proof ci runs first (`--base` as for ci). The report records the commit it's for (`commit`) and whether the tree had uncommitted changes (`dirty`); a report for another commit, or a tree with changes (outside `.proof/`), is refused (exit 2), unless `--from … --stale-ok`, which renders it under a **Stale** warning. Exits 1 when the report is red.

The block is proof's own output, nothing rewritten:

- **proof's output, as it prints it**: proof ci's stages, then for each target its rules after the change (grouped as `proof run` groups them: own rules, each rule set, waivers with their reasons), before the change, and each known bug put back, then the verdict. With `--evidence <branch>` it's an image: the text drawn as a terminal (SVG), committed to that branch under `<commit>/proof.svg` and shown from `https://github.com/<repo>/blob/<branch>/…?raw=true`, which GitHub serves to anyone who can read the repo. Without, it's a ```` ```diff ```` block, which GitHub colours: ✔ lines green, ✘ and gap lines red.
- **Recordings**, then **screenshots** (`report.shots`): a gif plays inline, full width; a video is a link (GitHub plays none from a link); pictures are inline, two to a row: from the evidence branch (`<commit>/shots/…`), or from `--images <base-url>` where they're hosted already; without either, their paths, with a note that they aren't shown.
- Folded `<details>`: **why each rule fails**, for a rule not met now and for each new rule at the base: the scenario, seed and line, the check, what was wrong, and the trace events of the types its check names from that run; **the trace events each passing check judged** (up to 8, from its first passing run); and, when the output is an image, **proof's output as text**.
- The last line links the contracts at the report's commit (when the repo is known: `--repo`, `--update`, or the remote), and the command to rerun it.

The evidence branch is written with git plumbing in a temporary index: the checkout, its index and its branches are never touched. It only grows, one folder per commit, and is pushed only with `--update … --yes`. Without `--yes` the commit is made locally and the block points where the files will be.

**The same report gives the same block**, byte for byte, so CI can render it on every push. `--update <owner>/<repo>#<n>` reads the PR body with `gh` (`PROOF_GH` names another binary), replaces what's between `<!-- proof:start -->` and `<!-- proof:end -->` (or, without markers, puts the block at the top), never touching the rest, and prints the diff. It writes (`gh pr edit --body-file`) only with `--yes`. The MCP tool `proof_pr` only returns the markdown: an agent shows it to the user, who decides whether it goes in the PR.

After `proof ci` in a workflow:

```yaml
      - name: proof pr
        if: always() && github.event_name == 'pull_request'
        env:
          GH_TOKEN: ${{ github.token }}     # the job needs permissions: pull-requests: write, contents: write
        run: node .proof-tool/bin.js pr --from .proof/ci/report.json --evidence proof-evidence --update ${{ github.repository }}#${{ github.event.number }} --yes
```

### A CI recipe

```yaml
# .github/workflows/proof.yml
name: proof
on:
  pull_request:
  schedule:
    - cron: '0 3 * * *'
jobs:
  proof:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0            # before, bugs and builds need the history and tags
      - uses: actions/checkout@v4
        with:
          repository: Drache93/proof
          path: .proof-tool
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci && npm ci --prefix .proof-tool
      - run: sudo apt-get install -y bubblewrap   # only for sandboxed (e2e) lanes
      - name: proof ci (pull request)
        if: github.event_name == 'pull_request'
        run: node .proof-tool/bin.js ci --base origin/${{ github.base_ref }}
      - name: proof ci (nightly)
        if: github.event_name == 'schedule'
        run: node .proof-tool/bin.js ci --profile nightly --e2e
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: proof
          path: |
            .proof/ci/
            **/.proof/lanes/*/runs/*/shots/
      # a nightly run that found a failing fresh seed wrote it to pinned-seeds.json: commit it in a PR
```

On Ubuntu 24.04 and later, AppArmor restricts unprivileged user namespaces; a sandboxed lane then reports can't run with the reason, and `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` in the job lets it run.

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

- **Where paths are relative to.** `scenarios` and `cwd` are relative to the folder of the `proof.json` that holds them. The command runs **in `cwd`**, so a path inside the command is relative to `cwd`, not to `proof.json`: with `"cwd": "../../.."` the command above names `test/proof/{scenario}.ts` from the repo root. `{scenarios}` is the scenarios folder as an absolute path (in a variant, the scratch checkout's), so `node "{scenarios}/{scenario}.js"` works whatever `cwd` is.
- The runner starts the command once per seed, with `PROOF_SCENARIO`, `PROOF_SEED`, `PROOF_TRACE` (the file to write) and, when known, `PROOF_BASE` (the ref the run compares against; see `check: cmd`) in the environment, and `{scenario}`, `{seed}`, `{trace}` and `{scenarios}` replaced in the command. A scenario that exits non-zero or times out fails every rule that uses it, with its last error line as the evidence. A run whose trace stops growing is **stuck**: after `idle` ms with no new event (default 30 s; twice that before its first event, while it starts) proof stops it and fails its rules with `stuck: no trace event for 30 s after <type> from <actor>`, long before `timeout`. A wait on a peer that may never come belongs in the scenario with its own deadline, ending in an event (`api.refused`, a gap noted); `"idle": false` turns the check off for a part or lane. Each run's wall time is recorded; a run over `slow` ms (default 10 s) is named in the manifest (`slow`, slowest first) and in one ci warning per lane (`3 runs on after took over 10 s: auto seed 2 (25 s), …`). Without real models or network, a slow run is a wait running out its window: fix the wait, or raise `slow` for the lane with the reason.
- **Exit 77 means "can't run here".** A scenario that needs something the machine doesn't have (a build, a tool, a device) exits with 77 and says why on its last line of output, e.g. `PROOF_BUILD_OLD is not set`. Its rules come back can't run with that line as the reason: not met, not failed. It's the convention test runners like automake use for "skipped".
- The scenarios live with the code they drive (for example under its `test/proof/`), because they use its test helpers. The case only points at them.
- Node scenarios can use `require(process.env.PROOF_LIB + '/scenario')`, which attaches a file sink and gives a seeded `rng` and the `sim` actor. A Bare scenario attaches its own sink with `trace.attach()`.
- **Any other runtime (Bun, Deno, TypeScript, another language) needs nothing from proof**: it appends the trace itself to the file named by `PROOF_TRACE`, one JSON object per line in the trace v1 format (section 1), and takes its seed from `PROOF_SEED`. Each line needs `"v": 1`, `actor`, `lseq` (0, 1, 2… per actor) and `type`; `data` (default `{}`), `seq` (0, 1, 2… over the file; its line order when left out), `cause` (`[[actor, lseq], …]`) and `at` are optional. A cut-off last line is ignored. In Bun or TypeScript, without `PROOF_LIB`:

  ```ts
  import { appendFileSync } from 'node:fs'
  const file = process.env.PROOF_TRACE!
  const lseqs = new Map<string, number>()
  let seq = 0
  export function emit(actor: string, type: string, data: object = {}, cause?: [string, number][]) {
    const lseq = (lseqs.get(actor) ?? -1) + 1
    lseqs.set(actor, lseq)
    appendFileSync(file, JSON.stringify({ v: 1, seq: seq++, actor, lseq, type, data, ...(cause ? { cause } : {}), at: Date.now() }) + '\n')
    return [actor, lseq] as [string, number]
  }
  ```

  (`proof/trace` itself is plain CommonJS with no dependencies: a runtime that can `require` it may use `trace.attach()` instead.)
- Every choice a scenario makes (when a device drops, which device sends first) goes through the seeded `rng`, so one seed is one replayable run.
- **v0 doesn't make the stack deterministic.** Timers and the network inside the stack are still real. `proof replay <case> <scenario> <seed> --times 10` reruns a seed and reports how many distinct traces it produced, so a flaky seed shows up as "4 distinct over 10 runs". Full determinism (an injected clock and an in-process transport) comes later, once rules have shown they catch bugs. Faults and checks do the bug-finding before that.

## 5. The manifest

`proof run <case>` writes a manifest, `manifest.md` and `manifest.json`, under the part's `.proof/` (traces under `.proof/runs/`, ci's report under `.proof/ci/` where proof was started). It's run output, not source: the repo's `.gitignore` should have `.proof/`, and `proof lint` warns when git doesn't ignore a part's `.proof/` or the root's (checked with `git check-ignore`).

```markdown
## Evidence

Contracts: myapp-core@0, jobs-offline-core@0 · proof 0.1 · trace v1

| Rule | Status | Proof |
| --- | --- | --- |
| JOB-04 choice is per device, not synced | ✅ met | 50 seeds, causal hash 3e1a… |
| JOB-07 offline target waits | ❌ not met | seed 12: run.started on phone before device.online (event 31) |
| JOB-01 picker sits below composer | 🚧 gap | no check: write one (…) |
```

The Status column carries an emoji GitHub renders beside the label: ✅ met, ❌ not met, ⚠️ unproven, ⛔ can't run, 🚧 gap, ➖ waived. The counts line under the table uses them too.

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
| --- | --- | --- |
| `proof cases` | `proof_cases` | Lists cases and features, and the counts of each one's last run |
| `proof run <case> [--rule ID,ID] [--seeds n] [--mode strict\|causal] [--rebaseline]` | `proof_run` | Runs scenarios and checks, writes the manifest, returns the summary and every failure with its seed, and every gap. Exits 1 when a rule is not met, is a gap, or regressed |
| `proof run <case> --at <ref> \| --bug <name> (repeatable) \| --bugs` | `proof_run` with `at`, `bug`, `bugs` | Runs a variant: the code as of `<ref>` with the current contract, or with a bug from `## Bugs` put back. Prints each variant's rules and, for a bug, caught or missed. Exits 1 when a rule is not met or a bug is stale or unavailable |
| `proof run <case> --lane <name> [--fresh]` | `proof_run` with `lane`, `fresh` | Runs the rules on one lane (see [Lanes](#lanes)): its builds, services, sandbox and shots. Its manifest goes under `.proof/lanes/<lane>/`. A lane that can't run here makes its rules can't run, not failed |
| `proof ci [<target>...] [--profile <name>] [--e2e] [--base <ref>]` | `proof_ci` | Every stage of a profile in order, stopping at the first that fails; one report (see [proof ci](#proof-ci)). Exits 0 green, 1 red, 2 usage or config error |
| `proof prove <case\|feature> [--base <ref>] [--strict] [--seeds n] [--mode]` | `proof_prove` | After, before (with `--base`) and every bug, in one manifest. Exits 1 when a rule isn't met after, a rule regressed, a guard isn't met before, or a bug is missed; with `--strict`, also for a rule met before the change and a stale or unavailable bug (otherwise warnings) |
| `proof pr [<target>...] [--from <report.json>] [--evidence <branch>] [--update <owner/repo>#<n> --yes]` | `proof_pr` (markdown only) | The PR's proof block: proof's output from a ci report for the current commit, as an image with `--evidence` (see [proof pr](#proof-pr)) |
| `proof bug add <case> <name> --fix <sha> --caught-by ID[,ID] [--base <ref>]` | `proof_bug_add` | Adds a `fix <sha>` row to `## Bugs` |
| `proof bug save <case> <name> --from <patch> \| --staged \| --diff <ref> [--caught-by] [--ref <branch>]` | `proof_bug_save` | Saves the patch to the `proof-bugs` branch and adds a `ref <name>` row |
| `proof check <case\|contract.md> <trace...> [--rule ID] [--mode]` | `proof_check` | Checks rules against existing traces, for example from a real run |
| `proof replay <case> <scenario>[@<lane>] <seed> [--times n] [--at <ref> \| --bug <name> \| --lane <name>]` | `proof_replay` | Reruns one seed and returns its trace path and hashes; with `--at` or `--bug`, in that variant; on a lane, with its builds, services and sandbox |
| `proof rules <case\|feature> [RULE-ID]` | `proof_rules` | Every rule set's rules in full (title, fields, body, check) and where each part stands on each: inherited, answered, waived or not answered (see [Rule sets](#rule-sets)) |
| `proof lint <case\|feature\|contract.md> [--strict]` | `proof_lint` | Parses a contract and lists its rules, errors and warnings: a gap is a warning, an error with `--strict`. Exits 1 on an error |
| `proof step <trace> <n> [--before k --after k]` | `proof_step` | Events around step n. With a `state` reducer declared in the contract, also the state at that step |
| `proof diff <a> <b> [--causal] [--contract <case>]` | `proof_diff` | The first event where two traces differ, per actor in causal mode. Exits 1 when they differ |
| `proof events <trace> [--type --actor --grep --limit]` | `proof_events` | Queries a trace, in the same shape as `bugbear query` |
| `proof hash <trace> [--contract <case>]` | | The strict and causal hashes |
| `proof mcp` | | The MCP server over stdio. It writes nothing but protocol to stdout |

The parser is [paparam](https://github.com/holepunchto/paparam), proof's only dependency.

- **Help everywhere.** `proof --help`, `proof <command> --help` (or `-h`) and `proof help <command>` print the command's arguments and flags. `proof help --json` prints them all as JSON.
- **Strict flags.** An unknown flag, a missing argument or a bad `--mode` exits 2 with one line on stderr and the command's usage. `--rules` is accepted as an alias of `--rule`, and either may be repeated.
- **`--json`** on every command but `mcp` prints the result as JSON: never coloured, never mixed with progress, the same bytes whatever the terminal.
- **Human output** uses symbols and colour: ✔ met (green), ✘ not met (red), ? unproven (yellow), ⊘ can't run (dim), ○ gap (red), – waived (grey), with the contract name and headings in teal. `proof run` prints a header (contract, order, scenarios and seeds), then the rule table grouped as the part's own rules, then one group per rule set (`inherit · <set>` for the rules it inherits, `answer · <set>` for its own rules answering a set), then waivers, with the evidence under each rule not met, a gap, unproven, can't run or waived; then the rules that regressed since the baseline, in red, the counts, and the manifest path.
- **Terminals only.** Colour is on when stdout is a terminal. `NO_COLOR` (any value) turns it off and wins over everything; otherwise `FORCE_COLOR=1` turns it on and `FORCE_COLOR=0` off. Truecolor is used when `COLORTERM` is `truecolor` or `24bit`, else 256 colours. The symbols stay when colour is off. On a terminal, `proof run` shows one updating progress line on stderr (part, scenario, seed, runs done) and clears it before the results; long titles are cut and evidence wrapped to the terminal's width. Piped output is never cut.

What the MCP instructions tell agents:
1. When starting work on an issue that has a case: `proof_run` first and keep the manifest as the baseline.
2. When a rule fails: `proof_replay` the seed, then debug with bugbear. Don't edit the check to make it pass. A wrong rule is a contract amendment for a human to review.
3. A gap (a rule with no check) is not met, and `proof_ci` fails on it. Close it by proposing its check; never mark a rule `human` to move on.
4. Scenarios and `check: cmd` rules get `PROOF_BASE`: write repo rules against `${PROOF_BASE:-origin/main}`, so a stacked PR is judged against the branch below it.
5. When fixing a bug a rule should have caught: add it under `## Bugs` with `proof_bug_add` (the fix's commit: on the PR's branch while it's open; after a squash merge, lint says where it moved), or `proof_bug_save` for a bug that isn't one commit's reverse. Never commit patch files to main. If no rule catches it, propose one.
6. Before answering or waiving a rule set's rule: read it in full with `proof_rules`; lint shows titles only.
7. Before declaring a PR done: `proof_ci`, the green that counts (`proof_prove` is the same for one case without the other lanes), with `base` set to the branch the PR targets. Paste the report, look at every screenshot it lists, and explain every rule that was met before and isn't now, and every warning. When the PR is ready, `proof_pr` renders its proof block: show it to the user, who decides whether it goes in the PR; don't write PR text about proof by hand.

## Deliberately left out of v0

- Fuzzing harnesses per layer (parser and so on) come once there's a layer to reuse.
- An injected clock and an in-process transport for the code under test, after this proves useful.
- Capturing real-device traces: the format supports it (actor mapping, causal mode), but the capture is wired up later.
