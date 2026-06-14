import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";
import { randomUUID } from "node:crypto";
import { loadConfig, type Config, type SafetyLevel } from "./config.js";
import { StateStore } from "./state.js";
import { PolicyManager } from "./permission-policy.js";
import { SessionManager } from "./session-manager.js";

interface ToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const SERVER_INFO = {
  name: "cc-sessions",
  version: "0.1.0",
};

const PROTOCOL_VERSION = "2024-11-05";

function buildToolDefinitions(): ToolDef[] {
  return [
    {
      name: "create_session",
      description:
        "Create a new Claude Code session bound to a task name. Returns the session_id.",
      inputSchema: {
        type: "object",
        properties: {
          task_name: { type: "string", description: "Unique task name (filesystem-safe)" },
          initial_prompt: { type: "string", description: "First prompt to send to Claude Code" },
          safety_level: {
            type: "string",
            enum: ["strict", "edit", "full"],
            description: "strict=read-only, edit=+Write/Edit, full=all tools (default: strict)",
          },
          cwd: { type: "string", description: "Override working directory" },
        },
        required: ["task_name"],
      },
    },
    {
      name: "send_message",
      description: "Send a user message to an existing session.",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          text: { type: "string" },
        },
        required: ["session_id", "text"],
      },
    },
    {
      name: "list_sessions",
      description: "List all known sessions with status.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "get_session_status",
      description: "Get detailed status for one session.",
      inputSchema: {
        type: "object",
        properties: { session_id: { type: "string" } },
        required: ["session_id"],
      },
    },
    {
      name: "kill_session",
      description: "Terminate a session's Claude Code process and mark it killed.",
      inputSchema: {
        type: "object",
        properties: { session_id: { type: "string" } },
        required: ["session_id"],
      },
    },
    {
      name: "escalate_session",
      description: "Upgrade a session's safety_level (one-way: strict→edit→full). Restarts the Claude Code process.",
      inputSchema: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          to: { type: "string", enum: ["strict", "edit", "full"] },
        },
        required: ["session_id", "to"],
      },
    },
    {
      name: "acknowledge_alert",
      description: "Acknowledge the pending tool-use alert on a session.",
      inputSchema: {
        type: "object",
        properties: { session_id: { type: "string" } },
        required: ["session_id"],
      },
    },
    {
      name: "health_check",
      description: "Report server health: uptime, session counts, last persistence state.",
      inputSchema: { type: "object", properties: {} },
    },
  ];
}

export async function buildServer(config: Config, logger: pino.Logger): Promise<{
  fastify: FastifyInstance;
  sessionManager: SessionManager;
  shutdown: () => Promise<void>;
}> {
  const toolLogger = logger.child({ component: "mcp-tool" });
  const state = new StateStore(config.sessionsFile);
  const policy = new PolicyManager({
    projectsDir: config.projectsDir,
    alertOnTools: config.alertOnTools,
  });

  const startedAt = Date.now();

  const sessionManager = new SessionManager({
    config,
    state,
    policy,
    logger,
    events: {
      onAssistantText: (sid, task, text) => {
        logger.info({ sid, task, len: text.length }, "assistant text");
      },
      onAlert: (sid, task, message) => {
        logger.warn({ sid, task, message }, "tool-use alert");
      },
      onCrash: (sid, task, error) => {
        logger.error({ sid, task, error }, "session crashed");
      },
      onToolUse: (sid, task, name) => {
        logger.debug({ sid, task, name }, "tool use");
      },
    },
  });

  await sessionManager.recoverAll();

  const fastify = Fastify({
    logger: false,
  });

  fastify.get("/healthz", async () => {
    const all = sessionManager.listSessions();
    return {
      ok: true,
      uptime: Date.now() - startedAt,
      sessions: all.length,
      running: all.filter((s) => s.status === "running").length,
      crashed: all.filter((s) => s.status === "crashed").length,
      suspended: all.filter((s) => s.status === "suspended").length,
      lastPersistError: state.lastPersistError,
    };
  });

  // Auth hook for MCP endpoint
  fastify.addHook("onRequest", async (req, reply) => {
    if (req.url === "/healthz") return;
    if (!config.authToken) return;
    const header = req.headers.authorization ?? "";
    const expected = `Bearer ${config.authToken}`;
    if (header !== expected) {
      reply.code(401);
      return reply.send({ error: "unauthorized" });
    }
  });

  fastify.post("/mcp", async (req, reply) => {
    const body = req.body as JsonRpcRequest | JsonRpcRequest[] | null;
    if (!body) {
      reply.code(400);
      return { error: "empty body" };
    }
    const batch = Array.isArray(body) ? body : [body];
    const responses: JsonRpcResponse[] = [];
    for (const req of batch) {
      const res = handleJsonRpc(req, sessionManager, startedAt, toolLogger);
      if (res) responses.push(res);
    }
    if (!Array.isArray(body)) {
      if (responses.length === 0) {
        reply.code(202);
        return {};
      }
      return responses[0];
    }
    if (responses.length === 0) {
      reply.code(202);
      return {};
    }
    return responses;
  });

  const shutdown = async () => {
    logger.info("shutting down");
    await sessionManager.shutdown();
    await fastify.close();
  };

  return { fastify, sessionManager, shutdown };
}

