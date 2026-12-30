# Yuond Mail 旧机完整备份、离线恢复与回退保护

适用于核实过的同机部署，含原 Go、Python、PostgreSQL 17、Maddy 四个容器及共享 Nginx。命令由主机管理员在本地 Bash 运行，要求 Python 3.10 或以上、含 sqlite3 的标准库、GNU tar、Docker 本地引擎和普通本地卷。先在隔离机演练。**backup 会在逻辑导出成功后停止原 PG，且不会自动重启。** verify 不会启动、停止或修改容器。restore 只在一个全新目录中解包。

## 1. 恢复集包含什么

| 文件 | 范围 |
| --- | --- |
| `postgres.dump`、`inventory.txt` | 原入口执行 pg_dump custom 格式。保存账号、别名、归档邮件、别名邮件和同步状态的行数及各账号最后 UID。脚本比较导出前后的计数和 UID，检查 pg_restore 目录包含五张表。 |
| `postgres_data.tar`、`postgres_config.tar`、`installation_state.tar` | PG 正常停机后的三卷，含数据库物理文件、配套凭据和安装标记。PG 的 socket 卷仅记录挂载身份，跨机重建空卷。 |
| `icloud_api_keys.tar`、`icloud_api_mail_archive.tar`、`icloud_api_data.tar` | 密钥和管理入口、邮件正文和附件、历史数据。 |
| `host.tar` | 完整的 /opt/icloud-api、/opt/uapi-mail-viewer 和 /opt/maddy，含 Compose、环境、旧挂载二进制、读信目录和全部 SQLite 侧文件、Maddy 邮件与队列。另含 React 站点、宿主 Nginx 主配置、web 编排、匹配的邮局站点、WAF 目录和可用的助手单元、/etc/yuond。回退前如存在 /opt/yuond/v7.0.0 也收录该目录。 |
| `tls.tar` | 邮局站点中直接声明的 /etc/nginx/certs 证书及密钥，按宿主路径归档，链接指向的证书复制实际内容。 |
| `mail-cron.json` | /etc/crontab、/etc/cron.d、root crontab 内匹配邮局的任务行，包含注释保留的行。不要覆盖整份共享 crontab。 |
| `identity.json`、`images.tar`、`runtime.json` | 容器 ID、原镜像 ID 与引用、实际挂载、按 ID 导出的镜像，以及邮件容器的实际环境、主机映射和端口。 |
| `SHA256SUMS` | 最后生成的校验清单。另存创建时输出的清单摘要。 |

恢复集包含明文凭据、私钥、邮件和账号信息。只写入已挂载、空间充足、由管理员控制的加密介质，另存一份异地加密副本。脚本本身不负责加密或异地传输。不要提交、上传到 Release、放到网站目录或把内容贴到聊天中。为物理卷、逻辑导出、镜像及独立演练副本分别预留空间。当前站点之外的网站、证书签发账户、外置密钥、面板数据库、主机防火墙、DNS 和自定义的外部 include 需按各自原流程保全。另存验证过的 V7 部署包、原始计划任务及所有外部配置。备份脚本只针对此次邮件服务范围。

## 2. 维护窗口前

先用现有备份演练，没有可用恢复集时先单独安排一次短暂停写以取得副本。正式切换还要重做最新恢复集。将下面路径换成实际受控路径。以下示例约定父挂载点已由管理员挂载、验证并加密，脚本不会自动判定文件系统是否启用加密。

```bash
set -euo pipefail
umask 077
KIT=/opt/yuond/v7.0.0
REC="$KIT/scripts/v7-host/recovery.py"
mountpoint -q /mnt/encrypted
BASE=/mnt/encrypted/yuond
install -d -m 0700 "$BASE"
df -h "$BASE"
docker context show
test -z "${DOCKER_HOST:-}${DOCKER_CONTEXT:-}"
test "$(docker context show)" = default
test "$(docker context inspect default --format '{{.Endpoints.docker.Host}}')" = unix:///var/run/docker.sock
docker ps -a --format '{{.Names}} {{.Status}}' | grep -E '^(icloud-api|uapi-mail-viewer|maddy |nginx |yuond-v7-api )'
```

在本机确认服务都指向原卷。外部存储驱动、用户命名空间、额外挂载、PG 外置表空间、独立 WAL 路径或不同安装布局先停止操作，改用相应的存储快照方案。包含绝对链接或越界链接的归档会被拒绝。不要直接删除这些源文件来通过检查。

## 3. 生成升级前恢复集

切换两个邮局站点到维护状态，安排 SMTP 上游排队或重投，阻止面板自动重启、定时发布和外部写入。保留原时间表，先将证书同步、清理、备份等邮局作业逐行注释，等待已启动作业结束。不停止其他网站或整机 cron。确认没有主机进程正在投递、同步、轮换密钥、修复数据库或写文件。脚本会核验容器与助手状态及其他容器的可写挂载，不能替代主机侧停写。

```bash
SAVE="$BASE/pre-$(date -u +%Y%m%dT%H%M%SZ)"
docker stop -t 90 uapi-mail-viewer icloud-api
systemctl stop maddy-admin-helper.service
docker stop -t 90 maddy
python3 -B "$REC" backup "$SAVE" --maintenance
```

保留全部原容器。此时数据库也已停止。从最后输出的 `manifest-sha256=` 后复制 64 位摘要到独立可信记录。以下命令提示输入该记录，不要临时从待验证的副本重新计算摘要来代替它。

```bash
read -r -p '输入另存的升级前清单摘要 ' PRE_SHA
python3 -B "$REC" verify "$SAVE" --host --digest "$PRE_SHA"
```

