# TP Cowork Hub Host / Client 交接（TPCO-17）

本模块使用 tpcoworkhub 服务协议，接口统一以 `/tpcoworkapi` 开头：`POST /tpcoworkapi/users/login`、`POST /tpcoworkapi/users/desktop-handoff-exchange`、`POST /tpcoworkapi/convex/query`（`skills:listPublicPageV4` / `users:me`）、`GET /tpcoworkapi/skills/:id`、`GET /tpcoworkapi/convex/skill-version-download?versionId&name`（优先整包 ZIP 下载）、`GET /tpcoworkapi/skill-versions/files?versionId&path`（降级并发拉取与预览）和 `POST /tpcoworkapi/skills/publish`。没有复制 gateway、执行器或持久安装清单。

登录响应支持与内网一致的 `data.accessToken`、`data.tokenType: Bearer`、`data.userInfo`，同时兼容旧服务的 `data.token/data.user`。用户 ID 可以是字符串或数字，Host 统一转换为字符串；只将访问凭证和 `id/username/name` 写入凭证库，后续使用 `Authorization: Bearer <accessToken>`。刷新凭证和其余用户资料不会进入 Client 或账号事件。当前客户端到期后仍提示重新登录，不自动刷新。

## T7 接线

- 在同一个 toolbox Host 包内，先挂载 T2 skills/installer，再挂载 `src/host/tpcoworkhub/index.ts` 的 `applyTpcoworkHubModule(ctx, config)`。`inject` 是 `credentials`、`skills`、`profileContext`、`typert`、`toolboxInstaller`。优先直接组合源码，让 Host 共用 T2 的错误类及来源适配；本任务也验证了分别编译的模块能通过同一个 installer 安装。
- Host 注册自己的 `hostContribution`，并用 T2 `registerSource('tpcoworkhub', resolver)` 注册可释放来源。卸载会中止网络请求、等待清理并撤销来源；源码/资源不会写入其他任务或源工程。
- Hub 地址按构建环境确定，不写入用户 profile：`plugins/tpcowork-toolbox/hub-environments.json` 列出 `local`（`http://localhost:8080`，无门户地址）、`test`（`http://isptest.tpasset.com:54905`，统一门户 `https://login.test.cntaiping.com`）和 `production`（统一 `https://isp.tpasset.com`，统一门户 `https://isp.tpasset.com/dlt-cowork/dlt/sso/handler`）。toolbox 构建读取 `TPCOWORK_HUB_ENV`，把对应 Hub 地址与可选统一门户地址编入 Host，并写出 `lib/hub.json`；`npm run dev` 等本地构建默认 `local`，安装包构建默认 `test`，工作流用 `hub_environment` 选择 `test` 或 `production`，`build-info.json` 和发布说明记录所用 Hub。旧版 profile 残留的 `endpoint` 或历史渠道覆盖字段会被静默忽略；单个 profile 需要临时指向其他 Hub 时设置 `tpcoworkhub.endpointOverride`，覆盖指向自定义或本地 Hub 时自动回退本机回调模式，不跳转测试/生产统一门户。不读取环境变量覆盖地址。Hub 地址不含凭证、query、fragment，允许 HTTPS，或 localhost / 回环 IP / 内网私有地址（10.x、172.16–31.x、192.168.x）的 HTTP，测试环境另精确允许 `http://isptest.tpasset.com:54905`；统一门户地址单独受 `allowedSsoPortalUrl` 严格白名单约束，仅允许 `https://login.test.cntaiping.com` 与 `https://isp.tpasset.com/dlt-cowork/dlt/sso/handler`。其余默认：`passwordEncoding: 'legacy'`、`requestTimeoutMs: 30000`、`pageSize: 30`、`maxCatalogItems: 10000`、`maxResponseBytes: 100663296`、`browserAuthTimeoutMs: 300000`。
- T7 在自己的 composition/schema 中组合此 Config，纳入原生 DSH credentials、skill、skill-filesystem、app-boot、schemastery 等现有 peers；最终 Host/Client build、exports、patch 和安装入口由 T7 持有。本任务提供独立 `tests/build-tpcoworkhub.mjs`，产物是 `lib/tpcoworkhub.js`、`lib/tpcoworkhub-remote.js`，不自行修改共享 package/build/patch。
- 已做必要的公共适配：`contracts/tpcoworkhub.ts` 增加可选取消信号和脱敏账户 state；`client/remote.ts` 复用 T5 codec 替换旧重复 descriptor；`ui/index.tsx` 原样转发 signal；`ui/locales.ts` 增加中英文反馈。只修改这些 TP Cowork Hub 接点，未改 MCP、teams 或任务提交契约。`tests/ui-components.spec.ts` 两个 TP Cowork Hub 断言相应检查新增 signal。
- Client 仍挂载原有 `managementContribution`，其中已包含 T5 descriptors；**不要再次挂载 tpcoworkhub remoteContribution**。所有 UI 经原有 Remote/slots 和 `toolbox/changed` 刷新，不增加轮询或通知通道。

