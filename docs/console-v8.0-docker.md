# V8.0 独立 Docker 部署与回退验收

[容器测试](../mail-stack/icloud-api/docker/lab80_test.go)使用临时 Compose 项目，检查当前提交、恢复后的当前提交和 V7.9 三个基础阶段，以及可选的真实发布和自动回退。正式服务没有新增对外端口。该演练不发布站点，不切换线上流量。

## 真实容器结果

2026-12-30 使用 GitHub 托管的临时 Ubuntu 24.04 主机、Docker Engine 28.0.4 和 Compose 2.38.2。[首次运行](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52718542805)完整容器测试用时 99.38 秒。[扩展运行](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52719509643/job/163161445255)在 `8d9d522` 增加真实发布流程后用时 103.87 秒，项目配置测试另用 0.55 秒。两次 CI 均通过。

| 扩展运行中的动作 | 耗时 |
| --- | ---: |
| PostgreSQL 及 V8.0 API 构建 | 37.58 s |
| V7.9 API 构建 | 25.13 s |
| 初次启动至健康 | 8.245 s |
| 七卷冷复制 | 246 ms |
| 恢复项目启动至健康 | 8.217 s |
| V7.9 容器启动至健康 | 3.157 s |
| 仅检查发布计划 | 290 ms |
| 真实发布 V7.9 至 V8.0 | 3.391 s |
| 切入不兼容候选，探针失败后自动回退至 V8.0 | 6.162 s |

各阶段还会在上表计时外登录并验证内容。将 V7.9 作为故障候选时，其原有 `/healthz` 正常，缺少新增的 `/readyz`，发布器必须以失败状态退出并验证已恢复的 V8.0。第三封在成功升级后送达，回退后仍须存在，三封邮件对应的归档、投递、最后 UID 均为 3。Maddy 仍使用同一个上游邮件卷。只读读信目录使用临时命名卷，由镜像内的构建产物填充。

## 本地进程验证

- 2026-12-30，本地 Docker CLI 29.10.2 无法连接 `/var/run/docker.sock`。显式开启真容器测试时返回失败，不会使用离线配置结果代替成功。
- Compose 5.8.1 已分别解析三份隔离配置。实测端口和宿主目录的反向用例均被拒绝。离线检查另行编译了探针，并验证了两份 Git 源码和读信构建的装配流程。
- 使用独立宿主进程复验了[容器探针](../mail-stack/icloud-api/docker/testdata/probe/main.go)的登录、收信、校验、恢复和 V7.9 回退后续收。此轮用临时测试覆盖文件将探针中的容器主机名、端口、密钥路径和用户名映射到本机测试资源，复用了 `TestMaddyDelivery`、真实 Maddy 0.9.8、PostgreSQL 17、正式入口脚本和 `mail-backup`。`mail-check` 在初装和恢复后均通过，另核对了 PostgreSQL 自定义归档中的 5 张表。整轮约 13.5 秒。
- 宿主进程结果不包含 Docker 镜像构建、容器网络、卷属主、PostgreSQL 容器初始化及冷快照切换。完整结果须以目标提交的 `TestDockerLab80` 实际日志为准。

## 真实 Docker 主机

在一次性 Linux Docker 主机运行。需要本地 daemon、系统级 Compose 插件、Go 1.26、Node 24、Git、tar 和完整 Git 历史。镜像构建使用 Docker Hub、Alpine 官方软件源和 Go 模块代理。使用干净检出，当前 API 由 `git archive HEAD` 导出，上个版本固定为 `d58b9a62ad26414f3553e8cc9fe4e9da790170b7`。读信静态文件需从当前检出重建。

```sh
set -eu
npm ci
npm run build:reader
cd mail-stack/icloud-api
docker version
docker compose version
YUOND_DOCKER_LAB=true go test -mod=readonly -count=1 -timeout=30m -v \
  -run '^TestDocker(Plan|Lab)80$' ./docker
```

检查两项都有明确的 `PASS`，尤其要看 `TestDockerLab80`。未设置开关时真实容器测试跳过。测试超时、读信文件缺失、镜像构建失败、登录失败、投递数量偏差及清理失败都会使验收失败。