如脚本报错，核对原 PG、Maddy、助手和应用状态。没有通过校验的新目录不能用于切换。排查失败原因并在新的绝对路径重试，保留失败现场。旧版停机强杀、PG 未正常关机、孤立 WAL/SHM、SQLite 结构或安装标记不符都需要先在副本查清。任何时候都不要手工清除 WAL、重建空库或直接替换原卷。

原机若只为获取演练副本，先启动原 PG 和 Maddy，等两者健康，恢复旧助手，再依次启动旧 API 和 Python、确认两个站点后恢复任务和流量。若正在进行正式升级，保持旧 API 和 Python 停止，按主教程继续。不要让两套写入者并行运行。

## 4. 独立恢复和逻辑导入演练

仅在独立、无公网入口、已禁出站、未连接任何正式 Docker 或数据库的隔离虚拟机上操作。复制恢复集时保留 root 所有权，目录 0700、文件 0600。设置与上节对应的 KIT、REC、BASE、SAVE 及 PRE_SHA。只对可信的管理员备份启用还原。以下命令不使用原机身份核验。

```bash
python3 -B "$REC" verify "$SAVE" --digest "$PRE_SHA"
DRILL="$BASE/drill-$(date -u +%Y%m%dT%H%M%SZ)"
python3 -B "$REC" restore "$SAVE" "$DRILL" --digest "$PRE_SHA"
test "$(cat "$DRILL/RESTORED")" = "$PRE_SHA"
```

成功时，六个冷卷解包到 `$DRILL/<卷短名>`。宿主目录位于 `$DRILL/host/opt`、`$DRILL/host/home/web`、`$DRILL/host/etc`。证书单独解包到 `$DRILL/tls/home/web/certs`。脚本在临时副本检查 SQLite 完整性、WAL 模式、初始化标记，并复核 PG 版本、凭据和安装标记。镜像及逻辑导出仍在原备份目录。**解包通过不等于已成功恢复数据库或完成业务验收。**

下面只允许在上述专用隔离机执行。使用原镜像加载一套全新的匿名数据库，跳过应用初始化钩子，PG 仅接受容器内的 Unix 套接字连接。此处只处理本脚本的 `postgres.dump`。此前每天的 SQL 压缩文件需要按其 SQL 流程恢复。

```bash
docker image load -i "$SAVE/images.tar"
PG_IMAGE=$(python3 -c 'import sys,json;print(json.load(open(sys.argv[1]))["icloud-api-postgres-1"]["image"])' "$SAVE/identity.json")
test "$(docker image inspect -f '{{.Id}}' "$PG_IMAGE")" = "$PG_IMAGE"
(
  DB=$(docker run --rm -d --pull never --network none \
      --tmpfs /docker-entrypoint-initdb.d:ro,mode=0755 \
      --entrypoint /usr/local/bin/docker-entrypoint.sh \
      -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=yuond_drill \
      "$PG_IMAGE" postgres -c listen_addresses=)
  trap 'docker stop -t 60 "$DB" >/dev/null' EXIT
  for n in {1..60}; do
    if docker exec "$DB" sh -c 'test "$(cat /proc/1/comm)" = postgres' &&
       docker exec "$DB" pg_isready -q -U postgres -d yuond_drill; then break; fi
    sleep 1
  done
  docker exec "$DB" sh -c 'test "$(cat /proc/1/comm)" = postgres'
  docker exec -i "$DB" pg_restore -U postgres -d yuond_drill \
    --exit-on-error --single-transaction --no-owner --no-acl < "$SAVE/postgres.dump"
  SQL=$(cd "$KIT/scripts/v7-host" && python3 -B -c 'import recovery; print(recovery.SQL)')
  docker exec "$DB" psql -U postgres -d yuond_drill -XAtq -v ON_ERROR_STOP=1 \
    -c "$SQL" > "$DRILL/drill-inventory.txt"
  cmp "$SAVE/inventory.txt" "$DRILL/drill-inventory.txt"
)
```

还应在与原机相同的平台和 PG 主版本上用独立目录验证物理副本。应用具有安装绑定检查，不要直接把换了路径或 inode 的冷副本作为原卷启动或删改安装标记。需要重新初始化绑定时按原数据库维护流程，在确认可恢复的隔离副本上进行。对照管理入口、历史邮件、附件、短链、已读、自用标记及 Maddy 队列。用合成邮件演练升级、增加一封新邮件、回退并读取新增内容。计数与 UID 一致仍无法排除同数量的内容差异。

## 5. 回退前再做增量保护

先撤流，阻断同步和其他写入者，按主教程停止 `yuond-v7-api`。保持两个旧应用停用。再次停止 Maddy 和助手，保持原 PG 运行。以下生成包含最新变更的**第二套全量恢复集**，与升级前恢复集分开保存。

```bash
POST="$BASE/post-$(date -u +%Y%m%dT%H%M%SZ)"
systemctl stop maddy-admin-helper.service
docker stop -t 90 maddy
python3 -B "$REC" backup "$POST" --maintenance --candidate yuond-v7-api
read -r -p '输入另存的回退前清单摘要 ' POST_SHA
python3 -B "$REC" verify "$POST" --host --candidate yuond-v7-api --digest "$POST_SHA"
```

确认当前数据兼容旧应用后，按主教程重新启动原 PG、Maddy、原助手，用 `$POST` 和 `$POST_SHA` 运行 migrate.py 的 rollback，再按 nginx.md 回退两个站点。若数据已损坏或兼容性未验证，保持原卷不变，用两份恢复集分别还原至两个独立新目录，在副本对账新增邮件、凭据、已读和投递变化。完成对账后再安排恢复切换。不要把升级前文件直接覆盖到当前活跃目录。
