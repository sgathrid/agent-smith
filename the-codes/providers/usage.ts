/** Account observations, not job token counts. Project only quota fields: the
 * same responses contain account identities, console links and other private data. */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DEFAULT_DISCOVERY_TIMEOUT_MS, runCapture } from './discovery.ts';

export interface AccountUsage {
  source: string;
  billing: 'subscription' | 'api' | 'usage-based' | 'free' | 'unknown';
  scope: string;
  warning?: string;
  plan?: string;
  ordinaryUsageAllowed?: boolean;
  resetCreditsAvailable?: number;
  remainingCredits?: number;
  buckets?: Array<{
    id?: string; model?: string; group?: string; billing?: 'subscription';
    windows: Array<{ name?: string; usedPercent?: number; remainingFraction?: number; limited?: boolean; durationMinutes?: number; resetsAt?: string }>;
    limitReached?: string; spendControlReached?: boolean;
    credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string };
    individualLimit?: { unit: string; used?: string; limit?: string; resetsAt?: string };
  }>;
  budgets?: object[];
}

type Row = Record<string, unknown>;
function row(v: unknown): Row {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
}
const rows = (v: unknown): Row[] => Array.isArray(v) ? v.map(row) : [];
const flag = (v: unknown) => typeof v === 'boolean' ? v : undefined;
const amount = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const decimal = (v: unknown) => typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? v : undefined;
const label = (v: unknown) => typeof v === 'string' && /^[\w .:/()-]{1,96}$/.test(v) ? v : undefined;
function reset(value: unknown, scale = 1) {
  const ms = typeof value === 'number' ? value * scale : typeof value === 'string' ? Date.parse(value) : NaN;
  return ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}

