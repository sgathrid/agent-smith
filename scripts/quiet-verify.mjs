#!/usr/bin/env node
/**
 * quiet-verify.mjs — silent-on-pass wrapper for repo verification.
 *
 * Swallows passing test/check noise and prints a single concise line on exit 0.
 * On failure, extracts failing test blocks / error output (capped cleanly) to
 * stderr and exits non-zero.
 *
 * Modes:
 *   (default)    typecheck + full node tests + construct check
 *   --fast       typecheck + construct check (skips full test suite)
 *   --construct  construct check only
 *   --plugin     plugin validate + plugin engine tests quietly
 *   --cwd <dir>  run in the given repo/worktree directory (defaults to git root of cwd)
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LINES = 80;
const MAX_CHARS = 6000;

export const USAGE = `Usage: node scripts/quiet-verify.mjs [options]

Options:
  --fast         Run typecheck and construct check (skip full test suite)
  --construct    Run construct check only
  --plugin       Run plugin validate + plugin engine tests quietly
  --cwd <dir>    Target repository or worktree directory
  -h, --help     Show this help message
`;

export function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

const PASS_LINE_RE = /^\s*(?:✔\s|\(pass\)\s|ok\s+\d+\b)/;
const FAIL_START_RE = /^\s*(?:✖\s|\(fail\)\s|not ok\s+\d+\b)/;
const INFO_SKIP_RE = /^\s*ℹ (?:tests|suites|pass|cancelled|skipped|todo|duration_ms)\b/;
const FAIL_SUMMARY_RE = /^\s*(?:ℹ fail\b|\d+ fail\b)/;
const TEST_FILE_HEADER_RE = /^[^\s(].*\.[cm]?[jt]sx?:\s*$/;
const VALIDATE_SECTION_RE = /^\s*Validating\b/i;
const VALIDATE_ERROR_START_RE = /^\s*(?:[✘✖✗]\s|Found \d+ errors?\b|.*Validation failed\b|Error:)/i;
const VALIDATE_NOISE_START_RE = /^\s*(?:⚠\s*Found \d+ warnings?\b|About these checks:|These plugin directory checks|The directory also runs)/i;

/**
 * Extract failing test blocks and failure summaries from noisy test output so
 * earlier passing tests and their console logs never crowd out real failures.
 * Preserves preceding test file headers (e.g. `tests/engine/foo.test.tsx:`)
 * before `(fail)` lines so each failing test is immediately identifiable.
 * Returns { text, structured } where `structured` indicates whether explicit
 * failure blocks were found (vs. an unstructured crash needing tail capping).
 */
export function extractTestFailures(text) {
  const lines = text.split(/\r?\n/);

  // 1. Node's built-in `✖ failing tests:` summary lists every failing test and
  // its assertion details at the end of the run with zero passing-test noise.
  const summaryIdx = lines.findIndex((line) => /^\s*✖ failing tests:\s*$/.test(line));
  if (summaryIdx !== -1) {
    const kept = [];
    for (let i = summaryIdx; i < lines.length; i++) {
      if (INFO_SKIP_RE.test(lines[i])) continue;
      kept.push(lines[i]);
    }
    return { text: kept.join('\n').trim(), structured: true };
  }

  // 2. Otherwise, collect explicit failure blocks (`✖ ...`, `(fail) ...`,
  // `not ok ...`) plus their preceding file header, attached assertion lines,
  // and fail counts.
  const blocks = [];
  let inFailure = false;
  let currentFileHeader = null;
  let emittedFileHeader = null;
  for (const line of lines) {
    if (TEST_FILE_HEADER_RE.test(line)) {
      currentFileHeader = line.trim();
      inFailure = false;
      continue;
    }
    if (FAIL_START_RE.test(line)) {
      if (currentFileHeader && emittedFileHeader !== currentFileHeader) {
        blocks.push(currentFileHeader);
        emittedFileHeader = currentFileHeader;
      }
      inFailure = true;
      blocks.push(line);
      continue;
    }
    if (FAIL_SUMMARY_RE.test(line)) {
      inFailure = false;
      blocks.push(line);
      continue;
    }
    if (PASS_LINE_RE.test(line) || INFO_SKIP_RE.test(line)) {
      inFailure = false;
      continue;
    }
    if (inFailure) {
      // Non-indented non-empty lines after a blank line usually belong to the
      // next test's console output; indented lines and stack frames stay attached.
      if (line === '' || /^\s/.test(line) || /^(?:AssertionError|Error|TypeError|RangeError|SyntaxError|ReferenceError|\s*at\s|Expected|Received|\+|-)/.test(line)) {
        blocks.push(line);
      } else {
        inFailure = false;
      }
    }
  }
  const blockText = blocks.join('\n').trim();
  if (blockText) {
    return { text: blockText, structured: true };
  }

  // 3. Unstructured failure (e.g. crash before any test ran): drop passing lines
  // and signal tail capping so the crash traceback at the bottom survives.
  const fallback = lines.filter((line) => !PASS_LINE_RE.test(line) && !INFO_SKIP_RE.test(line)).join('\n').trim();
  return { text: fallback, structured: false };
}