## 认证与协议边界

桌面登录按环境采用两种模式，均通过 `browserAuth()` 返回 `{ loginUrl, timeoutMs, mode }`：

1. **测试与生产环境（`mode: 'protocol'`，统一门户直跳 + 30 秒一次性短码协议登录）**：
   - `browserAuth()` 返回白名单内的统一门户地址（测试 `https://login.test.cntaiping.com`，生产 `https://isp.tpasset.com/dlt-cowork/dlt/sso/handler`）与 `mode: 'protocol'`。桌面原生插件 `DesktopTpcoworkHub.start()` 不启动 `127.0.0.1` 临时 HTTP 服务，也不拼接 `redirect_uri` / `state`，直接调用系统浏览器打开门户并进入等待状态（支持取消与超时）。
   - 用户在门户完成 SSO 并点击 TP Cowork 后，SkillHub 下发 30 秒一次性 base64url 短码并通过 `dsh://auth?code=...` 唤起客户端。桌面壳调用 `DesktopTpcoworkHub.handleProtocolAuth(code)`：校验短码格式（`/^[A-Za-z0-9_-]{32,128}$/`），无论当前处于等待登录、未点登录直接冷/热启动、或已登录换号均会受理；若有等待中的 `start()` 会接管并清理超时计时器，随后调用 Host `acceptHandoffCode({ code })`。
   - Host `acceptHandoffCode({ code })` 向当前 `loginEndpoint()` 发起无 `Authorization` 头的 `POST /tpcoworkapi/users/desktop-handoff-exchange`（测试/生产经网关自动加前缀 `/tpcoworkapi/tpcoworkapi/users/desktop-handoff-exchange`），Body 为 `{ "code": "<code >" }`，兼容解析 `body.data?.accessToken ?? body.accessToken`；拿到 `accessToken` 后与 `acceptBrowserSession()` 共用完整校验与落库链路（`users:me` 校验 → 写入加密凭证库 → 清除 `rejected` → 触发切号清理与模型/MCP/技能鉴权同步）。所有日志与错误序列化均对 `code` 与 `accessToken` 脱敏。
   - 若短码过期或复用导致兑换失败：原本已登录时保留现有 `signed_in` 会话不被冲掉；原本未登录或等待中时退出等待并发布可重试的错误状态。Windows 安装包（NSIS `installer.nsh`）注册 `Software\Classes\dsh\shell\open\command` 传递 `"%1"`，Linux（含麒麟 Linux）`.desktop` 注册 `MimeType=x-scheme-handler/dsh;` 且 `Exec=` 传递 `%U`。
2. **账号密码模式与本地开发/自定义覆盖（`mode: 'loopback'`）**：
   - 当登录页主动通过 `selectLoginAuthMode({ mode: 'loopback' })` 切换至账号密码登录，或处于 `local` 环境 / 通过 `endpointOverride` 指向自定义或本地地址时，`browserAuth()` 返回 `<hub>/tp-cowork/desktop/authorize`（测试 `http://isptest.tpasset.com:54905/tp-cowork/desktop/authorize`、生产 `https://isp.tpasset.com/tp-cowork/desktop/authorize`、本地 `http://localhost:8080/tp-cowork/desktop/authorize`）与 `mode: 'loopback'`。桌面打开系统浏览器并启动临时 `127.0.0.1` 回调服务（`/callback`），校验网站 Origin、Host、路径与随机 `state`，再调用 `acceptBrowserSession()`。token 不进入授权链接、地址栏或应用渲染进程。登录成功或退出登录后 Host 自动将登录模式复位回默认 `protocol`。

