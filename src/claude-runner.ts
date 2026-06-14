import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "pino";
import type { SafetyLevel } from "./config.js";

export interface ClaudeRunnerOptions {
  claudeBin: string;
  sessionId: string;
  cwd: string;
  model?: string;
  safetyLevel: SafetyLevel;
  logFile?: string;
  logger: Logger;
  extraArgs?: string[];
}

export interface AssistantTextPayload {
  text: string;
  messageId: string;
  isFinal: boolean;
}

export interface ToolUsePayload {
  toolName: string;
  input: unknown;
  toolUseId: string;
}

export interface ResultPayload {
  text: string;
  isError: boolean;
  costUsd: number | null;
  durationMs: number | null;
  numTurns: number | null;
}

export interface RunnerCallbacks {
  onInit?: (info: { sessionId: string; cwd: string; tools: string[]; model: string }) => void;
  onAssistantText?: (p: AssistantTextPayload) => void;
  onToolUse?: (p: ToolUsePayload) => void;
  onToolResult?: (p: { toolUseId: string; content: string }) => void;
  onResult?: (p: ResultPayload) => void;
  onError?: (err: Error) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

function safetyToArgs(level: SafetyLevel): { allowed: string[]; disallowed: string[]; mode: string } {
  switch (level) {
    case "strict":
      return {
        allowed: ["Read", "Glob", "Grep", "WebFetch", "WebSearch", "Task", "ToolSearch"],
        disallowed: ["Bash", "Write", "Edit", "NotebookEdit"],
        mode: "default",
      };
    case "edit":
      return {
        allowed: ["Read", "Glob", "Grep", "WebFetch", "WebSearch", "Task", "ToolSearch", "Edit", "Write"],
        disallowed: ["Bash"],
        mode: "default",
      };
    case "full":
      return {
        allowed: [],
        disallowed: [],
        mode: "bypassPermissions",
    
      };
  }
}

export class ClaudeRunner {
  private child: ChildProcess | null = null;
  private stderrTail: string[] = [];
  private readonly maxStderrLines = 200;
  private closed = false;
  private locallyKilled = false;
  private readonly callbacks: RunnerCallbacks;
  private readonly options: ClaudeRunnerOptions;

  constructor(options: ClaudeRunnerOptions, callbacks: RunnerCallbacks = {}) {
    this.options = options;
    this.callbacks = callbacks;
  }

  isLocallyKilled(): boolean {
    return this.locallyKilled;
  }

  start(initialPrompt?: string): void {
    if (this.child) throw new Error("Runner already started");

    const { allowed, disallowed, mode } = safetyToArgs(this.options.safetyLevel);
    const args: string[] = [
      "-p",
      "--verbose",
      "--output-format", "stream-json",
      "--input-format", "stream-json",
      "--include-partial-messages",
      "--session-id", this.options.sessionId,
      "--permission-mode", mode,
    ];
    if (this.options.model) {
      args.push("--model", this.options.model);
    }
    for (const t of allowed) {
      args.push("--allowedTools", t);
    }
    for (const t of disallowed) {
      args.push("--disallowedTools", t);
    }
    if (this.options.extraArgs) args.push(...this.options.extraArgs);

    this.options.logger.info({ bin: this.options.claudeBin, args, cwd: this.options.cwd }, "spawning claude");

    try {
      this.child = spawn(this.options.claudeBin, args, {
        cwd: this.options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env },
      });
    } catch (err) {
      this.closed = true;
      throw new Error(`spawn failed for ${this.options.claudeBin}: ${(err as Error).message}`);
    }

    const child = this.child;
    if (!child.stdout || !child.stderr || !child.stdin) {
      this.closed = true;
      throw new Error("Failed to open stdio pipes on child");
    }

    const stdout = createInterface({ input: child.stdout });
    stdout.on("line", (line) => this.handleLine(line));

