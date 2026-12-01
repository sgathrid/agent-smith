import type { Team, TeamMember, TeamMemberState } from '../types/index.d.ts';

export interface TeamCounts {
  readonly total: number;
  readonly working: number;
  readonly waiting: number;
  readonly stopped: number;
  readonly done: number;
  readonly failed: number;
  readonly killed: number;
}

export function teamCounts(team: Team | null | undefined): TeamCounts {
  const counts = { total: 0, working: 0, waiting: 0, stopped: 0, done: 0, failed: 0, killed: 0 };
  for (const member of team?.members ?? []) {
    counts.total += 1;
    counts[member.state] += 1;
  }
  return counts;
}

export function hasTeam(team: Team | null | undefined): team is Team {
  return team != null && team.members.length > 0;
}

export function agentsWord(n: number): string {
  return n === 1 ? 'agent' : 'agents';
}

export type MemberMark = 'reported' | TeamMemberState;

export function memberMark(member: TeamMember): MemberMark {
  return member.state === 'waiting' && member.lastPost !== null ? 'reported' : member.state;
}

export type MarkCounts = Readonly<Record<MemberMark, number>>;

export function markCounts(members: readonly TeamMember[]): MarkCounts {
  const counts: Record<MemberMark, number> = { working: 0, reported: 0, waiting: 0, stopped: 0, done: 0, failed: 0, killed: 0 };
  for (const member of members) counts[memberMark(member)] += 1;
  return counts;
}

export const MARK_ORDER: readonly MemberMark[] = ['working', 'reported', 'waiting', 'stopped', 'done', 'failed', 'killed'];

export function teamPhrase(team: Team | null | undefined): string {
  if (!hasTeam(team)) return '';
  const c = teamCounts(team);
  const noun = `${c.total} ${agentsWord(c.total)}`;
  if (c.working > 0) return `${c.working}/${c.total} ${agentsWord(c.total)} working`;
  if (c.stopped === c.total) return `${noun} stopped`;
  if (c.waiting + c.done !== c.total) return noun;
  if (c.done === c.total) return `${noun} done`;
  const reported = markCounts(team.members).reported + c.done;
  if (reported === c.total) return `${noun} reported`;
  return reported > 0 ? `${reported}/${c.total} ${agentsWord(c.total)} reported` : `${noun} waiting`;
}

export function teamHeaderLine(team: Team | null | undefined): string {
  if (!hasTeam(team)) return '';
  const c = markCounts(team.members);
  const parts = [`Team ${team.members.length}`];
  for (const mark of MARK_ORDER) if (c[mark] > 0) parts.push(`${c[mark]} ${mark}`);
  if (team.boardHead !== null && team.boardHead > 0) parts.push(`board #${team.boardHead}`);
  return parts.join(' · ');
}

const MARK_RANK: Record<MemberMark, number> = { working: 0, failed: 1, stopped: 2, reported: 3, waiting: 4, done: 5, killed: 6 };

export function sortMembers(members: readonly TeamMember[]): TeamMember[] {
  return [...members].sort((a, b) =>
    MARK_RANK[memberMark(a)] - MARK_RANK[memberMark(b)] ||
    (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0) ||
    a.name.localeCompare(b.name));
}

export function memberGlyph(mark: MemberMark): string {
  switch (mark) {
    case 'working': return '⏺';
    case 'failed':
    case 'killed': return '✗';
    case 'reported': return '✓';
    case 'stopped':
    case 'waiting':
    case 'done': return '○';
  }
}

export const SWARM_WAIT = /\bswarm_wait\b|^waiting on team$/i;

export function newestTeamEventAt(team: Team | null | undefined): number | null {
  let newest: number | null = null;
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

function memberModelName(member: TeamMember): string {
  const label = (member.modelLabel ?? '').replace(/\s*\([^)]*\)/g, '').trim();
  if (label !== '') return label;
  return (member.model ?? '').trim();
}

export function waitingOnSummary(team: Team | null | undefined): string | undefined {
  const working = (team?.members ?? []).filter((m) => m.state === 'working');
  if (working.length === 0) return undefined;
  if (working.length === 1) {
    const w = working[0]!;
    const model = memberModelName(w);
    return model ? `${w.name} (${model})` : w.name;
  }
  const ordered = sortMembers(working);
  const shown = ordered.slice(0, 2).map((m) => m.name);
  const extra = ordered.length > 2 ? `, +${ordered.length - 2}` : '';
  return `${ordered.length} ${agentsWord(ordered.length)} (${shown.join(', ')}${extra})`;
}

export function shortModel(member: TeamMember): string {
  const label = (member.modelLabel ?? '').replace(/\s*\([^)]*\)/g, '').trim();
  if (label !== '') {
    const words = label.split(/\s+/).filter((w) => /[a-z]/i.test(w));
    return words[words.length - 1] ?? label;
  }
  return member.model ?? '';
}

export function tokensCell(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

export function stillWorking(member: TeamMember, run: { readonly live: boolean; readonly startedAt: number | null }): boolean {
  if (member.state !== 'working' || !run.live) return false;
  const acted = member.lastEventAt ?? member.startedAt;
  if (acted === null || run.startedAt === null || acted >= run.startedAt) return true;
  return typeof member.wokeAt === 'number' && Number.isFinite(member.wokeAt) && member.wokeAt >= run.startedAt;
}

export function settleTeam(team: Team, run: { readonly live: boolean; readonly startedAt: number | null }): Team {
  const stops = (m: TeamMember): boolean => m.state === 'working' && !stillWorking(m, run);
  if (!team.members.some(stops)) return team;
  return { ...team, members: team.members.map((m): TeamMember => (stops(m) ? { ...m, state: 'stopped' } : m)) };
}

const MEMBER_FILE_MAX = 100;

function fnv1a(text: string): string {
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
export function memberFileName(memberId: string): string {
  const safe = memberId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_') || '_';
  const ext = '.json';
  if (safe.length + ext.length <= MEMBER_FILE_MAX) return `${safe}${ext}`;
  const hash = fnv1a(memberId);
  return `${safe.slice(0, MEMBER_FILE_MAX - ext.length - hash.length - 1)}-${hash}${ext}`;
}
