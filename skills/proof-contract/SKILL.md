---
name: proof-contract
description: Write the requirements and the executable contract for a feature before any code, for the proof tool. Use when the user gives a feature, issue or acceptance criteria and wants a contract, a test case, rules, or "proof" for it; when starting work on an issue that has no case yet; or when asked to turn requirements into checks. Produces proof/<feature>/requirements.md and a contract.md per part, in the repo the feature lives in, linted with proof. It does not write the feature's code or its scenarios. Also use when a proof rule fails, to find out why.
---

# Writing requirements and a contract

A contract is the feature's design, written as numbered rules that a machine can check. It's written and reviewed **before any code**, by an agent that won't write the code. Its whole value is that it's the hardest thing to argue with later, so it has to be precise, honest about what's unknown, and impossible to pass by accident.

Output goes **in the repo the feature lives in**, never in proof's own repo (proof ships no project data). Each part of a feature is a folder under `proof/<feature>/`:

```
proof/proof.json                     the repo's rule sets (already there, or ask before adding one)
proof/<feature>/requirements.md      what was asked, verbatim, plus acceptance criteria
proof/<feature>/<part>/contract.md   facts, open questions, actors, events, rules, scenarios
proof/<feature>/<part>/proof.json    how to run the scenarios: command, cwd, scenarios, timeout
```

In a part's `proof.json`, `scenarios` and `cwd` are relative to that `proof.json`, but the `command` runs in `cwd`, so paths inside it are relative to `cwd` (use `{scenarios}`, the scenarios folder's absolute path: `"command": "node {scenarios}/{scenario}.js"`). A scenario in another runtime (Bun, TypeScript) writes its trace itself: NDJSON lines `{"v":1,"seq":0,"actor":"phone","lseq":0,"type":"msg.sent","data":{…}}` appended to the file in `PROOF_TRACE`, seeded from `PROOF_SEED`; it needs nothing from proof (see `docs/spec.md`, "Scenarios").

proof writes its run output (manifests, traces, the ci report) under `.proof/` folders, next to each part and at the root. **Make sure the repo's `.gitignore` has the line `.proof/`**, and add it if not: `proof lint` warns when git doesn't ignore them.

A feature that spans repos (an app and its core library, say) is split into **parts**, one per repo. Each repo holds its own part under a feature folder of the same name, and `requirements.md` lives in one of them (the feature's home, usually the consuming app's):

```
app-repo/proof/<feature>/requirements.md       shared: the ACs, decisions, product-rule changes
app-repo/proof/<feature>/app/contract.md       proving only what the app owns
core-repo/proof/<feature>/core/contract.md     proving only what core owns
```

The part away from the requirements pins them in its `proof.json`, so its `covers` are checked on its own: `"requirements": { "from": "<app repo url>", "ref": "<sha>", "path": "proof/<feature>/requirements.md" }`.

Every command and MCP tool names a part as `<feature>/<part>` (`proof bug add <feature>/<part> …`). proof finds cases in `./proof` and `./cases` of the folder it works from and of the repo it's in (`-C <dir>`, or `cwd` in the MCP tools), plus every `--with <repo>` (`with` in MCP); the same feature folder in several repos is one feature. To lint or run a split feature from the app repo: `proof lint <feature> --with <core-repo>`.

Split by **who owns the behaviour**, not by where it's visible: the picker is the app's, the stored choice is wherever it's stored today, routing is core's. Each part only proves its side of the boundary. A rule that depends on another part says `- relies on: core/CORE-04`, and the app's scenarios fake the other side by emitting the events that part guarantees. `proof lint <feature>` checks coverage across all parts and that every `relies on` exists. Use parts as soon as a feature touches two repos; one contract covering both can't be run by either repo's tests.

