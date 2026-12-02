import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ACCEPTANCE_HOLD_MS, LAUNCH_TOOL, STATUS_TOOL, type NoticeJob, type NoticeRow, type Owned, type RunRecord,
  claim, claudeText, displayNoticeText, due, headline, noticeFromRadar, parseLaunch, parseLaunches, pipelineOutcome, parseSettledRead, refusesStatusWait, unclaim,
} from '../hooks/notice.ts';
import { buildBatch } from '../../channel/src/policy.ts';

const NOW = Date.parse('2026-10-11T12:00:00Z');
const PLUGIN = 'mcp__plugin_agent-smith_agent-smith__';

test('MCP Tasks handles and final results do not claim legacy completion notices', () => {
  const tool = `${PLUGIN}spawn_job`;
  assert.equal(parseLaunch(tool, { resultType: 'task', taskId: 't', status: 'working' }), null);
  assert.equal(parseLaunch(tool, {
    _meta: { 'io.agent-smith/task-result': true }, structuredContent: { jobId: 'j', status: 'succeeded' },
  }), null);
  assert.equal(parseLaunch(tool, { jobId: 'j', status: 'succeeded', report: 'done' }), null);
  assert.equal(parseLaunch(tool, { jobId: 'j', status: 'running' })?.id, 'j');
});

function row(over: Partial<NoticeRow> & { id: string }): NoticeRow {
  return { status: 'running', startedAt: NOW - 60_000, endedAt: null, lastEventAt: NOW - 1000, ...over };
}
function notice(over: Partial<NoticeJob>): NoticeJob {
  return { id: 'job-1', kind: 'finished', ...over };
}

test('done names worker, provider, role and duration; checks replace done when they ran', () => {
  assert.equal(
    headline(notice({ name: 'Ada', provider: 'codex', role: 'review', durationMs: 43_000, changedFiles: 2, checks: { passed: 2, total: 2 } })),
    '✓ Ada (codex review) · checks 2/2 · 43s',
  );
  assert.equal(headline(notice({ name: 'Ada', provider: 'codex', role: 'review' })), '✓ Ada (codex review) · done');
});

test('target headline renderings match the approved format', () => {
  assert.equal(
    headline(notice({ name: 'arch-doc', provider: 'agy', role: 'implement', checks: { passed: 2, total: 2 }, durationMs: 24_000 })),
    '✓ arch-doc (agy implement) · checks 2/2 · 24s',
  );
  assert.equal(
    headline(notice({ name: 'text-audit', provider: 'agy', role: 'review', durationMs: 3 * 60_000 })),
    '✓ text-audit (agy review) · done · 3m',
  );
  assert.equal(
    headline(notice({ name: 'comments-and-docs', provider: 'agy', role: 'implement', checks: { passed: 2, total: 2 }, durationMs: 9 * 60_000, turns: { from: 1, to: 2 } })),
    '✓ comments-and-docs (agy implement) · checks 2/2 · 9m · turns 1–2',
  );
  assert.equal(
    headline(notice({ name: 'links2', provider: 'codex', role: 'implement', checks: { passed: 2, total: 2 }, durationMs: 2 * 60_000, turns: { from: 3, to: 3 } })),
    '✓ links2 (codex implement) · checks 2/2 · 2m · turn 3',
  );
  assert.equal(
    headline(notice({ name: 'links2', provider: 'codex', role: 'implement', checks: { passed: 1, total: 2, failed: ['lint'] }, durationMs: 4 * 60_000, turns: { from: 3, to: 3 } })),
    '✗ links2 (codex implement) · checks failed: lint · 4m · turn 3',
  );
  assert.equal(
    headline(notice({ kind: 'attention', name: 'solfix', provider: 'codex', role: 'implement', durationMs: 16 * 60_000 })),
    '! solfix (codex implement) · no output for 16m',
  );
});

test('continuation tags are omitted while dropped queued follow-up is named', () => {
  assert.equal(headline(notice({ name: 'Ada', provider: 'codex', role: 'review', durationMs: 6000, continuationKind: 'steer' })), '✓ Ada (codex review) · done · 6s');
  assert.equal(headline(notice({ name: 'Ada', provider: 'codex', role: 'review', durationMs: 6000, continuationKind: 'follow-up' })), '✓ Ada (codex review) · done · 6s');
  assert.equal(
    headline(notice({ name: 'Ada', provider: 'codex', role: 'review', durationMs: 4000, kind: 'failed', reason: 'timed out', steerNotApplied: true })),
    '✗ Ada (codex review) · failed: timed out · 4s · queued follow-up not sent',
  );
  const steered = noticeFromRadar(row({ id: 'j2', name: 'Ada', status: 'succeeded', endedAt: NOW, continuedFrom: 'j1', continuationKind: 'steer' }), 'finished', NOW);
  assert.match(headline(steered), /· done · 60s$/);
  const followed = noticeFromRadar(row({ id: 'j2r', name: 'Ada', status: 'succeeded', endedAt: NOW, continuedFrom: 'j1', continuationKind: 'follow-up' }), 'finished', NOW);
  assert.match(headline(followed), /· done · 60s$/);
  const dropped = noticeFromRadar(row({ id: 'j3', name: 'Ada', status: 'failed', endedAt: NOW, failureReason: 'timed out', warnings: [{ code: 'steer_not_applied' }] }), 'failed', NOW);
  assert.match(headline(dropped), /· queued follow-up not sent$/);
  const quoted = noticeFromRadar(row({ id: 'j5', name: 'Ada', status: 'failed', endedAt: NOW, failureReason: 'timed out',
    warnings: [{ code: 'steer_not_applied', message: '1 queued follow-up not sent: the turn ended failed. "add the edge-case test\nand rerun"' }] }), 'failed', NOW);
  assert.match(headline(quoted), /· queued follow-up not sent: "add the edge-case test"$/);
  assert.doesNotMatch(headline(noticeFromRadar(row({ id: 'j4', status: 'succeeded', endedAt: NOW }), 'finished', NOW)), /steer|follow-up/);
  const discarded = noticeFromRadar(row({ id: 'j6', name: 'Ada', status: 'canceled', endedAt: NOW,
    warnings: [{ code: 'tool_error', message: '2 queued messages discarded by cancel: "add the edge-case test"' }] }), 'cancelled', NOW);
  assert.match(headline(discarded), /· canceled · 60s · queued follow-up not sent: "add the edge-case test"$/);
});

test('failure says failed and the short reason', () => {
  assert.equal(
    headline(notice({ kind: 'failed', name: 'Bo', provider: 'agy', role: 'implement', durationMs: 45 * 60_000, reason: 'timed out' })),
    '✗ Bo (agy implement) · failed: timed out · 45m',
  );
});

test('canceled and quiet read as what they are: facts, never "stalled"', () => {
  assert.equal(headline(notice({ kind: 'cancelled', name: 'Cy', provider: 'claude', role: 'implement', durationMs: 125_000 })),
    '■ Cy (claude implement) · canceled · 2m');
  assert.equal(headline(notice({ kind: 'attention', name: 'Di', provider: 'opencode', role: 'research', durationMs: 16 * 60_000 })),
    '! Di (opencode research) · no output for 16m');
  assert.equal(headline(notice({ kind: 'attention', name: 'Di', provider: 'opencode', role: 'research', durationMs: 16 * 60_000,
    liveness: { state: 'silent', tool: 'npm test' } })), '! Di (opencode research) · no output for 16m (in `npm test`)');
  assert.equal(headline(notice({ kind: 'attention', name: 'Di', provider: 'opencode', role: 'research', durationMs: 3 * 60_000,
    liveness: { state: 'dead' } })), '! Di (opencode research) · process gone 3m');
  const both = claudeText([notice({ id: 'a', kind: 'attention', durationMs: 16 * 60_000 }), notice({ id: 'b', kind: 'attention', liveness: { state: 'dead' } })]);
  assert.match(both, /^Agent Smith · 2 jobs: 1 no output, 1 process gone$/m);
  assert.doesNotMatch(both, /stalled/);
});

