# V8.0 资源监控与就绪检查

## 入口与用途

部署器直接访问应用的回环端口。探针支持 GET 和 HEAD，禁用缓存。保持外网代理的路径白名单，不需要公开指标或为监控发放新的凭据。

| 路径 | 成功条件 | 异常时 |
| --- | --- | --- |
| `/livez` | HTTP 进程响应 | 排查进程、端口和宿主机，单次超时不足以判定需要重启 |
| `/readyz` | 已配置的 IMAPS 监听器就绪，主库可查询、PostgreSQL 会话可写，已启用的邮件事件消费者在线。启用读信服务后另查状态卷和读写连接 | 503，暂停引流或上线。保持进程运行以便连接池和事件消费者自动重连 |
| `/healthz` | 保留原有主库 Ping、IMAPS 状态与兼容响应 | 沿用原 503 错误码，数据库探测设置 1 秒超时 |
| 管理路径下的 `/api/v1/mail-box/performance?window=300` | 通过已有管理员会话及同源检查 | 禁止匿名访问。数据库异常时会话也可能无法验证，此时依靠外部探针观察恢复 |

新探针 GET 成功只返回 `{"status":"ok"}`，失败只返回 `{"status":"unavailable"}`。就绪检查预算为 1 秒，并发探测合并成一次独立检查，完成后立即丢弃结果。单个客户端断开不会取消其他等待者的检查。探针只读取状态，不会写入测试邮件、重建数据库或触发 WAL 检查点。

[就绪实现](../mail-stack/icloud-api/internal/httpserver/readiness.go)复用启动时的 [WAL 和表结构检查](../mail-stack/icloud-api/internal/inbox/owner.go)。写连接检查 `PRAGMA query_only`，只读连接检查 WAL 模式、种子记录和关键表结构。磁盘挂载变化时，已经打开的 SQLite 描述符可能仍能正常查询。为此同时检查原数据库文件身份、大小和两个实时侧文件。状态卷异常时应先停止引流并核对原卷，不要新建空库替换。只读探针不能证明磁盘下一次写入一定成功，也不检查外部 MX、上游邮箱登录或公网证书。

## 管理员查看指标

继续使用现有性能面板的资源详情。数值来自 `resources`，只有管理员请求快照时才采集。新增指标采用固定字段，省略无法读取的文件大小。数值不含路径、邮件、登录身份或连接串。

| 指标 | 解释与处置 |
| --- | --- |
| `rss_mb`、`open_fds`、`threads`、`process_cpu_s`、`goroutines` | 观察负载回落后的基线。Linux 进程 CPU 累计秒数的增量除以采样秒数得到占用逻辑核数 |
| `heap_alloc_bytes`、`heap_goal_bytes`、`gc_cycles` | Go 堆对象分配量、下轮 GC 堆目标和累计周期。结合 RSS 对照，避免仅凭一次高峰判断泄漏 |
| `pg_pool_*`、`state_pool_*`、`state_read_pool_*` | 主库、状态写连接、状态读连接。分别报告连接数、空闲、上限、在用、累计等待次数和累计等待毫秒数。先看采样间的增量，再检查查询、锁和并发限制 |
| `sqlite_size_bytes`、`state_wal_bytes`、`disk_free_pct` | 状态主文件、WAL 的文件大小及 Linux 归档所在磁盘可用比例。WAL 可能复用文件空间，单次大小不能证明积压。状态卷与归档卷位于不同磁盘时还需单独监控状态卷容量 |
| `mail_events_enabled`、`event_backlog_probe_ok`、`pending_events`、`oldest_pending_insert_ms` | 对照消费者在线状态和积压采样。未启用、离线或查询失败时积压可能缺失，不能按零处理。在线状态下采集查询沿用 250 ms 限时 |
| `readiness_checks`、`readiness_failures` | 自进程启动以来的实际检查次数及失败次数，同一批并发等待仅计一次。窗口参数只影响性能分布，不重置进程累计值 |

建议从每 10 秒检查一次就绪、每 30 秒记录资源开始。按实际负载设定报警阈值。持续就绪失败、事件延迟与积压共同增加、连接池持续满载且等待时间上升，都值得先核实依赖状态。每次进程重启后重新建立计数器基线。

## 复验

在独立测试机上使用非 root 用户。真实数据库测试需要 PostgreSQL 服务端工具和 citext。测试复用临时 SCRAM 集群，隔离目录、合成账号、随机密码及回环端口。不会连接外部数据库。以下命令从仓库根目录执行。

```sh
cd mail-stack/icloud-api
go test -count=1 -run '^TestReadiness' ./internal/httpserver
YUOND_LAB=true go test -count=2 -v -run '^TestReadinessPostgresRestart$' ./internal/httpserver
YUOND_LAB=true go test -race -count=1 -run '^Test(Readiness|EventAccessAndPerformance|EventStreams|Contract79Snapshot|Lab79Auth)' ./internal/httpserver
```

[回归测试](../mail-stack/icloud-api/internal/httpserver/readiness_test.go)覆盖并发合并、单个等待者取消、超时、探测异常后恢复、监听器未就绪、状态库只读、种子记录丢失、替换数据库文件、关闭读连接、未授权访问以及真实 PostgreSQL 断连恢复。

2026-12-30 在独立 PostgreSQL 17.12 上，两次复验的恢复时长分别为 717.42 ms 和 831.64 ms。计时从发出 `pg_ctl start` 前开始，包含数据库启动、重新建立事件监听及 25 ms 间隔的探测等待。使用 `fast` 停库期间，存活探针返回 200，就绪和原健康检查返回 503，恢复后原会话可继续访问收件箱，事件积压查询成功。另将唯一可供查询的 PostgreSQL 会话设置为事务只读，确认就绪探针返回 503，恢复可写后返回 200。该演练使用独立进程与测试路由，未计入容器启动、外网及代理恢复时间。
