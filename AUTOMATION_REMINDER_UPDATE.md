# `@tpcowork/dsh-automation` 定时任务提醒与 WorkBuddy 风格会话控制变更方案

本文档完整记录本轮针对 `@tpcowork/dsh-automation` 的全部改动与关键实现细节（不改动 `tpcowork-ui` 及其他插件），便于在其他电脑上直接对照实施、评审或复用。

## 1. 背景与目标

改造前 `@tpcowork/dsh-automation` 存在四个核心体验缺口：

1. **窗口聚焦时无实时提醒**：原实现在应用窗口聚焦时不弹系统通知且页面内不绘制 Toast，用户在其他会话工作时只能看到侧栏小圆点。
2. **定时任务会话缺少快捷管理入口**：定时任务的创建源会话和结果会话顶栏均没有启停开关、编辑入口或历史运行抽屉。
3. **左侧会话列表杂乱**：每次运行都会新增一条带长时间戳的对话，且绑定工作区的任务会写入「默认工作区」等文件夹，污染日常对话列表。
4. **新会话刷新与模型建任务偶发不顺畅**：后台新跑完的会话未及时同步到客户端 `sessions.list`；口头说“帮我设置提醒 XX 点查天气”时模型容易错建成泛化纯提醒 + 立刻执行。

本次改造原则：**不修改 Host 存储结构与通信协议**，代码保持简洁、无多余兼容层。

---

## 2. 涉及文件清单

### `plugins/tpcowork-automation/`（核心改动）

| 类型 | 文件路径 | 职责说明 |
| --- | --- | --- |
| 修改 | `plugins/tpcowork-automation/src/run-monitor.ts` | 扩展 `RunNotice` 元数据；新增 `inApp` 回调，在窗口聚焦时也触发应用内弹窗 |
| 修改 | `plugins/tpcowork-automation/src/ui-state.ts` | 新增 `CatalogSnapshot.editTask` 与 `catalog.openTask(taskId)` |
| 修改 | `plugins/tpcowork-automation/src/AutomationPage.tsx` | 监听 `editTask`（按 `sequence` 去重）直接打开对应任务的编辑页 |
| 新增 | `plugins/tpcowork-automation/src/AutomationReminderToast.tsx` | 全局应用内提醒弹窗、Toggle 开关、自定义 Snooze、倒计时进度条、`⋯` 菜单、`⚙` 设置、批量操作 |
| 新增 | `plugins/tpcowork-automation/src/AutomationSessionHeader.tsx` | 定时任务会话顶栏控制组（编辑 / Toggle 开关 / 时钟按钮），兼容结果会话与创建源会话 |
| 新增 | `plugins/tpcowork-automation/src/AutomationRunHistoryDrawer.tsx` | 右侧「运行记录」抽屉、卡片列表与底部「下一次运行」 |
| 修改 | `plugins/tpcowork-automation/src/AutomationIcon.tsx` | 新增 `settings` 齿轮图标 |
| 修改 | `plugins/tpcowork-automation/src/executor.ts` | 移除 `workspace.attachSession(sessionId)`，所有定时运行会话统一归入「定时任务」分组（仍保留项目 `cwd`） |
| 修改 | `plugins/tpcowork-automation/src/session-groups.ts` | 新增 `collapseSessionsByTask` 按任务折叠为最新 1 行；当 `conversationAvailable` 新会话缺失于 `sessions.list` 时自动刷新 |
| 修改 | `plugins/tpcowork-automation/src/run-history.ts` | `runTitle` 改为 `任务名 · 频率`；`searchRuns` 保留格式化日期检索 |
| 修改 | `plugins/tpcowork-automation/src/tools.ts` | 明确 `cron` 工具描述：未来时间查/做某事（即便口头说“提醒”）一律用 `mode=task` |
| 修改 | `plugins/tpcowork-automation/src/ui.tsx` | 注册 `shell.overlay`（弹窗、抽屉）与 `conversation.session.header.utilities`；统一 `prune`、`AbortController` 与面板切换关抽屉 |
| 修改 | `plugins/tpcowork-automation/src/ui-locales.ts` | 侧栏入口统一为「定时任务 / Scheduled tasks」，精简状态文案并补齐全部中英文键 |
| 修改 | `plugins/tpcowork-automation/src/ui.css` | 紧凑风格追加弹窗、Toggle 开关、倒计时进度条与右侧抽屉样式（`+74` 行） |
| 修改 | `plugins/tpcowork-automation/tests/run-monitor.spec.ts` | 补充 `inApp`、`prune`、Snooze 校验、弹窗开关、`originSessionId` 匹配、`openTask`、会话折叠与 `runTitle` 单测 |