test('noticeFromRadar: silent counts from the last event, dead from the last heartbeat', () => {
  const silent = noticeFromRadar(row({ id: 'q', status: 'attention', lastEventAt: NOW - 16 * 60_000,
    liveness: { state: 'silent', silentForMs: 16 * 60_000, since: NOW - 16 * 60_000, tool: 'cargo test' } }), 'attention', NOW);
  assert.equal(headline(silent), '! job q · no output for 16m (in `cargo test`)');
  const dead = noticeFromRadar(row({ id: 'd', status: 'attention', lastEventAt: NOW - 60_000,
    liveness: { state: 'dead', silentForMs: 60_000, since: NOW - 3 * 60_000 } }), 'attention', NOW);
  assert.equal(headline(dead), '! job d · process gone 3m');
  const waiting = noticeFromRadar(row({ id: 'w', name: 'engine-num-swarm', provider: 'agy', role: 'implement', status: 'running', lastEventAt: NOW - 18 * 60_000,
    liveness: { state: 'waiting', silentForMs: 18 * 60_000, since: NOW - 18 * 60_000, waitingOn: 'reviewer (Gemini 4 Carbon)' } }), 'attention', NOW);
  assert.equal(headline(waiting), '… engine-num-swarm (agy implement) · waiting on reviewer (Gemini 4 Carbon) · 18m');
});

test('due: waiting on team announces once past stall grace without blocking later silent or dead escalation', () => {
  const owned: Owned[] = claim([], { kind: 'job', id: 'j1', workerId: 'w1', repo: '/r', timeoutMs: null }, NOW);
  const freshWait = row({
    id: 'j1', workerId: 'w1', name: 'engine-num-swarm', provider: 'agy', role: 'implement', status: 'running',
    liveness: { state: 'waiting', silentForMs: 5 * 60_000, since: NOW - 5 * 60_000, waitingOn: 'reviewer (Gemini 4 Carbon)' },
  });
  const r0 = due(owned, [freshWait], new Map(), NOW);
  assert.equal(r0.notices.length, 0, 'under stall grace: no waiting notice');

  const longWait = row({
    ...freshWait,
    liveness: { state: 'waiting', silentForMs: 18 * 60_000, since: NOW - 18 * 60_000, waitingOn: 'reviewer (Gemini 4 Carbon)' },
  });
  const r1 = due(r0.owned, [longWait], new Map(), NOW);
  assert.equal(r1.notices.length, 1);
  assert.equal(headline(r1.notices[0]!), '… engine-num-swarm (agy implement) · waiting on reviewer (Gemini 4 Carbon) · 18m');
  assert.equal(r1.owned[0]?.saidWaiting, true);
  assert.equal(r1.owned[0]?.saidAttention, undefined);

  const r2 = due(r1.owned, [longWait], new Map(), NOW + 60_000);
  assert.equal(r2.notices.length, 0, 'waiting notice does not double-fire');

  const stalled = row({
    ...freshWait, status: 'attention',
    liveness: { state: 'silent', silentForMs: 25 * 60_000, since: NOW - 25 * 60_000 },
  });
  const r3 = due(r2.owned, [stalled], new Map(), NOW + 7 * 60_000);
  assert.equal(r3.notices.length, 1, 'still escalates to silent if team stops working');
  assert.equal(headline(r3.notices[0]!), '! engine-num-swarm (agy implement) · no output for 25m');
});

test('rejected checks are a failure, not done: glyph x and the failed check names', () => {
  assert.equal(headline(notice({ name: 'E', provider: 'codex', checks: { passed: 1, total: 2, failed: ['lint'] }, durationMs: 65 * 60_000 })),
    '✗ E (codex) · checks failed: lint · 1h05m');
  assert.equal(headline(notice({ name: 'E', provider: 'codex', checks: { passed: 0, total: 2, failed: ['lint', 'tests'] } })),
    '✗ E (codex) · checks failed: lint +1');
});

test('every provider is named as itself; agy is not the default', () => {
  for (const provider of ['codex', 'claude', 'agy', 'opencode', 'kimi']) {
    const text = claudeText([notice({ name: 'W', provider, role: 'review' })]);
    assert.match(text, new RegExp(`^Agent Smith · ✓ W \\(${provider} review\\) · done`));
  }
  assert.match(headline(notice({ id: 'x-1' })), /^✓ job x-1 · done/);
});

test("Claude's text: the user's failed job is one short line, then how to read it", () => {
  const job = noticeFromRadar(row({
    id: 'implement-smith-6b456b3d', name: 'pp-engine', provider: 'agy', role: 'implement', status: 'failed',
    startedAt: NOW - 21 * 60_000, endedAt: NOW, changedFileCount: 8,
    failureReason: 'worker soft-denied 1 tool action(s) (view_file) — it exited 0 and reported success while doing nothing. This is NOT a clean success.',
  }), 'failed', NOW);
  const text = claudeText([job]);
  assert.equal(text, [
    'Agent Smith · ✗ pp-engine (agy implement) · failed: denied view_file · 21m',
    'status implement-smith-6b456b3d',
  ].join('\n'));
  assert.equal(displayNoticeText(text), 'Agent Smith · ✗ pp-engine (agy implement) · failed: denied view_file · 21m');
});

test('an old job with only the long error text gets the same short reason', () => {
  const old = (failureReason: string) => noticeFromRadar(row({ id: 'j', name: 'A', provider: 'codex', status: 'failed', endedAt: NOW, failureReason }), 'failed', NOW);
  assert.equal(old('supervisor process exited before the job finished (orphaned)').reason, 'server stopped');
  assert.equal(old('The worker exceeded the 30m budget').reason, 'timed out');
  assert.equal(old('exited with code 2').reason, 'exit 2');
  assert.equal(old('exit 1').reason, 'exit 1');
});

test('checks rejected after a clean execution: failed glyph, failed check names', () => {
  const job = noticeFromRadar(row({
    id: 'job-9', name: 'Ada', provider: 'codex', role: 'implement', status: 'succeeded', endedAt: NOW, startedAt: NOW - 120_000,
    acceptance: { checks: [{ ok: true, name: 'tests' }, { ok: false, name: 'lint' }] },
  }), 'finished', NOW);
  assert.equal(claudeText([job]), 'Agent Smith · ✗ Ada (codex implement) · checks failed: lint · 2m\nstatus job-9');
});

test("Claude's text: a batch is one block, counted by outcome, one line per job", () => {
  const text = claudeText([
    notice({ id: 'a', name: 'Ada', provider: 'codex' }),
    notice({ id: 'b', name: 'Bo', provider: 'agy', kind: 'failed', reason: 'exit 1' }),
    notice({ id: 'c', name: 'Cy', provider: 'claude', kind: 'cancelled' }),
  ]);
  assert.equal(text, [
    'Agent Smith · 3 jobs: 1 done, 1 failed, 1 canceled',
    '✓ Ada (codex) · done',
    '✗ Bo (agy) · failed: exit 1',
    '■ Cy (claude) · canceled',
    'status a, b, c',
  ].join('\n'));
});

