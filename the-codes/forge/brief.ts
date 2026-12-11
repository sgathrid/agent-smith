/**
 * forge/brief.ts — the short brief prepended to every worker's prompt.
 *
 * A worker used to receive one line of mode framing and the caller's prompt. It
 * was told what to do but not who it was working for, where its boundary was,
 * why the work mattered, or which checks would judge it. This builds those
 * lines from data the service already holds, and nothing else: every line has
 * to earn its place in every job's prompt.
 *
 * PURE, so the service, the tests and the docs all see the same text.
 *
 * A resumed conversation already holds the brief, so a resume gets only the
 * context and checks lines, and only when the caller supplied them again.
 *
 * Pipeline stages omit the workspace line: forge/runner.ts `buildStagePrompt`
 * already names the source workspace and the output artifact, and two
 * descriptions of one boundary invite the worker to reconcile them.
 */
import type { ModePreset } from './modes.ts';

/** What the worker is told about a check. Execution lives in forge/checks.ts. */
export interface BriefCheck {
  readonly name: string;
  readonly command: string;
  readonly cwd?: string | undefined;
  /** False means reported but never gating (forge/checks.ts). Default true. */
  readonly blocking?: boolean | undefined;
}

export interface BriefInput {
  /** Job mode name (e.g. 'implement', 'review', 'moderate', 'verify'). */
  readonly mode?: string | undefined;
  /** Undefined for pipeline roles outside the closed mode set. */
  readonly preset?: ModePreset | undefined;
  readonly cwd: string;
  /** Why the work matters and who it is for, in the orchestrator's words. */
  readonly context?: string | undefined;
  readonly checks?: readonly BriefCheck[] | undefined;
  /** Paths already modified in the workspace before the worker started. */
  readonly dirtyFiles?: readonly string[] | undefined;
  /** Pipeline stages get their workspace and artifact lines from runner.ts. */
  readonly pipelineStage?: boolean | undefined;
  /** A resumed conversation has seen the brief already. */
  readonly resuming?: boolean | undefined;
}

const DIRTY_FILES_CAP = 20;

function workspaceLine(mode: string | undefined, cwd: string): string {
  if (mode === 'review' || mode === 'moderate') return `Workspace: ${cwd}.`;
  return `Workspace: ${cwd}. Make changes only inside it; edits elsewhere go unreviewed.`;
}

function dirtyFilesLine(dirtyFiles: readonly string[] | undefined): string | null {
  if (dirtyFiles === undefined || dirtyFiles.length === 0) return null;
  const shown = dirtyFiles.slice(0, DIRTY_FILES_CAP);
  const rest = dirtyFiles.length - shown.length;
  const list = rest > 0 ? `${shown.join(', ')}, and ${rest} more` : shown.join(', ');
  return `Already modified before you started; not yours, leave them unless the task says otherwise: ${list}`;
}

function checkLine(check: BriefCheck): string {
  const command = check.command.includes('`') ? check.command : `\`${check.command}\``;
  return `- ${check.name}: ${command}${check.cwd === undefined ? '' : ` (in ${check.cwd})`}`;
}

function checkLines(checks: readonly BriefCheck[], mode?: string): string[] {
  const gating = checks.filter((c) => c.blocking !== false);
  const advisory = checks.filter((c) => c.blocking === false);
  const nonImplement = mode === 'review' || mode === 'moderate' || mode === 'verify';
  const gatingHeader = nonImplement
    ? 'These run after you finish; report their result if you run them:'
    : 'These checks run automatically after you finish and decide acceptance:';
  // Only work that edits code iterates; a pipeline stage passes its role or name as the mode,
  // so a stage such as 'security-audit' is not told about tests for its changes.
  const skipSuiteNote = mode !== undefined && mode !== 'implement'
    ? []
    : ["Don't run the slow ones yourself; while iterating, run only the tests your change touches."];
  return [
    ...(gating.length === 0 ? [] : [gatingHeader, ...gating.map(checkLine)]),
    ...(advisory.length === 0
      ? []
      : ['These also run afterwards, for information only:', ...advisory.map(checkLine)]),
    ...skipSuiteNote,
  ];
}

/** The brief, or '' when there is nothing to add. Joined to the prompt with a blank line. */
export function buildBrief(input: BriefInput): string {
  const context = input.context?.trim();
  const contextLines = context ? [`Context: ${context}`] : [];
  const checks = input.checks?.length ? checkLines(input.checks, input.mode) : [];
  if (input.resuming === true) return [...contextLines, ...checks].join('\n');

  const dirtyLine = input.pipelineStage === true ? null : dirtyFilesLine(input.dirtyFiles);

  return [
    "You're a trusted worker for an orchestrating agent that will check your work and act on your report.",
    ...(input.pipelineStage === true ? [] : [workspaceLine(input.mode, input.cwd)]),
    ...(dirtyLine === null ? [] : [dirtyLine]),
    ...contextLines,
    ...checks,
    ...(input.preset === undefined ? [] : [input.preset.guidance]),
    'Start your report with `Status: DONE`, `Status: DONE_WITH_CONCERNS` or `Status: BLOCKED`. ' +
      "Only claim what you can point to (command output, file contents, a diff); say what you couldn't verify. " +
      'If the task conflicts with what you find, say so rather than guess.',
  ].join('\n');
}

const SLASH_COMMAND_RE = /^\s*(\/[A-Za-z0-9_:-]+)(?=\s|$)/;

export interface JoinOptions {
  /** The provider's CLI expands a slash command given as the prompt's first token. */
  readonly slashCommands: boolean;
  readonly isPath?: (token: string) => boolean;
}

/**
 * The text sent to a worker: the brief in front of the prompt, except that a
 * leading slash command stays first (when the provider expands one and the
 * token is not an existing path), so the brief becomes its argument text.
 */
export function joinBrief(brief: string, prompt: string, options: JoinOptions): string {
  if (brief === '') return prompt;
  const m = options.slashCommands ? SLASH_COMMAND_RE.exec(prompt) : null;
  if (m === null || options.isPath?.(m[1]!) === true) return `${brief}\n\n${prompt}`;
  const rest = prompt.slice(m[0].length).replace(/^\s+/, '');
  return `${m[1]} ${brief}${rest === '' ? '' : `\n\n${rest}`}`;
}

const SLASH_COMMAND_PROVIDERS: ReadonlySet<string> = new Set(['agy', 'claude']);

export function expandsSlashCommands(provider: string): boolean {
  return SLASH_COMMAND_PROVIDERS.has(provider);
}
