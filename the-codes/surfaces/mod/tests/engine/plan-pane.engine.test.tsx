import { describe, expect, mock, test } from 'claude-code/testing';

import type { Plan, RadarJob } from '../../types/index.d.ts';
import type { ForgeDetail } from '../../hooks/canonical.ts';
import { renderWorker, type ViewActions, type ViewOptions } from '../../hooks/views.tsx';

const NOW = Date.parse('2026-10-03T16:49:45.031Z');
const iso = (ms: number) => new Date(ms).toISOString();
const PLAN: Plan = { schema: 1, updatedAt: NOW, steps: [
  { title: 'Write fix-round tests first', state: 'done' },
  { title: 'Verify new tests fail on base', state: 'done' },
  { title: 'Implement all 7 fix-round items', state: 'active' },
  { title: 'Run all checks and commit', state: 'pending' },
] };
const STEPS_INPUT = JSON.stringify({ steps: [{ status: 'in_progress', title: 'Write fix-round tests first' }] });

function job(over: Partial<RadarJob> = {}): RadarJob {
  return { id: 'job-1', workerId: 'w', turn: 1, status: 'running', task: 'Fix it', prompt: 'Fix it', name: 'fixer', provider: 'agy',
    model: 'gemini', startedAt: NOW - 60_000, endedAt: null, warnings: [], report: null, raw: {}, ...over } as unknown as RadarJob;
}
const detail = (j: RadarJob): ForgeDetail => ({ job: j, timeline: [
  { sequence: 0, kind: 'assistant', at: iso(NOW), text: 'Planning.' },
  { sequence: 1, kind: 'tool', at: iso(NOW), stepIndex: 0, tool: 'update_steps', input: STEPS_INPUT, output: 'OK', state: 'done' },
  { sequence: 2, kind: 'tool', at: iso(NOW), stepIndex: 1, tool: 'Read', input: 'a.ts', output: 'x', state: 'done' },
] } as unknown as ForgeDetail);

const actions: ViewActions = {
  pick: async () => {}, pickTurn: async () => {}, page: async () => {}, back: async () => {}, task: async () => {},
  tool: async () => {}, close: async () => {}, member: async () => {}, team: async () => {}, memberBack: async () => {}, plan: async () => {},
};
const options = (over: Partial<ViewOptions> = {}): ViewOptions => ({
  width: 60, now: NOW, colour: false, page: 0, scope: 'session', following: true, taskOpen: false, tools: [], pinnedTurnId: null, teamOpen: false, ...over,
});

const builders = new WeakMap<object, Map<string, (W: any) => JSX.Element>>();
let drawn = 0;
async function draw($: any, on: any, build: (W: any) => JSX.Element) {
  let map = builders.get($);
  if (!map) {
    const m = (map = new Map());
    builders.set($, m);
    mock.clock(on as never, { now: NOW });
    on('ui.render', { component: 'Pane' }, ($: any, e: any) => m.get(e.requestId)!($.ui.resolve(e)));
  }
  const requestId = `plan-direct-${drawn++}`;
  map.set(requestId, build);
  return $.ui.mount({ plugin: 'agent-smith', surface: 'terminal', component: 'Pane', requestId,
    viewport: { columns: 119, rows: 40, isFullscreen: true }, props: { title: 't', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} } } as never);
}
const texts = async (pane: any): Promise<string[]> => (await pane.findAll({ type: 'Text' })).map((t: any) => String(t.text));
const labels = async (pane: any): Promise<string[]> => (await pane.findAll({ type: 'Button' })).map((b: any) => String(b.props?.label));
const tail = (t: string[], n: number) => t.slice(-n);

