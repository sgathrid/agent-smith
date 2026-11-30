#!/usr/bin/env node
/**
 * quiet-verify.mjs — silent-on-pass wrapper for repo verification.
 *
 * Swallows passing test/check noise and prints a single concise line on exit 0.
 * On failure, prints only the relevant error lines (capped cleanly) to stderr
 * and exits non-zero.
 *
 * Modes:
 *   (default)    typecheck + full node tests + construct check
 *   --changed    only checks relevant to uncommitted git changes (typecheck +
 *                targeted tests for changed modules, and/or construct check)
 *   --fast       typecheck + construct check (skips full test suite)
 *   --construct  construct check only
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LINES = 80;
const MAX_CHARS = 6000;
const TEST_FILE_RE = /\.(?:test|node-test)\.(?:ts|mjs)$/;

export function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Strip noisy passing lines from `node --test` output so only failures,
 * diagnostics, and failure summary lines remain.
 */
export function filterTestOutput(text) {
  const lines = text.split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    // Skip passing test lines and verbose node:test info lines that aren't failures.
    if (/^\s*✔\s/.test(line)) continue;
    if (/^\s*ℹ (?:tests|suites|pass|cancelled|skipped|todo|duration_ms)\b/.test(line)) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/**
 * Cap failure output by line count and character count so it never floods context.
 */
export function capOutput(text, { maxLines = MAX_LINES, maxChars = MAX_CHARS } = {}) {
  const trimmed = text.trim();
  if (!trimmed) return '';

  const lines = trimmed.split(/\r?\n/);
  let out;
  let truncatedLines = 0;

  if (lines.length > maxLines) {
    out = lines.slice(0, maxLines).join('\n');
    truncatedLines = lines.length - maxLines;
  } else {
    out = trimmed;
  }

  if (out.length > maxChars) {
    out = out.slice(0, maxChars).trimEnd();
    return `${out}\n... (output truncated at ${maxChars} chars)`;
  }

  if (truncatedLines > 0) {
    return `${out}\n... (${truncatedLines} more lines truncated)`;
  }
  return out;
}

/**
 * Parse file paths from `git status --porcelain` output.
 */
export function parsePorcelainPaths(output) {
  const paths = [];
  for (const raw of output.split(/\r?\n/)) {
    if (raw.length < 4) continue;
    let file = raw.slice(3).trim();
    const arrow = file.lastIndexOf(' -> ');
    if (arrow !== -1) file = file.slice(arrow + 4).trim();
    if (file.startsWith('"') && file.endsWith('"')) {
      try { file = JSON.parse(file); } catch { file = file.slice(1, -1); }
    }
    if (file) paths.push(file);
  }
  return paths;
}

function listTestsInDir(absDir, repoRoot) {
  if (!existsSync(absDir)) return [];
  const found = [];
  try {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        found.push(path.relative(repoRoot, path.join(absDir, entry.name)));
      }
    }
  } catch {
    // Directory unreadable or removed; ignore.
  }
  return found;
}

/**
 * Given changed repo-relative paths, choose which verification steps to run.
 */
export function selectChangedChecks(changedPaths, repoRoot = REPO_ROOT) {
  let typecheck = false;
  let construct = false;
  const testFiles = new Set();

  for (const rel of changedPaths) {
    const normalized = rel.replaceAll('\\', '/');
    if (normalized.startsWith('construct/')) {
      construct = true;
    }
    if (
      normalized.startsWith('the-codes/') ||
      normalized === 'tsconfig.json' ||
      normalized === 'package.json'
    ) {
      typecheck = true;
    }
    if (TEST_FILE_RE.test(normalized) && existsSync(path.join(repoRoot, normalized))) {
      testFiles.add(normalized);
      continue;
    }
    if (normalized.startsWith('the-codes/')) {
      const absDir = path.dirname(path.join(repoRoot, normalized));
      for (const t of listTestsInDir(absDir, repoRoot)) testFiles.add(t);
      for (const t of listTestsInDir(path.join(absDir, '__tests__'), repoRoot)) testFiles.add(t);
    }
  }

  return { typecheck, construct, testFiles: [...testFiles].sort() };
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

/**
 * Run verification steps quietly. Returns { code, stdout, stderr }.
 */
export function runQuietVerify(argv = [], options = {}) {
  const cwd = options.cwd ?? REPO_ROOT;
  const exec = options.exec ?? defaultExec;
  const now = options.now ?? (() => Date.now());
  const start = now();

  const flags = new Set(argv);
  const steps = [];

  if (flags.has('--construct')) {
    steps.push({ name: 'construct', cmd: process.execPath, args: ['construct/scripts/check.mjs'] });
  } else if (flags.has('--fast')) {
    steps.push(
      { name: 'typecheck', cmd: npmCommand(), args: ['--silent', 'run', 'typecheck'] },
      { name: 'construct', cmd: process.execPath, args: ['construct/scripts/check.mjs'] },
    );
  } else if (flags.has('--changed')) {
    const status = exec('git', ['status', '--porcelain'], cwd);
    if (status.error || status.status !== 0) {
      const msg = status.error?.message ?? (status.stderr || status.stdout || 'git status failed').trim();
      return { code: 1, stdout: '', stderr: `✗ git status failed: ${msg}\n` };
    }
    const changed = parsePorcelainPaths(status.stdout ?? '');
    const selected = selectChangedChecks(changed, cwd);
    if (!selected.typecheck && !selected.construct && selected.testFiles.length === 0) {
      return { code: 0, stdout: '✓ verify skipped (no relevant changes)\n', stderr: '' };
    }
    if (selected.typecheck) {
      steps.push({ name: 'typecheck', cmd: npmCommand(), args: ['--silent', 'run', 'typecheck'] });
    }
    if (selected.testFiles.length > 0) {
      steps.push({
        name: 'tests',
        isTest: true,
        cmd: process.execPath,
        args: ['scripts/testing/run.mjs', ...selected.testFiles],
      });
    }
    if (selected.construct) {
      steps.push({ name: 'construct', cmd: process.execPath, args: ['construct/scripts/check.mjs'] });
    }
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
      const cleaned = step.isTest ? filterTestOutput(combined) : combined;
      const capped = capOutput(cleaned);
      const body = capped ? `\n${capped}\n` : '\n';
      return {
        code: code === 0 ? 1 : code,
        stdout: '',
        stderr: `✗ ${step.name} failed (${elapsed})${body}`,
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
