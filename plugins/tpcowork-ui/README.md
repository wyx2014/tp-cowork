# TP Cowork 外观插件

把本地 `tp-cowork` 的中性灰浅色/深色配色、264px 侧栏和紧凑圆角控件应用到 DSH，首页参照 nanobot-gui。聊天、工作区、设置及工具执行继续使用 DSH 的现有组件与服务。助手身份和通用提示词由独立的 [tpcowork-core](../tpcowork-core/README.md) 维护。

## 维护位置

| 文件 | 用途 |
| --- | --- |
| `index.js` | 宿主启动样式注入 |
| `theme.json` | 配色和布局变量，每项同时提供浅色与深色值 |
| `styles.css` | 本插件组件样式和启动背景 |
| `src/runtime.js` | 主题覆盖、已有品牌插槽注册，以及卸载清理 |
| `src/layout-adapter.js` | 通过上游共享布局 store 的现有动作适配侧栏宽度 |
| `src/navigation.js` | 顶部前进、后退、窗口访问历史与原生导航接口 |
| `src/task-panel.js` | 当前会话任务投影、右上角任务卡及展开/收起交互 |
| `src/session-search.js` | 当前会话页内搜索入口、浮动搜索条、无侵入高亮、循环跳转与快捷键监听 |
| `src/model-controls.js` | 输入框的组合式模型菜单与思考强度滑块 |
| `src/command-menu.js` | 通过 `ctx.inputTriggers.registerPresenter('/', 'command', ...)` 精简输入框 `+`／`/` 命令菜单白名单 |
| `src/running-status.js` | 对话运行态俏皮话分层洗牌轮播、内网模型算力繁忙排队提示与实时用时渲染（覆盖 `conversation.chat.running-status`） |
| `src/settings-launcher.js`、`src/tpcoworkhub-account.js`、`src/interface-preferences.js` | 侧栏账号、外观菜单与 TP Cowork Hub 桌面账号状态（含「检查更新」入口） |
| `src/immersive-titlebar.js` | Windows/Linux 登录页与 3D 新手引导共享的引用计数沉浸态管理器（同步 `html[data-windows-titlebar-immersive]` 与透明/高对比 `overlay-bg`/`overlay-fg`） |
| `src/update-controller.js`、`src/update-card.js` | 客户端在线更新状态订阅、左下角方案 A 侧栏内嵌更新卡片与最小化角标（收起侧栏回落窗口左下角）、发行说明弹窗与重启前任务确认 |
| `src/upstream-css.js`、`src/upstream-styles.js` | 读取 DSH 已构建的 CSS 类名并生成原版组件的覆盖样式 |
| `locale/zh.json`、`locale/en.json` | 插件列表说明和界面文字 |
| `cordis.patch.yml` | 插件组合 |
| `client.js`、`upstream.css`、`upstream-classes.json` | `node build.mjs` 生成的浏览器模块、原组件样式和类名映射，不直接编辑 |

外观通过现有的 `ctx.theme.overrideTokens()`、品牌插槽和插件生成的 CSS 生效。构建器读取 DSH 已构建 Client 模块中的样式和类名，避免从其他目录复制的桌面产物与源码路径生成的类名不一致；规则受 `body[data-tpcowork-ui]` 限制，插件释放后恢复原组件样式，并保留用户选择的浅色/深色偏好。首页问候注册到已有的 `conversation.hero.brand.mark` 插槽，插件样式隐藏原标题与 Preview 徽标；左侧栏仅显示 TP Cowork 品牌名称，不显示预览版徽标。禁用后恢复原版首页。

自动化页面的侧栏名称和页标题通过现有插槽覆盖为「自动化」，中文文案维护在 `locale/zh.json` 的 `ui.automation` 中；英文名称沿用上游。页面其余翻译与任务操作使用原组件，禁用插件后恢复上游名称。

