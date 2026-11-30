import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  capOutput,
  filterTestOutput,
  parsePorcelainPaths,
  runQuietVerify,
  selectChangedChecks,
} from '../quiet-verify.mjs';
import { runStopHook } from '../stop-verify-hook.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('filterTestOutput strips passing test lines and keeps failure details', () => {
  const sample = [
    '✔ passing test one (1.2ms)',
    '  ✔ nested passing test (0.4ms)',
    '✖ failing test two (3.1ms)',
    '  AssertionError: expected 1 to equal 2',
    'ℹ tests 2',
    'ℹ pass 1',
    'ℹ fail 1',
  ].join('\n');

  const filtered = filterTestOutput(sample);
  assert.doesNotMatch(filtered, /passing test one/);
  assert.doesNotMatch(filtered, /nested passing test/);
  assert.doesNotMatch(filtered, /ℹ tests 2/);
  assert.match(filtered, /✖ failing test two/);
  assert.match(filtered, /AssertionError: expected 1 to equal 2/);
  assert.match(filtered, /ℹ fail 1/);
});

test('capOutput truncates long failure output cleanly', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `error line ${i + 1}`).join('\n');
  const capped = capOutput(lines, { maxLines: 10, maxChars: 6000 });
  assert.match(capped, /error line 1\n/);
  assert.match(capped, /error line 10\n/);
  assert.doesNotMatch(capped, /error line 11\b/);
  assert.match(capped, /\.\.\. \(110 more lines truncated\)/);

  const longSingleLine = 'x'.repeat(200);
  const charCapped = capOutput(longSingleLine, { maxLines: 10, maxChars: 50 });
  assert.match(charCapped, /\.\.\. \(output truncated at 50 chars\)/);
});

test('parsePorcelainPaths handles modified, untracked, renamed, and quoted paths', () => {
  const raw = [
    ' M the-codes/core/index.ts',
    '?? construct/skills/new/SKILL.md',
    'R  the-codes/old.ts -> the-codes/new.ts',
    ' M "docs/my file.md"',
  ].join('\n');
  assert.deepEqual(parsePorcelainPaths(raw), [
    'the-codes/core/index.ts',
    'construct/skills/new/SKILL.md',
    'the-codes/new.ts',
    'docs/my file.md',
  ]);
});

test('runQuietVerify prints a single concise line on pass', () => {
  let clock = 1000;
  const calls = [];
  const res = runQuietVerify([], {
    cwd: repo,
    now: () => {
      clock += 600;
      return clock;
    },
    exec: (cmd, args) => {
      calls.push([cmd, args]);
      if (args.includes('scripts/testing/run.mjs')) {
        return { status: 0, stdout: '✔ a\n✔ b\nℹ tests 42\nℹ fail 0\n', stderr: '' };
      }
      return { status: 0, stdout: 'ok\n', stderr: '' };
    },
  });

  assert.equal(res.code, 0);
  assert.equal(res.stderr, '');
  assert.equal(res.stdout.trim().split('\n').length, 1);
  assert.match(res.stdout, /^✓ verify passed: typecheck, 42 tests, construct \(\d+\.\ds\)\n$/);
  assert.equal(calls.length, 3);
});

