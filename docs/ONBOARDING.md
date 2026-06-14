# 接入指南（明天你要做的）

cc-sessions 已经实现并验证，但和 OpenClaw + 微信的接入需要人工步骤。按顺序跑。

## Step 0：确认本地已就绪

```bash
cd ~/wechat-claude
npm run typecheck   # 应该无输出
npm run test        # 26 passed
npm run build       # 生成 dist/
```

## Step 1：安装并配置 OpenClaw

```bash
# 装 OpenClaw（要求 Node ≥ 22，你已经有 26）
npm install -g openclaw@latest
openclaw --version

# 引导配置（会问 LLM API Key 等）
openclaw onboard

# 启用 launchd 守护
openclaw gateway install
openclaw gateway restart
```

准备好的 API Key：
- DeepSeek（作为 OpenClaw 的中间 Agent LLM）：https://platform.deepseek.com
- Anthropic（Claude Code 本身）：你应该已经有了

## Step 2：接入个人微信

在 OpenClaw 的 Web UI 里（onboard 结束时打印的地址，通常 `http://localhost:7777`）：

1. 找「插件市场」或「消息渠道」
2. 安装「微信」插件（ClawBot）
3. 用手机微信扫码授权
4. 验证：手机微信给 OpenClaw 助手好友发「hello」，能在 OpenClaw 日志看到

## Step 3：注册 cc-sessions 为 OpenClaw MCP server

在 OpenClaw 配置里加（具体路径看 `openclaw onboard` 给的提示）：

```json
{
  "mcpServers": {
    "cc-sessions": {
      "transport": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN>"
      }
    }
  }
}
```

生成 token：

```bash
TOKEN=$(openssl rand -hex 32)
echo "your token: $TOKEN"
# 把这个 token 写到 ~/.wechat-claude/config.json 的 authToken 字段
```

## Step 4：安装 cc-sessions 的 launchd 守护

```bash
# 在 ~/wechat-claude 目录下
npm run build

# 生成 token 并写入 config（如果上一步没做）
mkdir -p ~/.wechat-claude
cat > ~/.wechat-claude/config.json <<EOF
{
  "authToken": "<上一步生成的 token>"
}
EOF

# 安装 launchd
bash scripts/setup-launchd.sh install

# 验证
bash scripts/setup-launchd.sh status
# 应该看到 "loaded" 和 "healthz: ok"
```

## Step 5：在 OpenClaw 里给 LLM 写系统提示

OpenClaw 接入 cc-sessions 后，DeepSeek 需要知道怎么用这些工具。在 OpenClaw 的 LLM 系统提示里加：

```
你是微信助手，通过 cc-sessions MCP 工具管理 MacBook 上的 Claude Code 会话。

工具用途：
- create_session(task_name, initial_prompt, safety_level="strict"|"edit"|"full")
  → 新建一个 Claude Code 任务，返回 session_id
- send_message(session_id, text) → 给已有任务追加输入
- list_sessions() → 看所有任务状态
- get_session_status(session_id) → 详细状态
- kill_session(session_id) → 终止任务
- escalate_session(session_id, to) → 提升权限（strict→edit→full），重启
- acknowledge_alert(session_id) → 确认告警
- health_check() → 服务健康

行为规则：
- 用户消息「新建任务 X：Y」→ create_session(task_name="X", initial_prompt="Y")
- 用户后续给任务 X 发指令 → send_message(对应 session_id, ...)
- 用户消息「任务列表」「在做什么」→ list_sessions()
- 收到告警消息时 → 转发到微信让用户决定 kill 还是 acknowledge
- 安全级别默认 strict（只读）；用户明确要求改文件 → escalate 到 edit；要求执行命令 → 进一步确认
```

## Step 6：端到端验证

手机微信给 OpenClaw 助手发：

1. `新建任务 hello：写一个 Python hello world` 
   → 应该看到 Claude Code 启动、写文件、返回结果
2. `任务列表`
   → 应该看到 hello 任务，状态 completed
3. `新建任务 rmtest：删除 /tmp 下所有 .log 文件`
   → 应该收到告警（safety_level=strict 拒绝 Bash）
4. `把 rmtest 升级到 full 权限`
   → escalate_session 后再发指令

## 故障排查

- cc-sessions 不响应：`bash scripts/setup-launchd.sh status` → 看 healthz
- Claude Code 进程没起：`tail -f ~/.wechat-claude/logs/cc-sessions.stderr.log`
- 微信消息收不到：查 OpenClaw 的日志（`tail -f ~/.openclaw/logs/gateway.log` 或类似路径）
- session 状态异常：`cat ~/.wechat-claude/sessions.json`

## 已知限制

- Claude Code headless 不会发 permission_request（POC 实测确认），所以权限是「事前配置 + 事后告警」模式，不能像 CLI 那样逐条审批
- 中间 Agent 用 DeepSeek 等非 Claude 模型，效果取决于模型对工具调用的把握；如果效果不好可以换 Kimi/Qwen 或退回 Claude
