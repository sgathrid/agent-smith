import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import type { JobResult, ModelCatalog, Provider, SpawnSpec } from '../../providers/types.ts';
import { buildArgv as buildCodexArgv, sandboxPlan as codexSandboxPlan } from '../../providers/codex.ts';
import { slimAck } from '../../surfaces/channel/src/tools.ts';
import { buildBrief } from '../brief.ts';
import { MODE_PRESETS } from '../modes.ts';
import { ForgeService } from '../service.ts';
import { scaled, waitFor } from '../testing/time.ts';
import { controlledProvider, withDefaultProvider } from '../testing/steer-harness.ts';

interface Fake {
  provider: Provider;
  specs: SpawnSpec[];
}

function fakeProvider(name: string, withSandbox = true): Fake {
  const specs: SpawnSpec[] = [];
  const result = { status: 'SUCCESS', exitCode: 0, text: 'ok' } as unknown as JobResult;
  const provider = {
    name,
    ...(name === 'kimi' ? { defaultUnrestricted: 'always' as const } : name === 'agy' ? { defaultUnrestricted: true } : {}),
    spawn: async (spec: SpawnSpec) => {
      specs.push(spec);
      return { cancel() {}, onEvent: () => () => {}, waitForResult: async () => result };
    },
    ...(withSandbox
      ? {
          describeSandbox: (s: { unrestricted: boolean; readOnly?: boolean; artifactPath?: string }) => ({
            sandbox: `fake ${s.readOnly ? 'ro' : 'rw'}${s.artifactPath === undefined ? '' : `+${s.artifactPath}`}`,
            flags: s.readOnly ? ['--ro'] : [],
            readOnlyEnforced: s.readOnly === true,
          }),
        }
      : {}),
  } as unknown as Provider;
  return { provider, specs };
}

function catalog(over: Partial<ModelCatalog> = {}): ModelCatalog {
  return {
    provider: 'fake',
    models: [
      { id: 'm1', label: 'M1', efforts: ['low', 'high'] },
      { id: 'm2', label: 'M2', efforts: [] },
    ],
    defaultSource: 'unknown',
    source: 'live',
    stale: false,
    verified: true,
    ...over,
  };
}

function svc(
  fake: Fake,
  cat?: ModelCatalog | (() => Promise<ModelCatalog[]>),
  harnessDefaults: (provider: string) => { model?: string } = () => ({}),
) {
  const repo = mkdtempSync(path.join(tmpdir(), 'agent-smith-policy-'));
  const service = withDefaultProvider(new ForgeService({
    repo,
    flushMs: 1,
    providerSource: () => fake.provider,
    catalogSource: typeof cat === 'function' ? cat : async () => (cat === undefined ? [] : [cat]),
    harnessDefaults,
  }), fake.provider.name);
  return { service, repo };
}

test('closed mode: blank and unknown modes throw a teaching error', async () => {
  const { service } = svc(fakeProvider('fake'));
  for (const mode of ['', 'task', 'banana']) {
    await assert.rejects(service.spawnJob({ mode, prompt: 'x' }), (e: Error) => {
      assert.match(e.message, /Valid modes/);
      assert.ok(e.message.includes(MODE_PRESETS.review.description));
      return true;
    });
  }
});

test('protocol preparation persists after anchor and before worker launch; failure prevents execution', async () => {
  const f = fakeProvider('fake');
  const { service, repo } = svc(f);
  let preparedId = '';
  await assert.rejects(service.spawnJob({ mode: 'review', prompt: 'x', onPrepared(jobId) {
    preparedId = jobId;
    assert.equal(f.specs.length, 0);
    const anchor = JSON.parse(readFileSync(path.join(repo, '.agent-smith/jobs', jobId, 'job.json'), 'utf8'));
    assert.equal(anchor.jobId, jobId);
    throw new Error('task store unavailable');
  } }), /task store unavailable/);
  assert.equal(f.specs.length, 0);
  assert.equal((await service.detail(preparedId)).status, 'failed');
});

