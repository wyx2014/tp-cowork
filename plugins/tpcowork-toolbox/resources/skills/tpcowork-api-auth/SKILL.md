---
name: tpcowork-api-auth
description: 演示技能如何安全复用当前 TP Cowork 登录用户的身份（Bearer/Raw Token）调用企业内网接口：可即时查询“我是谁”，并提供零脚本 tp_auth_fetch、内置 Python helper（tpcowork_auth）与 Shell curl 的完整开发范例，以及 metadata.auth 声明、企业白名单与审核上架指南。
---

你现在执行**接口登录示例**。本技能既是「当前登录身份检查演示」，也是面向企业内网技能开发者的**标准鉴权接入范本**。

## 核心安全红线（为什么永不暴露明文 Token）

用户的 TP Cowork 登录令牌（Token）仅保存在 Host 后台进程私有凭证库中，**绝不进入**：
- LLM 对话上下文与工具结果
- 子进程环境变量（`bash` / `pwsh`）
- 会话持久化日志（`session.v4.jsonl`）与诊断上报 ZIP 包

Host 通过统一认证守门引擎（`SkillAuthGatekeeper`）在出站请求发出前的最后毫秒注入真实 Token，并在收到响应后自动反向扫描脱敏，彻底覆盖 **HTTP Header（标准 `Authorization: Bearer` 与自定义头）、URL Query、JSON / JSON-RPC Body** 三类企业协议形态。

---

## 何时使用

- 用户问「我现在以谁的身份登录」「技能能不能用我的账号访问内网接口」。
- 用户问「怎么在技能里使用登录 Token」「怎么开发需要企业鉴权的技能」「怎么把 Token 放进 JSON Body 或 Query 参数」「怎么发布带鉴权的技能到 SkillHub」。

---

## 快速验证：检查当前登录身份

### 方式 A（推荐）：运行内置演示脚本

将 `<skill-directory>` 换成本技能目录的绝对路径：

- **bash**：`"$DSH_TPCOWORK_PYTHON" "<skill-directory>/scripts/whoami.py"`
- **PowerShell**：`& $env:DSH_TPCOWORK_PYTHON "<skill-directory>/scripts/whoami.py"`
- 可选验证 Relay v2 `/forward` 链路：`"$DSH_TPCOWORK_PYTHON" "<skill-directory>/scripts/whoami.py" --forward "<你的 Hub 地址>/tpcoworkapi/convex/query"`

根据脚本 JSON 输出回答：
- `"signedIn": true`：如实告知当前登录账号（`name` / `username` / `id`），不得编造字段。
- `"signedIn": false`：引导用户点击左下角「连接使用」登录后再试。
- 其他 `error`：如实转述 `message` 与错误码。

### 方式 B：用 `tp_auth_fetch` 工具直接验证 Hub `users:me`

如果你已知当前环境 Hub 基地址（如 `https://isp.tpasset.com`），也可以直接调用 Host 原生工具 `tp_auth_fetch`：

```json
{
  "url": "https://isp.tpasset.com/tpcoworkapi/convex/query",
  "method": "POST",
  "body": { "path": "users:me", "args": {} },
  "injectAuth": "auto"
}
```

> 避坑提示：业务技能若需在脚本里检测登录态，**不要**用 `/forward` 去请求未写在自身 `metadata.auth.targets` 中的 Hub 地址（技能获批自动放行后会报 `403 declared-target-mismatch`）；请直接调用业务接口并捕获 `LoginRequired`，或改用 Relay v1 内置 `hub` 别名（`$DSH_TPCOWORK_API_URL/hub/tpcoworkapi/convex/query`，见本技能 `scripts/whoami.py`）。

---

## 开发者接入指南（三种姿势，开箱即抄）

如用户咨询如何开发需要用户登录态的内网技能，请先阅读 `<skill-directory>/references/auth-guide.md`，并按其技能形态推荐对应姿势：

### 姿势一（推荐）：纯 Markdown 零脚本 Skill + `tp_auth_fetch`

无需写任何 Python/Shell 脚本，直接在 `SKILL.md` 顶部声明 `metadata.auth`，正文指导模型调用 `tp_auth_fetch`：

```yaml
---
name: oa-leave-query
description: 查询企业 OA 请假单与待办审批
metadata:
  auth:
    mode: hub-token
    targets:
      - https://isp.tpasset.com/api/oa/
    inject:
      - header
      - jsonBody
    reason: 调用企业 OA 接口查询当前登录人的待办与请假记录
---
```

