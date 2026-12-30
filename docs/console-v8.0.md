# Yuond Mail V8.0 稳定性验收与发布手册

2026-12-30 在隔离环境验证。V8.0 继续用单个 Go 写入者、PostgreSQL、SQLite WAL、邮件归档和 Maddy。管理界面复用现有性能面板，只补指标标签。收件箱、读信、复制与动效实现未改动。没有改动 main、V6.6 或线上服务。

| 运维问题 | 处理方式 |
| --- | --- |
| 能否接流量 | [存活、就绪与资源监控](console-v8.0-monitor.md)区分进程退出、主库断连、只读状态、事件停滞和状态卷异常 |
| 迁移或恢复后数据是否匹配 | [mail-check](console-v8.0-database.md)只读核对索引、触发器、积压、收藏归属及 UID。复用清理程序的受限连接和现有状态库读取器 |
| 新版本能否启动、收件及回退 | [真实 Docker 演练](console-v8.0-docker.md)用新卷验证收件、备份目录、冷恢复及旧版本续收。检查由 [V7 分支工作流](../.github/workflows/v8-isolated.yml)运行，只有仓库读取权限，无线上发布步骤 |
| 如何升级 | [mail-release](../mail-stack/icloud-api/cmd/mail-release/main_linux.go)默认只检查计划，显式执行才停写。复用 [mail-backup](console-v7.7-backup.md)制作完整恢复集并校验，复用 Compose 管理单个 API 容器 |

## 回归范围

[GitHub Actions 实测](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52719509643)对应代码 `8d9d522`，两个任务均通过。[Docker 与发布日志](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52719509643/job/163161445255)中，容器演练 103.87 秒。恢复后的 V7.9 使用 `mail-release` 升级到 V8.0 用时 3.39 秒，再指定缺少 `/readyz` 的 V7.9 作为失败候选，自动恢复 V8.0 用时 6.16 秒。两次发布均制作并验证完整恢复集。核实实际镜像、三个上游 UID 对应的三条归档投递、会话、验证码、网页、已读及收藏。时间包含命令执行和镜像核对，后续登录与内容检查单独计时。

本地 `go vet` 通过，Go 全套回归 24 个测试包、658 个顶层测试通过。3 个有独立环境要求的顶层测试在该轮跳过，分别在 Linux 托管机验证 Unix 套接字和 Docker，在本机单独执行持续压测。发布器另有 19 个模拟分支覆盖配置漂移、外部凭据、挂载不匹配、异常停机、备份失败、探针失败和回退失败等情况。发布、备份与数据库检查工具均通过 `go test -race`。本机两个 React 构建和 90 项 Node 测试通过，托管任务执行其中 88 项，额外的 V7 契约脚本在本机运行。

## 收件箱持续负载

在独立 Linux 环境运行 Go 1.26.6、PostgreSQL 17.12、Nginx 1.30.6。60,000 封合成邮件。复用 [V7.9 登录与代理](../mail-stack/icloud-api/internal/httpserver/console_auth_test.go)、[契约样本](../mail-stack/icloud-api/internal/httpserver/perf79_postgres_test.go)和[并发请求校验](../mail-stack/icloud-api/internal/httpserver/perf79_test.go)。真实管理账号、密码散列、Cookie、CSRF、数据库鉴权与注销检查。Nginx 代理和 PostgreSQL 在本机运行，压测客户端与 HTTP 服务在同一 Go 测试进程。

每波 128 个工作协程一起发请求，整波结束再发下一波。每批预热一波、计时 64 波。普通批次轮转首页、翻页、外部、自用、主号和已读筛选，每第四批换为 128 种不同游标，减少相同查询合并的影响。所有波次核对 200、`no-store`、响应字节和服务端鉴权次数。RPS 含每批预热及批间开销。分位值只计非预热请求，从同时放行至读完响应，毫秒向上取整。固定空间直方图，超出 15 秒单独归桶。

| 场景 | 时长 | 鉴权请求 / 计时请求 | RPS | P50 / P95 / P99 | 最大值 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 会话，期间同时构建和回归 | 906.36 s | 2,163,200 / 2,129,920 | 2,386.69 | 26 / 86 / 132 ms | 485.30 ms |
| 2 会话，期间与主压测并行，两轮注销重登 | 213.72 s | 366,080 / 360,448 | 1,712.94 | 39 / 121 / 168 ms | 402.67 ms |
| 4 会话，回归完成后单独复测 | 184.21 s | 565,760 / 557,056 | 3,071.32 | 21 / 72 / 91 ms | 277.16 ms |

