export declare function canonicalPath(p: string): string;
export declare function normalizeCanonicalPath(p: string): string;
export declare function sameWorkspacePath(a: unknown, b: unknown): boolean;
export declare function isSystemWriteBlockedNormalized(target: string): string | null;
export declare function checkWorkspaceChoice(
  dir: string,
): { ok: true; root: string } | { ok: false; error: string };
