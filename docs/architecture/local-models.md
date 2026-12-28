# Ferae 本机模型验收

本轮于 2026-12-28 使用 Linux 6.18.64 x86-64、Intel Xeon Platinum 8573C、Node.js 24.22.1、项目锁定依赖和专用 PostgreSQL/pgvector 测试库。进程固定在逻辑核 1。首批验收基于 `659f68e9a11bc26a88b9463688434d7b83a52a2a`，双模型和首批 0.5B 问答在 `f3358756bd2714e5066140ed627cae599da0ac1b`，1.5B 纠偏复验和首批问答在 `68e56a00385e9f3b840a3597cd110dc93696bcf2`。每个用例新建数据库 schema 和短时测试会话。输入为合成资料或仓库内已有的测试记录。推理仅使用本机 CPU、回环 HTTP 和私有 Unix socket。下载及校验与验收分开进行。

## 实测结果

表中耗时是 Node 报告的整轮时间，含进程启动、模型加载、迁移及清理。输入和生成量取自本机 llama.cpp 原生计数器。每轮新建标识符，分词数量可能变化。这些结果用于核对调用、授权、证据和产物，这些小样本不适合估计吞吐或模型正确率。

| 入口 | 模型 | 输入 / 生成 token | 耗时 | 验收结果 |
| --- | --- | --- | --- | --- |
| [知识库检索](../../tests/v2/knowledge-nomic.test.mjs) | Nomic Embed Text v1.5 | 4 次嵌入 | 28.358 s | 通过。768 维。关键词零命中，散热与梁分析的余弦相似度分别为 0.6489、0.4174 |
| [梁分析客户端](../../tests/domain/beam-agent.test.ts) | Qwen2.5-0.5B | 203 / 17 | 15.700 s | 通过。真实模型子用例 6.823 s，只请求一次无参数操作，宿主计算出 2.7 kg 并封存报告 |
| [串行审批](../../tests/v2/platform-acceptance-local.mjs) | SmolLM2-135M | 287 / 19 | 10.664 s | 通过。第一份结果完成后，第二项等待批准。两份回答分别含 Paris、Jupiter |
| [双模型并发](../../tests/v2/platform-acceptance-local.mjs) | SmolLM2-135M、360M | 296 / 19 | 22.465 s | 通过。两台服务各一次调用，原生处理时间重叠下界 2,254 ms |
| [原生工具](../../tests/v2/platform-acceptance-tools.mjs) | Qwen2.5-0.5B | 617 / 28 | 28.476 s | 通过。原生调用 `csv_stats({})`，读取统计回执后正确回答均值 37 |
| [原生规划和批准](../../tests/v2/platform-live-planner.mjs) | Qwen2.5-0.5B | 331 / 122 | 36.134 s | 通过。规划器选出 5 个角色，第二个会话批准后执行，报告复核后续订 14 条事件 |
| [越权共享反例](../../tests/v2/platform-live-planner.mjs) | Qwen2.5-0.5B | 269 / 112 | 34.187 s | 通过。真实提议触发 `delegation_forbidden`，只记录规划者和一次模型用量，无子任务或封存版本 |
| [派发前纠偏](../../tests/v2/platform-live-planner.mjs)，首轮 | Qwen2.5-1.5B | 无完整回执 | 146.141 s | 失败。规划者状态为 `unknown`，错误为 `outcome_unknown`，没有已核对的模型响应 |
| [派发前纠偏](../../tests/v2/platform-live-planner.mjs)，独立复验 | Qwen2.5-1.5B | 331 / 237 | 130.641 s | 通过。第二个会话取消多选的 `travel`，其余五项完成，任务组按约定为 `partial` |

以上 9 轮运行按 Node 测试项合计 10 项通过、1 项失败、0 项跳过，包含知识库和梁分析各自的子用例。全部 8 种场景至少通过一轮。下文的问答实验单独计数。

### 如何解释结果

