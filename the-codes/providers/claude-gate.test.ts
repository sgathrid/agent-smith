import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ForgeService } from '../forge/service.ts';
import { controlledProvider } from '../forge/testing/steer-harness.ts';
import { allowedProviders, assertClaudeAllowed, isClaudeModel, isClaudeTarget, visibleAliases, visibleCatalog } from './claude-gate.ts';
import type { ModelCatalog } from './types.ts';

const allow = { AGENT_SMITH_ALLOW_CLAUDE: '1' };

test('isClaudeModel: any id naming claude or anthropic as a token; nothing else', () => {
  for (const id of [
    'claude-opus-5-5-high', 'claude-sonnet-5-5-max', 'm-claude',
    'databricks/databricks-claude-sonnet-4', 'sap-ai-core/anthropic--claude-4-sonnet',
    'opencode/claude-sonnet-5-5', 'opencode-go/claude-haiku-5-5', 'anthropic/anything', 'Claude-Opus-5',
    'amazon-bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0',
    'bedrock/us.anthropic.claude-3-5-sonnet-20241022-v2:0',
    'anthropic.claude-opus-4-6-v1',
    'openrouter/anthropic/custom-alias',
  ]) {
    assert.equal(isClaudeModel(id), true, id);
  }
  for (const id of ['gemini-4-neon-high', 'gpt-5.6-sol', 'openai/gpt-5', 'kimi-code/k3', 'opencode/big-pickle', 'operator', 'opus', 'ollama/fable:7b', 'huggingface/Helsinki-NLP/opus-mt-en-de', 'claudette', undefined, null, '']) {
    assert.equal(isClaudeModel(id), false, String(id));
  }
  assert.equal(isClaudeTarget('claude', 'opus'), true);
  assert.equal(isClaudeTarget('agy', 'gemini-4-neon-high'), false);
  assert.ok(!allowedProviders({}).includes('claude'));
  assert.ok(allowedProviders(allow).includes('claude'));
});

test('assertClaudeAllowed refuses Claude, named or as the harness default, unless AGENT_SMITH_ALLOW_CLAUDE=1', () => {
  const none = () => ({});
  assert.throws(() => assertClaudeAllowed('claude', undefined, none, {}), /^Error: provider claude is not available: Claude models run natively here\.$/);
  assert.throws(() => assertClaudeAllowed('agy', 'claude-opus-5-5-high', none, {}), /^Error: model "claude-opus-5-5-high" on agy is not available: Claude models run natively here\.$/);
  assert.throws(() => assertClaudeAllowed('opencode', 'amazon-bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0', none, {}), /not available/);
  assert.throws(() => assertClaudeAllowed('kimi', undefined, () => ({ model: 'claude-sonnet-5-5' }), {}), /model "claude-sonnet-5-5" on kimi is not available/);
  assert.throws(() => assertClaudeAllowed('agy', '', () => ({ model: 'claude-opus-5-5' }), {}), /model "claude-opus-5-5" on agy/);
  assert.doesNotThrow(() => assertClaudeAllowed('agy', 'gemini-4-neon-high', none, {}));
  assert.doesNotThrow(() => assertClaudeAllowed('agy', undefined, none, {}));
  assert.doesNotThrow(() => assertClaudeAllowed('claude', 'opus', none, allow));
  assert.doesNotThrow(() => assertClaudeAllowed('agy', 'claude-opus-5-5-high', none, allow));
});

test('visibleAliases drops aliases that point at Claude and the role defaults that name them', () => {
  const described = {
    aliases: [{ name: 'deep', provider: 'claude', model: 'opus' }, { name: 'oc', provider: 'opencode', model: 'anthropic/x' }, { name: 'fast', provider: 'codex' }],
    roleDefaults: { review: 'deep', implement: 'fast' },
  };
  const none = () => ({});
  assert.deepEqual(visibleAliases(described, none, {}), { aliases: [{ name: 'fast', provider: 'codex' }], roleDefaults: { implement: 'fast' } });
  assert.deepEqual(visibleAliases(described, () => ({ model: 'claude-sonnet-5-5' }), {}), { aliases: [], roleDefaults: {} }, 'an alias with no model uses the harness default');
  assert.equal(visibleAliases(described, none, allow), described);
});