Read proof's `docs/spec.md` (the check language, rule sets and results) and look at an existing feature under some repo's `proof/` as a worked example before starting, if there is one. Say which part an end-to-end test belongs to (the consuming app's) and what it needs built.

## How the evidence works

Write every rule knowing how it will be proved:

- **A scenario is a test in the feature's repo.** It imports the real code and the repo's own test helpers (a local network, real storage, several devices), and fakes only what the contract says it may, such as a model or an external service. It **records events and asserts nothing**, apart from having run to the end. The contract judges the trace, so a rule can't be passed by asserting less.
- **A seed drives every choice**: how many, when a fault hits, who comes back first. The same seed is the same run, so every failure can be replayed. Each scenario runs over many seeds, and again under chaos if the repo turns it on.
- **A trace is one event per line**, each with the actor it happened on, its order on that actor, and what caused it:

  ```jsonc
  {"v":1,"seq":3,"actor":"mac","lseq":0,"type":"msg.applied","data":{"id":"m0"},"cause":[["phone",1]]}
  {"v":1,"seq":4,"actor":"sim","lseq":0,"type":"fault.restart","data":{"device":"mac"}}
  {"v":1,"seq":8,"actor":"mac","lseq":3,"type":"msg.applied","data":{"id":"m0"},"cause":[["phone",3]]}
  ```

  `forall msg.sent {id: $id}: once msg.applied {id: $id}` fails on that trace with the seed, the check line and event 8. An ordinary test that checks every message arrived would pass, because each one did.
- **Absence is checked, never for free.** A `never` or `at most` on an event that no run ever emitted reports can't run, not met. Plan a positive control for each such rule: a step where the event must happen.
- **Rules cross scenarios.** A rule with `scenario: every scenario` is checked on every trace, including ones written for other rules.
- **Evidence is only as strong as its events.** An event the code emits at the branch it describes (a decision hook, a write) is strong. An event a scenario records about what it observed is as trustworthy as that scenario's code. Prefer events the code emits; use observed (`sim`) events for ground truth such as faults and what the public API returned.
- **Levels share one contract.** Logic scenarios (one component, neighbours faked), integration scenarios (real components on a local network, under chaos) and end-to-end runs of the real app all emit the same event names, and the same rules judge them. Say which level each rule needs.

## 1. Requirements

- **Copy what the user gave verbatim** into `requirements.md` under a dated note saying so. Never tidy, reinterpret or fill gaps in it: the contract is where interpretation happens, visibly.
- **Acceptance criteria are written `**AC1:** ...`**, one per line, because `proof lint` reads them to check coverage. If the user gave none, draft them in a separate section, "Proposed acceptance criteria", and say they need confirming.
- **Point out behaviour in the text that no AC covers.** It's common (a description says what happens while a device is offline, but no AC does). Ask whether to add an AC; meanwhile the contract still gets rules for it.

## 2. Facts: read the code first

**First, check whether the feature already exists.** Search every repo it touches for the feature's names and for product docs with rule IDs (rules like CHAT-28 in a `docs/product/` folder). A request is often a change to a shipped feature. Then the requirement is an amendment: list "What changes in <RULE>" in `requirements.md`, quoting each sentence and what it becomes, for a human to approve, and write rules for the change plus guards for what must not break.


Before writing a rule, find out what exists. Delegate a read-only survey for anything bigger than a few files. Write the findings at the top of the contract as **What exists today**, with `file:line` references:

- the entry points the feature goes through, and what already does part of it
- what's replicated and what's device-local, and where state lives
- existing errors and behaviour the feature would change
- the repo's own invariants (its CLAUDE.md: stable API, storage formats, review gates)
- test helpers for multiple devices, faults, restarts and clocks

**Conflicts between the requirement and the code are the most valuable output of the whole exercise.** "The requirement says Auto runs where the chat is open; today a phone hands off" is a design decision caught before a line is written. Never resolve one by guessing.

## 3. Open questions

A numbered list of decisions that belong to a human: a conflict with existing behaviour, a stable-API change, a new replicated op, an ambiguous phrase ("approvals stay on the device": the policy, or the prompt?). For each, say what depends on it.

Rules that depend on an answer get `- blocked on: open question N` (can't be decided at all yet) or `- assumes: open question N` (written for the likeliest answer). Never silently pick an answer.

## 4. Actors and events

**Actors** are the logical devices or processes in a scenario: `phone`, `laptop`, `stranger`. Always include the adversarial ones: someone else's device, a third device, a device that restarts. `sim` is reserved for the scenario runner.

**Events are API.** They're permanent instrumentation the code will emit, and naming them is the real design work. A table: event, who emits it, data fields, when.

- Named `area.verb`, past tense: `run.started`, `send.routed`, `device.offline`.
- Emitted where the thing actually happens, by the device it happens on. "Inference stays on the agent's device" is only checkable if `inference.round` is emitted by whichever device runs it.
- Carry the ids rules need to join on (`run`, `chat`, `conn`) and the decision taken (`runner`, `waiting`), not whole objects.
- Mark fields that change between identical runs `(volatile)`: keys, random ids that aren't seeded.
- Faults and what a scenario reads back through the public API are `sim` events: `fault.offline`, `fault.restart`, `picker.row`. They're the ground truth app events are checked against.
- Every event a rule uses must be in the table; `proof lint` refuses anything else.

## 5. Rules

One `###` heading per rule: `### AREA-NN: one-line statement`, then a blank line, the fields, and the check.

**Contracts are ordinary markdown, formatted by the repo's formatter** (prettier, oxfmt, dprint): write them the way it leaves them, so formatting a contract never changes it. A blank line between a heading and the list or table under it, `-` bullets, and table separators padded like `| --- | --- |`. proof reads either form, so a formatter pass is safe; run the repo's formatter on the contract before linting.

````markdown
### JOB-11: A waiting run starts on its device once that device is back, and only then

- proof: internals, determinism
- covers: AC3
- scenario: pick-offline-wait
- seeds: 50

```ruby check
forall send.routed {run: $r, runner: $d, waiting: true}:
  never run.started {run: $r} until fault.online {device: $d}
  once run.started {run: $r} on $d
```
````

Fields:
- `proof`: `determinism` (seeded runs replay), `internals` (the trace shows the right steps in the right order), `real-run` (holds on real devices). `human` marks a rule with no check yet: proof reports it as a **gap**, not met, and `proof ci` fails on it. Use it only to record a rule whose check you can't write yet, and say in the contract what the check would need.
- `covers`: the ACs this rule proves. Every AC needs at least one rule.
- `scenario`: one or more names, or `every scenario` for invariants.
- `seeds`: more for anything racy (30–50), fewer for plain behaviour (1–20). A scenario that uses no seed (deterministic, nothing drawn from `PROOF_SEED`) gets `seeds: 1`: more seeds rerun the same run. Say in the scenarios table that it's deterministic.
- `blocked on` / `assumes`: see open questions.
- `relies on`: rules in this part (`ID`) or another part (`part/ID`) whose guarantee this rule builds on.
- `lane`: the lane the rule is judged on, when it isn't `after` (the code as it is). Lanes are defined in the repo's `proof/proof.json` (see proof's `docs/spec.md`, "Lanes, builds and ci"): a `mixed` lane gets an older build of the repo as `PROOF_BUILD_OLD`, an `e2e` lane runs the real app in a sandbox and takes screenshots. A rule is judged only on its lanes' traces, so say which: an invariant that must hold everywhere can list several (`- lane: after, mixed`). Read the lanes the repo has before naming one; `proof lint` errors on a lane that isn't defined, or a scenario the lane doesn't run. Don't name `before` or `bugs`: those run every rule, on its own lanes, against other code. A bug only versions meeting can show (an id or format change one version agrees with itself about) goes under `## Bugs` with a mixed-lane rule as its catcher: `proof prove` puts it back and runs it on that lane, the old build meeting the bugged code.
- `shots`: the screenshots (or recordings) that show the rule met, by step name: `- shots: login, settings`. They come from a lane with `"shots": true`, where the e2e scenario saves `<step>.png` (or a recording, `<step>.gif`, `.webm`, `.mp4`) into `PROOF_SHOTS_DIR`. When a part has a lane that takes screenshots, **every rule of its own names its shots or says why none can show it** (`- shots: none: <why>`); silence is a lint error, so a rule about the screen can't end up proven only on a fake with nothing anyone looked at. Name a shot for the state the rule claims, taken once that state is reached (the offline device **picked**, not the list before the pick); a named shot no run took makes the rule not met. Naming shots puts the rule on that lane (`- lane: e2e`), so it is judged on the real app's events too. The rule still needs a check (a `check: cmd` or `check: js` over the shots, or the e2e events behind them). A recording of the whole flow beats a row of stills for anything with steps: record it in the e2e scenario and save it in `PROOF_SHOTS_DIR`.
- `guard`: for a rule about behaviour that exists today and must not break (the guards of an amendment), say what it guards: `- guard: replies already go to the device the chat is open on`. `proof prove --base <ref>` runs the contract against the code before the change and expects every guard met there, and every other rule not met: a rule that isn't a guard and passes before the change tests nothing the change adds. So a guard's scenario must work on the old code: don't put a guard only on a scenario that calls the feature's new API.

How to write good ones:
- **Invariants beat cases.** "A run is started by at most one device", over every scenario, catches races nobody wrote down. Write them for every feature: at most once, exactly once, never by a stranger, never before X.
- **Anchor on what the scenario did, not on what the code reports.** `forall api.send {message: $m, wait: true} where fault.offline {device: $d}: once run.started {message: $m} on $d` fails today if the feature is missing. `forall send.routed {waiting: true}: ...` never matches, so it reports "can't run" and hides the gap. Record every action a scenario takes as a `sim` event (`api.send`, `api.retarget`, `api.refused` with the error code) and anchor on those.
- **One behaviour per rule**, so a failure names one thing. Split rather than stacking clauses that test different behaviours.
- **A `never` needs a positive control.** A `never` on an event a correct build never emits reports can't run, because the event was never seen. Add a step where the event must happen, so its absence elsewhere counts.
- **Anchor "while X" on the scenario's own action** (`api.switch`, `target: offline`), not on a fault that may happen at any time.
- **Every rule must be able to fail.** For each, write down (to yourself) the bug that would break it. If none comes to mind, the rule is decoration. When the feature fixes a known bug, or the code has a bug the rule exists to stop coming back, put it in the `## Bugs` table (below), so `proof prove` shows the rule catches it.
- **Cover the hostile paths**: offline at the moment of the action, restart mid-way, the old device coming back after a switch, a stranger trying it, two devices racing, a message during a run.
- **Rule sets**: read the repo's `proof/proof.json` and every set it lists. **Read the global rules in full before answering or waiving them**: `proof rules <feature>` (MCP `proof_rules`) prints each rule's title, fields, body and check, and where each part stands on it; `proof lint` shows titles only, and a waiver written from a title is a guess. An `answer` set's rules are each answered by every part with its own version (same ID, its routes, options and decision points), or waived under `## Waivers` with a real reason a reviewer can disagree with. Don't waive fuzz, chaos or option coverage on a part that adds a route or option. An `inherit` set's rules (the repo's own, like "lint passes") join every part as they are: don't copy or redefine them; waive one only with a reason.
- **Layer rules**: include the rules of the layers the change touches (stable API, storage format) as their own IDs. Read the repo's own rules and decision records first. A rule about the repo rather than a run ("`spec/local` doesn't change", "the generated spec is clean", "cross-version decode passes") is `check: cmd <command>`, using the repo's own commands and tests. A repo rule that compares with the base uses `PROOF_BASE`, which proof sets to the ref the run compares against (`--base`, the ci profile's base, else `origin/HEAD`): `git log ${PROOF_BASE:-origin/main}..HEAD`, so a stacked PR is judged against the branch below it, not main. A rule that seems to need a reading of the design is a gap until you name what the reading checks. Agreement between replicas is a `view.settled` rule over every scenario.
- UI-only behaviour is checked on the e2e lane, with an `applies:` line saying where it lives and `shots:` naming the screenshots that show it: check the UI events the e2e scenario records, or the shots themselves with a `check: cmd`. Don't pretend a core trace proves a layout.
- **A rule you can't check yet is a gap to close, not a judgement to tick.** Don't write `proof: human` and move on: name what a person would look for (an event, a command's exit code, a pixel in a screenshot, a string on screen) and propose that check. If you truly can't yet, leave it `human` so proof reports the gap, list it under open questions with what the check would need, and never present the contract as complete while it has gaps. `proof lint --strict` errors on every gap.
- **Mixed versions, for repos with replicated state.** When data written by one version is read by another (a replicated log, a stored format, a protocol between devices that upgrade at different times), write rules for versions meeting, on a `mixed` lane whose build is the last release: a new writer with an old reader, an old writer with a new reader, an upgrade in the middle of a run. The scenario loads the old code from `PROOF_BUILD_OLD` and the new as usual, on the same seed, and the rule checks what they must agree on (every entry the old one wrote is applied once by the new one). If the repo has no such lane yet, say so as an open question rather than dropping the rule.

Check language cheat sheet (full grammar in `docs/spec.md`):

| Write | Means |
| --- | --- |
| `expect P` / `once P` / `never P` | at least once / exactly once / not at all |
| `never P until Q` | no P before the first Q |
| `P before Q` | every Q has an earlier P with the same bindings |
| `count P <= n` | how many |
| `forall P [where Q]:` + indented clauses | for every P (with an earlier Q), check what comes after it |
| `type {field: $var, field: value, field: _} on actor` | a pattern; `$var` binds, `_` is any, `!` negates, `*` is any type |

Use the ```` ```ruby check ```` fence so GitHub highlights it.

## 5b. Bugs

When the feature fixes bugs, or risks bugs that have happened before, list them after the rules, each with the rules that must catch it:

```markdown
## Bugs

| Bug | From | Caught by |
| --- | --- | --- |
| lost-ack | fix 3e1a9c0b72d4 | SYNC-02 |
| double-close | ref double-close | CONN-01, CONN-03 |
```

- **From** is `fix <sha>`: the commit that fixed it (proof runs its reverse; nothing is stored). In an open PR that's the fix commit on the PR's branch, and nothing warns. A squash merge replaces it: proof then finds the new commit on the base by the old one's subject (or by `(#NNN)` when the row says `fix <sha> (#NNN)`) and lint says "moved to <newsha>; update the row". Update it then. For a bug that isn't one commit's reverse, `proof bug save <case> <name> --from <patch>` puts the patch on the `proof-bugs` branch and writes a `ref <name>` row. Never commit patch files to main.
- **Caught by** names rules that have a check (not gaps) and that fail, crash or can't run with the bug put back. A bug all of whose rules still pass is *missed*, and `proof prove` fails: the rule is too weak, or a rule is missing.
- Use `proof bug add <case> <name> --fix <sha> --caught-by ID` rather than editing the table by hand; it checks the commit and the IDs.
- **Agents fixing code add an entry for every bug they fix** that a rule should have caught, and propose a rule when none does.

## 6. Scenarios

A table: scenario name, the devices in it, its level (logic, integration or end to end), what is real and what is faked, and **what the seed decides** (timing of the fault, which device sends first, whether the old device comes back). The scenarios themselves are written later, next to the code they drive, by the test agent. The contract only names them. Note which test helpers they build on (for a networked feature: the repo's local network or DHT testnet helper), and give each `never` rule's positive control a scenario step.

## 7. Check it

```sh
proof lint <feature>                 # from the repo; add --with <other-repo> for a split feature
proof run <feature>                  # the baseline: expect can't-run for unwritten scenarios
```

**Workspace packages and worktrees.** A scenario that imports a workspace package (`node_modules/<name>` linked to `packages/<name>`) runs whatever checkout that link resolves into. proof's own scratch checkouts (before, bugs, builds) point those links into themselves; but if you work in a git worktree whose `node_modules` is linked from the main checkout, your plain runs import the main checkout's packages. `proof lint` and `proof run` warn about it, naming the package: install in the worktree (or link the packages to its own folders) before trusting a run.

Once the code is written, `proof ci --base origin/main` is the check before the PR is done: lint, every rule met on every lane, the new rules not met before the change, the guards met, every bug caught (`proof prove <feature> --base origin/main` is the same for one feature without the other lanes).

When the PR is ready, `proof pr` (MCP `proof_pr`) renders its proof block from the ci report for that commit: proof's own output at the top of the PR (every rule after the change, before it, and each known bug put back), the screenshots, and why each new rule failed before. Show it to the user, who decides whether it goes in the PR (`proof pr --evidence proof-evidence --update <owner>/<repo>#<n>`); don't write PR text about proof by hand. That's why rule titles are worded for a reviewer: they're what the reviewer reads.

`lint` must show no errors: every AC covered, every answer-set rule answered or waived, every check parses, every event declared, every check has a scenario. Warnings for blocked rules are expected until the open questions are answered.

Then stop and hand the contract to the user for review: the open questions first, then the rules. Don't start scenarios or code in the same pass. A rule that turns out to be wrong later is changed by amending the contract with review, never by editing a check to make it pass.

## 8. When a rule fails

proof says **what** broke: the rule, the scenario, the seed and the event. It doesn't say **why**. That's bugbear's job. Don't guess from the code, and never edit the check to make it pass.

1. **Reproduce.** `proof replay <case> <scenario> <seed> --times 5` (MCP `proof_replay`) reruns the failing seed. One distinct trace means it's deterministic, so every run of that seed is the same run. More than one means something escapes the seed (a real clock, an unseeded random, a race): that's the first finding.
2. **Find the event.** `proof step` and `proof events --grep` (MCP `proof_step`, `proof_events`) walk the trace to the event the check judged, and what led up to it. The trace shows what the code reported, not why.
3. **Ask why with bugbear.** `require('bugbear')` once in the code under test or the scenario, put `__bugbear(...)` probes around the step before that event, both sides of the gap, then run the same seed under bugbear: `bugbear run -- proof replay <case> <scenario> <seed>` (or `bugbear_run` with that command). Scenarios inherit the environment, so the probes log to the same run. Read it with `bugbear_query`. Because the seed is replayable, you can probe, rerun and probe again on exactly the same run. In a sandboxed lane, either replay without `--lane` or add the log's folder to the lane's `writable`.
4. **Fix the code, then rerun the rule** across all its seeds (`proof run <feature> --rules <ID>`), not just the one.
5. **Keep the bug.** If the fix is one commit, add it under `## Bugs` (`proof_bug_add`) so `proof prove` shows the rule catches it. If no rule caught it, the contract has a gap: propose a rule.

A rule that's wrong, rather than code that's wrong, is a contract amendment for a human to review.
