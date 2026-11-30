/**
 * providers/claude-gate.ts — Claude models through Agent Smith are off unless the user turns them on.
 *
 * The host already runs Claude natively, so a Claude model reached through Agent Smith (provider
 * claude, or a Claude model served by agy, opencode or kimi) is refused and hidden from
 * list_capabilities. The user enables it with AGENT_SMITH_ALLOW_CLAUDE=1 in the environment that
 * starts the MCP server; there is no per-call override.
 */
import { providerNames } from './registry.ts';
import type { ModelCatalog } from './types.ts';

export const ALLOW_CLAUDE_ENV = 'AGENT_SMITH_ALLOW_CLAUDE';

export function claudeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ALLOW_CLAUDE_ENV] === '1';
}

/** Providers available under the current Claude policy, in canonical order. */
export function allowedProviders(env: NodeJS.ProcessEnv = process.env): string[] {
  return claudeAllowed(env) ? providerNames() : providerNames().filter((name) => name !== 'claude');
}

const CLAUDE_MODEL = /^(claude|sonnet|opus|haiku|fable)(\b|[-_.\d])/;

/** True for a Claude model id, bare (`claude-opus-5-5-high`, `sonnet`) or vendor-prefixed (`opencode/claude-sonnet-5-5`, `anthropic/x`, `amazon-bedrock/anthropic.claude-...`). */
export function isClaudeModel(model: string | null | undefined): boolean {
  if (model === undefined || model === null) return false;
  const id = model.trim().toLowerCase();
  return id.split(/[/.:]/).some((segment) => segment === 'anthropic' || CLAUDE_MODEL.test(segment));
}

/** True when this provider/model pair would run Claude. */
export function isClaudeTarget(provider: string, model: string | null | undefined): boolean {
  return provider === 'claude' || isClaudeModel(model);
}

/** Throws when the pair would run Claude and the user has not allowed it. */
export function assertClaudeAllowed(provider: string, model: string | null | undefined, env: NodeJS.ProcessEnv = process.env): void {
  if (claudeAllowed(env) || !isClaudeTarget(provider, model)) return;
  const what = provider === 'claude' ? 'provider claude' : `model "${model}" on ${provider}`;
  const next = provider === 'claude' ? 'Choose another provider.' : 'Choose a non-Claude model.';
  throw new Error(`${what} is not available: Claude models run natively here. ${next}`);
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
