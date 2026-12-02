import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readForgeJobs, readForgeDetail, readMemberView } from '../hooks/canonical.ts';
import { noticeFromRadar } from '../hooks/notice.ts';
import type { FsLike } from '../hooks/fs.ts';

function memoryFs(files: Record<string, string>, reads: string[] = []): FsLike {
  return {
    async read(p) { reads.push(p); if (!(p in files)) throw new Error('ENOENT'); return files[p]!; },
    async exists(p) { return p in files || Object.keys(files).some(key => key.startsWith(p + '/')); },
    async list(p) {
      return [...new Set(Object.keys(files).filter(k => k.startsWith(p + '/')).map(k => k.slice(p.length + 1).split('/')[0]!))]
        .map(name => ({ name, kind: 'dir', size: 0 }));
    },
  };
}
const base = '/repo/.agent-smith/jobs/job-a';
const now = Date.parse('2026-10-08T10:00:00Z');
const manifest = { schema: 1, jobId: 'job-a', name: 'Ada', workerId: 'ada', status: 'running', task: 'Review dashboard',
  provider: 'codex', model: null, updatedAt: new Date(now).toISOString(), startedAt: new Date(now - 1000).toISOString(), toolCalls: 1 };

test('canonical list of a running job never reads report, view or event logs', async () => {
  const reads: string[] = [];
  const jobs = await readForgeJobs(memoryFs({
    [`${base}/job.json`]: JSON.stringify(manifest),
    [`${base}/progress.json`]: JSON.stringify({ lastEventAt: manifest.updatedAt, toolCalls: 1 }),
    [`${base}/result.md`]: 'not for list', [`${base}/events.jsonl`]: 'not for list', [`${base}/view.json`]: 'not for list',
  }, reads), '/repo', now);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.toolCount, 1);
  assert.equal(jobs[0]?.status, 'running');
  assert.deepEqual(reads, [`${base}/job.json`, `${base}/progress.json`]);
});
test('a finished job\'s summary comes from its report, and its notice carries it', async () => {
  const done = { ...manifest, status: 'succeeded', finishedAt: new Date(now).toISOString(), latestSummary: null, summarySource: null };
  const reads: string[] = [];
  const [job] = await readForgeJobs(memoryFs({
    [`${base}/job.json`]: JSON.stringify(done),
    [`${base}/progress.json`]: JSON.stringify({ lastEventAt: done.updatedAt, latestSummary: 'Running the checks.', summarySource: 'worker' }),
    [`${base}/result.md`]: 'Status: DONE\n\nShipped the parser fix.\n\nDetails follow.', [`${base}/view.json`]: 'not for list',
  }, reads), '/repo', now);
  assert.equal(job?.latestSummary, 'Shipped the parser fix.\n\nDetails follow.');
  assert.equal(job?.summarySource, 'worker');
  assert.equal(reads.includes(`${base}/view.json`), false);
  assert.equal(noticeFromRadar(job!, 'finished', now).summary, 'Shipped the parser fix.\n\nDetails follow.');
});

test('canonical reads followedBy, normalizes legacy continuation kinds, and keeps the raw queued count for the idle rule', async () => {
  const done = { ...manifest, status: 'succeeded', finishedAt: new Date(now).toISOString() };
  const read = async (m: Record<string, unknown>, progress?: Record<string, unknown>) => (await readForgeJobs(memoryFs({
    [`${base}/job.json`]: JSON.stringify(m),
    ...(progress ? { [`${base}/progress.json`]: JSON.stringify(progress) } : {}),
  }), '/repo', now))[0]!;
  const followed = await read({ ...done, followedBy: 'job-b', continuedFrom: 'job-0', continuationKind: 'resume' });
  assert.deepEqual([followed.followedBy, followed.continuationKind], ['job-b', 'follow-up']);
  assert.equal((await read({ ...done, continuedFrom: 'job-0', continuationKind: 'steer-interrupt' })).continuationKind, 'steer');
  assert.equal((await read({ ...done, continuedFrom: 'job-0', continuationKind: 'steer-queue' })).continuationKind, 'follow-up');
  assert.equal((await read({ ...done, steeredFrom: 'job-0' })).continuationKind, 'follow-up', '0.4.x steeredFrom');
  assert.equal((await read({ ...done, continuedFrom: 'job-0', continuationKind: 'steer' })).continuationKind, 'steer');
  const queued = await read({ ...done }, { pendingSteers: 2 });
  assert.deepEqual([queued.pendingSteers, queued.pendingMessages], [null, 2]);
});

