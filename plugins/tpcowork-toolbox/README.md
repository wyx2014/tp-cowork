# TP Cowork 工具箱

`@tpcowork/dsh-toolbox` 是一个 Host + Client 插件。Host 提供管理能力接口，Client 通过 DSH Remote、slots 和失效事件呈现专家团队、技能、MCP 与 TP Cowork Hub 四类页面。管理操作与执行分别由对应 Host 模块和 experts 持有。

首页通过原生 `conversation.input.dock` 扩展加入[“试试这些任务”](../../docs/home-suggestions.md)，在所属会话输入框下显示三条建议（首批为清理磁盘空间、邮件速览助手、制作演示文稿），支持换一批、确认关闭及通用设置重新开启。点击只替换可编辑草稿；“邮件速览助手”绑定 `email`（未配置或技能停用时在卡片正下方弹出居中锚定气泡，支持一键跳转“设置 → 邮箱电话”保存后“返回并继续”自动补挂芯片，或原地启用并衔接配置引导），“演示文稿”绑定 `office-pptx`，均沿用原生引用与工具箱能力选择，发送仍由用户确认。推荐图标及其许可随插件一起打包。

在此目录执行：

```sh
npm run typecheck
npm run build
npm test
npm run test:artifact
```

构建使用 `../../deepseek-harness` 已安装的 TypeScript、esbuild、React 和 DSH 声明，不修改该工作区或自动化插件。Host 产物为 `lib/host.js`，浏览器 ModuleLoader 入口为 `lib/client.js`，类型入口为 `lib/types/`。依赖版本与当前 DSH `0.2.1-alpha.2` 对齐。

默认资源初始化按技能隔离失败，MCP、专家团队及技能商店按各自依赖启动。`toolbox/describe` 返回 `initialization` 状态和失败资源标识、安全错误码；工具箱显示具体失败项，可通过「重试初始化」调用 `toolbox/retryInitialization`，普通刷新只重新读取状态。重试合并并发请求，停止时取消并等待初始化；只记录成功安装或明确保留的默认版本，保留用户删除、禁用及修改（包括对含 `toolbox.json` `checksums` 的已安装内置技能所做的本地编辑，不误报 `skills/resource-hash`）。若技能来源目录读取不完整（`skills/incomplete-inventory`），内置技能初始化会去重合并为单条 `resources/bundled-skills` 失败提示并在 Host 日志记录待查目录。安装目录访问错误保留 OS 错误码，不返回原始路径或凭据。

内置技能由 `resources/skills/` 随包交付。已移除 `office-documents`、`xlsx`、`portfolio-analysis`、`corporate-ppt`、`docx`、`pdf`、`writing-plans`、`write-article`、`weekly-report`、`long-goal`、`memory`、`my`、`weather`、`cron` 和 `create-skill`；升级只清理未经用户修改的产品副本，保留用户自建或编辑的同名技能。技能编写统一使用 `skill-creator`（技能创建与优化），不再提供重复的内置入口。

`call` 在「设置 → 邮箱电话」（或在「专家 · 技能 · 连接器 → 技能 → 办公电话」点击「设置电话」直达）选择 Cisco 或 Yealink。新配置默认 Cisco，已有 Yealink 配置沿用当前类型。切换到 Cisco 后，已保存的 Yealink 配置可在切回时恢复。Cisco 支持直接拨打 `1121xxxx` 分机，或按姓名、邮箱查到唯一分机后拨打。只有 Yealink 支持挂断。

Cisco 在 Host 内使用当前 TP Cowork 账号会话请求查号和拨号 MCP。用户只需登录 TP Cowork，设置页仅保存电话类型。构建时读取本插件目录中被 Git 忽略的 `cisco-call.local.json`（`ciscoQueryUrl`、`ciscoDialUrl`），或通过环境变量 `TPCOWORK_CISCO_QUERY_URL`、`TPCOWORK_CISCO_DIAL_URL`（GitHub Actions 使用同名 Repository Secrets）写入随插件打包的 `lib/cisco-call.local.json`（仅 Host 读取，不进入前端或 Git）；运行时仍可通过工具箱 `skills.ciscoQueryUrl`、`skills.ciscoDialUrl` 或同名环境变量覆盖（配置优先）。两项均须指向受信任的 HTTPS 或内网私网 HTTP MCP 入口。如果代理需要 URL 查询参数，随部署地址提供。缺少地址或地址无效时技能报告配置问题。账号切换或登出会取消正在等待的请求，拨号请求超时后提示通过话机确认，避免重复拨号。

