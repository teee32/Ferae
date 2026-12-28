# 将 `prototype-4-quiet-md-edition.html` 迁移到 Ferae 的完整实施指导

> **源设计原型**：[`prototype-4-quiet-md-edition.html`](./prototype-4-quiet-md-edition.html)（与 `teee32/vibereading` 分支 `design/quiet-md-v4` 中的 `docs/gpui-redesign/prototype-4-quiet-md-edition.html` 逐字节一致，blob SHA `6b9c23ddfc3f97ebd6d793624986ffe0aa252fcf`）  
> **目标后端平台**：Ferae（v1.0.0，Apache-2.0，纯 API + 持久任务 + 知识/科研/Agent/工作流自托管后端）

---

## 1. 先对齐边界：Ferae 的仓库约束与客户端定位

在动手迁移前，必须先遵守 [`AGENTS.md`](../../AGENTS.md) 与 [`docs/frontend/architecture.md`](../frontend/architecture.md) 已经确立的工程边界：

1. **前后端独立仓边界**：
   - Ferae 主仓只交付 `/api/v1` HTTP/SSE 服务、PostgreSQL/pgvector 迁移、Rust 处理服务（锁 `Rust 1.91.1`）、`@ferae/client`、`@ferae/extension-host`、参考示例与部署工具。`/` 返回 `404` 是预期设计。
   - **不要把产品前端代码或 GPUI 桌面 crate 直接塞进 Ferae 主构建树**，也不要改动 Ferae 后端的 `rust-toolchain.toml`（`1.91.1`）或从前端反向导入 `server/` 内部文件。
   - 推荐做法：**新建独立客户端仓库**（如 `teee32/ferae-desktop` 或 `teee32/ferae-app`），只消费 Ferae 的公开契约（[`docs/openapi.json`](../openapi.json)、[`docs/api/events.json`](../api/events.json)、`/api/v1/system/capabilities`）或由 `npm run client:kit` 产出的本地 SDK 包。
2. **两条可行的落地技术路线**（共用本指南冻结的同一套 UI 设计、交互状态机与 API 映射）：

| 对比项 | 路线 A：独立 Rust + GPUI 原生桌面端（目标态） | 路线 B：独立 Web 客户端（消费 `@ferae/client`，最快闭环） |
| --- | --- | --- |
| 适用场景 | 交付跨平台原生高性能客户端（macOS/Windows/Linux），彻底告别浏览器内存墙与 CORS 限制 | 零后端认证改动，最快将第四版原型接通 Ferae 全部真实接口，并作为 GPUI 端的功能对照基准 |
| 技术底座 | `Rust 1.100+`（Edition 2024）+ `gpui 0.3.0` + `gpui-kit 1.1` + `hayro` + `RaTeX` + 局部 `gpui-webview`（EPUB & 隔离插件宿主） | TypeScript + Vite + React/Solid + Ferae 官方 `@ferae/client` & `@ferae/extension-host` |
| 认证对接 | Ferae 当前认证强依赖浏览器 WebAuthn + `HttpOnly SameSite=Strict` Cookie（`vibe_session`）；原生端需在 Ferae 侧按契约最小化新增 **Loopback PKCE 浏览器握手页** 或受控设备会话，**严禁放宽跨域或加测试登录路由** | 开箱即用 Ferae 现有 WebAuthn Passkey、Cookie、PRF 解锁与 `client.auth.*` 全部能力 |
| 客户端保险箱 | 纯 Rust 移植（`argon2` + `aes-gcm` + `hkdf` + `p256` + `zeroize`），与 Ferae 现有密文上下文 100% 字节互通，且**严格直连无 CORS 限制** | 直接复用 `@ferae/client` 内置 `client.credentials.*` |
| 独立 Workbench | 若接入独立 `server/workbench`，必须保持独立地址、独立 Bearer 令牌和 [`workbench/openapi.json`](../../workbench/openapi.json)，绝不与主服务 Cookie 混用 | 同左 |

> [!IMPORTANT]
> **工程务实建议**：若希望尽快上线可用，可先在独立仓内以 **路线 A（GPUI）** 搭建骨架，并用 Ferae 自带的 `npm run sandbox -- --example --fixture` 与 [`examples/browser/public/flows.js`](../../examples/browser/public/flows.js) 作为权威接口调用序列对照；只有当决定给原生桌面端补充登录握手时，才向 Ferae 提交极小的后端 PR 并通过 `npm run api:verify && npm run check:boundaries && npm test`。