test('canonical detail parses a read message event and tolerates its absence', async () => {
  const timeline = [
    { kind: 'assistant', sequence: 0, at: '2026-10-08T10:00:00Z', text: 'Working.' },
    { kind: 'message', sequence: 1, at: '2026-10-08T10:00:01Z', text: 'Stop and fix lint first.', delivery: 'next-step', sender: 'steer' },
    { kind: 'message', sequence: 2, at: '2026-10-08T10:00:02Z' },
  ];
  const detail = await readForgeDetail(memoryFs({
    [`${base}/job.json`]: JSON.stringify(manifest),
    [`${base}/view.json`]: JSON.stringify({ schema: 1, timeline, messages: [{ sender: 'follow_up', text: 'Fix lint first.' }] }),
  }), '/repo', 'job-a', now);
  assert.deepEqual(detail?.timeline.map((e) => e.kind), ['assistant', 'message']);
  assert.deepEqual(detail?.timeline[1], { kind: 'message', sequence: 1, at: '2026-10-08T10:00:01Z', text: 'Stop and fix lint first.', delivery: 'next-step', sender: 'steer' });
  assert.deepEqual(detail?.job.messages, [{ sender: 'follow_up', text: 'Fix lint first.' }]);
});

test('canonical silence is attention, not failure', async () => {
  const files = { [`${base}/job.json`]: JSON.stringify(manifest) };
  assert.equal((await readForgeJobs(memoryFs(files), '/repo', now + 1_000_000))[0]?.status, 'attention');
  assert.equal((await readForgeJobs(memoryFs({ ...files, [`${base}/cancel`]: new Date(now).toISOString() }), '/repo', now))[0]?.status, 'running', 'cancel alone leaves the supervisor to settle it');
});

test('canonical legacy jobs use createdAt when startedAt is absent', async () => {
  const legacy = { ...manifest, startedAt: null, createdAt: new Date(now - 8_000).toISOString() };
  const job = (await readForgeJobs(memoryFs({ [`${base}/job.json`]: JSON.stringify(legacy) }), '/repo', now))[0];
  assert.equal(job?.startedAt, now - 8_000);
});
test('canonical activity prefers lastActivity chronology and falls back to highest legacy step', async () => {
  const progressPath = `${base}/progress.json`;
  const files = {
    [`${base}/job.json`]: JSON.stringify(manifest),
    [progressPath]: JSON.stringify({
      lastEventAt: manifest.updatedAt,
      recentActivities: [{stepIndex:9,tool:'view_file',input:'{"AbsolutePath":"/tmp/older.ts"}'}],
      lastActivity: {stepIndex:3,tool:'view_file',input:'{"AbsolutePath":"/tmp/latest.ts"}'},
    }),
  };
  const current = (await readForgeJobs(memoryFs(files),'/repo',now))[0];
  assert.equal(current?.activity,'reading latest.ts');
  const legacyFiles = {...files,[progressPath]:JSON.stringify({lastEventAt:manifest.updatedAt,
    recentActivities:[{stepIndex:9,tool:'view_file',input:'{"AbsolutePath":"/tmp/legacy.ts"}'}]})};
  const legacy = (await readForgeJobs(memoryFs(legacyFiles),'/repo',now))[0];
  assert.equal(legacy?.activity,'reading legacy.ts');
});

