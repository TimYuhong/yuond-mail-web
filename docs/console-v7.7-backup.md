# V7.7 备份和隔离恢复

[mail-backup](../mail-stack/icloud-api/cmd/mail-backup) 在 Linux 宿主机运行。[原计划任务入口](../mail-stack/ops/backup-postgres.sh) 仅设置权限并转交给 Go 程序。默认任务继续导出 PostgreSQL 单库。要恢复某一时点的收件箱、已读、收藏和正文，须另做停写恢复集。

## 切换定时任务

1. 停用旧任务，等存量作业退出。旧版不遵守新锁。保留切换前的脚本、部署包和匹配的数据快照。确认宿主 Docker CLI 指向本机，PATH 只含可信目录，所用文件系统支持 `flock`、目录 `fsync` 和 `renameat2(RENAME_NOREPLACE)`。
2. 在 `mail-stack/icloud-api` 下构建并按原计划任务路径安装。下面使用示例路径。不要将 Docker socket 暴露给 Web 服务。

   ```sh
   CGO_ENABLED=0 GOOS=linux go build -mod=readonly -trimpath -o ./mail-backup ./cmd/mail-backup
   install -m 0700 ./mail-backup /usr/local/bin/mail-backup
   install -D -m 0700 ../ops/backup-postgres.sh /opt/ops/backup-postgres.sh
   ```

3. 在隔离环境验证后恢复原时间表。以下是宿主机 crontab 的每日示例。已有任务只替换入口，不重复添加。

   ```cron
   15 2 * * * /opt/ops/backup-postgres.sh
   ```

默认容器 `icloud-api-postgres-1` 可用 `--container` 指定。容器内从四行凭据文件读取密码，经本地 Unix socket 运行原版 `pg_dump --no-owner --no-privileges`。宿主不接收密码，命令行及日志不含密码。该路径复用 PostgreSQL 维护器的 `restore.lock`。另有输出目录级 `.backup.lock`，冲突时返回失败。需对非零退出和备份缺失告警。

默认在 `/opt/backups/postgres` 生成 UTC 命名的 `icloud-api-YYYYMMDD-HHMMSS.sql.gz`。目录权限须为 0700，新文件为 0600。仅在导出成功、校验 gzip 至结尾并发布后清理该目录下匹配命名的过期普通文件。默认按修改时间保留 7 天，参数为 `--out` 和 `--retain-days`。同秒重名不会覆盖。此文件为压缩 SQL，不能传给要求 custom archive 的容器恢复入口。

## 停写恢复集

停止 API、同步器、清理任务、密钥轮换和其他写入者，保持 PostgreSQL 可读。核对 SQLite、密钥和 MIME 路径均来自同一套实例，并确认 PostgreSQL 目标。用实际卷在宿主机的挂载点替换例子。SQLite 须提供完整状态目录，不能单独挂载主文件。默认卷 `viewer_state` 在应用内挂到 `/app/viewer`，已指定 `ICLOUD_API_VIEWER_VOLUME` 的旧部署沿用原路径。

```sh
/usr/local/bin/mail-backup --out /opt/backups/recovery \
  --state /srv/yuond/viewer/mail-viewer-reads.db \
  --keys /srv/yuond/keys --archive /srv/yuond/mail-archive
```

- 同时持有 V7 状态写锁 `.writer.lock` 和密钥卷的目录锁。默认 PostgreSQL 路径在导出期间另持维护锁。独立 `--pg-local` 模式用本地客户端，经显式设置的 `PGHOST` 和 `PGDATABASE` 导出。此模式没有容器维护锁。
- SQLite 使用在线备份接口读取已提交 WAL。干净关库且 WAL 和 SHM 均不存在时采用只读不可变模式，避免备份用户重建侧文件。单独残留一个侧文件、回滚日志或不完整状态会中止。用 Go 服务相同的 `inbox.OpenOwner` 检查私有副本的 WAL、表结构及写事务，并执行完整性检查。
- 拒绝符号链接、硬链接、特殊文件和嵌套输入输出路径。密钥卷需提供本地 `master.key`、管理员路径、管理员凭据或 legacy 来源、OAuth 令牌。可选 IMAPS 证书与私钥必须匹配。依赖外部环境密钥时，改用原部署维护器和对应密钥托管流程。保管好环境变量与安装绑定信息。
- `.set` 内含 `postgres.sql.gz`、`mail-viewer-reads.db`、`keys/`、`archive/` 和 `manifest.json`。清单按文件记录路径、长度和 SHA-256。将输出的 `manifest-sha256` 单独存入可信审计记录。清单不能代替签名或加密，恢复集包含明文密钥和邮件，应只存于加密且访问受控的介质。恢复集不自动过期，须另管容量和保留周期。

