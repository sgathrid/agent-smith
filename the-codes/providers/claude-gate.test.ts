import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ForgeService } from '../forge/service.ts';
import { controlledProvider } from '../forge/testing/steer-harness.ts';
import { assertClaudeAllowed, isClaudeModel, isClaudeTarget, visibleCatalog } from './claude-gate.ts';
import type { ModelCatalog } from './types.ts';

const allow = { AGENT_SMITH_ALLOW_CLAUDE: '1' };

test('isClaudeModel: bare, effort-suffixed and vendor-prefixed Claude ids; nothing else', () => {
  for (const id of ['claude-opus-5-5-high', 'claude-sonnet-5-5-max', 'sonnet', 'opus', 'haiku', 'fable', 'opencode/claude-sonnet-5-5', 'opencode-go/claude-haiku-5-5', 'anthropic/anything', 'Claude-Opus-5']) {
    assert.equal(isClaudeModel(id), true, id);
  }
  for (const id of ['gemini-4-neon-high', 'gpt-5.6-sol', 'openai/gpt-5', 'kimi-code/k3', 'opencode/big-pickle', 'm-claude', 'operator', undefined, null, '']) {
    assert.equal(isClaudeModel(id), false, String(id));
  }
  assert.equal(isClaudeTarget('claude', undefined), true);
  assert.equal(isClaudeTarget('agy', 'gemini-4-neon-high'), false);
});

test('assertClaudeAllowed refuses Claude unless AGENT_SMITH_ALLOW_CLAUDE=1', () => {
  assert.throws(() => assertClaudeAllowed('claude', undefined, {}), /provider claude is not available/);
  assert.throws(() => assertClaudeAllowed('agy', 'claude-opus-5-5-high', {}), /model "claude-opus-5-5-high" on agy is not available/);
  assert.throws(() => assertClaudeAllowed('opencode', 'opencode/claude-sonnet-5-5', {}), /not available/);
  assert.doesNotThrow(() => assertClaudeAllowed('agy', 'gemini-4-neon-high', {}));
  assert.doesNotThrow(() => assertClaudeAllowed('agy', undefined, {}));
  assert.doesNotThrow(() => assertClaudeAllowed('claude', 'opus', allow));
  assert.doesNotThrow(() => assertClaudeAllowed('agy', 'claude-opus-5-5-high', allow));
});

test('visibleCatalog drops provider claude, Claude models and a Claude default', () => {
  const base = { defaultSource: 'harness-config', source: 'live', stale: false, verified: true } as const;
  const m = (id: string) => ({ id, label: id, efforts: [] });
  assert.equal(visibleCatalog({ ...base, provider: 'claude', models: [m('opus')] }, {}), undefined);
  const agy: ModelCatalog = { ...base, provider: 'agy', models: [m('gemini-4-neon'), m('claude-opus-5-5')], defaultModel: 'claude-opus-5-5', defaultEffort: 'high' };
  const shown = visibleCatalog(agy, {})!;
  assert.deepEqual(shown.models.map((x) => x.id), ['gemini-4-neon']);
  assert.equal(shown.defaultModel, undefined);
  assert.equal(shown.defaultEffort, undefined);
  assert.equal(shown.defaultSource, 'unknown');
  const plain: ModelCatalog = { ...base, provider: 'codex', models: [m('gpt-5')], defaultModel: 'gpt-5' };
  assert.equal(visibleCatalog(plain, {}), plain);
  assert.equal(visibleCatalog(agy, allow), agy);
});

test('the service refuses a Claude model, named or as the harness default, before starting a worker', async () => {
  delete process.env.AGENT_SMITH_ALLOW_CLAUDE;
  const fake = controlledProvider('agy');
  const service = (defaultModel?: string) => new ForgeService({
    repo: mkdtempSync(path.join(tmpdir(), 'agent-smith-gate-')),
    flushMs: 1,
    providerSource: () => fake.provider,
    catalogSource: async () => [],
    harnessDefaults: () => (defaultModel === undefined ? {} : { model: defaultModel }),
  });
  await assert.rejects(service().spawnJob({ mode: 'review', prompt: 'x', provider: 'agy', model: 'claude-sonnet-5-5-high' }), /not available/);
  await assert.rejects(service('claude-opus-5-5-high').spawnJob({ mode: 'review', prompt: 'x', provider: 'agy' }), /model "claude-opus-5-5-high" on agy is not available/);
  assert.equal(fake.turns.length, 0, 'no worker started');
});
