TPCO-15 提供 MCP Host 管理与任务运行时模块；页面、聊天提交、默认安装和最终包入口分别由 T4、T6、T7 集成。

## 模块与构建

- Host：`src/host/mcp/index.ts`，导出 `Config`、`inject`、`applyMcpModule`、`ToolboxMcp`、`McpTaskRuntime`、`defaultMcpDefinitions`。
- Client codec：`src/host/mcp/remote.ts`，导出 `remoteContribution`。T4 在既有 Gateway 注册该 contribution，经 `remote.toolboxMcp` 调用；不创建独立连接或轮询器。
- 本模块的独立构建验证：`node plugins/tpcowork-toolbox/tests/build-mcp.mjs`，生成 `lib/mcp.js`、`lib/mcp-remote.js`。T7 将这两个入口纳入共享构建和 package exports，并在同一个 toolbox Host+Client bundle 组合内部模块；本任务不改共享页面、包入口或启动 patch。
- DSH 底层 `mcp-client` 增加作用域内 `mcp/connection-status` 事件及安全错误处理，仍由原生连接监督器、tools、resources、systemPrompt 执行。集成时必须同时纳入本分支的 DSH MCP 变更。
- 需要原生 DSH peers：`typert`、`settings`、`tools`、`credentials`；完整资源/提示体验还需已有的 `mcpResources`、`systemPrompt`。对应 package peers 包括 `dsh-mcp-client`、`dsh-scope`、`dsh-credentials`、`dsh-settings`、`schemastery`；均使用当前目标仓库版本，不添加 Python 网关。

## Profile 配置与管理

Host `Config` 包含：`settingsEntry`（默认 `toolbox-mcp`）、`settingsPath`（默认 `[]`）、volatile `servers`（`{ definition, revision }[]`）、volatile `removedBundled`、volatile `configRevision`（递增的配置版本计数器，默认 1）、`connectTimeoutMs`（默认 15000）。若嵌入 toolbox 的同一个 Loader entry，T7 传入该 entry id 及 MCP 配置对象的实际路径，例如 `settingsPath: ['mcp']`，必须以本模块 `Config` schema 组合，保留 volatile 属性。

配置由 DSH settings.mutate 保存为 profile patch。列表 revision 用于乐观并发，服务器 configRevision 用于首次提交固定配置；删除后重建也不会重用旧配置版本。配置及凭证变更关闭现存连接，调用方重新提交后才能使用新配置。直接维护 profile 的安装器也必须保留并递增版本，不能用同一 revision 覆盖不同定义。

独立 probe 也允许检测配置完整但已禁用的服务器；探测不会把它启用，能力始终留在临时隔离 scope 中。

Remote 方法：`inventory()`、`definition({id})`、`create({expectedRevision,definition,secretValues?})`、`update(...)`、`importDefinitions({expectedRevision,entries})`、`probeDraft({definition,secretValues?},signal)`、`setEnabled({expectedRevision,id,enabled})`、`remove({expectedRevision,id})`、`probe({id},signal)`。`secretValues` 仅用于写入，由 Host 存入新建的私有 DSH 凭证引用，不会出现在 definition、inventory、profile patch 或事件里；写配置失败会回收本次新建的凭证。`probeDraft` 在隔离 scope 中使用未保存配置和临时值，测试结束即清理，不写入配置或凭证。批量导入在同一次配置写入前检查全部条目、重名处理及目录版本。创建仅允许 custom origin，更新不能改 origin。默认项移除同时写入 `removedBundled`；T7 初始化和升级时必须尊重 tombstone、禁用状态和所有 custom 条目。

definition 的可选 `connectTimeout` / `toolTimeout` 分别以秒设置连接协商和工具调用超时；未配置的旧定义沿用运行时默认值。表单默认 15 / 30 秒，支持 1–300 / 1–600 秒。definition 只含命令/参数/地址、超时与凭证引用，没有 headers/env 实值字段。HTTP 地址拒绝 userinfo、query、fragment；凭证通过 `{ref,target,key}` 注入，支持 `env`、`header`、`url-query`。含凭证形状的启动参数拒绝保存。含非敏感 query 参数的自定义 URL 也需调整为无 query 端点。

`toolbox/changed` 通过现有 `toolboxChanges.watch` 推送失效通知。列表快照区分缺配置、禁用、探测失败、connecting/connected/disconnected/error；`readiness=ready` 表示本地配置齐全，不能当作部署服务已经联通。probe 真实协商和发现工具后关闭连接，返回 disconnected 与最近发现的 toolCount；只有任务运行持有连接。多个任务或独立 probe 的关闭不会覆盖另一任务仍连接的状态。

## T6 首次提交与清理

T6 将首次提交的 `TaskContext` 持久化后，在原生 Agent setup/执行前调用：

