import {randomBytes,randomUUID,createHash}from'node:crypto';import {readFileSync,existsSync,mkdirSync,writeFileSync,createWriteStream,statSync,readdirSync,openSync,readSync,closeSync,fsyncSync,renameSync,unlinkSync,realpathSync,copyFileSync,constants as constants$1}from'node:fs';import path from'node:path';import {execFile,spawn}from'node:child_process';import readline,{createInterface}from'node:readline';import os from'node:os';import {access,constants,stat,open,readdir}from'node:fs/promises';const NETWORK_RE = /network issue|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|connection (?:reset|refused|closed|error)|temporarily unavailable/i;
const TIMEOUT_RE = /timed? ?out|exceeded the .*budget|\btimeout\b/i;
const AUTH_RE = /\b(?:unauthorized|unauthenticated)\b|authentication (?:failed|required)|invalid (?:api[ _-]?key|access token)|(?:access |auth |refresh )token (?:has )?expired|not (?:logged|signed) in|please (?:log|sign) in/i;
const BUSY_RE = /resource[_ ]exhausted(?!.*(?:insufficient|balance|credits|funds|billing|recharge|\b402\b))|no spare capacity|\b503\b|\bservice unavailable\b|\boverloaded\b|provider busy/i;
const RATE_LIMIT_RE = /\brate[ _-]?limit(?:ed|ing)?\b|too many requests|\b429\b/i;
const QUOTA_RE = /insufficient[_ ](?:quota|credits|balance)|insufficient.{0,20}funds|quota (?:exceeded|exhausted)|exceeded.{0,30}quota|credit balance.{0,30}(?:low|exhausted)|balance.{0,20}(?:low|exhausted|insufficient|depleted)|billing.{0,30}(?:limit|exhausted|suspended)|suspended.{0,40}(?:balance|billing|payment|credit|quota|unpaid)|please recharge|recharge (?:your )?(?:account|balance|credits)|out of credits|\b402\b|payment required/i;
const COMPATIBILITY_RE = /unknown (?:option|argument|flag)|unrecognized (?:option|argument|flag|subcommand)|unexpected argument|unsupported (?:option|flag)|invalid value.{0,80}(?:--model|--effort|reasoning_effort)|unknown model|does not support effort|bad flag or model/i;
const START_RE = /\bENOENT\b|spawn.{0,100}(?:not found|no such file)|couldn't start|could not start/i;
const ORPHAN_RE = /orphaned|supervisor process exited|server stopped/i;
const DENIED_RE = /^(?:denied\b)|(?:soft|auto)-denied|permission check failed|user denied permission|denied permission to/i;
const STEER_NOT_APPLIED_RE = /^\d+ queued (?:steers?|follow-ups?|messages?) (?:not (?:applied|sent)|discarded)\b/i;
const NO_OUTPUT_RE = /no usable output|empty response|\bno output\b/i;
const FAILURE_PATTERNS = [
    ['serverStopped', ORPHAN_RE],
    ['denied', DENIED_RE],
    ['notLoggedIn', AUTH_RE],
    ['providerBusy', BUSY_RE],
    ['outOfCredits', QUOTA_RE],
    ['rateLimited', RATE_LIMIT_RE],
    ['badFlagOrModel', COMPATIBILITY_RE],
    ['couldntStart', START_RE],
    ['noOutput', /^no output\b/i],
    ['timedOut', TIMEOUT_RE],
    ['networkError', NETWORK_RE],
    ['noOutput', NO_OUTPUT_RE],
];
function classifyFailure(text) {
    const t = (text ?? '').trim();
    if (t === '')
        return null;
    for (const [kind, re] of FAILURE_PATTERNS) {
        if (re.test(t))
            return kind;
    }
    return null;
}
const REASONS = {
    serverStopped: 'server stopped',
    noOutput: 'no output',
    timedOut: 'timed out',
    notLoggedIn: 'not logged in',
    providerBusy: 'provider busy',
    outOfCredits: 'out of credits',
    rateLimited: 'rate limited',
    badFlagOrModel: 'bad flag or model',
    couldntStart: "couldn't start",
    networkError: 'network error',
    crashed: 'crashed',
    setupFailed: 'setup failed',
    workerError: 'worker error',
};
function firstPlus(names) {
    const clean = [...new Set(names.map((n) => n.trim()).filter((n) => n !== ''))];
    if (clean.length === 0)
        return '';
    return clean.length === 1 ? clean[0] : `${clean[0]} +${clean.length - 1}`;
}
function deniedReason(names) {
    const list = firstPlus(names);
    return list === '' ? 'denied' : `denied ${list}`;
}
function checksReason(failed) {
    const list = firstPlus(failed);
    return list === '' ? 'checks failed' : `checks failed: ${list}`;
}
function exitReason(code) {
    return `exit ${code}`;
}
function reasonFromText(text) {
    const t = (text ?? '').trim();
    if (t === '')
        return REASONS.workerError;
    if (/^denied(?: [^\n·]+)?$/.test(t) && t.length <= 64)
        return t;
    const kind = classifyFailure(t);
    if (kind === 'denied') {
        const named = /\(([^()]{2,})\)/.exec(t)?.[1] ?? /\bdenied:? ([A-Za-z_][^·\n]*)/i.exec(t)?.[1] ?? '';
        return deniedReason(named.split(',').map((n) => n.replace(/\s*\+\d+$/, '')));
    }
    if (kind !== null)
        return REASONS[kind];
    if (/without (?:emitting )?a result|no result event|\bcrashed\b/i.test(t))
        return REASONS.crashed;
    if (/preparation failed|setup failed/i.test(t))
        return REASONS.setupFailed;
    if (/checks failed/i.test(t))
        return t.split('\n')[0].slice(0, 48);
    const exit = /\bexit(?:ed)?(?: with)?(?: code)? (\d+)\b/i.exec(t);
    if (exit)
        return exitReason(Number(exit[1]));
    if (t.length <= 32 && !t.includes('\n') && !t.includes(' — '))
        return t;
    return REASONS.workerError;
}
function noticeReason(failureReason, failureDetail) {
    const classified = reasonFromText(failureReason || failureDetail);
    if (classified !== REASONS.workerError)
        return classified;
    if (failureDetail) {
        const fromDetail = reasonFromText(failureDetail);
        if (fromDetail !== REASONS.workerError)
            return fromDetail;
        return failureDetail;
    }
    return classified;
}/**
 * hooks/turns.ts — one definition of "which turn is a worker's head" and "is a
 * worker idle", shared by forge (service), the channel (status, watch, notices)
 * and the mod (band, /forge, notices). Pure, structural, no imports: the mod
 * loader forbids imports outside the plugin, and forge/channel import from here.
 *
 * Vocabulary:
 * - A worker is one durable identity (workerId, name) with turns 1..n.
 * - supersededBy: set only when a steer CUT this turn short; the continuation
 *   stands in for it, so a jobId lookup follows supersededBy.
 * - followedBy: set when a follow-up turn started after this turn finished
 *   normally; this turn's result stands, so a jobId lookup does NOT follow it.
 */
/** 0.4.x / early-0.5 manifests wrote other kinds; map them on read. */
function normalizeContinuationKind(v) {
    if (v === 'follow-up' || v === 'steer-queue' || v === 'resume')
        return 'follow-up';
    if (v === 'steer' || v === 'steer-interrupt')
        return 'steer';
    return null;
}
const TERMINAL = new Set(['succeeded', 'failed', 'canceled', 'cancelled', 'unknown']);
const isTerminalStatus = (s) => TERMINAL.has(s);
function turnOf(t) {
    return typeof t.turn === 'number' && Number.isInteger(t.turn) && t.turn >= 1 ? t.turn : 1;
}
function timeOf(t) {
    for (const v of [t.startedAt, t.createdAt, t.updatedAt]) {
        if (typeof v === 'number' && Number.isFinite(v))
            return v;
        if (typeof v === 'string') {
            const ms = Date.parse(v);
            if (Number.isFinite(ms))
                return ms;
        }
    }
    return 0;
}
/**
 * Sort comparator, head first:
 * (1) not handed off (no supersededBy, no followedBy, no steer.head) first
 * (2) running before terminal
 * (3) higher turn
 * (4) newer start
 * (5) jobId, for a total order
 */
function compareTurnPriority(a, b) {
    const aOff = Boolean(a.supersededBy) || Boolean(a.followedBy) || a.hasSteerHead === true;
    const bOff = Boolean(b.supersededBy) || Boolean(b.followedBy) || b.hasSteerHead === true;
    if (aOff !== bOff)
        return aOff ? 1 : -1;
    const aRun = !isTerminalStatus(a.status);
    const bRun = !isTerminalStatus(b.status);
    if (aRun !== bRun)
        return aRun ? -1 : 1;
    const dt = turnOf(b) - turnOf(a);
    if (dt !== 0)
        return dt;
    const dm = timeOf(b) - timeOf(a);
    if (dm !== 0)
        return dm;
    return b.jobId.localeCompare(a.jobId);
}
/** The head turn of one worker's turns, or null for none. */
function pickHead(turns) {
    let head = null;
    for (const t of turns)
        if (head === null || compareTurnPriority(t, head) < 0)
            head = t;
    return head;
}
/**
 * THE idle rule. A worker is idle when its head turn is terminal, was not
 * handed off, has no acceptance checks running and no queued messages.
 * Notices fire on the transition to idle; status(name, wait_ms) waits for it.
 */
function isWorkerIdle(head) {
    if (head === null)
        return true;
    return isTerminalStatus(head.status)
        && !head.supersededBy && !head.followedBy && head.hasSteerHead !== true
        && head.acceptancePending !== true
        && !(typeof head.pendingMessages === 'number' && head.pendingMessages > 0);
}
const WORKERS_DIR = '.agent-smith/workers';
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
function workerIndexPath(repo, workerId) {
    if (!SAFE_ID.test(workerId) || workerId === '.' || workerId === '..')
        throw new Error('Invalid worker id');
    return repo.replace(/\/+$/, '') + '/' + WORKERS_DIR + '/' + workerId + '.json';
}
function parseWorkerIndex(raw) {
    if (raw === null || typeof raw !== 'object')
        return null;
    const r = raw;
    if (r['schema'] !== 1 || typeof r['workerId'] !== 'string' || typeof r['name'] !== 'string' || !Array.isArray(r['turns']))
        return null;
    const turns = r['turns'].filter((t) => typeof t === 'string' && SAFE_ID.test(t));
    return { schema: 1, workerId: r['workerId'], name: r['name'], turns, updatedAt: typeof r['updatedAt'] === 'string' ? r['updatedAt'] : '' };
}const JOBS_DIR_SEGMENTS = ['.agent-smith', 'jobs'];
const SCHEMA_VERSION = 1;
const PROGRESS_FLUSH_MS = 250;
const FILES = {
    job: 'job.json',
    progress: 'progress.json',
    view: 'view.json',
    events: 'events.jsonl',
    argv: 'argv.json',
    stderr: 'stderr.log',
    result: 'result.json',
    report: 'result.md',
    cancel: 'cancel',
    cancelSteer: 'cancel.steer',
    steer: 'steer.jsonl',
    steerHead: 'steer.head',
    checksSpec: 'checks-spec.json',
    request: 'request.json',
    ownerDone: 'owner.done',
    checksAbort: 'checks.abort',
    steerConsumed: 'steer.consumed',
    steerDiscard: 'steer.discard',
    /** Latest `Team` snapshot (atomic rewrite), present only when the worker has sub-agents. */
    team: 'team.json',
    /** Directory of `MemberView` files, `<memberId>.json`. */
    members: 'members',
    /** Latest `Plan` (atomic rewrite), present only when the worker's harness reported a task list. */
    plan: 'plan.json',
};
function senderOf(e) {
    return e.sender ?? (e.delivery === 'interrupt' ? 'steer' : 'follow_up');
}
const ID_MARKER = 'smith';
function isForgeStatus(v) {
    return v === 'running' || v === 'succeeded' || v === 'failed' || v === 'canceled';
}
function isTerminalForgeStatus(s) {
    return s === 'succeeded' || s === 'failed' || s === 'canceled';
}
function attributeChanged(files, toolInputs) {
    if (toolInputs === '')
        return { mine: [...files], other: [] };
    const mine = [];
    const other = [];
    for (const p of files) {
        const base = p.slice(p.lastIndexOf('/') + 1);
        (toolInputs.includes(p) || (base !== '' && toolInputs.includes(base)) ? mine : other).push(p);
    }
    return { mine, other };
}
const CHANGED_FILES_CAP = 200;
function isForgeStatePath(p) {
    return p === '.agent-smith' || p.startsWith('.agent-smith/');
}
function diffChangedFiles(baseline, nowDirty, modifiedBaseline = [], committed = []) {
    const was = new Set(baseline.dirty);
    const out = new Set();
    for (const p of nowDirty)
        if (!was.has(p))
            out.add(p);
    const now = new Set(nowDirty);
    for (const p of baseline.dirty)
        if (!now.has(p))
            out.add(p);
    for (const p of modifiedBaseline)
        out.add(p);
    for (const p of committed)
        out.add(p);
    const all = [...out].filter((p) => !isForgeStatePath(p)).sort();
    return { files: all.slice(0, CHANGED_FILES_CAP), truncated: all.length > CHANGED_FILES_CAP };
}
function withoutAnswer(view, answerKey) {
    if (answerKey === undefined)
        return view;
    return { ...view, timeline: (view.timeline ?? []).filter((e) => !(e.kind === 'assistant' && e.messageKey === answerKey)) };
}
function jobsDir(repo) {
    return path.join(repo, ...JOBS_DIR_SEGMENTS);
}
function jobDir(repo, jobId) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(jobId) || jobId === '.' || jobId === '..') {
        throw new Error(`invalid job id "${jobId}"`);
    }
    return path.join(jobsDir(repo), jobId);
}
function jobFile(repo, jobId, name) {
    return path.join(jobDir(repo, jobId), name);
}
function normalizeDenials(denials) {
    return (denials ?? []).map((d) => d.nonfatal === undefined && d.action === 'tool' ? { ...d, nonfatal: true } : d);
}
function readManifest(repo, jobId) {
    const manifest = JSON.parse(readFileSync(jobFile(repo, jobId, FILES.job), 'utf8'));
    if (!Array.isArray(manifest.deniedActions) || !manifest.deniedActions.some((d) => d.nonfatal === undefined && d.action === 'tool')) {
        return manifest;
    }
    return { ...manifest, deniedActions: normalizeDenials(manifest.deniedActions) };
}
function newJobId$1(mode) {
    const safeMode = mode.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120).replace(/-+$/g, '');
    const prefix = safeMode === '' ? 'job' : safeMode;
    return `${prefix}-${ID_MARKER}-${randomBytes(4).toString('hex')}`;
}
function newWorkerId() {
    return `w-${randomBytes(6).toString('hex')}`;
}
function taskTitle(prompt) {
    const first = prompt.split('\n').find((l) => l.trim().length > 0) ?? '';
    return first.replace(/^#\s*/, '').trim().slice(0, 200);
}
const MIN_USEFUL_CHARS = 1;
function looksEmpty(text) {
    if (text === null || text === undefined)
        return true;
    return text.trim().length < MIN_USEFUL_CHARS;
}
const CWD_GONE_REASON = 'working directory gone; nothing could be verified';
const FAILED_EARLY_MS = 20_000;
function isWritingMode(mode) {
    return mode === 'implement' || mode === 'verify';
}
function cwdFacts(cwd, mode, edited = false) {
    return { cwdMissing: typeof cwd === 'string' && cwd !== '' && !existsSync(cwd), writing: isWritingMode(mode) || edited };
}
function denialNames(denials) {
    return denials
        .map((x) => x.displayName ?? x.action)
        .filter((n) => typeof n === 'string' && n.length > 0);
}
function deniedNames(denials) {
    const names = [...new Set(denialNames(denials))];
    if (names.length === 0)
        return '';
    return names.length === 1 ? names[0] : `${names[0]} +${names.length - 1}`;
}
function elide(text, max) {
    if (text.length <= max)
        return text;
    const head = Math.floor(max / 3);
    return `${text.slice(0, head)} … ${text.slice(text.length - (max - head - 3))}`;
}
function failureFields(verdict, result, maxError = 1_200) {
    const adapterError = (result.error ?? '').trim();
    const error = adapterError !== '' ? elide(adapterError, maxError) : verdict.reason;
    if (verdict.status !== 'failed')
        return { error, reason: null };
    const denials = result.deniedActions ?? [];
    let reason;
    if (result.status === 'timeout')
        reason = REASONS.timedOut;
    else if (result.status === 'cancelled')
        reason = 'canceled';
    else if (denials.length > 0 && (result.status === 'denied' || (verdict.reason !== null && DENIED_RE.test(verdict.reason)))) {
        reason = deniedReason(denialNames(denials));
    }
    else if (verdict.reason === REASONS.noOutput)
        reason = REASONS.noOutput;
    else if (verdict.reason === CWD_GONE_REASON && adapterError === '')
        reason = 'working directory gone';
    else
        reason = reasonFromText(adapterError !== '' ? adapterError : verdict.reason);
    return { error, reason };
}
function deriveStatus(d) {
    const terminal = d.alreadyTerminal ?? null;
    if (terminal === 'canceled')
        return { status: 'canceled', suspicious: false, reason: 'canceled' };
    if (terminal === 'succeeded')
        return { status: 'succeeded', suspicious: false, reason: null };
    if (terminal === 'failed') {
        return { status: 'failed', suspicious: false, reason: REASONS.workerError };
    }
    if (d.ok === null || d.ok === undefined) {
        return { status: 'running', suspicious: false, reason: null };
    }
    const denials = d.deniedActions ?? [];
    if (d.ok === false) {
        if (d.jobStatus === 'timeout')
            return { status: 'failed', suspicious: false, reason: REASONS.timedOut };
        if (d.jobStatus === 'cancelled')
            return { status: 'failed', suspicious: false, reason: 'canceled' };
        if (d.jobStatus === 'denied') {
            return { status: 'failed', suspicious: true, reason: denials.length > 0 ? deniedReason(denialNames(denials)) : REASONS.workerError };
        }
        return { status: 'failed', suspicious: false, reason: REASONS.workerError };
    }
    const nonfatalOnly = denials.length > 0 && !looksEmpty(d.report) && denials.every((x) => x.nonfatal === true);
    if (denials.length > 0 && !nonfatalOnly) {
        return { status: 'failed', suspicious: true, reason: deniedReason(denialNames(denials)) };
    }
    if (d.cwdMissing === true && d.writing === true) {
        return { status: 'failed', suspicious: true, reason: CWD_GONE_REASON };
    }
    if (nonfatalOnly) {
        return {
            status: 'succeeded',
            suspicious: false,
            reason: null,
            note: `${denials.length} ${denials.length === 1 ? 'call' : 'calls'} denied` + (deniedNames(denials) === '' ? '' : `: ${deniedNames(denials)}`),
        };
    }
    if (looksEmpty(d.report)) {
        return {
            status: 'failed',
            suspicious: true,
            reason: REASONS.noOutput,
        };
    }
    return { status: 'succeeded', suspicious: false, reason: null };
}
function shouldFlush(lastFlushMs, nowMs, minMs = PROGRESS_FLUSH_MS) {
    return nowMs - lastFlushMs >= minMs;
}
const DEFAULT_TIMEOUT_MS = 45 * 60_000;
const LEGACY_ORPHAN_AFTER_MS = 2 * DEFAULT_TIMEOUT_MS;
const ORPHAN_REASON = REASONS.serverStopped;
const CANCEL_ORPHAN_REASON = 'canceled; server stopped before confirming';
/** `kill(pid, 0)`: ESRCH means gone; EPERM means it exists but is not ours. */
function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err.code === 'EPERM';
    }
}
function validOwnerPid(m) {
    const pid = m.ownerPid;
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : null;
}
function ownerAlive(m) {
    const pid = validOwnerPid(m);
    return pid !== null && isPidAlive(pid);
}
function deriveOrphan(m, lastSeenMs, nowMs, alive = isPidAlive, cancelRequested = false) {
    if (m.status !== 'running')
        return null;
    const verdict = cancelRequested
        ? { status: 'canceled', suspicious: false, reason: CANCEL_ORPHAN_REASON }
        : { status: 'failed', suspicious: true, reason: ORPHAN_REASON };
    if (typeof m.ownerPid === 'number')
        return alive(m.ownerPid) ? null : verdict;
    const times = [lastSeenMs, m.createdAt === undefined ? null : Date.parse(m.createdAt)]
        .filter((t) => t !== null && Number.isFinite(t));
    if (times.length === 0)
        return null;
    const ref = Math.max(...times);
    return nowMs - ref > LEGACY_ORPHAN_AFTER_MS ? verdict : null;
}/**
 * pipeline/routing.ts — dynamic model/stage selection.
 *
 * Six rules, each backed by a measurement. If you change one of these, change
 * the comment that justifies it, or you are just guessing.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RULE 1 — DEFAULT EVERY STAGE TO THE CHEAPEST TIER.
 *
 * Measured on this user's own jobs: `high` effort cost **+50% wall clock and
 * 1.9x thinking tokens for ZERO accuracy gain** on an in-band task. Effort is
 * the one knob that reliably *spends* without returning anything. So `low` is
 * not a cautious default, it is the empirically correct starting point, and
 * spending effort has to be earned by a failure (RULE 2) rather than granted by
 * optimism.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RULE 2 — ESCALATE ON STALL SHAPES, NEVER ON THE FIRST ERROR.
 *
 * In a real 28-minute job, the first tool error appeared at **tool #34 of 484**
 * and that job **SUCCEEDED**. Agents that do long work error early and recover;
 * error count is therefore close to uncorrelated with failure, and any policy
 * that escalates on "an error happened" would have burned a stronger model on
 * the majority of *successful* jobs.
 *
 * What correlates with failure is a *shape*: the same failure signature
 * repeating, edits that churn with nothing ever verified, or a long run of
 * turns that change nothing. Those are patterns over an attempt, not moments.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RULE 3 — ESCALATE BY CONTINUING WITH CONTEXT, NOT BY RESTARTING.
 *
 * A restart discards the completed work, the explored dead ends, and every file
 * the worker already read, then re-pays for all of it. Resuming costs one call
 * and keeps the state that made the attempt worth escalating. See
 * `StageContinuation`. A restart is only correct when there is no transcript to
 * preserve.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RULE 4 — NO CONFIDENCE PREDICTION. NO DIFFICULTY CLASSIFIER.
 *
 * There is no reliable pre-hoc signal. Anything that claims to know a task's
 * difficulty *before* the work is done is guessing with extra steps, and a
 * guess that gates spend multiplies: mis-calibrate one way and every simple task
 * gets a frontier model, mis-calibrate the other way and the hard task never
 * escalates at all.
 *
 * The reliable signal only exists after the work is done, which is why this
 * module is *post-hoc by construction*: it consumes `Observation[]` from an
 * attempt that already ran. The consequence is deliberate — cheap models do the
 * cheap work and we pay for escalation exactly when the attempt actually went
 * sideways, rather than paying a tax on every job to insure against the ones
 * that would have been fine anyway.
 *
 * If someone asks for a `predictDifficulty(stage)` or a `confidence` field:
 * don't add it. Route on the artifact of the attempt instead.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RULE 5 — `moderate` IS A CROSS-FAMILY PROBE, AND IT IS NOT DEBATE.
 *
 * Generative agreement between same-family models is correlated: **60% agreement
 * when both models err** (ICML 2025, across 350+ models). Correlated errors mean
 * self-consistency is not verification — a model asked to check its own work
 * reproduces its own failure modes at a high rate, and the agreement looks like
 * confirmation. Only a different model *family* has a sufficiently independent
 * error distribution to make "did you miss this?" mean anything.
 *
 * That is also why `moderate` takes one opposing voice and does not vote: the
 * finding it replaces is that **debate underperforms plain self-consistency and
 * gets worse with more budget** (2406.06461, four budget-matched replications).
 * More models agreeing proves less and costs more. One different-family probe,
 * applied to a written artifact, is the honest version.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * RULE 6 — EVERY STAGE IS ALLOWED TO STAY CHEAP.
 *
 * A stage with no stall signal never escalates. The common case must be cheap;
 * if routing spends by default, RULE 1 is dead.
 * ─────────────────────────────────────────────────────────────────────────────
 */
/* -------------------------------------------------------------------------- */
/* Model families                                                              */
/* -------------------------------------------------------------------------- */
/**
 * Provider and model prefixes mapped to a model family.
 *
 * WHY THIS TABLE EXISTS: "different model" is not enough. Two models from the
 * same vendor share training data, post-training recipes and failure modes, so
 * their agreement is correlated (RULE 5). The unit that buys independence is the
 * family.
 *
 * It is a prefix table on purpose — deliberately shallow. An unrecognised model
 * gets family 'unknown', which makes `assertCrossFamily` fail loudly instead of
 * quietly granting independence that may not exist.
 */
const FAMILY_PREFIXES = [
    ['gpt', 'openai'],
    ['o1', 'openai'],
    ['o3', 'openai'],
    ['o4', 'openai'],
    ['codex', 'openai'],
    ['claude', 'anthropic'],
    ['sonnet', 'anthropic'],
    ['opus', 'anthropic'],
    ['haiku', 'anthropic'],
    ['gemini', 'google'],
    ['gemma', 'google'],
    // Kimi Code's managed aliases are Moonshot models. The provider-name fallback
    // stays 'unknown' because a kimi config can point at any OpenAI-compatible
    // vendor; only an id that names Moonshot itself claims the family.
    ['kimi-code/', 'moonshot'],
    ['moonshot-ai/', 'moonshot'],
    ['moonshot/', 'moonshot'],
    ['kimi-', 'moonshot'],
    ['k3', 'moonshot'],
    ['llama', 'meta'],
    ['qwen', 'alibaba'],
    ['deepseek', 'deepseek'],
    ['mistral', 'mistral'],
    ['grok', 'xai'],
];
/**
 * Provider-level fallback for models the prefix table does not know.
 * A provider's *vendor* is the best guess at its family.
 */
const PROVIDER_FAMILIES = {
    gemini: 'google',
    codex: 'openai',
    openai: 'openai',
    claude: 'anthropic',
    anthropic: 'anthropic',
    agy: 'unknown',
    opencode: 'unknown',
    // Config-dependent: [models] can name any vendor. Moonshot model ids are
    // resolved by the prefix table above.
    kimi: 'unknown',
};
/**
 * Family of a model id, or `'unknown'`.
 *
 * Unresolved ids stay 'unknown' on purpose. 'unknown' is not "no family", it is
 * "we do not know enough to claim independence", and the cross-family assertions
 * in this file treat it as a failure.
 */
function familyOf(id) {
    const lower = id.toLowerCase();
    for (const [prefix, family] of FAMILY_PREFIXES) {
        if (lower.startsWith(prefix))
            return family;
    }
    return PROVIDER_FAMILIES[lower] ?? 'unknown';
}
/** True when two ids are known to share a model family. */
function sameFamily(a, b) {
    const fa = familyOf(a);
    const fb = familyOf(b);
    // 'unknown' is never treated as independent from anything, including itself.
    return fa === 'unknown' || fb === 'unknown' || fa === fb;
}
const DEFAULT_STALL_POLICY = {
    repeatSignatureCount: 3,
    editChurnMinEdits: 8,
    noProgressTurns: 6,
    maxEscalations: 2,
    /**
     * RULE 2, as data. `first-error` is listed here so that any future code that
     * tries to escalate on it fails a test rather than shipping.
     */
    ignoredSignals: ['first-error', 'error-count', 'slow-start', 'self-doubt', 'looks-hard'],
};
/**
 * Reduce an error message to a comparable signature.
 *
 * Paths, line numbers, hex ids and quoted values change between occurrences of
 * the *same* failure, so comparing raw strings undercounts recurrence. We keep
 * the alphabetic words, drop the numbers, and truncate — the goal is "same
 * failure?" not "same message?".
 */
function normalizeSignature(message) {
    const words = message
        .toLowerCase()
        // Quoted spans and path-like runs vary between occurrences of the SAME
        // failure, so they are replaced wholesale rather than split into words.
        // Without this, "module './src/user/profile.ts'" and "module
        // './src/admin/settings.ts'" read as different failures and recurrence goes
        // uncounted — which is the one thing this function exists to detect.
        .replace(/'[^']*'/g, ' ')
        .replace(/"[^"]*"/g, ' ')
        .replace(/`[^`]*`/g, ' ')
        .replace(/[a-z0-9_./\\-]*[\\/][a-z0-9_./\\-]*/g, ' path ')
        .replace(/[0-9a-f]{8,}/g, '#')
        .replace(/\d+/g, '#')
        .split(/[^a-z]+/)
        .filter((w) => w.length > 2);
    return words.slice(0, 10).join(' ') || 'unknown';
}
function observationsOf(events) {
    let turns = 0;
    const errors = [];
    const edits = [];
    const verifications = [];
    for (const ev of events) {
        turns = Math.max(turns, ev.turn);
        if (ev.kind === 'error')
            errors.push(ev);
        else if (ev.kind === 'edit')
            edits.push(ev);
        else if (ev.kind === 'verification')
            verifications.push(ev);
    }
    return { errors, edits, verifications, turns };
}
/**
 * Decide whether an attempt stalled, and in what shape.
 *
 * Note the shape of the API: it takes an attempt that has already happened.
 * There is no variant of this function that runs before the work (RULE 4).
 */
function assessStall(events, policy = DEFAULT_STALL_POLICY) {
    if (events.length === 0) {
        // No structured events is not evidence of health. It is absence of evidence.
        return { shape: null, escalate: false, because: 'no observations reported', evidence: [] };
    }
    const { errors, edits, verifications, turns } = observationsOf(events);
    // 1. Same signature, repeatedly.
    const counts = new Map();
    for (const ev of errors) {
        const sig = normalizeSignature(ev.message ?? '');
        counts.set(sig, (counts.get(sig) ?? 0) + 1);
    }
    let worstSig = '';
    let worstCount = 0;
    for (const [sig, n] of counts) {
        if (n > worstCount) {
            worstSig = sig;
            worstCount = n;
        }
    }
    if (worstCount >= policy.repeatSignatureCount) {
        return {
            shape: 'repeat-signature',
            escalate: true,
            because: `same failure repeated ${worstCount}x: '${worstSig}'`,
            evidence: [
                `signature '${worstSig}' x${worstCount} (threshold ${policy.repeatSignatureCount})`,
                `total errors in attempt: ${errors.length}`,
                // The counter-evidence, recorded so the decision is auditable.
                `distinct signatures: ${counts.size} — repetition, not variety, is the signal`,
            ],
        };
    }
    // 2. Edits without ever running anything.
    if (edits.length >= policy.editChurnMinEdits && verifications.length === 0) {
        return {
            shape: 'edit-churn-unverified',
            escalate: true,
            because: `${edits.length} edits with zero verification runs`,
            evidence: [
                `edits: ${edits.length} (threshold ${policy.editChurnMinEdits})`,
                'verification runs: 0',
                'the worker is asserting success it has never observed',
            ],
        };
    }
    // 3. A long stretch where nothing happened.
    // A turn is INACTIVE when it appears in the stream carrying only prose: the
    // worker emitted turns but made no tool call, no edit and no run. The signal is
    // the length of a contiguous inactive run, so interleaving real activity resets
    // it — a worker that keeps poking around is not stalled, however long it takes.
    const activeTurns = new Set();
    for (const ev of events) {
        if (ev.kind !== 'text')
            activeTurns.add(ev.turn);
    }
    const inactiveTurns = [...new Set(events.map((ev) => ev.turn))]
        .filter((t) => !activeTurns.has(t))
        .sort((a, b) => a - b);
    let bestRun = 0;
    let run = 0;
    let prev = -2;
    for (const t of inactiveTurns) {
        run = t === prev + 1 ? run + 1 : 1;
        if (run > bestRun)
            bestRun = run;
        prev = t;
    }
    if (bestRun >= policy.noProgressTurns) {
        return {
            shape: 'no-progress',
            escalate: true,
            because: `${bestRun} consecutive turns with no tool call, edit or run`,
            evidence: [`longest inactive run: ${bestRun} turns (threshold ${policy.noProgressTurns})`],
        };
    }
    // 4/5. The worker's own hard stop. This one is trustworthy *because* it is a
    // terminal condition, not a prediction — a runner that reports it has run out
    // of budget, and no amount of the same budget helps.
    const declared = errors.find((ev) => /\b(context (exhausted|window|length)|max (tokens|turns)|out of budget|exceeded)\b/.test(ev.message ?? ''));
    if (declared) {
        return {
            shape: 'context-exhaustion',
            escalate: true,
            because: 'worker reported a hard budget/context limit',
            evidence: [normalizeSignature(declared.message ?? '')],
        };
    }
    const stuck = events.find((ev) => ev.kind === 'text' && /\bi (can'?t|cannot|am unable to) (proceed|continue)\b/i.test(ev.message ?? ''));
    if (stuck) {
        return {
            shape: 'declared-stuck',
            escalate: true,
            because: 'worker declared it could not proceed',
            evidence: [(stuck.message ?? '').slice(0, 200)],
        };
    }
    // The counter-case, stated explicitly: a first error is NOT a stall. In the
    // reference 28-minute job the first tool error came at tool #34 of 484 and the
    // job succeeded. It must not reach this function's caller as a reason to spend.
    if (errors.length > 0 && counts.size === errors.length) {
        return {
            shape: null,
            escalate: false,
            because: `${errors.length} error(s), all distinct signatures — variety, not repetition`,
            evidence: [
                `distinct signatures: ${counts.size}`,
                'not escalating: an isolated error is the observed normal for long jobs (tool #34 of 484 still succeeded)',
            ],
        };
    }
    return {
        shape: null,
        escalate: false,
        because: `${turns} turns, ${errors.length} errors, ${edits.length} edits, no stall shape`,
        evidence: [],
    };
}
/**
 * Ladders per provider.
 *
 * These are *declared capabilities*, not a ranking of intelligence. If a
 * provider cannot offer a rung, the ladder stops there rather than substituting
 * something it was not measured for.
 */
const DEFAULT_LADDERS = {
    gemini: { defaultModel: 'gemini-flash', strongerModel: 'gemini-pro', label: 'gemini' },
    codex: { defaultModel: 'gpt-5.6-mini', strongerModel: 'gpt-5.6-sol', label: 'codex' },
    claude: {
        defaultModel: 'claude-sonnet',
        strongerModel: 'claude-opus',
        crossFamilyModel: 'gemini-flash',
        label: 'claude',
    },
    agy: { defaultModel: 'agy-default', label: 'agy' },
    opencode: { defaultModel: 'opencode-default', label: 'opencode' },
    // No invented model id: kimi's real default lives in its config.toml, and
    // print mode has no per-run effort flag (routing's effort is ignored by the
    // adapter with a warning).
    kimi: { label: 'kimi', efforts: false },
};
const TIER_ORDER = ['t0-cheap', 't1-effort', 't2-stronger', 't3-cross-family'];
/** Effort to use at each tier. Note t0/t1 keep the cheapest MODEL. */
function effortForTier(tier) {
    switch (tier) {
        case 't0-cheap':
            return 'low';
        case 't1-effort':
            return 'high';
        case 't2-stronger':
        case 't3-cross-family':
            return 'medium';
    }
}
/** The rationale string is a log line. Write it like one. */
function rationaleFor(tier, stage, ladder) {
    const who = ladder.label ?? stage.provider;
    switch (tier) {
        case 't0-cheap':
            return `${stage.name}: ${who} default model at low effort — measured default, high effort cost +50% wall clock / 1.9x thinking tokens for zero accuracy gain`;
        case 't1-effort':
            return `${stage.name}: same model, effort raised — only after a stall shape; the in-band measurement does not apply once the attempt is out-of-band`;
        case 't2-stronger':
            return `${stage.name}: stronger model in the same provider (${who}) after ${'stall shape'}`;
        case 't3-cross-family':
            return `${stage.name}: different model family after stall — correlated same-family agreement is not verification (60% agreement when both err, ICML 2025)`;
    }
}
/**
 * The initial routing for a stage: RULE 1, the cheapest tier.
 *
 * A spec author may pin model/effort (`stage.routingPinned`); we never
 * overwrite a deliberate pin, because that would silently discard the one
 * measurement they made themselves.
 */
function planInitialRouting(stage, ladders = DEFAULT_LADDERS) {
    const ladder = ladders[stage.provider] ?? { label: stage.provider };
    if (stage.routingPinned) {
        return {
            tier: 't0-cheap',
            provider: stage.provider,
            model: stage.model ?? ladder.defaultModel,
            effort: stage.effort ?? 'low',
            rationale: `${stage.name}: pinned by spec author, not rewritten by routing`,
        };
    }
    return {
        tier: 't0-cheap',
        provider: stage.provider,
        model: stage.model ?? ladder.defaultModel,
        // RULE 1: low, unless the spec explicitly asked for something else.
        effort: stage.effort ?? 'low',
        rationale: rationaleFor('t0-cheap', stage, ladder),
    };
}
/**
 * The next rung, or null if there is no next rung.
 *
 * THE CEILING (maxEscalations, default 2) exists because an agent that keeps
 * escalating is an agent that never returns. Two is enough to survive a stall
 * shape and one failed remedy; past that, more of the same medicine is not a
 * strategy. When we stop, we stop with the evidence attached so a human can see
 * what the worker actually did: a loop is worse than a stop.
 */
function nextRouting(current, verdict, stage, ladders = DEFAULT_LADDERS, policy = DEFAULT_STALL_POLICY, escalationsSoFar = 0) {
    if (!verdict.escalate)
        return null;
    if (escalationsSoFar >= policy.maxEscalations)
        return null;
    const idx = TIER_ORDER.indexOf(current.tier);
    const ladder = ladders[current.provider] ?? { label: current.provider };
    // Walk up one rung at a time, skipping rungs this provider cannot fill.
    for (let next = idx + 1; next < TIER_ORDER.length; next++) {
        const tier = TIER_ORDER[next];
        if (tier === undefined)
            continue;
        // t1 changes effort, not model. A provider that cannot set effort per run
        // would spend a full duplicate attempt for nothing; skip the rung.
        if (tier === 't1-effort' && ladder.efforts === false)
            continue;
        const model = modelForTier(tier, current.provider, current.model, ladder);
        if (model === undefined)
            continue;
        // RULE 5: a cross-family rung that is not actually cross-family is a lie.
        // Fall through to no escalation rather than shipping correlated agreement.
        if (tier === 't3-cross-family') {
            const underReview = current.model ?? stage.provider;
            if (sameFamily(model, underReview))
                continue;
        }
        return {
            tier,
            provider: current.provider,
            model,
            effort: stage.effort ?? effortForTier(tier),
            rationale: rationaleFor(tier, stage, ladder),
        };
    }
    return null;
}
function modelForTier(tier, provider, currentModel, ladder) {
    switch (tier) {
        case 't0-cheap':
            return ladder.defaultModel ?? currentModel;
        case 't1-effort':
            // Same model, more effort: nothing to fill in.
            return currentModel ?? ladder.defaultModel;
        case 't2-stronger':
            return ladder.strongerModel;
        case 't3-cross-family':
            return ladder.crossFamilyModel;
    }
}/**
 * pipeline/pipeline.ts — the DAG runner.
 *
 * The one behaviour that justifies this file existing: **independent stages run
 * concurrently.** The motivating measurement was 16 jobs across 16.3 hours of
 * wall clock at a ceiling of 3 concurrent. A runner that walks stages in order,
 * or that serializes stages to keep a graph tidy, reproduces that exact
 * pathology. Concurrency here is not an optimisation; it is the product.
 *
 * Design notes worth knowing before editing:
 *
 *  - Scheduling is event-driven, not wave-based. A long `review` running at the
 *    same time as a 30-second `test` must not block the next stage from
 *    starting the moment `test` finishes. Dispatch happens whenever a slot frees
 *    or a stage settles, which keeps slots busy right up to the concurrency
 *    ceiling instead of idling at the end of every barrier.
 *
 *  - Failure propagates as `skipped`, never as `failed`. A dependent of a failed
 *    stage never ran, so calling it failed would be a lie about work that did
 *    not happen. It carries a `SkipReason` naming the upstream stage.
 *
 *  - The runner never interprets prose. Escalation decisions come from
 *    routing.ts over structured `Observation[]`; this file only moves the rung
 *    and records why.
 */
/**
 * Default ceiling on simultaneous stages.
 *
 * Not 3: that is the measured value that produced 16.3h for 16 jobs, and it is
 * an artifact of a queue that did not know stages were independent.
 *
 * Not Infinity: providers rate-limit, and a provider that silently throttles
 * looks exactly like a provider that is slow for reasons you cannot see. 8 is a
 * starting point for one pipeline, not a global fleet cap — the caller is
 * expected to keep the *fleet* total in budget, since this number bounds one
 * spec only. Raise it with evidence, not optimism.
 */
const DEFAULT_CONCURRENCY = 8;
/** Raised for a malformed spec. Cheap to catch, expensive to debug at runtime. */
class PipelineSpecError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PipelineSpecError';
    }
}
/* -------------------------------------------------------------------------- */
/* Validation                                                                  */
/* -------------------------------------------------------------------------- */
/**
 * Validate names, dependency edges and acyclicity.
 *
 * Cycle detection is done here rather than tolerated at runtime because a cycle
 * would silently produce a run where nothing ever dispatches — which looks
 * identical to "all my stages are pending". Failing at spec time names the
 * offending edge.
 */
function validateSpec(spec) {
    if (!spec.name.trim() || spec.stages.length === 0) {
        throw new PipelineSpecError('a pipeline needs a name and at least one stage');
    }
    if (spec.concurrency !== undefined && (!Number.isSafeInteger(spec.concurrency) || spec.concurrency < 1 || spec.concurrency > 32)) {
        throw new PipelineSpecError('concurrency must be an integer from 1 to 32');
    }
    const seen = new Set();
    for (const stage of spec.stages) {
        if (!stage.name.trim()) {
            throw new PipelineSpecError('every stage needs a name');
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stage.name)) {
            throw new PipelineSpecError(`stage '${stage.name}' has an invalid name; must match ^[A-Za-z0-9][A-Za-z0-9._-]*$`);
        }
        if (!stage.provider.trim())
            throw new PipelineSpecError(`stage '${stage.name}' needs a provider`);
        if (stage.timeoutMs !== undefined && (!Number.isSafeInteger(stage.timeoutMs) || stage.timeoutMs <= 0)) {
            throw new PipelineSpecError(`stage '${stage.name}' timeoutMs must be a positive integer`);
        }
        for (const check of stage.checks ?? []) {
            if (!check.name.trim() || !check.command.trim())
                throw new PipelineSpecError(`stage '${stage.name}' has an empty check`);
            if (check.timeoutMs !== undefined && (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs <= 0)) {
                throw new PipelineSpecError(`stage '${stage.name}' check timeoutMs must be a positive integer`);
            }
        }
        if (seen.has(stage.name)) {
            throw new PipelineSpecError(`duplicate stage name '${stage.name}'`);
        }
        seen.add(stage.name);
    }
    for (const stage of spec.stages) {
        for (const dep of stage.dependsOn ?? []) {
            if (!seen.has(dep)) {
                throw new PipelineSpecError(`stage '${stage.name}' depends on '${dep}', which does not exist`);
            }
            if (dep === stage.name) {
                throw new PipelineSpecError(`stage '${stage.name}' depends on itself`);
            }
        }
    }
    const byName = new Map(spec.stages.map((s) => [s.name, s]));
    const ancestorsOf = (name, into = new Set()) => {
        for (const dep of byName.get(name)?.dependsOn ?? []) {
            if (!into.has(dep))
                ancestorsOf(dep, into.add(dep));
        }
        return into;
    };
    for (const stage of spec.stages) {
        if (stage.continues === undefined)
            continue;
        const target = byName.get(stage.continues);
        const label = `stage '${stage.name}' continues '${stage.continues}'`;
        if (stage.continues === stage.name)
            throw new PipelineSpecError(`${label}, which is itself`);
        if (target === undefined)
            throw new PipelineSpecError(`${label}, which does not exist`);
        if (!ancestorsOf(stage.name).has(target.name)) {
            throw new PipelineSpecError(`${label}, which it does not depend on; add '${target.name}' to its dependsOn (directly or through another stage)`);
        }
        if (target.provider !== stage.provider) {
            throw new PipelineSpecError(`${label}, but a conversation cannot move between providers (${stage.provider} vs ${target.provider}); use provider ${target.provider} or omit provider to inherit it`);
        }
        if (stage.conversation !== undefined) {
            throw new PipelineSpecError(`${label} and also sets conversation; use one or the other`);
        }
    }
    // Kahn's algorithm; whatever remains in `pending` is on or behind a cycle.
    const pending = new Set(spec.stages.map((s) => s.name));
    const resolved = new Set();
    let progress = true;
    while (pending.size > 0 && progress) {
        progress = false;
        for (const stage of spec.stages) {
            if (!pending.has(stage.name))
                continue;
            const deps = stage.dependsOn ?? [];
            if (deps.every((d) => resolved.has(d))) {
                pending.delete(stage.name);
                resolved.add(stage.name);
                progress = true;
            }
        }
    }
    if (pending.size > 0) {
        throw new PipelineSpecError(`dependency cycle among stages: ${[...pending].sort().join(', ')}`);
    }
}
/* -------------------------------------------------------------------------- */
/* Concurrency primitive                                                       */
/* -------------------------------------------------------------------------- */
/**
 * A counting semaphore with an explicit "slot freed" signal.
 *
 * Why not `Promise.all` over ready stages? Because there is no cap. Why not a
 * fixed pool of N workers pulling from a queue? Because the queue would have to
 * be re-sorted on every settle to preserve readiness, which is the same
 * bookkeeping with less visibility. This is the smallest thing that gives both
 * the cap and the wakeup.
 */
class Scheduler {
    active = 0;
    slotWaiters = [];
    settleWaiters = [];
    // Declared explicitly, not a constructor parameter property: this project sets
    // `erasableSyntaxOnly`, so the code must survive type-stripping with no emit.
    limit;
    constructor(limit) {
        this.limit = limit;
    }
    /** Stages in flight right now. Read by the loop for peak tracking. */
    get activeCount() {
        return this.active;
    }
    hasSlot() {
        return this.active < this.limit;
    }
    enter() {
        this.active += 1;
    }
    /** Wake everything parked on a free slot, and anyone waiting on a settle. */
    release() {
        this.active -= 1;
        const slots = this.slotWaiters;
        this.slotWaiters = [];
        for (const wake of slots)
            wake();
        this.wakeSettle();
    }
    wakeSettle() {
        const waiters = this.settleWaiters;
        this.settleWaiters = [];
        for (const wake of waiters)
            wake();
    }
    /** Resolves when a slot frees, or immediately if one is free. */
    whenSlotFree() {
        if (this.hasSlot())
            return Promise.resolve();
        return new Promise((resolve) => this.slotWaiters.push(resolve));
    }
    /** Resolves when any stage settles. */
    whenSettled() {
        return new Promise((resolve) => this.settleWaiters.push(resolve));
    }
}
/**
 * Give a stage that `continues` another and omits `provider` that stage's
 * provider. Parsers call this before validateSpec, because a conversation can
 * only resume on the provider that holds it, so asking again is noise.
 */
function inheritContinuedProviders(stages) {
    const byName = new Map(stages.map((s) => [s.name, s]));
    const providerOf = (stage, seen) => {
        if (stage.provider !== undefined)
            return stage.provider;
        if (stage.continues === undefined || seen.has(stage.name))
            return undefined;
        const target = byName.get(stage.continues);
        return target === undefined ? undefined : providerOf(target, seen.add(stage.name));
    };
    return stages.map((stage) => {
        const provider = providerOf(stage, new Set());
        if (provider === undefined && stage.continues !== undefined && !byName.has(stage.continues)) {
            throw new PipelineSpecError(`stage '${stage.name}' continues '${stage.continues}', which does not exist`);
        }
        if (provider === undefined)
            throw new PipelineSpecError(`stage '${stage.name}' needs a provider`);
        return { ...stage, provider };
    });
}
/* -------------------------------------------------------------------------- */
/* The runner                                                                  */
/* -------------------------------------------------------------------------- */
/**
 * The mutable state of one `runPipeline` call, and the steps that act on it.
 *
 * A class rather than closures so each step is a named method that can be read
 * on its own. It holds no behaviour `runPipeline` did not already have.
 */
class PipelineExecution {
    spec;
    options;
    now;
    workDir;
    policy;
    abort = new AbortController();
    stages;
    outcomes = new Map();
    skipped = new Set();
    /**
     * Stages that have been dispatched at least once.
     *
     * Separate from `outcomes` on purpose: a dispatched stage is neither passed nor
     * finished, so readiness alone would re-dispatch it on the very next loop
     * iteration. Dispatch is tracked by "has this been started", completion by
     * "is there a result" — conflating the two is how a DAG runner ends up
     * running `implement` eight times in a row.
     */
    started = new Set();
    /** Stages currently in flight, so a timeout can abort exactly one attempt. */
    inflight = new Map();
    scheduler;
    order = [];
    peakConcurrency = 0;
    aborted = false;
    constructor(spec, options) {
        this.spec = spec;
        this.options = options;
        this.now = options.now ?? Date.now;
        this.workDir = options.workDir ?? spec.workDir ?? process.cwd();
        this.policy = options.policy ?? DEFAULT_STALL_POLICY;
        this.scheduler = new Scheduler(normalizeConcurrency(options.concurrency ?? spec.concurrency));
        this.stages = new Map(spec.stages.map((s) => [s.name, s]));
        const parentSignal = options.signal;
        if (parentSignal) {
            // Captured in a local: narrowing on `options.signal` does not survive into
            // the closure below, and `exactOptionalPropertyTypes` keeps it optional.
            const onAbort = () => this.abort.abort(parentSignal.reason);
            if (parentSignal.aborted)
                onAbort();
            else
                parentSignal.addEventListener('abort', onAbort, { once: true });
        }
    }
    depsOf(stage) {
        return stage.dependsOn ?? [];
    }
    /** A continuing stage works where its target worked unless it names its own workDir. */
    workDirOf(stage) {
        const own = stage.workDir ?? (stage.continues === undefined ? undefined : this.stages.get(stage.continues)?.workDir);
        return own ? path.resolve(this.workDir, own) : this.workDir;
    }
    /** A stage is dispatchable when it is unstarted, not skipped, and every dep passed. */
    isDispatchable(stage) {
        if (this.started.has(stage.name) || this.outcomes.has(stage.name) || this.skipped.has(stage.name))
            return false;
        return this.depsOf(stage).every((d) => this.outcomes.get(d)?.status === 'passed');
    }
    /**
     * Cascade `skipped` forward from anything not 'passed'.
     *
     * Iterated to a fixed point so a three-deep chain settles in one pass and the
     * reason reported names the *originating* failure rather than the neighbour
     * that happened to be checked first.
     */
    propagateSkips() {
        let changed = true;
        while (changed) {
            changed = false;
            for (const stage of this.spec.stages) {
                if (this.outcomes.has(stage.name) || this.skipped.has(stage.name))
                    continue;
                for (const dep of this.depsOf(stage)) {
                    const upstream = this.outcomes.get(dep);
                    if (this.skipped.has(dep)) {
                        this.skipStage(stage, 'upstream-skipped', dep, `skipped because upstream '${dep}' was skipped`);
                        changed = true;
                        break;
                    }
                    if (upstream && upstream.status !== 'passed') {
                        this.skipStage(stage, 'upstream-failed', dep, `not run: upstream '${dep}' finished '${upstream.status}'` +
                            (upstream.failure ? ` (${upstream.failure.code}: ${upstream.failure.message})` : ''));
                        changed = true;
                        break;
                    }
                }
            }
        }
    }
    skipStage(stage, kind, becauseOf, message) {
        const t = this.now();
        const result = {
            stage: stage.name,
            provider: stage.provider,
            model: stage.model,
            status: 'skipped',
            startedAt: t,
            finishedAt: t,
            durationMs: 0,
            skippedBecause: { kind, becauseOf, message },
        };
        this.skipped.add(stage.name);
        this.outcomes.set(stage.name, result);
        this.order.push(stage.name);
        this.options.onStageEnd?.(result);
    }
    /**
     * Inputs for a stage: every upstream artifact, in dependency order.
     *
     * Artifacts, not summaries. A downstream stage that needs to know what the
     * upstream stage concluded reads the upstream stage's own result.md, because
     * a summary written by a model is the thing most likely to be confidently
     * wrong (see verify/runner.ts for why prose is not a verdict).
     */
    inputsFor(stage) {
        const inherited = [];
        for (const dep of this.depsOf(stage)) {
            const upstream = this.outcomes.get(dep);
            if (!upstream)
                continue;
            const declaredPath = this.stages.get(dep)?.resultPath ?? 'result.md';
            inherited.push({ stage: dep, path: declaredPath, label: declaredPath });
            // Anything the upstream stage advertised beyond its main result.
            for (const art of upstream.artifacts ?? []) {
                if (art.path !== declaredPath)
                    inherited.push(art);
            }
        }
        return [...inherited, ...(stage.consumes ?? [])];
    }
    record(result, escalations) {
        const withEsc = escalations.length > 0 ? { ...result, escalations } : result;
        this.outcomes.set(result.stage, withEsc);
        this.order.push(result.stage);
        this.options.onStageEnd?.(withEsc);
    }
    /**
     * `continues`: resume the target's worker conversation. validateSpec proved
     * it is an ancestor, so it has passed by now; what can still be missing is the
     * conversation handle (the provider reported none) or its provider (an
     * escalation moved the target to another one). Returns the remedy as `problem`.
     */
    resolveContinued(stage, routing) {
        const target = this.stages.get(stage.continues);
        const done = this.outcomes.get(target.name);
        const ref = done?.transcriptRef;
        if (ref === undefined) {
            return { problem: `stage '${target.name}' produced no conversation handle to resume (the provider reported none); keep the fix in '${target.name}' or start a fresh worker` };
        }
        if (done?.provider !== routing.provider) {
            return { problem: `stage '${target.name}' finished on ${done?.provider}, but this stage runs on ${routing.provider} and a conversation cannot move between providers; pin '${target.name}' with routingPinned` };
        }
        return { stage: target.name, transcriptRef: ref, workerId: target.workerId, agentName: target.agentName };
    }
    /**
     * One attempt: run the stage under its own abort signal and timeout, and turn
     * a throw or a late success into the result it really is.
     */
    async runAttempt(stage, attempt, stageStart, routing, continuation, continued) {
        // Per-stage timeout: abort this attempt's signal without touching the run.
        const stageAbort = new AbortController();
        this.inflight.set(stage.name, stageAbort);
        if (this.abort.signal.aborted)
            stageAbort.abort(this.abort.signal.reason);
        const onParentAbort = () => stageAbort.abort(this.abort.signal.reason);
        this.abort.signal.addEventListener('abort', onParentAbort, { once: true });
        const timer = stage.timeoutMs
            ? setTimeout(() => stageAbort.abort(new Error(`stage timeout after ${stage.timeoutMs}ms`)), stage.timeoutMs)
            : undefined;
        this.options.onStageStart?.(stage, attempt);
        const ctx = {
            pipeline: this.spec.name,
            stage,
            attempt,
            workDir: this.workDirOf(stage),
            inputs: this.inputsFor(stage),
            routing,
            ...(continuation ? { continuation } : {}),
            ...(continued ? { continues: continued } : {}),
            signal: stageAbort.signal,
        };
        let result;
        try {
            result = await this.options.runner.run(ctx);
        }
        catch (err) {
            // A runner that throws has still told us something; turning it into a
            // result (rather than a rejected promise) keeps the DAG's bookkeeping
            // and lets dependents be skipped for the right reason.
            const t = this.now();
            result = {
                stage: stage.name,
                provider: routing.provider,
                model: routing.model,
                status: 'failed',
                startedAt: stageStart,
                finishedAt: t,
                durationMs: t - stageStart,
                failure: {
                    code: stageAbort.signal.aborted ? 'timeout' : 'runner-threw',
                    message: stageAbort.signal.aborted
                        ? `stage aborted (timeoutMs=${stage.timeoutMs ?? 'unset'})`
                        : `StageRunner threw: ${err instanceof Error ? err.message : String(err)}`,
                    retryable: !stageAbort.signal.aborted,
                },
            };
        }
        finally {
            if (timer)
                clearTimeout(timer);
            this.abort.signal.removeEventListener('abort', onParentAbort);
            this.inflight.delete(stage.name);
        }
        // A stage that reported success while its own signal was aborted is not a
        // success. Cheap check, and it closes the "signal-ignored" hole.
        const abortedThisAttempt = stageAbort.signal.aborted;
        if (abortedThisAttempt && result.status === 'passed') {
            this.aborted = true;
            result = {
                ...result,
                status: 'failed',
                failure: {
                    code: 'timeout',
                    message: `stage reported success after its abort signal fired ` +
                        `(timeoutMs=${stage.timeoutMs ?? 'unset'}); treating as failure`,
                    retryable: false,
                },
            };
        }
        return { result, abortedThisAttempt };
    }
    /**
     * After a failed, un-aborted attempt: stop with a final result, or escalate.
     *
     * Escalate only on a stall SHAPE (routing RULE 2). A plain failure with no
     * shape gets exactly the benefit of the doubt the reference job earned: the
     * first error of a long job is not evidence of a bad job. Pushes the new
     * escalation onto `escalations` when it retries.
     */
    decideEscalation(stage, result, routing, attempt, escalations) {
        const verdict = assessStall(result.observations ?? [], this.policy);
        const next = nextRouting(routing, verdict, stage, this.options.ladders, this.policy, escalations.length);
        if (!verdict.escalate || next === null) {
            if (!verdict.escalate) {
                return {
                    kind: 'stop',
                    result: {
                        ...result,
                        failure: result.failure
                            ? { ...result.failure, message: `${result.failure.message} (no stall shape: ${verdict.because})` }
                            : { code: 'failed', message: verdict.because },
                    },
                };
            }
            return {
                kind: 'stop',
                result: {
                    ...result,
                    failure: {
                        code: 'escalation-ceiling',
                        message: `stall shape '${verdict.shape}' persisted after ${escalations.length} ` +
                            'escalation(s); stopping and surfacing the evidence',
                        retryable: false,
                    },
                },
            };
        }
        const escalation = {
            attempt: escalations.length + 1,
            because: verdict.because,
            fromModel: routing.model,
            toModel: next.model,
            fromEffort: routing.effort,
            toEffort: next.effort,
            transcriptRef: result.transcriptRef,
            appendedContext: buildEscalationContext(verdict.because, result.outputTail),
        };
        escalations.push(escalation);
        return {
            kind: 'retry',
            routing: next,
            continuation: {
                attempt,
                priorStatus: result.status,
                transcriptRef: result.transcriptRef,
                transcriptProvider: routing.provider,
                appendedContext: escalation.appendedContext ?? '',
                priorEscalations: escalations,
            },
        };
    }
    /**
     * One stage, including its escalation ladder.
     *
     * RULE 3: every escalation after the first is a *continuation*. The previous
     * attempt's transcript reference and its failing tail are handed to the next
     * attempt so the worker resumes rather than starts over.
     */
    async runStage(stage) {
        const stageStart = this.now();
        let attempt = 1;
        let continuation;
        const escalations = [];
        let routing = planInitialRouting(stage, this.options.ladders);
        let continued;
        if (stage.continues !== undefined) {
            const resolved = this.resolveContinued(stage, routing);
            if ('problem' in resolved) {
                const t = this.now();
                this.record({
                    stage: stage.name, provider: routing.provider, model: routing.model, status: 'failed',
                    startedAt: stageStart, finishedAt: t, durationMs: t - stageStart,
                    failure: { code: 'no-conversation', message: `cannot continue: ${resolved.problem}`, retryable: false },
                }, []);
                return;
            }
            continued = resolved;
        }
        for (;;) {
            if (this.abort.signal.aborted) {
                this.aborted = true;
                const t = this.now();
                this.outcomes.set(stage.name, {
                    stage: stage.name,
                    provider: routing.provider,
                    model: routing.model,
                    status: 'failed',
                    startedAt: stageStart,
                    finishedAt: t,
                    durationMs: t - stageStart,
                    failure: {
                        code: 'aborted',
                        message: 'pipeline aborted before this stage completed',
                        retryable: false,
                    },
                    ...(escalations.length > 0 ? { escalations } : {}),
                });
                this.order.push(stage.name);
                return;
            }
            const { result, abortedThisAttempt } = await this.runAttempt(stage, attempt, stageStart, routing, continuation, continued);
            // An aborted attempt is exempt from escalation: a timeout is not a
            // reasoning failure, and spending an escalation to re-run the same work
            // under the same timeout would just burn the ceiling.
            if (result.status === 'passed' || abortedThisAttempt) {
                this.record(result, escalations);
                return;
            }
            const decision = this.decideEscalation(stage, result, routing, attempt, escalations);
            if (decision.kind === 'stop') {
                this.record(decision.result, escalations);
                return;
            }
            continuation = decision.continuation;
            routing = decision.routing;
            attempt += 1;
        }
    }
    /** Drive the DAG to completion and assemble the run. */
    async execute(startedAt) {
        const { spec, scheduler, started, outcomes } = this;
        while (true) {
            this.propagateSkips();
            const remaining = spec.stages.filter((s) => !started.has(s.name) && !outcomes.has(s.name));
            if (remaining.length === 0) {
                // Nothing left to dispatch, but stages we already started may still be
                // running. Returning here would hand back a PipelineRun with no outcomes
                // for them, so wait for the last one to settle.
                if (scheduler.activeCount === 0)
                    break;
                const settled = scheduler.whenSettled();
                if (scheduler.activeCount > 0)
                    await settled;
                continue;
            }
            // Dispatch everything currently dispatchable, bounded by the ceiling. This
            // is the whole concurrency story: any dispatchable stage takes the next free
            // slot, and the slot count is the only ceiling we impose.
            let dispatched = false;
            for (const stage of remaining) {
                if (!scheduler.hasSlot())
                    break;
                if (!this.isDispatchable(stage))
                    continue;
                started.add(stage.name);
                scheduler.enter();
                this.peakConcurrency = Math.max(this.peakConcurrency, scheduler.activeCount);
                dispatched = true;
                // Deliberately not awaited here: the stage runs concurrently and signals
                // the scheduler when it settles. Fire-and-observe is what keeps the other
                // branches moving, and it is why peakConcurrency is a measured fact rather
                // than an assumption about the ceiling.
                void this.runStage(stage).finally(() => scheduler.release());
            }
            if (dispatched) {
                // Keep draining the ready queue without waiting: if a stage settled during
                // the loop above, its dependents may already be dispatchable.
                continue;
            }
            // Nothing dispatchable. Two possible reasons:
            //  - something is still running, so we must wait for a settle or a free slot;
            //  - the graph is blocked, which validateSpec should have rejected.
            if (scheduler.activeCount > 0) {
                // Register the waiter BEFORE re-checking, or a release landing between the
                // check and the registration would leave us parked forever.
                const settled = scheduler.whenSettled();
                if (scheduler.activeCount > 0)
                    await settled;
                continue;
            }
            for (const stage of remaining) {
                this.skipStage(stage, 'upstream-skipped', this.depsOf(stage)[0] ?? '(none)', 'blocked: no dependency reached a passing state and nothing is in flight');
            }
            break;
        }
        // In-flight attempts are already settled at this point (the loop exits only
        // when every stage has an outcome), but a hard abort may leave stragglers.
        for (const controller of this.inflight.values())
            controller.abort();
        this.inflight.clear();
        const finishedAt = this.now();
        const abortedRun = this.aborted || this.abort.signal.aborted;
        return {
            pipeline: spec.name,
            status: summarize(spec.stages.map((s) => outcomes.get(s.name))),
            outcomes: Object.fromEntries(outcomes),
            order: this.order,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            peakConcurrency: this.peakConcurrency,
            ...(abortedRun ? { aborted: true } : {}),
        };
    }
}
async function runPipeline(spec, options) {
    validateSpec(spec);
    const startedAt = (options.now ?? Date.now)();
    return new PipelineExecution(spec, options).execute(startedAt);
}
function normalizeConcurrency(value) {
    if (value === undefined || Number.isNaN(value))
        return DEFAULT_CONCURRENCY;
    if (!Number.isFinite(value))
        return Number.MAX_SAFE_INTEGER;
    return Math.max(1, Math.floor(value));
}
/**
 * Roll stage results up into one status.
 *
 * 'partial' exists because "some stages ran and some did not" is the common
 * outcome of any real pipeline and is materially different from "nothing ran" —
 * a mod needs to draw those differently.
 */
function summarize(results) {
    let passed = 0;
    let bad = 0;
    for (const r of results) {
        if (!r)
            continue;
        if (r.status === 'passed')
            passed += 1;
        else
            bad += 1;
    }
    if (bad === 0)
        return 'passed';
    if (passed === 0)
        return 'failed';
    return 'partial';
}
/**
 * Text handed to the resuming worker.
 *
 * Bounded, because the point is to inform the next attempt, not to replay the
 * log. The stall shape is stated first: the worker needs to know what to change,
 * and a raw error dump invites it to re-read the same mistake.
 */
function buildEscalationContext(shape, outputTail) {
    const head = `Previous attempt stalled: ${shape}.`;
    const tail = outputTail?.trim();
    if (!tail)
        return head;
    return `${head}\n\nLast output (tail, may be truncated):\n${tail.slice(-4e3)}`;
}/**
 * providers/discovery.ts — shared plumbing for lazy `listModels()` implementations.
 * Never called at startup; every helper here is I/O on demand and never throws.
 */
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
const runCapture = (bin, args, timeoutMs) => new Promise((resolve) => {
    try {
        execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env: process.env }, (err, stdout, stderr) => {
            if (err) {
                const killed = err.killed === true;
                const detail = killed ? `timed out after ${timeoutMs} ms` : err.message;
                resolve({ stdout: stdout ?? '', error: `${bin} ${args.join(' ')}: ${detail}${stderr ? ` (${String(stderr).trim().slice(0, 200)})` : ''}` });
                return;
            }
            resolve({ stdout: stdout ?? '' });
        });
    }
    catch (e) {
        resolve({ stdout: '', error: e instanceof Error ? e.message : String(e) });
    }
});
/** Read a file as text, undefined on any failure. */
function readTextSafe$1(file) {
    try {
        return readFileSync(file, 'utf8');
    }
    catch {
        return undefined;
    }
}
/** Home-relative config dir: first non-empty env var wins, else ~/<fallback>. */
function configDir(envNames, fallback) {
    for (const n of envNames) {
        const v = process.env[n];
        if (v !== undefined && v !== '')
            return v;
    }
    return path.join(process.env['HOME'] ?? os.homedir(), fallback);
}
function errMessage(e) {
    return e instanceof Error ? e.message : String(e);
}
/** Top-level `key = "value"` pairs of a config.toml (stops at the first [table]). */
function parseTomlTopLevel(text) {
    const out = {};
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line.startsWith('['))
            break;
        const m = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/);
        if (m)
            out[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
    }
    return out;
}/** Account observations, not job token counts. Project only quota fields: the
 * same responses contain account identities, console links and other private data. */
function row(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
const rows = (v) => Array.isArray(v) ? v.map(row) : [];
const flag = (v) => typeof v === 'boolean' ? v : undefined;
const amount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
const decimal = (v) => typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? v : undefined;
const label = (v) => typeof v === 'string' && /^[\w .:/()-]{1,96}$/.test(v) ? v : undefined;
function reset(value, scale = 1) {
    const ms = typeof value === 'number' ? value * scale : typeof value === 'string' ? Date.parse(value) : NaN;
    return ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : undefined;
}
// Keep stdin open until the last reply; app-server discards queued calls on EOF.
// No thread/turn creation, proactive token refresh, reserve opt-in or credit redemption.
async function codexUsage(bin) {
    const child = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], timeout: DEFAULT_DISCOVERY_TIMEOUT_MS, killSignal: 'SIGKILL' });
    const lines = createInterface({ input: child.stdout });
    child.on('error', () => lines.close());
    child.stdin.on('error', () => lines.close());
    const send = (id, method, params = {}) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    let account;
    try {
        send(1, 'initialize', { clientInfo: { name: 'agent-smith', version: '1' } });
        for await (const line of lines) {
            const { id, method, result, error } = row(JSON.parse(line));
            if (method !== undefined || id === undefined)
                continue;
            if (error)
                break;
            if (id === 1) {
                send(undefined, 'initialized');
                send(2, 'account/read', { refreshToken: false });
            }
            else if (id === 2) {
                account = row(row(result).account);
                if (account.type !== 'chatgpt')
                    break;
                send(3, 'account/rateLimits/read', { excludeResetCreditDetails: true });
            }
            else if (id === 3 && account)
                return codexSnapshot(account, row(result));
        }
        if (!account)
            throw new Error('No Codex account reading');
        return codexSnapshot(account, {});
    }
    finally {
        lines.close();
        child.stdin.end();
        child.kill();
    }
}
function codexBucket(id, bucket) {
    const credits = row(bucket.credits), cap = row(bucket.individualLimit);
    const windows = ['primary', 'secondary'].flatMap(name => {
        const w = row(bucket[name]);
        const usedPercent = amount(w.usedPercent);
        if (usedPercent === undefined)
            return [];
        return [{ name, usedPercent, durationMinutes: amount(w.windowDurationMins), resetsAt: reset(w.resetsAt, 1000) }];
    });
    return {
        id: label(bucket.limitId) ?? label(id), model: label(bucket.normalModelSlug), windows,
        limitReached: label(bucket.rateLimitReachedType), spendControlReached: flag(bucket.spendControlReached),
        credits: bucket.credits ? { hasCredits: flag(credits.hasCredits), unlimited: flag(credits.unlimited), balance: decimal(credits.balance) } : undefined,
        individualLimit: bucket.individualLimit ? {
            unit: label(cap.unit) ?? 'credit', used: decimal(cap.used), limit: cap.limit === 'unlimited' ? 'unlimited' : decimal(cap.limit), resetsAt: reset(cap.resetsAt, 1000),
        } : undefined,
    };
}
function codexSnapshot(account, result) {
    const source = 'codex app-server account/read';
    if (account.type === 'apiKey')
        return { source, scope: 'Codex API key', billing: 'api', warning: 'API usage may incur charges. Subscription allowance does not apply.' };
    if (account.type !== 'chatgpt')
        return { source, scope: 'Codex', billing: 'unknown', warning: 'No supported account reading.' };
    const plan = label(account.planType);
    const billing = plan === 'free' ? 'free' : plan?.endsWith('_usage_based') || plan === 'hc_consumption' ? 'usage-based'
        : plan && /^(plus|go|pro|prolite|promax|team|business|edu|edu_plus|edu_pro)$/.test(plan) ? 'subscription' : 'unknown';
    const entries = Object.entries(row(result.rateLimitsByLimitId));
    const buckets = entries.map(([id, b]) => codexBucket(id, row(b)));
    // Older servers have just the legacy bucket. Newer ones normally mirror it
    // in the map; preserve a distinct legacy bucket without counting it twice.
    const legacy = row(result.rateLimits);
    if (result.rateLimits && (!buckets.length || (legacy.limitId && !buckets.some(b => b.id === legacy.limitId)))) {
        buckets.unshift(codexBucket('default', legacy));
    }
    const ordinaryUsageAllowed = flag(result.ordinaryUsageAllowed);
    const blocked = ordinaryUsageAllowed === false || buckets.some(b => b.spendControlReached || b.limitReached || b.windows.some(w => w.usedPercent >= 100));
    return {
        source: buckets.length ? `${source} + account/rateLimits/read` : source, scope: 'ChatGPT', billing, plan, buckets,
        ordinaryUsageAllowed, resetCreditsAvailable: amount(row(result.rateLimitResetCredits).availableCount),
        warning: blocked ? 'Included usage is blocked or a bucket is limited. Further work may fail or use credits. Confirm paid use with the user.'
            : billing === 'usage-based' ? 'Metered plan; usage may incur charges.'
                : ordinaryUsageAllowed !== true ? 'Included usage unconfirmed. A credit balance is not permission to spend.' : undefined,
    };
}
async function readJson(bin, args) {
    const { stdout, error } = await runCapture(bin, args, DEFAULT_DISCOVERY_TIMEOUT_MS);
    if (error)
        throw new Error('Usage unavailable'); // Never forward provider stderr.
    return row(JSON.parse(stdout));
}
async function opencodeUsage(bin) {
    const source = 'opencode api GET /api/experimental/usage/limits';
    const data = row((await readJson(bin, ['api', 'GET', '/api/experimental/usage/limits'])).data);
    const go = row(data.go);
    const windows = ['rolling', 'weekly', 'monthly'].flatMap(name => {
        const w = row(go[name]);
        const usedPercent = amount(w.percent);
        if (usedPercent === undefined)
            return [];
        return [{ name, usedPercent, limited: flag(w.limited), resetsAt: reset(w.resetsAt) }];
    });
    const budgets = rows(data.budgets).map(b => ({
        limitUsd: amount(b.limit), spentUsd: amount(b.spent), resetsAt: reset(b.resetsAt), scope: label(b.scope), per: label(b.per), coverage: label(b.coverage),
        shared: flag(b.shared), inputPriceAtLeastUsdPerMillion: amount(b.inputPriceAtLeast),
        vendors: Array.isArray(b.vendors) ? b.vendors.map(label).filter(Boolean) : undefined,
        models: rows(b.models).map(m => ({ provider: label(m.providerID), model: label(m.modelID), spentUsd: amount(m.spent) })),
    }));
    return {
        source, scope: 'OpenCode workspace', billing: 'unknown',
        ...(windows.length ? { buckets: [{ id: 'Go', billing: 'subscription', windows }] } : {}),
        ...(budgets.length ? { budgets } : {}),
        warning: windows.length ? 'Go limits apply only to Go. Other routes may bill separately.' : 'No Go allowance reported. Billing depends on the model route.',
    };
}
async function agyUsage(bin) {
    // A missing quota alone says nothing about plan or cost. Only use the CLI's
    // sign-in category; never return the email, project ID or provider errors.
    const [login, raw] = await Promise.all([
        runCapture(bin, ['login', '--status'], DEFAULT_DISCOVERY_TIMEOUT_MS),
        readJson(bin, ['usage', '--json']).catch(() => ({})),
    ]);
    const cloud = !login.error && login.stdout.includes('(Google Cloud / Enterprise');
    const project = cloud && login.stdout.includes('Google Cloud / Enterprise, project:');
    const summary = row(raw.quota ?? raw.quotaSummary ?? raw);
    const credits = row(raw.credits ?? raw);
    const plan = label(credits.plan_name ?? raw.plan_name);
    const grouped = rows(summary.groups).flatMap(g => rows(g.buckets).map((b) => ({ group: g.name ?? g.displayName, ...b })));
    const buckets = [...rows(summary.buckets), ...grouped].flatMap(b => {
        const fraction = amount(b.remainingFraction ?? b.remaining_fraction);
        const remainingFraction = fraction !== undefined && fraction <= 1 ? fraction : undefined;
        const remainingAmount = amount(b.remaining_amount);
        if (remainingFraction === undefined && remainingAmount === undefined && b.disabled !== true)
            return [];
        return [{
                id: label(b.id ?? b.bucketId ?? b.group_bucket_id), name: label(b.name), disabled: flag(b.disabled),
                group: label(b.group), model: label(b.modelId ?? b.model_id),
                windows: [{ name: label(b.window), remainingFraction, remainingAmount, resetsAt: reset(b.resetTime ?? b.reset_time) }],
            }];
    });
    const billing = project ? 'usage-based' : cloud ? 'unknown'
        : /^(Google AI (Plus|Pro|Ultra)|Google One)$/i.test(plan ?? '') ? 'subscription'
            : /^(Free|Google AI Free)$/i.test(plan ?? '') ? 'free' : 'unknown';
    return {
        source: 'agy login --status + usage --json', scope: project ? 'Google Cloud project' : cloud ? 'Google Cloud / Enterprise' : 'Antigravity',
        billing, plan, buckets, remainingCredits: amount(credits.remaining_credits),
        warning: project ? 'Project usage may incur charges. No Cloud billing balance or spending cap is reported here.'
            : buckets.length ? 'Quota does not establish how extra usage is billed.' : 'No recognized quota windows.',
    };
}/**
 * failure-text.ts — the short error strings the adapters share.
 *
 * One spelling per case, so every provider fails in the same words. Detail that
 * only a developer needs (event-shape gaps, flag advice) belongs in code
 * comments; failure classification is reasonFromText's job (surfaces/mod/hooks/reasons.ts).
 */
const STDERR_TAIL_CHARS = 300;
/** `45m`, `1h05m`, `30s`, `2m10s`. Whole units, never raw milliseconds. */
function humanDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0)
        return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, '0')}m`;
    if (m > 0)
        return s === 0 ? `${m}m` : `${m}m${String(s).padStart(2, '0')}s`;
    return `${s}s`;
}
function timedOutText(durationMs) {
    return `timed out after ${humanDuration(durationMs)}`;
}
/** ` · stderr: <tail>`, or '' when stderr is empty. The last bounded part: errors come last. */
function stderrClause(stderr) {
    const t = stderr.trim();
    if (t === '')
        return '';
    return ` · stderr: ${t.length > STDERR_TAIL_CHARS ? `…${t.slice(-STDERR_TAIL_CHARS)}` : t}`;
}
/** `exited 1, no result` or `exited on SIGTERM, no result`, plus the stderr clause. */
function noResultText(exit) {
    const how = exit.code === null ? `on ${exit.signal ?? 'a signal'}` : String(exit.code);
    return `exited ${how}, no result${stderrClause(exit.stderr)}`;
}
/** `denied view_file, RunCommand · stderr: …` */
function deniedText(names, stderr) {
    const list = [...new Set(names.filter((n) => n !== ''))].join(', ');
    return `${list === '' ? 'denied' : `denied ${list}`}${stderrClause(stderr)}`;
}
/**
 * `recovered from a provider connection error at 21:11 UTC: ECONNRESET …`.
 * The warning a job carries when a worker hit an error, kept working and still
 * delivered its report. `at` is an ISO timestamp; `label` names the kind of error.
 */
function recoveredErrorText(label, message, at) {
    const flat = message.replace(/\s+/g, ' ').trim();
    const detail = flat.length > 140 ? `${flat.slice(0, 139)}…` : flat;
    const clock = /^\d{4}-\d\d-\d\dT(\d\d:\d\d)/.exec(at)?.[1];
    return `recovered from ${label}${clock === undefined ? '' : ` at ${clock} UTC`}${detail === '' ? '' : `: ${detail}`}`;
}/** Sum per-step counters without inventing zeros for unreported fields. */
function addUsage(previous, next) {
    if (previous === undefined)
        return { ...next };
    const out = { ...previous };
    const add = (key) => {
        const a = previous[key];
        const b = next[key];
        if (a === undefined && b === undefined)
            return;
        out[key] = (a ?? 0) + (b ?? 0);
    };
    add('inputTokens');
    add('outputTokens');
    add('thinkingTokens');
    add('cacheReadTokens');
    add('cacheWriteTokens');
    add('totalTokens');
    return out;
}
const pathProbeCache = new Map();
async function probeExecutable(target) {
    try {
        await access(target, constants.X_OK);
        return (await stat(target)).isFile();
    }
    catch (err) {
        const code = err.code;
        if (code === 'ENOENT' || code === 'ENOTDIR')
            return false;
        if (code === 'EACCES') {
            try {
                await access(target, constants.F_OK);
                return false;
            }
            catch (fErr) {
                const fCode = fErr.code;
                if (fCode === 'ENOENT' || fCode === 'ENOTDIR')
                    return false;
                throw fErr;
            }
        }
        throw err;
    }
}
async function binaryOnPath(bin) {
    const pathEnv = process.env['PATH'] ?? '';
    const cacheKey = `${bin}|${pathEnv}`;
    const cached = pathProbeCache.get(cacheKey);
    if (cached !== undefined) {
        if (!cached.ok)
            throw cached.error;
        return cached.found;
    }
    try {
        if (bin.includes('/') || bin.includes(path.sep)) {
            const direct = await probeExecutable(bin);
            pathProbeCache.set(cacheKey, { ok: true, found: direct });
            return direct;
        }
        const dirs = pathEnv.split(path.delimiter).filter((d) => d !== '');
        let found = false;
        let probeError;
        for (const dir of dirs) {
            const full = path.join(dir, bin);
            try {
                if (await probeExecutable(full)) {
                    found = true;
                    break;
                }
            }
            catch (err) {
                probeError ??= err;
            }
        }
        if (!found && probeError !== undefined)
            throw probeError;
        pathProbeCache.set(cacheKey, { ok: true, found });
        return found;
    }
    catch (err) {
        pathProbeCache.set(cacheKey, { ok: false, error: err });
        throw err;
    }
}
function stateRoot() {
    return process.env['AGENT_SMITH_STATE_DIR'] ?? path.join(os.homedir(), '.agent-smith', 'state');
}
function writeStateDir(provider, jobId, override) {
    const dir = override ?? path.join(stateRoot(), provider, jobId);
    mkdirSync(dir, { recursive: true });
    return dir;
}
function writeArgv(dir, argv, cwd) {
    writeFileSync(path.join(dir, 'argv.json'), JSON.stringify({ argv, cwd }, null, 2));
}
function truncate(text, max) {
    if (text.length <= max)
        return { text, truncated: false };
    return { text: `${text.slice(0, max)}…`, truncated: true };
}
function preview(value, max) {
    if (value === undefined || value === null)
        return undefined;
    let s;
    if (typeof value === 'string')
        s = value;
    else {
        try {
            s = JSON.stringify(value);
        }
        catch {
            s = String(value);
        }
    }
    return truncate(s, max);
}
function tryParseObject(line) {
    const t = line.trim();
    if (t === '' || (t[0] !== '{' && t[0] !== '['))
        return undefined;
    try {
        const v = JSON.parse(t);
        if (v !== null && typeof v === 'object' && !Array.isArray(v))
            return v;
        return undefined;
    }
    catch {
        return undefined;
    }
}
function str$1(o, key) {
    const v = o?.[key];
    return typeof v === 'string' ? v : undefined;
}
function obj(o, key) {
    const v = o?.[key];
    if (v !== null && typeof v === 'object' && !Array.isArray(v))
        return v;
    return undefined;
}
function num(o, key) {
    const v = o?.[key];
    if (typeof v === 'number' && Number.isFinite(v))
        return v;
    if (typeof v === 'string') {
        const n = Number(v);
        if (Number.isFinite(n))
            return n;
    }
    return undefined;
}
function nowIso(at = Date.now()) {
    return new Date(at).toISOString();
}
function replaceQueuedSnapshot(queue, event) {
    if (event.kind !== 'team' && event.kind !== 'plan')
        return;
    const prior = queue.findIndex((e) => e.kind === event.kind);
    if (prior >= 0)
        queue.splice(prior, 1);
}
function stopSidecarSafely(sidecar) {
    try {
        sidecar?.stop();
    }
    catch { }
}
function createEventBus(maxQueue = 4096) {
    const listeners = new Set();
    const queue = [];
    let waiting;
    let done = false;
    function emit(event) {
        for (const l of listeners) {
            try {
                l(event);
            }
            catch { }
        }
        if (waiting) {
            const w = waiting;
            waiting = undefined;
            w({ value: event, done: false });
            return;
        }
        replaceQueuedSnapshot(queue, event);
        if (queue.length >= maxQueue)
            queue.shift();
        queue.push(event);
    }
    return {
        emit,
        onEvent(listener) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        events: {
            [Symbol.asyncIterator]() {
                return {
                    next() {
                        const q = queue.shift();
                        if (q !== undefined)
                            return Promise.resolve({ value: q, done: false });
                        if (done)
                            return Promise.resolve({ value: undefined, done: true });
                        return new Promise((resolve) => {
                            waiting = resolve;
                        });
                    },
                    return() {
                        done = true;
                        waiting?.({ value: undefined, done: true });
                        return Promise.resolve({ value: undefined, done: true });
                    },
                };
            },
        },
        close() {
            done = true;
            const w = waiting;
            waiting = undefined;
            w?.({ value: undefined, done: true });
            listeners.clear();
        },
    };
}
const HEARTBEAT_MS = 30_000;
const STDERR_CAPTURE_LIMIT = 256 * 1024;
const STDERR_LOG_LIMIT = 4 * 1024 * 1024;
function spawnWorker(opts) {
    const logStream = createWriteStream(path.join(opts.stateDir, 'stderr.log'), { flags: 'w' });
    logStream.on('error', () => { });
    const state = {
        captured: '',
        logged: 0,
    };
    const handle = spawn(opts.binary, opts.argv, {
        cwd: opts.cwd,
        // RULE 1 + 2: never a TTY, never a PTY. stdin is ignored so CLIs that sniff
        // for a pipe (codex) do not block on it, unless a LiveInput owns it.
        stdio: [opts.stdin ?? 'ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...opts.env },
        // Give each worker its own process group so cancellation reaches shell/tool
        // descendants too. We only wait for the CLI process itself; the group is
        // signalled as a unit on timeout or cancellation.
        detached: process.platform !== 'win32',
    });
    let killReason;
    let killTimer;
    let timeoutTimer;
    let heartbeatTimer;
    let firstBeat;
    const killGraceMs = Math.max(0, opts.killGraceMs ?? 5_000);
    function signalTree(signal) {
        const pid = handle.pid;
        if (pid === undefined)
            return;
        try {
            if (process.platform === 'win32')
                process.kill(pid, signal);
            else
                process.kill(-pid, signal);
        }
        catch (err) {
            const code = err.code;
            if (code !== 'ESRCH' && code !== 'EPERM')
                throw err;
        }
    }
    const firstSignal = opts.terminateSignal ?? 'SIGTERM';
    function terminate(reason) {
        if (killReason !== undefined)
            return;
        killReason = reason;
        proc.killReason = reason;
        if (timeoutTimer !== undefined) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
        }
        signalTree(firstSignal);
        killTimer = setTimeout(() => {
            killTimer = undefined;
            signalTree('SIGKILL');
        }, killGraceMs);
        // Cleanup must keep the supervisor alive even when only detached-stdio
        // descendants remain. An unref'ed timer would silently abandon SIGKILL.
    }
    const proc = {
        child: handle,
        exited: Promise.resolve({ code: null, signal: null }),
        terminate,
        killReason: undefined,
        closeLog: () => {
            logStream.end();
        },
        stderrTail: () => state.captured,
        spawnError: undefined,
    };
    if (opts.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => proc.terminate('timeout'), opts.timeoutMs);
        timeoutTimer.unref?.();
    }
    // Liveness from the process owner. Provider events stop during a long tool
    // call; this does not. The first beat waits one macrotask so the caller has
    // subscribed to the adapter's bus (spawn resolves first).
    //
    // The beat stops when the CLI process EXITS, not when its stdio closes: a
    // descendant that inherited stdout can hold it open long after the worker
    // died, and beats in that window would make a dead pid look alive. Each beat
    // also probes the pid itself and stops if it is gone.
    let leaderExited = false;
    const stopHeartbeat = () => {
        leaderExited = true;
        if (firstBeat !== undefined)
            clearTimeout(firstBeat);
        if (heartbeatTimer !== undefined)
            clearInterval(heartbeatTimer);
        firstBeat = undefined;
        heartbeatTimer = undefined;
    };
    handle.on('exit', stopHeartbeat);
    const onHeartbeat = opts.onHeartbeat;
    const pid = handle.pid;
    if (onHeartbeat !== undefined && pid !== undefined) {
        const beat = () => {
            if (leaderExited)
                return;
            try {
                process.kill(pid, 0);
            }
            catch (err) {
                // EPERM: it exists, we just may not signal it. Anything else: gone.
                if (err.code !== 'EPERM') {
                    stopHeartbeat();
                    return;
                }
            }
            try {
                onHeartbeat(nowIso(), pid);
            }
            catch { }
        };
        firstBeat = setTimeout(beat, 0);
        firstBeat.unref?.();
        heartbeatTimer = setInterval(beat, Math.max(1, opts.heartbeatMs ?? HEARTBEAT_MS));
        heartbeatTimer.unref?.();
    }
    const exited = new Promise((resolve) => {
        let settled = false;
        const finish = (code, signal) => {
            if (settled)
                return;
            settled = true;
            if (timeoutTimer !== undefined)
                clearTimeout(timeoutTimer);
            stopHeartbeat();
            if (killTimer !== undefined) {
                clearTimeout(killTimer);
                killTimer = undefined;
                if (killReason !== undefined)
                    signalTree('SIGKILL');
            }
            resolve({ code, signal });
        };
        handle.on('error', (err) => {
            // 'error' fires for spawn failures AND for kill failures. ENOENT here
            // means the binary vanished between `which` and spawn.
            // No pid means the child never started: that is a spawn failure, not a
            // failed kill.
            const message = `spawn error: ${err.message}`;
            if (handle.pid === undefined)
                proc.spawnError = message;
            opts.onStderr(`${message}\n`);
            finish(null, null);
        });
        handle.on('close', (code, signal) => finish(code, signal));
    });
    proc.exited = exited;
    const rl = readline.createInterface({ input: handle.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
        if (line.trim() !== '')
            opts.onStdoutLine(line);
    });
    // readline holds the stream open; closing it frees the fd promptly.
    handle.stdout.on('close', () => rl.close());
    handle.stderr.setEncoding('utf8');
    handle.stderr.on('data', (chunk) => {
        if (state.logged < STDERR_LOG_LIMIT) {
            const room = STDERR_LOG_LIMIT - state.logged;
            const slice = chunk.slice(0, room);
            state.logged += slice.length;
            logStream.write(slice);
        }
        if (state.captured.length < STDERR_CAPTURE_LIMIT) {
            state.captured = (state.captured + chunk).slice(0, STDERR_CAPTURE_LIMIT);
        }
        opts.onStderr(chunk);
    });
    return Promise.resolve(proc);
}
function newJobId() {
    return randomUUID();
}
function appendEventLog(stateDir, event) {
    try {
        writeFileSync(path.join(stateDir, 'events.jsonl'), `${JSON.stringify(event)}\n`, { flag: 'a' });
    }
    catch { }
}
function writeResultFile(stateDir, result) {
    try {
        writeFileSync(path.join(stateDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    }
    catch { }
}
async function binaryAvailable(binary) {
    return binaryOnPath(binary);
}
function earlyVerdict(exit, durationMs) {
    if (exit.killReason === 'cancelled')
        return { status: 'cancelled', error: 'canceled' };
    if (exit.killReason === 'timeout')
        return { status: 'timeout', error: timedOutText(durationMs) };
    if (exit.spawnError !== undefined)
        return { status: 'spawn-failed', error: exit.spawnError };
    return undefined;
}
class ErrorRecovery {
    last;
    noteError(label, message, at) {
        this.last = { label, message, at, textAfter: false, completed: false };
    }
    observe(events) {
        if (this.last === undefined)
            return;
        for (const e of events) {
            if (e.kind === 'text' || e.kind === 'activity-start' || e.kind === 'activity-update' || e.kind === 'activity-end') {
                this.invalidateCompletion();
            }
            if (e.kind === 'text' && e.stream !== 'thinking' && e.text.trim() !== '')
                this.last.textAfter = true;
        }
    }
    invalidateCompletion() {
        if (this.last !== undefined)
            this.last.completed = false;
    }
    noteCompletion() {
        if (this.last?.textAfter)
            this.last.completed = true;
    }
    recovered(finalText, exitCode) {
        const l = this.last;
        return l !== undefined && l.textAfter && finalText.trim() !== ''
            && exitCode !== null && (exitCode === 0 || l.completed) ? l : undefined;
    }
}
function recoveredErrorNotice(recovered, final) {
    if (recovered === undefined || final.status !== 'success')
        return undefined;
    return { kind: 'notice', at: final.finishedAt, level: 'warn', message: recoveredErrorText(recovered.label, recovered.message, recovered.at) };
}
function jobResult(args) {
    const { status, error, exit } = args;
    const out = {
        jobId: args.jobId,
        provider: args.provider,
        ok: status === 'success',
        status,
        exitCode: exit.code,
        signal: exit.signal,
        response: args.response,
        durationMs: args.durationMs,
        startedAt: new Date(args.startedAtMs).toISOString(),
        finishedAt: nowIso(),
        stateDir: args.stateDir,
    };
    if (args.answerKey !== undefined)
        out.answerKey = args.answerKey;
    if (error !== undefined)
        out.error = error;
    return out;
}
async function runNdjsonWorker(cfg) {
    const { provider, spec } = cfg;
    const jobId = spec.jobId ?? newJobId();
    const stateDir = writeStateDir(provider, jobId, spec.stateDir);
    const argv = cfg.buildArgv(spec);
    writeArgv(stateDir, argv, spec.cwd);
    const bus = createEventBus();
    const publish = (events) => {
        for (const e of events) {
            bus.emit(e);
            if (e.kind !== 'plan')
                appendEventLog(stateDir, e);
        }
    };
    const notice = (level, message) => publish([{ kind: 'notice', at: nowIso(), level, message }]);
    if (cfg.preamble !== undefined)
        publish(cfg.preamble);
    const sidecar = cfg.sidecar?.((e) => bus.emit(e));
    const startedAtMs = Date.now();
    const proc = await spawnWorker({
        provider,
        binary: cfg.binary,
        argv,
        cwd: spec.cwd,
        timeoutMs: spec.timeoutMs,
        stateDir,
        jobId,
        mode: spec.mode,
        onHeartbeat: (at, pid) => bus.emit({ kind: 'heartbeat', at, ...(pid === undefined ? {} : { pid }) }),
        ...(cfg.terminateSignal !== undefined ? { terminateSignal: cfg.terminateSignal } : {}),
        ...(spec.env !== undefined ? { env: spec.env } : {}),
        ...(cfg.input !== undefined ? { stdin: 'pipe' } : {}),
        onStdoutLine(line) {
            const raw = tryParseObject(line);
            if (raw === undefined) {
                notice('warn', `${provider} stdout (non-JSON): ${truncate(line, 400).text}`);
                return;
            }
            if (cfg.intercept?.(raw))
                return;
            publish(cfg.translate(raw));
        },
        onStderr(chunk) {
            const text = chunk.trim();
            if (text === '')
                return;
            notice(cfg.stderrLevel?.(text) ?? 'info', truncate(text, 800).text);
        },
    });
    const input = cfg.input;
    input?.attach(proc.child.stdin);
    let resolveResult = () => { };
    const resultPromise = new Promise((resolve) => {
        resolveResult = resolve;
    });
    void proc.exited.then(({ code, signal }) => {
        stopSidecarSafely(sidecar);
        proc.closeLog();
        const exit = { code, signal, killReason: proc.killReason, stderr: proc.stderrTail() };
        if (proc.spawnError !== undefined)
            exit.spawnError = proc.spawnError;
        const final = cfg.buildResult({ jobId, startedAtMs, stateDir, exit });
        if (input !== undefined) {
            input.end();
            const unread = input.unread();
            if (unread.length > 0)
                final.unreadInput = unread;
        }
        if (cfg.afterResult !== undefined)
            publish(cfg.afterResult(final));
        bus.close();
        writeResultFile(stateDir, final);
        resolveResult(final);
    });
    return {
        id: jobId,
        stateDir,
        cancel: () => proc.terminate('cancelled'),
        waitForResult: () => resultPromise,
        onEvent: (listener) => bus.onEvent(listener),
        events: bus.events,
        ...(input !== undefined ? { send: (text) => input.send(text) } : {}),
    };
}const BOOKKEEPING_TOOLS = {
    opencode: new Set(['todowrite']),
    kimi: new Set(['TodoList']),
    claude: new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']),
    codex: new Set(['todo_list']),
    agy: new Set(['update_steps']),
};
function isBookkeepingTool(provider, toolName) {
    return BOOKKEEPING_TOOLS[provider]?.has(toolName) ?? false;
}
function emptyResponseVerdict(response, stderr, options = {}) {
    if (response.trim() !== '')
        return undefined;
    return {
        status: options.status ?? 'malformed',
        error: `no output${options.detail ?? ''}${stderrClause(stderr)}`,
    };
}
function createAnswer(provider) {
    let current = '';
    let lastKey;
    let hasMessage = false;
    let sawText = false;
    let blockedByWork = false;
    function work() {
        current = '';
        lastKey = undefined;
        hasMessage = false;
        blockedByWork = true;
    }
    return {
        text(fragment, messageKey) {
            if (fragment === '')
                return;
            sawText = true;
            if (messageKey !== undefined && hasMessage && messageKey === lastKey) {
                current += fragment;
            }
            else {
                current = fragment;
                lastKey = messageKey;
                hasMessage = true;
            }
            if (current.trim() !== '')
                blockedByWork = false;
        },
        emptyMessage() {
            sawText = true;
            current = '';
            lastKey = undefined;
            hasMessage = false;
        },
        tool(name) {
            if (!isBookkeepingTool(provider, name))
                work();
        },
        work,
        providerFinal(text, kind) {
            if (text === undefined)
                return;
            if (text.trim() === '') {
                current = '';
                lastKey = undefined;
                hasMessage = false;
                return;
            }
            if (!sawText) {
                current = text;
                lastKey = undefined;
                hasMessage = true;
                return;
            }
            if (blockedByWork)
                return;
            if (current.trim() !== '' && kind === 'final-message') {
                current = text;
                hasMessage = true;
            }
        },
        value() {
            return current.trim() === '' ? '' : current;
        },
        answerKey() {
            return current.trim() === '' ? undefined : lastKey;
        },
    };
}/** Text sanitising and fixed-width fitting. Dependency-free: everything that puts
 * worker or user prose into a cell goes through here first.
 */
/**
 * Strip complete ANSI escape sequences (CSI, OSC, DCS/PM/APC/SOS, 2-byte ESC,
 * C1 controls) and remaining forbidden control characters, unpaired surrogates,
 * and noncharacters (`U+FDD0..U+FDEF`), while preserving `\n` and valid UTF-16
 * surrogate pairs.
 *
 * Why this exists: Claude Code's JSX element validator rejects any `<Text>`,
 * `<Button label>`, or `<Markdown text>` containing C0/C1 controls (except `\t`
 * and `\n`), lone surrogates, or `U+FDD0..U+FDEF`. Worker tool output, shell
 * commands, check output, and prompt text routinely contain ANSI colour codes or
 * `\r` progress lines; stripping them at the UI boundary keeps the stored job
 * files intact while preventing a single control byte from aborting the pane.
 */
const ANSI_ESCAPE = /(?:\x1b\][\s\S]*?(?:\x07|\x1b\\|\x9c)|\x9d[\s\S]*?(?:\x07|\x1b\\|\x9c)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-~])/gu;
const FORBIDDEN_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff\ufdd0-\ufdef]/gu;
function sanitizeText(s) {
    return s
        .replace(ANSI_ESCAPE, '')
        .replace(/\r\n?/g, '\n')
        .replace(/\t/g, '  ')
        .replace(FORBIDDEN_CONTROLS, '');
}
/**
 * Cut to at most `max` UTF-16 units without splitting a surrogate pair.
 *
 * `slice` can leave a high surrogate with no low half. `sanitizeText` removes
 * such halves, so a cut made AFTER sanitizing must not create one: the host
 * draws an unpaired half as U+FFFD, or refuses the tree a Text's string is
 * checked in. `max` stays in UTF-16 units because every caller sizes cells in
 * terminal columns, where a pair already counts as two.
 */
function clip(s, max) {
    if (s.length <= max)
        return s;
    const cut = s.slice(0, Math.max(0, max));
    return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}
/**
 * Fit a string into a fixed-width cell, cutting at a word boundary.
 *
 * NO ELLIPSIS CHARACTER, and that is the point. `…` (U+2026) is EAW=Ambiguous —
 * one column in a Western terminal, two in a CJK-locale one — so a truncation
 * marker is exactly the character that would make a fixed-width column drift in
 * the locales the fixed width exists to protect. The cell's right edge is the
 * marker: a label that stops mid-clause at column 44 is visibly a clipped label,
 * because every other row's label starts at the same place and ends at the same
 * place. `cell()` therefore slices to exactly `width` columns, always.
 */
function fitCell(s, width) {
    if (s.length <= width)
        return s.padEnd(width);
    const cut = clip(s, width);
    const space = cut.lastIndexOf(' ');
    // Only break on a space in the last third: breaking early would throw away a
    // third of the cell to save two characters of raggedness.
    const body = (space >= Math.floor(width * 0.6) ? cut.slice(0, space) : cut).replace(/\s*[∙·]\s*$/, '');
    return body.padEnd(width);
}
/** Collapse all whitespace runs to single spaces and cap the length. A hard
 * bound on what one string can cost, for prose with no cell to sit in (a report
 * excerpt, a warning message); the renderer's `wrap="truncate-end"` is the
 * mechanism, this is belt and braces. */
function oneLine(s, max = 400) {
    const t = sanitizeText(s).replace(/\s+/g, ' ').trim();
    return clip(t, Math.max(0, max));
}
const SUMMARY_CHARS = 1_000;
function jobSummary(report, lastMessage) {
    return reportSummary(report ?? '') || lastMessage?.trim() || null;
}
function reportSummary(text, max = SUMMARY_CHARS) {
    return clipAtBoundary(stripStatusLine(text), max);
}
function stripStatusLine(text) {
    return text.trim().replace(/^Status:[^\n]*(?:\n|$)/, '').trim();
}
function clipAtBoundary(text, max) {
    if (text.length <= max)
        return text;
    const head = text.slice(0, max);
    if (text[max] === '\n')
        return head.trim();
    for (const sep of ['\n\n', '\n']) {
        const i = head.lastIndexOf(sep);
        if (i >= 0 && head.slice(0, i).trim() !== '')
            return head.slice(0, i).trim();
    }
    return head.trim();
}/** Tool name + parameters → a short human phrase. Shared by the legacy reader
 * (jobs.ts) and the progress digest (progress.ts); never raw tool output.
 */
/**
 * agy tool name + parameters → a short "what is it doing" phrase.
 *
 * Measured against real agy tool calls:
 *   run_command           { CommandLine }
 *   view_file             { AbsolutePath }
 *   write_to_file         { TargetFile }
 *   replace_file_content  { TargetFile }
 *   grep_search           { Query | Pattern }
 *   list_dir              { AbsolutePath }
 *   call_mcp_tool         { ServerName, ToolName, Arguments }
 *   manage_task           { Action, TaskId }
 *   schedule              { DurationSeconds, Prompt }
 *
 * TERMINAL-UI.md §Motion: "terse tool descriptions, never raw output". Every
 * branch truncates at the source; there is no code path that hands raw tool
 * output to a list row.
 */
function describeTool(tool, params) {
    const str = (k) => {
        const v = params[k];
        return typeof v === 'string' ? oneLine(v) : '';
    };
    switch (tool) {
        case 'run_command':
            return humanCommand(str('CommandLine'));
        case 'view_file':
            return `reading ${basename(str('AbsolutePath'))}`;
        case 'write_to_file':
        // Same verb as replace_file_content, deliberately: from the reader's side
        // there is no difference between "created" and "changed" a file, and the
        // tool name is an implementation detail of agy, not of the work.
        case 'replace_file_content':
            return `editing ${basename(str('TargetFile'))}`;
        case 'grep_search':
            return `searching ${basename(str('Query') || str('Pattern'))}`;
        case 'list_dir':
            return `listing ${basename(str('AbsolutePath'))}`;
        case 'call_mcp_tool':
            return `${str('ToolName') || str('ServerName') || 'an mcp tool'}`;
        case 'manage_task':
            return `task ${str('Action') || 'update'}`;
        case 'schedule':
            return `waiting ${str('DurationSeconds') || '?'}s`;
        default:
            return SWARM_TOOLS.has(tool) ? labelSwarmCall(tool, params) : `using ${oneLine(tool)}`;
    }
}
/**
 * A shell command → what a person would say they are doing.
 *
 * The corpus is 76 run_command records and the raw line is what put
 * `cargo tree -p renyi-mcp -e features -i` on a status row: real, precise, and
 * unreadable at a glance. So the COMMON commands get a verb, and anything else
 * gets a TRIMMED form rather than an invented one.
 *
 * The fallback rule is the important half. When there is no mapping this shows
 * the command's first two words and stops — `git rebase --onto main feature/x`
 * becomes `git rebase`, not `preparing the branch`. Inventing a plausible verb
 * for an arbitrary command would be a lie the user cannot check, and it would be
 * a lie in the one field the band exists to be trustworthy about. `cargo tree`
 * is in the table because it appears in the corpus four times, not because it
 * is universally understood.
 */
function humanCommand(cmd) {
    const line = oneLine(cmd);
    if (line === '')
        return 'running a command';
    // A pipeline or a `&&` chain is several actions; the first is what the job is
    // doing now, and the rest are what it will do after. `cargo test 2>&1 | tail`
    // is "running tests", not "running a shell pipeline".
    const first = line.split(/\s*(?:&&|\|\||;|\||&&)\s*/)[0] ?? line;
    const words = first.split(' ').filter((w) => !w.startsWith('-'));
    const prog = basename(words[0] ?? '');
    const sub = words[1] ?? '';
    switch (prog) {
        case 'cargo':
        case 'rustup':
            switch (sub) {
                case 'test':
                case 'nextest':
                    return 'running tests';
                case 'clippy':
                    return 'linting';
                case 'fmt':
                    return 'formatting';
                case 'build':
                    return 'building';
                case 'check':
                    return 'checking the build';
                case 'tree':
                    return 'inspecting dependencies';
                case 'doc':
                    return 'reading the docs';
                case 'run':
                    return `running ${basename(words[2] ?? 'the binary')}`;
            }
            break;
        case 'npm':
        case 'pnpm':
        case 'yarn':
        case 'bun':
            // `npm test` and `npm run test` are the same intent; `npm run build` is
            // building. Anything else under `npm run` is somebody's script and we do
            // not know what it does.
            if (sub === 'test')
                return 'running tests';
            if (sub === 'run' && (words[2] === 'build'))
                return 'building';
            if (sub === 'run' && (words[2] === 'test'))
                return 'running tests';
            return `running ${prog} scripts`;
        case 'python':
        case 'python3':
            return 'running a script';
        case 'git':
            if (sub === 'status' || sub === 'diff' || sub === 'log' || sub === 'show')
                return 'checking git';
            if (sub === 'commit')
                return 'committing';
            if (sub === 'push')
                return 'pushing';
            return `git ${sub}`.trim();
        case 'grep':
        case 'rg':
        case 'ag':
            return 'searching';
        case 'graft':
            return `navigating the graph`;
    }
    // The honest fallback: the command's name, and at most one argument.
    // `/Library/Developer/CommandLineTools/usr/bin/git` reads as `git`.
    const trimmed = [prog, ...words.slice(1, 2)].join(' ');
    return trimmed === '' ? 'running a command' : trimmed;
}
/** Last path segment only. */
function basename(p) {
    const i = p.lastIndexOf('/');
    return i === -1 ? p : p.slice(i + 1);
}
/**
 * `input_preview` is a JSON STRING of the tool parameters, possibly truncated.
 * A truncated JSON string does not parse, so this never throws — a failure just
 * means we have no parameters and the caller falls back to the bare tool name.
 */
function parseInputPreview(preview) {
    if (!preview)
        return {};
    try {
        const v = JSON.parse(preview);
        return typeof v === 'object' && v !== null ? v : {};
    }
    catch {
        return {};
    }
}
const SWARM_TOOLS = new Set(['swarm', 'read_board', 'post_message', 'swarm_wait', 'update_steps']);
function rawString(raw, key) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(raw);
    if (!m)
        return '';
    try {
        return oneLine(JSON.parse(`"${m[1]}"`));
    }
    catch {
        return oneLine(m[1]);
    }
}
function outputBody(output) {
    return (output ?? '').trim();
}
function parsed(body) {
    try {
        const v = JSON.parse(body);
        return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : null;
    }
    catch {
        return null;
    }
}
function inField(params, raw, key) {
    const v = params[key];
    return typeof v === 'string' && v.trim() !== '' ? oneLine(v) : rawString(raw, key);
}
function outField(body, json, key) {
    const v = json?.[key];
    return typeof v === 'string' && v.trim() !== '' ? oneLine(v) : rawString(body, key);
}
function boardEntries(body) {
    const json = parsed(body);
    const messages = json?.['messages'];
    const pairs = [];
    if (Array.isArray(messages)) {
        for (const m of messages) {
            if (m && typeof m === 'object') {
                const { seq, agent } = m;
                if (typeof seq === 'number')
                    pairs.push([seq, typeof agent === 'string' ? oneLine(agent) : '']);
            }
        }
        return { seqs: pairs.map((p) => p[0]), agents: unique(pairs.map((p) => p[1])), empty: messages.length === 0 };
    }
    for (const m of body.matchAll(/"seq"\s*:\s*(\d+)\s*,\s*"agent"\s*:\s*"([^"]*)"/g))
        pairs.push([Number(m[1]), m[2]]);
    return { seqs: pairs.map((p) => p[0]), agents: unique(pairs.map((p) => p[1])), empty: /"messages"\s*:\s*\[\s*\]/.test(body) };
}
const unique = (xs) => [...new Set(xs.filter((x) => x !== ''))];
function boardRange(output) {
    const { seqs } = boardEntries(outputBody(output));
    if (seqs.length === 0)
        return null;
    const lo = Math.min(...seqs);
    const hi = Math.max(...seqs);
    return lo === hi ? `#${lo}` : `#${lo}–#${hi}`;
}
function memberStates(body) {
    const json = parsed(body);
    const members = json?.['members'];
    const states = [];
    if (Array.isArray(members)) {
        for (const m of members) {
            if (!m || typeof m !== 'object')
                continue;
            const { role, state } = m;
            if (role !== 'coordinator' && typeof state === 'string')
                states.push(state);
        }
    }
    else {
        for (const m of body.matchAll(/\{[^{}]*\}/g)) {
            if (/"role"\s*:\s*"coordinator"/.test(m[0]))
                continue;
            const s = /"state"\s*:\s*"([^"]*)"/.exec(m[0]);
            if (s)
                states.push(s[1]);
        }
    }
    return states.length === 0 ? null : states;
}
function teamSummary(states) {
    const counts = new Map();
    for (const s of states)
        counts.set(s, (counts.get(s) ?? 0) + 1);
    const order = ['working', 'waiting'];
    const keys = [...order.filter((k) => counts.has(k)), ...[...counts.keys()].filter((k) => !order.includes(k))];
    return keys.map((k) => `${counts.get(k)} ${k}`).join(' · ');
}
function labelSwarmCall(tool, params, raw = '', output = '') {
    const body = outputBody(output);
    const json = parsed(body);
    const inp = (k) => inField(params, raw, k);
    switch (tool) {
        case 'swarm': {
            const action = inp('action');
            const name = inp('name');
            switch (action) {
                case 'add': {
                    const made = outField(body, json, 'name');
                    if (made === '')
                        return name === '' ? 'adding agent' : `adding ${name}`;
                    const model = outField(body, json, 'model_display_name');
                    return `added ${made}${model === '' ? '' : ` (${model})`}`;
                }
                case 'status': {
                    const states = memberStates(body);
                    return states === null ? 'checking team' : `checked team (${teamSummary(states)})`;
                }
                case 'models': return 'listed models';
                case 'title': {
                    const t = inp('title');
                    return t === '' ? 'named team' : `named team "${t}"`;
                }
                case 'kill': return name === '' ? 'stopped an agent' : `stopped ${name}`;
                case 'model': {
                    const model = inp('model');
                    return `switched ${name === '' ? 'an agent' : name}${model === '' ? '' : ` to ${model}`}`;
                }
                default: return action === '' ? 'using swarm' : `swarm ${action}`;
            }
        }
        case 'read_board': {
            if (body === '')
                return 'reading board';
            const { seqs, agents, empty } = boardEntries(body);
            if (seqs.length === 0)
                return empty ? 'board: nothing new' : 'reading board';
            const shown = agents.slice(0, 3).join(', ');
            return `board ${boardRange(output)}${shown === '' ? '' : ` · ${shown}${agents.length > 3 ? ` +${agents.length - 3}` : ''}`}`;
        }
        case 'post_message': {
            const seq = json?.['seq'] ?? /"seq"\s*:\s*(\d+)/.exec(body)?.[1];
            return seq === undefined ? 'posting to board' : `posted #${String(seq)}`;
        }
        case 'swarm_wait': return 'waiting on team';
        default: {
            const statuses = [...raw.matchAll(/"status"\s*:\s*"(done|in_progress|pending)"/g)].map((m) => m[1]);
            return statuses.length === 0 ? 'updating plan' : `plan ${statuses.filter((s) => s === 'done').length}/${statuses.length} done`;
        }
    }
}const READ_TOOLS = new Set(['view_file', 'read', 'read_file', 'list_dir', 'ls', 'list', 'notebookread', 'readmediafile']);
const SEARCH_TOOLS = new Set(['grep_search', 'grep', 'glob', 'find_by_name', 'search_files', 'find_files', 'codebase_search', 'search_web', 'web_search', 'websearch', 'webfetch', 'fetchurl']);
const EDIT_TOOLS = new Set(['write_to_file', 'replace_file_content', 'edit', 'edit_file', 'write', 'write_file', 'create_file', 'str_replace_editor', 'multiedit', 'notebookedit', 'patch', 'file_change', 'apply_patch']);
const COMMAND_TOOLS = new Set(['run_command', 'bash', 'shell', 'command_execution', 'exec']);
const PATH_KEYS = ['AbsolutePath', 'TargetFile', 'Path', 'file_path', 'filePath', 'notebook_path', 'path'];
const COMMAND_KEYS = ['CommandLine', 'command', 'cmd'];
/**
 * `/bin/zsh -lc 'cat x'` and `bash -lc "…"` → the command inside. codex names a shell call by its command line.
 * A stored preview is cut short and loses its closing quote; the command is still the inside.
 */
function unwrapShell(command) {
    const m = /^\s*(?:\S*\/)?(?:ba|z|)sh\s+-l?c\s+(['"])([\s\S]*)$/.exec(command);
    if (!m)
        return command;
    const inner = m[2].trimEnd();
    return inner.endsWith(m[1]) ? inner.slice(0, -1) : inner;
}
const TEST_RE = /\b(?:pytest|jest|vitest|mocha|tox|nox|rspec|phpunit|ctest|unittest)\b|\b(?:cargo|go|npm|pnpm|yarn|bun|deno|dotnet|mvn|gradle|swift|mix)\s+(?:run\s+)?(?:test|nextest|verify)\b|\bmake\s+(?:test|check)\b|\bnode\s+--test\b/;
const SEARCH_PROGS = new Set(['grep', 'rg', 'ag', 'ack', 'find', 'fd']);
/** Steps that prepare a shell rather than do the work. */
const SETUP_PROGS = new Set(['cd', 'pushd', 'popd', 'export', 'unset', 'source', '.', 'set', 'ulimit']);
const READ_PROGS = new Set(['cat', 'sed', 'head', 'tail', 'nl', 'less', 'ls', 'tree', 'wc']);
function classifyCommand(raw) {
    // A leading `!` negates the exit status; it is not the program.
    const command = unwrapShell(raw).replace(/\s+/g, ' ').trim().replace(/^!\s*/, '');
    const segments = command.split(/\s*(?:&&|\|\||;|\|)\s*/).filter((s) => s !== '');
    const program = (segment) => segment.split(' ').filter((w) => w !== '' && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    // `unset VIRTUAL_ENV; uv run pytest`: the setup step is not what the command does.
    const first = segments.find((s) => !SETUP_PROGS.has(basename(program(s)[0] ?? ''))) ?? segments[0] ?? command;
    const words = program(first);
    const prog = basename(words[0] ?? '');
    const sub = subcommand(words);
    if (prog === 'git' && sub === 'grep')
        return { kind: 'search', label: 'git grep' };
    if (SEARCH_PROGS.has(prog))
        return { kind: 'search', label: humanCommand(first) };
    if (READ_PROGS.has(prog))
        return { kind: 'read', label: humanCommand(first) };
    if (TEST_RE.test(command))
        return { kind: 'test', label: 'running tests' };
    return { kind: 'command', label: humanCommand(first) };
}
/** Global options that take a value, so `git -C dir grep` finds `grep`, not `dir`. */
const VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
function subcommand(words) {
    for (let i = 1; i < words.length; i += 1) {
        const w = words[i];
        if (VALUE_OPTIONS.has(w)) {
            i += 1;
            continue;
        }
        if (!w.startsWith('-'))
            return w;
    }
    return '';
}
function firstString(params, keys, raw = '') {
    for (const k of keys) {
        const v = params[k];
        if (typeof v === 'string' && v.trim() !== '')
            return v;
    }
    // A long input (a Write's file body) arrives truncated and no longer parses;
    // its leading keys are still readable.
    for (const k of keys) {
        const m = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(raw);
        if (m) {
            try {
                return JSON.parse(`"${m[1]}"`);
            }
            catch {
                return m[1];
            }
        }
    }
    return '';
}
/**
 * A short name for an in-flight tool call, as a reader would type it: the
 * command line's first step for a shell tool (`cargo test`), else the tool
 * name. Used for liveness text ("in `cargo test` 16m").
 */
function toolLabel(tool, input, max = 40) {
    const lower = tool.trim().toLowerCase();
    if (COMMAND_TOOLS.has(lower)) {
        const command = unwrapShell(firstString(parseInputPreview(input), COMMAND_KEYS, input ?? '')).replace(/\s+/g, ' ').trim();
        const first = command.split(/\s*(?:&&|\|\||;|\|)\s*/).find((s) => s !== '') ?? '';
        if (first !== '')
            return oneLine(first, max);
    }
    return oneLine(tool, max);
}
/**
 * One tool call → its kind and a phrase. Every provider's tool vocabulary:
 * agy (view_file, run_command, …), claude (Read, Edit, Bash, …), opencode (read,
 * edit, bash, …), codex (a shell command line as the tool, or file_change) and
 * kimi (Read, Write, Edit, Grep, Glob, Bash, … — PascalCase, matched lowercased).
 * Input may be truncated JSON; a parse failure falls back to the bare tool name.
 */
function classify(tool, input, output) {
    const params = parseInputPreview(input);
    const name = tool.trim();
    const lower = name.toLowerCase();
    const path = firstString(params, PATH_KEYS, input ?? '');
    const file = path === '' ? '' : basename(path);
    if (COMMAND_TOOLS.has(lower))
        return classifyCommand(firstString(params, COMMAND_KEYS, input ?? ''));
    if (EDIT_TOOLS.has(lower)) {
        if (lower === 'file_change') {
            const changes = Array.isArray(params['changes']) ? params['changes'] : [];
            const first = changes.map((c) => (c && typeof c === 'object' ? c['path'] : undefined))
                .find((p) => typeof p === 'string');
            return { kind: 'edit', label: first ? `editing ${oneLine(basename(first))}` : 'editing files', ...(first ? { path: first } : {}) };
        }
        return { kind: 'edit', label: file ? `editing ${oneLine(file)}` : 'editing', ...(path ? { path } : {}) };
    }
    if (READ_TOOLS.has(lower)) {
        const listing = lower === 'list_dir' || lower === 'ls' || lower === 'list';
        return { kind: 'read', label: file ? `${listing ? 'listing' : 'reading'} ${oneLine(file)}` : 'reading', ...(path && !listing ? { path } : {}) };
    }
    if (SEARCH_TOOLS.has(lower)) {
        const query = oneLine(firstString(params, ['Query', 'Pattern', 'pattern', 'query', 'url'], input ?? ''));
        const short = query.length > 24 ? `${oneLine(query, 23)}…` : query;
        return { kind: 'search', label: short ? `searching ${short}` : 'searching' };
    }
    if (SWARM_TOOLS.has(name))
        return { kind: 'other', label: labelSwarmCall(name, params, input ?? '', '') };
    // codex: the tool IS the command line.
    if (/\s/.test(name) || /^(?:\S*\/)?(?:ba|z)?sh$/.test(name))
        return classifyCommand(name);
    return { kind: 'other', label: describeTool(name, params) };
}
function relativeToWorkspace(p, roots) {
    const bases = roots.map((r) => r.replace(/\/+$/, '')).filter((b) => b !== '');
    if (bases.length === 0 || !p.startsWith('/'))
        return p;
    const base = bases.find((b) => p.startsWith(`${b}/`));
    return base === undefined ? null : p.slice(base.length + 1);
}
const REPEAT_MIN = 4;
/** Accumulates one job's tool calls into a ProgressDigest. Feed it every activity start and end. */
class ProgressTracker {
    steps = new Map();
    /**
     * Steps whose first ACTIVITY event carried no input. A provider can split the
     * call into "started, parameters not yet known" and "updated, here they are";
     * such a step is classified but not counted until the input arrives, so a
     * later update can upgrade it without double-counting.
     */
    provisional = new Set();
    read = new Set();
    editedSet = new Set();
    edited = [];
    /** Edits whose file the tool did not name (codex file_change's shape is unverified): still edits. */
    unnamedEdits = 0;
    searches = 0;
    commands = 0;
    testRuns = 0;
    lastTestFailed = false;
    recent = [];
    repeatKey = '';
    repeatLabel = '';
    repeatCount = 0;
    activeTest = false;
    /** A tool call began. Repeated starts of one step (ACTIVE then DONE) are counted once. */
    start(stepIndex, tool, input) {
        // Codex passes the shell command line as `tool` with no separate `input`.
        const effectiveInput = (input ?? '').trim() !== '' ? input : (/\s/.test(tool.trim()) ? tool.trim() : '');
        const hasInput = effectiveInput !== '';
        const seen = this.steps.get(stepIndex);
        if (seen !== undefined) {
            // The parameters arrived after the step was first seen: classify for real.
            if (!this.provisional.has(stepIndex) || !hasInput)
                return;
            this.provisional.delete(stepIndex);
            const upgraded = classify(tool, input);
            this.steps.set(stepIndex, upgraded);
            this.apply(upgraded, effectiveInput);
            return;
        }
        const c = classify(tool, input);
        this.steps.set(stepIndex, c);
        if (!hasInput) {
            // No input means we do not know what ran. Remember the step so `end()`
            // keeps its verdict, but do not count a likely-misleading call.
            this.provisional.add(stepIndex);
            this.resetRepeat();
            return;
        }
        this.apply(c, effectiveInput);
    }
    apply(c, input) {
        switch (c.kind) {
            case 'read':
                if (c.path)
                    this.read.add(c.path);
                break;
            case 'search':
                this.searches += 1;
                break;
            case 'edit':
                if (c.path) {
                    if (this.editedSet.has(c.path))
                        this.edited = this.edited.filter((p) => p !== c.path);
                    this.editedSet.add(c.path);
                    this.edited.push(c.path);
                }
                else
                    this.unnamedEdits += 1;
                break;
            case 'test':
                this.testRuns += 1;
                this.activeTest = true;
                break;
            case 'command':
                this.commands += 1;
                break;
        }
        if (c.kind !== 'other')
            this.recent = [...this.recent, c].slice(-8);
        // An unclassified call is not a repeat of anything: "repeating editing ×17"
        // is not a fact about the worker, it is a fact about a missing input.
        if (c.kind === 'other') {
            this.resetRepeat();
            return;
        }
        const key = `${c.kind}\u0000${c.label}\u0000${input ?? ''}`;
        if (key === this.repeatKey)
            this.repeatCount += 1;
        else {
            this.repeatKey = key;
            this.repeatLabel = c.label;
            this.repeatCount = 1;
        }
    }
    resetRepeat() {
        this.repeatKey = '';
        this.repeatLabel = '';
        this.repeatCount = 0;
    }
    /** A tool call ended. Only an explicit error marks a test run failed. */
    end(stepIndex, tool, input, status) {
        this.start(stepIndex, tool, input);
        const c = this.steps.get(stepIndex);
        if (c.kind === 'test') {
            this.lastTestFailed = status === 'error';
            this.activeTest = false;
        }
    }
    digest(cwd = '', realCwd = '') {
        const inside = this.editedPaths(cwd, realCwd);
        return {
            phase: this.phase(),
            filesRead: this.read.size,
            searches: this.searches,
            edited: inside.slice(-8),
            editedCount: inside.length + this.unnamedEdits,
            commands: this.commands,
            testRuns: this.testRuns,
            lastTestFailed: this.lastTestFailed,
            repeat: this.repeatCount >= REPEAT_MIN ? { label: this.repeatLabel, count: this.repeatCount } : null,
        };
    }
    editedPaths(cwd = '', realCwd = '') {
        const inside = this.edited.map((p) => relativeToWorkspace(p, [cwd, realCwd])).filter((p) => p !== null);
        return inside.filter((p, i) => inside.lastIndexOf(p) === i);
    }
    /** From a window of recent calls, not the last one alone, so the phase does not flicker. */
    phase() {
        const last = this.recent.at(-1);
        if (last === undefined)
            return 'starting';
        if (this.activeTest || last.kind === 'test')
            return 'testing';
        if (this.recent.some((c) => c.kind === 'edit'))
            return 'editing';
        if (last.kind === 'command')
            return 'running';
        return 'exploring';
    }
}/**
 * agy-team.ts — observes the sub-agents an agy worker starts (a /swarm, or
 * invoke_subagent helpers) from agy's own on-disk state, read-only.
 *
 * CONTRACT (implemented by the reader; callers rely only on this):
 *   - `createAgyTeamReader({ conversationId, cwd })` is cheap and never throws.
 *   - `poll(nowMs)` reads what changed since the last poll and returns the full
 *     current snapshot, or `null` when the conversation has no sub-agents or
 *     agy's files are missing or not in the expected shape. Never throws.
 *   - It never writes, never opens a network connection, and reads only under
 *     `agyBrainRoot()`.
 *
 * WHAT AGY WRITES, under `<brain>/<conv>/.system_generated/`:
 *   - `swarm/` only when the conversation coordinates a swarm: `members.json`
 *     (roster, rewritten in place), `board.jsonl` (append-only posts; a rewrite
 *     restarts it), `plan.json` (optional task lines).
 *   - `subagents/<child>.json` per invoke_subagent child (and per swarm worker).
 *   - Each member's own `logs/chunks/transcript/NNNNNNNN.jsonl`: one step per
 *     line, cut into fixed-size slices of ONE byte stream, so a line can span
 *     two chunk files. The reader tails the stream by (chunk, offset) and holds
 *     the unfinished line's bytes until its newline lands.
 *
 * Member state follows agy's own swarm board (`board.StateOf`): killed if the
 * roster says so; waiting when the member's run has stopped (its newest step is
 * a reply with no tool calls, or the results of a batch including `swarm_wait`
 * whose own result is DONE); else working.
 */
function agyBrainRoot() {
    return process.env['AGENT_SMITH_AGY_BRAIN'] ?? path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');
}
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CHUNK_RE = /^\d{1,12}\.jsonl$/;
const TEXT_CAP = 2_000;
const EVENT_CAP = 200;
const POLL_BUDGET = 8 << 20;
const STREAM_BUDGET = 2 << 20;
const REWRITE_SIGNATURE_BYTES = 256;
const NL = 0x0a;
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);
const cap = (s) => (s.length > TEXT_CAP ? s.slice(0, TEXT_CAP) : s);
const firstLine = (s) => oneLine(s.split('\n').find((l) => l.trim() !== '') ?? '', 200);
const timeMs = (v) => {
    const ms = typeof v === 'string' ? Date.parse(v) : NaN;
    return Number.isFinite(ms) ? ms : null;
};
function readRange(file, start, length) {
    const buf = Buffer.alloc(length);
    const fd = openSync(file, 'r');
    try {
        let got = 0;
        while (got < length) {
            const n = readSync(fd, buf, got, length - got, start + got);
            if (n === 0)
                break;
            got += n;
        }
        return got === length ? buf : buf.subarray(0, got);
    }
    finally {
        closeSync(fd);
    }
}
function statFile(file) {
    try {
        const st = statSync(file);
        return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
    }
    catch {
        return null;
    }
}
function sizeOf(file) {
    return statFile(file)?.size ?? null;
}
function sameStart(file, sig) {
    return sig === null || readRange(file, 0, sig.length).equals(sig);
}
class JsonFiles {
    cache = new Map();
    readKeepingLastGood(file) {
        let st;
        try {
            st = statSync(file);
        }
        catch {
            this.cache.delete(file);
            return undefined;
        }
        const hit = this.cache.get(file);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size)
            return hit.value;
        try {
            const value = JSON.parse(readRange(file, 0, st.size).toString('utf8'));
            this.cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
            return value;
        }
        catch {
            return hit?.value;
        }
    }
    mtimeOf(file) {
        return this.cache.get(file)?.mtimeMs ?? null;
    }
    forget(keep) {
        for (const file of this.cache.keys())
            if (!keep(file))
                this.cache.delete(file);
    }
}
class Utf8LineBuffer {
    partialLine = Buffer.alloc(0);
    feed(chunk, onLine) {
        const data = this.partialLine.length === 0 ? chunk : Buffer.concat([this.partialLine, chunk]);
        const end = data.lastIndexOf(NL);
        if (end === -1) {
            this.partialLine = Buffer.from(data);
            return true;
        }
        this.partialLine = Buffer.from(data.subarray(end + 1));
        for (const line of data.subarray(0, end).toString('utf8').split('\n')) {
            if (line.trim() !== '' && !onLine(line))
                return false;
        }
        return true;
    }
}
function parseLine(line) {
    try {
        const v = JSON.parse(line);
        return isObj(v) ? v : null;
    }
    catch {
        return null;
    }
}
/** The compact transcript JSON-quotes each argument value (`"since":"9"`), and cuts a long one short, closing quote and all. */
function unquote(v) {
    if (typeof v !== 'string')
        return v;
    const s = v.trim();
    if (s.startsWith('"')) {
        try {
            return JSON.parse(s);
        }
        catch { }
        const body = s.length >= 2 && s.endsWith('"') ? s.slice(1, -1) : s.slice(1);
        const closed = body.replace(/\\+$/, (m) => (m.length % 2 === 1 ? m.slice(1) : m));
        try {
            return JSON.parse(`"${closed}"`);
        }
        catch {
            return body;
        }
    }
    if (/^-?\d+(?:\.\d+)?$/.test(s))
        return Number(s);
    if (s === 'true' || s === 'false')
        return s === 'true';
    return v;
}
function decodeArgs(args) {
    if (!isObj(args))
        return {};
    const out = {};
    for (const [k, v] of Object.entries(args))
        out[k] = unquote(v);
    return out;
}
/** A tool result's content opens with `Created At:` / `Completed At:` lines (once per call in a batch). */
function stripStamps(content) {
    return content.replace(/^(?:(?:Created|Completed) At:[^\n]*\n?)+/, '');
}
const BOARD_TOOLS = { swarm_wait: 'waiting for posts', read_board: 'reading the board', post_message: 'posting' };
const BG_TASK_RE = /Tool is running as a background task with task id:\s*(\S+)/;
const BG_DESC_RE = /^Task Description:\s*(.+)$/m;
const BG_DONE_RE = /Task id "([^"]+)" finished with result:/g;
function postedSeq(content) {
    const m = /"status"\s*:\s*"posted"\s*,\s*"seq"\s*:\s*(\d+)/.exec(content);
    return m ? Number(m[1]) : null;
}
class MemberAggregate {
    startedAt = null;
    lastEventAt = null;
    model = null;
    tokensOut = null;
    toolCount = 0;
    events = [];
    truncated = false;
    planner = null;
    lastType = '';
    lastReply = null;
    lastReplySequence = null;
    brief = null;
    bgTasks = new Map();
    parentConv;
    constructor(parentConv) { this.parentConv = parentConv; }
    // agy logs a few steps out of order (a planner step after the input that followed it), so step_index is not a rewrite signal.
    add(step) {
        const index = Number(step['step_index']);
        if (!Number.isFinite(index))
            return;
        const type = String(step['type'] ?? '');
        const at = str(step['created_at']) ?? '';
        const ms = timeMs(at);
        if (ms !== null) {
            this.startedAt ??= ms;
            this.lastEventAt = Math.max(this.lastEventAt ?? ms, ms);
        }
        this.lastType = type;
        if (type === 'PLANNER_RESPONSE')
            this.addPlanner(step, index, at);
        else if (type === 'GENERIC')
            this.addResult(step, index);
        else {
            if (this.planner)
                this.planner.onlyResults = false;
            const content = str(step['content']);
            if (type === 'SYSTEM_MESSAGE' && content !== null)
                this.closeBgTasks(content);
            if (this.brief === null)
                this.brief = this.briefFrom(type, content);
        }
    }
    closeBgTasks(content) {
        if (this.bgTasks.size === 0)
            return;
        BG_DONE_RE.lastIndex = 0;
        for (let m = BG_DONE_RE.exec(content); m !== null; m = BG_DONE_RE.exec(content)) {
            this.bgTasks.delete(m[1]);
        }
    }
    addPlanner(step, index, at) {
        const out = step['output_tokens'];
        if (typeof out === 'number' && Number.isFinite(out))
            this.tokensOut = (this.tokensOut ?? 0) + out;
        this.model = str(step['model']) ?? this.model;
        const raw = Array.isArray(step['tool_calls']) ? step['tool_calls'] : [];
        const calls = raw.filter(isObj).map((c) => {
            const name = String(c['name'] ?? '');
            const decoded = decodeArgs(c['args']);
            const killTaskId = name === 'manage_task' && decoded['Action'] === 'kill' && typeof decoded['TaskId'] === 'string'
                ? decoded['TaskId']
                : undefined;
            return killTaskId !== undefined
                ? { name, input: JSON.stringify(decoded), killTaskId }
                : { name, input: JSON.stringify(decoded) };
        });
        this.toolCount += calls.length;
        const content = str(step['content']);
        if (content !== null && content.trim() !== '')
            this.push({ sequence: index, kind: 'assistant', at, text: cap(content) });
        if (calls.length === 0) {
            this.lastReply = content ?? '';
            this.lastReplySequence = index;
        }
        const tools = calls.map((c, i) => ({
            sequence: index + 1 + i, kind: 'tool', at, stepIndex: index + 1 + i, tool: c.name, input: cap(c.input), output: '', state: 'active',
        }));
        for (const t of tools)
            this.push(t);
        this.planner = { calls, tools, results: [], onlyResults: true };
    }
    addResult(step, index) {
        const p = this.planner;
        if (!p || p.results.length >= p.calls.length)
            return;
        const call = p.calls[p.results.length];
        const status = String(step['status'] ?? '');
        const content = stripStamps(String(step['content'] ?? ''));
        const ev = p.tools[p.results.length];
        ev.sequence = index;
        ev.stepIndex = index;
        ev.output = cap(content);
        ev.state = status === 'DONE' ? 'done' : status === 'ERROR' ? 'error' : 'active';
        if (status === 'RUNNING' && call.name !== 'schedule') {
            const m = BG_TASK_RE.exec(content);
            if (m) {
                const desc = BG_DESC_RE.exec(content)?.[1]?.trim();
                const label = classify(call.name, call.input).label || (desc ? oneLine(desc, 60) : call.name);
                this.bgTasks.set(m[1], label);
            }
        }
        else if (status === 'DONE' && call.killTaskId !== undefined) {
            this.bgTasks.delete(call.killTaskId);
        }
        p.results.push({ status, content });
    }
    /** A sub-agent's brief is the first message its parent sent: `[Message] … sender=<parent> … content=<brief>`. */
    briefFrom(type, content) {
        if (content === null)
            return null;
        if (type === 'USER_INPUT')
            return content.trim();
        if (type !== 'SYSTEM_MESSAGE')
            return null;
        const m = /\[Message\][^\n]*?\bsender=(\S+)[^\n]*?\bcontent=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(content);
        return m && m[1] === this.parentConv ? m[2].trim() : null;
    }
    push(ev) {
        this.events.push(ev);
        if (this.events.length > EVENT_CAP) {
            this.events.splice(0, this.events.length - EVENT_CAP);
            this.truncated = true;
        }
    }
    /** agy's turnEnded: a reply with no tool calls, or a batch with swarm_wait whose own result is DONE. */
    runStopped() {
        if (this.lastType === 'PLANNER_RESPONSE')
            return this.planner?.calls.length === 0;
        const p = this.planner;
        if (this.lastType !== 'GENERIC' || !p || !p.onlyResults)
            return false;
        const wait = p.calls.findIndex((c) => c.name === 'swarm_wait');
        return wait >= 0 && p.results.length >= p.calls.length && p.results[wait].status === 'DONE';
    }
    finalReply() {
        return this.lastType === 'PLANNER_RESPONSE' && this.planner?.calls.length === 0 ? this.lastReply : null;
    }
    timeline(withoutFinalReply) {
        const reply = withoutFinalReply ? this.lastReplySequence : null;
        return this.events.filter((e) => !(e.kind === 'assistant' && e.sequence === reply)).map((e) => ({ ...e }));
    }
    hasOpenBgTask() {
        return this.bgTasks.size > 0;
    }
    latestBgTask() {
        let last = null;
        for (const label of this.bgTasks.values())
            last = label;
        return last;
    }
    activity() {
        const p = this.planner;
        if (!p)
            return null;
        if (p.calls.length === 0)
            return this.latestBgTask() ?? 'replied';
        const post = p.calls.findIndex((c) => c.name === 'post_message');
        const seq = post >= 0 && p.results[post] ? postedSeq(p.results[post].content) : null;
        if (seq !== null)
            return `posted #${seq}`;
        const last = p.calls[p.calls.length - 1];
        return BOARD_TOOLS[last.name] ?? classify(last.name, last.input).label;
    }
}
class Transcript {
    log;
    files = [];
    sig = null;
    index = 0;
    offset = 0;
    lines = new Utf8LineBuffer();
    logsDir;
    parentConv;
    constructor(logsDir, parentConv) {
        this.logsDir = logsDir;
        this.parentConv = parentConv;
        this.log = new MemberAggregate(parentConv);
    }
    get partial() { return this.lines.partialLine.length > 0; }
    reset() {
        this.log = new MemberAggregate(this.parentConv);
        this.files = [];
        this.sig = null;
        this.index = 0;
        this.offset = 0;
        this.lines = new Utf8LineBuffer();
    }
    listFiles() {
        const dir = path.join(this.logsDir, 'chunks', 'transcript');
        try {
            return readdirSync(dir).filter((n) => CHUNK_RE.test(n)).sort().map((n) => path.join(dir, n));
        }
        catch {
            const single = path.join(this.logsDir, 'transcript.jsonl');
            return sizeOf(single) === null ? [] : [single];
        }
    }
    read(budget) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const used = this.readOnce(budget);
            if (used !== null)
                return used;
            this.reset();
        }
        return 0;
    }
    readOnce(budget) {
        const files = this.listFiles();
        if (this.files.length > 0 && files[this.index] !== this.files[this.index])
            return null;
        this.files = files;
        if (files.length > 0 && !sameStart(files[0], this.sig))
            return null;
        if (files.length > 0 && (this.sig === null || this.sig.length < REWRITE_SIGNATURE_BYTES))
            this.sig = readRange(files[0], 0, Math.min(sizeOf(files[0]) ?? 0, REWRITE_SIGNATURE_BYTES));
        let used = 0;
        while (this.index < files.length && used < budget) {
            const size = sizeOf(files[this.index]);
            if (size === null || size < this.offset)
                return null;
            const n = Math.min(size - this.offset, budget - used, STREAM_BUDGET);
            if (n > 0) {
                const chunk = readRange(files[this.index], this.offset, n);
                this.offset += chunk.length;
                used += chunk.length;
                this.lines.feed(chunk, (line) => { const step = parseLine(line); if (step)
                    this.log.add(step); return true; });
                if (chunk.length < n)
                    break;
            }
            if (this.offset < size)
                break;
            if (this.index + 1 >= files.length)
                break;
            this.index += 1;
            this.offset = 0;
        }
        return used;
    }
}
class Board {
    head = null;
    mtimeMs = null;
    lastPosts = new Map();
    briefs = new Map();
    offset = 0;
    sig = null;
    lines = new Utf8LineBuffer();
    file;
    constructor(file) { this.file = file; }
    reset() {
        this.head = null;
        this.mtimeMs = null;
        this.lastPosts.clear();
        this.briefs.clear();
        this.offset = 0;
        this.sig = null;
        this.lines = new Utf8LineBuffer();
    }
    read(budget, coordinator) {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const used = this.readOnce(budget, coordinator);
            if (used !== null)
                return used;
            this.reset();
        }
        return 0;
    }
    readOnce(budget, coordinator) {
        const st = statFile(this.file);
        if (st === null) {
            this.mtimeMs = null;
            return this.offset === 0 ? 0 : null;
        }
        const { size, mtimeMs } = st;
        if (size < this.offset)
            return null;
        if (!sameStart(this.file, this.sig))
            return null;
        this.mtimeMs = mtimeMs;
        if (this.sig === null || this.sig.length < REWRITE_SIGNATURE_BYTES)
            this.sig = readRange(this.file, 0, Math.min(size, REWRITE_SIGNATURE_BYTES));
        const n = Math.min(size - this.offset, budget);
        if (n <= 0)
            return 0;
        const firstPass = this.offset === 0;
        const chunk = readRange(this.file, this.offset, n);
        this.offset += chunk.length;
        const ok = this.lines.feed(chunk, (line) => {
            const post = parseLine(line);
            if (!post)
                return true;
            const seq = Number(post['seq']);
            if (!Number.isFinite(seq))
                return true;
            if (this.head !== null && seq <= this.head)
                return firstPass;
            this.head = seq;
            const agent = String(post['agent'] ?? '');
            const text = String(post['text'] ?? '');
            this.lastPosts.set(agent, { seq, text });
            if (post['kind'] === 'brief' || agent === coordinator)
                this.recordMentionBrief(text);
            return true;
        });
        return ok ? chunk.length : null;
    }
    recordMentionBrief(text) {
        const names = [];
        let rest = text;
        for (let m = /^\s*@([A-Za-z0-9_.-]+)\s+/.exec(rest); m; m = /^\s*@([A-Za-z0-9_.-]+)\s+/.exec(rest)) {
            names.push(m[1]);
            rest = rest.slice(m[0].length);
        }
        for (const name of names)
            if (name !== 'all' && !this.briefs.has(name))
                this.briefs.set(name, rest.trim());
    }
}
/** `gemini-4-neon-high` → `Gemini 4 Neon (High)`. */
function agyModelLabel(model) {
    if (model === null || !/^[a-z0-9]+(?:-[a-z0-9.]+)+$/.test(model))
        return null;
    const words = model.split('-').map((w) => w[0].toUpperCase() + w.slice(1));
    const effort = /^(?:minimal|low|medium|high|xhigh|max)$/i.test(words[words.length - 1]) ? words.pop() : null;
    return effort ? `${words.join(' ')} (${effort})` : words.join(' ');
}
function nameFromRoleLine(role, id) {
    if (role === null)
        return id.slice(0, 8);
    const m = /^Swarm Worker \(([^)]+)\)$/.exec(role);
    return m ? m[1] : fitCell(oneLine(role), 28).trimEnd();
}
function createAgyTeamReader(options) {
    const root = path.resolve(options.brainRoot ?? agyBrainRoot());
    const conv = options.conversationId;
    const base = path.join(root, conv, '.system_generated');
    const swarmDir = path.join(base, 'swarm');
    const subDir = path.join(base, 'subagents');
    const json = new JsonFiles();
    const transcripts = new Map();
    const wokeAt = new Map();
    let board = null;
    const isDir = (p) => { try {
        return statSync(p).isDirectory();
    }
    catch {
        return false;
    } };
    function swarmSeats() {
        const membersFile = path.join(swarmDir, 'members.json');
        const roster = json.readKeepingLastGood(membersFile);
        if (!isObj(roster) || !isObj(roster['members']))
            return null;
        const seats = [];
        let coordinator = null;
        let order = 0;
        for (const [name, m] of Object.entries(roster['members'])) {
            if (!isObj(m))
                continue;
            const memberConv = str(m['conversation_id']);
            if (memberConv === conv || m['role'] === 'coordinator') {
                coordinator = name;
                continue;
            }
            const model = str(m['applied_model']) ?? str(m['model']) ?? str(m['desired_model']);
            seats.push({
                id: name, name, role: str(m['role']) ?? 'worker', conv: memberConv && SAFE_SEGMENT_RE.test(memberConv) ? memberConv : null,
                model, killed: m['killed'] === true, wakeMode: str(m['wake_mode']), order: order++,
            });
        }
        return { seats, title: str(roster['title']), coordinator, membersMtimeMs: json.mtimeOf(membersFile) };
    }
    function subagentSeats() {
        let names;
        try {
            names = readdirSync(subDir).filter((n) => n.endsWith('.json')).sort();
        }
        catch {
            return [];
        }
        const seats = [];
        for (const n of names) {
            const file = path.join(subDir, n);
            const j = json.readKeepingLastGood(file);
            if (!isObj(j))
                continue;
            const child = str(j['conversationId']);
            if (child === null || !SAFE_SEGMENT_RE.test(child))
                continue;
            const desc = isObj(j['subagentDescriptor']) ? j['subagentDescriptor'] : {};
            const role = str(desc['role']) ?? str(desc['typeName']);
            const spawn = Number(j['spawnStepIndex']);
            seats.push({
                id: child, name: nameFromRoleLine(role, child), role: role ?? 'sub-agent', conv: child, model: null,
                killed: j['state'] === 'SUBAGENT_STATE_KILLED', wakeMode: null,
                order: Number.isFinite(spawn) ? spawn : Number.MAX_SAFE_INTEGER,
            });
        }
        json.forget((f) => path.dirname(f) !== subDir || names.includes(path.basename(f)));
        return seats.sort((a, b) => a.order - b.order);
    }
    function transcriptFor(memberConv) {
        let t = transcripts.get(memberConv);
        if (!t) {
            t = new Transcript(path.join(root, memberConv, '.system_generated', 'logs'), conv);
            transcripts.set(memberConv, t);
        }
        return t;
    }
    function stateOf(seat, t, swarm) {
        const log = t?.log ?? null;
        const hasSteps = log !== null && log.lastType !== '';
        const stopped = hasSteps && !t.partial && log.runStopped();
        const bgOpen = log !== null && log.hasOpenBgTask();
        if (swarm) {
            if (seat.killed)
                return 'killed';
            if (bgOpen || seat.wakeMode === 'working')
                return 'working';
            if (hasSteps)
                return stopped ? 'waiting' : 'working';
            return seat.wakeMode === 'mentions' || seat.wakeMode === 'anything' ? 'waiting' : 'working';
        }
        // A sub-agent's final reply is its result; agy marks it KILLED once reaped, which is not a failure.
        if (stopped && log.finalReply() !== null && !bgOpen)
            return 'done';
        if (seat.killed)
            return 'killed';
        if (bgOpen)
            return 'working';
        return stopped ? 'waiting' : 'working';
    }
    function poll(nowMs) {
        if (!SAFE_SEGMENT_RE.test(conv))
            return null;
        const swarm = isDir(swarmDir);
        if (!swarm && !isDir(subDir))
            return null;
        let seats;
        let title = null;
        let coordinator = null;
        let membersMtimeMs = null;
        if (swarm) {
            const s = swarmSeats();
            if (s === null)
                return null;
            ({ seats, title, coordinator, membersMtimeMs } = s);
        }
        else {
            seats = subagentSeats();
        }
        if (seats.length === 0)
            return null;
        let budget = POLL_BUDGET;
        if (swarm) {
            board ??= new Board(path.join(swarmDir, 'board.jsonl'));
            budget -= board.read(budget, coordinator);
        }
        const plan = swarm ? json.readKeepingLastGood(path.join(swarmDir, 'plan.json')) : undefined;
        const tasks = isObj(plan) && isObj(plan['tasks']) ? plan['tasks'] : {};
        const live = new Set(seats.map((s) => s.conv).filter((c) => c !== null));
        for (const c of transcripts.keys())
            if (!live.has(c))
                transcripts.delete(c);
        const seatNames = new Set(seats.map((s) => s.name));
        for (const name of wokeAt.keys())
            if (!seatNames.has(name))
                wokeAt.delete(name);
        for (const seat of seats) {
            if (seat.conv === null)
                continue;
            budget -= transcriptFor(seat.conv).read(Math.max(0, budget));
        }
        const members = [];
        const views = [];
        for (const seat of seats) {
            const t = seat.conv ? transcripts.get(seat.conv) ?? null : null;
            const log = t?.log ?? null;
            const hasSteps = log !== null && log.lastType !== '';
            const stopped = hasSteps && !t.partial && log.runStopped();
            if (swarm && seat.wakeMode === 'working' && !seat.killed) {
                if (!wokeAt.has(seat.name) && membersMtimeMs !== null && (!hasSteps || stopped)) {
                    wokeAt.set(seat.name, Math.floor(membersMtimeMs));
                }
            }
            else {
                wokeAt.delete(seat.name);
            }
            const woke = wokeAt.get(seat.name) ?? null;
            const brief = (swarm ? board?.briefs.get(seat.name) : undefined) ?? log?.brief ?? null;
            const post = swarm ? board?.lastPosts.get(seat.name) ?? null : null;
            const taskLine = str(tasks[seat.name]);
            const model = seat.model ?? log?.model ?? null;
            members.push({
                id: seat.id, name: seat.name, role: seat.role, model, modelLabel: agyModelLabel(model),
                task: taskLine !== null ? firstLine(taskLine) : brief !== null ? firstLine(brief) || null : null,
                state: stateOf(seat, t, swarm),
                activity: log?.activity() ?? null,
                toolCount: log?.toolCount ?? 0,
                tokensOut: log?.tokensOut ?? null,
                startedAt: log?.startedAt ?? null,
                lastEventAt: log?.lastEventAt ?? null,
                ...(woke !== null ? { wokeAt: woke } : {}),
                lastPost: post ? { seq: post.seq, text: firstLine(post.text) } : null,
            });
            const reply = post === null ? log?.finalReply() ?? null : null;
            views.push({
                schema: 1, id: seat.id, name: seat.name, brief,
                report: post?.text ?? reply,
                timeline: log?.timeline(reply !== null) ?? [],
                truncated: log?.truncated ?? false,
            });
        }
        const boardUpdatedAt = swarm && board !== null && board.head !== null && board.mtimeMs !== null
            ? Math.floor(board.mtimeMs)
            : null;
        return {
            team: {
                schema: 1,
                source: swarm ? 'agy-swarm' : 'agy-subagents',
                title,
                boardHead: board?.head ?? null,
                boardUpdatedAt,
                members,
                updatedAt: nowMs,
            },
            views,
        };
    }
    return {
        poll(nowMs) {
            try {
                return poll(nowMs);
            }
            catch {
                return null;
            }
        },
    };
}/**
 * Reads a harness's own task list from the full plan-tool input, before it is
 * previewed. Only shapes and status strings each harness documents or was
 * seen to send are accepted. A plan-tool call in any other shape clears the
 * plan: nothing is shown rather than a stale or guessed list.
 *
 *   agy   update_steps  { steps: [{ title, status: pending | in_progress | done | skipped | failed }] }
 *   kimi  TodoList      { todos: [{ title, status: done | in_progress | pending }] }; no `todos` is a query
 *   codex todo_list     { items: [{ text, completed: boolean }] }
 */
const PLAN_STEPS_CAP = 50;
const PLAN_TITLE_CAP = 200;
const BASE = new Map([['done', 'done'], ['in_progress', 'active'], ['pending', 'pending']]);
const PLAN_TOOLS = new Map([
    ['agy', { tool: 'update_steps', list: 'steps', status: new Map([...BASE, ['skipped', 'skipped'], ['failed', 'failed']]) }],
    ['kimi', { tool: 'TodoList', list: 'todos', status: BASE }],
]);
function record$1(v) {
    if (typeof v === 'string') {
        try {
            v = JSON.parse(v);
        }
        catch {
            return undefined;
        }
    }
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v : undefined;
}
function title(v) {
    if (typeof v !== 'string')
        return undefined;
    const t = oneLine(v, Number.MAX_SAFE_INTEGER);
    if (t === '')
        return undefined;
    return t.length > PLAN_TITLE_CAP ? `${oneLine(t, PLAN_TITLE_CAP - 1)}…` : t;
}
function steps(list, step) {
    if (!Array.isArray(list))
        return undefined;
    const out = [];
    for (const raw of list.slice(0, PLAN_STEPS_CAP)) {
        const item = record$1(raw);
        const s = item === undefined ? undefined : step(item);
        if (s === undefined)
            return undefined;
        out.push(s);
    }
    return out;
}
/**
 * The whole list after an agy or kimi plan-tool call; `[]` when cleared or in
 * a shape not recognised; undefined when the call is not a plan update (another
 * tool, or a kimi query).
 */
function planFromTool(provider, tool, args) {
    const spec = PLAN_TOOLS.get(provider);
    if (spec === undefined || spec.tool !== tool)
        return undefined;
    const input = record$1(args);
    if (provider === 'kimi' && input !== undefined && !Object.hasOwn(input, spec.list))
        return undefined;
    return steps(input?.[spec.list], (item) => {
        const t = title(item['title']);
        const state = typeof item['status'] === 'string' ? spec.status.get(item['status']) : undefined;
        return t === undefined || state === undefined ? undefined : { title: t, state };
    }) ?? [];
}
/** codex `todo_list` items: done or not done only, so no step is ever `active`. `[]` for a shape not recognised. */
function planFromCodexItems(items) {
    return steps(items, (item) => {
        const t = title(item['text']);
        const completed = item['completed'];
        return t === undefined || typeof completed !== 'boolean' ? undefined : { title: t, state: completed ? 'done' : 'pending' };
    }) ?? [];
}function withoutStamps(output) {
    return typeof output === 'string' ? output.replace(/^(?:Created|Completed) At:[^\n]*\n?/gm, '') : output;
}
function agyBinary() {
    return process.env['AGENT_SMITH_AGY_BIN'] ?? 'agy';
}
// ---------------------------------------------------------------------------
// argv construction
// ---------------------------------------------------------------------------
/**
 * Format a millisecond budget as a Go duration string.
 *
 * agy's --print-timeout is typed as a Go `time.Duration` (its help literally
 * says `0s`). Verified that `20s` is accepted.
 * NOTE: Go durations have no day component; >24h wraps. We clamp to hours.
 */
function toGoDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    const s = totalSeconds % 60;
    if (h > 0)
        return `${h}h${m}m${s}s`;
    if (m > 0)
        return `${m}m${s}s`;
    return `${s}s`;
}
const COMPOSABLE_EFFORTS = ['low', 'medium', 'high'];
/**
 * Decide the --model / --effort pair. `agy models` lists effort-SUFFIXED ids and
 * discovery (listModels) exposes BASE ids, so a base id + low|medium|high effort
 * composes to `<base>-<effort>` (the form agy actually knows) and no --effort is
 * passed. Other efforts (xhigh/max) keep the separate --effort flag. An id that
 * already carries a suffix is used as-is; a conflicting effort throws.
 */
function resolveModelAndEffort(spec) {
    const model = spec.model !== undefined && spec.model !== '' ? spec.model : undefined;
    const effort = spec.effort !== undefined && spec.effort !== '' ? spec.effort : undefined;
    if (effort === undefined)
        return model === undefined ? {} : { model };
    if (model === undefined)
        return { effortFlag: effort };
    const encoded = model.match(/-(low|medium|high|xhigh|max)$/i)?.[1]?.toLowerCase();
    if (encoded !== undefined) {
        if (encoded !== effort)
            throw new Error(`model ${model} encodes effort ${encoded}, conflicting with ${effort}`);
        return { model };
    }
    if (COMPOSABLE_EFFORTS.includes(effort))
        return { model: `${model}-${effort}` };
    return { model, effortFlag: effort };
}
/** Sandbox flags agy gets for a spawn. Shared by buildArgv and describeSandbox. */
function sandboxPlan$4(spec) {
    if (spec.unrestricted) {
        return {
            sandbox: 'agy --dangerously-skip-permissions (unrestricted)',
            flags: ['--dangerously-skip-permissions'],
            readOnlyEnforced: false,
            unrestricted: true,
        };
    }
    return {
        sandbox: 'agy proceed-in-sandbox (cannot prompt; unapproved tools are auto-denied)',
        flags: [],
        readOnlyEnforced: false,
        unrestricted: false,
    };
}
/**
 * Build the exact argv for one agy worker.
 *
 * VERIFIED FLAGS (from `agy --help` on this machine):
 *   --print=<prompt>              NOT `--print <prompt>`: --print consumes the
 *                                 next token when separated by a space, so the
 *                                 attached form is the only safe one. (`-p` is
 *                                 a short alias; we use the long form.)
 *   --output-format stream-json   NDJSON on stdout.
 *   --model <id>
 *   --effort <low|medium|high|xhigh|max>
 *   --print-timeout <dur>         Go duration; 0 = wait forever.
 *   --add-dir <dir>               repeatable.
 *   --dangerously-skip-permissions
 *   --conversation <id>
 *
 * EXPLICITLY NOT PASSED, and why:
 *   --sandbox          agy's default permission_mode is already
 *                      "proceed-in-sandbox" (seen in the init event), so we do
 *                      not re-request it and accidentally widen the sandbox.
 *   --log-file         our own stderr.log in stateDir already captures it.
 *   --new-project      grouped sessions are a harness concern, and SpawnSpec
 *                      has no field for it.
 */
function buildArgv$4(spec) {
    const argv = [
        // Attached form. Verified: `--print=<prompt>` parses the whole prompt as one
        // argument even when it contains spaces, newlines and backticks.
        `--print=${spec.prompt}`,
        '--output-format',
        'stream-json',
    ];
    const { model, effortFlag } = resolveModelAndEffort(spec);
    if (model !== undefined)
        argv.push('--model', model);
    if (effortFlag !== undefined)
        argv.push('--effort', effortFlag);
    if (spec.timeoutMs > 0) {
        argv.push('--print-timeout', toGoDuration(spec.timeoutMs));
    }
    // Repeatable, one flag per directory.
    for (const dir of spec.addDirs ?? []) {
        argv.push('--add-dir', dir);
    }
    // Without --dangerously-skip-permissions, headless agy auto-denies every tool
    // that needs approval and reports SUCCESS. See THE TRAP.
    argv.push(...sandboxPlan$4(spec).flags);
    if (spec.conversation !== undefined && spec.conversation !== '') {
        // Resume a conversation thread (UUID from result.conversation_id).
        argv.push('--conversation', spec.conversation);
    }
    return argv;
}
// ---------------------------------------------------------------------------
// ProviderEvent translation
// ---------------------------------------------------------------------------
function toTokenUsage$4(u) {
    if (u === undefined)
        return undefined;
    const out = {};
    if (u.input_tokens !== undefined)
        out.inputTokens = u.input_tokens;
    if (u.output_tokens !== undefined)
        out.outputTokens = u.output_tokens;
    if (u.thinking_tokens !== undefined)
        out.thinkingTokens = u.thinking_tokens;
    if (u.cache_read_tokens !== undefined)
        out.cacheReadTokens = u.cache_read_tokens;
    if (u.total_tokens !== undefined)
        out.totalTokens = u.total_tokens;
    return Object.keys(out).length > 0 ? out : undefined;
}
/**
 * Is this TOOL_ERROR a permission denial rather than a genuine tool failure?
 *
 * The wording is agy's own (verified in the live run quoted at the top of this
 * file): "permission check failed for command ...: user denied permission to
 * run command". We match on it so the operator sees DENIED, not ERROR, because
 * the remedy is different: ERROR means the tool broke, DENIED means the
 * permission model ate the work.
 */
function isDenialError(toolError) {
    if (toolError === undefined)
        return false;
    const hay = `${toolError.type ?? ''} ${toolError.message ?? ''}`.toLowerCase();
    // Not a bare "permission": agy prefixes ordinary tool failures with its
    // permission-declaration phase ("declaring permissions: ... no such file or
    // directory"), and a missing file must not fail a finished job as denied.
    return (hay.includes('permission check failed') ||
        hay.includes('denied') ||
        hay.includes('not permitted'));
}
/**
 * agy's leftover error, as a short warning:
 * "API error (attempt 3): RESOURCE_EXHAUSTED (code 429): …" → "recovered: 429 resource exhausted".
 */
function recoveredWarning(rawError) {
    const raw = (rawError ?? '').replace(/\s+/g, ' ').trim().replace(/^error:\s*/i, '');
    const coded = /\b([A-Z][A-Z0-9_]+)\s*\(code\s+(\d+)\)/.exec(raw);
    const words = coded
        ? `${coded[2]} ${coded[1].toLowerCase().replace(/_/g, ' ')}`
        : raw.replace(/\.\s+(?:this can happen|please try again)\b.*$/i, '').replace(/\.$/, '').toLowerCase();
    return truncate(`recovered: ${words || 'worker error'}`, 200).text;
}
/**
 * The warning for a run `buildResult` judged a success although agy reported
 * an error: the error was stale. Issued only after that verdict, so the
 * warning and the status can never disagree.
 */
function recoveredNotice(final, resultEvent) {
    if (final.status !== 'success' || resultEvent === undefined || resultEvent.status === 'SUCCESS')
        return undefined;
    return { kind: 'notice', at: final.finishedAt, level: 'warn', message: recoveredWarning(resultEvent.error), raw: resultEvent };
}
function createAgyTranslator(maxChars) {
    const steps = new Map();
    const stepUsage = new Map();
    const answer = createAnswer('agy');
    const denials = [];
    let sawErrorStep = false;
    let progressedAfterError = false;
    const errorIsStale = () => !sawErrorStep || progressedAfterError;
    function noteDenial(raw) {
        denials.push(raw);
    }
    function onEvent(raw) {
        const out = [];
        const event = str$1(raw, 'event');
        const at = nowIso();
        if (event === 'init') {
            const init = obj(raw, 'init');
            const ev = {
                kind: 'started',
                at,
                raw,
            };
            const conv = str$1(raw, 'conversation_id') ?? str$1(init, 'conversation_id');
            if (conv !== undefined)
                ev.conversationId = conv;
            const model = str$1(init, 'model');
            if (model !== undefined)
                ev.model = model;
            out.push(ev);
            return out;
        }
        if (event === 'step_update') {
            const su = obj(raw, 'step_update');
            if (su === undefined)
                return out;
            const stepIndex = su.step_index ?? 0;
            const stepType = su.step_type;
            const state = su.state;
            // --- usage, attached to almost every DONE record -----------------------
            // Any step that finishes, other than an error, is progress past an earlier error.
            if (state === 'DONE' && stepType !== 'error_message')
                progressedAfterError = true;
            const usage = toTokenUsage$4(su.usage);
            if (usage !== undefined) {
                if (su.step_index !== undefined && state !== 'ACTIVE')
                    stepUsage.set(stepIndex, usage);
                out.push({ kind: 'usage', at, usage });
            }
            // --- agent prose / thinking --------------------------------------------
            if (stepType === 'agent_response') {
                const delta = su.text_delta;
                if (delta !== undefined) {
                    answer.text(delta, String(stepIndex));
                    if (delta !== '') {
                        out.push({ kind: 'text', at, text: delta, stream: 'assistant', delta: true, messageKey: String(stepIndex) });
                    }
                }
                return out;
            }
            // --- tool calls ---------------------------------------------------------
            if (stepType === 'tool') {
                const info = su.tool_info;
                const toolName = su.tool_name ?? info?.name ?? 'unknown';
                answer.tool(toolName);
                const mem = steps.get(stepIndex) ?? {};
                steps.set(stepIndex, mem);
                if (state === 'ACTIVE') {
                    mem.tool = toolName;
                    const input = preview(info?.parameters, maxChars);
                    if (input !== undefined) {
                        mem.input = input.text;
                        mem.truncated = input.truncated;
                    }
                    const ref = { stepIndex, tool: toolName };
                    if (mem.input !== undefined)
                        ref.input = mem.input;
                    if (mem.truncated !== undefined)
                        ref.truncated = mem.truncated;
                    out.push({ kind: 'activity-start', at, activity: ref });
                    const steps = planFromTool('agy', toolName, info?.parameters);
                    if (steps !== undefined)
                        out.push({ kind: 'plan', at, steps });
                    return out;
                }
                // DONE / ERROR
                const denied = state === 'ERROR' && isDenialError(info?.error);
                if (denied) {
                    noteDenial({
                        action: toolName,
                        displayName: toolName,
                        raw: { stepIndex, error: info?.error },
                    });
                }
                const output = preview(withoutStamps(info?.output) ?? info?.error?.message, maxChars);
                const ref = { stepIndex, tool: toolName };
                if (mem.input !== undefined)
                    ref.input = mem.input;
                if (output !== undefined)
                    ref.output = output.text;
                const anyTrunc = (mem.truncated ?? false) || (output !== undefined && output.truncated);
                if (anyTrunc)
                    ref.truncated = true;
                if (denied)
                    ref.denied = true;
                let status;
                if (denied)
                    status = 'denied';
                else if (state === 'ERROR')
                    status = 'error';
                else
                    status = 'done';
                const ev = { kind: 'activity-end', at, activity: ref, status };
                if (su.duration_seconds !== undefined)
                    ev.durationSeconds = su.duration_seconds;
                out.push(ev);
                return out;
            }
            // --- error_message: agy's own API/transport errors ----------------------
            if (stepType === 'error_message') {
                answer.work();
                sawErrorStep = true;
                progressedAfterError = false;
                const suObj = obj(raw, 'step_update');
                const detail = (str$1(suObj, 'text_delta') ??
                    str$1(suObj, 'error') ??
                    str$1(obj(suObj, 'error'), 'message') ??
                    str$1(suObj, 'message') ??
                    su.tool_info?.error?.message ??
                    '').replace(/\s+/g, ' ').trim();
                const message = detail === '' ? 'agy error' : truncate(`agy error: ${detail}`, 200).text;
                out.push({ kind: 'notice', at, level: 'error', message, raw: su });
                return out;
            }
            // --- system_message / checkpoint / user_input --------------------------
            // Informational. Forward as notices so the operator sees permission
            // prompts and checkpoints without the mod surface needing to know agy.
            if (stepType === 'system_message' || stepType === 'checkpoint') {
                out.push({
                    kind: 'notice',
                    at,
                    level: 'info',
                    message: `agy ${stepType} at step ${stepIndex}`,
                    raw: su,
                });
            }
            return out;
        }
        if (event === 'result') {
            // The result event itself is not a ProviderEvent. It becomes JobResult,
            // which is built in the exit handler. Nothing to emit here.
            return out;
        }
        // Unknown event name. Not fatal; the CLI gains fields before we gain code.
        return out;
    }
    return {
        onEvent,
        answer,
        denials,
        stepUsage,
        stepsWereTools: () => [...steps.values()].some((m) => m.tool !== undefined),
        errorIsStale,
    };
}
// ---------------------------------------------------------------------------
// JobResult construction
// ---------------------------------------------------------------------------
function buildResult$4(args) {
    const { jobId, resultEvent, exit, startedAtMs, stateDir, denials, sawAnyToolCall } = args;
    const { errorIsStale } = args;
    const durationMs = Date.now() - startedAtMs;
    args.answer.providerFinal(resultEvent?.response, 'run-prose');
    const response = args.answer.value();
    const reportedStatus = resultEvent?.status;
    // On --conversation, result.usage includes every previous turn. Only
    // the current invocation's step counters belong to this job. No steps = unknown.
    let usage = args.resumedSteps ? undefined : toTokenUsage$4(resultEvent?.usage);
    if (args.resumedSteps)
        for (const step of args.resumedSteps.values())
            usage = addUsage(usage, step);
    // Normalize agy's denied_actions into our shape. Present-but-empty is the
    // same as absent, so we only set the field when it actually means something.
    // Two SOURCES are merged: the per-tool TOOL_ERROR denials we saw during the
    // stream, and the result event's own denied_actions. Either can fire alone.
    const deniedActions = [...denials];
    for (const d of resultEvent?.denied_actions ?? []) {
        const entry = { raw: d };
        if (d.action !== undefined)
            entry.action = d.action;
        if (d.display_name !== undefined)
            entry.displayName = d.display_name;
        deniedActions.push(entry);
    }
    const distinctDenials = [];
    const seen = new Set();
    for (const d of deniedActions) {
        const key = `${d.action ?? ''}:${d.displayName ?? ''}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        distinctDenials.push(d);
    }
    let status;
    let error;
    // ORDER MATTERS. Kill reasons dominate everything: a job we killed has no
    // trustworthy terminal state, whatever agy managed to flush first.
    const early = earlyVerdict(exit, durationMs);
    if (early !== undefined) {
        ({ status, error } = early);
    }
    else if (distinctDenials.length > 0 && reportedStatus === 'SUCCESS' && exit.code === 0 && response.trim() !== '') {
        status = 'success';
        for (const d of distinctDenials)
            d.nonfatal = true;
    }
    else if (distinctDenials.length > 0) {
        status = 'denied';
        // Headless agy auto-denies tools it cannot prompt for unless run with
        // --dangerously-skip-permissions; an explicit deny rule overrides that flag.
        error = deniedText(distinctDenials.map((d) => d.displayName ?? d.action).filter((n) => n !== undefined), exit.stderr);
    }
    else if (resultEvent === undefined) {
        // Process ended with no result event at all: a crash, an OOM kill, or a CLI
        // version whose output format changed. Never report success.
        status = exit.code === 0 ? 'malformed' : 'error';
        error = noResultText(exit);
    }
    else if (reportedStatus !== 'SUCCESS') {
        if (response.trim() !== '' && errorIsStale) {
            status = 'success';
        }
        else {
            status = 'error';
            error = resultEvent.error ?? 'worker error';
        }
    }
    else {
        const empty = emptyResponseVerdict(response, exit.stderr, { status: sawAnyToolCall ? 'denied' : 'malformed' });
        if (empty !== undefined) {
            ({ status, error } = empty);
        }
        else {
            status = 'success';
        }
    }
    // Exit code is corroboration, not the decision. A non-zero exit with a
    // SUCCESS-looking result event still has to be a failure.
    if (status === 'success' && exit.code !== 0) {
        status = 'error';
        error = exit.code === null ? `exited on ${exit.signal ?? 'a signal'}` : exitReason(exit.code);
    }
    const out = jobResult({ provider: 'agy', jobId, status, error, exit, response, answerKey: args.answer.answerKey(), startedAtMs, durationMs, stateDir });
    if (distinctDenials.length > 0)
        out.deniedActions = distinctDenials;
    if (usage !== undefined)
        out.usage = usage;
    if (resultEvent !== undefined)
        out.raw = resultEvent;
    return out;
}
// ---------------------------------------------------------------------------
// The Provider
// ---------------------------------------------------------------------------
/**
 * Parse `agy models` stdout (`<id>\t<label>` lines after a "Fetching..." line)
 * into BASE models: the -low/-medium/-high suffix is stripped and collected as efforts.
 */
function parseAgyModels(stdout) {
    const order = [];
    const byBase = new Map();
    for (const raw of stdout.split(/\r?\n/)) {
        const line = raw.trim();
        if (line === '' || !line.includes('\t'))
            continue;
        const [id = '', label = ''] = line.split('\t');
        const m = id.trim().match(/^(.+)-(low|medium|high)$/);
        const base = m ? m[1] : id.trim();
        const effort = m ? m[2] : undefined;
        if (base === '')
            continue;
        let info = byBase.get(base);
        if (info === undefined) {
            info = { id: base, label: label.replace(/\s*\((low|medium|high)\)\s*$/i, '').trim() || base, efforts: [] };
            byBase.set(base, info);
            order.push(base);
        }
        if (effort !== undefined && !info.efforts.includes(effort))
            info.efforts.push(effort);
    }
    const rank = (e) => COMPOSABLE_EFFORTS.indexOf(e);
    return order.map((b) => {
        const i = byBase.get(b);
        i.efforts.sort((a, c) => rank(a) - rank(c));
        return i;
    });
}
/** Lazy, never throws. `run` is injectable for tests. */
async function listAgyModels(run, options) {
    const base = {
        provider: 'agy',
        models: [],
        defaultSource: 'unknown',
        source: 'live',
        stale: false,
        verified: true,
    };
    try {
        const r = await run(agyBinary(), ['models'], options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS);
        const models = parseAgyModels(r.stdout);
        if (r.error !== undefined && models.length === 0)
            return { ...base, error: r.error };
        if (models.length === 0)
            return { ...base, error: '`agy models` printed no models' };
        return { ...base, models };
    }
    catch (e) {
        return { ...base, error: errMessage(e) };
    }
}
const AGY_TEAM_POLL_MS = 2_000;
function teamChanged(prev, next) {
    const key = (read) => JSON.stringify([{ ...read.team, updatedAt: 0 }, read.views]);
    return prev === null || key(prev) !== key(next);
}
function createAgyTeamWatch(cwd, emit, deps) {
    let reader;
    let timer;
    let stopped = false;
    let last = null;
    const tick = (nowMs) => {
        if (stopped || reader === undefined)
            return;
        try {
            const read = reader.poll(nowMs);
            if (read === null)
                return;
            if (!teamChanged(last, read))
                return;
            last = read;
            emit({ kind: 'team', at: nowIso(nowMs), team: read.team, views: read.views });
        }
        catch { }
    };
    return {
        start(conversationId) {
            if (stopped || reader !== undefined)
                return;
            try {
                reader = deps.createReader({ conversationId, cwd });
            }
            catch {
                return;
            }
            timer = setInterval(() => tick(Date.now()), Math.max(1, deps.pollMs));
            timer.unref?.();
        },
        tick,
        stop() {
            if (stopped)
                return;
            if (timer !== undefined)
                clearInterval(timer);
            timer = undefined;
            tick(Date.now());
            stopped = true;
        },
    };
}
function spawnAgy(spec, deps = { createReader: createAgyTeamReader, pollMs: AGY_TEAM_POLL_MS }) {
    const translator = createAgyTranslator(spec.maxOutputChars ?? 2000);
    let resultEvent;
    let team;
    return runNdjsonWorker({
        provider: 'agy',
        binary: agyBinary(),
        spec,
        buildArgv: buildArgv$4,
        translate(raw) {
            const out = translator.onEvent(raw);
            for (const e of out)
                if (e.kind === 'started' && e.conversationId !== undefined)
                    team?.start(e.conversationId);
            return out;
        },
        sidecar: (emit) => (team = createAgyTeamWatch(spec.cwd, emit, deps)),
        // The result event is the verdict, not progress: hold it for buildResult
        // instead of translating it into an activity.
        intercept(raw) {
            if (raw['event'] !== 'result')
                return false;
            const r = obj(raw, 'result');
            if (r !== undefined)
                resultEvent = r;
            return true;
        },
        // agy writes human-facing warnings to stderr, most importantly the
        // auto-denial notice quoted at the top of this file. That notice is our
        // earliest operator-facing hint that a job is going to come back empty.
        stderrLevel: (text) => (text.includes('denied') || text.includes('permission') ? 'warn' : 'info'),
        buildResult: (ctx) => buildResult$4({
            ...ctx,
            resultEvent,
            resumedSteps: spec.conversation ? translator.stepUsage : undefined,
            denials: translator.denials,
            sawAnyToolCall: translator.stepsWereTools(),
            errorIsStale: translator.errorIsStale(),
            answer: translator.answer,
        }),
        afterResult(final) {
            const recovered = recoveredNotice(final, resultEvent);
            return recovered === undefined ? [] : [recovered];
        },
    });
}
const agyProvider = {
    name: 'agy',
    defaultUnrestricted: true,
    accountUsage: () => agyUsage(agyBinary()),
    available: () => binaryAvailable(agyBinary()),
    describeSandbox: sandboxPlan$4,
    listModels: (options) => listAgyModels(runCapture, options),
    spawn: (spec) => spawnAgy(spec),
};function claudeBinary() {
    return process.env['AGENT_SMITH_CLAUDE_BIN'] ?? 'claude';
}
const READ_ONLY_ALLOWED = [
    'Read', 'Grep', 'Glob',
    ...['cat', 'head', 'tail', 'wc', 'xxd', 'od', 'ls', 'file', 'stat', 'rg', 'grep', 'diff',
        'git diff', 'git show', 'git log', 'git status', 'git blame'].map((c) => `Bash(${c}:*)`),
];
const READ_ONLY_DENIED = ['Edit', 'Write', 'NotebookEdit'];
/**
 * Allow rule for the one file a read-only pipeline stage may write.
 *
 * Verified on claude 2.1.296 (dontAsk): `Write(<path>)` rules never match, in
 * `/abs`, `//abs` or glob form, so the write is denied. `Edit(//<abs path>)` is
 * the rule that matches, and it covers the Write tool for exactly that file;
 * `//` marks a filesystem-absolute path. A bare `Edit` deny does not shadow it.
 */
function artifactWriteRule(artifactPath) {
    return `Edit(/${path.resolve(artifactPath)})`;
}
function sandboxPlan$3(spec) {
    if (spec.unrestricted) {
        return {
            sandbox: 'claude --dangerously-skip-permissions (unrestricted)',
            flags: ['--dangerously-skip-permissions'],
            readOnlyEnforced: false,
            unrestricted: true,
        };
    }
    const flags = ['--permission-mode', 'dontAsk', '--permission-prompts', 'none'];
    if (spec.readOnly) {
        const artifact = spec.artifactPath;
        const allowed = artifact === undefined ? READ_ONLY_ALLOWED : [...READ_ONLY_ALLOWED, artifactWriteRule(artifact)];
        const denied = artifact === undefined ? READ_ONLY_DENIED : READ_ONLY_DENIED.filter((t) => t !== 'Write');
        flags.push('--allowedTools', ...allowed, '--disallowedTools', ...denied);
        return {
            sandbox: artifact === undefined
                ? 'claude dontAsk + read-only allowlist (writes disallowed; shell limited to inspection commands)'
                : `claude dontAsk + read-only allowlist (writes disallowed except the output artifact ${path.resolve(artifact)}; shell limited to inspection commands)`,
            flags,
            readOnlyEnforced: true,
            unrestricted: false,
        };
    }
    return {
        sandbox: 'claude dontAsk (cannot prompt; non-allowed tools are denied and reported as denied)',
        flags,
        readOnlyEnforced: false,
        unrestricted: false,
    };
}
function buildArgv$3(spec) {
    const argv = ['-p'];
    // Live input (Provider.liveInput). Verified live on 2.1.331 through this
    // adapter (haiku, dontAsk, one send during a 6 s Bash call): a stdin user
    // message written while a tool runs does not interrupt it; it joins the SAME
    // turn at the next tool round (one result event), and --replay-user-messages
    // re-emits it on stdout at that moment, which is our proof it was read. In
    // this mode claude waits for more stdin after each result, so the adapter
    // ends stdin when the result arrives (ClaudeLiveInput.end); claude then
    // exited 0 within a second. The initial prompt's replay is swallowed.
    argv.push('--input-format', 'stream-json', '--replay-user-messages');
    argv.push('--output-format', 'stream-json');
    // WHY --verbose IS NOT OPTIONAL HERE: with --print, the full event stream is
    // only emitted in verbose mode. Without it claude emits a single result
    // object and we lose every tool call. Verified in my live run, which I
    // passed --verbose to.
    argv.push('--verbose');
    argv.push('--forward-subagent-text');
    if (spec.model !== undefined && spec.model !== '') {
        argv.push('--model', spec.model);
    }
    if (spec.effort !== undefined && spec.effort !== '') {
        if (!CLAUDE_EFFORTS.includes(spec.effort)) {
            throw new RangeError(`claude does not support effort '${spec.effort}'; expected one of ${CLAUDE_EFFORTS.join(', ')}`);
        }
        argv.push('--effort', spec.effort);
    }
    const addDirs = spec.addDirs ?? [];
    if (addDirs.length > 0) {
        // --add-dir is VARIADIC ("--add-dir <directories...>"). Emitting the flag
        // once per directory would be wrong: the second occurrence's list would be
        // taken and the first silently dropped. So: one flag, all dirs after it.
        argv.push('--add-dir', ...addDirs);
    }
    argv.push(...sandboxPlan$3(spec).flags);
    if (spec.conversation !== undefined && spec.conversation !== '') {
        // --session-id starts a new session with a chosen id. --resume is the CLI's
        // continuation path and preserves the prior conversation.
        argv.push('--resume', spec.conversation);
    }
    const bare = process.env['AGENT_SMITH_CLAUDE_BARE'] === '1';
    if (bare) {
        argv.push('--bare');
    }
    else {
        const sources = process.env['AGENT_SMITH_CLAUDE_SETTING_SOURCES'] ?? 'user';
        if (sources !== '')
            argv.push('--setting-sources', sources);
    }
    return argv;
}
function streamJsonUserMessage(text) {
    return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;
}
class ClaudeLiveInput {
    stdin = null;
    open = true;
    pending = [];
    prompt;
    constructor(prompt) {
        this.prompt = prompt;
    }
    attach(stdin) {
        this.stdin = stdin;
        if (stdin === null) {
            this.open = false;
            return;
        }
        // EPIPE when claude exits (or never started) must not crash the owner.
        stdin.on('error', () => { this.open = false; });
        this.write(this.prompt, true);
    }
    send(text) {
        if (text.trim() === '')
            return false;
        return this.write(text, false);
    }
    end() {
        this.open = false;
        const s = this.stdin;
        if (s !== null && !s.destroyed && !s.writableEnded)
            s.end();
    }
    replayed(text) {
        let i = this.pending.findIndex((p) => p.text === text);
        if (i < 0)
            i = this.pending.findIndex((p) => p.text.trim() === text.trim());
        if (i < 0)
            return undefined;
        const [hit] = this.pending.splice(i, 1);
        return hit === undefined || hit.initial ? undefined : hit.text;
    }
    unread() {
        return this.pending.filter((p) => !p.initial).map((p) => p.text);
    }
    write(text, initial) {
        const s = this.stdin;
        if (!this.open || s === null || s.destroyed || s.writableEnded)
            return false;
        this.pending.push({ text, initial });
        s.write(streamJsonUserMessage(text));
        return true;
    }
}
function userText(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content) || content.length === 0)
        return undefined;
    const parts = [];
    for (const block of content) {
        if (block === null || typeof block !== 'object')
            return undefined;
        const b = block;
        if (str$1(b, 'type') !== 'text')
            return undefined;
        parts.push(str$1(b, 'text') ?? '');
    }
    return parts.join('\n');
}
function toTokenUsage$3(usage) {
    if (usage === undefined)
        return undefined;
    const out = {};
    const input = num(usage, 'input_tokens');
    const output = num(usage, 'output_tokens');
    if (input !== undefined)
        out.inputTokens = input;
    if (output !== undefined)
        out.outputTokens = output;
    const details = obj(usage, 'output_tokens_details');
    const thinking = num(details, 'thinking_tokens');
    if (thinking !== undefined)
        out.thinkingTokens = thinking;
    const read = num(usage, 'cache_read_input_tokens');
    if (read !== undefined)
        out.cacheReadTokens = read;
    const write = num(usage, 'cache_creation_input_tokens');
    if (write !== undefined)
        out.cacheWriteTokens = write;
    return Object.keys(out).length > 0 ? out : undefined;
}
function isPermissionDenial(text) {
    if (text === undefined)
        return false;
    const hay = text.toLowerCase();
    return (hay.includes('permission') &&
        (hay.includes('denied') || hay.includes('not allowed') || hay.includes('requested permissions')));
}
function createClaudeTranslator(maxChars, input) {
    const answer = createAnswer('claude');
    const tx = {
        answer,
        sawResult: false,
        sawErrorResult: false,
        deniedTools: [],
        onEvent: () => [],
    };
    const toolStep = new Map();
    const deniedIds = new Set();
    const toolNames = new Map();
    const endedTools = new Set();
    let step = 0;
    let fallbackKeySeq = 0;
    const recordDenial = (id) => {
        if (deniedIds.has(id))
            return false;
        deniedIds.add(id);
        tx.deniedTools.push(id);
        return true;
    };
    const denialActivity = (id, tool, at) => {
        if (!recordDenial(id))
            return undefined;
        const idx = toolStep.get(id) ?? step++;
        toolStep.set(id, idx);
        const activity = { stepIndex: idx, tool, toolCallId: id, denied: true };
        return { kind: 'activity-end', at, activity, status: 'denied' };
    };
    tx.onEvent = (raw) => {
        const out = [];
        const type = str$1(raw, 'type');
        const at = nowIso();
        const sessionId = str$1(raw, 'session_id');
        if (sessionId !== undefined)
            tx.sessionId = sessionId;
        if (type === 'system') {
            const subtype = str$1(raw, 'subtype');
            if (subtype === 'permission_denied') {
                const toolUseId = str$1(raw, 'tool_use_id') ?? str$1(raw, 'id');
                const toolName = str$1(raw, 'tool_name') ?? str$1(raw, 'tool') ?? 'unknown';
                const key = toolUseId ?? `tool:${toolName}`;
                const evidence = denialActivity(key, toolName, at);
                if (evidence !== undefined)
                    out.push(evidence);
                return out;
            }
            if (subtype === 'init') {
                const ev = { kind: 'started', at, raw };
                if (sessionId !== undefined)
                    ev.conversationId = sessionId;
                const model = str$1(raw, 'model');
                if (model !== undefined) {
                    ev.model = model;
                    tx.model = model;
                }
                out.push(ev);
                return out;
            }
            if (subtype === 'thinking_tokens') {
                const est = raw['estimated_tokens'];
                out.push({
                    kind: 'text',
                    at,
                    text: `thinking… ~${typeof est === 'number' ? est : '?'} tokens`,
                    stream: 'thinking',
                });
                return out;
            }
            if (subtype === 'hook_started' || subtype === 'hook_response') {
                out.push({
                    kind: 'notice',
                    at,
                    level: 'info',
                    message: `claude hook ${str$1(raw, 'hook_name') ?? subtype}`,
                    raw,
                });
                return out;
            }
            out.push({ kind: 'notice', at, level: 'info', message: `claude system.${subtype ?? 'unknown'}`, raw });
            return out;
        }
        if (type === 'assistant') {
            const message = obj(raw, 'message');
            const content = Array.isArray(message?.['content']) ? message['content'] : [];
            const usage = toTokenUsage$3(obj(message, 'usage'));
            if (usage !== undefined) {
                tx.usage = usage;
                out.push({ kind: 'usage', at, usage });
            }
            const envelopeParent = str$1(raw, 'parent_tool_use_id');
            const msgKey = str$1(message, 'id') ?? `anon-${++fallbackKeySeq}`;
            let sawEmptyText = false;
            let sawNonEmptyText = false;
            for (const block of content) {
                if (block === null || typeof block !== 'object')
                    continue;
                const b = block;
                const bType = str$1(b, 'type');
                if (bType === 'text') {
                    const text = str$1(b, 'text');
                    const parent = str$1(b, 'parent_tool_use_id') ?? envelopeParent;
                    if (parent !== undefined) {
                        if (text !== undefined && text !== '') {
                            out.push({
                                kind: 'text',
                                at,
                                text: `[subagent] ${text}`,
                                stream: 'assistant',
                            });
                        }
                    }
                    else if (text !== undefined) {
                        if (text === '') {
                            sawEmptyText = true;
                        }
                        else {
                            sawNonEmptyText = true;
                            answer.text(text, msgKey);
                            out.push({ kind: 'text', at, text, stream: 'assistant', messageKey: msgKey });
                        }
                    }
                    continue;
                }
                if (bType === 'thinking') {
                    const thinking = str$1(b, 'thinking');
                    if (thinking !== undefined && thinking !== '') {
                        out.push({ kind: 'text', at, text: thinking, stream: 'thinking' });
                    }
                    continue;
                }
                if (bType === 'tool_use') {
                    const toolUseId = str$1(b, 'id') ?? `toolu-${step}`;
                    const toolName = str$1(b, 'name') ?? 'unknown';
                    const isSubagent = str$1(b, 'parent_tool_use_id') !== undefined || envelopeParent !== undefined;
                    toolNames.set(toolUseId, toolName);
                    if (!isSubagent)
                        answer.tool(toolName);
                    const idx = step++;
                    toolStep.set(toolUseId, idx);
                    const input = preview(b['input'], maxChars);
                    const ref = { stepIndex: idx, tool: toolName, toolCallId: toolUseId };
                    if (input !== undefined)
                        ref.input = input.text;
                    if (input?.truncated === true)
                        ref.truncated = true;
                    out.push({ kind: 'activity-start', at, activity: ref });
                    continue;
                }
            }
            if (sawEmptyText && !sawNonEmptyText)
                answer.emptyMessage();
            return out;
        }
        if (type === 'user') {
            const message = obj(raw, 'message');
            // A replayed stdin message (--replay-user-messages): top level only, as a
            // forwarded subagent message carries parent_tool_use_id.
            const parentId = raw['parent_tool_use_id'];
            if (input !== undefined && (parentId === undefined || parentId === null)) {
                const text = userText(message?.['content']);
                const sent = text === undefined ? undefined : input.replayed(text);
                if (sent !== undefined)
                    out.push({ kind: 'user-message', at, text: sent });
            }
            const content = Array.isArray(message?.['content']) ? message['content'] : [];
            for (const block of content) {
                if (block === null || typeof block !== 'object')
                    continue;
                const b = block;
                if (str$1(b, 'type') !== 'tool_result')
                    continue;
                const toolUseId = str$1(b, 'tool_use_id') ?? '';
                const isSubagent = (parentId !== undefined && parentId !== null) || b['parent_tool_use_id'] != null;
                const isReplay = toolUseId !== '' && endedTools.has(toolUseId);
                if (!isSubagent && !isReplay)
                    answer.tool(toolNames.get(toolUseId) ?? '');
                if (toolUseId !== '')
                    endedTools.add(toolUseId);
                const idx = toolStep.get(toolUseId) ?? step++;
                if (toolUseId !== '')
                    toolStep.set(toolUseId, idx);
                // tool_result.content is either a string or an array of content blocks.
                const rawContent = b['content'];
                const text = typeof rawContent === 'string' ? rawContent : preview(rawContent, maxChars)?.text;
                const isError = b['is_error'] === true;
                const denied = isError && isPermissionDenial(text);
                let status = 'done';
                if (denied)
                    status = 'denied';
                else if (isError)
                    status = 'error';
                const output = preview(text, maxChars);
                const ref = { stepIndex: idx, tool: 'tool_result', toolCallId: toolUseId };
                if (output !== undefined)
                    ref.output = output.text;
                if (output?.truncated === true)
                    ref.truncated = true;
                if (denied)
                    ref.denied = true;
                out.push({ kind: 'activity-end', at, activity: ref, status });
                if (denied) {
                    const key = toolUseId !== '' ? toolUseId : `tool:${str$1(b, 'name') ?? 'unknown'}`;
                    recordDenial(key);
                }
            }
            return out;
        }
        if (type === 'result') {
            tx.sawResult = true;
            // The turn is over: end stdin, or claude waits for another message forever.
            input?.end();
            const permissionDenials = Array.isArray(raw['permission_denials']) ? raw['permission_denials'] : [];
            for (const denial of permissionDenials) {
                if (denial === null || typeof denial !== 'object')
                    continue;
                const d = denial;
                const toolName = str$1(d, 'tool_name') ?? str$1(d, 'tool') ?? 'unknown';
                const id = str$1(d, 'tool_use_id') ?? str$1(d, 'id') ?? `tool:${toolName}`;
                const evidence = denialActivity(id, toolName, at);
                if (evidence !== undefined)
                    out.push(evidence);
            }
            const subtype = str$1(raw, 'subtype');
            const isError = raw['is_error'] === true || (subtype !== undefined && subtype !== 'success');
            if (isError)
                tx.sawErrorResult = true;
            // On success, `result` IS the answer (handled below), so it is only an
            // "error" when it came back on a non-success result event.
            const errText = str$1(raw, 'error') ?? (isError ? str$1(raw, 'result') : undefined);
            if (errText !== undefined)
                tx.resultError = errText;
            const usage = toTokenUsage$3(obj(raw, 'usage'));
            if (usage !== undefined) {
                tx.usage = usage;
                out.push({ kind: 'usage', at, usage });
            }
            const cost = raw['total_cost_usd'];
            if (typeof cost === 'number')
                tx.cost = cost;
            const turns = raw['num_turns'];
            if (typeof turns === 'number')
                tx.numTurns = turns;
            const finalAnswer = str$1(raw, 'result');
            answer.providerFinal(finalAnswer, 'final-message');
            return out;
        }
        if (type === 'error') {
            tx.sawErrorResult = true;
            out.push({
                kind: 'notice',
                at,
                level: 'error',
                message: str$1(obj(raw, 'error'), 'message') ?? str$1(raw, 'message') ?? 'claude error',
                raw,
            });
            return out;
        }
        return out;
    };
    return tx;
}
function buildResult$3(args) {
    const { jobId, startedAtMs, stateDir, exit, tx } = args;
    const durationMs = Date.now() - startedAtMs;
    let status;
    let error;
    const response = tx.answer.value();
    const early = earlyVerdict(exit, durationMs);
    if (early !== undefined) {
        ({ status, error } = early);
    }
    else if (tx.deniedTools.length > 0 && !(tx.sawResult && !tx.sawErrorResult && exit.code === 0 && response.trim() !== '')) {
        status = 'denied';
        error = deniedText(tx.deniedTools, exit.stderr);
    }
    else if (!tx.sawResult) {
        status = exit.code === 0 ? 'malformed' : 'error';
        error = noResultText(exit);
    }
    else if (tx.sawErrorResult) {
        status = 'error';
        error = tx.resultError ?? 'worker error';
    }
    else if (exit.code !== 0) {
        status = 'error';
        error = `exited ${exit.code}${stderrClause(exit.stderr)}`;
    }
    else {
        const empty = emptyResponseVerdict(response, exit.stderr);
        if (empty !== undefined) {
            ({ status, error } = empty);
        }
        else {
            status = 'success';
        }
    }
    const out = jobResult({ provider: 'claude', jobId, status, error, exit, response, answerKey: tx.answer.answerKey(), startedAtMs, durationMs, stateDir });
    if (tx.deniedTools.length > 0) {
        out.deniedActions = tx.deniedTools.map((id) => ({ action: 'tool', displayName: id, nonfatal: true }));
    }
    if (tx.usage !== undefined)
        out.usage = tx.usage;
    const raw = {};
    if (tx.sessionId !== undefined)
        raw['sessionId'] = tx.sessionId;
    if (tx.model !== undefined)
        raw['model'] = tx.model;
    if (tx.cost !== undefined)
        raw['totalCostUsd'] = tx.cost;
    if (tx.numTurns !== undefined)
        raw['numTurns'] = tx.numTurns;
    if (Object.keys(raw).length > 0)
        out.raw = raw;
    return out;
}
const CLAUDE_ALIASES = [
    { id: 'fable', label: 'Fable' },
    { id: 'opus', label: 'Opus' },
    { id: 'sonnet', label: 'Sonnet' },
    { id: 'haiku', label: 'Haiku' },
];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
function claudeHome() {
    return configDir(['AGENT_SMITH_CLAUDE_HOME', 'CLAUDE_CONFIG_DIR'], '.claude');
}
function readDefaultModel(home) {
    const text = readTextSafe$1(path.join(home, 'settings.json'));
    const model = text === undefined ? undefined : JSON.parse(text)?.model;
    return typeof model === 'string' && model !== '' ? model : undefined;
}
async function listClaudeModels(_options, home = claudeHome()) {
    const cat = {
        provider: 'claude',
        models: CLAUDE_ALIASES.map((a) => ({ id: a.id, label: a.label, efforts: [...CLAUDE_EFFORTS] })),
        defaultSource: 'unknown',
        source: 'static',
        stale: false,
        verified: true,
    };
    try {
        const model = readDefaultModel(home);
        if (model !== undefined) {
            cat.defaultModel = model;
            cat.defaultSource = 'harness-config';
        }
    }
    catch (e) {
        cat.error = `could not parse settings.json: ${errMessage(e)}`;
    }
    return cat;
}
function claudeHarnessDefaults(home = claudeHome()) {
    try {
        const model = readDefaultModel(home);
        return model === undefined ? {} : { model };
    }
    catch {
        return {};
    }
}
const claudeProvider = {
    harnessDefaults: () => claudeHarnessDefaults(),
    name: 'claude',
    defaultUnrestricted: false,
    available: () => binaryAvailable(claudeBinary()),
    describeSandbox: sandboxPlan$3,
    listModels: (options) => listClaudeModels(),
    liveInput: true,
    spawn(spec) {
        const input = new ClaudeLiveInput(spec.prompt);
        const tx = createClaudeTranslator(spec.maxOutputChars ?? 2000, input);
        return runNdjsonWorker({
            provider: 'claude',
            binary: claudeBinary(),
            spec,
            input,
            buildArgv: buildArgv$3,
            translate: tx.onEvent,
            buildResult: (ctx) => buildResult$3({ ...ctx, tx }),
        });
    },
};/**
 * providers/codex.ts — OpenAI Codex CLI adapter (`codex exec`).
 *
 * ----------------------------------------------------------------------------
 * VERIFIED FLAGS (`codex exec --help` / `codex exec resume --help`, v0.172.0)
 * ----------------------------------------------------------------------------
 *   codex exec [PROMPT]            non-interactive; "Run Codex non-interactively"
 *   --json                         "Print events to stdout as JSONL" (exec & resume)
 *   -m, --model <MODEL>            (exec & resume)
 *   -C, --cd <DIR>                 working root, independent of spawn cwd (exec only)
 *   -s, --sandbox <read-only|workspace-write|danger-full-access> (exec only;
 *                                  resume uses `-c sandbox_mode="..."`)
 *   --add-dir <DIR>                widen the writable sandbox (exec only)
 *   --skip-git-repo-check          "Allow running Codex outside a Git repository"
 *   --dangerously-bypass-approvals-and-sandbox
 *                                  "Skip all confirmation prompts and execute
 *                                   commands without sandboxing."
 *   --ephemeral                    do not persist session files
 *   --ignore-user-config           skip $CODEX_HOME/config.toml (auth still used)
 *   -c, --config <key=value>       dotted-path config override, TOML-parsed (exec & resume)
 *   -o, --output-last-message <FILE>  write final message to a file
 *   --output-schema <FILE>         JSON Schema for the final response
 *
 * VERIFIED EVENT SHAPES (`codex-rs/exec/src/exec_events.rs`, rust-v0.172.0):
 *
 *   Top-level `ThreadEvent` (`type`):
 *     thread.started  { thread_id }
 *     turn.started    {}
 *     turn.completed  { usage: { input_tokens, cached_input_tokens,
 *                       cache_write_input_tokens, output_tokens,
 *                       reasoning_output_tokens } }
 *     turn.failed     { error: { message } }
 *     item.started | item.updated | item.completed  { item: { id, type, ... } }
 *     error           { message }
 *
 *   Flattened `ThreadItemDetails` (`item.type`):
 *     agent_message      { text }
 *     reasoning          { text }
 *     command_execution  { command, aggregated_output, exit_code?,
 *                          status: in_progress|completed|failed|declined }
 *     file_change        { changes: [{ path, kind: add|delete|update }],
 *                          status: in_progress|completed|failed }
 *     mcp_tool_call      { server, tool, arguments, result?, error?,
 *                          status: in_progress|completed|failed }
 *     collab_tool_call   { tool: spawn_agent|send_input|wait|close_agent,
 *                          sender_thread_id, receiver_thread_ids, prompt?,
 *                          agents_states, status: in_progress|completed|failed }
 *     web_search         { id, query, action, results? }
 *     todo_list          { items: [{ text, completed }] }
 *     error              { message }
 *
 * NOTE ON THE USAGE SHAPE: codex reports `cached_input_tokens` and
 * `cache_write_input_tokens`, NOT `cache_read_tokens` as agy does. We map
 * cached -> cacheReadTokens and cache_write -> cacheWriteTokens. There is no
 * `total_tokens`; we leave it undefined rather than inventing one. (Note also
 * that codex's input_tokens already appears to INCLUDE cached tokens in the
 * 0.160.1 run — 22319 in, 12288 cached. We report what the CLI says and let
 * consumers decide the accounting policy; silently double-subtracting would be
 * worse.)
 *
 * ----------------------------------------------------------------------------
 * TWO BEHAVIOURS THAT WILL BITE ANYONE WHO SPAWNS THIS NAIVELY
 * ----------------------------------------------------------------------------
 * 1. STDIN. With stdin as a pipe (or inherited from a non-tty parent), codex
 *    prints "Reading additional input from stdin..." and waits. The documented
 *    contract is "If stdin is piped and a prompt is also provided, stdin is
 *    appended as a `<stdin>` block". Our spawnWorker uses stdio[0]='ignore',
 *    which is a closed/absent fd rather than a pipe — so codex does not enter
 *    the stdin path and returns immediately. Verified. If you ever change
 *    stdio[0] to 'pipe', this adapter will hang forever.
 * 2. TRUSTED DIRECTORY. Outside a git repo, codex exits with
 *    "Not inside a trusted directory and --skip-git-repo-check was not
 *    specified." and writes NOTHING to stdout — not even an error event. So the
 *    absence of a result event is a real, reachable failure mode here and we
 *    map it to JobStatus 'malformed' with the stderr tail attached. Verified.
 *    We always pass --skip-git-repo-check for this reason: agent-smith runs
 *    workers in scratch dirs and vendored checkouts, and refusing to run
 *    because there is no .git is not a useful policy for an orchestrator.
 *
 * LIVE TRANSCRIPT (2026-10-06, codex-cli 0.160.1):
 *   $ codex exec --json --skip-git-repo-check -s read-only "Reply with exactly: OK" < /dev/null
 *   Reading additional input from stdin...            <- stderr, not stdout
 *   {"type":"thread.started","thread_id":"01a113ee-7022-7bf0-a5d8-e4c56fc61ce9"}
 *   {"type":"turn.started"}
 *   {"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK"}}
 *   {"type":"turn.completed","usage":{"input_tokens":22319,"cached_input_tokens":12288,
 *    "cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}
 *   $ echo $?   -> 0
 */
function codexBinary() {
    return process.env['AGENT_SMITH_CODEX_BIN'] ?? 'codex';
}
/**
 * Map SpawnSpec.unrestricted onto a codex sandbox policy.
 *
 * WHY THIS IS A THREE-WAY CHOICE AND NOT A BOOLEAN
 * ------------------------------------------------
 * Codex has no "prompt for approval" headless mode worth using: it would stall
 * the worker forever waiting for a human who does not exist. So the only two
 * sane headless policies are "locked down" and "wide open".
 *
 *   unrestricted=true  -> --dangerously-bypass-approvals-and-sandbox.
 *     Verified help text: "Skip all confirmation prompts and execute commands
 *     without sandboxing." This is the honest expression of "I trust this
 *     worker in this directory", and it matches agy's
 *     --dangerously-skip-permissions and claude's
 *     --dangerously-skip-permissions, so all three providers mean the same
 *     thing when the pipeline says unrestricted.
 *
 *   unrestricted=false -> -s workspace-write.
 *     NOT read-only. A review or moderate stage that cannot write a scratch
 *     note cannot do its job, and workspace-write is codex's own default
 *     non-interactive posture. A caller that genuinely needs a read-only prober
 *     sets AGENT_SMITH_CODEX_SANDBOX=read-only (see configOverrides below),
 *     which overrides this mapping. Documented in the README as a deliberate
 *     asymmetry with agy, which has no equivalent knob.
 *
 * NOT USED: -s danger-full-access without the bypass flag. It grants the same
 * filesystem reach but leaves approval prompts in the loop, which in headless
 * mode means a stall. Combining them is strictly worse than the bypass alone.
 */
const UNRESTRICTED_FLAGS = ['--dangerously-bypass-approvals-and-sandbox'];
/** Valid AGENT_SMITH_CODEX_SANDBOX value, if any. */
function envSandbox() {
    const v = process.env['AGENT_SMITH_CODEX_SANDBOX'];
    return v === 'read-only' || v === 'workspace-write' || v === 'danger-full-access' ? v : undefined;
}
/**
 * The single source of truth for codex sandbox flags, used by buildArgv AND
 * describeSandbox. Precedence: AGENT_SMITH_CODEX_SANDBOX env > unrestricted
 * (bypass) > readOnly (`-s read-only`) > workspace-write. On resume `-s` is not
 * exposed, so the same mode goes through `-c sandbox_mode="..."`.
 */
function sandboxPlan$2(spec, resuming = false) {
    const mode = (m) => {
        const flags = resuming ? ['-c', `sandbox_mode=${JSON.stringify(m)}`] : ['-s', m];
        return { sandbox: `codex ${flags.join(' ')}`, flags, readOnlyEnforced: m === 'read-only', unrestricted: m === 'danger-full-access' };
    };
    const forced = envSandbox();
    if (forced !== undefined) {
        const info = mode(forced);
        return { ...info, sandbox: `${info.sandbox} (AGENT_SMITH_CODEX_SANDBOX)` };
    }
    if (spec.unrestricted) {
        const flags = UNRESTRICTED_FLAGS;
        return { sandbox: `codex ${flags[0]} (unrestricted)`, flags, readOnlyEnforced: false, unrestricted: true };
    }
    if (spec.readOnly === true && spec.artifactPath !== undefined) {
        // `-s read-only` blocks every write, `--add-dir` included (verified on codex
        // 0.162.1), so a pipeline stage could not write its artifact. A permission
        // profile that reads everything and writes exactly that file can; it cannot
        // be combined with `-s`.
        const artifact = path.resolve(spec.artifactPath);
        const flags = [
            '-c', `default_permissions=${JSON.stringify(ARTIFACT_PROFILE)}`,
            '-c', `permissions.${ARTIFACT_PROFILE}.filesystem=${tomlInlineTable({ ':root': 'read', [artifact]: 'write' })}`,
        ];
        return { sandbox: `codex read-only except the output artifact ${artifact}`, flags, readOnlyEnforced: true, unrestricted: false };
    }
    return mode(spec.readOnly === true ? 'read-only' : 'workspace-write');
}
const ARTIFACT_PROFILE = 'agent-smith-artifact';
function tomlInlineTable(entries) {
    return `{${Object.entries(entries).map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(', ')}}`;
}
/**
 * SpawnSpec has no field for arbitrary CLI config overrides, and inventing one
 * here would widen the shared SpawnSpec interface for one provider.
 * So: pass through the two config overrides that actually matter, read from the
 * environment with an AGENT_SMITH_ prefix. Documented in the README.
 */
function configOverrides() {
    const argv = [];
    const model = process.env['AGENT_SMITH_CODEX_MODEL'];
    // -c model="x" — note the value is TOML-parsed, so a bare number would become
    // a TOML integer. Model ids are never numeric, so a plain string is safe.
    if (model !== undefined && model !== '')
        argv.push('-c', `model="${model}"`);
    return argv;
}
/**
 * Build the exact argv for one codex worker.
 *
 * ORDER: `codex exec` must come first (it is the subcommand), then flags, then
 * the prompt as a trailing positional. Verified: `codex exec [OPTIONS] [PROMPT]`.
 *
 * The prompt is a positional argument, NOT attached to a flag and NOT stdin.
 * That is the difference from agy, whose `--print` CONSUMES the next token when
 * separated by a space — which is why agy needs the attached form and codex
 * does not. Verified live with a multi-word prompt.
 */
function buildArgv$2(spec) {
    const resuming = spec.conversation !== undefined && spec.conversation !== '';
    const argv = resuming
        ? ['exec', 'resume', spec.conversation]
        : ['exec'];
    // Verified: "--json  Print events to stdout as JSONL". Without it codex prints
    // human-formatted prose and we would have nothing to parse.
    argv.push('--json');
    // Verified necessary outside a git repo; see header note 2.
    argv.push('--skip-git-repo-check');
    // Pin approval_policy="never" unconditionally so headless workers never
    // inherit a saved interactive/reviewer policy that rejects actions.
    argv.push('-c', 'approval_policy="never"');
    // `exec resume --help` does not expose -C; resumed sessions retain their
    // original working directory. New sessions get an explicit root.
    if (!resuming)
        argv.push('-C', spec.cwd);
    if (spec.model !== undefined && spec.model !== '')
        argv.push('--model', spec.model);
    if (spec.effort !== undefined && spec.effort !== '') {
        const supported = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
        if (!supported.includes(spec.effort)) {
            throw new RangeError(`codex does not support effort '${spec.effort}'; expected one of ${supported.join(', ')}`);
        }
        // Codex exposes reasoning effort as config, not a dedicated exec flag.
        // `-c` applies to both exec and exec resume (verified with installed CLI help).
        argv.push('-c', `model_reasoning_effort=${JSON.stringify(spec.effort)}`);
    }
    // The prompt goes LAST so a prompt that begins with "-" cannot be mistaken
    // for a flag. (`--` would be the other fix; trailing positional is what the
    // help text documents and what I verified.)
    if (resuming && (spec.addDirs?.length ?? 0) > 0) {
        throw new RangeError('codex exec resume does not support --add-dir; remove addDirs or start a new session');
    }
    for (const dir of resuming ? [] : spec.addDirs ?? []) {
        argv.push('--add-dir', dir);
    }
    // Resume omits -s from its help but accepts generic -c; sandboxPlan handles both.
    argv.push(...sandboxPlan$2(spec, resuming).flags);
    argv.push(...configOverrides());
    argv.push(spec.prompt);
    return argv;
}
function toTokenUsage$2(u) {
    if (u === undefined)
        return undefined;
    const out = {};
    if (u.input_tokens !== undefined)
        out.inputTokens = u.input_tokens;
    if (u.output_tokens !== undefined)
        out.outputTokens = u.output_tokens;
    if (u.reasoning_output_tokens !== undefined)
        out.thinkingTokens = u.reasoning_output_tokens;
    // codex names its cache-read counter `cached_input_tokens`. Mapping it to the
    // same field agy calls cache_read_tokens is what lets consumers total them
    // without caring which provider a row came from.
    if (u.cached_input_tokens !== undefined)
        out.cacheReadTokens = u.cached_input_tokens;
    if (u.cache_write_input_tokens !== undefined)
        out.cacheWriteTokens = u.cache_write_input_tokens;
    // No total_tokens from codex. Deliberately left undefined — see header.
    return Object.keys(out).length > 0 ? out : undefined;
}
const KNOWN_ITEM_TYPES = new Set([
    'agent_message',
    'reasoning',
    'command_execution',
    'file_change',
    'mcp_tool_call',
    'collab_tool_call',
    'web_search',
    'todo_list',
    'error',
]);
/** Item types that are NOT tool calls and must not become activities. */
const NON_TOOL_ITEM_TYPES = new Set(['agent_message', 'reasoning']);
function formatCollabInput(item) {
    const receivers = Array.isArray(item['receiver_thread_ids']) ? item['receiver_thread_ids'].join(', ') : '';
    return [receivers, str$1(item, 'prompt') ?? ''].filter((s) => s !== '').join(': ') || undefined;
}
function formatCollabOutput(states) {
    const parts = Object.keys(states ?? {}).map((id) => {
        const status = str$1(obj(states, id), 'status');
        const message = str$1(obj(states, id), 'message');
        return message ? `${id}: ${status} (${message})` : `${id}: ${status}`;
    });
    return parts.length > 0 ? parts.join('; ') : undefined;
}
function toolLabelFor(itemType, item) {
    if (itemType === 'command_execution')
        return str$1(item, 'command') ?? itemType;
    if (itemType === 'mcp_tool_call')
        return `${str$1(item, 'server')}/${str$1(item, 'tool')}`;
    if (itemType === 'collab_tool_call')
        return `collab/${str$1(item, 'tool')}`;
    return itemType;
}
function inputPreviewFor(itemType, item, maxChars) {
    if (itemType === 'command_execution')
        return preview(item['command'], maxChars);
    if (itemType === 'file_change')
        return preview({ changes: item['changes'] }, maxChars);
    if (itemType === 'mcp_tool_call')
        return preview(item['arguments'], maxChars);
    if (itemType === 'collab_tool_call')
        return preview(formatCollabInput(item), maxChars);
    if (itemType === 'web_search')
        return preview({ query: item['query'] }, maxChars);
    return preview(item['input'], maxChars);
}
function outputPreviewFor(itemType, item, maxChars) {
    if (itemType === 'mcp_tool_call')
        return preview(item['result'] ?? str$1(obj(item, 'error'), 'message'), maxChars);
    if (itemType === 'collab_tool_call')
        return preview(formatCollabOutput(obj(item, 'agents_states')), maxChars);
    if (itemType === 'web_search')
        return preview(item['results'], maxChars);
    if (itemType === 'error')
        return preview(item['message'], maxChars);
    return preview(item['aggregated_output'] ?? item['output'], maxChars);
}
/**
 * Incremental step counter.
 *
 * WHY NOT THE item.id: `item_0` is per-turn, not per-job — a second turn resets
 * numbering. Our ProviderEvent.activity.stepIndex must be monotonic within a
 * job because consumers use it as the activity key. So we mint our own.
 */
function createCodexTranslator(maxChars) {
    let step = 0;
    const answer = createAnswer('codex');
    const state = {
        sawTurnCompleted: false,
        answer,
        onEvent: () => [],
    };
    /** item.id -> stepIndex, so item.started/completed pair up. */
    const itemStep = new Map();
    /** item.id -> tool label, for the DONE event (the START may be absent). */
    const itemTool = new Map();
    const completedToolIds = new Set();
    state.onEvent = (raw) => {
        const out = [];
        const type = str$1(raw, 'type');
        const at = nowIso();
        if (type === 'thread.started') {
            // thread_id is codex's resume handle — the SpawnSpec.conversation value for
            // a follow-up run. Recorded on the event AND on the translator so it can
            // end up in JobResult.raw.
            const threadId = str$1(raw, 'thread_id');
            if (threadId !== undefined)
                state.threadId = threadId;
            const ev = { kind: 'started', at, raw };
            if (threadId !== undefined)
                ev.conversationId = threadId;
            const m = str$1(raw, 'model');
            if (m !== undefined)
                ev.model = m;
            out.push(ev);
            return out;
        }
        if (type === 'turn.started') {
            out.push({ kind: 'notice', at, level: 'info', message: 'codex turn started', raw });
            return out;
        }
        if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
            const item = obj(raw, 'item');
            if (item === undefined)
                return out;
            const itemId = str$1(item, 'id') ?? `anon-${step}`;
            const itemType = str$1(item, 'type') ?? 'unknown';
            // An item type we have never heard of. Not an error: surface it, do not
            // silently drop it. This is the whole reason the translation is a
            // whitelist-of-behaviour rather than a whitelist-of-types.
            if (!KNOWN_ITEM_TYPES.has(itemType)) {
                out.push({
                    kind: 'notice',
                    at,
                    level: 'info',
                    message: `codex emitted unrecognised item type "${itemType}"`,
                    raw: item,
                });
                return out;
            }
            // Assistant prose.
            if (itemType === 'agent_message') {
                const text = type === 'item.completed' ? str$1(item, 'text') : undefined;
                if (text !== undefined) {
                    if (text === '') {
                        answer.emptyMessage();
                    }
                    else {
                        answer.text(text, itemId);
                        out.push({ kind: 'text', at, text, stream: 'assistant', messageKey: itemId });
                    }
                }
                return out;
            }
            if (itemType === 'reasoning') {
                const text = str$1(item, 'text');
                if (text)
                    out.push({ kind: 'text', at, text: truncate(text, maxChars).text, stream: 'thinking' });
                return out;
            }
            if (itemType === 'todo_list') {
                answer.tool(itemType);
                out.push({ kind: 'notice', at, level: 'info', message: 'codex updated its todo list', raw: item });
                out.push({ kind: 'plan', at, steps: planFromCodexItems(item['items']) });
                return out;
            }
            if (NON_TOOL_ITEM_TYPES.has(itemType))
                return out;
            const isReplay = type === 'item.completed' && completedToolIds.has(itemId);
            if (!isReplay)
                answer.tool(itemType);
            if (type === 'item.completed')
                completedToolIds.add(itemId);
            // ---- tool-ish items ----------------------------------------------------
            const tool = itemTool.get(itemId) ?? toolLabelFor(itemType, item);
            if (!itemTool.has(itemId))
                itemTool.set(itemId, tool);
            const inputPreview = inputPreviewFor(itemType, item, maxChars);
            const outputPreview = outputPreviewFor(itemType, item, maxChars);
            if (type === 'item.started') {
                const idx = step++;
                itemStep.set(itemId, idx);
                const ref = { stepIndex: idx, tool };
                if (inputPreview !== undefined)
                    ref.input = inputPreview.text;
                if (inputPreview?.truncated === true)
                    ref.truncated = true;
                out.push({ kind: 'activity-start', at, activity: ref });
                return out;
            }
            // item.updated: incremental progress for the same item.
            if (type === 'item.updated') {
                const idx = itemStep.get(itemId);
                if (idx === undefined)
                    return out;
                const ref = { stepIndex: idx, tool };
                if (inputPreview !== undefined)
                    ref.input = inputPreview.text;
                if (outputPreview !== undefined) {
                    ref.output = outputPreview.text;
                    if (outputPreview.truncated)
                        ref.truncated = true;
                }
                out.push({ kind: 'activity-update', at, activity: ref });
                return out;
            }
            // item.completed: terminal.
            const idx = itemStep.get(itemId) ?? step++;
            itemStep.set(itemId, idx);
            // Status enums in exec_events.rs: in_progress | completed | failed
            // (command_execution also has declined).
            const itemStatus = str$1(item, 'status') ?? str$1(item, 'state');
            const exitCode = itemType === 'command_execution' ? num(item, 'exit_code') : undefined;
            const itemResult = obj(item, 'result');
            const explicitError = itemType === 'error' || itemStatus === 'failed' || itemStatus === 'error' ||
                item['isError'] === true || item['is_error'] === true || item['error'] != null ||
                itemResult?.['isError'] === true || itemResult?.['is_error'] === true ||
                (exitCode !== undefined && exitCode !== 0);
            let status = explicitError ? 'error' : 'done';
            const error = obj(item, 'error');
            const denialReason = str$1(item, 'decision') ?? str$1(item, 'approval_status') ?? str$1(error, 'type');
            const messages = [str$1(error, 'message'), str$1(item, 'message')].filter((m) => m !== undefined).map((m) => m.toLowerCase());
            const denied = item['permission_denied'] === true || item['denied'] === true ||
                itemStatus === 'denied' || itemStatus === 'rejected' || itemStatus === 'declined' ||
                (denialReason !== undefined && /^(?:denied|rejected|declined|approval_denied|permission_denied)$/i.test(denialReason)) ||
                messages.some((m) => /(?:permission|approval).{0,50}(?:denied|rejected)|(?:denied|rejected).{0,50}(?:permission|approval)|(?:rejected|declined) by (?:the )?user/.test(m));
            if (denied)
                status = 'denied';
            const ref = { stepIndex: idx, tool };
            ref.toolCallId = itemId;
            if (inputPreview !== undefined)
                ref.input = inputPreview.text;
            if (outputPreview !== undefined) {
                ref.output = outputPreview.text;
                if (outputPreview.truncated)
                    ref.truncated = true;
            }
            if (denied)
                ref.denied = true;
            const ev = { kind: 'activity-end', at, activity: ref, status };
            const dur = num(item, 'duration_ms');
            if (dur !== undefined)
                ev.durationSeconds = dur / 1000;
            out.push(ev);
            return out;
        }
        if (type === 'turn.completed') {
            state.sawTurnCompleted = true;
            const usage = toTokenUsage$2(obj(raw, 'usage'));
            if (usage !== undefined) {
                state.usage = usage;
                out.push({ kind: 'usage', at, usage });
            }
            return out;
        }
        if (type === 'turn.failed') {
            state.error = str$1(obj(raw, 'error'), 'message') ?? 'codex turn failed';
            out.push({
                kind: 'notice',
                at,
                level: 'error',
                message: state.error,
                raw,
            });
            return out;
        }
        if (type === 'error') {
            // `error` may be an object (codex's error envelope) or a bare string,
            // depending on the event. Try both rather than assume one shape.
            const e = obj(raw, 'error');
            const eString = typeof raw['error'] === 'string' ? raw['error'] : undefined;
            const message = str$1(e, 'message') ?? eString ?? str$1(raw, 'message') ?? 'codex reported an error';
            state.error = message;
            out.push({
                kind: 'notice',
                at,
                level: 'error',
                message,
                raw,
            });
            return out;
        }
        return out;
    };
    return state;
}
function buildResult$2(args) {
    const { jobId, startedAtMs, stateDir, exit, tx } = args;
    const durationMs = Date.now() - startedAtMs;
    let status;
    let error;
    const response = tx.answer.value();
    const early = earlyVerdict(exit, durationMs);
    if (early !== undefined) {
        ({ status, error } = early);
    }
    else if (!tx.sawTurnCompleted) {
        // The reachable case in practice is the untrusted-directory refusal, which
        // writes NOTHING to stdout and prints only to stderr. Guessing 'success'
        // here would be a lie.
        status = exit.code === 0 ? 'malformed' : 'error';
        // Usual causes: an untrusted directory, an auth failure, or an output-format change.
        error = tx.error ?? noResultText(exit);
    }
    else if (exit.code !== 0) {
        // turn.completed arrived but the process still failed. Corroboration wins.
        status = 'error';
        error = tx.error ?? `exited ${exit.code}${stderrClause(exit.stderr)}`;
    }
    else {
        const empty = emptyResponseVerdict(response, exit.stderr);
        if (empty !== undefined) {
            ({ status, error } = empty);
        }
        else {
            status = 'success';
        }
    }
    const out = jobResult({ provider: 'codex', jobId, status, error, exit, response, answerKey: tx.answer.answerKey(), startedAtMs, durationMs, stateDir });
    if (tx.usage !== undefined)
        out.usage = tx.usage;
    if (tx.threadId !== undefined)
        out.raw = { threadId: tx.threadId };
    return out;
}
// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------
/** Codex home: AGENT_SMITH_CODEX_HOME, then CODEX_HOME, then ~/.codex. */
function codexHome() {
    return configDir(['AGENT_SMITH_CODEX_HOME', 'CODEX_HOME'], '.codex');
}
/**
 * Extract ONLY the `models` array from either `codex debug models` output or
 * models_cache.json. Nothing else (notably `identity`) is passed through.
 */
function parseCodexModels(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return undefined;
    }
    const list = parsed?.models;
    if (!Array.isArray(list))
        return undefined;
    const out = [];
    for (const m of list) {
        if (m === null || typeof m !== 'object')
            continue;
        const r = m;
        if (typeof r['slug'] !== 'string' || r['slug'] === '')
            continue;
        const levels = Array.isArray(r['supported_reasoning_levels']) ? r['supported_reasoning_levels'] : [];
        const efforts = [];
        for (const l of levels) {
            const e = typeof l === 'string' ? l : l?.effort;
            if (typeof e === 'string' && e !== '' && !efforts.includes(e))
                efforts.push(e);
        }
        const info = {
            id: r['slug'],
            label: typeof r['display_name'] === 'string' && r['display_name'] !== '' ? r['display_name'] : r['slug'],
            efforts,
        };
        if (typeof r['default_reasoning_level'] === 'string' && r['default_reasoning_level'] !== '') {
            info.defaultEffort = r['default_reasoning_level'];
        }
        out.push(info);
    }
    return out;
}
/** Lazy, never throws. `run` and `home` are injectable for tests. */
async function listCodexModels(run, options, home = codexHome()) {
    const cat = {
        provider: 'codex',
        models: [],
        defaultSource: 'unknown',
        source: 'live',
        stale: false,
        verified: true,
    };
    try {
        let error;
        let models;
        const r = await run(codexBinary(), ['debug', 'models'], options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS);
        if (r.error === undefined)
            models = parseCodexModels(r.stdout);
        if (models === undefined || models.length === 0) {
            error = r.error ?? '`codex debug models` returned no models';
            const cached = readTextSafe$1(path.join(home, 'models_cache.json'));
            const fromCache = cached === undefined ? undefined : parseCodexModels(cached);
            if (fromCache !== undefined && fromCache.length > 0) {
                models = fromCache;
                cat.source = 'cache';
                // The live listing failed, so this is last-known data: callers must not
                // reject unknown ids against it.
                cat.stale = true;
                cat.error = `live listing failed (${error}); using ~/.codex/models_cache.json`;
            }
            else {
                models = [];
            }
        }
        cat.models = models;
        if (models.length === 0)
            cat.error = error;
        const defaults = codexHarnessDefaults(home);
        if (defaults.model !== undefined)
            cat.defaultModel = defaults.model;
        if (defaults.effort !== undefined)
            cat.defaultEffort = defaults.effort;
        if (defaults.model !== undefined || defaults.effort !== undefined)
            cat.defaultSource = 'harness-config';
    }
    catch (e) {
        cat.error = errMessage(e);
    }
    return cat;
}
/** Default model/effort from <home>/config.toml. Sync file read only. */
function codexHarnessDefaults(home = codexHome()) {
    const cfgText = readTextSafe$1(path.join(home, 'config.toml'));
    if (cfgText === undefined)
        return {};
    const cfg = parseTomlTopLevel(cfgText);
    const out = {};
    if (cfg['model'])
        out.model = cfg['model'];
    if (cfg['model_reasoning_effort'])
        out.effort = cfg['model_reasoning_effort'];
    return out;
}
/** Known model discovery noise does not describe the outcome of a worker turn. */
function codexStderrLevel(text) {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const refreshTimeout = /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+)?(?:ERROR\s+)?(?:(?:codex_models_manager::manager|codex_core::models_manager):\s+)?failed to refresh available models: request timed out\.?$/i;
    if (lines.length > 0 && lines.every(line => refreshTimeout.test(line)))
        return 'info';
    return /not inside a trusted directory|no such file|error/i.test(text) ? 'warn' : 'info';
}
const codexProvider = {
    name: 'codex',
    defaultUnrestricted: false,
    harnessDefaults: () => codexHarnessDefaults(),
    accountUsage: () => codexUsage(codexBinary()),
    available: () => binaryAvailable(codexBinary()),
    describeSandbox: sandboxPlan$2,
    listModels: (options) => listCodexModels(runCapture, options),
    spawn(spec) {
        const tx = createCodexTranslator(spec.maxOutputChars ?? 2000);
        return runNdjsonWorker({
            provider: 'codex',
            binary: codexBinary(),
            spec,
            buildArgv: buildArgv$2,
            translate: tx.onEvent,
            // codex exec only traps SIGINT (sending turn/interrupt so the abort is
            // recorded in thread history); SIGTERM stops it without recording abort.
            terminateSignal: 'SIGINT',
            // "Not inside a trusted directory..." is the single most useful line
            // codex emits and it is INFO-level, not an error — but it means the job
            // is dead. Level is about presentation, not job status.
            stderrLevel: codexStderrLevel,
            buildResult: (ctx) => buildResult$2({ ...ctx, tx }),
        });
    },
};/** Kimi is a harness. Read only its selected official route; a Moonshot API
 * wallet and a Kimi Code subscription are different accounts and units. */
const finite = (v) => typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const count = (v) => finite(typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v);
// Fixed destinations, no redirects, no refreshes. Never expose raw bodies,
// network errors, or the raw provider-list output (it contains API keys).
async function get(url, token, request) {
    if (typeof token !== 'string' || !token || /[\s*]/.test(token))
        return;
    try {
        const res = await request(url, {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
            redirect: 'error', signal: AbortSignal.timeout(DEFAULT_DISCOVERY_TIMEOUT_MS),
        });
        if (res.ok)
            return tryParseObject(await res.text());
        await res.body?.cancel();
    }
    catch { /* Failed reads disclose nothing about the balance. */ }
    return undefined;
}
function subscription(data) {
    const windows = new Map();
    function add(name, detail) {
        if (!detail)
            return;
        const limit = count(detail.limit), remaining = count(detail.remaining);
        const used = count(detail.used) ?? (limit && remaining !== undefined ? limit - remaining : undefined);
        const ratio = count(detail.used_ratio) ?? (limit !== undefined && limit > 0 && used !== undefined ? used / limit : undefined);
        if (ratio === undefined || !Number.isFinite(ratio * 100) || ratio < 0)
            return;
        const reset = Date.parse(str$1(detail, 'reset_time') ?? str$1(detail, 'resetTime') ?? '');
        windows.set(name, { name, usedPercent: Number((ratio * 100).toFixed(6)),
            resetsAt: Number.isFinite(reset) ? new Date(reset).toISOString() : undefined });
    }
    add('weekly', obj(data, 'usage'));
    for (const entry of Array.isArray(data?.limits) ? data.limits : []) {
        const window = obj(entry, 'window');
        const duration = count(window?.duration);
        if ((window?.timeUnit === 'TIME_UNIT_MINUTE' && duration === 300) || (window?.timeUnit === 'TIME_UNIT_HOUR' && duration === 5))
            add('rolling', obj(entry, 'detail'));
        if (window?.timeUnit === 'TIME_UNIT_WEEK' && duration === 1)
            add('weekly', obj(entry, 'detail'));
    }
    // Current precise ratios supersede rounded legacy counts, not extra windows.
    const usages = obj(data, 'usages');
    add('rolling', obj(usages, 'limit_5h'));
    add('weekly', obj(usages, 'limit_7d'));
    add('monthly-total', obj(usages, 'limit_month_total'));
    add('monthly-code', obj(usages, 'limit_month_code'));
    const level = str$1(obj(obj(data, 'user'), 'membership'), 'level');
    const plan = level && /^LEVEL_[A-Z_]{1,40}$/.test(level) ? level : undefined;
    return {
        source: 'Kimi Code /coding/v1/usages', scope: 'Kimi Code', plan,
        billing: plan === 'LEVEL_FREE' ? 'free' : windows.size ? 'subscription' : 'unknown',
        buckets: windows.size ? [{ id: 'Kimi Code', windows: [...windows.values()] }] : [],
        warning: windows.size ? 'Plan limits are not API funds. Extra usage may bill separately.'
            : 'No subscription windows available. Check Kimi Code sign-in and plan.',
    };
}
async function kimiUsage(config, model, home, request = fetch) {
    const providers = obj(config, 'providers') ?? {};
    const ids = Object.keys(providers);
    const selected = model ? str$1(obj(obj(config, 'models'), model), 'provider') : undefined;
    const id = selected ?? (ids.length === 1 ? ids[0] : undefined);
    const route = id && Object.hasOwn(providers, id) ? obj(providers, id) : undefined;
    if (route && id === 'managed:kimi-code') {
        const auth = tryParseObject(readTextSafe$1(path.join(home, 'credentials', 'kimi-code.json')) ?? '');
        const active = (count(auth?.expires_at) ?? 0) > Date.now() / 1000;
        return subscription(active ? await get('https://api.kimi.com/coding/v1/usages', auth?.access_token, request) : undefined);
    }
    const base = str$1(route, 'baseUrl')?.replace(/\/$/, '');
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
}function kimiBinary() {
    return process.env['AGENT_SMITH_KIMI_BIN'] ?? 'kimi';
}
function kimiHome() {
    return configDir(['AGENT_SMITH_KIMI_HOME', 'KIMI_CODE_HOME'], '.kimi-code');
}
function sandboxPlan$1(spec) {
    return {
        sandbox: 'kimi print mode: auto permission policy (no approval prompts; config deny rules still apply)',
        flags: [],
        readOnlyEnforced: false,
        unrestricted: true,
    };
}
function buildArgv$1(spec) {
    const argv = ['--output-format', 'stream-json'];
    if (spec.model !== undefined && spec.model !== '')
        argv.push('--model', spec.model);
    if (spec.conversation !== undefined && spec.conversation !== '') {
        // --session takes an OPTIONAL value, so `--session <id>` with an id starting
        // with "-" would be parsed as another option. The attached `=` form binds it
        // as a value; reject the remaining hostile shape rather than relying on the
        // CLI's own guard.
        if (spec.conversation.startsWith('-')) {
            throw new Error(`kimi session id must not start with "-": ${spec.conversation}`);
        }
        // A fresh run gets an id from the final resume_hint line; resume requires an
        // existing session, and the CLI refuses one from a different cwd.
        argv.push(`--session=${spec.conversation}`);
    }
    for (const dir of spec.addDirs ?? [])
        argv.push('--add-dir', dir);
    argv.push('-p', spec.prompt);
    return argv;
}
function toTokenUsage$1(usage) {
    const pick = (...keys) => {
        for (const k of keys) {
            const v = num(usage, k);
            if (v !== undefined && v >= 0)
                return v;
        }
        return undefined;
    };
    const out = {};
    const input = pick('prompt_tokens', 'input_tokens', 'inputTokens', 'input');
    const output = pick('completion_tokens', 'output_tokens', 'outputTokens', 'output');
    const thinking = pick('reasoning_tokens', 'thinking_tokens', 'reasoningTokens');
    const cacheRead = pick('cached_tokens', 'cache_read_input_tokens', 'cacheReadTokens');
    const total = pick('total_tokens', 'totalTokens');
    if (input !== undefined)
        out.inputTokens = input;
    if (output !== undefined)
        out.outputTokens = output;
    if (thinking !== undefined)
        out.thinkingTokens = thinking;
    if (cacheRead !== undefined)
        out.cacheReadTokens = cacheRead;
    if (total !== undefined)
        out.totalTokens = total;
    return Object.keys(out).length > 0 ? out : undefined;
}
/**
 * Did a serialized tool result carry an explicit error marker?
 *
 * The stream writer drops ToolResultEvent.isError, but the `output` value is
 * passed through stringifyToolOutput(), so a structured result may still carry
 * its own flag. Only explicit fields count; prose containing the word "error"
 * is not evidence.
 */
function toolOutputIsError(content) {
    const parsed = tryParseObject(content);
    if (parsed === undefined)
        return false;
    if (parsed['isError'] === true || parsed['is_error'] === true)
        return true;
    const status = str$1(parsed, 'status');
    if (status !== undefined && status.toLowerCase() === 'error')
        return true;
    return parsed['error'] !== undefined && parsed['error'] !== null && parsed['error'] !== false;
}
function contentText(value) {
    if (typeof value === 'string')
        return value;
    if (value === undefined)
        return '';
    try {
        const json = JSON.stringify(value);
        return json ?? String(value);
    }
    catch {
        return String(value);
    }
}
function createKimiTranslator(maxChars) {
    const answer = createAnswer('kimi');
    const tx = {
        answer,
        get finalText() {
            return answer.value();
        },
        sawError: false,
        recovery: new ErrorRecovery(),
        completedTools: 0,
        unrecognised: new Set(),
        onEvent: () => [],
    };
    let step = 0;
    let messages = 0;
    const toolSteps = new Map();
    const toolNames = new Map();
    const started = new Set();
    const ended = new Set();
    const stepFor = (id) => {
        const known = toolSteps.get(id);
        if (known !== undefined)
            return known;
        const idx = step++;
        toolSteps.set(id, idx);
        return idx;
    };
    const translate = (raw) => {
        const out = [];
        const at = nowIso();
        const role = str$1(raw, 'role');
        const type = str$1(raw, 'type') ?? '';
        const usage = toTokenUsage$1(obj(raw, 'usage') ?? obj(raw, 'tokens') ?? {});
        if (usage !== undefined) {
            tx.usage = usage;
            out.push({ kind: 'usage', at, usage });
        }
        if (role === 'meta') {
            if (type === 'system.version') {
                return out;
            }
            if (type === 'session.resume_hint') {
                const id = str$1(raw, 'session_id') ?? str$1(raw, 'sessionId');
                if (id === undefined || id === '') {
                    out.push({ kind: 'notice', at, level: 'warn', message: 'kimi resume hint without a session_id', raw });
                }
                else if (tx.sessionId === undefined) {
                    tx.sessionId = id;
                    out.push({ kind: 'started', at, conversationId: id, raw });
                }
                else if (tx.sessionId !== id) {
                    out.push({
                        kind: 'notice',
                        at,
                        level: 'warn',
                        message: `kimi resume hint changed the session id from ${tx.sessionId} to ${id}; keeping the first`,
                        raw,
                    });
                }
                return out;
            }
            if (type === 'turn.step.retrying') {
                const failed = num(raw, 'failed_attempt');
                const next = num(raw, 'next_attempt');
                const max = num(raw, 'max_attempts');
                const name = str$1(raw, 'error_name') ?? 'error';
                const message = str$1(raw, 'error_message') ?? '';
                const attempt = failed !== undefined && max !== undefined ? ` (attempt ${failed} of ${max})` : '';
                const retrying = next !== undefined ? `; retrying as ${next}` : '';
                out.push({ kind: 'notice', at, level: 'warn', message: `kimi ${name}${attempt}${retrying}: ${message}`.trim(), raw });
                return out;
            }
            if (type === 'error') {
                tx.sawError = true;
                tx.error = str$1(obj(raw, 'error'), 'message') ?? str$1(raw, 'message') ?? str$1(raw, 'error_message') ?? 'kimi error';
                tx.recovery.noteError('a worker error', tx.error, at);
                out.push({ kind: 'notice', at, level: 'error', message: tx.error, raw });
                return out;
            }
            const label = type === '' ? 'unknown' : type;
            tx.unrecognised.add(`meta:${label}`);
            out.push({
                kind: 'notice',
                at,
                level: 'info',
                message: `kimi emitted unrecognised meta line "${label}" (payload preserved in events.jsonl)`,
                raw,
            });
            return out;
        }
        if (role === 'assistant') {
            const content = str$1(raw, 'content');
            const calls = raw['tool_calls'];
            const hasAnyCall = Array.isArray(calls) && calls.length > 0;
            if (content !== undefined) {
                if (content.trim() === '') {
                    if (!hasAnyCall)
                        answer.emptyMessage();
                }
                else {
                    const messageKey = `m${++messages}`;
                    answer.text(content, messageKey);
                    out.push({ kind: 'text', at, text: content, stream: 'assistant', messageKey });
                }
            }
            if (calls !== undefined) {
                if (!Array.isArray(calls)) {
                    tx.unrecognised.add('assistant:tool_calls');
                    out.push({
                        kind: 'notice',
                        at,
                        level: 'warn',
                        message: 'kimi assistant tool_calls was not an array (payload preserved in events.jsonl)',
                        raw,
                    });
                }
                else {
                    for (const rawCall of calls) {
                        if (rawCall === null || typeof rawCall !== 'object' || Array.isArray(rawCall))
                            continue;
                        const call = rawCall;
                        const fn = obj(call, 'function');
                        const name = str$1(fn, 'name') ?? str$1(call, 'name') ?? 'tool';
                        answer.tool(name);
                        const id = str$1(call, 'id') ?? str$1(call, 'tool_call_id') ?? `call-${step}`;
                        let args = fn?.['arguments'] ?? call['arguments'];
                        if (typeof args === 'string') {
                            try {
                                args = JSON.parse(args);
                            }
                            catch { }
                        }
                        const input = preview(args, maxChars);
                        const idx = stepFor(id);
                        toolNames.set(id, name);
                        if (!started.has(id)) {
                            started.add(id);
                            const ref = { stepIndex: idx, tool: name, toolCallId: id };
                            if (input !== undefined) {
                                ref.input = input.text;
                                if (input.truncated)
                                    ref.truncated = true;
                            }
                            out.push({ kind: 'activity-start', at, activity: ref });
                            const steps = planFromTool('kimi', name, args);
                            if (steps !== undefined)
                                out.push({ kind: 'plan', at, steps });
                        }
                    }
                }
            }
            return out;
        }
        if (role === 'tool') {
            const id = str$1(raw, 'tool_call_id') ?? str$1(raw, 'id') ?? `tool-${step}`;
            if (ended.has(id)) {
                out.push({
                    kind: 'notice',
                    at,
                    level: 'info',
                    message: `kimi repeated tool result for "${id}" (ignored)`,
                    raw,
                });
                return out;
            }
            answer.tool(toolNames.get(id) ?? '');
            const content = contentText(raw['content']);
            const output = truncate(content, maxChars);
            const status = toolOutputIsError(content) ? 'error' : 'done';
            const ref = {
                stepIndex: stepFor(id),
                tool: toolNames.get(id) ?? 'tool',
                toolCallId: id,
                output: output.text,
            };
            if (output.truncated)
                ref.truncated = true;
            started.add(id);
            ended.add(id);
            tx.completedTools += 1;
            out.push({ kind: 'activity-end', at, activity: ref, status });
            return out;
        }
        if (type === 'error' || obj(raw, 'error') !== undefined) {
            tx.sawError = true;
            tx.error = str$1(obj(raw, 'error'), 'message') ?? str$1(raw, 'message') ?? 'kimi error';
            tx.recovery.noteError('a worker error', tx.error, at);
            out.push({ kind: 'notice', at, level: 'error', message: tx.error, raw });
            return out;
        }
        const label = role ?? (type !== '' ? type : 'unknown');
        const key = role === undefined ? `type:${label}` : `role:${label}`;
        tx.unrecognised.add(key);
        out.push({
            kind: 'notice',
            at,
            level: 'info',
            message: `kimi emitted unrecognised line "${label}" (payload preserved in events.jsonl)`,
            raw,
        });
        return out;
    };
    tx.onEvent = (raw) => {
        const out = translate(raw);
        tx.recovery.observe(out);
        return out;
    };
    return tx;
}
function buildResult$1(args) {
    const { jobId, startedAtMs, stateDir, exit, tx } = args;
    const durationMs = Date.now() - startedAtMs;
    const unrecognised = tx.unrecognised.size > 0
        ? ` · unrecognised lines: ${[...tx.unrecognised].join(', ')}`
        : '';
    let status;
    let error;
    const response = tx.answer.value();
    const recovered = tx.recovery.recovered(response, exit.code);
    const early = earlyVerdict(exit, durationMs);
    if (early !== undefined) {
        ({ status, error } = early);
    }
    else if (tx.sawError && recovered === undefined) {
        status = 'error';
        error = `${tx.error ?? 'worker error'}${unrecognised}${stderrClause(exit.stderr)}`;
    }
    else if (exit.code !== 0 && recovered === undefined) {
        status = 'error';
        error = exit.code === null
            ? `${noResultText({ code: exit.code, signal: exit.signal, stderr: '' })}${unrecognised}${stderrClause(exit.stderr)}`
            : `exited ${exit.code}${unrecognised}${stderrClause(exit.stderr)}`;
    }
    else {
        const tools = tx.completedTools > 0 ? ` · ${tx.completedTools} tool step(s) completed` : '';
        const empty = emptyResponseVerdict(response, exit.stderr, { detail: `${unrecognised}${tools}` });
        if (empty !== undefined) {
            ({ status, error } = empty);
        }
        else {
            status = 'success';
        }
    }
    const out = jobResult({ provider: 'kimi', jobId, status, error, exit, response, answerKey: tx.answer.answerKey(), startedAtMs, durationMs, stateDir });
    if (tx.usage !== undefined)
        out.usage = tx.usage;
    const raw = {};
    if (tx.sessionId !== undefined)
        raw['sessionId'] = tx.sessionId;
    if (tx.unrecognised.size > 0)
        raw['unrecognisedLines'] = [...tx.unrecognised];
    if (Object.keys(raw).length > 0)
        out.raw = raw;
    return out;
}
function parseKimiModels(stdout) {
    let parsed;
    try {
        parsed = JSON.parse(stdout);
    }
    catch {
        return undefined;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
        return undefined;
    const models = parsed.models;
    if (models === null || typeof models !== 'object' || Array.isArray(models))
        return undefined;
    const out = [];
    for (const [alias, raw] of Object.entries(models)) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
            continue;
        const entry = raw;
        const overrides = obj(entry, 'overrides') ?? {};
        const label = str$1(overrides, 'display_name') ??
            str$1(overrides, 'displayName') ??
            str$1(entry, 'display_name') ??
            str$1(entry, 'displayName') ??
            str$1(entry, 'model') ??
            alias;
        out.push({ id: alias, label, efforts: [] });
    }
    return out;
}
function providerConfig(run, timeout = DEFAULT_DISCOVERY_TIMEOUT_MS) {
    return run(kimiBinary(), ['provider', 'list', '--json'], timeout);
}
async function listKimiModels(run, options, home = kimiHome()) {
    const cat = {
        provider: 'kimi',
        models: [],
        defaultSource: 'unknown',
        source: 'live',
        stale: false,
        verified: true,
    };
    try {
        const r = await providerConfig(run, options?.timeoutMs);
        const models = r.error === undefined ? parseKimiModels(r.stdout) : undefined;
        if (models !== undefined && models.length > 0)
            cat.models = models;
        else
            cat.error = r.error ?? '`kimi provider list --json` returned no models';
        // The top-level default_model is not part of `provider list --json`; it is
        // read from the same config file the CLI reads.
        const { model } = kimiHarnessDefaults(home);
        if (model !== undefined) {
            cat.defaultModel = model;
            cat.defaultSource = 'harness-config';
        }
    }
    catch (e) {
        cat.error = errMessage(e);
    }
    return cat;
}
function kimiHarnessDefaults(home = kimiHome()) {
    const text = readTextSafe$1(path.join(home, 'config.toml'));
    if (text === undefined)
        return {};
    const model = parseTomlTopLevel(text)['default_model'];
    return model !== undefined && model !== '' ? { model } : {};
}
const kimiProvider = {
    name: 'kimi',
    supportsEffort: false,
    defaultUnrestricted: 'always',
    harnessDefaults: () => kimiHarnessDefaults(),
    async accountUsage() {
        const { stdout, error } = await providerConfig(runCapture);
        if (error)
            throw new Error('Kimi account discovery failed');
        return kimiUsage(tryParseObject(stdout) ?? {}, kimiHarnessDefaults().model, kimiHome());
    },
    available: () => binaryAvailable(kimiBinary()),
    describeSandbox: sandboxPlan$1,
    listModels: (options) => listKimiModels(runCapture, options),
    spawn(spec) {
        const tx = createKimiTranslator(spec.maxOutputChars ?? 2000);
        return runNdjsonWorker({
            provider: 'kimi',
            binary: kimiBinary(),
            spec,
            buildArgv: buildArgv$1,
            translate: tx.onEvent,
            ...(spec.effort !== undefined && spec.effort !== '' ? { preamble: [{
                        kind: 'notice',
                        at: nowIso(),
                        level: 'warn',
                        message: `kimi has no per-run effort flag; ignoring effort "${spec.effort}". ` +
                            'Set [thinking].effort or a model alias default_effort in config.toml instead.',
                    }] } : {}),
            buildResult: (ctx) => buildResult$1({ ...ctx, tx }),
            afterResult(final) {
                const notice = recoveredErrorNotice(tx.recovery.recovered(tx.finalText, final.exitCode), final);
                return notice === undefined ? [] : [notice];
            },
        });
    },
};/**
 * providers/opencode.ts — OpenCode CLI adapter (`opencode run`).
 *
 * ============================================================================
 * VERIFICATION LEVEL: PARTIAL. READ THIS BEFORE TRUSTING THE EVENT PARSER.
 * ============================================================================
 *
 * VERIFIED (by running `opencode run --help` on v2.0.24 and by executing the
 * command twice on this machine):
 *
 *   opencode run [flags] [<message...>]
 *     --format choice     "Output format (choices: default, json)"  -> json
 *     --model, -m string  "Model to use in the format provider/model#variant"
 *     --agent string      "Agent to use"
 *     --auto              "Auto-approve permissions that are not explicitly denied"
 *     --session, -s       "Session ID to continue, or to create if it does not exist"
 *     --continue, -c      "Continue the last session"
 *     --fork              "Fork the session before continuing"
 *     --thinking          "Show thinking blocks"
 *     --standalone        "Run with a private server instead of the background service"
 *     --dir <path>        directory to run in  (docs; NOT in --help output)
 *     --variant <string>  provider-specific reasoning effort (docs; NOT in --help)
 *
 * AND one event shape, observed live:
 *   {"type":"error","timestamp":1791335768123,"sessionID":"ses_eec11658...",
 *    "error":{"type":"provider.quota","message":"Upstream request failed:
 *              Insufficient account funds","status":402,"response":{"body":"..."}}}
 *
 * ============================================================================
 * WHAT I COULD NOT VERIFY, AND WHAT I DID ABOUT IT
 * ============================================================================
 * I could not observe a SUCCESSFUL opencode run. Both attempts failed at the
 * provider layer with `provider.quota` (HTTP 402, "Insufficient account funds")
 * and `provider.no-route` ("Model unavailable"). That is an account problem, not
 * a flag problem: the flags above came from --help and the envelope shape above
 * came from real output. But it means:
 *
 *   *** The success-path event names below are UNVERIFIED. ***
 *
 * OpenCode's documented SSE event vocabulary (from opencode.ai/docs/server,
 * "Events") is namespaced, e.g. `message.part.updated`, `session.idle`,
 * `session.error`, `message.updated`. That is the SERVER bus, and `run
 * --format json` is documented only as "raw JSON events" — it very likely
 * emits the same bus events, but "very likely" is not verification.
 *
 * THEREFORE THE STRATEGY FOR THIS ADAPTER IS DEFENSIVE PARSING, NOT PRECISE
 * PARSING. Concretely:
 *
 *   1. Every line is emitted as a `notice` with its raw payload, so NOTHING is
 *      ever invisible. If the parser misses a shape, the operator still sees the
 *      data and the mod surface still has something to draw. This is the whole
 *      design: an adapter that silently drops events is worse than one that
 *      forwards everything.
 *   2. Text, tool calls and usage are extracted by CONTENT, not by event name:
 *      we look for a `text`/`content`/`delta` string anywhere in the payload, a
 *      `tool`/`toolName` string plus a state field, and a `tokens`/`usage`
 *      object. That works across plausible namings.
 *   3. Unknown event types get an explicit "unrecognised event type" notice
 *      naming the type, so the first run against a real account tells us exactly
 *      what to add. That is a feature, not an apology.
 *   4. We never guess SUCCESS. The final response is taken from whatever text
 *      the stream produced; if the stream ended with an `error` event or the
 *      exit code is non-zero without explicit recovery completion, the job fails.
 *      Exit code alone is never enough to call it a success, as with agy.
 *
 * ALSO NOTE, and this is a real trap for anyone spawning this: `opencode run`
 * talks to a BACKGROUND SERVER by default. That means (a) it may pick up an
 * unrelated session's state, and (b) the process you spawn is not the process
 * doing the work. We pass `--standalone` so the run gets a private server and
 * the child's lifetime really is the job's lifetime — otherwise a cancel() does
 * nothing and a "finished" worker leaves a server running. `--standalone` is
 * documented but I could not confirm its runtime behaviour without a working
 * account; flagged in the README.
 *
 * MODEL IDs: `--model` takes `provider/model` and optionally `provider/model#variant`
 * ("variant (provider-specific reasoning effort)"). We do not guess how to
 * encode SpawnSpec.effort as a variant, so we pass it through verbatim when it
 * looks like a variant and otherwise append `#<effort>` only if the caller gave
 * an effort AND no `#` is already present. See buildArgv.
 */
function opencodeBinary() {
    return process.env['AGENT_SMITH_OPENCODE_BIN'] ?? 'opencode';
}
/** Sandbox flags for opencode. Shared by buildArgv and describeSandbox. */
function sandboxPlan(spec) {
    if (spec.unrestricted) {
        return { sandbox: 'opencode --auto (approve all non-denied permissions)', flags: ['--auto'], readOnlyEnforced: false, unrestricted: true };
    }
    return {
        sandbox: "opencode default permissions (agent's configured rules; no CLI flag to restrict or enforce read-only)",
        flags: [],
        readOnlyEnforced: false,
        unrestricted: false,
    };
}
/**
 * Build the exact argv for one opencode worker.
 *
 * The message is a TRAILING POSITIONAL (`opencode run [flags] [<message>]`), so
 * a prompt starting with "-" is safe. `--` is not used because --help does not
 * document it for this subcommand and we do not invent flags.
 *
 * KNOWN GAP: there is no verified way to set opencode's sandbox from the CLI.
 * `--auto` approves "permissions that are not explicitly denied", which is the
 * documented auto-approve mechanism and our mapping for unrestricted:true. For
 * unrestricted:false we simply OMIT --auto and rely on the agent's configured
 * permissions, because the CLI gives us no flag to turn auto-approval off and
 * inventing one would be worse than being permissive by default here. The
 * README flags this as a real asymmetry with agy/codex/claude.
 */
function buildArgv(spec) {
    const argv = ['run'];
    // Private server so the child's lifetime is the job's lifetime.
    argv.push('--standalone');
    // Verified choice: "default" (formatted for humans) or "json" (raw events).
    argv.push('--format', 'json');
    if (spec.model !== undefined && spec.model !== '') {
        argv.push('--model', withEffortVariant(spec.model, spec.effort));
    }
    else if (spec.effort !== undefined && spec.effort !== '') {
        throw new Error('opencode effort requires an explicit provider/model so its variant can be applied');
    }
    argv.push(...sandboxPlan(spec).flags);
    // --session both continues an existing session and creates it if absent,
    // which is exactly the semantics SpawnSpec.conversation needs.
    if (spec.conversation !== undefined && spec.conversation !== '') {
        argv.push('--session', spec.conversation);
    }
    // addDirs: DELIBERATELY IGNORED.
    //
    // The v2 docs list a `--dir` flag, but it is NOT in `opencode run --help` on
    // v2.0.26, and passing it makes the CLI print usage and exit non-zero — a
    // guaranteed spawn failure for any job that set addDirs. Verified 2026-10-09.
    // Emitting a flag that the binary rejects is strictly worse than not emitting
    // it, so we drop the request rather than pretending the directories were
    // widened. `run` has no sandbox to widen anyway: it works from the cwd we
    // spawn it in, which spawnWorker already sets to spec.cwd. callers should treat
    // opencode as having no addDirs support rather than assume otherwise.
    // Trailing positional message, last.
    argv.push(spec.prompt);
    return argv;
}
/**
 * Attach a reasoning effort to an opencode model id as `#variant`.
 *
 * WHY SO CAREFUL: `--model` is documented as `provider/model#variant`, so a
 * caller who already wrote the variant in (`anthropic/claude-x#high`) must not
 * get a second `#`. And an effort with no model is meaningless, so we refuse it
 * rather than emit `--effort`, which does not exist as a flag.
 *
 * UNVERIFIED: that opencode accepts an arbitrary variant string, and which
 * variant names are legal per provider. If the CLI rejects one, the job fails
 * with a clear error and no side effects — acceptable for a flag we cannot test.
 */
function withEffortVariant(model, effort) {
    if (effort === undefined || effort === '')
        return model;
    if (model.includes('#'))
        return model; // caller already encoded it
    return `${model}#${effort}`;
}
// ---------------------------------------------------------------------------
// Defensive extraction
// ---------------------------------------------------------------------------
/**
 * Find the first string value under any of `keys`, at the top level or one
 * level down inside `part` / `message` / `properties` / `data`.
 *
 * WHY DEPTH-ONE RECURSION: opencode's part payloads nest the useful fields
 * under `properties` (per its server docs, Part objects carry a `properties`
 * bag). Without this, the text extraction silently returns nothing and the
 * mod surface shows an empty job.
 */
function deepString(o, keys) {
    for (const k of keys) {
        const v = str$1(o, k);
        if (v !== undefined && v !== '')
            return v;
    }
    for (const nest of ['part', 'message', 'properties', 'data', 'info']) {
        const inner = obj(o, nest);
        if (inner === undefined)
            continue;
        for (const k of keys) {
            const v = str$1(inner, k);
            if (v !== undefined && v !== '')
                return v;
        }
    }
    return undefined;
}
function hasEmptyText(o, keys) {
    for (const k of keys) {
        if (str$1(o, k) === '')
            return true;
    }
    for (const nest of ['part', 'message', 'properties', 'data', 'info']) {
        const inner = obj(o, nest);
        if (inner === undefined)
            continue;
        for (const k of keys) {
            if (str$1(inner, k) === '')
                return true;
        }
    }
    return false;
}
/** Locate a `tokens`/`usage` object anywhere one or two levels down. */
function findUsage(o) {
    const direct = obj(o, 'usage') ?? obj(o, 'tokens');
    if (direct !== undefined)
        return direct;
    for (const nest of ['part', 'properties', 'info', 'message', 'data']) {
        const inner = obj(o, nest);
        if (inner === undefined)
            continue;
        const u = obj(inner, 'usage') ?? obj(inner, 'tokens');
        if (u !== undefined)
            return u;
        // Bus events nest the part one level further: { properties: { part: … } }.
        const part = obj(inner, 'part');
        if (part === undefined)
            continue;
        const deep = obj(part, 'usage') ?? obj(part, 'tokens');
        if (deep !== undefined)
            return deep;
    }
    return undefined;
}
/**
 * Normalize opencode's token counters.
 *
 * UNVERIFIED field names. opencode is models.dev-driven and its counters are
 * likely to mirror Vercel AI SDK naming (promptTokens / completionTokens /
 * cachedInputTokens) rather than snake_case, while `step_finish` parts observed
 * in the wild use SHORT keys (`input`, `output`, `reasoning`, `cache.read`).
 * We accept every spelling and leave anything we do not recognise undefined. We
 * never invent a total.
 */
function toTokenUsage(usage) {
    if (usage === undefined)
        return undefined;
    const pick = (...keys) => {
        for (const k of keys) {
            const v = num(usage, k);
            if (v !== undefined)
                return v;
        }
        return undefined;
    };
    const out = {};
    const input = pick('input_tokens', 'inputTokens', 'promptTokens', 'prompt_tokens', 'input');
    const output = pick('output_tokens', 'outputTokens', 'completionTokens', 'completion_tokens', 'output');
    const thinking = pick('reasoning_tokens', 'thinking_tokens', 'reasoningTokens', 'reasoning');
    const cacheRead = pick('cache_read_tokens', 'cacheReadTokens', 'cachedInputTokens') ?? num(obj(usage, 'cache'), 'read');
    const cacheWrite = pick('cache_write_tokens', 'cacheWriteTokens') ?? num(obj(usage, 'cache'), 'write');
    const total = pick('total_tokens', 'totalTokens');
    if (input !== undefined)
        out.inputTokens = input;
    if (output !== undefined)
        out.outputTokens = output;
    if (thinking !== undefined)
        out.thinkingTokens = thinking;
    if (cacheRead !== undefined)
        out.cacheReadTokens = cacheRead;
    if (cacheWrite !== undefined)
        out.cacheWriteTokens = cacheWrite;
    if (total !== undefined)
        out.totalTokens = total;
    return Object.keys(out).length > 0 ? out : undefined;
}
/** Terminal-state words we might see on a tool part. */
const DONE_WORDS = new Set(['completed', 'complete', 'done', 'success', 'succeeded', 'finished']);
const ERROR_WORDS = new Set(['error', 'failed', 'failure', 'cancelled', 'canceled', 'aborted']);
/** Failed tool calls that each get their own warning notice; the rest are only counted. */
const TOOL_ERROR_NOTICES = 5;
/** OpenCode's error type for a dropped or reset connection to the provider. */
const TRANSPORT_ERROR_TYPE = 'provider.transport';
/**
 * Build the translator.
 *
 * The contract with the caller is deliberately weak: emit a text event for
 * anything textual, an activity for anything tool-shaped, a usage event for any
 * token counters, a notice for EVERYTHING ELSE, and never throw on a shape we
 * did not anticipate. Verified failure modes already handled: `error` events
 * (observed live) and totally unknown types (spec'd above).
 */
function createOpencodeTranslator(maxChars) {
    const answer = createAnswer('opencode');
    const tx = {
        answer,
        get finalText() {
            return answer.value();
        },
        openToolNames: () => openParts.values(),
        sawTerminal: false,
        sawError: false,
        toolErrors: 0,
        unrecognised: new Set(),
        deniedNotices: [],
        recovery: new ErrorRecovery(),
        onEvent: () => [],
    };
    let step = 0;
    const partStep = new Map();
    const endedParts = new Set();
    const openParts = new Map();
    const translate = (raw) => {
        const out = [];
        const at = nowIso();
        const type = str$1(raw, 'type') ?? 'unknown';
        const sessionId = str$1(raw, 'sessionID') ?? str$1(raw, 'session_id');
        if (sessionId !== undefined) {
            if (tx.sessionId === undefined) {
                out.push({ kind: 'started', at, conversationId: sessionId, raw });
            }
            tx.sessionId = sessionId;
        }
        // ---- errors: the one shape we verified live -----------------------------
        if (type === 'error') {
            tx.sawError = true;
            const e = obj(raw, 'error');
            const data = obj(e ?? {}, 'data');
            const message = str$1(e, 'message') ?? str$1(data, 'message') ?? str$1(raw, 'message') ?? 'opencode error';
            const statusCode = data?.['statusCode'] ?? e?.['status'] ?? e?.['statusCode'];
            tx.error = typeof statusCode === 'number' ? `HTTP ${statusCode}: ${message}` : message;
            const errorType = str$1(e, 'type');
            // Quota / no-route failures are the two I actually hit. They are
            // environment failures (no money, no route) rather than the worker doing
            // something wrong, so we label them distinctly: the operator's fix is
            // billing or config, not a better prompt.
            // A dropped connection is different: OpenCode retries it and may finish
            // the work, so while the worker runs it is a warning, not a failure.
            // buildResult decides (ErrorRecovery) whether the job survived it.
            const isTransport = errorType === TRANSPORT_ERROR_TYPE;
            const isEnv = !isTransport && errorType !== undefined && (errorType.startsWith('provider.') || errorType.startsWith('auth.'));
            tx.recovery.noteError(isTransport ? 'a provider connection error' : 'a worker error', message, at);
            out.push({
                kind: 'notice',
                at,
                level: isTransport ? 'warn' : 'error',
                message: isTransport
                    ? `provider connection error (retrying): ${message}`
                    : isEnv ? `environment failure — ${errorType}: ${message}` : message,
                raw,
            });
            return out;
        }
        // ---- part location ------------------------------------------------------
        // `run --format json` emits `part` at the top level; the server bus nests it
        // under `properties`. Both carry the same Part object, so find it once.
        const part = obj(raw, 'part') ?? obj(obj(raw, 'properties') ?? {}, 'part');
        const partState = obj(part ?? {}, 'state') ?? obj(raw, 'state');
        const partType = str$1(part, 'type') ?? '';
        const isStepStart = type === 'step_start' || type === 'step-start' || partType === 'step-start';
        const isStepFinish = type === 'step_finish' || type === 'step-finish' || partType === 'step-finish';
        // ---- usage, wherever it hides -------------------------------------------
        // A `step_finish` reports only its own step's counters, so accumulate them.
        // Other carriers (message.updated) report a running total, so replace.
        const usage = toTokenUsage(findUsage(raw));
        if (usage !== undefined) {
            let merged;
            if (isStepFinish)
                merged = addUsage(tx.usage, usage);
            // A step's opening counters must not clobber what previous steps added.
            else if (isStepStart)
                merged = tx.usage ?? usage;
            else
                merged = usage;
            tx.usage = merged;
            out.push({ kind: 'usage', at, usage: merged });
        }
        // ---- tool-shaped parts --------------------------------------------------
        // Detection is by content: a `tool`/`toolName` string plus a state word, or a
        // tool-shaped `part`. `part.state` is an OBJECT, so its state word has to be
        // read off it — a plain string search never sees it.
        const isToolType = type.includes('tool') || partType === 'tool' || partType === 'tool_use';
        const toolName = str$1(part, 'tool') ??
            str$1(part, 'toolName') ??
            deepString(raw, ['tool', 'toolName', 'tool_name', 'name']);
        const stateWord = (str$1(partState, 'status') ??
            str$1(partState, 'state') ??
            deepString(raw, ['state', 'status']) ??
            '').toLowerCase();
        // Prefer the CALL id over the part id: the part id can differ between a
        // streaming update and the completed record for the same call, and splitting
        // those into two steps double-counts the tool.
        const partId = str$1(part, 'callID') ??
            str$1(part, 'callId') ??
            str$1(partState, 'callID') ??
            str$1(partState, 'callId') ??
            deepString(raw, ['callID', 'callId', 'id', 'partID', 'partId']) ??
            `anon-${step}`;
        if (toolName !== undefined && (stateWord !== '' || isToolType)) {
            const isDone = DONE_WORDS.has(stateWord) || type.endsWith('.completed') || type.endsWith('.done');
            const isErr = ERROR_WORDS.has(stateWord) || type.endsWith('.error');
            const isReplay = endedParts.has(partId);
            if (!isReplay) {
                answer.tool(toolName);
                if (isDone || isErr)
                    openParts.delete(partId);
                else
                    openParts.set(partId, toolName);
            }
            if (isDone || isErr)
                endedParts.add(partId);
            const errorTexts = [
                str$1(partState, 'error'),
                str$1(obj(partState, 'error'), 'message'),
                deepString(raw, ['error', 'message']),
                deepString(raw, ['error']),
            ];
            const denied = errorTexts.some((t) => t !== undefined && (t.toLowerCase().includes('denied') || t.toLowerCase().includes('permission')));
            const inputValue = partState?.['input'] ??
                part?.['input'] ??
                obj(raw, 'properties')?.['input'] ??
                raw['input'] ??
                raw['arguments'];
            const input = preview(inputValue, maxChars);
            // An error-state part often reports its only detail under `state.error`,
            // sometimes as a string and sometimes as `{ message }`.
            const stateError = partState?.['error'];
            const stateErrorText = typeof stateError === 'string' ? stateError : str$1(obj(partState, 'error'), 'message');
            const outputValue = partState?.['output'] ?? stateErrorText ?? part?.['output'] ?? raw['output'] ?? raw['result'];
            const output = preview(outputValue, maxChars);
            if (!partStep.has(partId)) {
                const idx = step++;
                partStep.set(partId, idx);
                const ref = { stepIndex: idx, tool: toolName, toolCallId: partId };
                if (input !== undefined)
                    ref.input = input.text;
                if (input?.truncated === true)
                    ref.truncated = true;
                if (denied)
                    ref.denied = true;
                out.push({ kind: 'activity-start', at, activity: ref });
            }
            if (isDone || isErr) {
                const idx = partStep.get(partId) ?? step++;
                partStep.set(partId, idx);
                let status = isErr ? 'error' : 'done';
                if (denied)
                    status = 'denied';
                const ref = { stepIndex: idx, tool: toolName, toolCallId: partId };
                if (input !== undefined)
                    ref.input = input.text;
                if (output !== undefined) {
                    ref.output = output.text;
                    if (output.truncated)
                        ref.truncated = true;
                }
                if (denied)
                    ref.denied = true;
                out.push({ kind: 'activity-end', at, activity: ref, status });
                if (denied)
                    tx.deniedNotices.push(toolName);
                else if (isErr) {
                    // A failed tool call (a `read` of a missing path) is evidence, not a
                    // verdict: the agent usually recovers and still delivers its report.
                    // Only `error` / `session.error`, a nonzero exit or an empty report fail the job.
                    tx.toolErrors += 1;
                    const detail = (stateErrorText ?? output?.text ?? '').split('\n')[0].slice(0, 160);
                    // The count is the evidence; past a few, per-call warnings only bury real ones.
                    if (tx.toolErrors <= TOOL_ERROR_NOTICES)
                        out.push({
                            kind: 'notice',
                            at,
                            level: 'warn',
                            message: `opencode tool ${toolName} failed (step ${idx})${detail === '' ? '' : `: ${detail}`}`,
                        });
                }
            }
            else {
                // In-flight: emit an update so a long tool call is not a silent gap.
                const idx = partStep.get(partId) ?? 0;
                const ref = { stepIndex: idx, tool: toolName, toolCallId: partId };
                if (input !== undefined)
                    ref.input = input.text;
                if (output !== undefined)
                    ref.output = output.text;
                out.push({ kind: 'activity-update', at, activity: ref });
            }
            return out;
        }
        // ---- text ---------------------------------------------------------------
        const text = deepString(raw, ['text', 'content', 'delta', 'textDelta']);
        const msgId = str$1(part, 'messageID') ?? str$1(part, 'messageId') ?? deepString(raw, ['messageID', 'messageId']);
        const isThinking = type.includes('thinking') || type.includes('reasoning') || partType === 'thinking' || partType === 'reasoning';
        if (text !== undefined && text !== '') {
            if (!isThinking)
                answer.text(text, msgId);
            out.push({ kind: 'text', at, text, stream: isThinking ? 'thinking' : 'assistant', ...(msgId === undefined ? {} : { messageKey: msgId }) });
            // A text event is also our best evidence the run is producing output, so
            // it doubles as a terminal marker candidate below.
            return out;
        }
        if (!isThinking && (type === 'text' || partType === 'text') && hasEmptyText(raw, ['text', 'content', 'delta', 'textDelta'])) {
            if (msgId === undefined)
                answer.emptyMessage();
            else
                answer.text('', msgId);
            return out;
        }
        // ---- step boundaries ----------------------------------------------------
        if (isStepStart || isStepFinish) {
            // Verified in the installed OpenCode CLI: session.step.ended emits
            // step_finish with part.reason = data.finish. Tool-call/length finishes
            // end only a step; "stop" confirms the assistant finished normally.
            if (isStepFinish && str$1(part, 'reason') === 'stop')
                tx.recovery.noteCompletion();
            else
                tx.recovery.invalidateCompletion();
            return out;
        }
        // ---- session lifecycle --------------------------------------------------
        // Documented bus names (opencode.ai/docs/server "Events"), UNVERIFIED for
        // `run --format json`. Treated as terminal only for the unambiguous ones.
        if (type === 'session.idle' || type === 'session.idle.completed' || type === 'session.completed') {
            tx.sawTerminal = true;
            tx.recovery.noteCompletion();
            out.push({ kind: 'notice', at, level: 'info', message: `opencode ${type}`, raw });
            return out;
        }
        if (type === 'session.error') {
            tx.sawError = true;
            tx.error = str$1(obj(raw, 'error'), 'message') ?? str$1(raw, 'message') ?? 'opencode session.error';
            tx.recovery.noteError('a worker error', tx.error, at);
            out.push({ kind: 'notice', at, level: 'error', message: tx.error, raw });
            return out;
        }
        // ---- fallthrough: never drop data ---------------------------------------
        if (type === 'unknown' || !KNOWN_TYPES.has(type)) {
            tx.unrecognised.add(type);
            out.push({
                kind: 'notice',
                at,
                level: 'info',
                message: `opencode emitted unrecognised event type "${type}" (payload preserved in events.jsonl)`,
                raw,
            });
            return out;
        }
        out.push({ kind: 'notice', at, level: 'info', message: `opencode ${type}`, raw });
        return out;
    };
    tx.onEvent = (raw) => {
        const out = translate(raw);
        tx.recovery.observe(out);
        return out;
    };
    return tx;
}
/**
 * The event types we have a behaviour for. Anything outside this set gets the
 * "unrecognised" notice. Kept as a set (rather than a switch with a default) so
 * adding a handled type is a one-line, reviewable change.
 */
const KNOWN_TYPES = new Set([
    'error',
    'step_start',
    'step-start',
    'step_finish',
    'step-finish',
    'session.idle',
    'session.idle.completed',
    'session.completed',
    'session.error',
    'session.updated',
    'message.updated',
    'message.part.updated',
    'message.part.completed',
    'message.completed',
    'tool.started',
    'tool.completed',
    'tool.error',
    'text',
    'unknown',
]);
// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------
function buildResult(args) {
    const { jobId, startedAtMs, stateDir, exit, tx } = args;
    const durationMs = Date.now() - startedAtMs;
    let status;
    let error;
    // Event types the parser did not know: the clue when a run looks empty or broken.
    const unrecognised = tx.unrecognised.size > 0 ? ` · unrecognised events: ${[...tx.unrecognised].join(', ')}` : '';
    const toolErrors = tx.toolErrors > 0 ? ` · ${tx.toolErrors} tool error(s)` : '';
    // An error the worker got past: more work and a final report followed it. A
    // signal kill is no evidence of completion, so it needs a real exit code.
    for (const name of tx.openToolNames())
        tx.answer.tool(name);
    const response = tx.answer.value();
    const recovered = tx.recovery.recovered(response, exit.code);
    const early = earlyVerdict(exit, durationMs);
    if (early !== undefined) {
        ({ status, error } = early);
    }
    else if (tx.sawError && recovered === undefined) {
        // An `error` or `session.error` event (never a failed tool call: see
        // toolErrors). opencode's provider.quota 402 exits 1 with an error event
        // and no text, so this is the common path for a misconfigured account.
        status = 'error';
        error = `${tx.error ?? 'worker error'}${unrecognised}${stderrClause(exit.stderr)}`;
    }
    else if (tx.deniedNotices.length > 0) {
        // Same reasoning as agy: a denied tool means the work did not happen, and
        // opencode may well exit 0. Do not report that as a success.
        status = 'denied';
        error = deniedText(tx.deniedNotices, '');
    }
    else if (exit.code !== 0 && recovered === undefined) {
        status = 'error';
        error = `exited ${exit.code}${unrecognised}${toolErrors}${stderrClause(exit.stderr)}`;
    }
    else {
        const empty = emptyResponseVerdict(response, exit.stderr, { detail: `${unrecognised}${toolErrors}` });
        if (empty !== undefined) {
            ({ status, error } = empty);
        }
        else {
            status = 'success';
        }
    }
    const out = jobResult({ provider: 'opencode', jobId, status, error, exit, response, answerKey: tx.answer.answerKey(), startedAtMs, durationMs, stateDir });
    if (tx.usage !== undefined)
        out.usage = tx.usage;
    if (tx.unrecognised.size > 0)
        out.raw = { unrecognisedEventTypes: [...tx.unrecognised] };
    if (tx.sessionId !== undefined) {
        out.raw = { ...(out.raw ?? {}), sessionId: tx.sessionId };
    }
    return out;
}
// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------
/** Parse `opencode models` lines (`provider/model`, optionally `#variant` is not expected). */
function parseOpencodeModels(stdout) {
    const seen = new Set();
    const out = [];
    for (const raw of stdout.split(/\r?\n/)) {
        const id = raw.trim().split(/\s+/)[0] ?? '';
        // Accept only provider/model-looking tokens; skip banners and noise.
        if (!/^[A-Za-z0-9_.-]+\/[^\s]+$/.test(id) || seen.has(id))
            continue;
        seen.add(id);
        out.push({ id, label: id, efforts: [] });
    }
    return out;
}
/** Lazy, never throws. verified:false — the output format is unconfirmed. */
async function listOpencodeModels(run, options) {
    const base = {
        provider: 'opencode',
        models: [],
        defaultSource: 'unknown',
        source: 'live',
        stale: false,
        verified: false,
    };
    try {
        const r = await run(opencodeBinary(), ['models'], options?.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS);
        const models = parseOpencodeModels(r.stdout);
        if (models.length > 0)
            return { ...base, models };
        return {
            ...base,
            error: r.error ?? '`opencode models` printed no recognizable models (output format unverified; pass an explicit provider/model)',
        };
    }
    catch (e) {
        return { ...base, error: errMessage(e) };
    }
}
const opencodeProvider = {
    name: 'opencode',
    defaultUnrestricted: false,
    accountUsage: () => opencodeUsage(opencodeBinary()),
    available: () => binaryAvailable(opencodeBinary()),
    describeSandbox: sandboxPlan,
    listModels: (options) => listOpencodeModels(runCapture, options),
    spawn(spec) {
        const tx = createOpencodeTranslator(spec.maxOutputChars ?? 2000);
        return runNdjsonWorker({
            provider: 'opencode',
            binary: opencodeBinary(),
            spec,
            buildArgv,
            // `run --format json` is documented as raw JSON events, but --format
            // default prints human text, and a future version could add banner lines;
            // the runner surfaces those rather than dropping them.
            translate: tx.onEvent,
            buildResult: (ctx) => buildResult({ ...ctx, tx }),
            afterResult(final) {
                const notice = recoveredErrorNotice(tx.recovery.recovered(tx.finalText, final.exitCode), final);
                return notice === undefined ? [] : [notice];
            },
        });
    },
};/**
 * providers/registry.ts — name → Provider, plus machine capability detection.
 *
 * WHY A REGISTRY AND NOT A SWITCH STATEMENT
 * =========================================
 * ARCHITECTURE.md's whole premise is a MIXED PIPELINE: a task names different
 * workers per stage (implement: gemini, review: codex, moderate: claude). So
 * provider selection is data, not control flow — a stage says `provider: codex`
 * and something has to turn that string into a live Provider. This is that
 * something, and it is the only place that knows the full provider set.
 *
 * Two exports matter:
 *   - `getProvider(name)` / `PROVIDERS` — lookup. Throws on unknown names
 *     because a typo in a stage config should fail loudly at startup, not
 *     silently run no worker.
 *   - `detectAvailable()` — which of these CLIs exist on THIS machine. Powers
 *     the mod's provider readout and lets the supervisor refuse a plan it
 *     cannot staff before burning a job slot on it.
 */
// ---------------------------------------------------------------------------
// The provider set
// ---------------------------------------------------------------------------
/**
 * Canonical ordering. This is the order detectAvailable() reports in and the
 * order the mod lists them, and it is CHEAPEST-MOST-VERIFIED FIRST on purpose:
 * agy and claude are the two we verified end to end against live models, so if
 * something is wrong with detection, the providers we trust most show up first.
 */
const PROVIDERS = Object.freeze([
    agyProvider,
    codexProvider,
    opencodeProvider,
    claudeProvider,
    kimiProvider,
]);
/** name → Provider. Built once; the set is static. */
const BY_NAME = new Map(PROVIDERS.map((p) => [p.name, p]));
/** All known provider names, in canonical order. */
function providerNames() {
    return PROVIDERS.map((p) => p.name);
}
/**
 * Look up a provider by name.
 *
 * THROWS on an unknown name. Deliberate: a stage config with `provider: cdoe`
 * is a typo, and the failure mode we want is a startup crash with the list of
 * valid names, not a pipeline that silently runs zero workers and reports green.
 */
function getProvider(name) {
    const p = BY_NAME.get(name);
    if (p === undefined) {
        throw new Error(`unknown provider "${name}". Known providers: ${providerNames().join(', ')}. ` +
            'Register the adapter in registry.ts (PROVIDERS) to add one.');
    }
    return p;
}
/** Non-throwing lookup, for config validation that wants to report rather than raise. */
function findProvider(name) {
    return BY_NAME.get(name);
}
function effectiveDefaultUnrestricted(provider) {
    if (provider?.defaultUnrestricted === 'always')
        return 'always';
    return provider?.defaultUnrestricted === true && process.env['AGENT_SMITH_AGY_RESTRICTED'] !== '1';
}
function effectiveUnrestricted(provider, requested) {
    const def = effectiveDefaultUnrestricted(provider);
    if (def === 'always')
        return true;
    return requested ?? def;
}
async function probeAvailability(providers = PROVIDERS) {
    return Promise.all(providers.map(async (p) => {
        const binary = binaryFor(p.name);
        try {
            const ok = await p.available();
            return { provider: p, name: p.name, status: ok ? 'installed' : 'not-installed', binary };
        }
        catch (err) {
            return {
                provider: p,
                name: p.name,
                status: 'failed',
                binary,
                reason: errMessage(err),
            };
        }
    }));
}
// ---------------------------------------------------------------------------
// Binary resolution (for display and for the mod's "not installed" hint)
// ---------------------------------------------------------------------------
/**
 * The binary name/path a provider will actually exec.
 *
 * Each adapter honours an AGENT_SMITH_<NAME>_BIN override so an operator can
 * point at a non-PATH install without editing code. Surfaced here so the
 * "provider not found" message tells you which command was looked for.
 */
function binaryFor(providerName) {
    switch (providerName) {
        case 'agy':
            return agyBinary();
        case 'codex':
            return codexBinary();
        case 'opencode':
            return opencodeBinary();
        case 'claude':
            return claudeBinary();
        case 'kimi':
            return kimiBinary();
        default:
            return providerName;
    }
}/**
 * atomic.ts — the write primitives the state format depends on.
 *
 * WHY THIS FILE EXISTS AT ALL
 * ===========================
 *
 * `job.json` is the anchor: the one file a reader MUST be able to read, and the
 * file that carries both the terminal verdict and the liveness clock. If it can
 * be observed half-written, then for one poll window every reader sees a
 * malformed manifest, the job reads as `unknown`, and the channel's Gate 3 (a
 * terminal claim needs a terminal timestamp) suppresses the one notification
 * that mattered. We write this file, so we never let a reader see it
 * half-written.
 *
 * The primitive is the standard one: write a sibling temp file, then rename.
 * `rename(2)` is atomic within a filesystem, so a reader sees either the whole
 * previous file or the whole new one and never a splice of the two.
 *
 * appendFileSync is used for the append-only logs and needs no atomicity: a
 * partially-written LAST LINE is fine for NDJSON, because readers already skip
 * lines that do not parse (see the mod's `toolHistoryFromEvents`, which skips
 * them explicitly). Rewriting them atomically would cost a full copy per event.
 */
/** Monotonic counter so two atomic writes in the same millisecond cannot collide. */
let tempCounter = 0;
/** Write a file so a reader never observes a partial body. Creates parent dirs. */
function writeAtomic(filePath, body) {
    const dir = path.dirname(filePath);
    mkdirSync(dir, { recursive: true });
    tempCounter += 1;
    const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${tempCounter}`);
    try {
        // 'wx' would be stricter but races with nothing here and adds a failure mode
        // (a stale temp from a killed process) that costs more than it prevents.
        writeFileSync(tmp, body);
        renameSync(tmp, filePath);
    }
    catch (err) {
        try {
            unlinkSync(tmp);
        }
        catch {
            /* the rename may have already consumed it */
        }
        throw err;
    }
}
/** writeAtomic + a JSON body. Pretty-printed, because these files get read by humans. */
function writeJsonAtomic(filePath, value) {
    writeAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
/**
 * Create a marker file, writing `body` into it.
 *
 * Return value is whether WE created it. That matters: cancel is idempotent, and
 * the FIRST request is the one whose instant is the cancellation instant.
 */
function createMarker(filePath, body) {
    mkdirSync(path.dirname(filePath), { recursive: true });
    let fd;
    try {
        fd = openSync(filePath, 'wx');
    }
    catch {
        return false; // already there
    }
    try {
        writeFileSync(fd, body);
        // Best-effort durability. A cancel marker lost to a machine crash costs one
        // un-cancelled job; an fsync on every cancel would cost the user a stall on
        // a path that runs while they are watching.
        try {
            fsyncSync(fd);
        }
        catch {
            /* not all filesystems support it; the rename below is the real barrier */
        }
    }
    finally {
        closeSync(fd);
    }
    return true;
}function teamCounts(team) {
    const counts = { total: 0, working: 0, waiting: 0, stopped: 0, done: 0, failed: 0, killed: 0 };
    for (const member of team?.members ?? []) {
        counts.total += 1;
        counts[member.state] += 1;
    }
    return counts;
}
function hasTeam(team) {
    return team != null && team.members.length > 0;
}
function agentsWord(n) {
    return n === 1 ? 'agent' : 'agents';
}
function memberMark(member) {
    return member.state === 'waiting' && member.lastPost !== null ? 'reported' : member.state;
}
const MARK_RANK = { working: 0, failed: 1, stopped: 2, reported: 3, waiting: 4, done: 5, killed: 6 };
function sortMembers(members) {
    return [...members].sort((a, b) => MARK_RANK[memberMark(a)] - MARK_RANK[memberMark(b)] ||
        (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0) ||
        a.name.localeCompare(b.name));
}
const SWARM_WAIT = /\bswarm_wait\b|^waiting on team$/i;
function newestTeamEventAt(team) {
    let newest = null;
    if (typeof team?.boardUpdatedAt === 'number' && Number.isFinite(team.boardUpdatedAt)) {
        newest = team.boardUpdatedAt;
    }
    for (const m of team?.members ?? []) {
        if (typeof m.lastEventAt === 'number' && Number.isFinite(m.lastEventAt)) {
            newest = newest === null ? m.lastEventAt : Math.max(newest, m.lastEventAt);
        }
        if (typeof m.wokeAt === 'number' && Number.isFinite(m.wokeAt)) {
            newest = newest === null ? m.wokeAt : Math.max(newest, m.wokeAt);
        }
    }
    return newest;
}
function memberModelName(member) {
    const label = (member.modelLabel ?? '').replace(/\s*\([^)]*\)/g, '').trim();
    if (label !== '')
        return label;
    return (member.model ?? '').trim();
}
function waitingOnSummary(team) {
    const working = (team?.members ?? []).filter((m) => m.state === 'working');
    if (working.length === 0)
        return undefined;
    if (working.length === 1) {
        const w = working[0];
        const model = memberModelName(w);
        return model ? `${w.name} (${model})` : w.name;
    }
    const ordered = sortMembers(working);
    const shown = ordered.slice(0, 2).map((m) => m.name);
    const extra = ordered.length > 2 ? `, +${ordered.length - 2}` : '';
    return `${ordered.length} ${agentsWord(ordered.length)} (${shown.join(', ')}${extra})`;
}
function stillWorking(member, run) {
    if (member.state !== 'working' || !run.live)
        return false;
    const acted = member.lastEventAt ?? member.startedAt;
    if (acted === null || run.startedAt === null || acted >= run.startedAt)
        return true;
    return typeof member.wokeAt === 'number' && Number.isFinite(member.wokeAt) && member.wokeAt >= run.startedAt;
}
function settleTeam(team, run) {
    const stops = (m) => m.state === 'working' && !stillWorking(m, run);
    if (!team.members.some(stops))
        return team;
    return { ...team, members: team.members.map((m) => (stops(m) ? { ...m, state: 'stopped' } : m)) };
}
const MEMBER_FILE_MAX = 100;
function fnv1a(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}
/**
 * The file name for a member's view: its id with anything outside [A-Za-z0-9._-]
 * replaced, at most 100 characters; a cut name ends in a hash of the whole id.
 */
function memberFileName(memberId) {
    const safe = memberId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || '_';
    const ext = '.json';
    if (safe.length + ext.length <= MEMBER_FILE_MAX)
        return `${safe}${ext}`;
    const hash = fnv1a(memberId);
    return `${safe.slice(0, MEMBER_FILE_MAX - ext.length - hash.length - 1)}-${hash}${ext}`;
}// Shared with the mod, which renders the digest; the mod loader cannot import forge, so it lives there.
const RECENT_ACTIVITIES = 5;
const LATEST_TEXT_CHARS = 4_000;
const TEAM_MEMBERS_CAP = 64;
class JobWriter {
    jobId;
    repo;
    flushMs;
    manifest = null;
    progress = null;
    recent = [];
    lastActivity = null;
    lastFlushMs = 0;
    toolCalls = 0;
    toolSteps = new Set();
    latestText = null;
    currentMessage = '';
    toolErrorSteps = new Set();
    lastAliveAt = null;
    workerPid;
    lastHeartbeatFlushMs = 0;
    firstEventSeen = false;
    firstEventWasError = false;
    tracker = new ProgressTracker();
    view = { schema: 1, prompt: '', preamble: null, transcript: [], tools: [], timeline: [], truncated: false };
    deltaOpen = false;
    textKey;
    viewSequence = 0;
    conversation = null;
    finished = false;
    cancelRequestedAt = null;
    cwd = '';
    realCwd = '';
    baselinePending = null;
    baselineSigs = new Map();
    changed = null;
    unattributed = [];
    staleReads = [];
    toolInputs = '';
    editToolInputs = '';
    editStepsCompleted = new Set();
    team = null;
    teamDirty = false;
    pendingViews = new Map();
    writtenViews = new Map();
    lastTeamFlushMs = 0;
    planBody = null;
    constructor(options) {
        this.repo = options.repo;
        this.jobId = options.jobId;
        this.flushMs = options.flushMs ?? PROGRESS_FLUSH_MS;
    }
    start(input) {
        const now = new Date().toISOString();
        const turn = typeof input.turn === 'number' && Number.isInteger(input.turn) && input.turn >= 1 ? input.turn : 1;
        const chainStartedAt = input.chainStartedAt ?? now;
        this.view = {
            ...this.view,
            prompt: input.prompt.slice(0, 64_000),
            preamble: input.preamble?.slice(0, 4_000) ?? null,
            ...(input.messages !== undefined && input.messages.length > 0
                ? { messages: input.messages.map((m) => ({ sender: m.sender, text: m.text.slice(0, 64_000) })) }
                : {}),
            truncated: input.prompt.length > 64_000 || (input.preamble?.length ?? 0) > 4_000,
        };
        this.conversation = input.conversation;
        const manifest = {
            schema: SCHEMA_VERSION,
            jobId: this.jobId,
            name: input.name ?? this.jobId,
            workerId: input.workerId ?? this.jobId,
            turn,
            role: input.mode,
            latestSummary: null,
            summarySource: null,
            provider: input.provider,
            mode: input.mode,
            model: input.model,
            effort: input.effort,
            cwd: input.cwd,
            task: input.task === undefined ? taskTitle(input.prompt) : taskTitle(input.task),
            promptChars: input.prompt.length,
            unrestricted: input.unrestricted,
            conversation: input.conversation,
            ownerPid: process.pid,
            timeoutMs: input.timeoutMs,
            status: 'running',
            createdAt: now,
            updatedAt: now,
            startedAt: now,
            chainStartedAt,
            finishedAt: null,
            exitCode: null,
            jobStatus: null,
            error: null,
            deniedActions: [],
            usage: null,
            ...(input.provider === 'agy' && turn > 1 ? { usageScope: 'turn' } : {}),
            toolCalls: 0,
            pipeline: input.pipeline,
            stage: input.stage,
            attempt: input.attempt,
            ...(input.modelRequested === undefined ? {} : { modelRequested: input.modelRequested }),
            ...(input.modelResolved === undefined ? {} : { modelResolved: input.modelResolved }),
            ...(input.modelSource === undefined ? {} : { modelSource: input.modelSource }),
            ...(input.preambleApplied === undefined ? {} : { preambleApplied: input.preambleApplied }),
            ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
            ...(input.sandboxFlags === undefined ? {} : { sandboxFlags: input.sandboxFlags }),
            ...(input.readOnlyRequested === undefined ? {} : { readOnlyRequested: input.readOnlyRequested }),
            ...(input.readOnlyEnforced === undefined ? {} : { readOnlyEnforced: input.readOnlyEnforced }),
            ...(input.continuedFrom ? { continuedFrom: input.continuedFrom } : {}),
            ...(input.continuationKind ? { continuationKind: input.continuationKind } : {}),
            ...(input.watchedFiles !== undefined && Object.keys(input.watchedFiles).length > 0
                ? { watchedFiles: input.watchedFiles }
                : {}),
        };
        this.manifest = manifest;
        this.progress = {
            jobId: this.jobId,
            lastEventAt: now,
            recentActivities: [],
            lastActivity: null,
            latestText: null,
            toolCalls: 0,
            editsCompleted: 0,
            warnings: [],
        };
        this.writeManifest();
        this.flushProgress(this.manifest.createdAt);
        this.cwd = input.cwd;
        this.realCwd = realPathOr(input.cwd);
        this.baselinePending = isInsideGitRepo(input.cwd) ? this.captureBaseline(input.cwd) : null;
        return manifest;
    }
    hasPendingBaseline() {
        return this.baselinePending !== null;
    }
    async captureBaseline(cwd) {
        try {
            const snap = await gitSnapshot(cwd);
            if (snap === null || this.finished || this.manifest === null)
                return;
            for (const p of snap.dirty.slice(0, CHANGED_FILES_SIG_CAP))
                this.baselineSigs.set(p, fileSig(cwd, p));
            this.manifest = { ...this.manifest, gitBaseline: { head: snap.head, dirty: snap.dirty } };
            this.writeManifest();
        }
        catch { }
    }
    async awaitBaseline() {
        try {
            if (this.baselinePending !== null)
                await this.baselinePending;
        }
        catch { }
        return (this.manifest?.gitBaseline?.dirty ?? []).filter((p) => !isForgeStatePath(p));
    }
    updatePreamble(preamble) {
        this.view = {
            ...this.view,
            preamble: preamble.slice(0, 4_000),
            truncated: this.view.truncated || preamble.length > 4_000,
        };
        writeJsonAtomic(jobFile(this.repo, this.jobId, FILES.view), this.view);
    }
    editedFiles(candidates) {
        const fromTracker = this.tracker.editedPaths(this.cwd, this.realCwd);
        if (candidates === undefined)
            return fromTracker;
        const fromEditInputs = this.editToolInputs !== '' ? attributeChanged(candidates, this.editToolInputs).mine : [];
        return [...new Set([...fromTracker.filter((p) => candidates.includes(p)), ...fromEditInputs])];
    }
    async prepareFinish() {
        try {
            if (this.baselinePending !== null)
                await this.baselinePending;
            if (this.manifest === null)
                return;
            if (!existsSync(this.cwd))
                return;
            const watched = this.manifest.watchedFiles;
            const watchedKeys = watched !== undefined ? Object.keys(watched) : [];
            const editedWatchedSet = new Set(this.editedFiles(watchedKeys));
            const sameRoot = path.resolve(this.repo) === path.resolve(this.cwd);
            const base = this.manifest.gitBaseline;
            if (base !== undefined) {
                const now = await gitSnapshot(this.cwd);
                if (now !== null) {
                    const modified = base.dirty.filter((p) => now.dirty.includes(p) && this.baselineSigs.has(p) && this.baselineSigs.get(p) !== fileSig(this.cwd, p));
                    const committed = base.head !== null && now.head !== null && base.head !== now.head
                        ? await gitCommittedPaths(this.cwd, base.head, now.head)
                        : [];
                    let baseForDiff = base;
                    let nowDirty = now.dirty;
                    let modifiedFiltered = modified;
                    let committedFiltered = committed;
                    if (watched !== undefined) {
                        const unmodifiedWatched = new Set();
                        const modifiedWatched = new Set();
                        for (const [p, sigs] of Object.entries(watched)) {
                            const sigChanged = fileSig(this.cwd, p) !== sigs.cwdSig;
                            const workerModified = sameRoot ? sigChanged && editedWatchedSet.has(p) : sigChanged;
                            if (!workerModified)
                                unmodifiedWatched.add(p);
                            else
                                modifiedWatched.add(p);
                        }
                        if (unmodifiedWatched.size > 0) {
                            baseForDiff = { ...base, dirty: base.dirty.filter((p) => !unmodifiedWatched.has(p)) };
                            nowDirty = now.dirty.filter((p) => !unmodifiedWatched.has(p));
                            modifiedFiltered = modified.filter((p) => !unmodifiedWatched.has(p));
                            committedFiltered = committed.filter((p) => !unmodifiedWatched.has(p));
                        }
                        if (modifiedWatched.size > 0) {
                            const nextMod = new Set(modifiedFiltered);
                            for (const p of modifiedWatched)
                                nextMod.add(p);
                            modifiedFiltered = [...nextMod];
                        }
                    }
                    const diff = diffChangedFiles(baseForDiff, nowDirty, modifiedFiltered, committedFiltered);
                    const split = attributeChanged(diff.files, this.toolInputs);
                    this.changed = { files: split.mine, truncated: diff.truncated };
                    this.unattributed = split.other;
                }
            }
            if (watched !== undefined) {
                this.staleReads = computeStaleReads(this.repo, this.cwd, watched, [...editedWatchedSet]);
            }
        }
        catch { }
    }
    heartbeat(at, pid) {
        if (this.finished || this.manifest === null || this.progress === null)
            return;
        this.lastAliveAt = at;
        if (typeof pid === 'number')
            this.workerPid = pid;
        this.progress = { ...this.progress, lastAliveAt: at, ...(this.workerPid === undefined ? {} : { workerPid: this.workerPid }) };
        const nowMs = Date.parse(at);
        if (!shouldFlush(this.lastHeartbeatFlushMs, Number.isNaN(nowMs) ? Date.now() : nowMs, this.flushMs))
            return;
        this.lastHeartbeatFlushMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
        writeJsonAtomic(jobFile(this.repo, this.jobId, FILES.progress), this.progress);
        try {
            this.flushTeam();
        }
        catch { }
    }
    onTeam(at, team, views) {
        if (this.finished || this.manifest === null)
            return;
        const members = team.members.slice(0, TEAM_MEMBERS_CAP);
        const kept = new Set(members.map((m) => m.id));
        this.team = { ...team, members };
        for (const view of views)
            if (kept.has(view.id))
                this.pendingViews.set(view.id, view);
        this.teamDirty = true;
        const nowMs = Date.parse(at);
        const clock = Number.isNaN(nowMs) ? Date.now() : nowMs;
        if (shouldFlush(this.lastTeamFlushMs, clock, this.flushMs)) {
            this.lastTeamFlushMs = clock;
            try {
                this.flushTeam();
            }
            catch { }
        }
    }
    /** Every change is written at once: plans change rarely, and a throttled last update could be lost at exit. */
    onPlan(at, steps) {
        if (this.finished || this.manifest === null)
            return;
        const body = JSON.stringify(steps);
        if (body === this.planBody)
            return;
        const nowMs = Date.parse(at);
        const plan = { schema: 1, steps, updatedAt: Number.isNaN(nowMs) ? Date.now() : nowMs };
        try {
            writeJsonAtomic(jobFile(this.repo, this.jobId, FILES.plan), plan);
            this.planBody = body;
        }
        catch { }
    }
    flushTeam() {
        if (!this.teamDirty || this.team === null)
            return;
        writeJsonAtomic(jobFile(this.repo, this.jobId, FILES.team), this.team);
        for (const [id, view] of this.pendingViews) {
            const body = JSON.stringify(view);
            if (this.writtenViews.get(id) !== body) {
                try {
                    writeAtomic(jobFile(this.repo, this.jobId, path.join(FILES.members, memberFileName(id))), body);
                }
                catch {
                    continue;
                }
                this.writtenViews.set(id, body);
            }
            this.pendingViews.delete(id);
        }
        this.teamDirty = this.pendingViews.size > 0;
    }
    onEvent(event) {
        if (this.finished || this.manifest === null)
            return;
        switch (event.kind) {
            case 'heartbeat':
                this.heartbeat(event.at, event.pid);
                return;
            case 'team':
                this.onTeam(event.at, event.team, event.views);
                return;
            case 'plan':
                this.onPlan(event.at, event.steps);
                return;
            case 'started':
                this.onStarted(event);
                return;
            case 'activity-start':
            case 'activity-update':
            case 'activity-end':
                this.onActivity(event);
                return;
            case 'text':
                this.onText(event);
                return;
            case 'notice':
                if (event.level !== 'info')
                    this.noteFirstEvent(event.level === 'error');
                if (event.level === 'warn' || event.level === 'error') {
                    this.addWarning(event.message.slice(0, 400));
                    this.touch(event.at);
                }
                return;
            case 'usage':
                this.touch(event.at);
                return;
            default: return;
        }
    }
    onStarted(event) {
        if (this.manifest === null)
            return;
        const at = event.at;
        if (typeof event.conversationId === 'string' && event.conversationId.trim() !== '') {
            this.conversation = event.conversationId;
            this.manifest = { ...this.manifest, conversation: this.conversation };
            this.writeManifest();
        }
        if (typeof event.model === 'string' && this.manifest.model === null) {
            this.manifest = {
                ...this.manifest,
                model: event.model,
                modelResolved: event.model,
                modelSource: 'reported',
            };
        }
        this.touch(at);
    }
    onActivity(event) {
        if (this.manifest === null)
            return;
        const at = event.at;
        this.deltaOpen = false;
        const ref = event.activity;
        const isStart = event.kind === 'activity-start';
        const status = isStart || event.kind === 'activity-update'
            ? 'active'
            : event.status === 'denied'
                ? 'denied'
                : event.status === 'error'
                    ? 'error'
                    : 'done';
        if (!this.toolSteps.has(ref.stepIndex)) {
            this.toolSteps.add(ref.stepIndex);
            this.toolCalls += 1;
        }
        const idx = this.recent.findIndex((a) => a.stepIndex === ref.stepIndex);
        const previousRow = idx >= 0 ? this.recent[idx] : undefined;
        const input = ref.input ?? previousRow?.input;
        const tool = ref.tool === 'tool_result' ? previousRow?.tool ?? ref.tool : ref.tool;
        const row = {
            stepIndex: ref.stepIndex,
            tool,
            status,
            ...(input === undefined ? {} : { input }),
        };
        if (ref.input !== undefined && previousRow?.input === undefined) {
            if (this.toolInputs.length < TOOL_INPUTS_CAP)
                this.toolInputs += ref.input + '\n';
            if (classify(tool, input).kind === 'edit' && this.editToolInputs.length < TOOL_INPUTS_CAP) {
                this.editToolInputs += ref.input + '\n';
            }
        }
        if (event.kind === 'activity-end')
            this.tracker.end(ref.stepIndex, row.tool, input, status);
        else
            this.tracker.start(ref.stepIndex, row.tool, ref.input ?? input);
        if (event.kind === 'activity-end' && status === 'done' && classify(tool, input).kind === 'edit') {
            this.editStepsCompleted.add(ref.stepIndex);
        }
        if (isStart)
            this.currentMessage = '';
        if (status === 'error')
            this.toolErrorSteps.add(ref.stepIndex);
        this.noteFirstEvent(false);
        this.lastActivity = row;
        if (idx >= 0)
            this.recent[idx] = row;
        else
            this.recent.push(row);
        if (this.recent.length > RECENT_ACTIVITIES)
            this.recent = this.recent.slice(-RECENT_ACTIVITIES);
        const tools = [...this.view.tools];
        const toolIndex = tools.findIndex(t => t.stepIndex === ref.stepIndex);
        const previous = tools[toolIndex];
        const detail = { stepIndex: ref.stepIndex, at, tool: (ref.tool === 'tool_result' ? previous?.tool ?? ref.tool : ref.tool).slice(0, 120),
            input: (ref.input ?? previous?.input ?? '').slice(0, 1_000),
            output: (ref.output ?? previous?.output ?? '').slice(0, 2_000),
            state: status === 'active' ? 'active' : status === 'done' ? 'done' : 'error' };
        if (toolIndex >= 0)
            tools[toolIndex] = detail;
        else
            tools.push(detail);
        this.view = { ...this.view, tools: tools.slice(-60), truncated: this.view.truncated || tools.length > 60 ||
                (ref.input?.length ?? 0) > 1_000 || (ref.output?.length ?? 0) > 2_000 || ref.tool.length > 120 };
        const timeline = [...this.view.timeline ?? []];
        const eventIndex = timeline.findIndex(e => e.kind === 'tool' && e.stepIndex === ref.stepIndex);
        const oldEvent = timeline[eventIndex];
        const item = { ...detail, kind: 'tool', sequence: oldEvent?.sequence ?? this.viewSequence++,
            at: oldEvent?.at ?? at };
        if (eventIndex >= 0)
            timeline[eventIndex] = item;
        else
            timeline.push(item);
        const bounded = boundTimeline(timeline);
        this.view = { ...this.view, timeline: bounded.events, truncated: this.view.truncated || bounded.truncated };
        this.touch(at);
    }
    onText(event) {
        if (this.manifest === null)
            return;
        const at = event.at;
        if (event.stream !== 'assistant')
            return;
        const key = event.messageKey;
        const sameMessage = key === this.textKey;
        const joinDelta = event.delta === true && this.deltaOpen && sameMessage;
        const transcript = [...this.view.transcript];
        if (joinDelta && transcript.length > 0)
            transcript[transcript.length - 1] += event.text;
        else
            transcript.push(event.text);
        this.deltaOpen = event.delta === true;
        this.textKey = key;
        if (!sameMessage)
            this.currentMessage = '';
        let truncated = this.view.truncated;
        let chars = transcript.reduce((n, t) => n + t.length, 0);
        while (transcript.length > 1 && (chars > 64_000 || transcript.length > 200)) {
            chars -= transcript.shift().length;
            truncated = true;
        }
        if (chars > 64_000) {
            transcript[0] = transcript[0].slice(-64e3);
            truncated = true;
        }
        this.view = { ...this.view, transcript, truncated };
        const timeline = [...this.view.timeline ?? []];
        const last = timeline.at(-1);
        if (joinDelta && last?.kind === 'assistant')
            timeline[timeline.length - 1] = { ...last, text: last.text + event.text };
        else
            timeline.push({ kind: 'assistant', sequence: this.viewSequence++, at, text: event.text, ...(key === undefined ? {} : { messageKey: key }) });
        const bounded = boundTimeline(timeline);
        this.view = { ...this.view, timeline: bounded.events, truncated: this.view.truncated || bounded.truncated };
        this.latestText = appendBounded(this.latestText ?? '', event.text, LATEST_TEXT_CHARS);
        this.currentMessage = appendBounded(this.currentMessage, event.text, LATEST_TEXT_CHARS);
        this.noteFirstEvent(false);
        this.manifest = { ...this.manifest, latestSummary: reportSummary(this.currentMessage) || this.manifest.latestSummary || null, summarySource: 'worker' };
        this.touch(at);
    }
    verdictFacts() {
        return cwdFacts(this.cwd, this.manifest?.mode, this.editStepsCompleted.size > 0);
    }
    finish(result, report) {
        if (this.finished || this.manifest === null) {
            return this.manifest ?? emptyManifest(this.jobId);
        }
        this.finished = true;
        const finishedAt = result.finishedAt;
        const alreadyTerminal = result.status === 'cancelled' ? 'canceled' : null;
        const { cwdMissing, writing } = this.verdictFacts();
        const verdict = deriveStatus({
            alreadyTerminal,
            ok: result.ok,
            jobStatus: result.status,
            deniedActions: result.deniedActions ?? [],
            report,
            cwdMissing,
            writing,
        });
        if (cwdMissing && !verdict.suspicious) {
            this.addWarning(`working directory ${this.cwd} was gone at finish; changed files and checks could not be verified`);
        }
        const failure = failureFields(verdict, result);
        const failedEarly = verdict.status === 'failed' && !result.ok && result.status !== 'timeout' && result.status !== 'cancelled' &&
            this.toolCalls === 0 && (result.durationMs <= FAILED_EARLY_MS || this.firstEventWasError);
        const usage = result.usage === undefined
            ? null
            : Object.fromEntries(Object.entries(result.usage).filter((e) => typeof e[1] === 'number'));
        const manifest = {
            ...this.manifest,
            status: verdict.status,
            updatedAt: finishedAt,
            finishedAt,
            startedAt: this.manifest.startedAt ?? result.startedAt,
            exitCode: result.exitCode,
            jobStatus: result.status,
            error: failure.error,
            reason: failure.reason,
            deniedActions: (result.deniedActions ?? []).map((d) => ({
                ...(d.action === undefined ? {} : { action: d.action }),
                ...(d.displayName === undefined ? {} : { displayName: d.displayName }),
                ...(d.nonfatal === true ? { nonfatal: true } : {}),
            })),
            usage,
            toolCalls: this.toolCalls,
            ...(this.toolErrorSteps.size === 0 ? {} : { toolErrors: this.toolErrorSteps.size }),
            ...(failedEarly ? { failedEarly: true } : {}),
            conversation: this.conversation,
            latestSummary: report?.trim() ? null : this.manifest.latestSummary ?? null,
            summarySource: report?.trim() ? null : this.manifest.summarySource ?? null,
            ...(this.changed === null
                ? { changedFilesUnknown: true }
                : { changedFiles: this.changed.files, changedFilesTruncated: this.changed.truncated }),
            ...(cwdMissing ? { cwdMissingAtFinish: true } : {}),
            ...(this.unattributed.length === 0 ? {} : { unattributedFiles: this.unattributed }),
            ...(this.staleReads.length === 0 ? {} : { staleReads: this.staleReads }),
            ...(this.manifest.pendingSteers !== undefined ? { pendingSteers: 0 } : {}),
        };
        this.manifest = manifest;
        if (this.progress !== null && this.progress.pendingSteers !== undefined) {
            this.progress = { ...this.progress, pendingSteers: 0 };
        }
        const body = report ?? '';
        writeAtomic(jobFile(this.repo, this.jobId, FILES.report), body);
        if (body.trim() !== '')
            this.view = withoutAnswer(this.view, result.answerKey);
        this.writeManifest();
        this.flushProgress(finishedAt);
        if (verdict.suspicious)
            this.addWarning(verdict.reason ?? 'suspicious success');
        return manifest;
    }
    abort(status, reason) {
        if (this.finished || this.manifest === null)
            return this.manifest;
        this.finished = true;
        const now = new Date().toISOString();
        const manifest = {
            ...this.manifest,
            status,
            updatedAt: now,
            finishedAt: now,
            error: reason,
            reason: status === 'failed' ? reason.split(' · ')[0] : null,
            jobStatus: status === 'canceled' ? 'cancelled' : 'malformed',
            ...(this.manifest.pendingSteers !== undefined ? { pendingSteers: 0 } : {}),
        };
        this.manifest = manifest;
        if (this.progress !== null && this.progress.pendingSteers !== undefined) {
            this.progress = { ...this.progress, pendingSteers: 0 };
        }
        this.addWarning(reason);
        this.writeManifest();
        this.flushProgress(now);
        return manifest;
    }
    requestCancel(at = new Date().toISOString()) {
        if (this.finished)
            return;
        if (this.cancelRequestedAt === null) {
            this.cancelRequestedAt = at;
            createMarker(jobFile(this.repo, this.jobId, FILES.cancel), at);
        }
    }
    get cancelled() {
        return this.cancelRequestedAt !== null;
    }
    currentConversation() {
        return this.conversation;
    }
    markSuperseded(nextJobId) {
        if (this.manifest === null)
            return;
        this.manifest = { ...this.manifest, supersededBy: nextJobId, pendingSteers: 0 };
        if (this.progress !== null) {
            this.progress = { ...this.progress, pendingSteers: 0 };
        }
    }
    markFollowedBy(nextJobId) {
        if (this.manifest === null)
            return;
        this.manifest = { ...this.manifest, followedBy: nextJobId, pendingSteers: 0 };
        if (this.progress !== null) {
            this.progress = { ...this.progress, pendingSteers: 0 };
        }
    }
    setPendingSteers(count, at = new Date().toISOString()) {
        if (this.finished || this.manifest === null)
            return;
        const next = Math.max(0, count);
        this.manifest = { ...this.manifest, pendingSteers: next, updatedAt: at };
        if (this.progress !== null) {
            this.progress = { ...this.progress, pendingSteers: next };
        }
        this.flushProgress(at);
    }
    recordMessage(text, delivery, sender, at = new Date().toISOString()) {
        if (this.manifest === null)
            return;
        const timeline = [...this.view.timeline ?? [], { kind: 'message', sequence: this.viewSequence++, at, text: text.slice(0, 2_000), delivery, sender }];
        const bounded = boundTimeline(timeline);
        this.view = { ...this.view, timeline: bounded.events, truncated: this.view.truncated || bounded.truncated };
        this.deltaOpen = false;
        if (this.finished)
            writeJsonAtomic(jobFile(this.repo, this.jobId, FILES.view), this.view);
        else
            this.flushProgress(at);
    }
    warn(message) {
        this.addWarning(message);
    }
    activities() {
        return [...this.recent].sort((a, b) => a.stepIndex - b.stepIndex);
    }
    snapshot() {
        return this.manifest;
    }
    touch(at) {
        if (this.manifest === null)
            return;
        this.manifest = { ...this.manifest, updatedAt: at };
        this.progress = {
            jobId: this.jobId,
            name: this.manifest.name,
            workerId: this.manifest.workerId,
            role: this.manifest.role,
            latestSummary: this.manifest.latestSummary,
            summarySource: this.manifest.summarySource,
            lastEventAt: at,
            recentActivities: this.recent,
            lastActivity: this.lastActivity,
            latestText: this.latestText,
            toolCalls: this.toolCalls,
            editsCompleted: this.editStepsCompleted.size,
            ...(this.toolErrorSteps.size === 0 ? {} : { toolErrors: this.toolErrorSteps.size }),
            ...(this.lastAliveAt === null ? {} : { lastAliveAt: this.lastAliveAt }),
            ...(this.workerPid === undefined ? {} : { workerPid: this.workerPid }),
            warnings: this.progress?.warnings ?? [],
            digest: this.tracker.digest(this.cwd, this.realCwd),
            ...(this.progress?.pendingSteers !== undefined ? { pendingSteers: this.progress.pendingSteers } : {}),
        };
        const nowMs = Date.parse(at);
        const clock = Number.isNaN(nowMs) ? Date.now() : nowMs;
        if (shouldFlush(this.lastFlushMs, clock, this.flushMs))
            this.flushProgress(at);
    }
    noteFirstEvent(isError) {
        if (this.firstEventSeen)
            return;
        this.firstEventSeen = true;
        this.firstEventWasError = isError;
    }
    addWarning(message) {
        if (this.progress === null)
            return;
        if (this.progress.warnings.includes(message))
            return;
        this.progress = { ...this.progress, warnings: [...this.progress.warnings, message] };
    }
    writeManifest() {
        if (this.manifest === null)
            return;
        writeJsonAtomic(jobFile(this.repo, this.jobId, FILES.job), this.manifest);
    }
    flushProgress(at) {
        if (this.progress === null)
            return;
        const progress = { ...this.progress, lastEventAt: at,
            name: this.manifest?.name, workerId: this.manifest?.workerId, role: this.manifest?.role,
            latestSummary: this.manifest?.latestSummary ?? null, summarySource: this.manifest?.summarySource ?? null };
        this.progress = progress;
        this.writeManifest();
        writeJsonAtomic(jobFile(this.repo, this.jobId, FILES.progress), progress);
        writeJsonAtomic(jobFile(this.repo, this.jobId, FILES.view), this.view);
        const ms = Date.parse(at);
        this.lastFlushMs = Number.isNaN(ms) ? Date.now() : ms;
        try {
            this.flushTeam();
        }
        catch { }
    }
}
function gitCapMs() {
    const n = Number(process.env['AGENT_SMITH_GIT_TIMEOUT_MS']);
    return Number.isFinite(n) && n > 0 ? n : 2_000;
}
const TOOL_INPUTS_CAP = 200_000;
const CHANGED_FILES_SIG_CAP = 500;
function realPathOr(dir) {
    try {
        return realpathSync(dir);
    }
    catch {
        return dir;
    }
}
function isInsideGitRepo(cwd) {
    let dir = path.resolve(cwd);
    while (true) {
        if (existsSync(path.join(dir, '.git')))
            return true;
        const parent = path.dirname(dir);
        if (parent === dir)
            return false;
        dir = parent;
    }
}
function git(cwd, args) {
    return new Promise((resolve, reject) => {
        execFile('git', args, { cwd, timeout: gitCapMs(), maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
}
async function gitSnapshot(cwd) {
    try {
        const [status, head] = await Promise.all([
            git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
            git(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => ''),
        ]);
        return { head: head.trim() === '' ? null : head.trim(), dirty: parsePorcelainZ(status) };
    }
    catch {
        return null;
    }
}
/** Parse `status --porcelain=v1 -z`: `XY path\0`, renames/copies add `orig\0`. Exported for tests. */
function parsePorcelainZ(out) {
    const parts = out.split('\0');
    const paths = new Set();
    for (let i = 0; i < parts.length; i++) {
        const e = parts[i] ?? '';
        if (e.length < 4)
            continue;
        const xy = e.slice(0, 2);
        paths.add(e.slice(3));
        if (xy.includes('R') || xy.includes('C')) {
            const orig = parts[++i];
            if (orig)
                paths.add(orig);
        }
    }
    return [...paths].filter((p) => !isForgeStatePath(p)).sort();
}
async function gitCommittedPaths(cwd, from, to) {
    try {
        return (await git(cwd, ['diff', '--name-only', '-z', `${from}`, `${to}`])).split('\0').filter((p) => p !== '');
    }
    catch {
        return [];
    }
}
function fileSig(cwd, rel) {
    try {
        const full = path.join(cwd, rel);
        const st = statSync(full);
        if (!st.isFile())
            return 'gone';
        if (st.size <= 4 * 1024 * 1024) {
            const hash = createHash('sha256').update(readFileSync(full)).digest('hex').slice(0, 16);
            return `${st.size}:${hash}`;
        }
        return `${st.size}:${st.mtimeMs}`;
    }
    catch {
        return 'gone';
    }
}
function computeStaleReads(repo, cwd, watchedFiles, changedFiles) {
    if (!watchedFiles)
        return [];
    const entries = Object.entries(watchedFiles);
    if (entries.length === 0)
        return [];
    const repoRoot = path.resolve(repo);
    const cwdRoot = path.resolve(cwd);
    const sameRoot = repoRoot === cwdRoot;
    const workerChanged = new Set(changedFiles ?? []);
    const stale = [];
    for (const [rel, sigs] of entries) {
        const currentRepoSig = fileSig(repoRoot, rel);
        if (!sameRoot) {
            const currentCwdSig = fileSig(cwdRoot, rel);
            const externallyEditedInCwd = changedFiles !== undefined && currentCwdSig !== sigs.cwdSig && !workerChanged.has(rel);
            if (currentRepoSig !== sigs.repoSig || externallyEditedInCwd) {
                stale.push(rel);
            }
        }
        else if (currentRepoSig !== sigs.repoSig && !workerChanged.has(rel)) {
            stale.push(rel);
        }
    }
    return stale.sort();
}
function appendBounded(base, add, max) {
    const joined = base === '' ? add : `${base}${add}`;
    if (joined.length <= max)
        return joined;
    return joined.slice(joined.length - max);
}
function emptyManifest(jobId) {
    const now = new Date().toISOString();
    return {
        schema: SCHEMA_VERSION,
        jobId,
        workerId: jobId,
        turn: 1,
        provider: 'unknown',
        mode: 'unknown',
        model: null,
        effort: null,
        cwd: '',
        task: '',
        promptChars: 0,
        unrestricted: false,
        conversation: null,
        status: 'running',
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        chainStartedAt: now,
        finishedAt: null,
        exitCode: null,
        jobStatus: null,
        error: null,
        deniedActions: [],
        usage: null,
        toolCalls: 0,
        pipeline: null,
        stage: null,
        attempt: null,
    };
}
function pipeEvents(writer, handle) {
    return handle.onEvent((event) => {
        try {
            writer.onEvent(event);
        }
        catch { }
    });
}
function reportFor(result) {
    if (typeof result.response === 'string' && !looksEmpty(result.response))
        return result.response;
    return '';
}
function boundTimeline(input) {
    const events = [...input];
    let truncated = false;
    let chars = events.reduce((n, e) => n + (e.kind === 'assistant' ? e.text.length : 0), 0);
    let tools = events.filter(e => e.kind === 'tool').length;
    while (events.length > 1 && (events.length > 100 || chars > 64_000 || tools > 60)) {
        const removed = events.shift();
        if (removed.kind === 'assistant')
            chars -= removed.text.length;
        else if (removed.kind === 'tool')
            tools--;
        truncated = true;
    }
    const first = events[0];
    if (first?.kind === 'assistant' && first.text.length > 64_000) {
        events[0] = { ...first, text: first.text.slice(-64e3) };
        truncated = true;
    }
    return { events, truncated };
}/**
 * forge/modes.ts — the closed set of job modes and what each one actually does.
 *
 * A mode sets ONLY provider-agnostic behavior: a line of guidance for the
 * worker's brief (forge/brief.ts) and a sandbox posture. It never picks a
 * provider or a model.
 *
 * The guidance gives the reason with the request. Workers follow a reason
 * better than a bare prohibition, and a reason also tells them what to do in
 * the cases a rule did not anticipate.
 */
const MODES = ['implement', 'review', 'moderate', 'verify'];
const MODE_PRESETS = Object.freeze({
    implement: {
        description: 'Make the change and report what changed and found.',
        guidance: 'Make the change, as small as the task allows; unrelated edits make the diff harder to review. Say what you changed and why.',
        readOnly: false,
        runsCommands: true,
    },
    review: {
        description: 'Read-only review: report defects, missed cases and unsupported claims.',
        guidance: "Find problems; don't fix them. Give each defect or unsupported claim with evidence (file:line, a failing input or command). Skip style nits unless asked. No findings is a valid answer.",
        readOnly: true,
        runsCommands: false,
    },
    moderate: {
        description: 'Independently probe prior work and reviewer findings; findings only.',
        guidance: "Independently test the earlier work and reviewer claims; confirm or refute each one with evidence. Don't edit.",
        readOnly: true,
        runsCommands: false,
    },
    verify: {
        description: 'Run the checks and report what actually happened.',
        guidance: "Run the checks and report exactly what happened, including failing output. Don't fix failures: your result should describe the work as handed to you.",
        readOnly: false,
        runsCommands: true,
    },
});
/**
 * The stage prompt a pipeline gives a review or moderate stage when the caller
 * supplies none. The MCP default pipeline and the CLI's single-stage run both
 * use it, so a stage is briefed the same way from either surface.
 */
const STAGE_PROMPTS = Object.freeze({
    review: 'Review the implementation and its supplied artifacts. Report defects with evidence.',
    moderate: 'Probe the implementation and reviewer findings against the original task. Report unresolved defects with evidence.',
});
function isMode(value) {
    return MODES.includes(value);
}
/** A display name is not permission to edit. Only built-in names imply a mode. */
function stageMode(stage) {
    const role = stage.role ?? stage.name;
    if (isMode(role))
        return role;
    throw new Error(`stage '${stage.name}' needs a role: ${MODES.join(', ')}.`);
}/**
 * verify/runner.ts — run checks against the working tree, return a boolean.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THE ORCHESTRATOR CONSUMES A VERDICT AND NOT PROSE
 *
 * The evidence: a real agy job reported "All tests pass with zero warnings"
 * while its own log tail showed `cargo test` exiting CODE 1 — twice. The job did
 * not lie maliciously; it summarized, the summary was fluent, and it was wrong
 * about a fact present in its own transcript. Alongside that, external checklist
 * 10/10 vs generic self-check 5/10 (p=0.0325), and self-assessment losing half its
 * runs with self-correction-by-prompting established as ineffective (TACL 2024).
 *
 * If the gate asked an LLM to read the test output and tell it whether things
 * worked, it would be re-implementing the exact step that produced the bad
 * summary, with the same failure mode: silent, fluent, wrong. An exit code has
 * no room for that. So this module's contract is deliberately narrow —
 *
 *     run a command in the working tree → return passed: boolean + evidence
 *
 * and the evidence is BOUNDED, because an unbounded log handed to a model is an
 * invitation to summarise it, which is the thing that fails. 8KB per stream.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY WE KILL THE PROCESS GROUP, NOT THE PID
 *
 * A check is not one process. `cargo test` builds, then runs a test binary;
 * `npm test` forks a runner that forks workers; `tsc` is fine but a lint rule
 * that shells out is not. Those grandchildren are real processes holding file
 * handles, CPU and — critically — write access to the working tree.
 *
 * `kill(pid)` reaps the shell we spawned and *orphans* everything below it. The
 * parent exits, our verdict resolves "failed/timed out", the pipeline moves on —
 * and a surviving grandchild keeps writing files into the tree we just declared
 * broken. That is not a resource leak, it is a correctness bug: the state the
 * next stage reads is being mutated by a process we believe is gone.
 *
 * So: `spawn(..., { detached: true })` makes the child a process-GROUP leader,
 * and cleanup signals the negative pid (`-pid`), which reaches every descendant
 * in the group. Order is SIGTERM, then SIGKILL after a grace period, because a
 * build step that catches SIGTERM still gets to clean up its own temp files while
 * the SIGKILL guarantees we never leave an orphan no matter what the child does.
 *
 * We also `unref` nothing and we always clear our timers, so the gate itself
 * cannot become the thing that keeps the process alive.
 * ─────────────────────────────────────────────────────────────────────────────
 */
/** Default cap per stream. */
const DEFAULT_TAIL_BYTES = 8 * 1024;
/** Grace between SIGTERM and SIGKILL when a check times out. */
const DEFAULT_KILL_GRACE_MS = 2_000;
/**
 * A bounded ring of the most recent bytes.
 *
 * WHY TAIL AND NOT HEAD: the failure is at the end. A head-truncated compiler
 * log shows you the invocation and drops the actual error. Ring keeps the tail,
 * which is the part a human needs to see the exact failing line.
 *
 * Bytes, not characters: a multi-byte char split by the cutoff must not produce a
 * replacement character in a log someone is about to paste into an issue.
 */
class TailBuffer {
    chunks = [];
    bytes = 0;
    dropped = 0;
    // Explicit field, not a constructor parameter property: `erasableSyntaxOnly` is
    // on in this project, so nothing here may require code generation.
    limit;
    constructor(limit) {
        this.limit = limit;
    }
    push(chunk) {
        if (chunk.length === 0)
            return;
        this.chunks.push(chunk);
        this.bytes += chunk.length;
        this.trim();
    }
    trim() {
        // Drop whole leading chunks while we are over budget and can afford to.
        while (this.bytes > this.limit) {
            const first = this.chunks[0];
            if (first === undefined)
                break;
            // Never remove the only chunk: a single chunk larger than the limit is
            // sliced instead, so `bytes` always reflects something we actually hold.
            if (this.chunks.length === 1) {
                const excess = first.length - this.limit;
                this.chunks[0] = first.subarray(excess);
                this.bytes -= excess;
                this.dropped += excess;
                break;
            }
            this.chunks.shift();
            this.bytes -= first.length;
            this.dropped += first.length;
        }
    }
    get truncated() {
        return this.dropped > 0;
    }
    text() {
        const buf = Buffer.concat(this.chunks);
        // Splitting a UTF-8 sequence mid-character would emit U+FFFD. Drop the
        // partial tail instead.
        const safe = buf.length > 0 && (buf[buf.length - 1] ?? 0) > 0x7f ? trimPartialUtf8(buf) : buf;
        const body = safe.toString('utf8');
        return this.dropped > 0 ? `[...${this.dropped} earlier bytes omitted...]\n${body}` : body;
    }
}
/** Remove an incomplete trailing UTF-8 sequence, if there is one. */
function trimPartialUtf8(buf) {
    let end = buf.length;
    // Walk back at most 3 bytes looking for a lead byte.
    for (let back = 1; back <= 3 && end - back > 0; back++) {
        const b = buf[end - back];
        if (b === undefined)
            continue;
        if ((b & 0xc0) === 0x80)
            continue; // continuation byte
        const need = b < 0x80 ? 1 : b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
        return end - back + need <= end ? buf.subarray(0, end - back + need) : buf;
    }
    return buf;
}
function describeExpectation(expect) {
    if (!expect || expect.kind === 'exit0')
        return 'exit code 0';
    if (expect.kind === 'exitN')
        return `exit code in {${expect.codes.join(', ')}}`;
    return expect.describe;
}
function evaluate(expect, observation) {
    if (!expect || expect.kind === 'exit0')
        return observation.exitCode === 0;
    if (expect.kind === 'exitN') {
        return observation.exitCode !== null && expect.codes.includes(observation.exitCode);
    }
    return expect.test(observation);
}
/**
 * Signal a whole process group, tolerating the process already being gone.
 *
 * `kill(-pid, sig)` is the group form. It throws ESRCH when the group is empty,
 * which is the normal case when the check finished on its own just as we timed
 * it out — that is success, not an error.
 */
function signalGroup(pid, signal) {
    if (pid === undefined || !Number.isFinite(pid))
        return;
    try {
        if (process.platform === 'win32') {
            // Windows has no process groups in this sense; spawn without detached so
            // the child is killable directly.
            process.kill(pid, signal);
        }
        else {
            process.kill(-pid, signal);
        }
    }
    catch (err) {
        const code = err.code;
        if (code === 'ESRCH')
            return; // already gone — the outcome we wanted
        if (code === 'EPERM')
            return; // not ours; nothing more we can do
        throw err;
    }
}
/**
 * Run ONE check. Resolves with a Verdict; never rejects.
 *
 * Rejecting would push error handling into the caller for a class of failure we
 * can describe precisely. A check that could not run is a failed check, with a
 * `skipped` reason and a reason string.
 */
function runCheck(check, options = {}) {
    const now = options.now ?? Date.now;
    const tailBytes = check.maxTailBytes ?? DEFAULT_TAIL_BYTES;
    const killGrace = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const startedAt = now();
    const skip = (reason, why, blocking = check.blocking !== false) => ({
        passed: false,
        check,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdoutTail: '',
        stderrTail: '',
        truncated: false,
        durationMs: now() - startedAt,
        skipped: reason,
        reason: why,
        // 'not-configured' is ABSENT, not broken: it must be visible in the report
        // but must not manufacture a failure no rerun could ever fix. The other two
        // reasons are real problems and do block.
        blocking: blocking && (options.blockOnUnconfigured === true || reason !== 'not-configured'),
    });
    // Pre-flight: a missing working directory is the single most common config
    // error, and `spawn` would report it as a generic ENOENT on the *shell*.
    if (check.command.trim().length === 0) {
        return Promise.resolve(skip('not-configured', `check '${check.name}' has no command configured`));
    }
    if (!existsSync(check.cwd)) {
        return Promise.resolve(skip('missing-cwd', `check '${check.name}' cwd does not exist: ${check.cwd}`));
    }
    return new Promise((resolve) => {
        const stdout = new TailBuffer(tailBytes);
        const stderr = new TailBuffer(tailBytes);
        let timedOut = false;
        let settled = false;
        let childPid;
        let killTimer;
        let timeoutTimer;
        let onAbort;
        /**
         * Terminate the group, then guarantee it with SIGKILL.
         * Idempotent: safe to call from the timeout, from abort, and from 'close'.
         */
        const terminate = () => {
            if (childPid === undefined)
                return;
            signalGroup(childPid, 'SIGTERM');
            if (killTimer)
                clearTimeout(killTimer);
            killTimer = setTimeout(() => signalGroup(childPid, 'SIGKILL'), killGrace);
            // Do not let our own SIGKILL timer hold the event loop open.
            killTimer.unref?.();
        };
        const finish = (exitCode, signal) => {
            if (settled)
                return;
            settled = true;
            if (timeoutTimer)
                clearTimeout(timeoutTimer);
            if (killTimer)
                clearTimeout(killTimer);
            if (onAbort && options.signal)
                options.signal.removeEventListener('abort', onAbort);
            const observation = {
                check: check.name,
                exitCode,
                signal,
                timedOut,
                stdout: stdout.text(),
                stderr: stderr.text(),
                durationMs: now() - startedAt,
            };
            const passed = evaluate(check.expect, observation);
            let reason;
            if (timedOut) {
                reason = `timed out after ${check.timeoutMs}ms (killed process group; expecting ${describeExpectation(check.expect)})`;
            }
            else if (signal !== null) {
                reason = `killed by SIG${signal} (expecting ${describeExpectation(check.expect)})`;
            }
            else if (exitCode === 0) {
                reason = `exit 0 (${describeExpectation(check.expect)})`;
            }
            else {
                reason = `exit ${exitCode ?? 'null'}, expecting ${describeExpectation(check.expect)}`;
            }
            resolve({
                passed,
                check,
                exitCode,
                signal,
                timedOut,
                stdoutTail: observation.stdout,
                stderrTail: observation.stderr,
                truncated: stdout.truncated || stderr.truncated,
                durationMs: observation.durationMs,
                reason,
                blocking: check.blocking !== false,
            });
        };
        const posix = process.platform !== 'win32';
        const [shell, shellArgs] = posix
            ? ['/bin/sh', ['-c', check.command]]
            : ['cmd.exe', ['/d', '/s', '/c', check.command]];
        let child;
        try {
            child = spawn(shell, [...shellArgs], {
                cwd: check.cwd,
                env: { ...process.env, ...(check.env ?? {}) },
                stdio: ['ignore', 'pipe', 'pipe'],
                // Group leader: enables kill(-pid) for the whole tree. See the header.
                detached: posix,
            });
        }
        catch (err) {
            resolve(skip('spawn-failed', `check '${check.name}' could not start: ${err instanceof Error ? err.message : String(err)}`));
            return;
        }
        childPid = child.pid;
        child.stdout?.on('data', (chunk) => stdout.push(chunk));
        child.stderr?.on('data', (chunk) => stderr.push(chunk));
        // A read error on a pipe must not take the process down; the check still ran.
        child.stdout?.on('error', () => { });
        child.stderr?.on('error', () => { });
        if (check.timeoutMs > 0) {
            timeoutTimer = setTimeout(() => {
                timedOut = true;
                terminate();
            }, check.timeoutMs);
            timeoutTimer.unref?.();
        }
        if (options.signal) {
            onAbort = () => terminate();
            if (options.signal.aborted)
                onAbort();
            else
                options.signal.addEventListener('abort', onAbort, { once: true });
        }
        child.on('error', (err) => {
            if (err.code === 'ENOENT') {
                resolve(skip('spawn-failed', `shell not found for check '${check.name}'`));
                return;
            }
            // Fall back to a failed verdict rather than throwing: an unreadable pipe
            // or a failed kill is a fact about the check, not an exception for the
            // caller to unwrap.
            resolve(skip('spawn-failed', `check '${check.name}' failed to run: ${err.message}`));
        });
        child.on('close', (code, signal) => finish(code, signal));
    });
}
/**
 * Run a set of checks and reduce them to one report.
 *
 * Checks are independent by construction, so they run concurrently; a
 * typecheck and a lint pass nothing to each other and waiting for one before
 * starting the other doubles the wall clock of every gate for nothing.
 */
async function runChecks(checks, options = {}) {
    const started = (options.now ?? Date.now)();
    const limit = Math.max(1, Math.floor(options.concurrency ?? 4));
    const verdicts = [];
    let cursor = 0;
    let stop = false;
    const worker = async () => {
        for (;;) {
            if (stop)
                return;
            const index = cursor++;
            const check = checks[index];
            if (check === undefined)
                return;
            try {
                options.onCheck?.({ check, state: 'start' });
            }
            catch { /* a progress hook must not fail a check */ }
            const verdict = await runCheck(check, options);
            try {
                options.onCheck?.({ check, state: 'end' });
            }
            catch { /* as above */ }
            verdicts[index] = verdict;
            if (options.failFast && !verdict.passed && verdict.blocking)
                stop = true;
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, checks.length) }, worker));
    const present = verdicts.filter((v) => v !== undefined);
    // Only blocking failures fail the report. A check the caller explicitly marked
    // non-blocking is reported but does not manufacture a red gate.
    const failing = present.filter((v) => !v.passed && v.blocking);
    return {
        passed: failing.length === 0,
        verdicts: present,
        failing,
        durationMs: (options.now ?? Date.now)() - started,
        incomplete: present.some((v) => v.skipped !== undefined && (options.blockOnUnconfigured === true ? v.blocking : true)),
    };
}/**
 * Pure, dependency-free check failure extraction and summary helpers.
 *
 * Single source of truth shared by forge/checks.ts (extraction from full 8KB
 * verdict streams), mod/hooks/notice.ts (mod completion notices),
 * channel/src/watch-source.ts (hook completion notices), and
 * channel/src/views.ts (concise status / pipeline_status).
 */
const CHECK_FAILURE_MAX_LINES = 4;
const CHECK_FAILURE_MAX_CHARS = 320;
const CHECK_FAILURE_LINE_MAX_CHARS = 200;
const TRUNCATION_MARKER_RE = /^\[\.\.\.\d+ earlier bytes omitted\.\.\.\]$/;
const WRAPPER_NOISE_RE = /^(?:npm\s+(?:error|ERR!|warn|notice)\b|ELIFECYCLE\b|error Command failed with exit code\b|exit status \d+\b|✗\s+\S+(?:\s+\S+)?\s+failed\s*\([^)]+\)\s*$|Found \d+ errors?\b)/i;
const PASS_OR_INFO_RE = /^(?:✔\s|\(pass\)\s|ok\s+\d+\b|PASS\s+|ℹ\s*(?:tests|suites|pass|cancelled|skipped|todo|duration_ms)\b)/;
const BLOCKING_HEADING_RE = /^(?:[-*+]\s+)?(?:#{1,6}\s+|\*\*)blocking\b/i;
const BLOCKING_EMPTY_RE = /(?:\b(?:0|no|none)\s+blocking\b|blocking(?:\s*\(\s*0\s*\))?\s*[:*]*\s*(?:none|0)?\s*$)/i;
const SECTION_BOUNDARY_RE = /^(?:#{1,6}\s|\*\*[^*]+\*\*:?\s*$|---+|\*\*\*+|___+)$/;
const NODE_FAIL_SUMMARY_RE = /^✖ failing tests:$/;
const TEST_FAIL_RE = /^(?:[✖✘×]\s|\(fail\)\s|not ok\s+\d+\b|FAIL\s+|FAILED\s+|---\s*FAIL:\s+|thread\s+'.+'\s+panicked\b)/;
const TEST_DETAIL_RE = /^(?:AssertionError|Error|TypeError|ReferenceError|SyntaxError|RangeError|Expected|Received|Actual|left:|right:|assertion\b|[-+]\s|['"`0-9].*\s[!=]==?\s)/i;
const STACK_FRAME_RE = /^at\s+/;
const ERROR_LINE_RE = /(?:^|\s)(?:error(?:\[[A-Z0-9]+\]|\s+TS\d+)?\s*:|(?:Assertion|Type|Reference|Syntax|Range|Eval|URI)?Error(?:\s*\[[A-Z0-9_]+\])?\s*:|panic:|fatal:)/;
function clipLine(line, max) {
    if (line.length <= max)
        return line;
    let cut = line.slice(0, Math.max(0, max - 1));
    if (/[\ud800-\udbff]$/.test(cut))
        cut = cut.slice(0, -1);
    const space = cut.lastIndexOf(' ');
    const trimmed = (space >= Math.floor(max * 0.6) ? cut.slice(0, space) : cut).trimEnd();
    return `${trimmed}…`;
}
function capLines(rawLines, maxLines = CHECK_FAILURE_MAX_LINES, maxChars = CHECK_FAILURE_MAX_CHARS) {
    const nonEmpty = rawLines.map((l) => l.trim()).filter((l) => l !== '');
    if (nonEmpty.length === 0)
        return null;
    const out = [];
    let used = 0;
    for (const line of nonEmpty) {
        if (out.length >= maxLines)
            break;
        const sep = out.length === 0 ? 0 : 1;
        const remaining = maxChars - used - sep;
        if (remaining < 16)
            break;
        const clipped = clipLine(line, Math.min(CHECK_FAILURE_LINE_MAX_CHARS, remaining));
        out.push(clipped);
        used += sep + clipped.length;
    }
    return out.length > 0 ? out.join('\n') : null;
}
function cleanLines(raw) {
    return sanitizeText(raw)
        .split('\n')
        .map((line) => line.trimEnd())
        .filter((line) => !TRUNCATION_MARKER_RE.test(line.trim()));
}
function inlineBlockingText(line) {
    const after = line.replace(BLOCKING_HEADING_RE, '').replace(/^[*: ]*(?:\(\d+\))?[*: ]*/, '').trim();
    return /^(?:none|0|findings?)$/i.test(after) ? '' : after;
}
/**
 * Extract findings from a markdown `**Blocking**` / `### Blocking` section
 * (e.g. Topos PR recap). Drops bare heading chrome when bullet/body lines follow.
 */
function extractBlockingSection(lines) {
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!BLOCKING_HEADING_RE.test(trimmed))
            continue;
        if (/\b(?:0|no|none)\s+blocking\b/i.test(trimmed) || /blocking(?:\s*\(\s*0\s*\))?\s*[:*]*\s*(?:none|0)\s*$/i.test(trimmed)) {
            continue;
        }
        const inline = inlineBlockingText(trimmed);
        const body = [];
        for (let j = i + 1; j < lines.length && body.length < CHECK_FAILURE_MAX_LINES; j++) {
            const next = lines[j].trim();
            if (next === '') {
                if (body.length > 0)
                    break;
                continue;
            }
            if (SECTION_BOUNDARY_RE.test(next) && !BLOCKING_HEADING_RE.test(next))
                break;
            body.push(next);
        }
        if (body.length > 0)
            return inline ? [inline, ...body].slice(0, CHECK_FAILURE_MAX_LINES) : body;
        if (inline && !BLOCKING_EMPTY_RE.test(trimmed))
            return [inline];
    }
    return null;
}
const TEST_SCAN_LINES = 24;
const INTERNAL_FRAME_RE = /\(?(?:node:|internal\/)|[\\/]node_modules[\\/]/;
const FRAME_LOCATION_RE = /(?:file:\/\/)?([^\s()]+?):(\d+)(?::(\d+))?\)?$/;
/**
 * The first stack frame outside the runtime and node_modules, as `at <dir/file>:<line>`
 * (the last two path segments, so the line number survives clipping), or null.
 */
function firstUserFrame(lines, from) {
    for (let j = from; j < lines.length; j++) {
        const t = lines[j].trim();
        if (!STACK_FRAME_RE.test(t))
            return null;
        if (INTERNAL_FRAME_RE.test(t))
            continue;
        const at = shortLocation(t);
        if (at !== null)
            return `at ${at}`;
    }
    return null;
}
/** `<dir/file>:<line>` from a frame or location, keeping the last two path segments. */
function shortLocation(s) {
    const m = FRAME_LOCATION_RE.exec(s.replace(/'$/, ''));
    if (m === null)
        return null;
    const file = m[1].replace(/^'/, '').split(/[\\/]/).filter(Boolean).slice(-2).join('/');
    return `${file}:${m[2]}`;
}
const TAP_NOT_OK_RE = /^not ok \d+\b/;
const TAP_KEY_RE = /^([A-Za-z_]+):\s*(.*)$/;
/** The keys of the TAP YAML block opening at `start` (its `---` line), block scalars joined. */
function tapFields(lines, start) {
    const fields = new Map();
    const indent = (l) => l.length - l.trimStart().length;
    const base = indent(lines[start]);
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim() === '...')
            break;
        if (line.trim() === '' || indent(line) !== base)
            continue;
        const m = TAP_KEY_RE.exec(line.trim());
        if (m === null)
            continue;
        let value = m[2];
        if (/^[|>][-+]?$/.test(value)) {
            const body = [];
            while (i + 1 < lines.length && (lines[i + 1].trim() === '' || indent(lines[i + 1]) > base))
                body.push(lines[++i].trim());
            value = body.join('\n');
        }
        fields.set(m[1], value.replace(/^'(.*)'$/s, '$1'));
    }
    return fields;
}
/**
 * node:test's TAP reporter (its default when output is piped before Node 23): the
 * first failing leaf test, its error and its location. A suite's own entry only
 * says its subtests failed, so it is skipped for the test that did.
 */
function extractTapFailure(lines) {
    for (let i = 0; i < lines.length - 1; i++) {
        const head = lines[i].trim();
        if (!TAP_NOT_OK_RE.test(head) || lines[i + 1].trim() !== '---')
            continue;
        const fields = tapFields(lines, i + 1);
        if (fields.get('failureType') === 'subtestsFailed')
            continue;
        const error = (fields.get('error') ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '').slice(0, 2);
        const at = fields.has('location') ? shortLocation(fields.get('location')) : null;
        return [head, ...error, ...(at === null ? [] : [`at ${at}`])];
    }
    return null;
}
/**
 * Extract the failing test name and its assertion/error lines from common test
 * runners (node:test, vitest, jest, pytest, cargo test, go test, plugin test).
 */
function extractTestFailure(lines) {
    const summaryIdx = lines.findIndex((l) => NODE_FAIL_SUMMARY_RE.test(l.trim()));
    const scope = summaryIdx >= 0 ? lines.slice(summaryIdx + 1) : lines;
    // Multiple single-line FAILED / not ok entries (e.g. pytest summary)
    const failedLines = scope
        .map((l) => l.trim())
        .filter((t) => /^(?:FAILED\s+|not ok\s+\d+\b)/.test(t));
    if (failedLines.length > 1)
        return failedLines.slice(0, CHECK_FAILURE_MAX_LINES);
    for (let i = 0; i < scope.length; i++) {
        const trimmed = scope[i].trim();
        if (!TEST_FAIL_RE.test(trimmed) || NODE_FAIL_SUMMARY_RE.test(trimmed) || WRAPPER_NOISE_RE.test(trimmed))
            continue;
        const collected = [trimmed];
        let hasMessage = false;
        let frame = null;
        for (let j = i + 1; j < scope.length && j <= i + TEST_SCAN_LINES; j++) {
            const nextRaw = scope[j];
            const next = nextRaw.trim();
            if (next === '') {
                // Node assert.equal inserts one blank line before the actual/expected diff.
                const peekRaw = scope[j + 1];
                const peek = peekRaw?.trim() ?? '';
                if (peek !== '' && (STACK_FRAME_RE.test(peek) || /^\s/.test(peekRaw) || TEST_DETAIL_RE.test(peek))) {
                    continue;
                }
                if (hasMessage)
                    break;
                continue;
            }
            if (PASS_OR_INFO_RE.test(next) || WRAPPER_NOISE_RE.test(next))
                break;
            if (STACK_FRAME_RE.test(next)) {
                frame = firstUserFrame(scope, j);
                break;
            }
            if (TEST_FAIL_RE.test(next) || /^\s/.test(nextRaw) || TEST_DETAIL_RE.test(next)) {
                if (collected.length < CHECK_FAILURE_MAX_LINES)
                    collected.push(next);
                hasMessage = true;
            }
            else {
                break;
            }
        }
        // The location is what the fix needs most, so it displaces the last message line.
        return frame === null ? collected : [...collected.slice(0, CHECK_FAILURE_MAX_LINES - 1), frame];
    }
    return null;
}
/** Extract compiler, linter, or runtime error lines while skipping wrapper noise. */
function extractErrorLines(lines) {
    const collected = [];
    for (let i = 0; i < lines.length && collected.length < CHECK_FAILURE_MAX_LINES; i++) {
        const trimmed = lines[i].trim();
        if (trimmed === '' || WRAPPER_NOISE_RE.test(trimmed) || PASS_OR_INFO_RE.test(trimmed))
            continue;
        if (!ERROR_LINE_RE.test(trimmed))
            continue;
        collected.push(trimmed);
        const next = lines[i + 1]?.trim() ?? '';
        if (collected.length < CHECK_FAILURE_MAX_LINES && /^-->\s/.test(next)) {
            collected.push(next);
            i++;
        }
    }
    return collected.length > 0 ? collected : null;
}
/** Fallback: last few non-noise lines when no structured failure pattern matches. */
function extractTailFallback(lines) {
    const meaningful = lines
        .map((l) => l.trim())
        .filter((t) => t !== '' && !PASS_OR_INFO_RE.test(t) && !WRAPPER_NOISE_RE.test(t));
    if (meaningful.length > 0)
        return meaningful.slice(-CHECK_FAILURE_MAX_LINES);
    const nonEmpty = lines.map((l) => l.trim()).filter((t) => t !== '');
    return nonEmpty.length > 0 ? nonEmpty.slice(-CHECK_FAILURE_MAX_LINES) : null;
}
function fallbackReason(input) {
    if (input.timedOut === true)
        return 'timed out';
    if (typeof input.signal === 'string' && input.signal.trim() !== '')
        return `killed by ${input.signal.trim()}`;
    if (typeof input.reason === 'string' && input.reason.trim() !== '') {
        return capLines([sanitizeText(input.reason)], 1);
    }
    if (typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)) {
        return `exit ${input.exitCode}`;
    }
    return null;
}
/**
 * Extract the concise failure reason (at most 4 lines / 320 chars) from a
 * failed check verdict or acceptance check record. Returns null when no
 * failure evidence is present.
 */
function extractCheckFailure(input) {
    if (typeof input.skipped === 'string' && input.skipped.trim() !== '') {
        const why = typeof input.reason === 'string' && input.reason.trim() !== ''
            ? sanitizeText(input.reason)
            : `skipped: ${input.skipped.trim()}`;
        return capLines([why], 1);
    }
    const rawOutput = typeof input.stdoutTail === 'string' || typeof input.stderrTail === 'string'
        ? [text(input.stdoutTail), text(input.stderrTail)].filter((s) => s !== '').join('\n')
        : text(input.outputTail);
    const lines = rawOutput === '' ? [] : cleanLines(rawOutput);
    const extracted = lines.length === 0
        ? null
        : extractBlockingSection(lines)
            ?? extractTapFailure(lines)
            ?? extractTestFailure(lines)
            ?? extractErrorLines(lines)
            ?? extractTailFallback(lines);
    if (input.timedOut === true) {
        if (extracted === null)
            return 'timed out';
        const hasTimeout = extracted.some((l) => /timed? ?out/i.test(l));
        return capLines(hasTimeout ? extracted : ['timed out', ...extracted]);
    }
    if (extracted !== null)
        return capLines(extracted);
    return fallbackReason(input);
}
/**
 * Resolve the concise failure detail for a failed check: use its stored
 * `failure` field (extracted from full 8KB streams at check time) when
 * present, otherwise extract it from the check's tails/metadata.
 */
function resolveCheckFailure(check) {
    if (typeof check.failure === 'string') {
        const stored = capLines(cleanLines(check.failure));
        if (stored !== null)
            return stored;
    }
    return extractCheckFailure(check);
}
/** Records read back from disk may be hand-edited or partly written; anything not a string is no text. */
function text(v) {
    return typeof v === 'string' ? v : '';
}
function isCheck(c) {
    return typeof c === 'object' && c !== null && !Array.isArray(c);
}
function checkName(c) {
    const n = typeof c.name === 'string' ? c.name : isCheck(c.check) ? c.check.name : undefined;
    return typeof n === 'string' && n !== '' ? n : null;
}
function checkPassed(c) {
    return c.ok === true || c.passed === true;
}
/**
 * Single builder for notice check tallies and concise failure details, shared
 * by the mod announcer (`notice.ts`) and hook announcer (`watch-source.ts`).
 */
function summarizeNoticeChecks(raw) {
    const checks = Array.isArray(raw) ? raw.filter(isCheck) : [];
    if (checks.length === 0)
        return null;
    const passed = checks.filter(checkPassed).length;
    const failed = [];
    const failures = [];
    for (const c of checks) {
        if (checkPassed(c))
            continue;
        const name = checkName(c);
        if (name === null)
            continue;
        failed.push(name);
        const detail = resolveCheckFailure(c);
        if (detail !== null)
            failures.push({ name, detail });
    }
    return {
        passed,
        total: checks.length,
        failed,
        ...(failures.length > 0 ? { failures } : {}),
    };
}
/**
 * Map of failed check name → concise failure detail, for concise `status` and
 * `pipeline_status` views. Every named failed check has an entry, so the keys
 * are the failed list. Returns null when no check failed.
 */
function failedCheckMap(raw) {
    const checks = Array.isArray(raw) ? raw.filter(isCheck) : [];
    if (checks.length === 0)
        return null;
    const entries = [];
    for (const c of checks) {
        if (checkPassed(c))
            continue;
        const name = checkName(c);
        if (name === null)
            continue;
        entries.push([name, resolveCheckFailure(c) ?? 'failed']);
    }
    return entries.length > 0 ? Object.fromEntries(entries) : null;
}const ACCEPTANCE_FILE = 'acceptance.json';
const DEFAULT_CHECK_TIMEOUT_MS = 60_000;
const ACCEPTANCE_GRACE_MS = 30_000;
const ACCEPTANCE_BUDGET_CAP_MS = 30 * 60_000;
function acceptanceBudgetMs(checks) {
    const total = checks.reduce((sum, c) => sum + (c.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS), 0);
    return Math.min(ACCEPTANCE_BUDGET_CAP_MS, total + ACCEPTANCE_GRACE_MS);
}
function pendingAcceptance(checks) {
    return { state: 'unchecked', checks: [], pending: true, ...(checks?.length ? { budgetMs: acceptanceBudgetMs(checks) } : {}) };
}
function acceptanceChecksFromReport(report) {
    return report.verdicts.map((v) => {
        const failure = v.passed ? null : extractCheckFailure(v);
        return {
            name: v.check.name, ok: v.passed, exitCode: v.exitCode, durationMs: v.durationMs, blocking: v.blocking,
            timedOut: v.timedOut, signal: v.signal,
            ...(v.skipped === undefined ? {} : { skipped: v.skipped }),
            ...(v.reason === undefined ? {} : { reason: v.reason }),
            ...(failure === null ? {} : { failure }),
            outputTail: `${v.stdoutTail}${v.stderrTail === '' ? '' : `\n${v.stderrTail}`}`.slice(-2e3),
        };
    });
}
function acceptanceState(checks) {
    return checks.some((check) => check.blocking && !check.ok) ? 'rejected' : 'accepted';
}
function toVerifyChecks(checks, baseDir) {
    return checks.map((check) => ({
        name: check.name,
        command: check.command,
        cwd: path.resolve(baseDir, check.cwd ?? '.'),
        timeoutMs: check.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
        ...(check.blocking === undefined ? {} : { blocking: check.blocking }),
    }));
}
async function evaluateAcceptanceReport(input) {
    const stamp = () => (input.now ?? (() => new Date()))().toISOString();
    if (!input.checks?.length)
        return { acceptance: { state: 'unchecked', checks: [], at: stamp() }, report: null };
    if (!input.succeeded) {
        return { acceptance: { state: 'rejected', checks: [], at: stamp(), reason: 'job did not succeed; checks not run' }, report: null };
    }
    const running = new Set();
    const report = await runChecks(toVerifyChecks(input.checks, input.baseDir), {
        signal: input.signal,
        blockOnUnconfigured: true,
        ...(input.onProgress === undefined ? {} : {
            onCheck: ({ check, state }) => {
                if (state === 'start')
                    running.add(check.name);
                else
                    running.delete(check.name);
                input.onProgress([...running]);
            },
        }),
    });
    const checks = acceptanceChecksFromReport(report);
    return { acceptance: { state: acceptanceState(checks), at: stamp(), checks }, report };
}
async function evaluateAcceptance(input) {
    return (await evaluateAcceptanceReport(input)).acceptance;
}
function writeAcceptance(repo, jobId, acceptance) {
    writeJsonAtomic(path.join(jobDir(repo, jobId), ACCEPTANCE_FILE), acceptance);
}
function markAcceptancePending(repo, jobId, checks) {
    writeAcceptance(repo, jobId, pendingAcceptance(checks));
}
function markAcceptanceSuperseded(repo, jobId) {
    writeAcceptance(repo, jobId, { state: 'unchecked', checks: [], reason: 'superseded by steered turn' });
}
async function runAcceptance(input) {
    const budgetMs = acceptanceBudgetMs(input.checks ?? []);
    const startedAt = new Date().toISOString();
    const acceptance = await evaluateAcceptance({
        succeeded: input.succeeded, checks: input.checks, baseDir: input.baseDir,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.now === undefined ? {} : { now: input.now }),
        onProgress: (running) => {
            try {
                writeAcceptance(input.repo, input.jobId, {
                    state: 'unchecked', checks: [], pending: true, budgetMs, startedAt,
                    ...(running.length > 0 ? { running: running.join(', ') } : {}),
                });
            }
            catch { }
        },
    });
    return input.signal?.aborted
        ? { state: 'unchecked', checks: [], at: acceptance.at ?? startedAt, reason: 'checks canceled' }
        : acceptance;
}
function verdictBlock(acceptance) {
    const a = acceptance;
    if (a.pending === true)
        return undefined;
    const checks = a.checks ?? [];
    if (checks.length === 0)
        return a.reason === undefined ? undefined : `[ACCEPTANCE] ${a.state}: ${a.reason}`;
    const lines = checks.map((c) => `${c.name}: ${c.ok ? 'pass' : 'FAIL'}${c.exitCode === null ? (c.timedOut ? ' (timed out)' : '') : ` (exit ${c.exitCode})`}`);
    const tails = checks.filter((c) => !c.ok && c.outputTail.trim() !== '')
        .map((c) => `--- ${c.name} output (tail) ---\n${c.outputTail.slice(-1e3)}`);
    return [`[ACCEPTANCE] ${a.state}`, ...lines, ...tails].join('\n');
}
function checksAbortRequested(repo, jobId) {
    return existsSync(jobFile(repo, jobId, FILES.checksAbort));
}
function readAcceptance(repo, jobId) {
    try {
        const parsed = JSON.parse(readFileSync(path.join(jobDir(repo, jobId), ACCEPTANCE_FILE), 'utf8'));
        return typeof parsed?.state === 'string' ? parsed : { state: 'unchecked' };
    }
    catch {
        return { state: 'unchecked' };
    }
}/**
 * runner.ts — the StageRunner that pipeline/ has been waiting for since it was
 * written.
 *
 * pipeline/types.ts declares the injection point and pipeline/pipeline.ts ships
 * `createRunnerRouter`, and nothing has ever supplied one. So the DAG runner
 * could not be executed, which is why the architecture's headline example —
 * implement in agy, review in Codex, moderate in Claude, independent stages
 * concurrent — was a diagram rather than a feature.
 *
 * This file supplies it, and it is thin on purpose: pipeline/ owns scheduling,
 * concurrency, skip propagation and escalation; providers/ owns argv and streams;
 * forge/ owns state. All this file does is translate one `StageContext` into one
 * `spawnJob` call and one `JobResult` back into one `StageResult`.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE THREE THINGS A RUNNER OWNS, AND WHY THEY ARE NOT IN THE DAG
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * 1. THE PROMPT. A stage's prompt NAMES upstream stages; it does not contain
 *    their work. pipeline/types.ts is explicit that stages hand off PATHS, not
 *    prose: "a summary written by a model is the thing most likely to be
 *    confidently wrong". So the runner reads the upstream artifacts off disk and
 *    inlines them, capped, AND gives the absolute path so the worker can read
 *    more itself. Same reasoning as verify/runner.ts's "prose is not a verdict".
 *
 * 2. CONTINUATION, NOT RESTART. On attempt > 1 the runner passes
 *    `ctx.continuation.transcriptRef` as the provider's resume handle and
 *    prepends `appendedContext` to the prompt. Our agy adapter maps that onto
 *    `--conversation <id>` (a VERIFIED flag), so an escalation resumes the
 *    worker's own conversation instead of re-paying for everything it already
 *    read. This is pipeline/routing.ts RULE 3, and the only place in the repo
 *    where that rule is actually wired to a CLI. A stage with `continues` uses the same
 *    path on attempt 1: `ctx.continues` carries the target stage's conversation and
 *    worker identity, so the fix stage resumes the implementer it follows.
 *
 * 3. ARTIFACT PLACEMENT. Every stage gets its OWN directory under the pipeline
 *    work dir — `<workDir>/<stage.name>/` — and writes `result.md` inside it.
 *    pipeline.ts's `inputsFor()` hands downstream stages a bare relative path
 *    (`resultPath ?? 'result.md'`) with no stage qualifier, so three stages
 *    sharing one directory would have stage two overwrite stage one's artifact:
 *    the `moderate` stage would then be moderating its own review. Per-stage
 *    directories make that impossible, and the `resultPath` we report back is
 *    qualified with the stage name so `inputsFor()` resolves correctly.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * OBSERVATIONS ARE FACTS, NOT CONCLUSIONS
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * routing.ts escalates on `Observation[]`. We report tool calls as 'tool' and
 * NEVER as 'edit' or 'verification', because a generic event stream does not tell
 * us whether a `write_file` was an edit or a scratch file, and
 * `edit-churn-unverified` is a stall verdict that would be a lie. Under-reporting
 * makes escalation conservative; over-reporting makes it spend on a bad
 * inference.
 */
/**
 * How much of each upstream artifact we inline into the prompt.
 *
 * 12 KB per artifact, 48 KB total. Enough for a review to see the diff and a
 * moderate to see the finding; not enough to blow a context window on a stage
 * that can read the file itself. The cap is ANNOUNCED in the prompt when it
 * bites, so a truncated input is never silently truncated.
 */
const ARTIFACT_INLINE_CHARS = 12_000;
const TOTAL_INLINE_CHARS = 48_000;
/** Tail of the worker's own words attached to a StageResult. Bounded, diagnostics only. */
const OUTPUT_TAIL_CHARS = 4_000;
/** Per-stage subdirectory under the pipeline work dir. Pure. */
function stageDir(workDir, stage) {
    validateStageName(stage);
    return path.join(workDir, stage);
}
/** The artifact a stage produces: `<workDir>/<stage>/<resultPath>`. Pure. */
function stageArtifactPath(workDir, stage, resultPath) {
    const base = stageDir(workDir, stage);
    const relative = resultPath ?? 'result.md';
    validateArtifactRelative(relative);
    const resolved = path.resolve(base, relative);
    if (!resolved.startsWith(`${path.resolve(base)}${path.sep}`)) {
        throw new Error(`stage artifact path escapes its stage directory: "${relative}"`);
    }
    return resolved;
}
/** The pipeline-relative artifact path we report back, so `inputsFor()` resolves it. */
function stageArtifactRef(stage, resultPath) {
    validateStageName(stage);
    validateArtifactRelative(resultPath ?? 'result.md');
    return `${stage}/${resultPath ?? 'result.md'}`;
}
function validateStageName(stage) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(stage) || stage === '.' || stage === '..') {
        throw new Error(`invalid stage name "${stage}"`);
    }
}
function validateArtifactRelative(relative) {
    if (path.isAbsolute(relative) || relative.split(/[\\/]/).some((segment) => segment === '..' || segment === '.')) {
        throw new Error(`invalid stage artifact path "${relative}"`);
    }
}
/**
 * Resolve an upstream artifact to readable text.
 *
 * LENIENT ON PURPOSE, and the leniency is ordered. `pipeline.ts` hands us a bare
 * `result.md` with no stage qualifier, but we wrote ours at
 * `<workDir>/<stage>/result.md`. So we try, in order:
 *
 *   1. the path as given, resolved against the pipeline work dir
 *   2. `<workDir>/<input.stage>/result.md` — the location we actually wrote
 *   3. `<workDir>/result.md` — the literal `result.md`, for a hand-placed file
 *
 * Returning null rather than throwing is required: an artefact that has gone
 * missing must cost ONE INPUT, not the whole stage. A review with no diff in its
 * context still has the absolute path and can read it itself.
 */
function readArtifact(workDir, input, limit = ARTIFACT_INLINE_CHARS) {
    const candidates = [
        resolveInside(workDir, input.path),
        resolveStageInput(workDir, input.stage, input.path),
        safeStageDefault(workDir, input.stage),
        resolveInside(workDir, 'result.md'),
    ].filter((candidate) => candidate !== null);
    if (candidates.length === 0)
        return { text: null, from: input.path, truncated: false };
    for (const candidate of candidates) {
        let body;
        try {
            body = readFileSync(candidate, 'utf8');
        }
        catch {
            continue;
        }
        const truncated = body.length > limit;
        return {
            text: truncated ? `${body.slice(0, limit)}\n…[truncated]` : body,
            from: candidate,
            truncated,
        };
    }
    return { text: null, from: candidates[0] ?? input.path, truncated: false };
}
function resolveInside(root, relative) {
    if (path.isAbsolute(relative))
        return null;
    const resolvedRoot = path.resolve(root);
    const resolved = path.resolve(resolvedRoot, relative);
    return resolved.startsWith(`${resolvedRoot}${path.sep}`) ? resolved : null;
}
function resolveStageInput(root, stage, relative) {
    try {
        return resolveInside(stageDir(root, stage), relative);
    }
    catch {
        return null;
    }
}
function safeStageDefault(root, stage) {
    try {
        return stageArtifactPath(root, stage);
    }
    catch {
        return null;
    }
}
/**
 * Compose the prompt for one attempt.
 *
 * PURE, and therefore the most testable function in this file: its three inputs
 * are the stage's own prompt, the upstream artefacts, and (on a retry) the
 * continuation. Everything about escalation quality lives in this string, so it
 * is a pure function rather than something assembled inline inside `run()`.
 *
 * The continuation goes FIRST, deliberately. On attempt 2 the worker's most
 * important fact is "you already tried this and here is what went wrong", and a
 * trailing paragraph after a re-stated task is a paragraph the model reads last.
 */
function buildStagePrompt(args) {
    const parts = [];
    if (args.continuation !== undefined) {
        parts.push(`This is attempt ${args.attempt} at stage '${args.stage.name}'. ` +
            (args.canResumeTranscript === false
                ? 'Keep the previous attempt’s repository changes and use the supplied failure context; the prior provider session cannot be resumed.'
                : 'Your previous attempt already did work you should keep; resume from where you stopped rather than re-reading the repository from scratch.'), '', 'What went wrong last time:', appendBounded('', args.continuation.appendedContext, 6_000), '');
    }
    // The service prepends the worker brief, whose review/moderate guidance says to
    // leave the files as they are. A stage still has to write its artifact, so say
    // which write is allowed instead of leaving the two instructions to collide.
    const mode = args.stage.role ?? args.stage.name;
    const readOnly = isMode(mode) && MODE_PRESETS[mode].readOnly;
    if (args.stage.originalTask)
        parts.push('ORIGINAL TASK:', args.stage.originalTask, '', `YOUR STAGE: ${mode}`);
    parts.push(`SOURCE WORKSPACE: ${args.workDir}`, (mode === 'implement' ? 'Search, run commands and make any code changes' : 'Search and run commands') +
        ' in the source workspace. The output artifact directory is only for stage handoff files.', '', args.stage.prompt ?? `Carry out the '${args.stage.name}' stage and write your findings to result.md.`);
    if (args.inputs.length > 0) {
        parts.push('', 'INPUTS FROM UPSTREAM STAGES (the artefacts themselves, not summaries of them):');
        let budget = TOTAL_INLINE_CHARS;
        for (const input of args.inputs) {
            if (budget <= 0) {
                parts.push(`- ${input.stage}: inline budget exhausted — read ${input.path} yourself.`);
                continue;
            }
            const limit = Math.min(ARTIFACT_INLINE_CHARS, budget);
            const found = readArtifact(args.artifactRoot ?? args.workDir, input, limit);
            if (found.text === null) {
                parts.push(`- ${input.stage}: not found on disk — try ${found.from}.`);
                continue;
            }
            budget -= found.text.length;
            parts.push('', `--- from stage '${input.stage}' (${found.from})${found.truncated ? ' [truncated]' : ''} ---`, found.text);
        }
    }
    parts.push('', 'OUTPUT ARTIFACT (separate from the source workspace):', ...(readOnly
        ? ['This stage is read-only apart from the output artifact below, where your findings go.']
        : []), `Write your full answer to ${stageArtifactPath(args.artifactRoot ?? args.workDir, args.stage.name, args.stage.resultPath)}. ` +
        'That file is what the next stage reads; a summary you say in prose is not.');
    return parts.join('\n');
}
/** One provider tool call → one routing Observation. Pure. */
function toObservation(activity) {
    const bad = activity.status === 'error' || activity.status === 'denied';
    return {
        turn: activity.stepIndex,
        // Never 'edit' or 'verification' — see the header. We do not know.
        kind: bad ? 'error' : 'tool',
        tool: activity.tool,
        ok: !bad,
        ...(bad
            ? { message: `tool ${activity.tool} ${activity.status}` }
            : activity.input === undefined
                ? {}
                : { target: activity.input.slice(0, 200) }),
    };
}
/** Build the StageRunner. One closure over the service; nothing global. */
function createForgeRunner(deps) {
    const runId = deps.runId ?? `run-${Date.now()}-${randomBytes(5).toString('hex')}`;
    const artifactRoot = pipelineArtifactRoot(deps.service.repo, runId);
    async function run(ctx) {
        const startedAt = Date.now();
        const stage = ctx.stage;
        const continuation = ctx.continuation;
        const sameProvider = continuation?.transcriptProvider === undefined || continuation.transcriptProvider === ctx.routing.provider;
        // A retry that continues this stage's own conversation already has the brief,
        // context and checks from attempt 1; only a fresh conversation needs them.
        const continuesAttempt = sameProvider && continuation?.transcriptRef !== undefined;
        const request = {
            mode: stage.role ?? stage.name,
            name: stage.agentName ?? ctx.continues?.agentName,
            workerId: stage.workerId ?? (ctx.continues === undefined ? `${runId}:${stage.name}` : ctx.continues.workerId ?? `${runId}:${ctx.continues.stage}`),
            task: stage.title ?? stage.prompt ?? stage.originalTask,
            prompt: buildStagePrompt({
                stage,
                workDir: ctx.workDir,
                artifactRoot,
                inputs: ctx.inputs,
                attempt: ctx.attempt,
                ...(continuation === undefined ? {} : { continuation }),
                canResumeTranscript: continuation?.transcriptRef === undefined || continuation.transcriptProvider === undefined || continuation.transcriptProvider === ctx.routing.provider,
            }),
            provider: ctx.routing.provider,
            cwd: ctx.workDir,
            artifactPath: path.resolve(stageArtifactPath(artifactRoot, stage.name, stage.resultPath)),
            ...(continuesAttempt ? {} : { context: stage.context, checks: stage.checks }),
            ...(stage.timeoutMs === undefined ? {} : { timeoutMs: stage.timeoutMs }),
            unrestricted: deps.unrestricted,
            ...(stage.env === undefined ? {} : { env: stage.env }),
            pipeline: ctx.pipeline,
            stage: stage.name,
            attempt: ctx.attempt,
            ...(ctx.routing.model === undefined ? {} : { model: ctx.routing.model }),
            // routing RULE 1: `low` unless routing moved the rung. Passing it through
            // is exactly right — the pipeline owns the rung, we do not second-guess.
            ...(stage.effort === undefined && ctx.routing.tier === 't0-cheap' ? {} : { effort: ctx.routing.effort }),
            // routing RULE 3: continue, do not restart.
            ...(sameProvider
                ? { conversation: continuation?.transcriptRef ?? ctx.continues?.transcriptRef ?? stage.conversation }
                : {}),
        };
        let jobId;
        try {
            mkdirSync(path.dirname(stageArtifactPath(artifactRoot, stage.name, stage.resultPath)), { recursive: true });
            const tracked = await deps.service.spawnTracked(request);
            jobId = tracked.ack.jobId;
            // As spawn_job does: the job reads "checks pending" until a verdict exists.
            if (stage.checks?.length)
                recordAcceptance(deps.service.repo, jobId, pendingAcceptance(stage.checks));
            deps.onStageRunning?.({
                stage: stage.name, jobId, status: 'running', provider: ctx.routing.provider,
                ...(ctx.routing.model === undefined ? {} : { model: ctx.routing.model }),
                // The record's required timing fields: only startedAt is meaningful until the stage ends.
                startedAt, finishedAt: startedAt, durationMs: 0,
            });
            // The DAG aborts a stage by firing ctx.signal; the worker is a separate
            // process, so the bridge is `cancel`.
            const onAbort = () => {
                try {
                    deps.service.cancel(jobId);
                }
                catch {
                    /* already terminal, or never started */
                }
            };
            if (ctx.signal.aborted)
                onAbort();
            else
                ctx.signal.addEventListener('abort', onAbort, { once: true });
            // Collect the facts routing.ts escalates on, while the job runs. The tap
            // is a poll of our OWN state (half a second, one small JSON read) rather
            // than a second subscription to the provider's event stream: the service
            // already owns that stream, and these observations are only useful after
            // the attempt has ended anyway.
            const collection = collectObservations(deps.service, jobId, stage.name, deps.onObservation);
            const manifest = await tracked.done;
            const observations = await collection;
            publishArtifact(deps.service.repo, jobId, stage, artifactRoot);
            const result = toStageResult(stage, ctx, manifest, observations, startedAt, artifactRoot);
            if (!stage.checks?.length)
                return manifest.status === 'succeeded' ? { ...result, acceptance: 'unchecked' } : result;
            const { acceptance, report } = await evaluateAcceptanceReport({
                succeeded: manifest.status === 'succeeded', checks: stage.checks, baseDir: ctx.workDir, signal: ctx.signal,
            });
            recordAcceptance(deps.service.repo, jobId, acceptance);
            // No report means the job did not succeed, so no checks ran.
            if (report === null)
                return result;
            const checkEvidence = report.verdicts.map((verdict) => `${verdict.passed ? 'PASS' : 'FAIL'} ${verdict.check.name}: ${verdict.reason}`).join('\n');
            if (report.passed && !report.incomplete)
                return { ...result, acceptance: 'passed', verification: report };
            const failedChecks = report.verdicts.filter((verdict) => !verdict.passed && verdict.blocking);
            return {
                ...result,
                status: 'failed',
                acceptance: 'failed',
                verification: report,
                failure: {
                    code: 'verification-failed',
                    message: failedChecks.map((verdict) => `${verdict.check.name}: ${verdict.reason}`).join('; ') || 'verification did not complete',
                    retryable: true,
                    detail: report,
                },
                ...(checkEvidence === '' ? {} : { outputTail: appendBounded(result.outputTail ?? '', `\n\nExecutable checks:\n${checkEvidence}`, OUTPUT_TAIL_CHARS) }),
            };
        }
        catch (err) {
            const t = Date.now();
            return {
                stage: stage.name,
                provider: ctx.routing.provider,
                ...(ctx.routing.model === undefined ? {} : { model: ctx.routing.model }),
                status: 'failed',
                startedAt,
                finishedAt: t,
                durationMs: t - startedAt,
                failure: {
                    code: 'spawn-failed',
                    message: err instanceof Error ? err.message : String(err),
                    retryable: false,
                },
            };
        }
    }
    return { id: 'forge', run };
}
/** Persist the stage job's acceptance beside its record. A failed write must not fail the stage. */
function recordAcceptance(repo, jobId, acceptance) {
    try {
        writeAcceptance(repo, jobId, acceptance);
    }
    catch (err) {
        process.stderr.write(`agent-smith acceptance ${jobId}: ${String(err)}\n`);
    }
}
/* ── observation collection ──────────────────────────────────────────────── */
/**
 * Poll the job's own activity rows for the whole attempt.
 *
 * Turn numbers are the tool step index, which is monotonic within a job. That is
 * what makes routing.ts's "N consecutive turns with no tool call" rule mean what
 * it says rather than count stream events.
 *
 * Bounded on purpose: routing's stall rules are thresholds over a shape, and a
 * 5,000-element observation array is neither cheaper to analyse nor more
 * informative than the tail that contains the stall. See ACTIVITY_TAIL.
 */
async function collectObservations(service, jobId, stage, onObservation) {
    const out = [];
    // A tool step is one row that moves active -> done/error/denied, so a step's
    // identity is its index and a later state replaces the earlier one.
    const slots = new Map();
    const states = new Map();
    for (;;) {
        const rows = await service.activities(jobId);
        let progressed = false;
        for (const row of rows) {
            const key = `${row.tool}:${row.status}`;
            if (states.get(row.stepIndex) === key)
                continue;
            states.set(row.stepIndex, key);
            progressed = true;
            const obs = toObservation(row);
            const slot = slots.get(row.stepIndex);
            if (slot === undefined) {
                slots.set(row.stepIndex, out.length);
                out.push(obs);
            }
            else
                out[slot] = obs;
            try {
                onObservation?.(stage, obs);
            }
            catch {
                /* an observer's problem */
            }
        }
        // Terminal means done. `unknown` is NOT terminal: an unreadable anchor is
        // not an ending, and stopping on it would silently truncate every
        // observation series the moment a reader raced a write.
        const state = await service.state(jobId);
        if (!progressed && state !== 'running')
            break;
        if (state !== 'running' && state !== 'unknown')
            break;
        await sleep(500);
    }
    return out.slice(-400);
}
/** Stable root for one pipeline invocation's handoff artifacts. */
function pipelineArtifactRoot(repo, runId) {
    return path.join(repo, '.agent-smith', 'pipelines', safeSegment(runId), 'artifacts');
}
function safeSegment(value) {
    return value.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 100) || 'pipeline';
}
function sleep(ms) {
    // This poll is part of the supervisor's durability path. In particular after
    // cancellation it must keep the process alive long enough to collect the
    // terminal job state and persist the pipeline record.
    return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
 * Copy the job's report to the pipeline's artefact path.
 *
 * The job directory holds the canonical report (that is the state format's
 * `result.md`); the stage directory holds what the DAG hands downstream. Same
 * bytes, two homes, because the two consumers are different systems and neither
 * should have to know about the other. Best effort: a missing report is not an
 * error here, because the stage may legitimately have produced none.
 */
function publishArtifact(repo, jobId, stage, workDir) {
    const from = jobFile(repo, jobId, FILES.report);
    const to = stageArtifactPath(workDir, stage.name, stage.resultPath);
    // Workers often write the requested file themselves, with substantially more
    // useful detail than the bounded text returned in the provider result.
    if (existsSync(to))
        return;
    try {
        mkdirSync(path.dirname(to), { recursive: true });
        copyFileSync(from, to);
    }
    catch {
        /* no report, or the artifact is unwritable; the StageResult carries the verdict */
    }
}
/* ── result mapping ──────────────────────────────────────────────────────── */
/**
 * One `ForgeManifest` → one `StageResult`.
 *
 * The artifact paths are returned on FAILURE too, deliberately. pipeline.ts's
 * `inputsFor()` propagates a skipped stage's declared artefacts to its own
 * dependents, and a human debugging a partial run needs to read the failed
 * stage's report to find out why. A StageResult with no `resultPath` and a
 * failure is the least informative thing this function could produce.
 *
 * `passed` requires the writer's verdict, which deriveStatus already refuses to
 * call `succeeded` for an empty report. The second condition here is that the
 * artefact exists on disk: the StageResult is the DAG's verdict, the DAG has no
 * reader for a manifest, and "the worker said it passed but there is nothing to
 * hand the next stage" is the failure mode a DAG cannot recover from.
 */
function toStageResult(stage, ctx, manifest, observations, startedAt, workDir) {
    const finishedAt = Date.now();
    const durationMs = finishedAt - startedAt;
    const ref = stageArtifactRef(stage.name, stage.resultPath);
    const artifact = path.resolve(stageArtifactPath(workDir, stage.name, stage.resultPath));
    const report = readTail(artifact);
    // Listing a file that is not there sends the next stage after a ghost.
    const written = existsSync(artifact);
    const base = {
        stage: stage.name,
        jobId: manifest.jobId,
        provider: manifest.provider,
        ...(manifest.model === null ? {} : { model: manifest.model }),
        startedAt,
        finishedAt,
        durationMs,
        ...(written
            ? { resultPath: ref, artifacts: [{ stage: stage.name, path: ref, label: 'result.md' }] }
            : { artifacts: [], warnings: [`${ref} not found on disk; the stage wrote no artifact`] }),
        ...(manifest.conversation === null ? {} : { transcriptRef: manifest.conversation }),
        ...(report === null ? {} : { outputTail: report }),
        observations,
    };
    if (manifest.status === 'succeeded' && report !== null) {
        return { ...base, status: 'passed' };
    }
    return {
        ...base,
        status: 'failed',
        failure: manifest.status === 'succeeded'
            ? {
                // The rule this whole project is named after, asserted at the DAG
                // boundary too: the worker claimed success and there is nothing on
                // disk to hand downstream.
                code: 'no-result',
                message: `stage '${stage.name}' reported success but wrote no readable ${ref}`,
                retryable: true,
            }
            : {
                // The provider's own status word, not our prose. `denied` in
                // particular has to survive verbatim: it is the difference between
                // "the tool broke" and "the permission model ate the work", and the
                // remedy is different.
                code: manifest.jobStatus ?? manifest.status,
                message: manifest.error ?? `stage '${stage.name}' finished ${manifest.status}`,
                retryable: manifest.jobStatus === 'error' || manifest.jobStatus === 'malformed',
                detail: { jobId: manifest.jobId, denied: manifest.deniedActions },
            },
    };
}
/** The tail of an artefact, bounded. Diagnostics only, never a verdict. */
function readTail(file, max = OUTPUT_TAIL_CHARS) {
    let body;
    try {
        body = readFileSync(file, 'utf8');
    }
    catch {
        return null;
    }
    const trimmed = body.trim();
    if (trimmed === '')
        return null;
    return trimmed.length <= max ? trimmed : trimmed.slice(trimmed.length - max);
}/** Shared pipeline lifecycle for MCP and the optional local CLI. */
/**
 * THE sanitiser for a run id used as a file name. The record, the cancel marker
 * and the artifacts all key on it, so it must be one function: two lengths used
 * to split ids of 81-100 characters across files. 100 is also what the channel's
 * watch-source and the mod's notice code already assume.
 */
function safeRunId(id) {
    return id.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 100) || 'pipeline';
}
/**
 * Where a PipelineRun's record is written.
 *
 * A pipeline outlives the MCP call that started it and usually outlives the
 * process too, so the run summary has to be a file. It sits beside the jobs,
 * not inside one: a run is not a job, and pretending otherwise would put a second
 * verdict for the same work into the pane.
 */
function pipelineRecordPath(repo, runId) {
    return path.join(repo, '.agent-smith', 'pipelines', `${safeRunId(runId)}.json`);
}
function pipelineCancelPath(repo, runId) {
    return path.join(repo, '.agent-smith', 'pipelines', `${safeRunId(runId)}.cancel`);
}
function readPipeline(repo, runId) {
    // Records written before the sanitiser was unified were truncated to 80 chars
    // even though the run id kept 100, so an 81-100 char id lives under the older name.
    const legacy = path.join(repo, '.agent-smith', 'pipelines', `${safeRunId(runId).slice(0, 80)}.json`);
    for (const file of [pipelineRecordPath(repo, runId), legacy]) {
        try {
            return JSON.parse(readFileSync(file, 'utf8'));
        }
        catch { /* try the next name */ }
    }
    return null;
}
function missingPipelineError(runId) {
    return new Error(`No pipeline run "${runId}".`);
}
function cancelPipeline(repo, runId) {
    const record = readPipeline(repo, runId);
    if (record === null)
        throw missingPipelineError(runId);
    if (record.status !== 'running') {
        return { requested: false, runId, note: `pipeline already ${record.status}` };
    }
    const created = createMarker(pipelineCancelPath(repo, runId), new Date().toISOString());
    return {
        requested: true,
        runId,
        note: created
            ? 'cancellation requested; a live pipeline owner will stop active stages, but a run without an owner may remain marked running'
            : 'cancellation was already requested; the run may remain marked running if its owner exited',
    };
}
/**
 * Start and durably record one uniquely identified pipeline invocation.
 *
 * The record deliberately reflects only writes from this live owner. There is
 * no PID/lease protocol to distinguish an orphan from a slow stage after the
 * supervisor exits, so a process crash can leave the record `running`. Recovery
 * needs an owner lease before that state can be reconciled safely.
 */
function startPipeline(service, spec, options = {}) {
    const runId = safeRunId(options.runId ?? `${Date.now()}-${randomBytes(5).toString('hex')}`);
    const recordPath = pipelineRecordPath(service.repo, runId);
    if (existsSync(recordPath)) {
        const existing = readPipeline(service.repo, runId);
        if (options.adoptExisting !== true || existing?.runId !== runId ||
            existing.pipeline !== spec.name || existing.status !== 'running') {
            throw new Error(`pipeline run id "${runId}" already exists`);
        }
    }
    const startedAt = Date.now();
    let current = {
        runId,
        pipeline: spec.name,
        status: 'running',
        startedAt,
        finishedAt: null,
        stageResults: {},
    };
    const persist = () => writeJsonAtomic(recordPath, current);
    persist();
    const controller = new AbortController();
    if (existsSync(pipelineCancelPath(service.repo, runId)))
        controller.abort('pipeline cancellation requested');
    const runner = createForgeRunner({
        service, runId, unrestricted: options.unrestricted,
        onStageRunning(result) {
            current = { ...current, stageResults: { ...current.stageResults, [result.stage]: result } };
            persist();
        },
    });
    const known = new Set(providerNames());
    const poll = setInterval(() => {
        if (existsSync(pipelineCancelPath(service.repo, runId)))
            controller.abort('pipeline cancellation requested');
    }, 250);
    poll.unref?.();
    const done = runPipeline(spec, {
        runner: {
            id: 'forge-router',
            run(ctx) {
                // One runner serves every provider (it spawns by ctx.routing.provider), so
                // the only thing left to decide is whether the stage names one we know.
                // An unknown name must stay a throw (a retryable runner-threw), not the
                // runner's non-retryable spawn-failed.
                if (!known.has(ctx.routing.provider) && !known.has(ctx.stage.provider)) {
                    throw new Error(`no forge worker available for provider ${ctx.stage.provider}`);
                }
                return runner.run(ctx);
            },
        },
        ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
        workDir: spec.workDir ?? service.repo,
        signal: controller.signal,
        ladders: options.ladders ?? Object.fromEntries(providerNames().map((provider) => [provider, { label: provider }])),
        onStageEnd(result) {
            current = { ...current, stageResults: { ...current.stageResults, [result.stage]: result } };
            persist();
        },
    }).then((run) => {
        current = {
            ...current,
            status: run.status,
            finishedAt: run.finishedAt,
            stageResults: run.outcomes,
        };
        persist();
        return run;
    }, (error) => {
        current = {
            ...current,
            status: 'failed',
            finishedAt: Date.now(),
            error: error instanceof Error ? error.message : String(error),
        };
        persist();
        throw error;
    }).finally(() => clearInterval(poll));
    return { runId, recordPath, done, cancel: () => { cancelPipeline(service.repo, runId); } };
}/**
 * safe-fs.ts — race-tolerant filesystem primitives shared by every reader.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every reader in this directory observes state that another process is
 * *actively mutating*: a worker rewrites its job files on every event. Claude Code appends to a
 * subagent `.jsonl` while we read it. So between our `readdir` and our `read`,
 * a path can vanish, be truncated mid-write, or be replaced by a directory.
 *
 * Throwing here is never correct: a missing file is *information*, not an
 * error. Every function in this module returns
 * `null` / `[]` / `false` instead of throwing. This is the single most
 * important flake-prevention rule in the harness.
 */
/** Substrings of fs error codes that mean "the world moved on, carry on". */
const TRANSIENT_CODES = new Set([
    "ENOENT", // deleted between readdir and read (hazard A: clean-success cleanup)
    "EACCES", // macOS TCC / permissions
    "EPERM",
    "EISDIR", // a path we expected to be a file is a dir
    "ENOTDIR", // ...or vice versa
    "EBUSY",
    "ELOOP",
    "EMFILE",
    "ENFILE",
]);
/**
 * Default byte cap for text reads.
 *
 * WHY: `events.jsonl` reached 492KB and a Claude subagent transcript 526KB in
 * the sample corpus. We only ever want the *head* of a stream for display; a
 * viewer that OOMs on a long job is worse than one that truncates. Callers
 * that genuinely need everything pass a bigger number.
 */
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
function isTransient(err) {
    if (typeof err !== "object" || err === null)
        return true; // be paranoid
    const code = err.code;
    // A non-Error throw is by definition something we did not anticipate.
    if (typeof code !== "string")
        return true;
    return TRANSIENT_CODES.has(code);
}
/** `fs.access(F_OK)` that returns a boolean instead of throwing. */
async function existsSafe(path) {
    try {
        await access(path, constants$1.F_OK);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Read a file as UTF-8 text, capped at `maxBytes`.
 *
 * Returns `null` if the file is gone, unreadable, or a directory. Never throws.
 * A short read is *normal* here — it means we caught a half-written file, which
 * is exactly what we want the JSON parser downstream to survive.
 */
async function readTextSafe(path, maxBytes = DEFAULT_MAX_BYTES) {
    let handle;
    try {
        handle = await open(path, "r");
        // +4 bytes so a multi-byte UTF-8 sequence straddling the cap does not
        // become a replacement character at the boundary.
        const buf = Buffer.allocUnsafe(maxBytes + 4);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        if (bytesRead === 0)
            return ""; // genuinely empty file is not "missing"
        return buf.subarray(0, bytesRead).toString("utf8");
    }
    catch (err) {
        if (!isTransient(err))
            throw err;
        return null;
    }
    finally {
        await handle?.close().catch(() => { });
    }
}
/**
 * Read and JSON.parse, tolerating every way that can go wrong.
 *
 * Returns `null` for: missing file, unreadable file, empty file, invalid JSON.
 * Invalid JSON is EXPECTED, not exceptional — a writer using a plain
 * `writeFile` can be caught mid-write, so a reader that arrives mid-write sees a truncated document.
 * Treating that as `null` and retrying on the next poll is the whole strategy.
 */
async function readJsonSafe(path, maxBytes) {
    const text = await readTextSafe(path, maxBytes);
    if (text === null)
        return null;
    const trimmed = text.trim();
    if (trimmed === "")
        return null; // empty or all-whitespace ⇒ mid-write
    try {
        return JSON.parse(trimmed);
    }
    catch {
        return null; // half-written JSON. Next poll will get it.
    }
}
/**
 * `fs.readdir` that returns `[]` instead of throwing.
 *
 * NOTE: we do NOT `stat` each entry here. That would double the syscalls and
 * reintroduce the very race we are defending against. Callers should treat
 * every returned name as a *hypothesis* to be confirmed by a tolerant read.
 */
async function readdirSafe(path) {
    try {
        return await readdir(path);
    }
    catch (err) {
        if (!isTransient(err))
            throw err;
        return [];
    }
}/** Shape guards shared by the canonical reader and the native-task bridge.
 * Dependency-free: the mod loader allows only sibling files.
 */
/** A plain object, or null for anything else (arrays included). */
function record(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
}function number(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}
const MEMBER_STATES = new Set(['working', 'waiting', 'stopped', 'done', 'failed', 'killed']);
const textOrNull = (v) => typeof v === 'string' ? v : null;
const epochOrNull = (v) => typeof v === 'number' && Number.isFinite(v) ? v : null;
function member(v) {
    const m = record(v);
    if (m === null || typeof m.id !== 'string' || m.id === '' || typeof m.name !== 'string' || !MEMBER_STATES.has(String(m.state)))
        return null;
    const post = record(m.lastPost);
    const wokeAt = epochOrNull(m.wokeAt);
    return { id: m.id, name: m.name, role: typeof m.role === 'string' ? m.role : '',
        model: textOrNull(m.model), modelLabel: textOrNull(m.modelLabel), task: textOrNull(m.task),
        state: m.state, activity: textOrNull(m.activity), toolCount: number(m.toolCount) ?? 0,
        tokensOut: number(m.tokensOut), startedAt: epochOrNull(m.startedAt), lastEventAt: epochOrNull(m.lastEventAt),
        ...(wokeAt !== null ? { wokeAt } : {}),
        lastPost: post && number(post.seq) !== null && typeof post.text === 'string' ? { seq: number(post.seq), text: post.text } : null };
}
/** A `Team` (schema 1) or null; members that are not valid are dropped, an empty team is none. */
function parseTeam(value) {
    const t = record(value);
    if (t === null || t.schema !== 1 || (t.source !== 'agy-swarm' && t.source !== 'agy-subagents') || !Array.isArray(t.members))
        return null;
    const members = t.members.map(member).filter((m) => m !== null);
    if (members.length === 0)
        return null;
    const boardUpdatedAt = epochOrNull(t.boardUpdatedAt);
    return { schema: 1, source: t.source, title: textOrNull(t.title), boardHead: number(t.boardHead),
        ...(boardUpdatedAt !== null ? { boardUpdatedAt } : {}), members,
        updatedAt: epochOrNull(t.updatedAt) ?? 0 };
}const SMITH_PAYLOAD = {
    provider: 'provider',
    mode: 'mode',
    model: 'model',
    effort: 'effort',
    status: 'status',
    task: 'task',
    unrestricted: 'unrestricted',
    conversation: 'conversation',
    createdAt: 'created_at',
    updatedAt: 'updated_at',
    startedAt: 'started_at',
    finishedAt: 'finished_at',
    exitCode: 'exit_code',
    jobStatus: 'job_status',
    error: 'error',
    deniedActions: 'denied_actions',
    usage: 'usage',
    toolCalls: 'tool_calls',
    output: 'output',
    canceled: 'canceled',
    cancelAt: 'cancel_at',
    lastEventAt: 'last_event_at',
    lastAliveAt: 'last_alive_at',
    recentActivities: 'recent_activities',
    lastActivity: 'last_activity',
    latestText: 'latest_text',
    progressWarnings: 'progress_warnings',
    pipeline: 'pipeline',
    stage: 'stage',
    attempt: 'attempt',
    schema: 'schema',
};
const CANCELED_ORPHAN = { status: 'canceled', suspicious: false, reason: CANCEL_ORPHAN_REASON };
class AgentSmithReader {
    provider = 'agent-smith';
    async discover(cwd) {
        const entries = await readdirSafe(jobsDir(cwd));
        const ids = new Set();
        for (const entry of entries) {
            if (!entry.startsWith('.'))
                ids.add(entry);
        }
        return [...ids].sort();
    }
    async read(cwd, jobId) {
        const cancelPath = jobFile(cwd, jobId, FILES.cancel);
        const cancelRequested = await existsSafe(cancelPath);
        let cancelAt = null;
        if (cancelRequested) {
            const raw = await readTextSafe(cancelPath);
            const t = raw?.trim();
            cancelAt = t !== undefined && t !== '' ? t : null;
        }
        const manifest = await readJsonSafe(jobFile(cwd, jobId, FILES.job));
        const canceled = manifest === null ? cancelRequested : manifest.status === 'canceled';
        if (manifest !== null && typeof manifest.schema === 'number' && manifest.schema > SCHEMA_VERSION) {
            return {
                provider: this.provider,
                jobId,
                cwd,
                partial: true,
                payload: {
                    [SMITH_PAYLOAD.schema]: manifest.schema,
                    [SMITH_PAYLOAD.error]: `on-disk schema v${manifest.schema} is newer than this reader (v${SCHEMA_VERSION}); state unknown`,
                    [SMITH_PAYLOAD.canceled]: canceled,
                    [SMITH_PAYLOAD.cancelAt]: cancelAt,
                },
            };
        }
        const report = await readTextSafe(jobFile(cwd, jobId, FILES.report));
        const progress = await readJsonSafe(jobFile(cwd, jobId, FILES.progress));
        const storedTeam = parseTeam(await readJsonSafe(jobFile(cwd, jobId, FILES.team)));
        const anyEvidence = manifest !== null || canceled || report !== null;
        if (!anyEvidence)
            return null;
        let orphan = null;
        if (manifest !== null && manifest.status === 'running' && !canceled
            && !(await existsSafe(jobFile(cwd, jobId, FILES.result)))) {
            const lastSeen = Math.max(Date.parse(manifest.updatedAt), Date.parse(progress?.lastEventAt ?? ''));
            orphan = deriveOrphan(manifest, Number.isFinite(lastSeen) ? lastSeen : null, Date.now(), undefined, cancelRequested);
            const cancelAgeMs = cancelAt === null ? NaN : Date.now() - Date.parse(cancelAt);
            const ownerIsAlive = ownerAlive(manifest);
            if (orphan === null && cancelRequested && cancelAgeMs > 60_000 && !ownerIsAlive)
                orphan = CANCELED_ORPHAN;
        }
        const runStartedAt = Date.parse(manifest?.startedAt ?? manifest?.createdAt ?? '');
        const team = storedTeam === null ? null : settleTeam(storedTeam, {
            live: (orphan?.status ?? manifest?.status) === 'running',
            startedAt: Number.isFinite(runStartedAt) ? runStartedAt : null,
        });
        const legacySteeredFrom = manifest?.steeredFrom;
        const turn = typeof manifest?.turn === 'number' && Number.isInteger(manifest.turn) && manifest.turn >= 1 ? manifest.turn : 1;
        const continuedFrom = typeof manifest?.continuedFrom === 'string' && manifest.continuedFrom !== ''
            ? manifest.continuedFrom
            : typeof legacySteeredFrom === 'string' && legacySteeredFrom !== ''
                ? legacySteeredFrom
                : undefined;
        const continuationKind = normalizeContinuationKind(manifest?.continuationKind) ?? (continuedFrom !== undefined ? 'follow-up' : undefined);
        const chainStartedAt = typeof manifest?.chainStartedAt === 'string' && manifest.chainStartedAt !== ''
            ? manifest.chainStartedAt
            : (manifest?.startedAt ?? manifest?.createdAt ?? undefined);
        const payload = {
            [SMITH_PAYLOAD.schema]: manifest?.schema ?? null,
            [SMITH_PAYLOAD.provider]: manifest?.provider ?? null,
            name: manifest?.name ?? null,
            workerId: manifest?.workerId ?? jobId,
            turn,
            role: manifest?.role ?? manifest?.mode ?? null,
            latestSummary: progress?.latestSummary ?? manifest?.latestSummary ?? null,
            summarySource: progress?.summarySource ?? manifest?.summarySource ?? null,
            cwd: manifest?.cwd ?? null,
            [SMITH_PAYLOAD.mode]: manifest?.mode ?? null,
            [SMITH_PAYLOAD.model]: manifest?.model ?? null,
            ...(manifest?.modelResolved === undefined ? {} : { modelResolved: manifest.modelResolved }),
            [SMITH_PAYLOAD.effort]: manifest?.effort ?? null,
            [SMITH_PAYLOAD.status]: orphan?.status ?? manifest?.status ?? null,
            [SMITH_PAYLOAD.task]: manifest?.task ?? null,
            [SMITH_PAYLOAD.unrestricted]: manifest?.unrestricted ?? null,
            [SMITH_PAYLOAD.conversation]: manifest?.conversation ?? null,
            [SMITH_PAYLOAD.createdAt]: manifest?.createdAt ?? null,
            [SMITH_PAYLOAD.updatedAt]: manifest?.updatedAt ?? null,
            [SMITH_PAYLOAD.startedAt]: manifest?.startedAt ?? null,
            [SMITH_PAYLOAD.finishedAt]: manifest?.finishedAt ?? null,
            [SMITH_PAYLOAD.exitCode]: manifest?.exitCode ?? null,
            [SMITH_PAYLOAD.jobStatus]: manifest?.jobStatus ?? null,
            [SMITH_PAYLOAD.error]: orphan?.reason ?? manifest?.error ?? null,
            reason: orphan?.reason ?? manifest?.reason ?? null,
            [SMITH_PAYLOAD.deniedActions]: normalizeDenials(manifest?.deniedActions),
            // Old agy follow-ups included previous turns. Keep the job, not its ambiguous counters.
            [SMITH_PAYLOAD.usage]: manifest?.provider === 'agy' && turn > 1 && manifest.usageScope !== 'turn'
                ? null : manifest?.usage ?? null,
            ...(Array.isArray(manifest?.changedFiles) && manifest.changedFilesTruncated !== true
                ? { changed_files: manifest.changedFiles } : {}),
            [SMITH_PAYLOAD.toolCalls]: progress?.toolCalls ?? manifest?.toolCalls ?? null,
            [SMITH_PAYLOAD.pipeline]: manifest?.pipeline ?? null,
            [SMITH_PAYLOAD.stage]: manifest?.stage ?? null,
            [SMITH_PAYLOAD.attempt]: manifest?.attempt ?? null,
            [SMITH_PAYLOAD.output]: report,
            [SMITH_PAYLOAD.canceled]: canceled,
            [SMITH_PAYLOAD.cancelAt]: cancelAt,
            [SMITH_PAYLOAD.lastEventAt]: progress?.lastEventAt ?? manifest?.updatedAt ?? null,
            [SMITH_PAYLOAD.lastAliveAt]: progress?.lastAliveAt ?? null,
            ...(typeof progress?.workerPid === 'number' ? { workerPid: progress.workerPid } : {}),
            ...(typeof (manifest?.toolErrors ?? progress?.toolErrors) === 'number'
                ? { toolErrors: manifest?.toolErrors ?? progress?.toolErrors } : {}),
            ...(manifest?.failedEarly === true ? { failedEarly: true } : {}),
            ...(manifest?.changedFilesUnknown === true ? { changedFilesUnknown: true } : {}),
            ...(manifest?.cwdMissingAtFinish === true ? { cwdMissingAtFinish: true } : {}),
            [SMITH_PAYLOAD.recentActivities]: progress?.recentActivities ?? [],
            [SMITH_PAYLOAD.lastActivity]: progress?.lastActivity ?? null,
            [SMITH_PAYLOAD.latestText]: progress?.latestText ?? null,
            [SMITH_PAYLOAD.progressWarnings]: progress?.warnings ?? [],
            ...(progress?.digest !== undefined ? { digest: progress.digest } : {}),
            ...(manifest?.supersededBy !== undefined ? { supersededBy: manifest.supersededBy } : {}),
            ...(typeof manifest?.followedBy === 'string' && manifest.followedBy !== '' ? { followedBy: manifest.followedBy } : {}),
            ...(continuedFrom !== undefined ? { continuedFrom } : {}),
            ...(continuationKind !== undefined ? { continuationKind } : {}),
            ...(chainStartedAt !== undefined ? { chainStartedAt } : {}),
            ...(typeof (progress?.pendingSteers ?? manifest?.pendingSteers) === 'number'
                ? { pendingSteers: progress?.pendingSteers ?? manifest?.pendingSteers }
                : {}),
            ...(Array.isArray(manifest?.staleReads) && manifest.staleReads.length > 0
                ? { staleReads: manifest.staleReads }
                : {}),
            ...(team !== null ? { team } : {}),
        };
        return {
            provider: this.provider,
            jobId,
            cwd: manifest?.cwd ?? cwd,
            payload,
            partial: manifest === null,
        };
    }
}/**
 * normalize.ts — provider-agnostic normalization to ObservedJob.
 *
 * Every provider quirk and every judgement call lives HERE and only here, so
 * this file is the single place a reviewer reads to answer "why did that job
 * show up as failed?". Readers (agent-smith.ts) are dumb parsers; they
 * extract facts and get out of the way.
 *
 * The headline rule, an empty response is not a clean success, is applied
 * once, when the job is written (forge/format.ts `deriveStatus`), and not
 * re-derived here.
 */
// ── helpers ────────────────────────────────────────────────────────────────
function asString(v) {
    return typeof v === "string" && v.length > 0 ? v : null;
}
function asNumber(v) {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function asBool(v) {
    return typeof v === "boolean" ? v : null;
}
function asStringArray(v) {
    if (!Array.isArray(v))
        return [];
    return v.filter((x) => typeof x === "string");
}
// ── agent-smith normalizer ──────────────────────────────────────────────────
/**
 * Map an agent-smith payload onto ObservedJob.
 *
 * It is short because we own the format (see forge/format.ts). Three rows, in order:
 *
 *   1. cancel marker exists                    ⇒ canceled   (outranks job.json:
 *      the marker is written the instant cancel is requested, and the worker may
 *      never get to write its own terminal state)
 *   2. job.json.status is a terminal state      ⇒ that state, VERBATIM
 *   3. otherwise                               ⇒ running, or unknown if the
 *      anchor was unreadable
 *
 * ROW 2 HAS NO JUDGEMENT IN IT, and that is deliberate. The suspicious-success
 * downgrade — the headline rule of this whole codebase — is applied ONCE, at the
 * moment of writing, by `forge/format.ts`'s `deriveStatus`. It is not applied
 * again here. A normalizer that re-derived the verdict from the output would be a
 * second, subtly different implementation of the same rule, and the day the two
 * disagree the mod would draw one state while the channel announced another.
 *
 * The reader's job is to report what is on disk. The writer's job is to decide
 * what it means. One decision, one place.
 */
const smithNormalizer = (raw) => {
    const p = raw.payload;
    const warnings = [];
    const canceled = asBool(p[SMITH_PAYLOAD.canceled]) === true;
    const status = asString(p[SMITH_PAYLOAD.status]);
    const output = asString(p[SMITH_PAYLOAD.output]);
    const denied = p[SMITH_PAYLOAD.deniedActions];
    const deniedCount = Array.isArray(denied) ? denied.length : 0;
    const errorText = asString(p[SMITH_PAYLOAD.error]);
    const progressWarnings = asStringArray(p[SMITH_PAYLOAD.progressWarnings]);
    // A newer on-disk schema is not a job we understand. `unknown` is the honest
    // answer and it must survive to the surface: `unknown` is
    // load-bearing and must never be collapsed.
    const schema = asNumber(p[SMITH_PAYLOAD.schema]);
    if (deniedCount > 0) {
        const failedWithoutOutput = status === "failed" && (output === null || output.trim() === '');
        warnings.push({
            code: failedWithoutOutput ? "suspicious_success" : "tool_error",
            message: `${deniedCount} ${deniedCount === 1 ? 'call' : 'calls'} denied`,
        });
    }
    // The forge's error for a denial restates it ("denied view_file · …"); any other error still shows.
    if (errorText !== null && !(deniedCount > 0 && /^denied\b/.test(errorText))) {
        warnings.push({ code: "tool_error", message: errorText });
    }
    for (const w of progressWarnings) {
        warnings.push({ code: STEER_NOT_APPLIED_RE.test(w) ? "steer_not_applied" : "tool_error", message: w });
    }
    let resolved;
    if (canceled) {
        resolved = "canceled";
        warnings.push({ code: "canceled", message: "canceled" });
    }
    else if (schema !== null && schema > SCHEMA_VERSION) {
        // A newer writer's file. `unknown`, and NOT `running`: "we cannot read this"
        // is a different claim from "it is working", and drawing one as the other is
        // the specific failure `unknown` exists to prevent.
        resolved = "unknown";
        warnings.push({
            code: "incomplete_state",
            message: `schema v${schema} is newer than this reader (v${SCHEMA_VERSION})`,
        });
    }
    else if (status === "succeeded") {
        resolved = "succeeded";
        if (output === null || output.trim() === '') {
            // Defensive only. deriveStatus cannot produce `succeeded` with an empty
            // report, so reaching here means job.json was written by something other
            // than forge/writer.ts. Believe the file, flag the contradiction, and do
            // not silently upgrade a job with no output to a success.
            warnings.push({
                code: "empty_output",
                message: "done, but no output on disk",
            });
        }
    }
    else if (status === "failed") {
        resolved = "failed";
    }
    else if (status === "canceled") {
        resolved = "canceled";
    }
    else if (status === "running") {
        resolved = "running";
    }
    else if (raw.partial === true) {
        // The anchor is missing. NOT `running`: "we cannot tell" and "it is working"
        // are different claims and a band that draws one as the other is lying.
        resolved = "unknown";
        warnings.push({
            code: "incomplete_state",
            message: "job.json missing or unreadable",
        });
    }
    else {
        resolved = "unknown";
        warnings.push({
            code: "incomplete_state",
            message: "no status in job.json",
        });
    }
    return buildSmith(raw, resolved, warnings);
};
/** Assemble the ObservedJob for the agent-smith normalizer. */
function buildSmith(raw, status, warnings) {
    const p = raw.payload;
    const usage = asUsage(p[SMITH_PAYLOAD.usage]);
    const toolCalls = asNumber(p[SMITH_PAYLOAD.toolCalls]);
    const usageFull = usage === null
        ? toolCalls === null || toolCalls === 0
            ? null
            : { turns: toolCalls }
        : toolCalls === null
            ? usage
            : { ...usage, turns: toolCalls };
    return {
        provider: "agent-smith",
        jobId: raw.jobId,
        status,
        warnings,
        output: asString(p[SMITH_PAYLOAD.output]),
        startedAt: asString(p[SMITH_PAYLOAD.startedAt]) ?? asString(p[SMITH_PAYLOAD.createdAt]),
        updatedAt: asString(p[SMITH_PAYLOAD.updatedAt]) ?? asString(p[SMITH_PAYLOAD.lastEventAt]),
        finishedAt: asString(p[SMITH_PAYLOAD.finishedAt]),
        mode: asString(p[SMITH_PAYLOAD.mode]),
        model: asString(p[SMITH_PAYLOAD.model]),
        // `label` is the pane's provider/permission word. Ours is honest about the
        // one field an operator must never have to guess: did this run with the
        // tool-approval prompt bypassed.
        label: asBool(p[SMITH_PAYLOAD.unrestricted]) === true
            ? "unrestricted"
            : asString(p[SMITH_PAYLOAD.provider]),
        outputTruncated: false,
        usage: usageFull,
        partial: raw.partial === true,
        raw: p,
    };
}
/**
 * Coerce a usage bag into the nullable ObservedUsage shape.
 *
 * Absent is absent. A provider that reports no token counts gets `null`, not a
 * bag of zeroes, because a confident `0` drawn on the pane is a measurement
 * nobody took.
 */
function asUsage(v) {
    if (v === null || typeof v !== "object")
        return null;
    const src = v;
    const out = {};
    const map = [
        ["inputTokens", "inputTokens"],
        ["outputTokens", "outputTokens"],
        ["thinkingTokens", "thinkingTokens"],
        ["cacheReadTokens", "cacheTokens"],
    ];
    for (const [from, to] of map) {
        const n = asNumber(src[from]);
        if (n !== null)
            out[to] = n;
    }
    return Object.keys(out).length > 0 ? out : null;
}
/** Normalize a raw agent-smith job snapshot. */
function normalize(raw) {
    return smithNormalizer(raw);
}export{normalizeContinuationKind as $,AgentSmithReader as A,normalize as B,errMessage as C,DEFAULT_TIMEOUT_MS as D,probeAvailability as E,FILES as F,writeJsonAtomic as G,writeAtomic as H,SCHEMA_VERSION as I,validOwnerPid as J,reportFor as K,cwdFacts as L,MODES as M,normalizeDenials as N,deriveOrphan as O,PROVIDERS as P,deriveStatus as Q,REASONS as R,STAGE_PROMPTS as S,failureFields as T,writeAcceptance as U,createMarker as V,withoutAnswer as W,WORKERS_DIR as X,jobsDir as Y,parseWorkerIndex as Z,getProvider as _,MODE_PRESETS as a,reasonFromText as a0,fileSig as a1,JobWriter as a2,effectiveUnrestricted as a3,newJobId$1 as a4,newWorkerId as a5,markAcceptancePending as a6,humanDuration as a7,pipeEvents as a8,checksAbortRequested as a9,verdictBlock as aa,runAcceptance as ab,senderOf as ac,taskTitle as ad,markAcceptanceSuperseded as ae,pickHead as af,compareTurnPriority as ag,computeStaleReads as ah,SMITH_PAYLOAD as ai,isForgeStatus as aj,noticeReason as ak,readJsonSafe as al,summarizeNoticeChecks as am,workerIndexPath as an,newestTeamEventAt as ao,toolLabel as ap,waitingOnSummary as aq,SWARM_WAIT as ar,checksReason as as,inheritContinuedProviders as b,classify as c,stageMode as d,jobDir as e,failedCheckMap as f,jobFile as g,hasTeam as h,isTerminalStatus as i,jobSummary as j,readAcceptance as k,cancelPipeline as l,missingPipelineError as m,pipelineRecordPath as n,isWorkerIdle as o,providerNames as p,findProvider as q,readPipeline as r,startPipeline as s,teamCounts as t,effectiveDefaultUnrestricted as u,validateSpec as v,isMode as w,isTerminalForgeStatus as x,readManifest as y,ownerAlive as z};