选择 Yealink 后，填写自己的四位办公分机号，软件从旧版个人技能目录下的 `call/内部分机信息表.md` 精确匹配话机 IP；重复或缺失分机不会自动选设备。可读取同目录 `config.json` 中同一主叫的 `caller`、`phone_ip`、`pbx_ip`、`scheme`、`outgoing_prefix` 和登录凭据；仅确认保存后才导入凭据。没有旧配置时，首次填写话机登录账号和密码；匹配不到 IP 时，在“话机与分机表设置”填写话机 HTTP(S) 地址。电话服务器与外线前缀沿用参考实现默认值 `12.100.10.9`、`9`，可在同一页面修改。

Cisco 和 Yealink 在普通聊天中均直接处理“给张三打电话”“拨打 11213397”“挂断电话”以及选中办公电话技能后的“$call 张三 / 邮箱 / 分机号”等明确指令，不调用模型，并直接在会话中记录用户输入与助手回复；也支持 `/call 姓名、邮箱、号码或挂断`。Yealink 话机请求最多等待 8 秒。

桌宠的拨号窗口复用已启用的办公电话技能和当前话机设置。Yealink 接受桌宠发出的拨号后提供挂断入口，话机实际接通状态由话机显示。Cisco 拨号后从话机挂断。

电话配置保存在当前 DSH profile 的 `call-phone.json`，凭据使用 DSH credentials 的 `DSH_YEALINK_USERNAME`、`DSH_YEALINK_PASSWORD` 引用；前端只收到是否已配置，不回读密码。默认复用系统应用数据目录 `tpcowork/workspace/skills/call`，也可在页面指定旧版目录或通过 `TPCOWORK_CALL_DIRECTORY` 部署。原有 `DSH_YEALINK_*` 环境配置仍兼容；用户保存的本机配置优先。匹配、检查和保存不发起话机请求，配置齐全不代表通话已连通；实际拨号需要办公网络及有效的 HTTP(S)/TLS 连接。

`image-extract` 支持随应用部署图片识别配置。构建时读取本插件目录中被 Git 忽略的 `image-extract.local.json`（`apiUrl`、`model`、`apiKey`），或使用 `TPCOWORK_IMAGE_EXTRACT_API_URL`、`TPCOWORK_IMAGE_EXTRACT_MODEL`、`TPCOWORK_IMAGE_EXTRACT_API_KEY` 覆盖；默认服务为内网 `http://192.168.0.228:1025/v1/chat/completions`、模型为 `qwen-vl`。配置写入随插件打包的 `lib/image-extract.local.json`，启动时将 Key 初始化到 DSH 凭证 `DSH_IMAGE_EXTRACT_API_KEY`，已有凭证及自定义引用优先。运行时仍可通过 `DSH_IMAGE_EXTRACT_URL`、`DSH_IMAGE_EXTRACT_MODEL` 和凭证设置覆盖。Key 只在 Host 读取，不进入技能正文、前端、目录或日志。Windows CI 使用同名 Repository Secret 提供 Key，服务地址和模型使用 Repository Variables；未提供 Key 的安装包仍需配置凭证。

