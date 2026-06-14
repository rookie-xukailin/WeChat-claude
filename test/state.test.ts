import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { StateStore, type SessionRecord } from "../src/state.js";

function tempPath(): string {
  return join(mkdtempSync(join(tmpdir(), "cc-sess-test-")), "state.json");
}

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: crypto.randomUUID(),
    taskName: "task-" + Math.random().toString(36).slice(2),
    cwd: "/tmp",
    safetyLevel: "strict",
    status: "running",
    pid: 12345,
    startedAt: Date.now(),
    lastMessageAt: null,
    lastAssistantText: null,
    lastError: null,
    failureTimestamps: [],
    recentToolUses: [],
    pendingAlert: null,
    ...overrides,
  };
}

describe("StateStore", () => {
  let path: string;
  let store: StateStore;

  beforeEach(() => {
    path = tempPath();
    store = new StateStore(path);
  });

  afterEach(() => {
    rmSync(dirname(path), { recursive: true, force: true });
  });

  it("starts empty", () => {
    expect(store.list()).toHaveLength(0);
  });

  it("inserts and retrieves a record", () => {
    const rec = makeRecord({ taskName: "demo" });
    store.insert(rec);
    expect(store.get(rec.sessionId)).toBeDefined();
    expect(store.findByTaskName("demo")?.sessionId).toBe(rec.sessionId);
  });

  it("rejects duplicate session_id", () => {
    const rec = makeRecord();
    store.insert(rec);
    expect(() => store.insert(rec)).toThrow(/already exists/);
  });

  it("rejects duplicate taskName", () => {
    store.insert(makeRecord({ taskName: "t" }));
    expect(() => store.insert(makeRecord({ taskName: "t" }))).toThrow(/already in use/);
  });

  it("persists across instances (atomic write + reload)", () => {
    const rec = makeRecord({ taskName: "persist-test" });
    store.insert(rec);
    const reloaded = new StateStore(path);
    expect(reloaded.findByTaskName("persist-test")?.sessionId).toBe(rec.sessionId);
  });

  it("updates a record and persists", () => {
    const rec = makeRecord();
    store.insert(rec);
    store.update(rec.sessionId, { status: "crashed", lastError: "boom" });
    const reloaded = new StateStore(path);
    const got = reloaded.get(rec.sessionId);
    expect(got?.status).toBe("crashed");
    expect(got?.lastError).toBe("boom");
  });

  it("removes a record", () => {
    const rec = makeRecord();
    store.insert(rec);
    store.remove(rec.sessionId);
    expect(store.get(rec.sessionId)).toBeUndefined();
  });

  it("survives corrupt file by falling back to empty", () => {
    const rec = makeRecord();
    store.insert(rec);
    const dir = dirname(path);
    // write garbage to corrupt file
    writeFileSync(path, "{not valid json");
    const reloaded = new StateStore(path);
    expect(reloaded.list()).toHaveLength(0);
    // a backup should have been created
    const backups = readdirSync(dir).filter((f) => f.startsWith("state.json.corrupt-"));
    expect(backups.length).toBeGreaterThanOrEqual(1);
  });

  it("writes valid JSON to disk", () => {
    const rec = makeRecord({ taskName: "json-test" });
    store.insert(rec);
    expect(existsSync(path)).toBe(true);
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    expect(raw.version).toBe(1);
    expect(raw.sessions).toHaveLength(1);
  });

  it("newSessionId produces uuid format", () => {
    const id = store.newSessionId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});
