// =============================================================================
// Provider factory (1.25.10): what "usable provider" means.
//
// Before this release the factory fabricated a provider even when its key did
// not resolve, so the OpenAI client threw "Missing credentials" inside the
// constructor (an English crash at startup) and the missing-provider gate could
// never be reached. Now an entry without a usable key is skipped — including the
// legacy fallback — so the factory reports "no provider" itself and the gate in
// repl.ts owns the wording.
//
// These tests pin both halves: no key → no provider (and isNoProviderError
// recognises exactly that failure); key present → the same provider as before.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";

import { getDefaults } from "../src/config/defaults.js";
import {
  NO_PROVIDER_MESSAGE,
  createProviders,
  isNoProviderError,
  missingProviderKeyEnvs,
  resolveModel,
} from "../src/llm/factory.js";

const KEY_ENV = "ORBLOOP_TEST_PROVIDER_KEY_XYZ";

function withoutKeyEnv<T>(fn: () => T): T {
  const saved = process.env[KEY_ENV];
  delete process.env[KEY_ENV];
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = saved;
  }
}

function withKeyEnv<T>(fn: () => T): T {
  const saved = process.env[KEY_ENV];
  process.env[KEY_ENV] = "sk-test-provider-factory-not-a-real-key";
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = saved;
  }
}

/** Defaults, but only one provider whose key comes from KEY_ENV. */
function configWithOneEntry(apiKey: string) {
  const cfg = getDefaults();
  cfg.providers = [{
    name: "test-provider",
    type: "openai",
    apiKey,
    baseUrl: "https://example.invalid/v1",
    models: ["test-model"],
  }];
  cfg.modelOverrides = {};
  cfg.model = { ...cfg.model, apiKeyEnv: KEY_ENV };
  return cfg;
}

test("a provider whose ${ENV} key does not resolve is not created", () => {
  withoutKeyEnv(() => {
    const cfg = configWithOneEntry(`\${${KEY_ENV}}`);
    assert.equal(createProviders(cfg).size, 0, "no key → no provider (no constructor crash)");
    assert.throws(
      () => resolveModel(cfg, "builtin:coordinator", "Coordinator"),
      (err: unknown) => {
        assert.ok(isNoProviderError(err), "the thrown error is the recognised no-provider failure");
        assert.equal((err as Error).message, NO_PROVIDER_MESSAGE);
        return true;
      },
    );
  });
});

test("a provider with a resolved key is created and resolved as before", () => {
  withKeyEnv(() => {
    const cfg = configWithOneEntry(`\${${KEY_ENV}}`);
    assert.equal(createProviders(cfg).size, 1);
    const resolved = resolveModel(cfg, "builtin:coordinator", "Coordinator");
    assert.equal(resolved.provider.name, "test-provider");
    assert.equal(resolved.model, cfg.model.model);
  });
});

test("missingProviderKeyEnvs names unset provider key envs, and only those", () => {
  withoutKeyEnv(() => {
    assert.deepEqual(missingProviderKeyEnvs(configWithOneEntry(`\${${KEY_ENV}}`)), [KEY_ENV]);
    assert.deepEqual(
      missingProviderKeyEnvs({ ...configWithOneEntry(`\${${KEY_ENV}}`), providers: [] }),
      [],
      "explicit providers: [] is a provider-config case, not a missing-key case",
    );
    assert.deepEqual(
      missingProviderKeyEnvs(configWithOneEntry("sk-literal-not-from-env")),
      [],
      "a literal key is not a missing env var",
    );
  });
  withKeyEnv(() => {
    assert.deepEqual(missingProviderKeyEnvs(configWithOneEntry(`\${${KEY_ENV}}`)), []);
  });
});

test("legacy fallback: providers: [] boots on the model block's key", () => {
  withKeyEnv(() => {
    const cfg = getDefaults();
    cfg.providers = [];
    cfg.model = { ...cfg.model, apiKeyEnv: KEY_ENV, provider: "legacy-provider", model: "legacy-model" };
    cfg.modelOverrides = {};
    const providers = createProviders(cfg);
    assert.equal(providers.size, 1, "the legacy branch still converts the model block");
    assert.equal(resolveModel(cfg, "worker", "Worker").provider.name, "legacy-provider");
  });
});

test("legacy fallback without a key is not fabricated: that is the unreachable-turned-reachable case", () => {
  withoutKeyEnv(() => {
    const cfg = getDefaults();
    cfg.providers = [];
    cfg.model = { ...cfg.model, apiKeyEnv: KEY_ENV };
    cfg.modelOverrides = {};
    assert.equal(createProviders(cfg).size, 0, "a keyless legacy provider would only crash later");
    assert.throws(() => resolveModel(cfg, "worker", "Worker"), isNoProviderError);
  });
});

test("isNoProviderError claims only the no-provider failure", () => {
  assert.equal(isNoProviderError(new Error(NO_PROVIDER_MESSAGE)), true);
  assert.equal(isNoProviderError(new Error("401 Unauthorized")), false);
  assert.equal(isNoProviderError("No LLM providers configured."), false);
  assert.equal(isNoProviderError(undefined), false);
});