> 注：本方案仅修改 `plugins/tpcowork-automation/`，不触碰 `plugins/tpcowork-ui/`（左侧顶部导航入口仍保留 `tpcowork-ui` 默认文案）。

---

## 3. 核心设计与关键实现细节

### 3.1 `run-monitor.ts`：通知数据与触发时机
- `RunNotice` 新增字段：`executionMode`、`prompt`、`frequency`、`taskActive`、`hasConversation`、`conversationId?`、`error?`、`completedAt?`。
- `MonitorOptions` 新增 `inApp?(notice: RunNotice): void`。
- 在 `AutomationRunMonitor.observe()` 中，当 `notificationsEnabled()` 为 `true` 时，**先无条件调用 `this.options.inApp?.(notice)`**（不受窗口聚焦或静音限制），随后继续走原有系统/浏览器通知逻辑。

### 3.2 `ui-state.ts` & `AutomationPage.tsx`：直达编辑页
- `CatalogSnapshot` 新增 `editTask?: { taskId: AutomationTaskId; sequence: number }`，`AutomationCatalog` 新增 `openTask(taskId)`。
- `AutomationPage` 用 `lastEditSeq` 去重，监听 `state.editTask` 直接打开目标任务的 `AutomationEditor`。

### 3.3 `AutomationReminderToast.tsx`：右上角提醒弹窗
挂载于 `shell.overlay`（`id: 'tpcowork-automation.reminder-toast'`），宽度 `368px`，最多叠放 3 条（最新在前）：

- **头部（单行不换行）**：
  - 左侧：状态圆点（已完成 `#10b981` / 纯提醒 `--dsw-alias-brand-primary` / 失败 `--dsw-alias-state-error-primary`）+ 短标签（`定时提醒` / `已完成` / `运行失败`）+ 自动收起剩余秒数（如 `15s` 或 `15s（已暂停）`）。
  - 右侧：**WorkBuddy 同款 `36×20` 翡翠绿/浅灰 Toggle 开关** → `⋯` 菜单 → `⚙` 设置（仅首卡/多条顶部栏显示）→ `×` 仅收起。
  - **开关行为**：由共享辅助函数 `taskToggleState` 统一驱动（`frequency !== 'manual'` 一律展示）：`active`/`paused` 可直接调用 `pause`/`resume` 且不自动关闭弹窗；已完成的一次性任务（`status === 'completed'`）显示置灰关闭禁用态，悬停展示 WorkBuddy 风格深色气泡提示「当前任务已过期」。
- **中部**：可点击的任务标题（直达编辑页）+ 最多 2 行摘要（失败优先展示 `notice.error`）。
- **底栏（单行 3 焦点）**：
  - 左侧：`稍后提醒 ▾`（`5 / 15 / 30 / 60 分钟后`、`明天 09:00`、`自定义…` `1~1440` 分钟）；创建一次性 `reminder` 并标记当前已读。
  - 右侧：`知道了`（标记已读并关闭）+ `打开会话`（直达结果会话并同步标为已读）/ `查看记录`（跳至运行记录详情）。
- **`⋯` 菜单**：收纳 `编辑任务` 与助手任务的 `再运行一次`。
- **批量操作条**（`notices.length > 1`）：显示条数、`全部收起`（不消未读）、`全部已读`。
- **`⚙` 提醒设置**（持久化至 `localStorage['tpcowork-automation-toast-prefs']`）：
  - `popupEnabled`（默认 `true`）、`soundEnabled`（默认 `true`，Web Audio 双音合成并加 `300ms` 节流防叠播）、`autoDismissSeconds`（`0 | 15 | 30 | 60`，默认 `0` 不自动收起）。
  - **倒计时稳定性**：用 `tickRef` 保存动态状态，避免悬停单卡重建 `setInterval` 导致其他卡片计时抖动；悬停、打开设置或编辑自定义时长时暂停；底部 `2px` 翡翠绿进度条独立加 `border-radius: 0 0 16px 16px; overflow: hidden;`（**切勿**在 `.tp-auto-toast` 上加 `overflow: hidden`，否则会裁切 `⋯` 下拉菜单）。
- **健壮性**：
  - `mutateOrThrow` 检查 `catalog.mutate()` 的布尔返回值，返回 `false` 时抛错并展示 `toastActionFailed`，杜绝失败时静默关窗；
  - 监听全局 `pointerdown` 与 `Escape` 关闭 `⋯` 菜单与 `⚙` 设置；队列清空时重置全部瞬态 UI 状态。

