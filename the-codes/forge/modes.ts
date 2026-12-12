/**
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
export const MODES = ['implement', 'review', 'moderate', 'verify'] as const;
export type Mode = (typeof MODES)[number];

export interface ModePreset {
  readonly description: string;
  /** The mode's line in the worker brief (forge/brief.ts). */
  readonly guidance: string;
  /** Run read-only where the provider can enforce it. */
  readonly readOnly: boolean;
  /** True when the mode normally runs shell commands (preflight uses this). */
  readonly runsCommands: boolean;
}

export const MODE_PRESETS: Readonly<Record<Mode, ModePreset>> = Object.freeze({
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
export const STAGE_PROMPTS: Readonly<Record<'review' | 'moderate', string>> = Object.freeze({
  review: 'Review the implementation and its supplied artifacts. Report defects with evidence.',
  moderate: 'Probe the implementation and reviewer findings against the original task. Report unresolved defects with evidence.',
});

export function isMode(value: string): value is Mode {
  return (MODES as readonly string[]).includes(value);
}

/** A display name is not permission to edit. Only built-in names imply a mode. */
export function stageMode(stage: { name: string; role?: string | undefined }): Mode {
  const role = stage.role ?? stage.name;
  if (isMode(role)) return role;
  throw new Error(`stage '${stage.name}' needs a role: ${MODES.join(', ')}.`);
}
