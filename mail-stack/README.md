# Yuond Mail 服务端部署与交接

v7.0.0 的默认 Compose 由一个 Go 服务负责管理 API、同步、读信、验证码、未读统计、短链、SSE 和 IMAPS。PostgreSQL 保存邮件索引与事件，本地 SQLite WAL 保存已读、收藏、短链和暂存转发。React 管理端和独立读信页分开构建。运行容器和宿主机助手均无需安装 Python。

## v7.0.0 运维入口

- [全新服务器 Docker 部署](../docs/v7.0.0-docker.md)覆盖基础服务、自建域名、前端发布、验收与排错。
- [原始 main 和 V6.6 数据迁移](../docs/v7.0.0-migration.md)覆盖停写、完整恢复点、卷映射、增量回退。下文的旧版本号仅供追溯，回退时必须保留自己原先实际使用的版本。
- [公开读信与四服务实测](../docs/console-v8.5.md)、[迁移演练](../docs/console-v8.2.md)、[就绪与性能指标](../docs/console-v8.0-monitor.md)和[数据库检查](../docs/console-v8.0-database.md)记录正式版所用的验收依据。已完成单实例切换后的兼容升级另见[发布与回退手册](../docs/console-v8.0.md)。

## 新环境准备

1. 在仓库根目录运行 `npm ci && npm run build && npm run build:reader`。管理端使用下面的发布步骤。公开读信构建 `dist-reader` 单独只读挂载，容器用户 10001 必须可读。不要把两个产物合并。独立复制 API 目录时，应将 `ICLOUD_API_READER_DIR` 设置为读信产物的绝对路径。切换公开读信版本时用独立目录，保留上版及仍有旧标签页使用的哈希资源。
2. 阅读[核心配置与密钥说明](icloud-api/README.md)。在 `mail-stack/icloud-api` 参考 [.env.example](icloud-api/.env.example) 创建本机配置，限制权限。更新 HTTPS 域名、短链来源和邮件主机。默认宿主回环端口为 20017，容器内部 8080，使用不同端口须同步调整上游。保留 PostgreSQL、安装状态、密钥、邮件归档和 viewer 状态卷。未设置管理密码时沿用原入口脚本的初装生成流程。
3. 使用自建域名时，按实际主机配置 [Maddy](maddy/compose.yaml)、DNS 与证书，再安装[宿主机 Go 助手](../docs/console-v7.7-helper.md)。先检查 `/run/maddy-admin` 的 GID 和权限。API 只需要该目录的只读挂载，不得挂入 Docker socket。保留旧共享账号时迁移 Maddy 主机、端口、SNI、用户名与密码。自有域名管理使用 `docker compose -f compose.yaml -f compose.production.yaml config -q` 校验，确认实际路径后以相同文件组合构建、启动。无 Maddy 的隔离环境可只使用基础文件。
4. 空库启动时 Go 初始化原有 WAL 表和种子标记，在事务内安装[事件迁移](icloud-api/migrations/001_mail_events.sql)。已有事件表与触发器只核验，不重复执行 DDL。[在线辅助索引](icloud-api/migrations/002_inbox_indexes.sql)属于单独的容量维护步骤。验证 `/healthz` 为 200 且 `mail_events=true`。只有验证后的独占写入者可以接管流量。
5. 在同一 Nginx `http` 上下文加载[管理主机](nginx/console.conf.example)和[短链主机](nginx/links.conf.example)。两者共用一个上游。替换示例域名、证书、静态路径和 `__ADMIN_PATH__`（管理前缀的 32 个十六进制字符）。模板依赖 Nginx 1.29.3 以上和 QUIC 模块，按主机能力配置监听。先执行 `nginx -t`。确认短链主机无法访问管理 API，敏感路径不能记录查询凭据。

## 已有实例的切换与回退

**先核对两个旧版隐式默认值。** Compose 现在与 Go 配置一致，默认禁止弱收件人头回退，不预置信任私网代理。使用 Cloudflare → Gmail 等转发链路时，先用隔离样本核验正确归属、歧义收件人拒绝和真实投递。依赖仅有 To/Cc 的旧链路可能不再命中，切换前复核转发规则与 `ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS`。核实 API 看到的直接上游地址，只把实际代理 IP 或精确 CIDR 填入 `ICLOUD_API_TRUSTED_PROXIES`，再核对客户端地址和限流。生产组合强制安全 Cookie，必须使用 HTTPS。

