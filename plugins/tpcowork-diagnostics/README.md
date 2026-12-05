# DSH 诊断信息

TP Cowork 自包含统一诊断日志与问题上报归档插件（方案 A，契约 v2 精简版：`redactionVersion: 2`、`schemaVersion: 2`、单档上限 10 MiB），完全不依赖 `deepseek-harness` 诊断服务或额外 preload 接口。

## 自包含架构

- **Host 滚动 JSONL 与 `ctx.tpcoworkDiagnostics` 服务（`src/host.ts`）**：
  - 将结构化日志写入 `$DSH_HOME/logs/host/host-YYYY-MM-DD.jsonl`（权限 `0o600`、单文件 10 MiB 滚动、保留 7 天 / 200 MiB）。
  - 向 Cordis 挂载 `FileExporter` 并显式配置 `levels: { default: 2 }`（对应 Cordis `LoggerLevel.WARN`，同时完整捕获 `ERROR(0)`、`INFO(1)`、`WARN(2)` 及 `deepseek-harness` 内的 `llm-*`、`mcp-client`、`core/tools` 日志），回放 `ctx.logger.buffer` 启动日志。
  - 直接订阅 `ctx.on('agent/error')` 记录结构化 `module: 'agent', level: 'error'` 日志；拦截 Host `process.stderr` 记录 `level: 'info'` 并按 100 行 / 10 秒限流（超限记 `"omitted N stderr lines"`，卸载时还原）。
  - 提供内部服务 `ctx.tpcoworkDiagnostics`（`log`、`maskSecrets`、`redactValue`、`registerEnvironmentContributor`、`registerLogSource`、`collectBundle`），默认注册 `tpcowork` 环境快照贡献者与 `dsh-pet` 日志源。
- **Electron 主进程与渲染进程采集（`src/desktop.ts`，随 `tpcowork-browser/lib/desktop.js` 加载，零 `@deepseek-ai/cordis` 依赖）**：
  - 启动时原子写出 `$DSH_HOME/logs/desktop-runtime.json`（`0o600`），向 Host `collectBundle` 传递 Electron `logsDir` 与 App/Electron/Chrome/OS 版本元信息。
  - 在 `app.getPath('logs')` 下维护共享 7 天 / 200 MiB 配额的 `main-YYYY-MM-DD.jsonl` 与 `renderer-YYYY-MM-DD.jsonl`。
  - 通过 `process.on('uncaughtExceptionMonitor')` 记录主进程未捕获异常与未处理 Rejection（仅记日志，不调用 `reportFatal` 且不改变退出语义）；监听 `child-process-gone`、`render-process-gone` 及窗口 `webContents` 的 `console-message`（`warn`/`error`）、`unresponsive`、`did-fail-load`、`preload-error`。
  - 通过既有 `browserAutomation.request('diagnostics', payload)` 通道处理 `logRendererEvent`（限流写 `renderer-*.jsonl`）、`feedbackScreenshot` 与 `export`（隐私确认 + 原生保存框，生成 `includeSession: false` 的 10 MiB 诊断包）。
- **仅用户主动触发**：绝不执行后台静默自动上报。

## 日志脱敏规则（`redactionVersion: 2`）

对所有日志、环境快照与会话 JSONL 执行递归结构化脱敏（绝不对 `JSON.stringify` 字符串跑正则破坏转义）：
- **必须脱敏**：`Authorization`、`Proxy-Authorization`、`Cookie` / `Set-Cookie`、`x-api-key`、`x-tpcowork-key`、任意协议 URL 内 `user:pass@` 与敏感 query 参数、`sk-`、`gh[pousr]_`、`AKIA...`、`xox...`、`AIza...`、JWT 与 SkillHub 两段式 token（`eyJ...sig`）、PEM 私钥块，以及带 `[A-Z0-9_]*` 环境变量前缀的具名凭证键（如 `DSH_TPCOWORK_API_KEY`、`OPENAI_API_KEY`、`NEWAPI_MANAGEMENT_TOKEN`、`GITHUB_TOKEN` 等）。
- **明确保留排障字段**：`code`、`errCode`、`osCode`、`status`、`httpStatus`、`sessionId`、`turnId`、`requestId`、`traceId`、`runId`、`taskId`、`deviceId`、UUID 与 SHA-256。

## 诊断归档（`schemaVersion: 2`，单档 10 MiB）

本地「导出日志」（帮助菜单 / 通用设置）与非会话页上报默认不附带会话记录（`includeSession: false`）；仅当用户在某个会话右上角菜单选择「问题上报」时，默认勾选并仅附带当前这一个会话（及其 subagents）的脱敏记录（通过 `ctx.get('sessionPersistence')` 优先读取，单会话磁盘读取兜底，用户可取消勾选）。

打包器先按 `mtime` 与最近 24 小时时间窗预过滤文件（纯文本日志源如 `dsh-pet/logs.txt` 与旧版 `dsh-*.log` 按行内时间戳严格过滤并保留真实日志级别，丢弃过期旧版启动头，并对 `dsh-pet/logs.txt` 等附属日志源中与 `host-*.jsonl` Cordis 日志在 2 秒内镜像重复的记录去重），单遍压缩严格控制在 **10 MiB（`10,485,760` 字节）** 以内，超预算时统一按时间从最旧日志开始裁剪，并在 `manifest.json` 内联环境摘要与 `truncated` / `omittedLines` / `omittedTimeRange`、`topErrors`（聚合 key 对 `durationMs`/`delayMs`/`retry #`/`attempt`/`op`/`pid`/UUID 等动态值归一化并保留最新样本 `ts` 与 `msg`，按 `count DESC, ts DESC` 排序）元数据，流式原子写入 `0o600` 权限 ZIP 并加 single-flight 并发保护。

```text
manifest.json           # 供 SkillHub 轻量解析的唯一文件（含内联 environment、counts、topErrors、裁剪范围）
environment.json        # 完整脱敏环境快照
logs/                   # main.jsonl / host.jsonl / renderer.jsonl / mcp.jsonl
crashes/                # crash-*.log（如有）
session/                # 仅当在会话内主动勾选附带当前会话记录时包含
  session-meta.json
  session.v4.jsonl
  subagents/<id>/session.v4.jsonl
```

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `logLevel` | `info` | Host JSONL 写入最低级别：`debug`、`info`、`warn`、`error` |
| `directory` | `$DSH_HOME/logs/host` | Host 日志目录 |
