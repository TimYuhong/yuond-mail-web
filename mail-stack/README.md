# Yuond Mail 服务端源码与部署说明

此目录与仓库根目录的 React 管理端一起使用。收录日期为 2026-12-29。配置中的站点、邮箱、管理入口及环境专用地址已替换为示例。部署前请按实际环境配置。

## 版本和目录

| 目录 | 内容 |
| --- | --- |
| 仓库根目录 | React 管理端，基于已发布的 `7705af0`，保留五路性能优化 |
| `icloud-api/` | Go 核心服务、PostgreSQL 初始化脚本、内置 Vue 管理端、OpenAPI 和测试。取自本地 `prod/yuond-custom` 的 `9ab4f425f0fcad3e9e52e228f79996e06aabf3cd` |
| `uapi-mail-viewer/` | Python 读信、收件事件、验证码、实时通知、自用隔离、接口代理、迁移和测试。包含主号详情自用数量统计 |
| `maddy/` | 收件配置、域名接入、管理助手、证书同步、归档后清理及测试 |
| `frontend/` | 部署过的旧版收件箱扩展，已与服务器文件核对。当前 React 入口无需手动注入 |
| `nginx/` | 管理站点和公开短链站点的反向代理模板，包括 SSE、静态资源与缓存规则 |
| `ops/` | 服务器源码差异、原挂载布局示例、PostgreSQL 备份程序。未收录备份数据 |

移动客户端保留在同一 GitHub 所有者的独立私有仓库 `yuond-mail-app`，对应提交 `db3de6894b705f1e965535dc84ee2bb8e300529b`。前端素材 `src/assets/yuond-airmail.webp` 是保留的早期登录稿，当前页面未引用。

### Go 版本边界

服务器使用独立挂载的可执行文件和预构建 Vue 目录。当前二进制没有可核对的 VCS 提交号。机器上的 Go 源码目录与本地生产分支有差异，不能据此确认运行二进制来自哪个提交。常规构建使用 `icloud-api/` 的完整本地生产分支源码。

`ops/server-source.patch` 记录从上述基线到服务器磁盘源码的差异，包含服务器缺少的测试和旧版 Vue 文件差异。只在需要比对磁盘版本时使用。可在本仓库根目录执行以下只读检查。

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
6. 仓库根目录运行 `npm ci`、`npm run build`。将 `dist/` 作为静态站点部署，按 Nginx 模板调整资源目录、证书、上游、WAF 引用和 QUIC 支持。短链站点复用管理站点定义的读信上游，按现有 Nginx 环境校验配置。验证匿名访问权限、登录、实时通知与自用邮箱隔离。

## 本地检查

以下命令从仓库根目录执行。Go 版本见 `go.mod`，Python 依赖见 `requirements.txt`。后端测试使用测试数据。不要在生产数据库上运行压测或清理脚本。

```sh
npm run build
node --experimental-strip-types --test tests/directoryCache.test.ts
(cd mail-stack/icloud-api && go test ./...)
(cd mail-stack/icloud-api/web && npm ci && npm test)
(cd mail-stack/uapi-mail-viewer && python -m unittest discover -s tests)
(cd mail-stack/maddy && python -m unittest discover -s tests)
```

仓库保存源码和配置结构。恢复原有业务还需要独立保管的主密钥、数据库、安装状态、邮件归档、Maddy 数据、证书和运行凭据。已有数据环境不可通过生成新密钥代替原密钥。
