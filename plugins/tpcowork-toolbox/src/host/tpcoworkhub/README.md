# TP Cowork Hub Host / Client 交接（TPCO-17）

本模块使用 tpcoworkhub 服务协议，接口统一以 `/tpcoworkapi` 开头：`POST /tpcoworkapi/users/login`、`POST /tpcoworkapi/convex/query`（`skills:listPublicPageV4`）、`GET /tpcoworkapi/skills/:id`、`GET /tpcoworkapi/convex/skill-version-download?versionId&name`（优先整包 ZIP 下载）、`GET /tpcoworkapi/skill-versions/files?versionId&path`（降级并发拉取与预览）和 `POST /tpcoworkapi/skills/publish`。没有复制 gateway、执行器或持久安装清单。

登录响应支持与内网一致的 `data.accessToken`、`data.tokenType: Bearer`、`data.userInfo`，同时兼容旧服务的 `data.token/data.user`。用户 ID 可以是字符串或数字，Host 统一转换为字符串；只将访问凭证和 `id/username/name` 写入凭证库，后续使用 `Authorization: Bearer <accessToken>`。刷新凭证和其余用户资料不会进入 Client 或账号事件。当前客户端到期后仍提示重新登录，不自动刷新。

## T7 接线

- 在同一个 toolbox Host 包内，先挂载 T2 skills/installer，再挂载 `src/host/tpcoworkhub/index.ts` 的 `applyTpcoworkHubModule(ctx, config)`。`inject` 是 `credentials`、`skills`、`profileContext`、`typert`、`toolboxInstaller`。优先直接组合源码，让 Host 共用 T2 的错误类及来源适配；本任务也验证了分别编译的模块能通过同一个 installer 安装。
- Host 注册自己的 `hostContribution`，并用 T2 `registerSource('tpcoworkhub', resolver)` 注册可释放来源。卸载会中止网络请求、等待清理并撤销来源；源码/资源不会写入其他任务或源工程。
- Hub 地址按构建环境确定，不写入用户 profile：`plugins/tpcowork-toolbox/hub-environments.json` 列出 `local`（`http://localhost:8080`）、`test`（`http://isptest.tpasset.com:54905`，内勤与外包共用）和 `production`（内勤 `https://isp.tpasset.com`、外包 `https://api.isp.tpasset.com`）。toolbox 构建读取 `TPCOWORK_HUB_ENV`，把对应地址编入 Host，并写出 `lib/hub.json`；`npm run dev` 等本地构建默认 `local`，安装包构建默认 `test`，工作流用 `hub_environment` 选择 `test` 或 `production`，`build-info.json` 和发布说明记录所用 Hub。旧版发行 patch 写入 profile 的 `endpoint` 会被忽略；单个 profile 需要临时指向其他 Hub 时设置 `tpcoworkhub.endpointOverride`（外包渠道可设置 `tpcoworkhub.outsourceEndpointOverride`）。不读取环境变量覆盖地址。地址不含凭证、query、fragment，允许 HTTPS，或 localhost / 回环 IP / 内网私有地址（10.x、172.16–31.x、192.168.x）的 HTTP；测试环境另精确允许 `http://isptest.tpasset.com:54905`，其他域名、子域名或端口的 HTTP 不受此例外影响。其余默认：`passwordEncoding: 'legacy'`、`requestTimeoutMs: 30000`、`pageSize: 30`、`maxCatalogItems: 10000`、`maxResponseBytes: 100663296`、`browserAuthTimeoutMs: 300000`。
- T7 在自己的 composition/schema 中组合此 Config，纳入原生 DSH credentials、skill、skill-filesystem、app-boot、schemastery 等现有 peers；最终 Host/Client build、exports、patch 和安装入口由 T7 持有。本任务提供独立 `tests/build-tpcoworkhub.mjs`，产物是 `lib/tpcoworkhub.js`、`lib/tpcoworkhub-remote.js`，不自行修改共享 package/build/patch。
- 已做必要的公共适配：`contracts/tpcoworkhub.ts` 增加可选取消信号和脱敏账户 state；`client/remote.ts` 复用 T5 codec 替换旧重复 descriptor；`ui/index.tsx` 原样转发 signal；`ui/locales.ts` 增加中英文反馈。只修改这些 TP Cowork Hub 接点，未改 MCP、teams 或任务提交契约。`tests/ui-components.spec.ts` 两个 TP Cowork Hub 断言相应检查新增 signal。
- Client 仍挂载原有 `managementContribution`，其中已包含 T5 descriptors；**不要再次挂载 tpcoworkhub remoteContribution**。所有 UI 经原有 Remote/slots 和 `toolbox/changed` 刷新，不增加轮询或通知通道。

## 认证与协议边界

桌面首页登录使用系统默认浏览器打开 tpcoworkhub `/tp-cowork/desktop/authorize`；`browserAuth()` 提供该地址与等待超时，local、test、production 都使用这一网页前缀。`hub-environments.json` 和 `endpointOverride` 继续填写不带网页路径的 Hub 地址。测试和生产网关接收 `/tpcoworkapi/tpcoworkapi/**`，转发到 Hub 的 `/tpcoworkapi/**`，本机回调路径为 `/callback`。网站复用已有登录态，未登录时跳转现有 `/tp-cowork/login` 并保留授权请求。用户明确确认后，网站将 `localStorage['tpcoworkhub.token']` 通过 JSON POST 交给桌面的临时 `127.0.0.1` 回调。桌面校验网站 Origin、Host、路径与每次新建的随机 state，再调用 `acceptBrowserSession()`。token 不进入授权链接、地址栏或应用渲染进程。

