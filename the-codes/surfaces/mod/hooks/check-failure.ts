/**
 * Pure, dependency-free check failure extraction and summary helpers.
 *
 * Single source of truth shared by forge/checks.ts (extraction from full 8KB
 * verdict streams), mod/hooks/notice.ts (mod completion notices),
 * channel/src/watch-source.ts (hook completion notices), and
 * channel/src/views.ts (concise status / pipeline_status).
 */
import { sanitizeText } from './text.ts';

export const CHECK_FAILURE_MAX_LINES = 4;
export const CHECK_FAILURE_MAX_CHARS = 320;
const CHECK_FAILURE_LINE_MAX_CHARS = 200;

export interface CheckFailureInput {
  readonly failure?: string | null;
  readonly outputTail?: string | null;
  readonly stdoutTail?: string | null;
  readonly stderrTail?: string | null;
  readonly reason?: string | null;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly signal?: string | null;
  readonly skipped?: string | null;
}

export interface CheckFailure {
  readonly name: string;
  readonly detail: string;
}

export interface CheckLike extends CheckFailureInput {
  readonly name?: string;
  readonly ok?: boolean;
  readonly passed?: boolean;
  readonly check?: { readonly name?: string };
}

export interface NoticeChecks {
  readonly passed: number;
  readonly total: number;
  readonly failed?: readonly string[];
  readonly failures?: readonly CheckFailure[];
}

const TRUNCATION_MARKER_RE = /^\[\.\.\.\d+ earlier bytes omitted\.\.\.\]$/;
const WRAPPER_NOISE_RE = /^(?:npm\s+(?:error|ERR!|warn|notice)\b|ELIFECYCLE\b|error Command failed with exit code\b|exit status \d+\b|✗\s+\S+(?:\s+\S+)?\s+failed\s*\([^)]+\)\s*$|Found \d+ errors?\b)/i;
const PASS_OR_INFO_RE = /^(?:✔\s|\(pass\)\s|ok\s+\d+\b|PASS\s+|ℹ\s*(?:tests|suites|pass|cancelled|skipped|todo|duration_ms)\b)/;

