# providers/ — spawning and observing workers

This directory owns **how workers are started and watched**. It is the only
layer that speaks CLI dialects. Everything else is provider-agnostic and `harness/`
reads state that workers write themselves; neither parses agy/Codex/OpenCode/
Kimi/Anthropic JSON.

Non-negotiables, enforced in `ndjson.ts` so no adapter can quietly break them:

- **No TTY, no PTY, ever.** stdio is `['ignore'|'pipe', 'pipe', 'pipe']`. This
  is the claude-squad trap: a PTY merges stderr into stdout and destroys NDJSON
  framing, so "just wrap it in a pty" makes every event parser wrong.
- **stdin is `ignore` by default.** Codex reads stdin when it is a pipe and will
  block forever waiting for input nobody sends, and the other argv-prompt
  adapters do not read stdin. The one exception is a `Provider.liveInput`
  adapter (currently `claude`), which passes a `LiveInput` to `runNdjsonWorker`:
  its stdin is a pipe carrying the initial prompt and mid-turn stream-json
  messages, and the adapter closes stdin when the turn's result arrives.
- **Exit code is corroboration, never proof.** A job that produced no work is a
  failure even at exit 0. See "The denial trap" below.
- **Every terminal path resolves `waitForResult()`** — success, error, timeout,
  cancel, and the awkward ones (process died with no terminal event).

## The Provider interface

```ts
interface Provider {
  name: string;
  available(): Promise<boolean>;
  spawn(spec: SpawnSpec): Promise<WorkerHandle>;
  describeSandbox?(spec: Pick<SpawnSpec, 'unrestricted' | 'readOnly' | 'artifactPath'>): SandboxInfo;
  readonly supportsEffort?: boolean;
  readonly defaultUnrestricted?: boolean | 'always';
  readonly liveInput?: boolean; // true only for claude
  harnessDefaults?(): { model?: string; effort?: string };
  listModels?(options?: ListModelsOptions): Promise<ModelCatalog>;
}

interface WorkerHandle {
  id: string;
  stateDir: string;
  cancel(): void;
  waitForResult(): Promise<JobResult>;
  onEvent(listener: (event: ProviderEvent) => void): () => void; // additive
  readonly events: AsyncIterable<ProviderEvent>;               // additive
  send?(text: string): boolean;                                // liveInput providers only
}
```

`spawn()` rejects **only** when the process cannot start at all (ENOENT, bad
cwd). Once running, every outcome — including an instant crash — arrives through
`waitForResult()`, never as a rejection.

`onEvent` and `events` are additive beyond the four members in the original
brief. Live progress is the entire point of this project, so an interface that can only report at the end does not serve the thesis. `onEvent`
is the push form a store writer wants; `events` is the async-iterable form for
draining and tests. Both feed the same bus.

### JobStatus

`'success' | 'error' | 'denied' | 'timeout' | 'cancelled' | 'malformed' | 'spawn-failed'`

`'denied'` exists as a first-class member because collapsing it into `error`
destroys the only information an operator needs. `'malformed'` means the process
ended but we never saw a terminal event — a crash, an OOM kill, or a CLI whose
output format changed. It is deliberately distinct from `'error'`.

## Per-provider invocation

Exact argv. All five are spawned with piped stdio and no TTY.

### agy (Antigravity) — `agy.ts`

```
agy --print=<prompt> --output-format stream-json
    [--model <id>] [--effort <low|medium|high|xhigh|max>]
    [--print-timeout <dur>] [--add-dir <dir>]...
    [--dangerously-skip-permissions] [--conversation <id>]
```

- `--print=` **must** use the attached form. `--print <prompt>` with a space
  makes agy consume the next token; with a multi-word prompt that silently
  splits the prompt and leaves a stray word as a positional.
- `--effort` is only emitted when the model id does not already carry an effort
  suffix (`gemini-3.8-flash-high` → skip it, it is already encoded).
- `--print-timeout` is a Go duration; `SpawnSpec.timeoutMs` is converted
  (`toGoDuration`) and we *also* enforce the budget ourselves.

