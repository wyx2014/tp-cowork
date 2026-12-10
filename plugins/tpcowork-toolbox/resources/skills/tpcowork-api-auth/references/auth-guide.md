# 技能复用员工登录态开发指南

本文档面向技能开发者与内网接口开发者，说明 TP Cowork 如何在**零明文 Token 暴露**前提下，通过「企业内网域名白名单 + 统一占位符代填层」安全调用企业内网接口。

---

## 1. 工作原理

```text
纯 Markdown 技能 ──▶ tp_auth_fetch(url, headers/query/body)
                                            │
Python / Shell 脚本 ──▶ 127.0.0.1/forward   ▼
   (X-TPCowork-Key +                  TP Cowork Host（唯一持有真实 Token）
    X-TPCowork-Target-Url)            1. 核验实时登录态（登出 / Hub 401 立即失效）
                                      2. 校验 SkillHub 下发的内网域名白名单（非白名单 403）
                                      3. 按规则代填 {{RAW_TOKEN}} / {{BEARER_TOKEN}}，
                                         不改动其他合法业务请求头，禁跟 3xx 重定向
                                      4. 响应头、响应体与错误文本反向打码 ([REDACTED])
                                            │
                                            ▼
                                      企业内网服务
```

Host 向技能命令注入本机转发环境：

| 环境变量 | 含义 |
| --- | --- |
| `DSH_TPCOWORK_API_URL` | 本机环回转发地址（支持 `/forward` 与旧别名 `/<api>/<path>`） |
| `DSH_TPCOWORK_API_KEY` | 本次运行的本机中转口令，放请求头 `X-TPCowork-Key`（**不是登录 Token**，转发前剥离） |
| `DSH_TPCOWORK_PYTHON` | TP Cowork 内置 Python，已预装零依赖标准库模块 `tpcowork_auth` |

> 向后兼容：`DSH_TPCOWORK_TOKEN_PLACEHOLDER` / `DSH_TPCOWORK_BEARER_PLACEHOLDER` 仍作为固定兼容别名导出（分别等于 `{{RAW_TOKEN}}` 与 `{{BEARER_TOKEN}}`），新技能直接写字面量 `{{RAW_TOKEN}}` / `{{BEARER_TOKEN}}` 即可。

---

## 2. 唯一代填规则（零模式参数）

| 请求特征 | Host 行为 |
| --- | --- |
| **Header / Query / JSON Body 字符串值中出现 `{{RAW_TOKEN}}` 或 `{{BEARER_TOKEN}}`** | 替换为真实 Token（`{{RAW_TOKEN}}` → `<token>`；`{{BEARER_TOKEN}}` → `Bearer <token>`），**原样保留所有其他业务请求头**（包括非 Hub 目标上的固定业务 `Authorization` 头）。 |
| **全请求未出现占位符，且未传 `Authorization` 头** | 自动注入 `Authorization: Bearer <员工Token>`。 |
| **全请求未出现占位符，却自带非空 `Authorization` 头** | 返回 `400 invalid-authorization-header` 明确报错，既不悄悄覆盖业务头，也不沦为开放代理。 |

---

## 3. 三种接入示例（统一占位符）

### 方式一：纯 Markdown 技能（`tp_auth_fetch`）

```json
// 1) 标准 Bearer Header
{ "url": "https://isp.tpasset.com/api/oa/leaves", "method": "GET", "query": { "status": "open" } }

// 2) URL Query 裸 Token
{ "url": "https://isp.tpasset.com/api/oa/export", "method": "GET", "query": { "token": "{{RAW_TOKEN}}" } }

// 3) 双层鉴权：固定业务 Authorization + JSON Body 注入员工 Token
{
  "url": "http://10.17.11.192/data/api/mcp/service/example",
  "method": "POST",
  "headers": { "Accept": "application/json, text/event-stream", "Authorization": "Bearer <固定业务Token>" },
  "body": { "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "arguments": { "apiKey": "{{RAW_TOKEN}}" } } }
}
```

### 方式二：Python 脚本（内置 `tpcowork_auth`）

