# Yuond Mail v7.0.0

自托管邮箱控制台正式版。管理 API、邮件同步、事件推送和公开读信由同一 Go 服务提供，保留 React 管理端与独立读信页。PostgreSQL 保存投递和事件，SQLite WAL 保存已读、自用收藏、短链等状态，原始邮件正文使用独立归档卷。

## 选择安装路径

- **[服务器免编译部署和旧机升级](https://github.com/TimYuhong/yuond-mail-web/blob/75cedcb343095e8081c0a533c6def5121871c79d/docs/v7.0.0-images.md)**。选择 `yuond-mail-v7.0.0-compose-linux-amd64.tar.gz` 或对应 ARM64 包。在线可直接拉取 GHCR 镜像，受限网络可通过离线包加载。已有 Go 与 Python 分离实例请先阅读第 1～4 节，保留原数据库与挂载，不要整组启动空机模板。
- [新服务器 Docker 部署](https://github.com/TimYuhong/yuond-mail-web/blob/v7.0.0/docs/v7.0.0-docker.md)涵盖基础服务、反向代理和可选的自建域名收件。
- [已有 main 或 V6.6 数据的迁移与回退](https://github.com/TimYuhong/yuond-mail-web/blob/v7.0.0/docs/v7.0.0-migration.md)涵盖停写、备份、恢复验证、状态目录接管和切换后的增量保护。

**已有实例请先备份并演练恢复。** 原有 API 与读信服务必须先停止写入，保留实际使用的 Compose 项目名、卷、密钥、安装状态以及读信数据库所在的完整目录。禁止用删卷或空库初始化解决旧数据缺失。源码标签无法恢复服务器数据。

## 本版改动

- 公开短链和 Token 页会补读首屏加载间隙送达的邮件，处理断网、后台恢复、重复通知和链接撤销。
- 已读状态支持多个会话重新核对。IMAP IDLE 轮换后补同步，增加轮换与重连统计。
- 缩小自用已读列表及未读统计的查询范围，减少空闲时的事件清理查询与低频指标的内存分配。
- API 和 PostgreSQL 加入容器日志轮转。`mail-check` 增加可选卷空间和 SQLite WAL 长度告警。

## 下载与核对

| 文件 | 用途 |
| --- | --- |
| `yuond-mail-v7.0.0-compose-linux-*.tar.gz` | 免构建 Compose、管理端、公开读信页、预编译工具、同机迁移和回退脚本。专用旧机适配器面向 AMD64。 |
| `yuond-mail-v7.0.0-images-linux-*.tar.gz` | 同架构的 API 和定制 PostgreSQL 17 镜像，供 `docker load -i` 使用。 |
| `v7.0.0-images.md`、`SHA256SUMS-docker` | 免编译教程及上述新文件的独立校验清单，按教程校验所选架构。 |
| Source code | 对应标签的源代码、Dockerfile、Compose 和配置示例。后端按教程从源码构建 |
| `yuond-mail-v7.0.0-web.tar.gz` | 预构建的管理端 `dist/` 和读信页 `dist-reader/`，在新的版本目录中解包 |
| `v7.0.0-docker.md` 和 `v7.0.0-migration.md` | 两份中文操作教程 |
| `SHA256SUMS` | 前端包与两份教程的 SHA-256 校验值。四个附件放在同一目录后运行 `sha256sum -c SHA256SUMS` |

## 验收范围

两个镜像为 `ghcr.io/timyuhong/yuond-mail-api:v7.0.0` 和 `ghcr.io/timyuhong/yuond-mail-postgres:v7.0.0`。在线模板固定多架构摘要。[容器发布与演练记录](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52773696706)包含双架构拉取、离线启动、V6.6 升级与回退、数据库恢复和两套 Nginx 路由测试，均使用隔离环境和合成数据。

[隔离环境实测](https://github.com/TimYuhong/yuond-mail-web/blob/v7.0.0/docs/console-v8.5.md)通过真实 Chrome 收件、Docker 恢复与回退验证。四服务连续低负载运行 30 分钟，28 封计时邮件全部收齐，Nginx 后的收件列表可见延迟 P95 为 125.753 ms。数据来自合成邮箱，正式接流量前仍需验证目标服务器的域名、证书和公网投递。

本次以 `v7.0.0` 为正式版本号。文档中的 V7.x、V8.x 是研发阶段编号。历史源码保留在 [archive/pre-ui](https://github.com/TimYuhong/yuond-mail-web/tree/archive/pre-ui) 和 [v6.6.0](https://github.com/TimYuhong/yuond-mail-web/tree/v6.6.0)，[独立开发分支](https://github.com/TimYuhong/yuond-mail-web/tree/migration/yuond-v7-inbox)继续保留。