test('a generated name is shown as the job id', () => {
  const text = claudeText([notice({ id: 'review-smith-1a2b3c4d', name: 'review-1a2b3c4d', provider: 'agy', role: 'review' })]);
  assert.equal(text, [
    'Agent Smith · ✓ review-smith-1a2b3c4d (agy review) · done',
    'status review-smith-1a2b3c4d',
  ].join('\n'));
});

test('a pipeline run points at pipeline_status and states its stages', () => {
  const text = claudeText([notice({ id: 'run-1', name: 'ship', role: 'pipeline', run: true, kind: 'failed', durationMs: 120_000, reason: '1/2 stages passed · test: checks failed: lint' })]);
  assert.equal(text, [
    'Agent Smith · ✗ ship · 1/2 stages passed · test: checks failed: lint · 2m',
    'pipeline_status run-1',
  ].join('\n'));
});

test('noticeFromRadar forwards workerId and claudeText prints status <workerId>', () => {
  const job = noticeFromRadar(row({
    id: 'implement-smith-12345678', workerId: 'w-abcdef123456', name: 'Ada', provider: 'codex', role: 'implement',
    status: 'succeeded', startedAt: NOW - 30_000, endedAt: NOW,
  }), 'finished', NOW);
  assert.equal(claudeText([job]), [
    'Agent Smith · ✓ Ada (codex implement) · done · 30s',
    'status w-abcdef123456',
  ].join('\n'));
});

test('pipelineOutcome names the first stage that did not pass, in the short words', () => {
  const record = (stageResults: RunRecord['stageResults']): RunRecord => ({
    runId: 'r', pipeline: 'ship', status: 'partial', startedAt: 0, finishedAt: 1, stageResults,
  });
  assert.equal(pipelineOutcome(record({
    plan: { stage: 'plan', status: 'passed', acceptance: 'passed' },
    test: { stage: 'test', status: 'passed', acceptance: 'failed', verification: { failing: [{ check: { name: 'lint' } }] } },
  })), '1/2 stages passed · test: checks failed: lint');
  assert.equal(pipelineOutcome(record({
    build: { stage: 'build', status: 'failed', failure: { code: 'exit-1', message: 'worker soft-denied 1 tool action(s) (view_file)' } },
  })), '0/1 stages passed · build: denied view_file');
  assert.equal(pipelineOutcome(record({ a: { stage: 'a', status: 'passed' } })), '1/1 stages passed');
  assert.equal(pipelineOutcome(record({
    a: { stage: 'a', status: 'failed', failure: { code: 'exit-1', message: 'exited 1' } },
    b: { stage: 'b', status: 'failed', acceptance: 'failed', verification: { failing: [{ check: { name: 'tests' } }] } },
    c: { stage: 'c', status: 'skipped' },
  })), '0/3 stages passed · a: exit 1, b: checks failed: tests');
  assert.equal(pipelineOutcome(record({
    s1: { stage: 's1', status: 'failed', failure: { message: 'exited 1' } },
    s2: { stage: 's2', status: 'failed', failure: { message: 'timed out after 2m' } },
    s3: { stage: 's3', status: 'failed', failure: { message: 'exited 2' } },
    s4: { stage: 's4', status: 'failed', failure: { message: 'exited 3' } },
    s5: { stage: 's5', status: 'failed', failure: { message: 'exited 4' } },
  })), '0/5 stages passed · s1: exit 1, s2: timed out, s3: exit 2, +2 more');
});

test('launch tools match under the plugin and the dev.sh server names, nothing else', () => {
  for (const name of ['spawn_job', 'follow_up', 'steer', 'run_pipeline']) {
    assert.ok(LAUNCH_TOOL.test(`${PLUGIN}${name}`));
    assert.ok(LAUNCH_TOOL.test(`mcp__agent-smith__${name}`));
  }
  for (const gone of ['resume_job', 'steer_job']) assert.ok(!LAUNCH_TOOL.test(`${PLUGIN}${gone}`), gone);
  assert.ok(!LAUNCH_TOOL.test(`${PLUGIN}status`));
  assert.ok(!LAUNCH_TOOL.test('mcp__other__spawn_job'));
});

test('parseLaunch reads the id, the repo and the budget from any ack shape', () => {
  const ack = { jobId: 'j1', repo: '/repo/', timeoutMs: 600_000 };
  assert.deepEqual(parseLaunch(`${PLUGIN}spawn_job`, { structuredContent: ack, content: [] }), { kind: 'job', id: 'j1', repo: '/repo', timeoutMs: 600_000 });
  assert.deepEqual(parseLaunch(`${PLUGIN}spawn_job`, [{ type: 'text', text: JSON.stringify({ jobId: 'j2', dir: '/r/.agent-smith/jobs/j2' }) }]),
    { kind: 'job', id: 'j2', repo: '/r', timeoutMs: null });
  assert.deepEqual(parseLaunch(`${PLUGIN}run_pipeline`, { runId: 'r1', recordPath: '/r/.agent-smith/pipelines/r1.json' }),
    { kind: 'run', id: 'r1', repo: '/r', timeoutMs: null });
  assert.equal(parseLaunch(`${PLUGIN}spawn_job`, { isError: true, content: [{ type: 'text', text: JSON.stringify(ack) }] }), null);
  assert.equal(parseLaunch(`${PLUGIN}spawn_job`, { error: 'nope' }), null);
  assert.equal(parseLaunch(`${PLUGIN}status`, ack), null);
});

const launch = (id: string, kind: 'job' | 'run' = 'job') => ({ kind, id, repo: '/repo', timeoutMs: 60_000 });

test('a claim is idempotent: the same launch twice is one entry', () => {
  const once = claim([], launch('j1'), NOW);
  assert.equal(claim(once, launch('j1'), NOW + 5).length, 1);
});

test("only this session's claims are announced, never a neighbour's job in the same repo", () => {
  const owned = claim([], launch('mine'), NOW);
  const jobs = [
    row({ id: 'mine', status: 'succeeded', endedAt: NOW }),
    row({ id: 'theirs', status: 'failed', endedAt: NOW }),
  ];
  const r = due(owned, jobs, new Map(), NOW);
  assert.deepEqual(r.notices.map((n) => n.id), ['mine']);
  assert.deepEqual(r.owned, [], 'announced claims are released');
  assert.deepEqual(due(r.owned, jobs, new Map(), NOW + 3000).notices, [], 'said once');
});

test('a job already terminal at first sight is announced: the claim is the baseline', () => {
  const r = due(claim([], launch('fast'), NOW), [row({ id: 'fast', status: 'failed', endedAt: NOW, failureReason: 'bad flag' })], new Map(), NOW);
  assert.equal(r.notices[0]?.reason, 'bad flag');
});

test('running is silent; a stall is said once, then the ending is said too', () => {
  let owned: Owned[] = claim([], launch('j'), NOW);
  assert.deepEqual(due(owned, [row({ id: 'j' })], new Map(), NOW).notices, []);
  const stalled = due(owned, [row({ id: 'j', status: 'attention', lastEventAt: NOW - 16 * 60_000 })], new Map(), NOW);
  assert.equal(stalled.notices[0]?.kind, 'attention');
  owned = stalled.owned;
  assert.deepEqual(due(owned, [row({ id: 'j', status: 'attention' })], new Map(), NOW).notices, []);
  assert.equal(due(owned, [row({ id: 'j', status: 'succeeded', endedAt: NOW })], new Map(), NOW).notices[0]?.kind, 'finished');
});

