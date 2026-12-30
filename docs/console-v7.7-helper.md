# V7.7 Maddy 宿主机助手

[Go 助手](../mail-stack/icloud-api/cmd/maddy-admin-helper)在 Linux 宿主机运行。原有两个脚本路径保留，直接执行同一个二进制。Web 进程继续使用受限的 Unix socket。整个变更只涉及部署包和宿主机程序，部署前须单独验收实际容器、IMAPS 和证书。

| 入口 | 行为 |
| --- | --- |
| `/opt/maddy/maddy-admin-helper` | 无子命令时监听 `/run/maddy-admin/admin.sock`。仅接受 `list_domains`、`add_domain`、`provision_relay_mailbox`。 |
| `/opt/maddy/add-domain.sh example.test` | 调用 `add-domain example.test`，幂等配置域名、凭据与 `inbox@example.test`，输出域名、IMAP 地址和账号。 |
| `/opt/maddy/sync-cert.sh` | 调用 `sync-cert`，从 Certbot 目录同步私钥和证书链。仅宿主机管理员或续签任务可以执行这个维护入口。 |

## 切换前准备

1. 在 `mail-stack/icloud-api` 中构建。按目标主机指定 `GOARCH`，并保留旧助手、旧 unit、脚本和配置的一致快照。

   ```sh
   CGO_ENABLED=0 GOOS=linux go build -mod=readonly -trimpath -o /tmp/maddy-admin-helper ./cmd/maddy-admin-helper
   ```

2. 将二进制和两个脚本安装到上表位置，建议 root 所有、权限 0700，目录不可由非管理员写入。使用[配套 systemd 单元](../mail-stack/maddy/maddy-admin-helper.service)。确保 Docker CLI 在宿主机受信任的 `PATH` 中，使用本地默认 Docker socket。只将助手的专用运行目录挂入 API 容器，禁止向 API 容器授予 Docker 权限。
3. 从现有密钥管理系统单独提供 Maddy 共享密码。推荐将单行值写入 root 所有、权限 0600、非符号链接的 `/etc/yuond/maddy-imap-password`。显式指定的 `MADDY_IMAP_PASSWORD_FILE` 优先，其次为 `MADDY_IMAP_PASSWORD`，最后使用默认文件。API 端的 `MADDY_IMAP_PASSWORD` 需与之相同。缺少密码时，创建共享凭据会失败。独立转发凭据继续随机生成。
4. 删除旧参数 `--add-script` 和变量 `MADDY_ADD_DOMAIN_SCRIPT`。助手不再加载其他服务的 `.env`。unit 可从 `/etc/yuond/maddy-admin.env` 读取环境变量。命令行和续签任务需单独注入相同的非默认值。配置目录、锁文件、运行目录均需指向同一套实例。

| 参数 | 默认值或条件 |
| --- | --- |
| `MADDY_ADMIN_SOCKET`、`MADDY_ADMIN_GID` | unit 显式传入 `--socket /run/maddy-admin/admin.sock --gid 10001`。目录 root:10001、0750，socket 0660。调整时同步修改 unit 的 Group、RuntimeDirectory、参数和 API 组权限。 |
| `MADDY_CONF_PATH`、`MADDY_CONTAINER` | `/opt/maddy/data/maddy.conf` 和 `maddy`。整个配置目录挂入容器的 `/data`。修改路径时同步调整 unit 的 ReadWritePaths。 |
| `MADDY_LOCK_FILE` | 默认在 socket 目录下使用 `add-domain.lock`，串行化配置、凭据和证书变更。 |
| `MADDY_IMAP_CONNECT_HOST`、`MADDY_IMAP_PORT`、`MADDY_IMAP_SNI` | `127.0.0.1`、`993`、`mail.example.org`。按证书实际名称替换示例域名。 |
| `MADDY_CERT_DIR` | `/etc/letsencrypt/live/<MADDY_IMAP_SNI>`。目标为配置文件同级的 `tls` 目录，需预先建立。 |

## 验收与回退

先在独立主机上停用旧写入入口，等待正在执行的任务结束，核对暂存转发及当前配置。安装后重载 unit 定义并启动新助手，检查 socket 权限。使用隔离域名测试列表、重复接入、独立转发准备与绑定、IMAPS 登录、实际投递和续签，确认日志无密码。旧助手与新助手不能同时写入。回退前再次停止写入，先核对已创建的账号、最新配置、凭据和暂存状态，随后恢复旧版部署包。替换可执行文件不会撤销已成功的业务写入。

- 域名变更先在当前容器执行 `verify-config`，再以同目录重命名发布。已有账号和凭据保持不变。失败时只补偿本次已确认创建的项。若命令超时、回滚失败或操作中断，须人工对照容器账号、凭据、配置和 API 暂存记录。配置时间晚于容器启动时间时，重复接入会补做重启。
- 证书同步允许 Certbot 源符号链接，拒绝目标符号链接。检查密钥匹配、主机名和有效期，信任链与对外提供的证书须另行验收。无源私钥且无待重载记录时跳过。内容和权限均未变化时无需重启。
- 证书和私钥逐文件原子替换，两者无法同时提交。发布前写入 `tls/.yuond-reload-pending`。重启或就绪检查失败时，若旧证书与私钥匹配则尝试恢复并重新启动，返回失败并保留标记。修复源文件或容器后再次执行 `sync-cert`，成功才清除标记。首次安装缺少旧文件、旧文件损坏或恢复失败时，先从备份还原匹配的密钥与证书并复查实际服务状态。

## 隔离测试

在 `mail-stack/icloud-api` 中执行。测试使用临时配置、模拟命令、内存管道和本地生成的测试证书。

```sh
go vet -mod=readonly ./cmd/maddy-admin-helper
go test -mod=readonly -race -count=2 -v ./cmd/maddy-admin-helper
go test -mod=readonly ./cmd/maddy-admin-helper -run '^$' -fuzz=FuzzNativeDomainRules -fuzztime=6s -parallel=2
```

属性测试检查域名与路由重复写入的幂等性、换行格式和规则顺序。旧实现会将其他 SMTP 段中的同名地址误认作本地转发规则。回归用例确保只有 `local_routing` 的直接子规则才可阻止插入。故障注入覆盖暂存未确认、写入失败、重启失败、证书不匹配和重载中断。若测试环境禁用 Unix socket，真实 socket 测试会跳过，需在目标 Linux 测试机补验。
