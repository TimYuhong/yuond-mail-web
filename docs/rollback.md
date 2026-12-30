# Yuond Mail V7.0.2 回滚与恢复

[使用指南](usage.md) · [首次部署](deployment.md) · [升级](upgrade.md) · [数据迁移](migration.md)

如果新服务持续无法就绪、账号突然消失、收件归属异常或旧短链失效，先关闭受影响的入口，暂停清理、定时任务和自动更新。记录异常发生时间、实际镜像 ID 和挂载。**不要执行 `docker compose down -v`、清空数据卷、重置同步游标或启动第二个写入实例。**

| 当前状态 | 处理 |
| --- | --- |
| 仅新程序或静态资源异常，旧程序已确认兼容现有数据 | [回滚应用](#回滚应用)，保留切换后的邮件、已读状态和新凭据 |
| 数据疑似损坏、密钥不匹配、旧程序无法读取当前数据 | 停止写入并保留当前卷，另在隔离环境[从冷备份恢复](#从冷备份恢复) |
| 只有清理任务报错 | 暂停删除，核对[三天清理](#恢复三天清理)的容器和归档校验结果，保留收件服务 |

## 回滚应用

如果升级前使用的是 [V7.0.1 官方发行包](https://github.com/TimYuhong/yuond-mail-web/releases/tag/v7.0.1)，可对照以下多架构镜像摘要核实原版本。管理端和公开读信页也要恢复到对应版本。自建镜像请以升级前记录的镜像 ID 为准。

```text
ghcr.io/timyuhong/yuond-mail-api@sha256:dd46c5acb8d730fc094b927c3c659553202d9ce02d028fb02a2d9374604f15a3
```

1. 确认新旧容器所属项目、镜像、前端目录和数据卷。暂停新写入，按[停写与冷备份](migration.md#停写与冷备份)把切换后新增的数据存到**新的**恢复点。已并入 Go 的读信状态取自当前 API 的 `/app/viewer`。保留 Maddy 新投递、归档、短链、已读及密钥变化。不要覆盖升级前副本。
2. 确认新 API 已停止且不会被自动拉起。恢复原 PostgreSQL、Maddy 和必要的助手，等待健康。保留当前数据，恢复升级前的 Compose、环境文件、固定镜像引用、读信页挂载及配套任务。确认 `ICLOUD_API_INIT_EMPTY_STATE=false`，按原项目名和原文件顺序启动旧 API。
3. 如果旧实例被改名保留在独立项目，使用该主机实际安装的回退工具和交接记录恢复原容器名、管理状态及定时任务，**不要再创建同名实例**。若退回独立读信版本，先启动原 API，再启动原 Python 服务，恢复原来的两个代理上游。旧版发行包的 `upgrade701.py` 只认识对应版本的状态，不能用于回退 V7.0.2。
4. 还原管理端和公开读信页的旧入口，先确保所有旧哈希资源可用，再切换入口文件。保留已打开页面可能用到的新资源。仅在代理配置变动时，检查 Nginx 配置并重载。

以下命令仅适用于按[升级指南](upgrade.md)在同一个 Compose 项目里通过覆盖文件升级的情况。沿用原 Bash 会话的 `yuond_old`、`SERVICE`、`STATE`、`WEB`，或按原记录重新设置。`yuond_old` 必须排除 `/etc/yuond/upgrade-7.0.2.yaml`，保留其余配置和原有文件顺序。先确认没有自动化任务会重新添加这个覆盖文件。由主机脚本托管的项目、保留旧容器或自定义静态发布方式请跳过本段，使用原安装工具。

```bash
set -euo pipefail
: "${SERVICE:?}" "${STATE:?}" "${WEB:?}"
declare -F yuond_old >/dev/null
test -s "$STATE/index.before.html"
test -s "$STATE/image.before.id"
test -d "$WEB/assets"
yuond_old config -q
ref=$(yuond_old config --format json | jq -er --arg s "$SERVICE" '.services[$s].image')
OLD_IMAGE_ID=$(cat "$STATE/image.before.id")
test "$(docker image inspect -f '{{.Id}}' "$ref")" = "$OLD_IMAGE_ID"
yuond_old up -d --no-deps --no-build --pull never --wait --wait-timeout 120 "$SERVICE"
cid=$(yuond_old ps -q "$SERVICE")
API=$cid
test "$(docker inspect -f '{{.Image}}' "$cid")" = "$OLD_IMAGE_ID"
docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/reader"}}{{.Source}}{{end}}{{end}}' "$cid"
```

核对输出指向原版本的 `dist-reader` 目录。确认旧资源在位，再原子切换管理端入口。以下示例要求 `index.html` 为普通文件，原始入口副本默认保存在 `/etc/yuond/upgrade-7.0.2/index.before.html`。

```bash
test -f "$WEB/index.html"
test ! -L "$WEB/index.html"
tmp=$(mktemp "$WEB/.index.rollback.XXXXXXXX")
cp "$STATE/index.before.html" "$tmp"
chown --reference="$WEB/index.html" "$tmp"
chmod --reference="$WEB/index.html" "$tmp"
mv -T "$tmp" "$WEB/index.html"
cmp "$WEB/index.html" "$STATE/index.before.html"
```

恢复 V7 时，通过实际回环端口和容器检查服务。将 `API_BASE` 设为原本机地址（默认 `http://127.0.0.1:20017`），`API` 设为恢复后的容器名或 ID。旧版若没有这些入口，应使用原版健康检查。

```bash
: "${API:?请先设置已恢复的 API 容器名}" "${API_BASE:?请设置本机 API 地址及端口}"
curl --noproxy '*' -fsS "$API_BASE/readyz" >/dev/null
curl --noproxy '*' -fsS "$API_BASE/healthz" | jq -e '.db == true and .mail_events == true'
docker exec "$API" /app/mail-check --timeout=60s
```

核对切换前后的邮件、别名归属、历史正文、附件、短链、已读和自用收藏。核实游标时同时检查 UIDVALIDITY。确认旧版能继续接收新信、IMAP 同步正常、原有登录可用，再恢复流量和调度。只回滚应用无法找回已删除的原信。

## 从冷备份恢复

在独立、禁止连接生产上游和生产卷的主机执行。准备 Bash、GNU tar、SQLite 命令行工具和[迁移指南](migration.md#停写与冷备份)生成的可信恢复点副本，先比对另存的校验清单，确认证书、环境文件、外部密钥和配置也可用。不要将备份中的生产账号连接至真实服务。

```bash
set -euo pipefail
umask 077
: "${SAVE:?请指定恢复点副本目录}" "${RESTORE_PARENT:?请指定加密恢复目录}"
(cd "$SAVE" && sha256sum -c SHA256SUMS)
docker image load -i "$SAVE/images.tar"
RESTORE=$(mktemp -d "$RESTORE_PARENT/yuond-restore.XXXXXXXX")
for name in postgres-data postgres-config installation-state keys legacy mail-archive viewer-state maddy-data; do
  if [[ "$name" == maddy-data && ! -e "$SAVE/$name.tar" ]]; then continue; fi
  mkdir "$RESTORE/$name"
  tar --numeric-owner --same-owner --same-permissions --acls --xattrs \
    -xf "$SAVE/$name.tar" -C "$RESTORE/$name"
done
test -s "$RESTORE/postgres-data/PG_VERSION"
test -s "$RESTORE/viewer-state/mail-viewer-reads.db"
test "$(sqlite3 -readonly "$RESTORE/viewer-state/mail-viewer-reads.db" 'PRAGMA integrity_check;')" = ok
```

- **核对恢复点**。原机有 Maddy 就必须有 `maddy-data.tar`，同时还原原配置、证书、队列和账号。保留 SQLite 主库与全部侧文件，不强制截断 WAL。若恢复点不完整，先找回缺失部分。
- **恢复同一套数据**。按[迁移挂载表](migration.md#盘点现有服务)把上述目录挂到隔离容器，或将各目录连同属主、权限还原到各自的新空卷。使用与原机相同的平台、PostgreSQL 版本和原镜像 ID，配套恢复数据库配置、安装标记与密钥。创建新的本地共享 socket 卷。不要直接写入 Docker 的卷管理目录。
- **核对数据库**。先只启动隔离数据库，按迁移指南的 `inventory` 函数核对 `counts.txt`，再启动旧应用检查原有数据。物理卷恢复后不再向该库导入 `postgres.dump`。后者是独立的 PostgreSQL custom 格式逻辑备份，只能恢复到另外准备的兼容空库，无法单独恢复密钥、正文、读信状态或 Maddy。
- **处理新增数据**。逐账号核对恢复点之后的来信、已读、短链和凭据变更。上游已经清理的邮件只能从其他留存副本找回。确认缺口和重复投递风险得到处理后，先停原写入者，切换到验证过的恢复卷。保留原卷只读，按上面的健康与业务检查确认后再开放入口。

## 恢复三天清理

只适用于原先已启用 Maddy 清理的实例。先核对计划任务、原容器名、镜像、项目和任务锁。若入口会校验容器 ID 或切换记录，需与恢复后的实例一致。**不要直接运行原定时包装脚本试探状态**，它可能内置实际删除参数。

以下为 V7.0.2 的只读预览，需先确认变量指向本机对应实例。其他版本使用对应版本的预览方式。

```bash
set -euo pipefail
: "${MADDY:?}" "${API:?}"
docker exec "$MADDY" maddy imap-acct list |
  docker exec -i "$API" /app/mail-prune --inventory-stdin --dry-run --days 3
```

检查输出中 `dry-run=true`、`deleted=0`、`staged=0`、`skipped=0`、`failed=0`，至少一个受管邮箱认证成功，且已核对未映射邮箱。发现临时邮箱残留、归属或归档异常时保持暂停。仅在确认上游保留要求及恢复点后恢复原有计划，避免重复调度。三天按 UTC 截止日期判断，只处理符合条件的 Maddy 收件箱原信，不能代替归档备份。
