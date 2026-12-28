# 从结果回到输入和原文

两种入口使用同一项目的权限。打开「项目交接」中的固定版本查看实际使用的文件，或在「科研」中比较文献、修正主张。均可在没有模型的环境中完成。普通阅读和打开固定版本时不会发起来源图查询。

## 文献比较示例

已有 V2 开发服务、数据库、解析 worker 和可编辑的测试项目时，可以直接上传 [Planck](../examples/evidence-comparison/planck.md) 与 [SH0ES](../examples/evidence-comparison/shoes.md) 两个 Markdown 文件。在「科研」添加假设“两个中心值都低于 70 km/s/Mpc”，选定假设后检索 `Hubble`，为两条证据分别标注支持和反驳。

也可从仓库根目录运行 TypeScript 示例。使用已登录的 Reading 测试账号，将 `VIBE_SESSION` 作为进程环境变量注入，值为本次测试会话的 Cookie 值。不要把它写入源码、浏览器存储、命令行参数或日志。设置 `VIBE_ORIGIN` 为当前受信服务的确切源，`VIBE_PROJECT` 为目标测试项目 UUID。

```bash
node --import tsx examples/evidence-comparison/run.ts
```

示例从公共 API 上传两份摘录并等待解析。它用每次上传返回的文档和修订 ID 读取 `GET /api/v1/documents/{id}/blocks?revision_id=…`，校验整段原文与正文摘要，再调用 `POST /api/v1/projects/{projectId}/science/sources` 核验项目权限、定位和索引指纹。即使项目中有大量同名文献或关键词相同的片段，也只引用本次上传的两个修订。来源在保存前发生变化时会停止，请重新核对。每次运行会新增两份项目文档和一份草稿。示例保留未确认的比较计划和空白主张，便于用户继续。它不会调用模型、批准结论或提交项目知识。

### 用资料库中的两篇完整 PDF