Host 使用验证通过的 token 请求 `users:me`，验证用户资料后才写入 `credentialKey('toolbox-tpcoworkhub', 'session')` 的 grant record，绑定 endpoint 并保存安全用户资料。无效的新 token 或失效短码不覆盖已有登录。成功、失败、取消和超时均清理等待态与计时器/回调监听；提交已开始时等待其完成，退出登录排在提交之后。

主页与技能商店使用同一份 grant；桌面重启后恢复账号，退出删除 record，保留系统浏览器的网站登录态。应用 Client 仅接收用户资料和认证状态，profile patch、日志和账号事件不携带 token。原有密码引用登录继续由 Host 使用 DSH `credentials.resolve()` 解析密码。401 会保存无 token 的 expired 状态，并用比较当前 token 的更新避免清除新登录。即使只读凭证无法清除，本 Host 仍拒绝继续使用已知失效 token。403 表示权限拒绝，不自动退出。

参考 GUI 虽使用字段名 `passwordHash`，其登录调用链没有散列，故默认 `legacy` 发送解析到的值；只有部署协议明确需要时使用 `sha256`。没有服务账号，不能声称已验证实际部署采用哪种编码。登录失败不回显服务正文或解析后的凭证。

目录首请求与参考相同，`args: {}`；明确返回 Convex `continueCursor/isDone` 时才按 `paginationOpts` 继续读取。技能可选元数据允许服务返回 `null`，列表版本优先读取 `latestVersion.version`；缺失 ID 或字段类型错误仍拒绝。Host 对完整已读结果搜索与分页，游标绑定查询、短期快照及五分钟有效期。超限/循环游标/不完整形状报错，不呈现成功的空目录；界面分别提示数据格式不兼容、网络失败与超时。实际部署若改变分页响应，需以服务协议调整适配，不能猜测成功。

已部署服务可能把 Java Long 序列化为字符串，Host 接受十进制数字字符串形式的文件 `size` 和发布 `fileCount`，其他形式仍拒绝。文件 `contentType` 在服务端可为空或超长，Host 截断至 200 字符或按 `application/octet-stream` 处理；`protocol` 错误的 `details.field` 只给出被拒绝的字段位置，不含远端值。

下载不再要求前端传递手算 `fingerprint`（`versionId` 与 `fingerprint` 均可选；详情页传入 `versionId` 时仍核对版本漂移并报 `package-changed`），且网络传输在 `SkillInstaller.serialize()` 写锁外执行：单次 `readDetail()` 核验会话与目标版本后，优先请求 `/tpcoworkapi/convex/skill-version-download` 并在内存使用 `archive.ts` 解压 ZIP（兼容 Java `ZipOutputStream` data descriptor）；当 ZIP 接口返回 404/405/非 ZIP 或解析异常时记录 `warn` 日志并自动降级为 6 路并发 `GET /tpcoworkapi/skill-versions/files`（对 5xx/网络错误/超时做 2 次指数退避重试 300ms/1000ms）。`readFile()` 仅要求 `path` 非空且可解码（显式 `encoding: 'base64'` 时校验 base64 合法性），若历史库 `size`/`sha256` 与实际字节存在差异仅记 `warn` 并采用实际字节。安装器落盘前仅执行一次最小安全底线检查（数量/字节上限、路径防穿越及 Windows 非法字符/设备保留名、NFC/大小写及前缀冲突），对 `SKILL.md` 做温和自动兼容规整（入口大小写规整、剥 UTF-8 BOM、修复分隔符/旧驼峰调用键/缺省 `name` 与 `description` 且完整保留正文）并基于最终落盘字节一次性计算指纹写入 `.toolbox-install.json`；不再拦截 Markdown 相对链接、非内置 `toolbox.json` 或无关 provider 的 `!catalog.complete`，同时保留内置/项目/运行时同名保护与 Windows `EPERM`/`EBUSY` 原子重命名重试（5 次退避）及回滚。全链路通过 `ctx.logger` 输出结构化脱敏诊断日志（使用不触发脱敏掩码的 `errCode`/`osCode` 字段名，绝不打印令牌与远端响应正文）。取消 install 使用 requestId 作为 operationId，等待 T2 清理；失败后重试使用新 requestId。