### 3.4 `AutomationSessionHeader.tsx` & `AutomationRunHistoryDrawer.tsx`：会话顶栏与右侧抽屉
- **顶栏注册**：挂到 `conversation.session.header.utilities`（`id: 'tpcowork-automation.session-header'`, `order: -10`），**必须显式传入 `inject: sessionId => ({ sessionId })`**。
- **会话匹配（`findTaskRunBySession`）**：优先匹配结果会话（`conversationId` / `sessionId`），其次匹配创建源会话（`originSessionId`，多条时取 `updatedAt` 最新）。普通会话不渲染。
- **按钮顺序**：`编辑铅笔图标` → `36×20 翡翠绿/浅灰 Toggle 开关`（`completed` 一次性任务显示置灰关闭禁用态，悬停展示「当前任务已过期」）→ `32×32 圆角方块时钟按钮`（切换右侧抽屉）。
- **右侧抽屉**：挂于 `shell.overlay`，展示该任务历次运行卡片（`今天/昨天/明天 + 月日 时:分`、状态与未读圆点、摘要）与底部 `下一次运行`；点击未读卡片切会话时同步 `markRunViewed`。
- **自动关闭**：切到非当前任务的会话（`AutomationSessionHeader` 内 `useEffect`）或切到非对话主面板（`ui.tsx` 订阅 `ctx.layout.panelInfo`）时自动 `drawer.close()`。

### 3.5 `executor.ts` & `session-groups.ts`：统一归入「定时任务」并实时刷新
- **`executor.ts`**：保留 `const cwd = workspace?.path ?? ...`，**删除 `if (workspace) await workspace.attachSession(sessionId)`**，使所有定时运行会话不再写入「默认工作区」等真实工作区列表。
- **`session-groups.ts`**：
  - 仅在 `run.conversationAvailable` 为 `true` 时将 `sid` 加入 `catalogSessions`；若该 `sid` 尚未出现在 `ctx.sessions.list.byId` 中，通过 `refreshedFor` 去重后自动调用一次 `ctx.sessions.refresh()`（避免在 Host `flush` 前空刷新导致新会话不显示）。
  - 通过泛型纯函数 `collapseSessionsByTask<T extends string>(ownedIds, tasks)` 将同一 `taskId` 的多次运行折叠为最新 `startedAt` 的 1 条；未被 `catalog` 匹配的冷历史会话保留不隐藏。

### 3.6 命名、会话标题与 `cron` 工具引导
- **命名统一**：插件内页面与侧栏会话分组统一为 `定时任务` / `Scheduled tasks`。
- **会话标题**：`run-history.ts` 的 `runTitle` 改为 `${task.name} · ${frequency}`（如 `提醒我休息 · 每天` / `Report · Daily`）；`searchRuns` 补充格式化后的 `startedAt` 以保留日期搜索能力。
- **`tools.ts`**：在 `cron` 工具 `description` 中明确要求——只要用户让未来某时间查/汇总/执行某事（哪怕口头说“提醒”），必须使用 `mode=task` 并把完整动作写入 `message`，不要拆成纯提醒 + 立刻执行。

---

## 4. 在另一台电脑上的构建与验证步骤

```powershell
# 1. 类型检查并构建 tpcowork-automation
node plugins/tpcowork-automation/build.mjs --typecheck
node plugins/tpcowork-automation/build.mjs

# 2. 运行单元测试（Windows 下若 vitest.config.ts 的 URL glob 未匹配，可用独立 config 指定 include 路径）
node ..\deepseek-harness\node_modules\vitest\vitest.mjs run --config plugins/tpcowork-automation/vitest.config.ts

# 3. 启动桌面端验证（在 VS Code / Electron 终端中需先清掉 ELECTRON_RUN_AS_NODE）
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
npm run dev
```

### 手动验收清单
1. **提醒弹窗**：任意会话中等待纯提醒或助手任务到点 → 右上角弹出 `16px` 圆角卡片、单行头部不换行；测试 Toggle 开关、`稍后提醒 ▾`（预设 / 明天 09:00 / 自定义）、`⋯` 菜单不被裁切且点击外部/`Esc` 关闭、`⚙` 设置与倒计时进度条、点击「打开会话」自动消未读。
2. **会话顶栏与右侧抽屉**：打开定时任务的**源会话**和**结果会话**，确认顶栏出现 `编辑 / 开关 / 时钟按钮`；展开右侧「运行记录」抽屉切换卡片、确认底部「下一次运行」随开关实时变化；切回普通会话确认抽屉自动收起。
3. **左侧「定时任务」分组**：新建绑定工作区的定时助手任务并等待跑完 → 无需手动点击即自动出现在「定时任务」分组（不进入「默认工作区」），标题为 `任务名 · 频率`，多次运行折叠为 1 行。
4. **对话创建**：对助手说「帮我设置提醒 XX:XX 查一下今天的天气」→ 确认生成的是 `mode=task`（助手任务）且指令完整，不会拆成泛化纯提醒 + 立刻查询。
