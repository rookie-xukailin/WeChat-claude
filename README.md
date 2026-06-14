# wechat-claude

通过微信（个人号）远程管理 MacBook 上多个 Claude Code 会话的中间层。

## 架构

```
[手机微信（个人号）]
       ↕ iLink 协议
[OpenClaw Gateway + ClawBot 微信插件]   ← launchd 守护
       ↕ HTTP/SSE MCP（127.0.0.1:8787）
[cc-sessions HTTP MCP Server]           ← 本项目，独立 launchd 守护
       ↕ spawn + stdin/stdout (stream-json)
[Claude Code Session 1] [Session 2] ... [Session N]
```

## 目录

- `src/` — cc-sessions MCP server 主代码
- `poc/` — Claude Code stream-json I/O POC 脚本
- `scripts/` — launchd plist 安装、OpenClaw 引导
- `test/` — 单元测试
- `docs/` — 设计文档

## 开发

```bash
npm install
npm run typecheck
npm run test
npm run dev   # 本地启动
```

## 部署

详见 `scripts/setup-launchd.sh`。

## 配置

`~/.wechat-claude/config.json`，参考 `src/config.ts` 的 schema。
