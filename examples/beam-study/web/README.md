# 独立悬臂梁对比页

这个页面只需要浏览器、Ferae 公开 SDK 和有权访问的项目。它固定梁长、材料和载荷，允许切换截面宽度。每次计算都会保存模型、求解结果、CSV、图和报告的版本。

## 启动

先按独立工程根目录的 README 安装依赖。请管理员启用 `FERAE_BEAM_ENABLED=true`、`plot_csv` 和运行这些任务的工作进程。使用已注册通行密钥且对试验项目有写权限的账号。首次计算前在客户端的工具目录确认项目可用的执行环境。

以下示例假定 API 在 `http://localhost:3000`，独立静态页在 `http://localhost:4173`。服务端设置 `PUBLIC_ORIGIN=http://localhost:3000`、`WEBAUTHN_RP_ID=localhost` 和 `FERAE_CLIENT_ORIGINS=http://localhost:4173`，然后重启服务。在独立工程根目录运行以下命令。

```sh
FERAE_BEAM_ORIGIN=http://localhost:3000 npm run build:beam
python3 -m http.server 4173 --bind 127.0.0.1 --directory examples/beam-study/web/dist
```

浏览器打开 `http://localhost:4173/?project=PROJECT_UUID`，将 `PROJECT_UUID` 替换成有权访问的项目编号。未登录时点「通行密钥登录」。网页从会话接口获取身份，由 SDK 随请求发送 Cookie 和防跨站请求令牌。链接里只放项目和报告编号。构建时只使用公开的 API 源地址，页面不会从查询参数选择服务。

若前后端同源，可直接执行 `npm run build:beam`，让反向代理把 `/api/v1` 发给 Ferae。只发布 `dist` 中的三个文件。严禁对外提供整个独立项目目录、`work`、环境文件或密钥。正式站点使用 HTTPS。分端口或分子域时，两端使用相同协议且均在通行密钥 RP 的范围内，后端逐个列出可信源。不要混用 `localhost` 和 `127.0.0.1`。启用单机同源模式时采用同源反向代理。

## 核验

1. 先算 40 mm，再算 44 mm。自由端挠度应由约 0.07117 mm 降至 0.06470 mm，梁质量由 2.700 kg 增至 2.970 kg。
2. 分别下载 CSV。每份应有表头和 17 个节点。点击报告版本编号可在新标签页打开固定的旧版。带有 `#report=` 的地址可以收藏，重开时重新检查权限。
3. 「另起一组」开始新的版本链，保留已有报告。若任务中断，先在项目客户端查询已提交的任务和已保存版本。若要求审批，在受信项目客户端核对具体工具和输入后申请并等待授权。

算例使用 16 个 Euler–Bernoulli 梁单元、小挠度假设和端部 5 kg 试验质量，忽略自重与剪切变形。结果用于教学，安全承载能力需独立验证。