三轮通过的测试合计 3,095,040 次鉴权请求，3,047,424 个计时样本，没有响应校验失败。主压测在 V8 集成期间启动，后两轮包含定稿的资源采样与会话预算。独跑与并跑时长、负载和可用算力不同，数据不能推算语言加速比。128 代表每波请求数，亦不等于 128 个独立登录用户。没有验证公网持续到达率、24 小时运行或同等强度的写入。

主压测开始后的 28 个采样点中，测试进程 RSS 为 42.30–53.05 MiB，末次 42.86 MiB。文件描述符 89–96 个，末次 89。协程数 74–328，末次 74。主库连接池打开 5 个连接，累计等待 0 次。分段 P99 为 85–177 ms。采样仅反映当时值，未覆盖全部瞬时峰值及其他进程。零池等待不足以排除数据库查询、CPU 调度和客户端的耗时。

另一次极短间隔试验用 4 会话每 60 秒重登，外加撤销会话的对照登录，在第 9 次登录触发 429，未纳入通过的三轮。保留每 IP 10 分钟 8 次限制。[持续压测](../mail-stack/icloud-api/internal/httpserver/soak80_test.go)已提前检查登录预算。使用 2 会话每 80 秒轮换的复测在 83.91 和 164.87 秒完成两轮，结束时注销各会话并确认返回 401。

### 复测与延长

使用非 root 测试机，安装含 citext 的 PostgreSQL 17 服务端与客户端，并把其 bin 目录加到 PATH。使用已下载 Go 依赖的完整检出。命令只创建临时集群和本机回环监听。并行压测优先使用不同机器。建议保存标准输出，检查最终 `PASS`，并同步观察宿主机 CPU、磁盘和数据库。

```sh
cd mail-stack/icloud-api
export NGINX_BIN="$(command -v nginx)"
export GOMAXPROCS=4 YUOND_LAB=true YUOND_NGINX=true YUOND_WIDTH=128
unset YUOND_DIAGNOSTICS YUOND_SAMPLES
YUOND_STRESS_SECONDS=900 go test -mod=readonly -count=1 -v -timeout=25m \
  -run '^TestSustained80$' ./internal/httpserver
```

`YUOND_STRESS_SECONDS` 支持 1 秒至 72 小时。24 小时对应 86400，并需把 `-timeout` 调至 25h。默认 4 会话，按 25 分钟轮换，`YUOND_STRESS_WAVES` 默认 64。复验快速轮换时用 `YUOND_STRESS_SECONDS=210 YUOND_RENEW_SECONDS=80 YUOND_SESSIONS=2`。执行时长可因末批请求略超目标。

## 故障、备份与回退

[真实收件演练](../mail-stack/icloud-api/cmd/icloud-api/maddy79_test.go)使用独立宿主进程、临时 PostgreSQL 和 Maddy 0.9.8。在首封邮件入库后强制立即停库，验证存活 200、就绪 503，并在故障期间通过 SMTP STARTTLS 将第二封邮件交给 Maddy。重新启动数据库后等待 WAL 恢复与就绪，再显式触发 IMAPS 同步。备份恢复到新数据库和新目录，从固定提交 `d58b9a6` 构建 V7.9，回退后继续收件。

| 集成期三次独立运行 | 第 1 次 | 第 2 次 | 第 3 次 |
| --- | ---: | ---: | ---: |
| 首封投递至归档 | 126.29 ms | 125.46 ms | 188.22 ms |
| 停库、故障期间接信至数据库重新就绪 | 1.032 s | 1.052 s | 1.028 s |
| 含上述故障的第二封投递至归档 | 1.162 s | 1.188 s | 1.205 s |
| 完整恢复集生成 | 116.62 ms | 239.22 ms | 194.71 ms |
| 摘要校验 | 4.85 ms | 8.17 ms | 10.17 ms |
| 恢复至空目标 | 158.43 ms | 154.15 ms | 247.71 ms |
| V7.9 回退后再次投递 | 79.81 ms | 133.64 ms | 143.62 ms |

在最终代码 `8d9d522` 上再做三次验证，其中两次清空工作树的 Git 环境变量。三次分别在 1.062、1.054、1.048 秒恢复就绪，故障期间接收的邮件分别在 1.185、1.171、1.179 秒完成归档。三次回退后新邮件分别在 66.77、63.89、61.75 ms 入库。

以上均为小样本功能演练，计时相互包含，不能累加。恢复前后及回退后均核对收件、验证码、中文文本、网页、已读与收藏。另用 `YUOND_ROLLBACK_V78=true` 验证 V7.8 恢复后续收，回退后投递 211.26 ms。真实故障处理还包含人工发现、存储修复、外部队列及代理恢复。本次不承诺生产恢复时长或零数据丢失。

