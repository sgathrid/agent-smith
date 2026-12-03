import type { PlanStep, PlanStepState } from '../surfaces/mod/types/index.d.ts';

/**
 * Reads a harness's own task list from the full plan-tool input, before it is
 * previewed. Only shapes and status strings seen in real runs are accepted;
 * anything else is no plan, never a guess.
 *
 *   agy   update_steps  { steps: [{ title, status: done | in_progress | pending }] }
 *   kimi  TodoList      { todos: [{ title, status: done | in_progress | pending }] }; no `todos` is a query
 *   codex todo_list     { items: [{ text, completed: boolean }] }
 */

export const PLAN_STEPS_CAP = 50;
export const PLAN_TITLE_CAP = 200;

const STATUS: Readonly<Record<string, PlanStepState>> = { done: 'done', in_progress: 'active', pending: 'pending' };

const PLAN_TOOLS: Readonly<Record<string, { tool: string; list: string }>> = {
  agy: { tool: 'update_steps', list: 'steps' },
  kimi: { tool: 'TodoList', list: 'todos' },
};

function record(v: unknown): Record<string, unknown> | undefined {
  if (typeof v === 'string') {
    try { v = JSON.parse(v) as unknown; } catch { return undefined; }
  }
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function title(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.replace(/\s+/g, ' ').trim();
  if (t === '') return undefined;
  return t.length > PLAN_TITLE_CAP ? `${t.slice(0, PLAN_TITLE_CAP - 1)}…` : t;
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

/** The whole list after an agy or kimi plan-tool call, `[]` when cleared, or undefined when the call is not a plan update. */
export function planFromTool(provider: string, tool: string, args: unknown): PlanStep[] | undefined {
  const spec = PLAN_TOOLS[provider];
  if (spec === undefined || spec.tool !== tool) return undefined;
  const input = record(args);
  if (input === undefined) return undefined;
  return steps(input[spec.list], (item) => {
    const t = title(item['title']);
    const state = typeof item['status'] === 'string' ? STATUS[item['status']] : undefined;
    return t === undefined || state === undefined ? undefined : { title: t, state };
  });
}

/** codex `todo_list` items: done or not done only, so no step is ever `active`. */
export function planFromCodexItems(items: unknown): PlanStep[] | undefined {
  return steps(items, (item) => {
    const t = title(item['text']);
    const completed = item['completed'];
    return t === undefined || typeof completed !== 'boolean' ? undefined : { title: t, state: completed ? 'done' : 'pending' };
  });
}