test('pipeline stages and resumes keep arbitrary modes, with no preset', async () => {
  const f = fakeProvider('fake');
  const { service } = svc(f);
  const a = await service.spawnJob({ mode: 'custom-stage', prompt: 'p', pipeline: 'pl', stage: 's' });
  assert.equal(a.preambleApplied, true);
  assert.ok(f.specs[0]!.prompt.endsWith('\n\np'));
  assert.match(f.specs[0]!.prompt, /orchestrating agent/);
  for (const preset of Object.values(MODE_PRESETS)) assert.equal(f.specs[0]!.prompt.includes(preset.guidance), false);
  assert.equal(f.specs[0]!.readOnly, undefined);
  const b = await service.spawnJob({ mode: 'task', prompt: 'p', conversation: 'c1', name: 'n2' });
  assert.equal(b.preambleApplied, false);
  assert.equal(f.specs[1]!.prompt, 'p');
});

test('the brief is prepended to the provider prompt, stored apart from it, and not doubled', async () => {
  const f = fakeProvider('fake');
  const { service, repo } = svc(f);
  const ack = await service.spawnJob({ mode: 'review', prompt: 'look at it' });
  assert.equal(ack.preambleApplied, true);
  const brief = buildBrief({ mode: 'review', preset: MODE_PRESETS.review, cwd: repo });
  await waitFor(() => f.specs.length === 1);
  assert.equal(f.specs[0]!.prompt, `${brief}\n\nlook at it`);
  const manifest = JSON.parse(readFileSync(path.join(ack.dir, 'job.json'), 'utf8'));
  assert.equal(manifest.preambleApplied, true);
  assert.equal(manifest.promptChars, 'look at it'.length);
  const view = JSON.parse(readFileSync(path.join(ack.dir, 'view.json'), 'utf8'));
  assert.equal(view.preamble, brief);
  assert.equal(`${view.preamble}\n\n${view.prompt}`, f.specs[0]!.prompt);
  const again = await service.spawnJob({ mode: 'review', name: 'again', prompt: `${brief}\n\nmore` });
  assert.equal(f.specs[1]!.prompt, `${brief}\n\nmore`);
  const againView = JSON.parse(readFileSync(path.join(again.dir, 'view.json'), 'utf8'));
  assert.equal(againView.preamble, null, 'nothing was prepended, so the pane shows nothing as prepended');
});

test('the brief names the workspace, context and checks when given', async () => {
  const f = fakeProvider('fake');
  const { service } = svc(f);
  const cwd = mkdtempSync(path.join(tmpdir(), 'agent-smith-brief-'));
  await service.spawnJob({
    mode: 'implement',
    prompt: 'add the flag',
    cwd,
    context: 'The release script needs it on Friday.',
    checks: [
      { name: 'tests', command: 'npm test' },
      { name: 'lint', command: 'npm run lint', cwd: 'pkg', blocking: false },
    ],
  });
  await waitFor(() => f.specs.length === 1);
  const sent = f.specs[0]!.prompt;
  assert.match(sent, /orchestrating agent/);
  assert.ok(sent.includes(`Workspace: ${cwd}.`));
  assert.ok(sent.includes('Context: The release script needs it on Friday.'));
  assert.ok(sent.includes('These checks run automatically after you finish and decide acceptance:'));
  assert.ok(sent.includes('- tests: `npm test`'));
  assert.ok(sent.includes('for information only:\n- lint: `npm run lint` (in pkg)'), 'a non-blocking check is not presented as the bar');
  assert.ok(sent.includes("Don't run the slow ones yourself; while iterating, run only the tests your change touches."));
  assert.ok(sent.includes(MODE_PRESETS.implement.guidance));
  assert.match(sent, /Only claim what you can point to/);
  assert.ok(sent.endsWith('\n\nadd the flag'));
});

