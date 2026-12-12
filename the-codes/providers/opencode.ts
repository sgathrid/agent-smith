/**
 * providers/opencode.ts — OpenCode CLI adapter (`opencode run`).
 *
 * ============================================================================
 * VERIFICATION LEVEL: PARTIAL. READ THIS BEFORE TRUSTING THE EVENT PARSER.
 * ============================================================================
 *
 * VERIFIED (by running `opencode run --help` on v2.0.24 and by executing the
 * command twice on this machine):
 *
 *   opencode run [flags] [<message...>]
 *     --format choice     "Output format (choices: default, json)"  -> json
 *     --model, -m string  "Model to use in the format provider/model#variant"
 *     --agent string      "Agent to use"
 *     --auto              "Auto-approve permissions that are not explicitly denied"
 *     --session, -s       "Session ID to continue, or to create if it does not exist"
 *     --continue, -c      "Continue the last session"
 *     --fork              "Fork the session before continuing"
 *     --thinking          "Show thinking blocks"
 *     --standalone        "Run with a private server instead of the background service"
 *     --dir <path>        directory to run in  (docs; NOT in --help output)
 *     --variant <string>  provider-specific reasoning effort (docs; NOT in --help)
 *
 * AND one event shape, observed live:
 *   {"type":"error","timestamp":1791335768123,"sessionID":"ses_eec11658...",
 *    "error":{"type":"provider.quota","message":"Upstream request failed:
 *              Insufficient account funds","status":402,"response":{"body":"..."}}}
 *
 * ============================================================================
 * WHAT I COULD NOT VERIFY, AND WHAT I DID ABOUT IT
 * ============================================================================
 * I could not observe a SUCCESSFUL opencode run. Both attempts failed at the
 * provider layer with `provider.quota` (HTTP 402, "Insufficient account funds")
 * and `provider.no-route` ("Model unavailable"). That is an account problem, not
 * a flag problem: the flags above came from --help and the envelope shape above
 * came from real output. But it means:
 *
 *   *** The success-path event names below are UNVERIFIED. ***
 *
 * OpenCode's documented SSE event vocabulary (from opencode.ai/docs/server,
 * "Events") is namespaced, e.g. `message.part.updated`, `session.idle`,
 * `session.error`, `message.updated`. That is the SERVER bus, and `run
 * --format json` is documented only as "raw JSON events" — it very likely
 * emits the same bus events, but "very likely" is not verification.
 *
 * THEREFORE THE STRATEGY FOR THIS ADAPTER IS DEFENSIVE PARSING, NOT PRECISE
 * PARSING. Concretely:
 *
 *   1. Every line is emitted as a `notice` with its raw payload, so NOTHING is
 *      ever invisible. If the parser misses a shape, the operator still sees the
 *      data and the mod surface still has something to draw. This is the whole
 *      design: an adapter that silently drops events is worse than one that
 *      forwards everything.
 *   2. Text, tool calls and usage are extracted by CONTENT, not by event name:
 *      we look for a `text`/`content`/`delta` string anywhere in the payload, a
 *      `tool`/`toolName` string plus a state field, and a `tokens`/`usage`
 *      object. That works across plausible namings.
 *   3. Unknown event types get an explicit "unrecognised event type" notice
 *      naming the type, so the first run against a real account tells us exactly
 *      what to add. That is a feature, not an apology.
 *   4. We never guess SUCCESS. The final response is taken from whatever text
 *      the stream produced; if the stream ended with an `error` event or the
 *      exit code is non-zero without explicit recovery completion, the job fails.
 *      Exit code alone is never enough to call it a success, as with agy.
 *
 * ALSO NOTE, and this is a real trap for anyone spawning this: `opencode run`
 * talks to a BACKGROUND SERVER by default. That means (a) it may pick up an
 * unrelated session's state, and (b) the process you spawn is not the process
 * doing the work. We pass `--standalone` so the run gets a private server and
 * the child's lifetime really is the job's lifetime — otherwise a cancel() does
 * nothing and a "finished" worker leaves a server running. `--standalone` is
 * documented but I could not confirm its runtime behaviour without a working
 * account; flagged in the README.
 *
 * MODEL IDs: `--model` takes `provider/model` and optionally `provider/model#variant`
 * ("variant (provider-specific reasoning effort)"). We do not guess how to
 * encode SpawnSpec.effort as a variant, so we pass it through verbatim when it
 * looks like a variant and otherwise append `#<effort>` only if the caller gave
 * an effort AND no `#` is already present. See buildArgv.
 */