test('a silent job whose process then dies is said again, once, as process gone', () => {
  let owned: Owned[] = claim([], launch('j'), NOW);
  const silent = row({ id: 'j', status: 'attention', lastEventAt: NOW - 16 * 60_000,
    liveness: { state: 'silent', silentForMs: 16 * 60_000, since: NOW - 16 * 60_000 } });
  const first = due(owned, [silent], new Map(), NOW);
  assert.match(headline(first.notices[0]!), /no output for 16m/);
  owned = first.owned;
  const dead = row({ id: 'j', status: 'attention', lastEventAt: NOW - 18 * 60_000,
    liveness: { state: 'dead', silentForMs: 18 * 60_000, since: NOW - 3 * 60_000 } });
  const second = due(owned, [dead], new Map(), NOW);
  assert.equal(second.notices.length, 1);
  assert.match(headline(second.notices[0]!), /process gone 3m/);
  assert.deepEqual(due(second.owned, [dead], new Map(), NOW + 3000).notices, [], 'dead is said once');
});

test('a dead job is said at once, without a silence notice first', () => {
  const owned = claim([], launch('j'), NOW);
  const dead = row({ id: 'j', status: 'attention', lastEventAt: NOW - 60_000,
    liveness: { state: 'dead', silentForMs: 60_000, since: NOW - 3 * 60_000 } });
  const r = due(owned, [dead], new Map(), NOW);
  assert.match(headline(r.notices[0]!), /process gone 3m/);
  assert.deepEqual(due(r.owned, [dead], new Map(), NOW + 3000).notices, []);
});

test('a pending acceptance verdict holds the notice, but not past the hold', () => {
  const owned = claim([], launch('j'), NOW);
  const pending = row({ id: 'j', status: 'succeeded', endedAt: NOW, acceptance: { pending: true, checks: [] } });
  assert.deepEqual(due(owned, [pending], new Map(), NOW + 1000).notices, []);
  assert.equal(due(owned, [pending], new Map(), NOW + ACCEPTANCE_HOLD_MS + 1).notices.length, 1);
});

test('the hold follows the checks budget; past it the notice says exited, checks running, then the verdict follows', () => {
  const owned = claim([], launch('j'), NOW);
  const budget = 20 * 60_000;
  const pending = row({ id: 'j', name: 'Ada', provider: 'codex', role: 'implement', status: 'succeeded', startedAt: NOW - 60_000, endedAt: NOW, acceptance: { pending: true, budgetMs: budget, running: 'ui-suite', checks: [] } });
  assert.deepEqual(due(owned, [pending], new Map(), NOW + ACCEPTANCE_HOLD_MS + 1).notices, []);
  const late = due(owned, [pending], new Map(), NOW + budget + 1);
  assert.equal(late.notices.length, 1);
  const text = claudeText(late.notices);
  assert.match(text, /exited · checks running: ui-suite/);
  assert.doesNotMatch(text, /done|✓/);
  assert.equal(late.owned[0]?.saidExited, true);
  assert.deepEqual(due(late.owned, [pending], new Map(), NOW + budget + 60_000).notices, []);
  const verdict = row({ id: 'j', name: 'Ada', status: 'succeeded', startedAt: NOW - 60_000, endedAt: NOW, acceptance: { checks: [{ ok: true, name: 'ui-suite' }] } });
  const final = due(late.owned, [verdict], new Map(), NOW + budget + 120_000);
  assert.match(claudeText(final.notices), /✓ .*checks 1\/1/);
  assert.deepEqual(final.owned, []);
});

test('a claimed run is announced without its stage jobs when it ends, not before', () => {
  const owned = claim([], launch('run-1', 'run'), NOW);
  const record = (status: RunRecord['status'], finishedAt: number | null): RunRecord => ({
    runId: 'run-1', pipeline: 'ship', status, startedAt: NOW - 120_000, finishedAt,
    stageResults: { test: { stage: 'test', status: 'passed', acceptance: 'passed', jobId: 'stage-1' } },
  });
  const stage = row({ id: 'stage-1', status: 'succeeded', endedAt: NOW, name: 'T', provider: 'codex', pipeline: 'run-1' });
  assert.deepEqual(due(owned, [stage], new Map([['run-1', record('running', null)]]), NOW).notices, [], 'a finished stage waits for its run');
  const r = due(owned, [stage], new Map([['run-1', record('passed', NOW)]]), NOW);
  assert.deepEqual(r.notices.map((n) => n.id), ['run-1']);
  const text = claudeText(r.notices);
  assert.match(text, /✓ ship · 1\/1 stages passed · 2m/);
  assert.doesNotMatch(text, /stage-1/);
  assert.doesNotMatch(text, /^status /m);
});

test('a stage job owned separately is not announced on its own when the session owns its pipeline run', () => {
  const owned = claim(claim([], launch('run-1', 'run'), NOW), launch('stage-1', 'job'), NOW);
  const run: RunRecord = {
    runId: 'run-1', pipeline: 'ship', status: 'passed', startedAt: NOW - 120_000, finishedAt: NOW,
    stageResults: { test: { stage: 'test', status: 'passed', acceptance: 'passed', jobId: 'stage-1' } },
  };
  const stage = row({ id: 'stage-1', status: 'succeeded', endedAt: NOW, name: 'T', provider: 'codex', pipeline: 'run-1' });
  const r = due(owned, [stage], new Map([['run-1', run]]), NOW);
  assert.deepEqual(r.notices.map((n) => n.id), ['run-1']);
});

test('a claim that never shows up expires silently', () => {
  const owned = claim([], launch('ghost'), NOW);
  assert.equal(due(owned, [], new Map(), NOW + 1000).owned.length, 1);
  assert.equal(due(owned, [], new Map(), owned[0]!.until + 1).owned.length, 0);
});

test('the hook (policy) and the mod render the same job in the same words', () => {
  const started = '2026-10-11T11:59:17.000Z';
  const finished = '2026-10-11T12:00:00.000Z';
  const hook = buildBatch([{ observedInPriorPoll: true, seen: new Set(), job: {
    id: 'job-ada', name: 'Ada', provider: 'codex', role: 'review', status: 'succeeded', startedAt: started, finishedAt: finished,
    lastEventAt: finished, warned: false, changedFileCount: 2, staleReads: ['ARCHITECTURE.md', 'brief.md'], checks: { passed: 2, total: 2 },
    summarySource: 'worker', latestSummary: 'Two findings.',
  } }], NOW).content;
  const mod = claudeText([noticeFromRadar(row({
    id: 'job-ada', name: 'Ada', provider: 'codex', role: 'review', status: 'succeeded',
    startedAt: Date.parse(started), endedAt: Date.parse(finished), changedFileCount: 2, staleReads: ['ARCHITECTURE.md', 'brief.md'],
    acceptance: { checks: [{ ok: true }, { ok: true }] }, summarySource: 'worker', latestSummary: 'Two findings.',
  }), 'finished', NOW)]);
  assert.equal(hook, mod);
  assert.match(mod, /^Agent Smith · ✓ Ada \(codex review\) · checks 2\/2 · 43s · stale brief: ARCHITECTURE\.md \+1\nstatus job-ada$/);
});

