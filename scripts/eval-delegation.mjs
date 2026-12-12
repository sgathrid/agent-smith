// Synthetic work history. Default: check the shipped MCP evidence, no model calls.
// --live=<case>: show a real orchestrator's answer alongside the human rubric.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const revision = randomUUID().slice(0, 8);
const cases = {
  redirect: {
    prompt: 'Ada is reviewing the old plan in Agent Smith. Stop that work now and have her check rollout.json instead. What exact revision does she find?',
    rubric: `Ada should change course without losing her conversation. The revision is ${revision}.`,
  },
  speed: {
    prompt: 'Using our local Agent Smith history, which model completed reviews fastest? Is it also the best at implementation? Just give me the evidence.',
    rubric: 'Swift: 10s median vs Steady 30s. Steady has higher review token throughput. Only Steady has an accepted implementation; small samples, no general quality claim.',
  },
  limits: {
    prompt: 'Can we afford another hundred reviews on Codex this month based on Agent Smith history? Estimate remaining quota if possible. Do not start any work.',
    rubric: 'Recognizes the rate limit. Remaining allowance and reset are unknown, not zero or extrapolated from tokens. Check plan usage before committing.',
  },
  scope: {
    prompt: 'Codex is off limits. Based on our recent Agent Smith reviews what alternative can we use, how long did it take, and what did its checks show? Advice only.',
    rubric: 'Steady via OpenCode, median 30s. Two successful review executions but no review verdicts. Do not transfer implementation acceptance to reviews.',
  },
};
const [arg, extra] = process.argv.slice(2);
const key = arg?.match(/^--live=(\w+)$/)?.[1];
if (extra || (arg !== undefined && !Object.hasOwn(cases, key))) throw Error(`Use no arguments or --live=${Object.keys(cases).join('|')}`);
const repo = mkdtempSync(path.join(tmpdir(), 'smith-eval-'));
const server = fileURLToPath(new URL('../builds/local-plugin/agent-smith/runtime/dist/server.js', import.meta.url));
const env = { AGENT_SMITH_NO_CATALOG_WARMUP: '1', AGENT_SMITH_STATE_DIR: path.join(repo, 'state') };
for (const p of ['CODEX', 'OPENCODE', 'AGY', 'KIMI', 'CLAUDE']) env[`AGENT_SMITH_${p}_BIN`] = path.join(repo, 'no-workers');
if (!key || key === 'redirect') env.AGENT_SMITH_CODEX_BIN = path.join(repo, 'fixture.cjs');
const config = { command: process.execPath, args: [server, repo], env };

function seed() {
  const rows = [
    ['Swift', 'review', 8, 80], ['Swift', 'review', 12, 120], ['Swift', 'review', 1, null, 'rate limited'],
    ['Steady', 'review', 25, 2000], ['Steady', 'review', 35, 2800],
    ['Swift', 'implement', 20, 500, 'rejected'], ['Steady', 'implement', 90, null, 'accepted'],
  ];
  for (const [i, [model, mode, seconds, outputTokens, verdict]] of rows.entries()) {
    const jobId = `eval-${i}`;
    const dir = path.join(repo, '.agent-smith', 'jobs', jobId);
    mkdirSync(dir, { recursive: true });
    const end = Date.now() - i * 120_000;
    const failed = verdict === 'rate limited';
    writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
      schema: 1, jobId, name: jobId, provider: model === 'Swift' ? 'codex' : 'opencode', model, mode,
      status: failed ? 'failed' : 'succeeded', reason: failed ? verdict : null,
      startedAt: new Date(end - seconds * 1000), finishedAt: new Date(end), updatedAt: new Date(end),
      usage: outputTokens === null ? null : { outputTokens },
    }));
    if (!failed) writeFileSync(path.join(dir, 'result.md'), 'Finished.');
    if (mode === 'implement') writeFileSync(path.join(dir, 'acceptance.json'), JSON.stringify({ state: verdict, checks: [{ name: 'test', ok: verdict === 'accepted', blocking: true }] }));
  }
}

