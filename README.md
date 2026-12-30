<p align="center">
  <img src="./src/assets/favicon.svg" width="54" height="54" alt="">
</p>

<h1 align="center">Yuond Mail</h1>

<p align="center">
  自托管的隐私邮箱控制台<br>
  集中管理 iCloud 隐藏邮箱和自建域名地址，查收邮件、复制验证码、追踪收件延迟。
</p>

<p align="center">
  <a href="./docs/v7.0.2.md">V7.0.2 收件与计时</a> &nbsp;·&nbsp;
  <a href="https://github.com/TimYuhong/yuond-mail-web/releases/tag/v7.0.0">v7.0.0 正式版</a> &nbsp;·&nbsp;
  <a href="./docs/v7.0.0-images.md">预构建镜像与同机迁移</a> &nbsp;·&nbsp;
  <a href="./docs/v7.0.0-docker.md">源码部署</a> &nbsp;·&nbsp;
  <a href="./docs/v7.0.0-migration.md">旧版迁移</a> &nbsp;·&nbsp;
  <a href="#本地开发">本地开发</a> &nbsp;·&nbsp;
  <a href="./mail-stack/icloud-api/docs/openapi.yaml">OpenAPI</a> &nbsp;·&nbsp;
  <a href="#项目结构">项目结构</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/images/overview-dark.png">
  <img src="./docs/images/overview.png" width="100%" alt="Yuond Mail 总览，展示外部邮箱、自用收藏、未读邮件、收件趋势和域名监听状态">
</picture>

<p align="center"><sub>控制台实拍 · 使用模拟数据 · 支持浅色与深色外观</sub></p>

## 从新邮件到验证码

**查收最新来信**　从总览的未读数进入「外部邮箱」或「自用收藏」。点击邮箱所在行的空白处即可展开最新来信，点击「读信」查看邮件列表和邮件正文。

**同时收到多个验证码**　展开顶部通知，按平台、用途备注和收件地址找到对应邮件。开启隐私模式后，验证码数字会隐藏，仍可直接复制。

**管理自用地址**　把个人邮箱转入「自用收藏」，按用途或所属主号整理。你仍会收到新邮件通知，总览也会统计未读数。外部取码和查看链接无法访问这些邮件，「外部邮箱」的批量操作也不会选中自用地址。

**排查收件延迟**　在「设置与状态 → 性能监控」查看同步请求、归档、事件排队和浏览器通知的耗时。结合域名 IDLE 连接状态、运行日志和操作审计，判断延迟发生在哪一段。

> 按 <kbd>Ctrl</kbd> + <kbd>K</kbd>（macOS 使用 <kbd>⌘</kbd> + <kbd>K</kbd>）可以快速切换页面。

## 任务与审计

「任务中心」显示本次会话的批量生成、修改标签、MX 检测和转发切换结果。刷新或退出后记录会清空。需要追溯时，可通过请求编号查找「操作审计」。[查看本次界面改动和验收步骤](./docs/console-v4.md)。

## 部署邮局

