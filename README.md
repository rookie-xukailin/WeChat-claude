# wechat-claude

通过微信（个人号）远程管理 MacBook 上多个 Claude Code 会话的中间层。

```
[手机微信（个人号）]
       ↕ iLink 协议
[OpenClaw Gateway + ClawBot 微信插件]   ← launchd 守护；用 DeepSeek 当 LLM
       ↕ HTTP/SSE MCP（127.0.0.1:8787）
[cc-sessions HTTP MCP Server]           ← 本项目，独立 launchd 守护
       ↕ spawn + stdin/stdout (stream-json)
[Claude Code Session 1] [Session 2] ... [Session N]
```

关键设计：**OpenClaw 只做转发和决策**，代码分析/修改/执行都交给 Claude Code 会话。DeepSeek 用的 API key 和 Claude Code 用的 API key 是分开的，互不干扰。

## 目录

- `src/` — cc-sessions MCP server 主代码
- `scripts/setup-launchd.sh` — cc-sessions 的 launchd 安装脚本
- `scripts/openclaw-restart.sh` — OpenClaw 重启 + MCP reload 一键脚本（**改完配置后必跑**）
- `poc/` — Claude Code stream-json I/O POC 脚本
- `test/` — 单元测试
- `docs/` — 设计文档

## 前置要求

- macOS（用 launchd 守护）
- Node ≥ 22
- DeepSeek API Key（OpenClaw 的 LLM，https://platform.deepseek.com）
- Claude Code CLI 已安装并登录（`claude` 命令可用）
- 个人微信号（用来扫码授权 ClawBot）

## 安装全流程

### Step 1：安装并配置 OpenClaw

```bash
npm install -g openclaw@latest
openclaw --version

# 引导配置（填 DeepSeek API Key、选模型、设 gateway 端口等）
openclaw onboard

# 启用 launchd 守护，开机自启
openclaw gateway install
openclaw gateway restart
```

`openclaw onboard` 跑完后，`~/.openclaw/openclaw.json` 里会有 DeepSeek provider 配置。模型默认走 `deepseek/deepseek-v4-flash`，可按需换成 `deepseek-v4-pro`。

### Step 2：接入个人微信

打开 OpenClaw Dashboard（通常 `http://localhost:18789/`）：

1. 找「插件市场 / 消息渠道」
2. 安装「微信」插件（openclaw-weixin / ClawBot）
3. 用手机微信扫码授权
4. 验证：手机微信给 OpenClaw 助手好友发「hello」，能在 Dashboard 看到入站消息

### Step 3：装 cc-sessions（本项目）

```bash
cd ~/wechat-claude
npm install
npm run typecheck   # 应无输出
npm run test        # 26 passed
npm run build       # 生成 dist/
```

### Step 4：生成 auth token 并写配置

```bash
TOKEN=$(openssl rand -hex 32)
echo "your token: $TOKEN"

mkdir -p ~/.wechat-claude
cat > ~/.wechat-claude/config.json <<EOF
{
  "authToken": "$TOKEN",
  "claudeBin": "$(command -v claude)"
}
EOF
```

### Step 5：安装 cc-sessions 的 launchd 守护

```bash
bash scripts/setup-launchd.sh install
bash scripts/setup-launchd.sh status
# 应看到 "loaded" 和 "healthz: ok"
```

### Step 6：在 OpenClaw 注册 cc-sessions 为 MCP server

编辑 `~/.openclaw/openclaw.json`，加入（用 Step 4 生成的 token）：

```json
{
  "mcp": {
    "servers": {
      "cc-sessions": {
        "enabled": true,
        "transport": "streamable-http",
        "url": "http://127.0.0.1:8787/mcp",
        "headers": {
          "Authorization": "Bearer <STEP_4_TOKEN>"
        },
        "connectionTimeoutMs": 5000,
        "requestTimeoutMs": 120000
      }
    }
  }
}
```

校验并 reload：

```bash
openclaw config validate
openclaw mcp probe    # 应看到 "cc-sessions: 8 tools"
```

### Step 7：剥夺 OpenClaw 的本地工具集（**关键**）

OpenClaw 默认 `tools.profile=coding`，会把 `read`/`grep`/`exec` 等本地工具交给 DeepSeek。DeepSeek 看到自己手上有工具就会**绕过 Claude Code 直接干活**。

编辑 `~/.openclaw/openclaw.json`：

```json
{
  "tools": {
    "profile": "messaging",
    "deny": ["group:fs", "group:runtime", "group:web"]
  }
}
```

- `profile=messaging` 收窄基线
- `deny` 三组是双保险：禁掉文件读写、命令执行、网页抓取
- cc-sessions 的 MCP 工具不在这些组里，不受影响

校验：

```bash
openclaw config validate
bash scripts/openclaw-restart.sh        # 重启 + reload + 状态
# 应看到 "cc-sessions: 8 tools"，且 DeepSeek 只能看到 cc-sessions__* 工具
```