/**
 * Extract failure details from `npm run test:plugin` (`claude plugin validate`
 * followed by `claude plugin test`). Handles both plugin test `(fail)` blocks
 * (with file headers) and `claude plugin validate` error blocks without dumping
 * boilerplate warning walls.
 */
export function extractPluginFailures(text) {
  const testResult = extractTestFailures(text);
  if (testResult.structured) {
    return testResult;
  }

  // No `(fail)` test blocks: likely a `claude plugin validate` failure.
  const lines = text.split(/\r?\n/);
  const kept = [];
  let currentSection = null;
  let emittedSection = null;
  let inErrorBlock = false;

  for (const line of lines) {
    if (VALIDATE_SECTION_RE.test(line)) {
      currentSection = line.trim();
      inErrorBlock = false;
      continue;
    }
    if (VALIDATE_NOISE_START_RE.test(line)) {
      inErrorBlock = false;
      continue;
    }
    if (VALIDATE_ERROR_START_RE.test(line)) {
      if (currentSection && emittedSection !== currentSection) {
        kept.push(currentSection);
        emittedSection = currentSection;
      }
      inErrorBlock = true;
      kept.push(line);
      continue;
    }
    if (inErrorBlock) {
      if (line === '' || /^\s/.test(line) || /^[•*-]\s/.test(line)) {
        kept.push(line);
      } else {
        inErrorBlock = false;
      }
    }
  }

  const extracted = kept.join('\n').trim();
  if (extracted) {
    return { text: extracted, structured: true };
  }
  return testResult;
}

/**
 * Cap failure output by line count and character count so it never floods context.
 * When `fromEnd` is true, preserves the tail (useful for unstructured crash logs).
 */
export function capOutput(text, { maxLines = MAX_LINES, maxChars = MAX_CHARS, fromEnd = false } = {}) {
  const trimmed = text.trim();
  if (!trimmed) return '';

  const lines = trimmed.split(/\r?\n/);
  let out;
  let truncatedLines = 0;

  if (lines.length > maxLines) {
    truncatedLines = lines.length - maxLines;
    out = fromEnd ? lines.slice(-maxLines).join('\n') : lines.slice(0, maxLines).join('\n');
  } else {
    out = trimmed;
  }

  if (out.length > maxChars) {
    if (fromEnd) {
      out = out.slice(-maxChars).trimStart();
      return `... (earlier output truncated at ${maxChars} chars)\n${out}`;
    }
    out = out.slice(0, maxChars).trimEnd();
    return `${out}\n... (output truncated at ${maxChars} chars)`;
  }

  if (truncatedLines > 0) {
    return fromEnd
      ? `... (${truncatedLines} earlier lines truncated)\n${out}`
      : `${out}\n... (${truncatedLines} more lines truncated)`;
  }
  return out;
}

/**
 * Resolve `startDir` to its git worktree root, falling back when not in a git repo.
 */
export function resolveRepoRoot(startDir, exec = defaultExec, fallback = REPO_ROOT) {
  const dir = path.resolve(startDir);
  const res = exec('git', ['rev-parse', '--show-toplevel'], dir);
  if (!res.error && res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim()) {
    return res.stdout.trim();
  }
  return fallback;
}

/**
 * Parse CLI arguments strictly.
 */
export function parseArgs(argv) {
  let mode = 'full';
  let cwdArg = null;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--fast') {
      mode = 'fast';
    } else if (arg === '--construct') {
      mode = 'construct';
    } else if (arg === '--plugin') {
      mode = 'plugin';
    } else if (arg === '--cwd') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        return { error: 'Missing value for --cwd' };
      }
      cwdArg = next;
      i++;
    } else if (arg.startsWith('--cwd=')) {
      const value = arg.slice('--cwd='.length);
      if (!value) return { error: 'Missing value for --cwd' };
      cwdArg = value;
    } else {
      return { error: `Unknown option: ${arg}` };
    }
  }

  return { mode, cwdArg, help };
}