import {
  binaryAvailable,
  earlyVerdict,
  ErrorRecovery,
  jobResult,
  recoveredErrorNotice,
  num,
  nowIso,
  obj,
  preview,
  runNdjsonWorker,
  str,
} from './ndjson.ts';
import type { ExitInfo } from './ndjson.ts';
import type {
  ActivityRef,
  ActivityStatus,
  JobResult,
  JobStatus,
  Provider,
  ProviderEvent,
  SpawnSpec,
  TokenUsage,
  WorkerHandle,
} from './types.ts';
import { opencodeUsage } from './usage.ts';
import type { ListModelsOptions, ModelCatalog, ModelInfo, SandboxInfo } from './types.ts';
import { DEFAULT_DISCOVERY_TIMEOUT_MS, errMessage, runCapture } from './discovery.ts';
import type { RunFn } from './discovery.ts';
import { deniedText, stderrClause } from './failure-text.ts';
import { createAnswer, emptyResponseVerdict, type Answer } from './answer.ts';


export function opencodeBinary(): string {
  return process.env['AGENT_SMITH_OPENCODE_BIN'] ?? 'opencode';
}

/** Sandbox flags for opencode. Shared by buildArgv and describeSandbox. */
export function sandboxPlan(spec: Pick<SpawnSpec, 'unrestricted' | 'readOnly'>): SandboxInfo {
  if (spec.unrestricted) {
    return { sandbox: 'opencode --auto (approve all non-denied permissions)', flags: ['--auto'], readOnlyEnforced: false, unrestricted: true };
  }
  return {
    sandbox: "opencode default permissions (agent's configured rules; no CLI flag to restrict or enforce read-only)",
    flags: [],
    readOnlyEnforced: false,
    unrestricted: false,
  };
}

/**
 * Build the exact argv for one opencode worker.
 *
 * The message is a TRAILING POSITIONAL (`opencode run [flags] [<message>]`), so
 * a prompt starting with "-" is safe. `--` is not used because --help does not
 * document it for this subcommand and we do not invent flags.
 *
 * KNOWN GAP: there is no verified way to set opencode's sandbox from the CLI.
 * `--auto` approves "permissions that are not explicitly denied", which is the
 * documented auto-approve mechanism and our mapping for unrestricted:true. For
 * unrestricted:false we simply OMIT --auto and rely on the agent's configured
 * permissions, because the CLI gives us no flag to turn auto-approval off and
 * inventing one would be worse than being permissive by default here. The
 * README flags this as a real asymmetry with agy/codex/claude.
 */
export function buildArgv(spec: SpawnSpec): string[] {
  const argv: string[] = ['run'];

  // Private server so the child's lifetime is the job's lifetime.
  argv.push('--standalone');

  // Verified choice: "default" (formatted for humans) or "json" (raw events).
  argv.push('--format', 'json');

  if (spec.model !== undefined && spec.model !== '') {
    argv.push('--model', withEffortVariant(spec.model, spec.effort));
  } else if (spec.effort !== undefined && spec.effort !== '') {
    throw new Error('opencode effort requires an explicit provider/model so its variant can be applied');
  }

  argv.push(...sandboxPlan(spec).flags);

  // --session both continues an existing session and creates it if absent,
  // which is exactly the semantics SpawnSpec.conversation needs.
  if (spec.conversation !== undefined && spec.conversation !== '') {
    argv.push('--session', spec.conversation);
  }

  // addDirs: DELIBERATELY IGNORED.
  //
  // The v2 docs list a `--dir` flag, but it is NOT in `opencode run --help` on
  // v2.0.26, and passing it makes the CLI print usage and exit non-zero — a
  // guaranteed spawn failure for any job that set addDirs. Verified 2026-10-09.
  // Emitting a flag that the binary rejects is strictly worse than not emitting
  // it, so we drop the request rather than pretending the directories were
  // widened. `run` has no sandbox to widen anyway: it works from the cwd we
  // spawn it in, which spawnWorker already sets to spec.cwd. callers should treat
  // opencode as having no addDirs support rather than assume otherwise.

  // Trailing positional message, last.
  argv.push(spec.prompt);
  return argv;
}