1. 保留旧镜像、两套配置、密钥、证书和实际部署的旧版源码。停止旧调度及所有写入，等待旧进程、同步、IDLE 和事件消费者退出。旧版不识别新锁。禁止同时写同一状态目录。停写期间制作[完整恢复集](../docs/console-v7.7-backup.md)，同步保全原始卷、PostgreSQL 安装标识与配置、Maddy 数据。先在隔离机器恢复验证。
2. 保持原 Compose 项目名和卷标识。将 `ICLOUD_API_VIEWER_VOLUME` 指向旧服务 `./data` 的**绝对目录**，保留 `mail-viewer-reads.db` 和同目录的 WAL、SHM。禁止只挂单文件或用空目录代替。检查 UID 10001 的读写权限，确认短链、已读和暂存转发属于同一套库。已有业务数据但缺少状态库时，程序拒绝初始化。空库初始化可以通过设置 `ICLOUD_API_INIT_EMPTY_STATE=false` 关闭。
3. 移除旧写回地址 `ICLOUD_API_VIEWER_ORIGIN` 和指向 20019 的上游。默认组合启动单个 Go 实例。核对真实鉴权、短链、归档、读信、收藏、验证码、事件和实际收件后，才切换主机路由与调度。具体检查及限制见[验收记录](../docs/console-v7.7-7.8.md)。
4. 回退时，先撤走流量、暂停调度并终止新写入者，核对切换后的新邮件与变更。状态兼容时，用原目录和同一套数据库恢复旧部署。数据异常时先隔离当前状态，再从完整恢复点恢复并核对增量，避免丢失切换后的投递。旧服务、代理、助手与调度作为一个版本恢复。切勿执行 `docker compose down -v`。

## 运维入口

| 操作 | 入口 | 实施要点 |
| --- | --- | --- |
| SQL 备份与完整恢复集 | [mail-backup](../docs/console-v7.7-backup.md) | 定时 SQL 备份不包含密钥或正文。完整恢复集需要停写 |
| Maddy 清理 | [mail-prune](../docs/console-v7.7-prune.md) | 先用 `--dry-run` 核对。实际写入前确认备份、归档和 UIDPLUS |
| 域名、证书及转发 | [maddy-admin-helper](../docs/console-v7.7-helper.md) | 复用原 socket、路径和证书回滚流程 |

已有 cron 可沿用兼容入口。也可选择 [ops/](ops/) 下两组 systemd 服务与定时器，使用前核对宿主机路径，停用对应 cron。两个定时器共用 `/run/lock/yuond-mail-maintenance.lock`，冲突时退出并需要告警。清理定时器默认演练，未自动启用。证书同步沿用续签钩子。完整恢复前停止所有这些任务。

## 本地检查

在仓库根目录准备两套前端构建。Go 1.26 的基础测试不需要旧服务。真实数据库测试必须以非 root 用户运行，需要本地 PostgreSQL 17 服务端、客户端、citext 和 Nginx。测试自行初始化临时库，仅使用回环连接。

```sh
node --test tests/*.test.ts tests/*.test.mjs tests/console-v72-model.mjs
cd mail-stack/icloud-api
go vet ./...
go test -mod=readonly -count=1 ./...
ICLOUD_API_EVENTS_PG_TEST=true ICLOUD_API_PRUNE_PG_TEST=true ICLOUD_API_BACKUP_PG_TEST=true \
  go test -race -count=1 ./internal/events ./cmd/mail-prune ./cmd/mail-backup
NGINX_BIN="$(command -v nginx)" ICLOUD_API_CUTOVER_TEST=true YUOND_SOAK_SECONDS=180 \
  go test -timeout 10m -count=1 -v -run '^TestCutover$' ./cmd/icloud-api
```

