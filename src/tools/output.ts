// Tool output sanitization: strip binary garbage and bound text before it enters
// the model context. Pure; extracted from src/repl.ts.
import { SKILL_TOOL_MAX_OUTPUT } from "../skills/skill-content.js";

/** Normal tool-result context cap (load_skill has a larger, explicit cap). */
export const TOOL_OUTPUT_MAX_CHARS = 8000;

export function sanitizeToolOutput(output: string, fqn?: string): string {
  if (!output) return "";
  let clean = output.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
  const highByteCount = (clean.match(/[\x80-\xFF]/g) || []).length;
  if (clean.length > 0 && highByteCount / clean.length > 0.3) {
    return `[Binary content detected — ${output.length} bytes, not displayed]`;
  }
  const max = fqn?.endsWith(":load_skill") ? SKILL_TOOL_MAX_OUTPUT : TOOL_OUTPUT_MAX_CHARS;
  if (clean.length > max) {
    const head = Math.floor(max / 2);
    const tail = Math.floor(max / 4);
    clean = clean.slice(0, head) + `\n[... ${clean.length - max} chars truncated ...]\n` + clean.slice(-tail);
  }
  return clean;
}