内置办公邮箱技能 `email`（默认严格只读 IMAP + 兼容只读 POP3 + SMTP）提供四个原生 Host 工具（`tp_email_list`、`tp_email_read`、`tp_email_download_attachment`、`tp_email_send`），与办公电话统一在「设置 → 邮箱电话」提供极简配置卡片与连接测试（技能卡片保留「设置邮箱」「设置电话」快捷按钮一键直达对应配置区）。默认内置公司邮件服务器参数（IMAP `imap.intra.cntaiping.com:143` 无加密、SMTP `smtp.intra.cntaiping.com:25` 无加密、`allowSelfSigned: false`、登录账号默认使用邮箱地址），界面仅暴露邮箱地址、密码与测试连接/保存配置/清除配置；构建或测试期仍可通过被 Git 忽略的 `email-defaults.local.json` 或环境变量（`TPCOWORK_EMAIL_PROTOCOL`、`TPCOWORK_EMAIL_IMAP_HOST`/`PORT`/`SECURITY`、`TPCOWORK_EMAIL_POP3_HOST`/`PORT`/`SECURITY`、`TPCOWORK_EMAIL_SMTP_HOST`/`PORT`/`SECURITY`、`TPCOWORK_EMAIL_DOMAIN_HINT`）覆盖默认服务器参数写入仅 Host 读取的 `lib/email-defaults.local.json`（不含凭据），升级自旧版设置页（含旧 POP3 配置、无 `protocol` 字段）的历史 `email-config.json` 读取与保存时会自动收敛至当前内置/覆盖服务器参数与邮箱地址（未显式覆盖为 POP3 时即平滑升级至只读 IMAP，显式指定 POP3 时则尊重显式配置）。非敏感配置保存在当前 profile 的 `email-config.json`（`0600`），绑定当前登录员工 `ownerUserId`（同一员工退出重登保留配置，切换不同员工自动清空原配置与凭据）；邮箱密码优先经 Electron 主进程 `safeStorage` 加密，在 Linux `basic_text` 或无桥接环境下自动降级为 `$DSH_HOME/.tpcowork-email.key`（`0600` 随机主密钥）+ HKDF-SHA256 + AES-256-GCM 密文存入 DSH `credentials`，前端只写不回读，日志与诊断导出包全程零泄露。收信层默认采用零依赖只读 IMAP4rev1 客户端（仅发 `CAPABILITY`/`STARTTLS`/`LOGIN`/`EXAMINE INBOX`/`UID SEARCH`/`UID FETCH BODY.PEEK[...]`/`LOGOUT`，支持明文 `none`、STARTTLS 与 SSL/TLS，按原始 `Buffer` 字节精确解析 `{N}` literal，稳定 `imap:<uidValidity>:<uid>` 标识，数据活跃重置空闲超时），物理不实现任何写删命令且不改动未读状态；POP3 同样严格只读（物理不实现 `DELE`/`RSET`），登录后立即执行 `STAT`（兼容亿邮 `eYou MUA`）、移除危险的 `TOP → RETR` 静默回退、独立识别 `[IN-USE]` 占锁、`since` 扫描早停与空闲超时重置；共用层按本地时区解析 `YYYY-MM-DD` 日期筛选并串行化全部邮箱工具调用（`isConcurrencySafe = false`），使用零原生依赖 `postal-mime` 与 Node `TextDecoder` 完整解析中文 GBK/GB18030/UTF-8、RFC2047/RFC2231 与嵌套附件，下载单附件上限 20 MiB 且限定工作区相对路径；SMTP 发信仅允许顶层交互主会话调用（专家子代理、自动化定时任务与桌宠会话硬禁止），必须经 `shell.overlay` 客户端强确认弹窗（默认焦点在取消、120 秒超时自动取消、无活跃客户端 3 秒 fail-closed）显式点击「确认发送」，且附件（单文件 15 MiB、总计 20 MiB、最多 10 个）在确认前后执行 SHA-256 与 `realpath` 二次核验防 TOCTOU 篡改。

安装者和用户见 [使用指南](../../docs/toolbox/user-guide.md)、[功能对照](../../docs/toolbox/feature-matrix.md) 和 [集成验收](../../docs/toolbox/acceptance.md)。目录摘要与版本按会话保存；读取不同 Session 的技能不会把另一份目录误判为变化。

技能页支持全部/内置/我的技能筛选、手动创建和 AI 创建草稿。「导入技能」菜单可选择 ZIP 技能包或技能文件夹，支持直接导入 SkillHub 下载的 ZIP；本地更新选择技能文件夹。校验后复制 SKILL.md、脚本、模板和其他资源到个人技能目录；取消选择不执行导入。手动创建和 Host 的目录、ZIP、Markdown 导入接口复用同一最小安全校验和安装器；ZIP 支持文件位于根目录或单个顶层技能目录（兼容 Java `ZipOutputStream` data descriptor），校验路径（含防穿越与 Windows 非法字符/设备保留名）、大小、文件数、大小写/NFC 冲突与 CRC，不因正文 Markdown 相对链接或非内置 `toolbox.json` 拦截，不执行解压后的脚本；`readiness.ts` 对畸形或非标准 `toolbox.json` 记警告并跳过依赖检查。预览有效期为 15 分钟，成功安装释放预览；最多保留最近 32 份，过期后重新检查即可。用户技能的“更新”处理同来源本地资源，商店技能在商店详情更新，内置资源按发行升级（内置资源仍保持构建期 `toolbox.json` 校验和校验）。技能移除在文件事务完成后主动使 DSH 技能目录缓存失效并记录 `[skill-installer] uninstall-ok` / `uninstall-failed` 结构化诊断日志，后续刷新不依赖文件监听通知到达的先后顺序。