test('canonical acceptance preserves check failure, reason, timeout, signal and skip metadata', async () => {
  const job = (await readForgeJobs(memoryFs({
    [`${base}/job.json`]: JSON.stringify({...manifest,status:'failed'}),
    [`${base}/acceptance.json`]: JSON.stringify({state:'rejected',checks:[
      {name:'tests',ok:false,outputTail:'',failure:'✖ fails cleanly',timedOut:true,signal:'SIGTERM',reason:'command timed out'},
      {name:'typecheck',ok:false,outputTail:'',skipped:'missing-cwd',reason:'working directory does not exist'},
    ]}),
  }),'/repo',now))[0];
  assert.deepEqual(job?.acceptance?.checks.map(check=>({failure:check.failure,reason:check.reason,timedOut:check.timedOut,signal:check.signal,skipped:check.skipped})),[
    {failure:'✖ fails cleanly',reason:'command timed out',timedOut:true,signal:'SIGTERM',skipped:undefined},
    {failure:undefined,reason:'working directory does not exist',timedOut:undefined,signal:undefined,skipped:'missing-cwd'},
  ]);
});
test('acceptance remains separate from execution, and bounded detail is read once', async () => {
  const reads: string[] = [];
  const detail = await readForgeDetail(memoryFs({
    [`${base}/job.json`]: JSON.stringify({ ...manifest, status: 'succeeded' }),
    [`${base}/acceptance.json`]: JSON.stringify({ state: 'unchecked', pending: true, checks: [] }),
    [`${base}/view.json`]: JSON.stringify({ schema: 1, prompt: 'Full task', preamble: 'Review only',
      timeline: [
        { kind: 'assistant', sequence: 0, at: manifest.updatedAt, text: 'Worker output' },
        { kind: 'tool', sequence: 1, at: manifest.updatedAt, stepIndex: 0, tool: 'Read', input: 'file.ts', output: '', state: 'active' },
      ] }),
    [`${base}/result.md`]: 'Final report',
  }, reads), '/repo', 'job-a', now);
  assert.equal(detail?.job.status, 'succeeded');
  assert.equal(detail?.job.acceptance?.pending, true);
  assert.equal(detail?.job.prompt, 'Full task');
  assert.equal(detail?.timeline.length, 2);
  assert.equal(detail?.timeline[0]?.kind, 'assistant');
  assert.equal(detail?.timeline[1]?.kind, 'tool');
  assert.equal(reads.filter(p => p.endsWith('/view.json')).length, 1);
  assert.equal(reads.some(p => p.endsWith('/events.jsonl')), false);
});
test('unreadable or malformed canonical state is not reported as an empty project', async () => {
  await assert.rejects(readForgeJobs(memoryFs({ [`${base}/job.json`]: '{broken' }), '/repo', now));
  const fs = memoryFs({ [`${base}/job.json`]: '{}' });
  fs.list = async () => { throw new Error('permission denied'); };
  await assert.rejects(readForgeJobs(fs, '/repo', now), /permission denied/);
});

test('canonical detail reports whether the writer bounded its snapshot', async () => {
  const detail = async (view: Record<string, unknown>) => readForgeDetail(memoryFs({
    [`${base}/job.json`]: JSON.stringify({ ...manifest, status: 'succeeded' }),
    [`${base}/view.json`]: JSON.stringify({ schema: 1, prompt: 'Full task', timeline: [], ...view }),
  }), '/repo', 'job-a', now);
  assert.equal((await detail({ truncated: true }))?.truncated, true);
  assert.equal((await detail({ truncated: false }))?.truncated, false);
  assert.equal((await detail({}))?.truncated, false);
});

test('canonical: unified turn-chain fields and defensive 0.4.x fallback', async () => {
  const t1 = new Date(now - 60_000).toISOString();
  const t2 = new Date(now - 10_000).toISOString();
  const jobs = await readForgeJobs(memoryFs({
    [`/repo/.agent-smith/jobs/turn-2/job.json`]: JSON.stringify({
      ...manifest, jobId: 'turn-2', workerId: 'ada', turn: 2,
      continuedFrom: 'turn-1', continuationKind: 'steer',
      startedAt: t2, chainStartedAt: t1, pendingSteers: 1,
    }),
    [`/repo/.agent-smith/jobs/legacy-steer/job.json`]: JSON.stringify({
      ...manifest, jobId: 'legacy-steer', workerId: 'bo',
      steeredFrom: 'legacy-1', startedAt: t2,
    }),
  }), '/repo', now);
  const v5 = jobs.find((j) => j.id === 'turn-2')!;
  assert.equal(v5.turn, 2);
  assert.equal(v5.continuedFrom, 'turn-1');
  assert.equal(v5.continuationKind, 'steer');
  assert.equal(v5.chainStartedAt, Date.parse(t1));
  assert.equal(v5.pendingSteers, 1);

  const legacy = jobs.find((j) => j.id === 'legacy-steer')!;
  assert.equal(legacy.turn, 1);
  assert.equal(legacy.continuedFrom, 'legacy-1');
  assert.equal(legacy.continuationKind, 'follow-up');
  assert.equal(legacy.chainStartedAt, Date.parse(t2));
});

