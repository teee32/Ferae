# 用 Vue 组件开发 Ferae 隔离工作台

本例使用 Vue `@vue/runtime-core` 3.5.48 的[自定义渲染器](https://vuejs.org/api/custom-renderer.html)实现一阶 RC 低通工具。用户可以设置目标频率、电阻和电容，比较半功率频率和目标频率，保存参数、导出 CSV 和生成固定版本的增益图。计算假定理想电压源及无负载输出，忽略元件误差和寄生参数。浏览器只做解析计算。可用独立 Workbench 和 ngspice 做交叉验证。

## 安装与使用

开发工具在受信的源码检出中运行。以下使用 Node.js 24，从仓库根目录执行。Vue 的三个 npm 包由示例单独锁定，后端默认安装不引入 Vue。

```sh
npm ci
npm ci --prefix server/workbench
npm ci --ignore-scripts --prefix examples/vue-rc
npx --no-install tsc -p examples/vue-rc
node --import tsx --test examples/vue-rc/*.test.ts
mkdir -p work
node --import tsx --import ./scripts/env-development.mjs examples/vue-rc/build.mjs --out work/vue-rc.zip
```

已有输出路径会被拒绝。生成的 ZIP 包括 Vue、业务组件和桥接适配器构成的单个经典 Worker、声明文件、来源说明及三项依赖共用的原始 MIT 许可。检查命令打印的归档和入口摘要，核对本地 `NOTICE.txt` 和 `package-lock.json`。请勿运行陌生归档中的构建命令。

1. 在[接入隔离宿主的客户端](../../docs/frontend/extension-host.md)登录 Ferae。服务须允许插件并启用工作进程。管理员按[插件审核流程](../../docs/plugins/README.md)上传 `vue-rc.zip`，检查入口文件、版本和摘要。授权内容包括 `domain: true`、`skills: []` 和 `frontend: { sha256, tools }`，其中 `sha256` 取已复核的 `ui/main.js` 摘要。`tools` 仅在需要制图时包含 `plot_csv`。核对预备目录并显式启用。
2. 应用在可写项目中挂载 `vue-rc-filter`，下列按钮由示例组件渲染。输入 1000 Hz、10 nF 和 15915.5 Ω，点击「计算频响」。目标偏差是相对于目标频率的有符号百分比。此时没有项目写入。
3. 点击「保存电路参数」，在宿主审阅并确认 JSON。确认「导出频响 CSV」产生的表格来自该参数版本后保存。点击「生成增益图」，核对 CSV 版本、工具及环境后单次批准。图表以等距的对数频率采样点为横轴，以 dB 为纵轴。CSV 第三列保存角度制相位。
4. 可在[写作工作台](../../docs/plugin-frontend-sdk.md)中引用固定 SVG。在原参数版本上把电容改成 22 nF，新的截止频率约为 454.545 Hz。先保存更改，才能导出新的频响。旧图和旧 CSV 不变。原基线过期时可另存副本。保存参数后仍有未保存提醒时，请核对工作台全部输入，再在宿主确认保存范围。

## 开发接口

[renderer.ts](renderer.ts) 把 `defineComponent`、`ref`、`computed`、生命周期和键控列表接到[协议 v1](../../domain-sdk/platform/index.ts)。组件使用 Vue 的渲染函数，每个叶节点由 `block(key, value)` 创建。支持片段与嵌套组件，最终结果是扁平的 SDK 组件列表。一次更新的多个节点变化只发送一次 `render`。不能直接嵌入 HTML、样式表、DOM 模板或其他网页。

字段值在一次真实按钮操作时通过 `onAction` 传入应用。宿主处理布局和主题，示例只在下一次用户动作时采用新的语言，避免窗口缩放丢失尚未提交的字段。可替换 [worker.ts](worker.ts) 中的业务组件，保持协议和宿主检查。适配器属于不可信插件。文件选择、任务批准、脚本身份、版本和授权的最终判定仍由 Ferae 服务和宿主负责。

## 与 Workbench 交换文件

[电路扩展](../../server/workbench/extensions/circuit.ts)的设计和重新调谐工具输出 `circuit.json`。从 Workbench 下载该文件，在 Ferae 项目上传为 JSON 版本，再点击「打开电路参数」。本例只接受同一格式的三项有限数值、原始字段顺序、两空格缩进、LF 及末尾换行。若曾手工编辑过文件，请先核对参数并按格式导出。不会自动继承两个宿主的账号、会话和版本 ID。

安装 ngspice 并加入 `PATH` 后，在根目录执行以下命令。脚本通过真实 Workbench 任务先设计电路，然后修改电容，分别运行原有的 `simulate` 模板。逐点比较 401 个频率上的增益和相位，核对原参数版本和两次不同的目标偏差。没有 ngspice 时该脚本会失败。

```sh
node --import tsx --test examples/vue-rc/verify-spice.mjs
```

要验证独立浏览器交互，按[平台验收说明](../../docs/architecture/platform-validation.md)准备一次性 PostgreSQL、Chromium、两个 SDK 包和本示例的依赖。执行下列测试。驱动会现场构建并安装插件，核对两个电路修订、401 个频率点和图表标签。无需启动产品页面。

```sh
FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test tests/browser/platform-extension-browser.mjs
```
