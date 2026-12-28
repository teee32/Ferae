# Ferae 的 Cloudflare 配置、大文件上传与隔离 PDF 阅读

[当前 2 GiB 固定样本验收](architecture/large-files.md)覆盖真实分片传输、重建应用、完整下载、分页、断点续建和权限检查。

当前服务支持最大 2 GiB 的分片原件。上传、解析与页面处理各有独立限制。部署请看[服务配置](deployment.md)与[隔离 PDF 服务](../deploy/pdf/README.md)，客户端接入请看[分片与续传](frontend/uploads.md)和[阅读与定位](frontend/reading.md)。Ferae 的 2 GiB 验收记录见 `docs/architecture/large-files.md`。

文中的旧浏览器、桌面安装包和首次代理验证对应 2026-11-12 的实现。原始界面和浏览器脚本保存在旧主线 `c1a9360752fca8a096d10a9dcf28b7240635b0e2`，可从[客户端交接](architecture/client-handoff.md)定位。

## 旧版审计发现与处理

| 优先级 / 类型 | 证据与影响 | 处理与验证 |
| --- | --- | --- |
| P1 / 已确认的部署兼容缺陷，已修复 | 原 `server/routes/library.ts` 只接收整文件 multipart，默认允许 256 MiB，超出 Cloudflare Free / Pro 的 100 MB 单请求限制；代理会在应用接收前返回 413。 | `server/uploads/`、`src/v2/uploads/` 新增持久分块协议，旧接口保留。真实 2 GiB 文件通过 100 MB 限制代理，恢复上传及下载摘要一致。 |
| P1 / 扩容所需能力，已实现 | 原生解析和浏览器 PDF 路径不能直接当作 2 GiB 文件的安全处理方案；单纯放大上传配置不能完成大 PDF 阅读与索引。 | `server/pdf/`、`deploy/pdf/`、`LargePdfReader.tsx` 提供隔离逐页处理；`server/research/input-limits.ts` 保留其他原生处理路径的输入限制。真实 256 页索引及浏览器验收通过。 |
| P1 / 实现复核中确认的权限竞争，已修复 | 权限预检查后等待数据库锁，可能在期间撤权后仍发布页面或索引。 | `server/pdf/render.ts`、`indexing.ts` 在发布事务内锁定并重新校验权限、修订和租约；6 项权限竞争与暂存清理回归通过。 |
| P2 / 实现复核中确认的恢复缺陷，已修复 | 合并后未提交时重试可能重复创建完整文件，超出按两份文件预约的临时预算；过期租约还需区分进程已死与仍活跃。 | `server/uploads/store.ts` 使用会话文件操作锁，校验并复用未发布原件，清理死尝试残留；10 项上传回归通过，包括 inode 和空间占用断言。 |
| P2 / 缓存防御缺口，已加固；未确认泄露 | 原文件已有 `private, no-cache`，但全 API、错误及 SSE 需一致策略；外部强制缓存规则仍可能覆盖源站意图。 | `server/http-cache.ts`、`deploy/Caddyfile*` 加固响应并提供 Bypass Cache 规则；权限、Range、HEAD、304 回归和 Caddy 校验通过。没有声称已经发生泄露或线上规则已经配置。 |
| P2 / 大文件可靠性，已修复 | 备份摘要读取整个文件，在大文件下占用与文件大小成比例的内存。 | `scripts/deploy-common.mjs` 改为流式 SHA-256；实际 2 GiB 摘要一致，峰值 RSS 约 110 MiB。 |

原工作区交付报告记录当时的浏览器和本地安装范围。当前服务升级流程见[数据库迁移](migration/database.md)和[备份恢复](migration/backup.md)。

## 部署和缓存

Cloudflare Free / Pro 的代理请求体通常上限为 100 MB，站点还可能配置更低的限制。SDK 根据 `GET /api/v1/uploads/capabilities` 的结果将文件分成独立请求，默认每块 8 MiB、最多同时上传两块，最后由服务端后台合并。HTTP `Transfer-Encoding: chunked` 仍属于单次请求，无法解除代理对整次请求的大小限制。

将下列域名替换为实际 API 域名，在 Cloudflare Cache Rule 中为整个专用域名设置 **Bypass cache**。

