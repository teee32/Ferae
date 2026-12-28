# 文档工具与页面视觉读取

Ferae 文档工具运行在**服务端所在机器**。独立客户端通过 [API](openapi.json) 查询能力，不需要在阅读设备上安装这些程序。LibreOffice、Tesseract、TeX 引擎和语言数据属于可选工具。Linux 部署与独立编译服务见[部署文档](deployment.md)。

## 能力与来源

- Office 原件支持 DOC/DOCX、XLS/XLSX、PPT/PPTX、ODT/ODS/ODP。原件保留为当前修订，成功转换的 PDF 作为同一资料的独立不可变修订。转换失败保留原件并允许通过任务接口重试。加密文档需要先解密后重新导入。不接收 DOCM/XLSM/PPTM 等宏格式。
- PDF 原生解析无需 OCR。主动选择 OCR 后，Tesseract 逐页输出文字和位置。默认语言为 `eng+chi_sim`，部署管理员可用 `FERAE_OCR_LANGUAGES` 指定已安装语言。单次最多 500 页，较大文件应先拆分。
- LaTeX 优先使用已有隔离编译服务。未配置服务时检测 XeLaTeX，再检测 Tectonic。Tectonic 使用 `--only-cached`，工具包必须预备 TeX bundle、缓存及需要的字体，文档编译阶段不下载依赖。
- `POST /api/v1/documents/{id}/visual-readings` 支持无 OCR 的页面解读。指定 `revision_id`、`question`、1–4 个页码以及 `Idempotency-Key` 请求头，页面被限制尺寸后发送给已授权、且已确认支持视觉的聊天模型。原始图片总计不超过 16 MiB。生成答案与原文索引分开，引用只能指向实际提供的页面。
- 页面解读按请求编号去重。断线、进程停止或失败不会自动重新发起付费请求。用户可以查看已保存结果，再显式重试。

## 工具发现与安装清单

登录后用 `GET /api/v1/document-tools` 查看可用工具、安装状态、沙箱状态及 `can_manage`。只有 `owner` 和 `admin` 能向 `/api/v1/document-tools/{id}/` 下的 `probe`、`install` 和 `cancel` 发送 POST 请求。安装返回 202，继续查询工具列表确认结果。工具来源只能由部署管理员配置。

维护者需准备已授权、包含运行依赖和许可证的完整工具目录。按[清单校验逻辑](../server/tools/manager.ts)生成版本 1 的 JSON 清单。服务直接读取清单。可用的包标识为 `libreoffice`、`tesseract`、`xelatex`、`tectonic` 和 `poppler`。

| 字段 | 要求 |
|---|---|
| 根对象 | `version` 为数字 `1`，`packages` 数组最多 50 项。 |
| 每个包 | `id`、`platform`、`arch`、`version`、`executable`、`license`、`files`。同一包总大小不超过 3 GiB，最多 30,000 个文件。 |
| 每个文件 | `path`、`source`、`size` 和 `sha256`。入口程序须在清单内且 `executable: true`，单个文件不超过 1 GiB。路径相对于工具目录，不允许重复或越界。 |
| Poppler 组件 | 同时提供 `bin/pdfinfo`、`bin/pdftotext`、`bin/pdftoppm` 和 `pdf-engine.json`。Linux 服务的独立容器仍按 [PDF 部署说明](../deploy/pdf/README.md)配置。 |

每个清单记录平台、架构、版本、可执行文件、许可证及所有文件的大小和 SHA-256。`source` 可为相对清单目录的 `bundle:files/...`、管理员提供的固定 HTTPS URL，或受信的 `file:` 路径。网页用户不能提交或修改这些来源。

将服务进程的 `FERAE_TOOL_MANIFEST_FILE` 设为清单文件路径。`FERAE_TOOLS_DIR` 默认为 `DATA_DIR/tools`。环境变量兼容顺序见[升级说明](migration/branding.md)。通过 Compose 部署时，向应用与独立 Worker 传递相同配置，确保清单和依赖可读，安装目录可写。安装先写临时目录，全部校验后原子激活。失败或取消不覆盖已有版本。服务器停止时取消并等待正在进行的安装。