上传只发生在用户选择本地技能、检查资源并点击上传后。Host 从实际 DSH provider inventory 按 skillId 读取目录，不接受页面路径；保持全部脚本、模板、引用与二进制字节，不修改磁盘源文件。跳过安装 marker、VCS/依赖/缓存、凭证文件、个人画像/会话/日志和本地配置；排除后再次验证入口、声明资源与个人文件引用。正文出现私钥、令牌、明显秘密赋值或个人绝对路径会拒绝。扫描是规则检查，不能识别一切个人信息或压缩包内部秘密，用户资源确认仍必需。

multipart 字段沿用参考：slug/displayName/version/changelog/visibility/category/tags，以及保留相对路径的 files。slug 必须与 SKILL.md canonical name 一致，避免上传后名称不匹配。服务返回的 publish fingerprint 视为不透明值，不错误套用 T2 安装指纹算法；确认 fileCount/IDs 后只报告上传受理，不能据此声称已审核或公开。显式失败、拒绝、非 JSON、断网和超时分别处理。发送后的取消/不明结果提示先检查商店，不自动重发。上传 requestId 在本 Host 生命周期内重放同一结果/错误，输入不同拒绝；不承诺重启后或服务端幂等，`Idempotency-Key` 仅为附加请求提示。

## 客户端在线更新

Host 侧更新状态机位于 `src/host/tpcoworkhub/updater.ts`（配合 `semver.ts` 与 `update-paths.ts`），复用已登录用户的 `hubApiUrl` 与 `Authorization: Bearer <token>` 请求 SkillHub 发布接口：

