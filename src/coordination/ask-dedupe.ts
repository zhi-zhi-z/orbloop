// =============================================================================
// Ask dedupe — a pure gate for the ask() loop.
// The original failure mode: agent A asks B, times out, immediately re-asks the
// same question; B answers both, A's inbox fills with duplicate replies.
// =============================================================================

export function askKey(target: string, question: string): string {
  return `${String(target).trim()}\u0000${String(question).trim().slice(0, 500)}`;
}

export function shouldSuppressAsk(seenAt: number | undefined, now: number, windowMs: number = 120_000): boolean {
  return typeof seenAt === "number" && now - seenAt < windowMs;
}
