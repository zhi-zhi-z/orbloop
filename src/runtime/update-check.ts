// =============================================================================
// Background update check (v1.25.14).
//
// The old check ran on the startup path and awaited the network (up to 5s) and
// printed its line straight into the terminal — which could land inside a line
// the user was typing. Now: fire it off, forget it, and show the result only
// where an idle screen is already being drawn (the status bar) or in /status.
//
// `ORBLOOP_SKIP_UPDATE_CHECK=1` turns it off entirely (no request at all).
// =============================================================================

/** Latest GitHub release; the desktop app ships its own updater and skips this. */
export const RELEASES_URL = "https://api.github.com/repos/zhi-zhi-z/orbloop/releases/latest";

/** Opt-out switch: any value other than "1" keeps the check on. */
export function updateCheckEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env["ORBLOOP_SKIP_UPDATE_CHECK"] !== "1";
}

/** Numeric parts of a version, `v` prefix and any pre-release tail dropped. */
function numericParts(version: string): number[] {
  return version
    .replace(/^v/i, "")
    .split(/[.+-]/)
    .map((part) => Number.parseInt(part, 10))
    .filter((n) => Number.isFinite(n));
}

/** True when `latest` is a strictly newer release than `current`. */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = numericParts(latest);
  const b = numericParts(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

/** `tag_name` of a GitHub release payload; null when it is not a tag. */
export function parseLatestReleaseTag(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const tag = (payload as { tag_name?: unknown }).tag_name;
  return typeof tag === "string" && tag.trim() ? tag.trim() : null;
}

/**
 * Ask GitHub for the latest release and return its tag ONLY when it is newer
 * than `current`. Never throws for a network/HTTP problem — the caller runs
 * this in the background and an offline machine is not an error worth showing.
 */
export async function checkLatestRelease(
  current: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<string | null> {
  const resp = await fetchImpl(RELEASES_URL, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) return null;
  const tag = parseLatestReleaseTag(await resp.json());
  if (!tag) return null;
  return isNewerVersion(tag, current) ? tag : null;
}
