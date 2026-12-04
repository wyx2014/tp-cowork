# DSH 诊断信息

TP Cowork 统一诊断日志与问题上报归档模块（契约 v2 精简版：`redactionVersion: 2`、`schemaVersion: 2`、单档上限 10 MiB）。

## 架构与宿主协同

- **通过 `ctx.inject(['diagnostics'])` 对接宿主服务**：绝不调用 `ctx.provide('diagnostics')` 抢占 `deepseek-harness` 宿主服务名。无论宿主服务先加载还是后加载，本插件仅向其注册 `tpcowork` 环境快照贡献者（Hub 环境、登录状态、模型与兜底状态、网关 MCP 摘要、已安装技能摘要）与 `dsh-pet` 日志源（`$DSH_HOME/dsh-pet/logs.txt`），并在宿主就绪后自动停用本地降级写入。
- **旧宿主降级**：在未提供 `ctx.diagnostics` 的旧宿主或独立单测中，挂载本地文件日志（7 天 / 200 MB / 单文件 10 MB 滚动）及 `info` 级别限流 `stderr` 采集（每 10 秒最多 100 行，超出记录 `"omitted N stderr lines"`）。
- **仅用户主动触发**：绝不执行后台静默自动上报。

## 日志脱敏规则（`redactionVersion: 2`）

优先复用宿主 `ctx.get('diagnostics')?.maskSecrets`；本地降级工具与其保持一致，对结构化对象与会话 JSONL 执行递归结构化脱敏（不在 `JSON.stringify` 字符串上做破坏转义的正则替换）：
- **必须脱敏**：`Authorization`、`Proxy-Authorization`、`Cookie` / `Set-Cookie`、`x-api-key`、`x-tpcowork-key`、任意协议 URL 内 `user:pass@` 与敏感 query 参数、`sk-`、`gh[pousr]_`、`AKIA...`、`xox...`、`AIza...`、JWT 与 SkillHub 两段式 token（`eyJ...sig`）、PEM 私钥块，以及带 `[A-Z0-9_]*` 环境变量前缀的具名凭证键（如 `DSH_TPCOWORK_API_KEY`、`OPENAI_API_KEY`、`NEWAPI_MANAGEMENT_TOKEN`、`GITHUB_TOKEN` 等）。
- **明确保留排障字段**：`code`、`errCode`、`osCode`、`status`、`httpStatus`、`sessionId`、`turnId`、`requestId`、`traceId`、`runId`、`taskId`、`deviceId`、UUID 与 SHA-256。

## 诊断归档（`schemaVersion: 2`，单档 10 MiB）

本地「导出日志」默认不附带会话记录（`includeSession: false`）；仅当用户在某个会话右上角菜单选择「问题上报」时，默认勾选并仅附带当前这一个会话的脱敏记录（用户可取消勾选）。

打包器先按 `mtime` 与最近 24 小时时间窗预过滤文件，单遍压缩严格控制在 **10 MiB（`10,485,760` 字节）** 以内，超预算时统一按时间从最旧日志开始裁剪，并在 `manifest.json` 内联环境摘要与 `truncated` / `omittedLines` / `omittedTimeRange` 元数据，原子写入 `0600` 权限 ZIP 并加 single-flight 并发保护。

```text
manifest.json           # 供 SkillHub 轻量解析的唯一文件（含内联 environment、counts、topErrors、裁剪范围）
environment.json        # 完整脱敏环境快照
logs/                   # main.jsonl / host.jsonl / renderer.jsonl / mcp.jsonl
crashes/                # crash-*.log（如有）
session/                # 仅当在会话内主动勾选附带当前会话记录时包含
  session-meta.json
  session.v4.jsonl
```

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `logLevel` | `info` | 降级模式下写入文件的最低级别：`debug`、`info`、`warn`、`error` |
| `directory` | `$DSH_HOME/logs/host` | Host 日志目录 |