/**
 * Attach a reasoning effort to an opencode model id as `#variant`.
 *
 * WHY SO CAREFUL: `--model` is documented as `provider/model#variant`, so a
 * caller who already wrote the variant in (`anthropic/claude-x#high`) must not
 * get a second `#`. And an effort with no model is meaningless, so we refuse it
 * rather than emit `--effort`, which does not exist as a flag.
 *
 * UNVERIFIED: that opencode accepts an arbitrary variant string, and which
 * variant names are legal per provider. If the CLI rejects one, the job fails
 * with a clear error and no side effects — acceptable for a flag we cannot test.
 */
function withEffortVariant(model: string, effort: string | undefined): string {
  if (effort === undefined || effort === '') return model;
  if (model.includes('#')) return model; // caller already encoded it
  return `${model}#${effort}`;
}

// ---------------------------------------------------------------------------
// Defensive extraction
// ---------------------------------------------------------------------------

/**
 * Find the first string value under any of `keys`, at the top level or one
 * level down inside `part` / `message` / `properties` / `data`.
 *
 * WHY DEPTH-ONE RECURSION: opencode's part payloads nest the useful fields
 * under `properties` (per its server docs, Part objects carry a `properties`
 * bag). Without this, the text extraction silently returns nothing and the
 * mod surface shows an empty job.
 */
function deepString(o: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = str(o, k);
    if (v !== undefined && v !== '') return v;
  }
  for (const nest of ['part', 'message', 'properties', 'data', 'info']) {
    const inner = obj(o, nest);
    if (inner === undefined) continue;
    for (const k of keys) {
      const v = str(inner, k);
      if (v !== undefined && v !== '') return v;
    }
  }
  return undefined;
}

function hasEmptyText(o: Record<string, unknown>, keys: string[]): boolean {
  for (const k of keys) {
    if (str(o, k) === '') return true;
  }
  for (const nest of ['part', 'message', 'properties', 'data', 'info']) {
    const inner = obj(o, nest);
    if (inner === undefined) continue;
    for (const k of keys) {
      if (str(inner, k) === '') return true;
    }
  }
  return false;
}

/** Locate a `tokens`/`usage` object anywhere one or two levels down. */
function findUsage(o: Record<string, unknown>): Record<string, unknown> | undefined {
  const direct = obj(o, 'usage') ?? obj(o, 'tokens');
  if (direct !== undefined) return direct;
  for (const nest of ['part', 'properties', 'info', 'message', 'data']) {
    const inner = obj(o, nest);
    if (inner === undefined) continue;
    const u = obj(inner, 'usage') ?? obj(inner, 'tokens');
    if (u !== undefined) return u;
    // Bus events nest the part one level further: { properties: { part: … } }.
    const part = obj(inner, 'part');
    if (part === undefined) continue;
    const deep = obj(part, 'usage') ?? obj(part, 'tokens');
    if (deep !== undefined) return deep;
  }
  return undefined;
}

/**
 * Normalize opencode's token counters.
 *
 * UNVERIFIED field names. opencode is models.dev-driven and its counters are
 * likely to mirror Vercel AI SDK naming (promptTokens / completionTokens /
 * cachedInputTokens) rather than snake_case, while `step_finish` parts observed
 * in the wild use SHORT keys (`input`, `output`, `reasoning`, `cache.read`).
 * We accept every spelling and leave anything we do not recognise undefined. We
 * never invent a total.
 */
