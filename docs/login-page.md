# 登录欢迎页

登录欢迎页由 `tpcowork-ui` 的 `LoginGate` 展示，账号状态继续由共享账号服务管理。

桌面启动时，产品插件通过现有的启动注入表发布 `__DSH_DESKTOP_LOGIN_ENTRY__ = "application"`，声明由应用内页面管理登录。桌面壳在首次启动、底座账号退出和过期时均不再打开底座欢迎窗口，因此不会出现「添加 API Key」「保存并继续」「稍后配置」页面或入口。该标记不代表认证成功；未登录时仍由 `LoginGate` 隔离工作台，登录后由现有账号配置服务下发个人网关及模型配置，用户无需填写密钥。没有该声明的底座保持原生欢迎流程。

- 常态显示品牌图标、欢迎标题、副标题、主登录按钮，以及居中卡片右上角的极简模式切换图标按钮（Lucide 线性风格，支持中英文与浅/深色主题）；默认为扫码登录模式，登录成功或退出后前端与 Host 自动复位回默认扫码模式。
  - **扫码登录（默认，测试与生产环境统一门户直跳 + 协议短码登录）**：右上角展示钥匙图标（`KeyRound`），鼠标悬浮提示「切换账号密码登录」（英文 `Switch to password login`）；主按钮为「扫码登录」（英文 `Sign in with QR code`）。点击主按钮前通过 Host `selectLoginAuthMode({ mode: 'protocol' })` 确认模式，直接通过系统浏览器打开统一门户（生产环境 `https://isp.tpasset.com/dlt-cowork/dlt/sso/handler`，测试环境 `https://login.test.cntaiping.com`），桌面进入等待状态并保留「取消登录」按钮与超时保护，不再启动 `127.0.0.1` 临时回调服务。用户在门户完成认证并点击 TP Cowork 图标后，SkillHub 生成 30 秒一次性短码并通过 `dsh://auth?code=...` 拉起客户端；原生桥接 `DesktopTpcoworkHub.handleProtocolAuth(code)` 无论桌面是否处于等待态（含直接从门户冷启动/热启动拉起、或已登录态在门户切号）都会调用 Host `acceptHandoffCode({ code })` 向对应 Hub（生产统一 `https://isp.tpasset.com`、测试 `http://isptest.tpasset.com:54905`）的 `POST /tpcoworkapi/users/desktop-handoff-exchange` 兑换 `accessToken`，校验 `users:me` 后落库并同步模型、MCP 与技能鉴权配置，再将主窗口提到前台。短码过期或重复使用时，未登录/等待态会退出等待并展示错误提示供重试，已登录态会保留原会话不被冲掉。
  - **账号密码登录（切换后，及本地开发 `local` / 自定义 `endpointOverride`）**：点击右上角按钮仅就地切换模式，不直接拉起浏览器；切换后副标题与主按钮同步更新为「使用账号密码连接你的工作空间」/「账号密码登录」，右上角图标切为二维码（`QrCode`）、悬浮提示切为「切换扫码登录」（英文 `Switch to QR code login`）。点击主按钮前调用 Host `selectLoginAuthMode({ mode: 'loopback' })`，通过系统浏览器打开 `<hub>/tp-cowork/desktop/authorize`（生产 `https://isp.tpasset.com/tp-cowork/desktop/authorize`、测试 `http://isptest.tpasset.com:54905/tp-cowork/desktop/authorize`、本地 `http://localhost:8080/tp-cowork/desktop/authorize`）+ `127.0.0.1` 临时本机回调完成认证。校验/等待/提交期间禁用右上角切换按钮。
- 参照 `tp-cowork/packages/ui/src/WelcomeScreen.tsx` 与 `openWorkspacePageThemeHero.tsx` 的 Zai Light / Zai Dark：居中 384px 卡片（`position: relative`）、40px 内边距、64px 图标、标题及副标题分组、40px 操作区间距。
- 浅色为白色到浅蓝的背景、柔和蓝色光晕和浅灰卡片；深色为中性黑到深蓝的背景、蓝色光晕和深色卡片。登录专用颜色在 `theme.json` 中成对维护，不影响工作台主题。
- 小窗口保持居中和安全边距，内容超过窗口高度时可滚动。Windows 和 Linux 在登录页激活期间通过共享沉浸态管理器在 `<html>` 上启用 `data-windows-titlebar-immersive=""` 与透明 `--dsh-windows-titlebar-overlay-bg`（`rgba(0, 0, 0, 0)`）及随浅/深色主题联动的高对比 `--dsh-windows-titlebar-overlay-fg`，隐藏左侧「应用程序」「编辑」菜单与导航控件，让登录页背景直抵窗口顶部 `y = 0` 并保留顶部 40px 透明拖拽条；原生 `− □ ×` 窗控悬浮于右上角且不遮挡卡片，焦点循环保持在登录弹窗内。退出登录页（或经过 3D 新手引导进入工作台）后自动恢复日常 40px 工作台顶栏。
- 加载、等待、取消、错误、重试及登录屏障沿用现有流程；成功后显示工作台，退出或过期后恢复登录页。

验收：中英文、浅深主题、桌面及窄屏均可阅读且无横向溢出；默认扫码态与切换后的账号密码态文案、图标与悬浮提示清晰准确且无裁切；登录、切换、取消、重试和背景隔离回归通过。

登录屏障、底座启动引导及模型设置引导通过 `acquireOverlayInert` 共享后台交互的禁用状态，任一引导退出都不会提前解除登录限制；最后一个弹层释放后恢复原状态。回归使用真实启动引导组件覆盖两种挂载顺序、登录后的恢复及登出/过期；安装自检继续要求工作台同时具备 `hidden` 与 `inert`。认证约束参考 [OWASP Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html) 和 [Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)，本次修改限于弹层交互隔离，不替代 Host 的认证校验。
