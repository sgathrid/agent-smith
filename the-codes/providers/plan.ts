import type { PlanStep, PlanStepState } from '../surfaces/mod/types/index.d.ts';
import { oneLine } from '../surfaces/mod/hooks/text.ts';

/**
 * Reads a harness's own task list from the full plan-tool input, before it is
 * previewed. Only shapes and status strings each harness documents or was
 * seen to send are accepted. A plan-tool call in any other shape clears the
 * plan: nothing is shown rather than a stale or guessed list.
 *
 *   agy   update_steps  { steps: [{ title, status: pending | in_progress | done | skipped | failed }] }
 *   kimi  TodoList      { todos: [{ title, status: done | in_progress | pending }] }; no `todos` is a query
 *   codex todo_list     { items: [{ text, completed: boolean }] }
 */

export const PLAN_STEPS_CAP = 50;
export const PLAN_TITLE_CAP = 200;

const BASE: ReadonlyMap<string, PlanStepState> = new Map([['done', 'done'], ['in_progress', 'active'], ['pending', 'pending']]);

const PLAN_TOOLS: ReadonlyMap<string, { tool: string; list: string; status: ReadonlyMap<string, PlanStepState> }> = new Map([
  ['agy', { tool: 'update_steps', list: 'steps', status: new Map([...BASE, ['skipped', 'skipped'], ['failed', 'failed']]) }],
  ['kimi', { tool: 'TodoList', list: 'todos', status: BASE }],
]);

function record(v: unknown): Record<string, unknown> | undefined {
  if (typeof v === 'string') {
    try { v = JSON.parse(v) as unknown; } catch { return undefined; }
  }
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function title(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = oneLine(v, Number.MAX_SAFE_INTEGER);
  if (t === '') return undefined;
  return t.length > PLAN_TITLE_CAP ? `${oneLine(t, PLAN_TITLE_CAP - 1)}…` : t;
}

function steps(list: unknown, step: (item: Record<string, unknown>) => PlanStep | undefined): PlanStep[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const out: PlanStep[] = [];
  for (const raw of list.slice(0, PLAN_STEPS_CAP)) {
    const item = record(raw);
    const s = item === undefined ? undefined : step(item);
    if (s === undefined) return undefined;
    out.push(s);
  }
  return out;
}

/**
 * The whole list after an agy or kimi plan-tool call; `[]` when cleared or in
 * a shape not recognised; undefined when the call is not a plan update (another
 * tool, or a kimi query).
 */
export function planFromTool(provider: string, tool: string, args: unknown): PlanStep[] | undefined {
  const spec = PLAN_TOOLS.get(provider);
  if (spec === undefined || spec.tool !== tool) return undefined;
  const input = record(args);
  if (provider === 'kimi' && input !== undefined && !Object.hasOwn(input, spec.list)) return undefined;
  return steps(input?.[spec.list], (item) => {
    const t = title(item['title']);
    const state = typeof item['status'] === 'string' ? spec.status.get(item['status']) : undefined;
    return t === undefined || state === undefined ? undefined : { title: t, state };
  }) ?? [];
}

/** codex `todo_list` items: done or not done only, so no step is ever `active`. `[]` for a shape not recognised. */
export function planFromCodexItems(items: unknown): PlanStep[] {
  return steps(items, (item) => {
    const t = title(item['text']);
    const completed = item['completed'];
    return t === undefined || typeof completed !== 'boolean' ? undefined : { title: t, state: completed ? 'done' : 'pending' };
  }) ?? [];
}
