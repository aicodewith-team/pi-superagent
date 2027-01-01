import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSafeDeliver, pendingOutboxCount, replayOutbox } from "../src/subagent/delivery.ts";
import { SubagentManager } from "../src/subagent/manager.ts";
import type { SpawnFn } from "../src/subagent/types.ts";

const STALE = "This extension ctx is stale after session replacement or reload";
const tmp = () => mkdtempSync(join(tmpdir(), "pi-subagent-delivery-"));
const staleSend = () => { throw new Error(STALE); };

describe("safe subagent delivery", () => {
  it("delivers normally without creating an outbox", () => {
    const dir = tmp();
    const sent: { t: string; w: boolean }[] = [];
    const deliver = createSafeDeliver({ baseDir: () => dir, send: (t, w) => sent.push({ t, w }) });
    deliver("hello", { wake: true, id: "sa1" });
    expect(sent).toEqual([{ t: "hello", w: true }]);
    expect(pendingOutboxCount(dir)).toBe(0);
  });

  it("contains stale-context errors and persists the complete report", () => {
    const dir = tmp();
    const deliver = createSafeDeliver({ baseDir: () => dir, send: staleSend, onError: () => {} });
    expect(() => deliver("report-A", { wake: false, id: "sa1" })).not.toThrow();
    expect(pendingOutboxCount(dir)).toBe(1);
    const entry = JSON.parse(readFileSync(join(dir, "outbox.jsonl"), "utf8").trim());
    expect(entry).toMatchObject({ id: "sa1", text: "report-A", wake: false });
    expect(entry.error).toContain("stale");
    expect(entry.at).toBeTruthy();
  });

  it("persists every report during a repeated stale-context failure", () => {
    const dir = tmp();
    const deliver = createSafeDeliver({ baseDir: () => dir, send: staleSend, onError: () => {} });
    for (let i = 1; i <= 6; i++) {
      for (const kind of ["progress", "ready", "done"]) {
        deliver(`[subagent sa${i}] ${kind}`, { wake: kind !== "progress", id: `sa${i}` });
      }
    }
    expect(pendingOutboxCount(dir)).toBe(18);
  });

  it("replays once, archives the originals, and clears pending reports", () => {
    const dir = tmp();
    const deliver = createSafeDeliver({ baseDir: () => dir, send: staleSend, onError: () => {} });
    deliver("R1", { wake: false, id: "sa1" });
    deliver("R2", { wake: true, id: "sa2" });
    const replay = replayOutbox(dir);
    expect(replay).not.toBeNull();
    expect(replay!.count).toBe(2);
    expect(replay!.wake).toBe(true);
    expect(replay!.text).toContain("R1");
    expect(replay!.text).toContain("R2");
    expect(pendingOutboxCount(dir)).toBe(0);
    expect(readFileSync(join(dir, "outbox-replayed.jsonl"), "utf8").trim().split(/\r?\n/)).toHaveLength(2);
    expect(replayOutbox(dir)).toBeNull();
  });

  it("keeps finish and queue pumping alive when delivery becomes stale", async () => {
    const dir = tmp();
    const children: any[] = [];
    const mockSpawn: SpawnFn = () => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = {
        on: () => {}, end: () => {},
        write: (data: Buffer | string) => {
          const cmd = JSON.parse(String(data).trim());
          const response = (payload: object) => queueMicrotask(() => child.stdout.emit("data", Buffer.from(JSON.stringify(payload) + "\n")));
          if (cmd.type === "prompt") response({ type: "response", id: cmd.id, success: true, data: {} });
          if (cmd.type === "get_last_assistant_text") response({ type: "response", id: cmd.id, success: true, data: { text: "done!" } });
          return true;
        },
      };
      child.kill = () => {};
      children.push(child);
      return child;
    };
    const mgr = new SubagentManager(
      { spawn: mockSpawn, extensionPath: "x", baseDir: dir, maxConcurrent: 1 },
      { deliver: createSafeDeliver({ baseDir: () => dir, send: staleSend, onError: () => {} }) },
    );
    await mgr.spawn({ task: "task-1", cwd: dir });
    await mgr.spawn({ task: "task-2", cwd: dir });
    expect(children).toHaveLength(1);
    const first = children[0];
    first.stdout.emit("data", Buffer.from(JSON.stringify({ type: "tool_execution_start", toolName: "report_to_parent", args: { status: "progress", summary: "p1" } }) + "\n"));
    first.stdout.emit("data", Buffer.from(JSON.stringify({ type: "agent_settled" }) + "\n"));
    await new Promise((r) => setTimeout(r, 100));
    expect(children).toHaveLength(2);
    expect(mgr.get("sa1")?.state).toBe("done");
    expect(readFileSync(join(dir, "sa1", "result.md"), "utf8").trim()).toBe("done!");
    expect(pendingOutboxCount(dir)).toBeGreaterThanOrEqual(2);
    const replay = replayOutbox(dir);
    expect(replay!.text).toContain("p1");
    expect(replay!.text).toContain("done!");
    expect(existsSync(join(dir, "outbox-replayed.jsonl"))).toBe(true);
  });
});
