import type { Plan, PlanStep, PlanStepState } from '../types/index.d.ts';
import { oneLine } from './text.ts';

/** Plan-tool calls that the plan block replaces in the timeline. */
export const PLAN_TOOLS: ReadonlySet<string> = new Set(['update_steps', 'TodoList']);
/** The activity a plan-tool call leaves (`plan 2/4 done`), which the band's plan count already says. */
export const PLAN_ACTIVITY = /^(?:plan \d+\/\d+ done|updating plan)$/;
export const PLAN_STRIP_MAX = 12;
export const PLAN_OPEN_ROWS = 8;

const GLYPH: Readonly<Record<PlanStepState, string>> = { done: '✓', active: '◐', pending: '○', skipped: '–' };

export interface PlanLine {
  readonly text: string;
  readonly dim: boolean;
  readonly bold?: boolean;
}

export const planGlyph = (state: PlanStepState): string => GLYPH[state];

const settled = (s: PlanStep): boolean => s.state === 'done' || s.state === 'skipped';
const doneCount = (plan: Plan): number => plan.steps.filter((s) => s.state === 'done').length;
const allSettled = (plan: Plan): boolean => plan.steps.every(settled);
/** The step in progress, else (codex has none) the first one not done. */
const current = (plan: Plan): PlanStep | undefined =>
  plan.steps.find((s) => s.state === 'active') ?? plan.steps.find((s) => !settled(s));

/** `plan 2/4` for the band, or '' when every step is settled. */
export function planPhrase(plan: Plan | null | undefined): string {
  if (!plan || plan.steps.length === 0 || allSettled(plan)) return '';
  return `plan ${doneCount(plan)}/${plan.steps.length}`;
}

/**
 * The block at the bottom of a worker's view. Closed: the count and a glyph
 * strip, then the current step (dimmed when it is only the next one). A
 * finished plan is one line; an unfinished one on an ended worker says where it
 * stopped. Open: every step, done steps folded once the list runs long.
 */
export function planLines(plan: Plan, o: { terminal: boolean; open: boolean; width: number }): PlanLine[] {
  const count = `Plan ${doneCount(plan)}/${plan.steps.length}`;
  const w = Math.max(1, o.width);
  const strip = plan.steps.length <= PLAN_STRIP_MAX ? ` ${plan.steps.map((s) => GLYPH[s.state]).join('')}` : '';
  if (o.open) return [{ text: oneLine(`${count}${strip}`, w), dim: false, bold: true }, ...openRows(plan, w)];
  if (allSettled(plan)) return [{ text: oneLine(`${count} ✓`, w), dim: o.terminal, bold: !o.terminal }];
  const now = current(plan);
  if (o.terminal) return [{ text: oneLine(`${count} · stopped at: ${now?.title ?? ''}`, w), dim: false, bold: true }];
  const head: PlanLine = { text: oneLine(`${count}${strip}`, w), dim: false, bold: true };
  if (now === undefined) return [head];
  return [head, { text: oneLine(`${GLYPH[now.state]} ${now.title}`, w), dim: now.state !== 'active' }];
}

function openRows(plan: Plan, w: number): PlanLine[] {
  const row = (s: PlanStep): PlanLine => ({ text: oneLine(`${GLYPH[s.state]} ${s.title}`, w), dim: settled(s) });
  if (plan.steps.length <= PLAN_OPEN_ROWS) return plan.steps.map(row);
  const done = plan.steps.filter(settled);
  const rest = plan.steps.filter((s) => !settled(s));
  const out: PlanLine[] = done.length > 0 ? [{ text: oneLine(`✓ ${done.length} done`, w), dim: true }] : [];
  const room = PLAN_OPEN_ROWS - out.length - 1;
  const shown = rest.length <= room + 1 ? rest : rest.slice(0, room);
  out.push(...shown.map(row));
  if (shown.length < rest.length) out.push({ text: `+${rest.length - shown.length} more`, dim: true });
  return out;
}

/** True when the closed block hides steps that opening it would show. */
export function planHasMore(plan: Plan, terminal: boolean): boolean {
  return plan.steps.length > 1 || (terminal && !allSettled(plan));
}
