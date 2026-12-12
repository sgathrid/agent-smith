/** Kimi is a harness. Read only its selected official route; a Moonshot API
 * wallet and a Kimi Code subscription are different accounts and units. */
import path from 'node:path';
import { DEFAULT_DISCOVERY_TIMEOUT_MS, readTextSafe } from './discovery.ts';
import { obj, str, tryParseObject } from './ndjson.ts';
import type { AccountUsage } from './usage.ts';

type Row = Record<string, unknown>;
const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const count = (v: unknown) => finite(typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v);

// Fixed destinations, no redirects, no refreshes. Never expose raw bodies,
// network errors, or the raw provider-list output (it contains API keys).
async function get(url: string, token: unknown, request: typeof fetch): Promise<Row | undefined> {
  if (typeof token !== 'string' || !token || /[\s*]/.test(token)) return;
  try {
    const res = await request(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(DEFAULT_DISCOVERY_TIMEOUT_MS),
    });
    if (res.ok) return tryParseObject(await res.text());
    await res.body?.cancel();
  } catch { /* Failed reads disclose nothing about the balance. */ }
  return undefined;
}

function subscription(data: Row | undefined): AccountUsage {
  const windows = new Map<string, { name: string; usedPercent: number; resetsAt?: string }>();
  function add(name: string, detail?: Row) {
    if (!detail) return;
    const limit = count(detail.limit), remaining = count(detail.remaining);
    const used = count(detail.used) ?? (limit && remaining !== undefined ? limit - remaining : undefined);
    const ratio = count(detail.used_ratio) ?? (limit !== undefined && limit > 0 && used !== undefined ? used / limit : undefined);
    if (ratio === undefined || !Number.isFinite(ratio * 100) || ratio < 0) return;
    const reset = Date.parse(str(detail, 'reset_time') ?? str(detail, 'resetTime') ?? '');
    windows.set(name, { name, usedPercent: Number((ratio * 100).toFixed(6)),
      resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : undefined });
  }
  add('weekly', obj(data, 'usage'));
  for (const entry of Array.isArray(data?.limits) ? data.limits : []) {
    const window = obj(entry, 'window');
    const duration = count(window?.duration);
    if ((window?.timeUnit === 'TIME_UNIT_MINUTE' && duration === 300) || (window?.timeUnit === 'TIME_UNIT_HOUR' && duration === 5)) add('rolling', obj(entry, 'detail'));
    if (window?.timeUnit === 'TIME_UNIT_WEEK' && duration === 1) add('weekly', obj(entry, 'detail'));
  }
  // Current precise ratios supersede rounded legacy counts, not extra windows.
  const usages = obj(data, 'usages');
  add('rolling', obj(usages, 'limit_5h'));
  add('weekly', obj(usages, 'limit_7d'));
  add('monthly-total', obj(usages, 'limit_month_total'));
  add('monthly-code', obj(usages, 'limit_month_code'));
  const level = str(obj(obj(data, 'user'), 'membership'), 'level');
  const plan = level && /^LEVEL_[A-Z_]{1,40}$/.test(level) ? level : undefined;
  return {
    source: 'Kimi Code /coding/v1/usages', scope: 'Kimi Code', plan,
    billing: plan === 'LEVEL_FREE' ? 'free' : windows.size ? 'subscription' : 'unknown',
    buckets: windows.size ? [{ id: 'Kimi Code', windows: [...windows.values()] }] : [],
    warning: windows.size ? 'Plan limits are not API funds. Extra usage may bill separately.'
      : 'No subscription windows available. Check Kimi Code sign-in and plan.',
  };
}

export async function kimiUsage(config: Row, model: string | undefined, home: string, request = fetch): Promise<AccountUsage> {
  const providers = obj(config, 'providers') ?? {};
  const ids = Object.keys(providers);
  const selected = model ? str(obj(obj(config, 'models'), model), 'provider') : undefined;
  const id = selected ?? (ids.length === 1 ? ids[0] : undefined);
  const route = id && Object.hasOwn(providers, id) ? obj(providers, id) : undefined;
  if (route && id === 'managed:kimi-code') {
    const auth = tryParseObject(readTextSafe(path.join(home, 'credentials', 'kimi-code.json')) ?? '');
    const active = (count(auth?.expires_at) ?? 0) > Date.now() / 1000;
    return subscription(active ? await get('https://api.kimi.com/coding/v1/usages', auth?.access_token, request) : undefined);
  }
  const base = str(route, 'baseUrl')?.replace(/\/$/, '');
  if (base !== 'https://api.moonshot.ai/v1' && base !== 'https://api.moonshot.cn/v1') {
    return { source: 'kimi provider list', scope: 'Kimi', billing: 'unknown', warning: 'No unambiguous supported billing route.' };
  }
  const currency = base === 'https://api.moonshot.ai/v1' ? 'USD' : 'CNY';
  const body = await get(`${base}/users/me/balance`, route?.apiKey, request);
  const data = body?.status === false ? undefined : obj(body, 'data');
  const available = finite(data?.available_balance);
  return {
    scope: 'Moonshot API', source: `${base}/users/me/balance`, billing: 'api',
    // Cash can be negative. Only the provider determines available funds.
    balance: available === undefined ? undefined : { currency, available, cash: finite(data?.cash_balance), vouchers: finite(data?.voucher_balance) },
    warning: available === undefined ? 'API billed; balance unavailable.' : available <= 0 ? 'No available API balance.' : 'API calls spend wallet funds. Confirm paid use with the user.',
  };
}
