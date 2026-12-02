import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CHECK_FAILURE_MAX_CHARS,
  CHECK_FAILURE_MAX_LINES,
  extractCheckFailure,
  failedCheckMap,
  resolveCheckFailure,
  summarizeNoticeChecks,
} from '../hooks/check-failure.ts';

test('extractCheckFailure pulls only the blocking findings from Topos markdown, dropping heading chrome and non-blocking sections', () => {
  const topos = [
    '## PR Recap: feat/kimi-caveat',
    '',
    '**Summary**',
    'Adds caveat handling for kimi print mode.',
    '',
    '**Blocking**',
    '- `the-codes/providers/kimi.ts:88`: missing unrestricted caveat in describeSandbox',
    '- `docs/CONFIGURATION.md:41`: provider table contradicts print mode behavior',
    '',
    '**Important**',
    '- Consider adding another smoke test.',
    '',
    '### Files changed',
    '| file | lines |',
  ].join('\n');

  assert.equal(
    extractCheckFailure({ stdoutTail: topos, stderrTail: '' }),
    [
      '- `the-codes/providers/kimi.ts:88`: missing unrestricted caveat in describeSandbox',
      '- `docs/CONFIGURATION.md:41`: provider table contradicts print mode behavior',
    ].join('\n'),
  );
});

test('extractCheckFailure ignores zero-blocking headings and handles ### Blocking with blank line before bullets', () => {
  const md = [
    '**Blocking**: none',
    '### Blocking (1)',
    '',
    '- `src/a.ts:10`: unhandled rejection',
    '',
    '### Suggestions',
    '- rename variable',
  ].join('\n');
  assert.equal(extractCheckFailure({ outputTail: md }), '- `src/a.ts:10`: unhandled rejection');
});

test('extractCheckFailure extracts node:test failing tests summary including blank-line-separated assertion diff', () => {
  const nodeTest = [
    '✔ passing test one (0.3ms)',
    '✔ passing test two (0.4ms)',
    '✖ failing tests:',
    '',
    'test at the-codes/forge/__tests__/checks.test.ts:14:1',
    '✖ acceptance rules (1.23ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '',
    "  'accepted' !== 'rejected'",
    '',
    '    at TestContext.<anonymous> (file:///repo/checks.test.ts:18:10)',
    'ℹ tests 3',
    'ℹ pass 2',
    'ℹ fail 1',
  ].join('\n');

  assert.equal(
    extractCheckFailure({ stdoutTail: nodeTest, stderrTail: 'npm error Lifecycle script `test` failed\nnpm error code 1' }),
    [
      '✖ acceptance rules (1.23ms)',
      'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
      "'accepted' !== 'rejected'",
      'at repo/checks.test.ts:18',
    ].join('\n'),
  );
});

test('extractCheckFailure skips quiet-verify and npm wrapper banners to surface exact compiler errors', () => {
  const verify = [
    '✗ typecheck failed (1.4s)',
    "the-codes/forge/checks.ts(42,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    'npm error Lifecycle script `typecheck` failed with error:',
    'npm error code 2',
  ].join('\n');
  assert.equal(
    extractCheckFailure({ outputTail: verify }),
    "the-codes/forge/checks.ts(42,5): error TS2322: Type 'string' is not assignable to type 'number'.",
  );
});

test('extractCheckFailure handles pytest, cargo test, go test, and rustc errors', () => {
  assert.equal(
    extractCheckFailure({
      outputTail: [
        'passed tests/test_ok.py',
        'FAILED tests/test_a.py::test_one - AssertionError: 1 == 2',
        'FAILED tests/test_b.py::test_two - KeyError: token',
      ].join('\n'),
    }),
    'FAILED tests/test_a.py::test_one - AssertionError: 1 == 2\nFAILED tests/test_b.py::test_two - KeyError: token',
  );

  assert.equal(
    extractCheckFailure({
      outputTail: [
        'running 2 tests',
        "thread 'parser::empty' panicked at src/parser.rs:42:9:",
        'assertion `left == right` failed',
        '  left: 1',
        ' right: 2',
      ].join('\n'),
    }),
    "thread 'parser::empty' panicked at src/parser.rs:42:9:\nassertion `left == right` failed\nleft: 1\nright: 2",
  );

  assert.equal(
    extractCheckFailure({
      outputTail: '--- FAIL: TestParse (0.00s)\n    parse_test.go:24: expected 1, got 2\nFAIL',
    }),
    '--- FAIL: TestParse (0.00s)\nparse_test.go:24: expected 1, got 2',
  );

  assert.equal(
    extractCheckFailure({
      outputTail: 'error[E0308]: mismatched types\n  --> src/lib.rs:12:5\n   |',
    }),
    'error[E0308]: mismatched types\n--> src/lib.rs:12:5',
  );
});

