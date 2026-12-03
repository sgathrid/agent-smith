import type { Plan, PlanStep, PlanStepState } from '../types/index.d.ts';
import { oneLine } from './text.ts';

/** Plan-tool calls that the plan block replaces in the timeline. */
export const PLAN_TOOLS: ReadonlySet<string> = new Set(['update_steps', 'TodoList']);
export const PLAN_STRIP_MAX = 12;
export const PLAN_OPEN_ROWS = 8;

const GLYPH: Readonly<Record<PlanStepState, string>> = { done: '✓', active: '◐', pending: '○', skipped: '–', failed: '✗' };
/** The phrase a plan-tool call leaves at the head of a worker's activity, which the band's plan count already says. */
const PLAN_ACTIVITY = /^(?:plan \d+\/\d+ done|updating plan|using (?:update_steps|TodoList))(?: · |$)/;

export interface PlanLine {
  readonly text: string;
  readonly dim: boolean;
  readonly bold?: boolean;
}

const settled = (s: PlanStep): boolean => s.state === 'done' || s.state === 'skipped' || s.state === 'failed';
const count = (steps: readonly PlanStep[], state: PlanStepState): number => steps.filter((s) => s.state === state).length;
const allSettled = (plan: Plan): boolean => plan.steps.every(settled);
/** The step in progress, else (codex has none) the first one not settled. */
const current = (plan: Plan): PlanStep | undefined =>
  plan.steps.find((s) => s.state === 'active') ?? plan.steps.find((s) => !settled(s));

/** `plan 2/4` for the band, or '' when every step is settled. */
export function planPhrase(plan: Plan | null | undefined): string {
  if (!plan || plan.steps.length === 0 || allSettled(plan)) return '';
  return `plan ${count(plan.steps, 'done')}/${plan.steps.length}`;
}

/** The activity without a leading plan-tool phrase, for a worker whose plan count is already shown. */
export function withoutPlanActivity(activity: string): string {
  return activity.replace(PLAN_ACTIVITY, '');
}

/**
 * The block at the bottom of a worker's view. Closed: the count and a glyph
 * strip, then the current step (dimmed when it is only the next one). A
 * settled plan is one line; an unfinished one on an ended worker says where it
 * stopped. Open: every step, settled ones folded once the list runs long.
 */
export function planLines(plan: Plan, o: { terminal: boolean; open: boolean; width: number }): PlanLine[] {
  const head = `Plan ${count(plan.steps, 'done')}/${plan.steps.length}`;
  const w = Math.max(1, o.width);
  const strip = plan.steps.length <= PLAN_STRIP_MAX ? ` ${plan.steps.map((s) => GLYPH[s.state]).join('')}` : '';
  if (o.open) return [{ text: oneLine(`${head}${strip}`, w), dim: false, bold: true }, ...openRows(plan.steps, w)];
  if (allSettled(plan)) {
    const failed = count(plan.steps, 'failed');
    return [{ text: oneLine(failed > 0 ? `${head} · ${failed} failed` : `${head} ✓`, w), dim: o.terminal, bold: !o.terminal }];
  }
  const now = current(plan);
  if (o.terminal) return [{ text: oneLine(`${head} · stopped at: ${now?.title ?? ''}`, w), dim: false, bold: true }];
  const first: PlanLine = { text: oneLine(`${head}${strip}`, w), dim: false, bold: true };
  if (now === undefined) return [first];
  return [first, { text: oneLine(`${GLYPH[now.state]} ${now.title}`, w), dim: now.state !== 'active' }];
}

function folded(steps: readonly PlanStep[], w: number): PlanLine[] {
  const parts = [['done', '✓'], ['skipped', '–'], ['failed', '✗']] as const;
  const text = parts.map(([state, g]) => [count(steps, state), g, state] as const).filter(([n]) => n > 0)
    .map(([n, g, state]) => `${g} ${n} ${state}`).join(' · ');
  return text === '' ? [] : [{ text: oneLine(text, w), dim: true }];
}

function openRows(steps: readonly PlanStep[], w: number): PlanLine[] {
  const row = (s: PlanStep): PlanLine => ({ text: oneLine(`${GLYPH[s.state]} ${s.title}`, w), dim: settled(s) });
  if (steps.length <= PLAN_OPEN_ROWS) return steps.map(row);
  const rest = steps.filter((s) => !settled(s));
  if (rest.length === 0) {
    const cut = steps.length - (PLAN_OPEN_ROWS - 1);
    return [...folded(steps.slice(0, cut), w), ...steps.slice(cut).map(row)];
  }
  const out = folded(steps.filter(settled), w);
  const room = PLAN_OPEN_ROWS - out.length - 1;
  const active = rest.findIndex((s) => s.state === 'active');
  const ordered = active >= room ? [rest[active]!, ...rest.filter((_, i) => i !== active)] : rest;
  const shown = ordered.length <= room + 1 ? ordered : ordered.slice(0, room);
  out.push(...shown.map(row));
  if (shown.length < ordered.length) out.push({ text: `+${ordered.length - shown.length} more`, dim: true });
  return out;
}

/** True when the closed block hides steps that opening it would show. */
export function planHasMore(plan: Plan, terminal: boolean): boolean {
  return plan.steps.length > 1 || (terminal && !allSettled(plan));
}
