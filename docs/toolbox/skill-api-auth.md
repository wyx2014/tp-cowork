# 技能调用内部接口指南

用户在 TP Cowork 左下角点击「连接使用」登录后，技能可在**零明文 Token 暴露**的前提下，以当前登录员工的身份访问管理员配置的内网白名单接口。真实 Token 仅驻留在 Host 私有凭证库中，永不进入模型上下文、子进程环境变量、会话日志（`session.v4.jsonl`）或诊断上报包。

内置技能「接口登录示例」（`plugins/tpcowork-toolbox/resources/skills/tpcowork-api-auth`）是按本指南编写的可直接运行与照抄的完整范本。

## 一、核心架构（一道白名单防线 + 一个统一代填层）

```text
纯 Markdown Skill ──▶ Host 原生工具 tp_auth_fetch
                                           │
Python / Shell 脚本 ──▶ 本机环回 Relay     ▼
   127.0.0.1:<port>/forward         TP Cowork Host
   X-TPCowork-Key +                 1. 实时核验登录态（登出 / Hub 401 立即失效）
   X-TPCowork-Target-Url            2. 校验 SkillHub 下发的企业内网域名白名单（非白名单 403）
                                    3. 统一代填 {{RAW_TOKEN}} / {{BEARER_TOKEN}}，
                                       保留其他合法业务请求头，强制 redirect: 'manual'
                                    4. 响应头、响应体与错误文本反向打码 ([REDACTED])
                                           │
                                           ▼
                                     企业内网服务
```

**唯一代填规则（零模式参数）**：
- **Header / URL Query / JSON Body 字符串值中出现 `{{RAW_TOKEN}}` 或 `{{BEARER_TOKEN}}`** → 按位置替换，**原样保留调用方传入的所有其他业务请求头**（包括非 Hub 目标的固定业务 `Authorization` 头）。
- **全请求未出现任何占位符且未传 `Authorization`** → 自动注入 `Authorization: Bearer <员工Token>`。
- **全请求未出现任何占位符却自带非空 `Authorization`** → 返回 `400 invalid-authorization-header` 明确报错，避免双层鉴权漏写占位符时被悄悄覆写，也绝不退化成开放代理。

## 二、三种接入方式（3 分钟照抄跑通）

### 1. 纯 Markdown 零脚本技能：`tp_auth_fetch`

```json
// 标准 Bearer Header（不写占位符即自动注入）
{ "url": "https://isp.tpasset.com/api/oa/leaves", "method": "GET", "query": { "status": "open" } }

// 双层鉴权：固定业务 Authorization + JSON Body 注入员工 Token
{
  "url": "http://10.17.11.192/data/api/mcp/service/example",
  "method": "POST",
  "headers": { "Accept": "application/json, text/event-stream", "Authorization": "Bearer <固定业务Token>" },
  "body": { "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "arguments": { "apiKey": "{{RAW_TOKEN}}" } } }
}
```

### 2. Python 脚本技能：内置 `tpcowork_auth`（零依赖，已预装进 `$DSH_TPCOWORK_PYTHON`）

```python
from tpcowork_auth import get, post

# 标准 Bearer Header
leaves = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"}).json()

# 双层鉴权：固定业务 Authorization + JSON Body 占位符
stock = post(
    "http://10.17.11.192/data/api/mcp/service/example",
    headers={"Accept": "application/json, text/event-stream", "Authorization": "Bearer <固定业务Token>"},
    json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"arguments": {"apiKey": "{{RAW_TOKEN}}"}}},
).json()
```

> 向后兼容：`tpcowork_auth` 保留 `TOKEN_PLACEHOLDER`（`= "{{RAW_TOKEN}}"`）、`BEARER_PLACEHOLDER`（`= "{{BEARER_TOKEN}}"`）及可选参数 `auth_mode`（静默忽略），旧脚本无需改动即可运行。

### 3. Shell / `curl` 脚本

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