---

## 2. 冻结视觉与交互规范（第四版原型 Design Contract）

迁移过程中必须完整保真 [`prototype-4-quiet-md-edition.html`](./prototype-4-quiet-md-edition.html) 已敲定的视觉语言与 10 条去冗余原则，防止接入复杂业务后界面重新膨胀。

### 2.1 配色体系（继承原版 Paper & Ink）

严禁引入紫色渐变或高饱和装饰色，全站只使用四套纸墨环境色，且彩色仅用于**真实异常与语义状态**：

| Token 角色 | `paper`（默认纸白） | `warm`（暖纸） | `grey`（灰纸） | `dark`（墨夜） | 用途 |
| --- | --- | --- | --- | --- | --- |
| `--q-paper` | `#faf9f5` | `#f3e6cf` | `#e6e6e3` | `#1a1918` | 主画布、阅读纸面、滑出抽屉 |
| `--q-canvas` / 侧栏 | `#eeece4` → `#e9e6dc` | `#eadbc0` → `#e3d1b2` | `#dcdcd8` → `#d5d5d0` | `#151413` → `#121110` | 224px 左侧栏、右侧协作栏 |
| `--q-sunken` | `#e8e6dc` | `#e0cea9` | `#d0d0cb` | `#242321` | 悬停底色、骨架屏色块 |
| `--q-hover` | `#e2dfd4` | `#d8c39d` | `#c6c6c0` | `#2d2c29` | 选中激活项底色 |
| `--q-pocket-back` | `#e6e3d9` | `#e2d1b2` | `#d4d4ce` | `#232220` | 叠纸文件夹口袋背板 |
| `--q-pocket-front` | `rgba(240,238,230,0.84)` | `rgba(235,220,193,0.86)` | `rgba(220,220,216,0.86)` | `rgba(30,29,27,0.86)` | 口袋前唇磨砂遮罩（`blur(10px)`） |
| `--q-line` | `#d5d2c7` | `#cdb996` | `#bfbfb8` | `#33322e` | 1px 发丝分割线 |
| `--q-ink` / `--q-cta-bg` | `#1f1e1d` | `#1f1e1d` | `#1f1e1d` | `#f0eee6` | 主墨文字、唯一主按钮填充 |
| `--q-ink-2` / `--q-ink-3` | `#5e5d59` / `#76746c` | `#5a4f3f` / `#706350` | `#575652` / `#6a6964` | `#a8a69d` / `#838179` | 次级与静音元数据 |
| `--q-danger`（仅异常） | `#9c3a2b` | `#9c3a2b` | `#9c3a2b` | `#df7d6e` | 索引失败、撤权、冲突错误 |
| `--q-warning`（仅异常） | `#7a5a12` | `#7a5a12` | `#7a5a12` | `#dcb45a` | 未解锁、待审核、未安装、待审批 |
| `--q-highlight` | `#ffdf76` | `#f5cd58` | `#f0cf67` | `rgba(255,223,118,0.28)` | 原文高亮与引用跳转闪烁 |

### 2.2 字体与排印规格

- **标题与阅读正文（Serif）**：`"Newsreader Variable", "Newsreader", "Noto Serif SC Variable", "Noto Serif SC", Georgia, "Songti SC", "Noto Serif CJK SC", "Source Han Serif SC", serif`
  - 标题字重统一 `650`；阅读栏宽最大 `680px`、字号 `17px`、行高 `1.82`。
- **界面与导航（Sans）**：系统无衬线栈，导航行距 `1px`，最小字号不低于 `12px`。
- **数字、定位器、代码（Mono）**：等宽字体并强制开启 `tabular-nums`，避免进度百分比、页码和上下文占比抖动。

### 2.3 五大标志性界面几何与 10 条 UI 去冗余红线

