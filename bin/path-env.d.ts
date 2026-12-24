export declare function normDir(p: string): string;
export declare function readAnyPath(env: NodeJS.ProcessEnv | Record<string, unknown> | undefined): string;
export declare function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv | Record<string, unknown>,
  opts?: { platform?: string; cwd?: string; sysRoot?: string },
): NodeJS.ProcessEnv;
