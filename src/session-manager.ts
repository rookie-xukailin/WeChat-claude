import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { ClaudeRunner } from "./claude-runner.js";
import { PolicyManager, formatAlertMessage } from "./permission-policy.js";
import { StateStore, type SessionRecord } from "./state.js";
import type { Config, SafetyLevel } from "./config.js";

export interface CreateSessionInput {
  taskName: string;
  initialPrompt?: string;
  cwd?: string;
  safetyLevel?: SafetyLevel;
}

export interface SessionEvents {
  onAssistantText?: (sessionId: string, taskName: string, text: string) => void;
  onAlert?: (sessionId: string, taskName: string, message: string, toolName: string, input: unknown) => void;
  onCrash?: (sessionId: string, taskName: string, error: string) => void;
  onToolUse?: (sessionId: string, taskName: string, toolName: string, input: unknown) => void;
}

interface LiveSession {
  record: SessionRecord;
  runner: ClaudeRunner;
  lastExitCode: number | null;
}

export interface SessionSummary {
  sessionId: string;
  taskName: string;
  status: SessionRecord["status"];
  cwd: string;
  safetyLevel: SafetyLevel;
  startedAt: number;
  lastMessageAt: number | null;
  lastAssistantText: string | null;
  pid: number | null;
}

function waitForExit(sessionId: string, runner: ClaudeRunner, logger: Logger): Promise<void> {
  return new Promise((resolve) => {
    let resolved = false;
    const finish = () => {
      if (resolved) return;
      resolved = true;
      resolve();
    };
    runner.kill("SIGTERM");
    // Hard cap: SIGKILL after 5s if process still alive
    const hardKill = setTimeout(() => {
      if (!runner.isClosed()) {
        logger.warn({ sessionId }, "shutdown: SIGTERM did not exit runner, escalating to SIGKILL");
        runner.kill("SIGKILL");
      }
    }, 5000);
    // Best-effort wait; child process exit handler in spawnRunner will fire async
    setTimeout(() => {
      clearTimeout(hardKill);
      finish();
    }, 500);
  });
}

export class SessionManager {
  private readonly live = new Map<string, LiveSession>();
  private readonly state: StateStore;
  private readonly policy: PolicyManager;
  private readonly events: SessionEvents;
  private readonly config: Config;
  private readonly logger: Logger;
  private shuttingDown = false;

  constructor(opts: {
    config: Config;
    state: StateStore;
    policy: PolicyManager;
    events: SessionEvents;
    logger: Logger;
  }) {
    this.config = opts.config;
    this.state = opts.state;
    this.policy = opts.policy;
    this.events = opts.events;
    this.logger = opts.logger;
  }

  async recoverAll(): Promise<void> {
    const running = this.state.list().filter((s) => s.status === "running" || s.status === "idle");
    this.logger.info({ count: running.length }, "recovering sessions");
    for (const rec of running) {
      try {
        this.spawnRunner(rec, undefined);
        this.logger.info({ sessionId: rec.sessionId, taskName: rec.taskName }, "recovered session");
      } catch (err) {
        this.logger.error({ err, sessionId: rec.sessionId }, "failed to recover session");
        this.state.update(rec.sessionId, {
          status: "crashed",
          lastError: `recovery failed: ${(err as Error).message}`,
        });
      }
    }
  }

  createSession(input: CreateSessionInput): SessionRecord {
    if (this.shuttingDown) throw new Error("SessionManager is shutting down");
    const runningCount = this.countActive();
    if (runningCount >= this.config.maxConcurrentSessions) {
      throw new Error(
        `Concurrency limit reached (${this.config.maxConcurrentSessions}). Kill some sessions first.`,
      );
    }

    if (!input.taskName || !input.taskName.trim()) {
      throw new Error("task_name must be non-empty");
    }
    if (this.state.findByTaskName(input.taskName)) {
      throw new Error(`Task name "${input.taskName}" already in use`);
    }

    const cwd = input.cwd ?? this.policy.ensureProjectDir(input.taskName);
    const safetyLevel = input.safetyLevel ?? this.config.defaultSafetyLevel;
    const sessionId = this.state.newSessionId();

    const rec: SessionRecord = {
      sessionId,
      taskName: input.taskName,
      cwd,
      safetyLevel,
      status: "running",
      pid: null,
      startedAt: Date.now(),
      lastMessageAt: null,
      lastAssistantText: null,
      lastError: null,
      failureTimestamps: [],
      recentToolUses: [],
      pendingAlert: null,
    };

    this.state.insert(rec);
    try {
      this.spawnRunner(rec, input.initialPrompt);
    } catch (err) {
      // spawn failed: rollback — remove the inserted record so the task name stays reusable
      this.state.remove(sessionId);
      throw err;
    }
    return rec;
  }

