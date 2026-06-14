import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PolicyManager, formatAlertMessage } from "../src/permission-policy.js";

describe("PolicyManager", () => {
  let projectsDir: string;
  let policy: PolicyManager;

  beforeEach(() => {
    projectsDir = mkdtempSync(join(tmpdir(), "cc-policy-test-"));
    policy = new PolicyManager({ projectsDir, alertOnTools: ["Bash"] });
  });

  afterEach(() => {
    rmSync(projectsDir, { recursive: true, force: true });
  });

  describe("evaluateToolUse", () => {
    it("allows safe tools", () => {
      expect(policy.evaluateToolUse("Read", { file_path: "/etc/passwd" }).shouldAlert).toBe(false);
      expect(policy.evaluateToolUse("Glob", {}).shouldAlert).toBe(false);
      expect(policy.evaluateToolUse("WebSearch", {}).shouldAlert).toBe(false);
    });

    it("alerts on Bash by default (alertOnTools)", () => {
      expect(policy.evaluateToolUse("Bash", { command: "ls" }).shouldAlert).toBe(true);
    });

    it("alerts on unknown tools", () => {
      expect(policy.evaluateToolUse("SomeWeirdTool", {}).shouldAlert).toBe(true);
    });

    it("alerts on dangerous Bash commands even if Bash were not in alertOnTools", () => {
      const safePolicy = new PolicyManager({ projectsDir, alertOnTools: [] });
      expect(safePolicy.evaluateToolUse("Bash", { command: "rm -rf /tmp" }).shouldAlert).toBe(true);
      expect(safePolicy.evaluateToolUse("Bash", { command: "sudo apt install x" }).shouldAlert).toBe(true);
    });

    it("still alerts on Bash even when not in alertOnTools (Bash not in SAFE list)", () => {
      // Bash is never in the SAFE_TOOL_NAMES set, so it always alerts unless explicitly allowed
      const safePolicy = new PolicyManager({ projectsDir, alertOnTools: [] });
      expect(safePolicy.evaluateToolUse("Bash", { command: "ls -la" }).shouldAlert).toBe(true);
    });
  });

  describe("canEscalate", () => {
    it("allows escalation in increasing order", () => {
      expect(policy.canEscalate("strict", "edit")).toBe(true);
      expect(policy.canEscalate("edit", "full")).toBe(true);
      expect(policy.canEscalate("strict", "full")).toBe(true);
    });

    it("forbids same-level or downgrade", () => {
      expect(policy.canEscalate("strict", "strict")).toBe(false);
      expect(policy.canEscalate("full", "edit")).toBe(false);
      expect(policy.canEscalate("edit", "strict")).toBe(false);
    });
  });

  describe("ensureProjectDir", () => {
    it("creates a directory and .claude/settings.json", () => {
      const cwd = policy.ensureProjectDir("test task");
      expect(existsSync(cwd)).toBe(true);
      const settingsPath = join(cwd, ".claude", "settings.json");
      expect(existsSync(settingsPath)).toBe(true);
      const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
      expect(settings.permissions).toBeDefined();
      expect(settings.permissions.allow).toContain("Bash(ls:*)");
      expect(settings.permissions.deny).toContain("Bash(rm -rf:*)");
    });

    it("sanitizes unsafe task names", () => {
      const cwd = policy.ensureProjectDir("../../../etc/passwd");
      expect(cwd.startsWith(projectsDir)).toBe(true);
    });

    it("does not overwrite existing settings.json", () => {
      const cwd1 = policy.ensureProjectDir("task");
      // re-call: should not throw, should return same dir
      const cwd2 = policy.ensureProjectDir("task");
      expect(cwd1).toBe(cwd2);
    });
  });
});

describe("formatAlertMessage", () => {
  it("formats Bash command alerts", () => {
    const msg = formatAlertMessage("Bash", { command: "ls -la" });
    expect(msg).toContain("Bash");
    expect(msg).toContain("ls -la");
    expect(msg).toContain("kill");
  });

  it("formats generic tool input as JSON", () => {
    const msg = formatAlertMessage("Write", { file_path: "/x", content: "y" });
    expect(msg).toContain("Write");
    expect(msg.length).toBeLessThan(2000);
  });

  it("handles unserializable input", () => {
    const circular: any = {};
    circular.self = circular;
    const msg = formatAlertMessage("Weird", circular);
    expect(msg).toContain("Weird");
  });
});
