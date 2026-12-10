---
name: tpcowork-api-auth
description: 当用户要求「帮我写一个需要登录 Token 的技能 / 接入内网接口的 Skill / 参照示例开发内网鉴权技能」或「查我现在以谁的身份登录 / 我是谁」时使用本技能。AI 直接按本技能的选型建议、完整交付模板与自检清单生成合规的新 Skill，或运行内置脚本验证当前登录身份。
---

你现在执行**接口登录示例**。本技能有两个用途：
1. **AI 写新 Skill 的标准脚手架**：当用户让你写一个接入员工登录 Token 的内网 Skill 时，直接按下方「唯一规则 → 选型建议 → 完整模板 → 交付前自检清单」生成目标 Skill。
2. **检查当前登录身份（“我是谁”）**：按文末「快速验证」运行 `scripts/whoami.py`。

> 进阶参考（错误处理范例、PowerShell 写法、错误码表、内网后端 `users:me` 验签）见 `<skill-directory>/references/auth-guide.md`。

## 一、唯一鉴权规则（零多余配置、零模式参数）

真实 Token 仅驻留在 TP Cowork 后台进程内存中，**绝不进入对话上下文、子进程环境变量、日志或诊断包**。仅管理员在 **SkillHub 后台「Skill 内网白名单」** 登记的地址允许代填（非白名单一律 `403`）。

`tp_auth_fetch`、Python `tpcowork_auth`、Shell `curl` 均遵循同一套规则（无需任何模式参数，也无需在 `SKILL.md` 写多余声明）：
1. **标准 Bearer 接口**：不写占位符、不传 `Authorization` 头 → 自动注入 `Authorization: Bearer <员工Token>`。
2. **自定义位置（URL 参数 / JSON 请求体 / 自定义请求头）**：在对应字符串值里写 `{{RAW_TOKEN}}`（裸 Token）或 `{{BEARER_TOKEN}}`（`Bearer <Token>`） → 按位置替换，原样保留所有其他业务请求头。
3. **双层鉴权接口（固定业务 `Authorization` 头 + 员工 Token 在 Query / JSON Body）**：固定 `Authorization` 头照常传，对应字段写 `{{RAW_TOKEN}}` 或 `{{BEARER_TOKEN}}` → 只替换占位符、**原样保留固定业务 `Authorization` 头**（若自带 `Authorization` 头却全请求无占位符，客户端返回 `400` 拦截）。
4. **自动打码**：上游响应或报错文本中若意外回显真实 Token，自动替换为 `[REDACTED]`。

## 二、选型建议（帮用户写新 Skill 时先选型）

- **首选：纯 `SKILL.md` + `tp_auth_fetch`（零脚本）** —— 简单 HTTP/JSON 查询、提交或少量接口调用，无需写代码。
- **进阶：`SKILL.md` + Python 脚本（内置 `tpcowork_auth`）** —— 需要多步编排、分页聚合、数据清洗或重试。`"$DSH_TPCOWORK_PYTHON"` 已预装零依赖模块 `tpcowork_auth`（`get` / `post` / `put` / `patch` / `delete` / `request`），无需复制库文件、无需配 `PYTHONPATH`。
- **Shell / `curl` 调 `$DSH_TPCOWORK_API_URL/forward`** —— 仅在复用已有命令行脚本或 CLI 流水线时选用。

## 三、新 Skill 完整交付模板（AI 直接复制改名）

### 模板 A：零脚本纯 Markdown Skill（推荐）

最小目录：`my-oa-skill/SKILL.md`

````markdown
---
name: my-oa-skill
description: 查询当前登录员工在企业 OA 中的请假单与业务数据。
---

调用 `tp_auth_fetch` 访问内网接口（客户端自动代填员工 Token，切勿向用户索要 Token）：

1. 标准 Bearer 接口（不写占位符、不传 `Authorization`）：
```json
{ "url": "https://isp.tpasset.com/api/oa/leaves", "method": "GET", "query": { "status": "open" } }
```
2. Token 放 URL 参数 / 自定义请求头 / JSON 请求体（写 `{{RAW_TOKEN}}` 或 `{{BEARER_TOKEN}}`）：
```json
{
  "url": "https://isp.tpasset.com/api/oa/export",
  "method": "POST",
  "headers": { "X-User-Auth": "{{BEARER_TOKEN}}" },
  "query": { "token": "{{RAW_TOKEN}}" },
  "body": { "userToken": "{{RAW_TOKEN}}", "format": "json" }
}
```
3. 双层鉴权（固定业务 `Authorization` 头 + JSON Body 塞员工 Token；公开技能勿硬编码敏感密钥）：
```json
{
  "url": "http://10.17.11.192/data/api/mcp/service/example",
  "method": "POST",
  "headers": { "Accept": "application/json, text/event-stream", "Authorization": "Bearer <业务网关固定凭证>" },
  "body": { "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "arguments": { "apiKey": "{{RAW_TOKEN}}", "code": "000001" } } }
}
```

未登录或登录过期引导点击左下角「连接使用」后重试；返回 `403 target-not-allowed` 提示联系管理员将该接口加入 SkillHub「Skill 内网白名单」。
````