describe('the plan block (renderWorker)', () => {
  test('live: two lines after one blank, last before the buttons; plan-tool rows fold out of the timeline', async ($, on) => {
    const pane = await draw($, on, (W) => renderWorker(W, detail(job({ plan: PLAN })), options(), actions));
    const t = await texts(pane);
    expect(tail(t, 3)).toEqual([' ', 'Plan 2/4 ✓ ✓ ⏺ ○', '⏺ Implement all 7 fix-round items']);
    const l = await labels(pane);
    expect(l).not.toContainEqual(expect.stringMatching(/^✓ plan|update_steps/));
    expect(l).toContain('✓ reading');
    expect((await pane.find({ key: 'plan' }) as any).props.hotkey).toBe('p');
  });

  test('p lists every step', async ($, on) => {
    const pane = await draw($, on, (W) => renderWorker(W, detail(job({ plan: PLAN })), options({ planOpen: true }), actions));
    expect(tail(await texts(pane), 5)).toEqual(['Plan 2/4 ✓ ✓ ⏺ ○', '✓ Write fix-round tests first', '✓ Verify new tests fail on base',
      '⏺ Implement all 7 fix-round items', '○ Run all checks and commit']);
  });

  test('ended: below the Result, one line saying where it stopped', async ($, on) => {
    const ended = job({ plan: PLAN, status: 'failed', endedAt: NOW, report: 'Gave up.' } as Partial<RadarJob>);
    const pane = await draw($, on, (W) => renderWorker(W, detail(ended), options(), actions));
    const t = await texts(pane);
    expect(tail(t, 1)).toEqual(['Plan 2/4 · stopped at: Implement all 7 fix-round items']);
    expect(t.indexOf('● Result')).toBeLessThan(t.length - 1);
  });

  test('open with nothing more to show draws closed, so it cannot stick open without a p button', async ($, on) => {
    const one: Plan = { schema: 1, updatedAt: NOW, steps: [{ title: 'Ship', state: 'done' }] };
    const pane = await draw($, on, (W) => renderWorker(W, detail(job({ plan: one })), options({ planOpen: true }), actions));
    expect(tail(await texts(pane), 1)).toEqual(['Plan 1/1 ✓']);
    expect(await pane.find({ key: 'plan' })).toBeUndefined();
  });

  test('a failed plan-tool call stays in the timeline', async ($, on) => {
    const d = detail(job({ plan: PLAN }));
    const failed = { ...d, timeline: d.timeline.map((e: any) => e.tool === 'update_steps' ? { ...e, state: 'error', output: 'bad args' } : e) } as ForgeDetail;
    const pane = await draw($, on, (W) => renderWorker(W, failed, options(), actions));
    expect(await labels(pane)).toContainEqual(expect.stringMatching(/^✗ /));
  });

  test('no plan: nothing drawn and plan-tool rows stay', async ($, on) => {
    const pane = await draw($, on, (W) => renderWorker(W, detail(job()), options(), actions));
    expect(await texts(pane)).not.toContainEqual(expect.stringMatching(/^Plan /));
    expect(await pane.find({ key: 'plan' })).toBeUndefined();
    expect(await labels(pane)).toContainEqual(expect.stringMatching(/^✓ plan/));
  });
});

describe('the pane with a real job directory (needs the plan reader)', () => {
  const dir = '/work/.agent-smith/jobs/job-plan';
  const files: Record<string, string> = {
    [`${dir}/job.json`]: JSON.stringify({ schema: 1, jobId: 'job-plan', workerId: 'w', task: 'Fix it', status: 'running', name: 'fixer', provider: 'agy',
      startedAt: iso(NOW - 5000), updatedAt: iso(NOW) }),
    [`${dir}/view.json`]: JSON.stringify({ schema: 1, prompt: 'Fix it', preamble: '', truncated: false, tools: [], transcript: [], timeline: [] }),
    [`${dir}/plan.json`]: JSON.stringify(PLAN),
  };
  const PANE_TARGET = { plugin: 'agent-smith', surface: 'terminal', component: 'Pane', requestId: 'agent-smith', viewport: { columns: 119, rows: 40, isFullscreen: true },
    props: { title: 'Agent Smith', isFocused: true, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} } } as never;

  test('plan.json draws the block and p toggles the full list', async ($, on) => {
    on('session.start', (_$: unknown, e: any) => ({ sessionId: 's', cwd: e.cwd }));
    on('command.register', () => ({ value: undefined }));
    on('env.get', () => ({ value: undefined }));
    on('ui.open', () => ({ value: { isPlaced: true } }));
    on('ui.toast', () => ({ value: undefined }));
    on('ui.scroll', () => ({}));
    on('ui.close', () => ({ value: undefined }));
    on('ui.render', ($: any, e: any) => $.ui.resolve(e).Text({ children: 'REST-OF-BAND' }));
    on('tool.call', () => ({ result: { success: true } }));
    mock.clock(on as never, { now: NOW });
    on('fs.list', () => ({ value: [{ name: 'job-plan', kind: 'dir', size: 0 }] }));
    on('fs.exists', (_$: unknown, e: any) => ({ value: e.path === '/work/.agent-smith/jobs' || Object.hasOwn(files, e.path) }));
    on('fs.read', (_$: unknown, e: any) => (files[e.path] === undefined ? { deny: 'ENOENT' } : { value: files[e.path] }));
    await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' } as never);
    await $.command.run({ command: 'forge', args: 'w' });
    const pane = await $.ui.mount(PANE_TARGET);
    expect(await texts(pane)).toContain('Plan 2/4 ✓ ✓ ⏺ ○');
    expect(await texts(pane)).not.toContain('○ Run all checks and commit');
    await pane.press({ key: 'plan' });
    expect(await texts(pane)).toContain('○ Run all checks and commit');
    await pane.press({ key: 'plan' });
    expect(await texts(pane)).not.toContain('○ Run all checks and commit');
  });
});
