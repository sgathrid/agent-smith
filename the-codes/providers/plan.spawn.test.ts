import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scaled } from '../forge/testing/time.ts';
import type { ProviderEvent } from './types.ts';

const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'agent-smith-plan-fixture-'));
const fixtureScript = path.join(fixtureDir, 'fake-codex.mjs');
const fixtureBinary = path.join(fixtureDir, 'fake-codex');
const lines = [
  { type: 'thread.started', thread_id: 'th-plan' },
  { type: 'turn.started' },
  { type: 'item.started', item: { id: 'p1', type: 'todo_list', items: [{ text: 'a', completed: false }] } },
  { type: 'item.completed', item: { id: 'p1', type: 'todo_list', items: [{ text: 'a', completed: true }] } },
  { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'done' } },
  { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
];
writeFileSync(fixtureScript, `for (const l of ${JSON.stringify(lines)}) process.stdout.write(JSON.stringify(l) + '\\n');\n`);
writeFileSync(fixtureBinary, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixtureScript)} "$@"\n`);
chmodSync(fixtureBinary, 0o755);
process.env['AGENT_SMITH_CODEX_BIN'] = fixtureBinary;
const { codexProvider } = await import('./codex.ts');

test.after(() => rmSync(fixtureDir, { recursive: true, force: true }));

test('plan events reach the bus but never events.jsonl', async () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agent-smith-plan-state-'));
  try {
    const handle = await codexProvider.spawn({ mode: 'implement', prompt: 'work', cwd: dir, timeoutMs: scaled(30_000), unrestricted: false, stateDir: dir });
    const seen: ProviderEvent[] = [];
    handle.onEvent((e) => seen.push(e));
    const result = await handle.waitForResult();
    assert.equal(result.status, 'success');
    const plans = seen.filter((e) => e.kind === 'plan');
    assert.ok(plans.length >= 1, 'a plan event was emitted');
    assert.deepEqual((plans.at(-1) as Extract<ProviderEvent, { kind: 'plan' }>).steps, [{ title: 'a', state: 'done' }]);
    const logged = readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string });
    assert.equal(logged.some((e) => e.kind === 'plan'), false);
    assert.ok(logged.some((e) => e.kind === 'notice'), 'the raw todo_list stays logged as a notice');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