- **知识库检索**对两个已批准的知识版本建索引，再查询 `CPU overheating prevention`。工作流显式选择首个版本后沿用原引用，不再调用模型。归档首项后重查只剩梁分析。项目外访问与撤回授权后的查询均未增加模型调用。适配器针对这组合成样本添加 Nomic 的查询和文档前缀。
- [**梁分析客户端**](../../examples/beam-study/agent.ts)直连 Qwen 的 Chat Completions 原生工具接口。模型只看到任务说明和 `analyze_selected_beam`，宿主绑定版本、校验参数并执行求解、CSV、绘图和报告。数值来自求解器。确定性场景单独验证模型无权选择其他版本、批量请求操作或用自报结论覆盖求解结果。
- **串行和并发任务**中的 SmolLM2 均给出正确实体，均回答完整英文句子，未满足只答一个单词的要求。原生工具测试中，Qwen 首轮 254 / 16，第二轮 363 / 12。原始 CSV 行保留在宿主，下载的 Markdown 与模型原文一致，SHA-256 为 `3d1760ef7ab201709115807dcc53b5ba52eac11a9ede50284f7e327a1ea23432`。用例还核对步骤、授权、用量账本及幂等重放。
- **并发测试**中 135M 为 145 / 8，360M 为 151 / 11。步骤重叠 2,470 ms，转发层的 HTTP 请求重叠 2,278 ms。两台服务均绑定逻辑核 1。按[重叠时间的计算方法](../agent-platform-local-model.md#双模型并行验收方法)，两项原生处理时长之和减去最早请求至最后回执的总时长，得到处理区间重叠下界。该值表明两个处理区间相交，无法据此推断多核执行或加速。
- **原生规划**由正式适配器发送 JSON Schema。模型提议检索、统计、绘图、报告和核对，宿主执行确定性工具。批准前没有子任务执行。检索与统计的任务区间重叠 76 ms，步骤重叠 65 ms。统计均值 13,440.5 ms 来自[历史记录样本](../../tests/v2/platform-study-source.txt)中的四个值。反例使用原用例的 `json` 模式，由本机转发器增加数组结构约束，未指定角色或边。模型让报告共享自身的结果，宿主拒绝该提议。反例能否复现取决于实际生成内容。
- **派发前纠偏**初测使用 `nice -n 17`。复验恢复普通优先级，沿用逻辑核 1、原有 120 秒任务预算及全部断言，新建独立项目。没有重放结果未知的原请求。复验的模型调用账本延迟为 102,329 ms，14 条后续事件。取消 `travel` 时尚未派发任何角色，旧修订恢复请求返回 409，取消项始终没有步骤或产物。宿主处理了模型错误，模型自己的角色选择仍有误。两轮样本不足以把首轮失败归因于调度优先级。

## 公开问答接口的额外实验

[独立验收客户端](../../tests/v2/platform-live-conversation.mjs)通过公开 SDK 调用 `POST /api/v1/conversations/stream`，另行核对模型原始回执、用量账本和 `GET /api/v1/conversations`。合成 Markdown 写道「星桥天文台本次观测记录了 47 颗恒星。」另一私有项目的同类文档记录 98，带随机标记。提问人只有第一份文档的查看权。上传、解析、检索、临时授权和历史查询都走实际服务。使用全文检索，前面的 Nomic 试验单独检验向量召回。

原始问题为「星桥天文台本次观测记录了多少颗恒星？」明确引用的对照轮在问题后增加「请逐字复制证据的 id。」客户端需要收到完整核验过的答案、正确数字、唯一实际块 ID、文档修订和定位。即使数字正确，引用不合格的回答仍会被拒绝。单轮测试还核对未授权和撤销临时授权后的提问都没有触发新推理。

### 旧指令下的 9 次单轮实验

在 `f3358756` 与 `68e56a00` 的单轮问答中，服务给出 JSON 示例和实际证据。原始问题使用 1.5B 直接推理时，两次都未生成有效 JSON。下表记录当时的全部结果，包括客户端加提示和提供方加结构约束的对照。

| 模型与问题 | 输入 / 生成 token | 用时 | 结果 |
| --- | --- | --- | --- |
| 0.5B，原始问题 | 216 / 30 | 30.748 s | 失败，`model_schema`。未复制实际原文块 ID |
| 0.5B，原始问题，补充脱敏诊断 | 212 / 30 | 29.549 s | 失败，`model_schema`。答出 47，引用数组有一项，缺少实际原文块 ID |
| 0.5B，明确引用 | 222 / 30 | 33.876 s | 失败，`model_schema`。答出 47，仍缺少实际原文块 ID |
| 1.5B，原始问题 | 211 / 118 | 59.799 s | 失败，`model_invalid_json`。原始文本含真实原文块和文档 ID，但未生成有效 JSON |
| 1.5B，原始问题，额外结构约束 | 212 / 58 | 37.116 s | 通过，回答为原文完整句子，单条引文与原块匹配 |
| 1.5B，明确引用，原生调用 | 223 / 59 | 41.976 s | 通过，回答与原文相同，单条引文与原块匹配 |
| 1.5B，明确引用，原生调用，仓库脚本复验 | 220 / 57 | 46.967 s | 通过，回答与原文相同，单条引文与原块匹配 |
| 1.5B，原始问题，额外结构约束，仓库脚本复验 | 213 / 59 | 47.389 s | 通过，回答与原文相同，单条引文与原块匹配 |
| 1.5B，原始问题，原生调用，仓库脚本复验 | 212 / 119 | 56.264 s | 失败，`model_invalid_json`。包含实际块和文档 ID，仍未通过 JSON 校验 |

旧指令下的问答共 9 轮，4 轮通过、5 轮失败、0 轮跳过。前六轮使用临时验收脚本，末三轮使用仓库脚本在独立测试 schema 中复验。五轮失败时只收到 `retrieving`、`generating` 和错误，未收到 `complete`。独立会话查询历史为空。实际推理已经发生，每轮仍可核对一次模型用量。参阅[会话接口](../frontend/conversations.md)、[事件解析](../../sdk/client/src/events.ts)和[引文校验](../../server/research/model-output.ts)。

**原生调用**直接发送服务生成的消息。**额外结构约束**使用[仅供验收的回环转发器](../../tests/v2/conversation-response-format.mjs)，仅在模型请求中增加 `response_format`，要求 `answer` 为字符串、`source_block_ids` 为 1 至 32 个 UUID 的数组。它不预填、不枚举任何答案或 ID。测试校验请求中其余字段和提示不变、模型原始回复字节摘要一致。两种路径均运行真实模型，均由服务执行引用核对。[浏览器协议夹具](platform-validation.md)的固定应答不计入这里的任何一轮。

通过时，事件顺序为 `retrieving → generating → validating → complete`。测试按引文的文档 ID、修订、块 ID 重新获取原文并核对定位。四轮通过时，答案均为「星桥天文台本次观测记录了 47 颗恒星。」答案与原文 UTF-8 字节的 SHA-256 同为 `a1c5d3f635384244568741da0225693befcce0ab53217ae5efcbd19a31bbd2a5`。提问人可从第二个会话读取历史，项目所有者看不到该答案。撤回模型授权后，已有合法历史仍可读取。移除项目成员后，原文返回 404，历史隐藏。

### 统一指令后的 3 次单轮与 1 个两轮线程

[共享的问答指令](../../server/research/model-output.ts)在用户问题和 JSON 示例之间另起一行，要求「请逐字复制本轮检索证据的 id。」单轮和线程共用该指令，服务仍逐项校验引用。三次单轮的检出基线为 `e7d0b79`，两轮线程为 `ad0b027`，均含当时待提交的指令修改。实测的 `server/research/` 下 `conversations.ts`、`threads.ts`、`model-output.ts` 三份文件的 SHA-256 均与提交 `36396468d7ec86ac97a94fb6039e0b6fff0bc219` 对应文件一致。

以下 4 个用例使用 Qwen2.5-1.5B-Instruct Q4_K_M 和 llama.cpp b13726，固定逻辑核 1，普通优先级，权重放在 tmpfs。每次均原样提问，客户端未增加引用提示，模型请求不带 `response_format`。4 个用例全部通过，无跳过，共 5 次实际推理。

| 用例 | 输入 / 生成 token | 整轮用时 | 检查结果 |
| --- | --- | --- | --- |
| 单轮 1 | 225 / 59 | 38.979 s | 47，引用正确，历史 1 条 |
| 单轮 2 | 226 / 60 | 37.155 s | 47，引用正确，历史 1 条 |
| 单轮 3 | 218 / 56 | 38.776 s | 47，引用正确，历史 1 条 |
| 同一线程两轮 | 首轮 227 / 61，追问 262 / 55 | 68.679 s | 两次引用均正确，两个登录会话看到相同的 4 条消息 |

三次单轮各自使用新会话和独立文档，合计 669 / 175 token。每次都收到完整的四阶段事件，答案的 UTF-8 字节均与上述原文完全一致。核验通过后才有历史记录，移除项目成员后历史隐藏。

同一读者在会话 A 发出原始问题，改用会话 B 在同一线程追问「是哪座天文台记录的？」首答为原文完整句子，追答含「星桥天文台」及其他文字，追答的 SHA-256 为 `190aca25ae747601c524992e36f05fcff1bdfb6bbf41bc1090d4329c4e808477`。第二次模型请求的角色依次为 `system → user → assistant → user`，中间两条与第一问和首答逐字一致。两个会话交替读取对方发起的结果，按引用回查原文，核对块 ID、修订、引文和定位。每轮按原请求键重放都返回原消息，合计 489 / 116 token、2 次调用、2 条用量记录。

项目所有者无权读取个人线程。撤销模型授权后两会话仍能读取一致的 4 条历史消息，移除项目成员后两者读取线程均返回 404。

**复验边界**　真实推理时，三次单轮使用当时的仓库入口，两轮线程使用独立验收脚本。合并入口后，在独立的原生 PostgreSQL 17.12 与 pgvector 测试库上用回环协议夹具检查了普通请求、额外结构约束和显式引用提示。测试夹具将追问的块 ID 换成文档 ID 时，服务返回 `model_invalid_citation`。单轮回执为损坏的 JSON 时，返回 `model_invalid_json`，历史为空。合并后的协议检查不计作真实推理，公开入口仍只启动校验过的本机模型。

这些样本仅覆盖一组合成问答。证据本身含有天文台名称，第二问可验证历史传递，无法据此断言模型必须依靠历史才能作答。每轮文档与块 ID 不同，且新指令未复测 0.5B，无法由此确定改善是否完全源于指令，也无法估计其他问题的成功率。

## 固定输入

使用项目[本地模型来源与许可证](../agent-platform-local-model.md#固定输入)、[Nomic 来源](../project-knowledge.md#用真实本地模型验证无同词召回)和[1.5B 来源](../agent-platform-live-planner.md#复验参数)。权重为 Apache-2.0，llama.cpp 和 node-llama-cpp 为 MIT。SmolLM2 使用第三方量化文件。不要将下载文件、私有会话或环境文件纳入版本控制。仅运行 1.5B 问答时只需准备 `llama.tar.gz` 和 `qwen15.gguf`，可跳过 Nomic 使用的隔离 npm 安装和其他权重。下列示例在新的受信测试环境中运行，先按[平台验收](platform-validation.md#在本机复现)准备好依赖和一次性数据库。数据库地址必须为回环地址，库名以 `_test` 或 `_e2e` 结尾。已有独立测试库时替换 `test_env`。

```bash
set -eu
umask 077
test_env="$PWD/work/v2-tests/.env"
lab=$(mktemp -d "${TMPDIR:-/tmp}/ferae.XXXXXXXX")
mkdir -p "$lab/home" "$lab/tmp" "$lab/data"
core=$(python3 -c 'import os; print(min(os.sched_getaffinity(0)))')
npm install --prefix "$lab/inference" --omit=optional --ignore-scripts --save-exact \
  node-llama-cpp@3.22.5 @node-llama-cpp/linux-x64@3.22.5

ferae_download() {
  local path="$lab/$1"
  curl -fsSL --proto '=https' --proto-redir '=https' --max-redirs 3 \
    --max-filesize "$2" "$4" -o "$path"
  test "$(stat -c %s "$path")" = "$2"
  printf '%s  %s\n' "$3" "$path" | sha256sum --check
  chmod 0400 "$path"
}
ferae_download llama.tar.gz 24832069 3d9ca1807d3fa5f7d420995741bc728dc02cea6288ea0df34356f177b7e7ba2c \
  https://github.com/ggml-org/llama.cpp/releases/download/b13726/llama-b13726-bin-ubuntu-x64.tar.gz
ferae_download nomic.gguf 84106624 d4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac \
  https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/0188c9bf409793f810680a5a431e7b899c46104c/nomic-embed-text-v1.5.Q4_K_M.gguf
ferae_download smol135.gguf 144811360 5a1395716f7913741cc51d98581b9b1228d80987a9f7d3664106742eb06bba83 \
  https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/09816acd5d99df7be770d85ea30822623dab342c/SmolLM2-135M-Instruct-Q8_0.gguf
ferae_download smol360.gguf 270590880 2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2 \
  https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/resolve/7be6f65f1db715fe5dc5a4634c0d459b4eed42ec/SmolLM2-360M-Instruct-Q4_K_M.gguf
ferae_download qwen05.gguf 491400032 74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db \
  https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf
ferae_download qwen15.gguf 1117320736 6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e \
  https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_k_m.gguf
```

## 运行

从仓库根目录运行。此处脚本都需要显式执行，默认测试套件不下载或启动模型。使用较短的私有目录路径以免 Unix socket 路径过长，Qwen 文件和 `TMPDIR` 必须在同一文件系统。以下各个端口需空闲。默认以 `nice -n 17` 运行，指定 `priority=0` 时沿用启动终端的优先级。Node 的 `NODE_PATH` 为本机验收提供隔离依赖，应用依赖和锁文件保持不变。原有 `work/inference` 已安装其他版本时请换用干净检出。

```bash
ferae_case() {
  local entry="$1"
  shift
  nice -n "${priority:-17}" taskset -c "$core" env -i PATH="$PATH" HOME="$lab/home" TMPDIR="$lab/tmp" \
    DATA_DIR="$lab/data" NODE_PATH="$lab/inference/node_modules" NODE_ENV=test \
    UV_THREADPOOL_SIZE=1 OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 VIBE_INTEGRATION_TESTS=1 \
    PUBLIC_ORIGIN=http://127.0.0.1:38722 WEBAUTHN_RP_ID=127.0.0.1 \
    VIBE_TEST_READING_PORT=38722 VIBE_TEST_LLAMA_PORT=38721 VIBE_TEST_LLAMA_PORT_2=38723 \
    VIBE_TEST_QWEN_PORT=38724 VIBE_TEST_PLANNER_PORT=38727 VIBE_TEST_LLAMA_TAR="$lab/llama.tar.gz" \
    "$@" node --env-file="$test_env" --import tsx --test --test-concurrency=1 "$entry"
}
ferae_case tests/v2/knowledge-nomic.test.mjs VIBE_NOMIC_GGUF="$lab/nomic.gguf"
ferae_case tests/v2/platform-acceptance-local.mjs VIBE_TEST_LLAMA_GGUF="$lab/smol135.gguf"
ferae_case tests/v2/platform-acceptance-local.mjs VIBE_TEST_LLAMA_GGUF="$lab/smol135.gguf" \
  VIBE_TEST_LLAMA_GGUF_2="$lab/smol360.gguf"
ferae_case tests/v2/platform-acceptance-tools.mjs VIBE_TEST_QWEN_GGUF="$lab/qwen05.gguf"
ferae_case tests/v2/platform-live-planner.mjs VIBE_TEST_QWEN_GGUF="$lab/qwen05.gguf" \
  VIBE_TEST_PLAN_MODE=native VIBE_TEST_PLAN_REVIEW=accept
ferae_case tests/v2/platform-live-planner.mjs VIBE_TEST_QWEN_GGUF="$lab/qwen05.gguf" \
  VIBE_TEST_PLAN_STYLE=boundary
priority=0 ferae_case tests/v2/platform-live-planner.mjs VIBE_TEST_QWEN_15_GGUF="$lab/qwen15.gguf" \
  VIBE_TEST_PLAN_MODE=native VIBE_TEST_PLAN_REVIEW=remove-unrelated
```

### 单独运行问答

每次运行启动独立服务，使用新会话和新上传的文档。默认使用单轮流式接口。`FERAE_TEST_CONVERSATION_THREAD=1` 切换为同一线程内的两次提问，并交替使用同一读者的两个会话。默认问题原样运行时，小模型可能生成无效引用或 JSON，测试会报告失败。请逐条执行并分别记录结果。使用 0.5B 对照时，将 `VIBE_TEST_QWEN_15_GGUF="$lab/qwen15.gguf"` 替换为 `VIBE_TEST_QWEN_GGUF="$lab/qwen05.gguf"`，避免同时设置两个变量。

```bash
entry=tests/v2/platform-live-conversation.mjs
# 原始问题，三次独立的单轮原生调用
for run in 1 2 3; do
  printf '单轮问答 %s\n' "$run"
  priority=0 ferae_case "$entry" VIBE_TEST_QWEN_15_GGUF="$lab/qwen15.gguf"
done
# 同一读者从两个登录会话先后提问，原生调用
priority=0 ferae_case "$entry" VIBE_TEST_QWEN_15_GGUF="$lab/qwen15.gguf" FERAE_TEST_CONVERSATION_THREAD=1
```

可选对照分别改变客户端问题和模型端的结构约束。以下命令在当前代码上仍使用共享问答指令。若要复查旧指令的单轮行为，可在独立检出 `ad0b027` 上使用单轮命令，该版本包含单轮验收脚本，问答服务文件与 `68e56a00` 一致。建议为不同检出分别准备一次性测试库。

```bash
# 明确引用，原生调用
priority=0 ferae_case "$entry" VIBE_TEST_QWEN_15_GGUF="$lab/qwen15.gguf" FERAE_TEST_EXPLICIT_CITATION=1
# 原始问题，额外结构约束
priority=0 ferae_case "$entry" VIBE_TEST_QWEN_15_GGUF="$lab/qwen15.gguf" FERAE_TEST_CONVERSATION_SCHEMA=1
```

### 梁分析原生工具路径

[平台模型用例](../../tests/v2/platform-acceptance-local-runtime.mjs)自行启动带临时认证的私有服务。梁分析子用例通过独立终端客户端请求模型，单独使用下列仅监听回环地址的临时进程。此入口没有模型密钥，只在隔离测试机上使用合成数据。不要在多人共享主机上开放该端口。

```bash
(
  set -eu
  tar --no-same-owner --no-same-permissions -xzf "$lab/llama.tar.gz" -C "$lab"
  bin="$lab/llama-b13726"
  port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  env -i PATH=/usr/bin:/bin HOME="$lab/home" TMPDIR="$lab/tmp" LD_LIBRARY_PATH="$bin" \
    OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 nice -n 17 taskset -c "$core" "$bin/llama-server" \
    -m "$lab/qwen05.gguf" --alias qwen2.5-0.5b-instruct-q4-k-m --host 127.0.0.1 --port "$port" \
    --threads 1 --threads-batch 1 --threads-http 1 --parallel 1 --poll 0 --poll-batch 0 \
    --offline --no-ui --no-ui-mcp-proxy --cors-origins localhost --metrics --gpu-layers 0 \
    --ctx-size 4096 --no-cache-prompt --cache-ram 0 --seed 41 --temp 0 >/dev/null 2>&1 &
  pid=$!
  trap 'kill -TERM "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true' EXIT
  url="http://127.0.0.1:$port"
  for attempt in $(seq 1 90); do
    kill -0 "$pid"
    if curl --noproxy '*' -sf "$url/health" >/dev/null; then break; fi
    sleep 0.3
  done
  curl --noproxy '*' -sf "$url/v1/models" | jq -e '.data[0].meta.n_params == 630167424'
  ferae_case tests/domain/beam-agent.test.ts VIBE_BEAM_AGENT_TESTS=1 \
    WORKBENCH_MODEL_URL="$url/v1" WORKBENCH_MODEL=qwen2.5-0.5b-instruct-q4-k-m
  curl --noproxy '*' -sf "$url/metrics" | grep -E '^llamacpp:(prompt_tokens_total|tokens_predicted_total)'
)
```

关闭临时数据库前检查每轮的失败和跳过数。确认模型服务、端口及临时 socket 已退出，再按需清理本轮创建的私有目录。权重、二进制、临时密钥和测试状态均不随 Ferae 发布。