```ts
const lease = await ctx.toolboxMcpRuntime.openTask(context, agentCtx, taskSignal)
try {
  // 把 lease.signal 与 taskSignal 合并后交给原生任务驱动；异常断开/配置变化也会取消该信号。
  await runNativeTask(AbortSignal.any([taskSignal, lease.signal]))
} finally {
  await lease.close()
}
```

`agentCtx` 必须是该 session 的真实 DSH Agent scope，不能传 profile root。Host-only admission 不通过 Remote 开放。选择在该 Agent 首次打开后固定，重复并发打开、跨 session scope、重复 id、禁用及旧 configRevision 均拒绝。tools/resources/server instructions 通过原生 scope 注册；对超过 40 个工具的聚源 MCP（如 `juyuan-ds-mcp`），`openTask` 在任务作用域的 `system-prompt/assemble` 与 `tools.guard` 中按 `src/host/mcp/tool-filter.ts` 共享白名单裁剪为 32 个高频核心工具（覆盖公司、行情、指数、财报、估值、分红、公告、舆情与宏观），其余连接器（如 `ifind-ds-*`）与独立 `probe` 保持全量暴露；probe 使用独立、不被任何 Agent 继承的 scope。不把默认服务器放入 profile 根作用域的 `mcp-client` 配置，避免与 tpcowork-browser 全局重复注入。

运行结束、取消、异常断开、Agent scope 销毁、配置/凭证变化及模块卸载都会关闭连接并撤销能力；`close()` 幂等且等待清理。运行器必须观察 `lease.signal`，不能在 MCP 异常撤销后继续把任务记为成功。TaskContext 的持久化、重启 interrupted 状态和首次提交事务由 T6 负责；重启不自动重新建立旧任务连接。

## 对话按需发现与挂载（`<available_mcps>` + `use_mcp`）

为与 `@deepseek-ai/dsh-tool-skill` 的渐进式披露对齐，用户在普通聊天中即使不通过 `/connectors` 预选 MCP，模型也可按需发现并连接所有已启用且就绪的可见 MCP（托管 Streamable HTTP 与自定义 stdio/HTTP）：

- **轻量目录注入（`src/host/mcp/catalog-tool.ts`）**：`applyMcpModule` 在 `agent/pre-step` 检查 `ctx.tools.get('use_mcp', agent)` 可见性，对目录做 digest 去重后注入 `<system-reminder><available_mcps>...</available_mcps></system-reminder>`（含 `id`、`label` 及托管服务可选 `description`）；网关加载未完成时不发布不完整快照，登出/停用导致全部不可用时追加空目录作废旧列表。
- **按需挂载工具 `use_mcp({ id })`**：校验可见性、启用状态、非阻塞就绪状态与托管有效期后，复用 `connectRecord` 与 `filterOversizedMcpTools` 按 `(agent, serverId)` 幂等挂载到当前 Agent scope，并返回已注册的工具名列表；DSH `AgentLoop` 在同轮下一步自动重装工具供模型直接调用。
- **共存与自动释放**：动态挂载与 `/connectors` 预选（`openTask`）各自持有独立 child scope，同轮可叠加挂载多个 MCP 且对已挂载服务幂等返回；回合结束 `agent/status === 'idle'`、`agent/disposed`、登出/过期/切号、停用/修改/删除及凭证变更时自动关闭动态连接并撤销工具。专家团队 `synthesis`/`revision` 阶段通过 `tools.restrict({ deny: ['use_mcp'] })` 与 `filterTeamTools` 同时屏蔽工具和 `<available_mcps>`。

## 登录后的聚源连接

新版工具箱启动时清理旧版随包注册的 MCP，本地用户自建的连接继续由 DSH settings 管理。`defaultMcpDefinitions()` 仍可用于构造旧版定义以验证升级兼容。

Host 根据 SkillHub 下发的模型地址找到 New API，先以当前个人 Key 请求 `/api/mcp/my-servers` 获取已授权的 MCP 列表（网关没有该接口时退回只查询 `juyuan_api` 与 `juyuan`），再并发请求每个 `protocol_type` 为 `streamableHttp` 的条目的 `/api/mcp/my-servers/:name/direct-config`。响应字段：

| 字段 | 含义 |
|---|---|
| `name` / `display_name` / `protocol_type` | 服务标识、显示名、固定为 `streamableHttp` |
| `endpoint` | 不含 query、用户信息和 fragment 的 HTTP(S) 地址 |
| `query` | 上游 URL 上的 query 参数（如聚源的 `token`） |
| `headers` | 上游 headers（如财汇的 `X-Api-Key`、iFinD 的 `Authorization`） |
| `timeout` | 服务端配置的超时秒数 |
| `token` | 仅聚源：兼容旧版桌面，与 `query.token` 相同 |