V7.9 的独立历史样本、并发、收件与回滚演练见[验收与复现](../docs/console-v7.9.md)。工具不再执行 Python。回滚测试从本地 Git 对象构建 V7.8 二进制。

## 管理端发布与回滚

在独立构建目录运行 `npm ci` 和 `npm run build`。构建会核对入口和分块引用，生成 `dist/console-release.json`。将完整的 `dist/` 和 [console-release.mjs](../scripts/console-release.mjs) 放入站点目录以外的独立版本目录。每次发布使用新目录，保留上一个版本供回滚。

在静态服务器的版本目录中执行下列命令。示例使用 Node.js 22 或更高版本，发布端无需安装项目依赖。最后一个参数须与 [Nginx 模板](./nginx/console.conf.example) 中的静态目录一致。首次部署或迁移时同步更新入口、`assets/` 及 `@console_static_missing` 规则，保留实际前缀、证书和上游配置，校验 Nginx 配置后再生效。

```sh
node scripts/console-release.mjs publish ./dist /var/www/html/yuond-mail-web
```

脚本先核对构建清单和入口中每个 JS、CSS 的 SHA-256，再将分块写入目标目录的临时文件，以硬链接安装并逐个校验，最后在同一目录原子替换 `index.html`。目标文件系统需支持硬链接和原子重命名，发布用户需有写权限，Nginx 需有读取权限。缺件、内容损坏或同名文件冲突会中止切换。单独执行 `seal` 也会拒绝缺少按需分块、混用版本或把 HTML 保存成脚本的构建。

**在隔离环境验证 HTTP 响应**。先让测试站点的静态规则指向测试目录。下例中的回环端口及路径须与测试服务器一致。

```sh
node scripts/console-release.mjs publish ./dist ./test-webroot --verify-base http://127.0.0.1:8080/test/admin/
```

仅显式指定 `--verify-base` 时才会发送请求。参数为以斜杠结尾的 HTTPS 测试入口，回环地址也支持 HTTP。仅对清单中的 JS 和 CSS 各请求一次，最多并行 4 个，不发送登录凭据或跟随重定向。入口切换前会检查 HTTP 200、媒体类型和解压后的全部字节。若返回首页、旧版代码、截断内容或发生请求错误，脚本保留原入口。在多节点环境中，单个测试入口通过不能证明所有节点都已就绪。

- **多节点**。先在所有节点运行同一命令，将 `publish` 换为 `stage`。确认每个节点都有新分块后，再逐节点运行 `publish`。同一站点的发布任务应串行执行。
- **缓存**。两个 HTML 入口都需要 `no-store`。带哈希的 JS 和 CSS 应返回正确类型及长期缓存头。缺失文件应返回 404 和 `no-store`。反向代理和 CDN 也要遵循这些规则，关闭静态目录的错误缓存和 HTML 回退。迁移时清除已有的过期入口和缓存的 404。
- **按需加载**。浏览器只准备当前页面及其依赖，校验成功后才执行模块。共享样式会等待同一次加载。若脚本请求返回 `200 text/html`，先检查对应分块在各节点是否存在，再检查访问前缀、代理重写和静态目录的 HTML 回退。请勿在 CDN 上二次压缩改写源码、注入脚本或更改字符编码，正常的 gzip 和 Brotli 传输压缩不受影响。代理应透传资源查询参数。定向恢复网络故障涉及的 JS 依赖需要支持动态导入映射的浏览器。若额外设置 CSP，需允许构建入口脚本及导入映射。
- **旧标签与回滚**。旧标签页可能在数天后首次打开某个按需加载的页面。不要清空站点目录、直接覆盖构建或使用 `rsync --delete`。回滚时在旧版本目录执行同一条 `publish` 命令。脚本保留所有旧分块，定期检查磁盘容量，只在旧会话和回滚窗口结束后清理不再引用的文件。
- **隔离验证**。构建后在仓库根目录运行 `node --test tests/console-release.test.mjs` 和 `(cd mail-stack/icloud-api && NGINX_BIN=/path/to/nginx go test -count=1 ./internal/testedge)`。后者仅启动临时回环服务。浏览器故障注入见 [console-asset-recovery.mjs](../tests/console-asset-recovery.mjs)。
