import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  capOutput,
  extractPluginFailures,
  extractTestFailures,
  runQuietVerify,
} from '../quiet-verify.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('extractTestFailures preserves all failing assertions when preceded by noisy passing logs', () => {
  const noise = Array.from({ length: 120 }, (_, i) => [
    `agent-smith: stage ${i} started.`,
    `  repo /tmp/agent-smith-${i}`,
    `✔ passing test ${i} (0.2ms)`,
  ]).flat();

  const inlineOutput = [
    ...noise,
    '✖ first failure (1.1ms)',
    '  AssertionError [ERR_ASSERTION]: expected 1 to equal 2',
    '    at test1.ts:10:5',
    '✔ passing middle test (0.1ms)',
    'agent-smith: noisy log between failures',
    '✖ second failure (2.3ms)',
    '  AssertionError [ERR_ASSERTION]: expected "a" to equal "b"',
    '    at test2.ts:22:3',
    '✖ third failure (0.9ms)',
    '  AssertionError [ERR_ASSERTION]: expected true to be false',
    '    at test3.ts:35:7',
    'ℹ tests 124',
    'ℹ pass 121',
    'ℹ fail 3',
  ].join('\n');

  const res = extractTestFailures(inlineOutput);
  assert.equal(res.structured, true);
  assert.doesNotMatch(res.text, /stage 0 started/);
  assert.doesNotMatch(res.text, /passing test 0/);
  assert.doesNotMatch(res.text, /noisy log between failures/);
  assert.match(res.text, /expected 1 to equal 2/);
  assert.match(res.text, /expected "a" to equal "b"/);
  assert.match(res.text, /expected true to be false/);
  assert.match(res.text, /ℹ fail 3/);
});

test('extractTestFailures prefers node:test failing tests summary section when present', () => {
  const output = [
    ...Array.from({ length: 100 }, (_, i) => `noisy console output line ${i}`),
    '✔ ok test (0.1ms)',
    'ℹ tests 4',
    'ℹ pass 1',
    'ℹ fail 3',
    '✖ failing tests:',
    'test at a.test.ts:1:1',
    '✖ fail alpha (1.0ms)',
    '  AssertionError: alpha boom',
    'test at b.test.ts:2:1',
    '✖ fail beta (1.0ms)',
    '  AssertionError: beta boom',
    'test at c.test.ts:3:1',
    '✖ fail gamma (1.0ms)',
    '  AssertionError: gamma boom',
  ].join('\n');

  const res = extractTestFailures(output);
  assert.equal(res.structured, true);
  assert.doesNotMatch(res.text, /noisy console output/);
  assert.match(res.text, /alpha boom/);
  assert.match(res.text, /beta boom/);
  assert.match(res.text, /gamma boom/);
});

test('capOutput supports head and tail truncation cleanly', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `error line ${i + 1}`).join('\n');

  const head = capOutput(lines, { maxLines: 10, maxChars: 6000 });
  assert.match(head, /error line 1\n/);
  assert.match(head, /error line 10\n/);
  assert.doesNotMatch(head, /error line 11\b/);
  assert.match(head, /\.\.\. \(110 more lines truncated\)/);

  const tail = capOutput(lines, { maxLines: 10, maxChars: 6000, fromEnd: true });
  assert.match(tail, /\.\.\. \(110 earlier lines truncated\)\n/);
  assert.match(tail, /error line 111\n/);
  assert.match(tail, /error line 120$/);
  assert.doesNotMatch(tail, /error line 110\b/);

  const longSingleLine = 'x'.repeat(200);
  const charCapped = capOutput(longSingleLine, { maxLines: 10, maxChars: 50 });
  assert.match(charCapped, /\.\.\. \(output truncated at 50 chars\)/);
});

