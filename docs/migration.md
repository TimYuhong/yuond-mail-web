# Yuond Mail V7.0.2 数据迁移

[使用指南](usage.md) · [首次部署](deployment.md) · [升级](upgrade.md) · [回滚](rollback.md)

迁移的目标是让 V7.0.2 接管现有邮箱、凭据、邮件正文、短链、收藏和已读状态。**不要在已有数据的主机上按空机流程初始化。**

| 当前环境 | 选择 |
| --- | --- |
| 已使用 V7 单实例 API 和原数据库 | 走[版本升级](upgrade.md)，无需重复导入数据。下方冷备份也适用于这个布局 |
| 旧版 Go API、独立 Python 读信服务和 PostgreSQL 17 | 按本页合并为一个 Go 实例，沿用原卷 |
| 更早的部署或自定义存储 | 先在隔离副本恢复旧版。若缺少归档表、事件表或完整读信状态，先按旧版支持的升级路径迁到兼容布局（例如 V6.6），确认原账号和邮件可读后再合并。单文件主库 `icloud-api.db` 与读信库 `mail-viewer-reads.db` 不能互换 |
| 同时换主机 | 先在目标机隔离恢复相同版本，核对所有数据后再升级。正式切换要重新取得最终停写副本。两台主机不能同时同步同一批上游账号 |

## 盘点现有服务

以下示例适用于本机 Docker、普通 Linux 本地卷、项目自带的 PostgreSQL 17 镜像。使用有相应权限的 Bash，准备好 Compose v2、jq 和 GNU tar。请在单独的会话中操作，本页的 `API` 表示容器名。以下变量与新装指南分开设置，`API` 是原容器名。先确认实际容器名，保留原项目名、Compose 文件及其顺序、环境文件和镜像 ID。外置数据库、非本地卷、外部表空间应使用相应存储系统的一致快照。

```bash
set -euo pipefail
umask 077
docker context show
docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
```

根据输出替换下列示例值。若读信已并入 Go，设 `VIEWER=''`。没有本机 Maddy 时设 `MADDY=''`。后续代码块沿用同一 Bash 会话。

```bash
API=icloud-api
PG=icloud-api-postgres-1
VIEWER=uapi-mail-viewer
MADDY=maddy
apps=("$API")
state_owner=$API
state_mount=/app/viewer
if [[ -n "$VIEWER" ]]; then
  apps+=("$VIEWER")
  state_owner=$VIEWER
  state_mount=/app/data
fi
containers=("${apps[@]}" "$PG")
if [[ -n "$MADDY" ]]; then containers+=("$MADDY"); fi
for c in "${containers[@]}"; do
  docker inspect -f '{{.Name}} {{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.project.config_files"}}' "$c"
  docker inspect -f '{{range .Mounts}}{{println .Type .Name .Source "->" .Destination}}{{end}}' "$c"
done
```

| 要保留的内容 | 容器内路径及迁移规则 |
| --- | --- |
| PostgreSQL 集群、凭据、安装标记 | `/var/lib/postgresql/data`、`/run/icloud-api-database`、`/run/icloud-api-installation` 成套保留。同机复用原 `postgres_socket` 卷，换机用新的共享套接字卷 |
| 主密钥、登录、邮件归档、旧数据 | 保留 API 的 `/app/keys`、`/app/mail-archive`、`/app/legacy`，另外保留原本来自环境变量或密钥服务的凭据 |
| SQLite 读信状态 | 原 Python 的 `/app/data` 整个目录挂到 Go 的 `/app/viewer`。保留主文件及同时存在的 WAL、SHM，不能只拷贝主文件 |
| 自建域名邮箱 | 单独保全 Maddy 的 `/data`、队列、外部配置、证书与助手。API 的正文归档不能重建完整上游邮箱 |

## 准备迁移