### Step 8：在 OpenClaw workspace 加行为约束

物理剥夺工具后，再补一道 prompt 约束。在 `~/.openclaw/workspace/AGENTS.md` 末尾追加：

```markdown
## cc-sessions Control (MUST FOLLOW)

### 关键路由规则

用户消息包含以下短语时，必须调用对应的 cc-sessions 工具，不许自己分析代码：

| 用户说 | 工具 |
|---|---|
| 任务列表 / 在做什么 | `cc-sessions__list_sessions` |
| 新建任务 X / 创建任务 X | `cc-sessions__create_session(task_name="X", ...)` |
| 给 X 发 Y / 让 X ... | `cc-sessions__send_message(session_id=<lookup>, text="...")` |
| 终止 X / 停掉 X | `cc-sessions__kill_session(session_id=<lookup>)` |
| X 怎么样了 | `cc-sessions__get_session_status(session_id=<lookup>)` |
| 让 X 也能改文件 | `cc-sessions__escalate_session(session_id=<lookup>, to="edit")` |

### 🚫 不干预原则

一旦任务交给 Claude Code，OpenClaw 只做传话筒：
- ✅ 只转发用户指令给对应 session
- ✅ 把 Claude Code 返回的结果如实转达给用户
- ❌ 不自己 read/grep 代码
- ❌ 不直接给技术方案
- ❌ 不反复 poll `get_session_status` 等结果（调完 `send_message` 立即回用户一句「已转发」即可）
```

也可以参考 `~/.openclaw/workspace/skills/cc-sessions-control/SKILL.md`（首次启动时自动注入）。

### Step 9：端到端验证

手机微信给 OpenClaw 助手发：

1. `任务列表` → DeepSeek 应调 `cc-sessions__list_sessions`，用一句中文总结
2. `新建任务 hello：写一个 Python hello world` → 应调 `cc-sessions__create_session`，返回 `session_id` 并一句话确认
3. 给 `hello` 发：`加上一行打印你的名字` → 应调 `cc-sessions__send_message`，回复「已转发给 hello」

## 日常运维

```bash
# 改完 openclaw.json 或 cc-sessions 代码后，一键重启 + MCP reload
bash scripts/openclaw-restart.sh

# cc-sessions 日志
tail -f ~/.wechat-claude/logs/cc-sessions.stdout.log

# OpenClaw 日志
tail -f /tmp/openclaw/openclaw-$(date +%F).log

# 当前 sessions
curl -s http://127.0.0.1:8787/healthz
cat ~/.wechat-claude/sessions.json

# 单元测试
npm run test

# 重新构建（改完 src/ 后）
npm run build && bash scripts/setup-launchd.sh restart
```

## 故障排查

### `Tool cc-sessions__* not found`

OpenClaw agent runtime 缓存了空的工具列表，但 `mcp probe` 还能看到工具。跑：

```bash
bash scripts/openclaw-restart.sh reload
# 或单独：openclaw mcp reload
```

每次 `openclaw gateway restart` 或改 openclaw.json 后都建议跑一次。

### `⚠️ Agent couldn't generate a response. Note: some tool actions may have already been executed`

DeepSeek 调了有副作用的工具（如 `cc-sessions__send_message`）后没续写最终回复。本项目已在工具返回值末尾追加 `[FORWARDER HINT]` 引导 DeepSeek 续写。如果仍偶发，可换 `deepseek-v4-pro` 或退回 Claude。

### OpenClaw 自己抢活（绕过 Claude Code 直接读代码/跑命令）

`tools.profile` 没生效或被覆盖。检查：

```bash
openclaw config get tools
# 应输出 profile=messaging + deny 三个 group
```

### cc-sessions 启动失败 / 端口被占

```bash
lsof -iTCP:8787 -sTCP:LISTEN
launchctl list | grep wechat-claude
bash scripts/setup-launchd.sh status
```

如果 launchd 显示 PID 为 `-` 但端口仍被占，是手动 `npm run dev` 的进程没退；用 `pkill -f 'dist/index.js'` 清掉再 `launchctl kickstart -k gui/$(id -u)/com.wechat-claude.cc-sessions`。

### Claude Code 子进程 `spawn claude ENOENT`

`config.claudeBin` 路径不对。`~/.wechat-claude/config.json` 的 `claudeBin` 必须指向真实路径（`command -v claude`）。

## 已知限制

- Claude Code headless 不会发 permission_request，权限是「事前配置 + 事后告警」模式，不能像 CLI 那样逐条审批
- 中间 Agent 用 DeepSeek，对工具调用的把握时好时坏；如果效果差可换 Kimi/Qwen 或退回 Claude
- DeepSeek 调完工具偶有忘记续写最终回复的倾向，本项目通过返回值 hint 缓解，但无法完全消除

## 开发

```bash
npm install
npm run typecheck
npm run test
npm run dev   # 本地启动（不走 launchd）
```

## 部署

详见 `scripts/setup-launchd.sh`。