  private spawnRunner(rec: SessionRecord, initialPrompt: string | undefined): void {
    const logFile = join(this.config.logsDir, "sessions", `${rec.sessionId}.log`);
    const runner = new ClaudeRunner(
      {
        claudeBin: this.config.claudeBin,
        sessionId: rec.sessionId,
        cwd: rec.cwd,
        model: this.config.claudeModel,
        safetyLevel: rec.safetyLevel,
        logFile,
        logger: this.logger.child({ sessionId: rec.sessionId, taskName: rec.taskName }),
      },
      {
        onAssistantText: (p) => {
          if (!p.isFinal) return;
          this.state.update(rec.sessionId, {
            lastAssistantText: p.text.slice(0, 4000),
            lastMessageAt: Date.now(),
          });
          this.events.onAssistantText?.(rec.sessionId, rec.taskName, p.text);
        },
        onToolUse: (p) => {
          this.appendToolUse(rec.sessionId, p.toolName, p.input);
          this.events.onToolUse?.(rec.sessionId, rec.taskName, p.toolName, p.input);

          const decision = this.policy.evaluateToolUse(p.toolName, p.input);
          if (decision.shouldAlert) {
            const alertId = randomUUID();
            const message = formatAlertMessage(p.toolName, p.input);
            this.state.update(rec.sessionId, {
              pendingAlert: {
                alertId,
                toolName: p.toolName,
                input: typeof p.input === "string" ? p.input : JSON.stringify(p.input).slice(0, 500),
                at: Date.now(),
              },
            });
            this.events.onAlert?.(rec.sessionId, rec.taskName, message, p.toolName, p.input);
            this.logger.warn({ sessionId: rec.sessionId, toolName: p.toolName, reason: decision.reason }, "tool alert");
          }
        },
        onResult: (p) => {
          if (p.text) {
            this.state.update(rec.sessionId, {
              lastAssistantText: p.text.slice(0, 4000),
              lastMessageAt: Date.now(),
            });
            this.events.onAssistantText?.(rec.sessionId, rec.taskName, p.text);
          }
          if (p.isError) this.recordFailure(rec.sessionId, `result.is_error=true`);
        },
        onError: (err) => {
          this.recordFailure(rec.sessionId, `runner error: ${err.message}`);
        },
        onExit: (code, signal) => {
          const live = this.live.get(rec.sessionId);
          // If this runner was killed locally (escalate/kill/shutdown), the caller already
          // updated state and may have spawned a new runner; skip state mutation here.
          if (live?.runner.isLocallyKilled()) {
            this.logger.info({ sessionId: rec.sessionId, code, signal }, "locally-killed runner exit, skipping state update");
            return;
          }
          if (live) live.lastExitCode = code;
          this.logger.info({ sessionId: rec.sessionId, code, signal }, "runner exit");

          if (this.shuttingDown) {
            this.state.update(rec.sessionId, { status: "killed", pid: null });
            return;
          }

          if (code === 0) {
            this.state.update(rec.sessionId, { status: "completed", pid: null });
          } else {
            const stderr = live?.runner.getStderrTail(100) ?? "";
            const errMsg = `exit code=${code} signal=${signal}\n${stderr}`.slice(0, 2000);
            this.state.update(rec.sessionId, {
              status: "crashed",
              pid: null,
              lastError: errMsg,
            });
            this.events.onCrash?.(rec.sessionId, rec.taskName, errMsg);
          }
          this.live.delete(rec.sessionId);
        },
      },
    );

    runner.start(initialPrompt);
    const pid = runner.getPid();
    this.live.set(rec.sessionId, { record: rec, runner, lastExitCode: null });
    this.state.update(rec.sessionId, { status: "running", pid });
  }

  sendMessage(sessionId: string, text: string): { delivered: boolean; error?: string } {
    const live = this.live.get(sessionId);
    if (!live) {
      const rec = this.state.get(sessionId);
      if (!rec) return { delivered: false, error: "session not found" };
      if (rec.status === "completed" || rec.status === "killed") {
        return { delivered: false, error: `session is ${rec.status}` };
      }
      if (rec.status === "crashed" || rec.status === "suspended") {
        try {
          this.spawnRunner(rec, text);
          return { delivered: true };
        } catch (err) {
          return { delivered: false, error: (err as Error).message };
        }
      }
      return { delivered: false, error: `session is ${rec.status}` };
    }
    if (live.runner.isClosed()) {
      return { delivered: false, error: "runner already closed" };
    }
    try {
      live.runner.sendUserMessage(text);
      this.state.update(sessionId, { lastMessageAt: Date.now(), status: "running" });
      return { delivered: true };
    } catch (err) {
      return { delivered: false, error: (err as Error).message };
    }
  }

