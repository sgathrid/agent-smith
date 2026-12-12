import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agyUsage, codexSnapshot } from './usage.ts';
import { kimiUsage } from './kimi-usage.ts';
import { getAccountUsage, resetCatalogCacheForTest } from './catalog.ts';
import { codexProvider } from './codex.ts';

test('API-key access never inherits ChatGPT quotas or a credit balance', () => {
  const usage = codexSnapshot({ type: 'apiKey' }, { ordinaryUsageAllowed: true, rateLimits: { credits: { balance: '50' } } });
  assert.equal(usage.billing, 'api');
  assert.match(usage.warning!, /charges/);
  assert.equal(usage.buckets, undefined);
  assert.equal(usage.ordinaryUsageAllowed, undefined);
});

test('Codex preserves separate limits and spend units; an elapsed reset does not imply permission', () => {
  const main = { limitId: 'codex', primary: { usedPercent: 0, resetsAt: 1000 }, credits: { hasCredits: false, balance: '0' } };
  const extra = { normalModelSlug: 'other', individualLimit: { used: '1.25', limit: 'unlimited', unit: 'usd', remainingPercent: 100 } };
  const usage = codexSnapshot({ type: 'chatgpt', planType: 'business' }, {
    ordinaryUsageAllowed: null, rateLimits: main, rateLimitsByLimitId: { codex: main, other: extra },
  });
  assert.equal(usage.ordinaryUsageAllowed, undefined);
  assert.match(usage.warning!, /unconfirmed/);
  assert.deepEqual(usage.buckets?.map(b => b.id), ['codex', 'other']);
  assert.equal(usage.buckets?.[0]?.credits?.balance, '0');
  assert.equal(usage.buckets?.[0]?.windows[0]?.usedPercent, 0);
  assert.equal(usage.buckets?.[1]?.individualLimit?.unit, 'usd');
  assert.equal(usage.buckets?.[1]?.individualLimit?.limit, 'unlimited');
  assert.doesNotMatch(JSON.stringify(usage), /remainingPercent/);
});

test('agy reports remaining fractions without inventing usage for unrecognized windows', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'smith-agy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'agy.cjs');
  const data = { remaining_credits: 0, groups: [{ displayName: 'Flash', buckets: [
    { remainingFraction: 0, window: 'weekly' }, { remainingFraction: 1.5 }, { resetTime: '2027-01-01' },
  ] }] };
  writeFileSync(bin, `#!${process.execPath}\nconsole.log(JSON.stringify(${JSON.stringify(data)}));`, { mode: 0o755 });
  const usage = await agyUsage(bin);
  assert.equal(usage.remainingCredits, 0);
  assert.equal(usage.buckets?.length, 1);
  assert.equal(usage.buckets?.[0]?.windows[0]?.remainingFraction, 0);
  assert.equal(usage.billing, 'unknown');
});

test('account reads coalesce; a failed refresh never returns a previous account or raw error', async t => {
  let count = 0, now = 0;
  const provider = { ...codexProvider, async accountUsage() {
    if (++count === 2) throw Error('PRIVATE');
    return codexSnapshot({ type: 'apiKey' }, {});
  } };
  resetCatalogCacheForTest({ providers: () => [provider], now: () => now });
  t.after(() => resetCatalogCacheForTest());
  const read = (refresh = false) => getAccountUsage('codex', refresh);
  const first = await Promise.all([read(), read(true)]);
  assert.equal(count, 1);
  assert.equal(first[0]?.billing, 'api');
  const failure = await read(true);
  assert.equal(failure.billing, 'unknown');
  assert.doesNotMatch(JSON.stringify(failure), /PRIVATE/);
  assert.deepEqual(await read(), failure);
  now += 31_000;
  assert.equal((await read()).billing, 'api');
  assert.equal(count, 3);
});


test('agy keeps project sign-ins distinct from consumer windows, without identifying the account', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'smith-agy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'agy.cjs');
  writeFileSync(bin, `#!${process.execPath}
if (process.argv.slice(2).join(' ') === 'login --status') console.log('Signed in as PRIVATE (Google Cloud / Enterprise, project: PRIVATE).');
else process.exit(1);`, { mode: 0o755 });
  const cloud = await agyUsage(bin);
  assert.equal(cloud.billing, 'usage-based');
  assert.equal(cloud.scope, 'Google Cloud project');
  assert.equal(cloud.remainingCredits, undefined);
  assert.doesNotMatch(JSON.stringify(cloud), /PRIVATE|unlimited/);
  const data = { credits: { plan_name: 'Google AI Pro', remaining_credits: 42 }, quota: { groups: [{ name: 'Flash', buckets: [
    { id: 'weekly', window: 'weekly', remaining_fraction: 0.2, reset_time: '2027-01-01T00:00:00Z' },
    { id: 'extra', remaining_amount: 5 }, { id: 'other', disabled: true },
  ] }] } };
  writeFileSync(bin, `#!${process.execPath}\nconsole.log(JSON.stringify(${JSON.stringify(data)}));`);
  const consumer = await agyUsage(bin);
  assert.equal(consumer.billing, 'subscription');
  assert.equal(consumer.remainingCredits, 42);
  assert.equal(consumer.buckets?.[0]?.group, 'Flash');
  assert.equal(consumer.buckets?.[0]?.windows[0]?.remainingFraction, 0.2);
  assert.equal(consumer.buckets?.[1]?.windows[0]?.remainingAmount, 5);
  assert.equal(consumer.buckets?.[1]?.windows[0]?.remainingFraction, undefined);
  assert.equal(consumer.buckets?.[2]?.disabled, true);
});