```python
import json, sys
from tpcowork_auth import LoginRequired, RelayError, get, post

try:
    leaves = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"}).json()
    stock = post(
        "http://10.17.11.192/data/api/mcp/service/example",
        headers={"Accept": "application/json, text/event-stream", "Authorization": "Bearer <固定业务Token>"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"arguments": {"apiKey": "{{RAW_TOKEN}}"}}},
    ).json()
except LoginRequired as err:
    print(json.dumps({"signedIn": False, "message": str(err)}, ensure_ascii=False))
    sys.exit(2)
except RelayError as err:
    print(json.dumps({"error": err.code, "message": str(err)}, ensure_ascii=False))
    sys.exit(1)
```

> 兼容说明：`from tpcowork_auth import TOKEN_PLACEHOLDER, BEARER_PLACEHOLDER` 及旧参数 `auth_mode="placeholder-only"` 均向后兼容；旧版别名路由 `call("hub", "/tpcoworkapi/convex/query", ...)` 继续可用。

### 方式三：Shell / `curl`

```bash
# 标准 Bearer Header
curl -sS "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: https://isp.tpasset.com/api/oa/leaves?status=open"

# 双层鉴权：固定业务 Authorization + JSON Body 占位符
curl -sS -X POST "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: http://10.17.11.192/data/api/mcp/service/example" \
  -H "Authorization: Bearer <固定业务Token>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":{"apiKey":"{{RAW_TOKEN}}"}}}'
```

---

## 4. 后端接口如何校验员工 Token

目标内网服务取出员工 Token 后，向 TP Cowork Hub 核验身份（建议按 Token 哈希缓存 3–5 分钟）：

```python
import httpx
from fastapi import Header, HTTPException

HUB = "https://isp.tpasset.com"

async def current_user(authorization: str = Header(...)):
    async with httpx.AsyncClient(timeout=10) as client:
        r = await client.post(
            f"{HUB}/tpcoworkapi/tpcoworkapi/convex/query",  # 经网关带双前缀；直连本地为单前缀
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

## 5. 常见错误码（`X-TPCowork-Relay-Error`）

| 错误码 | HTTP 状态 | 原因与处理 |
| --- | --- | --- |
| `login-required` / `login-expired` | 401 | 用户未登录或登录已过期，请引导点击左下角「连接使用」。 |
| `target-not-allowed` / `http-not-allowed` | 403 | 目标域名/端口/路径未在 SkillHub 内网白名单中，或公网使用了明文 HTTP。 |
| `bad-key` | 403 | `X-TPCowork-Key` 缺失或错误，请使用 `$DSH_TPCOWORK_API_KEY`。 |
| `bad-url` / `invalid-placeholder-location` | 400 | URL 含 userinfo/路径穿越，或占位符放在了 Query 参数名里。 |
| `invalid-json-body` | 400 | 请求体含占位符但不是合法 `application/json`，或占位符出现在 JSON Key 中。 |
| `invalid-authorization-header` | 400 | 未写占位符却自带 `Authorization` 头，或 `Authorization` 含换行符/明文员工 Token。 |
| `lease-key-leak-blocked` | 400 | 误将 `$DSH_TPCOWORK_API_KEY` 写入了 `Authorization` 头。 |
| `too-large` | 413 | 请求体超过 2 MiB 上限，或响应体超过上限。 |
| `upstream-unreachable` | 502 | 目标接口无法连接或请求超时。 |
| `not-configured` | 503 | 当前环境未配置 TP Cowork Hub 地址。 |

> 安全红线：强制 `redirect: 'manual'` 禁止带 Token 跟随 3xx；JSON Body 严格先 `JSON.parse` 再递归替换字符串值防注入；剥离入站 `Cookie` / `Proxy-Authorization` / `X-TPCowork-*` 与响应 `Set-Cookie`；Hub 自身目标永不透传调用方 `Authorization`；响应头、响应体与错误文本中的真实 Token 自动替换为 `[REDACTED]`。白名单应仅放行明确的内网业务接口，避免配置面向普通文本提交的通用 Wiki/文档写接口。
