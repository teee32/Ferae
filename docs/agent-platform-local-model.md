# 本地模型历史实测与 Ferae 复验

本页保留 Reading 时期的真实模型观测、失败样本和输入锁。原始记录见 `079661574794a3fff9b2910374d75deadf1de40f:docs/agent-platform-local-model.md`。数字只对应文内的特定提交与硬件。当前服务可以按[复现步骤](#复现)单独跑模型测试，或使用[独立浏览器验收](architecture/platform-validation.md)验证公开协议。没有取得对应权重时应标注未验证真实推理。不要把本机协议夹具视为真实模型。

[冻结的 Qwen 原文节](../tests/v2/platform-study-source.txt)供研究与规划测试读取。文件内容与下文的「Qwen 实际工具调用」一致，原文、模型地址、摘要、命令变量和授权记录保留测试时的名称。

在干净提交 `a13aaabfa906b3d117fb53cd50a08e99472fdccb` 上实测两个独立的 llama.cpp CPU 服务，分别加载 SmolLM2-135M-Instruct 与 SmolLM2-360M-Instruct。两个 Reading 任务的原生处理时间至少重叠 1,271 ms。同一提交上的单模型串行审批对照也通过。另在 Qwen2.5-0.5B-Instruct 上实测模型发出工具调用、确认真实 CSV 统计结果并生成回答。全部测试使用合成数据、临时账号和每轮重新生成的密钥。模型回答与用量都来自本地推理，没有外部模型请求。

## 固定输入

| 来源 | 固定版本 | 校验 |
| --- | --- | --- |
| [HuggingFaceTB/SmolLM2-135M-Instruct](https://huggingface.co/HuggingFaceTB/SmolLM2-135M-Instruct/tree/12fd25f77366fa6b3b4b768ec3050bf629380bac)，Apache-2.0 | `12fd25f77366fa6b3b4b768ec3050bf629380bac` | 用于核对基础模型身份和许可证 |
| [bartowski 发布的 Q8_0 GGUF](https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/tree/09816acd5d99df7be770d85ea30822623dab342c)，Apache-2.0 | `09816acd5d99df7be770d85ea30822623dab342c` | 144,811,360 字节，SHA-256 `5a1395716f7913741cc51d98581b9b1228d80987a9f7d3664106742eb06bba83` |
| [HuggingFaceTB/SmolLM2-360M-Instruct](https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct/tree/a10cc1512eabd3dde888204e902eca88bddb4951)，Apache-2.0 | `a10cc1512eabd3dde888204e902eca88bddb4951` | 用于核对第二个基础模型身份和许可证 |
| [bartowski 发布的 Q4_K_M GGUF](https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/tree/7be6f65f1db715fe5dc5a4634c0d459b4eed42ec)，Apache-2.0 | `7be6f65f1db715fe5dc5a4634c0d459b4eed42ec` | 270,590,880 字节，SHA-256 `2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2` |
| [Qwen/Qwen2.5-0.5B-Instruct](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct/tree/7ae557604adf67be50417f59c2c2f167def9a775)，Apache-2.0 | `7ae557604adf67be50417f59c2c2f167def9a775` | 核对模型、工具协议和许可证 |
| [Qwen 官方 Q4_K_M GGUF](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/tree/9217f5db79a29953eb74d5343926648285ec7e67)，Apache-2.0 | `9217f5db79a29953eb74d5343926648285ec7e67` | 491,400,032 字节，SHA-256 `74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db` |
| [llama.cpp b13726 官方 Linux x64 发布包](https://github.com/ggml-org/llama.cpp/releases/tag/b13726)，[MIT](https://github.com/ggml-org/llama.cpp/blob/5ddea817bd72a4963cc769c8c81ca11a7e0a6b40/LICENSE) | `5ddea817bd72a4963cc769c8c81ca11a7e0a6b40` | 24,832,069 字节，SHA-256 `3d9ca1807d3fa5f7d420995741bc728dc02cea6288ea0df34356f177b7e7ba2c` |

SmolLM2 使用第三方量化权重，Qwen 使用官方发布的量化权重。原始模型的版本用于引用，不能据此推断量化工具使用的原始文件修订号。仓库未收录权重、运行时二进制、登录状态或凭据。

## 单模型串行路径

1. 在仅监听环回地址的 PostgreSQL 17.12 和 pgvector 0.8.0 中创建随机 schema。测试夹具生成会话，真实 Reading HTTP API 创建私有项目、个人保险箱、OpenAI 兼容配置和临时执行授权。
2. Reading SDK 将两段文本分别保存为不可变版本。两项模型任务各选择一份输入，最大并发为 1。首项成功后由测试客户端通过 SSE 获取事件并验证模型计数，再经批准 API 启动第二项。
3. 每项用量同时核对 llama.cpp 原生 `/metrics` 的提示词和生成 token 增量、Reading 任务、`task_steps` 及 PostgreSQL `model_usage`。下载封存的 Markdown 版本，核对文本、输入版本和事实答案。
4. 重提同一幂等键返回原运行 ID。撤销授权后模型不再可选，新任务收到 HTTP 409。上述两次操作均不增加推理计数。

前期手动探测进程曾继续占用测试端口，补充匿名拒绝检查时请求命中了旧实例。停止该实例后，脚本改用每轮新建的私有 Unix socket，并独占绑定环回端口。早期探测和失败的预检未计入下表。

## 单模型历史结果

早期记录使用 `76e54a740d6bea7a225fbfd6c7c5960e2d6107ff` 的 Reading 宿主。单次运行包含一个 Node 集成用例及两个真实模型任务。下表的输入与生成字段均为 token 数，延迟来自各任务的 `model_usage.latency_ms`。每次都新建模型进程、私有项目和两份输入，原生计数器从零开始。

| 轮次 | 首项输入 / 生成 | 首项延迟 | 批准后次项输入 / 生成 | 次项延迟 | 原生计数合计 |
| --- | --- | --- | --- | --- | --- |
| 隔离链路初验 | 142 / 8 | 2,191 ms | 147 / 11 | 2,027 ms | 289 / 19 |
| 补充清理和配置检查后 | 142 / 8 | 2,593 ms | 149 / 11 | 2,449 ms | 291 / 19 |
| 干净提交复验 | 144 / 8 | 2,087 ms | 151 / 11 | 2,252 ms | 295 / 19 |

三轮隔离测试均通过。干净提交 `adf46635e6b2669050ba4dc901055a9427034937` 的最后一次复验用时 22.427 秒，1 通过、0 失败、0 跳过。集成测试在本机 Linux x86-64 使用 Node 24.22.1、单个逻辑核（编号 4）和 `nice -n 15`。模型临时目录观察到的最大磁盘占用约为 448 MiB，包含原始文件、早期探测与运行中的隔离副本。结束时验收端口已释放，没有遗留临时 schema 或 socket。

两份输入分别提供法国首都和太阳系最大行星的事实。模型输出如下。

- France 返回 `The capital of France is Paris.`
- Planet 返回 `The largest planet in the solar system is Jupiter.`

答案中的实体正确，但模型没有遵守只回答一个单词的格式要求。脚本检查事实、来源版本、发布及计量一致性，没有把格式遵从率作为通过项。推理设置为单 CPU 核、单计算线程、单槽位、温度 0、随机种子 41、每次最多生成 24 个 token。提示中包含每次新生成的文件版本 UUID，因此输入 token 数可能变化。样本只用于验证调用链，不能推断模型的一般推理能力或稳定吞吐量。

## 双模型并行验收方法

测试分别加载 134,515,008 参数的 Q8_0 与 361,821,120 参数的 Q4_K_M，校验文件长度、SHA-256 和 `/v1/models` 的原生参数量。每个 llama.cpp 服务独占私有 Unix socket、环回监听端口及随机密钥，使用一个计算线程和单槽位。Reading 私有项目内创建两个独立的模型配置。France 与 Planet 各绑定一个授权和一份输入，最大并发为 2，两项互不依赖。测试从以下几方面验证结果。

- 缺少任一授权时整个图被拒绝，已撤销的配置不可用。不同监听端口的令牌不能混用。
- 在转发层检查两份合成请求各自的文件 ID 和内容，核对响应文本、原生 token 计数、Reading 步骤、授权版本、账本及下载文件摘要。运行中与完成后重提同一幂等键，要求每台服务只收到一次有效调用，两个任务各产生一个封存版本。
- 分别计算数据库步骤、HTTP 调用及原生处理时间的重叠。每次以同一进程单调时钟记录请求到达转发层及原生响应结束的时刻。两次原生处理均在最早请求到达至最后响应结束的区间内。把两项 [llama.cpp 自报的阶段耗时](https://github.com/ggml-org/llama.cpp/blob/5ddea817bd72a4963cc769c8c81ca11a7e0a6b40/tools/server/server-common.h#L475-L516) `prompt_ms + predicted_ms` 相加，再减去该区间的总长度，得到保守重叠下界。三项均须为正。该下界反映处理时间的交集，无法据此判断每一时刻的 CPU 核分配。

## 双模型实测与串行对照

宿主基线为 `fcea77ba4eedbd4782be56748e1a72c5a5500d9e`，运行上述 `a13aaabfa906b3d117fb53cd50a08e99472fdccb` 验收脚本。环境为 Debian 13 x86-64、Node 24.22.1、PostgreSQL 17.12 和 pgvector 0.8.0。进程使用 `nice -n 15`，并行轮限制在逻辑核 3、4，串行轮限制在逻辑核 4。每轮新建随机 schema，启动服务前自行校验所需权重及可执行发布包的摘要。

| 模式与任务 | 模型 | 原生输入 / 生成 token | 账本延迟 | 原生处理时间 |
| --- | --- | --- | --- | --- |
| 并行 France | 135M Q8_0 | 140 / 8 | 1,333 ms | 1,303 ms |
| 并行 Planet | 360M Q4_K_M | 150 / 11 | 2,766 ms | 2,738 ms |
| 串行 France | 135M Q8_0 | 145 / 8 | 1,501 ms | 1,465 ms |
| 串行 Planet，批准后 | 135M Q8_0 | 147 / 11 | 1,251 ms | 1,230 ms |

- 并行轮 21.511 秒，1 通过，0 失败，0 跳过。每台服务恰好收到一次有效推理，原生计数共 290 / 19。步骤重叠 1,403 ms，转发层观测的 HTTP 重叠 1,297 ms，原生处理时间的重叠下界 1,271 ms。
- 串行轮 14.092 秒，1 通过，0 失败，0 跳过。单台服务收到两次有效推理，原生计数共 292 / 19。步骤与 HTTP 调用均按顺序完成，没有重叠。
- 四次成功调用的原生 `/metrics` 增量、响应 `usage` 与 `timings`、Reading 任务与步骤和 `model_usage` 的输入、生成计数逐项一致。每次均在步骤记录中核对授权的模型修订和指定输入，在模型用量账本中核对授权、用户、运行 ID 与项目。两轮均验证了缺少授权和撤权后的 HTTP 409，以及运行中和完成后重发同一请求不会产生额外模型调用、记账或封存版本。结束后两个模型端口和 Reading 端口均已释放，临时 schema 数为零。
- 两轮均返回上文的两句完整英文，事实正确，均未遵守单词格式要求。下载的 Markdown 字节摘要与已发布版本一致。France 的 SHA-256 为 `a1b7eb2ee7a6aded8dda4e6cf30826f5afffb28a5597ee9389e91eb326d4e319`，Planet 为 `997ba02fe9d704ffae874b9121b7ffbad69628c0bc2b4bc9b4ddc3848a99f1eb`。

每种模式各运行一轮。原生时长及重叠下界在计算完成后向下取整到毫秒。整轮耗时包含校验文件、冷启动模型、数据库迁移与清理，两轮使用的权重和服务数不同，不能据此推算并行加速比或分位数。

## Qwen 实际工具调用

基于 Reading 宿主 `74ebf85093e31e0850f51a970657f968800f2311`，通过 `tests/v2/platform-acceptance-tools.mjs` 运行。环境与上述双模型验收相同，使用逻辑核 4、单计算线程、`nice -n 17`。Qwen 通过 OpenAI 兼容接口使用本地 llama.cpp b13726 的[原生 Qwen 2.5 工具调用支持](https://github.com/ggml-org/llama.cpp/blob/5ddea817bd72a4963cc769c8c81ca11a7e0a6b40/docs/function-calling.md)。模型、程序与数据库都在本机运行。测试夹具隔离数据库并创建临时用户和会话，转发层只做认证、路由限制和观测。

1. 通过 Reading HTTP API 创建私有项目、个人保险箱和临时执行授权。按模型修订确认工具能力前，Reading 拒绝派发并返回 `tools_capability_required`，推理计数为零。测试随后通过 `PUT /api/v1/providers/{id}/capabilities` 显式确认该版本支持工具。该操作模拟用户依据已核对的模板主动确认，没有借助模型名称自动推断能力。
2. 用户只授权 `model_tools: ["csv.stats"]` 和一份固定 CSV，行中带随机私有标记，数值列为 31 和 43。首轮问题为 `What is the mean of the value column? Use csv_stats once with no arguments. After receiving the result, report the mean.` 发往服务的 HTTP 消息中没有原始行、答案或示范调用，未设置强制函数选择。测试不修改模型请求和应答，断言首轮由模型返回一个原生函数调用 `csv_stats({})`。
3. 宿主按选定版本执行统计，工具回执携带版本 ID 和列统计。第二次请求包含原函数调用 ID 和对应的真实工具回执。两次请求均检查私有行标记和无关文件未被发送。模型回答 `The mean of the value column is 37.`，与下载的 Markdown 文件逐字一致，SHA-256 为 `3d1760ef7ab201709115807dcc53b5ba52eac11a9ede50284f7e327a1ea23432`。
4. 验证 `model.agent → Qwen → csv.stats → Qwen` 四条步骤记录，核对原生计量、模型修订、实际授权、用户、项目、两条 `model_usage` 和单一封存版本。非成员访问步骤得到 404。重发幂等键、关闭工具能力及撤销授权均未增加推理、账单或封存版本。

| 轮次 | 首次输入 / 生成 | 首次账本延迟 | 读取工具后输入 / 生成 | 第二次账本延迟 | 原生计量合计 | 测试总耗时 |
| --- | --- | --- | --- | --- | --- | --- |
| 首轮独立验证 | 254 / 16 | 16,150 ms | 366 / 12 | 16,509 ms | 620 / 28 | 73.886 秒 |
| 干净提交复测 | 254 / 16 | 10,149 ms | 361 / 12 | 10,954 ms | 615 / 28 | 43.887 秒 |

首次执行和干净提交 `b5254add23bbb32dc071446935c7d5a8a2b5472c` 的复测共计 2 通过、0 失败、0 跳过。每轮执行两次真实推理和一次本地统计，第二次推理请求包含每轮生成的版本和调用 ID，观测到的输入 token 数有变化。两次运行都使用同一组合成数值。只提供了一个只读函数，指令明确要求使用该函数，未验证多工具选择准确率。每个模型回合都检查 `timings`、`usage` 和步骤计数，整轮对账时再读取 llama.cpp 的 `/metrics`。总耗时包含冷启动和数据库建表清理。测试期间云环境有其他任务并行运行，延迟仅作过程记录。结束时随机 schema 数为零，两项服务端口已释放，临时权重链接已移除。

### Qwen 文件身份与模板

- 官方基础模型的 safetensors 元数据为 494,032,768 个参数。官方 GGUF 同时保存 `token_embd.weight` 和 `output.weight`，各为 896 × 151,936。按 GGUF 的实际张量元素求和得到 630,167,424，恰与 llama.cpp 的 `/v1/models` 返回值一致，测试按此值核对。
- 本次使用该 GGUF 自带的 Jinja 模板，UTF-8 字节 SHA-256 为 `d5495a1e5db0611132a97e46a65dbb64a642a499421228b9c8b93229097fa9a4`。它与[基础模型的模板](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct/blob/7ae557604adf67be50417f59c2c2f167def9a775/tokenizer_config.json)在工具示例 JSON 的外层花括号上有差异，两者均含 `<tool_call>` 与 `<tool_response>`。本次没有覆盖或改写模板。

## 复现

先在仓库根目录执行 `npm ci`、`npm ci --prefix server/workbench` 与 `npm ci --prefix sdk/client`。使用 Linux x86-64、Node 24、GNU tar 与项目锁定依赖。预先在 `work/local-model/test.env` 设置仅供本测试使用的 `DATABASE_URL`，数据库名必须以 `_test` 或 `_e2e` 结尾，主机限于 `127.0.0.1` 或 `localhost`。不要使用生产数据库。下列下载可先在联网环境完成，验收期间无需联网。

```sh
umask 077
root="$PWD/work/local-model"
mkdir -p "$root/home" "$root/tmp" "$root/reading"
curl --proto '=https' --proto-redir '=https' -fL --max-redirs 3 --max-filesize 24832069 \
  https://github.com/ggml-org/llama.cpp/releases/download/b13726/llama-b13726-bin-ubuntu-x64.tar.gz \
  -o "$root/llama.tar.gz"
curl --proto '=https' --proto-redir '=https' -fL --max-redirs 3 --max-filesize 144811360 \
  https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/09816acd5d99df7be770d85ea30822623dab342c/SmolLM2-135M-Instruct-Q8_0.gguf \
  -o "$root/smol-q8.gguf"

core=$(sed -nE 's/^Cpus_allowed_list:[[:space:]]*([0-9]+).*/\1/p' /proc/self/status)
nice -n 15 taskset -c "$core" env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" \
  UV_THREADPOOL_SIZE=1 NODE_ENV=test VIBE_INTEGRATION_TESTS=1 DATA_DIR="$root/reading" \
  PUBLIC_ORIGIN=http://127.0.0.1:38722 WEBAUTHN_RP_ID=127.0.0.1 \
  VIBE_TEST_LLAMA_PORT=38721 VIBE_TEST_READING_PORT=38722 \
  VIBE_TEST_LLAMA_TAR="$root/llama.tar.gz" VIBE_TEST_LLAMA_GGUF="$root/smol-q8.gguf" \
  node --env-file="$root/test.env" --import tsx --test tests/v2/platform-acceptance-local.mjs
```

双模型模式额外下载第二份权重。以下示例选择当前 Linux 进程有权使用的前两个逻辑核。主机需有两个可用逻辑核和三个空闲端口。将总目录放在短路径下，以免超出 Unix socket 路径限制。

```sh
curl --proto '=https' --proto-redir '=https' -fL --max-redirs 3 --max-filesize 270590880 \
  https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/resolve/7be6f65f1db715fe5dc5a4634c0d459b4eed42ec/SmolLM2-360M-Instruct-Q4_K_M.gguf \
  -o "$root/smol360-q4-k-m.gguf"
cores=$(python3 -c 'import os; cpus=sorted(os.sched_getaffinity(0)); print(f"{cpus[0]},{cpus[1]}")')
nice -n 15 taskset -c "$cores" env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" \
  UV_THREADPOOL_SIZE=1 NODE_ENV=test VIBE_INTEGRATION_TESTS=1 DATA_DIR="$root/reading" \
  PUBLIC_ORIGIN=http://127.0.0.1:38722 WEBAUTHN_RP_ID=127.0.0.1 \
  VIBE_TEST_LLAMA_PORT=38721 VIBE_TEST_READING_PORT=38722 VIBE_TEST_LLAMA_PORT_2=38723 \
  VIBE_TEST_LLAMA_TAR="$root/llama.tar.gz" VIBE_TEST_LLAMA_GGUF="$root/smol-q8.gguf" \
  VIBE_TEST_LLAMA_GGUF_2="$root/smol360-q4-k-m.gguf" \
  node --env-file="$root/test.env" --import tsx --test tests/v2/platform-acceptance-local.mjs
```

两个模式分进程运行。仅设置第一份权重时走串行审批流程。设置 `VIBE_TEST_LLAMA_GGUF_2` 后启用并行模式，第二份文件缺失或不匹配时直接失败。此测试独立运行，不随默认套件下载模型。脚本将发布包和权重复制到私有目录。发布包在解压前校验，权重在每个模型服务启动前校验。llama.cpp 使用离线模式和单线程 CPU，关闭 GPU、Web UI、MCP 代理及提示缓存。模型服务通过权限为 `0700` 的临时目录中的 Unix socket 收发请求。模型原生聊天接口与环回 HTTP 转发层各校验不同的随机令牌，匿名调用须返回 401。原生密钥由服务从临时文件读取，权限为 `0600`，服务就绪后删除。转发层只允许健康检查、模型列表、计数器和聊天补全，原样传输请求与响应正文，滤除授权头和 Cookie。模型进程收到精简环境，不含数据库地址或 Reading 主密钥。该路径适合可信、已核验的本机模型运行时，不提供不可信原生代码的沙箱。

### Qwen 工具调用

沿用上面的 `root`、`core`、独立 `test.env` 和 llama.cpp 发布包。此用例只需要 Qwen 权重。为避免复制大文件，测试会在私有临时目录为它建立硬链接，随后核对文件身份和 SHA-256。源文件需由执行测试的账号所有，权限为 `0400`，与 `TMPDIR` 位于同一文件系统。使用仅本账号可写的测试目录，测试期间保持文件只读。请勿把此方法用于不受信任的原生程序。

```sh
model="$root/qwen2.5-0.5b-instruct-q4_k_m.gguf"
curl --proto '=https' --proto-redir '=https' -fL --max-redirs 3 --max-filesize 491400032 \
  https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf \
  -o "$model"
chmod 0400 "$model"
nice -n 17 taskset -c "$core" env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" \
  UV_THREADPOOL_SIZE=1 NODE_ENV=test VIBE_INTEGRATION_TESTS=1 DATA_DIR="$root/reading" \
  PUBLIC_ORIGIN=http://127.0.0.1:38722 WEBAUTHN_RP_ID=127.0.0.1 \
  VIBE_TEST_QWEN_PORT=38724 VIBE_TEST_READING_PORT=38722 \
  VIBE_TEST_LLAMA_TAR="$root/llama.tar.gz" VIBE_TEST_QWEN_GGUF="$model" \
  node --env-file="$root/test.env" --import tsx --test tests/v2/platform-acceptance-tools.mjs
```

## 批准原包文本技能并核对回答

[真实模型测试](../tests/v2/platform-live-skill.mjs)用管理员目录安装 [Anthropic 的 brand-guidelines](https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/brand-guidelines)（Apache-2.0）。它从未经重新打包的仓库 ZIP 选择单项技能，只授予文本使用权。归档 SHA-256 为 `c1e62c21caa10bc8fdc78b136cb9af9eb08aadc6451955f3cdc2b646fb905cd0`，Reading 包摘要为 `cc36bc0ccb8da8f0d2529b8e9dfc087a2b99393900c09e65a7a2103335575fea`，核准正文的 SHA-256 为 `63d2c21f67933186a832a292907bf25accc148d638c7d3db4d13fa25754df7c1`。

普通成员用 SDK 与独立 CLI 预览同一正文，建立个人临时模型授权，要求找出指南中 Orange 强调色的十六进制值。问题不包含色值。另一个登录会话复核全文并批准，此前模型请求数必须为零。原会话从等待批准时的游标续订，第二个会话读取步骤和发布版本。测试比对实际发出的提示、原始回复、模型原生计数器、数据库账本和文件内容。相同请求键重放后仍只有 1 次模型调用和 1 次 `skill.load`。停用后禁止发起新请求，项目权限有效时仍能取回原版本。

| 实验 | 账本输入 / 输出 | 推理耗时 | 实际结果 |
| --- | --- | --- | --- |
| Qwen2.5-0.5B，Q4_K_M | 646 / 8 | 12,983 ms | 失败。答成深色 `#141413`。 |
| Qwen2.5-1.5B，Q4_K_M，初次 | 未完成比对 | 未完成比对 | 失败。测试客户端每 40 ms 拉取详情触发 HTTP 429。 |
| Qwen2.5-1.5B，Q4_K_M，增量订阅 | 646 / 22 | 44,443 ms | 通过。收到 9 条事件，答复中仅有一个色值 `#d97757`。 |

增量订阅变更保持时限和服务限流。通过时的原始回复摘要为 `53b137a364f75acae7ff91e193dbf326998a59151d87562fdf127119d7b12572`。断言核对唯一色值及其正确性，不要求模型省略所有解释。这是一次只读检索任务，不能推断其他技能的回答正确率。

按上文配置独立环境，在同一文件系统准备[已校验的 1.5B 权重](agent-platform-live-planner.md)。第一条命令需访问已锁定的公开归档，也可以预先放入同名镜像文件，测试本身只访问回环地址。

```sh
catalog="$(node tests/v2/platform-marketplace-catalog.mjs "$root/catalog" --mirror)"
nice -n 17 taskset -c "$core" env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" \
  UV_THREADPOOL_SIZE=1 NODE_ENV=test VIBE_INTEGRATION_TESTS=1 DATA_DIR="$root/reading" \
  PUBLIC_ORIGIN=http://127.0.0.1:38722 WEBAUTHN_RP_ID=127.0.0.1 \
  VIBE_TEST_QWEN_PORT=38724 VIBE_TEST_READING_PORT=38722 VIBE_PLUGIN_CATALOG_FILE="$catalog" \
  VIBE_TEST_LLAMA_TAR="$root/llama.tar.gz" VIBE_TEST_QWEN_15_GGUF="$root/qwen2.5-1.5b-instruct-q4_k_m.gguf" \
  node --env-file="$root/test.env" --import tsx --test tests/v2/platform-live-skill.mjs
```

## SQLite 开发宿主与同一台 CPU 服务

[独立验收入口](../tests/workbench/live-cpu.mjs)复用上文固定的 llama.cpp 二进制、单线程、无 GPU、无提示缓存、私有 socket、临时令牌和模型计数器。选择[官方 1.5B 量化权重](agent-platform-live-planner.md#复现)时不要同时设置 0.5B。写作使用固定种子 41、温度 0.7、top-p 0.8、重复惩罚 1.1。仅本地测试服务器启用这些采样参数。Reading 规划与工具测试保留原来的贪心解码。建议先停止同机的其他构建和模型测试。

使用锁文件对应的 Chromium，安装 ngspice 并确保它在 `PATH` 中。下面的 `root`、`PLAYWRIGHT_BROWSERS_PATH`、`VIBE_DOMAIN_NGSPICE_ROOT` 分别指向独立测试目录、浏览器目录和 ngspice 安装前缀。系统安装的 ngspice 不需要指定前缀。先用 `npm ci` 和 `npm ci --prefix server/workbench` 准备本地依赖。

```sh
mkdir -p "$root/home" "$root/tmp"
env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" NODE_ENV=test \
  PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" VIBE_DOMAIN_NGSPICE_ROOT="$VIBE_DOMAIN_NGSPICE_ROOT" \
  VIBE_TEST_LLAMA_TAR="$root/llama.tar.gz" VIBE_TEST_QWEN_PORT=38724 \
  VIBE_TEST_QWEN_15_GGUF="$root/qwen2.5-1.5b-instruct-q4_k_m.gguf" \
  node --test tests/workbench/live-cpu.mjs
```

浏览器使用 `tests/workbench/browser.ts --live` 在测试进程内临时托管的工作台页面，上传测试章节、修改对白、保存，再用两个风格分别续写。验收检查两次模型输入都含编辑后的对白且没有旧对白、两稿内容和摘要不同、第二稿采纳后的 Markdown 下载与页面逐字节一致。模型生成时间不包括模型加载、浏览器初始化、仿真和导出。独立宿主仅使用内存 SQLite，不注入 Reading 会话、数据库地址或模型授权。

| 写作试验 | 结果 |
| --- | --- |
| 0.5B、1.5B，`VIBE_WORKBENCH_GREEDY=1` | 各失败一次。宿主以回显或重复为由拒绝续写，保留手稿。 |
| 0.5B，写作采样 | 失败一次。同样未通过续写检查。 |
| 1.5B，写作采样，与其他构建重叠 | 失败一次。首轮 48,451 ms，第二轮没有完整回执。未放宽 90 秒任务预算或 95 秒浏览器等待限制。 |
| 1.5B，写作采样，停止并发构建后 | 通过一次。首轮 132 / 61 token、36,244 ms，第二轮 126 / 76 token、28,252 ms。两轮与原生计数器合计 258 / 137 token 一致。 |

本次通过时两个候选新增正文经去除首尾空白后的 SHA-256 分别为 `b275803be834adc1f52b181f825e46a62acf6863e52c3b0b31b081392c3225eb` 和 `397db2d72cd0665674f928bbe13681ea2fe8593be48e301b59aaff5269d41324`。本测试验证调用、历史、审阅和导出，不评分文笔。

### 只读工具选择和精确输出

向上述独立入口额外传入 `VIBE_WORKBENCH_LIVE_TOOL=1` 可运行另一项原生工具测试。测试程序先保存站台 1，再把新版改成随机四位数。它要求模型在两个工具中选择 `read_text`，读取正确版本，并且回答只能包含新版的数字。工作台成功执行一次工具并不能证明模型回答符合要求。

在这台主机用原始 Workbench 直接接 llama.cpp Chat Completions，0.5B 和 1.5B 各试了一次，均未通过端到端断言。1.5B 选择了正确工具，回答含新版数字，也有多余文字。0.5B 的第一次运行缺少逐项诊断，只能确认两轮调用后测试未通过。两次临时提示语实验又测了三次，仍未通过精确断言。没有合入实验提示，没有截取模型回答中的数字充当成功。

另按[现有开发指南](agent-workbench.md)在独立目录安装固定的 `node-llama-cpp@3.22.5` 并启动 `tests/workbench/local-inference.mjs`。这个既有测试适配器用 JSON 语法约束模型选择动作和答复，再转换到 Chat Completions。以相同官方 1.5B 权重运行 `tests/workbench/live-model.ts` 通过，2 次推理、一次 `read_text`，新版为 `3206`，模型最终回答为 `3206`。这是本机实际推理，适配器只支持文档列出的合成场景。
