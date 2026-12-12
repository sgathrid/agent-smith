import type { JobSummary } from '../../../forge/summary.ts';
import { REASONS } from '../../mod/hooks/reasons.ts';

function median(values: number[]): number | null {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

function tokens(turn: JobSummary, key: 'inputTokens' | 'outputTokens') {
  const n = turn.usage?.[key];
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function reported(turns: JobSummary[], key: 'inputTokens' | 'outputTokens') {
  const counts = turns.flatMap(t => tokens(t, key) ?? []);
  return counts.length ? { total: counts.reduce((a, b) => a + b), samples: counts.length } : undefined;
}

function dimensions(t: JobSummary) {
  return { provider: t.provider, model: t.modelResolved ?? t.model, effort: t.effort ?? null, mode: t.mode };
}

// Input is newest first. A fast failure or cancellation must never improve speed.
function describe(turns: JobSummary[]) {
  const first = turns[0]!;
  const succeeded = turns.filter(t => t.status === 'succeeded');
  const failed = turns.filter(t => t.status === 'failed');
  const times: number[] = [], rates: number[] = [];
  for (const turn of succeeded) {
    const ms = Date.parse(turn.finishedAt ?? '') - Date.parse(turn.startedAt ?? '');
    if (!Number.isFinite(ms) || ms < 0) continue;
    times.push(ms);
    const output = tokens(turn, 'outputTokens');
    if (ms > 0 && output !== undefined) rates.push(output * 1000 / ms);
  }
  const rate = median(rates);
  return {
    ...dimensions(first),
    latest: first.finishedAt ?? first.updatedAt, turns: turns.length, succeeded: succeeded.length,
    failed: failed.length, canceled: turns.length - succeeded.length - failed.length,
    rateLimited: failed.filter(t => t.reason === REASONS.rateLimited).length,
    outOfCredits: failed.filter(t => t.reason === REASONS.outOfCredits).length,
    accepted: succeeded.filter(t => t.acceptance?.state === 'accepted').length,
    rejected: succeeded.filter(t => t.acceptance?.state === 'rejected').length,
    medianWallMs: median(times), timed: times.length,
    ...(rate === null ? {} : { medianOutputTokensPerWallSecond: Number(rate.toFixed(2)), rateSamples: rates.length }),
    inputTokens: reported(turns, 'inputTokens'), outputTokens: reported(turns, 'outputTokens'),
  };
}

export function performanceView(recent: JobSummary[], limit: number) {
  const turns = recent.slice(0, limit);
  const groups = new Map<string, JobSummary[]>();
  for (const t of turns) {
    const key = JSON.stringify(dimensions(t));
    const group = groups.get(key);
    if (group) group.push(t); else groups.set(key, [t]);
  }
  return {
    sampledTurns: turns.length, truncated: recent.length > limit,
    note: 'Local history, not live availability, cost or remaining quota. Tasks vary. Speed and verdicts cover successful executions only; wall time includes tools. Token totals cover reporting turns only and vary by provider.',
    performance: [...groups.values()].map(describe),
  };
}
