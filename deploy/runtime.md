# Ferae 运行包

这是 Linux 主服务的已编译发行目录。需要与构建平台兼容的 Linux、Node.js 24 和 npm、可写的数据目录、独立的 PostgreSQL 17、pgvector 和 pg_trgm。API 不依赖浏览器、产品前端、TypeScript 编译器、Rust 工具链或 Git。原生处理器的目标平台见 `dist-server/native/manifest.json`。

## 检查与安装

从 GitHub Actions 下载时，先打开外层 ZIP，取出 `ferae-linux-x64.tar.gz`。用 `sha256sum ferae-linux-x64.tar.gz` 核对可信构建摘要页上的运行包 SHA-256。GitHub 的 Artifact 摘要对应整个 ZIP，两项摘要分别校验各自的文件。其他渠道交付时，也要先从可信来源取得运行包摘要并核对。

用普通服务账号把运行包解压到该账号可写的空目录。以同一账号进入解出的 `ferae` 目录，确保可创建 `node_modules`，再运行以下命令。

```sh
sha256sum -c SHA256SUMS
cat dist-server/release.json
npm ci --omit=dev --no-audit --no-fund
```

包内清单校验文件完整性。它不能代替来源验证。安装需要可用的 npm 仓库或预先填好的缓存。根目录的包文件保持构建时原样，构建和开发脚本只在源代码检出中可用。主 API 的 OpenAPI 在 `docs/openapi.json`，Rust 依赖和许可在 `dist-server/native/licenses/`。

## 准备服务

用专门的系统账号和私有配置目录。数据库 URL 文件中填写完整连接地址。主密钥文件使用 32 字节随机值的 Base64 编码，初始化令牌文件另用独立高熵随机值。保护文件和备份，只有服务账号可以读取。为数据库账号准备安装所需扩展的权限。

已有部署必须沿用现有数据库、配套数据目录、原主密钥、RP ID 和精确来源。先备份并在副本演练升级，停止旧版本的写入和后台任务。**进程启动时会自动执行数据库迁移。** 不要将空白测试库的设置、模型凭据或会话数据打入本包。

例如将下列私有设置保存在 `/etc/ferae/runtime.env`，用自己的域名和路径替换示例。`PUBLIC_ORIGIN` 是反向代理的外部地址，`HOST` 为本机回环。可先用 `http://localhost:3000` 和 RP ID `localhost` 在回环测试，非回环部署需要 HTTPS。上线前确定稳定的 RP ID。

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
DATA_DIR=/srv/ferae/data
PUBLIC_ORIGIN=https://app.example.org
WEBAUTHN_RP_ID=app.example.org
DATABASE_URL_FILE=/etc/ferae/database-url
MASTER_KEY_FILE=/etc/ferae/master-key
BOOTSTRAP_TOKEN_FILE=/etc/ferae/bootstrap
RUN_WORKER=true
```

将 `ferae` 设为服务的工作目录，使用独立的进程管理器运行，关停时发送 SIGTERM 并等待任务退出。

```sh
node --env-file=/etc/ferae/runtime.env dist-server/index.js
```

另开终端执行 `curl -fsS http://127.0.0.1:3000/health` 和 `curl -fsS http://127.0.0.1:3000/api/v1/system/capabilities`。核对数据库、版本与启用能力。根路径返回 JSON 404 属于预期行为。首个所有者通过独立客户端在正式地址使用初始化令牌和 Passkey 注册。

外部执行服务、PDF 工具、隔离编译器、模型、数据库备份脚本、客户端 SDK 与独立 Workbench 分开部署。请从[项目部署手册](https://github.com/1GggG1/Ferae/blob/main/docs/deployment.md)进入相应指南，并按 `release.json` 中的 `git_sha` 选择匹配的源代码版本。
