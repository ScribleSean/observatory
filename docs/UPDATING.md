# Updating

`npm run update` brings your Observatory folder up to the latest version of the branch it tracks and keeps your own local changes. It only runs when you start it. It changes nothing on its own, sends nothing anywhere and opens no network listener.

## Commands

| Command | What it does |
| --- | --- |
| `npm run update` | Checks the folder, fetches, shows what will change, fast-forwards, re-applies your local patches, installs dependencies when the lockfile changed, runs `npm run setup`, then `npm run doctor`. |
| `npm run update -- --dry-run` | Shows everything the update would do, including whether each local patch still applies, and changes nothing. |
| `npm run update -- --json` | Prints one JSON result on stdout for tools. Progress goes to stderr. |
| `npm run update -- --no-fetch` | Uses the copy of the upstream branch fetched last time instead of fetching. |
| `npm run update -- --abandon` | Forgets a stopped update that could not be picked up. It changes no file in the folder. |
| `npm run patch:save -- <name>` | Saves the folder's uncommitted changes as `local-patches/<name>.patch`. Add `--replace` to save over an existing patch. |
| `npm run doctor -- --json` | Prints the doctor's checks as JSON. |

The first time, a folder older than this page has no `npm run update`. Run `git pull` and `npm run setup` once by hand.

## What the update checks first

It stops before changing anything when:

- the folder is not a git checkout of Observatory, or HEAD is not on a branch,
- the branch tracks no remote branch, or the remote shares no history with the folder,
- your Node is older than this version or the new version needs,
- a merge, rebase, cherry-pick or bisect is in progress, or another update is running,
- the folder has changes that are not saved as a local patch (ignored files, such as `node_modules`, do not count),
- a file is marked `assume-unchanged` or `skip-worktree`, so git would not see an edit in it,
- the new version adds a file where this folder already has an ignored file, which the update would overwrite,
- your branch has commits the remote does not have, so it cannot fast-forward,
- a local patch does not apply to the new version.

If git cannot fast-forward after all, for example because a file is locked, the update puts your patches back and stops with git's message. It only fast-forwards. It never runs `git reset --hard`, `git clean` or a forced operation, and it never discards uncommitted work.

## Keeping your own changes

Keep changes you make to Observatory as patches in `local-patches/`. Git ignores that folder, so the patches never conflict with an update and are never committed.

1. Make your change in the folder.
2. Save it: `npm run patch:save -- 01-my-change`. The folder is not changed, and your change stays in place.
3. Run `npm run update`. It takes your patches out, fast-forwards, and applies each patch again with `git apply --3way`, in name order. Afterwards your changes are back in the folder, unstaged, as before.

Patches apply in name order, so start names with a number (`01-`, `02-`) to choose the order. A second `patch:save` saves only what is new on top of the patches already saved, so each change is saved once. To change a saved patch, edit the folder and run `npm run patch:save -- <same name> --replace`.

The working folder must hold exactly your saved patches, or nothing at all, before an update. Anything else stops the update and is named, so you can save it as a patch or commit it.

When a patch no longer applies to the new version, the update stops before anything moves and names the patch and the files it conflicts in. Your folder stays as it was. To go on: move that patch out of `local-patches/`, update, make the change again, and save it again.

## If it stops partway

The update records its plan in the git folder before its first change. If it is interrupted, by Ctrl+C, a closed terminal or a crash, run `npm run update` again. It works out which step it reached and finishes the update. If a patch fails after the fast-forward, it puts the folder back on the commit it started from, with your patches applied as before.

If the folder changed after the stop, the update leaves it alone and prints the commit and the saved git tree it started from, so nothing is lost. Compare with `git diff <tree>`, put the folder the way you want it, then run `npm run update -- --abandon`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Updated, already up to date, or (with `--dry-run`) the update would go ahead. |
| 1 | The update stopped partway. Run it again to finish or put the folder back. |
| 2 | Refused before changing anything. The message says why. |
| 3 | A local patch conflicts. The folder is as it was before the update. |
| 4 | The code was updated, but `npm ci` or `npm run setup` failed. Fix the problem, then run the update again. It picks up at that step. |
| 5 | Updated, and `npm run doctor` lists something to fix. |

`npm run doctor` exits 0 when nothing needs a fix and 1 otherwise.

## JSON fields

`npm run update -- --json` prints one object. Fields are added, never renamed. `schema` changes only if a field changes meaning.

| Field | Meaning |
| --- | --- |
| `schema` | `1`. |
| `result` | `updated`, `up-to-date`, `would-update`, `would-resume`, `refused`, `conflict`, `setup-failed`, `doctor-attention`, `error`, `abandoned` or `nothing-to-abandon`. |
| `exitCode` | The exit code above. |
| `dryRun`, `resumed` | Whether this was a dry run, and whether it picked up a stopped update. |
| `branch`, `remote`, `remoteUrl` | The branch, its remote, and the remote's address without any user name or token. |
| `from`, `to` | Full commit hashes before and after. |
| `commitCount`, `commits` | The number of new commits, and up to 50 as `{sha, subject}`. |
| `changelog` | Up to 50 lines added to `CHANGELOG.md`. |
| `lockfileChanged` | Whether `package-lock.json` changes, so `npm ci` runs. |
| `patches` | Each local patch as `{name, status, files}`. `status` is `applies`, `conflicts` or `not-checked`. |
| `conflict` | `{patch, files}` for the patch that stopped the update, or `null`. |
| `dirty` | Files with changes that are not saved as a patch, when that stopped the update. |
| `steps` | `{name, status}` for `fetch`, `fast-forward`, `apply-patches`, `install`, `setup` and `doctor`. `status` is `done`, `skipped`, `failed` or `would-run`. |
| `doctor` | The doctor's own JSON (`{schema, ok, checks}`), or `null` when it did not run. |
| `message` | One plain sentence: the result. |
| `recovery` | What to do next when something stopped, or `null`. |

`npm run doctor -- --json` prints `{schema: 1, ok, checks: [{ok, text, fix}]}`. A check's `ok` is `true` when fine, `false` when it needs the `fix`, and `null` for a note.

## Steps for a coding agent

Follow these in order. Stop and report at the first step that says to.

1. Run `npm run update -- --dry-run --json` in the Observatory folder and read `result` and `exitCode`.
2. If `result` is `up-to-date`, report that and stop.
3. If `exitCode` is 2 and `dirty` is not empty, the folder has unsaved local changes. Do not discard them. Save them with `npm run patch:save -- <name>` and only if the user asked for that change to be kept. Otherwise report the files and stop.
4. If `exitCode` is 2 for any other reason, report `message` and `recovery` and stop.
5. If `exitCode` is 3, report `conflict.patch` and `conflict.files` and stop. Do not edit or delete the patch unless the user asks.
6. If `result` is `would-update` or `would-resume`, run `npm run update -- --json` and read `exitCode`.
7. Exit 0: report `message`. Exit 5: report `message` and each `doctor.checks` entry with `ok: false`, with its `fix`.
8. Exit 1 or 4: run `npm run update -- --json` once more. If it still fails, report `message` and `recovery` and stop.
9. Exit 3: report as in step 5. The folder was put back.
10. Never run `git reset --hard`, `git clean`, `git checkout -- .`, `git stash` or a forced push or pull to get past a refusal.
