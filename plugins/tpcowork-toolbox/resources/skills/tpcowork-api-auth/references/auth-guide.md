# 技能复用用户登录态开发指南（Relay v2 + 占位符注入 + `tp_auth_fetch`）

本文档供技能开发者、企业内部接口开发者与 SkillHub 管理员参考，完整说明 TP Cowork 在**零明文 Token 暴露**前提下，如何通过动态企业白名单、占位符替换引擎与分级信任治理安全调用企业内网接口。

---

## 1. 系统架构与环境变量

用户通过 TP Cowork 左下角「连接使用」登录后，登录令牌（Token）仅保存在 Host 私有凭证库中。无论纯 Markdown 技能还是带脚本技能，都通过 Host 统一的认证守门引擎（`SkillAuthGatekeeper`）出站：

```text
纯 Markdown Skill ──▶ tp_auth_fetch(url, headers/query/body 含 {{BEARER_TOKEN}} / {{RAW_TOKEN}})
                                                          │
Python / Shell 脚本 ──▶ 127.0.0.1/forward                 ▼
   (X-TPCowork-Key + X-TPCowork-Target-Url       TP Cowork Host（唯一持有真 Token）
    + $DSH_TPCOWORK_*_PLACEHOLDER)               1. 实时读取登录态（午夜/登出/401 失效）
                                                 2. 校验企业白名单 + 禁 userinfo/路径穿越/3xx 跳转
                                                 3. 评估活跃 Skill 信任等级 + 磁盘指纹校验
                                                    (bundled / 审核未篡改商店 Skill 自动放行；
                                                     本地自建或已修改 Skill 弹出应用内确认窗)
                                                 4. 出站瞬间替换占位符 (Header / Query / JSON Body)
                                                 5. 响应与错误信息反向扫描脱敏 ([REDACTED])
                                                          │
                                                          ▼
                                                    企业内网服务
```

Host 在每次 `bash` / `pwsh` 命令执行时签发**单次执行级租约（Execution-Scoped Lease）**，自动注入以下 5 个 `DSH_TPCOWORK_*` 环境变量（前台命令结束即吊销，退出登录/过期立即全量吊销）：

| 变量名 | 说明 |
| --- | --- |
| `DSH_TPCOWORK_API_URL` | 本机环回转发地址（如 `http://127.0.0.1:53817`），同时支持新入口 `/forward` 与旧别名 `/<api>/<path>`。 |
| `DSH_TPCOWORK_API_KEY` | 本次命令专属的本机转发租约口令，放在请求头 `X-TPCowork-Key` 中；**不是登录 Token**，转发前剥离。 |
| `DSH_TPCOWORK_TOKEN_PLACEHOLDER` | 本次命令随机生成的**裸 Token 占位符**（`__TPCOWORK_TOKEN_<24hex>__`），用于需要不带 `Bearer ` 前缀的位置。 |
| `DSH_TPCOWORK_BEARER_PLACEHOLDER` | 本次命令随机生成的 **Bearer 占位符**（`__TPCOWORK_BEARER_<24hex>__`），Host 替换为 `Bearer <真实Token>`。 |
| `DSH_TPCOWORK_PYTHON` | TP Cowork 内置 Python 路径，已预装 `tpcowork_auth` 模块，可直接 `from tpcowork_auth import ...`。 |

---

## 2. `SKILL.md` Frontmatter 声明规范（`metadata.auth`）

需要访问企业内网接口的技能，在 `SKILL.md` frontmatter 中声明 `metadata.auth`：

```yaml
---
name: oa-leave-query
description: 查询企业 OA 请假单与审批待办
metadata:
  auth:
    mode: hub-token
    targets:
      - https://isp.tpasset.com/api/oa/
    inject:
      - header
      - jsonBody
    reason: 查询当前登录员工的请假与审批记录
---
```

- `mode`：固定为 `hub-token`。
- `targets`：必填非空 URL 前缀数组。SkillHub 审核页会明确展示给管理员，且运行时会与服务端企业白名单取**交集**（最小权限原则）。
- `inject`：可选，默认 `["header"]`，可选值 `header`、`query`、`jsonBody`。
- `reason`：可选中文说明（最多 500 字），便于管理员审批。

---

## 3. 三种接入方式示例

### 方式一（推荐）：零脚本 Markdown 技能 + `tp_auth_fetch`

`tp_auth_fetch` 支持固定模板占位符 `{{RAW_TOKEN}}` 和 `{{BEARER_TOKEN}}`：

- `injectAuth: "auto"`（默认）：若 `headers` / `query` / `body` 中包含占位符则按占位符替换；若未写占位符，则自动注入 `Authorization: Bearer <token>`。
- `injectAuth: "header"`：强制注入标准 `Authorization: Bearer <token>` 请求头。
- `injectAuth: "template"`：仅替换显式占位符，绝不自动添加 `Authorization` 头（未写占位符直接报 400）。