test('canonical settled-job cache: O(active) disk reads, pruning, and steer-handoff self-heal', async () => {
  const reads: string[] = [];
  const files: Record<string, string> = {
    [`/repo/.agent-smith/jobs/done-1/job.json`]: JSON.stringify({
      ...manifest, jobId: 'done-1', workerId: 'w1', status: 'succeeded', finishedAt: new Date(now).toISOString(),
    }),
    [`/repo/.agent-smith/jobs/live-1/job.json`]: JSON.stringify({
      ...manifest, jobId: 'live-1', workerId: 'w2', status: 'running',
    }),
  };
  const fs = memoryFs(files, reads);
  const cache = new Map();

  const first = await readForgeJobs(fs, '/repo', now, cache);
  assert.equal(first.length, 2);
  assert.ok(reads.includes('/repo/.agent-smith/jobs/done-1/job.json'));
  assert.ok(reads.includes('/repo/.agent-smith/jobs/live-1/job.json'));

  reads.length = 0;
  const second = await readForgeJobs(fs, '/repo', now + 1000, cache);
  assert.equal(second.length, 2);
  assert.equal(reads.includes('/repo/.agent-smith/jobs/done-1/job.json'), false, 'settled job served from cache');
  assert.equal(reads.includes('/repo/.agent-smith/jobs/live-1/job.json'), true, 'live job re-read');

  files['/repo/.agent-smith/jobs/done-1/job.json'] = JSON.stringify({
    ...manifest, jobId: 'done-1', workerId: 'w1', status: 'succeeded', finishedAt: new Date(now).toISOString(), supersededBy: 'done-2',
  });
  files['/repo/.agent-smith/jobs/done-2/job.json'] = JSON.stringify({
    ...manifest, jobId: 'done-2', workerId: 'w1', turn: 2, status: 'running', continuedFrom: 'done-1', continuationKind: 'follow-up',
  });
  reads.length = 0;
  const third = await readForgeJobs(fs, '/repo', now + 2000, cache);
  assert.equal(third.find((j) => j.id === 'done-1')?.supersededBy, 'done-2');
  assert.equal(reads.includes('/repo/.agent-smith/jobs/done-1/job.json'), true, 'parent re-read once to pick up supersededBy');

  delete files['/repo/.agent-smith/jobs/done-1/job.json'];
  await readForgeJobs(fs, '/repo', now + 3000, cache);
  assert.equal(cache.has('/repo\0done-1'), false);
});

test('canonical: a job with a recorded short reason uses it; an old long error is classified on read', async () => {
  const base = '/repo/.agent-smith/jobs/j1';
  const read = async (extra: Record<string, unknown>) => (await readForgeJobs(memoryFs({
    [`${base}/job.json`]: JSON.stringify({ status: 'failed', startedAt: '2026-01-01T00:00:00Z', ...extra }),
  }), '/repo', Date.parse('2026-01-01T01:00:00Z')))[0];
  assert.equal((await read({ reason: 'denied view_file', error: 'a very long text' }))?.failureReason, 'denied view_file');
  assert.equal((await read({ error: 'worker soft-denied 1 tool action(s) (view_file) — exited 0' }))?.failureReason, 'worker soft-denied 1 tool action(s) (view_file) — exited 0');
});
test('canonical liveness: a long open command stays running, a stopped heartbeat is attention (dead)', async () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const later = now + 20 * 60_000;
  const quiet = { lastEventAt: manifest.updatedAt, toolCalls: 1,
    lastActivity: { stepIndex: 1, tool: 'Bash', input: '{"command":"cargo test --workspace"}', status: 'active' } };
  const inTool = (await readForgeJobs(memoryFs({ [`${base}/job.json`]: JSON.stringify(manifest),
    [`${base}/progress.json`]: JSON.stringify({ ...quiet, lastAliveAt: at(later - 10_000) }) }), '/repo', later))[0];
  assert.equal(inTool?.status, 'running');
  assert.equal(inTool?.liveness?.state, 'in-tool');
  assert.equal(inTool?.liveness?.tool, 'cargo test --workspace');
  const dead = (await readForgeJobs(memoryFs({ [`${base}/job.json`]: JSON.stringify(manifest),
    [`${base}/progress.json`]: JSON.stringify({ ...quiet, lastAliveAt: at(later - 3 * 60_000) }) }), '/repo', later))[0];
  assert.equal(dead?.status, 'attention');
  assert.equal(dead?.liveness?.state, 'dead');
});