「AI 创建技能」在输入框中插入显示为「技能创建与优化」的技能引用和可编辑提示，调用标识仍为 `skill-creator`。用户确认发送后才执行。

管理功能补齐见 [2026-10-16 核验记录](../../docs/toolbox/review-2026-10-16.md)；当前原生「+」整合、回归结果与界面证据见 [输入框核验记录](../../docs/toolbox/composer-review-2026-10-16.md)。

工具箱四个页面的标题、内容宽度、标签、列表、按钮及表单与自动化页面对齐，窄窗口和深色模式证据见 [外观对齐验收](../../docs/toolbox/appearance-2026-10-16.md)。

技能商店参考 nanobot-gui 的紧凑横向卡片：展示 /技能标识、作者（`ownerHandle`）、版本号、描述、标签、审核状态和精确的个人技能状态（`已安装 · 最新`、`有更新`、`本地存在同名技能`、`存在同名内置/项目技能`、`本地已修改`），支持按标识、规范技能名（`skillName`）、作者、展示名称、描述和标签搜索，以及分页加载。点击卡片进入技能说明与资源详情，列表与详情均可直接下载到「我的技能」（不再因无关本地目录 `skills.complete === false` 锁死下载按钮，列表点击直接触发单次 `hubInstall` 不重复请求详情）。网络下载在 `SkillInstaller.serialize()` 写锁外执行：单次 `readDetail()` 核验登录态与最新版本（详情页传入 `versionId` 时校验版本一致）后，优先单请求拉取 `/tpcoworkapi/convex/skill-version-download` 内存解压 ZIP，失败时自动降级到 6 路并发 `/tpcoworkapi/skill-versions/files` 并对 5xx/网络抖动/超时做 2 次退避重试；落盘前单次执行最小安全底线校验并对 `SKILL.md` 做温和兼容规整（大小写入口 `skill.md`/`skills.md` 规整、剥离 UTF-8 BOM、修复 `---`/`...` 分隔行与旧驼峰调用键、缺省 `name`/`description` 补齐且完整保留正文），移除 Markdown 相对链接与非内置 `toolbox.json` 强拦；原子 `rename` 在 Windows `EPERM`/`EBUSY` 占锁下自动退避重试 5 次并支持完整回滚；全程通过 `ctx.logger` 输出结构化脱敏诊断日志（自动进入导出日志 ZIP，不含令牌与远端正文），前端完整映射 `remote-rejected`、`incomplete-inventory`、`filesystem-*`、`installation-failed`、`operation-failed`、`credentials-unavailable`、`invalid-request` 与 `gateway/*` 中英文提示。同来源更新（`conflict: 'replace-owned'`）默认仅替换同来源且未经修改的安装内容；对于异源同名、旧版未托管目录或本地已修改的个人技能，商店明确标示原因并提供显式二次确认的「替换本地版本」（`conflict: 'replace-user'`，严格限定 `userRoot` 内非符号链接目录，不覆盖内置/项目/运行时技能，本地已修改时同时提供「打开技能目录」备份入口）；与已安装内置或项目技能同名时直接标示受保护冲突并禁止覆盖。`.toolbox-install.json` 额外向后兼容地记录 `hubEndpoint` 与 `slug`，指纹基于最终落盘字节一次性计算并忽略 OS 垃圾文件（`.DS_Store`、`Thumbs.db`、`desktop.ini`）与 `__pycache__`。详情页命中 `package-changed` 时自动刷新详情与列表。

商店顶部不显示登录状态或上传技能入口；账号登录与退出由首页侧栏管理，业务操作失败仍保留反馈。

