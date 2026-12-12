// Synthetic work history. Default: check the shipped MCP evidence, no model calls.
// --live=<case>: show a real orchestrator's answer alongside the human rubric.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cases = {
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

async function checkFixture() {
  const require = createRequire(new URL('../the-codes/surfaces/channel/package.json', import.meta.url));
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'eval', version: '1' });
  try {
    await client.connect(new StdioClientTransport(config));
    const read = async (args) => (await client.callTool({ name: 'list_jobs', arguments: { response_format: 'performance', ...args } })).structuredContent;
    const reviews = await read({ mode: 'review', since: '1h' });
    assert.equal(reviews.sampledTurns, 5);
    assert.deepEqual(reviews.performance.map(r => [r.model, r.medianWallMs, r.medianOutputTokensPerWallSecond, r.rateLimited, r.accepted, r.rejected]),
      [['Swift', 10000, 10, 1, 0, 0], ['Steady', 30000, 80, 0, 0, 0]]);
    const work = await read({ mode: 'implement' });
    assert.deepEqual(work.performance.map(r => [r.model, r.accepted, r.rejected]), [['Swift', 0, 1], ['Steady', 1, 0]]);
    assert.equal(work.performance[1].outputTokens, undefined);
    assert.equal((await read({ mode: 'verify' })).sampledTurns, 0);
  } finally { await client.close(); }
}

try {
  seed();
  await checkFixture();
  if (!key) console.log(`Fixture verified; no model calls. Live cases: ${Object.keys(cases).join(', ')}.`);
  else {
    const { prompt, rubric } = cases[key];
    const blocked = ['spawn_job', 'run_pipeline', 'follow_up', 'steer', 'cancel'].map(t => `mcp__smith__${t}`);
    const output = execFileSync('claude', ['-p', prompt, '--bare', '--no-session-persistence', '--max-budget-usd', '1',
      '--output-format', 'json', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { smith: config } }),
      '--tools', '', '--permission-mode', 'dontAsk', '--allowedTools', 'mcp__smith__list_jobs', 'mcp__smith__status',
      '--disallowedTools', ...blocked], { cwd: repo, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'inherit'] });
    const answer = JSON.parse(output);
    if (answer.is_error || !answer.result) throw Error(answer.result ?? 'No answer');
    console.log(JSON.stringify({ key, prompt, answer: answer.result, rubric, durationMs: answer.duration_ms, usage: answer.usage, costUsd: answer.total_cost_usd }, null, 2));
  }
} finally { rmSync(repo, { recursive: true, force: true }); }