const BLOCKING_HEADING_RE = /^(?:[-*+]\s+)?(?:#{1,6}\s+|\*\*)blocking\b/i;
const BLOCKING_EMPTY_RE = /(?:\b(?:0|no|none)\s+blocking\b|blocking(?:\s*\(\s*0\s*\))?\s*[:*]*\s*(?:none|0)?\s*$)/i;
const SECTION_BOUNDARY_RE = /^(?:#{1,6}\s|\*\*[^*]+\*\*:?\s*$|---+|\*\*\*+|___+)$/;

const NODE_FAIL_SUMMARY_RE = /^✖ failing tests:$/;
const TEST_FAIL_RE = /^(?:[✖✘×]\s|\(fail\)\s|not ok\s+\d+\b|FAIL\s+|FAILED\s+|---\s*FAIL:\s+|thread\s+'.+'\s+panicked\b)/;
const TEST_DETAIL_RE = /^(?:AssertionError|Error|TypeError|ReferenceError|SyntaxError|RangeError|Expected|Received|Actual|left:|right:|assertion\b|[-+]\s|['"`0-9].*\s[!=]==?\s)/i;
const STACK_FRAME_RE = /^at\s+/;

const ERROR_LINE_RE = /(?:^|\s)(?:error(?:\[[A-Z0-9]+\]|\s+TS\d+)?\s*:|(?:Assertion|Type|Reference|Syntax|Range|Eval|URI)?Error(?:\s*\[[A-Z0-9_]+\])?\s*:|panic:|fatal:)/;

function clipLine(line: string, max: number): string {
  if (line.length <= max) return line;
  let cut = line.slice(0, Math.max(0, max - 1));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  const space = cut.lastIndexOf(' ');
  const trimmed = (space >= Math.floor(max * 0.6) ? cut.slice(0, space) : cut).trimEnd();
  return `${trimmed}…`;
}

function capLines(
  rawLines: readonly string[],
  maxLines = CHECK_FAILURE_MAX_LINES,
  maxChars = CHECK_FAILURE_MAX_CHARS,
): string | null {
  const nonEmpty = rawLines.map((l) => l.trim()).filter((l) => l !== '');
  if (nonEmpty.length === 0) return null;
  const out: string[] = [];
  let used = 0;
  for (const line of nonEmpty) {
    if (out.length >= maxLines) break;
    const sep = out.length === 0 ? 0 : 1;
    const remaining = maxChars - used - sep;
    if (remaining < 16) break;
    const clipped = clipLine(line, Math.min(CHECK_FAILURE_LINE_MAX_CHARS, remaining));
    out.push(clipped);
    used += sep + clipped.length;
  }
  return out.length > 0 ? out.join('\n') : null;
}

function cleanLines(raw: string): string[] {
  return sanitizeText(raw)
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => !TRUNCATION_MARKER_RE.test(line.trim()));
}

function inlineBlockingText(line: string): string {
  const after = line.replace(BLOCKING_HEADING_RE, '').replace(/^[*: ]*(?:\(\d+\))?[*: ]*/, '').trim();
  return /^(?:none|0|findings?)$/i.test(after) ? '' : after;
}

/**
 * Extract findings from a markdown `**Blocking**` / `### Blocking` section
 * (e.g. Topos PR recap). Drops bare heading chrome when bullet/body lines follow.
 */
function extractBlockingSection(lines: readonly string[]): string[] | null {
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!BLOCKING_HEADING_RE.test(trimmed)) continue;
    if (/\b(?:0|no|none)\s+blocking\b/i.test(trimmed) || /blocking(?:\s*\(\s*0\s*\))?\s*[:*]*\s*(?:none|0)\s*$/i.test(trimmed)) {
      continue;
    }
    const inline = inlineBlockingText(trimmed);
    const body: string[] = [];
    for (let j = i + 1; j < lines.length && body.length < CHECK_FAILURE_MAX_LINES; j++) {
      const next = lines[j]!.trim();
      if (next === '') {
        if (body.length > 0) break;
        continue;
      }
      if (SECTION_BOUNDARY_RE.test(next) && !BLOCKING_HEADING_RE.test(next)) break;
      body.push(next);
    }
    if (body.length > 0) return inline ? [inline, ...body].slice(0, CHECK_FAILURE_MAX_LINES) : body;
    if (inline && !BLOCKING_EMPTY_RE.test(trimmed)) return [inline];
  }
  return null;
}

const TEST_SCAN_LINES = 24;
const INTERNAL_FRAME_RE = /\(?(?:node:|internal\/)|[\\/]node_modules[\\/]/;
const FRAME_LOCATION_RE = /(?:file:\/\/)?([^\s()]+?):(\d+)(?::(\d+))?\)?$/;

/**
 * The first stack frame outside the runtime and node_modules, as `at <dir/file>:<line>`
 * (the last two path segments, so the line number survives clipping), or null.
 */
function firstUserFrame(lines: readonly string[], from: number): string | null {
  for (let j = from; j < lines.length; j++) {
    const t = lines[j]!.trim();
    if (!STACK_FRAME_RE.test(t)) return null;
    if (INTERNAL_FRAME_RE.test(t)) continue;
    const at = shortLocation(t);
    if (at !== null) return `at ${at}`;
  }
  return null;
}

/** `<dir/file>:<line>` from a frame or location, keeping the last two path segments. */
function shortLocation(s: string): string | null {
  const m = FRAME_LOCATION_RE.exec(s.replace(/'$/, ''));
  if (m === null) return null;
  const file = m[1]!.replace(/^'/, '').split(/[\\/]/).filter(Boolean).slice(-2).join('/');
  return `${file}:${m[2]}`;
}

const TAP_NOT_OK_RE = /^not ok \d+\b/;
const TAP_KEY_RE = /^([A-Za-z_]+):\s*(.*)$/;

/** The keys of the TAP YAML block opening at `start` (its `---` line), block scalars joined. */
function tapFields(lines: readonly string[], start: number): Map<string, string> {
  const fields = new Map<string, string>();
  const indent = (l: string) => l.length - l.trimStart().length;
  const base = indent(lines[start]!);
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '...') break;
    if (line.trim() === '' || indent(line) !== base) continue;
    const m = TAP_KEY_RE.exec(line.trim());
    if (m === null) continue;
    let value = m[2]!;
    if (/^[|>][-+]?$/.test(value)) {
      const body: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1]!.trim() === '' || indent(lines[i + 1]!) > base)) body.push(lines[++i]!.trim());
      value = body.join('\n');
    }
    fields.set(m[1]!, value.replace(/^'(.*)'$/s, '$1'));
  }
  return fields;
}

/**
 * node:test's TAP reporter (its default when output is piped before Node 23): the
 * first failing leaf test, its error and its location. A suite's own entry only
 * says its subtests failed, so it is skipped for the test that did.
 */