| 步骤 | 验收条件 |
| --- | --- |
| 初装 | 真实 Dockerfile 构建 PostgreSQL 和 API，使用原安装脚本、非特权 API 用户和实际共享 socket。Maddy 使用原镜像及收件配置，临时密钥和密码只通过标准输入交付 |
| 健康与鉴权 | `/healthz` 事件开启，当前版 `/livez`、`/readyz` 及 `/app/mail-check` 成功。检查读信 JS 和缺失资源响应，匿名拒绝、CSRF 登录、会话有效、注销后不可读 |
| 收件 | 同步空邮箱后经 SMTP STARTTLS 向测试别名发送第一封邮件，IMAPS 同步。检查 HTML、验证码、已读、中文收藏、投递与归档数量和上游 UID |
| 停写与恢复 | 先停 API，用容器原生备份命令生成 PostgreSQL 自定义归档，检查文件头及 `pg_restore --list`。再停 PostgreSQL，确认进程已退出。只读复制七个持久卷至另七个全新空卷，保留权限和属主，使用新的 socket 卷启动。禁用空状态初始化，再次登录和检查收件 |
| 回退 | 停止并移除测试 API 容器，切换到 V7.9 镜像，仅挂恢复后的数据。审核旧邮件后投递第二封，要求投递数、归档数、上游 UID 均从 1 进入 2 |
| 退出 | 清理本次随机项目的容器、网络、卷和临时镜像标签。不会执行全局 prune |

这里实际用于恢复的是停机冷快照。逻辑归档只验证文件格式与目录。Maddy 作为上游持续运行，不随应用快照回退。跨 PostgreSQL 主版本及单独的 SQL/读状态/密钥/正文恢复按[完整恢复集流程](console-v7.7-backup.md)演练。

## 可选的真实发布附加检查

在一次性主机上按[分支工作流](../.github/workflows/v8-isolated.yml)构建同版 `mail-release` 和 `mail-backup`。额外设置 `YUOND_RELEASE_CLI` 为发布工具的绝对路径，`YUOND_RELEASE_OUT` 指向专用的 0700 空目录，路径不得包含符号链接。发布命令必须能从 PATH 找到备份工具，并有权限直接读取本机命名卷。GitHub 托管机只为宿主发布工具使用清空环境后的临时授权，未将 Docker socket 放入应用或测试容器。脚本退出时删除专为本次创建的测试恢复集。请勿在共享或生产引擎上执行。

[附加检查](../mail-stack/icloud-api/docker/release80_test.go)依次执行只读计划、真实升级、故障候选回退，每一步核实运行镜像。最终须有 `authenticated state and delivery checks passed recovered`，仅基础演练通过时没有这条记录。备份集在发布期间验证摘要，完整逻辑恢复至新库与新目录另见[独立进程实测](console-v8.0.md#故障备份与回退)。

## 无 Docker daemon 时的离线检查

先在仓库根目录完成读信页构建，再运行以下命令。`DOCKER_COMPOSE_BIN` 指向 Compose 插件本身的绝对路径。仅校验配置时可以省略 `YUOND_DOCKER_STAGE`。

```sh
cd mail-stack/icloud-api
DOCKER_COMPOSE_BIN="$(command -v docker-compose)" YUOND_DOCKER_STAGE=true \
  go test -mod=readonly -count=1 -v -run '^TestDockerPlan80$' ./docker
```

[项目生成器](../mail-stack/icloud-api/docker/plan80_test.go)从基础配置、生产覆盖和 Maddy 配置读取白名单。使用随机项目前缀、全新命名卷和内部网络，禁用固定容器名、宿主目录、宿主网络、端口映射及外部 DNS 覆盖。数据库无网络，API 和 Maddy 仅在内部网络互通。镜像内附加测试探针、公开测试证书和静态读信构建。管理员请求只走容器内 HTTP 回环，因此仅在隔离配置中关闭 Secure Cookie。没有代理公网 TLS、Apple 账号、真实域名和第三方收信测试。
