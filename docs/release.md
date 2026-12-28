# Ferae 版本、构建与发行

当前产品为 **1.0.1**。[客户端升级说明](frontend/upgrade-1.0.1.md)列出从公开版 1.0.0 接入时需要检查的行为。原先使用 1.0.0 标识的构建并不都有个人记忆。遇到这些实例，先取 `GET /api/v1/system/capabilities`，按能力和登录后的资源权限显示入口。要定位某次构建，使用 `dist-server/release.json`。

## 哪个编号负责什么

| 标识 | 维护位置 | 变化条件 |
| --- | --- | --- |
| 产品、主服务、客户端 SDK、扩展宿主、Workbench 包、浏览器示例与原生工作区 | 根 [package.json](../package.json) 的 `version`。主服务[直接读取](../server/product.ts)，其余包和锁文件由[同步工具](../scripts/release-versions.mjs)核对 | 这批组件一起交付。改根版本再同步，独立消费者不跟随改自己的包版本 |
| HTTP 路径 | `/api/v1` 与 `api_versions` | 既有客户端依赖的路由、输入、状态或表示发生不兼容变化时，先提供并行入口和退出计划 |
| 主服务 OpenAPI | `contractVersion` 生成 [OpenAPI](openapi.json) 的 `info.version`，当前 2.1.1 | 标识契约快照。它不决定 URL。生成后核对事件表、类型和请求示例。Workbench 另有[契约](../workbench/openapi.json)，按独立宿主的变化维护 |
| 插件版本、协议与扩展声明 | 插件自身的 `version`、包摘要、`schema_version` 和 `api_versions` | 内容变更要公布新包和摘要并复核授权。协议版本只在宿主对清单或消息的理解改变时调整 |
| 数据库、应用对象与导出 | [迁移清单](../server/migrations/registry.json)、修订 ID、乐观锁版本、备份或交换格式 | 数据库按完整 SQL 文件名追加。记录修订标识不可变内容，写入版本处理并发。格式变化要有旧数据读取和恢复测试 |
| 处理器与来源 | [处理协议](processing-protocol.md)、入队时的计划、解析器身份、证据指纹 | 格式、字节或算法含义改变时单独评估。仅改包名、部署位置或默认值不重写任务与证据 |
| 加密数据 | 保险箱信封、授权与密钥派生的版本和上下文 | 只有明确设计新格式、验证旧密文读取、迁移和回退时才改变。与登录、产品及 SDK 编号分离 |
| 构建标识 | [发行清单实现](../scripts/release.mjs) 计算 `git_sha`、`dirty`、`source_sha256`、`build_id` 等 | 核对同一目标平台的实际输入和产物。不同平台的原生文件可产生不同标识。归档无 Git 元数据时明确传入完整 `FERAE_REVISION`，工作区洁净度记为未知 |

此次 1.0.1 用来对齐已存在的服务实现、客户端与发行内容，并修正兼容和交付问题。与公开版 1.0.0 相比，新增 31 个可选记忆操作。它们已存在于使用相同版本标识的另一构建中。主契约 2.1.1 将两套快照区分开来，原有请求和默认响应保持兼容。这是一次明确的版本对齐，不能据此把今后的新功能一律归为补丁。

日常修复、工具改进与兼容调整用补丁号。后续新增稳定公开功能应按语义化版本评估次版本。删除或改变公开行为时评估主版本，并为已有用户说明适配、数据迁移和回退。只有维护者决定发布才分配新编号。

## 构建候选版本

