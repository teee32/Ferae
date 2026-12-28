# Ferae 文档

Ferae 是可自托管的知识、研究和 AI 工作平台。主服务独立提供版本化 API。阅读器、工作台、管理页和领域应用可以各自发布。

| 想做什么 | 从这里开始 | 继续阅读 |
| --- | --- | --- |
| 在独立工程接入服务 | [前端指南](frontend/README.md) · [给 AI 编程代理](frontend/AI-INTEGRATION.md) | [浏览器联调](frontend/quick-start.md) · [独立验收客户端](../examples/acceptance/README.md) |
| 查接口、字段、错误和流 | [API 版本与契约](api/README.md) · [主服务 OpenAPI](openapi.json) | [接口目录](api/operations.md) · [请求示例](api/requests.md) · [字段](api/fields.md) · [错误码](api/error-codes.md) · [事件](api/events.json) |
| 安装客户端工具 | [公共 SDK](sdk/README.md) · [TypeScript 用法](frontend/sdk.md) | [命令行与原生文件](sdk/native-cli.md) · [浏览器示例](../examples/browser/README.md) |
| 部署、升级或恢复 | [部署手册](deployment.md) · [部署参数](../.env.example) | [配置改名](migration/branding.md) · [数据库升级](migration/database.md) · [备份恢复](migration/backup.md) · [运行环境升级](run-environment-upgrade.md) |
| 修改服务 | [后端开发指南](backend-developer-guide.md) · [贡献与验证](../CONTRIBUTING.md) | [架构和整合清单](main-integration.md) · [客户端边界](backend-frontend.md) |

## 按能力深入

- **资料和证据**　[文件与分片](frontend/uploads.md) · [文档工具](document-tools.md) · [大型文件代理](cloudflare-large-files.md) · [PDF 组件](../deploy/pdf/README.md) · [索引增强](index-enrichment.md) · [阅读状态](frontend/reading.md) · [检索](frontend/search.md) · [溯源](provenance.md)
- **身份与推理**　[Passkey 与会话](frontend/authentication.md) · [权限](frontend/permissions.md) · [凭据与授权](frontend/vault-and-credentials.md) · [对话和分析](frontend/conversations.md) · [本机模型验收](architecture/local-models.md)
- **研究与交付**　[研究工作区](frontend/research.md) · [科研任务](science.md) · [知识条目](project-knowledge.md) · [项目规则](project-constraints.md) · [编辑边界](agent-edit-boundaries.md) · [原生编辑](native-editor.md) · [工程计算](engineering.md)
- **Agent 和运行**　[任务组](frontend/agents.md) · [多 Agent 协作](multi-agent-orchestration.md) · [工作流](frontend/workflows.md) · [任务与事件](frontend/events-and-streaming.md) · [Linux 执行](agent-linux.md) · [执行服务](../execution/OPERATIONS.md)
- **扩展与外部程序**　[扩展入口](frontend/extensions.md) · [插件作者指南](plugins/README.md) · [领域 SDK](domain-sdk.md) · [外部 Agent](external-agents.md) · [独立 Workbench](agent-workbench.md) · [Workbench 契约](../workbench/openapi.json)

## 验收材料

[性能对照](architecture/performance.md)记录相同语料、资源和并发下的取舍。[空闲 Worker](architecture/idle-workers.md)、[持续运行](architecture/soak.md)和[平台验收](architecture/platform-validation.md)给出测试条件及边界。[历史客户端交接](architecture/client-handoff.md)按完整提交找回旧界面、交互和测试。[历史资料索引](history/README.md)说明旧计划的适用范围。旧实验记录只描述其注明版本的环境和结果。