Host 使用该 token 请求 `users:me`，验证用户资料后才写入 `credentialKey('toolbox-tpcoworkhub', 'session')` 的 grant record，绑定 endpoint 并保存安全用户资料。无效的新 token 不覆盖已有登录。网站只有在 Host 确认保存后才显示成功。成功、失败、取消和超时均关闭本机回调监听；提交已开始时等待其完成，退出登录排在提交之后。

主页与技能商店使用同一份 grant；桌面重启后恢复账号，退出删除 record，保留系统浏览器的网站登录态。应用 Client 仅接收用户资料和认证状态，profile patch、日志和账号事件不携带 token。原有密码引用登录继续由 Host 使用 DSH `credentials.resolve()` 解析密码。401 会保存无 token 的 expired 状态，并用比较当前 token 的更新避免清除新登录。即使只读凭证无法清除，本 Host 仍拒绝继续使用已知失效 token。403 表示权限拒绝，不自动退出。

参考 GUI 虽使用字段名 `passwordHash`，其登录调用链没有散列，故默认 `legacy` 发送解析到的值；只有部署协议明确需要时使用 `sha256`。没有服务账号，不能声称已验证实际部署采用哪种编码。登录失败不回显服务正文或解析后的凭证。

目录首请求与参考相同，`args: {}`；明确返回 Convex `continueCursor/isDone` 时才按 `paginationOpts` 继续读取。技能可选元数据允许服务返回 `null`，列表版本优先读取 `latestVersion.version`；缺失 ID 或字段类型错误仍拒绝。Host 对完整已读结果搜索与分页，游标绑定查询、短期快照及五分钟有效期。超限/循环游标/不完整形状报错，不呈现成功的空目录；界面分别提示数据格式不兼容、网络失败与超时。实际部署若改变分页响应，需以服务协议调整适配，不能猜测成功。

已部署服务可能把 Java Long 序列化为字符串，Host 接受十进制数字字符串形式的文件 `size` 和发布 `fileCount`，其他形式仍拒绝。文件 `contentType` 在服务端可为空或超长，Host 截断至 200 字符或按 `application/octet-stream` 处理；`protocol` 错误的 `details.field` 只给出被拒绝的字段位置，不含远端值。

下载不再要求前端传递手算 `fingerprint`（`versionId` 与 `fingerprint` 均可选；详情页传入 `versionId` 时仍核对版本漂移并报 `package-changed`），且网络传输在 `SkillInstaller.serialize()` 写锁外执行：单次 `readDetail()` 核验会话与目标版本后，优先请求 `/tpcoworkapi/convex/skill-version-download` 并在内存使用 `archive.ts` 解压 ZIP（兼容 Java `ZipOutputStream` data descriptor）；当 ZIP 接口返回 404/405/非 ZIP 或解析异常时记录 `warn` 日志并自动降级为 6 路并发 `GET /tpcoworkapi/skill-versions/files`（对 5xx/网络错误/超时做 2 次指数退避重试 300ms/1000ms）。`readFile()` 仅要求 `path` 非空且可解码（显式 `encoding: 'base64'` 时校验 base64 合法性），若历史库 `size`/`sha256` 与实际字节存在差异仅记 `warn` 并采用实际字节。安装器落盘前仅执行一次最小安全底线检查（数量/字节上限、路径防穿越及 Windows 非法字符/设备保留名、NFC/大小写及前缀冲突），对 `SKILL.md` 做温和自动兼容规整（入口大小写规整、剥 UTF-8 BOM、修复分隔符/旧驼峰调用键/缺省 `name` 与 `description` 且完整保留正文）并基于最终落盘字节一次性计算指纹写入 `.toolbox-install.json`；不再拦截 Markdown 相对链接、非内置 `toolbox.json` 或无关 provider 的 `!catalog.complete`，同时保留内置/项目/运行时同名保护与 Windows `EPERM`/`EBUSY` 原子重命名重试（5 次退避）及回滚。全链路通过 `ctx.logger` 输出结构化脱敏诊断日志（使用不触发脱敏掩码的 `errCode`/`osCode` 字段名，绝不打印令牌与远端响应正文）。取消 install 使用 requestId 作为 operationId，等待 T2 清理；失败后重试使用新 requestId。

上传只发生在用户选择本地技能、检查资源并点击上传后。Host 从实际 DSH provider inventory 按 skillId 读取目录，不接受页面路径；保持全部脚本、模板、引用与二进制字节，不修改磁盘源文件。跳过安装 marker、VCS/依赖/缓存、凭证文件、个人画像/会话/日志和本地配置；排除后再次验证入口、声明资源与个人文件引用。正文出现私钥、令牌、明显秘密赋值或个人绝对路径会拒绝。扫描是规则检查，不能识别一切个人信息或压缩包内部秘密，用户资源确认仍必需。

multipart 字段沿用参考：slug/displayName/version/changelog/visibility/category/tags，以及保留相对路径的 files。slug 必须与 SKILL.md canonical name 一致，避免上传后名称不匹配。服务返回的 publish fingerprint 视为不透明值，不错误套用 T2 安装指纹算法；确认 fileCount/IDs 后只报告上传受理，不能据此声称已审核或公开。显式失败、拒绝、非 JSON、断网和超时分别处理。发送后的取消/不明结果提示先检查商店，不自动重发。上传 requestId 在本 Host 生命周期内重放同一结果/错误，输入不同拒绝；不承诺重启后或服务端幂等，`Idempotency-Key` 仅为附加请求提示。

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
