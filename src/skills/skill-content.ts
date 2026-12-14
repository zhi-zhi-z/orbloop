// =============================================================================
// Skill content paging — a long SKILL.md must not be silently cut at the tool
// output cap. Short skills are returned whole; long ones are chunked with an
// explicit next offset the model can request on the next call.
// =============================================================================

export const SKILL_CHUNK_CHARS = 20_000;
/** Cap the tool layer allows for load_skill (other tools stay at 8k). */
export const SKILL_TOOL_MAX_OUTPUT = 30_000;

export interface SkillContentSlice {
  text: string;
  offset: number;
  total: number;
  nextOffset?: number;
}

export function sliceSkillContent(content: string, offset: number = 0, limit: number = SKILL_CHUNK_CHARS): SkillContentSlice {
  const total = content.length;
  const start = Math.max(0, Math.min(total, Math.floor(Number(offset) || 0)));
  const take = Math.max(1, Math.min(Math.floor(Number(limit) || SKILL_CHUNK_CHARS), SKILL_CHUNK_CHARS));
  const end = Math.min(total, start + take);
  const chunk = content.slice(start, end);
  const nextOffset = end < total ? end : undefined;
  let text = chunk;
  if (start > 0 || nextOffset !== undefined) {
    text = `[skill content ${start}-${end} of ${total}${nextOffset !== undefined ? `; next offset: ${nextOffset}` : ""}]\n` + chunk;
    if (nextOffset !== undefined) {
      text += `\n[... ${total - end} chars remain; call ouroboros:load_skill again with offset=${nextOffset} to continue ...]`;
    }
  }
  return { text, offset: start, total, nextOffset };
}