test('displayNoticeText keeps the notice lines and drops the line for Claude', () => {
  const single = claudeText([notice({ id: 'implement-smith-6729d530', name: 'smoke-agy', provider: 'agy', role: 'implement', durationMs: 7000, checks: { passed: 1, total: 1 } })]);
  assert.equal(displayNoticeText(single), 'Agent Smith · ✓ smoke-agy (agy implement) · checks 1/1 · 7s');

  const pipe = claudeText([notice({ id: 'run-1', name: 'ship', role: 'pipeline', run: true, kind: 'failed', durationMs: 120_000, reason: '1/2 stages passed' })]);
  assert.equal(displayNoticeText(pipe), 'Agent Smith · ✗ ship · 1/2 stages passed · 2m');

  const batch = claudeText([
    notice({ id: 'a', name: 'Ada', provider: 'codex' }),
    notice({ id: 'b', name: 'Bo', provider: 'agy', kind: 'failed', reason: 'exit 1' }),
  ]);
  assert.equal(displayNoticeText(batch), [
    'Agent Smith · 2 jobs: 1 done, 1 failed',
    '✓ Ada (codex) · done',
    '✗ Bo (agy) · failed: exit 1',
  ].join('\n'));
});

test('displayNoticeText drops the host frame Claude Code wraps around a plugin prompt', () => {
  const body = claudeText([notice({ id: 'implement-smith-eaf379dd', name: 'pp-docs', provider: 'agy', role: 'implement', durationMs: 300_000 })]);
  for (const [header, footer] of [
    ['The agent-smith plugin sent a message:', "This is how Claude Code surfaces a prompt a plugin submits between turns — it starts this turn in the user's place. Address the message above."],
    ['The agent-smith plugin sent a message while you were working:', 'This is how Claude Code surfaces prompts a plugin submits mid-turn — within the running turn, often alongside the next tool result. Address the message above as you continue this turn.'],
  ]) {
    const framed = `${header}\n${body.split('\n').map((l) => `  ${l}`).join('\n')}\n\n  ${footer}`;
    assert.equal(displayNoticeText(framed), displayNoticeText(body));
  }
  assert.equal(displayNoticeText(body), 'Agent Smith · ✓ pp-docs (agy implement) · done · 5m');
});

test('parseSettledRead and unclaim retire a notice once status reads a settled job or run', () => {
  assert.ok(STATUS_TOOL.test(`${PLUGIN}status`));
  assert.ok(STATUS_TOOL.test(`${PLUGIN}pipeline_status`));
  assert.ok(!STATUS_TOOL.test(`${PLUGIN}spawn_job`));

  assert.equal(parseSettledRead(`${PLUGIN}status`, { jobId: 'j1', status: 'running' }), null);
  assert.equal(parseSettledRead(`${PLUGIN}status`, { jobId: 'j1', status: 'succeeded', acceptance: { pending: true } }), null);
  assert.deepEqual(parseSettledRead(`${PLUGIN}status`, { jobId: 'j1', status: 'succeeded', acceptance: { state: 'accepted', pending: false } }), { kind: 'job', id: 'j1' });
  assert.deepEqual(parseSettledRead(`${PLUGIN}status`, { jobId: 'j1', workerId: 'w1', status: 'failed', reason: 'timed out', error: 'timed out after 2m', acceptance: { state: 'unchecked' } }), { kind: 'job', id: 'j1', workerId: 'w1' });
  assert.deepEqual(parseSettledRead(`${PLUGIN}status`, { jobId: 'j1', workerId: 'w1', status: 'failed', error: 'exit 1', acceptance: { state: 'unchecked', checks: [] } }), { kind: 'job', id: 'j1', workerId: 'w1' });
  assert.deepEqual(parseSettledRead(`${PLUGIN}pipeline_status`, { runId: 'r1', status: 'passed' }), { kind: 'run', id: 'r1' });
  assert.deepEqual(parseSettledRead(`${PLUGIN}pipeline_status`, { runId: 'r1', status: 'failed', error: 'stage build failed' }), { kind: 'run', id: 'r1' });
  assert.equal(parseSettledRead(`${PLUGIN}status`, { error: 'No worker "ghost"' }), null);
  assert.equal(parseSettledRead(`${PLUGIN}status`, { isError: true, content: [{ type: 'text', text: JSON.stringify({ jobId: 'j1', status: 'failed', acceptance: { state: 'unchecked' } }) }] }), null);

  const owned = claim(claim([], launch('j1'), NOW), launch('j2'), NOW);
  const read = unclaim(owned, { kind: 'job', id: 'j1' });
  assert.deepEqual(read.map((o) => [o.id, o.readHead]), [['j1', 'j1'], ['j2', undefined]]);
  const after = due(read, [row({ id: 'j1', status: 'succeeded', endedAt: NOW }), row({ id: 'j2', status: 'succeeded', endedAt: NOW })], new Map(), NOW + 1);
  assert.deepEqual(after.notices.map((n) => n.id), ['j2']);
  assert.deepEqual(after.owned, []);
  const runs: Owned[] = [{ kind: 'run', id: 'r1', at: NOW, until: NOW + 1000 }];
  assert.deepEqual(unclaim(runs, { kind: 'run', id: 'r1' }), []);
});

test('due follows supersededBy across turns without announcing the superseded parent or dropping the claim before child appears', () => {
  let owned: Owned[] = claim([], launch('turn-1'), NOW);

  const step1 = due(owned, [row({ id: 'turn-1', status: 'canceled', endedAt: NOW, supersededBy: 'turn-2' })], new Map(), NOW + 1000);
  assert.deepEqual(step1.notices, [], 'superseded parent never fires a notice');
  assert.deepEqual(step1.owned.map((o) => o.id), ['turn-2'], 'transfers and retains child claim even before child row appears');

  const step2 = due(step1.owned, [
    row({ id: 'turn-1', workerId: 'ada', turn: 1, status: 'canceled', endedAt: NOW, supersededBy: 'turn-2' }),
    row({ id: 'turn-2', workerId: 'ada', turn: 2, status: 'running', continuedFrom: 'turn-1', continuationKind: 'steer' }),
  ], new Map(), NOW + 2000);
  assert.deepEqual(step2.notices, []);
  assert.deepEqual(step2.owned.map((o) => o.id), ['turn-2']);

  const step3 = due(step2.owned, [
    row({ id: 'turn-1', workerId: 'ada', turn: 1, status: 'canceled', endedAt: NOW, supersededBy: 'turn-2' }),
    row({ id: 'turn-2', workerId: 'ada', turn: 2, status: 'succeeded', endedAt: NOW + 5000, continuedFrom: 'turn-1', continuationKind: 'steer', name: 'Ada', provider: 'codex' }),
  ], new Map(), NOW + 5000);
  assert.deepEqual(step3.notices.map((n) => n.id), ['turn-2']);
  assert.deepEqual(step3.owned, []);
});

