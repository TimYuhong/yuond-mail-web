# V8.0 数据库发布检查

[mail-check](../mail-stack/icloud-api/cmd/mail-check/main.go) 在新版本已经就绪、尚未接入业务流量时运行，也适用于备份恢复后的隔离实例。输出只有检查名称、数字、布尔值及固定索引名，不打印数据库连接串、主机、目录、邮箱、正文或验证码。程序退出后释放连接，未通过时不自动修复。

V8.5 新增状态卷与归档卷剩余空间、WAL 长度及可选告警阈值。详见[磁盘预算与处置](console-v8.5.md#磁盘预算与处置)。

## 运行方法

在已准备好的独立 Compose 项目中执行。保留项目原本的 `-p` 与 `-f` 参数。示例假定当前目录就是该项目的默认 Compose 目录。

```sh
docker compose exec -T icloud-api /app/mail-check
```

如果部署已经安装 [002 收件箱索引](../mail-stack/icloud-api/migrations/002_inbox_indexes.sql)，且要求受检集合完整，可指定更严格的发布条件。

```sh
docker compose exec -T icloud-api /app/mail-check \
  --require-inbox-indexes --require-complete --rows=8192 \
  --max-pending=4096 --timeout=10s
```

- `0` 表示本次检查通过。`1` 表示发现问题、检查未完成或无法输出报告。`2` 表示选项或事件开关不合法。自动化应检查退出码和 `ok`，失败时只参考 `failure` 及已完成的检查。后续字段中的零值不代表已经验证。
- 复用 [mail-prune 的只读连接](../mail-stack/icloud-api/internal/opsdb/postgres.go)。优先读取 `ICLOUD_API_DATABASE_URL`，否则从 `ICLOUD_API_DATABASE_CONFIG_DIR` 所指目录的 `credentials` 文件读取现有连接凭据。未指定目录时使用 `/run/icloud-api-database`。不运行迁移，不接受命令行密码。
- `ICLOUD_API_INBOX_STATE_PATH` 必须是活动状态库的绝对路径。复用[在线 WAL 阅读器](../mail-stack/icloud-api/internal/inbox/state.go)与[写入者的表结构检查](../mail-stack/icloud-api/internal/inbox/owner.go)。使用只读连接，不申请写入租约。刚解包且尚未启动的恢复库可能没有 WAL 和 SHM，应先启动隔离服务，不能自行创建空侧文件。
- `ICLOUD_API_EVENTS_ENABLED` 在默认 Compose 中为 `true`。工具未取得该变量时也会检查事件。如果环境显式停用事件，工具跳过事件触发器、事件索引及队列检查，输出中不会出现 `events`。

## 判定与处置

| 报告项 | 检查及处置 |
| --- | --- |
| `state_path`、`state_wal`、`state_schema`、`state_sample` | 检查挂载目录、权限、WAL 模式、初始化标记、5 张状态表和转发暂存主键。异常时保留完整状态目录，核对备份及挂载，禁止用空库替代。 |
| `postgres_connect`、`postgres_begin`、`postgres_timeout`、`postgres_schema` | 确认数据库可连接，版本符合当前迁移目标，检查管理员会话、主号、邮箱、归档、投递、同步、任务及审计等核心表的持久性和可用主键。检查被阻塞时先确认有无并发 DDL。 |
| `indexes`、`index_catalog` | [目录检查](../mail-stack/icloud-api/cmd/mail-check/catalog.go)核对索引目标表、B-tree 键和顺序、谓词及可用状态，防止仅检查名字时漏掉中断的并发建索引。缺少 002 的索引默认只在 `optional_indexes_unavailable` 中提示。发现同名失效索引时应先在维护窗口核实定义和依赖，直接重复 `IF NOT EXISTS` 无法修复同名错误索引。 |
| `event_trigger`、`event_sample`、`event_backlog` | 核对正常写入时启用的行级触发器及其函数、变更类型、OTP 列。待处理数量只取阈值加一。`lower_bound=true` 时，计数仅为下限。检查消费者、重试和归档可读性，不删除待处理事件。 |
| `archive_sample`、`ownership_or_uid` | [跨库检查](../mail-stack/icloud-api/cmd/mail-check/state.go)比对存活收藏的账号与地址、每个受检邮箱最大 IMAP UID 所对应归档的账号、UID 下一值。错配时暂停切换，核查数据库、状态目录与恢复集的对应关系。 |
| `partial_sample`、`deadline_or_cancelled` | 严格模式检测到集合超出上限，或本次检查超时、取消。评估负载与覆盖范围后再决定是否提高上限。 |

`--rows` 默认 4,096，可设 1 至 65,536。邮箱、已读、收藏分别按别名编号降序取样，已读同邮箱内再按邮件编号降序。超过上限时标记 `partial_samples`。`--require-complete` 只要求这三个集合没有被截断，每个邮箱仍只核对最高 UID 的投递。删除邮件后允许 UID 留有空缺。已删除投递遗留的已读标记和已经找不到别名的收藏分别记录在 `unmatched_reads`、`unmatched_vault`，不会单凭历史记录拒绝发布。多个地址共享同一封邮件时，按别名和邮件的联合键核对已读。

`--max-pending` 默认 4,096，可设 0 至 100,000。`--timeout` 默认 10 秒，可设 1 秒至 2 分钟。另有 PostgreSQL 1.5 秒锁等待上限和共享连接的 15 秒单语句上限。活动 SQLite 使用短只读快照，读完即释放，再打开 PostgreSQL 可重复读事务。两个数据库没有共同的事务快照。运行中出现冲突时，应在暂停业务写入后复核。此工具不验证所有归档文件字节，也不替代[备份摘要校验及恢复演练](console-v7.7-backup.md)。

## 已执行的独立验证

使用非 root 账号、Go 和 PostgreSQL 17 工具，确保 PATH 包含 `initdb`、`pg_ctl`，并安装 citext。从仓库根目录执行。

```sh
cd mail-stack/icloud-api
YUOND_LAB=true ICLOUD_API_PRUNE_PG_TEST=true \
  go test -count=1 -v ./cmd/mail-check ./cmd/mail-prune ./internal/inbox
```

[实库测试](../mail-stack/icloud-api/cmd/mail-check/main_test.go)使用 [testpg](../mail-stack/icloud-api/internal/testpg) 创建临时 SCRAM 集群及独立 SQLite WAL。试验覆盖空库、可选索引、同名错误键序、停用触发器、积压、缺表、版本错误、初始化标记丢失、UID 重用、跨主号投递、收藏错配、锁阻塞、取消及故障恢复。所有异常均在测试库内注入。

一次 PostgreSQL 17.12 独立测试创建了 5,002 个别名、5,002 条已读、5,002 个收藏和 5,000 条待处理事件。默认队列门限在第 4,097 条拒绝。将测试门限设为 5,000 后，4,096 行检查耗时 47 ms 并按严格条件拒绝部分样本。扩大至 8,192 行耗时 54 ms，三个集合均检查完毕。保留的 1 条无对应投递的已读记录和 1 个无对应别名的收藏均被正确识别。此为单次小型演练，不作为生产延迟阈值。
