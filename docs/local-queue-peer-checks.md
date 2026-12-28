# 跨进程队列与绑定工具的独立回归

`tests/jobs/queue-budget-peers.test.mjs` 在真实 PostgreSQL 临时 schema 上使用两个用户、两个私有项目和同一用户的两份登录会话。它约束一核、320 MiB、一个子进程、一个重 I/O 名额、32 MiB 声明显存和四条数据库连接。请求八个后台槽时，同一时刻最多容纳两个半核任务。

- 独立 Node 进程通过自己的连接池取得租约并退出。另一个项目的短任务在满载时等待。释放半核后，两个新进程并发领取，只有一个进程拿到该短任务。用户取消该任务后恢复容量。对丢失的 Worker 用数据库时钟提前结束租约，确认新尝试接管，旧尝试保留过期记录。
- 占满连接池并留下一个真实等待请求，观察 `ferae.scheduling.admission`。调度上限先降到零，连接归还后恢复，停止时没有遗留等待。
- 两份登录会话通过 Fastify 使用同一幂等键，携带不同的资源、线程、环境、优先级和队列提示。检查只创建一次提交，公开快照不泄露环境 UUID，预算与求解器线程沿用服务器配置。
- 迁移 044、065 和 069 共同保留原环境身份。使用相同别名更换环境时需[注册新的工具版本](run-environment-upgrade.md)，同一版本不能改绑。新环境不能代替旧环境停止已提交任务。旧环境返回仍在运行时保留全部预约，确认停止后释放容量。独立进程随后可取得等待的短任务。新请求可绑定替换环境，收到终态失败后释放资源且无结果发布。

## 运行

使用已安装开发依赖的代码和独立可丢弃的本机 PostgreSQL 测试库。按[开发指南](backend-developer-guide.md)准备 `work/database-tests/.env` 并核对其中的 `DATABASE_URL`，库名以 `_test` 结尾，预装 pgvector 与 pg_trgm。不要继承生产数据库、数据目录、密钥及其文件覆盖。运行机器需支持 Unix 套接字。

```bash
NODE_ENV=test FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env --import tsx --test --test-concurrency=1 \
  tests/jobs/queue-budget-peers.test.mjs tests/execution/bound-tool-recovery.test.mjs tests/execution/local-tools.test.mjs
```

另见[空闲轮询与唤醒](architecture/idle-workers.md)，包括当前版本的撤权、取消和空队列验证。

测试通过真实 Linux 适配器和私有 Unix 套接字传输请求。测试端只模拟执行服务的状态回复，不执行 ngspice，不测试真实求解结果、系统级隔离、显存分配或进程强制终止。跨进程部分验证独立连接池领取、退出和恢复。进程共享一个 PostgreSQL 数据库与相同的资源配置。该用例未覆盖跨主机压力、不同配置之间的预算冲突或长期吞吐。