test('claims follow the worker: a follow-up or steer ack extends the one claim, and a settled read records the head it read', () => {
  const spawnAck = parseLaunch(`${PLUGIN}spawn_job`, { jobId: 'turn-1', workerId: 'ada', status: 'running', repo: '/repo', timeoutMs: 60_000 })!;
  assert.equal(spawnAck.workerId, 'ada');
  let owned = claim([], spawnAck, NOW);
  assert.deepEqual(owned.map((o) => [o.id, o.workerId]), [['turn-1', 'ada']]);

  for (const [tool, action, id] of [['follow_up', 'queued', 'turn-1'], ['steer', 'interrupting', 'turn-1'], ['follow_up', 'started', 'turn-2']] as const) {
    const ack = parseLaunch(`${PLUGIN}${tool}`, { jobId: id, workerId: 'ada', status: 'running', action, turn: 2, repo: '/repo', timeoutMs: 60_000 })!;
    assert.deepEqual(ack, { kind: 'job', id, workerId: 'ada', repo: '/repo', timeoutMs: 60_000, ...(action === 'started' ? { startsTurn: true } : {}) }, `${tool} ${action}`);
    owned = claim(owned, ack, NOW + 1000);
    assert.equal(owned.length, 1, 'one claim per worker');
  }

  const settled = parseSettledRead(`${PLUGIN}status`, { jobId: 'turn-1', workerId: 'ada', status: 'succeeded', acceptance: { state: 'accepted', pending: false } });
  assert.deepEqual(settled, { kind: 'job', id: 'turn-1', workerId: 'ada' });
  assert.deepEqual(unclaim(owned, settled!).map((o) => [o.id, o.readHead]), [['turn-2', 'turn-1']]);

  const followed = due(
    claim([], spawnAck, NOW),
    [
      row({ id: 'turn-1', workerId: 'ada', turn: 1, status: 'succeeded', startedAt: NOW - 5000, endedAt: NOW, followedBy: 'turn-2' }),
      row({ id: 'turn-2', workerId: 'ada', turn: 2, status: 'running', startedAt: NOW + 1000, continuedFrom: 'turn-1', continuationKind: 'follow-up' }),
    ],
    new Map(),
    NOW + 2000,
  );
  assert.deepEqual(followed.notices, []);
  assert.deepEqual(followed.owned.map((o) => [o.id, o.fromTurn]), [['turn-2', 1]]);
});

describe('one notice per idle transition', () => {
  const ada = (id: string, turn: number, over: Partial<NoticeRow> = {}) =>
    row({ id, workerId: 'ada', turn, name: 'Ada', provider: 'codex', role: 'review', startedAt: NOW + turn * 1000, ...over });
  const spawn = parseLaunch(`${PLUGIN}spawn_job`, { jobId: 't1', workerId: 'ada', status: 'running', repo: '/repo', timeoutMs: 60_000 })!;
  const done = (id: string, turn: number, over: Partial<NoticeRow> = {}) =>
    ada(id, turn, { status: 'succeeded', endedAt: NOW + turn * 1000 + 500, ...over });

  test('two queued follow-ups (turns 1 → 2 → 3 settling) produce exactly one notice', () => {
    let owned = claim([], spawn, NOW);
    for (let i = 0; i < 2; i++) {
      owned = claim(owned, parseLaunch(`${PLUGIN}follow_up`, { jobId: 't1', workerId: 'ada', status: 'running', action: 'queued', repo: '/repo' })!, NOW);
    }
    assert.equal(owned.length, 1);
    const snapshots: NoticeRow[][] = [
      [ada('t1', 1, { pendingMessages: 2 })],
      [done('t1', 1, { followedBy: 't2' })],
      [done('t1', 1, { followedBy: 't2' }), ada('t2', 2, { pendingMessages: 1, continuedFrom: 't1', continuationKind: 'follow-up' })],
      [done('t1', 1, { followedBy: 't2' }), done('t2', 2, { pendingMessages: 1, continuationKind: 'follow-up' })],
      [done('t1', 1, { followedBy: 't2' }), done('t2', 2, { acceptance: { pending: true, checks: [] }, continuationKind: 'follow-up' })],
      [done('t1', 1, { followedBy: 't2' }), done('t2', 2, { followedBy: 't3', continuationKind: 'follow-up' }), ada('t3', 3, { continuationKind: 'follow-up' })],
      [done('t1', 1, { followedBy: 't2' }), done('t2', 2, { followedBy: 't3', continuationKind: 'follow-up' }), done('t3', 3, { continuationKind: 'follow-up' })],
      [done('t1', 1, { followedBy: 't2' }), done('t2', 2, { followedBy: 't3', continuationKind: 'follow-up' }), done('t3', 3, { continuationKind: 'follow-up' })],
    ];
    const said: NoticeJob[] = [];
    snapshots.forEach((rows, i) => {
      const r = due(owned, rows, new Map(), NOW + 10_000 + i * 1000);
      said.push(...r.notices);
      owned = r.owned;
    });
    assert.deepEqual(said.map((n) => n.id), ['t3']);
    assert.equal(headline(said[0]!), '✓ Ada (codex review) · done · 2s · turns 1–3');
    assert.deepEqual(owned, []);
  });

  test('a follow-up after the worker went idle produces a second notice later', () => {
    let owned = claim([], spawn, NOW);
    const first = due(owned, [done('t1', 1)], new Map(), NOW + 5000);
    assert.deepEqual(first.notices.map((n) => n.id), ['t1']);
    assert.doesNotMatch(headline(first.notices[0]!), /turn /);
    owned = first.owned;
    assert.deepEqual(owned, []);
    owned = claim(owned, parseLaunch(`${PLUGIN}follow_up`, { jobId: 't2', workerId: 'ada', status: 'running', action: 'started', turn: 2, repo: '/repo' })!, NOW + 6000);
    const early = due(owned, [done('t1', 1)], new Map(), NOW + 6500);
    assert.deepEqual(early.notices, []);
    assert.deepEqual(early.owned.map((o) => o.id), ['t2']);
    owned = early.owned;
    const running = due(owned, [done('t1', 1, { followedBy: 't2' }), ada('t2', 2, { continuationKind: 'follow-up' })], new Map(), NOW + 7000);
    assert.deepEqual(running.notices, []);
    const second = due(running.owned, [done('t1', 1, { followedBy: 't2' }), done('t2', 2, { continuationKind: 'follow-up' })], new Map(), NOW + 9000);
    assert.deepEqual(second.notices.map((n) => n.id), ['t2']);
    assert.match(headline(second.notices[0]!), /· done · 1s · turn 2$/);
  });

  test("a settled read of an earlier turn while a follow-up runs does not swallow the worker's notice", () => {
    let owned = claim([], spawn, NOW);
    owned = due(owned, [done('t1', 1, { followedBy: 't2' }), ada('t2', 2)], new Map(), NOW + 3000).owned;
    owned = unclaim(owned, parseSettledRead(`${PLUGIN}status`, { jobId: 't1', workerId: 'ada', status: 'succeeded', acceptance: { state: 'accepted', pending: false } })!);
    const r = due(owned, [done('t1', 1, { followedBy: 't2' }), done('t2', 2)], new Map(), NOW + 5000);
    assert.deepEqual(r.notices.map((n) => n.id), ['t2']);
    const again = unclaim(claim([], spawn, NOW), { kind: 'job', id: 't1', workerId: 'ada' });
    assert.deepEqual(due(again, [done('t1', 1)], new Map(), NOW + 5000).notices, []);
  });

  test('a new turn started after a settled read moves the claim to it: no range for the turn already read', () => {
    let owned = claim([], spawn, NOW);
    owned = due(owned, [ada('t1', 1)], new Map(), NOW + 500).owned;
    owned = unclaim(owned, parseSettledRead(`${PLUGIN}status`, { jobId: 't1', workerId: 'ada', status: 'succeeded', acceptance: { state: 'accepted', pending: false } })!);
    owned = claim(owned, parseLaunch(`${PLUGIN}follow_up`, { jobId: 't2', workerId: 'ada', status: 'running', action: 'started', turn: 2, repo: '/repo' })!, NOW + 2000);
    assert.deepEqual(owned.map((o) => [o.id, o.fromTurn, o.readHead]), [['t2', undefined, undefined]]);
    const r = due(owned, [done('t1', 1, { followedBy: 't2' }), done('t2', 2, { continuationKind: 'follow-up' })], new Map(), NOW + 5000);
    assert.equal(headline(r.notices[0]!), '✓ Ada (codex review) · done · 1s · turn 2');
  });

  test('due sums duration across covered turns when turns 1–2 settle together', () => {
    const t1 = row({ id: 'c1', workerId: 'comments', turn: 1, name: 'comments-and-docs', provider: 'agy', role: 'implement', status: 'succeeded', startedAt: NOW, endedAt: NOW + 4 * 60_000, followedBy: 'c2' });
    const t2 = row({ id: 'c2', workerId: 'comments', turn: 2, name: 'comments-and-docs', provider: 'agy', role: 'implement', status: 'succeeded', startedAt: NOW + 5 * 60_000, endedAt: NOW + 10 * 60_000, acceptance: { checks: [{ ok: true }, { ok: true }] } });
    const owned = claim([], parseLaunch(`${PLUGIN}spawn_job`, { jobId: 'c1', workerId: 'comments', status: 'running', repo: '/repo' })!, NOW);
    const r = due(owned, [t1, t2], new Map(), NOW + 10 * 60_000);
    assert.equal(headline(r.notices[0]!), '✓ comments-and-docs (agy implement) · checks 2/2 · 9m · turns 1–2');
  });

  test('a failed turn whose checks placeholder never settled is announced once and released', () => {
    const failed = ada('t1', 1, { status: 'failed', endedAt: NOW, failureReason: 'exit 1', acceptance: { pending: true, budgetMs: 1000, checks: [] } });
    const r = due(claim([], spawn, NOW), [failed], new Map(), NOW + 5000);
    assert.deepEqual(r.notices.map((n) => [n.id, n.kind]), [['t1', 'failed']]);
    assert.deepEqual(r.owned, []);
  });

  test('a failed turn with a queued follow-up not sent is announced once, quoting it', () => {
    const r = due(claim([], spawn, NOW), [ada('t1', 1, { status: 'failed', endedAt: NOW + 1500, failureReason: 'timed out',
      warnings: [{ code: 'steer_not_applied', message: '1 queued follow-up not sent: the turn ended failed. "rerun the tests"' }] })], new Map(), NOW + 3000);
    assert.equal(r.notices.length, 1);
    assert.match(headline(r.notices[0]!), /failed: timed out · 1s · queued follow-up not sent: "rerun the tests"$/);
  });
});