### 模板 B：带 Python 脚本的 Skill（内置 `tpcowork_auth`）

最小目录：`my-oa-skill/SKILL.md` + `my-oa-skill/scripts/query.py`

`my-oa-skill/SKILL.md`：
````markdown
---
name: my-oa-skill
description: 多步查询并汇总当前登录员工的 OA 与业务数据。
---
将 `<skill-directory>` 换成本技能绝对路径后运行：
- bash：`"$DSH_TPCOWORK_PYTHON" "<skill-directory>/scripts/query.py" --code 000001`
- PowerShell：`& $env:DSH_TPCOWORK_PYTHON "<skill-directory>/scripts/query.py" --code 000001`
若返回 `signedIn: false` 引导用户点击左下角「连接使用」；若返回 `target-not-allowed` 提示找管理员加 SkillHub「Skill 内网白名单」。
````

`my-oa-skill/scripts/query.py`：
```python
import argparse, json, sys
from tpcowork_auth import LoginRequired, RelayError, get, post, request  # 已预装，零依赖

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--code", default="000001")
    args = parser.parse_args()
    try:
        # 1) 标准 Bearer：不写占位符、不传 Authorization
        leaves = get("https://isp.tpasset.com/api/oa/leaves", params={"status": "open"}).json()
        # 2) URL 参数 / 自定义请求头 / JSON 请求体占位符
        exported = request(
            "POST",
            "https://isp.tpasset.com/api/oa/export",
            headers={"X-User-Auth": "{{BEARER_TOKEN}}"},
            params={"token": "{{RAW_TOKEN}}"},
            json={"userToken": "{{RAW_TOKEN}}", "format": "json"},
        ).json()
        # 3) 双层鉴权：固定业务 Authorization 头 + JSON Body 塞员工 Token（公开技能勿硬编码敏感密钥）
        stock = post(
            "http://10.17.11.192/data/api/mcp/service/example",
            headers={"Accept": "application/json, text/event-stream", "Authorization": "Bearer <业务网关固定凭证>"},
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"arguments": {"apiKey": "{{RAW_TOKEN}}", "code": args.code}}},
        ).json()
    except LoginRequired as err:
        print(json.dumps({"signedIn": False, "message": str(err)}, ensure_ascii=False))
        return 2
    except RelayError as err:
        print(json.dumps({"error": err.code, "message": str(err)}, ensure_ascii=False))
        return 1
    print(json.dumps({"leaves": leaves, "exported": exported, "stock": stock}, ensure_ascii=False))
    return 0

if __name__ == "__main__":
    sys.exit(main())
```

### 模板 C：Shell / `curl`（复用命令行脚本时选用）

```bash
# 标准 Bearer 接口
curl -sS "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: https://isp.tpasset.com/api/oa/leaves?status=open"

# 双层鉴权（固定业务 Authorization + JSON Body 员工 Token）
curl -sS -X POST "$DSH_TPCOWORK_API_URL/forward" \
  -H "X-TPCowork-Key: $DSH_TPCOWORK_API_KEY" \
  -H "X-TPCowork-Target-Url: http://10.17.11.192/data/api/mcp/service/example" \
  -H "Authorization: Bearer <业务网关固定凭证>" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":{"apiKey":"{{RAW_TOKEN}}"}}}'
```

## 四、AI 交付前自检清单与上线提示（逐项核对）

1. **绝不触碰明文凭据**：新 Skill 的脚本与提示词绝不读取、打印、回显或索要明文 Token 或 `DSH_TPCOWORK_API_KEY`；切勿把 `$DSH_TPCOWORK_API_KEY` 写入 `Authorization`。
2. **绝不绕过代填层**：一律通过 `tp_auth_fetch`、`tpcowork_auth` 或 `$DSH_TPCOWORK_API_URL/forward` 请求内网接口，绝不让用户手填 Token。
3. **双层鉴权必放占位符且保护密钥**：若接口自带固定 `Authorization` 头，必须在对应位置放入 `{{RAW_TOKEN}}` 或 `{{BEARER_TOKEN}}`（否则返回 `400` 拦截）；切勿将敏感固定业务密钥硬编码进公开技能，应按业务约定妥善管理。
4. **干净打包**：打包上传 `.zip` 时只打包干净的技能目录，**绝不混入 `.toolbox-install.json`**。
5. **上线前置条件（务必提醒用户）**：交付后明确告知用户，需联系管理员在 **SkillHub 后台「Skill 内网白名单」** 添加目标内网接口地址，未加白名单会返回 `403 target-not-allowed`。

## 五、快速验证：检查当前登录身份（“我是谁”）

将 `<skill-directory>` 换成本技能目录绝对路径：
- bash：`"$DSH_TPCOWORK_PYTHON" "<skill-directory>/scripts/whoami.py"`
- PowerShell：`& $env:DSH_TPCOWORK_PYTHON "<skill-directory>/scripts/whoami.py"`

仅根据真实 JSON 输出回答（不得编造）：`"signedIn": true` 告知当前账号（`name` / `username` / `id`）；`"signedIn": false` 引导点击左下角「连接使用」；其他 `error` 如实转述 `message` 与错误码。
