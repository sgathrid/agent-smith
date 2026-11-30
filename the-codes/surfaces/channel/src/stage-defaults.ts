/** Default providers and the default implement/review/moderate pipeline, chosen from what is installed. */
import { STAGE_PROMPTS } from '../../../forge/modes.ts';
import { getCatalogs } from '../../../providers/catalog.ts';
import { resolveRequest, type ModelConfig } from '../../../providers/aliases.ts';
import type { ModelCatalog } from '../../../providers/types.ts';
import { allowedProviders, claudeAllowed, isClaudeTarget, visibleCatalog } from '../../../providers/claude-gate.ts';
import type { Effort, PipelineSpec, Stage } from '../../../pipeline/types.ts';

export type CatalogSource = () => Promise<ModelCatalog[]>;
export interface CatalogDiscovery {
  readonly catalogs: ModelCatalog[];
  readonly error?: string;
}
export async function discoverCatalogs(ctx: { catalogs?: CatalogSource }, refresh = false): Promise<CatalogDiscovery> {
  try {
    const catalogs = await (ctx.catalogs ?? (() => getCatalogs({ refresh })))();
    const failedAll = catalogs.length === 1 && catalogs[0]?.provider === '*' ? catalogs[0] : undefined;
    if (failedAll) return { catalogs: [], error: failedAll.error ?? 'provider discovery failed' };
    return { catalogs: catalogs.flatMap(c => visibleCatalog(c) ?? []) };
  } catch (err) {
    return { catalogs: [], error: err instanceof Error ? err.message : String(err) };
  }
}
export async function installedCatalogs(ctx: { catalogs?: CatalogSource }, refresh = false): Promise<ModelCatalog[]> {
  return (await discoverCatalogs(ctx, refresh)).catalogs;
}
export function catalogFailureText(catalogs: readonly ModelCatalog[]): string | undefined {
  const failures = catalogs
    .filter(c => c.probeFailed === true)
    .map(c => `${c.provider}: ${c.error ?? 'availability probe failed'}`);
  return failures.length > 0 ? failures.join('; ') : undefined;
}
/** The provider to use when none is configured: the only installed one. Never a guess between several. */
export function defaultProvider(installed: readonly string[], onMany?: (list: string) => string, discoveryError?: string): string {
  if (installed.length === 0) {
    if (discoveryError !== undefined) {
      throw new Error(`Provider discovery failed (${discoveryError}).`);
    }
    throw new Error(`No coding agent installed: install one of ${allowedProviders().join(', ')}.`);
  }
  if (installed.length > 1) { const list = installed.join(', '); throw new Error(onMany ? onMany(list) : `provider is required: installed are ${list}.`); }
  return installed[0]!;
}
export interface MixedSpecInput {
  readonly name: string; readonly task: string; readonly workDir?: string;
  readonly concurrency?: number; readonly models?: Readonly<Partial<Record<string, string>>>;
  readonly efforts?: Readonly<Partial<Record<string, Effort>>>; readonly stages?: readonly Stage[]; readonly modelConfig?: ModelConfig;
}
function allowedRoleDefault(mode: string, modelConfig?: ModelConfig) {
  if (!modelConfig) return undefined;
  const rd = resolveRequest({ mode }, modelConfig);
  if (rd.source !== 'roleDefault' || !rd.provider) return undefined;
  return claudeAllowed() || !isClaudeTarget(rd.provider, rd.model) ? rd : undefined;
}

function buildDefaultStage(
  input: MixedSpecInput,
  name: string,
  extra: Partial<Stage>,
  usable: readonly ModelCatalog[],
  installed: readonly string[],
  effectiveError?: string,
): Stage {
  const rd = allowedRoleDefault(name, input.modelConfig);
  if (rd?.provider) {
    return { name, provider: rd.provider, model: input.models?.[name] ?? rd.model, effort: input.efforts?.[name] ?? rd.effort as Effort | undefined, role: name, routingPinned: true, ...extra } as Stage;
  }
  const provider = defaultProvider(installed, list => `pass stages with a provider each: installed are ${list}.`, effectiveError);
  const cat = usable.find(c => c.provider === provider);
  const cfg = cat?.defaultSource === 'harness-config';
  return {
    name, provider,
    model: input.models?.[provider] ?? input.models?.[name] ?? (cfg ? cat?.defaultModel : undefined),
    effort: input.efforts?.[name] ?? (cfg ? cat?.defaultEffort as Effort | undefined : undefined),
    role: name, routingPinned: true, ...extra,
  } as Stage;
}

/** Default implement/review/moderate pipeline from installed providers; explicit `stages` pass through unchanged. */
export async function defaultMixedPipeline(input: MixedSpecInput, catalogs?: CatalogSource): Promise<PipelineSpec> {
  if (input.stages) {
    const stages = input.modelConfig
      ? input.stages.map(st => { const r = resolveRequest({ provider: st.provider, model: st.model, effort: st.effort, mode: st.role ?? st.name }, input.modelConfig!); return { ...st, provider: r.provider ?? st.provider, model: r.model, effort: r.effort as Effort | undefined }; })
      : input.stages;
    return { name: input.name, stages, workDir: input.workDir, concurrency: input.concurrency };
  }
  const { catalogs: cats, error: discoveryError } = await discoverCatalogs({ catalogs });
  const usable = cats.filter(c => c.probeFailed !== true);
  const installed = usable.map(c => c.provider);
  const effectiveError = discoveryError ?? (usable.length === 0 ? catalogFailureText(cats) : undefined);
  const stages: Stage[] = [
    buildDefaultStage(input, 'implement', { prompt: input.task }, usable, installed, effectiveError),
    buildDefaultStage(input, 'review', { dependsOn: ['implement'], prompt: STAGE_PROMPTS.review }, usable, installed, effectiveError),
    buildDefaultStage(input, 'moderate', { dependsOn: ['implement', 'review'], prompt: STAGE_PROMPTS.moderate }, usable, installed, effectiveError),
  ];
  return { name: input.name, stages, workDir: input.workDir, concurrency: input.concurrency };
}