    const stderr = createInterface({ input: child.stderr });
    stderr.on("line", (line) => {
      this.stderrTail.push(line);
      if (this.stderrTail.length > this.maxStderrLines) this.stderrTail.shift();
      this.options.logger.warn({ line }, "claude stderr");
    });

    child.on("error", (err) => {
      if (this.closed) return;
      this.options.logger.error({ err }, "child error");
      this.callbacks.onError?.(err);
    });

    child.on("exit", (code, signal) => {
      if (this.closed) return;
      this.options.logger.info({ code, signal }, "child exit");
      this.callbacks.onExit?.(code, signal);
    });

    if (initialPrompt) this.sendUserMessage(initialPrompt);
  }

  sendUserMessage(text: string): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      throw new Error("Cannot send: child stdin not writable");
    }
    const payload = {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text }],
      },
      session_id: this.options.sessionId,
    };
    this.child.stdin.write(JSON.stringify(payload) + "\n");
  }

  getStderrTail(maxLines = 100): string {
    return this.stderrTail.slice(-maxLines).join("\n");
  }

  isClosed(): boolean {
    return this.closed || !this.child || this.child.killed;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.closed = true;
    this.locallyKilled = true;
    if (this.child && !this.child.killed) {
      this.child.kill(signal);
    }
  }

  getPid(): number | null {
    return this.child?.pid ?? null;
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let evt: any;
    try {
      evt = JSON.parse(line);
    } catch {
      this.options.logger.warn({ line: line.slice(0, 200) }, "non-json stdout line");
      return;
    }
    if (this.options.logFile) this.appendLog(line);

    const type = evt?.type as string | undefined;
    if (!type) return;

    switch (type) {
      case "system":
        this.handleSystem(evt);
        break;
      case "assistant":
        this.handleAssistant(evt);
        break;
      case "user":
        this.handleUserToolResult(evt);
        break;
      case "result":
        this.handleResult(evt);
        break;
      case "stream_event":
        // partial deltas — handled via assistant aggregated events; skip here
        break;
      default:
        this.options.logger.debug({ type }, "ignored event type");
    }
  }

  private handleSystem(evt: any): void {
    if (evt.subtype === "init") {
      this.callbacks.onInit?.({
        sessionId: evt.session_id,
        cwd: evt.cwd,
        tools: evt.tools ?? [],
        model: evt.model ?? "unknown",
      });
    }
  }

  private handleAssistant(evt: any): void {
    const content = evt?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        this.callbacks.onAssistantText?.({
          text: block.text,
          messageId: evt.message?.id ?? randomUUID(),
          isFinal: true,
        });
      } else if (block?.type === "tool_use") {
        this.callbacks.onToolUse?.({
          toolName: block.name ?? "unknown",
          input: block.input,
          toolUseId: block.id ?? randomUUID(),
        });
      }
    }
  }

  private handleUserToolResult(evt: any): void {
    const content = evt?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
        const text = typeof block.content === "string"
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((c: any) => c?.text ?? "").join("")
            : "";
        this.callbacks.onToolResult?.({
          toolUseId: block.tool_use_id,
          content: text.slice(0, 2000),
        });
      }
    }
  }

  private handleResult(evt: any): void {
    this.callbacks.onResult?.({
      text: typeof evt.result === "string" ? evt.result : "",
      isError: Boolean(evt.is_error),
      costUsd: typeof evt.total_cost_usd === "number" ? evt.total_cost_usd : null,
      durationMs: typeof evt.duration_ms === "number" ? evt.duration_ms : null,
      numTurns: typeof evt.num_turns === "number" ? evt.num_turns : null,
    });
  }

  private appendLog(line: string): void {
    try {
      const file = this.options.logFile!;
      const dir = dirname(file);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(file, line + "\n", { encoding: "utf-8" });
    } catch (err) {
      this.options.logger.warn({ err }, "failed to append session log");
    }
  }
}