1. **极简左侧栏（`224px`）**：顶栏仅含窗口控制 + 新建文件夹 + 折叠侧栏（`⌘\`）；中间为平铺展开的 `全部资料` + 项目文件夹树（展开显示 PDF/EPUB/MD/TEX/画板/知识条目）；底部仅保留单一 `设置` 行（仅在保险箱未解锁或工具/审批存在异常时亮起警告小圆点）。
2. **无分割线面包屑顶栏（`44px`）**：左侧可点击面包屑（`全部项目 › 项目名 › 资料名`），右侧只留最多 5 枚静音图标（`+`、`⊞` 封面/列表切换、`🔍 ⌘J`、`💬` 右侧协作栏、`•••` 专注/段落聚焦/刷新）。
3. **叠纸文件夹口袋首页（`view-home`）**：4 列网格，每个项目呈 `aspect-ratio: 1 / 0.98` 圆角纸袋，露出两层微错位纸页预览摘要与半透明磨砂前唇，前唇只展示 **项目名 + 资料数量**（仅在项目内有失败/待审批异常时显示单一异常徽标）。
4. **项目内底齐封面平铺（`view-folder`）**：4 列 `items-end` 底齐排列；封面保留原版书籍圆角（`3px 7px 7px 3px`）、书脊压痕与 `--q-shadow-cover` 阴影，不套外层卡片框；无图文档使用低饱和度纸面标题封面（`hsl(hue 10% 84%)`）；封面下方仅一行 `24px` 静音底栏（左进度 `已读完 / 42%` 或异常徽标，右 `•••` 呼出单层详情抽屉）。
5. **10 条去冗余红线（开发与 Code Review 必检）**：
   - [ ] **禁止彩色左边框**：列表中严禁使用彩虹色竖条装饰。
   - [ ] **删除冗余解释文案**：自明标签下不写说明废话，卡片内不写架构术语。
   - [ ] **严禁弹窗套弹窗**：`⌘J` 检索、书籍 `•••` 详情抽屉、保险箱解锁均为单层交互；确认操作优先内联或单层抽屉。
   - [ ] **直白命名**：使用「资料 / 路径 / 画板 / 设置 / 导入 / 解锁」，不用营销修辞。
   - [ ] **二轮删减**：去掉无意义的统计大卡、常态状态条和多排筛选胶囊。
   - [ ] **徽标只给异常**：正常已索引/已运行/已启用项均为静音文本；仅 `索引失败`、`未安装`、`未解锁`、`待审核`、`待审批`、`部分完成`、`结果未知` 显示徽标。
   - [ ] **零布局抖动**：封面严格固定 `2:3` / `3:4` 占位盒，列表固定 `58px` 行高，封面异步到达时 `opacity` 淡入不重排。
   - [ ] **整行可点击**：文件夹项、列表行、设置项、路径步骤、引用卡片全部整行响应点击并配悬停态与 `›` 指示。
   - [ ] **遵循成熟桌面范式**：每个视图只保留一个高对比主操作按钮（`--q-cta-bg`）。
   - [ ] **单一匹配骨架屏**：加载态与终态采用完全一致的口袋/封面/列表几何，直接 morph 为真实内容。

---

## 3. 原型视图 → Ferae `/api/v1` 全量契约映射

```mermaid
flowchart TB
    subgraph UI["第四版 Quiet.md 客户端视图层"]
        Boot["启动与连接门禁 (Session / Capabilities)"]
        Home["view-home: 叠纸文件夹口袋 (全部项目)"]
        Folder["view-folder: 底齐封面平铺 / 列表 / 分块上传"]
        Doc["view-doc: 沉浸阅读 + ≡目录 + 选区浮窗 + 段落聚焦"]
        Aside["asideCol: 右侧协作栏 (多轮对话 / 批注 / Agent 与审批)"]
        Board["view-board: 交互式研究画板 (图谱 / 知识 / 科研 / 工作流)"]
        Search["⌘J 快速检索 (全文 / 向量 / 知识条目)"]
        Settings["view-settings: 保险箱 / 模型授权 / 工具与插件"]
    end

    subgraph Core["客户端协议与状态层 (GPUI client-core 或 @ferae/client)"]
        Auth["WebAuthn/Session + 内存 CSRF + 账号隔离缓存"]
        Vault["纯 Rust / WebCrypto 保险箱 (Argon2id + AES-GCM + ECDH)"]
        SSE["统一 SSE/游标管理器 (Job / Run / AgentGroup / Stream)"]
        Upload["8 MiB 分块上传与 ImportBatch 调度器"]
    end

    subgraph Ferae["Ferae 后端 (/api/v1)"]
        Sys["system/status & capabilities & auth/*"]
        Proj["projects/* & documents/* & reading/*"]
        Res["search & reading-paths & threads/* & conversations/stream"]
        Plat["graph & knowledge & science & visual-workflows & agent-groups & runs"]
        Cred["vaults/* & providers/* & grants & document-tools & plugins/*"]
    end

    Boot --> Auth --> Sys
    Home --> Proj
    Folder --> Upload --> Proj
    Doc --> Proj
    Aside --> SSE --> Res
    Aside --> Plat
    Board --> Plat
    Search --> Res
    Search --> Plat
    Settings --> Vault --> Cred
