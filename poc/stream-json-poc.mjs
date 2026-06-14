import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const sessionId = randomUUID();
const cwd = process.argv[2] || process.cwd();

console.log(`[POC] session=${sessionId} cwd=${cwd}`);

const child = spawn(
  "claude",
  [
    "-p",
    "--verbose",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--include-partial-messages",
    "--session-id", sessionId,
    "--permission-mode", "plan",
  ],
  { cwd, stdio: ["pipe", "pipe", "pipe"] },
);

const rl = createInterface({ input: child.stdout });
const errRl = createInterface({ input: child.stderr });

const eventCounts = {};
const pendingPermissions = new Map();

function send(obj) {
  child.stdin.write(JSON.stringify(obj) + "\n");
}

function approve(requestId, behavior = "allow") {
  send({ type: "permission_request_response", request_id: requestId, behavior });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let evt;
  try { evt = JSON.parse(line); } catch { console.log("[stdout-raw]", line); return; }
  const t = evt.type || "unknown";
  eventCounts[t] = (eventCounts[t] || 0) + 1;
  console.log(`[EVT:${t}] ${JSON.stringify(evt).slice(0, 500)}`);
});

errRl.on("line", (line) => console.error(`[stderr] ${line}`));

child.on("exit", (code, sig) => {
  console.log(`[POC] child exit code=${code} sig=${sig}`);
  console.log("[POC] event counts:", eventCounts);
  console.log("[POC] pending permission count:", pendingPermissions.size);
});

setTimeout(() => {
  console.log("[POC] sending first user message (asks Claude to run ls)");
  send({
    type: "user",
    message: { role: "user", content: [{ type: "text", text: "run `ls /tmp` via the Bash tool and report what you see" }] },
    session_id: sessionId,
  });
}, 500);

setTimeout(() => {
  console.log("[POC] shutting down (timeout)");
  child.stdin.end();
}, 60000);
