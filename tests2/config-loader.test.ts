// =============================================================================
// Config loader — system → user → project → env precedence and deep merge.
//
// Run: npx tsx tests2/config-loader.test.ts
//
// All four layers are redirected into a throwaway temp tree:
//   system  → $PROGRAMDATA/ouroboros/config.yaml   (win32)
//   user    → $OUROBOROS_DATA_HOME/config.yaml
//   project → <projectDir>/.ouroboros/config.yaml
//   env     → OUROBOROS_* variables
// Nothing here reads or writes the real user data directory.
// =============================================================================

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import {
  loadConfig,
  getProjectConfigPath,
  getUserConfigPath,
} from "../src/config/loader.js";
import { isolatedProcessEnv } from "./helpers/isolated-env.js";

interface Layers {
  dataHome: string;
  programData: string;
  projectDir: string;
}

function isolated<T>(
  layers: Layers,
  env: Record<string, string | undefined>,
  fn: () => T,
): T {
  const snapshot: Record<string, string | undefined> = { ...process.env };
  // Reuse the repo's helper: strip host OUROBOROS_*/provider secrets, then point
  // the system + user layers at the temp tree.
  const clean = isolatedProcessEnv({
    OUROBOROS_DATA_HOME: layers.dataHome,
    PROGRAMDATA: layers.programData,
    ...env,
  });

  try {
    for (const key of Object.keys(process.env)) {
      if (!(key in clean)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(clean)) process.env[key] = value;
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(snapshot)) {
      if (value !== undefined) process.env[key] = value;
    }
  }
}

function writeYaml(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, yaml.dump(value), "utf8");
}

function systemConfigPath(programData: string): string {
  return process.platform === "win32"
    ? join(programData, "ouroboros", "config.yaml")
    : "/etc/ouroboros/config.yaml";
}

function userConfigPath(dataHome: string): string {
  return join(dataHome, "config.yaml");
}

function projectConfigPath(projectDir: string): string {
  return join(projectDir, ".ouroboros", "config.yaml");
}