New API 对持有授权的 Key 才下发配置，并拒绝非 `streamableHttp`、含用户信息或同名重复 query 的上游。桌面 Host 对端点再次校验，并拒绝非法 header 名或含换行的值。桌面 Host 用 `query` 和 `headers` 直接连接上游，执行探测、工具发现和任务中的工具调用。所有 Streamable HTTP 服务统一使用默认自动协议协商（若现代 2026-07-28 握手后工具列表响应不兼容，由底层 `dsh-mcp-client` 自动降级至 legacy 握手）。公开目录提供 `managed: true` 和连接状态，query 与 headers 保留在 Host 内存中。

多个受管服务同时存在，每个使用自己的目录标识（New API 服务名，须符合 `^[A-Za-z0-9_-]{1,32}$`，超长或不合法的会跳过）。本地自定义项占用同名时，受管项使用 `<name>_newapi`。重新下发配置时，未变化的服务保持原 `configRevision` 和已有任务连接，只有被移除或配置变化的服务会终止相关连接。单个服务的配置取不到时只跳过它，列表请求失败则撤下全部受管项。退出、账号切换和登录过期会撤下全部受管项并终止相关连接。New API 控制后续配置领取权限，上游负责令牌的有效期与撤销。直连不经过 New API 代理，因此不会扣减 `quota_per_call`。

本地自定义项的凭证由 DSH credentials.resolve 读取，远端只收到 configured/writable 标志。query/header/env 实值及编码形式会从底层诊断错误移除。受管项和本地自定义项的解析后凭证均只在 Host 工具作用域使用。

## 验证

本任务包含真实 Loader/profile/Gateway 的增删改、重启恢复及移除 tombstone 测试；本地 stdio 子进程和 Streamable HTTP 服务的真实协议协商、工具发现、header/query 注入、任务工具/资源/提示隔离、DSH 权限 guard、独立 probe、取消/超时/崩溃/禁用/卸载清理测试。测试使用隔离临时 profile 和虚构凭证，不读写桌面真实 profile，不调用外部默认服务。

2026-10-15 实际通过：

```sh
# worktree 根目录
node scripts/check-worktree.mjs
node plugins/tpcowork-toolbox/build.mjs --typecheck
node plugins/tpcowork-toolbox/build.mjs
node plugins/tpcowork-toolbox/tests/build-mcp.mjs
node plugins/tpcowork-toolbox/tests/artifact-smoke.mjs
node plugins/tpcowork-toolbox/tests/mcp-artifact-smoke.mjs
node deepseek-harness/node_modules/vitest/vitest.mjs run --config plugins/tpcowork-toolbox/vitest.config.ts
```

工具箱 7 文件、35 项通过（含 MCP 10 项和真实 profile 恢复 1 项）；最后补充禁用状态独立探测后，MCP 10 项再次通过。两个 smoke 分别验证编译的 Host/Client ModuleLoader 和编译 MCP Host/Gateway 的真实 stdio 探测及卸载。

```sh
# deepseek-harness 目录
npx --yes pnpm@11.28.5 run build:native-system
npx --yes pnpm@11.28.5 run build:lib:host
npx --yes pnpm@11.28.5 exec tsc -b packages/api/gateway/tsconfig.client.json packages/client/ui-layout packages/client/ui-sidebar
npx --yes pnpm@11.28.5 exec tsc -b packages/mcp/mcp-client
node node_modules/tsdown/dist/run.mjs --config-loader native --env.DSH_BUILD_FACE host --filter @deepseek-ai/dsh-mcp-client
npx --yes pnpm@11.28.5 exec vitest run packages/mcp/mcp-client/tests/apply.spec.ts packages/mcp/mcp-client/tests/reconnect.spec.ts packages/mcp/mcp-client/tests/server-context.spec.ts packages/mcp/mcp-client/tests/protocol.spec.ts packages/mcp/mcp-resources/tests/resources.spec.ts
npx --yes pnpm@11.28.5 exec tsx scripts/run-oxlint.ts packages/mcp/mcp-client/src/index.ts packages/mcp/mcp-client/src/connection.ts packages/mcp/mcp-client/src/tools.ts packages/mcp/mcp-client/src/transport.ts packages/mcp/mcp-client/src/redact.ts packages/mcp/mcp-client/tests/http-fixture.ts
```

DSH MCP 回归 5 文件、82 项通过，改动文件 lint 通过。产物 smoke 前还按 `docs/worktree-development.md` 在 `typert/registry`、`api/gateway`、`client/ui-layout`、`client/ui-sidebar` 包目录执行了 `pnpm exec tsdown --config-loader native`，并补构建 Gateway 实际依赖的 `client/connection` 包；均成功。完整 DSH Client 聚合检查仍沿用迁移记录中的桌面 TS6307 限制，本任务没有宣称其通过。