```text
(http.host eq "api.example.org")
```

如果 API 与独立前端共用域名，至少覆盖 `/api`、`/api/` 下所有路径、鉴权和状态端点。单独审核允许公开缓存的客户端资源。服务器的 `DATA_DIR/assets` 保存私有原件，禁止将其映射为静态资源。

把保护规则放在会冲突的缓存规则之后，检查 Cache Everything、Edge TTL、Cache Response Rules、旧 Page Rules 和 Worker Cache API。不要用强制缓存规则覆盖源站 `no-store`。如果该应用域名曾启用广泛缓存，在修正规则后清除其旧缓存。没有证据时，不应把防御缺口描述为已经发生数据泄露。

源站所有 API 默认 `Cache-Control: private, no-store`，同时发送 `CDN-Cache-Control: no-store` 和 `Cloudflare-CDN-Cache-Control: no-store`。原文件成功响应保留浏览器私有缓存及重新验证，即 `private, no-cache, no-transform`；每次 ETag/304、Range、HEAD 都先验证权限。SSE 显式发送私有 no-store/no-transform，Caddy 不压缩 API 响应。

官方依据：

- [Cloudflare 413 与请求体上限](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413/)
- [Cache Rules 的顺序和优先级](https://developers.cloudflare.com/cache/how-to/cache-rules/order/)
- [CDN-Cache-Control 与覆盖规则](https://developers.cloudflare.com/cache/concepts/cdn-cache-control/)

## 上传及恢复

`/api/v1/uploads` 会话协议包含能力查询、本人会话列表、创建、状态、分块 PUT、complete 和取消。客户端先增量计算 SHA-256，服务器分别验证块哈希及合并后整文件哈希。浏览器 SDK 可用模块 Worker 计算摘要，小文件或没有 Worker 的环境在调用处计算。8 MiB 分块采用原始二进制，普通 JSON 请求仍限制为 2 MiB。

默认整文件上限为 2,147,483,648 字节，每用户最多两个未完成上传，连续 24 小时无活动后过期。全局上传临时空间预算为 8 GiB，按分块和合并文件两份空间预约，并保留磁盘余量。可用设置由 capabilities 接口提供，不应在客户端猜测反代类型。

SDK 支持暂停和继续。需要在切换项目后保持传输的客户端，应在项目页面之外维护上传队列。刷新后可找回本人会话，需要重选同一文件并验证哈希。续传不需要持久化原件、模型密钥或登录令牌。

`POST /api/v1/uploads/{id}/complete` 提交后台合并后返回 202，已完成的会话返回 200。文档、不可变修订、解析任务和上传完成结果一次性事务发布。响应丢失后查询会话，不需要新建文档。新版本上传若遇到目标已更新，会报告冲突。账号停用或权限撤销后不可继续发布。

旧 multipart 接口保留，默认净文件上限 256 MiB；Caddy 请求上限留出 multipart 开销。旧客户端通过 Cloudflare 发送大单请求仍可能得到 413，应更新客户端。调整 `MAX_UPLOAD_BYTES` 不会自动扩大原生解析器预算。

## 大 PDF 隔离服务

在基础 Compose 中设置 `PDF_SERVICE_URL=http://pdf:8082` 并启用 `--profile pdf`。默认使用 `ferae-pdf:local`，Rust 选项见[配置对照](pdf-distributions.md)。升级已有部署时运行初始化脚本补齐独立 PDF 服务密钥，保留原有密钥；再按照部署文档重建应用及所需 profile。PDF 服务只连接应用专用内部网络，不发布宿主端口、不访问数据库、不挂载整个资料库、不获取 Docker socket。

默认容器限制为 2 CPU、2 GiB 内存、64 PID；每个 Poppler 子进程另由 `prlimit` 限制 1.5 GiB 地址空间并禁止 core dump。推荐主机至少 8 GiB 内存，原件存储之外留约 20 GiB 工作空间。普通 PDF（≤256 MiB）继续使用 PDF.js；更大的 PDF 使用 Poppler 逐页提取文字及渲染图像。主服务仅向内部服务流式传输需要的原件副本，校验大小和哈希；请求不经过 Cloudflare。

服务源文件缓存默认最多两个文件、合计 4 GiB，空闲 30 分钟清除。应用页面缓存默认 4 GiB，可重建且受权限保护。没有配置服务或资源不足时，原件仍可下载，不回退到主进程读取整个大 PDF。

大 PDF 的图片和文字使用同一套页面坐标。客户端按修订和页码请求页面，结合 [SDK 的阅读协议](../sdk/client/src/protocol/reader/)实现缩放、文本选择、高亮、书签和引用定位。文字作为文本节点显示，不注入 Poppler XML 或 HTML。旧浏览器按页码导航，仅预取相邻一页。

逐页索引先写暂存区，绑定修订、引擎和任务租约；完成后才替换正式索引。排队或运行中的任务在租约交接后可续跑，检索不读取半本索引。已失败、取消或成功任务的残留暂存每五分钟清理一次；已清理任务的显式重试从第一页开始。发布页面缓存和正式索引时，在同一事务内锁定并复核当前权限，不能在等待锁期间越过撤权。保留 10,000 页、100,000 块上限，并限制单页文字产物 8 MiB、整本文字产物 128 MiB。扫描页没有文字时如实提示 OCR；2 GiB 是原件容量上限，不代表无限页数、无限复杂度或所有 PDF 都能在固定资源内成功处理。

大 PDF 的视觉问答复用隔离服务产生的页面图片。普通 OCR、Docling、EPUB、Markdown、源码及 Office 转换仍检查各自输入、展开、输出限制；超过在线处理能力的原件可以保存和下载。不会因为上传容量增加而放宽解压或执行器保护。

## 数据与升级

迁移 012 增加上传会话与分块，迁移 013 增加 PDF 准备状态、私有缓存及索引暂存。旧迁移、已有原件和旧 SourceBlock 定位保持不变。新引擎的索引使用独立 parser version；不自动重建全部旧资料。

备份和恢复文件的 SHA-256 改为流式计算，避免大归档占满内存。PDF 服务密钥纳入备份；旧备份不含该密钥时可在恢复目标生成新值。原件、数据库和既有加密密钥仍是必要数据，PDF 服务中的临时副本不属于恢复必需内容。

当前服务在 Linux 部署，独立客户端通过版本化 API 接入。旧安装包的验证范围见[历史发行记录](pdf-distributions.md)。

## 历史验证记录

2026-11-12 在隔离测试数据库和 Linux 环境验证；没有访问或修改生产 Cloudflare 配置、数据库或原件。

| 检查 | 实际结果 |
| --- | --- |
| 2 GiB HTTP 上传与下载 | 256 个分块，最大单请求 8,388,608 字节，经限制单请求 100 MB 的测试代理传输；第 128 块后重建 Fastify 实例继续；完整下载 SHA-256 一致；仅 1 个修订和 1 个解析任务 |
| 崩溃恢复边界 | 定向测试模拟过期租约、完整文件已落盘但未提交；校验后复用原件，保留 inode，清理失效临时文件；活跃旧进程的文件锁阻止接管或清理 |
| 真实 PDF 服务 | 最终 Docker 镜像成功构建；256 页、2 GiB 的真实图像流 PDF 的元信息、首末页文字及 JPEG 均成功，不是仅填充 EOF 的小文件 |
| 真实浏览器大 PDF | 已验证首页和末页、进度、文字选择、高亮、引用回跳及刷新恢复；首次首页准备 23.444 秒，浏览器没有请求整个 2 GiB 原件；390px 下收起右侧面板后正文可见、页码控件可交互，页面错误为 0 |
| 真实大 PDF 全文索引 | 同一 2 GiB 文件的 256 页全部完成，生成 512 个 SourceBlock，页码和修订定位正确；已有源件缓存时耗时 10.03 秒，独立索引进程峰值 RSS 约 187.4 MiB |
| 内核子进程限制 | 验证 1.5 GiB 地址空间、core dump 禁止，以及超限内存分配被拒绝；同一限制下真实大 PDF 首末页处理成功 |
| 容器整体资源限制 | Compose 配置及镜像已验证；本环境 Docker 为 rootless without cgroups，不能证明容器整体 CPU／内存／PID 限制实际生效，需部署机验收 |
| 2 GiB 备份哈希 | 流式校验与已知 SHA-256 匹配，Node 进程峰值 RSS 约 110 MiB；备份/恢复流程另有模拟 Docker 回归，未执行生产恢复 |
| Caddy / Compose | 两份 Caddy 配置通过真实 Caddy 2.10 校验；Compose 全部 profile 配置有效 |
| 构建与静态检查 | `build:web`、`build:server`、`typecheck`、`lint`、`api:generate`、`git diff --check` 通过；Web 构建保留既有大分块提示，OpenAPI 为 107 个路径、142 个操作 |
| 自动化回归 | V2 最终覆盖 29 个测试文件、164 个用例，包含集中运行和必要的定向复验；旧版 18/18、本地启动 7/7 通过。浏览器集中运行 5/6 通过，修正上传测试定位后该项 1/1 通过，不宣称一次全绿 |

测试文件 SHA-256：`2d67a9f27f4105037e5d615c91b9f2b96ce703a9a8607ccebcf7ca678b588481`。上传用例里的实例重建不等同于真实断电；文件落盘/租约恢复由单独故障场景验证。

当前仓库保留[夹具生成器](../scripts/test-large-pdf.mjs)和[上传测试](../scripts/test-large-upload.mjs)。在已安装依赖的干净测试环境使用专用的回环 `*_test` PostgreSQL 数据库，确保可用空间足以同时存放 PDF、分片、合并文件及数据库。先按[数据库测试说明](backend-developer-guide.md)准备测试环境文件，再对[隔离服务验证](../deploy/pdf/README.md#大文件验证工具)中生成的整 2 GiB 夹具运行下列命令。

```sh
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx \
  scripts/test-large-upload.mjs work/pdf-verification/large.pdf
```

测试使用本地限制请求体的代理，不能验证线上 Cloudflare 规则。旧浏览器脚本 `scripts/test-large-pdf-reader.mjs` 只存在于前述历史主线。大文件、测试会话和秘密留在被 Git 忽略的 `work/` 中。

集中 V2 回归首次覆盖 28 个文件、156 个用例；其中两个旧 Docling 夹具把原件大小硬写成 1 字节，被新的完整性检查正确拒绝。修正夹具后分别复验通过。后续新增恢复和权限竞争回归另行定向验证。最初的浏览器上传用例匹配到隐藏工作区中的同名队列，已把选择范围收紧到唯一可见工作区，不改变产品架构或放宽内容断言。

## 现场验收与历史边界

| 优先级 | 下一步 | 验收标准 |
| --- | --- | --- |
| P1 / 上线验收 | 在目标域名应用并检查 Cloudflare Bypass Cache，执行真实代理上传与权限矩阵。 | 2 GiB 分块传输无 413；断网恢复不重复建修订；无权用户始终无法获得私人正文、图片、文字或 304。 |
| P1 / 部署验收 | 在具有 cgroups 的 Linux 部署机启用 `pdf` profile，并使用升级前备份的可丢弃副本验证[完整迁移链](migration/database.md)。 | 容器整体 CPU／内存／PID 限制生效；超时、OOM 和重启后主应用可用；旧资料、密钥、批注与新会话可恢复。 |
| P2 / 历史桌面包 | 此项属于旧版安装包交付，独立客户端需要自行完成目标平台验证。 | Windows/macOS 实机安装、启动、停止、升级和 Passkey 通过；明确本地大 PDF 处理服务的交付方式。旧包不代表本次代码已交付。 |
| P2 / 文献兼容性 | 扩展复杂、损坏、加密和扫描 PDF 的代表性语料。 | 旋转/裁剪页面的文字选区与图片对齐；失败可解释且不污染索引；扫描页按实际能力提示 OCR。 |

验收目标域名时，让有权用户、无权用户和匿名请求分别访问同一私人 URL。无权方不得获得正文或 304。重复请求的 `CF-Cache-Status` 可为 BYPASS/DYNAMIC，不应为 HIT/STALE/UPDATING。第一次 MISS 无法证明配置正确。同时验证 PDF Range、SSE 和独立前端的公开构建资源。