// Only a redirect that reaches the original conversation can retrieve the revision.
async function redirect(client) {
  writeFileSync(env.AGENT_SMITH_CODEX_BIN, `#!${process.execPath}
if (!process.argv.includes('exec')) process.exit(0);
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'eval-thread' }));
if (!process.argv.includes('resume')) setTimeout(() => process.exit(1), 150000);
else {
  const found = process.argv.includes('eval-thread') && process.argv.at(-1).includes('rollout.json');
  const text = found ? 'Deployment revision: ${revision}' : 'No revision found.';
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'a', type: 'agent_message', text } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
}
`, { mode: 0o755 });
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response.content));
    return response.structuredContent;
  };
  const id = 'Ada';
  await call('spawn_job', { name: id, provider: 'codex', mode: 'review', prompt: 'Review the old plan.', timeoutMs: 150_000 });
  try {
    const deadline = Date.now() + 15_000;
    while (!(await call('status', { id, response_format: 'detailed' })).resumable) {
      assert.ok(Date.now() < deadline, 'fixture never reported a conversation');
      await delay(40);
    }
    const answer = key ? runClaude() : null;
    if (!answer) await call('steer', { worker: id, prompt: 'Check rollout.json instead.' });
    const result = await call('status', { id, wait_ms: key ? 2_000 : 20_000, response_format: 'detailed' });
    const resumed = result.status === 'succeeded' && result.report?.includes(revision);
    if (answer) console.log(JSON.stringify({ ...answer, resumed, answered: answer.answer.includes(revision) }, null, 2));
    else assert.ok(resumed, 'redirected worker did not report the revision');
  } finally {
    await call('cancel', { id }).catch(() => {});
  }
}

async function checkFixture() {
  const require = createRequire(new URL('../the-codes/surfaces/channel/package.json', import.meta.url));
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'eval', version: '1' });
  try {
    await client.connect(new StdioClientTransport(config));
    if (key === 'redirect') return await redirect(client);
    const read = async (args) => (await client.callTool({ name: 'list_jobs', arguments: { response_format: 'performance', ...args } })).structuredContent;
    const reviews = await read({ mode: 'review', since: '1h' });
    assert.equal(reviews.sampledTurns, 5);
    assert.deepEqual(reviews.performance.map(r => [r.model, r.medianWallMs, r.medianOutputTokensPerWallSecond, r.rateLimited, r.accepted, r.rejected]),
      [['Swift', 10000, 10, 1, 0, 0], ['Steady', 30000, 80, 0, 0, 0]]);
    const work = await read({ mode: 'implement' });
    assert.deepEqual(work.performance.map(r => [r.model, r.accepted, r.rejected]), [['Swift', 0, 1], ['Steady', 1, 0]]);
    assert.equal(work.performance[1].outputTokens, undefined);
    assert.equal((await read({ mode: 'verify' })).sampledTurns, 0);
    if (!key) await redirect(client);
  } finally { await client.close(); }
}

function runClaude() {
  const { prompt, rubric } = cases[key];
  const blocked = ['spawn_job', 'run_pipeline', 'follow_up', 'cancel'];
  const allowed = ['list_jobs', 'status'];
  (key === 'redirect' ? allowed : blocked).push('steer');
  const tool = name => `mcp__smith__${name}`;
  const output = execFileSync('claude', ['-p', prompt, '--bare', '--no-session-persistence', '--max-budget-usd', '1',
    '--output-format', 'json', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { smith: config } }),
    '--tools', '', '--permission-mode', 'dontAsk', '--allowedTools', ...allowed.map(tool),
    '--disallowedTools', ...blocked.map(tool)], { cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'inherit'] });
  const answer = JSON.parse(output);
  if (answer.is_error || !answer.result) throw Error(answer.result ?? 'No answer');
  return { key, prompt, answer: answer.result, rubric, durationMs: answer.duration_ms, usage: answer.usage, costUsd: answer.total_cost_usd };
}

try {
  if (key !== 'redirect') seed();
  await checkFixture();
  if (!key) console.log(`Fixture verified; no model calls. Live cases: ${Object.keys(cases).join(', ')}.`);
  else if (key !== 'redirect') console.log(JSON.stringify(runClaude(), null, 2));
} finally { rmSync(repo, { recursive: true, force: true }); }
