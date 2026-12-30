# Yuond Mail 服务端源码与部署说明

此目录与仓库根目录的 React 管理端一起使用。收录日期为 2026-12-29。配置中的站点、邮箱、管理入口及环境专用地址已替换为示例。部署前请按实际环境配置。

## 版本和目录

| 目录 | 内容 |
| --- | --- |
| 仓库根目录 | React 管理端，基于已发布的 `7705af0`，保留五路性能优化 |
| `icloud-api/` | Go 核心服务、PostgreSQL 初始化脚本、OpenAPI 和测试。基于 `prod/yuond-custom` 的 `9ab4f425f0fcad3e9e52e228f79996e06aabf3cd`，已移除内置管理界面 |
| `uapi-mail-viewer/` | Python 读信、收件事件、验证码、实时通知、自用隔离、接口代理、迁移和测试。包含主号详情自用数量统计 |
| `maddy/` | 收件配置、域名接入、管理助手、证书同步、归档后清理及测试 |
| `nginx/` | 管理站点和公开短链站点的反向代理模板，包括 SSE、静态资源与缓存规则 |
| `ops/` | 服务器源码差异、原挂载布局示例、PostgreSQL 备份程序。未收录备份数据 |

移动客户端保留在同一 GitHub 所有者的独立私有仓库 `yuond-mail-app`，对应提交 `db3de6894b705f1e965535dc84ee2bb8e300529b`。前端素材 `src/assets/yuond-airmail.webp` 是保留的早期登录稿，当前页面未引用。

### Go 版本边界

管理端仅由 Nginx 托管根目录的 React 构建产物。Go 服务保留管理 API、公开接口、文档及健康检查。常规源码构建只需要 Go。服务器独立挂载的 Go 可执行文件没有可核对的 VCS 提交号，与磁盘源码可能存在差异。使用原有二进制时，在运行配置中将 `ICLOUD_API_WEB_ROOT` 显式置空，避免继承旧镜像的静态目录设置。

`ops/server-source.patch` 记录本目录与服务器磁盘源码的差异。只在需要比对磁盘版本时使用。可在本仓库根目录执行以下只读检查。

```sh
git apply --check --directory=mail-stack/icloud-api mail-stack/ops/server-source.patch
```

服务器 Compose 的挂载布局单独保存在 `ops/server-compose.yaml.example`，其中 runtime 文件需要另外提供。常规源码构建应采用下面的 Compose 组合。根目录 `deploy/` 中的补丁仅供历史追溯，无需再次套用。

## 新环境准备

1. 参阅 [Go 核心服务说明](icloud-api/README.md)。在 Linux 主机上将三个服务目录分别放在 `/opt/icloud-api`、`/opt/maddy` 和 `/opt/uapi-mail-viewer`，或同步调整脚本和服务单元的绝对路径。保持 Compose 项目名 `icloud-api`，读信服务引用其网络和数据卷。
2. 复制各自的 `.env.example` 为 `.env`，设置仅服务管理员可读。填写强密码，保持核心服务和读信服务对应的管理员账号一致。读信端配置同时供 Bash 读取，使用可被两者解析的引号，避免命令替换。示例域名、`192.0.2.10`、`__ADMIN_PATH__` 和示例邮箱均需按环境替换。特别核对 Maddy 主机、转发域名、IMAP SNI、脚本中的本地地址列表和 Nginx 上游端口。
3. 在 Go 目录执行 `docker compose -f compose.yaml -f compose.production.yaml config -q`，确认后再使用同一组合构建并启动。生产覆盖文件只引入资源限制和主机映射，避免旧二进制覆盖新构建。按核心服务说明取得安装生成的管理入口，读信端的 `ADMIN_PREFIX` 使用无结尾斜杠的完整入口，Nginx 使用同一路径。禁止把实际入口提交到仓库。
4. 在 Maddy 目录按实际域名维护 `data/maddy.conf`，可从 `maddy.conf` 复制。准备 TLS 文件、DNS 和初始 IMAP 邮箱。启动容器并安装 `maddy-admin-helper.service`，检查 Unix 套接字及组权限。容器内访问宿主机和宿主机访问本机的地址可能不同，运行宿主机维护脚本前请分别核实。维护脚本不会由克隆操作自动启用。
5. 待 PostgreSQL 初始化完成后，按 `uapi-mail-viewer/migrations/001_mail_events.sql` 的说明应用事件迁移，再启用事件消费。反向迁移独立保存。准备读信端可写的 `data/` 和所需外部卷，检查容器用户 10001 的权限。进入读信目录执行 `docker compose config -q`，确认后构建并启动。检查两个服务的 `/healthz`。
6. 仓库根目录运行 `npm ci`、`npm run build`。按[管理端发布与回滚](#管理端发布与回滚)发布静态文件，按 Nginx 模板调整资源目录、证书、上游、WAF 引用和 QUIC 支持。短链站点复用管理站点定义的读信上游，按现有 Nginx 环境校验配置。验证匿名访问权限、登录、实时通知与自用邮箱隔离。

## 本地检查

以下命令从仓库根目录执行。Go 版本见 `go.mod`，Python 依赖见 `requirements.txt`。后端测试使用测试数据。不要在生产数据库上运行压测或清理脚本。

```sh
npm run build
node --experimental-strip-types --test tests/directoryCache.test.ts
(cd mail-stack/icloud-api && go test ./...)
(cd mail-stack/uapi-mail-viewer && python -m unittest discover -s tests)
(cd mail-stack/maddy && python -m unittest discover -s tests)
```

仓库保存源码和配置结构。恢复原有业务还需要独立保管的主密钥、数据库、安装状态、邮件归档、Maddy 数据、证书和运行凭据。已有数据环境不可通过生成新密钥代替原密钥。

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
- **隔离验证**。构建后在仓库根目录运行 `node --test tests/console-release.test.mjs` 和 `NGINX_BIN=/path/to/nginx python3 tests/console-nginx.py dist`。后者仅启动临时回环服务。浏览器故障注入见 [console-asset-recovery.mjs](../tests/console-asset-recovery.mjs)。
