// =============================================================================
// Text view of a message's `content`.
//
// History content is either a plain string or a multimodal block array
// (`[{type:"text",...},{type:"image",...}]`). Anything that needs to measure,
// slice, or render it as text must flatten it first — treating the array as a
// string is what crashed the context note (charCodeAt on an object).
// =============================================================================

/** Flatten string / multimodal-block-array content into plain text. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        const b = block as { type?: string; text?: unknown };
        if (b.type === "image") parts.push("[图片]");
        else if (typeof b.text === "string") parts.push(b.text);
      }
    }
    return parts.join("\n");
  }
  return String(content);
}