const teamMember = (id: string, state: string, lastEventAt: number) => ({ id, name: id, role: 'worker', model: null, modelLabel: null,
  task: null, state, activity: null, toolCount: 2, tokensOut: null, startedAt: null, lastEventAt, lastPost: null });
const teamFile = (members: unknown[]) => JSON.stringify({ schema: 1, source: 'agy-swarm', title: 'swarm', boardHead: 4, members, updatedAt: now });

test('canonical reads team.json into the job; team activity keeps a quiet coordinator active and swarm_wait reads waiting', async () => {
  const quiet = { ...manifest, startedAt: new Date(now - 60 * 60_000).toISOString(), updatedAt: new Date(now - 40 * 60_000).toISOString() };
  const files = {
    [`${base}/job.json`]: JSON.stringify(quiet),
    [`${base}/progress.json`]: JSON.stringify({ lastEventAt: quiet.updatedAt, lastAliveAt: new Date(now - 5_000).toISOString() }),
    [`${base}/team.json`]: teamFile([teamMember('a', 'working', now - 30_000), teamMember('b', 'waiting', now - 1_000), { id: 'bad', state: 'lost' }]),
  };
  const job = (await readForgeJobs(memoryFs(files), '/repo', now))[0]!;
  assert.deepEqual(job.team?.members.map(m => m.id), ['a', 'b'], 'an invalid member is dropped');
  assert.equal(job.liveness?.state, 'active');
  assert.equal(job.liveness?.silentForMs, 1_000, 'counts the newest member event across all states');
  assert.equal(job.status, 'running');
  assert.equal(job.lastEventAt, Date.parse(quiet.updatedAt), "members' times are not the worker's own");

  const waitingFiles = {
    [`${base}/job.json`]: JSON.stringify(quiet),
    [`${base}/progress.json`]: JSON.stringify({
      lastEventAt: quiet.updatedAt, lastAliveAt: new Date(now - 5_000).toISOString(),
      lastActivity: { stepIndex: 3, tool: 'swarm_wait', input: '{"since":1}', status: 'done' },
    }),
    [`${base}/team.json`]: JSON.stringify({
      schema: 1, source: 'agy-swarm', title: 'swarm', boardHead: 4, boardUpdatedAt: now - 18 * 60_000,
      members: [{ ...teamMember('reviewer', 'working', now - 18 * 60_000), model: 'gemini-4-carbon-high', modelLabel: 'Gemini 4 Carbon (High)' }],
      updatedAt: now,
    }),
  };
  const waitingJob = (await readForgeJobs(memoryFs(waitingFiles), '/repo', now))[0]!;
  assert.equal(waitingJob.team?.boardUpdatedAt, now - 18 * 60_000);
  assert.equal(waitingJob.liveness?.state, 'waiting');
  assert.equal(waitingJob.liveness?.waitingOn, 'reviewer (Gemini 4 Carbon)');
  assert.equal(waitingJob.status, 'running', 'waiting on a working team is running, not attention');
  assert.equal('wokeAt' in waitingJob.team!.members[0]!, false, 'wokeAt is omitted when absent');

  const wokeFiles = {
    [`${base}/job.json`]: JSON.stringify(quiet),
    [`${base}/progress.json`]: JSON.stringify({ lastEventAt: quiet.updatedAt, lastAliveAt: new Date(now - 5_000).toISOString() }),
    [`${base}/team.json`]: JSON.stringify({
      schema: 1, source: 'agy-swarm', title: 'swarm', boardHead: 4,
      members: [
        { ...teamMember('a', 'working', now - 30 * 60_000), wokeAt: now - 2_000 },
        { ...teamMember('b', 'waiting', now - 30 * 60_000), wokeAt: null },
      ],
      updatedAt: now,
    }),
  };
  const wokeJob = (await readForgeJobs(memoryFs(wokeFiles), '/repo', now))[0]!;
  assert.equal(wokeJob.team?.members[0]?.wokeAt, now - 2_000);
  assert.equal('wokeAt' in wokeJob.team!.members[1]!, false, 'wokeAt is omitted when null');
});