设置参照 ZCode 以整窗页面打开，而非居中弹窗，尺寸和配色按 ZCode 源码（`tp-cowork/packages/ui/src/SettingsPage.tsx`、`settings/SettingsPageParts.tsx`）还原。只改样式：构建时读取 DSH `SettingsRoot`、`GeneralSection`、`ModelsSection` 和 `FontSettingsGroup` 的 CSS Modules 类名生成覆盖规则，DSH 设置组件和插槽不变。左侧 268px 栏用侧栏底色，顶部「← 返回工作区」（覆盖 `settings.close` 插槽文案），导航项高 32px、圆角 12px；右侧为内缩 4px、圆角 12px、带边框的内容面板，顶栏 48px，内容居中最宽 832px（896px 容器内扣除左右各 32px），顶部显示当前分区的大标题（30px，由 `settings.action` 中的组件读取当前导航项，经 `--tpcowork-settings-title` 交给样式；自带标题行的分区以 `data-tpcowork-own-title` 让位，例如使用统计）；通用设置按 ZCode 分成多张圆角卡片（见下段），行内边距 16×12px、1px 分隔线；模型分区隐藏自带标题。窗口窄于 1024px 时左栏收成 68px 图标栏、标题 24px。页面从 Windows 标题栏下方开始，macOS 红绿灯位于左栏顶部留白内。Esc、⌘[ 与返回按钮均回到工作区。禁用外观插件后恢复原版弹窗。 设置侧栏图标复用 ZCode 使用的 Lucide 图形（通用 Settings2、模型 Package、智能体 Bot、记忆 Brain、快捷键 Keyboard、使用统计 BarChart3）；SVG 与许可证保存在 `assets/settings-icons/`。构建时按原始 SVG 图形生成仅作用于设置导航的 CSS mask，不依赖导航顺序和语言。

通用设置通过 `settings.general.item` 插槽覆盖移除 Session Log 上传选项及说明，禁用插件后恢复原版设置项。

通用设置页参照 ZCode 3.16.3 的通用设置（`styles-CQuzX8si.js` 中 `gL` 卡片、`hL` 行），全部由 `src/general-settings.js` 通过插槽实现，不修改 DSH 源码。界面语言、权限、链接打开方式、交互行为、工作过程、新手引导与诊断信息分卡片显示；会话完成与确认等桌面通知统一由 `dsh-pet` 助手负责，不再在通用设置或本插件中重复注册。原生行以优先级 -10 重新注册，只改 `order` 和文案，控件、store 与保存逻辑仍是原生的；卡片间以空的 `tpcowork-card-break-*` 行分隔，样式据此给每张卡片加圆角和边框。标题下方按 ZCode 的 `VYn` 显示当前语言偏好标签（系统默认或当前语言名）。行文字按 ZCode 的 `hL`：标题 14px 中等字重，说明 14px、行高 24px、ZCode 的 subtle 色（`--tpcowork-settings-subtle`）；原生行通过构建时读取 `PreferenceRow`、`PermissionRow`、`LanguageRow`、`EnterBehaviorRow` 的 CSS Modules 类名覆盖，下拉框保留 DSH 原样。新增开关保存在本机 `localStorage`，默认值同 ZCode：

- **界面语言**：在原生语言菜单最前加「系统默认」。选中后每次启动按系统语言（`navigator.languages`，先精确匹配再按主语言）切换；选具体语言即取消跟随。
- **提问自动继续**（默认开）：Agent 提问 5 分钟无人回答时，由插件以原生问题卡的 `answer()` 提交一条“未在 5 分钟内回答，请自行判断继续；这不代表同意”的回复。卡片获得焦点时暂停计时，开始输入或选择“慢慢回答”后不再自动继续；关闭开关会停止当前与后续提问的计时。计划确认和自带倒计时的 timed 提问不受影响。只在应用窗口打开时生效。与 ZCode 的差异：自动继续后该问题不能再补答。
- **显示思考过程**（默认开）：关闭后每轮只保留第一条思考，其余由观察器标记 `data-tpcowork-later-reasoning` 后隐藏。
- **显示待办**（默认关）：关闭时隐藏消息流中的 `todo_write` 工具卡片，输入框上方的任务条不变。DSH 在“详细”模式下把步骤收进分组，分组标题（如「更新了计划」）仍由原生生成。

快捷键从通用设置移到单独的「键盘快捷键」分区，参照 ZCode 的 `settings/ShortcutSettingsSection.tsx` 与 `ShortcutBindingRow.tsx`：`settings.general.item` 覆盖隐藏原「快捷键／编辑快捷键」一行，`settings.section`（id `shortcuts`，排在记忆之后）显示搜索条和一张「命令／按键绑定／作用域／操作」表格。工具栏按产品要求将「全部恢复默认」放在左侧、搜索框放在右侧，DOM 与键盘焦点顺序一致。搜索框按名称、命令 ID 和别名过滤；右侧键盘按钮进入按组合键搜索（Esc 退出，Backspace 清除）；「全部恢复默认」经确认后执行 `reset-all`。点击键帽或铅笔开始录制：按下的组合即时预览并保存，Esc 取消，Backspace 恢复默认；被其他命令占用时提示「已被「…」占用」并提供「仍要绑定（原命令将失效）」，先移除占用命令的键位再写入；菜单、输入框和审批区域的固定按键只读显示，不能被抢占。垃圾桶把命令设为未分配，自定义过的键帽用 ZCode 主题品牌色（浅色黑、深色白）。以已安装 ZCode 3.16.3（`/Applications/ZCode.app/Contents/Resources/app.asar`）为准：`styles-CQuzX8si.js` 的 `tYn` / `NN` 搜索栏为右对齐 256×36px、圆角 12px；恢复按钮高 28px、图标 14px、间距 4px（`button-CPX3QH28.js`）。搜索文字使用界面字体，按键搜索使用等宽字体；文本搜索也支持清除。工具栏与表格间距 24px，操作列宽 40px，键帽高 16px、最小宽 16px，macOS 用系统无衬线字体。窄于 640px 时搜索框换行占满宽度，表格改为两列。该安装版本与 `tp-cowork` 当前源码的旧搜索栏不同。读写都经 DSH 的 `shortcuts` 服务（`catalog`、`edit`、`describeBinding`，录制和按键搜索期间调用 `recording(true)` 让桌面菜单快捷键让出键盘），存储位置不变；⌘/ 打开的原版快捷键速查仍然可用。与 ZCode 的差异：DSH 每个命令只有一组键位，因此每行一条绑定；作用域按 DSH 分组显示为全局、输入框、菜单、审批区域。

归档参照 ZCode：已归档会话不再留在侧栏，改到「设置 › 数据与统计 › 归档管理」（[@tpcowork/dsh-archives](../tpcowork-archives/README.md)）查看、取消归档和删除。样式表隐藏工作区「视图选项」菜单末尾的归档筛选（分隔线、标题和隐藏／显示／仅显示已归档三项）；运行时从 `sidebar.workspaces` 注册取得侧栏视图 store，把保存为「显示已归档」或「仅显示已归档」的筛选改回默认并保持；`workspace.toast` 的 `archived`、`stoppedAndArchived` 两条通知覆盖为只保留「撤销」，去掉「筛选已归档会话」入口。

产品组合通过 `cordis.patch.yml` 禁用 `ui-plugin-manager` 与 `ui-settings-plugins` 两个管理界面，隐藏侧栏「插件」和设置中的「内置插件」入口；依赖插件列表的 `entry-customization`（「更多」菜单中的浏览插件与创建插件）随之禁用。已安装插件及其 Host 服务继续加载，开发维护仍可使用 DSH 插件 CLI。

新会话默认使用「完全权限」：产品组合把 `sandbox-policy.mode`、`approval.policy` 与 `permission.defaultPreset` 设为 `danger-full-access`（不限制文件访问，也不弹出审批）。设置了 `DSH_PERMISSION_MODE` 时以它为准；用户在设置中保存过默认权限的，其新会话继续使用自己的选择；已有会话保持原权限。

模型设置只提供「添加自定义模型 API」，点击后直接填写 API 地址、协议、密钥和模型，不显示第三方模型提供商目录或添加方式切换。产品组合设置 `ui-settings-models.providerCatalog: false`，需使用支持此选项的 DSH 模型设置模块；`llm-pi-ai` 继续提供自定义 API 协议和配置存储，已有配置仍可编辑。

默认工作区通过 `cordis.patch.yml` 为 `workspace-controller` 配置 `applicationDirectory: tpcowork` 与 `legacyApplicationDirectories: [deepseek-harness]`，使新装与升级用户的默认工作区落在 `<系统文档>/tpcowork/default-workspace`，并配合底座完成旧 `deepseek-harness` 默认工作区的平滑切换与留档。

侧栏底部通过 `settings.launcher` 插槽显示圆形头像与「连接使用」，已登录时显示账号首字头像和名称，右侧保留独立设置按钮。点击账号入口显示「界面语言」「界面主题」和「连接使用／退出登录」。语言使用全局语言设置，支持系统默认及已注册语言；主题支持系统默认、深色、浅色，并与通用设置同步。菜单支持键盘操作、关闭后焦点返回、长账号名称截断和收起侧栏布局。点击菜单中的「连接使用」使用系统默认浏览器打开 TP Cowork Hub 授权页；浏览器已登录时直接确认账号，未登录时使用网站现有的用户名、密码页面。确认后侧栏显示账号名称，并与技能商店共享登录、重启恢复和退出状态。需要包含 TP Cowork Hub 桥接的桌面壳、已启用的 toolbox 插件，以及支持 `/desktop/authorize` 的网站；网站地址和等待时限由 toolbox 的 `tpcoworkhub` 配置提供，见[工具箱使用说明](../../docs/toolbox/user-guide.md)。等待认证时保留外观选项和独立设置按钮，可从账号菜单取消登录；可在桌面或网站取消，关闭浏览器标签页后可从桌面取消，未取消则等待超时。超时显示重试提示，禁用外观插件会取消尚未提交的登录并恢复 DSH 原版菜单。

「通用设置」最后一张卡片在「新手引导」之后显示「诊断信息 › 导出…」，代替 DSH Desktop 托盘中的「导出诊断信息…」：按钮经桌面桥接 `browserAutomation.request('diagnostics', …)` 交给主进程确认隐私、生成诊断包并在文件管理器中显示，导出期间按钮显示「正在导出…」；没有桌面桥接（普通浏览器）时不显示该行，桥接不支持时在说明处提示重新构建浏览器插件。诊断包内容见[诊断信息](../tpcowork-diagnostics/README.md)。

首次使用引导采用可交互的 3D 挂绳「搭档工牌」（`src/first-run-guide.js`）：正面展示 TP Cowork AI 办公搭档身份与本地打包的透明底圣诞帽桌宠挥手半身像（`assets/partner-portrait.webp`，构建时随 `client.js` 离线内嵌）、圆形 TP 镭射章、条码与 `CREW PASS · TP—001` 编号、星光波纹底纹，以及基于轻量多节点弹性绳链与刚体四元数求解（参考 `ai-crew-pass` `Lanyard.jsx` 张力 `tanh` + 弹簧 + 单向伸长阻尼模型与 `twist` 扭转弹簧，离线零外部依赖）驱动的双面织纹品牌挂带（正面 `TP Cowork` 印刷、背面深靛斜纹缝线）、实心双面拉丝金属卡扣与穿过卡槽的双金属环；卡片后方采用离线自包含的舞台展陈背景（斜向光束、中心聚光与冷蓝/靛紫光晕、80×80px 细网格、同心刻度环、巨幅金属渐变「TP Cowork」水印、底部柔和落影与左右侧展陈文案，静止后零 rAF 空转并适配浅深色及窄屏）；支持入场垂落弹跳、向下拖拽非线性弹性伸长与松手过冲回弹（含轻微松弛波纹与拖拽期层级抬升）、任意方向悬链弧线拖拽、边缘拖拽或点击/键盘翻面时挂带同步 `0°→90°→180°` 螺旋扭转翻折与双面金属卡扣联动，以及系统「减少动态效果」下取消自动入场垂落动画（首次打开直接静止、零自动 `rAF`）但保留主动拖拽弹性回弹与主动翻面（点击、边缘拖拽或键盘）的完整物理动画（收敛静止后停止 `requestAnimationFrame`）。背面「搭档偏好」采用与正面同源的「冰蓝水纹纪念版」（浅色沿用清透冰蓝、深色转入深海夜蓝，切换浅/深色主题时昼夜对比鲜明）：顶部挂孔两侧为 `TP Cowork` 与带斜杠纹样的 `CREW PASS` 角标，右上角配柔和彩虹棱镜折光，底纹为细密水纹波浪与极细虚线同心轨道弧，底部以细分割线收口并展示左下条码与 `CREW PASS · TP—001`、右下 `AI 办公搭档` / `Your AI coworker` 与圆形微缩 TP 印章（所有装饰图层均 `pointer-events: none`、`aria-hidden="true"`，不遮挡点击也不影响拖拽）；交互仍仅提供「语言」（已注册语言及跟随系统，与「通用设置」语言行共用 `tpcowork-locale-system` 与 `ctx.locale`）、「主题」（浅色／深色／跟随系统，写入 `ctx.theme.setTheme`）与「字号」（「小／标准／大」，对应 13／14／16px，写入 `ctx.theme.setFontSize('text', px)`；不展示 px 数值且三个选项文字统一使用标准字号）三项实时生效配置，切换偏好时稳住卡片并停留在背面；引导不再包含工作过程配置（原有 `ui-chat.transcriptView` 值、默认行为与通用设置入口保持不变），亦不模拟对话或自动发消息。底部主按钮采用两段式体验：每次进入引导（首次自动弹出或从「通用设置 → 新手引导 → 重新打开」再次打开）在尚未翻至背面时显示「配置 TP Cowork 偏好」（英文 `Customize TP Cowork`），点击后不关闭引导页，而是触发与直接点击工牌一致的 3D 180° 螺旋翻折动画翻到背面「搭档偏好」（系统开启「减少动态效果」时作为主动点击行为同样正常翻折）；一旦本次引导中翻至背面一次（无论是点击主按钮还是直接点击/拖拽工牌或提示翻面），主按钮切换为「和 TP Cowork 开工」（英文 `Start with TP Cowork`），此后即使翻回正面预览效果也保持「和 TP Cowork 开工」，点击即保留已选偏好并进入真实应用；右上角「跳过」始终支持一键直接关闭引导。引导经 `shell.overlay` 注册并通过 `ReactDOM.createPortal` 挂载到 `document.body`（`z-index: 1150`，高于桌面菜单 `1100`、低于登录屏障 `1180` 与强制更新锁屏 `1200`），打开期间仅锁定 `#root`（`acquireOverlayInert` + `aria-hidden="true"`）并与登录页共享 `src/immersive-titlebar.js` 引用计数沉浸态：Windows/Linux 下整页展陈背景与 3D 挂绳直抵 `y = 0`，隐藏 `[data-windows-menu]` 与 `.tpcowork-navigation`，顶部 40px 透明拖拽条（`z-index: 3`）与收窄后的工牌/挂绳 `no-drag` 区域并存，右上角「跳过 →」在非全屏下移至 `calc(var(--dsh-frame-chrome-top, 40px) + 12px)` 避让 `− □ ×`，背面切换浅/深色主题同步更新 `--dsh-windows-titlebar-overlay-fg`，关闭后完整恢复日常 40px 顶栏；macOS 保持原有体验。完成或跳过后在 `localStorage` 记为 `tpcowork.first-run-guide.v2`（`done` / `skipped`，新装与所有历史 `v1` 老用户升级后均精确展示一次，不覆盖已有语言/主题/字号偏好，完成或跳过后永久不再自动弹出；已登录老用户直达引导时若底座启动封面 `#dsh-startup` 尚未淡出，会等待 `dsh-startup-ready` 或封面移除后再播放开场垂落动画）；「通用设置」最后一张卡片的「新手引导 › 重新打开」会关闭设置并再次显示搭档工牌。浏览器检查：在同级 `deepseek-harness` 执行 `node node_modules/vitest/vitest.mjs run --config ../tp-coworkdsh/scripts/tests/first-run-guide.config.mjs --configLoader native --cache=false`，截图在 `artifacts/first-run-guide/`；其他浏览器测试在打开页面前把引导标记为已完成。

界面缩放参照 ZCode（`tp-cowork/docs/desktop/sidebar-zoom-menu.md`、`system-zoom-shortcuts.md`）：缩放整个窗口（包括图标和布局），与只改文字大小的「界面字号」是两个独立设置。账号菜单在「界面主题」之后显示「界面缩放」二级菜单：放大、缩小、实际大小，并显示各自快捷键；最大档禁用放大，最小档禁用缩小，实际大小时禁用实际大小。快捷键为 ⌘／Ctrl 加 `=`（含 Shift，即 `+`）、`-`、`0`，小键盘的 `+`、`-`、`0` 同样有效；这些按键原本是 DSH 的文字字号快捷键，现由插件在捕获阶段先处理并标记为已处理，DSH 的字号处理随之让出，文字大小改在「外观」的「界面字号」中调整。「键盘快捷键」页在「菜单」作用域只读列出这三项；录制或按键搜索期间缩放按键暂停。档位为 −3 到 +5，每档 1.1 倍，与 ZCode 相同。缩放由浏览器插件的桌面载荷执行（`browserAutomation.request('windowZoom', { action })`，见浏览器插件说明），保存在桌面用户数据目录的 `tpcowork-zoom.json`，启动时由界面插件读取并重新应用，因此首屏会先以 100% 显示，随后切换到保存的档位。macOS 红绿灯不随页面缩放：载荷按缩放调整其纵向位置，使其与侧栏顶部控件保持同一中线；侧栏顶部和收起侧栏时的左上角控件按 `--tpcowork-zoom` 为红绿灯保留固定的 68 个窗口像素。Windows 标题栏按钮区高度随缩放调整。没有桌面桥接（普通浏览器）时不显示该菜单，按键交给浏览器自身。在同级 `deepseek-harness` 执行 `node node_modules/vitest/vitest.mjs run --config ../tp-coworkdsh/scripts/tests/interface-zoom.config.mjs --configLoader native --cache=false` 检查菜单、按键和快捷键页，截图在 `artifacts/interface-zoom/`。

输入框下方的轮次、步数、缓存命中等统计（`conversation.composer.dock` 的 `activity`、`usage`）及上下文用量圆环（非插槽，由 `body[data-tpcowork-developer]` 控制的样式隐藏）仅在开启「开发者模式」时显示，关闭时不渲染；禁用插件恢复原生统计。

输入框顶部沿用 DSH 的 8px 外框留白和 4px 编辑区留白，普通首行内容起点距外框顶部 12px；技能/MCP 选择区没有提示内容时隐藏其空插槽容器，避免额外产生 8px 间距，有加载、提交或错误提示时正常显示。

会话任务区参考 Zcode 的右上角浮层，使用已有 `conversation.input.dock` 的 `todo` 注册项和当前会话的原生任务投影，通过宿主 React portal 挂到所属聊天区域。宽度达到 1280px 默认展开，否则显示当前任务和完成数摘要；支持手动展开/收起、状态图标、完成项删除线、长文字换行和内部滚动。全部完成后保留清单，没有任务时隐藏；切换会话重置展示偏好，禁用插件恢复原生输入框上方的任务面板。规则与验收见[会话任务卡](../../docs/conversation-tasks.md)。

输入框的模型选择参照 Zcode 3.16 的组合式模型菜单（`ModelConfigSelect` 的 `composerOptions`，取自已安装的 ZCode.app），以优先级 -10 遮蔽原生 `conversation.input.model` 注册项，并复用其注入的会话模型目录与 `session.selectModel`，因此与 `/model` 弹窗共享同一选择。触发器显示模型名和当前思考强度（输入框一行放不下时改为模型图标和 4px 进度条），打开时保持原宽度并显示「选择模型」。菜单宽 288px，居中显示在触发器上方，依次为：供应商行（DeepSeek 显示鲸鱼标志，API Key 供应商带「API」徽标，悬停或 → 打开供应商子菜单，切换供应商时选中其第一个模型）、「模型」列表（支持图片输入的模型带「视觉」徽标，选择后菜单不关闭）、「思考强度」滑块。滑块按 Zcode 的 composer-thought-slider 实现：每档一个刻度，填充为成功色，最高档变为绿→蓝渐变并有气泡流动，白色圆形滑块下是原生 range 输入，支持方向键、Home/End；只有一档时只显示档位，没有推理等级的模型不显示该区域。档位名称使用 Zcode 的词表（关闭／开启／低／中／高／极高／最高／极致及其别名），其他档位沿用 Host 名称；未声明推理等级的自定义 API 模型由底座 `llm-pi-ai` 按 Zcode 的内置推理规则匹配档位（按模型名、协议和站点叠加；未知模型为「关闭／开启」，DeepSeek 等为「关闭／低／高／最高」，默认最高档），并按 Zcode 的映射写入请求（见该包 README）。桌面端 Control+T（浏览器中为 ⌘⌥T／Ctrl+Alt+T）循环切换当前输入框的思考强度，菜单中显示该快捷键。所选档位保存在会话的模型选择中，刷新后保留。禁用插件恢复原生的「模型／推理等级」二级菜单。在同级 `deepseek-harness` 执行 `node node_modules/vitest/vitest.mjs run --config ../tp-coworkdsh/scripts/tests/model-controls.config.mjs --configLoader native --cache=false` 在真实浏览器中验证，截图位于 `artifacts/model-controls`。

已安装的 TP Cowork 插件以实际包名作为标题，中文说明介绍各插件的架构职责与协作关系，由各包导出的 `locale/*.json` 元数据维护。本外观插件让这些卡片的说明完整换行显示；浏览器插件的元数据由其 `src/locales.js` 生成，与浏览器面板自身的名称和说明分开维护。

本插件只改变用户看到的界面，不参与系统提示词组装。关闭或更换外观插件不会改变助手身份；仅安装 UI 时也不会修改 DSH 原始角色。自我介绍规则、角色优先级和升级说明见 [core 插件](../tpcowork-core/README.md)。

侧栏适配器读取上游 root 注册项的共享布局实例，只调用已有动作和订阅接口。初始默认宽度及重新展开时设为 264px；用户拖动的宽度保持到下一次展开。禁用时，插件默认宽度恢复到上游默认值，手动宽度与关闭状态保留。适配器校验 root 的 `create()` 仍返回同一实例，避免修改独立于实际窗口的 store。

文字色与透明度对应参考项目 `styles.css` 的 Zai 浅色/深色主题；品牌标题采用其 `WorkspaceSidebarHeader` 的 600 字重。维护这些值时以参考项目的实际颜色为准，不直接将两个项目中名称相似的灰阶变量视为同一种颜色。

## 安装与开发

先构建 DSH 的 Client 模块，再在工作区根目录执行 `node plugins/tpcowork-ui/build.mjs` 构建外观。桌面应用启动过一次后，先完整退出，再运行 `node scripts/desktop-plugin.mjs install` 安装默认 core + UI 组合，重新启动桌面即可加载。单独管理外观使用 `node scripts/desktop-plugin.mjs install ui` / `remove ui`；不指定目标的 `remove` 会移除 core + UI。脚本使用 DSH 提供的 Desktop CLI 和插件事务，不直接编辑 profile 文件。

开发桌面的默认 profile 位于 `deepseek-harness/apps/desktop/.desktop-build/development/home`；可以用 `DSH_HOME` 指定其他已经由桌面应用初始化的目录。普通 Web profile 可使用 `dsh plugin --profile web add link:/absolute/path/to/plugins/tpcowork-ui` 安装。

本插件针对当前 DSH 上游版本适配，主程序的 UI 文件保持原样。升级上游后重新执行构建和测试；必需的 CSS 类或已构建样式缺失会使构建失败，共享布局 store 不兼容会使插件启动失败。在工作区根目录执行 `node plugins/tpcowork-ui/build.mjs --check` 可检查生成文件是否与插件源码及当前 DSH 产物一致。每次重建 DSH 后都需重建外观插件；打包后的插件无需在运行时读取 DSH 源码。主题资源中的 `--dsh-sidebar-*`、`--dsh-composer-*`、`--dsh-hero-*` 和 `--dsh-chat-user-*` 由插件自己的 CSS 消费。

## 验证

在同级 `deepseek-harness` 目录执行 `node node_modules/vitest/vitest.mjs run --config ../tp-coworkdsh/plugins/tpcowork-ui/vitest.config.ts --configLoader native --cache=false`。测试通过真实浏览器 Loader 加载生成的 Client 模块，使用原版布局、主题服务与插槽注册表，检查主题切换、侧栏拖动和开关、窄屏行为及卸载恢复；还使用 DSH 实际交付的 Hero 样式验证首页问候、原标题的隐藏与恢复，以及侧栏不渲染预览版标签。样式测试检查展开侧栏和停靠输入框的覆盖规则不会影响收起轨道与首页输入框的原有特殊规则。视觉验收仍需要在真实桌面进行。

任务卡测试覆盖原生任务插槽的替换及卸载恢复、实时状态更新、多面板定位、跨会话偏好重置、宽窄屏默认状态、空清单和全完成清单。

模型设置的浏览器回归位于 `scripts/tests/model-settings.spec.mjs`，覆盖直接添加自定义 API、提供商目录和切换入口缺席，以及创建后刷新、编辑和保存。在同级 `deepseek-harness` 执行 `node node_modules/vitest/vitest.mjs run --config ../tp-coworkdsh/scripts/tests/model-settings.config.mjs --configLoader native --cache=false`。

身份与独立启停的回归测试位于 core 插件；在同一目录执行 `node node_modules/vitest/vitest.mjs run --config ../plugins/tpcowork-core/vitest.config.ts`。

`icon.png` 使用 512×512 TP Cowork 六边形品牌图标，侧栏展开时保留纯文字 TP Cowork，收起后的导航图标使用这张品牌图。产品构建先运行 `scripts/desktop-branding.mjs`，由 `branding/icon.png` 生成登录欢迎页标志、浏览器图标和 Windows 托盘 ICO，由带留白的 `branding/icon-macos.png` 生成 macOS ICNS；浏览器浅色与深色主题都保留图标原色。该步骤同时将桌面中英文菜单、关于窗口、登录页、更新提示及开发版应用名称统一为 TP Cowork。Windows 安装包构建已自动执行此步骤；本地开发在产品目录运行 `npm run dev`，自动准备品牌、构建并启动。`npm run desktop:preview` 将现有桌面产物复制到 `.desktop-build/branded-desktop`，用于查看品牌资源，不修改底座源码。

桌面端（macOS、Linux）主区域参照 ZCode 的 `data-workspace-conversation-frame`：窗口底色改为侧栏底色，会话栏（首页与会话共用）离窗口上、右、下各 4px，圆角 12px、1px 边框，顶部 4px 留白仍可拖动窗口；打开右侧边栏时它是右侧另一块同样的面板，两者间隔 4px。会话标题栏上内边距相应减 5px，标题行与红绿灯保持齐平。首页按窗口高度定位输入框时，桌面端把顶部占用按 76px（4px 留白、1px 边框和 71px 标题栏）计算；首页滚动区不显示滚动条，窗口过矮时仍可滚动。只改样式，构建时读取 DSH `AppFrame` 与 `SidebarRight` 的 CSS Modules 类名；浏览器版、Windows 标题栏布局和右侧全屏保持原样。

侧栏顶部参照 Zcode 增加后退与前进，支持会话、工具箱、自动化等主页面历史，以及 Command/Ctrl+[ 和 Command/Ctrl+]。规则和验收见[侧栏顶部导航](../../docs/sidebar-navigation.md)。首页参照 nanobot-gui：会话栏铺满浦江天际线背景（浅色/深色两版，取自 nanobot-gui 并转为 WebP 内嵌），左对齐的两行问候（按时段显示早上好/下午好/晚上好，第二行「交给 TP Cowork 就行」）与副标题「以专业AI赋能规范工作」从顶部 clamp(64px, 11vh, 120px) 处开始；输入框固定从窗口一半高度开始，正好落在天际线的水面上，不遮挡建筑；工作区、输入框和任务推荐共用居中的 82% 列宽（最宽 980px）。推荐列表高度不改变输入框位置；小窗口可滚动访问全部内容。首页每次出现时依次淡入：问候语，120ms 后工作区与输入框，240ms 后任务推荐，各 360ms，只改变透明度、不移动布局；启动封面显示期间暂停，封面淡出时开始，与启动画面衔接；系统开启「减少动态效果」时直接显示。在 tp-coworkdsh 目录执行 `npx vitest run --config scripts/tests/home-layout.config.mjs` 检查布局并在 `artifacts/home-layout` 生成浅色、深色和窄屏截图。

TP Cowork 默认关闭开发者模式，通用设置中隐藏开关，设置和会话界面也隐藏 Agent 预设入口。原生账户引导保持跳过，启动时会清理旧版本保存的开发者模式开启状态。已有会话保留原来的 Agent 预设。

「Agent 预设」页按其他设置页的样式呈现：只保留页面标题，简介作为副标题，内置预设合并为一张带分隔线的列表，每行左侧的单选标记表示新任务默认，点击该行即设为默认；「模式说明」「如何使用」和查看配置位于行右侧。产品不提供「自定义」分组及其「让 Agent 帮我创建预设模式」入口。以上只通过样式覆盖原生 `ui-agent-preset` 设置页实现，不修改底座。

确认弹窗参照参考项目的 `ConfirmDialog`：448px 默认宽度、16px 圆角、20px 内边距、灰色说明、右对齐的描边取消按钮与实心确认按钮；不可恢复的操作使用危险色。外观通过 DSH `Modal` / `Button` 的 `data-dsh-modal`、`data-dsh-modal-part` 和 `data-dsh-button` 标记适配，需使用支持这些标记与 `showCloseButton` 的底座。工具箱关闭推荐、卸载及更新，自动化删除及迁移，以及浏览器数据清理均复用原生 Modal 的焦点管理。浏览器登录导入继续使用面板内浮层与既有提醒偏好，采用相同的颜色、圆角和按钮样式。

快捷键页面的真实浏览器检查：在同级 `deepseek-harness` 执行 `node node_modules/vitest/vitest.mjs run --config ../tp-coworkdsh/scripts/tests/shortcut-settings.config.mjs --configLoader native --cache=false`，检查浅深色输入框、键帽字体与尺寸、表格行高及文本搜索；截图在 `artifacts/shortcut-settings/`。

快捷键页按用户提供的 ZCode 截图核对：表格宽 832px，按当前侧栏宽度居中；表头最小高 43px、单绑定行最小高 54px。对照截图输出到 `artifacts/shortcut-settings/reference-layout.png`。

模型设置参照 ZCode 的两栏供应商配置页：`src/model-settings.js` 在原生 footer 插槽中以 Portal 放置导航、详情和统一的添加表单。自定义供应商详情不再显示名称字段和保存／取消；名称、删除位于右上角菜单，删除需确认。文本停止输入 1.2 秒、失焦或 Enter 时通过 settings path ops 自动保存；请求串行、按 revision 写入，失败保留待保存内容并显示重试，密钥仍通过凭据服务存储。启停持久化到 llm-pi-ai 的 `providers.<id>.enabled`；需搭配支持该字段的 Harness，禁用会撤下运行时路由，配置仍可编辑。资产DeepSeek 保持首位和只读详情。窄屏上下排列，截图位于 `artifacts/model-settings`。

内置 `asset-deepseek`（资产DeepSeek）直接展示与其他供应商相同的配置字段，但为只读；隐藏取消、保存、删除及模型增删操作。其他供应商继续使用原有编辑与保存流程。

资产DeepSeek 的只读详情从其实际 `settingsNs` / `settingsPath` 对应的 `namespace.value` 读取 API 地址、协议和模型目录；凭据只展示配置状态，不读取密钥值。该详情独立于原生 ProviderEditor 对设置区名称的识别，适配 `tpcowork-core-model`，不再显示要求编辑 cordis.patch.yml 的兜底提示。测试使用独立设置区的真实 Host 插件验证。

外观设置独立为 `appearance` 分区（顺序 5，位于通用与模型之间），左栏使用 Lucide Palette 图标。原 `settings.general.item` 的 `appearance` 和 `font-size` 项由空组件遮蔽。`src/appearance-settings.js` 通过 `theme.getTheme()` / `theme/change` 订阅主题，继续使用 `setTheme`、`setFontSize`、`setFontFamily` 持久化。页面按参考图显示界面、代码、终端分组卡片；非法输入在失焦时恢复原值。原「聊天文字字号」按 ZCode 改为「界面字号」（`settings.uiFontSize`，12–20px，默认 14px），调整整个应用的文字大小，图标和布局尺寸不变：仍保存为 DSH 的文字字号（`--dsh-content-font-size`，由底座启动脚本在首屏前写到 body），`src/ui-font-size.js` 把已加载样式表中所有固定像素的 `font-size` 改写为 `calc(原值 + var(--dsh-content-font-delta))`，即与 ZCode 的 `--text-ui-*` 一样按与 14px 的差值整体偏移；之后加入的样式表（插件加载、热更新）同样改写，禁用插件时还原。代码与终端（选择器含 code、pre、xterm、terminal 或等宽字体的规则）沿用各自的字号设置，不受界面字号影响；组件内联样式中的字号不在样式表中，不随之变化。界面字号与「界面缩放」相互独立：缩放按比例放大整个窗口，界面字号只改文字。代码字号范围沿用上游。当前无代码高亮主题、行号、自动换行的可配置服务，因此不展示无效控件。浏览器回归位于 `scripts/tests/appearance-settings.spec.mjs`，覆盖迁移、主题切换、代码字号独立持久化、图标及窄屏。


侧栏采用 ZCode 紧凑风格：14px / 400、32px 行高、16px 图标、8px 图文间距与圆角，中性灰选中态。已撤回 nanobot-gui 版的蓝色强调、文字色和会话列表字重/行高覆盖。浏览器截图：`artifacts/sidebar-navigation/sidebar-zcode.png`。

设置侧栏完整 chrome 参照 `tp-cowork/packages/ui/src/SettingsPage.tsx` 的返回区、分组导航和固定 footer：`src/settings-sidebar.js` 复用 `SettingsLauncher` 的账号、语言、主题及登录操作，齿轮在设置场景调用原生关闭动作返回工作区。返回按钮使用右侧 Tooltip，悬停显示浅灰背景；当前分区使用更深的灰色选中态。导航按基础设置、Agent 能力、数据与统计归类，只显示实际已注册分区；底部账号区固定，导航单独滚动，窄屏隐藏 footer 与分组文字。通过 `settings.action` 插槽安装，卸载时移除目标节点及分组样式，恢复原生关闭按钮。浏览器验收包含悬停提示、footer 保留、齿轮返回及窄屏；截图 `artifacts/appearance-settings/settings-sidebar.png`。


底部位置以设置页为基准：保持设置侧栏 268px、账号区左侧 16px／底部 12px。首页展开侧栏的账号区使用同样的基线和宽度，避免切页跳动；收起轨道保留原布局。

设置侧栏各功能项在鼠标悬停时于右侧显示名称提示，与返回工作区使用同样的底色、边框和字号；移出、滚动导航或调整窗口大小时隐藏，点击不会把提示固定在页面上。

供应商详情使用胶囊启停开关，API Key 默认隐藏，眼睛按钮通过显式的 credentials.reveal 请求查看已存密钥：临时 ECDH P-256 密钥交换和 AES-GCM 加密响应，仅在页面内存解密；关闭眼睛、失焦、隐藏页面或离开详情后清除读取值，普通设置读取仍不含密钥。模型列表以边框行显示 ID、上下文容量和视觉标签，标题右侧以「获取可用模型」代替手动添加，复用原生 discoverModels 接口，按当前地址、协议和已保存凭据请求供应商；搜索和勾选后自动保存新增模型，已有模型及其参数保持不变。获取失败或空结果显示重试，不改变原有模型。新建供应商复用同一个 discoverModels 接口，获取并确认模型后保存；不显示手动添加模型按钮。铅笔进入已有模型参数编辑弹窗。

模型行参照 ZCode：ID、上下文容量和视觉标签位于左侧，右侧依次为测试连接、编辑和启停开关。启停写入 `providers.<id>.disabledModels`，保留模型参数并从选择器及直接调用中排除；需要搭配本地 Harness 的 pi-ai 支持。测试连接复用 llm.testModel，通过当前保存的凭据发送一次简短请求，最多 32 输出 token、15 秒超时，不创建会话；界面显示真实成功或失败。编辑弹窗支持上下文窗口、最大输出和视觉能力。

模型连接测试使用与 ZCode 相同的 Lucide Unplug（14px、2px 描边），等待中使用 LoaderCircle。反馈固定在详情视口底部，不挤占模型行；等待中持续显示，成功 3.5 秒、失败 8 秒消失，可手动关闭，供应商／模型身份与错误原因随结果展示。编辑弹窗采用 672px 宽、正文独立滚动和固定页脚，包含智能继承配置、容量、输入类型及推理等级／JSON 参数映射。未支持的独立模型能力和输入类型置灰并说明，不保存假配置。

外观页主题选择复用通用设置语言选择的 Menu、选择器尺寸与交互，浅色／深色／跟随系统在触发器和菜单中均显示对应图标；选择状态以持久化偏好为准。

编辑模型每次打开时默认收起高级设置，移除删除模型按钮；正文和映射输入区隐藏纵向滚动条，保留滚轮／触控板滚动以访问展开后的内容，底部操作始终可见。

测试按钮的悬浮提示固定为「测试模型」，不复用上一次结果。测试反馈挂在模型设置白框内部，以详情列的底部内缩 16px 定位；样式采用状态图标、语义色、阴影与关闭按钮，反馈不占用模型行高度。

预设资产DeepSeek与自定义供应商共用标题、字段、协议选择、模型列表标题和模型摘要组件；标题统一显示图标，未知品牌使用供应商图标，DeepSeek 使用品牌图标。详情间距、只读协议框尺寸、模型行高和标签格式一致，浏览器测试逐项比较切换前后的坐标与尺寸。模型行采用 ZCode 的 14px Lucide 测试／编辑图标和 28×16 小开关，预设供应商维持只读。

模型配置的自动保存也复用白框内底部浮动反馈：保存中持续提示，成功以中性反馈短暂显示，失败显示重试按钮。原有字段下方的保存状态区域移除，不再撑动布局。

底部保存／模型测试反馈的等待、成功、失败状态统一为 48px 高度，图标和关闭／重试按钮尺寸一致。长错误保持单行省略，可悬浮查看完整原因，避免内容或操作按钮撑高反馈。

添加供应商使用与详情页相同的标题、地址、协议、密钥和模型行组件；内部 ID 自动生成 `provider-<UUID>`，用户只编辑名称。获取模型并确认所选后完成保存，密钥仍写入凭据服务。点击左侧任意供应商或标题右侧关闭按钮即可退出未完成的添加表单；未确认模型前不会写入草稿供应商。

聊天模型选择的供应商子菜单在左右展开时都保留透明鼠标通道，离开后有 250ms 缓冲，跨越菜单空隙不会立即关闭。供应商行统一图标、名称、API 标签与勾选列的对齐；浏览器回归覆盖左右方向缓慢移动和在空隙停留。

连接使用菜单参照 ZCode 增加「使用统计」，不要求账号登录；入口直接调用共享设置 shell 的 `openSection("usage")`，主页和设置页内均定位到已安装的真实用量页。入口随 usage 插件注册／卸载更新；未安装时隐藏。头像使用 32px 正圆与 Lucide User，登录／退出使用 LogIn／LogOut，统计入口使用 ChartColumn；图标路径与参考产品一致。统计数据仍由独立的 tpcowork-usage 服务记录与汇总，不显示虚构套餐额度。

当前会话搜索由 `src/session-search.js` 通过既有 `conversation.session.header.utilities` 插槽（`order: 10`，紧邻右侧「文件资源管理器」展开按钮左侧）实现，无需修改底座：仅在活跃会话视图显示，首页、设置页等非会话场景不显示也不拦截快捷键；支持 `Ctrl+F`（全平台）与 `Cmd+F`（macOS）打开／聚焦并全选、Esc 关闭并恢复焦点、`Enter`／`Shift+Enter` 循环跳转。搜索范围严格限定在当前会话主体 `[data-chat-flow]`（含用户消息、助手回复、Markdown／代码块与已展开思考／工具内容，排除侧栏、顶栏、搜索条本身、底部输入框、任务卡及右侧文件资源管理器），默认大小写不敏感并按字面量安全转义正则字符；高亮通过浏览器原生 CSS Custom Highlight API（`::highlight(tpcowork-session-search)` 与 `::highlight(tpcowork-session-search-active)`）绘制，不改动 React DOM 树，配合防抖观察器随流式输出平滑更新，并在切换或离开会话时自动清理。展开搜索条时会为消息流预留顶部留白并与任务卡错位，避免遮挡首条消息。浏览器回归位于 `scripts/tests/session-search.spec.mjs`，在同级 `deepseek-harness` 执行 `node node_modules/vitest/vitest.mjs run --config ../tp-coworkdsh/scripts/tests/session-search.config.mjs --configLoader native --cache=false`，验收截图位于 `artifacts/session-search/`。

客户端在线更新通知由 `src/update-controller.js` 与 `src/update-card.js` 经 `shell.overlay` 注册（未登录时不渲染，且不再监听窗口 `focus`/`online` 触发检查，唯一手动入口为账号菜单「检查更新」），全部浮层态统一采用左下角方案 A：当左侧栏展开可见时，通过 Portal 直接挂载至侧栏底部账号/设置栏（`.footArea > .settingsArea` 或全窗设置页侧栏 `.tpcowork-settings-footer`）正上方，自动保持左右 `10px` 边距、底部 `10px` 间距并撑满侧栏内宽，使上方会话列表自然留白、不骑跨分割线、不遮挡头像与齿轮及右侧对话输入框；当左侧栏收起、窄屏隐藏或无侧栏 DOM 时，自动平滑切换至窗口左下角固定浮层（`left: 16px; bottom: 16px;`；展开卡片宽 `280px`、`max-width: calc(100vw - 32px)`；最小化角标为 `min-width: 148px` 自适应胶囊）。普通更新（`forceUpdate === false && !pendingForceOnNextOpen`）支持「发现新版本 → 点击立即更新才下载 → 右上角 `—` 最小化为侧栏内全宽圆角条 / 左下角紧凑胶囊（右侧带轻巧向上展开箭头）后台下载 → 下载校验完成后点立即重启应用」，支持发行说明弹窗、运行中会话二次确认弹窗；当达到自动更新条件且命中节奏 A 首次预告（`!forceUpdate && pendingForceOnNextOpen && phase === 'available'`）时，自动展开同款圆角卡片展示温和预告（「即将自动更新」/「立即更新」/「知道了」及浅/深色 `data-phase="pending-force"` 主题指示点），并仅在客户端窗口可见（`document.visibilityState === 'visible'`，含隐藏后经 `visibilitychange` 恢复可见）且卡片实际渲染后调用一次 `acknowledgeForceUpdateWarning` 通知 Host 落盘；当 Host 在重开、重登或隔夜跨日激活 `forceUpdate === true` 时（若当前恰好有运行中对话则暂缓至该轮对话结束即刻切入），界面切换为居中不可关闭的更新弹窗（复用原生 `Modal` 与 `acquireOverlayInert` 锁定底层工作台并保留 Windows/Linux 标题栏拖动与窗控，无最小化/稍后/取消按钮），采用简洁温和的消费级文案与层次：自动下载进度条与可选折叠「查看本次更新内容」、Windows 3 秒自动打开安装程序倒计时与「立即打开安装程序」（若自动拉起失败进入兜底态则保持温和提示「在打开的文件夹中双击安装」且不暴露文件名或终端命令，并提供「打开安装包」按钮重试）、麒麟 Linux 自动拉起安装及兜底时的单主按钮「打开安装包」（界面不暴露内部技术文件名或终端命令）、网络中断保留进度后的轻提示与「重试」。样式与 23 组浅/深色 `--tpcowork-update-*` / `--tpcowork-force-update-*` 变量同时适配浅色与深色主题。Host 端心跳驱动检查、节奏 A 预告持久化、断点续传、SHA-256 校验与原生安装桥接见 [TP Cowork Hub 说明](../tpcowork-toolbox/src/host/tpcoworkhub/README.md)。

对话运行态提示由 `src/running-status.js` 以优先级 `50` 注册到 `conversation.chat.running-status` 单槽（低于 DSH 默认 `100`），配合底座将 `<RunningWhaleTail />` 移入 `DefaultRunningStatus`，在 `.running` 外壳与分割线内接管左侧图标与右侧文案：左侧渲染 18px 单色矢量 TP 小机器人 SVG 图标（`.tpcowork-running-icon`，`currentColor` 自动适配浅/深色，带 3 秒歪头、天线微弹与眨眼呼吸动画，在 `prefers-reduced-motion: reduce` 下保持静态）；右侧正常态沿用开场前 12 秒「深度求索中」（英文 `Deep diving`，首次挂载与新 Turn 重置均立即满透明度展示），满 12 秒后切入内置中/英文三池（中文 55 条俏皮话 + 7 条久等安抚 + 12 条小贴士共 74 条，英文 10 + 4 + 4 条）跨轮持久化 Fisher-Yates 洗牌袋，以 30 秒间隔按「2 次俏皮话 → 1 次安抚/贴士交替」节奏淡入切句，并沿用原版全角逗号与末尾省略点格式（`深度求索中，用时 X ···` / `<文案>，用时 X ···`；英文 `Deep diving for X ···` / `<phrase>, X ···`）；已运行 ≥ 12 秒的会话挂载时直接展示俏皮话并按 30 秒间隔继续轮播，仅在新建挂载或切换到不同 `startTime` 的新一轮时重置回开场阶段与计时。同时，槽位通过 `inject(sessionId)` 读取当前会话的 `binding.eventSource` 并结合 `useSessionStatus` 的 `pendingInteraction`（无 `eventSource` 时自动安全降级为正常态），仅当排除审批/提问、未闭合的专家团队 `tool-workflow/run-start`、未闭合的 `compaction/start`、已落盘 `assistant/message` 与任意未闭合 `tool/call`（按 `callId` 集合追踪并行工具调用）后，在开放 `step/start` 等待首字（同一步 `llm/retry` 连续累计、不归零闪烁）或流式中途静默满 10 秒时切换为统一内网模型算力繁忙提示（中文 `当前内网模型算力繁忙，请求排队中（已等待 X 秒），请稍候···`，英文 `Intranet model capacity is busy, request queued (waited Xs), please wait···`，`X` 仅计本次等待模型的纯整数秒数，不混入本地工具耗时且超过 60 秒保持纯秒数）；一旦收到新的 `assistant/live-chunk`、进入工具调用或排除阶段即刻切回正常态并无缝承接 12 秒/30 秒轮播，切换回运行中会话时通过 `replace` 回放历史精确承接计时。

输入框 `+`／`/` 命令菜单精简由 `src/command-menu.js` 通过可选注入的 `ctx.inputTriggers.registerPresenter('/', 'command', ...)` 实现（兼容旧底座，缺少该方法时安全跳过，卸载插件时自动注销恢复原菜单）：严格按语言无关的 `InputTriggerCandidate.name` 白名单保留「添加」分组的 `file`、`goal`、`plan`、`expert-team`、`task-skills`、`connectors`（移除 `feedback`）以及「指令」分组的 `compact`（移除 `permission`、`model`、`export`、`call`、`pet`、`chat`、`balance` 及其他未列入白名单的指令）；不禁用任何宿主命令或插件，输入框底栏模型/权限选择器、自然语言办公电话、`/技能名` 补全（独立 `'skill'` 源）、右上角 `?` 问题上报及 `...` 日志导出/反馈、助手消息点赞/点踩均不受影响。