**一致性边界**　三个存储之间无分布式事务。若先复制归档，写入者随后写入新正文并提交投递，再导出 PG，即使所有文件校验通过，新投递仍可能缺少正文。因此须覆盖完整停写窗口。程序无法发现选择错误的同名卷、源库缺失的文件或遗失的外部密钥。Maddy 实际邮箱、PG 集群角色、物理卷、安装标记和外部环境须单独备份。

## 校验及新库恢复

只在隔离主机用可信 SQL 和匹配版本的 `createdb`、`psql` 演练。提前准备私有目录和本地隔离 PG 实例，使用受控的 libpq 密码文件。`SET_DIR` 指向只读备份副本，`RECEIPT` 为创建时另存的 64 位小写十六进制摘要。以下命令需要实际的端口及角色。

```sh
/usr/local/bin/mail-backup --verify "$SET_DIR" --digest "$RECEIPT"
export PGHOST=127.0.0.1 PGPORT="$DRILL_PORT" PGUSER="$DRILL_USER"
/usr/local/bin/mail-backup --pg-local --restore "$SET_DIR" --digest "$RECEIPT" \
  --target /srv/drill/restore_01 --restore-db yuond_restore_drill01
```

恢复目标目录必须尚不存在。先校验私有副本，校验通过后才由 `createdb` 独占创建 `yuond_restore_` 前缀的新库。只允许显式本地 socket 或回环地址，禁止 `PGHOSTADDR` 和 `PGSERVICE`。这一限制无法识别本地隧道，仍须确认服务器身份。导入使用单事务和遇错停止。若失败，保留新库供检查，不自动删除或覆盖任何现有库。目录发布与建库无法原子提交，遇到中断须同时核对两处状态。恢复后的副本以演练用户所有，交给应用前须核对卷布局和服务 UID。整个命令不会切流或重启服务。

## 隔离回归

在 `mail-stack/icloud-api` 目录以非 root 用户运行。需要 PostgreSQL 客户端、`initdb`、`pg_ctl` 和 `citext`。测试自建仅回环可达的 SCRAM 临时集群，不使用外部 DSN。

```sh
ICLOUD_API_BACKUP_PG_TEST=true go test -count=1 -v ./cmd/mail-backup
ICLOUD_API_BACKUP_PG_TEST=true go test -race -count=1 ./cmd/mail-backup
go test ./cmd/mail-backup -run '^$' -fuzz '^FuzzRestoreSelection$' -fuzztime=5s -parallel=2
```

PostgreSQL 17.12 两轮实测（不启用竞争检测），生成恢复集 599–1,043 ms、独立校验 28–33 ms、创建新库并恢复 708–793 ms。测试包含 6 个主号、240 个别名、60,000 封邮件、60,001 条投递和 60,001 项事件，共享一份合成 MIME 文件。备份后修改源数据，恢复后逐行比对六张 PG 表的二进制指纹、五张 SQLite 表（含 153 条已读和 48 个收藏）、五组收件箱分页与筛选结果、密钥及归档。另测未提交事务、空闲关库、锁冲突、半截导出、保留期、清单篡改和目标冲突。恢复库名属性测试运行 5 秒，执行 36,952 次，通过。容器调用使用替身校验脚本和传参，未访问真实 Docker、线上存储、外部邮箱或生产账号。上述时间不代表大量独立 MIME 文件的恢复耗时。