function extractTapFailure(lines: readonly string[]): string[] | null {
  for (let i = 0; i < lines.length - 1; i++) {
    const head = lines[i]!.trim();
    if (!TAP_NOT_OK_RE.test(head) || lines[i + 1]!.trim() !== '---') continue;
    const fields = tapFields(lines, i + 1);
    if (fields.get('failureType') === 'subtestsFailed') continue;
    const error = (fields.get('error') ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(0, 2);
    const at = fields.has('location') ? shortLocation(fields.get('location')!) : null;
    return [head, ...error, ...(at === null ? [] : [`at ${at}`])];
  }
  return null;
}

/**
 * Extract the failing test name and its assertion/error lines from common test
 * runners (node:test, vitest, jest, pytest, cargo test, go test, plugin test).
 */
function extractTestFailure(lines: readonly string[]): string[] | null {
  const summaryIdx = lines.findIndex((l) => NODE_FAIL_SUMMARY_RE.test(l.trim()));
  const scope = summaryIdx >= 0 ? lines.slice(summaryIdx + 1) : lines;

  // Multiple single-line FAILED / not ok entries (e.g. pytest summary)
  const failedLines = scope
    .map((l) => l.trim())
    .filter((t) => /^(?:FAILED\s+|not ok\s+\d+\b)/.test(t));
  if (failedLines.length > 1) return failedLines.slice(0, CHECK_FAILURE_MAX_LINES);

  for (let i = 0; i < scope.length; i++) {
    const trimmed = scope[i]!.trim();
    if (!TEST_FAIL_RE.test(trimmed) || NODE_FAIL_SUMMARY_RE.test(trimmed) || WRAPPER_NOISE_RE.test(trimmed)) continue;
    const collected = [trimmed];
    let hasMessage = false;
    let frame: string | null = null;
    for (let j = i + 1; j < scope.length && j <= i + TEST_SCAN_LINES; j++) {
      const nextRaw = scope[j]!;
      const next = nextRaw.trim();
      if (next === '') {
        // Node assert.equal inserts one blank line before the actual/expected diff.
        const peekRaw = scope[j + 1];
        const peek = peekRaw?.trim() ?? '';
        if (peek !== '' && (STACK_FRAME_RE.test(peek) || /^\s/.test(peekRaw!) || TEST_DETAIL_RE.test(peek))) {
          continue;
        }
        if (hasMessage) break;
        continue;
      }
      if (PASS_OR_INFO_RE.test(next) || WRAPPER_NOISE_RE.test(next)) break;
      if (STACK_FRAME_RE.test(next)) {
        frame = firstUserFrame(scope, j);
        break;
      }
      if (TEST_FAIL_RE.test(next) || /^\s/.test(nextRaw) || TEST_DETAIL_RE.test(next)) {
        if (collected.length < CHECK_FAILURE_MAX_LINES) collected.push(next);
        hasMessage = true;
      } else {
        break;
      }
    }
    // The location is what the fix needs most, so it displaces the last message line.
    return frame === null ? collected : [...collected.slice(0, CHECK_FAILURE_MAX_LINES - 1), frame];
  }
  return null;
}

/** Extract compiler, linter, or runtime error lines while skipping wrapper noise. */
function extractErrorLines(lines: readonly string[]): string[] | null {
  const collected: string[] = [];
  for (let i = 0; i < lines.length && collected.length < CHECK_FAILURE_MAX_LINES; i++) {
    const trimmed = lines[i]!.trim();
    if (trimmed === '' || WRAPPER_NOISE_RE.test(trimmed) || PASS_OR_INFO_RE.test(trimmed)) continue;
    if (!ERROR_LINE_RE.test(trimmed)) continue;
    collected.push(trimmed);
    const next = lines[i + 1]?.trim() ?? '';
    if (collected.length < CHECK_FAILURE_MAX_LINES && /^-->\s/.test(next)) {
      collected.push(next);
      i++;
    }
  }
  return collected.length > 0 ? collected : null;
}

/** Fallback: last few non-noise lines when no structured failure pattern matches. */
function extractTailFallback(lines: readonly string[]): string[] | null {
  const meaningful = lines
    .map((l) => l.trim())
    .filter((t) => t !== '' && !PASS_OR_INFO_RE.test(t) && !WRAPPER_NOISE_RE.test(t));
  if (meaningful.length > 0) return meaningful.slice(-CHECK_FAILURE_MAX_LINES);
  const nonEmpty = lines.map((l) => l.trim()).filter((t) => t !== '');
  return nonEmpty.length > 0 ? nonEmpty.slice(-CHECK_FAILURE_MAX_LINES) : null;
}

function fallbackReason(input: CheckFailureInput): string | null {
  if (input.timedOut === true) return 'timed out';
  if (typeof input.signal === 'string' && input.signal.trim() !== '') return `killed by ${input.signal.trim()}`;
  if (typeof input.reason === 'string' && input.reason.trim() !== '') {
    return capLines([sanitizeText(input.reason)], 1);
  }
  if (typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)) {
    return `exit ${input.exitCode}`;
  }
  return null;
}