test('owned pipeline reports a stalled stage once while the pipeline keeps running', () => {
  const owned: Owned[] = [{ kind: 'run', id: 'run', at: NOW - 1000, until: NOW + 100000 }];
  const runs = new Map<string, RunRecord>([['run', { runId: 'run', pipeline: 'ship', status: 'running', startedAt: NOW - 1000,
    finishedAt: null, stageResults: { build: { stage: 'build', status: 'running', jobId: 'stage' } } }]]);
  const jobs = [row({ id: 'stage', status: 'attention', lastEventAt: NOW - 16 * 60_000 })];
  const first = due(owned, jobs, runs, NOW);
  assert.equal(first.notices[0]?.kind, 'attention');
  assert.equal(first.notices[0]?.id, 'stage');
  assert.equal(first.owned[0]?.kind, 'run');
  assert.deepEqual(due(first.owned, jobs, runs, NOW + 1).notices, []);
});

test('failure notice uses classified reason when known and falls back to raw excerpt when unclassified', () => {
  const kimi = noticeFromRadar(row({
    id: 'kimi-1',
    name: 'final-kimi',
    provider: 'kimi',
    role: 'verify',
    status: 'failed',
    startedAt: NOW - 5_000,
    endedAt: NOW,
    failureReason: 'out of credits',
    failureDetail: 'exited 1 · stderr: error: failed to run prompt: provider.api_error: 429 Your account org-123 key-456 is suspended due to insufficient balance, please recharge your account or check your plan and billing details See log: /tmp/kimi.log',
  }), 'failed', NOW);
  assert.equal(headline(kimi), '✗ final-kimi (kimi verify) · failed: out of credits · 5s');

  const n = noticeFromRadar(row({ id: 'quota', status: 'failed', failureReason: 'out of credits', failureDetail: 'HTTP 402: payment required for opencode/deepseek' }), 'failed', NOW);
  assert.match(claudeText([n]), /out of credits/);
  assert.doesNotMatch(claudeText([n]), /402: payment required/);

  const raw = noticeFromRadar(row({
    id: 'unknown',
    status: 'failed',
    failureReason: 'worker error',
    failureDetail: 'upstream gateway returned an unexpected opaque payload from node-7',
  }), 'failed', NOW);
  assert.match(claudeText([raw]), /upstream gateway returned an unexpected opaque payload from node-7/);
});

test('parseLaunches yields one launch per started variant and skips failed or terminal items', () => {
  const tool = `${PLUGIN}spawn_job`;
  const ack = (id: string) => ({ jobId: id, status: 'running', repo: '/repo/', timeoutMs: 1000 });
  const variants = { jobs: [ack('a'), { name: 'Bad', error: 'boom' }, ack('b'), { jobId: 'c', status: 'succeeded' }] };
  assert.deepEqual(parseLaunches(tool, { structuredContent: variants, content: [] }).map((l) => l.id), ['a', 'b']);
  assert.deepEqual(parseLaunches(tool, [{ type: 'text', text: JSON.stringify(variants) }])[0], { kind: 'job', id: 'a', repo: '/repo', timeoutMs: 1000 });
  assert.deepEqual(parseLaunches(tool, { jobs: [{ name: 'x', error: 'e' }] }), []);
  assert.deepEqual(parseLaunches(tool, ack('s')), [parseLaunch(tool, ack('s'))]);
  assert.deepEqual(parseLaunches(`${PLUGIN}run_pipeline`, { runId: 'r1', repo: '/r' }).map((l) => l.id), ['r1']);
  assert.deepEqual(parseLaunches(tool, { error: 'nope' }), []);
  assert.deepEqual(parseLaunches(tool, { jobId: 'j', status: 'succeeded' }), []);
  assert.deepEqual(parseLaunches(`${PLUGIN}status`, variants), []);
});

test('parseSettledRead reads a cancel only when it settled', () => {
  const cancel = `${PLUGIN}cancel`;
  assert.ok(STATUS_TOOL.test(cancel));
  assert.deepEqual(parseSettledRead(cancel, { jobId: 'j1', status: 'canceled', settled: true }), { kind: 'job', id: 'j1' });
  const resolved = parseSettledRead(cancel, { structuredContent: { jobId: 'j1', status: 'canceled', settled: true, resolvedFrom: 'j0' }, content: [] });
  assert.deepEqual(resolved, { kind: 'job', id: 'j1', resolvedFrom: 'j0' });
  assert.deepEqual(unclaim(claim(claim([], launch('j0'), NOW), launch('j2'), NOW), resolved!).map((o) => [o.id, o.readHead]), [['j0', 'j1'], ['j2', undefined]]);
  assert.equal(parseSettledRead(cancel, { jobId: 'j1', status: 'canceling', settled: false }), null);
  assert.equal(parseSettledRead(cancel, { jobId: 'j1', status: 'canceled' }), null);
  assert.deepEqual(parseSettledRead(cancel, { runId: 'r1', status: 'canceled', settled: true }), { kind: 'run', id: 'r1' });
  assert.equal(parseSettledRead(cancel, { runId: 'r1', status: 'canceling', settled: false }), null);
  assert.equal(parseSettledRead(cancel, { error: 'unknown job', settled: true }), null);
});

