import { describe, it, expect } from "vitest";
import { ClaudeRunner } from "../src/claude-runner.js";
import type { Logger } from "pino";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const silentLogger: Logger = {
  level: "silent",
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
} as unknown as Logger;

describe("ClaudeRunner (construct only)", () => {
  it("can be constructed and exposes kill/isClosed before start", () => {
    const runner = new ClaudeRunner(
      {
        claudeBin: "echo",
        sessionId: crypto.randomUUID(),
        cwd: mkdtempSync(join(tmpdir(), "cc-runner-test-")),
        safetyLevel: "strict",
        logger: silentLogger,
      },
      {},
    );
    expect(runner.isClosed()).toBe(true);
    expect(() => runner.kill()).not.toThrow();
  });

  it("throws when sending before start", () => {
    const runner = new ClaudeRunner(
      {
        claudeBin: "echo",
        sessionId: crypto.randomUUID(),
        cwd: mkdtempSync(join(tmpdir(), "cc-runner-test-")),
        safetyLevel: "strict",
        logger: silentLogger,
      },
      {},
    );
    expect(() => runner.sendUserMessage("hi")).toThrow(/stdin/);
  });

  it("start() with a no-op binary (true) does not throw", () => {
    const runner = new ClaudeRunner(
      {
        claudeBin: "true",
        sessionId: crypto.randomUUID(),
        cwd: mkdtempSync(join(tmpdir(), "cc-runner-test-")),
        safetyLevel: "strict",
        logger: silentLogger,
      },
      {
        onExit: () => {},
        onError: () => {},
      },
    );
    expect(() => runner.start()).not.toThrow();
    runner.kill("SIGKILL");
  });
});