/**
 * Extract the concise failure reason (at most 4 lines / 320 chars) from a
 * failed check verdict or acceptance check record. Returns null when no
 * failure evidence is present.
 */
export function extractCheckFailure(input: CheckFailureInput): string | null {
  if (typeof input.skipped === 'string' && input.skipped.trim() !== '') {
    const why = typeof input.reason === 'string' && input.reason.trim() !== ''
      ? sanitizeText(input.reason)
      : `skipped: ${input.skipped.trim()}`;
    return capLines([why], 1);
  }

  const rawOutput = typeof input.stdoutTail === 'string' || typeof input.stderrTail === 'string'
    ? [text(input.stdoutTail), text(input.stderrTail)].filter((s) => s !== '').join('\n')
    : text(input.outputTail);

  const lines = rawOutput === '' ? [] : cleanLines(rawOutput);
  const extracted = lines.length === 0
    ? null
    : extractBlockingSection(lines)
      ?? extractTapFailure(lines)
      ?? extractTestFailure(lines)
      ?? extractErrorLines(lines)
      ?? extractTailFallback(lines);

  if (input.timedOut === true) {
    if (extracted === null) return 'timed out';
    const hasTimeout = extracted.some((l) => /timed? ?out/i.test(l));
    return capLines(hasTimeout ? extracted : ['timed out', ...extracted]);
  }

  if (extracted !== null) return capLines(extracted);
  return fallbackReason(input);
}

/**
 * Resolve the concise failure detail for a failed check: use its stored
 * `failure` field (extracted from full 8KB streams at check time) when
 * present, otherwise extract it from the check's tails/metadata.
 */
export function resolveCheckFailure(check: CheckFailureInput): string | null {
  if (typeof check.failure === 'string') {
    const stored = capLines(cleanLines(check.failure));
    if (stored !== null) return stored;
  }
  return extractCheckFailure(check);
}

/** Records read back from disk may be hand-edited or partly written; anything not a string is no text. */
function text(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function isCheck(c: unknown): c is CheckLike {
  return typeof c === 'object' && c !== null && !Array.isArray(c);
}

function checkName(c: CheckLike): string | null {
  const n = typeof c.name === 'string' ? c.name : isCheck(c.check) ? c.check.name : undefined;
  return typeof n === 'string' && n !== '' ? n : null;
}

function checkPassed(c: CheckLike): boolean {
  return c.ok === true || c.passed === true;
}

/**
 * Single builder for notice check tallies and concise failure details, shared
 * by the mod announcer (`notice.ts`) and hook announcer (`watch-source.ts`).
 */
export function summarizeNoticeChecks(raw: readonly unknown[] | undefined): NoticeChecks | null {
  const checks = Array.isArray(raw) ? raw.filter(isCheck) : [];
  if (checks.length === 0) return null;
  const passed = checks.filter(checkPassed).length;
  const failed: string[] = [];
  const failures: CheckFailure[] = [];
  for (const c of checks) {
    if (checkPassed(c)) continue;
    const name = checkName(c);
    if (name === null) continue;
    failed.push(name);
    const detail = resolveCheckFailure(c);
    if (detail !== null) failures.push({ name, detail });
  }
  return {
    passed,
    total: checks.length,
    failed,
    ...(failures.length > 0 ? { failures } : {}),
  };
}

/**
 * Map of failed check name → concise failure detail, for concise `status` and
 * `pipeline_status` views. Every named failed check has an entry, so the keys
 * are the failed list. Returns null when no check failed.
 */
export function failedCheckMap(raw: readonly unknown[] | undefined): Record<string, string> | null {
  const checks = Array.isArray(raw) ? raw.filter(isCheck) : [];
  if (checks.length === 0) return null;
  const entries: [string, string][] = [];
  for (const c of checks) {
    if (checkPassed(c)) continue;
    const name = checkName(c);
    if (name === null) continue;
    entries.push([name, resolveCheckFailure(c) ?? 'failed']);
  }
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}