function defaultExec(cmd, args, cwd) {
  return spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function extractTestSummary(stdout) {
  const match = stdout.match(/ℹ tests (\d+)/);
  return match ? `${match[1]} tests` : 'tests';
}

function extractPluginTestSummary(output) {
  const ran = output.match(/Ran (\d+) tests/);
  if (ran) return `${ran[1]} tests`;
  const pass = output.match(/^\s*(\d+) pass\b/m);
  return pass ? `${pass[1]} tests` : '';
}

/**
 * Run verification steps quietly. Returns { code, stdout, stderr }.
 */
export function runQuietVerify(argv = [], options = {}) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    return { code: 2, stdout: '', stderr: `${parsed.error}\n\n${USAGE}` };
  }
  if (parsed.help) {
    return { code: 0, stdout: USAGE, stderr: '' };
  }

  const exec = options.exec ?? defaultExec;
  const now = options.now ?? (() => Date.now());
  const start = now();

  const cwd = options.cwd ?? (
    parsed.cwdArg
      ? resolveRepoRoot(parsed.cwdArg, exec, path.resolve(parsed.cwdArg))
      : resolveRepoRoot(process.cwd(), exec, REPO_ROOT)
  );

  const steps = [];

  if (parsed.mode === 'construct') {
    steps.push({ name: 'construct', cmd: process.execPath, args: ['construct/scripts/check.mjs'] });
  } else if (parsed.mode === 'plugin') {
    steps.push({ name: 'plugin tests', isPluginTest: true, cmd: npmCommand(), args: ['--silent', 'run', 'test:plugin'] });
  } else if (parsed.mode === 'fast') {
    steps.push(
      { name: 'typecheck', cmd: npmCommand(), args: ['--silent', 'run', 'typecheck'] },
      { name: 'construct', cmd: process.execPath, args: ['construct/scripts/check.mjs'] },
    );
  } else {
    steps.push(
      { name: 'typecheck', cmd: npmCommand(), args: ['--silent', 'run', 'typecheck'] },
      { name: 'tests', isTest: true, cmd: process.execPath, args: ['scripts/testing/run.mjs'] },
      { name: 'construct', cmd: process.execPath, args: ['construct/scripts/check.mjs'] },
    );
  }

  const passedLabels = [];

  for (const step of steps) {
    const res = exec(step.cmd, step.args, cwd);
    const code = res.status ?? 1;
    if (res.error || code !== 0) {
      const elapsed = formatDuration(now() - start);
      const combined = [res.error?.message, res.stderr, res.stdout].filter(Boolean).join('\n');
      let capped;
      if (step.isPluginTest) {
        const extracted = extractPluginFailures(combined);
        capped = capOutput(extracted.text, { fromEnd: !extracted.structured });
      } else if (step.isTest) {
        const extracted = extractTestFailures(combined);
        capped = capOutput(extracted.text, { fromEnd: !extracted.structured });
      } else {
        capped = capOutput(combined);
      }
      const body = capped ? `\n${capped}\n` : '\n';
      return {
        code: code === 0 ? 1 : code,
        stdout: '',
        stderr: `✗ ${step.name} failed (${elapsed})${body}`,
      };
    }
    if (step.isPluginTest) {
      const count = extractPluginTestSummary([res.stdout, res.stderr].filter(Boolean).join('\n'));
      const elapsed = formatDuration(now() - start);
      const detail = count ? `: ${count}` : '';
      return {
        code: 0,
        stdout: `✓ plugin tests passed${detail} (${elapsed})\n`,
        stderr: '',
      };
    }
    passedLabels.push(step.isTest ? extractTestSummary(res.stdout ?? '') : step.name);
  }

  const elapsed = formatDuration(now() - start);
  return {
    code: 0,
    stdout: `✓ verify passed: ${passedLabels.join(', ')} (${elapsed})\n`,
    stderr: '',
  };
}

function isEntrypoint() {
  const invoked = process.argv[1];
  return invoked !== undefined && path.resolve(invoked) === fileURLToPath(import.meta.url);
}

if (isEntrypoint()) {
  const result = runQuietVerify(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