**Verified by executing** against the live binary. Event shapes:
`{event:'init'}`, `{event:'step_update', step_update:{step_index, state, step_type,
tool_name, tool_info:{name,parameters,output,error}, text_delta, duration_seconds,
usage}}`, `{event:'result', result:{conversation_id,status,response,duration_seconds,
num_turns,usage,denied_actions?}}`. `step_type` observed: `tool`, `agent_response`,
`user_input`, `system_message`, `error_message`, `checkpoint`. `state`:
`ACTIVE` | `DONE` | `ERROR`.

ACTIVE and DONE arrive as separate records for the same `step_index`, and only
ACTIVE carries `tool_info.parameters` — the adapter remembers per-step state so
the DONE record is not useless on its own.

On `--conversation`, `result.usage` is cumulative (verified on agy 1.5.29).
Resumed jobs count this invocation's terminal step counters once per step index.
No step counters means unknown usage, not a zero or the conversation total.

### agy team observation — `agy-team.ts`

An agy worker can start its own sub-agents (a `/swarm` team, or `invoke_subagent` helpers).
Agent Smith observes them and never runs or steers them. `agy-team.ts` reads agy's own state,
read-only, under `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/` (the root
is `AGENT_SMITH_AGY_BRAIN`): `swarm/members.json`, `swarm/board.jsonl`, `swarm/plan.json`,
`subagents/*.json`, and each member's `logs/chunks/transcript/*.jsonl`. It reads only under that
root, opens no network connection and never throws. It returns null, so nothing is shown, when
the files are missing or not in the expected shape.

The reader is polled every `AGY_TEAM_POLL_MS` (2 s) while the worker runs, by a `sidecar` hook
of `runNdjsonWorker` (see Event contract). `createAgyTeamWatch` in `agy.ts` emits a `team`
event only when the snapshot changes. A `team` snapshot replaces an older one still waiting in the
`events` queue, so a slow consumer never holds a whole team per poll. The reader reports `working`, `waiting`,
`done` or `killed`, following agy's own swarm board rules. Readers of `team.json` turn `working` into
`stopped` when the worker's run has ended or the member has not acted since the turn began (`settleTeam`).

### The denial trap

agy runs headless and **cannot prompt for tool permission**, so a tool needing
approval is auto-denied. Verified live:

```
{"event":"result","result":{"status":"SUCCESS","response":"",
  "denied_actions":[{"action":"command","display_name":"RunCommand"}]}}
$ echo $?   →   0
```

Exit 0. `status` is the string `"SUCCESS"`. `response` is empty. Every naive
integration reports a successful job that did nothing, and a chained
implement→review pipeline then reviews a patch that was never written and reports
green. That is worse than a crash, because it is quiet.

Four independent detectors, because each fails in a different situation:

1. `result.denied_actions` non-empty → `'denied'` (primary)
2. `tool_info.error.type === 'TOOL_ERROR'` matching agy's own denial wording →
   `'denied'` (early signal, before the result event)
3. `status !== 'SUCCESS'` → `'error'`
4. `status === 'SUCCESS'` **and** empty response **and** tool calls were made →
   `'denied'`, never `'success'` (last-resort net)

Detections 1 and 2 fail the job only when the denied work is missing. If agy still
finishes with `SUCCESS`, exit 0 and a non-empty report, the result is `'success'`
with each denial marked `nonfatal`, and the forge reports it as a warning, the same
as a claude worker whose report arrived despite denied tools.

Detection 4 is deliberately paranoid: a model that burned tokens and made tool
calls but produced no final text, with no explicit denial, is a failure shaped
like a success. The genuinely-empty case (no tool calls) is allowed to pass.

The fix is upstream too — `unrestricted: true` adds
`--dangerously-skip-permissions` — but detection stays, because a config-level
allow-rule can still deny one command and the flag does not override an
explicit deny.

### codex — `codex.ts`