test('runQuietVerify filters and caps failing test output and exits non-zero', () => {
  const noisy = [
    ...Array.from({ length: 50 }, (_, i) => `✔ passing test ${i} (0.1ms)`),
    '✖ broken test (1.0ms)',
    '  AssertionError [ERR_ASSERTION]: boom',
    'ℹ tests 51',
    'ℹ pass 50',
    'ℹ fail 1',
  ].join('\n');

  const res = runQuietVerify([], {
    cwd: repo,
    exec: (_cmd, args) => {
      if (args.includes('scripts/testing/run.mjs')) {
        return { status: 1, stdout: noisy, stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(res.code, 1);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /^✗ tests failed \(\d+\.\ds\)/);
  assert.match(res.stderr, /✖ broken test/);
  assert.doesNotMatch(res.stderr, /passing test 0/);
});

test('selectChangedChecks discovers sibling tests for changed the-codes files', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'quiet-verify-test-'));
  try {
    mkdirSync(path.join(tmp, 'the-codes/mod/__tests__'), { recursive: true });
    writeFileSync(path.join(tmp, 'the-codes/mod/foo.ts'), '');
    writeFileSync(path.join(tmp, 'the-codes/mod/foo.test.ts'), '');
    writeFileSync(path.join(tmp, 'the-codes/mod/__tests__/bar.test.ts'), '');

    const selected = selectChangedChecks(['the-codes/mod/foo.ts'], tmp);
    assert.equal(selected.typecheck, true);
    assert.equal(selected.construct, false);
    assert.deepEqual(selected.testFiles, [
      'the-codes/mod/__tests__/bar.test.ts',
      'the-codes/mod/foo.test.ts',
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('runStopHook exits 0 immediately when stop_hook_active is true', () => {
  let gitCalled = false;
  let verifyCalled = false;
  const res = runStopHook(JSON.stringify({ stop_hook_active: true }), {
    gitStatus: () => { gitCalled = true; return { status: 0, stdout: ' M the-codes/a.ts\n' }; },
    verify: () => { verifyCalled = true; return { code: 1, stdout: '', stderr: 'fail' }; },
  });
  assert.equal(res.code, 0);
  assert.equal(res.stderr, '');
  assert.equal(gitCalled, false);
  assert.equal(verifyCalled, false);
});

test('runStopHook exits 0 immediately on clean tree or unrelated edits', () => {
  let verifyCalled = false;
  const verify = () => { verifyCalled = true; return { code: 0, stdout: '', stderr: '' }; };

  const clean = runStopHook('{}', {
    gitStatus: () => ({ status: 0, stdout: '' }),
    verify,
  });
  assert.equal(clean.code, 0);
  assert.equal(verifyCalled, false);

  const docsOnly = runStopHook('{}', {
    gitStatus: () => ({ status: 0, stdout: ' M README.md\n?? notes.txt\n' }),
    verify,
  });
  assert.equal(docsOnly.code, 0);
  assert.equal(verifyCalled, false);
});

test('runStopHook runs construct-only check when only construct/ changed', () => {
  const seen = [];
  const res = runStopHook('{}', {
    gitStatus: () => ({ status: 0, stdout: ' M construct/stance.md\n' }),
    verify: (argv) => {
      seen.push(argv);
      return { code: 0, stdout: '✓ verify passed: construct (0.1s)\n', stderr: '' };
    },
  });
  assert.equal(res.code, 0);
  assert.deepEqual(seen, [['--construct']]);
});

test('runStopHook runs --changed when the-codes/ changed and exits 2 on failure', () => {
  const seen = [];
  const res = runStopHook('{}', {
    gitStatus: () => ({ status: 0, stdout: ' M the-codes/core/foo.ts\n' }),
    verify: (argv) => {
      seen.push(argv);
      return { code: 1, stdout: '', stderr: '✗ typecheck failed (2.1s)\nerror TS2322\n' };
    },
  });
  assert.deepEqual(seen, [['--changed']]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /Verification failed before stopping:/);
  assert.match(res.stderr, /error TS2322/);
});

test('CLI smoke: quiet-verify --construct and stop-verify-hook with stop_hook_active', () => {
  const quiet = spawnSync(process.execPath, ['scripts/quiet-verify.mjs', '--construct'], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.match(quiet.stdout, /^✓ verify passed: construct \(\d+\.\ds\)\n$/);

  const hook = spawnSync(process.execPath, ['scripts/stop-verify-hook.mjs'], {
    cwd: repo,
    encoding: 'utf8',
    input: JSON.stringify({ stop_hook_active: true }),
  });
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(hook.stderr, '');
  assert.equal(existsSync(path.join(repo, '.claude/settings.json')), true);
});