function toTokenUsage(usage: Record<string, unknown> | undefined): TokenUsage | undefined {
  if (usage === undefined) return undefined;
  const pick = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = num(usage, k);
      if (v !== undefined) return v;
    }
    return undefined;
  };
  const out: TokenUsage = {};
  const input = pick('input_tokens', 'inputTokens', 'promptTokens', 'prompt_tokens', 'input');
  const output = pick('output_tokens', 'outputTokens', 'completionTokens', 'completion_tokens', 'output');
  const thinking = pick('reasoning_tokens', 'thinking_tokens', 'reasoningTokens', 'reasoning');
  const cacheRead = pick('cache_read_tokens', 'cacheReadTokens', 'cachedInputTokens') ?? num(obj(usage, 'cache'), 'read');
  const cacheWrite = pick('cache_write_tokens', 'cacheWriteTokens') ?? num(obj(usage, 'cache'), 'write');
  const total = pick('total_tokens', 'totalTokens');
  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  if (thinking !== undefined) out.thinkingTokens = thinking;
  if (cacheRead !== undefined) out.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) out.cacheWriteTokens = cacheWrite;
  if (total !== undefined) out.totalTokens = total;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * `step_finish` reports ONE step's counters; a job has many steps. Sum them so
 * the caller sees the job's usage rather than only the last step's.
 */
function addUsage(previous: TokenUsage | undefined, next: TokenUsage): TokenUsage {
  if (previous === undefined) return { ...next };
  const out: TokenUsage = { ...previous };
  const add = (key: keyof TokenUsage): void => {
    const a = previous[key];
    const b = next[key];
    if (a === undefined && b === undefined) return;
    out[key] = (a ?? 0) + (b ?? 0);
  };
  add('inputTokens');
  add('outputTokens');
  add('thinkingTokens');
  add('cacheReadTokens');
  add('cacheWriteTokens');
  add('totalTokens');
  return out;
}

/** Terminal-state words we might see on a tool part. */
const DONE_WORDS = new Set(['completed', 'complete', 'done', 'success', 'succeeded', 'finished']);
const ERROR_WORDS = new Set(['error', 'failed', 'failure', 'cancelled', 'canceled', 'aborted']);

/** Failed tool calls that each get their own warning notice; the rest are only counted. */
const TOOL_ERROR_NOTICES = 5;

/** OpenCode's error type for a dropped or reset connection to the provider. */
const TRANSPORT_ERROR_TYPE = 'provider.transport';

interface OpencodeTranslator {
  onEvent(raw: Record<string, unknown>): ProviderEvent[];
  answer: Answer;
  readonly finalText: string;
  openToolNames(): Iterable<string>;
  sawTerminal: boolean;
  /** A fatal `error` / `session.error` event. A failed TOOL call never sets this. */
  sawError: boolean;
  error?: string;
  /** Tool parts that ended in an error state. Evidence, not a verdict: the agent may recover. */
  toolErrors: number;
  usage?: TokenUsage;
  sessionId?: string;
  unrecognised: Set<string>;
  deniedNotices: string[];
  /** Whether the last error was followed by more work and a final report. */
  recovery: ErrorRecovery;
}

/**
 * Build the translator.
 *
 * The contract with the caller is deliberately weak: emit a text event for
 * anything textual, an activity for anything tool-shaped, a usage event for any
 * token counters, a notice for EVERYTHING ELSE, and never throw on a shape we
 * did not anticipate. Verified failure modes already handled: `error` events
 * (observed live) and totally unknown types (spec'd above).
 */