侧边栏顶部品牌行通过底座 `sidebar.brand.actions` 槽位挂载「热门技能 ⌄」胶囊下拉按钮（宽态展示，折叠自动收起），通过 `toolboxTpcoworkHub.popular` 拉取下载量 Top 10 的已审核公开技能（主接口 `GET /tpcoworkapi/skills/popular?limit=10`，旧版服务端返回 `404`/`405` 时自动降级读取公开商店列表并按下载量本地排序，统一过滤内部隐藏 Office 子技能与未过审/无版本条目，Host 内存缓存 3 分钟并合并并发请求，登出/切号/目录变化立即失效）。下拉列表按本地状态分流交互：已安装且可用技能（含同名受保护内置/项目技能）点击直接新建独立会话并挂载该技能聚焦输入框（停用、受阻或不可直接调用时自动平滑跳转至对应详情或邮箱/电话配置页并给出提示）；有更新项行尾提供原地更新按钮，点击行主体仍使用当前版本开会话；未安装项行尾支持原地一键安装并刷新切换状态，点击行主体通过 `toolboxNavigation.openStoreSkill` 跳转技能商店并直接打开详情页；同名异源冲突或本地已修改项统一跳转技能商店详情走既有安全确认弹窗；底栏提供「查看全部技能商店 →」快捷入口。

**技能以当前登录用户的身份调用内部接口（企业白名单 + 统一占位符代填 + `tp_auth_fetch`）。** Host 维护由 `client-config.skillAuth` 同步的企业内网域名白名单（合并 `hub` 与静态 `tpcoworkhub.apis`，登出/401 即清），通过 `tp_auth_fetch` 原生工具与本机环回 Relay（`ANY /forward` + 进程级 `DSH_TPCOWORK_API_KEY` + 预装标准库模块 `tpcowork_auth.py` + 兼容旧别名 `/<api>/<path>`）统一支持 `{{RAW_TOKEN}}` / `{{BEARER_TOKEN}}` 在 Header、Query 与解析后的 JSON Body 中按需代填（命中占位符时原样保留非 Hub 目标的固定业务 `Authorization` 与其他业务头；无占位符且未传 `Authorization` 时自动注入 `Authorization: Bearer <token>`；无占位符却自带非空 `Authorization` 直接返回 `400` 防误覆写），强制 `redirect: 'manual'` 并对响应与错误文本反向脱敏；真实令牌永不进入脚本环境、对话或日志。内置技能「接口登录示例」（`resources/skills/tpcowork-api-auth`）提供完整范本，详见[技能调用内部接口指南](../../docs/toolbox/skill-api-auth.md)。

手动创建技能、新增／编辑 MCP 均使用独立的面包屑编辑页，返回列表时恢复原有焦点和滚动位置。MCP 的表单元素与 nanobot-gui 对齐：新增时切换远程服务、本地程序或导入配置，支持直接填写认证信息、逐项增删参数及环境变量、服务标识自动生成、超时设置、未保存配置测试，以及保存并检查连接。JSON 导入先预览，再对重名服务选择替换、改名或跳过；确认后批量保存。令牌及变量值由 Host 写入 DSH 凭证服务，编辑时只显示字段名，留空保留已保存值。当前原生运行时支持 Streamable HTTP 和 stdio，SSE 选项暂不可用。

安装集成通过现有 DSH profile/bundle 流程应用 `cordis.patch.yml`。`node scripts/desktop-plugin.mjs install toolbox` 增补工具箱，`base` 仍是 core + UI；`all` 包含工具箱。不要直接用 Node import 浏览器入口，它由 DSH ModuleLoader 加载。构建、离线归档、安装和升级步骤见 `../../docs/toolbox/packaging.md`。

Windows 产品安装包统一通过根目录 `npm run build:win` 准备工具箱：复用底座已校验的独立 Python 3.12 x64，按带 hash 的 wheel 锁补充 PyYAML，并准备 Playwright Chromium 归档。Windows 的默认解释器是随包的 `runtime/python/python.exe`；Electron 安装后使用完整解包目录中的实际路径，不要求用户安装 Python。macOS 开发环境继续使用原有 Python launcher。完整打包流程和 GitHub 操作见 [Windows 打包](../../docs/windows-github-actions.md)。

打包前的启动冒烟测试使用真实的 DSH 本地凭证服务和临时 profile，验证默认 Hub 的未登录状态、默认资源初始化及重启和升级；凭证文件位于测试临时目录，检查不连接内网 Hub。

`src/composition.ts` 将技能、统一安装器和 MCP 管理接在同一 Loader entry 下。升级时移除旧版随包注册的聚源、财汇、Playwright 等 MCP。用户自行创建的连接保存在 DSH settings。内置技能副本安装在当前 profile 的 `skills/`，个人技能复用旧 GUI 的系统应用数据目录。