test('visibleCatalog drops provider claude, Claude models and a Claude default, while keeping a non-Claude default', () => {
  const base = { defaultSource: 'harness-config', source: 'live', stale: false, verified: true } as const;
  const m = (id: string) => ({ id, label: id, efforts: [] });
  assert.equal(visibleCatalog({ ...base, provider: 'claude', models: [m('opus')] }, {}), undefined);
  const agy: ModelCatalog = { ...base, provider: 'agy', models: [m('gemini-4-neon'), m('claude-opus-5-5')], defaultModel: 'claude-opus-5-5', defaultEffort: 'high' };
  const shown = visibleCatalog(agy, {})!;
  assert.deepEqual(shown.models.map((x) => x.id), ['gemini-4-neon']);
  assert.equal(shown.defaultModel, undefined);
  assert.equal(shown.defaultEffort, undefined);
  assert.equal(shown.defaultSource, 'unknown');
  const keepDef: ModelCatalog = { ...base, provider: 'agy', models: [m('gemini-4-neon'), m('claude-opus-5-5')], defaultModel: 'gemini-4-neon', defaultEffort: 'high' };
  const kept = visibleCatalog(keepDef, {})!;
  assert.deepEqual(kept.models.map((x) => x.id), ['gemini-4-neon']);
  assert.equal(kept.defaultModel, 'gemini-4-neon');
  assert.equal(kept.defaultEffort, 'high');
  assert.equal(kept.defaultSource, 'harness-config');
  const plain: ModelCatalog = { ...base, provider: 'codex', models: [m('gpt-5')], defaultModel: 'gpt-5' };
  assert.equal(visibleCatalog(plain, {}), plain);
  assert.equal(visibleCatalog(agy, allow), agy);
});

test('the service refuses a Claude model, named or as the harness default, before starting a worker', async () => {
  const fake = controlledProvider('agy');
  const cat: ModelCatalog = {
    provider: 'agy',
    models: [{ id: 'gemini-4-neon', label: 'gemini-4-neon', efforts: [] }, { id: 'claude-opus-5-5-high', label: 'claude', efforts: [] }],
    defaultSource: 'unknown', source: 'live', stale: false, verified: true,
  };
  const service = (defaultModel?: string) => new ForgeService({
    repo: mkdtempSync(path.join(tmpdir(), 'agent-smith-gate-')),
    flushMs: 1,
    providerSource: () => fake.provider,
    catalogSource: async () => [cat],
    harnessDefaults: () => (defaultModel === undefined ? {} : { model: defaultModel }),
  });
  await assert.rejects(service().spawnJob({ mode: 'review', prompt: 'x', provider: 'agy', model: 'claude-sonnet-5-5-high' }), /not available/);
  await assert.rejects(service('claude-opus-5-5-high').spawnJob({ mode: 'review', prompt: 'x', provider: 'agy' }), /model "claude-opus-5-5-high" on agy is not available/);
  // Unknown model errors must not advertise hidden Claude models as valid.
  await assert.rejects(
    service().spawnJob({ mode: 'review', prompt: 'x', provider: 'agy', model: 'typo-model' }),
    (err: Error) => err.message.includes('gemini-4-neon') && !err.message.includes('claude-opus-5-5-high'),
  );
  assert.equal(fake.turns.length, 0, 'no worker started');
});