function handleJsonRpc(
  req: JsonRpcRequest,
  manager: SessionManager,
  startedAt: number,
  toolLogger: pino.Logger,
): JsonRpcResponse | null {
  const id = req.id ?? null;

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: SERVER_INFO,
        capabilities: { tools: { listChanged: false } },
      },
    };
  }

  if (req.method === "notifications/initialized") {
    return null;
  }

  if (req.method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: buildToolDefinitions() },
    };
  }

  if (req.method === "tools/call") {
    const params = req.params ?? {};
    const name = params.name as string | undefined;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    if (!name) {
      return errResponse(id, -32602, "missing tool name");
    }
    try {
      const result = dispatchTool(name, args, manager, startedAt);
      toolLogger.info({ name, args }, "tool call succeeded");
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        },
      };
    } catch (err) {
      toolLogger.warn({ name, args, err: (err as Error).message }, "tool call failed");
      return errResponse(id, -32000, (err as Error).message);
    }
  }

  return errResponse(id, -32601, `method not found: ${req.method}`);
}

function dispatchTool(
  name: string,
  args: Record<string, unknown>,
  manager: SessionManager,
  startedAt: number,
): unknown {
  switch (name) {
    case "create_session": {
      const taskName = requireString(args, "task_name");
      const safetyLevel = (args.safety_level as SafetyLevel | undefined) ?? undefined;
      const rec = manager.createSession({
        taskName,
        initialPrompt: typeof args.initial_prompt === "string" ? args.initial_prompt : undefined,
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
        safetyLevel,
      });
      return {
        session_id: rec.sessionId,
        task_name: rec.taskName,
        cwd: rec.cwd,
        safety_level: rec.safetyLevel,
        status: rec.status,
      };
    }
    case "send_message": {
      const sessionId = requireString(args, "session_id");
      const text = requireString(args, "text");
      const r = manager.sendMessage(sessionId, text);
      return r;
    }
    case "list_sessions": {
      return { sessions: manager.listSessions() };
    }
    case "get_session_status": {
      const sessionId = requireString(args, "session_id");
      const s = manager.getStatus(sessionId);
      if (!s) throw new Error("session not found");
      return s;
    }
    case "kill_session": {
      const sessionId = requireString(args, "session_id");
      return manager.killSession(sessionId);
    }
    case "escalate_session": {
      const sessionId = requireString(args, "session_id");
      const to = requireString(args, "to") as SafetyLevel;
      if (!["strict", "edit", "full"].includes(to)) throw new Error("invalid safety_level");
      return manager.escalateSession(sessionId, to);
    }
    case "acknowledge_alert": {
      const sessionId = requireString(args, "session_id");
      return manager.acknowledgeAlert(sessionId);
    }
    case "health_check": {
      const all = manager.listSessions();
      return {
        ok: true,
        uptime_s: Math.floor((Date.now() - startedAt) / 1000),
        sessions: all.length,
        running: all.filter((s) => s.status === "running").length,
        crashed: all.filter((s) => s.status === "crashed").length,
        suspended: all.filter((s) => s.status === "suspended").length,
        pid: process.pid,
      };
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v) throw new Error(`missing required string argument: ${key}`);
  return v;
}

function errResponse(
  id: string | number | null,
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({
    name: "cc-sessions",
    level: config.logLevel,
    transport:
      process.env.NODE_ENV !== "production"
        ? { target: "pino-pretty", options: { colorize: true } }
        : undefined,
  });

  const { fastify, shutdown } = await buildServer(config, logger);

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "received signal, shutting down");
    try {
      await shutdown();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, "error during shutdown");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

  try {
    await fastify.listen({ host: config.host, port: config.port });
    logger.info(
      { host: config.host, port: config.port, dataDir: config.dataDir },
      "cc-sessions listening",
    );
  } catch (err) {
    logger.error({ err }, "failed to listen");
    process.exit(1);
  }
}

void main();
