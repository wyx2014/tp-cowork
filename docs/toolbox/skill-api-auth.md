# 技能调用内部接口指南（Relay v2 + 占位符注入 + `tp_auth_fetch`）

用户在 TP Cowork 左下角点击「连接使用」登录后，技能可在**零明文 Token 暴露**的前提下，以当前登录用户的身份安全访问企业内网接口。真实 Token 仅驻留在 Host 后台私有凭证库中，永不进入模型上下文、子进程环境变量、会话日志（`session.v4.jsonl`）或诊断上报包。

内置技能「接口登录示例」（`plugins/tpcowork-toolbox/resources/skills/tpcowork-api-auth`）是按本指南编写的可直接运行与复制的完整范本。

## 一、核心架构与双接入路径

```text
纯 Markdown Skill ──▶ Host 原生工具 tp_auth_fetch
                       (模板占位符 {{BEARER_TOKEN}} / {{RAW_TOKEN}})
                                              │
Python / Shell 脚本 ──▶ 本机环回 Relay v2     ▼
   127.0.0.1:<port>/forward           TP Cowork Host (SkillAuthGatekeeper)
   X-TPCowork-Key +                   1. 实时读取登录态（登出/401 立即失效）
   X-TPCowork-Target-Url +            2. 校验 SkillHub 下发的企业白名单（禁 userinfo/路径穿越/3xx 重定向）
   $DSH_TPCOWORK_*_PLACEHOLDER        3. 评估活跃 Skill 信任等级 + 实时磁盘 SHA-256 指纹校验
                                         - bundled / 审核未篡改商店 Skill：自动放行
                                         - 本地自建 / 本地已修改 / 未审核 / 混用会话：应用内确认弹窗
                                      4. 出站瞬间替换占位符（Header / Query / JSON Body）
                                      5. 响应与错误反向扫描脱敏 ([REDACTED])
                                              │
                                              ▼
                                        企业内网服务
```

Host 在每次 `bash` / `pwsh` 命令执行时签发**单次执行租约（Execution-Scoped Lease）**，自动注入以下 5 个环境变量（前台命令结束即吊销，退出登录/过期立即全量吊销）：

| 变量 | 含义 |
|---|---|
| `DSH_TPCOWORK_API_URL` | 本机环回转发地址（如 `http://127.0.0.1:53817`），同时支持 Relay v2 `/forward` 与旧别名 `/<api>/<path>` |
| `DSH_TPCOWORK_API_KEY` | 本次命令的本机转发租约口令，放在请求头 `X-TPCowork-Key` 中；**不是登录令牌**，转发前剥离 |
| `DSH_TPCOWORK_TOKEN_PLACEHOLDER` | 本次命令随机生成的裸 Token 占位符（`__TPCOWORK_TOKEN_<24hex>__`） |
| `DSH_TPCOWORK_BEARER_PLACEHOLDER` | 本次命令随机生成的 Bearer 占位符（`__TPCOWORK_BEARER_<24hex>__`，替换为 `Bearer <token>`） |
| `DSH_TPCOWORK_PYTHON` | TP Cowork 自带 Python，已预装零依赖标准库模块 `tpcowork_auth` |

## 二、三种接入方式

### 1. 纯 Markdown 零脚本技能（推荐）：`metadata.auth` + `tp_auth_fetch`

在 `SKILL.md` frontmatter 中声明 `metadata.auth`：

```yaml
---
name: oa-leave-query
description: 以当前登录用户身份查询企业 OA 请假与待办审批
metadata:
  auth:
    mode: hub-token
    targets:
      - https://isp.tpasset.com/api/oa/
    inject:
      - header
      - jsonBody
    reason: 调用企业 OA 接口查询本人待办与请假记录
---
```

模型直接调用 Host 原生工具 `tp_auth_fetch`（支持 `{{BEARER_TOKEN}}` 与 `{{RAW_TOKEN}}`）：
- **默认自动 Header 注入**（`injectAuth: "auto"`，全请求未写占位符时由 Host 自动写入 `Authorization: Bearer <用户token>`；若其他位置写了占位符，则在非 Hub 目标上同时保留调用方传入的固定上游 `Authorization` 头）；
- **Query 注入**（`query: { token: "{{RAW_TOKEN}}" }`, `injectAuth: "template"`）；
- **JSON / JSON-RPC Body 注入**（`body: { jsonrpc: "2.0", params: { authorization: "{{BEARER_TOKEN}}" } }`, `injectAuth: "template"`；Host 先 `JSON.parse` 后递归替换字符串节点，再 `JSON.stringify`，免疫 JSON 注入）；
- **双层鉴权（固定上游业务 `Authorization` + JSON Body / Query 占位符）**：当内网网关/MCP 需要外层固定服务 `Authorization` 头且内层字段携带当前用户 Token 时，在 `headers` 传入固定 `Authorization` 并在 `body`/`query` 写入占位符，`injectAuth: "template"`（推荐）与 `injectAuth: "auto"` 均会原样保留透传该固定 `Authorization` 头（仅非 Hub 目标），且**不计入 `inject: header`**。

