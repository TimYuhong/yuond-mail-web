# V7.7 Maddy 中继邮件清理

宿主机沿用 [run-prune.sh](../mail-stack/maddy/run-prune.sh) 和原 cron 时间表。脚本只负责互斥、获取本机 Maddy 账号名，再将名单送入 `icloud-api` 容器的 [mail-prune](../mail-stack/icloud-api/cmd/mail-prune)。镜像构建和启动本身不会触发清理。此命令只处理 Maddy 的 INBOX，不清理 PostgreSQL 归档、对象文件或外部服务商的邮件。

## 切换与验收

1. 暂停旧任务，等待已有进程退出，备份 Maddy 数据。保留可回退的部署包。宿主机需要 Bash、Docker CLI、支持 `-E` 的 `flock`。API 容器不需要 Docker socket。
2. 确认新镜像有 `/app/mail-prune`，在 API 容器设置可达的 `MADDY_IMAP_HOST`、`MADDY_IMAP_PORT` 和证书匹配的 `MADDY_IMAP_SNI`。复用服务现有主密钥和账号密文。仅在账号没有密文时才使用 `MADDY_IMAP_PASSWORD`，解密失败不会降级。宿主脚本不再加载旧服务的环境文件。
3. 先在隔离主机核对保留天数、账号和数量。将脚本安装在原 cron 路径，例如 `/opt/maddy/run-prune.sh`。以下示例只读，执行写入前须先验证 UIDPLUS、证书、账号归属和备份。

   ```sh
   /opt/maddy/run-prune.sh --dry-run --days 3 --batch-size 200
   /opt/maddy/run-prune.sh --dry-run --users inbox@example.test --skip-users hold@example.test
   ```

4. 确认结果后沿用原 cron。未指定 `--dry-run` 会执行实际清理。若切换失败先停任务，核对已标记和已删除的 UID。回退二进制无法恢复已删除邮件。

## 保护条件

- 宿主和容器各自持有 `/tmp/maddy-prune.lock`。同一位置的第二个任务直接跳过。`--users` 只能缩小本次 Maddy 名单，`--skip-users` 优先。未匹配、重复归属、停用、尚未同步、非本地或上次同步异常的账号跳过。
- `docker exec` 看不到入口脚本临时导出的数据库 URL。命令支持显式 `ICLOUD_API_DATABASE_URL`，默认读取 `/run/icloud-api-database/credentials` 的四行配置，经挂载的 PostgreSQL socket 连接，只读查询，不执行迁移。主密钥只读，不创建。计划任务不导出明文密码包或全库 UID 清单。
- 默认保留 3 天，使用 UTC 日期的 `UID SEARCH BEFORE` 严格匹配截止日之前的邮件。默认每批 200，最大 512。每批只查询候选 UID 并重新检查账号身份、凭据、同步状态与 UIDVALIDITY。遇到账号变更停止该主号。无法取得数据库证据时停止本轮并返回失败。单主号登录失败不阻断其他主号，最终仍返回失败。
- 按原策略，可用正文、已按保留策略回收、仅元数据、超大邮件，以及已有同步游标覆盖的 UID 均可作为已处理证据。`failed`、`missing` 和未知状态优先阻止删除。同步游标证明曾处理到该位置，不能证明正文仍可恢复。`--dry-run` 用 `EXAMINE`，只计数。
- 计划任务要求 UIDPLUS。只对已核验的同一组 UID 执行 `UID STORE` 和 `UID EXPUNGE`，绝不退化为全邮箱 EXPUNGE。`deleted` 统计服务器确认命令成功的目标数，并发客户端先删除时可能高于实际删除数。PostgreSQL 查询和 IMAP 写入之间不存在跨系统原子事务。

## 兼容与边界

直接运行二进制时保留旧 `--archived-uids-json`、`--passwords-json`、`--lock-file`、`--require-uidplus`。写入必须有可信归档清单，未提供时仅允许只读统计。直接模式用户来源依次为 `--users`、`MADDY_IMAP_USERS`、`MADDY_IMAP_USER`、`inbox@yuond.test`。计划任务拒绝替换清单、凭据和锁文件。

对不支持 UIDPLUS 的旧服务器，直接兼容模式在标记前检查无关的已删除 UID，标记后再次检查集合完全一致。反例是另一个客户端在第二次检查后、全局 EXPUNGE 前给其他邮件打删除标记。这种并发无法用两次读取排除，因此仅限确定独占的旧环境。共享环境使用 `--require-uidplus`。

## 验证

在 `mail-stack/icloud-api` 下执行。PostgreSQL 测试以非 root 用户运行，需要 `initdb`、`pg_ctl` 和 `citext`。它只在回环地址新建临时 SCRAM 集群，用服务实际迁移建表。模拟 IMAP 使用 `net.Pipe`。测试未连接线上邮箱，也未启动实际容器。

```sh
ICLOUD_API_PRUNE_PG_TEST=true go test -race -count=1 ./cmd/mail-prune ./internal/secure
go test ./cmd/mail-prune -run '^$' -fuzz '^FuzzRetention$' -fuzztime=6s -parallel=2
```

令 C 为本批旧邮件，A 为本代已归档集合，D 为本代拒绝集合，k 为本代同步游标。允许集合是 `{u ∈ C | u > 0 ∧ u ∉ D ∧ (u ∈ A ∨ u ≤ k)}`。空批次输出空集。每步只追加满足谓词的 UID，按归纳法输出是 C 的子集且与 D 不相交。批次划分改变时，在证据不变的前提下并集相同。属性测试覆盖这些条件、计数和零值通配符。协议测试另覆盖最大 UID、异常响应、禁用变更及标记后竞争。这个推导仅针对筛选算法，不覆盖外部服务器行为。