复现时按 [V7.9 前置条件](console-v7.9.md#从仓库根目录复现)准备主机、两套读信资源与环境变量，再在 Go 模块运行 `go test -mod=readonly -count=1 -v -timeout 5m -run '^TestMaddyDelivery$' ./cmd/icloud-api`。数据库异常时保持存活探针与就绪分离，先撤流量并修复数据库，等就绪、事件及积压恢复再恢复服务。状态卷异常先保全原卷和 WAL。

## 发布与人工接管

适用于已经在 Linux 本地 Docker 运行、配置及数据结构相容的单实例。主机应能读取命名卷实际目录，并允许使用 `/var/run/docker.sock` 与 `/run/lock`。只使用受信任的 Compose 文件和已审核镜像。保留现有项目名、配置文件、上游密钥和安装标识。首次迁移、跨库版本、外部管理员密码或 OAuth、外部主密钥、定制数据路径需先走[部署指南](../mail-stack/README.md)，不能用本工具直接切换。

1. 从仓库根目录完成独立验收和 [Docker 演练](console-v8.0-docker.md)，保存原镜像 ID、配置及 Maddy 数据。确认数据库和文件系统有足够空间存放恢复集。示例沿用生产覆盖文件。仅使用基础配置的实例要在所有 Compose 命令中省略第二个文件，在所有 `mail-release` 命令中添加 `-production=false`。替换示例名、路径和镜像标签。

```sh
set -eu
cd mail-stack/icloud-api
go build -trimpath -mod=readonly -o /opt/yuond/bin/ ./cmd/mail-release ./cmd/mail-backup
export PATH="/opt/yuond/bin:$PATH"
project=yuond
out=/private/yuond-recovery
tag="yuond-local/api:build-$(git rev-parse --short=12 HEAD)"
YUOND_API_IMAGE="$tag" docker compose -p "$project" -f compose.yaml \
  -f compose.production.yaml build icloud-api
image="$(docker image inspect --format '{{.Id}}' "$tag")"
mail-release -project "$project" -image "$image" -out "$out"
```

2. 默认计划只检查本地镜像、项目归属、容器健康、环境、挂载和恢复目录。恢复目录必须使用绝对路径，已存在时权限为 0700，不得经过符号链接或与业务卷重叠。计划不会执行实际备份。记录 `previous` 与 `candidate`。确认只有一个写入者，先在外部撤走流量、暂停调度和所有额外写入，再在同一终端明确执行。

```sh
mail-release -project "$project" -image "$image" -out "$out" -apply
```

3. 工具取得宿主维护锁，将两版镜像分别按完整 ID 固定标签，等待旧 API 正常退出，制作 PostgreSQL、状态、密钥和归档恢复集并校验清单。只有校验通过才按本地镜像启动单个 API。核验实际镜像、健康、邮件事件、就绪及 `mail-check`。PostgreSQL 和 Maddy 不随之切换。期间会有停写窗口。工具不会代替外部入口排空流量。
4. 成功后将输出的 `YUOND_API_IMAGE` 固定到实际配置，避免下次 Compose 重建选错镜像。将恢复集和清单摘要分开保管。核对登录、已读、收藏、投递和事件延迟，再恢复调度及流量。管理端静态包沿用[已有发布程序](../scripts/console-release.mjs)，读信资源保留原挂载单独发布。工具不修改 `.env`、边缘代理、前端或证书。
5. 停写或备份失败时工具尝试启动原容器。切换后失败则尝试恢复原镜像并检查健康与事件。上述情况均以非零状态退出。保持撤流，核对实际镜像和数据后人工决定何时接流量。恢复失败时禁止启动第二个写入者。对兼容数据，可在核对备份、保留增量且确认本地镜像标签后使用以下命令，`previous` 取自计划中的完整 sha256 ID。

```sh
: "${previous:?set the verified previous image ID}"
pin="yuond-local/api:${previous#sha256:}"
test "$(docker image inspect --format '{{.Id}}' "$pin")" = "$previous"
YUOND_API_IMAGE="$pin" docker compose -p "$project" -f compose.yaml \
  -f compose.production.yaml up --no-deps --no-build --pull never --wait icloud-api
```

原版本缺少 `/readyz` 时按该版本的 `/healthz`、事件、鉴权及实际收件结果验收。数据有疑点时保全原卷与期间入站邮件，在空目标[恢复备份](console-v7.7-backup.md)，核对差异再决策。程序从不自动覆盖业务数据或删除原卷。