export function createOpencodeTranslator(maxChars: number): OpencodeTranslator {
  const answer = createAnswer('opencode');
  const tx: OpencodeTranslator = {
    answer,
    get finalText() {
      return answer.value();
    },
    openToolNames: () => openParts.values(),
    sawTerminal: false,
    sawError: false,
    toolErrors: 0,
    unrecognised: new Set<string>(),
    deniedNotices: [],
    recovery: new ErrorRecovery(),
    onEvent: () => [],
  };
  let step = 0;
  const partStep = new Map<string, number>();
  const endedParts = new Set<string>();
  const openParts = new Map<string, string>();

  const translate = (raw: Record<string, unknown>): ProviderEvent[] => {
    const out: ProviderEvent[] = [];
    const at = nowIso();
    const type = str(raw, 'type') ?? 'unknown';

    const sessionId = str(raw, 'sessionID') ?? str(raw, 'session_id');
    if (sessionId !== undefined) {
      if (tx.sessionId === undefined) {
        out.push({ kind: 'started', at, conversationId: sessionId, raw });
      }
      tx.sessionId = sessionId;
    }

    // ---- errors: the one shape we verified live -----------------------------
    if (type === 'error') {
      tx.sawError = true;
      const e = obj(raw, 'error');
      const data = obj(e ?? {}, 'data');
      const message = str(e, 'message') ?? str(data, 'message') ?? str(raw, 'message') ?? 'opencode error';
      const statusCode = data?.['statusCode'] ?? e?.['status'] ?? e?.['statusCode'];
      tx.error = typeof statusCode === 'number' ? `HTTP ${statusCode}: ${message}` : message;
      const errorType = str(e, 'type');
      // Quota / no-route failures are the two I actually hit. They are
      // environment failures (no money, no route) rather than the worker doing
      // something wrong, so we label them distinctly: the operator's fix is
      // billing or config, not a better prompt.
      // A dropped connection is different: OpenCode retries it and may finish
      // the work, so while the worker runs it is a warning, not a failure.
      // buildResult decides (ErrorRecovery) whether the job survived it.
      const isTransport = errorType === TRANSPORT_ERROR_TYPE;
      const isEnv =
        !isTransport && errorType !== undefined && (errorType.startsWith('provider.') || errorType.startsWith('auth.'));
      tx.recovery.noteError(isTransport ? 'a provider connection error' : 'a worker error', message, at);
      out.push({
        kind: 'notice',
        at,
        level: isTransport ? 'warn' : 'error',
        message: isTransport
          ? `provider connection error (retrying): ${message}`
          : isEnv ? `environment failure — ${errorType}: ${message}` : message,
        raw,
      });
      return out;
    }

    // ---- part location ------------------------------------------------------
    // `run --format json` emits `part` at the top level; the server bus nests it
    // under `properties`. Both carry the same Part object, so find it once.
    const part = obj(raw, 'part') ?? obj(obj(raw, 'properties') ?? {}, 'part');
    const partState = obj(part ?? {}, 'state') ?? obj(raw, 'state');
    const partType = str(part, 'type') ?? '';
    const isStepStart = type === 'step_start' || type === 'step-start' || partType === 'step-start';
    const isStepFinish = type === 'step_finish' || type === 'step-finish' || partType === 'step-finish';

    // ---- usage, wherever it hides -------------------------------------------
    // A `step_finish` reports only its own step's counters, so accumulate them.
    // Other carriers (message.updated) report a running total, so replace.
    const usage = toTokenUsage(findUsage(raw));
    if (usage !== undefined) {
      let merged: TokenUsage;
      if (isStepFinish) merged = addUsage(tx.usage, usage);
      // A step's opening counters must not clobber what previous steps added.
      else if (isStepStart) merged = tx.usage ?? usage;
      else merged = usage;
      tx.usage = merged;
      out.push({ kind: 'usage', at, usage: merged });
    }

    // ---- tool-shaped parts --------------------------------------------------
    // Detection is by content: a `tool`/`toolName` string plus a state word, or a
    // tool-shaped `part`. `part.state` is an OBJECT, so its state word has to be
    // read off it — a plain string search never sees it.
    const isToolType = type.includes('tool') || partType === 'tool' || partType === 'tool_use';
    const toolName =
      str(part, 'tool') ??
      str(part, 'toolName') ??
      deepString(raw, ['tool', 'toolName', 'tool_name', 'name']);
    const stateWord = (
      str(partState, 'status') ??
      str(partState, 'state') ??
      deepString(raw, ['state', 'status']) ??
      ''
    ).toLowerCase();
    // Prefer the CALL id over the part id: the part id can differ between a
    // streaming update and the completed record for the same call, and splitting
    // those into two steps double-counts the tool.
    const partId =
      str(part, 'callID') ??
      str(part, 'callId') ??
      str(partState, 'callID') ??
      str(partState, 'callId') ??
      deepString(raw, ['callID', 'callId', 'id', 'partID', 'partId']) ??
      `anon-${step}`;

    if (toolName !== undefined && (stateWord !== '' || isToolType)) {
      const isDone = DONE_WORDS.has(stateWord) || type.endsWith('.completed') || type.endsWith('.done');
      const isErr = ERROR_WORDS.has(stateWord) || type.endsWith('.error');
      const isReplay = endedParts.has(partId);
      if (!isReplay) {
        answer.tool(toolName);
        if (isDone || isErr) openParts.delete(partId);
        else openParts.set(partId, toolName);
      }
      if (isDone || isErr) endedParts.add(partId);
      const errorTexts = [
        str(partState, 'error'),
        str(obj(partState, 'error'), 'message'),
        deepString(raw, ['error', 'message']),
        deepString(raw, ['error']),
      ];
      const denied = errorTexts.some(
        (t) => t !== undefined && (t.toLowerCase().includes('denied') || t.toLowerCase().includes('permission')),
      );

      const inputValue =
        partState?.['input'] ??
        part?.['input'] ??
        obj(raw, 'properties')?.['input'] ??
        raw['input'] ??
        raw['arguments'];
      const input = preview(inputValue, maxChars);

      // An error-state part often reports its only detail under `state.error`,
      // sometimes as a string and sometimes as `{ message }`.
      const stateError = partState?.['error'];
      const stateErrorText =
        typeof stateError === 'string' ? stateError : str(obj(partState, 'error'), 'message');
      const outputValue =
        partState?.['output'] ?? stateErrorText ?? part?.['output'] ?? raw['output'] ?? raw['result'];
      const output = preview(outputValue, maxChars);

      if (!partStep.has(partId)) {
        const idx = step++;
        partStep.set(partId, idx);
        const ref: ActivityRef = { stepIndex: idx, tool: toolName, toolCallId: partId };
        if (input !== undefined) ref.input = input.text;
        if (input?.truncated === true) ref.truncated = true;
        if (denied) ref.denied = true;
        out.push({ kind: 'activity-start', at, activity: ref });
      }

      if (isDone || isErr) {
        const idx = partStep.get(partId) ?? step++;
        partStep.set(partId, idx);
        let status: ActivityStatus = isErr ? 'error' : 'done';
        if (denied) status = 'denied';
        const ref: ActivityRef = { stepIndex: idx, tool: toolName, toolCallId: partId };
        if (input !== undefined) ref.input = input.text;
        if (output !== undefined) {
          ref.output = output.text;
          if (output.truncated) ref.truncated = true;
        }
        if (denied) ref.denied = true;
        out.push({ kind: 'activity-end', at, activity: ref, status });
        if (denied) tx.deniedNotices.push(toolName);
        else if (isErr) {
          // A failed tool call (a `read` of a missing path) is evidence, not a
          // verdict: the agent usually recovers and still delivers its report.
          // Only `error` / `session.error`, a nonzero exit or an empty report fail the job.
          tx.toolErrors += 1;
          const detail = (stateErrorText ?? output?.text ?? '').split('\n')[0]!.slice(0, 160);
          // The count is the evidence; past a few, per-call warnings only bury real ones.
          if (tx.toolErrors <= TOOL_ERROR_NOTICES) out.push({
            kind: 'notice',
            at,
            level: 'warn',
            message: `opencode tool ${toolName} failed (step ${idx})${detail === '' ? '' : `: ${detail}`}`,
          });
        }
      } else {
        // In-flight: emit an update so a long tool call is not a silent gap.
        const idx = partStep.get(partId) ?? 0;
        const ref: ActivityRef = { stepIndex: idx, tool: toolName, toolCallId: partId };
        if (input !== undefined) ref.input = input.text;
        if (output !== undefined) ref.output = output.text;
        out.push({ kind: 'activity-update', at, activity: ref });
      }
      return out;
    }

    // ---- text ---------------------------------------------------------------
    const text = deepString(raw, ['text', 'content', 'delta', 'textDelta']);
    const msgId = str(part, 'messageID') ?? str(part, 'messageId') ?? deepString(raw, ['messageID', 'messageId']);
    const isThinking = type.includes('thinking') || type.includes('reasoning') || partType === 'thinking' || partType === 'reasoning';
    if (text !== undefined && text !== '') {
      if (!isThinking) answer.text(text, msgId);
      out.push({ kind: 'text', at, text, stream: isThinking ? 'thinking' : 'assistant', ...(msgId === undefined ? {} : { messageKey: msgId }) });
      // A text event is also our best evidence the run is producing output, so
      // it doubles as a terminal marker candidate below.
      return out;
    }
    if (!isThinking && (type === 'text' || partType === 'text') && hasEmptyText(raw, ['text', 'content', 'delta', 'textDelta'])) {
      if (msgId === undefined) answer.emptyMessage();
      else answer.text('', msgId);
      return out;
    }

    // ---- step boundaries ----------------------------------------------------
    if (isStepStart || isStepFinish) {
      // Verified in the installed OpenCode CLI: session.step.ended emits
      // step_finish with part.reason = data.finish. Tool-call/length finishes
      // end only a step; "stop" confirms the assistant finished normally.
      if (isStepFinish && str(part, 'reason') === 'stop') tx.recovery.noteCompletion();
      else tx.recovery.invalidateCompletion();
      return out;
    }

    // ---- session lifecycle --------------------------------------------------
    // Documented bus names (opencode.ai/docs/server "Events"), UNVERIFIED for
    // `run --format json`. Treated as terminal only for the unambiguous ones.
    if (type === 'session.idle' || type === 'session.idle.completed' || type === 'session.completed') {
      tx.sawTerminal = true;
      tx.recovery.noteCompletion();
      out.push({ kind: 'notice', at, level: 'info', message: `opencode ${type}`, raw });
      return out;
    }
    if (type === 'session.error') {
      tx.sawError = true;
      tx.error = str(obj(raw, 'error'), 'message') ?? str(raw, 'message') ?? 'opencode session.error';
      tx.recovery.noteError('a worker error', tx.error, at);
      out.push({ kind: 'notice', at, level: 'error', message: tx.error, raw });
      return out;
    }

    // ---- fallthrough: never drop data ---------------------------------------
    if (type === 'unknown' || !KNOWN_TYPES.has(type)) {
      tx.unrecognised.add(type);
      out.push({
        kind: 'notice',
        at,
        level: 'info',
        message: `opencode emitted unrecognised event type "${type}" (payload preserved in events.jsonl)`,
        raw,
      });
      return out;
    }

    out.push({ kind: 'notice', at, level: 'info', message: `opencode ${type}`, raw });
    return out;
  };

  tx.onEvent = (raw) => {
    const out = translate(raw);
    tx.recovery.observe(out);
    return out;
  };
  return tx;
}

