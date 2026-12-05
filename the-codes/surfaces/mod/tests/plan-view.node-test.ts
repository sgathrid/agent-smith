import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parsePlan } from '../hooks/canonical.ts';
import { jobDetail } from '../hooks/format.ts';
import { progressPhrase } from '../hooks/progress.ts';
import { planHasMore, planLines, planPhrase, PLAN_OPEN_ROWS } from '../hooks/plan-view.ts';
import type { Plan, PlanStepState, RadarJob } from '../types/index.d.ts';

const plan = (...states: PlanStepState[]): Plan =>
  ({ schema: 1, steps: states.map((state, i) => ({ title: `Step ${i + 1}`, state })), updatedAt: 1 });
const text = (p: Plan, o: Partial<{ terminal: boolean; open: boolean; width: number }> = {}) =>
  planLines(p, { terminal: false, open: false, width: 60, ...o }).map((l) => l.text);

test('live, closed: count with a glyph strip, then the current step', () => {
  assert.deepEqual(text(plan('done', 'done', 'active', 'pending')), ['Plan 2/4 ✓ ✓ ⏺ ○', '⏺ Step 3']);
});

test('codex has no active step: the next one, dimmed', () => {
  const lines = planLines(plan('done', 'pending', 'pending'), { terminal: false, open: false, width: 60 });
  assert.equal(lines[1]!.text, '○ Step 2');
  assert.equal(lines[1]!.dim, true);
});

test('glyph runs carry their step state so the view can colour them like the forge', () => {
  const [head, step] = planLines(plan('done', 'active', 'failed', 'pending'), { terminal: false, open: false, width: 60 });
  assert.deepEqual(head!.parts.filter((p) => p.state !== undefined).map((p) => [p.text, p.state]),
    [['✓', 'done'], ['⏺', 'active'], ['✗', 'failed'], ['○', 'pending']]);
  assert.deepEqual(step!.parts, [{ text: '⏺', state: 'active' }, { text: ' Step 2' }]);
});

test('a long plan drops the strip; titles fit the width', () => {
  assert.equal(text(plan(...Array<PlanStepState>(13).fill('pending')))[0], 'Plan 0/13');
  const long: Plan = { schema: 1, steps: [{ title: 'x'.repeat(100), state: 'active' }], updatedAt: 1 };
  for (const line of text(long, { width: 20 })) assert.ok(line.length <= 20);
});

test('all done is one line; an ended unfinished plan says where it stopped', () => {
  assert.deepEqual(text(plan('done', 'done', 'skipped')), ['Plan 2/3 ✓']);
  assert.deepEqual(text(plan('done', 'active', 'pending'), { terminal: true }), ['Plan 1/3 · stopped at: Step 2']);
});

test('open lists every step; past the row budget done steps fold and the tail says how many more', () => {
  assert.deepEqual(text(plan('done', 'active', 'pending'), { open: true }), ['Plan 1/3 ✓ ⏺ ○', '✓ Step 1', '⏺ Step 2', '○ Step 3']);
  const many = text(plan('done', 'done', 'done', 'done', 'done', 'active', ...Array<PlanStepState>(10).fill('pending')), { open: true });
  assert.equal(many[1], '✓ 5 done');
  assert.equal(many[2], '⏺ Step 6');
  assert.equal(many.at(-1), '+5 more');
  assert.equal(many.length - 1, PLAN_OPEN_ROWS);
});

test('open, long: skipped and failed fold apart from done; an all-settled list still shows titles; a late active step stays in view', () => {
  const mixed = text(plan('done', 'done', 'done', 'skipped', 'skipped', 'failed', 'active', 'pending', 'pending', 'pending'), { open: true });
  assert.equal(mixed[1], '✓ 3 done · ∙ 2 skipped · ✗ 1 failed');
  const allDone = text(plan(...Array<PlanStepState>(10).fill('done')), { open: true });
  assert.deepEqual(allDone.slice(1), ['✓ 3 done', ...[4, 5, 6, 7, 8, 9, 10].map((n) => `✓ Step ${n}`)]);
  const late = text(plan(...Array<PlanStepState>(8).fill('pending'), 'active', 'pending'), { open: true });
  assert.equal(late[1], '⏺ Step 9');
  assert.equal(late.length - 1, PLAN_OPEN_ROWS);
});

test('a settled plan with a failed step does not read as all done', () => {
  assert.deepEqual(text(plan('done', 'failed')), ['Plan 1/2 · 1 failed']);
});

test('p is offered only when it would show more', () => {
  assert.equal(planHasMore(plan('active'), false), false);
  assert.equal(planHasMore(plan('done'), true), false);
  assert.equal(planHasMore(plan('active'), true), true);
  assert.equal(planHasMore(plan('done', 'active'), false), true);
});

test('band: plan count while live, nothing once settled or absent', () => {
  assert.equal(planPhrase(plan('done', 'active', 'pending')), 'plan 1/3');
  assert.equal(planPhrase(plan('done', 'done')), '');
  assert.equal(planPhrase(null), '');
  const job = { id: 'j', workerId: 'w', turn: 1, status: 'running', activity: 'editing a.ts', toolCount: null, warnings: [], plan: plan('done', 'active') } as unknown as RadarJob;
  assert.equal(jobDetail(job), 'plan 1/2 ∙ editing a.ts');
  assert.equal(jobDetail({ ...job, activity: 'plan 1/2 done' } as RadarJob), 'plan 1/2', 'a plan-tool activity is not said twice');
  assert.equal(jobDetail({ ...job, activity: 'plan 1/2 done', plan: undefined } as unknown as RadarJob), 'plan 1/2 done', 'without a plan block the activity stays');
  const digest = { phase: 'exploring', repeat: null, editedCount: 0, testRuns: 0, lastTestFailed: false, filesRead: 1 } as never;
  for (const raw of ['using TodoList', 'updating plan']) {
    const activity = progressPhrase(digest, raw);
    assert.equal(activity, `${raw} · 1 file read`);
    assert.equal(jobDetail({ ...job, activity } as RadarJob), 'plan 1/2 ∙ 1 file read', `${raw} is not said beside the count`);
  }
});

test('parsePlan: schema 1 only, any invalid step voids it, empty is none', () => {
  assert.deepEqual(parsePlan({ schema: 1, steps: [{ title: 'a', state: 'active' }], updatedAt: 5 }), { schema: 1, steps: [{ title: 'a', state: 'active' }], updatedAt: 5 });
  assert.equal(parsePlan({ schema: 1, steps: [] }), null);
  assert.equal(parsePlan({ schema: 2, steps: [{ title: 'a', state: 'done' }] }), null);
  assert.equal(parsePlan({ schema: 1, steps: [{ title: 'a', state: 'done' }, { title: 'b', state: 'blocked' }] }), null);
  assert.equal(parsePlan('nope'), null);
  assert.equal(parsePlan({ schema: 1, steps: [{ title: 'a', state: ['done'] }] }), null);
  assert.equal(parsePlan({ schema: 1, steps: [{ title: '\x1b[0m', state: 'done' }] }), null);
  assert.notEqual(parsePlan({ schema: 1, steps: [{ title: 'f', state: 'failed' }] }), null);
});