> 最小权限原则：`metadata.auth.inject` **只声明当前登录用户 Token（`hub-token`）的注入位置**！例如你的接口外层带固定业务 `Authorization` 请求头、仅在 JSON Body 的 `apiKey` 字段注入用户 Token 时，`inject` **只写 `- jsonBody`**，不要多写 `- header`（否则 SkillHub 审批页会多出不必要的 `header` 权限项）。省略 `inject` 时默认按 `["header"]` 处理。

1. **标准 Bearer Header（自动注入，`injectAuth: "auto"`）**：
   ```json
   {
     "url": "https://isp.tpasset.com/api/oa/leaves",
     "method": "GET",
     "query": { "status": "open" }
   }
   ```
2. **URL Query 注入裸 Token（`{{RAW_TOKEN}}`）**：
   ```json
   {
     "url": "https://isp.tpasset.com/api/oa/export",
     "method": "GET",
     "query": { "token": "{{RAW_TOKEN}}", "format": "json" },
     "injectAuth": "template"
   }
   ```
3. **JSON / JSON-RPC Body 注入（`{{BEARER_TOKEN}}` / `{{RAW_TOKEN}}`）**：
   ```json
   {
     "url": "https://isp.tpasset.com/api/oa/mcp",
     "method": "POST",
     "body": {
       "jsonrpc": "2.0",
       "id": 1,
       "method": "tools/call",
       "params": {
         "name": "list_leaves",
         "arguments": { "authHeader": "{{BEARER_TOKEN}}", "rawToken": "{{RAW_TOKEN}}" }
       }
     },
     "injectAuth": "template"
   }
   ```
4. **双层鉴权（固定上游业务 `Authorization` 头 + JSON Body/Query 注入用户 Token）**：
   适用于内网网关/MCP 接口既要求外层固定服务 `Authorization` 头、又要求在 Body/Query 参数中传当前用户 `hub-token` 的场景。只要请求其他位置替换了用户 Token 占位符，`injectAuth: "template"`（推荐）与 `injectAuth: "auto"` 都会**原样保留透传**该固定 `Authorization` 头（非 Hub 目标，且不计入 `inject: header`）：
   ```json
   {
     "url": "http://10.17.11.192/data/api/mcp/service/example",
     "method": "POST",
     "headers": {
       "Accept": "application/json, text/event-stream",
       "Authorization": "Bearer <固定业务Token>"
     },
     "body": {
       "jsonrpc": "2.0",
       "id": 1,
       "method": "tools/call",
       "params": {
         "name": "query_stock",
         "arguments": { "apiKey": "{{RAW_TOKEN}}", "code": "000001" }
       }
     },
     "injectAuth": "template"
   }
   ```

> Host 会先按 `JSON.parse` 解析请求体再递归替换字符串字段中的占位符，彻底防止 JSON 注入。

---

### 姿势二：Python 脚本 Skill（内置 `tpcowork_auth` 一行接入）

TP Cowork 自带的 `"$DSH_TPCOWORK_PYTHON"` 已预装零依赖标准库模块 `tpcowork_auth`，**无需复制文件、无需配置 `PYTHONPATH`**：

```python
from tpcowork_auth import request, get, post, BEARER_PLACEHOLDER, TOKEN_PLACEHOLDER, LoginRequired, RelayError

# 1) 标准 Header 自动 Bearer 注入（未写占位符，auto 自动写入 Authorization: Bearer <用户token>）
resp = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"})

# 2) JSON / JSON-RPC Body 占位符替换（Host 在出站瞬间替换为真实 Token）
rpc = post(
    "https://isp.tpasset.com/api/oa/mcp",
    json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"authorization": BEARER_PLACEHOLDER}},
    auth_mode="placeholder-only",
)

# 3) 双层鉴权：固定上游业务 Authorization + JSON Body 注入用户 Token
#    auth_mode="placeholder-only"（推荐）与 auth_mode="auto" 都会原样保留固定 Authorization 头；
#    对应 SKILL.md 只需声明 inject: [jsonBody]，无需声明 header。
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
        "params": {"name": "query_stock", "arguments": {"apiKey": TOKEN_PLACEHOLDER, "code": "000001"}},
    },
    auth_mode="placeholder-only",
)
```

若存量脚本使用 `requests` / `urllib` 且不愿引入 `tpcowork_auth`，只需 3 行改写改打 `$DSH_TPCOWORK_API_URL/forward`：