```
codex exec --json --skip-git-repo-check -c approval_policy="never" -C <cwd>
    [--model <id>] [-c model_reasoning_effort=<effort>] [--add-dir <dir>]...
    (-s <read-only|workspace-write> | -c default_permissions=... | --dangerously-bypass-approvals-and-sandbox)
    <prompt>

codex exec resume <thread_id> --json --skip-git-repo-check -c approval_policy="never"
    [--model <id>] [-c model_reasoning_effort=<effort>]
    (-c sandbox_mode=<mode> | -c default_permissions=... | --dangerously-bypass-approvals-and-sandbox)
    <prompt>
```

Flags re-checked against `codex exec --help` and `codex exec resume --help` on
0.172.0; JSONL event and item shapes checked against `codex-rs/exec/src/exec_events.rs`
at `rust-v0.172.0`. The last live end-to-end run was on 0.160.1.

`-c approval_policy="never"` is always passed on both `exec` and `exec resume`
so headless workers never inherit an interactive/reviewer policy that rejects
actions. Cancellation and timeout send `SIGINT` first (escalating to `SIGKILL`
after 5 s) because `codex exec` only traps `SIGINT` to send `turn/interrupt` and
record the abort in thread history; other providers use `SIGTERM`→`SIGKILL`.

Events observed live: `thread.started` (`thread_id`), `turn.started`,
`item.completed` (`item:{id,type:'agent_message',text}`; an `agent_message`'s text is read
from `item.completed` only, so one item is one message), `turn.completed` (`usage:{input_tokens,cached_input_tokens,cache_write_input_tokens,
output_tokens,reasoning_output_tokens}`). `cached_input_tokens` maps to
`cacheReadTokens` so consumers can sum across providers. No `total_tokens` — left
undefined rather than invented.

Two verified gotchas:

- **stdin.** "If stdin is piped and a prompt is also provided, stdin is appended
  as a `<stdin>` block." Our `stdio[0]='ignore'` is a closed fd, not a pipe, so
  codex does not enter that path. Changing it to `'pipe'` hangs forever.
- **Untrusted directory.** Outside a git repo codex prints
  `Not inside a trusted directory and --skip-git-repo-check was not specified.`
  and writes **nothing** to stdout — not even an error event. We always pass
  `--skip-git-repo-check`: refusing to run because there is no `.git` is not a
  useful policy for an orchestrator. Absence of a result event is a reachable
  failure mode and maps to `'malformed'`.

`unrestricted:false` → `-s workspace-write`, not `read-only`: a review stage
that cannot write a scratch note cannot work, and there is no approval mechanism
in headless mode to hang on.

### opencode — `opencode.ts`

```
opencode run --standalone --format json
    [--model <provider/model#variant>] [--auto] [--session <id>] <prompt>
```

**This is the least-verified adapter. Read the section at the bottom.**

`--standalone` is passed because `run` otherwise talks to a *background server*:
the process we spawn is not the process doing the work, so `cancel()` does
nothing and a "finished" worker leaves a server running.

`addDirs` is **deliberately ignored**. The v2 docs list `--dir`, but it is not
in `opencode run --help` on v2.0.26 and passing it makes the CLI print usage and
exit non-zero — a guaranteed spawn failure. There is a regression test pinning
this, because the stale docs make it look like an oversight.

Unlike the others there is no way to express a restricted run: `unrestricted:false`
omits `--auto` and relies on the agent's configured permissions.

### kimi — `kimi.ts` (Kimi Code CLI)

```
kimi --output-format stream-json
    [--model <alias>] [--session <id>] [--add-dir <dir>]...
    -p <prompt>
```

This is **Kimi Code CLI** (`MoonshotAI/kimi-code`), not the archived Python
`kimi-cli`. The CLI surface and the stream-json schema are source-verified from
that repository (`cli/commands.ts`, `cli/options.ts`, `cli/prompt-render.ts`,
`cli/v2/run-v2-print.ts`) and live-verified on 2.1.1 for a fresh turn, resume
and `provider list --json`.

- **Print mode is always unrestricted.** `run-v2-print.ts` calls `forceAuto()`,
  setting the session to the `auto` permission policy before the turn. There is
  no flag to restrict it and no approval prompt; `--yolo` is rejected alongside
  `-p`. `unrestricted` is therefore always true for kimi, and a requested
  `readOnly` is not enforced. Static deny rules in `config.toml` still apply.