登录后，Host 优先使用当前 TP Cowork 登录令牌请求 SkillHub `GET /tpcoworkapi/mcp/my-servers`（经 `hubApiUrl()` 适配测试/生产网关前缀并携带 `Cache-Control: no-store`）。当 SkillHub 返回 `managed: true` 时由 SkillHub 权威下发全部受管 Streamable HTTP MCP（即使列表为空、处于模型应急降级 `fallbackRevision !== null` 或模型配额未激活时仍保持受管 MCP 可用，不回退到 New API），支持 `none`、`fixed`（上游固定 query/headers）及 `hub-token`（连接/探测前在 Host 内存实时解析当前 Hub 登录令牌并按 `hubTokenBindings` 注入请求头或查询参数，缺令牌 fail-closed 且错误与诊断日志严格脱敏，第三方 MCP 返回 401 不注销桌面登录）；当旧版 SkillHub 返回 `managed: false` 或 HTTP 404/405 时，无缝回退到原有 New API 路径（用个人 New API Key 请求 `/api/mcp/my-servers` 与 `/api/mcp/my-servers/:name/direct-config`）。桌面 Host 直接连接各 MCP（聚源、财汇、iFinD 等任意数量），按任务使用连接。上游 query、headers 与 live token 绑定保留在 Host 内存中，工具箱公开目录与诊断快照不暴露任何凭据。单个畸形条目跳过并记录脱敏警告；协议为 `sse` 的条目暂不显示。退出、账号切换和登录过期会立即移除全部受管连接并关闭活动工具会话。目录标识默认使用服务名；与本地自定义项重名时受管项使用 `<name>_newapi`。受管网关 MCP 的 `configRevision` 由 `{ managed: true, id, name, endpoint }` 确定性派生（落在 `>= 2^32` 区间，与本地持久化计数器严格隔离），重启、重登延长过期时间、上游列表顺序变化、在 SkillHub 与 New API 间切换来源或本地自定义 MCP 增改均不会漂移版本；冷启动或切换账号拉取网关列表期间，`toolboxMcp.inventory()` 返回 `complete: false` 并在加载完成后通知刷新。

技能和专家团队的「详情」在工具箱内打开面包屑页面，与技能编辑器共用页面布局。点击面包屑或「返回列表」回到原清单，保留搜索与技能来源筛选，并恢复列表位置和入口焦点。技能展示正文、资源文件和实际路径；团队展示封面、介绍、金融连接器就绪/降级提示、任务示例、可展开的报告结构案例、成员职责及协作阶段（含个股研究的「前置定级」）。任务示例、案例、「使用团队」以及「＋ → 专家团队」均只准备或更新聊天草稿，并自动预选与团队 `optionalMcpRoles`（如 SkillHub 下发 `roles: ["finance_suite"]` 的受管金融 MCP，仅变更 `roles` 时原位刷新目录并保留 `configRevision`）或显式 `optionalMcpIds` 匹配且已就绪的可见连接器（支持无阻塞原因的 `checking` 状态；选中专家团队时输入框仅展示团队名称，不展开独立的技能/MCP 标签，已绑定的技能与连接器照常随任务提交并可在「＋ → 连接器」中调整），发送仍由用户确认。

个人目录兼容说明见 [个人技能目录](../../docs/toolbox/personal-skills.md)。Windows 默认读取 `%APPDATA%\tpcowork\workspace\skills`，macOS 默认读取 `~/Library/Application Support/tpcowork/workspace/skills`；用户放入、导入或创建的归「我的技能」，随应用发布的运行副本仍归「内置技能」。目录变化自动刷新，实际文件路径在详情中查看；个人技能详情右侧支持「打开技能目录」。列表不显示文件路径、目录说明或重复的商店入口。

会话消息中的技能统一显示为可点击的 `/技能名`，通过“＋ → 技能”或 `/` 选择均可打开当前技能的 `SKILL.md` 预览。MCP 是工具连接，消息中仅显示连接图标和名称，不作为文件链接打开；连接配置、启停和探测仍在工具箱的“MCP”页面查看。目录加载后，同样识别历史消息中的 `$技能名` 和 MCP 名称；修改本次选择不改变历史消息的展示。

下游入口：