1. **停机前准备**。从[部署指南](deployment.md#下载并校验)取用 V7.0.2 版本、校验值和模板，在单独目录解压，勿提前写入现用站点。跳过空库初始化、创建新凭据及整组启动。保留旧项目和卷，卷名不匹配时通过 Compose 的 `external: true` 和真实 `name` 引用已有卷。用原 Compose 参数执行 `config -q`，再核对渲染后的每个挂载。不要公开含密钥的配置输出。
2. **迁入旧设置**。设 `ICLOUD_API_INIT_EMPTY_STATE=false`，将 `ICLOUD_API_VIEWER_VOLUME` 指向原读信目录，`ICLOUD_API_READER_DIR` 指向新 `dist-reader`。确认容器用户 10001 可读写状态目录。保留管理路径、短链域名、TLS、IMAPS、归档限额及原连接设置。自建邮箱应迁入原 Maddy 连接参数和管理套接字。移除覆盖 `/app/icloud-api` 的旧程序挂载及旧 Python 写回地址。不要放宽全局收件头匹配。

下例只适用于原 API 与 PostgreSQL 共用一个 Compose 项目的场景。根据已核对的部署记录指定原项目名、V7.0.2 模板、已迁入旧设置的环境文件及本机覆盖文件。安装包中的 `migrate.py`、`upgrade701.py` 针对各自历史发行包，不能直接切换到本版。

```bash
: "${PROJECT:?}" "${TARGET_ENV:?}" "${TARGET_COMPOSE:?}" "${TARGET_OVERRIDE:?}"
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$API")" = "$PROJECT"
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$PG")" = "$PROJECT"
target=(docker compose -p "$PROJECT" --env-file "$TARGET_ENV" -f "$TARGET_COMPOSE" -f "$TARGET_OVERRIDE")
"${target[@]}" config -q
"${target[@]}" config --format json | jq -e '
  .services["icloud-api"] as $api |
  ($api.image == "ghcr.io/timyuhong/yuond-mail-api@sha256:73b4d52f493121a5423805c4869f5c3017700969b434fb8a5aed54d460b2fd6d") and
  ($api.environment.ICLOUD_API_INIT_EMPTY_STATE == "false") and
  ($api.environment.ICLOUD_API_VIEWER_OWNER == "true") and
  all($api.volumes[]; .target != "/app/icloud-api")' >/dev/null
"${target[@]}" config --format json | jq -r '
  .volumes as $v | .services["icloud-api"].volumes[] |
  [.target, (if .type == "volume" then $v[.source].name else .source end)] | @tsv'
"${target[@]}" pull icloud-api
```

确认输出中每个数据卷名称或路径都与原挂载一致，特别是密钥、安装标记、原读信目录和数据库套接字。镜像引用须与[部署指南](deployment.md#配置镜像和数据卷)一致。若缺少数据或容器名冲突，先修正配置，禁止强删原容器。

## 停写与冷备份

先按[回滚说明](rollback.md#从冷备份恢复)在隔离机验证近期恢复点。没有可用副本时先安排一次独立备份，备份后恢复原服务，完成演练后再安排正式切换。

准备受控加密存储，位置必须在所有源目录之外。将旧配置、实际挂载的可执行文件、密钥来源、证书、两个站点的静态文件、Nginx 配置及定时任务另存到同一恢复点。镜像归档不含这些内容。下列命令不会加密文件，先核实目标挂载和容量。

```bash
BACKUP_ROOT=/mnt/encrypted/yuond
test -d "$BACKUP_ROOT"
df -h "$BACKUP_ROOT"
SAVE=$(mktemp -d "$BACKUP_ROOT/yuond.XXXXXXXX")
printf '恢复点 %s\n' "$SAVE"
docker inspect -f '{{.Name}} {{.Image}}' "${containers[@]}" > "$SAVE/images.txt"
mapfile -t images < <(awk '{print $2}' "$SAVE/images.txt" | sort -u)
docker image save -o "$SAVE/images.tar" "${images[@]}"

mount_source() {
  docker inspect -f '{{json .Mounts}}' "$1" | jq -er --arg d "$2" '
    [.[] | select(.Destination == $d) | .Source] |
    select(length == 1) | .[0] | select(startswith("/") and . != "/")'
}
save_tree() {
  local src
  src=$(mount_source "$1" "$2")
  test -d "$src"
  tar --format=pax --numeric-owner --acls --xattrs -C "$src" -cf "$SAVE/$3.tar" .
}
test -s "$(mount_source "$state_owner" "$state_mount")/mail-viewer-reads.db"
```

**以下操作会停服。** 先关闭外部访问，暂停清理、同步、备份调度、助手和自动拉起任务。停止 Maddy 会中断 SMTP，请预先安排上游排队，不能假定发件方一定重投。发现强制退出、进程仍在写入或命令失败时，暂停迁移，按原配置恢复服务后再排查。

```bash
docker stop -t 90 "${apps[@]}"
if [[ -n "$MADDY" ]]; then docker stop -t 90 "$MADDY"; fi
for c in "${containers[@]}"; do
  if [[ "$c" == "$PG" ]]; then continue; fi
  [[ $(docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$c") =~ ^exited\ (0|143)\ false$ ]]
done
pg_cmd=/usr/local/bin/icloud-api-postgres-entrypoint
inventory() {
  docker exec "$PG" "$pg_cmd" psql -XAtq -v ON_ERROR_STOP=1 -c '
    BEGIN READ ONLY;
    SELECT (SELECT count(*) FROM accounts), (SELECT count(*) FROM aliases),
           (SELECT count(*) FROM archived_messages), (SELECT count(*) FROM alias_messages);
    SELECT account_id,uid_validity,last_uid FROM imap_sync_states ORDER BY account_id;
    COMMIT;'
}
inventory > "$SAVE/counts.txt"
docker exec "$PG" "$pg_cmd" backup > "$SAVE/postgres.dump"
docker exec -i "$PG" pg_restore --list < "$SAVE/postgres.dump" > "$SAVE/catalog.txt"
docker stop -t 120 "$PG"
test "$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$PG")" = 'exited 0'
test ! -e "$(mount_source "$PG" /var/lib/postgresql/data)/postmaster.pid"
save_tree "$PG" /var/lib/postgresql/data postgres-data
save_tree "$PG" /run/icloud-api-database postgres-config
save_tree "$PG" /run/icloud-api-installation installation-state
save_tree "$API" /app/keys keys
save_tree "$API" /app/mail-archive mail-archive
save_tree "$API" /app/legacy legacy
save_tree "$state_owner" "$state_mount" viewer-state
if [[ -n "$MADDY" ]]; then save_tree "$MADDY" /data maddy-data; fi
(
  cd "$SAVE"
  for t in *.tar; do tar -tf "$t" >/dev/null; done
  sha256sum *.tar *.txt postgres.dump > SHA256SUMS
  sha256sum -c SHA256SUMS
)
```

将恢复点和额外保存的配置加密异地保管，校验清单另存可信位置。仅做备份时，先启动原 PostgreSQL 和 Maddy，等待健康，再依次恢复原助手、API、独立读信服务及调度。若正式迁移，保持旧应用停止。

## 切换收件与读信

1. **只启动一个写入实例**。完成最终冷备后启动原 PostgreSQL 和 Maddy，等到健康，恢复助手。对同一数据库运行 `inventory | cmp "$SAVE/counts.txt" -` 核对停写基线。保持旧 Python 和旧 API 停止，只启动目标 API。同项目示例执行 `"${target[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 120 icloud-api`，核对实际镜像和挂载，按[升级指南](upgrade.md)检查就绪状态。若发现空库、初始化提示、历史邮件或短链缺失，立即停止新实例，转到[回滚](rollback.md)。
2. **恢复访问**。将管理端及公开读信代理指向新的 Go 服务，保留旧域名、路径和证书。移除旧读信上游，核对两个前端入口，Nginx 配置检查通过后再重载。核对原账号、已读、自用收藏、短链、附件、同步游标和新收件。确认重启后也不会拉起旧写入者，再开放访问，最后核对[三天清理](rollback.md#恢复三天清理)。
