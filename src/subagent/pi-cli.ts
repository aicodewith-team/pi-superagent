import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { SpawnFn } from "./types.ts";

// ---------------------------------------------------------------------------
// pi 可执行解析 (2026-12-31 根治)
// Open Cowork 把 @earendil-works/pi-coding-agent 打包在 app.asar 里，PATH 上没有 `pi`。
// 旧实现直接 spawn("pi", ...) → ENOENT：子进程从未存在，但 state 先被设成 running，
// 且没监听 child 的 "error"/"close" 事件 → 之后 subagent_message 的 RPC 永远等不到回包，
// 主会话被拖到 1800s 工具超时才 abort。这里按「显式覆盖 → Open Cowork 自带 asar CLI →
// dev checkout → npm 全局 → PATH」解析真正可执行的 pi。
// ---------------------------------------------------------------------------

export interface PiInvocation {
  command: string;
  prefixArgs: string[];
  env: NodeJS.ProcessEnv;
}

const PI_PKG = ["@earendil-works", "pi-coding-agent"];
const PI_CLI_REL = ["dist", "bundle", "cli.js"];

function fileExists(p: string | undefined | null): p is string {
  if (!p) return false;
  try { return existsSync(p); } catch { return false; }
}

function resourcesPath(): string | undefined {
  return (process as unknown as { resourcesPath?: string }).resourcesPath;
}

function isElectronRuntime(): boolean {
  return Boolean((process.versions as Record<string, string | undefined>).electron);
}

/** node used to run a plain cli.js file (outside asar). */
function resolveNodeRuntime(): { command: string; env: NodeJS.ProcessEnv } {
  const res = resourcesPath();
  if (res) {
    const candidates = process.platform === "win32"
      ? [join(res, "node", "node.exe")]
      : [join(res, "node", "bin", "node"), join(res, "node", "node")];
    const found = candidates.find((p) => fileExists(p));
    if (found) return { command: found, env: {} };
  }
  if (isElectronRuntime()) return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
  return { command: process.execPath, env: {} };
}

/**
 * 如何启动一个全新的 pi 会话。`requested` 是 manager 要的命令（通常是 "pi"）；其它值原样透传。
 * 显式覆盖（测试 / 自定义安装）：PI_SUBAGENT_PI_COMMAND（命令）或 PI_SUBAGENT_PI_CLI（cli.js 路径）。
 */
export function resolvePiInvocation(requested: string = "pi", env: NodeJS.ProcessEnv = process.env): PiInvocation {
  if (requested !== "pi") return { command: requested, prefixArgs: [], env: {} };
  const direct = env.PI_SUBAGENT_PI_COMMAND;
  if (direct) return { command: direct, prefixArgs: [], env: {} };

  const cliFromEnv = env.PI_SUBAGENT_PI_CLI;
  if (fileExists(cliFromEnv)) {
    const rt = resolveNodeRuntime();
    return { command: rt.command, prefixArgs: [cliFromEnv], env: rt.env };
  }

  // 1) 打包后的 Electron 应用 (Open Cowork)：app.asar 里的 CLI + ELECTRON_RUN_AS_NODE=1
  const res = resourcesPath();
  if (isElectronRuntime() && res) {
    const asarCli = join(res, "app.asar", "node_modules", ...PI_PKG, ...PI_CLI_REL);
    if (fileExists(asarCli)) {
      return { command: process.execPath, prefixArgs: [asarCli], env: { ELECTRON_RUN_AS_NODE: "1" } };
    }
  }

  // 2) Open Cowork 的源码目录：~/.open-cowork/node_modules/@earendil-works/pi-coding-agent/...
  const home = env.USERPROFILE || env.HOME || homedir();
  const devCli = join(home, ".open-cowork", "node_modules", ...PI_PKG, ...PI_CLI_REL);
  if (fileExists(devCli)) {
    const rt = resolveNodeRuntime();
    return { command: rt.command, prefixArgs: [devCli], env: rt.env };
  }

  // 3) 全局 npm 安装（Windows 的 APPDATA\npm 等）
  const npmRoots = [
    env.APPDATA ? join(env.APPDATA, "npm", "node_modules") : "",
    env.npm_config_prefix ? join(env.npm_config_prefix, "node_modules") : "",
    env.NPM_CONFIG_PREFIX ? join(env.NPM_CONFIG_PREFIX, "node_modules") : "",
  ].filter(Boolean);
  for (const root of npmRoots) {
    const cli = join(root, ...PI_PKG, ...PI_CLI_REL);
    if (fileExists(cli)) {
      const rt = resolveNodeRuntime();
      return { command: rt.command, prefixArgs: [cli], env: rt.env };
    }
  }

  // 4) 回退到 PATH 上的 pi（原行为）
  return { command: "pi", prefixArgs: [], env: {} };
}

export const defaultSpawn: SpawnFn = (cmd, args, o) => {
  const inv = resolvePiInvocation(cmd, o.env);
  return spawn(inv.command, [...inv.prefixArgs, ...args], {
    cwd: o.cwd,
    env: { ...o.env, ...inv.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
};
