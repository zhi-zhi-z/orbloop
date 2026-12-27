// =============================================================================
// LLM Provider Factory — Creates providers from config
// =============================================================================

import type { OrbloopConfig } from "../types/config.js";
import type { LlmProvider } from "./provider.js";
import type { ThinkingMode } from "./types.js";
import { OpenAiProvider } from "./openai-provider.js"; // We'll create this next

/**
 * Resolve a `${ENV_VAR}` string to its actual value.
 */
function resolveEnvVar(value: string): string {
  return value.replace(/\$\{(\w+)\}/g, (_, name) => {
    return process.env[name] ?? "";
  });
}

/**
 * The one error that means "there is no provider that can authenticate".
 * Exported so the startup gate can recognise exactly this failure instead of
 * matching messages by hand (see isNoProviderError).
 */
export const NO_PROVIDER_MESSAGE =
  "No LLM providers configured. Set DEEPSEEK_API_KEY or configure providers in config.";

/** True only for the "no usable provider" failure thrown by resolveModel(). */
export function isNoProviderError(error: unknown): boolean {
  return error instanceof Error && error.message === NO_PROVIDER_MESSAGE;
}

/**
 * Create all LLM providers from config.
 *
 * An entry whose key does not resolve is NOT a usable provider: the OpenAI
 * client refuses to be constructed with an empty key ("Missing credentials"),
 * so keeping the entry would crash startup inside the constructor instead of
 * letting the missing-provider gate speak. Skip it and let the caller see an
 * empty map — and a map with a keyless legacy fallback is skipped the same way.
 */
export function createProviders(config: OrbloopConfig): Map<string, LlmProvider> {
  const providers = new Map<string, LlmProvider>();

  for (const pc of config.providers) {
    const apiKey = resolveEnvVar(pc.apiKey);
    if (!apiKey) continue;

    switch (pc.type) {
      case "openai":
      case "deepseek": {
        const provider = new OpenAiProvider({
          name: pc.name,
          apiKey,
          baseUrl: pc.baseUrl,
          models: pc.models,
        });
        providers.set(pc.name, provider);
        break;
      }
      case "anthropic":
        // Anthropic exposes an OpenAI-compatible endpoint — reuse OpenAiProvider.
        // Configure: type: anthropic + baseUrl: https://api.anthropic.com/v1
        providers.set(pc.name, new OpenAiProvider({
          name: pc.name,
          apiKey,
          baseUrl: pc.baseUrl,
          models: pc.models,
        }));
        break;
      default:
        // Unknown provider type, skip
        break;
    }
  }

  // Legacy: if no providers configured, auto-convert from model config.
  // Same usability rule as above: without a key there is nothing to call, so
  // the map stays empty and resolveModel() reports NO_PROVIDER_MESSAGE.
  if (providers.size === 0) {
    const apiKey = process.env[config.model.apiKeyEnv] ?? "";
    if (apiKey) {
      const legacyProvider = new OpenAiProvider({
        name: config.model.provider,
        apiKey,
        baseUrl: config.model.apiEndpoint,
        models: [config.model.model],
      });
      providers.set(config.model.provider, legacyProvider);
    }
  }

  return providers;
}

/**
 * Env vars referenced by configured providers whose key does not resolve.
 *
 * Used only to choose the right startup hint after resolveModel() finds no
 * usable provider: a configured `${OPENAI_API_KEY}`-style entry that is unset
 * is a missing-key case (and the hint should name that env var), while an
 * explicit `providers: []` with legacy keys present is a missing-provider
 * case. Empty/missing legacy fallback is classified by the caller.
 */
export function missingProviderKeyEnvs(config: OrbloopConfig): string[] {
  const missing = new Set<string>();
  for (const pc of config.providers) {
    if (resolveEnvVar(pc.apiKey)) continue;
    for (const m of String(pc.apiKey).matchAll(/\$\{(\w+)\}/g)) {
      if (!process.env[m[1]]) missing.add(m[1]);
    }
  }
  return [...missing];
}

/**
 * Resolve which model to use for a specific agent.
 * Checks modelOverrides first, falls back to defaults.
 */
export function resolveModel(
  config: OrbloopConfig,
  agentId: string,
  agentType: string,
): { provider: LlmProvider; model: string; temperature: number; maxTokens: number; contextWindow?: number; thinking: ThinkingMode } {
  const providers = createProviders(config);

  // Check overrides: first by agentId, then by type
  const override =
    config.modelOverrides[agentId] ??
    config.modelOverrides[agentType];

  if (override) {
    const provider = providers.get(override.provider);
    if (provider) {
      return {
        provider,
        model: override.model,
        temperature: override.temperature ?? 0.7,
        maxTokens: override.maxTokens ?? 8192,
        // Real context window: per-override wins, else the top-level model setting.
        contextWindow: override.contextWindow ?? config.model.contextWindow,
        thinking: override.thinking ?? config.model.thinking ?? "auto",
      };
    }
  }

  // Fallback to first available provider
  const firstProvider = providers.values().next().value as LlmProvider | undefined;
  if (!firstProvider) {
    throw new Error(NO_PROVIDER_MESSAGE);
  }

  return {
    provider: firstProvider,
    model: config.model.model,
    temperature: config.model.temperature,
    maxTokens: config.model.maxTokens,
    contextWindow: config.model.contextWindow,
    thinking: config.model.thinking ?? "auto",
  };
}
