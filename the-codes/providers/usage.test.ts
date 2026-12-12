import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { agyUsage, codexSnapshot } from './usage.ts';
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
