#!/usr/bin/env node
/**
 * stop-verify-hook.mjs — Claude Code `Stop` hook for agent-smith.
 *
 * Prevents stopping while typecheck/tests or construct checks are red:
 * - Exits 0 immediately if `stop_hook_active` is true (prevents infinite loops).
 * - Resolves the active repo/worktree root from `payload.cwd` or `process.cwd()`.
 * - Exits 0 immediately (~20ms) if `git status --porcelain` is clean or has no
 *   changes under `the-codes/`, `construct/`, `tsconfig.json`, or `package.json`.
 * - Runs `construct/scripts/check.mjs` only if only `construct/` changed.
 * - Runs `scripts/quiet-verify.mjs --changed` if `the-codes/` or root config changed.
 * - On failure, writes the concise failure to stderr and exits 2 so Claude Code
 *   blocks stopping and feeds the error back to the agent.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePorcelainPaths, resolveRepoRoot, runQuietVerify } from './quiet-verify.mjs';

function parsePayload(stdinText) {
  const trimmed = stdinText.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function defaultGitStatus(cwd) {
  return spawnSync('git', ['status', '--porcelain'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
}

/**
 * Evaluate the Stop hook. Returns { code, stderr }.
 */
export function runStopHook(stdinText = '', options = {}) {
  const payload = parsePayload(stdinText);
  if (payload.stop_hook_active === true) {
    return { code: 0, stderr: '' };
  }

  const rawCwd = options.cwd ?? (
    typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd()
  );
  const resolveRoot = options.resolveRoot ?? ((dir) => resolveRepoRoot(dir, undefined, path.resolve(dir)));
  const cwd = options.cwd ? options.cwd : resolveRoot(rawCwd);

  const gitStatus = options.gitStatus ?? defaultGitStatus;
  const verify = options.verify ?? ((argv, verifyCwd) => runQuietVerify(argv, { cwd: verifyCwd }));

  const status = gitStatus(cwd);
  if (status.error || status.status !== 0) {
    // Never block stopping if git itself is unavailable.
    return { code: 0, stderr: '' };
  }

  const changed = parsePorcelainPaths(status.stdout ?? '');
  if (changed.length === 0) {
    return { code: 0, stderr: '' };
  }

  const normalized = changed.map((p) => p.replaceAll('\\', '/'));
  const hasCodeOrConfig = normalized.some(
    (p) => p.startsWith('the-codes/') || p === 'tsconfig.json' || p === 'package.json',
  );
  const hasConstruct = normalized.some((p) => p.startsWith('construct/'));

  if (!hasCodeOrConfig && !hasConstruct) {
    return { code: 0, stderr: '' };
  }

  const verifyArgs = hasCodeOrConfig ? ['--changed'] : ['--construct'];
  const result = verify(verifyArgs, cwd);
  if (result.code === 0) {
    return { code: 0, stderr: '' };
  }

  const detail = (result.stderr || result.stdout || 'Verification failed.').trim();
  return {
    code: 2,
    stderr: `Verification failed before stopping:\n${detail}\n`,
  };
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function isEntrypoint() {
  const invoked = process.argv[1];
  return invoked !== undefined && path.resolve(invoked) === fileURLToPath(import.meta.url);
}

if (isEntrypoint()) {
  try {
    const stdinText = await readStdin();
    const { code, stderr } = runStopHook(stdinText);
    if (stderr) process.stderr.write(stderr);
    process.exitCode = code;
  } catch {
    process.exitCode = 0;
  }
}