在完成[依赖安装](../CONTRIBUTING.md#准备检出)和实现修改后运行。只修改业务逻辑时无需重新分配版本号。改变产品版本时先编辑根清单。生成工具不会替你决定协议版本。

```sh
npm run workbench:api
npm run api:generate
npm run versions:sync
npm run versions:check
npm run migrations:check
npm run api:check
npm run api:check:history
npm run docs:check
```

审查生成文件、示例 tarball 文件名、升级说明、插件版本和独立应用锁文件。将需要交付的改动按路径暂存。增加、移动或删除文件时运行 `npm run release:files`，逐行审查 `release/files.txt`，确认后暂存。此命令只列出索引路径，不执行 git add。不要将凭据、测试状态、真实数据、部署配置或内部材料登记到发行清单。

```sh
git diff --cached --check
npm run release:check
```

提交后在干净检出运行 `npm run api:verify`、`npm run build` 和 `npm run release:verify`。按[贡献指南](../CONTRIBUTING.md)完成实际消费者、数据库、浏览器、升级与恢复验收。构建和校验命令均不发布到软件包或容器仓库。

macOS 原生构建要求支持 `-reproducible` 和 `-oso_prefix` 的 Apple 链接器。构建脚本保留程序 UUID 和签名，在同一目标、工具链与输入下验证两个独立目录的二进制摘要。不要对二进制做事后删改。不同平台、Rust 工具链或链接器仍可产生不同的构建标识。

发行版的主 SDK、扩展宿主与浏览器示例都附带 `LICENSE`、`NOTICE` 和仓库元数据。更新归属声明时一起复核这些包内的副本。公开仓库根文件是发行校验依据，运行包和主服务镜像也携带原件。更新包内容后用 `npm run consumer:lock` 重算两份示例的安装摘要。

## 两个独立检出之间的内容核对

普通用户只需要[公开仓库](https://github.com/1GggG1/Ferae)。构建和测试均不需要另一份检出。以下流程供维护多个发行渠道的人员使用。

[清单工具](../scripts/release-tree.mjs)按有序路径、Git 可执行位和文件内容计算 SHA-256。主服务、迁移、生成契约、SDK、插件、示例、测试、CI 和正式文档都参与比较。各仓库单独维护 `docs/api/baselines.json`。已发布仓库的 LICENSE 和 NOTICE 保留原件。Rust 工作区只允许 `repository`、`license` 这两行按发行仓库身份变化。开发归档 `archive/` 不参与发行，公开检出不允许包含这个目录。

1. 先在两个检出分别核对 `origin`、`main`、远端新增提交、未跟踪文件和许可证。各自从远端正常快进，确认双方基线已记录、工作区干净。公开检出若有独立修复，先将必要修改应用到开发源并通过测试。
2. 在开发源运行 `npm run release:plan -- ../Ferae`。路径参数必须是独立公开检出根目录。核对所有 A、M、D 路径和双方内容差异，尤其是新文件、GitHub 工作流和被替换的公开修复。记录输出中的公开基准提交与发行 SHA-256。
3. 将记录值作为两个独立参数传给 `npm run release:apply -- ../Ferae "$PUBLIC_BASE" "$RELEASE_SHA256"`。基准或内容不一致时重新预览。工具只更新工作树内的正式文件。只允许移除上次已登记的文件。它不联网、不提交、不改变分支或 Git 祖先。异常退出时保留现场差异，在干净检出重新预览。
4. 在目标仓库审查 `git status --short`、`git diff` 和新增文件，按具体路径暂存，核对 `git diff --cached --check`。分别执行 `npm run release:check`，再从源运行 `npm run release:compare -- ../Ferae`。摘要应一致。两个仓库分别核对本仓能读取的历史基线，按本仓提交测试。
5. 各自正常提交，推送前再取远端状态，有新提交时重新合入并重验。不得强推、合并两棵历史或从开发仓库推送全部引用。推送后核对默认分支、远端 SHA 和对应 Actions。用完整公开克隆重复安装、构建、契约历史与消费者验收。记录两个源提交、构建平台、构建标识和发行树摘要。

更新旧版对照时，在本仓选取可取得、已实际发行的提交，记录规范化契约摘要、操作数和路径数。仅一项使用 `previousClient: true`，旧 SDK、兼容工作进程、记忆升级和对照测量均使用它。旧客户端严格响应测试及记忆升级用例要求该对照没有个人记忆，换代时先保留这个用例并另建新版本对照。禁止仅为消除失败更新摘要。