test('canonical settles the team: working reads stopped once the run ended or for a member idle since the turn began', async () => {
  const members = [teamMember('a', 'working', now - 30_000), teamMember('b', 'working', now - 100), teamMember('c', 'waiting', now - 30_000)];
  const read = async (m: Record<string, unknown>) => (await readForgeJobs(memoryFs({
    [`${base}/job.json`]: JSON.stringify(m), [`${base}/team.json`]: teamFile(members) }), '/repo', now))[0]!;
  const finished = await read({ ...manifest, status: 'succeeded', finishedAt: new Date(now).toISOString() });
  assert.deepEqual(finished.team?.members.map(m => m.state), ['stopped', 'stopped', 'waiting']);
  const live = await read(manifest);
  assert.deepEqual(live.team?.members.map(m => m.state), ['stopped', 'working', 'waiting'], 'a turn started at now-1s: a, last seen 30s ago, is from an earlier run');
  assert.equal(live.liveness?.silentForMs, 0);
  const stoppedOnly = await read({ ...manifest, updatedAt: new Date(now - 40 * 60_000).toISOString() });
  assert.equal(stoppedOnly.liveness?.silentForMs, 100, 'only the member still working counts as the coordinator\'s activity');
});

test('canonical drops an absent, invalid or unreadable team.json without failing the job', async () => {
  for (const team of [undefined, '{not json', JSON.stringify({ schema: 2, source: 'agy-swarm', members: [teamMember('a', 'working', now)] }),
    JSON.stringify({ schema: 1, source: 'agy-swarm', members: [] })]) {
    const jobs = await readForgeJobs(memoryFs({
      [`${base}/job.json`]: JSON.stringify(manifest),
      ...(team === undefined ? {} : { [`${base}/team.json`]: team }),
    }), '/repo', now);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.team, undefined);
  }
});

test('readMemberView reads a member file by its sanitized name and rejects bad, mismatched or escaping ids', async () => {
  const good = { schema: 1, id: 'agent/1', name: 'Ann', brief: 'look', report: null,
    timeline: [{ sequence: 0, kind: 'assistant', at: 'x', text: 'hi' }, { sequence: 1, kind: 'bogus' }], truncated: false };
  const fs = memoryFs({
    [`${base}/members/agent_1.json`]: JSON.stringify(good),
    [`${base}/members/old.json`]: JSON.stringify({ ...good, id: 'old', schema: 2 }),
    [`${base}/members/__secret.json`]: JSON.stringify({ ...good, id: '../secret' }),
    ['/repo/.agent-smith/jobs/secret.json']: JSON.stringify({ ...good, id: '../../secret' }),
  });
  const view = await readMemberView(fs, '/repo', 'job-a', 'agent/1');
  assert.equal(view?.name, 'Ann');
  assert.equal(view?.timeline.length, 1, 'an invalid timeline event is dropped');
  assert.equal(await readMemberView(fs, '/repo', 'job-a', 'agent_1'), null, 'the file names another member');
  assert.equal(await readMemberView(fs, '/repo', 'job-a', 'old'), null, 'unknown schema');
  assert.equal(await readMemberView(fs, '/repo', 'job-a', 'missing'), null);
  assert.equal(await readMemberView(fs, '/repo', 'job-a', '../../secret'), null, 'never leaves the members dir');
  assert.equal((await readMemberView(fs, '/repo', 'job-a', '../secret'))?.id, '../secret', 'a hostile id maps inside it');
  assert.equal(await readMemberView(fs, '/repo', '../job-a', 'agent/1'), null, 'a bad job id is null, not a throw');
  assert.equal(await readMemberView(fs, '/repo', 'job-a', ''), null);
});