- **心跳驱动检查与老服务端兜底**：在线更新检查唯一自动触发源为 `PresenceController` 的 60 秒在线心跳（`POST /tpcoworkapi/client/heartbeat`，登录即发第 1 次，之后约每 60 秒 1 次）回传的 `updateSignal`（`{ hasUpdate, version, forceUpdate, isGray }`）：`updateSignal === null` 静默忽略；`updateSignal.hasUpdate === false` 在 `available`/`ready`/`error` 态立即重置为 `idle`（不中断下载/校验/安装，且不误清本机已持久化的预告记录）；仅当 `updateSignal.hasUpdate === true` 且命中版本变化、灰度状态变化、`forceUpdate` 资格变化或入口边界待强更时才请求 `GET /tpcoworkapi/client-releases/check?platform=<windows|linux|macos>&arch=<x64|arm64>&currentVersion=<appVersion>`（无变化时 0 额外请求），并在本地按 SemVer（含 `-rc.N`）复核 `release.version > currentVersion`。若老版 SkillHub 响应完全缺失 `updateSignal` 键，仅在当前会话首次心跳静默回退检查一次。用户仍可通过账号菜单「检查更新」手动触发（`manual: true`，已是最新版时返回 `upToDateNotice: true`）。登出、切号或收到 `401` 时立即中止下载并重置状态。
- **节奏 A（温和预告 → 下次/隔天/重登居中自动更新）**：首次达到 `forceUpdate: true` 且非灰度包（`release.isGray !== true`）时先放行工作台，保持 `forceUpdate: false, pendingForceOnNextOpen: true` 并在右下角显示温和预告卡片；仅当 UI 确认客户端窗口前台可见且渲染出预告卡片后调用 `acknowledgeForceUpdateWarning`，将当前旧版本 `warnedCurrentVersion`、`warnedAt`、`warnedDate` 原子落盘到与 `pending-updates/` 同级的 `client-update-warning.json`（`0600`），并在内存中标记同进程当日已预告（`warnedInCurrentRunDay`），确保同日同进程内后续心跳或手动检查不突然锁屏。当客户端重新打开（新进程）、退出/401/切号重登或一直开启跨过自然日（`entryBoundary === true`），若命中同一旧版本的持久化预告记录且服务端仍确认 `forceUpdate: true` 非灰度包，则立即激活 `forceUpdate: true`，拒绝 `dismissUpdate()` 与 `cancelUpdateDownload()`，自动断点续传下载或 0 秒复用已校验安装包进入居中更新弹窗。升级到新版（`currentVersion !== warnedCurrentVersion`）或正式版确认 `forceUpdate: false` 时自动清理 `client-update-warning.json`；灰度包永不激活强更也不写/删正式版预告记录；读取或写入损坏/异常均降级处理不阻断更新。
- **断点续传与校验**：安装包落盘在用户受控目录 `pending-updates/`，文件名为安全清洗后的 `<release.id>-<fileName>`，下载期间写入 `.part` 临时文件并自动携带 `Range: bytes=<offset>-` 续传 `206 Partial Content`（对 `200`/`416` 自动清空重下），约每 200ms 经专用 `toolboxTpcoworkHub/watchUpdateState` 流推送进度（不触发 `toolbox/changed` 账号刷新）。下载完成后流式计算 SHA-256 并与 `release.sha256` 逐字节比对：通过后原子重命名去掉 `.part` 并清理同目录旧安装包进入 `ready`；不匹配则立即删除损坏文件并进入 `error`。若本地已存在目标版本且 SHA-256 校验通过的正式安装包，检查时清理其余过期包、记录 `update.download.reused` 日志（含 `currentVersion`、`releaseVersion`、`releaseId`、`forceUpdate`）并直接进入 `ready` 免重复下载。`pending-updates/` 通过 `cleanupPendingInstallers()` 执行安全幂等清理（仅处理目录内一级常规文件或符号链接的 `.exe`/`.deb`/`.dmg`/`.part`，拒绝目录与越界路径；`downloading`/`verifying`/`installing` 期间跳过）：在 `syncSession` 切入有效会话（后台异步）与心跳 `handleNoUpdateSignal()` 时仅清理文件名版本号 `<= currentVersion` 的残留旧包（保留严格更新的包，兼容 10 分钟分批放行窗口）；在 `checkForUpdates()` 明确返回无更新时清空全部残留安装包；清理有删除时记录 `update.pending.cleaned` 日志。诊断快照 `diagnosticSnapshot()` 同时暴露脱敏后的 `deviceId`、`appVersion`、`platform` 与 `arch`。
- **请求单号与服务端错误摘要联动（`request-trace.ts`）**：所有发往 SkillHub 的请求（统一 `request()`、`downloadZip()`、`ClientUpdateManager`、Skill Auth 转发/Relay 目标为 Hub）若调用方未提供 `X-Request-Id`，均自动生成并附带 `X-Request-Id`（UUID v4）；收到响应后优先回读响应头 `X-Request-Id`（其次 `X-Trace-Id`，再次错误 JSON 中的 `requestId`，否则回退客户端 `clientReqId`）。对 `401`、`!response.ok` 与业务 envelope 错误，有界读取至多 `4 KiB` 响应体并仅提取 JSON 白名单字段（`code`/`error`/`message`/`traceId`/`requestId`），经脱敏与截断（`<= 160` 字符）后写入诊断日志（同时填充顶层 `requestId` 与单行 `msg` 内的 `requestId=<id>`，复用 `tpcowork-diagnostics` 的 `TOP_ERROR_REQ_ID` 聚合与 `topErrors[].requestId`），绝不将原始远端响应体或凭证写入抛给 UI 的 `TpcoworkHubError`。
- **原生安全安装拉起**：渲染进程仅传入版本号调用 `window.dshDesktop.tpcoworkHub.installUpdate(version)`，绝不传递本地路径。桌面主进程桥接 `native/tpcoworkhub-desktop.ts` 调用 Host 的 owner-only RPC `preparedUpdate({ version })` 取回安装包路径后，再次独立校验 `realpath` 位于 `pending-updates/` 内、拒绝符号链接逃逸与跨平台扩展名（`win32` 仅 `.exe`、`linux` 仅 `.deb`、`darwin` 仅 `.dmg`），再次流式复核 SHA-256 并记录 `update.install.verified`。随后按平台采用原生方式执行安装：Windows 彻底移除隐藏 PowerShell 静默升级路径，确认 `oneClick: false` 向导包仅在进入安装 Section 时检查运行中进程（`.onInit` 不拦截），改为先调用桌面壳注入的 `options.openInstaller(realPath)`（底层 `shell.openPath` / Win32 `ShellExecuteExW`，可见安装向导且原生支持 UAC），仅当返回空字符串 `''` 时记录 `update.install.launched`（`mode: 'visible-installer'`）并无参调用 `options.quitAndLaunchUpdater()` 干净退出（若返回 `false` 或抛错则如实记录 `update.install.quit_skipped` / `update.install.quit_failed` 并返回 `revealed`）；若 `openInstaller` 失败或抛错，绝不退出 TP Cowork，记录 `update.install.open_failed` 后降级调用 `options.revealInstaller(realPath)`（若仍失败返回 `{ ok: false, error: 'launch-failed' }`）；若旧版桌面壳未注入 `openInstaller` 则直接降级 `revealInstaller`（`scripts/desktop-branding.mjs` 同时为 NSIS `customFinishPage` 加固完成页自启：优先 `"$INSTDIR\${APP_EXECUTABLE_FILENAME}"`、校验 `StdUtils.ExecShellAsUser` 返回值并在失败时回退，同时保留 `/S --updated` 静默自启兼容）。麒麟 Linux 优先通过 `pkexec` + `dpkg`/`apt-get` 图形提权覆盖安装并以非 root 用户拉起新版（`quitAndLaunchUpdater` 返回 `false` 时记录 `update.install.quit_skipped`），若无 `pkexec` 或提权拉起失败则不退出客户端，优先以 `shell: false` detached 拉起 `xdg-open <realPath>` 或 `gio open <realPath>` 直接打开系统默认 `.deb` 安装器，仅在两者均不可用或启动失败时再降级调 `options.revealInstaller(installerPath)` 打开文件夹（统一返回兼容协议的 `{ ok: true, mode: 'revealed', installerPath }`）。macOS 若注入了 `options.openInstaller` 则直接打开已校验的 `.dmg`（不退出客户端），失败或未注入时降级 `revealInstaller`。

