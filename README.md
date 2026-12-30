<p align="center">
  <img src="./src/assets/favicon.svg" width="54" height="54" alt="">
</p>

<h1 align="center">Yuond Mail</h1>

<p align="center">
  自托管的隐私邮箱控制台<br>
  集中管理 iCloud 隐藏邮箱和自有域名邮箱，查收邮件、复制验证码、分享读信链接。
</p>

<p align="center">
  <a href="https://github.com/TimYuhong/yuond-mail-web/releases/tag/v7.0.2">下载 v7.0.2</a> &nbsp;·&nbsp;
  <a href="./docs/usage.md">使用指南</a> &nbsp;·&nbsp;
  <a href="#部署与升级">部署与升级</a> &nbsp;·&nbsp;
  <a href="./mail-stack/icloud-api/docs/openapi.yaml">API 文档</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/images/overview-v7-dark.png">
  <img src="./.github/images/overview-v7-light.png" width="100%" alt="Yuond Mail V7.0.2 总览，展示收件趋势、邮箱地址分布、最近来信与域名监听状态">
</picture>

<p align="center"><sub>V7.0.2 总览 &nbsp;·&nbsp; <a href="./.github/images/overview-v7-light.png">浅色</a> / <a href="./.github/images/overview-v7-dark.png">深色</a> &nbsp;·&nbsp; 截图使用模拟数据</sub></p>

## 主要功能

- **多邮箱管理**　同步多个 iCloud 主号下的隐藏邮箱，或用自己的域名收件。按用途添加备注和标签，方便找到每个地址对应的账号。
- **收件总览**　查看最近来信、未读数量和各域名的监听状态，按 24 小时或 7 天查看收件趋势。
- **实时收件**　新邮件到达时，直接在通知中查看收件地址、用途和验证码。隐私模式会隐藏验证码，仍可一键复制。
- **独立读信链接**　为指定邮箱生成链接。持有链接的人可以在浏览器里查看该邮箱的来信，无需登录管理端。
- **自用收藏**　把个人地址单独管理。移入收藏后，外部取码和读信链接无法访问这些邮件，「外部邮箱」中的批量操作也会跳过这些地址。
- **邮件归档**　邮件保存在自己的服务器上。可以通过只读 IMAP 接入邮件客户端，也可以通过 API 获取验证码。

## 部署与升级

后端提供适用于 Linux AMD64 和 ARM64 的 Docker 镜像。管理端与公开读信页使用同一份[前端压缩包](https://github.com/TimYuhong/yuond-mail-web/releases/download/v7.0.2/yuond-mail-v7.0.2-web.tar.gz)，分别位于 `dist` 和 `dist-reader`。请搭配同版本的后端使用。

```sh
docker pull ghcr.io/timyuhong/yuond-mail-api:v7.0.2
```

- [首次部署](./docs/deployment.md)　通过 Docker Compose 安装 V7.0.2，配置管理站、公开读信页和可选的自建域名收件。
- [版本升级](./docs/upgrade.md)　已有 V7 实例可保留数据库和邮件归档，配套更新后端镜像与两个前端目录。
- [数据迁移](./docs/migration.md)　从旧版迁移前，确认密钥、邮件、数据库和读信状态能一起恢复。
- [故障回滚](./docs/rollback.md)　根据故障范围选择退回原程序或从完整备份恢复。

> [!NOTE]
> iCloud 接入使用非官方接口，可能受 Apple 服务变更影响。请妥善保管读信链接和访问凭据，并为重要邮件保留独立备份。