已导入并完成解析时，可用用户刚刚选择的两组文档 ID 和修订 ID，直接在原文页建立引用。先选 [Planck 1807.06209v4](https://arxiv.org/abs/1807.06209v4)，再选 [SH0ES 2112.04510v3](https://arxiv.org/abs/2112.04510v3)。宿主可从 `GET /api/v1/documents/{id}` 的 `revisions` 读取可选修订。沿用上面的会话与项目，示例只新增私有研究草稿。

```sh
node --import tsx examples/evidence-comparison/run.ts --pdf-revisions \
  "$PLANCK_DOCUMENT" "$PLANCK_REVISION" "$SHOES_DOCUMENT" "$SHOES_REVISION"
```

`prepareComparison(api, project, [planck, shoes])` 的两项参数分别是 `{ document_id, revision_id }`。脚本核对指定 arXiv 版本的文件 SHA-256、首页摘要数值与不确定度、原文块哈希和定位。只有相同版本的文件字节才适用，出版社排版、重制或带批注的副本须由研究者在界面自行选证。选错版本、尚未解析或科研接口判定文献已换版时，不会改用最新版本或回退到摘录。比较表内输入 `67.4` 也能定位 PDF 排版拆开的 `67 . 4`，标记保留原始字符。取证时仍按完整原文块核对。在 PDF.js 阅读器中打开已核实的引用时，页面会把首个有效高亮移到视口内。恢复上次阅读时优先使用已保存的页内位置。

复验时将有权使用的两个文件按上述编号命名为 `1807.06209v4.pdf`、`2112.04510v3.pdf`，保存在仓库外，将 `VIBE_PUBLISHED_PDF_DIR` 设为该目录的绝对路径。在隔离测试库就绪后执行

```sh
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx --test tests/domain/example-apps.test.ts
```

脚本不会下载文献。未指定测试目录时完整 PDF 用例会显示跳过，短摘录用例照常执行。

### 从对照表回到原文

1. 打开「科研 → 证据表」，查看同一假设下不同文献的立场。支持、反驳和待核验来自研究者标注。跨文献立场相反时提示复核，系统不判定哪篇论文正确。保存后点编号可返回原文。
2. 手动录入时点「引用对照文献并撰写主张」。脚本已准备好引用时直接打开「研究报告」。检查证据，补充适用条件。可将初始假设修正为“Planck 在基础 ΛCDM 下推断 67.4 ± 0.5，SH0ES 的距离阶梯估计为 73.04 ± 1.04 km/s/Mpc。只有前者低于 70。”这是摘要数值对照，未复算观测或合并估计。
3. 核对「实验计划」，确认后保存。只要有失效引文就需要重新关联。Markdown 报告保留原文、可回跳的定位、文档修订、SourceBlock ID、内容哈希和索引指纹。个人研究与报告可从新会话继续打开。报告中手动实验结果仍然标记为未经验证。
4. 要共享一个已保存的主张，点「提议保存为项目知识」，输入公开标题并检查所选引文。对存在相反立场的证据，默认保留争议标记。只有本人明确确认已说明差异才会去掉标记。最终确认发送标题、有类型标记的主张和至多 16 个来源引用，其他个人草稿、实验结果和备注保持私密。
5. 提议复用 `POST /api/v1/projects/{projectId}/knowledge`。服务只绑定直接关联当前项目的文献，检查修订、内容哈希、定位和索引指纹。需由有权审核者另行确认。默认检索排除提议、争议及失效项。源文献换版不会替换旧引用。项目撤权或解除文档关联后会重新检查原文可见性，已下载的本地文件不能被收回。

示例数据来自 [Planck Collaboration 2020，A&A 641，A6](https://doi.org/10.1051/0004-6361/201833910) 的 [arXiv v4 摘要](https://arxiv.org/abs/1807.06209v4) 和 [Riess 等 2022，ApJL 934，L7](https://doi.org/10.3847/2041-8213/ac5c5b) 的 [arXiv v3 摘要](https://arxiv.org/abs/2112.04510v3)。仓库只收录出处、简短引文及方法说明。指纹对应上传的摘录文件和原文块，不能用来验证整篇论文 PDF。

对照表中的摘录来自当前可读的固定原文，优先显示 Markdown 引文。输入「在对照原文中定位」可逐篇查找术语、数值或单位，例如 `km/s/Mpc`。同一单位可能出现在论文标题和测量结果中。预览省略内容时，点「展开完整引文」可查看该段原文，逐处核对高亮的相同字串。未命中只表示该段没有这串文字。个人备注单独显示，不参与定位。定位词和展开状态不写入研究记录或共享知识。窄屏或打开侧栏后，空间不足时各立场纵向排列，点编号或标题仍可返回原文。Markdown 报告中的立场表按研究者标注生成，编号对应文末完整证据和原始修订。

## 固定版本的来源和影响

在「项目交接」打开产物后点「查看来源与影响」。箭头指向使用了该输入的结果。虚线标出直接或间接沿用旧输入的路径。选中节点可打开固定版本，另看当前版本或编辑前版本，以及工具、环境、摘要和发布时的约束核验编号。

- `input_version_ids` 的顺序和重复位置均保留。由人工或客户端上传的输入关系属于上传方声明。只有成功的执行记录与产物、作者、项目、输入和结果相符时才显示为实际执行。
- `parent_id` 说明编辑历史，`head_id` 是读取瞬间的版本头。两者都不会被当作计算输入。旧输入提示只反映版本变动，不能说明数值有错。
- 工作流图描述计划。这里的箭头来自已经封存的结果，未发布草稿、失败计算、个人工作区和独立 Workbench 版本不出现在图中。

`GET /api/v1/projects/{projectId}/provenance/{id}` 的 `id` 是 Reading 产物版本 UUID。默认 `scope=impact` 返回所选版本、上游、使用它的直接与间接下游，以及下游的其他输入。`scope=inputs` 仅返回所选版本及其依赖。每步限定同一项目。请求超过 512 个版本时返回 413，不会把截断结果当成完整清单。可对具体下游结果只查上游。缺失或不可信关联会阻止导出。

每个节点用 `origin` 标记实际来源。只有 `executor` 带有公开的工具运行记录。其余节点的 `run` 均为 `null`。

| `origin` | 版本如何产生 | 如何继续 |
| --- | --- | --- |
| `upload` | 用户直接保存 | 核对编辑历史和声明的输入 |
| `client_upload` | 获授权的外部客户端发布首版 | 核对其声明的输入 |
| `client_edit` | 用户接受外部客户端的修改提议 | 通过 `parent_id` 检查编辑前版本。沿用原版本的计算输入 |
| `workflow` | 工作流经确认发布报告 | 查看共享输入。需重做时由作者在原工作流中复核并发布 |
| `agent` | 可选平台记录的协作组输出或人工接受的编辑 | 由有权查看该组的成员核对步骤，不能在公共版本页自动重放 |
| `executor` | 项目工具完成实际计算，包括委托运行 | 当前有写入权、工具可用且符合策略时可重跑 |

安装平台表的项目中，协作组的主文件、附属文件和经审阅保存的编辑沿用公共版本。来源查询每张图只检测一次当前数据库 schema。归属、任务状态或产物回执不符时拒绝标注该图。任务阶段、组成员和指令保持私有。工作流中的协作交接只接收当前项目授权范围内的明确版本。

工作流报告必须与已成功任务的项目、作者、产物和发布版本完全匹配。仅给上传文件命名为 `workflow-report` 无法获得该标记。项目成员可以导出封存文件及其共享依赖，清单不返回私人任务 ID、模板、节点参数或审批内容。一个报告可作为其他工具的固定输入，但局部重算若需要重新生成该报告，系统会停止并提示先重做工作流。

外部客户端的授权人记为版本作者。人工接受修改后仍保留客户端来源。撤销授权会阻止后续调用，保留既有版本与审计记录。只有有权查看该客户端审计的授权人或项目管理者，才可通过 `GET /api/v1/projects/{projectId}/external-clients/{clientId}/audit` 核对客户端、请求与审阅者。来源图和 JSON-LD 不包含客户端身份、凭据或提议正文。

以下 TypeScript 可用于已有 Reading 前端，沿用当前会话和 CSRF 处理。导出覆盖指定起点及全部实际输入，不附带其他下游文件或内容。

```ts
import { api } from './src/v2/api';
import { manifest, type Graph } from './src/v2/provenance/lineage';

const graph = await api<Graph>(`/projects/${projectId}/provenance/${versionId}?scope=inputs`);
const jsonld = JSON.stringify(manifest(graph), null, 2);
```

「导出起点复现清单」生成轻量 JSON-LD 元数据。文件有版本、SHA-256、大小、作者和有序依赖，运行有时间、工具版本、环境标识和输出。参数由版本输入提供。若需要内容，按权限单独下载 `GET /api/v1/artifact-versions/{id}/content` 并核验哈希。清单不包含令牌、私有提示、原文件或临时链接，请按项目敏感数据管理。公共运行未记录模型或精确环境镜像时无法从清单推断这些数据。模型结果可追踪，实际重跑还要求绑定可用、版本可读且操作获批。相同输入也不能保证字节完全一致。

## 只重跑受影响的步骤

选中有真实运行记录的节点，默认用当时的输入仅重跑该节点。需要替换参数时，显式勾选旧输入及界面列出的目标版本。程序沿有变化的依赖路径依次重算，复用其余输入。手工修改的中间结果需要用户另行处理。预览工具与环境，确认后每一步调用现有 `POST /api/v1/runs`，保存为新产物，保持旧产物和历史版本不变。工具关闭后仍然可以查看旧结果。

```ts
import { projectClient } from './src/v2/handoff/versions';
import { planReplay } from './src/v2/provenance/lineage';
import { replay } from './src/v2/provenance/replay';

const plan = planReplay(graph, versionId, new Set([oldParameterVersionId]));
const attempt = crypto.randomUUID();
const stop = new AbortController();
// 展示 plan.changes 和 plan.steps，待用户确认后再提交。
const outputs = await replay(projectClient(projectId), projectId, plan, attempt, stop.signal,
  run => console.log(run.id, run.stage));
const newResultId = outputs.get(versionId);
```

同一次操作断线后使用相同的 `attempt` 和相同计划继续。每步有独立幂等键，已提交的请求会取回原任务，后继步骤依赖经过核验的封存版本。审批、授权和刚性约束复用原运行服务，历史批准不会复制。要求专门审批的操作须对新输入申请批准并走带批准编号的运行接口。

### 面板关闭或页面刷新后继续

在同一浏览器标签页，用原账号打开同一项目，回到「查看来源与影响」并选中上次重跑的目标版本。核对计划后点击「继续同一次重跑」。重新打开面板不会自动提交。假设上次明确将 CSV v1 换成 v2，中断期间有人保存了 v3，面板会同时列出原选择 v2 和当前 v3。继续时核对 v2 仍属于原产物，沿用 v2。若要使用 v3，先检查已提交任务，再「放弃续接」并重新选择。

关闭面板会停止后续提交，已入队任务仍可在任务系统查询。中断、失败或取消后可以放弃续接。放弃只清除本次续接信息，需要取消进行中的任务时请用「取消重跑」或 `client.cancel(runId)`。任务失败或已取消时，请先核对原因，再决定是否发起新操作。

浏览器的 `sessionStorage` 按用户、项目和目标版本区分记录，仅保存尝试编号、开始时间、指定的替换版本编号和计划摘要。自开始起 24 小时内可续接，成功或主动放弃后清除。关闭标签页、超时或清除浏览器数据后，请先查任务记录。禁用浏览器存储时，同一次重跑只能在面板仍打开时继续。

### 实现和验证

图查询读取已有 `work_versions`、`research_jobs`、`executor_runs` 和 `version_checks`，没有额外后台调度器或索引任务。展示采用仓库已有的 React Flow 11.11.4（MIT）。[DVC repro](https://dvc.org/doc/command-reference/repro) 提供了以目标和输入变动限定计算范围的思路。[RO-Crate 1.2 provenance](https://www.researchobject.org/ro-crate/specification/1.2/provenance.html) 用对象、工具和结果记录实际操作，清单借鉴其 `CreateAction` 表达方式并增加 `vr:` 版本信息。该清单未打包完整 RO-Crate，也未引入 DVC 运行时或复制第三方实现。

仅在隔离测试数据库上执行。浏览器用例应与 `00-integration.e2e.ts` 处于同一轮测试，复用一次性测试登录。

```bash
npx tsc -p examples/evidence-comparison
VIBE_INTEGRATION_TESTS=1 node --env-file=work/v2-tests/.env --import tsx --test --test-concurrency=1 tests/v2/provenance.test.mjs tests/v2/workflow-provenance.test.mjs tests/v2/evidence-comparison.test.mjs
npx playwright test 00-integration.e2e.ts provenance.e2e.ts evidence-comparison.e2e.ts
```