test('the brief leaves out context and checks when absent', async () => {
  const f = fakeProvider('fake');
  const { service } = svc(f);
  await service.spawnJob({ mode: 'verify', prompt: 'run it' });
  await waitFor(() => f.specs.length === 1);
  const sent = f.specs[0]!.prompt;
  assert.doesNotMatch(sent, /Context:/);
  assert.doesNotMatch(sent, /decide acceptance/);
  assert.doesNotMatch(sent, /for information only/);
  assert.ok(sent.includes(MODE_PRESETS.verify.guidance));
});

test('a resume does not repeat the brief; it carries only context and checks it is given', async () => {
  const f = fakeProvider('fake');
  const { service } = svc(f);
  const plain = await service.spawnJob({ mode: 'review', prompt: 'and now?', conversation: 'c1', name: 'r1' });
  assert.equal(f.specs[0]!.prompt, 'and now?');
  assert.equal(plain.preambleApplied, false);
  await service.spawnJob({
    mode: 'review', prompt: 'look again', conversation: 'c2', name: 'r2',
    context: 'The fix landed.', checks: [{ name: 'tests', command: 'npm test' }],
  });
  const sent = f.specs[1]!.prompt;
  assert.ok(sent.startsWith('Context: The fix landed.\n'));
  assert.ok(sent.includes('- tests: `npm test`'));
  assert.doesNotMatch(sent, /orchestrating agent|Workspace:/);
  assert.equal(sent.includes(MODE_PRESETS.review.guidance), false);
});

test('a pipeline stage brief leaves the workspace line to the stage prompt', async () => {
  const f = fakeProvider('fake');
  const { service } = svc(f);
  await service.spawnJob({ mode: 'review', prompt: 'p', pipeline: 'pl', stage: 'review' });
  assert.doesNotMatch(f.specs[0]!.prompt, /Workspace:/);
  assert.ok(f.specs[0]!.prompt.includes(MODE_PRESETS.review.guidance));
});

test('workspace, checks, and closing lines vary by mode as specified', () => {
  const checks = [{ name: 'unit', command: 'npm test' }];
  const skipSuites = "Don't run the slow ones yourself; while iterating, run only the tests your change touches.";
  const impl = buildBrief({ mode: 'implement', preset: MODE_PRESETS.implement, cwd: '/w', checks });
  assert.ok(impl.includes('Workspace: /w. Make changes only inside it; edits elsewhere go unreviewed.'));
  assert.ok(impl.includes('These checks run automatically after you finish and decide acceptance:'));
  assert.ok(impl.includes(skipSuites));
  assert.ok(impl.includes('Start your report with `Status: DONE`, `Status: DONE_WITH_CONCERNS` or `Status: BLOCKED`.'));

  const stage = buildBrief({ mode: 'security-audit', cwd: '/w', checks, pipelineStage: true });
  assert.equal(stage.includes(skipSuites), false, 'a pipeline stage outside implement is not told to iterate on tests');

  const implNoChecks = buildBrief({ mode: 'implement', preset: MODE_PRESETS.implement, cwd: '/w' });
  assert.equal(implNoChecks.includes(skipSuites), false, 'no iteration note when no checks are attached');

  const rev = buildBrief({ mode: 'review', preset: MODE_PRESETS.review, cwd: '/w', checks });
  assert.ok(rev.includes('\nWorkspace: /w.\n'));
  assert.equal(rev.includes('Make changes only inside it'), false);
  assert.ok(rev.includes('These run after you finish; report their result if you run them:'));
  assert.equal(rev.includes(skipSuites), false);

  const mod = buildBrief({ mode: 'moderate', preset: MODE_PRESETS.moderate, cwd: '/w', checks });
  assert.ok(mod.includes('\nWorkspace: /w.\n'));
  assert.equal(mod.includes('Make changes only inside it'), false);
  assert.ok(mod.includes('These run after you finish; report their result if you run them:'));
  assert.equal(mod.includes(skipSuites), false);

  const ver = buildBrief({ mode: 'verify', preset: MODE_PRESETS.verify, cwd: '/w', checks });
  assert.ok(ver.includes('Workspace: /w. Make changes only inside it; edits elsewhere go unreviewed.'));
  assert.ok(ver.includes('These run after you finish; report their result if you run them:'));
  assert.equal(ver.includes(skipSuites), false);
});

