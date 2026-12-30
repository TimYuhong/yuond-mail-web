# 旧机只替换应用，保留原数据库与邮箱

本页专用于 2026 年 12 月 30 日盘点的 Ubuntu AMD64 主机。先在独立、禁止对真实上游出站的副本上演练。首次切换只运行本页的应用流程及配套 `recovery.md`、`nginx.md`。不要同时执行新机的整体启动命令。需要 Docker Compose、宿主机 Python 3.10 以上标准库及 GNU tar。服务器不用编译。

| 保留项 | 处理方式 |
| --- | --- |
| `icloud-api`、`uapi-mail-viewer` | 正常停写后原样保留，禁止面板自动拉起。回退直接启动相同容器，包含原程序挂载。 |
| `icloud-api-postgres-1` | 继续使用原 PostgreSQL 17 容器。仅制作冷备份时短暂停机，保留原容器 ID。 |
| `maddy` 及 `maddy-admin-helper` | 做一致备份时暂停，随后恢复。原助手与 Go 助手不得并行，首次演练须核对实际协议及权限。 |
| `nginx` | 继续使用 `web` 项目。只针对两个邮局站点切换路由和 React 入口。 |
| `yuond-v7-api` | 单独的 Compose 项目 `yuond-v7` 仅含一个服务。绑定 `127.0.0.1:20017`、`127.0.0.1:21993`，内存上限 768 MiB。旧 Python 的 20019 保持空闲。 |

## 1. 不停机准备

以下命令针对宿主机本地 root Bash。先核对 Docker 上下文、本机 socket、运行目录、磁盘余量，确认没有其他工具同时操作容器、网络与计划任务。解压后部署包和上级目录只能由可信管理员写入。命令分段执行，任一失败先停止，不要复制后文指令强行继续。

```bash
set -euo pipefail
umask 077
KIT=/opt/yuond/v7.0.0
HOST="$KIT/scripts/v7-host"
MIG="$HOST/migrate.py"
REC="$HOST/recovery.py"
docker context show
test -S /var/run/docker.sock
python3 -B "$MIG" status
python3 -B "$MIG" preflight
```

预检只读。它按容器核对本机镜像运行布局、PostgreSQL 主版本、安装标记、原密钥来源、默认命名卷、读信目录和原程序只读挂载。容器资料在内存里处理，避免打印私有变量。若目录、UID/GID、端口、原挂载或网络发生变化，请先调查差异并重新演练。旧版绑定程序缺少可靠版本标记，不以镜像标签推断实际旧程序版本。

先核对安装包来源和校验文件。在线方式按主教程完成 root 账号的 GHCR 登录（如需要），执行以下两行。`prepare` 仅生成配置，`pull` 仅拉取并检查 API 镜像。

```bash
python3 -B "$MIG" prepare
python3 -B "$MIG" pull
```

离线方式先校验并导入本机 AMD64 镜像包，再将上述第一行换为 `python3 -B "$MIG" prepare --offline`。第二行不变，此时只检查本地镜像。在线使用摘要，离线使用版本标签，安装期间禁止重新打标签。新版单独引用旧网络 `icloud-api_default` 和六个原外部卷。`postgres_data` 只由旧 PG 使用，API 通过原 socket 卷连接。所有外部卷均按实际名称引用，缺卷将失败。新程序使用镜像文件，不再挂载 `/app/icloud-api`。原 `/opt/uapi-mail-viewer/data` 整个目录绑定到 `/app/viewer`，禁止初始化空状态。`dist-reader` 与 `/run/maddy-admin` 仅读挂载。

`prepare` 会创建 root 专用 `/etc/yuond/v7-host/compose.json`。此文件包含原有敏感值，不得发送、打印、提交 Git、放入网站目录或与他人共享。脚本从旧容器采集管理、OAuth、密钥、IMAPS、读信短链与 Maddy 参数，使用原 DNS 和主机映射，强制 HTTPS Cookie，默认不信任代理转发头和弱收件人头。原方案若依赖宽泛代理信任或不可靠转发头，需要在隔离副本先核对真实客户端识别和邮件归属。旧系统定制配置须合并适配脚本、重跑演练，不要直接改已生成的配置。文件存在时 `prepare` 拒绝覆盖，重新准备前在受控目录单独保存原文件。

此时按 [站点切换](nginx.md) 第 1 节生成计划，核对原路径、证书和两站点差异。此阶段不启用候选应用、不改变站点。

## 2. 维护窗口与全量备份

**以下操作会产生停机和写入，仅在已批准的维护窗口执行。** 先隔离外部访问，确认 SMTP 上游排队和续收策略，暂停邮局自己的清理、证书同步、备份、凭据更新和其他写入者。保留调度原文和未改动的旧容器，勿停止整台主机的 cron 或共享 nginx。保护好所有恢复集和私有配置。在原 PG 正常运行时按 [恢复手册](recovery.md) 建立本次新的完整停写备份。例如以下命令仅在加密介质已挂载、父目录已设 root 独占 0700、目标目录尚不存在时使用。

