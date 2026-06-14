import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SafetyLevel } from "./config.js";

export interface ToolAlertDecision {
  shouldAlert: boolean;
  reason?: string;
}

export interface PolicyManagerOptions {
  projectsDir: string;
  alertOnTools: string[];
}

const SAFE_TOOL_NAMES = new Set([
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "Task",
  "ToolSearch",
]);

const DANGEROUS_BASH_PATTERNS: RegExp[] = [
  /\brm\s+-rf?\b/,
  /\bmkfs\b/,
  /\bdd\b/,
  /\bgit\s+push\s+--force\b/,
  /\bgit\s+reset\s+--hard\b/,
  />\s*\/dev\/sd/i,
  /\bchmod\s+-R?\s*0?777\b/,
];

export class PolicyManager {
  constructor(private readonly options: PolicyManagerOptions) {}

  ensureProjectDir(taskName: string): string {
    const safe = taskName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    const cwd = join(this.options.projectsDir, safe);
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
    this.writeSettingsJson(cwd);
    return cwd;
  }

  private writeSettingsJson(cwd: string): void {
    const dir = join(cwd, ".claude");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const file = join(dir, "settings.json");
    if (existsSync(file)) return;
    const settings = {
      permissions: {
        allow: [
          "Bash(ls:*)",
          "Bash(cat:*)",
          "Bash(pwd)",
          "Bash(git status)",
          "Bash(git diff:*)",
          "Bash(git log:*)",
          "Bash(node --version)",
          "Bash(npm --version)",
          "Bash(npm run typecheck)",
          "Bash(npm run test)",
        ],
        deny: [
          "Bash(rm -rf:*)",
          "Bash(sudo:*)",
        ],
      },
    };
    writeFileSync(file, JSON.stringify(settings, null, 2), "utf-8");
  }

  evaluateToolUse(toolName: string, input: unknown): ToolAlertDecision {
    if (this.options.alertOnTools.includes(toolName)) {
      return { shouldAlert: true, reason: `tool "${toolName}" is in alertOnTools list` };
    }
    if (!SAFE_TOOL_NAMES.has(toolName)) {
      return { shouldAlert: true, reason: `tool "${toolName}" is not in safe list` };
    }
    if (toolName === "Bash") {
      const cmd = typeof (input as any)?.command === "string" ? (input as any).command : "";
      for (const re of DANGEROUS_BASH_PATTERNS) {
        if (re.test(cmd)) {
          return { shouldAlert: true, reason: `bash command matched dangerous pattern: ${re.source}` };
        }
      }
    }
    return { shouldAlert: false };
  }

  canEscalate(from: SafetyLevel, to: SafetyLevel): boolean {
    const order: Record<SafetyLevel, number> = { strict: 0, edit: 1, full: 2 };
    return order[to] > order[from];
  }
}

export function formatAlertMessage(toolName: string, input: unknown): string {
  let detail: string;
  if (toolName === "Bash" && typeof (input as any)?.command === "string") {
    detail = (input as any).command;
  } else {
    try {
      detail = JSON.stringify(input).slice(0, 500);
    } catch {
      detail = "[unserializable input]";
    }
  }
  return `⚠️ Claude Code 自动执行了 ${toolName}:\n${detail}\n\n如不需要，发 \`kill <session_id>\` 终止。`;
}