```python
import os, requests

resp = requests.post(
    f"{os.environ['DSH_TPCOWORK_API_URL']}/forward",
    headers={
        "X-TPCowork-Key": os.environ["DSH_TPCOWORK_API_KEY"],
        "X-TPCowork-Target-Url": "https://isp.tpasset.com/api/oa/mcp",
        "X-TPCowork-Auth-Mode": "placeholder-only",
        # 若为双层鉴权接口，可直接附带固定业务头："Authorization": "Bearer <固定业务Token>"
    },
    json={"token": os.environ["DSH_TPCOWORK_BEARER_PLACEHOLDER"]},
    timeout=75,
)
```

---

### 姿势三：Shell / `curl` 脚本

每次命令执行时，Host 自动签发单次执行租约并注入 5 个 `DSH_TPCOWORK_*` 环境变量（命令结束即失效）：

```bash
# 1) 标准 Bearer Header（默认 auto 自动注入 Authorization: Bearer）
curl -sS "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: https://isp.tpasset.com/api/oa/leaves?status=open"

# 2) 双层鉴权：固定上游业务 Authorization + JSON Body 占位符注入用户 Token
curl -sS -X POST "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: http://10.17.11.192/data/api/mcp/service/example" \
  -H "X-TPCowork-Auth-Mode: placeholder-only" \
  -H "Authorization: Bearer <固定业务Token>" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"query_stock\",\"arguments\":{\"apiKey\":\"$DSH_TPCOWORK_TOKEN_PLACEHOLDER\"}}}"
```

---

## 发布上架、白名单与避坑清单

1. **企业白名单兜底（由管理员在 SkillHub 后台配置）**：
   - 仅命中管理员配置的 `skillAuth` 企业内网域名/路径规则的目标允许注入 Token（默认同时保留 `hub` 与静态 `tpcoworkhub.apis` 兼容）。
   - 非白名单外网地址一律返回 `403`（即使用户也无法手动放行）。
2. **本地自建/调试时（首次授权确认弹窗）**：
   - 本地导入、手动创建或本地修改过的技能访问企业白名单接口时，TP Cowork 会弹出应用内确认弹窗，由用户选择「拒绝（默认）」「本次会话允许」或「始终允许此版本」。
   - 「始终允许此版本」绑定当前技能文件 SHA-256 指纹与当前 Hub 账号，**本地改动任意 1 字节都会自动失效并重新确认**。
3. **发布到 SkillHub 商店并审核通过后（零弹窗自动放行）**：
   - 在 `SKILL.md` 声明 `metadata.auth` 并发布到 SkillHub；管理员按版本审核通过后，客户端安装的版本会写入签名背书并校验磁盘指纹，在声明的 `targets` 范围内自动放行。
   - 每次发布新版本都重新进入待审核，绝不继承旧版本授权；管理员也可随时一键撤销版本授权。
4. **高频踩坑避雷（开发与打包前必查）**：
   - **`inject` 仅写用户 Token 注入位置**：不要因为接口带固定业务 `Authorization` 头而在 `metadata.auth.inject` 中多写 `- header`；例如仅在 JSON Body 注入 `apiKey` 时只写 `- jsonBody`。
   - **严禁打包 `.toolbox-install.json`**：打包 `.zip` / `.skill` 时请从干净源码目录打包，**切勿从已安装目录直接压缩**带入 `.toolbox-install.json`，否则上传 SkillHub 或本地导入会被直接拒绝。
   - **登录态探测勿用未声明的 `/forward` Hub 地址**：检测登录态请直接捕获 `LoginRequired`，或走 Relay v1 内置 `hub` 别名（`$DSH_TPCOWORK_API_URL/hub/tpcoworkapi/convex/query`），避免获批后触发 `403 declared-target-mismatch`。
   - **切勿把 `$DSH_TPCOWORK_API_KEY` 塞进 `Authorization`**：`$DSH_TPCOWORK_API_KEY` 仅放 `X-TPCowork-Key`，误写入 `Authorization` 会被 Host 以 `400 lease-key-leak-blocked` 直接拦截。

## 注意

- **严禁**打印、回显或要求用户提供 `DSH_TPCOWORK_API_KEY`、登录 Token 或任何 `Authorization` 请求头内容。
- **严禁**尝试读取 TP Cowork 本机凭据文件或绕过本机转发代理/原生工具直连上游接口。
- 只报告工具或脚本返回中的真实账号字段，不编造用户信息。