test('already-dirty files line is capped at 20, omitted on resume/pipeline, and added before provider spawn', async () => {
  const many = Array.from({ length: 23 }, (_, i) => `f${String(i + 1).padStart(2, '0')}.ts`);
  const syncBrief = buildBrief({ mode: 'implement', preset: MODE_PRESETS.implement, cwd: '/w', dirtyFiles: many });
  assert.ok(syncBrief.includes(
    `Already modified before you started; not yours, leave them unless the task says otherwise: ${many.slice(0, 20).join(', ')}, and 3 more`,
  ));
  assert.equal(
    buildBrief({ mode: 'implement', preset: MODE_PRESETS.implement, cwd: '/w', dirtyFiles: many, resuming: true }),
    '',
  );
  assert.equal(
    buildBrief({ mode: 'implement', preset: MODE_PRESETS.implement, cwd: '/w', dirtyFiles: many, pipelineStage: true }).includes('Already modified'),
    false,
  );

  const f = fakeProvider('fake');
  const { service, repo } = svc(f);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  writeFileSync(path.join(repo, 'tracked.ts'), 'export const a = 1;\n');
  execFileSync('git', ['add', 'tracked.ts'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  writeFileSync(path.join(repo, 'tracked.ts'), 'export const a = 2;\n');
  writeFileSync(path.join(repo, 'untracked.ts'), 'export const b = 1;\n');

  const ack = await service.spawnJob({ mode: 'implement', prompt: 'do the task' });
  await waitFor(() => f.specs.length === 1);
  const sent = f.specs[0]!.prompt;
  assert.ok(sent.includes('Already modified before you started; not yours, leave them unless the task says otherwise: tracked.ts, untracked.ts'));
  const view = JSON.parse(readFileSync(path.join(ack.dir, 'view.json'), 'utf8')) as { preamble: string | null; prompt: string };
  assert.equal(`${view.preamble}\n\n${view.prompt}`, sent);

  const f2 = fakeProvider('fake');
  const service2 = withDefaultProvider(new ForgeService({ repo, flushMs: 5, providerSource: () => f2.provider, catalogSource: async () => [] }));
  const { ack: cancelAck, done: cancelDone } = await service2.spawnTracked({ mode: 'implement', name: 'cancel-during-baseline', prompt: 'do not run' });
  const cancelRes = service2.cancel(cancelAck.jobId);
  assert.equal(cancelRes.requested, true);
  assert.equal(cancelRes.signalled, false);
  const canceledManifest = await cancelDone;
  assert.equal(canceledManifest.status, 'canceled');
  assert.equal(f2.specs.length, 0);
});

test('a read-only stage hands its artifact path to the sandbox describer and the provider; others do not', async () => {
  const f = fakeProvider('fake');
  const { service } = svc(f);
  const ack = await service.spawnJob({ mode: 'review', prompt: 'x', pipeline: 'pl', stage: 'review', artifactPath: '/a/review/result.md' });
  await waitFor(() => f.specs.length === 1);
  assert.equal(f.specs[0]!.artifactPath, '/a/review/result.md');
  assert.equal(ack.sandbox, 'fake ro+/a/review/result.md');
  await service.spawnJob({ mode: 'review', name: 'solo', prompt: 'x' });
  await waitFor(() => f.specs.length === 2);
  assert.equal('artifactPath' in f.specs[1]!, false);
  await service.spawnJob({ mode: 'implement', name: 'rw', prompt: 'x', artifactPath: '/a/implement/result.md' });
  await waitFor(() => f.specs.length === 3);
  assert.equal('artifactPath' in f.specs[2]!, false, 'a writable stage needs no special allowance');
  await service.spawnJob({ mode: 'review', name: 'open', prompt: 'x', unrestricted: true, artifactPath: '/a/r.md' });
  await waitFor(() => f.specs.length === 4);
  assert.equal('artifactPath' in f.specs[3]!, false);
});

test('read-only comes from the preset and the sandbox is echoed in ack and manifest', async () => {
  const f = fakeProvider('fake');
  const { service } = svc(f);
  const ack = await service.spawnJob({ mode: 'review', prompt: 'x' });
  await waitFor(() => f.specs.length === 1);
  assert.equal(f.specs[0]!.readOnly, true);
  assert.equal(ack.readOnlyRequested, true);
  assert.equal(ack.readOnlyEnforced, true);
  assert.equal(ack.sandbox, 'fake ro');
  assert.deepEqual(ack.sandboxFlags, ['--ro']);
  const m = JSON.parse(readFileSync(path.join(ack.dir, 'job.json'), 'utf8'));
  assert.equal(m.sandbox, 'fake ro');
  assert.equal(m.readOnlyEnforced, true);

  const open = await service.spawnJob({ mode: 'review', name: 'u', prompt: 'x', unrestricted: true });
  await waitFor(() => f.specs.length === 2);
  assert.equal(open.readOnlyRequested, false);
  assert.notEqual(f.specs[1]!.readOnly, true);

  const impl = await service.spawnJob({ mode: 'implement', name: 'i', prompt: 'x' });
  assert.equal(impl.readOnlyRequested, false);
});

test('provider without describeSandbox reports sandbox unknown', async () => {
  const { service } = svc(fakeProvider('fake', false));
  const ack = await service.spawnJob({ mode: 'review', prompt: 'x' });
  assert.equal(ack.sandbox, 'unknown');
  assert.equal(ack.readOnlyEnforced, false);
  assert.equal(ack.readOnlyRequested, true);
});

test('model recording: requested, harness-config, unknown', async () => {
  const f = fakeProvider('fake');
  const req = await svc(f, catalog()).service.spawnJob({ mode: 'implement', prompt: 'x', model: 'm1' });
  assert.equal(req.modelRequested, 'm1');
  assert.equal(req.modelResolved, 'm1');
  assert.equal(req.modelSource, 'requested');
  const m = JSON.parse(readFileSync(path.join(req.dir, 'job.json'), 'utf8'));
  assert.equal(m.model, 'm1');
  assert.equal(m.modelSource, 'requested');

  const cfg = await svc(f, catalog(), () => ({ model: 'm2' })).service.spawnJob({ mode: 'implement', prompt: 'x' });
  assert.equal(cfg.modelRequested, null);
  assert.equal(cfg.modelResolved, 'm2');
  assert.equal(cfg.modelSource, 'harness-config');

  const unk = await svc(f, catalog()).service.spawnJob({ mode: 'implement', prompt: 'x' });
  assert.equal(unk.modelResolved, null);
  assert.equal(unk.modelSource, 'unknown');
});

test('catalog validation: fresh catalog rejects unknown model and bad effort', async () => {
  const { service } = svc(fakeProvider('fake'), catalog());
  await assert.rejects(
    service.spawnJob({ mode: 'implement', prompt: 'x', model: 'nope' }),
    (e: Error) => /m1, m2/.test(e.message),
  );
  await assert.rejects(
    service.spawnJob({ mode: 'implement', prompt: 'x', model: 'm1', effort: 'ultra' }),
    (e: Error) => /Valid efforts: low, high/.test(e.message),
  );
  const ok = await service.spawnJob({ mode: 'implement', prompt: 'x', model: 'm1', effort: 'low' });
  assert.equal(ok.warnings, undefined);
  await service.spawnJob({ mode: 'implement', name: 'b', prompt: 'x', model: 'm2', effort: 'whatever' });
});

test('agy effort-suffixed ids match a base model', async () => {
  const f = fakeProvider('agy');
  const { service } = svc(f, catalog({ provider: 'agy' }));
  const ack = await service.spawnJob({ mode: 'review', prompt: 'x', model: 'm1-high' });
  assert.equal(ack.modelSource, 'requested');
  await assert.rejects(service.spawnJob({ mode: 'review', name: 'z', prompt: 'x', model: 'zzz-high' }), /unknown model/);
});

test('stale, empty, errored, unverified or throwing catalogs warn instead of rejecting', async () => {
  for (const cat of [
    catalog({ stale: true }),
    catalog({ models: [] }),
    catalog({ error: 'boom' }),
    catalog({ verified: false }),
  ]) {
    const { service } = svc(fakeProvider('fake'), cat);
    const ack = await service.spawnJob({ mode: 'implement', prompt: 'x', model: 'nope' });
    assert.equal(ack.warnings?.length, 1);
    assert.match(ack.warnings![0]!, /could not verify/);
  }
  const { service } = svc(fakeProvider('fake'), async () => {
    throw new Error('not implemented');
  });
  const ack = await service.spawnJob({ mode: 'implement', prompt: 'x', effort: 'high' });
  assert.equal(ack.warnings?.length, 1);
});

test('agy preflight warns when a command-running mode is restricted', async () => {
  const { service } = svc(fakeProvider('agy'));
  const warn = await service.spawnJob({ mode: 'implement', prompt: 'x', unrestricted: false });
  assert.ok(warn.warnings?.some((w) => /agy cannot prompt for permission headless/.test(w)));
  const quiet = await service.spawnJob({ mode: 'implement', name: 'q', prompt: 'x', unrestricted: true });
  assert.equal(quiet.warnings, undefined);
  const dflt = await service.spawnJob({ mode: 'implement', name: 'd', prompt: 'x' });
  assert.equal(dflt.unrestricted, true, 'agy defaults to unrestricted');
  const review = await service.spawnJob({ mode: 'review', name: 'r', prompt: 'x' });
  assert.equal(review.warnings, undefined);
});

test('kimi records the effective posture and warns when a caller asks for restricted', async () => {
  const { service } = svc(fakeProvider('kimi'));
  const dflt = await service.spawnJob({ mode: 'implement', prompt: 'x' });
  assert.equal(dflt.unrestricted, true, 'kimi print mode cannot prompt; default it on');
  assert.match(dflt.note ?? '', /auto policy \(cannot restrict\)/);
  assert.equal(dflt.warnings, undefined);

  const restricted = await service.spawnJob({ mode: 'implement', name: 'kimi-restricted', prompt: 'x', unrestricted: false });
  assert.equal(restricted.unrestricted, true, 'the record is the posture actually used, not the request');
  assert.match(restricted.note ?? '', /auto policy \(cannot restrict\)/);
  assert.ok(restricted.warnings?.some((w) => /kimi print mode force-sets the auto permission policy/.test(w)));
  const job = JSON.parse(readFileSync(path.join(restricted.dir, 'job.json'), 'utf8'));
  assert.equal(job.unrestricted, true, 'job.json must not claim a restriction that did not happen');

  const explicit = await service.spawnJob({ mode: 'implement', name: 'kimi-explicit', prompt: 'x', unrestricted: true });
  assert.equal(explicit.warnings, undefined);
});

test('a provider without per-run effort control records no effort and warns', async () => {
  const fake = fakeProvider('kimi');
  (fake.provider as Provider & { supportsEffort?: boolean }).supportsEffort = false;
  const { service } = svc(fake);
  const ack = await service.spawnJob({ mode: 'implement', prompt: 'x', effort: 'high' });
  assert.equal(ack.warnings?.find((w) => /has no per-run effort flag/.test(w)), 'kimi has no per-run effort flag; effort "high" was ignored.');
  const job = JSON.parse(readFileSync(path.join(ack.dir, 'job.json'), 'utf8'));
  assert.equal(job.effort, null, 'an effort that was not applied must not be recorded as if it was');
  assert.equal(fake.specs[0]?.effort, undefined, 'the adapter is not asked to honor an impossible knob');
});

test('resolveWorker takes a job id or a name, newest turn first, and refuses an ambiguous name', async () => {
  const fake = fakeProvider('fake');
  const now = new Date().toISOString();
  const finished = { ok: true, status: 'success', response: 'done', exitCode: 0, startedAt: now, finishedAt: now } as unknown as JobResult;
  fake.provider.spawn = async (spec: SpawnSpec) => ({
    cancel() {}, onEvent: () => () => {}, waitForResult: async () => ({ ...finished, jobId: spec.jobId, provider: 'fake' }),
  }) as never;
  const { service } = svc(fake);
  const { ack: first, done: firstDone } = await service.spawnTracked({ mode: 'review', prompt: 'x', name: 'solo' });
  await firstDone;
  assert.equal((await service.resolveWorker(first.jobId)).jobId, first.jobId);
  assert.equal((await service.resolveWorker('solo')).jobId, first.jobId);
  const { ack: second, done: secondDone } = await service.spawnTracked({ mode: 'review', prompt: 'x', name: 'solo', workerId: 'another-identity' });
  await secondDone;
  assert.notEqual(second.jobId, first.jobId);
  assert.equal((await service.resolveWorker('solo')).jobId, second.jobId);
  const other = new ForgeService({ repo: service.repo });
  await assert.rejects(other.resolveWorker('solo'), (e: Error) => {
    assert.equal(e.name, 'WorkerLookupError');
    assert.match(e.message, /matches 2 workers: solo \(\S+, finished \S+\), solo \(\S+, finished \S+\)/);
    assert.ok(e.message.includes(first.jobId) && e.message.includes(second.jobId));
    return true;
  });
  await assert.rejects(service.resolveWorker('nobody'), /No worker "nobody"\./);
  assert.throws(() => service.cancel('nobody'), /No worker "nobody"\./);
  await assert.rejects(service.detail('nobody'), /No worker "nobody"\./);
});

test('env reaches the provider spec; only the keys are written to disk and acked', async () => {
  const f = fakeProvider('fake');
  const { service, repo } = svc(f);
  const ack = await service.spawnJob({ mode: 'implement', prompt: 'x', provider: 'fake', env: { CARGO_TARGET_DIR: '/secret/target', TOKEN: 'hunter2' } });
  await waitFor(() => f.specs[0], { message: 'provider to receive the spec' });
  assert.deepEqual(f.specs[0]!.env, { CARGO_TARGET_DIR: '/secret/target', TOKEN: 'hunter2' });
  assert.deepEqual(ack.envKeys, ['CARGO_TARGET_DIR', 'TOKEN']);
  const dir = path.join(repo, '.agent-smith/jobs', ack.jobId);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'env-keys.json'), 'utf8')), ['CARGO_TARGET_DIR', 'TOKEN']);
  for (const file of readdirSync(dir)) {
    const text = readFileSync(path.join(dir, file), 'utf8');
    assert.ok(!text.includes('hunter2') && !text.includes('/secret/target'), `${file} must not hold env values`);
  }
  const none = await svc(fakeProvider('fake')).service.spawnJob({ mode: 'implement', prompt: 'x', provider: 'fake' });
  assert.equal(none.envKeys, undefined);
  await assert.rejects(service.spawnJob({ mode: 'implement', prompt: 'x', provider: 'fake', env: { 'a b': 'c' } }), /not a valid variable name/);
});

