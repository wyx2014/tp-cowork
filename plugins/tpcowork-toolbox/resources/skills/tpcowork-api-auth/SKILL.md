---
name: tpcowork-api-auth
description: 演示技能如何安全复用当前 TP Cowork 登录员工的身份调用内网白名单接口：可即时查询“我是谁”，并提供 tp_auth_fetch、内置 Python（tpcowork_auth）与 Shell curl 的 3 分钟极简接入范例。
---

你现在执行**接口登录示例**。本技能既是「当前登录身份检查演示」，也是面向企业内网技能开发者的**极简鉴权范本**。

## 核心规则（30 秒看懂）

用户登录 TP Cowork 后，真实 Token 仅留在后台进程内存中，**绝不进入对话上下文、子进程环境变量、会话日志或诊断包**。

只有管理员在 SkillHub 后台加入**内网域名白名单**的地址允许代填员工 Token（非白名单一律 `403`）。无论用 `tp_auth_fetch`、Python 还是 `curl`，规则完全统一：
- **不写占位符（且不传 `Authorization` 头）** → 自动注入 `Authorization: Bearer <员工Token>`。
- **在 Header / Query / JSON Body 任意字符串值里写 `{{RAW_TOKEN}}` 或 `{{BEARER_TOKEN}}`** → 按位置替换，**原样保留所有其他业务请求头**（包括双层鉴权场景下的固定业务 `Authorization` 头）。
- 响应与错误文本若意外回显真实 Token，自动打码为 `[REDACTED]`。

---

## 快速验证：检查当前登录身份

将 `<skill-directory>` 换成本技能目录的绝对路径：

- **bash**：`"$DSH_TPCOWORK_PYTHON" "<skill-directory>/scripts/whoami.py"`
- **PowerShell**：`& $env:DSH_TPCOWORK_PYTHON "<skill-directory>/scripts/whoami.py"`

根据 JSON 输出回答：
- `"signedIn": true`：如实告知当前登录账号（`name` / `username` / `id`），不得编造字段。
- `"signedIn": false`：引导用户点击左下角「连接使用」登录后再试。
- 其他 `error`：如实转述 `message` 与错误码。

---

## 3 分钟接入范例（照抄即跑）

更完整的服务端校验与错误码见 `<skill-directory>/references/auth-guide.md`。

### 方式一：纯 Markdown 技能（`tp_auth_fetch` 工具）

```json
// 1. 标准 Bearer 接口（自动注入 Authorization: Bearer <员工Token>）
{
  "url": "https://isp.tpasset.com/api/oa/leaves",
  "method": "GET",
  "query": { "status": "open" }
}
```

```json
// 2. 自定义位置 / 双层鉴权（替换 JSON Body 中的 {{RAW_TOKEN}}，固定 Authorization 原样保留）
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
    "params": { "name": "query_stock", "arguments": { "apiKey": "{{RAW_TOKEN}}", "code": "000001" } }
  }
}
```

### 方式二：Python 脚本（内置 `tpcowork_auth`，零依赖直接 import）

```python
from tpcowork_auth import get, post

# 1. 标准 Bearer 接口
leaves = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"}).json()

# 2. 自定义位置 / 双层鉴权（直接写 "{{RAW_TOKEN}}" 或 "{{BEARER_TOKEN}}"）
stock = post(
    "http://10.17.11.192/data/api/mcp/service/example",
    headers={"Accept": "application/json, text/event-stream", "Authorization": "Bearer <固定业务Token>"},
    json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"arguments": {"apiKey": "{{RAW_TOKEN}}"}}},
).json()
```

### 方式三：Shell / `curl`

```bash
# 1. 标准 Bearer 接口
curl -sS "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: https://isp.tpasset.com/api/oa/leaves?status=open"

# 2. 自定义位置 / 双层鉴权
curl -sS -X POST "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: http://10.17.11.192/data/api/mcp/service/example" \
  -H "Authorization: Bearer <固定业务Token>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":{"apiKey":"{{RAW_TOKEN}}"}}}'
```

## 注意事项

- 新业务域名需先联系管理员加入 SkillHub **内网域名白名单**，未入白名单的地址会返回 `403 target-not-allowed`。
- **严禁**打印、回显或要求用户提供 `DSH_TPCOWORK_API_KEY`、登录 Token 或任何 `Authorization` 头内容；切勿把 `$DSH_TPCOWORK_API_KEY` 写入 `Authorization`（会被直接拦截）。
- 打包分享或上传 SkillHub 时，请从干净源码目录打包，**不要**把已安装目录中的 `.toolbox-install.json` 打进压缩包。
- 只报告接口返回的真实账号与数据字段，不编造信息。
