/**
 * providers/claude-gate.ts — Claude models through Agent Smith are off unless the user turns them on.
 *
 * The host already runs Claude natively, so a Claude model reached through Agent Smith (provider
 * claude, or a Claude model served by agy, opencode or kimi) is refused and hidden from
 * list_capabilities. The user enables it with AGENT_SMITH_ALLOW_CLAUDE=1 in the environment that
 * starts the MCP server; there is no per-call override.
 */
import { getHarnessDefaults } from './catalog.ts';
import { providerNames } from './registry.ts';
import type { ModelCatalog } from './types.ts';

export const ALLOW_CLAUDE_ENV = 'AGENT_SMITH_ALLOW_CLAUDE';

export function claudeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ALLOW_CLAUDE_ENV] === '1';
}

/** Harnesses offered under the current Claude policy, in canonical order. */
export function allowedProviders(env: NodeJS.ProcessEnv = process.env): string[] {
  return claudeAllowed(env) ? providerNames() : providerNames().filter((name) => name !== 'claude');
}

const CLAUDE_TOKEN = /(^|[^a-z])(claude|anthropic)([^a-z]|$)/;

/** True when the id names Claude or Anthropic anywhere (`claude-opus-5-5-high`, `opencode/claude-sonnet-5-5`, `bedrock/us.anthropic.x`). */
export function isClaudeModel(model: string | null | undefined): boolean {
  return typeof model === 'string' && CLAUDE_TOKEN.test(model.toLowerCase());
}

/** True when this provider/model pair would run Claude. */
export function isClaudeTarget(provider: string, model: string | null | undefined): boolean {
  return provider === 'claude' || isClaudeModel(model);
}

type DefaultsOf = (provider: string) => { model?: string };

/** Throws when the pair would run Claude and the user has not allowed it. An omitted or empty model means the harness default. */
export function assertClaudeAllowed(
  provider: string,
  model: string | null | undefined,
  defaultsOf: DefaultsOf = getHarnessDefaults,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (claudeAllowed(env)) return;
  const effective = model || defaultsOf(provider).model;
  if (!isClaudeTarget(provider, effective)) return;
  const what = provider === 'claude' ? 'provider claude' : `model "${effective}" on ${provider}`;
  throw new Error(`${what} is not available: Claude models run natively here.`);
}

/** The catalog without Claude models, or undefined for provider claude. A Claude default model is dropped. */
export function visibleCatalog(catalog: ModelCatalog, env: NodeJS.ProcessEnv = process.env): ModelCatalog | undefined {
  if (claudeAllowed(env)) return catalog;
  if (catalog.provider === 'claude') return undefined;
  const models = catalog.models.filter((m) => !isClaudeModel(m.id));
  if (models.length === catalog.models.length && !isClaudeModel(catalog.defaultModel)) return catalog;
  const { defaultModel, defaultEffort, ...rest } = catalog;
  const keepDefault = !isClaudeModel(defaultModel);
  return {
    ...rest,
    models,
    ...(keepDefault && defaultModel !== undefined ? { defaultModel } : {}),
    ...(keepDefault && defaultEffort !== undefined ? { defaultEffort } : {}),
    ...(keepDefault ? {} : { defaultSource: 'unknown' as const }),
  };
}

/** Aliases and role defaults without the ones that point at Claude. */
export function visibleAliases<A extends { name: string; provider: string; model?: string }, R extends Record<string, string | undefined>>(
  described: { aliases: A[]; roleDefaults: R },
  defaultsOf: DefaultsOf = getHarnessDefaults,
  env: NodeJS.ProcessEnv = process.env,
): { aliases: A[]; roleDefaults: Partial<R> } {
  if (claudeAllowed(env)) return described;
  const aliases = described.aliases.filter((a) => !isClaudeTarget(a.provider, a.model || defaultsOf(a.provider).model));
  const shown = new Set(aliases.map((a) => a.name));
  const roleDefaults = Object.fromEntries(Object.entries(described.roleDefaults).filter(([, name]) => name !== undefined && shown.has(name))) as Partial<R>;
  return { aliases, roleDefaults };
}
