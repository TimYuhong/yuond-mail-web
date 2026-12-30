# V7.5　域名接入与转发绑定

2026-12-30。沿用管理端 React 调用、管理员会话、现有主密钥、PostgreSQL 和原 SQLite WAL。默认路由保持原状。未切换线上服务，也未连接真实 Maddy、Apple 或外部 DNS。

## 调用与权限

[六条路由](../mail-stack/icloud-api/internal/httpserver/relay.go) 都位于现有管理前缀下的 `/api/v1/mail-box`。逐次校验同源、会话及密码版本，响应禁止缓存。`provision` 和 `bind` 另校验 `X-CSRF-Token`。HTTP 响应不会带出 IMAP 密码、密文、外部命令输出或主密钥。每进程同时处理至多 16 个此类请求，超限返回 503。

| 路径 | 处理方式 |
| --- | --- |
| `GET /domains` | 合并 Maddy 和数据库中的域名，按域名统计真实邮箱数量，联动 IDLE 状态。助手不可用时仍列出数据库主号并标记 `helper_available=false`。 |
| `GET /domains/check-mx` | 使用系统解析器的绝对域名和 8 秒超时。区分主 MX、同优先级、仅备份、未匹配和解析失败。解析器由运行环境管理。 |
| `POST /domains` | 先检查名称、主号身份、加密配置和 IDLE，再让助手接入域名。创建或复用 `custom@域名`，用 `inbox@域名` 收信，触发 IDLE 重新发现。重复接入不会重置密码。 |
| `POST /accounts/:id/maddy-relay/provision` | 拒绝自建域名主号、保留名、其他主号占用及别名冲突。返回地址、主机、端口、状态与版本。相同准备操作复用已有版本。 |
| `GET /accounts/:id/maddy-relay/verification-code` | 固定配置的 IMAPS 接入点，TLS 校验证书和名称，读操作使用 EXAMINE 和 BODY.PEEK。最近 20 封先查元数据，只读取不超过 256 KiB、15 分钟内、且不早于暂存前 60 秒的候选正文。复用 MIME 遍历、HTML 可见文字过滤，限定 Apple 发件域与六位验证码语义。发件域只是筛选条件，不代表发件身份认证。 |
| `POST /accounts/:id/maddy-relay/bind` | 验证地址、版本、登录及 UIDVALIDITY。提交后唤醒 IDLE 发现和已有同步队列。已绑定同一地址可再次确认。 |

## 写入与故障恢复

- [主机侧程序](../mail-stack/icloud-api/cmd/maddy-admin-helper) 只通过 Unix socket 接受三个固定动作。默认原生操作，无需 Python。文件锁与现有接入脚本共用，临时配置由当前容器验证后原子替换。仅在配置变更或容器启动早于配置更新时间时重启。创建失败只补偿本次新建的资源，保留已有密码、邮箱和原配置。发生补偿异常应人工核对容器和配置。
- [准备与绑定](../mail-stack/icloud-api/internal/relay/service.go) 先在 SQLite 用地址、账号和随机版本占位。Go 助手生成随机密码，通过本地协议提出暂存请求，API 用现有 `v1.` 格式加密入库并确认后，助手才开始修改主机。浏览器中断不取消已经开始的主机操作。遇到回包丢失，同一主号可在 120 秒占位期结束后使用同一地址重新发起准备，先验证此前的加密凭据。其他主号无法领取此地址。迟到的旧响应不能覆盖新版本。
- [绑定事务](../mail-stack/icloud-api/internal/store/relay.go) 复用地址命名空间锁、主号版本检查及归档锁。存在相同 UIDVALIDITY 的历史邮件时返回冲突。成功只重置旧的同步游标和待同步的已读任务，保留归档、别名及投递记录。PG 提交成功后再按版本清理 WAL。若清理失败，重复绑定识别已提交的密文，避免再次清空同步游标。
- 跨主机、PG 与 SQLite 不具备分布式事务保证。主机有部分残留、无法验证凭据、底层卷丢失等情况仍须人工处理。旧版助手支持单响应兼容路径，无法提供新版的操作前暂存保证。切换回旧版前先核对所有 `provisioning` 项，避免旧程序自动过期清理尚待恢复的记录。

## 运行条件与回退

