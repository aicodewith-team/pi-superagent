import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePiInvocation } from "../src/subagent/pi-cli.ts";

describe("pi CLI resolution", () => {
  it("honors an explicit command override", () => {
    expect(resolvePiInvocation("pi", { PI_SUBAGENT_PI_COMMAND: "custom-pi" })).toEqual({
      command: "custom-pi", prefixArgs: [], env: {},
    });
  });

  it("runs an explicit cli.js with the current Node runtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-cli-resolution-"));
    const cli = join(dir, "cli.js");
    writeFileSync(cli, "// test fixture\n");
    const resolved = resolvePiInvocation("pi", { PI_SUBAGENT_PI_CLI: cli });
    expect(resolved.command).toBe(process.execPath);
    expect(resolved.prefixArgs).toEqual([cli]);
  });

  it("passes through a non-default requested command", () => {
    expect(resolvePiInvocation("/custom/pi", { PI_SUBAGENT_PI_COMMAND: "ignored" })).toEqual({
      command: "/custom/pi", prefixArgs: [], env: {},
    });
  });

  it("falls back to PATH when no installed CLI is found", () => {
    const home = mkdtempSync(join(tmpdir(), "pi-cli-empty-home-"));
    expect(resolvePiInvocation("pi", { USERPROFILE: home, HOME: home })).toEqual({
      command: "pi", prefixArgs: [], env: {},
    });
  });
});
