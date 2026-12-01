---
name: graph
description: Read a repo's import graph in under a second. Shows what depends on a file and which tests cover it, whether a helper already exists, and what a branch changed structurally. Use before editing a shared file or adding a helper, client or store.
---

# Graph

A fast read of the import graph, for the moments a text search answers slowly or only in part. It needs `node`, and `git` for `--diff`.

```sh
G="${CLAUDE_PLUGIN_ROOT}/scripts/graph.mjs"
node "$G" --impact <file>   # before editing: dependents, and the tests that cover the file
node "$G" --owners <word>   # before adding a helper: files and exports that already own the concept
node "$G" --diff <base>     # before shipping: new cycles, new cross-module edges, hubs touched
node "$G" --cycles          # every runtime import cycle
node "$G" --help
```

## Reading the output

- `tests (N)` lists the nearest tests first. Those are the ones to run after the edit.
- A `note:` line counts imports it could not resolve. Treat the files it names as unseen.
- `clean` means no import-level finding, and exit 0 means it ran. Neither says the change is safe.
- `--owners` takes one distinctive word. Several words are matched as any-of.

## One instrument

It sees static imports and nothing else: not runtime wiring, config keys, data formats, or whether the design is right. Ownership, fan-out and what a change can break are still yours to reason about; this only makes the import part quick.
