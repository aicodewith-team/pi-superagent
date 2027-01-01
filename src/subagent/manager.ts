import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ChildLike, Report, ReportStatus, SpawnFn, SpawnOptions, SubagentInfo } from "./types.ts";
import type { Exec } from "../types.ts";

export const REPORT_TOOL = "report_to_parent";

export interface Delivery {
  /** Short text for the main session. `wake` = start a main-agent turn if idle. */
  deliver(text: string, opts: { wake: boolean; id: string }): void;
  onChange?(): void;
}

export interface ManagerOptions {
  spawn: SpawnFn;
  exec?: Exec;
  piCommand?: string;
  extensionPath: string;    // this extension, loaded into every child
  baseDir: string;          // where logs + worktrees live
  maxConcurrent?: number;
  progressThrottleMs?: number;
  resultMaxChars?: number;
  /** How long one RPC command (`prompt` / `steer` / `get_last_assistant_text` / ...) may wait for its response. */
  commandTimeoutMs?: number;
  now?: () => number;
}

export function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n) + `\n…[truncated ${s.length - n} chars]`;
}

interface Pending {
  resolve: (data: any) => void;
  reject: (err: Error) => void;
}

interface Live {
  info: SubagentInfo;
  child?: ChildLike;
  buf: string;
  pending: Map<string, Pending>;
  seq: number;
  lastProgressAt: number;
  heldProgress?: Report;
  throttleTimer?: ReturnType<typeof setTimeout>;
  finished: boolean;
  /** 事件流捕获的最后一条 assistant 文本（RPC get_last_assistant_text 的兜底通道）。 */
  lastAssistantText?: string;
  /** 最后一条 assistant message_end 的 stopReason；"error" 表示模型调用失败（如 403）。 */
  lastAssistantStop?: string;
  /** stopReason="error" 时的 errorMessage（真实原因必须送达主会话，不得吞掉）。 */
  lastError?: string;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class SubagentManager {
  private subs = new Map<string, Live>();
  private queue: string[] = [];
  private n = 0;
  readonly max: number;
  private throttle: number;
  private resultMax: number;
  private commandTimeoutMs: number;
  private now: () => number;

  constructor(private o: ManagerOptions, private d: Delivery) {
    this.max = Math.max(1, o.maxConcurrent ?? 3);
    this.throttle = o.progressThrottleMs ?? 60_000;
    this.resultMax = o.resultMaxChars ?? 2000;
    this.commandTimeoutMs = Math.max(50, o.commandTimeoutMs ?? 30_000);
    this.now = o.now ?? Date.now;
  }

  list(): SubagentInfo[] { return [...this.subs.values()].map((l) => l.info); }
  get(id: string): SubagentInfo | undefined { return this.subs.get(id)?.info; }
  running(): number { return this.list().filter((i) => i.state === "running").length; }

  async spawn(opts: SpawnOptions): Promise<SubagentInfo> {
    const id = `sa${++this.n}`;
    const logDir = join(this.o.baseDir, id);
    mkdirSync(logDir, { recursive: true });
    const info: SubagentInfo = { id, label: opts.label ?? opts.task.slice(0, 40), task: opts.task, state: "queued", cwd: opts.cwd ?? this.o.baseDir, model: opts.model, reports: [], logDir, toolCalls: 0 };
    if (opts.isolate) {
      if (!this.o.exec) throw new Error("isolate requires git exec");
      const branch = `subagent/${id}-${Date.now().toString(36)}`;
      const wt = join(this.o.baseDir, "worktrees", id);
      const r = await this.o.exec("git", ["worktree", "add", "-b", branch, wt, "HEAD"], { cwd: info.cwd });
      if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`);
      Object.assign(info, { worktree: wt, branch, cwd: wt });
    }
    this.subs.set(id, { info, buf: "", pending: new Map(), seq: 0, lastProgressAt: 0, finished: false });
    this.queue.push(id);
    this.pump();
    return info;
  }

  private pump() {
    while (this.running() < this.max && this.queue.length) this.launch(this.queue.shift()!);
    this.d.onChange?.();
  }

  private log(l: Live, file: string, line: string) { try { appendFileSync(join(l.info.logDir, file), line + "\n"); } catch { /* ignore */ } }

  private launch(id: string) {
    const l = this.subs.get(id)!;
    if (l.info.state !== "queued") return;
    const args = ["--mode", "rpc", "--no-session", "-ne", "-e", this.o.extensionPath];
    if (l.info.model) args.push("--model", l.info.model);
    const env = { ...process.env, PI_SUBAGENT_ID: id, SUPERAGENT_WORKER: "1" };
    let child: ChildLike;
    try { child = this.o.spawn(this.o.piCommand ?? "pi", args, { cwd: l.info.cwd, env }); }
    catch (e) { return this.finish(l, "failed", undefined, `failed to start: ${errText(e)}`); }
    l.child = child;
    l.info.state = "running";
    l.info.startedAt = new Date(this.now()).toISOString();
    child.stdout?.on("data", (b) => this.onData(l, b.toString()));
    child.stderr?.on("data", (b) => this.log(l, "stderr.log", b.toString()));
    // A failed spawn (e.g. ENOENT because `pi` is missing) emits "error" + "close", never "exit".
    // Previously the state stayed "running" forever and every later RPC waited for a dead child.
    child.on("error", (err) => this.finish(l, "failed", undefined, `failed to start: ${errText(err)}`));
    child.on("exit", (code) => { if (!l.finished) this.finish(l, "failed", undefined, `pi exited (code ${code}) before finishing`); });
    child.on("close", (code) => { if (!l.finished) this.finish(l, "failed", undefined, `pi closed (code ${code}) before finishing`); });
    try { (child.stdin as any)?.on?.("error", () => { /* EPIPE after the child dies; finish() is driven by error/exit/close */ }); } catch { /* ignore */ }
    void this.send(l, { type: "prompt", message: l.info.task }).catch((e) => {
      if (!l.finished) this.finish(l, "failed", undefined, `prompt rejected: ${errText(e)}`);
    });
  }

  private send(l: Live, cmd: Record<string, unknown>): Promise<any> {
    const id = `c${++l.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!l.pending.delete(id)) return;
        reject(new Error(`subagent ${l.info.id} did not answer "${String(cmd.type)}" within ${this.commandTimeoutMs}ms`));
      }, this.commandTimeoutMs);
      l.pending.set(id, {
        resolve: (data) => { clearTimeout(timer); resolve(data); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        const stdin = l.child?.stdin;
        if (!stdin) throw new Error(`subagent ${l.info.id} has no stdin`);
        stdin.write(JSON.stringify({ id, ...cmd }) + "\n");
      } catch (e) {
        l.pending.delete(id);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private onData(l: Live, chunk: string) {
    l.buf += chunk;
    let i: number;
    while ((i = l.buf.indexOf("\n")) >= 0) {
      const line = l.buf.slice(0, i).trim(); l.buf = l.buf.slice(i + 1);
      if (!line) continue;
      let ev: any; try { ev = JSON.parse(line); } catch { this.log(l, "stderr.log", line); continue; }
      this.handle(l, ev);
    }
  }

  private handle(l: Live, ev: any) {
    if (ev.type !== "message_update") this.log(l, "events.jsonl", JSON.stringify(ev));
    if (ev.type === "response" && ev.id && l.pending.has(ev.id)) {
      const p = l.pending.get(ev.id)!;
      l.pending.delete(ev.id);
      if (ev.success === false) p.reject(new Error(String(ev.error ?? `${ev.command ?? "rpc"} failed`)));
      else p.resolve(ev.data);
      return;
    }
    if (ev.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(ev.method)) {
      l.child?.stdin?.write(JSON.stringify({ type: "extension_ui_response", id: ev.id, cancelled: true }) + "\n"); return;
    }
    if (ev.type === "tool_execution_start") {
      l.info.toolCalls++;
      this.log(l, "transcript.log", `[tool] ${ev.toolName} ${truncate(JSON.stringify(ev.args ?? {}), 300)}`);
      if (ev.toolName === REPORT_TOOL) this.onReport(l, ev.args ?? {});
      return;
    }
    if (ev.type === "message_end" && ev.message?.role === "assistant") {
      const m = ev.message;
      const text = (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
      if (text) { l.lastAssistantText = text; this.log(l, "transcript.log", `[assistant] ${text}`); }
      // 2027-01-01 根治「失败被误报为 done: (no final text)」：sa1/events.jsonl 实证——
      // 子代理模型调用失败（stop=error, content=[]，如 403 Request not allowed）时 pi 照常发
      // agent_settled，旧实现不检查 stopReason 就当 done 收尾，真实错误只留在 events.jsonl。
      l.lastAssistantStop = m.stopReason;
      if (m.stopReason === "error") {
        l.lastError = m.errorMessage ?? "unknown model error";
        this.log(l, "transcript.log", `[assistant-error] ${l.lastError}`);
      }
      return;
    }
    if (ev.type === "agent_settled") void this.onSettled(l, ev.aborted);
  }

  private onReport(l: Live, a: { status?: ReportStatus; summary?: string; question?: string }) {
    const r: Report = { status: a.status ?? "progress", summary: truncate(String(a.summary ?? ""), 500), question: a.question ? truncate(String(a.question), 500) : undefined, at: new Date(this.now()).toISOString() };
    l.info.reports.push(r);
    this.d.onChange?.();
    if (r.status === "progress") {
      const wait = l.lastProgressAt + this.throttle - this.now();
      if (wait > 0) {
        l.heldProgress = r; // coalesce: keep only the newest
        l.throttleTimer ??= setTimeout(() => { l.throttleTimer = undefined; if (l.heldProgress && !l.finished) this.emitProgress(l, l.heldProgress); }, wait);
        return;
      }
      return this.emitProgress(l, r);
    }
    // blocked/ready/failed/dropped: immediate, wakes the main agent
    const q = r.question ? `\nQuestion for you: ${r.question}` : "";
    this.d.deliver(`[subagent ${l.info.id} · ${l.info.label}] ${r.status}: ${r.summary}${q}`, { wake: r.status === "blocked", id: l.info.id });
  }

  private emitProgress(l: Live, r: Report) {
    l.heldProgress = undefined; l.lastProgressAt = this.now();
    this.d.deliver(`[subagent ${l.info.id} · ${l.info.label}] progress: ${r.summary}`, { wake: false, id: l.info.id });
  }

  private async onSettled(l: Live, aborted?: boolean) {
    if (l.finished) return;
    if (aborted && l.info.state === "stopped") return this.finish(l, "stopped");
    let rpcTimeout: ReturnType<typeof setTimeout> | undefined;
    let data: any;
    try {
      data = await Promise.race([
        // 错误与超时不再静默吞掉：写入事件日志，供 subagent_result 排查。
        this.send(l, { type: "get_last_assistant_text" }).catch((e) => {
          this.log(l, "events.jsonl", JSON.stringify({ type: "final_text_rpc_error", error: errText(e) }));
          return null;
        }),
        new Promise((r) => {
          rpcTimeout = setTimeout(() => {
            this.log(l, "events.jsonl", JSON.stringify({ type: "final_text_rpc_timeout", timeoutMs: 10_000 }));
            r(null);
          }, 10_000);
        }),
      ]);
    } finally {
      // RPC 已回包/报错时取消计时器，避免 10s 后补记一条并不存在的假超时。
      if (rpcTimeout) clearTimeout(rpcTimeout);
    }
    // 双通道：RPC 文本优先，事件流 message_end 捕获的文本兜底（RPC 超时/报错也不丢结果）。
    // 三次正常子代理（sa1 #687/#1308/#1329）实证 RPC data={text}；空响应 {} 只出现在失败会话。
    const rpcText = typeof (data as any)?.text === "string" ? (data as any).text : "";
    const text = rpcText || l.lastAssistantText || "";
    // stop=error = 子代理模型调用失败，不是 done：failed 收尾并投递真实原因；
    // 此前已产出的部分文本仍写入 result.md，不丢。
    if (l.lastAssistantStop === "error") {
      return this.finish(l, "failed", text || undefined, `子代理模型调用失败(stopReason=error): ${l.lastError ?? "unknown"}`);
    }
    this.finish(l, "done", text);
  }

  private finish(l: Live, state: "done" | "failed" | "stopped", result?: string, error?: string) {
    if (l.finished) return;
    l.finished = true;
    if (l.throttleTimer) clearTimeout(l.throttleTimer);
    // Reject every RPC still waiting so no tool call can hang on a dead subagent.
    const cause = new Error(`subagent ${l.info.id} ${state}${error ? `: ${error}` : ""}`);
    for (const [pid, p] of [...l.pending]) {
      l.pending.delete(pid);
      try { p.reject(cause); } catch { /* ignore */ }
    }
    l.info.state = state; l.info.result = result; l.info.error = error;
    l.info.endedAt = new Date(this.now()).toISOString();
    try { l.child?.stdin?.end(); l.child?.kill("SIGTERM"); } catch { /* ignore */ }
    this.log(l, "result.md", result ?? error ?? state);
    const head = `[subagent ${l.info.id} · ${l.info.label}] ${state}`;
    const body = state === "done" ? truncate(result || "(no final text)", this.resultMax) : state === "failed" ? `error: ${truncate(error ?? "", 800)}` : "stopped by request";
    const wt = l.info.worktree ? `\n(worktree ${l.info.worktree}, branch ${l.info.branch})` : "";
    if (state !== "stopped") this.d.deliver(`${head}:\n${body}${wt}\nFull log: subagent_result id=${l.info.id} log=true`, { wake: true, id: l.info.id });
    this.pump();
  }

  async message(id: string, text: string): Promise<void> {
    const l = this.need(id);
    if (l.info.state !== "running") throw new Error(`subagent ${id} is ${l.info.state}`);
    await this.send(l, { type: "steer", message: text });
  }

  stop(id: string) {
    const l = this.need(id);
    if (l.info.state === "queued") { this.queue = this.queue.filter((q) => q !== id); return this.finish(l, "stopped"); }
    if (l.info.state !== "running") return;
    l.info.state = "stopped";
    void this.send(l, { type: "abort" }).catch(() => {});
    setTimeout(() => this.finish(l, "stopped"), 2000);
  }

  stopAll() { for (const i of this.list()) if (i.state === "running" || i.state === "queued") this.stop(i.id); }

  private need(id: string): Live { const l = this.subs.get(id); if (!l) throw new Error(`no subagent ${id}`); return l; }
}