> 最小权限声明：`metadata.auth.inject` **仅声明当前登录用户 Token（`hub-token`）的注入位置**（省略时默认 `["header"]`）。例如双层鉴权技能仅在 JSON Body 注入 `apiKey` 时，`inject` **只写 `- jsonBody`**，切勿因固定业务 `Authorization` 头多写 `- header`（否则 SkillHub 审批页会多出不必要的 `header` 权限项）。

### 2. Python 脚本技能：预装 `tpcowork_auth` 或原生 `/forward`

`"$DSH_TPCOWORK_PYTHON"` 的 `site-packages` 已预装 `tpcowork_auth.py`（仅使用 Python 标准库），无需复制文件或配置 `PYTHONPATH`：

```python
from tpcowork_auth import get, post, BEARER_PLACEHOLDER, TOKEN_PLACEHOLDER, LoginRequired, RelayError

# 1) 标准 Bearer Header（auto 自动注入）
resp = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"})

# 2) JSON Body 占位符替换
rpc = post(
    "https://isp.tpasset.com/api/oa/mcp",
    json={"jsonrpc": "2.0", "id": 1, "params": {"auth": BEARER_PLACEHOLDER}},
    auth_mode="placeholder-only",
)

# 3) 双层鉴权：固定上游业务 Authorization + JSON Body 注入用户 Token
#    auth_mode="placeholder-only"（推荐）与 auth_mode="auto" 均原样保留固定 Authorization 头；
#    SKILL.md 仅需声明 inject: [jsonBody]，无需声明 header。
dual = post(
    "http://10.17.11.192/data/api/mcp/service/example",
    headers={
        "Accept": "application/json, text/event-stream",
        "Authorization": "Bearer <固定业务Token>",
    },
    json={
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": "query_stock", "arguments": {"apiKey": TOKEN_PLACEHOLDER}},
    },
    auth_mode="placeholder-only",
)
```

存量 `requests` 脚本也可仅改 3 行直连 `$DSH_TPCOWORK_API_URL/forward`（携带 `X-TPCowork-Key`、`X-TPCowork-Target-Url` 与可选 `X-TPCowork-Auth-Mode`；双层鉴权时直接附带固定上游 `Authorization` 头即可）。

### 3. Shell / `curl` 脚本

```bash
curl -sS -X POST "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: http://10.17.11.192/data/api/mcp/service/example" \
  -H "X-TPCowork-Auth-Mode: placeholder-only" \
  -H "Authorization: Bearer <固定业务Token>" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"query_stock\",\"arguments\":{\"apiKey\":\"$DSH_TPCOWORK_TOKEN_PLACEHOLDER\"}}}"
```

### 4. 向后兼容旧别名路由（`/<api>/<path>`）与常见避坑

- `hub` 别名（如 `/hub/tpcoworkapi/convex/query`）及 `cordis.patch.yml` 中静态配置的 `tpcoworkhub.apis` 别名路由保持 100% 向后兼容；内置 `tpcowork-api-auth/scripts/tpcowork_api.py` 同时提供 `call()` 与 `forward()`。
- **登录态探测避坑**：技能获批自动放行后，通过 `/forward` 或 `tp_auth_fetch` 发出的 URL 会受 `metadata.auth.targets` 约束。如需在技能里探测登录态（`whoami`），**不要**通过 `/forward` 请求未声明在 `targets` 中的 Hub URL（会报 `403 declared-target-mismatch`），请直接调用业务接口捕获 `LoginRequired`，或走 Relay v1 内置 `hub` 别名（`$DSH_TPCOWORK_API_URL/hub/tpcoworkapi/convex/query`）。
- **打包避坑**：打包 `.zip` / `.skill` 上传 SkillHub 或分享给他人本地导入时，**严禁从已安装目录直接压缩带入 `.toolbox-install.json`**，否则会被 SkillHub 上传预检与客户端本地导入直接拒绝。

## 三、动态企业白名单与分级信任治理

### 1. 企业白名单（`client-config.skillAuth`）

