# Backlog: what the tool, the MCP server and the skill still need

Found while running real features through proof. Each entry says where it belongs. Lanes, builds, services, the sandbox, screenshots as evidence, pinned seeds and `proof ci` are done (see [spec.md](spec.md#3d-lanes-builds-and-ci)).

## MCP server

- **Services by hand**: `proof_service_start {name}`, `proof_service_status`, `proof_service_stop`, for debugging against the same services a lane starts, so an agent never juggles background processes itself. Lanes already start and stop them.
- **`proof_shots`**: list a run's screenshots with the step each was taken at, without running ci (proof_ci and the manifests list them today).

## Tool

- **Across repos in one sandbox**: snapshot each repo of a feature at its committed HEAD and run every part, and the e2e, in one lane. Today a lane runs one part's scenarios, with builds of its own repo.
- **Electron in a lane**: never `require('electron')`, since its index downloads the binary when `dist/` is missing (it unpacked from the local cache once and wrote into the main checkout's `node_modules`). Unpack `~/.cache/electron/<hash>/electron-v<ver>-linux-<arch>.zip` into the lane's folder instead, after checking it against the package's `checksums.json`, and pass its path through a mount or the lane's env. `--ozone-platform=headless --ozone-override-screen-size=W,H` runs the app headless with its windows shown as usual, and screenshots work.
- **Screenshots on an evidence branch**: `proof pr --images <base-url>` shows screenshots from wherever they're hosted; pushing them to a separate evidence branch (so they never land in the code branch) is still by hand. Ask before pushing.
- **Which evidence came from the real app**: mark in the manifest the rules judged on an e2e lane, so a reader can tell a trace of the real app from a simulation's.
- **Mark live scratch checkouts**: `proof-variant-*` folders in the OS temp folder carry no owner, so a cleanup can't tell a live run's checkout from a leftover; write the owning pid in each and let a cleanup skip live ones.
- **One `.gitignore` warning per feature**: `proof lint <feature>` repeats the root `.proof/` warning once per part.
- **Hide the real home in the sandbox**: today it stays readable (only writes and the network are stopped). Hiding it needs every path a run reads (node, the repo, caches) bound back in.

## Environment

- A build command that writes into `node_modules` (a postinstall, a native rebuild) writes through the scratch checkout's links into the original checkout's packages. Scratch checkouts now have their own `node_modules` folders with workspace packages pointing into themselves (spec, "How a variant runs"); copying an entry a build writes to is still to do.

## Bugs from a rabbit-warren export (`wrn <archive>`)

A `## Bugs` entry could come from a whole working state exported by rabbit-warren (`wrn export`: git changes, patched `node_modules` files, linked packages), for bugs that live partly outside the repo. proof doesn't support it yet, and lint reports a `wrn` source as an error, because `wrn import --into <dir>` can't yet put an archive into a scratch checkout without touching anything else:

- Extras (tracked files outside the repo) are restored to their absolute original paths.
- Every other repo in the session falls back to its original checkout, so a multi-repo session writes into the user's real repos.
- `node_modules` diffs are applied to `<target>/node_modules`, which in a variant's worktree is a symlink to the original checkout's packages.
- The restore may recreate or switch a branch, and branches are shared by every worktree of a repo.
- `import` adds the session to wrn's own store (`WRN_HOME`).

What wrn would need, for proof to drive it: `wrn apply <archive> --into <dir> --repo <root-commit>` as a pure materialize step: apply only that repo's git changes onto the detached checkout in `<dir>`, write `node_modules` diffs into a modules folder proof names (a copy it owns, not the symlink), skip extras, never create or move a branch, and leave the session store alone (or take a scratch `WRN_HOME`). Advertised in `wrn capabilities --json` (e.g. `apply-into`), so proof can check for it before using it.
