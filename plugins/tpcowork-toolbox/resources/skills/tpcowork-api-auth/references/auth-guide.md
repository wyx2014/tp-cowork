# 技能复用员工登录态开发参考

本文档是 `tpcowork-api-auth` 的进阶参考，补充说明工作原理、三种接入细节、PowerShell 写法、内网后端验签代码与常见错误码。AI 帮用户创建新 Skill 时，请优先遵循 `SKILL.md` 中的选型建议、交付模板与自检清单。

---

## 1. 工作原理与环境变量

```text
纯 Markdown 技能 ──▶ tp_auth_fetch(url, headers/query/body)
                                            │
Python / Shell 脚本 ──▶ 127.0.0.1/forward   ▼
   (X-TPCowork-Key +                  TP Cowork Host（唯一持有真实 Token）
    X-TPCowork-Target-Url)            1. 实时核验登录态（登出 / Hub 401 立即失效）
                                      2. 校验 SkillHub「Skill 内网白名单」（非白名单 403）
                                      3. 按统一规则代填 {{RAW_TOKEN}} / {{BEARER_TOKEN}}，
                                         保留其他合法业务请求头，强制禁跟 3xx 重定向
                                      4. 响应头、响应体与错误文本反向打码 ([REDACTED])
                                            │
                                            ▼
                                      企业内网服务
```

Host 向技能命令自动注入以下 3 个核心环境变量：

| 环境变量 | 含义 |
| --- | --- |
| `DSH_TPCOWORK_API_URL` | 本机环回转发地址（脚本请求 `$DSH_TPCOWORK_API_URL/forward`） |
| `DSH_TPCOWORK_API_KEY` | 本次运行的本机中转口令，放在 `X-TPCowork-Key` 请求头中（**不是登录 Token**，转发前剥离） |
| `DSH_TPCOWORK_PYTHON` | TP Cowork 内置 Python，已预装零依赖标准库模块 `tpcowork_auth` |

---

## 2. 唯一代填规则（零模式参数）

| 请求形态 | Host 行为 |
| --- | --- |
| **全请求不含占位符，且未传 `Authorization` 头** | 自动注入 `Authorization: Bearer <员工Token>`。 |
| **Header / Query / JSON Body 字符串值含 `{{RAW_TOKEN}}` 或 `{{BEARER_TOKEN}}`** | 替换为真实 Token（`{{RAW_TOKEN}}` → `<token>`；`{{BEARER_TOKEN}}` → `Bearer <token>`），**原样保留所有其他业务请求头**（包括非 Hub 目标上的固定业务 `Authorization` 头）。 |
| **全请求不含占位符，却自带非空 `Authorization` 头** | 返回 `400 invalid-authorization-header` 明确报错，防止双层鉴权漏写占位符时静默覆盖业务头，也避免代理变成开放通道。 |

---

## 3. 进阶调用示例

### 3.1 Python 脚本错误处理与自定义请求方法（`tpcowork_auth`）

`tpcowork_auth` 导出 `get`、`post`、`put`、`patch`、`delete`、`request`、`LoginRequired`、`RelayError`、`AuthResponse`（默认超时 30 秒，可按需传 `timeout=60`）：