> 旧别名路由 `/<api>/<path>`（如内置 `hub` 别名 `/hub/tpcoworkapi/convex/query` 及 `tpcoworkhub.apis` 静态条目）与 `DSH_TPCOWORK_TOKEN_PLACEHOLDER` / `DSH_TPCOWORK_BEARER_PLACEHOLDER` 环境变量均保持向后兼容。

## 三、企业内网域名白名单与安全边界

登录后 Host 从 `GET /tpcoworkapi/client-config` 同步 `skillAuth.targets`（并合并静态 `tpcoworkhub.apis` 与内置当前 Hub），登出、切换账号或 Hub 401 时立即清空：
- `hostPattern` 仅允许精确域名/IP 或至少两级后缀的子域通配符（如 `*.tpasset.com`，严禁 `*`、`*.com`）。
- 明文 `http` 仅允许回环地址、RFC1918 私网 IP（`10/8`、`172.16/12`、`192.168/16`）或当前配置的非 HTTPS 测试 Hub 主机。
- 拒绝 `userinfo`（`user:pass@`）、路径穿越（`..`、`%2e`、`%2f`、`\`）；路径前缀按 `/` 段边界严格匹配；非白名单地址一律 `403` 拒绝。
- 强制 `redirect: 'manual'` 禁止带 Token 跟随 3xx；剥离入站 `Cookie` / `Proxy-Authorization` / `X-TPCowork-*` 与响应 `Set-Cookie`；Hub 目标永不透传调用方 `Authorization`；禁止 `Authorization` 含 `\r\n`、`$DSH_TPCOWORK_API_KEY` 或明文员工 Token；请求体上限 2 MiB；JSON Body 严格先 `JSON.parse` 再递归替换字符串值。
- 仅 TP Cowork Hub 自身返回 401 触发桌面登录失效；第三方白名单内网接口返回 401 不注销桌面登录。
- 响应头、响应体与错误文本中的真实 Token 原文、URL 编码与 JSON 转义形式均自动替换为 `[REDACTED]`；诊断日志仅记录无密钥审计字段（`skill-auth.allow` / `skill-auth.deny`）。

## 四、常见错误码（`X-TPCowork-Relay-Error`）

| 代码 | 状态 | 原因与处理 |
|---|---|---|
| `login-required` / `login-expired` | 401 | 用户未登录或登录已过期，请引导点击「连接使用」 |
| `target-not-allowed` / `http-not-allowed` | 403 | 目标未命中企业内网白名单或公网使用了明文 HTTP |
| `bad-key` | 403 | `X-TPCowork-Key` 缺失或错误 |
| `bad-url` / `invalid-placeholder-location` | 400 | URL 非法/含穿越，或占位符放在了 Query 参数名中 |
| `invalid-json-body` | 400 | 含占位符的请求体不是合法 JSON，或占位符出现在 JSON Key 中 |
| `invalid-authorization-header` / `lease-key-leak-blocked` | 400 | 无占位符却自带 `Authorization`，或 `Authorization` 含控制字符、明文 Token、`$DSH_TPCOWORK_API_KEY` |
| `too-large` | 413 | `/forward` 与 `tp_auth_fetch` 请求体上限 2 MiB，或响应体超出上限 |
| `upstream-unreachable` | 502 | 目标接口无法连接或请求超时 |
| `not-configured` | 503 | 未配置 TP Cowork Hub 地址 |

## 五、源码与测试位置

- 源码：`plugins/tpcowork-toolbox/src/host/tpcoworkhub/{skill-auth-policy,auth-injector,relay,index}.ts`、`plugins/tpcowork-toolbox/src/host/skills/auth-fetch.ts`、`plugins/tpcowork-toolbox/resources/python/tpcowork_auth.py`。
- 测试：`plugins/tpcowork-toolbox/tests/{skill-auth-policy,auth-injector,relay-v2-and-auth-fetch,skill-api-relay}.spec.ts` 与 `scripts/tests/skill-api-auth.spec.mjs`。
