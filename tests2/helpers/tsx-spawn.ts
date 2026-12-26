/**
 * 用本机 tsx **绝对路径** 起子进程 —— 不经过 npx。
 *
 * 为什么要有这个 helper：
 *   测试里原本写的是 spawn("npx", ["tsx", ...], { shell: true })。这条路有两个坑：
 *     1) npx 不在 PATH 时（本机 /usr/bin/bash 就找不到 npx），shell:true + 找不到命令
 *        → 子进程直接失败或挂住，用例一路跑到 20s/30s 超时才报错，看起来像「测试卡死」。
 *     2) shell:true 会引入一层 cmd/bash 解析，参数带引号就可能被改写，是注入面。
 *   本 helper 只做一件事：找到 node_modules/.bin 下真正存在的 tsx，用绝对路径 + 数组参数
 *   直接 spawn（**不开 shell**）。
 *
 * 找不到 tsx 时**快速失败**并给出人话原因，绝不静默降级成挂起。
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

/** 本文件的绝对路径（包里是 ESM，"__dirname" 不存在，必须自己算）。 */
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 仓库根目录（本文件在 tests/helpers/ 下）。 */
export const REPO_ROOT = path.resolve(HERE, "..", "..");

let cachedTsx: TsxInvocation | null | undefined;

/** 怎么启动 tsx：`cmd` + 前置参数（包内 `.mjs` 需要挂在 node 后面跑）。 */
export interface TsxInvocation {
  cmd: string;
  prefix: string[];
}

/**
 * 定位怎么启动 tsx。
 * Windows：直接 `process.execPath`（当前 node 的绝对路径）+ 包内 cli.mjs。
 *   —— 绝不走 .bin/tsx.cmd：那只是个壳，里面 CALL 的是 PATH 上的 `node`，PATH 里没有
 *      node 时它会以 "node 不是内部或外部命令" 静默退 1（本机踩过，用例全飘成超时）。
 * 非 Windows：.bin/tsx 有执行位就直接跑，否则同样挂到 node 上。
 */
export function resolveTsxInvocation(): TsxInvocation | null {
  if (cachedTsx !== undefined) return cachedTsx;

  const binDir = path.join(REPO_ROOT, "node_modules", ".bin");
  const exe = process.platform === "win32" ? ".cmd" : "";
  const shim = path.join(binDir, "tsx" + exe);
  const mjs = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const loader = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs");
  const preflight = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "preflight.cjs");

  // Preferred: invoke node with tsx's loader directly. The tsx CLI is itself a
  // wrapper that spawns a second node process for the real script. That extra
  // layer (a) leaves the real child orphaned when tests call child.kill(), and
  // (b) adds an extra c8 coverage worker per test file. Direct node + loader
  // keeps one process per test/engine child, so kill() and coverage are
  // deterministic. This is the same pair of flags the tsx CLI passes to its
  // child (see tsx 4.23.16 dist/cli.mjs).
  if (existsSync(loader) && existsSync(preflight)) {
    return (cachedTsx = {
      cmd: process.execPath,
      prefix: ["--require", preflight, "--import", pathToFileURL(loader).href, "--enable-source-maps"],
    });
  }

  if (process.platform === "win32") {
    if (existsSync(mjs)) return (cachedTsx = { cmd: process.execPath, prefix: [mjs] });
    if (existsSync(shim)) return (cachedTsx = { cmd: shim, prefix: [] });
    return (cachedTsx = null);
  }

  const canExec = (p: string): boolean => {
    try {
      const st = statSync(p);
      return st.isFile() && (st.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  };
  if (existsSync(shim) && canExec(shim)) return (cachedTsx = { cmd: shim, prefix: [] });
  if (existsSync(mjs)) return (cachedTsx = { cmd: process.execPath, prefix: [mjs] });
  if (existsSync(shim)) return (cachedTsx = { cmd: shim, prefix: [] });
  return (cachedTsx = null);
}

/** 怎么启动 tsx：`cmd` + 前置参数（`.mjs` 需要挂在 node 后面跑）。 */
export interface TsxInvocation {
  cmd: string;
  prefix: string[];
}

/** 对外暴露的字符串形式，仅用于日志/报错。 */
export function resolveTsx(): string | null {
  const inv = resolveTsxInvocation();
  return inv ? [inv.cmd, ...inv.prefix].join(" ") : null;
}

/** 起不了子进程时抛这个 —— 让用例立刻红，而不是等到超时。 */
export class TsxUnavailableError extends Error {
  constructor() {
    super(
      "找不到本机 tsx（node_modules/.bin/tsx）。请先 `npm install`，" +
        "或在能解析到 tsx 的目录里运行测试。",
    );
    this.name = "TsxUnavailableError";
  }
}

export interface TsxSpawnOptions extends Omit<SpawnOptions, "shell"> {
  /** 传给 tsx 的额外参数（放在脚本路径之前）。 */
  tsxArgs?: string[];
}

/**
 * 用本机 tsx 起一个子进程。args 的第一个是要跑的脚本。
 * ⚠️ 永远 shell:false —— 参数以数组直传，不经过任何 shell 解析。
 */
export function spawnTsx(args: string[], options: TsxSpawnOptions = {}): ChildProcess {
  const inv = resolveTsxInvocation();
  if (!inv) throw new TsxUnavailableError();
  const { tsxArgs = [], ...rest } = options;
  return spawn(inv.cmd, [...inv.prefix, ...tsxArgs, ...args], {
    ...rest,
    cwd: rest.cwd ?? REPO_ROOT,
    shell: false,
    windowsHide: true,
  });
}

export interface TsxRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * 跑一次 tsx，等它退出。默认带超时，避免任何情况下静默挂死。
 * 子进程正常退出（不论 exit code）都 resolve；超时/起不来才 reject。
 */
export function runTsx(
  args: string[],
  options: TsxSpawnOptions & { timeoutMs?: number } = {},
): Promise<TsxRunResult> {
  const { timeoutMs = 60_000, ...spawnOpts } = options;
  return new Promise<TsxRunResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnTsx(args, { stdio: ["ignore", "pipe", "pipe"], ...spawnOpts });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer | string) => (stdout += String(d)));
    child.stderr?.on("data", (d: Buffer | string) => (stderr += String(d)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`tsx 子进程 ${timeoutMs}ms 未退出（脚本：${args.join(" ")}）`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // "close" fires after stdio streams are drained; "exit" can arrive first
    // and truncate captured stdout/stderr on a busy machine.
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 跑一次 tsx，退出码非 0 就抛 —— 给「只需成功/失败」的用例用。 */
export async function runTsxOrThrow(
  args: string[],
  options: TsxSpawnOptions & { timeoutMs?: number } = {},
): Promise<TsxRunResult> {
  const r = await runTsx(args, options);
  if (r.code !== 0) {
    throw new Error(
      `tsx ${args.join(" ")} 退出码 ${r.code}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`,
    );
  }
  return r;
}
