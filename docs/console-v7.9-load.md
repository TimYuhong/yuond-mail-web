# V7.9 收件箱压测与恢复验收

三组测试在 Go 测试进程中创建临时数据和独立服务，只接受压测选项。普通执行 `go test` 默认跳过这些集成测试。请用非 root 用户运行。PostgreSQL 需要可执行的 `initdb`、`pg_ctl` 和 citext 扩展。跨进程驱动需要 Node，代理测试还需要 Nginx。

## 复现

从仓库根目录进入 Go 模块后运行。建议先单独执行压测，再执行带竞态检测的短回归。

```sh
cd mail-stack/icloud-api
export YUOND_LAB=true
NGINX_BIN="$(command -v nginx)" YUOND_NGINX=true YUOND_DIAGNOSTICS=true \
  go test -count=1 -timeout=20m -v -run '^TestPerf79' ./internal/httpserver
YUOND_WIDTH=8 YUOND_BURSTS=1 YUOND_SESSIONS=1 \
  go test -race -count=1 -timeout=20m -v -run '^TestPerf79' ./internal/httpserver
ICLOUD_API_BACKUP_PG_TEST=true go test -count=1 -v -run '^TestPostgresRestore$' ./cmd/mail-backup
```

| 历史工具 | 当前入口 | 覆盖范围 |
| --- | --- | --- |
| `console-load.py` | [TestPerf79Memory](../mail-stack/icloud-api/internal/httpserver/perf79_memory_test.go) | 12,000 封合成归档、SQLite 内存库和 WAL 状态库。混合 8 种条件、同页 30 条、同页 100 条，分别跑进程内路由和回环 HTTP。统计 SQL 次数、绑定的 LIMIT 之和和成功解析的批次数 |
| `console-pg.py` | [TestPerf79Postgres](../mail-stack/icloud-api/internal/httpserver/perf79_postgres_test.go) | 独立 PostgreSQL、6 个主号、240 个地址、60,000 封邮件。用临时账号走 CSRF、登录、会话检查。5 组查询各取 12 次样本，额外核对 4 组自用收藏的 SQL 行、顺序和翻页边界 |
| `console-v7-restore.py` | [TestPerf79Restore](../mail-stack/icloud-api/internal/httpserver/perf79_restore_test.go) | 先退出登录，再做 PostgreSQL 模板快照与 SQLite 在线备份。修改源数据并确认两侧均能识别差异，在新库和已打开的 WAL 读取连接上验证恢复。对比 60,001 条投递、5 张状态表、153 条已读、48 个收藏及 5 页直读与重新登录后的接口结果 |
| 正式备份命令 | [TestPostgresRestore](../mail-stack/icloud-api/cmd/mail-backup/postgres_linux_test.go) | 复用 [V7.7 备份工具](console-v7.7-backup.md)的实际文件、密钥、归档和数据库备份恢复流程，另需 PostgreSQL 客户端工具 |

### 如何判断结果

- [共享驱动](../mail-stack/icloud-api/internal/httpserver/perf79_test.go)对每组先预热 1 轮，再计时。每轮按同一出发时间统计到完整响应体的毫秒数。吞吐率按计时请求总数除以计时墙钟时长计算。P50、P95、P99 采用向上取整的最近秩。原内存工具的偶数样本 P50 取中间两个值的均值，旧报告对比时请注意这个差异。
- 每次请求必须返回预期状态码、`no-store` 和完整的预期响应。Go 逐字节核对，[Node 驱动](../tests/console-pg-client.mjs)经私有管道接收临时 Cookie 和响应摘要，按 SHA-256 核对。包括预热在内，所有请求都要通过鉴权，单次最多 4 个并行页面读取，每轮实验结束检查队列归零。不同游标不得合并。若 128 个请求复用同一页面，合并数由调度决定。
- PostgreSQL 默认对 Go、Node、Node、Go 四次调用按驱动分组汇总。两个客户端都访问同一 Go 服务。历史 Python 与 Go 的跨语言对比保留在 [V7.1 报告](console-v7.1.md)。新版无需运行退役的服务，原有 h11 和 uvloop 运行参数不再适用。
- `YUOND_DIAGNOSTICS=true` 时另外测 12 轮同宽度的独立会话验证。逐轮记录最长页面读取、调度间隙、GC 暂停和 P99，Go CPU 为运行时估算。诊断的进程统计含预热，GC 分轮明细只保留运行时最近 256 次 GC。Go 同进程驱动和服务共用运行时，单独的客户端间隙只有 Node 模式能区分。竞态检测、共享 CPU 和冷启动都会改变计时。

### 参数

| 环境变量 | 默认值 | 可选值与用途 |
| --- | --- | --- |
| `YUOND_WIDTH` | 128 | 1 至 128，每轮同时发起的请求数 |
| `YUOND_BURSTS` | 8 | 1 至 1000。单独运行 `TestPerf79Postgres` 可设为 0 跳过计时波次，保留 SQL 和契约检查 |
| `YUOND_SESSIONS` | 4 | PostgreSQL 负载轮换使用 1 至 8 个已登录会话 |
| `YUOND_WORKLOAD` | 三组全跑 | `mixed` 混合条件、`identical` 同一页、`distinct` 不同游标 |
| `YUOND_DRIVER` | Go、Node 交替 | `go` 或 `node` 只运行一次指定驱动。内存测试固定使用 Go |
| `YUOND_NGINX` | 关闭 | `true` 将 PostgreSQL 收件箱请求经回环 Nginx 转发，默认访问回环 Go 服务 |
| `YUOND_SAMPLES` | 关闭 | `true` 输出逐轮逐请求时间，不含响应和凭据 |
| `YUOND_CLIENT_CPU` | 不绑核 | 在 Linux 上用 `taskset` 将 Node 绑定到指定的可用逻辑 CPU 编号 |

### 固定对照的来源

在 V7.8 提交 `f7f6a75` 的旧脚本中，使用 `81f8040` 的独立收件箱实现和相同合成数据采集参考响应。将每条 JSON 按键排序、紧凑分隔、UTF-8 原文编码，计算 SHA-256，再将同组的二进制摘要按请求顺序拼接后计算 SHA-256。测试中的常量按以下顺序分组，运行时不依赖旧解释器和任何历史数据库。

- 内存组 8 + 2 条，覆盖混合条件和同页两种大小。
- PostgreSQL 组 8 + 9 + 12 + 4 + 128 + 4 条。依次检查混合请求、分页和搜索、无效参数、缺失或被撤销的会话与跨站拒绝、不同游标，以及同一邮件投递给两个地址时的分页、读标记和收藏地址冲突。
- 每组先校验独立参考，再用已验证的静态响应校验并发中的每个结果。协议有意变化时需先审阅字段差异和状态码，禁止直接用待测服务的输出覆盖独立参考。