**[Yuond Mail v7.0.0 正式版](https://github.com/TimYuhong/yuond-mail-web/releases/tag/v7.0.0)** 将管理 API、同步、事件和公开读信合入同一 Go 服务，配套 PostgreSQL、SQLite 状态卷和两套 React 静态资源。自建域名额外需要 Maddy、DNS、TLS 与宿主机助手。

- **全新服务器**　按 [Docker 部署教程](./docs/v7.0.0-docker.md) 准备域名、配置、持久化卷和反向代理。Release 提供两套前端的预构建包，后端通过 Compose 从同一标签构建。
- **已有邮件或主号**　先读 [旧版数据迁移与回退教程](./docs/v7.0.0-migration.md)。保留旧版完整恢复点，确认旧写入者退出，使用原有项目名和卷。不要用空库初始化来修复缺失的旧数据。

正式版本号为 `v7.0.0`。下列 V7.x 和 V8.x 文档记录研发及验收阶段，部署以正式标签和上面两份教程为准。

| 你要做的事 | 从这里开始 |
| --- | --- |
| 接入 iCloud 主号、配置归档和只读 IMAPS | [核心服务指南](./mail-stack/icloud-api/README.md) |
| 正式版验收依据 | [V8.4.1 + V8.5 公开读信、四服务 30 分钟实测和磁盘管理](./docs/console-v8.5.md) |
| V8.4 管理端基线 | [V8.4 浏览器收件、验证码与跨会话同步](./docs/console-v8.4.md) |
| V8.3 轻载基线 | [30 分钟自动收件、同步和空闲占用](./docs/console-v8.3.md) |
| V8.2 发布准备 | [历史归档、迁移和回退](./docs/console-v8.2.md) |
| V8.1 候选验收 | [128 会话、持续压测与故障恢复实测](./docs/console-v8.1.md) |
| V8.0 稳定性与发布 | [实测结果与发布手册](./docs/console-v8.0.md) · [监控](./docs/console-v8.0-monitor.md) · [数据库](./docs/console-v8.0-database.md) · [Docker 演练](./docs/console-v8.0-docker.md) |
| V7 独立迁移、验收与回切 | [V7.9 实库验收与测试工具](./docs/console-v7.9.md) · [V7.7–V7.8 切换](./docs/console-v7.7-7.8.md) · [备份与恢复](./docs/console-v7.7-backup.md) · [邮件清理](./docs/console-v7.7-prune.md) |
| 配置邮件事件和实时通知 | [事件迁移](./mail-stack/icloud-api/migrations/001_mail_events.sql) · [读信服务环境变量](./mail-stack/icloud-api/.env.example) |
| 接入自建域名 | [Maddy 配置](./mail-stack/maddy/maddy.conf) · [域名管理助手](./mail-stack/maddy/maddy-admin-helper.service) |
| 发布管理端和公开短链 | [控制台反向代理](./mail-stack/nginx/console.conf.example) · [短链反向代理](./mail-stack/nginx/links.conf.example) |

> [!IMPORTANT]
> iCloud 接入依赖 Apple 的服务，属于非官方集成。建议先用测试账号验证同步和收件。配置模板中的站点与账号均为示例。请独立保管主密钥、安装状态、数据库、邮件归档和证书，避免将真实凭据或带访问权限的链接提交到 Git。

## 本地开发

开发、持续集成和版本发布统一使用 `main` 分支。历史版本可通过 [Tags](https://github.com/TimYuhong/yuond-mail-web/tags) 查看。

在仓库根目录使用 Node.js 24 和 npm。前端使用 React 19、TypeScript、Vite 和 Tailwind CSS 4。

```sh
npm ci
npm run dev
```

以上命令只启动 Web 开发服务器。要登录和查看邮件，请先准备测试后端，将 [`.env.example`](./.env.example) 复制为 `.env.local`，设置 `VITE_DEV_PROXY_TARGET` 后重启 Vite。

默认开发代理只转发 `/admin/api`。如果设置了 `VITE_ADMIN_BASE`，请同步检查 [Vite 代理规则](./vite.config.ts) 是否匹配。生产环境由 Nginx 托管静态资源，浏览器从访问路径识别管理入口。请按[管理端发布与回滚](./mail-stack/README.md#管理端发布与回滚)先发布分块、再切换入口，避免覆盖目录导致旧页面加载失败。

```sh
npm run typecheck
npm run build
npm run preview
```

`npm run preview` 用于本地检查构建产物。各服务的测试命令见 [本地检查](./mail-stack/README.md#本地检查)。

## 项目结构

| 目录 | 职责 |
| --- | --- |
| [`src/`](./src/) | React 管理端，包含总览、邮箱列表、主号管理、读信抽屉和性能监控 |
| [`mail-stack/icloud-api/`](./mail-stack/icloud-api/) | Go 核心服务，管理主号、同步邮件、归档正文并提供 API 和只读 IMAPS |
| [`mail-reader/`](./mail-reader/) | 独立的公开读信界面，复用管理端组件，由 Go 处理正文、验证码、未读、自用隔离和 SSE |
| [`mail-stack/maddy/`](./mail-stack/maddy/) | 自建域名收件、中转邮箱管理和归档后清理 |
| [`mail-stack/nginx/`](./mail-stack/nginx/) | 静态资源、管理 API、实时连接及公开短链的路由模板 |

当前管理界面统一由 React 提供。服务端源码在 `mail-stack/`，历史补丁及旧服务可通过 Git 中的 `81f8040` 查看。
