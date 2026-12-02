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

发送对话后，桌宠弹窗和对话面板都会显示「正在思考」和三点动效。收到回复或请求失败时提示收起，弹窗发送失败会保留输入以便重试。

吃冰淇淋、打哈欠、睡觉、跑步、招手、敲键盘、思考和疑问动画均使用透明 VP9 WebM，可叠加在应用页面和桌面背景上。`src/shared/bundled-animations.json` 将中文动作名映射到内置素材的英文文件名。替换素材后需更新 `src/shared/constants.ts` 的素材缓存版本并重新构建，使两种显示模式加载新视频。

在 TP Cowork 根目录执行 `npm run dev` 会根据源码变化构建并链接此目录。Windows 和 Linux 标准安装包从同一份源码构建。

角色形象为社区二创的「大肥鱼」，原型「溟月」出自 [上善无形](https://space.bilibili.com/4456176)，
女仆鲸鱼娘版出自 [ZipZipPipe](https://space.bilibili.com/4168597)。角色素材遵循
[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)。
授权和公开署名约定见[上游项目说明](https://github.com/PC2005-cloud/dsh-pet#许可)。