test('runQuietVerify default, --fast, and --construct print a single concise line on pass', () => {
  let clock = 1000;
  const fullCalls = [];
  const full = runQuietVerify([], {
    cwd: repo,
    now: () => { clock += 600; return clock; },
    exec: (cmd, args) => {
      fullCalls.push([cmd, args]);
      if (args.includes('scripts/testing/run.mjs')) {
        return { status: 0, stdout: '✔ a\n✔ b\nℹ tests 42\nℹ fail 0\n', stderr: '' };
      }
      return { status: 0, stdout: 'ok\n', stderr: '' };
    },
  });
  assert.equal(full.code, 0);
  assert.equal(full.stderr, '');
  assert.equal(full.stdout.trim().split('\n').length, 1);
  assert.match(full.stdout, /^✓ verify passed: typecheck, 42 tests, construct \(\d+\.\ds\)\n$/);
  assert.equal(fullCalls.length, 3);

  const fastCalls = [];
  const fast = runQuietVerify(['--fast'], {
    cwd: repo,
    exec: (cmd, args) => { fastCalls.push([cmd, args]); return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(fast.code, 0);
  assert.match(fast.stdout, /^✓ verify passed: typecheck, construct \(\d+\.\ds\)\n$/);
  assert.equal(fastCalls.length, 2);

  const constructCalls = [];
  const construct = runQuietVerify(['--construct'], {
    cwd: repo,
    exec: (cmd, args) => { constructCalls.push([cmd, args]); return { status: 0, stdout: '', stderr: '' }; },
  });
  assert.equal(construct.code, 0);
  assert.match(construct.stdout, /^✓ verify passed: construct \(\d+\.\ds\)\n$/);
  assert.equal(constructCalls.length, 1);
});

test('runQuietVerify preserves all 3 failing assertions preceded by 150 noisy log lines', () => {
  const noisy = [
    ...Array.from({ length: 150 }, (_, i) => `noisy stdout line ${i}`),
    ...Array.from({ length: 50 }, (_, i) => `✔ passing test ${i} (0.1ms)`),
    '✖ broken one (1.0ms)',
    '  AssertionError [ERR_ASSERTION]: boom one',
    '✖ broken two (1.0ms)',
    '  AssertionError [ERR_ASSERTION]: boom two',
    '✖ broken three (1.0ms)',
    '  AssertionError [ERR_ASSERTION]: boom three',
    'ℹ tests 53',
    'ℹ pass 50',
    'ℹ fail 3',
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
  assert.match(res.stderr, /boom one/);
  assert.match(res.stderr, /boom two/);
  assert.match(res.stderr, /boom three/);
  assert.doesNotMatch(res.stderr, /noisy stdout line 0/);
  assert.doesNotMatch(res.stderr, /passing test 0/);
});

test('runQuietVerify keeps tail on unstructured test runner crash', () => {
  const crash = [
    ...Array.from({ length: 100 }, (_, i) => `setup log ${i}`),
    'SyntaxError: Unexpected token }',
    '    at file:///repo/bad.ts:42:1',
  ].join('\n');

  const res = runQuietVerify([], {
    cwd: repo,
    exec: (_cmd, args) => {
      if (args.includes('scripts/testing/run.mjs')) {
        return { status: 1, stdout: crash, stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });

  assert.equal(res.code, 1);
  assert.match(res.stderr, /SyntaxError: Unexpected token/);
  assert.match(res.stderr, /earlier lines truncated/);
});

test('runQuietVerify handles --help, --cwd, and rejects unknown flags with exit 2', () => {
  const help = runQuietVerify(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: node scripts\/quiet-verify\.mjs/);
  assert.match(help.stdout, /--plugin/);
  assert.equal(help.stderr, '');

  const shortHelp = runQuietVerify(['-h']);
  assert.equal(shortHelp.code, 0);
  assert.match(shortHelp.stdout, /--fast/);

  const unknown = runQuietVerify(['--bogus']);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /Unknown option: --bogus/);
  assert.match(unknown.stderr, /Usage:/);

  const missingCwd = runQuietVerify(['--cwd']);
  assert.equal(missingCwd.code, 2);
  assert.match(missingCwd.stderr, /Missing value for --cwd/);

  const seenCwds = [];
  const withCwd = runQuietVerify(['--construct', '--cwd', '/tmp/custom-wt'], {
    exec: (cmd, args, cwd) => {
      if (cmd === 'git' && args[0] === 'rev-parse') {
        return { status: 0, stdout: '/tmp/custom-wt-root\n', stderr: '' };
      }
      seenCwds.push(cwd);
      return { status: 0, stdout: 'ok\n', stderr: '' };
    },
  });
  assert.equal(withCwd.code, 0);
  assert.deepEqual(seenCwds, ['/tmp/custom-wt-root']);
});

test('runQuietVerify --plugin prints 1-line summary on pass and preserves (fail) blocks on fail', () => {
  const pass = runQuietVerify(['--plugin'], {
    cwd: repo,
    exec: (_cmd, args) => {
      assert.deepEqual(args, ['--silent', 'run', 'test:plugin']);
      return {
        status: 0,
        stdout: '(pass) band renders\n(pass) pane renders\n 102 pass\n 0 fail\nRan 102 tests across 2 files. [11.2s]\n',
        stderr: '',
      };
    },
  });
  assert.equal(pass.code, 0);
  assert.equal(pass.stderr, '');
  assert.match(pass.stdout, /^✓ plugin tests passed: 102 tests \(\d+\.\ds\)\n$/);

  const fail = runQuietVerify(['--plugin'], {
    cwd: repo,
    exec: () => ({
      status: 1,
      stdout: [
        ...Array.from({ length: 100 }, (_, i) => `validator warning ${i}`),
        'tests/engine/band.engine.test.tsx:',
        '(pass) band renders [10ms]',
        'tests/engine/team-pane.engine.test.tsx:',
        '(pass) header renders [11ms]',
        '(fail) pane broken [12ms]',
        '  Expected "foo" to equal "bar"',
        ' 1 fail',
      ].join('\n'),
      stderr: '',
    }),
  });
  assert.equal(fail.code, 1);
  assert.equal(fail.stdout, '');
  assert.match(fail.stderr, /^✗ plugin tests failed \(\d+\.\ds\)/);
  assert.match(fail.stderr, /tests\/engine\/team-pane\.engine\.test\.tsx:\n\(fail\) pane broken/);
  assert.doesNotMatch(fail.stderr, /band\.engine\.test\.tsx/);
  assert.match(fail.stderr, /Expected "foo" to equal "bar"/);
  assert.doesNotMatch(fail.stderr, /\(pass\) band renders/);
  assert.doesNotMatch(fail.stderr, /validator warning 0/);
});

test('extractPluginFailures extracts claude plugin validate error blocks without warning boilerplate', () => {
  const validateOutput = [
    'Validating plugin manifest: /repo/the-codes/surfaces/mod/.claude-plugin/plugin.json',
    '⚠ Found 2 warnings:',
    ...Array.from({ length: 120 }, (_, i) => `• warning boilerplate line ${i}`),
    'Validating hooks: /repo/the-codes/surfaces/mod/hooks/register.tsx',
    '✘ Found 2 errors:',
    '• line 12, column 5: error TS2322: Type string is not assignable to number.',
    '• line 44, column 2: error TS2304: Cannot find name foo.',
    'About these checks:',
    ...Array.from({ length: 120 }, (_, i) => `trailing directory notice ${i}`),
    '✘ Validation failed',
  ].join('\n');

  const extracted = extractPluginFailures(validateOutput);
  assert.equal(extracted.structured, true);
  assert.match(extracted.text, /Validating hooks:.*register\.tsx/);
  assert.match(extracted.text, /✘ Found 2 errors:/);
  assert.match(extracted.text, /error TS2322/);
  assert.match(extracted.text, /error TS2304/);
  assert.match(extracted.text, /✘ Validation failed/);
  assert.doesNotMatch(extracted.text, /warning boilerplate line 0/);
  assert.doesNotMatch(extracted.text, /trailing directory notice 0/);

  const run = runQuietVerify(['--plugin'], {
    cwd: repo,
    exec: () => ({ status: 1, stdout: validateOutput, stderr: '' }),
  });
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^✗ plugin tests failed \(\d+\.\ds\)/);
  assert.match(run.stderr, /error TS2322/);
  assert.doesNotMatch(run.stderr, /warning boilerplate line 0/);
});

test('CLI smoke: quiet-verify --construct, --help, and unknown flag', () => {
  const quiet = spawnSync(process.execPath, ['scripts/quiet-verify.mjs', '--construct'], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.match(quiet.stdout, /^✓ verify passed: construct \(\d+\.\ds\)\n$/);

  const help = spawnSync(process.execPath, ['scripts/quiet-verify.mjs', '--help'], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node scripts\/quiet-verify\.mjs/);

  const badFlag = spawnSync(process.execPath, ['scripts/quiet-verify.mjs', '--nope'], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /Unknown option: --nope/);
});
