# `@tpcowork/dsh-web-search`

TP Cowork 纯 Host 网页搜索插件，在不修改 `deepseek-harness` 底座的前提下，通过 SkillHub 统一代理接口提供 `web_search` 能力，隐藏设置页中的「网页搜索」菜单并停用底座 DeepSeek 网页搜索与设置页。

## 功能组成

- **`cordis.patch.yml`**：
  - 将 `web` 的默认配置设置为 `searchProvider: tpcowork-hub` 与 `fetchProvider: http`（完整保留匿名公网 `web_fetch`）；
  - 停用 `web-search-deepseek`、`web-deepseek-api` 和 `ui-settings-web-search`。
- **Host（`src/host.ts`、`src/hub-provider.ts`）**：
  - 向 `ctx.web` 注册唯一搜索提供方 `tpcowork-hub`，不暴露任何 `volatile` 配置项、secret schema 或前端设置页；
  - 复用 `credentialKey('toolbox-tpcoworkhub', 'session')` 中的 `{ endpoint, token }`（`payload.endpoint` 缺失时回落构建期 `TPCOWORK_HUB_ENV` 对应的 SkillHub 地址）和 `hubApiUrl()` 网关前缀逻辑；
  - 直接请求 `POST /tpcoworkapi/web-search`（携带 `Authorization: Bearer <token>`、`redirect: 'error'`、透传 `AbortSignal` 与 30 秒超时保护，留足服务端主备切换耗时且低于底座 `tool-web` 的 60 秒搜索总预算），不经过 `relay.ts`；
  - 返回结构校验 `{ sources, truncated }` 并仅保留合法 `http://` / `https://` URL；
  - 错误响应采用安全白名单过滤与温和中文兜底，不透传原始响应体、内部地址、Token 或供应商信息；
  - 启动后在 `ctx.settings` 可用时自动将老用户持久化的 `web.searchProvider`（`deepseek-official` / `deepseek-search-api` / `bocha` / `baidu`）迁移为 `tpcowork-hub`，并将 `web.fetchProvider`（`deepseek-fetch-api`）迁移为 `http`。

## 构建与测试

```sh
node plugins/tpcowork-web-search/build.mjs --typecheck
node plugins/tpcowork-web-search/build.mjs
npm --prefix plugins/tpcowork-web-search test
```
