# `@tpcowork/dsh-web-search`

TP Cowork 外部网页搜索插件，在不修改 `deepseek-harness` 底座的前提下，通过 `ctx.web.registerSearchProvider` 注册 **博查（Bocha）** 与 **百度千帆（Baidu Qianfan）** 搜索提供方，并在 TP Cowork 全窗口设置页提供「网页搜索」下拉配置界面。

## 功能组成

- **Host（`src/host.ts`、`src/bocha.ts`、`src/baidu.ts`）**：
  - 向 `ctx.web` 注册 `bocha` 与 `baidu` 两个 `WebSearchProvider`；
  - 每次搜索实时读取 volatile 配置（修改即刻生效，无需重启）；
  - 密钥通过 DSH `credentials` 服务（`BOCHA_API_KEY` / `BAIDU_QIANFAN_API_KEY`）解析，支持环境变量回落，不写入配置文件；
  - 禁用 HTTP 重定向（`redirect: 'error'`），规范化返回 `WebSearchResult`。
- **Client（`src/client.tsx`、`src/locales.ts`）**：
  - 在 `settings.section` 注册「网页搜索 / Web search」页面；
  - 通过下拉选择框在 `DeepSeek`、`博查`、`百度千帆` 之间切换，右上角显示「当前生效」状态标签；
  - 通过 DSH `configForms` 分别读写 `web`（`searchProvider`）、`tpcowork-web-search`（博查/百度参数）与 `web-search-deepseek`（DeepSeek 参数），并通过 `remote.credentials` 安全保存各提供方 API Key。

## 构建与测试

```sh
node plugins/tpcowork-web-search/build.mjs --typecheck
node plugins/tpcowork-web-search/build.mjs
npm --prefix plugins/tpcowork-web-search test
```

