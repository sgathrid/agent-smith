# Configuration reference

Everything listed here is read by the code today. See [ARCHITECTURE.md](ARCHITECTURE.md)
for how the pieces fit.

## `models.json` (aliases and per-mode defaults)

Optional. No built-in aliases or cross-provider presets exist; without a file, requests pass
through unchanged and each harness uses its own configured default.

| File | Scope |
|---|---|
| `<repo>/.agent-smith/models.json` | project (`<repo>` = the MCP server's repo) |
| `<home>/.agent-smith/models.json` | user; `<home>` = `$AGENT_SMITH_HOME`, else `os.homedir()` |

Both are read on every `spawn_job`, `follow_up`, `run_pipeline` and `list_capabilities`
call (no caching, no restart needed). A missing file is fine; unreadable/invalid JSON or bad
entries are skipped and reported as `models.json: ...` ack `warnings` and
`aliasConfigErrors` in `list_capabilities`.

```json
{
  "aliases": {
    "fast":   { "provider": "codex",  "model": "gpt-5-mini", "effort": "low" },
    "deep":   { "provider": "codex",  "model": "gpt-5.4",    "effort": "high" },
    "gemini": { "provider": "agy" }
  },
  "roleDefaults": { "review": "deep", "moderate": "deep" }
}
```

- Alias name: `^[a-z0-9][a-z0-9._-]*$`. `provider` required, one of `agy|codex|opencode|claude|kimi` (`claude` and Claude models require `AGENT_SMITH_ALLOW_CLAUDE=1`);
  `model` and `effort` optional strings.
- `roleDefaults` keys: `implement|review|moderate|verify`; value must name an alias.
- Precedence: a project alias replaces a user alias of the same name wholesale (no field
  merge). Project `roleDefaults` win per mode; a `roleDefaults` entry pointing at an unknown
  alias is dropped with an error (the user's entry is not resurrected).
- Resolution order per request: (1) `model` equals an alias name -> alias supplies provider
  and model; call `effort` beats alias `effort`; a different call `provider` is an error;
  (2) no `provider` and no `model` and the mode has a `roleDefaults` alias -> that alias
  (`effort` still overridable); (3) call values as given. `spawn_job` acks add `aliasApplied`
  and `aliasSource` (`alias|roleDefault`). `follow_up` expands aliases but never applies
  `roleDefaults`. `run_pipeline` expands aliases in explicit stages and uses `roleDefaults`
  for the default implement/review/moderate stages.
- The resolved model/effort are then checked against the provider catalog (see
  ARCHITECTURE.md, validation).

## Environment variables

Only variables the code reads.

| Variable | Read by | Default | Effect |
|---|---|---|---|
| `AGENT_SMITH_AGY_BIN` | `providers/agy.ts` | `agy` | Binary to exec/probe. A value containing `/` is checked directly for executability instead of searched on `PATH`. |
| `AGENT_SMITH_AGY_BRAIN` | `providers/agy-team.ts` | `~/.gemini/antigravity-cli/brain` | Root of agy's conversation state. The team observer reads each worker's sub-agents from `<root>/<conversation>/.system_generated/` (read-only). |
| `AGENT_SMITH_CODEX_BIN` | `providers/codex.ts` | `codex` | Same, for codex. |
| `AGENT_SMITH_OPENCODE_BIN` | `providers/opencode.ts` | `opencode` | Same, for opencode. |
| `AGENT_SMITH_CLAUDE_BIN` | `providers/claude.ts` | `claude` | Same, for the claude worker. |
| `AGENT_SMITH_ALLOW_CLAUDE` | `providers/claude-gate.ts` | unset | `1` enables provider `claude` and any model whose id names `claude` or `anthropic` on another provider. Without it they are hidden from `list_capabilities` and refused on spawn, `follow_up` and `steer`, because Claude runs natively in the host. An alias or role default in `models.json` that points at one is refused too, never rerouted. |
| `AGENT_SMITH_KIMI_BIN` | `providers/kimi.ts` | `kimi` | Same, for the kimi worker. |
| `AGENT_SMITH_CODEX_SANDBOX` | `providers/codex.ts` | unset | `read-only`, `workspace-write` or `danger-full-access`; overrides every other codex sandbox choice (including `unrestricted` and a mode's read-only request). Other values ignored. Shown in the ack `sandbox` string. |
| `AGENT_SMITH_CODEX_MODEL` | `providers/codex.ts` | unset | Appended as `-c model="<value>"` to every codex run when nonempty, in addition to any `--model` from the request. Not validated and not reflected in `modelResolved`. |
| `AGENT_SMITH_CODEX_HOME`, then `CODEX_HOME` | `providers/codex.ts` | `~/.codex` | Codex config dir: `config.toml` (default model/effort) and `models_cache.json` (stale fallback catalog). |
| `AGENT_SMITH_CLAUDE_HOME`, then `CLAUDE_CONFIG_DIR` | `providers/claude.ts` | `~/.claude` | Claude config dir: `settings.json` top-level `model` is the default model. |
| `AGENT_SMITH_CLAUDE_BARE` | `providers/claude.ts` | unset | `1` adds `--bare` to claude workers (no hooks/CLAUDE.md; disables keychain auth) and suppresses `--setting-sources`. |
| `AGENT_SMITH_CLAUDE_SETTING_SOURCES` | `providers/claude.ts` | `user` | Value for `--setting-sources`; empty string omits the flag. Ignored when `AGENT_SMITH_CLAUDE_BARE=1`. |
| `AGENT_SMITH_KIMI_HOME`, then `KIMI_CODE_HOME` | `providers/kimi.ts` | `~/.kimi-code` | Kimi config dir: `config.toml` top-level `default_model` (and `[thinking].effort`, model alias `default_effort`). |
| `AGENT_SMITH_HOME` | `providers/aliases.ts` | `os.homedir()` | Where the user-level `.agent-smith/models.json` is looked up. |
| `AGENT_SMITH_STATE_DIR` | `providers/ndjson.ts` | `~/.agent-smith/state` | Provider state root used only when a spawn gives no `stateDir`. The forge always passes the job directory, so MCP/CLI jobs do not use it. |
| `AGENT_SMITH_TASKS` | `surfaces/channel/src/mcp.ts` | unset (`0`) | `1` advertises `extensions['io.modelcontextprotocol/tasks']` on modern (`2026-07-28`) connections and registers `tasks/get`, `tasks/update` and `tasks/cancel`, returning `resultType: 'task'` for `spawn_job`/`follow_up` requests that advertise client Tasks support. |
| `AGENT_SMITH_NO_CATALOG_WARMUP` | `surfaces/channel/src/server.ts` | unset | `1` skips the background model discovery the MCP server starts at launch. The first spawn that names a model then waits up to `CATALOG_COLD_WAIT_MS` for a cold catalog, unless a fresh `.agent-smith/catalogs/<provider>.json` already holds it. |
| `AGENT_SMITH_CONFIRM_UNRESTRICTED` | `surfaces/channel/src/tools.ts` | unset | `1` makes `spawn_job`/`follow_up`/`run_pipeline` ask the user to confirm an explicit `unrestricted: true` for codex, claude or opencode (or decline when the client cannot prompt). Unset or any other value honours `unrestricted: true` without a prompt or warning. |
| `HOME`, `PATH` | `discovery.ts`, `ndjson.ts` | process env | `HOME` roots the default config dirs; `PATH` is probed for provider binaries (cached per binary+PATH). |

Repo selection: the MCP server takes a positional repo path, else its process cwd.
The standalone `monitor.js` CLI takes `--cwd` or a positional first argument, else its cwd. The hook uses the
launch ack's repo, else the hook input's `cwd`, else its process cwd.

## Harness default sources

Used for `modelResolved`/`modelSource: harness-config` (spawn ack), `list_capabilities`
`defaultModel`/`defaultEffort`, and default-pipeline stage models. Synchronous file reads;
never a CLI call on the spawn path.

| Provider | Model discovery (`list_capabilities`) | Default model/effort |
|---|---|---|
| `agy` | `agy models` (base ids; effort composed as `<model>-<low|medium|high>` for those three efforts) | none (harness picks) |
| `codex` | `codex debug models`; on failure `<codexHome>/models_cache.json` (marked `stale`) | `<codexHome>/config.toml` top-level `model`, `model_reasoning_effort` |
| `opencode` | `opencode models` (`verified: false`; use `provider/model` ids) | none |
| `claude` | static `fable`, `opus`, `sonnet`, `haiku` (efforts low/medium/high/xhigh/max; opt-in via `AGENT_SMITH_ALLOW_CLAUDE=1`) | `<claudeHome>/settings.json` top-level `model` (no effort) |
| `kimi` | `kimi provider list --json` (keys of its `models` map are the aliases `--model` accepts; live-verified on 2.1.1) | `<kimiHome>/config.toml` top-level `default_model` (no per-run effort flag) |

Sandbox posture per provider (recorded in `job.json`; the ack carries only `unrestricted` and `readOnlyEnforced`): agy default = `--dangerously-skip-permissions`
(headless agy cannot prompt, so restricted means silent denial; opt out with `unrestricted:false`
or `AGENT_SMITH_AGY_RESTRICTED=1`, which gives no flag and auto-denies unapproved tools;
read-only is not enforceable). codex always pins `-c approval_policy="never"` (exec and
resume); default = `-s workspace-write`, `-s read-only` for read-only modes, bypass flag
when unrestricted (resume uses `-c sandbox_mode=...`). claude
default = `--permission-mode dontAsk --permission-prompts none` (enforces read-only in read-only
modes with `--allowedTools` and `--disallowedTools Edit Write NotebookEdit`),
`--dangerously-skip-permissions` when unrestricted. opencode default = the agent's own rules
(no flag), `--auto` when unrestricted. kimi print mode force-sets the auto permission policy
(it cannot prompt and has no restricted flag), so `unrestricted` is always true and
`readOnlyEnforced` is false; static deny rules from `config.toml` still apply. kimi also has
no per-run effort flag: a requested effort is dropped before `job.json` is written and the
ack warns; effort comes from `[thinking].effort` or a model alias's `default_effort` in
`config.toml`. Because the stream does not expose a tool's error bit, a tool denied by a
config rule appears only in its output and the job can report success; acceptance checks are
the reliable detector.

Kimi models can also be reached through Codex's OpenAI-compatible provider configuration
(`~/.codex/config.toml`). That runs Codex's agent loop and tools under the `codex` provider,
not the Kimi CLI.

## Timeouts and limits

| Name | Value | Where |
|---|---|---|
| `DEFAULT_TIMEOUT_MS` | 2 700 000 (45 min); applies when `timeoutMs` is absent, 0 or non-finite | `forge/format.ts` |
| `MIN_TIMEOUT_MS` / `MAX_TIMEOUT_MS` | 1 000 / 21 600 000 (6 h); `clampTimeout` | `forge/service.ts` |
| `wait_ms` (status, pipeline_status) | 1 to `MAX_WAIT_MS` = 60 000; wakes on job or pipeline directory events (500 ms fallback) | `tools.ts` |
| `CATALOG_TTL_MS` | 300 000 (5 min), per provider, in-process | `providers/catalog.ts` |
| Discovery timeout | 10 000 per provider (+1 000 guard) | `catalog.ts` |
| `CATALOG_COLD_WAIT_MS` / `CATALOG_WAIT_MS` | 5 000 until a catalog lookup has completed in the process (warm-up or a spawn), then 2 000; spawn-time catalog race. A supervisor's lookup is instant while the disk catalog cache (`CATALOG_TTL_MS` 5 min) is fresh | `service.ts`, `providers/catalog.ts` |
| `PROGRESS_FLUSH_MS` | 250 | `format.ts` |
| Cancel marker poll | 100 ms (running turn), 200 ms (owner checks), 250 ms (pipeline) | `service.ts`, `execute.ts` |
| Legacy orphan rule | 2 x default = 90 min silence (no `ownerPid`) | `format.ts` |
| Stale cancel | marker older than 60 s with no live owner | `harness/agent-smith.ts` |
| `HEARTBEAT_MS` | 30 000; the process owner records `progress.json` `lastAliveAt` while the worker CLI runs | `providers/ndjson.ts`, `mod/hooks/stale.ts` |
| Team poll (agy) | `AGY_TEAM_POLL_MS` = 2 000 while the worker runs; emits only on change | `providers/agy.ts` |
| Team members kept | `TEAM_MEMBERS_CAP` = 64 member views per job | `forge/writer.ts` |
| Liveness `silent` (`attention`) | `STALL_GRACE_MS` = 15 min without a provider event, unless a tool call is open (`in-tool`) | `mod/hooks/stale.ts` |
| Liveness `dead` (`attention`) | `ALIVE_GRACE_MS` = 2 min without a heartbeat while running | `mod/hooks/stale.ts` |
| `FAILED_EARLY_MS` | 20 000; a failure this soon with no tool call is `failedEarly` | `forge/format.ts` |
| Check timeout | 60 000 default per check; output tail 2 000 chars | `forge/checks.ts` |
| Acceptance budget | `budgetMs` = the checks' timeouts summed + 30 000, capped at 1 800 000; notices hold this long for a verdict (`ACCEPTANCE_HOLD_MS` = 300 000 without one) | `forge/checks.ts`, `mod/hooks/notice.ts` |
| `REPORT_HEAD_CHARS` | detailed `status` returns the first 8 000 report chars (`reportTruncated`); concise returns 2 000 | `tools.ts`, `views.ts` |
| `changedFiles` cap | 200 paths (`changedFilesTruncated`); git calls capped at 2 s | `format.ts`, `writer.ts` |
| List | default 50, max 500 | `tools.ts` |
| Pipeline concurrency | 1 to 32 | `pipeline/pipeline.ts` |
| Hook | `timeout: 21900` s; watch budget = the job's `timeoutMs` + acceptance `budgetMs` + 60 s (capped at 21 840 s; pipelines: 6 h + 60 s); `monitor.js` standalone default 46 min | `build-plugin.mjs`, `watch-hook.ts`, `monitor.ts` |
| Worker name | at most 80 chars | `service.ts` |

## MCP tools

The server uses MCP TypeScript SDK `server`/`core` 2.3.1 and supports the
2026-07-28 protocol plus legacy clients through the SDK's stdio dispatcher.
Modern approval uses `input_required`; legacy clients use form elicitation.

In 0.5.0, `resume_job` and `steer_job` were removed and replaced by `follow_up` and `steer`.
If your Claude Code permission allowlist names `mcp__plugin_agent-smith_agent-smith__resume_job`
or `mcp__plugin_agent-smith_agent-smith__steer_job`, replace them with
`mcp__plugin_agent-smith_agent-smith__follow_up` and `mcp__plugin_agent-smith_agent-smith__steer`.

All tools reject unknown fields. Failures return `isError` with a sentence to act on.
Efforts (`EFFORTS`): `low|medium|high|xhigh|max|ultra`; each model lists the efforts it
accepts. Providers: `agy|codex|opencode|kimi` (`claude` with `AGENT_SMITH_ALLOW_CLAUDE=1`). Tools marked structured also return
`structuredContent` (arrays wrapped as `{items}`) and declare a per-tool `outputSchema` that types the
fields below and allows extra ones (`additionalProperties: true`); clients validate against it.

Tasks vocabulary and opt-in extension: detailed `status`/`list_jobs` rows carry `taskStatus` beside `status`: `running`/`unknown` ->
`working`, `succeeded` -> `completed`, `failed` -> `failed`, `canceled` -> `cancelled`. Jobs in
`.agent-smith/jobs/` are kept until `agent-smith gc` is run. When `AGENT_SMITH_TASKS=1` is set on a
2026-07-28 connection and the request's `_meta['io.modelcontextprotocol/clientCapabilities'].extensions`
includes `io.modelcontextprotocol/tasks`, `spawn_job` and `follow_up` return a protocol task handle
(`resultType: 'task'`, 24 h `ttlMs`) backed by `<repo>/.agent-smith/tasks/` and served via `tasks/get`,
`tasks/update` and `tasks/cancel`.

Confirming `unrestricted`: by default (`AGENT_SMITH_CONFIRM_UNRESTRICTED` unset or not `1`), an explicit `unrestricted: true` is honoured without a confirmation prompt or warning. When `AGENT_SMITH_CONFIRM_UNRESTRICTED=1`, an explicit `unrestricted: true` on `spawn_job`, `follow_up` or `run_pipeline` for providers without `defaultUnrestricted` (codex, claude, opencode) asks the user first via MCP form elicitation ("Allow codex worker "Ada" to run without approval prompts in <cwd>? It will be able to run any command."; `run_pipeline` asks once per run, naming the stage or stages). Accept launches; decline, cancel or no answer within 10 minutes returns `isError` (`The user declined unrestricted access; rerun without unrestricted, or ask the user.`) and launches nothing. Clients without form elicitation also get `isError` and launch nothing. Never asked for providers with `defaultUnrestricted` (agy, kimi), for `unrestricted: false` or absent, or for a setting `follow_up` inherits.

### `list_capabilities` (read-only, structured)
Params: `refresh` boolean (default false; bypass the catalog cache), `provider` (only that
provider, with its full model list), `response_format` `concise|detailed` (default concise).

Concise result (unindented JSON): `providers[]` with `name`, `available`, and for installed
providers `defaultModel?`/`defaultEffort?` (absent means the CLI's own default), `efforts?`
(the list most models share), and either `models[{id, efforts?, defaultEffort?, via?}]` or,
past 15 models without `provider`, `modelCount` and `more`. Non-coding models (embedding,
speech, image, video, music, live, computer-use, research) are left out, and a model offered
through several opencode routes appears once under the `opencode/` route with the rest in
`via`. Fields are omitted when they repeat a default; `unverified` and `stale` appear only
when they apply. `aliases` appears only when configured; `aliasConfigErrors?` as below.
Modes and efforts are described in the tool descriptions instead.

Detailed result: `providers[]` (`name`, `available`, `defaultModel`, `defaultEffort`, `defaultSource`
`harness-config|unknown`, `models[{id,label,efforts,defaultEffort}]`, `source`
`live|cache|static`, `stale`, `verified`, `error?`; uninstalled providers appear with
`available:false` and no models), `aliases {aliases[{name,provider,model?,effort?,scope}],
roleDefaults}`, `aliasConfigErrors?`, `modes[{name,description,readOnly,runsCommands}]`,
`efforts` (text).

### `spawn_job` (structured)
| Param | Type | Notes |
|---|---|---|
| `mode` | enum `implement|review|moderate|verify` | required |
| `prompt` | string | required, nonempty |
| `context` | string | optional, 1 to 2 000 chars; why the work matters and who it is for, shown to the worker in its brief |
| `name` | string | worker label for `follow_up`, `steer`, `status`, and `cancel`; default `<mode>-<8 hex of id>`; max 80; must not collide with an active job |
| `task` | string | short description; default first prompt line |
| `provider` | enum | default: alias/roleDefault provider, else the only installed provider; with several installed the call fails with `provider is required: installed are …` |
| `model`, `effort` | string, enum | optional; validated against a fresh catalog, otherwise warnings only |
| `timeoutMs` | integer >= 1 | default 2 700 000, clamped 1 000 to 21 600 000 |
| `unrestricted` | boolean | default true for agy; always true for kimi (it cannot be restricted); false for other providers; when `AGENT_SMITH_CONFIRM_UNRESTRICTED=1`, `true` for codex, claude or opencode asks the user to confirm (above) |
| `cwd` | string | absolute existing directory; default server repo; checks resolve against it |
| `files` | array | relative paths of brief/spec files in `repo` (max 32 files, 4 MiB total; symlinks escaping `repo` are rejected); copied into `cwd` when `cwd !== repo`, excluded from `changedFiles` unless modified by the worker, and watched for `staleReads` |
| `conversation` | string | native conversation handle to resume |
| `checks` | array | items `{name, command}` required, `cwd`, `timeoutMs` (int >= 1; default 60 000), `blocking` (default true); run after success; also listed in the worker's brief as its definition of done |
| `from` | string | worker name or job id; reuses that worker's saved `request.json` (mode, prompt, context, files, cwd, provider, model, effort, timeout, unrestricted) and its checks. Params passed here override. Switching `provider` drops the saved model, effort and unrestricted. Fails for pipeline stages and jobs without a `request.json` |
| `variants` | array | up to 8 entries `{name?, provider?, model?, effort?}`, each an independent job started from the shared params; names must be distinct (default `<name>-<provider>-<model>`). Not available on a task-augmented call |
| `env` | object | extra worker environment variables, merged over the server's (e.g. a per-worktree `CARGO_TARGET_DIR`); keys `^[A-Za-z_][A-Za-z0-9_]*$`, string values without NUL. Keys that change how the worker binary is found, loaded or configured are refused, because the env applies before any worker sandbox exists: `PATH`, `HOME`, `SHELL`, `TMPDIR`, `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONHOME`, `PYTHONSTARTUP`, the shell startup files `BASH_ENV`, `ENV`, `ZDOTDIR`, `SHELLOPTS`, `PROMPT_COMMAND`, `PERL5OPT`, `RUBYOPT`, and any key starting `LD_`, `DYLD_`, `XDG_`, `AGENT_SMITH_`, `AGY_`, `CLAUDE_`, `CODEX_`, `OPENCODE_` or `KIMI_` (case-insensitive; `ENV_DENYLIST` in `pipeline/types.ts`). Only the names are stored (`env-keys.json`); values are never written |

Result (slim ack, compact JSON): `jobId, name, workerId, turn, provider, model, status:'running', timeoutMs, repo, unrestricted`, plus
`readOnlyEnforced` for read-only modes, `envKeys` (names, never values) when `env` was given, `warnings?`,
`checks` (names) when checks were given, and `aliasApplied?`/`aliasSource?`. With `variants`:
`{jobs:[ack | {name, error}]}`. The saved request goes to the job's `request.json`.

### `follow_up` (structured)
Sends the next message to a worker ("do this next"); never cuts the current turn.
Params: `worker` (worker name or any turn `jobId`, required), `prompt` (required),
`context` (optional, 1 to 2 000 chars), `files` (optional relative paths in `repo`, merged with
the worker's watched files and re-synced into `cwd` when changed in `repo` or newly added),
`checks` (replaces inherited checks for the next turn; `[]` clears them), `model`, `effort`,
`timeoutMs`, `env` (overlays the launching process environment; kept in memory for the Claude
Code session via the service env vault and passed to owners over IPC, never written to disk),
`unrestricted` (default: inherited from the head turn; an explicit `true` for codex, claude,
or opencode is confirmed as for `spawn_job`). Provider, mode, name, cwd, and conversation
come from the worker; no `provider` parameter.

Behaviour:
- Running worker on a `liveInput` provider (`claude`) with a plain message (no overrides, `files`, or `context`): written to stdin, `action: 'queued'`, `delivery: 'next-step'` (read at the next tool round of the same turn, no new turn). If not replayed before the turn ends, it runs as the next turn.
- Running worker on other providers (or with overrides, `files`, or `context`): `action: 'queued'`, `delivery: 'turn-end'`. Delivered as the next turn when the current turn ends, whatever its outcome (succeeded or failed; only `cancel` discards queued messages). Intermediate turns skip checks (`unchecked`, reason `"continued by follow-up"`); checks run when the worker would go idle.
- Turn done, checks running: `action: 'queued'`, `delivery: 'turn-end'`. Waits for the check verdict and includes a bounded verdict block in the next turn's brief.
- Idle worker (succeeded, failed, or canceled): cold-starts a new turn with a new owner (`action: 'started'`, `delivery: 'now'`). Refuses idle workers with no saved conversation handle (`"<name>" (<jobId>) has no saved conversation; spawn_job with from:"<name>" starts it fresh with the original brief.`).

Ambiguous names resolve running workers first, then this session's latest worker, then a unique
match, else return an error listing candidates.

Result (`MessageAck`): `jobId` (the running head turn when `action: 'queued'`, or the new
turn's ID when `action: 'started'`), `name, workerId, turn, action: 'queued'|'started',
delivery: 'next-step'|'turn-end'|'now', status: 'running', provider, repo, timeoutMs`, plus
`pendingMessages?`, `env?: 'set'|'kept'|'deferred'|'dropped'` (omitted when the worker never had `env`; `'dropped'` with `envKeys` naming the keys that have no value and a warning when values were lost after a restart, `'deferred'` when `env` is passed to a running worker and held until it goes idle, `'set'` when passed on a cold start, `'kept'` when supplied by the session vault or live owner), `envKeys?`,
`checks?` (names), `warnings?`, `note?`.

### `steer` (structured)
Redirects a worker immediately ("stop and do this instead"); cuts an in-flight turn or running checks.
Params: `worker` (worker name or any turn `jobId`, required), `prompt` (required),
`context` (optional, 1 to 2 000 chars), `files` (optional relative paths in `repo`, merged and
re-synced as for `follow_up`), `allowFresh` (optional boolean; allows interrupting a running
turn before a conversation handle is recorded by starting a fresh continuation).

Behaviour:
- Running worker: writes `cancel.steer` and returns `action: 'interrupting'`, `delivery: 'now'` (fails closed before a conversation handle exists unless `allowFresh: true`).
- Checks running: writes `checks.abort` and returns `action: 'interrupting'`, `delivery: 'now'`; the owner aborts checks (`aborted by steer`) and chains the steered turn.
- Idle worker (succeeded, failed, or canceled): starts a new turn (`action: 'started'`, `delivery: 'now'`). Same no-conversation error and name resolution as `follow_up`.

Result (`MessageAck`): `jobId` (the head turn when `action: 'interrupting'`, or the new
turn's ID when `action: 'started'`), `name, workerId, turn, action: 'interrupting'|'started',
delivery: 'now', status: 'running', provider, repo, timeoutMs`, plus `pendingMessages?`,
`checks?` (names), `warnings?`, `note?`.

### `list_jobs` (read-only, structured)
Params: `status` enum
`running|succeeded|failed|canceled`, `limit` 1-500 (default 20 concise, 50 detailed), `since` (ISO time
or relative `30m`/`2h`/`1d`; jobs last active at or after it), `session` (only jobs spawned by this server
process; empty after a restart), `response_format` `concise|detailed` (default `concise`). Groups by `workerId` by default (one row per worker, selecting the head turn). Running first,
then newest.
Concise rows (compact JSON):
- Settled: `name, jobId, turn` (only if `> 1`), `status, provider, model, mode, summary` (<= 160 chars), `durationMs, finishedAt, acceptance` (verdict), `changedFileCount` (only if `> 0`), `warningCount?`, `resumable` (on `failed` rows), and finish evidence fields when they apply (`toolErrors, failedEarly, changedFilesUnknown, cwdMissingAtFinish`).
- Running: `name, jobId, turn` (only if `> 1`), `status, provider, model, mode, liveness, lastActivity, digest, elapsedMs, toolCalls, pendingMessages?`.
Concise rows omit `workerId`, `taskStatus`, `chainStartedAt`, `startedAt` (settled), `continuedFrom`, `continuationKind`, `supersededBy`, `followedBy` and `team`.
Detailed rows (`JobSummary`): `jobId, name, workerId, turn, role, latestSummary, summarySource,
source, status, taskStatus, provider, mode, model, task, toolCalls, currentActivity, lastActivity, startedAt,
updatedAt, finishedAt, chainStartedAt?, continuedFrom?, continuationKind?, supersededBy?, followedBy?, pendingMessages?, warnings[], resumable?, unrestricted?`, `team` counts (only when the worker has sub-agents), the same evidence fields,
`lastEventAt`, `lastAliveAt`, and for running jobs `liveness`. `latestSummary` is
untrusted: the worker's current message while it runs, the opening of its report (after any leading `Status:` line) once done. The concise `summary` is the same opening, trimmed.

### `status` (read-only, structured)
Params: `id` (required; a worker name or `workerId` resolves to the worker's latest turn; a `jobId` resolves to that exact turn, following only `supersededBy` steer replacements, not `followedBy`), `wait_ms` 1-60000 (long-poll while running), `response_format`
`concise|detailed` (default `concise`), `include_diff` (boolean), `report_only` (boolean).
Concise result: `jobId, workerId, name, turn` (only if `> 1`), `status, provider, model, mode`, `acceptance {state, passed[], failed[]
(check names), pending?, running?, reason?}` (`running`: the checks running now, while `pending`),
`supersededBy?` (only if set), `resolvedFrom?` (only if set), `liveness` and `lastActivity` (running jobs),
`durationMs, pendingMessages?`, `changedFileCount`, `changedFiles` (first 20), `changedFilesNote?`,
`team {total, working, waiting, stopped, done, failed, killed}` (only when the worker has sub-agents; counts only; `stopped`: the member was mid-work when the worker's run ended, or has not acted since this turn began),
finish evidence fields (`toolErrors, failedEarly, changedFilesUnknown, cwdMissingAtFinish`), `staleReads?`,
`resumable` (when not running and not succeeded), `reason`, `error` (<= 500 chars), `warnings` (deduped strings),
`earlierTurns` (`[{turn, jobId, status, summary (<= 120 chars, the opening of that turn's report)}]`), `report`
(first 2 000 chars; a trailing note says it was cut and `reportTruncated` is true), `reportPath`,
`summary` (the worker's current message, while it runs), and with `wait_ms`: `waited`, `stillRunning`. Null fields are omitted.
`include_diff` (either format) adds `diff`: a unified diff of `changedFiles` against the turn's spawn-time
`gitBaseline.head` (for a worker name, the union across its turns against the earliest turn's), run in the job's `cwd`, capped at 40 000 chars on a line boundary. `diffNote` says how
to see the rest (`git diff <head> -- <file>`), lists new untracked files (which a diff cannot show), or
explains why there is no diff (no git baseline, job still running, no changes; `diff` is then null or empty).

Liveness, for running jobs (`mod/hooks/stale.ts` `livenessOf`, the rule the band uses too):
`liveness {state, silentForMs, tool?}` with `state` one of `active` (an event in the last 15 min; a working team member's event counts too),
`in-tool` (a tool call started and not ended; `tool` names it, e.g. `cargo test`), `silent` (no
event for 15 min while the worker process runs, or, for a job from an older version without a
heartbeat, no event for 15 min), `dead` (no heartbeat for 2 min though the job still reads
running), and `waiting`, reserved and not reported yet. `silentForMs` is the time since the last
event.

Finish evidence, present only when true or nonzero: `toolErrors` (tool calls that ended in an
error; a warning, not a verdict), `failedEarly` (failed before any tool call: model, region or
account; `error` keeps the provider text),
`changedFilesUnknown` (changed files could not be computed, so a missing `changedFiles` means
unknown, not none), `cwdMissingAtFinish` (the cwd was gone at finish; a writing job then fails
with reason `working directory gone`).
The diff is evidence, not attribution: parallel workers in one tree see each other's edits, and edits that
were already uncommitted at spawn in a changed file are included.
Detailed result (the full record): `JobSummary` fields (`latestSummary` and `summarySource` only while the job runs; a finished job's report is not repeated) plus `report` (first 8 000 chars), `reportPath`, `reportTruncated`, `error`,
`exitCode`, `unrestricted`, `pipeline`, `stage`, `usage`, `conversation`, `effort`, `cwd`,
`modelRequested/modelResolved/modelSource`, `preambleApplied`, `sandbox`, `sandboxFlags`,
`readOnlyRequested/readOnlyEnforced`, `cancellable`, `gitBaseline?`, `changedFiles?`,
`changedFilesTruncated?`, the evidence fields above, `liveness?`, `earlierTurns?` (concise fields plus `report`, `reportPath`), `acceptance
{state:'accepted|rejected|unchecked', checks[], at?, pending?, budgetMs?, running?, startedAt?,
reason?}`, `team` counts (only when the worker has sub-agents), and with `wait_ms`: `waited:true`, `stillRunning`.

### `cancel` (destructive, idempotent)
Params: `id` (a worker name, job ID, or pipeline run ID; a run record is tried first; a worker name resolves to the worker's latest turn, while a `jobId` resolves to that turn, following only `supersededBy`). Waits up to 5 s for the job or run to
settle. Discards any queued follow-ups on the target turn. Job result: `{jobId, workerId, status, settled, resolvedFrom?, discarded?, warnings?}` (`resolvedFrom` when a steer redirected the id to its
continuation; `discarded` is the count of discarded queued messages, omitted when 0, with `warnings` quoting the first discarded message), plus `checksCanceled: true` when running
acceptance checks stopped before `cancel` returned (acceptance then reads `unchecked`, reason `checks canceled`), or `checksCanceled: false` with `checksNote` if a detached supervisor is still stopping them. Run result: `{runId, status, settled}`. A settled cancel writes the claim marker, so the hook
stays silent, and the mod retires its pending notice; `settled: false` means the worker has not stopped yet, so check
`status`.

### `run_pipeline`
Params: `spec` object (unknown fields rejected): `name` (required), `task` (required unless
`stages`), `workDir` (default repo), `concurrency` 1-32, `unrestricted` (default: true for agy, always true for kimi, false for others),
`stages[]`. Stage fields: `name`, `provider` (required unless `continues` is set); `agentName`, `workerId`,
`conversation`, `continues` (see below), `model`, `effort`, `prompt`, `context` (as `spawn_job`), `title`, `role`, `dependsOn[]`, `workDir`,
`resultPath`, `timeoutMs`, `routingPinned`, `checks[]` (same shape as `spawn_job`), `env` (as
`spawn_job`; names only on disk), `consumes[{stage,path,label?}]`. Without `stages`: implement -> review -> moderate; each stage's provider follows the `spawn_job` rule (role default, else the only installed provider, else `provider is required`). Result: `{runId, repo, stages}` with each stage’s effective role and provider.

`task` reaches every stage alongside its own `prompt`. In MCP and CLI pipelines, `role`
selects the brief and requested permissions. It defaults to the stage name if that is
`implement`, `review`, `moderate` or `verify`. For any other name, set `role` explicitly.

#### Fixing from a review: `continues`
`continues: "<stage>"` makes a stage resume an earlier stage's worker instead of starting a
fresh one: same provider (omit `provider` to inherit it), same worker identity, same
conversation, and the target's `workDir` unless the stage sets its own. The stage prompt
gets the artifacts of its `dependsOn` stages (plus `consumes`) as usual, so a stage that
depends on a review receives the review findings.

```yaml
- name: build
  role: implement
  provider: agy
- name: review
  provider: codex
  dependsOn: [build]
- name: fix
  role: implement
  continues: build           # agy, build's conversation and worker
  dependsOn: [review]
  checks: [{ name: unit, command: npm test }]
```

The target must be a `dependsOn` ancestor on the same provider, and `conversation` cannot
be set alongside it; these are rejected at load time. If the target produced no conversation
handle (or an escalation moved it to another provider) the stage fails with code
`no-conversation` and the reason. Rounds are explicit: `build -> review1 -> fix1 -> review2 ->
fix2`, with `fix2` continuing `fix1` or `build`. `checks` on the fix stage gate acceptance
as on any stage. A complete example is in `the-codes/cli/pipeline.example.yaml`.

### `pipeline_status` (read-only)
Params: `runId` (required), optional `wait_ms` (1–60,000; wait for completion or return current state), `response_format` `concise|detailed` (default `concise`). Detailed result:
the full `PipelineRecord` (`runId, pipeline, status running|passed|partial|failed, startedAt, finishedAt,
stageResults{stage -> status, acceptance passed|failed|unchecked, jobId, observations, ...}, error?`).
Concise result: `runId, pipeline, status, startedAt, finishedAt, durationMs, error?` and per stage
`status, acceptance, durationMs, jobId, checks {passed[], failed[]}, artifact` (the result path),
`failure` (`code: message`) and `outputTail` (last 500 chars); no `observations`.

### Tool errors
Bad arguments, unknown jobs/runs/workers and refused actions come back as tool results with
`isError: true` and one sentence naming the next step (e.g. `Worker "Ada" is still running; wait for its
completion notice or call cancel.`).

## Where state lives

| Path | Content | Git |
|---|---|---|
| `<repo>/.agent-smith/jobs/<jobId>/` | job directory (see ARCHITECTURE.md) | ignored (`.agent-smith/`) |
| `<repo>/.agent-smith/workers/` | per-worker turn index (`<workerId>.json`) and exclusive lock (`<workerId>.lock`) | ignored |
| `<repo>/.agent-smith/tasks/` | durable MCP Tasks records (`<taskId>.json`, `<taskId>.terminal`; 24 h TTL, max 1 000) | ignored |
| `<repo>/.agent-smith/pipelines/` | run records, `.cancel` markers, `<runId>/artifacts/` | ignored |
| `<repo>/.agent-smith/models.json` | project aliases | ignored by this repo's `.gitignore`; in a consuming repo, commit it or ignore it as you prefer |
| `~/.agent-smith/models.json` | user aliases | n/a |
| `~/.agent-smith/state` (`AGENT_SMITH_STATE_DIR`) | provider state when no `stateDir` is given | n/a |
| `builds/local-plugin/agent-smith/` | self-contained built plugin (bundled runtime, hooks, types, skills) | tracked |
| `.claude/settings.local.json`, `the-codes/surfaces/channel/dist/` | local enablement / intermediate channel build output | ignored |
| `~/.claude/plugins` | Claude's own plugin registry/data; not written by Agent Smith local setup | n/a |

## Build and launch

- `/plugin install agent-smith --marketplace sgathrid/agent-smith` (or `claude plugin install agent-smith --marketplace sgathrid/agent-smith`): installs the self-contained plugin directly from the repository marketplace.
- `npm run build` builds the channel (`dist/server.js`, `monitor.js`, `watch-hook.js`), installing channel dependencies first if missing.
- `npm run build:plugin`: builds the channel and bundles the self-contained plugin (`builds/local-plugin/agent-smith`, with the MCP v2 runtime bundled into `runtime/dist/` and no `node_modules`).
- `npm run setup:claude`: runs `build:plugin`, validates `builds/local-plugin/agent-smith`, and enables it in `.claude/settings.local.json` via a directory marketplace. No global config is touched.
- `dev.sh [--repo DIR] [claude flags]`: session-scoped launch with
  `--plugin-dir the-codes/surfaces/mod` and an inline MCP config that passes `<repo>` to the server.
- CLI: `agent-smith setup|run|resume|ls|status|cancel|gc|doctor` (`scripts/agent-smith.mjs`; Node
  >= 22.18 with native TypeScript stripping).

`doctor` probes installed providers with bounded version/help commands and checks
the flags their adapters use. It reports compatible, incompatible, or unknown,
with a reason. This checks CLI features; it does not verify authentication,
account quota, model access, or a real model invocation. Set
`AGENT_SMITH_PROBE_TIMEOUT_MS` (default 2000) to give each probe longer on a slow or loaded machine.

Each git call behind a job's baseline and `changedFiles` is capped at 2 s; set `AGENT_SMITH_GIT_TIMEOUT_MS` to raise it on a slow or loaded machine, where a capped-out call leaves `changedFiles` unknown.
