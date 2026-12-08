# dsh-pet 🐾

一只住在 DeepSeek Harness 里的桌面宠物，一百余个透明动画，可多开、能上桌面。

安装与完整文档：**<https://github.com/PC2005-cloud/dsh-pet>**

许可：代码 MIT；素材禁止商用；二创在公开渠道须署名（同上链接）。

TP Cowork 的本地维护版本基于上游 npm 0.4.9 对应的 Git 提交
[`1471bb6`](https://github.com/PC2005-cloud/dsh-pet/tree/1471bb61382f3dec6a788d8a5e03c632b1c27b50/dsh-pet)。

- `src/host` 包含宿主插件和桌宠接口。
- `src/client` 包含应用内桌宠、配置页和对话界面。
- `runtime/electron-helper` 包含独立桌宠窗口的代码。
- `assets/config.jsonc` 包含默认配置，`assets/webm` 存放 TPCowork 的内置动画。

内置桌宠的默认显示名为 `TPCowork`。已有配置中的主宠旧默认名会自动更新，自定义名称继续生效。

右键菜单的「打电话」或悬停快捷键 `C` 打开办公电话输入框。输入姓名、邮箱或分机号后确认拨号。Yealink 接受拨号指令后，菜单和按钮显示「挂断」；接通情况以话机为准。Cisco 拨号后在话机上挂断。浮动对话支持文字、上传图片和截屏。

发送对话后，对话面板优先经 SSE 端点 `POST /dsh-pet-7340/chat/stream` 实时流式展示正文与技能/工具执行状态（旧宿主自动回退 `POST /dsh-pet-7340/chat`），悬浮气泡同步节流预览并在淡出过渡期间保持原字号与布局稳定；默认字号设为 `19px` 固定尺寸（旧配置升级用户与窄窗口下兜底不低于 `13.5px`）。宿主内存在 DSH `agents` 服务时，桌宠对话经独立隐藏会话（`dsh-pet-*`）接入原生技能目录、办公电话本地直拨、原生工具与已就绪 MCP 服务，审批策略固定为 `never`（需要人工确认的操作提示转主窗口常规会话执行）；独立模式或缺少 `agents` 服务时自动降级为直接调用 `ctx.llm.stream()`。

吃冰淇淋、打哈欠、睡觉、跑步、招手、敲键盘、思考和疑问动画均使用 1280×720、30 fps 的透明 VP9 WebM，可叠加在应用页面和桌面背景上。`src/shared/bundled-animations.json` 将中文动作名映射到内置素材的英文文件名。替换素材后需更新 `src/shared/constants.ts` 的素材缓存版本并重新构建，使两种显示模式加载新视频。

应用内和独立桌面窗口会等下一段动画把首帧交给合成器，再将其提到前台。上一段的末帧短暂留在下层，覆盖透明窗口重新合成时可能出现的空帧。

在 TP Cowork 根目录执行 `npm run dev` 会根据源码变化构建并链接此目录。Windows 和 Linux 标准安装包从同一份源码构建。

角色形象为社区二创的「大肥鱼」，原型「溟月」出自 [上善无形](https://space.bilibili.com/4456176)，
女仆鲸鱼娘版出自 [ZipZipPipe](https://space.bilibili.com/4168597)。角色素材遵循
[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)。
授权和公开署名约定见[上游项目说明](https://github.com/PC2005-cloud/dsh-pet#许可)。
