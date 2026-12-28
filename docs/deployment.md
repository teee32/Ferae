# 在 Linux 上部署 Ferae

Ferae 可以独立运行在 localhost、局域网或自有服务器。基本部署使用 Fastify、PostgreSQL 17 和 pgvector，不需要官方账号、域名、前端构建或模型密钥。以下命令以仓库根目录、Linux x64、Git、Node.js 24、Docker Engine 和 Compose v2 为例。首次构建需要取得容器和锁文件列出的依赖。服务器无需长期访问软件仓库。限制运行时出站连接时请同时考虑证书更新、远程工具和已启用的模型端点。

**已有用户数据时，先看[升级](#升级与选区阅读验收)、[数据库兼容](migration/database.md)及[备份恢复](migration/backup.md)。** 全新环境由初始化脚本写入项目名、库名和角色 `ferae`。原部署继续使用原 Compose 项目名和原卷。只有原配置缺少新字段时才沿用 `vibe-reading` 和数据库角色 `vibe`。不要用新示例覆盖原 `.env`。若原来用 `-p`，后续所有命令设置相同的 `COMPOSE_PROJECT_NAME`。切勿用 `down --volumes` 升级。

| 场景 | 建议入口 | 负责 TLS 的进程 |
| --- | --- | --- |
| 开发与自动化 | [一次性沙盒](#1-后端开发环境) | 仅本机 localhost 允许 HTTP |
| 纯 API 服务 | [基础 Compose](#2-独立运行后端) | Caddy 或自有反向代理 |
| 正式应用 | [同源入口](#3-把独立前端和-api-放在同一个站点) | 一个代理处理静态目录和 API |
| 客户端分开开发 | [同站的两个 origin](#4-在两个开发地址联调) | 两端同协议并遵守同一 RP ID |
| 受控管理站 | [独立部署客户端](#5-可选的管理页面) | 同源或获准的同站 HTTPS |
| 后台作业与 Linux | [独立 Worker](#6-拆分-worker-和执行环境) | 仅 API 入口对外 |

## 1. 后端开发环境

```sh
npm ci
npm run sandbox
```

进程创建专用 PostgreSQL、文件目录和随机凭据。用 `curl -fsS http://localhost:4333/health` 检查。首次注册文件的位置见终端。Ctrl+C 关闭并销毁沙盒。在自己的开发库上调试、设置断点和重启见[后端开发指南](backend-developer-guide.md)。需要试用浏览器时按[快速上手](frontend/quick-start.md)增加独立示例和回环模型夹具。禁止将测试会话或夹具放入正式部署。

## 2. 独立运行后端

以全新检出为例。生产服务器可以只部署后端。初始化脚本只补齐缺失的文件，不覆盖既有 `.env` 或轮换密钥。在已有实例运行前先确认工作目录、卷、已有密钥和原公开地址。

```sh
git clone https://github.com/1GggG1/Ferae.git ferae
cd ferae
test -z "$(git status --porcelain)" || exit 1
export FERAE_REVISION="$(git rev-parse HEAD)"
node scripts/init-deploy.mjs --origin http://localhost:3000
docker compose config --quiet
docker compose up -d --build --wait
curl -fsS http://localhost:3000/health
curl -fsS http://localhost:3000/api/v1/system/capabilities
docker compose exec -T app cat /app/dist-server/release.json
```

`app` 仅发布 `127.0.0.1:3000`。`db` 不发布端口。`/health` 会检查数据库。`/api/v1/system/status` 说明是否已初始化，`/api/v1/system/capabilities` 提供 API 版本及可用能力。主服务的未知 API 和页面返回 JSON 404（`NOT_FOUND`）。不需要在服务器复制网页。登录后可读 `/api/v1/openapi.json`。`/` 不适合作健康检查。

在可信客户端的注册界面输入本机 `deploy/secrets/bootstrap_token` 中的一次性凭据并用 Passkey 注册首个 owner。之后用邀请注册。服务管理员能签发成员恢复令牌。如果仅存的 owner 无法登录，可在受保护的终端运行 `docker compose exec app node dist-server/recover-owner.js --confirm`。多个 owner 时加 `--user-id UUID`。令牌只私下交给本人。完成恢复后旧 Passkey、会话与执行授权会撤销。旧保险箱仍需原来的解锁方式。页面接入见[认证协议](frontend/authentication.md)。

### 正式 HTTPS 或局域网地址

新部署在初始化时改用实际的公开地址，例如 `node scripts/init-deploy.mjs --origin https://api.example.org`。示例域名只用于说明。要使用内置 Caddy，准备可解析到主机的地址和证书签发所需条件，按需开放 TCP 80、443 和 UDP 443，然后执行下列命令。

```sh
export FERAE_REVISION="$(git rev-parse HEAD)"
docker compose --profile https up -d --build --wait
docker compose --profile https ps
```

- `PUBLIC_ORIGIN` 是浏览器访问 API 的精确来源，包含协议、主机、非默认端口，无尾斜线。`PUBLIC_HOSTNAME` 给 Caddy 使用。`HTTPS_PORT` 对应公开端口，`APP_PORT` 只对应回环代理端口。新实例使用公开 HTTPS 端口 3000 时脚本将回环端口改为 3001。自备代理在 80 上终止 HTTPS 时不要启用内置 `https` profile，该 profile 需要 80 处理 HTTP。`HTTPS_BIND` 可限制到指定网卡。`WEBAUTHN_RP_ID` 通常设为该主机名，无协议和端口。Passkey 已绑定的 RP ID 不会随产品更名变化。
- 局域网选用受控 DNS 主机名和可信 HTTPS。可将 `.env` 中 `CADDY_CONFIG` 改成 `./deploy/Caddyfile.internal`，保管好 `caddy_data`，将该实例内部 CA 的**公开根证书**通过可信方式安装到各客户端。不要分发私钥或关闭证书验证。普通 LAN IP 的 HTTP 无法满足 Passkey 条件。
- 已有代理时省略 `--profile https`，转发到宿主 `127.0.0.1:3000`。HTTPS 在入口终结。保留原 Host、Origin、Cookie、Set-Cookie、CSRF、幂等键、Range、Last-Event-ID 和文件响应头。转发 OPTIONS，关闭事件流缓冲，允许长请求。私密响应不得在 CDN 缓存。单请求上限需容纳分片和允许的 multipart，详见[大文件代理说明](cloudflare-large-files.md)。
- 应用默认按对端地址合计限流，默认 `RATE_LIMIT_PER_MINUTE=600`。只有能确保客户端无法直连应用时才把可信代理的具体地址或网段填到 `TRUST_PROXY`。代理需要清除外来伪造的转发头。收到 429 后按 `Retry-After` 退避。

## 3. 把独立前端和 API 放在同一个站点

推荐令浏览器访问 `https://app.example.org`，后端 `PUBLIC_ORIGIN` 同为该地址，`WEBAUTHN_RP_ID=app.example.org`。保留默认的空跨源列表。前端构建产物在后端检出之外，独立发布。先准备只含可公开文件、入口 `index.html` 和脚本的目录。[独立站点覆盖文件](../deploy/compose.client.yaml)仅向 Caddy 只读挂载该目录和同源配置，默认宿主路径为 `/srv/ferae-client/public`。目录必须预先存在，不能指向检出根目录。

```sh
export FERAE_CLIENT_ROOT=/srv/ferae-client/public
export FERAE_COMPOSE_OVERRIDE_FILE="$PWD/deploy/compose.client.yaml"
docker compose -f compose.yaml -f "$FERAE_COMPOSE_OVERRIDE_FILE" --profile https config --quiet
docker compose -f compose.yaml -f "$FERAE_COMPOSE_OVERRIDE_FILE" --profile https up -d --build --wait
```

[同源配置](../deploy/Caddyfile.client)将 `/api`、`/api/*` 和 `/health` 交给应用，独立页面处理浏览器导航。核对入口、页面深链接、真实 404、分片、Range 和 SSE。SDK 使用 `createFeraeClient()`。自托管脚本和哈希 Worker，按[页面及 Worker CSP](frontend/sdk.md#页面和-worker-的-csp)核对两个响应。不要把私钥、源码配置、备份或 `.env` 放入静态目录。外部 Caddy 可使用相同文件并设置 `FERAE_UPSTREAM=127.0.0.1:3000`、`FERAE_CLIENT_ROOT` 和 `PUBLIC_HOSTNAME`。

## 4. 在两个开发地址联调

使用第 1 节沙盒时，API 为 `http://localhost:4333`，应用为 `http://localhost:4334`。若用第 2 节独立 Compose，保留 `PUBLIC_ORIGIN=http://localhost:3000` 和 `WEBAUTHN_RP_ID=localhost`，在 `.env` 加入以下设置并执行 `docker compose up -d --wait app`。

```dotenv
FERAE_CLIENT_ORIGINS=http://localhost:4334
FERAE_DEFAULT_CLIENT_ORIGIN=http://localhost:4334
```

客户端用 `createFeraeClient({ baseUrl: 'http://localhost:3000', credentials: 'include' })`。生产同站分源可用 `https://api.example.org` 和 `https://app.example.org`，前提是部署者控制同一站点且规划好的 RP ID 为 `example.org`。已投入使用的 RP ID 若不覆盖应用主机，优先使用同源入口，勿直接扩大或更换。

`FERAE_CLIENT_ORIGINS` 只接受逗号分隔的精确、同协议来源。`FERAE_DEFAULT_CLIENT_ORIGIN` 选择恢复与科研等链接的目的地，必须是受信任来源之一。浏览器由其自身传送 HttpOnly、SameSite=Strict 会话 Cookie，公开地址为 HTTPS 时带 Secure。写入仍检查 Origin 和 CSRF。挑战和验证须来自同一个获准来源。不要混用 `127.0.0.1` 与 `localhost`，不要改写 Origin、允许通配符或用代理跳过登录。两个无关站点之间优先部署受控的同源代理。

## 5. 可选的管理页面

本项目交付纯 API。部署方可以在第 3 节的静态目录下独立放置一份自建 `admin/index.html` 和其静态资源，用 `/admin/index.html` 进入。相对路径应从 `/admin/` 解析。需要隔离的不受信任内容不得共享这个来源。如需单独的管理站，应用第 4 节同站限制和明确的允许列表，按需要再限制到内网或 VPN。

管理客户端用正式 Passkey 登录，调用 `GET /api/v1/auth/me`、`GET /api/v1/system/capabilities` 确认角色和功能，再按[权限与管理](frontend/permissions.md)接入邀请、成员、工具和插件审批。以独立普通成员验证越权操作被拒绝。安装在管理员路径上的脚本没有特殊的 API 权限。禁止在静态页面放通用管理员令牌、共享账号或直接读写数据库。

## 6. 拆分 Worker 和执行环境

默认同一进程提供 HTTP、研究作业、Agent 调度和执行器。需要临时模型授权时保留这个配置。要使用私有 Worker，在 `.env` 设置 `RUN_WORKER=false`，然后运行以下命令。若同时启用其他 profile 或配置覆盖文件，每次都传入相同参数。

```sh
export FERAE_REVISION="$(git rev-parse HEAD)"
docker compose build app
docker compose --profile worker up -d --wait
docker compose --profile worker ps
docker compose --profile worker logs --tail=80 worker
```

`worker` 复用本地构建的应用镜像，固定 `RUN_WORKER=true`，HTTP 只监听容器内部回环且无端口映射。`app` 继续校验、接收与查询请求。两个实例共享数据库、文档卷、密钥、处理器版本、执行绑定与工具目录。提交一份小型 Markdown，核实后台进程完成解析、可按修订检索。只启动禁用 Worker 的 API 会导致后台任务无人领取。临时许可只在授予它的进程内存中有效，无法供另一进程使用。需要跨进程持续执行时，须经持有人明确同意使用 Full，或回到单进程方案。停止拆分前先让 Worker 退出，再恢复 `RUN_WORKER=true` 并重建应用。

**Linux 执行服务单独安装。** 按[操作指南](../execution/OPERATIONS.md)设置非 root 账号、个人目标、已核实的 SSH 主机指纹、受保护的私钥引用与 systemd 服务。Ferae 只获得专用 Unix RPC 套接字，避免将 SSH 目录、主机系统目录或 Docker socket 暴露给应用。以下针对新装，假设服务已运行且宿主与容器 GID 映射一致。原实例将第一行替换成宿主实际目录，容器内套接字由覆盖文件指定。

```sh
export FERAE_EXECUTION_DIR=/run/ferae-execution
export FERAE_EXECUTION_GID="$(stat -c %g "$FERAE_EXECUTION_DIR/service.sock")"
export FERAE_COMPOSE_OVERRIDE_FILE="$PWD/deploy/compose.execution.yaml"
docker compose -f compose.yaml -f "$FERAE_COMPOSE_OVERRIDE_FILE" --profile worker config --quiet
docker compose -f compose.yaml -f "$FERAE_COMPOSE_OVERRIDE_FILE" --profile worker up -d --wait
```

按[环境接入](frontend/extensions.md)为获准用户建立项目环境并探测能力。开放指定工具时，按[Linux 工具绑定](agent-linux.md)为应用和 Worker 同时只读挂载经审核的清单与相同的 `FERAE_EXECUTION_TOOLS_FILE`。启用梁计算还需构建及运行时同时设置 `FERAE_BEAM_ENABLED=true`。这套 RPC 与浏览器嵌入、公开 API 以及独立 [Workbench](agent-workbench.md) 分开授权。

## 服务、数据和运行参数

[配置示例](../.env.example)列出常用选项。更改 `.env` 后用与原部署相同的 Compose 文件与 profile 重新执行 `up -d`，单纯 `restart` 不会更新容器环境。`FERAE_*` 是新产品选项，已迁移的 `VIBE_*` 旧名仍可读。请按[新旧名称对照和取值顺序](migration/branding.md)逐项迁移，避免同时定义两套值。原有 `PUBLIC_ORIGIN`、`DATABASE_URL`、`MASTER_KEY_FILE`、`RUN_WORKER` 等无前缀键保持原样。运行时秘密优先通过只读文件。不要把真实密钥写入 Git、Vite 变量、镜像层、命令参数或工单。

| 对象 | 保存内容与部署要求 |
| --- | --- |
| `postgres_data` | PostgreSQL 17、pgvector 和 pg_trgm。按初始化文件选择 `ferae` 或沿用原数据库与角色。首次启动需有创建必要扩展的权限。按所有实例的连接池总和为迁移、备份和运维预留连接 |
| `app_data` | 文档、修订文件、产物和分片。生产目录保持可写。预留原文、暂存、组装副本、派生结果和备份空间。`MAX_UPLOAD_BYTES` 默认 2 GiB，`MAX_MULTIPART_UPLOAD_BYTES` 默认 256 MiB，较大文件用[分片协议](frontend/uploads.md) |
| `deploy/secrets` | 数据库密码、32 字节主密钥、初始化、编译与 PDF 服务凭据。父目录仅部署账号可进入，文件须允许容器非 root UID 读取。妥善备份主密钥，不能通过重跑初始化恢复已丢失的密钥 |
| `caddy_data`、`caddy_config` | 证书、CA 等代理状态。内部 CA 单独加密备份 |
| `pdf_cache`、`ollama_data` | 可选服务缓存与本地模型。前者可重建。另存模型来源、许可、版本和摘要 |
| Worker 和处理器 | `FERAE_AGENT_CONCURRENCY` 默认 4，`FERAE_PROCESSING_SLOTS` 与 `FERAE_BATCH_SLOTS` 默认 1。`FERAE_*_PROCESSOR` 默认 `legacy`，保留 TypeScript 方案。切换到 Rust 前用同样本验证。设置只影响新任务，已入队任务沿用固定版本和处理计划。见[性能对照](architecture/performance.md) |

### 直接运行发行目录

可直接取得 CI 的 `ferae-linux-x64` 归档，或在匹配的 Linux 主机完成构建后执行 `node scripts/pack-runtime.mjs ../ferae-linux.tar.gz`。需要 GNU tar 和支持硬链接的输出文件系统。脚本重新验证源码、锁文件、二进制、OpenAPI 和 SQL，核对暂存目录，只创建新归档。从 GitHub 下载时，先取出 ZIP 内的 `.tar.gz`，核对该次构建摘要页里的运行包 SHA-256。使用普通服务账号解压到可写的空目录。进入 `ferae` 执行 `sha256sum -c SHA256SUMS`，按[运行包说明](../deploy/runtime.md)安装生产依赖并配置服务。归档不含已安装的 Node 依赖、数据库、配置秘密、客户端或独立执行服务。

在没有前端的干净检出中执行 `npm ci`、`npm run build` 和 `npm run release:verify`。需要 Rust 1.91.1、Cargo 及系统链接器。部署到相同平台和 CPU 架构。保留匹配的 `package.json`、锁文件、`dist-server/` 和生产依赖（单独安装 `npm ci --omit=dev`）。使用专用系统账号、可写的文档目录、独立 PostgreSQL，按需安装 Python 和本地工具。以下是私有服务环境文件的一种写法，自行准备其中的文件和凭据。

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
DATA_DIR=/srv/ferae/data
PUBLIC_ORIGIN=https://app.example.org
WEBAUTHN_RP_ID=app.example.org
DATABASE_URL_FILE=/run/credentials/ferae/db-url
MASTER_KEY_FILE=/run/credentials/ferae/master
BOOTSTRAP_TOKEN_FILE=/run/credentials/ferae/bootstrap
RUN_WORKER=true
```

数据库文件中使用完整 PostgreSQL URL。主密钥文件是随机 32 字节的 Base64 编码，初始化令牌使用独立高熵随机值。由进程管理器执行 `node --env-file=/etc/ferae/runtime.env dist-server/index.js`，允许 SIGTERM 优雅退出，再由反向代理对外提供 HTTPS。扩展所需的原生工具需在真实运行环境中探测。`DATABASE_POOL_SIZE` 为每进程连接上限，默认 12。Docker Compose 仅传递[配置](../compose.yaml)中列明的值，额外变量要对相应服务显式补充。

建议为 `DATA_DIR` 配置固定的绝对物理路径，主服务和 Worker 挂载到相同位置。已有实例升级时保持原路径及其指向。文件记录保留创建时的路径，服务先检查记录位于配置目录内，再按实际解析的目录与文件核对边界。系统目录别名可以使用，不能依靠链接把单个原件指向目录之外。更换路径或卷前先在离线恢复副本验证历史原件、引用和处理任务。

## 模型配置与执行授权

默认允许的模型来源为 `https://api.openai.com`、`https://api.anthropic.com`。未配置提供方与许可时依然可以管理、阅读和全文检索资料。部署方用 `MODEL_ALLOWED_ORIGINS` 逐个列出受信任的精确来源。用户在自己的客户端配置提供商、端点、用途与模型，按[保险箱与授权](frontend/vault-and-credentials.md)决定是否允许服务执行。

本地部署可启用 `--profile ollama`，在允许列表加入 `http://ollama:11434`，明确选择并准备适用的聊天或嵌入模型。此服务不发布宿主机端口。模型下载和推理需要足够的磁盘、内存和合法的模型许可。配置不预设 GPU。对照[本机推理实测](architecture/local-models.md)区分本地模型能力、结构化输出质量与协议夹具结果。

- **Strict** 的密钥只在用户解锁的客户端使用。浏览器直连需要提供方支持相应访问方式和 CORS。不要用后端中转解密的密钥。
- **临时执行** 按授权的任务或时限在当前进程内保留可执行凭据。进程重启后按任务状态重新授权。
- **Full** 经明确同意，用服务器主密钥加密持久化可执行副本，直到用户撤销，无强制期限或额度。可同时获得数据库和主密钥的运维人员有能力解开这个副本。

撤销会阻止新的授权使用。已发出的内容、已经发生的费用和接收者已解密的副本无法追回，成员离开时还须评估是否在提供商处轮换原密钥。Passkey 与保险箱解锁相互独立。管理员身份不授予私人历史或保险箱明文读取权。

### 长期记忆与后台整理

[个人记忆](architecture/memory.md)使用现有 PostgreSQL、pg_trgm、pgvector 和研究 Worker，无需单独的向量服务。升级完成后每人默认关闭。管理、全文召回和本地增量整理不依赖嵌入服务。启用后台工作需保证至少一个研究 Worker 消费队列。用户在实例内单独选择功能和允许的模型修订，执行还需要有效授权。Temporary 只在相应进程持有，拆分 Worker 或重启可能需要重新授权。

先在隔离副本核对[数据库与索引](migration/database.md)和[恢复后的撤权状态](migration/backup.md)。监控前台 P95、队列等待和磁盘增长时参照[测量条件](architecture/memory-performance.md)。不要在反向代理记录请求正文、记忆查询或模型输入。确认代理没有缓存带登录态的响应，长连接允许事件流及时送达。

## 文档处理与隔离编译

- `PDF_SERVICE_URL=http://pdf:8082` 配合 `--profile pdf` 启用大 PDF 服务。使用专用内部网络与令牌。不同发行配置、Poppler 依赖及页缓存见 [PDF 运维说明](../deploy/pdf/README.md)。常规 PDF、EPUB 和 Markdown 不要求 TeX 编译器。
- `--profile latex` 启用离线 XeLaTeX 服务。支持常见中文、数学、图片和 bib 资源，输出 PDF、日志和 SyncTeX。镜像内 `/opt/compiler/package-versions.txt` 记录软件版本。禁用 shell escape 和在线补包。只读根文件系统、非 root、临时目录、内部网络和独立服务令牌隔离编译。一次处理一个任务，最多 128 个文件、单文件 8 MiB、合计 16 MiB。缺包、超时、源码错误保留真实失败。额外宏包须由运维审查并重建镜像。
- 可选 Tesseract OCR 需要语言数据，Office 转换需要 LibreOffice。先在运行服务的机器核验[工具及系统沙箱](document-tools.md)。也可配置 `DOCLING_SERVICE_URL`，为显式 `parser: docling` 作业调用受控的 `/v1/convert/file`，要求页码和边界框。若启用认证，通过覆盖文件挂载并传递 `DOCLING_SERVICE_TOKEN_FILE`，使用 `X-Api-Key`。部署者需要确认文档是否可以发送给该服务。编译和 Docling URL 须直接指向服务，拒绝重定向。
- 可选插件默认关闭。保留 `PLUGINS_ENABLED=false` 和空的远程工具允许列表，直到完成[来源、执行和撤权审查](plugins/README.md)。使用只读目录时对 API 和 Worker 使用相同的[覆盖文件](../deploy/compose.plugin-catalog.yaml)。为备份和恢复脚本设置相同的 `FERAE_COMPOSE_OVERRIDE_FILE`。

Compose 的限制仍依赖宿主委派 cgroup 控制器。启用编译服务后，检查实际限额。

```sh
docker compose --profile latex exec -T compiler sh -c 'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/cpu.max /sys/fs/cgroup/pids.max'
```

在 cgroup v2 中预期分别为 `1073741824`、同值配额与周期（例如 `100000 100000`）和 `64`。若为 `max` 或宿主总量，先修复宿主的控制器委派。不能把 Compose 声明的资源请求当作已生效的限制。

## 升级与选区阅读验收

1. 列出当前版本、镜像摘要、主机、项目名、数据卷、原 RP ID、密钥挂载、可选服务、插件目录与外部执行回执。先在受控副本做[数据库升级演练](migration/database.md)。停入口流量并排空请求，停旧 Worker 和外部调度器，取得可恢复的同一时点备份。避免两代处理器同时领取队列。
2. 在干净的检出中更新到待发布提交，重新设置 `export FERAE_REVISION="$(git rev-parse HEAD)"`。早期版本缺失 PDF 服务凭据时可在确认旧密钥完好后运行初始化补齐文件。保留原域名、RP ID、项目名和部署配置。构建同版服务，在新 Worker 开始工作前先用单个实例核对迁移。
3. 应用启动时自动检查并执行迁移。运行下面的只读命令，逐项核对顶层 SQL 文件。允许编号空档和同号不同名的历史迁移。兼容片段不单独登记。不要手工改账本或跳过旧任务验证。
4. 核对健康、发行身份、普通账号的旧文档、最新位置、私人摘录和选区分析，检查原文跳转、项目共享笔记、会话归属以及他人无法读取的私有记录。按实际 profile 验证编译、语义索引、工具、审批与任务恢复，再恢复流量。升级服务与 Worker 时统一版本。独立客户端通过能力发现决定功能开关。
5. 发生问题先停写并保留故障状态、日志和新增数据。修复采用前向迁移。必须整体回退时用升级前完整备份、旧代码、匹配配置和旧镜像恢复。回退会丢失备份之后未另行保留的写入。

```sh
git ls-tree --name-only HEAD:server/migrations | grep '\.sql$'
docker compose exec -T db sh -c 'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT name FROM schema_migrations ORDER BY name;"'
docker compose exec -T app cat /app/dist-server/release.json
```

核对 `product`、`version`、`git_sha`、`source_sha256`、`build_id`、`api_contract`、`migrations` 和 `processing`。Docker 构建不含 `.git`，`dirty: null` 表示构建进程无法判断工作树状态，需保留宿主检出与镜像摘要。不要仅凭可重用的镜像标签识别版本。

## 备份与恢复

完整的停写流程、回滚边界和恢复命令见[备份手册](migration/backup.md)。保留原 Compose 项目和配置。先确认目标，再选用尚未占用的私有路径。

```sh
node scripts/backup.mjs /private/ferae-before --archive
node scripts/restore.mjs /private/ferae-before.tar --check
```

手动备份会暂停本项目原本运行的应用和独立 Worker，再恢复它们的运行状态。升级要持续停写时先主动停止这些服务。`--check` 仅验证，实际替换要求额外明确确认。备份含原文和密钥，外送前加密。自动备份执行时可写，无法替代升级前的离线快照。

```sh
docker compose --profile backup up -d --build --wait backup
docker compose --profile backup exec -T backup node /opt/backup/service.mjs --once
docker compose --profile backup logs --tail=60 backup
```

`BACKUP_DIR` 默认 `./deploy/backups/auto`，需 UID 1000 可写且只允许可信人员进入。`BACKUP_SCHEDULE` 默认 `03:30`，`BACKUP_TZ` 默认 UTC，`BACKUP_KEEP=7`，0 表示不自动删除。查看 `status.json`、清单警告和最近一次成功时间。把加密归档另存到独立介质并定期在隔离环境恢复。证书、外部插件、独立执行器和其他外部服务状态分别备份。

## 运维与诊断

`docker compose ps` 与 `docker compose logs --tail=100 app` 用于初步诊断。查看健康、请求 ID、响应错误码、任务最新状态与事件游标。不要复制 Cookie、密钥、原文、邀请或带令牌的链接到日志。通过授权 API 撤销、取消或重试，不直接写任务表。详细验证入口见[贡献指南](../CONTRIBUTING.md)。

构建应用、编译和备份镜像后，`node scripts/test-backup-restore.mjs` 及其 `--worker` 变体使用一次性 Compose 项目，上传、编译、备份、修改、恢复并核验原始内容、权限相关状态和服务隔离。浏览器、真实证书、外部模型、实际宿主限额及第三方服务还需在各自目标环境验证。