function makeLayers(prefix: string): Layers & { cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const projectDir = join(root, "project");
  mkdirSync(projectDir, { recursive: true });
  return {
    dataHome: join(root, "data"),
    programData: join(root, "programdata"),
    projectDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// ---- Tests -----------------------------------------------------------------

test("falls back to built-in defaults when no layer provides anything", () => {
  const layers = makeLayers("ouro-cfg-defaults-");
  try {
    const cfg = isolated(layers, {}, () => loadConfig(layers.projectDir));

    assert.equal(cfg.version, 1);
    assert.equal(cfg.model.provider, "deepseek");
    assert.equal(cfg.model.model, "deepseek-v4-flash");
    assert.equal(cfg.model.temperature, 0.7);
    assert.equal(cfg.model.maxTokens, 8192);
    assert.equal(cfg.model.contextWindow, 131072);
    assert.equal(cfg.terminal.theme, "dark");
    assert.equal(cfg.terminal.colorLevel, "auto");
    assert.equal(cfg.terminal.animation, true);
    assert.equal(cfg.terminal.layout.showStatusBar, true);
    assert.equal(cfg.permissions.defaultMode, "ask");
    assert.equal(cfg.agents.defaultCoordinator, "coordinator");
    // Defaults are derived from the (isolated) data home.
    assert.equal(cfg.storage.sessionsDir, join(layers.dataHome, "sessions"));
  } finally {
    layers.cleanup();
  }
});

test(
  "merges system → user → project → env, later layers winning field by field",
  { skip: process.platform === "win32" ? false : "system layer path is /etc on this OS" },
  () => {
    const layers = makeLayers("ouro-cfg-precedence-");
    try {
      writeYaml(systemConfigPath(layers.programData), {
        model: { temperature: 0.11, maxTokens: 1111 },
        terminal: { theme: "light" },
        permissions: { defaultMode: "accept-edits" },
        providers: [
          {
            name: "system-provider",
            type: "openai",
            apiKey: "${SYSTEM_KEY}",
            baseUrl: "https://system.example",
            models: ["system-model"],
          },
        ],
      });
      writeYaml(userConfigPath(layers.dataHome), {
        model: { temperature: 0.22 },
        terminal: { colorLevel: 256 },
        providers: [
          {
            name: "user-provider",
            type: "openai",
            apiKey: "${USER_KEY}",
            baseUrl: "https://user.example",
            models: ["user-model"],
          },
        ],
      });
      writeYaml(projectConfigPath(layers.projectDir), {
        model: { temperature: 0.33 },
        terminal: { theme: "dark", animation: false },
      });

      const cfg = isolated(
        layers,
        { OUROBOROS_TEMPERATURE: "0.99", OUROBOROS_MAX_TOKENS: "9999" },
        () => loadConfig(layers.projectDir),
      );

      // env beats project beats user beats system beats default
      assert.equal(cfg.model.temperature, 0.99);
      assert.equal(cfg.model.maxTokens, 9999);
      // project beats system for theme; user's colorLevel survives untouched
      assert.equal(cfg.terminal.theme, "dark");
      assert.equal(cfg.terminal.colorLevel, 256);
      assert.equal(cfg.terminal.animation, false);
      // system-only field survives because no higher layer overrides it
      assert.equal(cfg.permissions.defaultMode, "accept-edits");
      // deep merge keeps default siblings that no layer touched
      assert.equal(cfg.model.model, "deepseek-v4-flash");
      assert.equal(cfg.model.apiEndpoint, "https://api.deepseek.com");
      assert.equal(cfg.terminal.layout.showStatusBar, true);
      assert.equal(cfg.terminal.layout.statusBarPosition, "top");
      // arrays are replaced wholesale, not merged element-wise
      assert.equal(cfg.providers.length, 1);
      assert.equal(cfg.providers[0].name, "user-provider");
      assert.deepEqual(cfg.providers[0].models, ["user-model"]);
    } finally {
      layers.cleanup();
    }
  },
);

test("env layer parses valid numeric, boolean and enum values", () => {
  const layers = makeLayers("ouro-cfg-env-valid-");
  try {
    const cfg = isolated(
      layers,
      {
        OUROBOROS_MODEL: "env-model",
        OUROBOROS_PROVIDER: "env-provider",
        OUROBOROS_MAX_TOKENS: "1234",
        OUROBOROS_CONTEXT_WINDOW: "56789",
        OUROBOROS_TEMPERATURE: "0.42",
        OUROBOROS_API_ENDPOINT: "https://env.example",
        OUROBOROS_API_KEY_ENV: "ENV_SECRET",
        OUROBOROS_PERMISSION_MODE: "bypass",
        OUROBOROS_THEME: "light",
        OUROBOROS_COLOR_LEVEL: "truecolor",
        OUROBOROS_ANIMATION: "false",
      },
      () => loadConfig(layers.projectDir),
    );

    assert.equal(cfg.model.model, "env-model");
    assert.equal(cfg.model.provider, "env-provider");
    assert.equal(cfg.model.maxTokens, 1234);
    assert.equal(cfg.model.contextWindow, 56789);
    assert.equal(cfg.model.temperature, 0.42);
    assert.equal(cfg.model.apiEndpoint, "https://env.example");
    assert.equal(cfg.model.apiKeyEnv, "ENV_SECRET");
    assert.equal(cfg.permissions.defaultMode, "bypass");
    assert.equal(cfg.terminal.theme, "light");
    assert.equal(cfg.terminal.colorLevel, "truecolor");
    assert.equal(cfg.terminal.animation, false);
  } finally {
    layers.cleanup();
  }
});

test("env layer maps colorLevel and animation aliases", () => {
  const layers = makeLayers("ouro-cfg-env-aliases-");
  try {
    const colorCases: Array<[string, 16 | 256 | "truecolor"]> = [
      ["16", 16],
      ["256", 256],
      ["truecolor", "truecolor"],
    ];
    for (const [raw, expected] of colorCases) {
      const cfg = isolated(layers, { OUROBOROS_COLOR_LEVEL: raw }, () => loadConfig(layers.projectDir));
      assert.equal(cfg.terminal.colorLevel, expected, `colorLevel=${raw}`);
    }

    const animCases: Array<[string, boolean]> = [
      ["0", false],
      ["false", false],
      ["1", true],
      ["true", true],
    ];
    for (const [raw, expected] of animCases) {
      const cfg = isolated(layers, { OUROBOROS_ANIMATION: raw }, () => loadConfig(layers.projectDir));
      assert.equal(cfg.terminal.animation, expected, `animation=${raw}`);
    }
  } finally {
    layers.cleanup();
  }
});

test("env layer ignores invalid enum/boolean values instead of corrupting config", () => {
  const layers = makeLayers("ouro-cfg-env-invalid-");
  try {
    const cfg = isolated(
      layers,
      {
        OUROBOROS_THEME: "purple",
        OUROBOROS_COLOR_LEVEL: "42",
        OUROBOROS_PERMISSION_MODE: "root",
        OUROBOROS_ANIMATION: "maybe",
      },
      () => loadConfig(layers.projectDir),
    );

    assert.equal(cfg.terminal.theme, "dark");
    assert.equal(cfg.terminal.colorLevel, "auto");
    assert.equal(cfg.terminal.animation, true);
    assert.equal(cfg.permissions.defaultMode, "ask");
  } finally {
    layers.cleanup();
  }
});

test("project layer is loaded from projectDir, and the path helpers agree", () => {
  const layers = makeLayers("ouro-cfg-project-");
  try {
    writeYaml(projectConfigPath(layers.projectDir), { model: { temperature: 0.42 } });

    const { cfg, projectPath, userPath } = isolated(layers, {}, () => ({
      cfg: loadConfig(layers.projectDir),
      projectPath: getProjectConfigPath(layers.projectDir),
      userPath: getUserConfigPath(),
    }));
    assert.equal(cfg.model.temperature, 0.42);

    assert.equal(projectPath, projectConfigPath(layers.projectDir));
    assert.equal(userPath, userConfigPath(layers.dataHome));
  } finally {
    layers.cleanup();
  }
});

test("without an explicit projectDir, the project layer is cwd/.ouroboros/config.yaml", () => {
  const layers = makeLayers("ouro-cfg-cwd-");
  const previousCwd = process.cwd();
  try {
    writeYaml(projectConfigPath(layers.projectDir), { model: { temperature: 0.55 } });

    const cfg = isolated(layers, {}, () => {
      process.chdir(layers.projectDir);
      try {
        return loadConfig();
      } finally {
        process.chdir(previousCwd);
      }
    });

    assert.equal(cfg.model.temperature, 0.55);
  } finally {
    process.chdir(previousCwd);
    layers.cleanup();
  }
});

test("a malformed YAML layer is skipped with a warning, keeping lower layers", () => {
  const layers = makeLayers("ouro-cfg-malformed-");
  try {
    writeYaml(userConfigPath(layers.dataHome), { model: { temperature: 0.66 } });
    mkdirSync(dirname(projectConfigPath(layers.projectDir)), { recursive: true });
    writeFileSync(projectConfigPath(layers.projectDir), "model: [unclosed\n", "utf8");

    const originalWrite = process.stderr.write;
    let warnings = "";
    let cfg: ReturnType<typeof loadConfig>;
    try {
      process.stderr.write = ((chunk: unknown) => {
        warnings += String(chunk);
        return true;
      }) as typeof process.stderr.write;
      cfg = isolated(layers, {}, () => loadConfig(layers.projectDir));
    } finally {
      process.stderr.write = originalWrite;
    }

    // Broken project layer was ignored; the user layer still applies.
    assert.equal(cfg.model.temperature, 0.66);
    assert.match(warnings, /failed to load/);
    assert.match(warnings, /config\.yaml/);
  } finally {
    layers.cleanup();
  }
});