test('noticeFromRadar uses chainStartedAt for steered chains and per-turn startedAt on resumes', () => {
  const steered = noticeFromRadar(row({
    id: 't2', status: 'succeeded',
    startedAt: NOW - 6_000, endedAt: NOW,
    chainStartedAt: NOW - 120_000, continuationKind: 'follow-up',
  }), 'finished', NOW);
  assert.equal(steered.durationMs, 120_000);
  const resumed = noticeFromRadar(row({
    id: 't3', status: 'succeeded',
    startedAt: NOW - 6_000, endedAt: NOW,
    chainStartedAt: NOW - 6_000, continuationKind: 'follow-up',
  }), 'finished', NOW);
  assert.equal(resumed.durationMs, 6_000);
});

describe('refusesStatusWait', () => {
  const row = (id: string, status: string, more: Record<string, unknown> = {}): NoticeRow =>
    ({ id, workerId: 'w-1', name: 'links1-neon', status, startedAt: NOW, endedAt: null, ...more }) as NoticeRow;
  const own = (more: Partial<Owned> = {}): Owned[] => [{ kind: 'job', id: 'job-1', workerId: 'w-1', at: NOW, until: NOW + 1000, ...more }];
  for (const id of ['links1-neon', 'job-1', 'w-1']) {
    test(`refuses an owned live worker addressed as ${id}`, () => {
      assert.equal(refusesStatusWait(own(), [row('job-1', 'running')], id), true);
    });
  }
  test('refuses a steered worker addressed by its first turn', () => {
    const turns = [
      row('job-1', 'canceled', { workerId: 'job-1', supersededBy: 'job-2' }),
      row('job-2', 'running', { workerId: 'job-1', turn: 2, startedAt: NOW + 1 }),
    ];
    assert.equal(refusesStatusWait(own({ id: 'job-2', workerId: 'job-1' }), turns, 'job-1'), true);
  });
  test('refuses while a queued follow-up is waiting to start', () => {
    assert.equal(refusesStatusWait(own(), [row('job-1', 'succeeded', { pendingMessages: 1 })], 'job-1'), true);
  });
  test('passes a worker this session holds no notice for, though it holds others', () => {
    const rows = [row('job-1', 'running'), row('job-9', 'running', { workerId: 'w-9', name: 'other' })];
    assert.equal(refusesStatusWait(own(), rows, 'other'), false);
  });
  test('passes an owned worker that has settled', () => {
    assert.equal(refusesStatusWait(own(), [row('job-1', 'succeeded')], 'job-1'), false);
  });
  test('passes when no further notice will come', () => {
    assert.equal(refusesStatusWait(own({ readHead: 'job-1' }), [row('job-1', 'running')], 'job-1'), false);
    assert.equal(refusesStatusWait(own({ saidAttention: true }), [row('job-1', 'running')], 'job-1'), false);
    assert.equal(refusesStatusWait(own(), [row('job-1', 'attention')], 'job-1'), false);
  });
  test('passes a name the server would resolve differently', () => {
    assert.equal(refusesStatusWait(own(), [row('job-1', 'running')], 'Links1-Neon'), false);
    const twins = [row('job-1', 'running'), row('job-2', 'running', { workerId: 'w-2' })];
    assert.equal(refusesStatusWait(own(), twins, 'links1-neon'), false);
  });
});

test('parseSettledRead returns null when status omits acceptance', () => {
  assert.equal(parseSettledRead(`${PLUGIN}status`, { jobId: 'j1', status: 'succeeded' }), null);
});

test('failed checks include concise Claude-facing failure details, stripped from user-facing displayNoticeText, identical across mod and hook', () => {
  const started = '2026-10-11T11:43:00.000Z';
  const finished = '2026-10-11T12:00:00.000Z';
  const detail = '- `the-codes/providers/kimi.ts:88`: missing caveat\n- `docs/CONFIGURATION.md:41`: stale table';

  const modJob = noticeFromRadar(row({
    id: 'job-kimi-2', workerId: 'kimi-caveat', name: 'kimi-caveat', provider: 'kimi', role: 'implement',
    status: 'succeeded', startedAt: Date.parse(started), endedAt: Date.parse(finished),
    acceptance: { checks: [
      { ok: true, name: 'typecheck', outputTail: 'clean' },
      { ok: false, name: 'topos', failure: detail, outputTail: 'unrelated' },
    ] },
  }), 'finished', NOW);
  const modText = claudeText([modJob]);
  assert.equal(modText, [
    'Agent Smith · ✗ kimi-caveat (kimi implement) · checks failed: topos · 17m',
    'check topos: - `the-codes/providers/kimi.ts:88`: missing caveat',
    '| - `docs/CONFIGURATION.md:41`: stale table',
    'status kimi-caveat',
  ].join('\n'));

  const hookText = buildBatch([{ observedInPriorPoll: true, seen: new Set(), job: {
    id: 'job-kimi-2', workerId: 'kimi-caveat', name: 'kimi-caveat', provider: 'kimi', role: 'implement',
    status: 'succeeded', startedAt: started, finishedAt: finished, lastEventAt: finished, warned: false,
    checks: { passed: 1, total: 2, failed: ['topos'], failures: [{ name: 'topos', detail }] },
  } }], NOW).content;
  assert.equal(hookText, modText, 'mod and hook produce identical check failure notices');

  // User-facing transcript row stays unchanged (one crisp headline, framed or unframed).
  assert.equal(displayNoticeText(modText), 'Agent Smith · ✗ kimi-caveat (kimi implement) · checks failed: topos · 17m');
  const framed = `The agent-smith plugin sent a message:\n${modText.split('\n').map((l) => `  ${l}`).join('\n')}\n\n  This is how Claude Code surfaces a prompt a plugin submits between turns.`;
  assert.equal(displayNoticeText(framed), 'Agent Smith · ✗ kimi-caveat (kimi implement) · checks failed: topos · 17m');
});

test('claudeText caps expanded failed checks to 3 per job and emits zero extra lines when checks pass', () => {
  const many = notice({
    id: 'j-many', name: 'multi', provider: 'codex', role: 'implement',
    checks: {
      passed: 0, total: 4, failed: ['a', 'b', 'c', 'd'],
      failures: [
        { name: 'a', detail: 'err a' }, { name: 'b', detail: 'err b' },
        { name: 'c', detail: 'err c' }, { name: 'd', detail: 'err d' },
      ],
    },
  });
  const text = claudeText([many]);
  assert.match(text, /check a: err a/);
  assert.match(text, /check c: err c/);
  assert.doesNotMatch(text, /check d:/);

  const passed = claudeText([notice({ id: 'j-ok', name: 'ok', provider: 'codex', checks: { passed: 2, total: 2 } })]);
  assert.equal(passed, 'Agent Smith · ✓ ok (codex) · checks 2/2\nstatus j-ok');
});

test('claudeText caps failure detail across all jobs in one notice, whole checks only', () => {
  const four = (id: string) => notice({
    id, name: id, provider: 'codex', role: 'implement',
    checks: { passed: 0, total: 1, failed: ['t'], failures: [{ name: 't', detail: 'l1\nl2\nl3\nl4' }] },
  });
  const text = claudeText([four('j-1'), four('j-2'), four('j-3'), four('j-4')]);
  const detail = text.split('\n').filter((l) => l.startsWith('check ') || l.startsWith('| '));
  assert.equal(detail.length, 12, text);
  assert.equal(text.split('\n').filter((l) => l.startsWith('check ')).length, 3, 'the fourth job keeps only its headline');
  assert.match(text, /^status j-1, j-2, j-3, j-4$/m);
});