test('extractCheckFailure falls back to clean tail, strips ANSI/truncation markers, and enforces hard caps', () => {
  const noisy = [
    '[...4096 earlier bytes omitted...]',
    '✔ ok step',
    '\x1b[31mmissing env var FOO\x1b[0m',
    'cannot continue',
    'npm error code 1',
  ].join('\n');
  assert.equal(extractCheckFailure({ outputTail: noisy }), 'missing env var FOO\ncannot continue');

  const huge = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts:1:1: error TS2304: ${'long '.repeat(40)}`).join('\n');
  const capped = extractCheckFailure({ outputTail: huge })!;
  assert.ok(capped.split('\n').length <= CHECK_FAILURE_MAX_LINES);
  assert.ok(capped.length <= CHECK_FAILURE_MAX_CHARS);
});

test('extractCheckFailure handles skipped, timedOut, signal, silent exitCode, and empty inputs cleanly', () => {
  assert.equal(extractCheckFailure({ skipped: 'missing-cwd', reason: 'cwd does not exist: /nope' }), 'cwd does not exist: /nope');
  assert.equal(extractCheckFailure({ timedOut: true, outputTail: '' }), 'timed out');
  assert.equal(extractCheckFailure({ timedOut: true, outputTail: 'running integration suite' }), 'timed out\nrunning integration suite');
  assert.equal(extractCheckFailure({ signal: 'SIGKILL' }), 'killed by SIGKILL');
  assert.equal(extractCheckFailure({ exitCode: 3 }), 'exit 3');
  assert.equal(extractCheckFailure({}), null);
});

test('resolveCheckFailure, summarizeNoticeChecks, and failedCheckMap stay zero-bloat when checks pass', () => {
  assert.equal(resolveCheckFailure({ failure: 'stored detail', outputTail: 'other tail' }), 'stored detail');
  assert.equal(resolveCheckFailure({ outputTail: 'Error: boom' }), 'Error: boom');

  const allPass = [{ name: 'typecheck', ok: true, outputTail: 'clean' }, { name: 'tests', ok: true, outputTail: '100 passed' }];
  assert.deepEqual(summarizeNoticeChecks(allPass), { passed: 2, total: 2, failed: [] });
  assert.equal(failedCheckMap(allPass), null);

  const mixed = [
    { name: 'typecheck', ok: true, outputTail: 'clean' },
    { name: 'topos', ok: false, failure: '- `a.ts:4`: blocking issue', outputTail: 'unrelated tail' },
  ];
  assert.deepEqual(summarizeNoticeChecks(mixed), {
    passed: 1,
    total: 2,
    failed: ['topos'],
    failures: [{ name: 'topos', detail: '- `a.ts:4`: blocking issue' }],
  });
  assert.deepEqual(failedCheckMap(mixed), { topos: '- `a.ts:4`: blocking issue' });
});

test('extractCheckFailure reads node:test TAP: the failing leaf test, its error and location, not the suite', () => {
  const tap = [
    'TAP version 13',
    '# Subtest: suite',
    '    # Subtest: compares',
    '    not ok 2 - compares',
    '      ---',
    '      duration_ms: 0.49475',
    "      type: 'test'",
    "      location: '/repo/test/x.test.mjs:2:51'",
    "      failureType: 'testCodeFailure'",
    '      error: |-',
    '        Expected values to be strictly equal:',
    '        ',
    '        1 !== 2',
    '        ',
    "      code: 'ERR_ASSERTION'",
    '      expected: 2',
    '      stack: |-',
    '        TestContext.<anonymous> (file:///repo/test/x.test.mjs:2:81)',
    '      ...',
    '    1..2',
    'not ok 1 - suite',
    '  ---',
    "  failureType: 'subtestsFailed'",
    "  error: '1 subtest failed'",
    '  ...',
    '# fail 1',
  ].join('\n');
  assert.equal(
    extractCheckFailure({ outputTail: tap, exitCode: 1 }),
    ['not ok 2 - compares', 'Expected values to be strictly equal:', '1 !== 2', 'at test/x.test.mjs:2'].join('\n'),
  );
});

test('summarizeNoticeChecks and failedCheckMap tolerate malformed records read back from disk', () => {
  const raw = [null, 3, 'x', [], { name: 'lint', ok: false, outputTail: 42, stdoutTail: null }, { name: 'unit', ok: true }];
  assert.deepEqual(summarizeNoticeChecks(raw), { passed: 1, total: 2, failed: ['lint'] });
  assert.deepEqual(failedCheckMap(raw), { lint: 'failed' });
});

test('failedCheckMap keys every failed check, so it stands in for the failed name list', () => {
  assert.deepEqual(
    failedCheckMap([{ name: 'a', ok: false, exitCode: 2 }, { name: 'b', ok: false }, { name: 'c', ok: true }]),
    { a: 'exit 2', b: 'failed' },
  );
  assert.equal(failedCheckMap([{ name: 'c', ok: true }]), null);
});
