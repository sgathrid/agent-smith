import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgyTranslator } from './agy.ts';
import { createCodexTranslator } from './codex.ts';
import { createKimiTranslator } from './kimi.ts';
import { PLAN_STEPS_CAP, PLAN_TITLE_CAP, planFromCodexItems, planFromTool } from './plan.ts';
import type { ProviderEvent } from './types.ts';

const plans = (events: ProviderEvent[]) => events.filter((e) => e.kind === 'plan').map((e) => (e as Extract<ProviderEvent, { kind: 'plan' }>).steps);

test('agy update_steps: object or JSON string, its documented statuses only', () => {
  const steps = [{ status: 'done', title: 'Read' }, { status: 'in_progress', title: 'Edit' }, { status: 'pending', title: 'Test' }];
  const want = [{ title: 'Read', state: 'done' }, { title: 'Edit', state: 'active' }, { title: 'Test', state: 'pending' }];
  assert.deepEqual(planFromTool('agy', 'update_steps', { steps }), want);
  assert.deepEqual(planFromTool('agy', 'update_steps', JSON.stringify({ steps })), want);
  assert.deepEqual(planFromTool('agy', 'update_steps', { steps: [] }), []);
  assert.deepEqual(planFromTool('agy', 'update_steps', { steps: [{ status: 'skipped', title: 's' }, { status: 'failed', title: 'f' }] }),
    [{ title: 's', state: 'skipped' }, { title: 'f', state: 'failed' }]);
  assert.deepEqual(planFromTool('agy', 'update_steps', { steps: [{ status: 'completed', title: 'x' }] }), [], 'an unknown status clears the plan rather than leaving it stale');
  assert.deepEqual(planFromTool('agy', 'update_steps', { steps: [{ status: 'toString', title: 'x' }] }), [], 'no prototype keys');
  assert.deepEqual(planFromTool('agy', 'update_steps', { steps: [{ status: 'done', title: '  ' }] }), []);
  assert.deepEqual(planFromTool('agy', 'update_steps', '{not json'), []);
  assert.equal(planFromTool('agy', 'run_command', { steps }), undefined);
  assert.equal(planFromTool('agy', 'TodoList', { todos: steps }), undefined, 'tool names are per harness');
});

test('kimi TodoList: no todos is a query, [] clears', () => {
  assert.equal(planFromTool('kimi', 'TodoList', {}), undefined);
  assert.deepEqual(planFromTool('kimi', 'TodoList', { todos: [{ title: 'x', status: 'skipped' }] }), [], 'kimi has no skipped');
  assert.deepEqual(planFromTool('kimi', 'TodoList', { todos: [] }), []);
  assert.deepEqual(planFromTool('kimi', 'TodoList', '{"todos":[{"title": "Gather\\ncontext", "status": "done"}]}'), [{ title: 'Gather context', state: 'done' }]);
});

test('codex todo_list: done or not done, never active', () => {
  assert.deepEqual(planFromCodexItems([{ text: 'a', completed: true }, { text: 'b', completed: false }]),
    [{ title: 'a', state: 'done' }, { title: 'b', state: 'pending' }]);
  assert.deepEqual(planFromCodexItems([{ text: 'a', completed: 'yes' }]), []);
  assert.deepEqual(planFromCodexItems(undefined), []);
});

test('steps and titles are capped', () => {
  const many = Array.from({ length: PLAN_STEPS_CAP + 5 }, (_, i) => ({ text: `s${i}`, completed: false }));
  assert.equal(planFromCodexItems(many)!.length, PLAN_STEPS_CAP);
  const [step] = planFromCodexItems([{ text: 'x'.repeat(PLAN_TITLE_CAP * 2), completed: false }])!;
  assert.equal(step!.title.length, PLAN_TITLE_CAP);
});

test('titles are cleaned: no split surrogate at the cap, no control-only title', () => {
  const [step] = planFromCodexItems([{ text: `${'a'.repeat(PLAN_TITLE_CAP - 2)}🚀b`, completed: false }]);
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/.test(step!.title), false);
  assert.deepEqual(planFromCodexItems([{ text: '\x1b[31m\x1b[0m\x07', completed: false }]), []);
  assert.deepEqual(planFromCodexItems([{ text: '\x1b[1mBold\x1b[0m step', completed: true }]), [{ title: 'Bold step', state: 'done' }]);
});

test('adapters emit a plan event from the full input, even past the preview cap', () => {
  const long = Array.from({ length: 30 }, (_, i) => ({ status: i < 3 ? 'done' : 'pending', title: `step number ${i} with a long title` }));

  const agy = createAgyTranslator(200);
  const agyOut = agy.onEvent({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'update_steps', tool_info: { parameters: { steps: long } } } });
  assert.equal(plans(agyOut)[0]!.length, 30);
  assert.ok(agyOut.some((e) => e.kind === 'activity-start' && e.activity.truncated === true), 'the stored input is cut; the plan is not');

  const kimi = createKimiTranslator(200);
  const kimiOut = kimi.onEvent({ role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'TodoList', arguments: JSON.stringify({ todos: long }) } }] });
  assert.equal(plans(kimiOut)[0]!.length, 30);
  assert.deepEqual(plans(kimi.onEvent({ role: 'assistant', content: '', tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'TodoList', arguments: '{}' } }] })), []);

  const codex = createCodexTranslator(200);
  const codexOut = codex.onEvent({ type: 'item.updated', item: { id: 't1', type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'b', completed: false }] } });
  assert.deepEqual(plans(codexOut), [[{ title: 'a', state: 'done' }, { title: 'b', state: 'pending' }]]);
  assert.ok(codexOut.some((e) => e.kind === 'notice'), 'the raw item is still logged as a notice');
});
