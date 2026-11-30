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
 *   --cwd <dir>  run in the given repo/worktree directory (defaults to git root of cwd)
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LINES = 80;
const MAX_CHARS = 6000;
const TEST_FILE_RE = /\.(?:test|node-test)\.(?:ts|mjs)$/;

export const USAGE = `Usage: node scripts/quiet-verify.mjs [options]

Options:
  --changed      Run only checks relevant to uncommitted git changes
  --fast         Run typecheck and construct check (skip full test suite)
  --construct    Run construct check only
  --plugin       Run plugin validate + plugin engine tests quietly
  --cwd <dir>    Target repository or worktree directory
  -h, --help     Show this help message
`;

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
    if (/^\s*(?:✔\s|\(pass\)\s)/.test(line)) continue;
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
        found.push(path.relative(repoRoot, path.join(absDir, entry.name)).replaceAll('\\', '/'));
      }
    }
  } catch {
    // Directory unreadable or removed; ignore.
  }
  return found;
}

function isInsideDir(candidate, parent) {
  const rel = path.relative(parent, candidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Given changed repo-relative paths, choose which verification steps to run.
 */
export function selectChangedChecks(changedPaths, repoRoot = REPO_ROOT) {
  let typecheck = false;
  let construct = false;
  const testFiles = new Set();
  const theCodesRoot = path.join(repoRoot, 'the-codes');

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
      const parentDir = path.dirname(absDir);
      const searchDirs = [
        absDir,
        path.join(absDir, '__tests__'),
        path.join(absDir, 'tests'),
      ];
      if (isInsideDir(parentDir, theCodesRoot)) {
        searchDirs.push(path.join(parentDir, 'tests'), path.join(parentDir, '__tests__'));
      }
      for (const dir of searchDirs) {
        for (const t of listTestsInDir(dir, repoRoot)) testFiles.add(t);
      }
    }
  }

  return { typecheck, construct, testFiles: [...testFiles].sort() };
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
    } else if (arg === '--changed') {
      mode = 'changed';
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
  } else if (parsed.mode === 'changed') {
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
      const cleaned = (step.isTest || step.isPluginTest) ? filterTestOutput(combined) : combined;
      const capped = capOutput(cleaned);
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