/**
 * The event types we have a behaviour for. Anything outside this set gets the
 * "unrecognised" notice. Kept as a set (rather than a switch with a default) so
 * adding a handled type is a one-line, reviewable change.
 */
const KNOWN_TYPES = new Set([
  'error',
  'step_start',
  'step-start',
  'step_finish',
  'step-finish',
  'session.idle',
  'session.idle.completed',
  'session.completed',
  'session.error',
  'session.updated',
  'message.updated',
  'message.part.updated',
  'message.part.completed',
  'message.completed',
  'tool.started',
  'tool.completed',
  'tool.error',
  'text',
  'unknown',
]);

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

export function buildResult(args: {
  jobId: string;
  startedAtMs: number;
  stateDir: string;
  exit: ExitInfo;
  tx: OpencodeTranslator;
}): JobResult {
  const { jobId, startedAtMs, stateDir, exit, tx } = args;
  const durationMs = Date.now() - startedAtMs;

  let status: JobStatus;
  let error: string | undefined;

  // Event types the parser did not know: the clue when a run looks empty or broken.
  const unrecognised = tx.unrecognised.size > 0 ? ` · unrecognised events: ${[...tx.unrecognised].join(', ')}` : '';
  const toolErrors = tx.toolErrors > 0 ? ` · ${tx.toolErrors} tool error(s)` : '';
  // An error the worker got past: more work and a final report followed it. A
  // signal kill is no evidence of completion, so it needs a real exit code.
  for (const name of tx.openToolNames()) tx.answer.tool(name);
  const response = tx.answer.value();
  const recovered = tx.recovery.recovered(response, exit.code);
  const early = earlyVerdict(exit, durationMs);
  if (early !== undefined) {
    ({ status, error } = early);
  } else if (tx.sawError && recovered === undefined) {
    // An `error` or `session.error` event (never a failed tool call: see
    // toolErrors). opencode's provider.quota 402 exits 1 with an error event
    // and no text, so this is the common path for a misconfigured account.
    status = 'error';
    error = `${tx.error ?? 'worker error'}${unrecognised}${stderrClause(exit.stderr)}`;
  } else if (tx.deniedNotices.length > 0) {
    // Same reasoning as agy: a denied tool means the work did not happen, and
    // opencode may well exit 0. Do not report that as a success.
    status = 'denied';
    error = deniedText(tx.deniedNotices, '');
  } else if (exit.code !== 0 && recovered === undefined) {
    status = 'error';
    error = `exited ${exit.code}${unrecognised}${toolErrors}${stderrClause(exit.stderr)}`;
  } else {
    const empty = emptyResponseVerdict(response, exit.stderr, { detail: `${unrecognised}${toolErrors}` });
    if (empty !== undefined) {
      ({ status, error } = empty);
    } else {
      status = 'success';
    }
  }

  const out = jobResult({ provider: 'opencode', jobId, status, error, exit, response, answerKey: tx.answer.answerKey(), startedAtMs, durationMs, stateDir });
  if (tx.usage !== undefined) out.usage = tx.usage;
  if (tx.unrecognised.size > 0) out.raw = { unrecognisedEventTypes: [...tx.unrecognised] };
  if (tx.sessionId !== undefined) {
    out.raw = { ...(out.raw ?? {}), sessionId: tx.sessionId };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/** Parse `opencode models` lines (`provider/model`, optionally `#variant` is not expected). */
function parseOpencodeModels(stdout: string): ModelInfo[] {
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const id = raw.trim().split(/\s+/)[0] ?? '';
    // Accept only provider/model-looking tokens; skip banners and noise.
    if (!/^[A-Za-z0-9_.-]+\/[^\s]+$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: id, efforts: [] });
  }
  return out;
}

