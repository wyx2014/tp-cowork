# `@tpcowork/dsh-snapshots`

WorkBuddy 风格文件修改快照与按轮次一键回退插件（复刻 `modify_backup_v2` 机制），**不修改 `deepseek-harness` 宿主/底座**。

## 目录结构

默认保存在 `<dshHome>/snapshots/<sessionId>/`（Windows 下一般为 `C:\Users\<用户>\.dsh\snapshots\<sessionId>\`）：

```text
<dshHome>/snapshots/<sessionId>/
├── session-dir.json
├── objects/<sha1前2位>/<sha1>
├── modify_backup_v2/
│   └── commits/<turn>/snapshots/<sha1前8位>.<文件名>
├── file-history/
│   └── <turn>-<sha1前8位>.<文件名>
└── .modify_backup_meta/
    ├── <turn>.json
    └── reverted/<turn>.<时间戳>.json
```

## 工作原理

- **Host（`src/host.ts`、`src/workspace.ts`、`src/rules.ts`、`src/storage.ts`、`src/remote.ts`）**：
  - **快路径**：订阅 `tools/pre-execute`、`fs/write-intent`、`fs/edit-intent`，在内置文件工具写入/编辑前静默保存原文件副本（含工作区外文件）；
  - **工作区基线 diff（按会话目录隔离）**：顶层会话在 `turn/start` 仅对当前会话专属的时间戳子目录 `sessionDir`（若关闭 `sessionSubdir` 则扫描工作区根目录并排除其他会话的时间戳子目录）建立独立副本的 SHA-1 内容寻址对象库（`objects/`），并在 `agent/turn-stopping` / `turn/end` 对比差异，捕获 Shell / Python 脚本 / 外部进程新建、修改、删除的所有产物，同时杜绝同工作区多会话互相串文件；
  - **过滤与阈值**：内置排除规则默认跳过 `node_modules`、`.git`、`.venv`、`__pycache__` 等依赖/缓存目录、符号链接及快照自身目录（不排除 `dist`/`out`/`output`）；单文件阈值默认 `100 MB`，工作区文件数保护上限默认 `5000`；
  - **跨轮次倒序回退 + 会话消息同步截断（对标 WorkBuddy）**：
    - `tpcoworkSnapshots.restore` 会聚合所有 `t >= targetTurn` 的变更（每条路径取最早记录一次恢复/删除）；覆盖或删除工作区文件前先将当前版本归档到 `file-history/`，已回退轮次的元数据移入 `.modify_backup_meta/reverted/`，同时保留 `modify_backup_v2/commits/<turn>/` 不做物理删除；
    - 回退后同步通过 `sessionController.fork` 截断到 `targetTurn - 1` 轮结束、保留原会话标题、将更早轮次快照迁移至新会话并隐藏/安排清理旧会话（回退第 1 轮时打开同工作区新空白会话），前端无缝切换，使文件与对话消息一致回退。
  - **每会话独立时间戳产出目录（零底座改动）**：保持底座 `session.header.cwd === workspace.path` 不变；顶层会话首次运行时在所属工作区下自动分配 `<工作区>/YYYY_MM_DD_HH-mm-ss/`（映射持久化于 `session-dir.json`），并通过 `agent/pre-step` 引导模型将本会话新建产物默认写入该子目录，回退 fork 后沿用同一子目录。
- **Client（`src/client.tsx`）**：
  - 挂载在 `conversation.chat.assistant-actions` 槽位，与消息栏的复制/赞/踩/分支图标并排呈现 `↩` 图标按钮（悬停显示原生 `Tooltip`「回退到此轮之前」），无文件修改的普通对话不渲染；
  - 点击后弹出原生 `Modal` 确认框展示跨轮次聚合后的全部受影响文件（`恢复旧版` / `删除新建`）；涉及后续多轮时提示同时撤销的轮次数，回退完成后即时刷新并移除已撤销轮次的 `↩` 按钮。

## 配置项

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用快照备份 |
| `rootDir` | `""` | 自定义快照根目录，空串时默认 `<dshHome>/snapshots` |
| `sessionSubdir` | `true` | 是否为每个新会话在工作区下分配 `YYYY_MM_DD_HH-mm-ss` 专属产出子目录 |
| `captureWorkspace` | `true` | 是否启用工作区基线扫描（捕获 Shell / Python 等外部工具改动） |
| `thresholdMb` | `100` | 单文件大小上限（MiB），超过时跳过备份 |
| `maxWorkspaceFiles` | `5000` | 工作区文件数上限，超过时退化为仅快路径 `fs/write-intent` / `fs/edit-intent` 捕获 |
| `excludePatterns` | `[]` | 额外排除的相对 glob 模式或绝对路径 |

## 构建与测试

```bash
node plugins/tpcowork-snapshots/build.mjs --typecheck
node plugins/tpcowork-snapshots/build.mjs
npm --prefix plugins/tpcowork-snapshots test
```