// Keep stdin open until the last reply; app-server discards queued calls on EOF.
// No thread/turn creation, proactive token refresh, reserve opt-in or credit redemption.
export async function codexUsage(bin: string): Promise<AccountUsage> {
  const child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], timeout: DEFAULT_DISCOVERY_TIMEOUT_MS, killSignal: 'SIGKILL' });
  const lines = createInterface({ input: child.stdout });
  child.on('error', () => lines.close());
  child.stdin.on('error', () => lines.close());
  const send = (id: number | undefined, method: string, params: Row = {}) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  let account: Row | undefined;
  try {
    send(1, 'initialize', { clientInfo: { name: 'agent-smith', version: '1' } });
    for await (const line of lines) {
      const { id, method, result, error } = row(JSON.parse(line));
      if (method !== undefined || id === undefined) continue;
      if (error) break;
      if (id === 1) {
        send(undefined, 'initialized');
        send(2, 'account/read', { refreshToken: false });
      } else if (id === 2) {
        account = row(row(result).account);
        if (account.type !== 'chatgpt') break;
        send(3, 'account/rateLimits/read', { excludeResetCreditDetails: true });
      } else if (id === 3 && account) return codexSnapshot(account, row(result));
    }
    if (!account) throw new Error('No Codex account reading');
    return codexSnapshot(account, {});
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

function codexBucket(id: string, bucket: Row) {
  const credits = row(bucket.credits), cap = row(bucket.individualLimit);
  const windows = ['primary', 'secondary'].flatMap(name => {
    const w = row(bucket[name]);
    const usedPercent = amount(w.usedPercent);
    if (usedPercent === undefined) return [];
    return [{ name, usedPercent, durationMinutes: amount(w.windowDurationMins), resetsAt: reset(w.resetsAt, 1000) }];
  });
  return {
    id: label(bucket.limitId) ?? label(id), model: label(bucket.normalModelSlug), windows,
    limitReached: label(bucket.rateLimitReachedType), spendControlReached: flag(bucket.spendControlReached),
    credits: bucket.credits ? { hasCredits: flag(credits.hasCredits), unlimited: flag(credits.unlimited), balance: decimal(credits.balance) } : undefined,
    individualLimit: bucket.individualLimit ? {
      unit: label(cap.unit) ?? 'credit', used: decimal(cap.used), limit: cap.limit === 'unlimited' ? 'unlimited' : decimal(cap.limit), resetsAt: reset(cap.resetsAt, 1000),
    } : undefined,
  };
}

export function codexSnapshot(account: Row, result: Row): AccountUsage {
  const source = 'codex app-server account/read';
  if (account.type === 'apiKey') return { source, scope: 'Codex API key', billing: 'api', warning: 'API usage may incur charges. Subscription allowance does not apply.' };
  if (account.type !== 'chatgpt') return { source, scope: 'Codex', billing: 'unknown', warning: 'No supported account reading.' };
  const plan = label(account.planType);
  const billing = plan === 'free' ? 'free' : plan?.endsWith('_usage_based') || plan === 'hc_consumption' ? 'usage-based'
    : plan && /^(plus|go|pro|prolite|promax|team|business|edu|edu_plus|edu_pro)$/.test(plan) ? 'subscription' : 'unknown';
  const entries = Object.entries(row(result.rateLimitsByLimitId));
  const buckets = entries.map(([id, b]) => codexBucket(id, row(b)));
  // Older servers have just the legacy bucket. Newer ones normally mirror it
  // in the map; preserve a distinct legacy bucket without counting it twice.
  const legacy = row(result.rateLimits);
  if (result.rateLimits && (!buckets.length || (legacy.limitId && !buckets.some(b => b.id === legacy.limitId)))) {
    buckets.unshift(codexBucket('default', legacy));
  }
  const ordinaryUsageAllowed = flag(result.ordinaryUsageAllowed);
  const blocked = ordinaryUsageAllowed === false || buckets.some(b => b.spendControlReached || b.limitReached || b.windows.some(w => w.usedPercent >= 100));
  return {
    source: buckets.length ? `${source} + account/rateLimits/read` : source, scope: 'ChatGPT', billing, plan, buckets,
    ordinaryUsageAllowed, resetCreditsAvailable: amount(row(result.rateLimitResetCredits).availableCount),
    warning: blocked ? 'Included usage is blocked or a bucket is limited. Further work may fail or use credits. Confirm paid use with the user.'
      : billing === 'usage-based' ? 'Metered plan; usage may incur charges.'
      : ordinaryUsageAllowed !== true ? 'Included usage unconfirmed. A credit balance is not permission to spend.' : undefined,
  };
}

async function readJson(bin: string, args: string[]) {
  const { stdout, error } = await runCapture(bin, args, DEFAULT_DISCOVERY_TIMEOUT_MS);
  if (error) throw new Error('Usage unavailable'); // Never forward provider stderr.
  return row(JSON.parse(stdout));
}

export async function opencodeUsage(bin: string): Promise<AccountUsage> {
  const source = 'opencode api GET /api/experimental/usage/limits';
  const data = row((await readJson(bin, ['api', 'GET', '/api/experimental/usage/limits'])).data);
  const go = row(data.go);
  const windows = ['rolling', 'weekly', 'monthly'].flatMap(name => {
    const w = row(go[name]);
    const usedPercent = amount(w.percent);
    if (usedPercent === undefined) return [];
    return [{ name, usedPercent, limited: flag(w.limited), resetsAt: reset(w.resetsAt) }];
  });
  const budgets = rows(data.budgets).map(b => ({
    limitUsd: amount(b.limit), spentUsd: amount(b.spent), resetsAt: reset(b.resetsAt), scope: label(b.scope), per: label(b.per), coverage: label(b.coverage),
    shared: flag(b.shared), inputPriceAtLeastUsdPerMillion: amount(b.inputPriceAtLeast),
    vendors: Array.isArray(b.vendors) ? b.vendors.map(label).filter(Boolean) : undefined,
    models: rows(b.models).map(m => ({ provider: label(m.providerID), model: label(m.modelID), spentUsd: amount(m.spent) })),
  }));
  return {
    source, scope: 'OpenCode workspace', billing: 'unknown',
    ...(windows.length ? { buckets: [{ id: 'Go', billing: 'subscription', windows }] } : {}),
    ...(budgets.length ? { budgets } : {}),
    warning: windows.length ? 'Go limits apply only to Go. Other routes may bill separately.' : 'No Go allowance reported. Billing depends on the model route.',
  };
}

export async function agyUsage(bin: string): Promise<AccountUsage> {
  const raw = await readJson(bin, ['usage', '--json']);
  const summary = row(raw.quotaSummary ?? raw);
  const grouped = rows(summary.groups).flatMap(g => rows(g.buckets).map((b): Row => ({ group: g.displayName, ...b })));
  const buckets = [...rows(summary.buckets), ...grouped].flatMap(b => {
    const remaining = amount(b.remainingFraction ?? b.remaining_fraction);
    if (remaining === undefined || remaining > 1) return [];
    return [{ id: label(b.bucketId ?? b.group_bucket_id ?? b.name), group: label(b.group), model: label(b.modelId ?? b.model_id),
      windows: [{ name: label(b.window), remainingFraction: remaining, resetsAt: reset(b.resetTime ?? b.reset_time) }] }];
  });
  return { source: 'agy usage --json', scope: 'Antigravity', billing: 'unknown', buckets, remainingCredits: amount(raw.remaining_credits),
    warning: buckets.length ? 'Quota does not establish how extra usage is billed.' : 'No recognized quota windows.' };
}