## 验证

在本任务隔离 worktree 安装依赖（独立 store、copy），运行原生构建与 Host 构建后：

```sh
node scripts/check-worktree.mjs
node plugins/tpcowork-toolbox/build.mjs --typecheck
node plugins/tpcowork-toolbox/build.mjs
node plugins/tpcowork-toolbox/tests/build-skills.mjs
node plugins/tpcowork-toolbox/tests/build-tpcoworkhub.mjs
node deepseek-harness/node_modules/vitest/vitest.mjs run --config plugins/tpcowork-toolbox/vitest.config.ts
node plugins/tpcowork-toolbox/tests/artifact-smoke.mjs
node plugins/tpcowork-toolbox/tests/tpcoworkhub-artifact-smoke.mjs
node plugins/tpcowork-toolbox/tests/tpcoworkhub-browser-smoke.mjs
```

本地 HTTP fixture + 原生凭证文件 + 真实 Loader/profile/installer/Gateway 验证登录→目录→详情→完整资源安装→原生 cold-session `/name` catalog/skill loader；包括重启恢复、失效重登、只读凭证、权限拒绝、重名更新/用户修改保护、下载取消/超时/重试、错误正文脱敏、秘密/个人文件/符号链接拦截、multipart 资源保留和上传幂等/不明结果。UI 测试验证重登、确认上传、实际取消信号、等待清理和错误反馈；compiled smoke 验证独立产物和卸载。

网站认证 smoke 使用独立 Chrome、真实 Electron、已编译桌面认证模块、tpcoworkhub 实际 Vue 构建与本地 API fixture，验证首次密码登录、已有登录态确认、桌面重启恢复、共享退出、无效 token 和网站取消。桌面只创建应用主窗口，状态事件不携带 token。运行前需先构建桌面 Host TypeScript 与 tpcoworkhub Web；`DSH_TPCOWORKHUB_WEB_DIST` 可指定网站产物目录（指向真实 tpcoworkhub 网站构建，非本模块命名），默认使用相邻 `skillhub/web/dist`；测试使用临时 Chrome profile，`DSH_TPCOWORKHUB_BROWSER_CHANNEL` 默认 `chrome`。

真实部署账号、公共商店上传、完整 GUI/Web 端到端尚未验证；所有发布测试都只访问隔离本地服务。T7 接线和 T8 整体联调仍须验证最终安装包中的完整链路。
