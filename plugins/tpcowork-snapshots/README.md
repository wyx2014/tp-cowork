# `@tpcowork/dsh-snapshots`

WorkBuddy 风格文件修改快照与按轮次一键回退插件（复刻 `modify_backup_v2` 机制），**不修改 `deepseek-harness` 宿主/底座**。

## 目录结构

默认保存在 `<dshHome>/snapshots/<sessionId>/`（Windows 下一般为 `C:\Users\<用户>\.dsh\snapshots\<sessionId>\`）：

```text
<dshHome>/snapshots/<sessionId>/
├── modify_backup_v2/
│   └── commits/<turn>/snapshots/<sha1前8位>.<文件名>
└── .modify_backup_meta/
    └── <turn>.json
```

## 工作原理

- **Host（`src/host.ts`、`src/storage.ts`、`src/remote.ts`）**：
  - 订阅 `tools/pre-execute`、`fs/write-intent`、`fs/edit-intent`、`agent/turn-stopping`、`turn/end`、`session/disposed`，在文件写入/编辑前静默保存完整原文件副本与元数据；
  - 通过 `TypertRemoteService` 暴露 `tpcoworkSnapshots.list` 与 `tpcoworkSnapshots.restore`（`kind: "file"` 恢复原文件，`kind: "absent"` 删除该轮新建文件）。
- **Client（`src/client.tsx`）**：
  - 挂载在 `conversation.chat.turnTail` 槽位，仅对有文件修改记录的已完成轮次渲染「↩ 回退到此轮之前」按钮与二级确认；无文件修改的普通对话不渲染任何额外 UI。

## 构建与测试

```bash
node plugins/tpcowork-snapshots/build.mjs --typecheck
node plugins/tpcowork-snapshots/build.mjs
npm --prefix plugins/tpcowork-snapshots test
```
