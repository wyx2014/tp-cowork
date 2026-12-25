# `@tpcowork/dsh-web-search`

TP Cowork 纯 Host 网页搜索插件，在不修改 `deepseek-harness` 底座的前提下，通过 SkillHub 登录态拉取搜索配置到客户端内存，由客户端本机直连博查（Bocha）与百度千帆（Qianfan）并自动主备兜底；同时隐藏设置页中的「网页搜索」菜单并停用底座 DeepSeek 网页搜索与设置页。

## 功能组成

- **`cordis.patch.yml`**：
  - 将 `web` 的默认配置设置为 `searchProvider: tpcowork-hub` 与 `fetchProvider: http`（完整保留匿名公网 `web_fetch`）；
  - 停用 `web-search-deepseek`、`web-deepseek-api` 和 `ui-settings-web-search`。
- **Host（`src/host.ts`、`src/hub-provider.ts`、`src/direct-providers.ts`）**：
  - 向 `ctx.web` 注册唯一搜索提供方 `tpcowork-hub`，不暴露任何 `volatile` 配置项、secret schema 或前端设置页；
  - 复用 `credentialKey('toolbox-tpcoworkhub', 'session')` 中的 `{ endpoint, token }`（`payload.endpoint` 缺失时回落构建期 `TPCOWORK_HUB_ENV` 对应的 SkillHub 地址）和 `hubApiUrl()` 网关前缀逻辑；
  - 请求 `GET /tpcoworkapi/web-search/config`（`Authorization: Bearer <token>`、`Accept: application/json`、`X-Request-Id: <uuid>`、`redirect: 'error'`、10 秒超时）获取 `{ enabled, primary, providers }`，**仅缓存于进程内存**（绝不落盘、绝不写入凭证库或日志），缓存按 `(endpoint, token)` 隔离，TTL 为 5 分钟，并对并发查询执行在途去重（单次多 query 仅发 1 次配置请求）；
  - 监听 `credentials/record-updated` 并在登出、切号、401 或插件卸载时立即清空内存缓存；使用缓存配置命中上游 `401`/`403` 且缓存已超过 10 秒时，每轮搜索最多自动强制刷新 1 次配置实现 Key 轮换自愈；
  - 按 `config.providers` 顺序（`primary` 优先）由本机直连博查（`id: 'bocha'`）与百度千帆（`id: 'qianfan'`），单服务商 15 秒超时（双通道最坏 30 秒，远低于底座 `tool-web` 的 60 秒总预算），主通道失败自动无缝切换备通道；
  - 博查与千帆均支持默认路径补全与自定义内网反代路径原样透传；千帆自动按 Unicode 码点安全截断查询至 72 字符；合法 200 空结果返回 `{ sources: [], truncated: false }`；
  - 失败时通过 `ctx.logger.warn` 记录严格脱敏的诊断信息（`stage`、`provider`、`reason`、`requestId`、有界脱敏的 `serverCode`/`serverMsg`、`durationMs`、`failingOver`，优先采用服务端回传的 `X-Request-Id`/`X-Trace-Id`），用户侧仅展示温和简洁的中文提示，绝不泄露 `apiKey`、员工 `token`、内部地址或技术细节；
  - 启动后在 `ctx.settings` 可用时自动将老用户持久化的 `web.searchProvider`（`deepseek-official` / `deepseek-search-api` / `bocha` / `baidu`）迁移为 `tpcowork-hub`，并将 `web.fetchProvider`（`deepseek-fetch-api`）迁移为 `http`。

## 构建与测试

```sh
node plugins/tpcowork-web-search/build.mjs --typecheck
node plugins/tpcowork-web-search/build.mjs
npm --prefix plugins/tpcowork-web-search test
```