```json
{
  "url": "https://isp.tpasset.com/api/oa/rpc",
  "method": "POST",
  "headers": { "X-Request-Source": "tp-cowork" },
  "body": {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "oa.getMyLeaves",
    "params": { "authorization": "{{BEARER_TOKEN}}" }
  },
  "injectAuth": "template",
  "timeoutMs": 30000
}
```

### 方式二：Python 脚本（内置 `tpcowork_auth` 或原生 `requests`/`urllib`）

#### 2A. 零依赖内置模块 `tpcowork_auth`（推荐，直接 `import`）

```python
import json
import sys
from tpcowork_auth import (
    BEARER_PLACEHOLDER,
    TOKEN_PLACEHOLDER,
    LoginRequired,
    RelayError,
    get,
    post,
)

try:
    # 标准 Bearer Header（auto 自动注入）
    r1 = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"})

    # Query 裸 Token 占位符
    r2 = get(
        "https://isp.tpasset.com/api/oa/export",
        params={"token": TOKEN_PLACEHOLDER},
        auth_mode="placeholder-only",
    )

    # JSON / JSON-RPC Body 占位符（Host 先 JSON.parse 再递归替换字符串值）
    r3 = post(
        "https://isp.tpasset.com/api/oa/mcp",
        json={"jsonrpc": "2.0", "id": 1, "params": {"auth": BEARER_PLACEHOLDER}},
        auth_mode="placeholder-only",
    )
except LoginRequired as err:
    print(json.dumps({"signedIn": False, "message": str(err)}, ensure_ascii=False))
    sys.exit(2)
except RelayError as err:
    print(json.dumps({"error": err.code, "message": str(err)}, ensure_ascii=False))
    sys.exit(1)

print(json.dumps({"leaves": r1.json(), "rpc": r3.json()}, ensure_ascii=False))
```

#### 2B. 存量 `requests` 脚本 3 行轻改

```python
import os
import requests

resp = requests.post(
    f"{os.environ['DSH_TPCOWORK_API_URL']}/forward",
    headers={
        "X-TPCowork-Key": os.environ["DSH_TPCOWORK_API_KEY"],
        "X-TPCowork-Target-Url": "https://isp.tpasset.com/api/oa/mcp",
        "X-TPCowork-Auth-Mode": "placeholder-only",
    },
    json={"jsonrpc": "2.0", "id": 1, "params": {"auth": os.environ["DSH_TPCOWORK_BEARER_PLACEHOLDER"]}},
    timeout=30,
)
```

#### 2C. 向后兼容旧别名路由（`scripts/tpcowork_api.py`）

旧版 `call("hub", "/tpcoworkapi/convex/query", ...)` 和管理员在 `cordis.patch.yml` 登记的 `tpcoworkhub.apis` 别名路由继续 100% 兼容；新技能建议优先使用 `tp_auth_fetch` 或 `tpcowork_auth`。

### 方式三：Shell / `curl` 与 Node.js

**bash / macOS / Linux：**
```bash
# Header 自动注入 Bearer
curl -sS "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: https://isp.tpasset.com/api/oa/leaves?status=open"

# JSON Body 占位符注入
curl -sS -X POST "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: https://isp.tpasset.com/api/oa/mcp" \
  -H "X-TPCowork-Auth-Mode: placeholder-only" \
  -H "Content-Type: application/json" \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"params\":{\"authorization\":\"$DSH_TPCOWORK_BEARER_PLACEHOLDER\"}}"
```

