// =============================================================================
// Total budget for memory-ish prompt sections (invariant I4).
//
// Users asked that history/memory injections never grow without bound, and that
// the summary must not turn into an essay. Whatever the input, the emitted text
// stays ≤ MEMORY_SECTION_BUDGET, and anything cut carries TRUNCATED_MARK — a
// silent drop is the worst kind of loss ("invisible damage").
// =============================================================================

/** Hard cap for all optional memory sections combined. */
export const MEMORY_SECTION_BUDGET = 2000;

/** Appended to any section that had to be cut. */
export const TRUNCATED_MARK = "\n…[已截断]";

export interface PromptSection {
  name: string;
  title?: string;
  text: string;
  priority?: number;
}

export interface PackedSection {
  name: string;
  truncated: boolean;
  /** true when there was not even room for the title — the whole section is gone. */
  dropped: boolean;
}

export interface PackedSections {
  text: string;
  used: number;
  kept: PackedSection[];
}

/**
 * Cap one section body to `max` characters. Under the limit → unchanged; over →
 * head + TRUNCATED_MARK. A limit smaller than the marker itself degrades to a
 * plain slice (never a marker longer than the budget).
 */
export function capSection(text: string, max: number): string {
  const s = text ?? "";
  if (max <= 0) return "";
  const markLen = TRUNCATED_MARK.length;
  if (max < markLen) return s.length <= max ? s : s.slice(0, max);
  if (max === markLen) return s.length <= max ? s : TRUNCATED_MARK;
  const room = max - markLen;
  return s.length <= room ? s : s.slice(0, room) + TRUNCATED_MARK;
}

/**
 * Pack sections into one bounded block. Higher priority occupies room first;
 * a section that cannot fit its title is dropped entirely (no empty heading),
 * and everything that had to be shortened carries the truncation mark.
 *
 * `reserved` is the size of injections this module does not own (e.g. the goal
 * anchor) — it is counted against the same total so the prompt cannot exceed it.
 */
export function packSections(
  sections: PromptSection[],
  opts: { budget?: number; reserved?: number } = {},
): PackedSections {
  const budget = opts.budget ?? MEMORY_SECTION_BUDGET;
  const reserved = Math.max(0, opts.reserved ?? 0);
  const kept: PackedSection[] = [];

  let text = "";
  let used = Math.min(reserved, budget);

  const sorted = [...sections].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
  for (const section of sorted) {
    const header = section.title ? `${section.title}\n` : "";
    const sep = text ? "\n" : "";
    const remaining = budget - used - sep.length;

    if (remaining <= header.length) {
      kept.push({ name: section.name, truncated: true, dropped: true });
      continue;
    }

    const full = header + (section.text ?? "");
    if (full.length <= remaining) {
      text += sep + full;
      used += sep.length + full.length;
      kept.push({ name: section.name, truncated: false, dropped: false });
      continue;
    }

    const bodyRoom = remaining - header.length;
    const body = capSection(section.text ?? "", bodyRoom);
    const piece = header + body;
    text += sep + piece;
    used += sep.length + piece.length;
    kept.push({ name: section.name, truncated: true, dropped: false });
  }

  return { text, used, kept };
}