- `./contracts`：技能、MCP、团队、TP Cowork Hub、统一安装器、任务与工作台事件类型，以及 `pinTaskContext`、`taskStatus`。
- `./remote`：已实现的 `toolbox.describe` 与可取消的 `toolboxChanges.watch`；管理端点由各模块贡献独立 namespace。
- `./composition`：单一配置 schema、默认资源初始化及 T5/T6 可选模块挂载函数；实际产物使用共享 ESM chunk，保留统一安装器的类身份。
- `./web-search-step`：可选的 Step 搜索提供方，注册到 DSH `web`，复用原生 `web_search` 工具及引用卡片。每次请求只读取 `apiKeyRef`（默认 `STEP_API_KEY`），默认调用 `https://api.stepfun.com/v1/search`；`endpoint`、`apiKeyRef`、`defaultMaxResults` 可配置。结果只映射网址、标题、摘要，索引时间不冒充发布日期。缺凭证、HTTP 错误、无效结果或取消直接返回原生 Web 错误，不切换服务商；卸载移除注册。
- `src/examples.ts`：参与类型检查的 Host inventory、Client draft、首次提交快照样例。
- `../../docs/toolbox/contracts.md`：模块所有权、DSH 扩展缺口、端点约定与接入流程。

聊天模型与联网搜索是独立配置。DSH 默认搜索使用 DeepSeek 官方 Key，即使主任务和专家都选择 Step。需要 Step 搜索的部署显式加入以下 profile patch；仅安装工具箱不更改搜索选择。Step 搜索按阶跃搜索 API 计费，使用同一凭证不代表搜索免费或一定包含在聊天套餐内，具体以账户权益为准。

```yaml
- id: web
  config:
    searchProvider: step
- insert:
    - id: tpcowork-web-search-step
      name: '@tpcowork/dsh-toolbox/web-search-step'
      config:
        apiKeyRef: STEP_API_KEY
```