  listSessions(): SessionSummary[] {
    return this.state.list().map((r) => this.toSummary(r));
  }

  getStatus(sessionId: string): SessionSummary | undefined {
    const rec = this.state.get(sessionId);
    return rec ? this.toSummary(rec) : undefined;
  }

  killSession(sessionId: string): { killed: boolean; error?: string } {
    const live = this.live.get(sessionId);
    if (live) {
      live.runner.kill("SIGTERM");
      this.live.delete(sessionId);
    }
    const rec = this.state.get(sessionId);
    if (!rec) return { killed: false, error: "session not found" };
    this.state.update(sessionId, { status: "killed", pid: null });
    return { killed: true };
  }

  escalateSession(sessionId: string, to: SafetyLevel): { ok: boolean; error?: string } {
    const rec = this.state.get(sessionId);
    if (!rec) return { ok: false, error: "session not found" };
    if (!this.policy.canEscalate(rec.safetyLevel, to)) {
      return { ok: false, error: `cannot escalate from ${rec.safetyLevel} to ${to}` };
    }
    const live = this.live.get(sessionId);
    if (live) {
      live.runner.kill("SIGTERM");
      this.live.delete(sessionId);
    }
    const updated = this.state.update(sessionId, { safetyLevel: to, status: "running" });
    this.spawnRunner(updated, undefined);
    return { ok: true };
  }

  acknowledgeAlert(sessionId: string): { ok: boolean; error?: string } {
    const rec = this.state.get(sessionId);
    if (!rec) return { ok: false, error: "session not found" };
    if (!rec.pendingAlert) return { ok: false, error: "no pending alert" };
    this.state.update(sessionId, { pendingAlert: null });
    return { ok: true };
  }

  removeSession(sessionId: string): void {
    this.killSession(sessionId);
    this.state.remove(sessionId);
  }

  countActive(): number {
    return this.state.list().filter((s) => s.status === "running" || s.status === "idle").length;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const entries = [...this.live.entries()];
    const tasks = entries.map(([id, live]) => waitForExit(id, live.runner, this.logger));
    await Promise.all(tasks);
    this.live.clear();
  }

  private toSummary(r: SessionRecord): SessionSummary {
    const live = this.live.get(r.sessionId);
    return {
      sessionId: r.sessionId,
      taskName: r.taskName,
      status: r.status,
      cwd: r.cwd,
      safetyLevel: r.safetyLevel,
      startedAt: r.startedAt,
      lastMessageAt: r.lastMessageAt,
      lastAssistantText: r.lastAssistantText,
      pid: live?.record.pid ?? r.pid,
    };
  }

  private appendToolUse(sessionId: string, name: string, input: unknown): void {
    const rec = this.state.get(sessionId);
    if (!rec) return;
    const recent = [
      ...rec.recentToolUses,
      {
        name,
        input: typeof input === "string" ? input : JSON.stringify(input).slice(0, 500),
        at: Date.now(),
      },
    ].slice(-20);
    this.state.update(sessionId, { recentToolUses: recent });
  }

  private recordFailure(sessionId: string, reason: string): void {
    const rec = this.state.get(sessionId);
    if (!rec) return;
    const now = Date.now();
    const recent = [...rec.failureTimestamps, now].filter(
      (t) => now - t < this.config.failureWindowMs,
    );
    if (recent.length >= this.config.maxFailuresPerSession) {
      this.logger.warn({ sessionId, failures: recent.length }, "suspending session due to repeated failures");
      const live = this.live.get(sessionId);
      if (live) {
        live.runner.kill("SIGTERM");
        this.live.delete(sessionId);
      }
      this.state.update(sessionId, {
        status: "suspended",
        failureTimestamps: recent,
        lastError: `suspended after ${recent.length} failures in window; last reason: ${reason}`,
        pid: null,
      });
      this.events.onCrash?.(
        sessionId,
        rec.taskName,
        `Suspended after ${recent.length} failures. Last: ${reason}`,
      );
    } else {
      this.state.update(sessionId, {
        failureTimestamps: recent,
        lastError: reason,
      });
    }
  }
}
