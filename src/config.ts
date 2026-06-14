import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { z } from "zod";

export const SafetyLevelSchema = z.enum(["strict", "edit", "full"]);
export type SafetyLevel = z.infer<typeof SafetyLevelSchema>;

const ConfigSchema = z.object({
  port: z.number().int().min(1).max(65535).default(8787),
  host: z.string().default("127.0.0.1"),
  authToken: z.string().optional(),

  dataDir: z.string().default(join(homedir(), ".wechat-claude")),
  projectsDir: z.string().default(join(homedir(), ".wechat-claude", "projects")),
  logsDir: z.string().default(join(homedir(), ".wechat-claude", "logs")),
  sessionsFile: z.string().default(join(homedir(), ".wechat-claude", "sessions.json")),

  claudeBin: z.string().default("claude"),
  claudeModel: z.string().optional(),

  maxConcurrentSessions: z.number().int().min(1).max(20).default(5),
  maxFailuresPerSession: z.number().int().min(1).max(20).default(3),
  failureWindowMs: z.number().int().min(60_000).default(10 * 60_000),
  minMessageIntervalMs: z.number().int().min(100).default(1000),

  defaultSafetyLevel: SafetyLevelSchema.default("strict"),

  maxMessageChars: z.number().int().min(100).default(2000),
  alertOnTools: z.array(z.string()).default(["Bash"]),

  notifyEnabled: z.boolean().default(false),
  notifyChannel: z.string().default("openclaw-weixin"),
  notifyAccount: z.string().default("c598feaee73d-im-bot"),
  notifyTarget: z.string().default(""),
  notifyBin: z.string().default("openclaw"),
  notifyTaskPrefix: z.boolean().default(true),
  notifyMaxChars: z.number().int().min(100).default(1800),

  logLevel: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  logRotationDays: z.number().int().min(1).default(14),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(path?: string): Config {
  const file = path ?? join(homedir(), ".wechat-claude", "config.json");
  let raw: Record<string, unknown> = {};

  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`Failed to parse config at ${file}: ${(err as Error).message}`);
    }
  }

  const env: Record<string, unknown> = {};
  if (process.env.CC_SESSIONS_PORT) env.port = Number(process.env.CC_SESSIONS_PORT);
  if (process.env.CC_SESSIONS_HOST) env.host = process.env.CC_SESSIONS_HOST;
  if (process.env.CC_SESSIONS_LOG_LEVEL) env.logLevel = process.env.CC_SESSIONS_LOG_LEVEL;
  if (process.env.CC_SESSIONS_CLAUDE_BIN) env.claudeBin = process.env.CC_SESSIONS_CLAUDE_BIN;
  if (process.env.CC_SESSIONS_MAX_CONCURRENT) {
    env.maxConcurrentSessions = Number(process.env.CC_SESSIONS_MAX_CONCURRENT);
  }
  if (process.env.CC_SESSIONS_AUTH_TOKEN) env.authToken = process.env.CC_SESSIONS_AUTH_TOKEN;

  const merged = { ...raw, ...env };
  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const msgs = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid config: ${msgs}`);
  }

  const cfg = parsed.data;
  for (const dir of [cfg.dataDir, cfg.projectsDir, cfg.logsDir]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
  const sessionsDir = dirname(cfg.sessionsFile);
  if (!existsSync(sessionsDir)) mkdirSync(sessionsDir, { recursive: true });

  return cfg;
}

export const DEFAULT_CONFIG_PATH = join(homedir(), ".wechat-claude", "config.json");