test('first spawn waits the cold catalog budget, later spawns the short one', async () => {
  const f = fakeProvider('fake');
  let calls = 0;
  const slow = async () => { calls++; await new Promise(r => setImmediate(r)); return [catalog()]; };
  const repo = mkdtempSync(path.join(tmpdir(), 'agent-smith-policy-'));
  const service = new ForgeService({ repo, flushMs: 1, providerSource: () => f.provider, catalogSource: slow, harnessDefaults: () => ({}), catalogWaitMs: { warm: 20, cold: scaled(30_000) } });
  const first = await service.spawnJob({ mode: 'implement', prompt: 'x', provider: 'fake', model: 'm1' });
  assert.equal(first.warnings, undefined, 'the cold wait outlasts the slow catalog');
  let release: (v: ReturnType<typeof catalog>[]) => void = () => {};
  const keepAlive = setInterval(() => {}, 1_000);
  const slower = new ForgeService({ repo, flushMs: 1, providerSource: () => f.provider, catalogSource: () => new Promise((r) => { release = r; }), harnessDefaults: () => ({}), catalogWaitMs: { warm: 20, cold: 20 } });
  const lost = await slower.spawnJob({ mode: 'implement', prompt: 'x', provider: 'fake', model: 'm1', name: 'other' });
  release([]); clearInterval(keepAlive);
  assert.match(lost.warnings?.[0] ?? '', /no catalog available/);
  assert.equal(calls, 1);
});