```bash
PRE=/mnt/encrypted/yuond/pre-v7
docker stop -t 90 uapi-mail-viewer icloud-api
systemctl stop maddy-admin-helper.service
docker stop -t 90 maddy
python3 -B "$REC" backup "$PRE" --maintenance
```

备份脚本会停止 PG。将本次备份打印的 `manifest-sha256=` 后 64 位十六进制值单独安全保存，并异地保存恢复集。不要从待核验的目录本身重新计算一个值充当可信摘要。备份失败或中断后先用 `status` 判断哪些服务已经停止。若这是为了首次演练取得的快照，在确认没有 V7 写入时，按旧配置启动原 PG、Maddy 和助手，等待健康后依次启动原 API 和 Python 服务，恢复原路由和调度。不要继续切换。待隔离演练通过后正式窗口重新备份。

## 3. 启动新 API

确认已从可信介质完成独立恢复演练，并验证旧版可读取新投递的测试邮件。正式切换使用本窗口的最新快照。先启动刚备份的原依赖。若单独更换助手，在旧助手停止期间按主教程操作，保留恢复原助手的路径。`wait_mail` 仅查看本机容器健康状态。

```bash
read -r -p '输入独立保存的升级前摘要 ' PRE_SHA
python3 -B "$REC" verify "$PRE" --host --digest "$PRE_SHA"
wait_mail() {
  for ((n=0; n<120; n++)); do
    if [[ $(docker inspect -f '{{.State.Health.Status}}' "$1") == healthy ]]; then return 0; fi
    sleep 1
  done
  return 1
}
docker start icloud-api-postgres-1 maddy
wait_mail icloud-api-postgres-1
wait_mail maddy
systemctl start maddy-admin-helper.service
systemctl is-active --quiet maddy-admin-helper.service
python3 -B "$MIG" upgrade --backup "$PRE" --digest "$PRE_SHA" --maintenance
python3 -B "$MIG" status
```

脚本再核对本机容器 ID、挂载、备份摘要、原 PG 记录计数和各账号 UID、旧程序及 SQLite 文件，拒绝同时运行旧 API 或 Python。仅启动 `yuond-v7-api`，禁止拉取和构建。检查原助手 list_domains 的只读响应、容器健康、应用镜像、端口、原挂载、`/livez`、`/readyz`、`/healthz` 和 `mail-check`。一旦应用启动，可能已经自动同步并产生新数据。失败时脚本尝试停止经核验的候选实例，不会自动拉起旧应用或回写旧备份。

保持访问隔离，在 [站点切换](nginx.md) 第 2 节切换静态入口与两个站点，检查 Nginx 语法后再重载。核实管理员、历史邮件、正文和附件、自用标记、已读、旧短链、匿名隔离、事件流和 Maddy 收件。使用受控测试账户实际投递并验证新信、同步及两端已读。记录升级后的每项写入。通过后才开放访问。不要立即恢复旧清理脚本、自动拉起或无差别更新旧应用。

## 4. 兼容性回退

仅用于隔离演练已证明旧版可读取现有最新数据的情况。重新隔离流量并暂停上游投递和定时写入。完整备份切换后的增量，切勿覆盖 `PRE`。保留旧容器、前端计划和当前卷。

```bash
POST=/mnt/encrypted/yuond/post-v7
python3 -B "$MIG" stop --maintenance
systemctl stop maddy-admin-helper.service
docker stop -t 90 maddy
python3 -B "$REC" backup "$POST" --maintenance --candidate yuond-v7-api
read -r -p '输入独立保存的增量备份摘要 ' POST_SHA
python3 -B "$REC" verify "$POST" --host --candidate yuond-v7-api --digest "$POST_SHA"
```

助手如有变更，先按原文件和原 unit 恢复并重载 unit 定义，勿覆盖 Maddy 新邮件。按以上第 3 节的 `wait_mail` 定义在同一 shell 执行。

```bash
docker start icloud-api-postgres-1 maddy
wait_mail icloud-api-postgres-1
wait_mail maddy
systemctl start maddy-admin-helper.service
systemctl is-active --quiet maddy-admin-helper.service
python3 -B "$MIG" rollback --backup "$POST" --digest "$POST_SHA" --maintenance
python3 -B "$MIG" status
```

程序仅在 V7 已停、最新恢复集与本机一致时启动旧 API，再等待健康并启动 Python。随后按 [站点切换](nginx.md) 第 3 节恢复旧路由和旧入口，核实升级后的新增邮件、已读记录和短链仍在，再撤除维护。若从未安装新站点，跳过站点回滚。旧容器没有删除，V7 也留在停止状态，避免同名覆盖。

若候选容器未创建且能确认没有 V7 写入，可直接按原方式恢复旧应用。如果数据已异常、V7 异常退出、无法核验增量或旧程序不兼容，继续停写，保留现场，按 [恢复手册](recovery.md) 在**新的隔离目录和新卷**恢复并核对两次快照及上游投递。旧恢复点无法自动合并升级后的变化。切勿删除原卷、清空 SQLite、恢复整站目录或同时运行两个写入者。