test('Moonshot uses only the official regional wallet and keeps signed cash separate from availability', async () => {
  for (const [region, currency] of [['ai', 'USD'], ['cn', 'CNY']]) {
    const baseUrl = `https://api.moonshot.${region}/v1`;
    const config = { providers: { moonshot: { apiKey: 'PRIVATE', baseUrl } } };
    const usage = await kimiUsage(config, undefined, '', async (url, options) => {
      assert.equal(url, `${baseUrl}/users/me/balance`);
      assert.equal(options?.redirect, 'error');
      assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer PRIVATE');
      return Response.json({ data: { cash_balance: -1.5, voucher_balance: 6, available_balance: 6, account: 'PRIVATE' } });
    });
    assert.equal(usage.billing, 'api');
    assert.deepEqual(usage.balance, { currency, available: 6, cash: -1.5, vouchers: 6 });
    assert.doesNotMatch(JSON.stringify(usage), /PRIVATE/);
    const failed = await kimiUsage(config, undefined, '', async () => { throw Error('PRIVATE'); });
    assert.equal(failed.billing, 'api');
    assert.equal(failed.balance, undefined);
    assert.doesNotMatch(JSON.stringify(failed), /PRIVATE/);
  }
});

test('Moonshot distinguishes an exhausted balance from an unavailable balance on HTTP 401', async () => {
  const config = { providers: { moonshot: { apiKey: 'token', baseUrl: 'https://api.moonshot.ai/v1' } } };
  const exhausted = await kimiUsage(config, undefined, '', async () =>
    Response.json({ data: { available_balance: 0, cash_balance: 0, voucher_balance: 0 } }));
  assert.deepEqual(exhausted.balance, { currency: 'USD', available: 0, cash: 0, vouchers: 0 });
  assert.match(exhausted.warning ?? '', /no available/i);

  const unauthorized = await kimiUsage(config, undefined, '', async () =>
    Response.json({ error: 'LEAKED_BODY_MARKER' }, { status: 401 }));
  assert.equal(unauthorized.billing, 'api');
  assert.equal(unauthorized.balance, undefined);
  assert.match(unauthorized.warning ?? '', /unavailable/i);
  assert.doesNotMatch(JSON.stringify(unauthorized), /LEAKED_BODY_MARKER/);
});

test('Kimi Code uses the default model’s managed sign-in; ratios override legacy limits without mixing in API funds', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'smith-kimi-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, 'credentials'));
  const file = path.join(home, 'credentials', 'kimi-code.json');
  const config = { models: { pro: { provider: 'managed:kimi-code' } }, providers: {
    'managed:kimi-code': { type: 'kimi' }, other: { baseUrl: 'https://api.moonshot.ai/v1', apiKey: 'PRIVATE' },
  } };
  let calls = 0;
  const request: typeof fetch = async (url, options) => {
    calls++;
    assert.equal(url, 'https://api.kimi.com/coding/v1/usages');
    assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer managed');
    assert.equal(options?.redirect, 'error');
    return Response.json({ user: { userId: 'PRIVATE', membership: { level: 'LEVEL_ADVANCED' } },
      usage: { used: '10', limit: '100' }, limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { remaining: '7', limit: '10' } }],
      usages: { limit_7d: { used_ratio: '0.103' }, limit_month_code: { used_ratio: 0, reset_time: '2027-01-01T00:00:00Z' } },
    });
  };
  writeFileSync(file, JSON.stringify({ access_token: 'managed', expires_at: Date.now() / 1000 + 600 }));
  const usage = await kimiUsage(config, 'pro', home, request);
  assert.equal(usage.billing, 'subscription');
  assert.equal(usage.plan, 'LEVEL_ADVANCED');
  assert.equal(usage.balance, undefined);
  assert.deepEqual(usage.buckets?.[0]?.windows.map(w => [w.name, w.usedPercent]), [['weekly', 10.3], ['rolling', 30], ['monthly-code', 0]]);
  assert.doesNotMatch(JSON.stringify(usage), /PRIVATE/);
  assert.equal((await kimiUsage(config, undefined, home, request)).billing, 'unknown');
  writeFileSync(file, JSON.stringify({ access_token: 'expired', expires_at: 1 }));
  assert.equal((await kimiUsage(config, 'pro', home, request)).billing, 'unknown');
  const custom = { providers: { other: { apiKey: 'PRIVATE', baseUrl: 'https://api.moonshot.ai.example.com/v1' } } };
  assert.equal((await kimiUsage(custom, undefined, home, request)).billing, 'unknown');
  assert.equal(calls, 1);
});