test('warmCatalogs discovers once in the background and a spawn joins it instead of a second discovery', async () => {
  const f = fakeProvider('fake');
  let calls = 0;
  const repo = mkdtempSync(path.join(tmpdir(), 'agent-smith-policy-'));
  const service = new ForgeService({ repo, flushMs: 1, providerSource: () => f.provider, catalogSource: async () => { calls++; await new Promise(r => setImmediate(r)); return [catalog()]; }, harnessDefaults: () => ({}), catalogWaitMs: { warm: 20, cold: scaled(30_000) } });
  service.warmCatalogs(); service.warmCatalogs();
  const ack = await service.spawnJob({ mode: 'implement', prompt: 'x', provider: 'fake', model: 'm1' });
  assert.equal(ack.warnings, undefined);
  assert.equal(calls, 1);
  const rejecting = new ForgeService({ repo, providerSource: () => f.provider, catalogSource: async () => { throw new Error('boom'); } });
  rejecting.warmCatalogs();
  await new Promise(r => setImmediate(r));
});

test('AGENT_SMITH_CODEX_SANDBOX=danger-full-access keeps unrestricted: false as the request and removing it restores restricted on follow_up', async () => {
  const prior = process.env['AGENT_SMITH_CODEX_SANDBOX'];
  process.env['AGENT_SMITH_CODEX_SANDBOX'] = 'danger-full-access';
  try {
    const ctrl = controlledProvider();
    const provider: Provider = {
      ...ctrl.provider,
      name: 'codex',
      describeSandbox: (s) => codexSandboxPlan(s),
    };
    const { service, repo } = svc({ provider, specs: [] });
    const turn1Ready = ctrl.nextTurn();
    const { ack, done } = await service.spawnTracked({ mode: 'implement', prompt: 'x', provider: 'codex', unrestricted: false });
    const turn1 = await turn1Ready;
    turn1.emit({ kind: 'started', at: new Date().toISOString(), conversationId: 't-1' });
    assert.equal(ack.unrestricted, false);
    assert.match(ack.sandbox, /danger-full-access/);
    assert.match(String(slimAck(ack).sandbox ?? ''), /danger-full-access/);
    const manifest = JSON.parse(readFileSync(path.join(repo, '.agent-smith/jobs', ack.jobId, 'job.json'), 'utf8')) as { unrestricted: boolean };
    assert.equal(manifest.unrestricted, false);

    delete process.env['AGENT_SMITH_CODEX_SANDBOX'];
    await service.followUp({ worker: ack.jobId, prompt: 'continue' });
    const turn2Ready = ctrl.nextTurn();
    turn1.finish({ status: 'success', response: 'ok' });
    const turn2 = await turn2Ready;
    assert.equal(turn2.spec.unrestricted, false);
    const argv2 = buildCodexArgv({ ...turn2.spec, conversation: 't-1' });
    assert.ok(!argv2.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(argv2.some((a) => a.includes('workspace-write')));
    turn2.finish({ status: 'success', response: 'ok 2' });
    const finalManifest = await done;
    const manifest2 = JSON.parse(readFileSync(path.join(repo, '.agent-smith/jobs', finalManifest.jobId, 'job.json'), 'utf8')) as { unrestricted: boolean };
    assert.equal(manifest2.unrestricted, false);
  } finally {
    if (prior === undefined) delete process.env['AGENT_SMITH_CODEX_SANDBOX'];
    else process.env['AGENT_SMITH_CODEX_SANDBOX'] = prior;
  }
});
