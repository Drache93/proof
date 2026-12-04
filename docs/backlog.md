# Backlog: what the tool, the MCP server and the skill still need

Found while running real features through proof. Each entry says where it belongs.

## MCP server

- **Services proof controls.** A lane declares services and proof starts, health-checks and stops them, so Claude never juggles background processes by hand:
  - `dht`: a local DHT testnet on loopback (from the repo's own `node_modules`), returning its bootstrap list, e.g. `[{"host":"127.0.0.1","port":49737}]`, handed to the apps under test through an environment variable the lane config names.
  - Tools: `proof_service_start {name}`, `proof_service_status`, `proof_service_stop`, and the lane starts them itself.
- **`proof_lane`**: run a lane (below) and return the report path, counts and screenshot list.
- **`proof_shots`**: list a run's screenshots with the step each was taken at, so Claude can look at them.

## Tool

- **`proof lane <feature>`**: one sandboxed run across repos. Snapshot each repo at its committed HEAD, build, run every part, run the e2e, and write `report.md` with the screenshots.
  - Sandbox: `bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --unshare-net --die-with-parent`, a fresh `HOME`, and the lane folder writable. Only loopback exists inside, so nothing can be fetched.
  - Electron: never `require('electron')`, since its index downloads the binary when `dist/` is missing (it unpacked from the local cache once and wrote into the main checkout's `node_modules`). Unpack `~/.cache/electron/<hash>/electron-v<ver>-linux-<arch>.zip` into the lane folder instead, after checking it against the package's `checksums.json`.
  - Display: `--ozone-platform=headless --ozone-override-screen-size=W,H` runs the app headless with its windows shown as usual, and screenshots work; no offscreen switch or nested compositor is needed.
  - Large fixtures (models, datasets): the lane config names a cache folder and an environment variable; the lane seeds it read-only from the user's own cache.
- **`proof pr`**: the PR body from the lane's `report.md`. Screenshots go to a separate evidence branch and are linked, so they never land in the code branch. Ask before pushing.
- **E2E scenarios as proof scenarios**: e2e fixtures write trace NDJSON with the contract's event names and take named screenshots. The rules check them like any other run, and the manifest marks which evidence came from the real app.
- **Screenshots as evidence for human rules**: a human rule (labels, wording) lists the shots a reviewer should look at.

## Environment

- Worktrees whose `node_modules` links to the main checkout's run the main checkout's packages, so repo checks (type checks, version matches) fail on noise. The lane should give each snapshot its own `node_modules`, linking every entry but the one being replaced.

## Bugs from a rabbit-warren export (`wrn <archive>`)

A `## Bugs` entry could come from a whole working state exported by rabbit-warren (`wrn export`: git changes, patched `node_modules` files, linked packages), for bugs that live partly outside the repo. proof doesn't support it yet, and lint reports a `wrn` source as an error, because `wrn import --into <dir>` can't yet put an archive into a scratch checkout without touching anything else:

- Extras (tracked files outside the repo) are restored to their absolute original paths.
- Every other repo in the session falls back to its original checkout, so a multi-repo session writes into the user's real repos.
- `node_modules` diffs are applied to `<target>/node_modules`, which in a variant's worktree is a symlink to the original checkout's packages.
- The restore may recreate or switch a branch, and branches are shared by every worktree of a repo.
- `import` adds the session to wrn's own store (`WRN_HOME`).

What wrn would need, for proof to drive it: `wrn apply <archive> --into <dir> --repo <root-commit>` as a pure materialize step: apply only that repo's git changes onto the detached checkout in `<dir>`, write `node_modules` diffs into a modules folder proof names (a copy it owns, not the symlink), skip extras, never create or move a branch, and leave the session store alone (or take a scratch `WRN_HOME`). Advertised in `wrn capabilities --json` (e.g. `apply-into`), so proof can check for it before using it.
