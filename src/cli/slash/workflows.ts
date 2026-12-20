// /resume, /recipe, dynamic workflow triggers and unknown-command suggestions.
import { unlinkSync } from "node:fs";
import { isAutoLearned } from "../../recipes/auto-learn.js";
import { saveRecipeFromTrace, writeRecipeTemplate } from "../../recipes/recipe-save.js";
import type { SlashContext } from "./context.js";

async function runWorkflow(wf: any, parsed: any, ctx: SlashContext, label: "Recipe" | "Workflow"): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  ln(`\n${A.m}${A.B}⟳${A.R} ${A.w}${label}: ${wf.definition.name}${A.R} ${A.D}(${wf.definition.steps.length} steps, ${wf.definition.type})${A.R}`);
  if (!state.services.workflowEngine) { ln(`  ${A.r}✕ Workflow engine not ready${A.R}`); return true; }
  const r = await state.services.workflowEngine.invoke(wf.definition, parsed);
  if (r.status === "paused") {
    const pausedAt = r.steps.findIndex((s: any) => s.status !== "completed");
    ln(`  ${A.y}⏸ Paused after step ${pausedAt < 0 ? r.steps.length : pausedAt}. Type: /resume ${r.instanceId} [feedback]${A.R}`);
  } else {
    ln(`  ${r.status === "completed" ? A.g + "✓" : A.r + "✗"}${A.R} ${A.D}${label} ${r.status}${A.R}\n`);
  }
  return true;
}

export async function handleWorkflows(parsed: any, ctx: SlashContext): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  if (parsed.command === "/resume" && parsed.args[0]) {
    // Interactive workflow resume takes priority over session resume
    const wfState = state.services.workflowEngine?.getState(parsed.args[0]);
    if (wfState) {
      if (wfState.status === "paused") {
        const feedback = parsed.args.slice(1).join(" ") || "continue";
        state.services.workflowEngine!.resume(wfState.instanceId, feedback);
        ln(`  ${A.g}✓ Resumed workflow ${wfState.instanceId}${A.R} ${A.D}(feedback: "${feedback.slice(0, 40)}")${A.R}`);
      } else {
        ln(`  ${A.y}Workflow ${wfState.instanceId} is ${wfState.status} — only paused workflows can resume${A.R}`);
      }
      return true;
    }
    ln(`  ${A.y}To resume, restart with: ouroboros resume ${parsed.args[0]}${A.R}`);
    return true;
  }
  if (parsed.command !== "/recipe") return false;
  const sub = parsed.args[0];
  if (sub === "list") {
    const wfs = state.services.workflowRegistry.listAll();
    if (wfs.length === 0) { ln(`  ${A.D}No recipes found. Try /recipe new to create a template.${A.R}`); return true; }
    ln(`  ${A.w}Recipes (${wfs.length}):${A.R}`);
    for (const w of wfs) {
      const auto = isAutoLearned(w) ? " 🧠" : "";
      ln(`  ${A.D}${w.definition.trigger.padEnd(18)} ${w.definition.description.slice(0, 60)}${auto}${A.R}${w.warnings.length ? ` ${A.y}⚠ ${w.warnings.length}${A.R}` : ""}`);
    }
    ln(`  ${A.D}🧠 = auto-learned from a task${A.R}`);
    return true;
  }
  if (sub === "run") {
    const trigger = parsed.args[1];
    const wf = state.services.workflowRegistry.getByTrigger(trigger ? trigger.startsWith("/") ? trigger : `/${trigger}` : "");
    if (!wf) { ln(`  ${A.r}✕ Recipe not found: ${trigger}${A.R}`); return true; }
    if (!state.services.workflowEngine) { ln(`  ${A.r}✕ Workflow engine not ready${A.R}`); return true; }
    ln(`\n${A.m}${A.B}⟳${A.R} ${A.w}Recipe: ${wf.definition.name}${A.R} ${A.D}(${wf.definition.steps.length} steps, ${wf.definition.type})${A.R}`);
    const rparsed = { command: wf.definition.trigger, args: parsed.args.slice(2), flags: parsed.flags, raw: parsed.raw };
    const r = await state.services.workflowEngine.invoke(wf.definition, rparsed as any);
    if (r.status === "paused") {
      const pausedAt = r.steps.findIndex((s: any) => s.status !== "completed");
      ln(`  ${A.y}⏸ Paused after step ${pausedAt < 0 ? r.steps.length : pausedAt}. Type: /resume ${r.instanceId} [feedback]${A.R}`);
    } else {
      ln(`  ${r.status === "completed" ? A.g + "✓" : A.r + "✗"}${A.R} ${A.D}Recipe ${r.status}${A.R}\n`);
    }
    return true;
  }
  if (sub === "save") {
    const name = parsed.args[1];
    if (!name) { ln(`  ${A.y}Usage: /recipe save <name> [--desc "description"]${A.R}`); return true; }
    const desc = (parsed.flags.desc as string) || "Saved from session trace";
    try {
      const path = saveRecipeFromTrace(state.conversationHistory, state.userInputs, name, desc);
      state.services.workflowRegistry.reload(process.cwd()); // P2: make it usable immediately
      ln(`  ${A.g}✓ Saved recipe: ${path}${A.R}`);
      ln(`  ${A.D}Loaded into the registry — /recipe run ${name} now works.${A.R}`);
    } catch (e: any) { ln(`  ${A.r}✕ Failed to save: ${e.message}${A.R}`); }
    return true;
  }
  if (sub === "forget") {
    const trigger = parsed.args[1];
    const wf = state.services.workflowRegistry.getByTrigger(trigger ? trigger.startsWith("/") ? trigger : `/${trigger}` : "");
    if (!wf) { ln(`  ${A.r}✕ Recipe not found: ${trigger}${A.R}`); return true; }
    try {
      unlinkSync(wf.path);
      state.services.workflowRegistry.reload(process.cwd());
      ln(`  ${A.g}✓ Forgot recipe: ${wf.definition.trigger}${A.R}`);
    } catch (e: any) { ln(`  ${A.r}✕ Failed to delete ${wf.path}: ${e.message}${A.R}`); }
    return true;
  }
  if (sub === "new") {
    try {
      const path = writeRecipeTemplate();
      ln(`  ${A.g}✓ Created template: ${path}${A.R}`);
      ln(`  ${A.D}Edit the YAML, then run /recipe list to load it.${A.R}`);
    } catch (e: any) { ln(`  ${A.r}✕ Failed: ${e.message}${A.R}`); }
    return true;
  }
  ln(`  ${A.y}Usage: /recipe [list | run <trigger> | save <name> [--desc ...] | forget <trigger> | new]${A.R}`);
  return true;
}

/** Dynamic workflow trigger (e.g. a learned recipe name) + unknown suggestion. */
export async function handleWorkflowFallback(parsed: any, ctx: SlashContext): Promise<boolean> {
  const { log: ln, A, state } = ctx;
  const wf = state.services.workflowRegistry.getByTrigger(parsed.command);
  if (wf) return runWorkflow(wf, parsed, ctx, "Workflow");
  const sug = state.services.workflowRegistry.suggestCorrection(parsed.command);
  ln(`  ${A.y}Unknown: ${parsed.command}${A.R}` + (sug ? ` Did you mean: ${sug}?` : "\n"));
  return true;
}