```

### 3.1 启动初始化、能力发现与会话隔离

严格按 [`docs/frontend/architecture.md`](../frontend/architecture.md) 顺序启动：

1. 并行请求 `GET /health`、`GET /api/v1/system/status`、`GET /api/v1/system/capabilities`、`GET /api/v1/auth/me`。
2. 若 `auth/me` 返回 `user: null`，进入单层登录/注册视图：
   - 未初始化（`initialized === false`）→ 首位所有者注册（`bootstrap_token`）；
   - 已初始化 → Passkey 登录、邀请注册（`invitation_token`）或账号恢复（`recovery_token`）。
   - **原生 GPUI 端注意**：若 Ferae 侧暂未加原生 Loopback 登录端点，不要伪造 `Origin` 或跳过 WebAuthn；应在 Ferae 侧规范实现受信任的 Loopback PKCE 握手或显式设备会话接口，并由客户端用 OS Keyring 保存会话凭据、`X-CSRF-Token` 仅驻留内存。
3. 会话建立后立即拉取 `GET /api/v1/system/capabilities`（根据后端实际开启的能力动态隐藏/禁用未配置的 OCR、XeLaTeX、大 PDF 服务、插件或执行环境，绝不展示不可用的假按钮）。
4. **多账号隔离键**：所有本地非敏感偏好（展开的文件夹、阅读外观、列表/封面模式、事件游标）必须以 `origin + workspace_id + user.id + resource_type + resource_id` 为键；收到 `401`、`SESSION_CHANGED` 或点击登出时，**立即中止所有请求与 SSE 订阅、锁定并清零内存保险箱密钥、清空界面私密正文与缓存**。

### 3.2 `view-home`（叠纸文件夹口袋）与左侧树

| 原型元素 | 对应 Ferae 接口 | 映射与状态规则 |
| --- | --- | --- |
| 顶层叠纸口袋网格 + 左侧项目树 | `GET /api/v1/projects`、`GET /api/v1/projects/{id}` | 按 `parent_id` 构建嵌套树；根据返回的 `can_manage` 控制新建/归档/成员管理入口；用项目下最近活跃文档标题与摘要填充口袋纸页预览 |
| 口袋右上角异常徽标 | `GET /api/v1/jobs?status=…`、`GET /api/v1/projects/{projectId}/run-approvals`、`GET /api/v1/documents` | 仅当项目内存在解析 `failed`、`waiting_approval`、`waiting_authorization` 或 `unknown` 时显示单一红色/琥珀色异常徽标，正常项目保持纯白静默 |
| 快速回到上次阅读 | `GET /api/v1/reading/recent` | 侧栏 `全部资料` 默认可按最近阅读排序 |

### 3.3 `view-folder`（底齐封面平铺、列表、导入与详情抽屉）

| 原型元素 | 对应 Ferae 接口 | 映射与状态规则 |
| --- | --- | --- |
| 书籍列表 / 项目资料 | `GET /api/v1/documents`、`PUT/DELETE /api/v1/projects/{id}/documents/{documentId}` | 支持过滤归属项目、按进度/最近阅读排序；支持 `⊞` 在封面平铺与 `58px` 整行列表之间切换 |
| 真实封面与标题封面兜底 | `GET /api/v1/documents/{id}/cover/status?revision_id=…` → `GET /api/v1/documents/{id}/cover?revision_id=…` | 进入视口后按有界次数轮询封面状态；先展示低饱和度 `hsl(hue 10% 84%)` 标题封面占住精确 `3:4` 宽高比，图片 `ready` 后淡入，保证 **CLS = 0**；失败不阻塞书架，保留 `POST /cover/retry` |
| 分块导入与批次上传 | `GET /api/v1/uploads/capabilities` → `POST /api/v1/uploads` → `PUT /api/v1/uploads/{id}/chunks/{index}` → `POST /api/v1/uploads/{id}/complete`；多文件走 `POST /api/v1/import-batches` | 固定 8 MiB 分块、后台流式 SHA-256 校验、支持暂停/续传/取消；上传回执返回 `job_id` 后交给 SSE 观察解析进度，绝不因网络抖动重传原始文件 |
| 封面下方 `•••` 详情抽屉 | `GET /api/v1/documents/{id}`、`GET /api/v1/documents/{id}/derived`、`POST /api/v1/documents/{id}/revisions`、`DELETE /api/v1/documents/{id}` | 单层右侧滑出抽屉：查看修订历史、重解析（检查 `can_reparse`）、下载原件（`/file`）、移入/移出项目、删除（需内联二次确认条，不叠确认弹窗） |

### 3.4 `view-doc`（沉浸阅读面、`≡` 悬浮目录、选区动作）

严格遵循 [`docs/frontend/reading.md`](../frontend/reading.md)：

1. **打开文档三步曲（不可变修订绑定）**：
   - `GET /api/v1/documents/{id}` 取得 `current_revision_id`（若从历史引用或上次位置进入，则显式使用目标 `revision_id`）；
   - 并行加载：`GET /documents/{id}/blocks?revision_id=…`（分页上限 2000）、`GET /documents/{id}/position`、`GET /documents/{id}/annotations?revision_id=…&include_deleted=true`；
   - 若 `position.revision_id !== current_revision_id`，顶部显示单行静默提示条提供「打开上次修订 / 留在此版」。
2. **真实阅读上报与进度持久化**：
   - 仅当正文/页面真正渲染完成且窗口在前台时，调用带 `operation_id` 的 `POST /api/v1/documents/{id}/reading-activity`（预加载/封面渲染不触发）；
   - 进度写入 `PUT /api/v1/documents/{id}/position` 携带当前 `version`，记录**最新阅读位置**而非最大进度；遇到 `409` 乐观并发冲突时保留本地位置并让用户选择覆盖或采用服务端位置。
3. **左侧悬浮 `≡` 目录**：
   - 调用 `GET /api/v1/documents/{id}/structure?revision_id=…&view=outline`；校验返回的 `revision_id` 与 `source_fingerprint` 与当前索引一致；
   - `unsupported` / `disabled` 时回退到阅读器原生目录；`missing` / `stale` / `failed` 且 `can_build === true` 时提供显式重建按钮（`POST /api/v1/jobs` 传 `{ kind: 'index_enrichment', payload: { target: 'structure' } }`）。
4. **6 大格式阅读引擎映射**：
   - **普通 PDF（≤256 MB）**：GPUI 端使用纯 Rust `hayro` 独立子进程输出页面位图 + 归一化 `(0..1)` 词框（Web 端用 `pdfjs-dist`）；
   - **超大 PDF（>256 MB）**：直接消费 Ferae 逐页接口 `GET/POST /documents/{id}/pdf` → `/pdf/pages/{page}/prepare` → `/pdf/pages/{page}/image` & `/text`；扫描件支持 `POST /documents/{id}/visual-readings` 视觉直读；
   - **Markdown**：`pulldown-cmark`（保留源码行号 `start_line`）+ `RaTeX` 数学公式 + `merman` 图表 + `tree-sitter` 代码高亮；
   - **EPUB**：一期通过局部 `gpui-webview`（或 Web 端 `epubjs` 沙箱 iframe）保真 CFI 与复杂排版，工具栏与批注完全由外层接管；
   - **LaTeX 源码与编译**：`GET /documents/{id}/sources`、`GET/PUT /documents/{id}/source`、`POST /documents/{id}/compile`、`GET /documents/{id}/compiled`（源码修订与编译 PDF 修订双指针独立保存）；
   - **原生编辑器往返（Ferae 新增能力）**：对需要外部本地编辑的源码，可按需接入 `/api/v1/native-sources/*` 与 `/edit-boundaries` / `/edit-proposals`。
5. **选区浮动工具条（高亮 / 翻译 / 解析 / 问 AI）**：
   - **必须先校准选区**：调用 `POST /api/v1/documents/{id}/selections/resolve`（传入 `quote` + `locator` + 最多 200 字 `prefix`/`suffix`），拿到校准后的 `spans[]` 与 `source_fingerprint`；遇到 `409 ambiguous_selection` 提示扩大选区，`409 source_index_changed` 刷新修订；
   - **执行选区动作**：带 `Idempotency-Key` 调用 `POST /api/v1/documents/{id}/analyze`（`scope: 'selection'`，`kind: 'dictionary' | 'translation' | 'sentence_analysis' | 'passage_explanation'`，遵守 300/2000/8000 字上限），订阅 `GET /api/v1/jobs/{id}/events`；
   - **保存批注**：从 `GET /documents/{id}/analyses` 核对结果后，将 `analysis_id` 写入 `POST /documents/{id}/annotations`，保持原文与生成解释严格分离；删除保留 `deleted_at` 墓碑合并。

### 3.5 `asideCol`（右侧安静协作栏：对话、批注、Agent 与审批）

通过顶栏 `💬` 开关，不强占主阅读空间，内部收敛为 3 个清晰页签（仅在项目具备对应数据时展示）：

| 页签 | 对应 Ferae 接口 | 核心交互要求 |
| --- | --- | --- |
| **对话** | 多轮：`GET/POST /api/v1/threads`、`GET/PATCH /threads/{id}`、`PUT /threads/{id}/draft`、`POST /threads/{id}/messages`（带 `request_key` 幂等）、`POST /threads/{id}/messages/{messageId}/cancel`、`POST /threads/{id}/compact`、`GET /threads/{id}/handoff`<br>单轮：`POST /api/v1/conversations/stream` | 选中原文点「问 AI」自动附带 `locator` 上下文芯片；只展示经服务端校验通过的原文引用，点击引用卡片直接定位并闪烁主阅读区对应 `SourceBlock`；单轮流中断不自动重发，改查 `GET /conversations` |
| **批注** | `GET/POST /api/v1/documents/{id}/annotations`、`PATCH/DELETE /api/v1/annotations/{id}`；发布到项目笔记走 `POST /api/v1/projects/{id}/notes` | 私人批注默认仅本人可见；发布到项目前须显式确认，失权后受保护引用显示不可用占位而非泄漏原文 |
| **Agent / 审批**（Ferae 新增） | `GET /projects/{projectId}/agent-options`、`POST /projects/{projectId}/agent-groups`、`GET /agent-groups/{id}/events` & `/history`、`GET/POST /projects/{projectId}/run-approvals`、`POST /documents/{id}/edit-proposals/{proposalId}/accept` | 统一承接多 Agent 组进度与待审批卡片；**严格区分「计划确认 / 外部执行审批（`waiting_approval`）」与「模型密钥许可（`waiting_authorization`）」**；对 `unknown` 非幂等结果保留回执、禁止自动重试 |

### 3.6 `view-board`（研究证据画板 — 融合 Ferae 图谱、知识、科研与工作流）

第四版原型中的 `view-board`（居中悬浮工具条 + 左下缩放胶囊 + 交互画布）在 Ferae 中可自然承载三类项目级研究视图，通过画板顶部轻量切换或作为项目文件夹内独立卡片进入：

1. **知识与引用关系画板**：对接 `GET /api/v1/projects/{id}/graph`（全局走 `GET /api/v1/graph`）与 `GET /api/v1/projects/{projectId}/provenance/{id}`；双击文献卡片直接切入 `view-doc` 定位原文，点击连线在单层抽屉查看来源依据与版本溯源。
2. **项目知识、约束与科研工作台**：对接 `/projects/{projectId}/knowledge/*`、`/projects/{projectId}/constraints/*`、`/projects/{projectId}/science/*`（含 `/science/questions`、`/science/sources/verify` 与 `/science/{id}/export`）；引用过期时拦截导出并提示一键核验。
3. **可视化工作流画布**：对接 `/projects/{projectId}/visual-workflows/*`、`/projects/{projectId}/workflows/*`、`/projects/{projectId}/workflow-memory/*` 与 `GET/POST /api/v1/jobs/{id}/visual-workflow`；节点等待审批或暂停时在画布对应节点上标示异常徽标，**遵守 Ferae 不变量：图审核绝不隐式授予程序执行权**。

### 3.7 `⌘J` 检索与 `view-settings`（单层设置、保险箱、工具与插件）

| 模块 | 对应 Ferae 接口 | 必须遵守的 Ferae 契约 |
| --- | --- | --- |
| **`⌘J` 全局快搜** | `GET /api/v1/search`（默认全文；存在已完成向量索引时可选混合检索）+ `POST /api/v1/projects/{projectId}/knowledge/search` + 本地项目/资料过滤 | 命中项点击后直接携带 `revision_id + source_block_id + locator` 跳入 `view-doc` 并闪烁高亮 |
| **阅读路径**（侧栏或 `⌘J` 入口） | `GET/POST /api/v1/reading-paths`、`GET /reading-paths/{id}`、`PATCH /reading-paths/{id}/steps/{stepId}` | 最多 5 步原文证据；进度手动勾选；重新生成新建独立路径快照不覆盖旧路径 |
| **保险箱与模型授权** | `GET/POST /api/v1/vaults`、`GET/PUT /vaults/{id}/envelopes`、`GET/PUT /encryption-identity`、`GET/POST/PATCH/DELETE /providers`、`GET/PUT /providers/{id}/capabilities`、`POST /providers/{id}/test`、`POST /providers/{id}/grants`、`GET/DELETE /grants`、`GET/PUT /provider-defaults`、`GET /usage` | 密码 ≥ 12 位；创建时**强制一次性抄录恢复密钥并确认后才允许加凭据**；`Strict` 无服务器 grant 且直连失败不得静默改走服务端；`Temporary` 传 `job_id`/`expires_at`；`Full` 须单独显式确认；检查撤权时必须用 `next_cursor` 翻完 `GET /grants` 全部分页（见 [`vault-and-credentials.md`](../frontend/vault-and-credentials.md)） |
| **文档工具与插件治理** | `GET /api/v1/document-tools`、`POST /document-tools/{id}/{probe,install,cancel}`、`GET /plugin-catalog`、`POST /plugin-catalog/{inspect,import}`、`GET/POST /plugin-packages`、`GET/POST/DELETE /plugins`、`POST /plugins/{id}/{enable,disable,prepare,refresh}`、`PUT /plugins/{id}/grant`、`GET/PUT/DELETE /plugins/{id}/secrets/{server}` | 插件默认关闭；区分「启用插件」与「同意发送密钥」；扩展 UI 必须跑在隔离宿主（`@ferae/extension-host` 或独立沙箱 WebView）中，绝不共享主服务 Cookie；工具输出严禁冒充原文引用 |
| **成员、邀请与外部执行**（按 `can_manage` / 角色显示） | `/invitations`、`/members`、`/admin/model-origins`、`/admin/system`、`/projects/{project}/execution/*`、`/projects/{id}/external-clients/*` | 管理员页面不自动暴露任何用户的私人阅读、保险箱或个人 Agent 组 |

---

## 4. SSE、错误码与健壮性硬性规则

开发过程中所有网络层必须统一封装以下状态机（对齐 [`docs/frontend/events-and-streaming.md`](../frontend/events-and-streaming.md) 与 [`docs/frontend/errors.md`](../frontend/errors.md)）：

| 状态 / 错误码 | 客户端强制行为 |
| --- | --- |
| **作业状态** `queued` / `running` | 持续检查 `progress.stage`；进入 `waiting_approval` 或 `paused` 时立即停下来展示人工确认动作，不可误报为进行中 |
| **作业状态** `waiting_authorization` | 明确提示缺少模型执行许可并引导至单层授权确认，**不得与 `waiting_approval` 混为一谈** |
| **运行状态** `unknown` / `partial` | 单独清晰展示：`unknown` 保留原回执并查核对状态，**严禁自动重发收费/非幂等请求**；`partial` 分别展示成功与失败项 |
| **SSE 断线重连** | 先 `GET` 拉最新快照，再用字符串 `cursor` / `Last-Event-ID` 续订；仅在应用事件后推进游标；对 `429/502/503/504` 做指数退避并尊重 `Retry-After`；离开视图时 abort 订阅但**不等于取消后端作业**（取消必须调 `/cancel`） |
| **HTTP `401`** | 中止在途请求、锁定保险箱、清理私密缓存并回到登录门禁 |
| **HTTP `403` / `404`** | 立即清除界面中已失权的原文、批注、预览与缓存，提示权限变更 |
| **HTTP `409`** | 保留用户本地草稿/位置，拉取服务端最新版本让用户显式解决冲突（不静默覆盖） |

---

## 5. 分阶段实施路线与联调验收清单

### 5.1 本地启动 Ferae 联调沙盒（零污染正式库）

在 Ferae 检出目录中启动带确定性模型夹具的隔离沙盒：

```bash
# 1. 启动 Ferae 隔离沙盒（默认端口 4333；Ctrl+C 自动销毁临时库）
npm ci
npm run sandbox -- --fixture

# 2. 验证后端健康与能力发现
curl -fsS http://localhost:4333/health
curl -fsS http://localhost:4333/api/v1/system/status
curl -fsS http://localhost:4333/api/v1/system/capabilities

# 3. （若走 Web SDK 路线或做协议对照）生成独立客户端工具包
npm ci --prefix sdk/client
npm ci --prefix sdk/extension-host
npm run client:build
npm run client:kit -- ../ferae-client-kit
```

### 5.2 五阶段迁移里程碑

| 阶段 | 交付目标 | 验收通过标准 |
| --- | --- | --- |
| **Phase 0：脚手架与协议契约** | 建立独立客户端仓；引入 [`docs/openapi.json`](../openapi.json) 生成强类型 API Client（Rust DTO 或 `@ferae/client`）；固化 Paper & Ink 四套主题 Token 与 10 条 UI 红线；打通登录与 `system/capabilities` | 空窗口连接 `localhost:4333` 完成初始化/登录、读取 `auth/me`、切换账号后内存与缓存彻底清空 |
| **Phase 1：叠纸书库、封面平铺与分块导入** | 落地左侧文件夹树、`view-home` 叠纸项目口袋、`view-folder` 底齐封面平铺 + 列表切换、单骨架屏（CLS = 0）、8 MiB 分块上传与 `import-batches`、书籍 `•••` 单层抽屉 | 新建项目、拖入 PDF/EPUB/Markdown、封面轮询淡入无抖动、暂停/续传大文件、异常文档正确显示 `索引失败` 徽标 |
| **Phase 2：沉浸阅读面与选区研究闭环** | 落地 `view-doc` 纸面阅读（PDF + >256 MB 逐页 PDF + Markdown/RaTeX + EPUB + LaTeX 源码/编译）、悬浮 `≡` 目录、`⌘⇧F` 段落聚焦、`reading-activity`、乐观锁进度与批注、选区 `resolve → analyze` | 刷新后恢复准确修订与最新位置；模拟 409 冲突可安全解决；选区查词/翻译/解析可保存为私人批注并绑定 `analysis_id` |
| **Phase 3：右侧协作栏、保险箱与 `⌘J` 检索** | 落地 `asideCol`（多轮 Thread + 单轮 Stream + 批注 + 引用点击高亮定位）、`⌘J` 全文/混合/知识检索、阅读路径、纯客户端保险箱解锁与 Strict/Temporary/Full 授权切换 | 旧库创建的保险箱跨端字节级互通解锁；Strict 直连不走服务端；点击引用卡片精准滚动并闪烁原文块 |
| **Phase 4：研究画板与 Ferae 扩展能力** | 落地 `view-board`（知识关系图 + 科研假设证据矩阵 + 可视化工作流画布）、Agent 组 SSE 时间线与 `waiting_approval` 显式审批、文档工具与插件目录/隔离宿主 | 画板双击文献直跳原文；科研矩阵过期来源拦截导出；工作流审批与模型授权清晰分离；插件不接触用户 Cookie |

### 5.3 上线前必跑回归矩阵（对齐 [`docs/frontend/testing.md`](../frontend/testing.md) 与 [`docs/architecture/client-handoff.md`](../architecture/client-handoff.md)）

上线前逐项核验并记录服务版本与复现结果：
- **认证与安全**：刷新恢复会话、跨标签页切换账号清空私密缓存、失权后（403）即时抹除已打开原文与预览、恢复密钥一次性抄录门禁、严格模式失败不隐式回退后端。
- **并发与断网**：阅读位置与批注 `409` 冲突保留草稿、SSE 断线按 `Last-Event-ID`/`cursor` 恢复且不重发非幂等任务、上传分片暂停/重启后字节一致续传。
- **阅读与排印**：PDF 归一化 `rects` 跨缩放不偏移、>256 MB 大 PDF 逐页加载内存有界、EPUB 历史 CFI 定位准确、LaTeX 编译失败保留上一版成功 PDF、4 套纸墨主题与单骨架屏无布局抖动。
- **UI 红线复审**：逐屏对照第 2.3 节 10 条去冗余清单（零彩色左边框、无常态绿徽标、零嵌套弹窗、整行可点、仅异常标徽标）。
