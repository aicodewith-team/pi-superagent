/**
 * delivery.ts — 子代理报告的安全投递 + 落盘 outbox + 重放补偿。
 *
 * 2026-12-31 根治「A JavaScript error occurred in the main process: This extension ctx is
 * stale after session replacement or reload」连续弹窗：
 *
 * 根因链（实证 + 上游 issue）：
 *   - 子代理每次里程碑/最终回报都调 pi.sendMessage；pi 是扩展工厂捕获的句柄，
 *     会话替换/重载/compaction 后 runtime 被 invalidate，staleMessage ??= 永不清除
 *     （earendil-works/pi#7154），此后每次 sendMessage 同步 throw，进程内无法恢复。
 *   - 旧 deliver 没有 try/catch，异常沿 Socket onData → uncaughtException，
 *     Electron 主进程每个异常弹一个对话框；N 个子代理 × M 次回报 = 连续弹窗。
 *   - finish() 里 deliver 位于 pump() 之前，抛错还会跳过后续子代理的调度。
 *
 * 汲收：nicobailon/pi-subagents#122（stale ctx 修复）与本机 pi-subagents v0.69.0
 * native-supervisor-channel.ts:745「sendMessage 失败不得丢消息、不得中断循环」——
 * 消息先落盘、展示通道失败仅降级。本模块把同一模式应用到 pi-superagent：
 *   1) deliver 全包 try/catch：任何投递错误（含 stale）不再外抛；
 *   2) 失败报告追加 outbox.jsonl（at/id/wake/text/error），数据不丢；
 *   3) replayOutbox() 供 before_agent_start 钩子把积压报告以持久化 custom message
 *      补投主会话（事件 ctx 始终是新鲜的，该通道经 15-pi-memory 实证在 stale 后可用）；
 *      条目先归档 outbox-replayed.jsonl 再清空待投文件，重复重放不会发生、原文可溯。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface OutboxEntry {
  id: string;
  at: string;
  wake: boolean;
  text: string;
  error: string;
}

export interface SafeDeliver {
  (text: string, opts: { wake: boolean; id: string }): void;
}

export interface SafeDeliverOptions {
  /** 惰性解析 outbox 目录（通常为 <cwd>/.pi/subagents），避免捕获过期 ctx。 */
  baseDir: () => string;
  /** 真实投递动作（内部调 pi.sendMessage）；允许它抛错，由本模块兜底。 */
  send: (text: string, wake: boolean) => void;
  /** 可选错误观测（默认 console.error），不得抛错。 */
  onError?: (error: unknown) => void;
}

export const OUTBOX_FILE = "outbox.jsonl";
export const OUTBOX_REPLAYED_FILE = "outbox-replayed.jsonl";

function safeError(error: unknown, onError?: (e: unknown) => void): void {
  try { (onError ?? console.error)(error); } catch { /* 观测通道也不许炸 */ }
}

/** 把一条报告追加到 outbox；任何磁盘错误都只记录不外抛。 */
export function appendOutbox(baseDir: string, entry: OutboxEntry): void {
  try {
    mkdirSync(baseDir, { recursive: true });
    appendFileSync(join(baseDir, OUTBOX_FILE), JSON.stringify(entry) + "\n", "utf8");
  } catch (e) {
    safeError(e);
  }
}

/**
 * 构造安全 deliver：send 成功则结束；send 抛错（含 stale ctx）→ 落盘 outbox，
 * 不向调用方抛异常，保证 manager 的 finish()/pump()/onData 循环不被打断。
 */
export function createSafeDeliver(opts: SafeDeliverOptions): SafeDeliver {
  return (text, { wake, id }) => {
    try {
      opts.send(text, wake);
    } catch (error) {
      safeError(error, opts.onError);
      let dir = "";
      try { dir = opts.baseDir(); } catch (e) { safeError(e, opts.onError); }
      if (!dir) return;
      appendOutbox(dir, {
        id,
        at: new Date().toISOString(),
        wake,
        text,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

/** 当前待投条目数（文件缺失/不可读一律视为 0，不抛错）。 */
export function pendingOutboxCount(baseDir: string): number {
  try {
    const f = join(baseDir, OUTBOX_FILE);
    if (!existsSync(f)) return 0;
    return readFileSync(f, "utf8").split(/\r?\n/).filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

/**
 * 取出全部待投报告用于重放：原文先归档到 outbox-replayed.jsonl，再清空 outbox.jsonl。
 * 返回 null 表示没有待投内容。调用方负责把 text 注入主会话（before_agent_start 的
 * custom message 通道）；即使注入失败，原文仍保存在归档与子代理 result.md 中。
 */
export function replayOutbox(baseDir: string): { text: string; count: number; wake: boolean } | null {
  try {
    const f = join(baseDir, OUTBOX_FILE);
    if (!existsSync(f)) return null;
    const lines = readFileSync(f, "utf8").split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return null;
    const entries: OutboxEntry[] = [];
    for (const line of lines) {
      try { entries.push(JSON.parse(line) as OutboxEntry); } catch { /* 坏行不阻塞其他报告 */ }
    }
    if (!entries.length) return null;
    appendFileSync(join(baseDir, OUTBOX_REPLAYED_FILE), lines.join("\n") + "\n", "utf8");
    writeFileSync(f, "", "utf8");
    const header = `[subagent replay] ${entries.length} 条子代理报告在会话替换/压缩期间未能实时投递（stale ctx），现补投如下：`;
    return {
      text: header + "\n\n" + entries.map((e) => e.text).join("\n\n"),
      count: entries.length,
      wake: entries.some((e) => e.wake),
    };
  } catch (e) {
    safeError(e);
    return null;
  }
}

/** 测试/维护用：清空待投文件（不归档）。 */
export function clearOutbox(baseDir: string): void {
  try { writeFileSync(join(baseDir, OUTBOX_FILE), "", "utf8"); } catch { /* ignore */ }
}