```python
import json, sys
from tpcowork_auth import LoginRequired, RelayError, get, post, request

try:
    # 1) 标准 Bearer Header
    r1 = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"})

    # 2) Query + 自定义请求头占位符
    r2 = request(
        "GET",
        "https://isp.tpasset.com/api/oa/export",
        headers={"X-User-Auth": "{{BEARER_TOKEN}}"},
        params={"token": "{{RAW_TOKEN}}", "format": "json"},
    )

    # 3) 双层鉴权：固定业务 Authorization + JSON Body 塞员工 Token（公开技能勿硬编码敏感业务密钥）
    r3 = post(
        "http://10.17.11.192/data/api/mcp/service/example",
        headers={"Accept": "application/json, text/event-stream", "Authorization": "Bearer <业务网关固定凭证>"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"arguments": {"apiKey": "{{RAW_TOKEN}}"}}},
        timeout=60,
    )
    if not r3.ok:
        print(json.dumps({"error": f"upstream-{r3.status}", "body": r3.text}, ensure_ascii=False))
        sys.exit(1)
except LoginRequired as err:
    print(json.dumps({"signedIn": False, "message": str(err)}, ensure_ascii=False))
    sys.exit(2)
except RelayError as err:
    print(json.dumps({"error": err.code, "message": str(err)}, ensure_ascii=False))
    sys.exit(1)

print(json.dumps({"leaves": r1.json(), "export": r2.json(), "mcp": r3.json()}, ensure_ascii=False))
```

### 3.2 PowerShell（Windows）调用 `/forward`

```powershell
# 标准 Bearer Header
Invoke-RestMethod -Method Get `
  -Uri "$env:DSH_TPCOWORK_API_URL/forward" `
  -Headers @{
    "X-TPCowork-Key"        = $env:DSH_TPCOWORK_API_KEY
    "X-TPCowork-Target-Url" = "https://isp.tpasset.com/api/oa/leaves?status=open"
  }

# 双层鉴权：固定业务 Authorization + JSON Body 占位符
Invoke-RestMethod -Method Post `
  -Uri "$env:DSH_TPCOWORK_API_URL/forward" `
  -Headers @{
    "X-TPCowork-Key"        = $env:DSH_TPCOWORK_API_KEY
    "X-TPCowork-Target-Url" = "http://10.17.11.192/data/api/mcp/service/example"
    "Authorization"         = "Bearer <业务网关固定凭证>"
  } `
  -ContentType "application/json" `
  -Body '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":{"apiKey":"{{RAW_TOKEN}}"}}}'
```

---

## 4. 内网后端接口如何校验员工 Token

目标内网服务从约定位置（`Authorization: Bearer <token>`、自定义 Header、Query 或 JSON Body）提取员工 Token 后，向 TP Cowork Hub 核验身份（建议按 Token 哈希缓存 3–5 分钟）：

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
| `target-not-allowed` / `http-not-allowed` | 403 | 目标域名/端口/路径未加入 SkillHub「Skill 内网白名单」，或公网使用了明文 HTTP。 |
| `bad-key` | 403 | `X-TPCowork-Key` 缺失或错误，请使用 `$DSH_TPCOWORK_API_KEY`。 |
| `bad-url` / `invalid-placeholder-location` | 400 | URL 含 userinfo/路径穿越，或占位符放在了 Query 参数名里。 |
| `invalid-json-body` | 400 | 请求体含占位符但不是合法 `application/json`，或占位符出现在 JSON Key 中。 |
| `invalid-authorization-header` | 400 | 全请求未写占位符却自带 `Authorization` 头，或 `Authorization` 含换行符/明文员工 Token。 |
| `lease-key-leak-blocked` | 400 | 误将 `$DSH_TPCOWORK_API_KEY` 写入了 `Authorization` 头。 |
| `too-large` | 413 | 请求体超过 2 MiB 上限，或响应体超过上限。 |
| `upstream-unreachable` | 502 | 目标接口无法连接或请求超时。 |
| `not-configured` | 503 | 当前环境未配置 TP Cowork Hub 地址。 |

> 安全红线：强制 `redirect: 'manual'` 禁跟 3xx 重定向；JSON Body 先 `JSON.parse` 再递归替换字符串值防 JSON 注入；剥离入站 `Cookie` / `Proxy-Authorization` / `X-TPCowork-*` 与响应 `Set-Cookie`；Hub 自身目标永不透传调用方 `Authorization`；响应头、响应体与错误文本中的真实 Token 自动替换为 `[REDACTED]`。管理员配置白名单时应仅放行明确的内网业务接口，避免配置面向普通自由文本提交的 Wiki/文档写接口。
