import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SafetyLevel } from "./config.js";

export const SessionStatusSchema = z.enum([
  "running",
  "idle",
  "crashed",
  "completed",
  "killed",
  "suspended",
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const SessionRecordSchema = z.object({
  sessionId: z.string().uuid(),
  taskName: z.string().min(1),
  cwd: z.string().min(1),
  safetyLevel: z.custom<SafetyLevel>((v) =>
    ["strict", "edit", "full"].includes(v as string) ? v : false,
  ),
  status: SessionStatusSchema,
  pid: z.number().int().nullable(),
  startedAt: z.number().int(),
  lastMessageAt: z.number().int().nullable(),
  lastAssistantText: z.string().nullable(),
  lastError: z.string().nullable(),
  failureTimestamps: z.array(z.number().int()).default([]),
  recentToolUses: z.array(z.object({
    name: z.string(),
    input: z.string(),
    at: z.number().int(),
  })).default([]),
  pendingAlert: z.object({
    alertId: z.string(),
    toolName: z.string(),
    input: z.string(),
    at: z.number().int(),
  }).nullable().default(null),
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

const StateFileSchema = z.object({
  version: z.literal(1),
  sessions: z.array(SessionRecordSchema).default([]),
});
export type StateFile = z.infer<typeof StateFileSchema>;

export class StateStore {
  private state: StateFile;
  private writeInProgress = false;
  private _lastPersistError: string | null = null;

  constructor(private readonly path: string) {
    this.state = this.load();
  }

  get lastPersistError(): string | null {
    return this._lastPersistError;
  }

  private load(): StateFile {
    if (!existsSync(this.path)) {
      return { version: 1, sessions: [] };
    }
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf-8");
    } catch {
      const backup = `${this.path}.corrupt-${Date.now()}`;
      try {
        renameSync(this.path, backup);
      } catch {
        // best effort
      }
      return { version: 1, sessions: [] };
    }
    if (!raw.trim()) return { version: 1, sessions: [] };

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const backup = `${this.path}.corrupt-${Date.now()}`;
      try {
        renameSync(this.path, backup);
      } catch {
        // best effort
      }
      return { version: 1, sessions: [] };
    }
    const result = StateFileSchema.safeParse(parsed);
    if (!result.success) {
      const backup = `${this.path}.corrupt-${Date.now()}`;
      try {
        renameSync(this.path, backup);
      } catch {
        // best effort
      }
      return { version: 1, sessions: [] };
    }
    return result.data;
  }

  list(): readonly SessionRecord[] {
    return this.state.sessions;
  }

  get(sessionId: string): SessionRecord | undefined {
    return this.state.sessions.find((s) => s.sessionId === sessionId);
  }

  findByTaskName(taskName: string): SessionRecord | undefined {
    return this.state.sessions.find((s) => s.taskName === taskName);
  }

  insert(rec: SessionRecord): void {
    if (this.get(rec.sessionId)) {
      throw new Error(`Session ${rec.sessionId} already exists`);
    }
    if (this.findByTaskName(rec.taskName)) {
      throw new Error(`Task name "${rec.taskName}" already in use`);
    }
    this.state.sessions = [...this.state.sessions, rec];
    this.persist();
  }

  update(sessionId: string, patch: Partial<SessionRecord>): SessionRecord {
    const idx = this.state.sessions.findIndex((s) => s.sessionId === sessionId);
    if (idx < 0) throw new Error(`Session ${sessionId} not found`);
    const cur = this.state.sessions[idx];
    if (!cur) throw new Error(`Session ${sessionId} not found`);
    const updated: SessionRecord = { ...cur, ...patch, sessionId: cur.sessionId };
    this.state.sessions = [
      ...this.state.sessions.slice(0, idx),
      updated,
      ...this.state.sessions.slice(idx + 1),
    ];
    this.persist();
    return updated;
  }

  remove(sessionId: string): void {
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter((s) => s.sessionId !== sessionId);
    if (this.state.sessions.length !== before) this.persist();
  }

  newSessionId(): string {
    return randomUUID();
  }

  private persist(): void {
    if (this.writeInProgress) {
      this._lastPersistError = "Reentrant state write rejected";
      return;
    }
    this.writeInProgress = true;
    try {
      const dir = dirname(this.path);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
      const payload = JSON.stringify(this.state, null, 2);
      try {
        writeFileSync(tmp, payload, { encoding: "utf-8", flag: "wx" });
        renameSync(tmp, this.path);
        this._lastPersistError = null;
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* ignore */ }
        this._lastPersistError = `persist failed: ${(err as Error).message}`;
      }
    } finally {
      this.writeInProgress = false;
    }
  }
}