Tesseract 工具目录应包含 `share/tessdata/eng.traineddata`、`chi_sim.traineddata`、按需的 `osd.traineddata` 和动态库。LaTeX/LibreOffice 应准备全部运行资源。不能把本机的一个可执行文件复制到另一台机器就宣称工具包完整。

## 隔离与兼容

- Linux 使用 bubblewrap 的文件系统与网络命名空间，仅开放运行库、明确的系统工具资源及当前任务目录。检测会实际尝试创建隔离环境。容器禁用用户命名空间时显示不可用，可继续使用既有独立服务。
- Linux 上 LibreOffice 使用无显示器的 `svp` 后端，每次任务使用独立的临时主目录。Ubuntu 与 Debian 的系统 Writer 若需要注册表，沙箱只读映射软件包自带的默认资源。主机的自定义注册表、打印配置和启动脚本不会挂入沙箱。详见[工具隔离实现](../server/tools/sandbox.ts)。升级 Writer 与依赖后，再用下文的 DOCX 用例核验转换和定位。
- macOS 使用受限 sandbox profile。必须在真实目标平台完成转换验收。未通过时不回退为无隔离执行。
- Windows 需要单独提供 AppContainer 辅助程序及 Job Object。只运行受管理工具包，为当前任务目录授予读写、工具目录授予读取执行，不给网络能力。不会修改用户已有系统工具的权限。
- 位于用户主目录等非标准位置的系统工具不会被当成“安全目录”整体挂入沙箱。应使用受管理工具包。

`--headless`、禁用宏、关闭 shell escape 只是一部分防护，不能代替操作系统隔离。配置不足时明确失败，不运行不受限进程。

## 当前验证入口

按[开发指南](backend-developer-guide.md)准备依赖。在根目录运行 `npm run test:integration`，脚本用 Docker 创建并回收临时 PostgreSQL 实例。[文档工具回归](../tests/processing/document-tools.test.ts)覆盖清单路径、文件摘要、安装失败回滚、OCR 坐标和三种模型协议的图像输入。[接口回归](../tests/processing/document-tools-api.test.ts)覆盖 Office 原件与派生 PDF 索引、权限、视觉能力校验、请求去重与页面引用。模型接口使用本地协议夹具。系统工具的实际安装和隔离另行验证。

## 已有 Linux 测量

以下是指定环境下的历史观察。不同发行版、字体、语言包和文件布局仍需单独验证。

- 从真实 Tesseract 5.5.0 和英文数据生成并安装带 SHA-256 的清单，安装数据约 4.16 MB。随后在 bubblewrap 中从合成 PDF 识别出预期文字。此份清单只适用于当时的环境。
- 同一隔离机制下，XeLaTeX 生成了 PDF 和 SyncTeX，LibreOffice 将最小 DOCX 转换为 PDF。隔离测试还验证了任务目录外的合成文件和网络均不可访问。
- LibreOfficeDev 26.8.0.0.alpha0、Tesseract 5.5 英文包与 bubblewrap 0.12 的三次复测均通过下列两个样例及父测试，包含一次 `--document-tools` 完整执行。范围未覆盖全部 Office 格式、简体中文识别精度、复杂表格或多栏版式。

macOS 与 Windows 的原生工具运行仍需在目标平台验收。可分发的工具包、签名和许可归档也要逐平台准备。

## 用真实文件复验

在 Linux 临时测试机准备 Docker Compose、允许 bubblewrap 创建用户命名空间的系统配置、Poppler、LibreOffice Writer、Tesseract 及英文数据和 DejaVu Sans。使用系统安装的受支持工具，或让 `FERAE_TOOLS_DIR` 指向预先准备的只读测试副本。安装仓库依赖后运行以下命令。

```sh
npm run test:integration -- --document-tools
```

[用例](../tests/reading/native-document-tools.test.ts)自己构造两个单页英文文件，经上传、真实工作进程和公开查询接口验证。DOCX 原件及其摘要保持不变，另有可读的 PDF 修订，再次解析复用相同派生关系和索引指纹。无文本层的扫描件先返回零条原文，OCR 后能检索到图内短语并定位至对应词框。其他用户即使是管理员也无法读取私有结果。脚本使用一次性数据库，显式要求的工具缺失会报错。

部署前用实际业务样件复验已安装的字体、语种和版式，并保持隔离策略启用。