- **No per-run effort flag.** Effort comes from `[thinking].effort` or a model
  alias's `default_effort` in `config.toml`. `SpawnSpec.effort` is dropped at
  the service boundary, `job.json` records none, and the ack warns; the adapter
  also emits an event for direct callers. Discovered models report `efforts: []`
  rather than inviting a knob the adapter cannot turn.
- **Resume.** `--session <id>` resumes an existing session, but only from the
  directory that created it: a different cwd exits 1 with "Session ... was
  created under a different directory". `follow_up` and `steer` keep the original
  job's cwd, so the normal path is fine; passing a different cwd with `--session`
  fails loudly. A fresh run
  learns its id from the final `role:"meta", type:"session.resume_hint"` line.
  The adapter never emits `--continue`: it is cwd-ambiguous and would let
  parallel workers collide.
- **Stream-json shape.** `role:"assistant"` carries `content` and `tool_calls`;
  `role:"tool"` carries `tool_call_id` and `content`; retries and the resume hint
  are `role:"meta"`. Thinking deltas and token usage are not emitted in JSON
  mode, so `usage` stays absent rather than invented. `ToolResultEvent.isError`
  is dropped by the upstream writer; an `isError`/`status:"error"` field inside a
  serialized result is honoured when present, otherwise the activity is `done`
  and the failure text remains in its output. The writer flushes a tool call
  only when the step or its result arrives, so there is no in-flight tool line:
  a long command is a silent gap until it finishes.

### claude — `claude.ts` (the prober / moderator)

```
claude -p --input-format stream-json --replay-user-messages
    --output-format stream-json --verbose --forward-subagent-text
    [--model <id>] [--effort <low|medium|high|xhigh|max>]
    [--add-dir <dir>...]
    (--dangerously-skip-permissions | --permission-mode dontAsk --permission-prompts none [--allowedTools ... --disallowedTools ...])
    [--resume <conversation>]
    [--bare | --setting-sources <list>]
```

Verified by `--help` on 2.1.295, live execution, and live `stream-json` input
verification on 2.1.331.