- 服务端遵循 V7.3 独占模式。原写入端停用后才可设置 `ICLOUD_API_VIEWER_OWNER=true`，指向已初始化且已迁移的 `ICLOUD_API_INBOX_STATE_PATH`，不同时设置 `ICLOUD_API_VIEWER_ORIGIN`。域名接入需启用 `ICLOUD_API_IDLE_ENABLED=true`。保持原密钥文件，沿用 SQLite 的 `staged_maddy_relays`。核对旧表以 `address` 为主键，包含 `version`、`state`，保留 `lower(address)` 唯一索引。
- 两端一致配置 `MADDY_ADMIN_SOCKET`（默认 `/run/maddy-admin/admin.sock`）、`MADDY_IMAP_SNI` 和 `MADDY_IMAP_PORT`（默认 993）。自建域名密码 `MADDY_IMAP_PASSWORD` 由运行环境私密注入两端。Go 服务的 `MADDY_IMAP_HOST` 指向可达的 Maddy。主机助手使用 `MADDY_IMAP_CONNECT_HOST`（默认 `127.0.0.1`）。独立转发密码由助手生成。示例中的主机和域名不能直接用作实际配置。
- 在 `mail-stack/icloud-api` 下构建 `go build -mod=readonly -o /tmp/maddy-admin-helper ./cmd/maddy-admin-helper`。助手仅适用于 Linux。作为独立宿主机进程运行，专用 socket 目录需为助手用户所有、组为配置的 GID、权限 0750，助手会创建不存在的末级目录，socket 权限为 0660。Go Web 进程只需要挂载该目录，禁止向 Web 容器开放 Docker socket。助手支持 `--socket`、`--gid`、`--conf`、`--add-script`。主机变量 `MADDY_ADMIN_GID` 默认 `10001`，`MADDY_CONF_PATH` 默认 `/opt/maddy/data/maddy.conf`，`MADDY_CONTAINER` 默认 `maddy`，`MADDY_LOCK_FILE` 默认 socket 目录中的 `add-domain.lock`。配置目录在容器内挂载到 `/data`。仅在显式设置 `MADDY_ADD_DOMAIN_SCRIPT` 或 `--add-script` 时调用原有脚本，脚本负责自己的互斥与凭据加载。
- 回退时停止 Go 写入及助手，保留主密钥、PG 和 WAL 的一致备份。确认无未完成的主机操作后再恢复旧助手和旧写入进程。切换程序版本不会撤销已经成功添加的域名和转发绑定。本分支未改线上 systemd 单元、定时清理或证书脚本。

## 隔离验证

在 `mail-stack/icloud-api` 中运行以下测试。

```bash
go test -mod=readonly -race ./internal/relay ./cmd/maddy-admin-helper ./internal/httpserver -run '^TestRelay' -count=1
go test -mod=readonly ./internal/relay -run '^$' -fuzz=FuzzRelayIdentifiers -fuzztime=5s -parallel=2
```

数据库回归复用仓库的测试工具，只启动临时回环 PostgreSQL。需要已有测试工具依赖、`initdb` 和 `pg_ctl`。以下命令从仓库根目录运行。

```bash
python - <<'PY'
import os, runpy, subprocess
database = runpy.run_path("tests/console-pg.py", init_globals={"VIEWER_BENCH": True})["database"]
with database() as (_, (port, password)):
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    env.update(YUOND_RELAY_TEST_PORT=str(port), YUOND_RELAY_TEST_PASSWORD=password, GIN_MODE="release")
    subprocess.run(["go", "test", "-mod=readonly", "-race", "-p", "1",
                    "./internal/relay", "./internal/httpserver",
                    "-run", "^TestRelay(Postgres|AuthContract)$", "-count=1", "-v"],
                   cwd="mail-stack/icloud-api", env=env, check=True)
PY
```

本次 16 个顶层回归用例通过，其中两个用独立 PostgreSQL 复验。标识符模糊测试执行 13,449 次，无失败。测试包含实际 Go 登录、会话 Cookie 和 CSRF、独立 PG 与本地 SQLite WAL、单地址并发竞争、错误版本、UID 冲突、迟到响应、提交后清理失败、配置恢复及 IDLE 唤醒。DNS、Docker 和真实外部邮箱均用隔离替身。IMAP 使用真实 Go 客户端和内存协议对端。当前沙箱禁止创建 Unix socket，`TestRelayHelperSocket` 遇到 `EPERM` 跳过。请求帧、凭据确认、拒绝确认和超长输入通过 `net.Pipe` 测试。真实宿主机的 socket 权限、容器重启和对外投递仍需在有相同权限的独立环境验证。