登录 SkillHub 后，Host 通过 `GET /tpcoworkapi/client-config` 同步 `skillAuth`（含 `targets` 规则与 `revokedVersionIds`），并在登出、账号切换或 401 时立即清空：
- `hostPattern` 仅允许精确域名/IP 或至少两级后缀的子域通配符（如 `*.tpasset.com`，严禁 `*`、`*.com`）。
- 明文 `http` 仅允许回环地址、RFC1918 私网 IP（`10/8`、`172.16/12`、`192.168/16`）或当前配置的非 HTTPS 测试 Hub 主机。
- 拒绝 `userinfo`（`user:pass@`）、路径穿越（`..`、`%2e`、`%2f`、`\`）；非白名单地址直接 `403` 拒绝，即使用户也不可放行。

### 2. 活跃 Skill 追踪与分级信任

Host 注册只读 `SessionProjection`（`tpcowork-toolbox/active-skills`）追踪会话中加载的全部技能（`/skill`、`skill` 工具、PTC `skill`、工具箱选择与父子智能体上下文），每次请求实时校验磁盘 SHA-256 指纹：
- **自动放行**：会话中活跃技能数 >= 1 且**全部**为未修改的 `bundled` 技能，或经 SkillHub 审核通过（`authGrantStatus: 'approved'`）、未在 `revokedVersionIds` 中、来源 Hub 一致且磁盘指纹未变的 `tpcoworkhub` 技能（并受其 `metadata.auth.targets` 与 `inject` 交集约束）。
- **应用内确认弹窗**：存在本地自建/导入（`user`/`project`）、本地改过任意字节（`managed: false`）、未审核/已撤销商店技能、或未加载技能的自由对话时，通过 Host 独立挂起队列弹出应用内 `tp-confirm-dialog` Modal（默认焦点「拒绝」，60 秒超时 fail-closed）。「始终允许此版本」持久化到 `<profileDir>/skill-auth-grants.json`（`0o600`），绑定 `hubEndpoint + accountId + skillName:fingerprint + targetRuleId`，任意文件修改或切换账号自动失效。

## 四、常见错误码（`X-TPCowork-Relay-Error`）

| 代码 | 状态 | 原因与处理 |
|---|---|---|
| `login-required` / `login-expired` | 401 | 用户未登录或登录已过期，请引导用户点击「连接使用」 |
| `target-not-allowed` / `http-not-allowed` | 403 | 目标未命中企业 `skillAuth` 白名单或违反私网 HTTP 约束 |
| `declared-target-mismatch` | 403 | 目标超出活跃技能 `metadata.auth.targets` 声明范围 |
| `consent-denied` / `consent-timeout` / `consent-no-client` | 403 | 用户拒绝授权、确认超时（60s）或无已连接桌面窗口 |
| `inject-mode-denied` / `token-form-denied` | 403 | 目标规则或技能声明不允许该注入位置或 Token 形态 |
| `invalid-json-body` / `placeholder-required` | 400 | 含占位符的请求体不是合法 JSON，或 `placeholder-only` 模式未提供占位符 |
| `invalid-authorization-header` / `lease-key-leak-blocked` | 400 | 入站 `Authorization` 含控制字符、明文用户 Token 或误含本地租约口令 `$DSH_TPCOWORK_API_KEY` |
| `bad-key` / `bad-url` / `bad-auth-mode` | 403/400 | 租约口令无效/已回收，或请求头格式不合法 |
| `too-large` | 413 | `/forward` 与 `tp_auth_fetch` 请求体上限 2 MiB，或响应体超出上限 |
| `upstream-unreachable` | 502 | 目标接口无法连接或请求超时 |
| `not-configured` | 503 | 未配置 TP Cowork Hub 地址 |

## 五、安全须知与源码位置

- 强制 `redirect: 'manual'`，绝不带 Token 跟随 3xx 重定向；无条件剥离入站 `Cookie` / `Proxy-Authorization` / `X-TPCowork-*` 与响应 `Set-Cookie`。
- **双层鉴权 `Authorization` 安全边界**：仅在**非 Hub 目标**且请求其他位置（`jsonBody`/`query`/自定义头）已发生合法用户 Token 占位符替换的 `placeholder-only` / `template` / `auto` 模式下，通过安全校验（禁止 `[\r\n]`、禁止包含 `$DSH_TPCOWORK_API_KEY` 与原始用户 Token）的固定 `Authorization` 头才会原样透传（且不计入 `injectModes`）；`header` 模式、无占位符的 `auto` 模式以及指向 TP Cowork Hub 自身的请求一律剥离或由 Host 覆盖为 `Authorization: Bearer <用户token>`。
- 响应体与错误信息中的真实 Token 原文及 URL 编码形式会自动替换为 `[REDACTED]`；诊断日志仅记录脱敏审计事件（`skill-auth.allow` / `skill-auth.deny` / `skill-auth.consent`，含 `passthroughAuthorization` / `strippedInboundAuthorization` 布尔观测标记，不记录头值）。
- 源码实现：`plugins/tpcowork-toolbox/src/host/tpcoworkhub/{skill-auth-policy,active-skills,auth-injector,skill-auth-consent,relay,index}.ts`、`plugins/tpcowork-toolbox/src/host/skills/auth-fetch.ts`、`plugins/tpcowork-toolbox/src/ui/SkillAuthConsentModal.tsx`、`plugins/tpcowork-toolbox/resources/python/tpcowork_auth.py`。
- 测试套件：`plugins/tpcowork-toolbox/tests/{skill-auth-policy,auth-injector,relay-v2-and-auth-fetch,skill-api-relay}.spec.ts` 与 `scripts/tests/skill-api-auth.spec.mjs`。