接口文档：[Step 网页搜索](https://platform.stepfun.com/docs/zh/api-reference/search/search)。
- `../../docs/toolbox/migration.md`、`migration-manifest.json`：完整迁移映射和资源清点。

`describe.modules` 说明管理服务是否挂载，其中 teams 需团队目录及任务服务同时就绪，不代表技能可用或 MCP 已连接；挂载 `toolboxSkills` 时同步返回 `imageExtractReady`，实时反映 `extract_image` 工具注册状态、未停用状态及视觉凭证就绪状态。当纯文本模型发送包含图片的草稿且 `imageExtractReady === true` 时，`client-session/prompt-admission`（覆盖普通发送与带技能/MCP/团队提交两条路径）会将图片按 `mediaType` 补全扩展名后通过底座文件上传转为 `{ type: 'file', receiptId }`，交由模型调用 `extract_image` 识别；视觉模型、未就绪或上传失败场景绝不静默丢图。首次启动在任务服务就绪前保留选择草稿、不请求任务接口，模块变更通知到达后自动恢复读取。缺少模块时显示尚未接入；读取不完整、失败和断线时保留已有内容并阻止目录写操作。更新来自 `toolboxChanges.watch`，ready/reset 时重读，无固定轮询；客户端读取期间积累的跨目录通知合并为完整刷新，模块就绪通知不会被后续技能变化覆盖。技能变更只刷新技能目录及带选择的未提交草稿；启停直接采用 Host 返回的目录，不触发整页重读，目录读取不再发送变更事件。Python 模块检查按解释器及依赖集合共享结果，点击「检查可用性」重新检测；工具、凭证和资源 fingerprint 继续实时核对。

聊天能力通过 `ctx.commandUi.register()` 加入 DSH 原生“＋”菜单的“添加”分组，与文件、目标、计划等原有入口共用菜单；团队、技能和连接器选择复用 DSH 的 `popupSelect` 面板、搜索及键盘操作。从 `/` 建议选择技能后，同步到相同的能力选择与引用，重复选择不生成重复标签；引用删除、撤销和发送后的保留行为与“＋ → 技能”一致。已选能力参考 `tp-cowork`，作为原生编辑器内的轻量引用显示：技能使用紫色魔杖与名称，MCP 使用金色连接图标与名称，团队使用团队图标与名称，不带胶囊背景。点击引用或在引用后按退格即可移除；撤销恢复引用和选择，正文及其他引用保持完整。`conversation.input.selection` 仅呈现加载、提交及校验提示。未选择时不显示能力提示；历史空快照不参与能力校验，也不会拦截普通聊天。团队必需技能不可单独移除。`client-session/prompt-admission` 在原生命令仲裁和附件序列化之后，将完整 `SessionPromptRequest` 交给 `toolboxTasks.submit`；带能力选择的普通聊天按 requestId 保存不可变快照，下次发送前可继续增删技能和 MCP；删除全部标签会提交空快照，撤下此前能力。后续没有能力选择的消息沿用 DSH 原生发送流程，目录版本变化不会把历史空快照判为能力失效。团队任务受理后保留固定快照。团队按钮通过 `uiWorkspace.startSession` 的 `reuseBlank: false` 选项准备独立草稿，在 `onPrepared` 中绑定团队引用与能力：首行是可移除的团队引用，下方是可编辑提示词，个股研究提供对应模板。AI 创建技能也只填入提示。

能力选择目录的汇总版本跟随配置和可用性。重新打开会话、Host 重启或其他目录项变化时，若已选技能的版本与内容指纹、MCP 配置及团队版本均保持一致且可用（含升级前历史会话中记录的受管网关 MCP 小整数 `configRevision < 2^32` 兼容匹配），自动采用当前目录版本，可保留同一组能力继续发送；历史执行快照保持不变。恢复期间发送会等待能力选择读取完成，冷启动网关加载未完成时显示加载态并跳过编辑器引用覆写，避免将已选技能或连接器误判为失效或退化标签。已选技能内容或 MCP 真实端点/本地配置变化仍要求重新确认，禁用、移除、连接失败和不完整目录仍阻止提交；已固定团队任务的真实配置漂移会返回具体的 MCP/技能/团队变更提示。MCP 正常连接、释放、工具数及观测时间变化不会使选择过期；管理写操作继续使用完整目录的版本检查。

下游可以调用 Client 服务 `toolboxNavigation.open('teams' | 'skills' | 'mcp' | 'tpcoworkhub')`。T5/T6 的 UI 入口分别位于 `src/ui/tpcoworkhub/index.tsx`、`src/ui/teams/index.tsx`，接线说明见 `../../docs/toolbox/client-handoff.md`。

从「＋ → 连接器」选择 MCP 后，编辑器显示连接器名称，复制和发送时使用 `#MCP[服务ID "显示名"]`。例如，`#MCP[juyuan "全量-取数版"]` 对应当前消息工具列表里的 `mcp__juyuan__` 前缀。旧消息中的 `@显示名` 仍可显示为连接器标签。通过「＋ → 连接器」选中的 MCP 在首步即预挂载（零额外往返）；未通过 `/` 选中时，Host 在 `agent/pre-step` 注入 digest 去重的 `<available_mcps>` 目录并提供按需挂载工具 `use_mcp({ id })`，模型在同轮按需连接已启用且就绪的托管或自定义 MCP（同样应用聚源 32 核心工具裁剪）并在下一步调用其工具，与预选 MCP 幂等共存，回合 `idle`/销毁/登出/停用/配置变更时自动释放连接。

新会话的初始标题优先显示问题正文。首条消息只有连接器引用时，标题使用连接器显示名。

## Capability presentation and PDF

Built-in skills use localized names, concise descriptions, and local icons across the skill menu, Toolbox cards, and composer references. Search accepts display names, descriptions, and canonical names. Product tool icons are local SVGs; document and browser icons retain their Zcode Apache-2.0 notices. MCP connectors and expert teams use the same colored SVG tiles in cards, detail pages, selection menus, composer chips, and sent mentions. Artwork is keyed by stable catalog IDs (including distinct Juyuan, Caihui, Playwright, and stock-research icons); custom connectors and other teams receive category defaults. Names, selections, and invocation identities are preserved.

The skill menu, Toolbox cards, suggestions, and composer references display 电子表格 (`office-xlsx`), Word 文档 (`office-docx`), 演示文档 (`office-pptx`), and PDF (`office-pdf`) with local Zcode icons and concise localized descriptions. The four document skills appear first. Search accepts friendly names and canonical names; selection, clipboard text and invocation keep canonical skill identities. Assets retain their Apache-2.0 notices. Internal `dsh-office` helper subskills (`office`, `office-render`, `office-recalculate`, `office-export-pdf`) are filtered out of user-facing skill menus and inventories while remaining registered and model-invocable in the Host skill registry for background AI document workflows.

`office-pdf` bundles the reference project's dependency-free Chinese/English text PDF starter. It creates a new file, paginates, and includes Unicode text extraction metadata. Rich layout uses the existing Office skills and bundled LibreOffice conversion; OCR, form editing, merge and split require an available tool. The new canonical name avoids resurrecting retired `pdf` resources or replacing user-owned copies. It adds no startup downloads.