**PowerShell（Windows）：**
```powershell
Invoke-RestMethod -Method Post `
  -Uri "$env:DSH_TPCOWORK_API_URL/forward" `
  -Headers @{
    "X-TPCowork-Key"        = $env:DSH_TPCOWORK_API_KEY
    "X-TPCowork-Target-Url" = "https://isp.tpasset.com/api/oa/mcp"
    "X-TPCowork-Auth-Mode"  = "placeholder-only"
  } `
  -ContentType "application/json" `
  -Body "{`"params`":{`"authorization`":`"$env:DSH_TPCOWORK_BEARER_PLACEHOLDER`"}}"
```

---

## 4. 后端接口如何校验用户 Token

目标企业接口从约定的位置（标准 `Authorization: Bearer <token>`，或自定义 Header / Query / JSON 字段）提取 Token 后，向 TP Cowork Hub 核验身份（建议按 Token 哈希缓存 3–5 分钟）：

```python
import httpx
from fastapi import Header, HTTPException

HUB = "https://isp.tpasset.com"


async def current_user(authorization: str = Header(...)):
    async with httpx.AsyncClient(timeout=10) as client:
        r = await client.post(
            f"{HUB}/tpcoworkapi/tpcoworkapi/convex/query",  # 经网关时带双前缀；直连本地 SkillHub 为单前缀
            json={"path": "users:me", "args": {}},
            headers={"Authorization": authorization},
        )
    if r.status_code != 200:
        raise HTTPException(status_code=401, detail="TP Cowork 登录无效或已过期")
    data = r.json()
    user = data.get("value") or data.get("data") or data if isinstance(data, dict) else None
    if not isinstance(user, dict) or not (user.get("_id") or user.get("id")):
        raise HTTPException(status_code=401, detail="TP Cowork 登录无效或已过期")
    return user
```

---

## 5. 信任分级、企业白名单与 SkillHub 审核清单

| 场景 | 目标是否在企业白名单内 | 运行时行为 |
| --- | --- | --- |
| 任意 | 否 | **直接拒绝 (`403 target-not-allowed`)**，不可人工放行 |
| 全部活跃技能为未篡改 `bundled` 或已审核未撤销且磁盘指纹未变的 `tpcoworkhub` 技能 | 是（且命中技能声明的 `metadata.auth.targets` 交集） | **自动放行**，无弹窗 |
| 含本地自建/导入技能、本地修改过文件的技能、未审核/已撤销商店技能，或未加载技能的自由对话 | 是 | 检查会话授权或指纹绑定的持久化授权；未命中则弹出**应用内授权确认弹窗**（60 秒超时 fail-closed） |

**SkillHub 上架审核清单**：
1. 管理员在 SkillHub 管理后台配置 `skillAuth` 企业内网服务白名单（禁止 `*` 或任意公网 HTTP，仅允许 HTTPS 或私网/回环/配置测试 Hub 的 HTTP）。
2. 开发者在 `SKILL.md` 准确填写最小化 `metadata.auth.targets` 与 `inject`，并通过「上传技能」发布。
3. 管理员在 `/admin/review` 核对目标前缀与注入方式，勾选确认授权后审批通过。
4. 每次发布新版本均重新审核，不继承旧版本授权；管理员可随时撤销任意版本授权并经 `client-config` 同步立即生效。

---

## 6. 常见错误码（`X-TPCowork-Relay-Error`）

| 错误码 | HTTP 状态 | 原因与处理 |
| --- | --- | --- |
| `login-required` | 401 | 用户未登录，请引导用户点击「连接使用」。 |
| `login-expired` | 401 | 登录态已过期（午夜到期或上游 401），请重新登录。 |
| `target-not-allowed` | 403 | 目标域名/端口/路径未命中企业 `skillAuth` 白名单。 |
| `http-not-allowed` | 403 | 明文 HTTP 仅允许回环、RFC1918 私网 IP 或配置的测试 Hub 主机。 |
| `declared-target-mismatch` | 403 | 请求地址超出活跃技能 `metadata.auth.targets` 声明范围。 |
| `consent-denied` | 403 | 用户在应用内授权确认弹窗中拒绝了本次访问。 |
| `consent-timeout` | 403 | 等待用户确认超时（60 秒），默认 fail-closed 拒绝。 |
| `consent-no-client` | 403 | 当前无已连接的桌面交互窗口可展示确认弹窗。 |
| `inject-mode-denied` | 403 | 目标规则或技能声明不允许该注入位置（`header`/`query`/`jsonBody`）。 |
| `token-form-denied` | 403 | 目标规则不允许该 Token 形态（`bearer`/`raw`）。 |
| `invalid-json-body` | 400 | 请求体包含占位符但不是合法 JSON。 |
| `placeholder-required` | 400 | `placeholder-only` / `template` 模式下未检测到任何占位符。 |
| `bad-url` / `bad-auth-mode` | 400 | `X-TPCowork-Target-Url` 含 userinfo/路径穿越，或模式值非法。 |
| `bad-key` | 403 | `X-TPCowork-Key` 缺失、错误或单次执行租约已回收。 |
| `too-large` | 413 | `/forward` 与 `tp_auth_fetch` 请求体上限为 2 MiB，或响应超过上限。 |
| `upstream-unreachable` | 502 | 目标接口无法连接或请求超时。 |
| `not-configured` | 503 | 当前环境未配置 TP Cowork Hub 地址。 |

> 安全约束：代理强制 `redirect: 'manual'`，绝不带 Token 跟随 3xx 重定向；剥离入站 Cookie / Key / 非占位符 Authorization 与响应 `Set-Cookie`；响应体与错误文本中的真实 Token 原文及 URL 编码形式会自动替换为 `[REDACTED]`。
