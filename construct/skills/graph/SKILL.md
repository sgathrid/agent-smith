---
name: graph
description: Read a repo's import graph and hidden seams in under a second. Shows static dependents, covering tests, existing owners, plus non-imported peers linked by git co-change, contract tags, or shared env and data-file names. Use before editing a shared file or adding a helper, client or store.
---

# Graph

A fast read of static imports and three non-import seam signals, for the moments a text search answers slowly or only in part. It needs `node`, and `git` for `--diff` and co-change history.

```sh
G="${CLAUDE_PLUGIN_ROOT}/scripts/graph.mjs"
node "$G" --impact <file>   # before editing: dependents, tests, contracts, co-changed & boundary peers
node "$G" --owners <word>   # before adding a helper: files and exports that already own the concept
node "$G" --diff <base>     # before shipping: cycles, boundary crossings, hubs, untouched peers
node "$G" --cycles          # every runtime import cycle
node "$G" --help
```

## Reading the output

- `tests (N)` lists the nearest tests first. Those are the ones to run after the edit.
- `contracts (N)` lists peers declared via `LINT.IfChange`/`LINT.ThenChange` or `@seam <id>` comments (including docs or configs).
- `co-changed (no import)` lists non-imported files that historically changed alongside the target, with raw commit counts (`shared/target`, `shared/peer`). Check them for shared data formats, commands or mirrored adapters.
- `shared boundaries (no import)` lists files in other modules referencing the same env var or data/IPC filename (`*.json`, `*.jsonl`, `*.lock`, `*.sock`, `*.db`) with no static import.
- In `--diff`, `untouched contracts`, `untouched co-changed peers` and `untouched boundary peers` flag likely forgotten twins that the branch did not edit.
- A `note:` line counts imports it could not resolve. Treat the files it names as unseen.
- `clean` means no graph or seam finding, and exit 0 means it ran. Neither says the change is safe.
- `--owners` takes one distinctive word. Several words are matched as any-of.

## One instrument

It sees static imports, git co-change, declared contract tags, and shared env or data-file names. It still does not see arbitrary wire strings, runtime hook or event ordering, semantic drift under matching formats, or whether the design is right. Read the peers it surfaces and grep for any command or wire literal you spot in the code.
