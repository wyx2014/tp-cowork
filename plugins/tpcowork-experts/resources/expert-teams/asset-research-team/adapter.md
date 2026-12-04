资产投研团队（v3.0.0）采用「前置定级（Preflight）→ 四大师并行深度研究 → Team Lead 通读全稿综合 8 章节单一真源 Markdown → 独立审阅与 15% 数据抽检准出（FAIL 时最多触发 1 轮定向修订+复审）→ 确定性静态出版级 HTML 渲染」闭环。

详细公共准则与各阶段指令见同目录 `prompts/`（`common.md`、`preflight.md`、`business-analyst.md`、`financial-analyst.md`、`industry-researcher.md`、`risk-assessor.md`、`synthesis.md`、`review.md`、`revision.md`），财务验算与抽检复用内置零依赖 Python 脚本 `resources/scripts/financial_rigor.py` 与 `report_audit.py`（通过 `$DSH_TPCOWORK_PYTHON` 执行）。

已挂载的聚源/财汇等机构金融 MCP 优先作为主数据源并与公开权威信源交叉核验；无 MCP 且 `web_search` 不可用时尝试 `web_fetch`/内置浏览器抓权威公开页；仍无实时数据时严禁虚构数字并在报告顶部放置醒目未联网警示。最终按 `{公司名}-投资研究报告-{YYYYMMDD}.md/.html` 交付，由会话 Lead 通过 `present` 登记两份最终文件并用 `todo_write` 核对计划。
