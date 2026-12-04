# DSH 诊断信息

TP Cowork 统一诊断日志与问题上报归档模块（契约 v2：`redactionVersion: 2`、`schemaVersion: 2`）。

## 架构与宿主协同

- **优先对接宿主统一服务**：当 `deepseek-harness` 宿主已提供 `ctx.get('diagnostics')` 时，本插件 Host 入口不再重复挂载第二份 `FileExporter` 或 `tapStderr`，改为复用宿主服务并注册 `tpcowork` 环境快照贡献者（由 `tpcowork-toolbox` / `tpcowork-core` 提供：Hub 环境与 Origin、登录通道与状态、当前模型与兜底状态、网关 MCP 列表状态、已安装技能摘要）。
- **旧宿主安全降级**：当旧宿主或独立单测环境未提供 `ctx.get('diagnostics')` 时，本插件挂载升级版降级实现并提供兼容的 `ctx.diagnostics` 服务（保留 7 天 / 200 MB / 单文件 10 MB 滚动、`host-YYYY-MM-DD.jsonl` 结构化日志、`dsh-YYYY-MM-DD(.error).log` 兼容日志与 `collectBundle()`）。
- **仅用户主动上报**：绝不执行任何后台静默自动上报。

## 日志文件与脱敏规则（`redactionVersion: 2`）

| 来源 | 位置 | 内容 |
| --- | --- | --- |
| Host（降级或宿主统一） | `$DSH_HOME/logs/host/` | `host-YYYY-MM-DD.jsonl`、`dsh-YYYY-MM-DD(.error).log`、Host `stderr` |
| 桌面主进程（随浏览器插件桌面载荷加载） | `app.getPath('logs')` | `main-YYYY-MM-DD.jsonl`、`dsh-YYYY-MM-DD(.error).log`、子进程/渲染进程异常、浏览器导航/页面故障、手动导出记录 |
| 桌宠日志 | `$DSH_HOME/dsh-pet/logs.txt` | 通过 `diagnostics.registerLogSource('dsh-pet', ...)` 纳入诊断归档 |

脱敏规则（写盘前与打包前均执行）：
- **必须脱敏**：`Authorization`、`Proxy-Authorization`、`Cookie` / `Set-Cookie`、`x-api-key`、`x-tpcowork-key`、URL 内 `user:pass@` 与敏感 query 参数、`sk-` 模型密钥、JWT（`eyJ...`）、PEM 私钥块、具名凭证键值（`apiKey` / `accessToken` / `refreshToken` / `secret` / `password` / `privateKey` / `managementToken` / `authToken` / `sessionToken` 等）。
- **明确保留排障字段**：`code`、`errCode`、`osCode`、`status`、`httpStatus`、`session`、`sessionId`、`turnId`、`requestId`、`traceId`、`runId`、`taskId`、`deviceId`、UUID 与 SHA-256 哈希。
- **截断安全**：超长文本按 Unicode 码点 / UTF-8 字符边界截断并追加 `...[truncated]`，不劈断多字节字符或代理对。

## 诊断包归档（`schemaVersion: 2`，上限 50 MiB）

归档目录结构：

```text
manifest.json
environment.json
logs/
  main.jsonl
  host.jsonl
  renderer.jsonl
  mcp.jsonl
crashes/
  crash-*.log
  pnpm-failed-*.log
session/                              # 仅当 includeSession=true 且指定 sessionId 时生成
  session-meta.json
  session.v4.jsonl
  subagents/<subagentId>/session.v4.jsonl
```

分级配额规则（默认最近 24 小时窗口，压缩后严格不超过 `maxCompressedBytes`，默认 50 MiB，413 降级 `compact` 为 8 MiB）：
1. **P0（永不挤掉）**：`manifest.json`、`environment.json`、`crashes/*`、24h 内全部 `error` 与 `warn` 日志（彻底修复旧版 480 KB 共享配额跳过 `.error.log` 的缺陷）。
2. **P1**：`session/session-meta.json`、`session/session.v4.jsonl` 及子代理 `session/subagents/*/session.v4.jsonl`（全量脱敏，默认排除大型二进制媒体文件）。
3. **P2**：剩余压缩配额按时间倒序保留最新 `info` / `debug` 日志，裁剪项记录于 `manifest.json` 的 `files[].truncated` 与 `omitted[]`。

## 开发与校验

```bash
node build.mjs --typecheck
node build.mjs
node ../tpcowork-browser/build.mjs --install-native
npm --prefix plugins/tpcowork-diagnostics test
```