test('follow_up and steer refuse Claude model overrides, Claude harness defaults, and existing claude workers', async () => {
  const agyFake = controlledProvider('agy');
  let harnessModel: string | undefined;
  const repo = mkdtempSync(path.join(tmpdir(), 'agent-smith-gate-followup-'));
  const agySvc = new ForgeService({
    repo,
    flushMs: 1,
    providerSource: () => agyFake.provider,
    catalogSource: async () => [],
    harnessDefaults: () => (harnessModel === undefined ? {} : { model: harnessModel }),
  });
  const first = await agySvc.spawnTracked({ mode: 'review', prompt: 'first', provider: 'agy', model: 'gemini-4-neon', name: 'w-agy' });
  agyFake.turns[0]!.emit({ kind: 'started', at: new Date().toISOString(), conversationId: 'conv-1' });
  agyFake.turns[0]!.finish({ exitCode: 0 });
  await first.done;

  await assert.rejects(
    agySvc.followUp({ worker: 'w-agy', prompt: 'next', model: 'claude-opus-5-5-high' }),
    /model "claude-opus-5-5-high" on agy is not available/,
  );
  harnessModel = 'claude-sonnet-5-5-high';
  await assert.rejects(
    agySvc.followUp({ worker: 'w-agy', prompt: 'next', model: 'default' }),
    /model "claude-sonnet-5-5-high" on agy is not available/,
  );
  assert.equal(agyFake.turns.length, 1, 'no follow-up turn started');

  // A worker spawned without a model whose harness reported a Claude id is not continued.
  harnessModel = undefined;
  const reported = await agySvc.spawnTracked({ mode: 'review', prompt: 'first', provider: 'agy', name: 'w-reported' });
  agyFake.turns[1]!.emit({ kind: 'started', at: new Date().toISOString(), conversationId: 'conv-2', model: 'claude-opus-5-5-high' });
  agyFake.turns[1]!.finish({ exitCode: 0 });
  await reported.done;
  await assert.rejects(agySvc.followUp({ worker: 'w-reported', prompt: 'next' }), /model "claude-opus-5-5-high" on agy is not available/);
  // A readable non-Claude default does not clear it: the resumed conversation keeps the reported model.
  harnessModel = 'gemini-4-neon';
  await assert.rejects(agySvc.followUp({ worker: 'w-reported', prompt: 'next' }), /model "claude-opus-5-5-high" on agy is not available/);
  await assert.rejects(agySvc.steer({ worker: 'w-reported', prompt: 'redirect' }), /model "claude-opus-5-5-high" on agy is not available/);
  assert.equal(agyFake.turns.length, 2, 'no follow-up turn started');
  // Naming another model moves the worker off Claude.
  await agySvc.followUp({ worker: 'w-reported', prompt: 'next', model: 'gemini-4-neon' });
  assert.equal(agyFake.turns.length, 3);

  // Existing claude worker (created while opt-in was enabled) is refused once opt-in is off.
  const claudeFake = controlledProvider('claude');
  const claudeRepo = mkdtempSync(path.join(tmpdir(), 'agent-smith-gate-claude-'));
  const claudeSvc = new ForgeService({
    repo: claudeRepo,
    flushMs: 1,
    providerSource: () => claudeFake.provider,
    catalogSource: async () => [],
    harnessDefaults: () => ({}),
  });
  process.env.AGENT_SMITH_ALLOW_CLAUDE = '1';
  try {
    const running = await claudeSvc.spawnTracked({ mode: 'review', prompt: 'first', provider: 'claude', name: 'w-claude' });
    delete process.env.AGENT_SMITH_ALLOW_CLAUDE;
    await assert.rejects(
      claudeSvc.steer({ worker: 'w-claude', prompt: 'redirect', allowFresh: true }),
      /provider claude is not available/,
    );
    claudeFake.turns[0]!.emit({ kind: 'started', at: new Date().toISOString(), conversationId: 'conv-c' });
    claudeFake.turns[0]!.finish({ exitCode: 0 });
    await running.done;
    await assert.rejects(
      claudeSvc.followUp({ worker: 'w-claude', prompt: 'continue' }),
      /provider claude is not available/,
    );
  } finally {
    delete process.env.AGENT_SMITH_ALLOW_CLAUDE;
  }
});