/** Lazy, never throws. verified:false — the output format is unconfirmed. */
export async function listOpencodeModels(run: RunFn, options?: ListModelsOptions): Promise<ModelCatalog> {
  const base: ModelCatalog = {
    provider: 'opencode',
    models: [],
    defaultSource: 'unknown',
    source: 'live',
    stale: false,
    verified: false,
  };
  try {
    const r = await run(opencodeBinary(), ['models'], options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS);
    const models = parseOpencodeModels(r.stdout);
    if (models.length > 0) return { ...base, models };
    return {
      ...base,
      error: r.error ?? '`opencode models` printed no recognizable models (output format unverified; pass an explicit provider/model)',
    };
  } catch (e) {
    return { ...base, error: errMessage(e) };
  }
}

export const opencodeProvider: Provider = {
  name: 'opencode',
  defaultUnrestricted: false,

  accountUsage: () => opencodeUsage(opencodeBinary()),
  available: () => binaryAvailable(opencodeBinary()),

  describeSandbox: sandboxPlan,

  listModels: (options) => listOpencodeModels(runCapture, options),

  spawn(spec: SpawnSpec): Promise<WorkerHandle> {
    const tx = createOpencodeTranslator(spec.maxOutputChars ?? 2000);
    return runNdjsonWorker({
      provider: 'opencode',
      binary: opencodeBinary(),
      spec,
      buildArgv,
      // `run --format json` is documented as raw JSON events, but --format
      // default prints human text, and a future version could add banner lines;
      // the runner surfaces those rather than dropping them.
      translate: tx.onEvent,
      buildResult: (ctx) => buildResult({ ...ctx, tx }),
      afterResult(final) {
        const notice = recoveredErrorNotice(tx.recovery.recovered(tx.finalText, final.exitCode), final);
        return notice === undefined ? [] : [notice];
      },
    });
  },
};