- **Live input (`liveInput: true`).** The prompt is **not** on argv.
  `ClaudeLiveInput` writes the initial prompt as the first stream-json user
  message on stdin, followed by any `WorkerHandle.send(text)` messages while
  the turn runs. A message written while a tool runs does not interrupt it;
  Claude injects it at the next tool round of the same turn.
  `--replay-user-messages` re-emits each stdin user message on stdout at the
  moment Claude reads it, and the translator emits `{kind: 'user-message', at, text}`
  (the initial prompt's replay is swallowed). That replay is the only proof of
  delivery: any message written to stdin that was not replayed before the
  process exits is returned in `JobResult.unreadInput` so the caller can deliver
  it on the next turn. When the `result` event arrives, the adapter ends stdin
  so `claude` exits cleanly instead of waiting for further input.
- `--verbose` is required for the full event stream under `--print`.
- `--forward-subagent-text` is what makes a moderator usable: without it a
  subagent's reasoning is invisible, and a moderator that cannot see what the
  prober did is just another proposer. Subagent text arrives with
  `parent_tool_use_id` set; we prefix it `[subagent]` and deliberately **exclude**
  it from `JobResult.response`, so a subagent's chatter cannot corrupt the
  moderated output.
- `unrestricted:false` uses `--permission-mode dontAsk --permission-prompts none`,
  **not** `manual`. `manual` in print mode waits for an approval that can never
  arrive, so a restricted run would hang until the timeout. `dontAsk` denies
  without prompting so it fails loudly instead of stalling. When `readOnly` is
  also true, `sandboxPlan` adds `--allowedTools` (Read, Grep, Glob, and
  inspection Bash commands) and `--disallowedTools Edit Write NotebookEdit` so
  read-only is enforced (`readOnlyEnforced: true`; a read-only pipeline stage
  may still write its single `artifactPath`).
- **Hooks run headless.** A `SessionStart` hook from local config fired during
  verification and injected company knowledge into the run. A headless moderator
  can therefore be steered by whatever hooks happen to be configured. Defaults to
  `--setting-sources user`; `AGENT_SMITH_CLAUDE_BARE=1` switches to `--bare`
  (no hooks, no CLAUDE.md, keychain auth disabled) for a hermetic run.
- **No `--print-timeout` equivalent.** The budget is enforced entirely by our
  SIGTERM→SIGKILL escalation.

## UNVERIFIED / needs testing

Flag *existence* was checked against `--help` on every CLI. Flag *semantics* and
success-path event shapes were only verified where a run actually succeeded.

**kimi — live-verified for turns, tools and resume.** `kimi 2.1.1` returned
`OK` in 7.9 s, `RESUMED` in 6.2 s from the captured session id, and one Bash
activity step (input plus result, file written) in 6.8 s. Retry meta and
`--add-dir` remain source-verified only. The parser treats unknown roles/meta
types as notices with their payload preserved, so any drift shows up rather
than being silently dropped.

**opencode — least trustworthy.** I never observed a successful run. Both attempts
failed at the provider layer (`provider.quota` HTTP 402 "Insufficient account
funds", `provider.no-route` "Model unavailable"). That is an account problem, not
a flag problem, but it means:

- **Success-path event names are UNVERIFIED.** OpenCode's documented SSE
  vocabulary (`message.part.updated`, `session.idle`, `session.error`) is the
  *server* bus; `run --format json` is documented only as "raw JSON events" and
  probably emits the same, but "probably" is not verification.
- Token field names are UNVERIFIED; both snake_case and Vercel-AI-style
  (`promptTokens`/`completionTokens`) spellings are accepted.
- `--standalone` runtime behaviour is unconfirmed (does it really isolate the
  server?).

Mitigation: the parser is **defensive, not precise**. Text, tool calls and usage
are extracted by content rather than event name; every unrecognised type is
emitted as a `notice` naming the type; and exit-0-with-no-text maps to
`'malformed'` with an error that says the likeliest cause is a parser gap, not an
empty model response. **Nothing is ever silently dropped.** The first run against
a funded account should be treated as a discovery run — read the
"unrecognised event type" notices and extend the parser.

**codex.** Event and item shapes (`item.started`/`updated`/`completed`,
`agent_message`, `reasoning`, `command_execution`, `file_change`,
`mcp_tool_call`, `collab_tool_call`, `web_search`, `todo_list`, `error`, and
status enums including `declined`) are verified against `exec_events.rs` at
`rust-v0.172.0`. No live run has been performed since 0.160.1, so tool-call
items, resume, and `SIGINT`-interrupt behaviour are source-verified rather than
live-observed; message-text fallback denial detection remains unverified.

**claude.** `user` messages carrying `tool_result` are documented but absent
from my run (no tool calls). `--max-turns` accepted in print mode is untested.

**agy.** Highest confidence: full event schema verified against both the live
binary and ~14 900 archived records. `--sandbox`, `--log-file`, `--project` are
deliberately not passed; `--project` has no `SpawnSpec` field and is a harness
concern.

**Not tested at all:** concurrent spawn of many workers per provider (the
concurrency cap lives outside this layer), and behaviour when a live worker
ignores its first signal (`SIGTERM`, or `SIGINT` for codex) mid-tool-call
(escalation to `SIGKILL` after 5 s is implemented and exercised with fake
workers).

## Environment overrides

Each adapter honours an env var so a non-PATH install needs no code change, and
`registry.binaryFor()` surfaces it so "provider not found" says which command was
looked for.

| Var | Effect |
|---|---|
| `AGENT_SMITH_STATE_DIR` | Root for provider-written state. Default `~/.agent-smith/state`. |
| `AGENT_SMITH_AGY_BIN` / `_CODEX_BIN` / `_OPENCODE_BIN` / `_CLAUDE_BIN` / `_KIMI_BIN` | Binary name or absolute path. |
| `AGENT_SMITH_AGY_BRAIN` | Root of agy's conversation state that `agy-team.ts` reads. Default `~/.gemini/antigravity-cli/brain`. |
| `AGENT_SMITH_CODEX_MODEL` / `_CODEX_SANDBOX` | codex `-c model=` / `-s` override. |
| `AGENT_SMITH_HOME` | Root for alias resolution (`aliases.ts`). Falls back to `~`. Not used by `stateRoot()`. |
| `AGENT_SMITH_CLAUDE_HOME` / `CLAUDE_CONFIG_DIR` | Claude config dir. Falls back to `~/.claude`. |
| `AGENT_SMITH_CODEX_HOME` / `CODEX_HOME` | Codex home. Falls back to `~/.codex`. |
| `AGENT_SMITH_KIMI_HOME` / `KIMI_CODE_HOME` | Kimi config dir: `config.toml` default model; managed `credentials/kimi-code.json` only for explicit account reads. Falls back to `~/.kimi-code`. |
| `AGENT_SMITH_CLAUDE_SETTING_SOURCES` | `--setting-sources` value; empty string omits the flag. |
| `AGENT_SMITH_CLAUDE_BARE=1` | Use `--bare`. |

## stateDir layout

Uniform across all five providers, created before `spawn()` resolves so a
consumer can tail immediately:

```
<stateDir>/events.jsonl   normalized ProviderEvent, one JSON per line
<stateDir>/argv.json      the exact argv + cwd we spawned with
<stateDir>/stderr.log     the child's stderr, verbatim (4 MB cap)
<stateDir>/result.json    the JobResult, written on completion
```

## Event contract

`providers/types.ts` defines a **self-contained** `ProviderEvent`, `TokenUsage`,
`JobStatus` and `JobResult`. `ProviderEvent` is a union of ten variants
(`started` / `text` / `activity-start` / `activity-update` / `activity-end` /
`usage` / `notice` / `heartbeat` / `user-message` / `team`) with tool input and output
already truncated to `SpawnSpec.maxOutputChars`, so the store never receives a
multi-megabyte cargo-clip dump. `heartbeat` is emitted on the live bus every
`HEARTBEAT_MS` (30 s) and never written to `events.jsonl`. `user-message` is
emitted when a `liveInput` provider replays a message sent through
`WorkerHandle.send()`. `team` carries the agy worker's sub-agents (`Team` and
`MemberView`s) and is emitted only on change, also never written to `events.jsonl`.

### Sidecar hook

`runNdjsonWorker` takes an optional `sidecar(emit)` (in `ndjson.ts`). It runs for the life of
the child and can observe something beside the stream. Its `emit` puts events on the bus only,
never in `events.jsonl`, like heartbeats. Its `stop()` runs once at exit, before `buildResult`,
and may emit one last time. Only agy uses it, for the team observation above.

Two deliberate choices:

- **There is no `'finished'` event.** `waitForResult()` is the single completion
  channel, so a consumer cannot disagree with itself about whether a job ended.
  A consumer that wants a terminal event on the bus should synthesise it
  rather than have providers emit one.
- **`notice` level is about presentation, not job status.** A `level:'error'`
  notice can accompany a successful job (e.g. a retried API call). Only
  `JobResult.status` decides success.

`TokenUsage` leaves counters optional and never fabricates a zero: agy reports
`total_tokens` but no `cache_write`; codex reports no `total_tokens`;
Anthropic reports `cache_creation_input_tokens`. Inventing a total in any one
adapter would make cross-provider totals wrong in a way that is hard to notice.

`JobResult.response` is the final assistant message for every provider, not all prose from the run.

An assistant `text` event carries `messageKey`, naming the provider message it belongs to: the
agy step index, the claude and opencode message id, the codex `agent_message` item id, a
per-message counter for kimi. All texts of one message share it. `JobResult.answerKey` is the
key of the message `response` came from. It is absent when the response came from a provider's
result field with no streamed text, or from text with no key. When claude's result field
replaces the last streamed message, the key stays that message's. The forge writer uses the pair to
keep the answer in `result.md` alone (see docs/ARCHITECTURE.md).