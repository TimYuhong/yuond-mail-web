# Yuond Mail V8.2 发布准备

2026-12-30 · [候选代码](https://github.com/TimYuhong/yuond-mail-web/commit/35a32dbcc654ad3240479f42ed41eb4202405bf3) · [候选检查](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52737395145)

**暂缓正式发布。** 尚缺单机、单次、连续 86,400 秒的实测。仓库没有已配置的自托管运行器，现有环境也没有可独占一天的长驻 Docker 主机。未启动新的全天测试。此前的 [V8.1 进程](console-v8.1.md)最后完整窗口为 758.48 秒，未完成收尾，不能与本轮累加。所有演练均使用隔离项目和合成数据，未连接生产库、Apple 账号或公网邮局。

## 可恢复的源码归档

[三个带注释的标签](https://github.com/TimYuhong/yuond-mail-web/tags)由[单次归档作业](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52736335840)按固定提交原子推送。写入操作已经从当前工作流移除。

| 标签 | 对应提交 | 用途 |
| --- | --- | --- |
| [archive/pre-ui](https://github.com/TimYuhong/yuond-mail-web/tree/archive/pre-ui) | `7befaf45a44f58c0cd32a4c5c550284f8ac072a2` | 控制台改版前的主线 |
| [v6.6.0](https://github.com/TimYuhong/yuond-mail-web/tree/v6.6.0) | `15ccb5787447d29b28faea86909957d18323be30` | V6.6 前端及旧读信服务 |
| [v8.1.0-rc.1](https://github.com/TimYuhong/yuond-mail-web/tree/v8.1.0-rc.1) | `bedfc255a54ba4257b35dc7e3ec991aea07a38ce` | V8.1 候选快照，保留当时的验收记录 |

三点按时间顺序相差 33 和 10 个提交。工作流和本地均在空仓库离线恢复了 157 个提交，核对标签对象、提交、树、祖先关系、`git fsck` 和校验和。单独的本地反例验证了错误标签和已有输出目录会被拒绝。再次下载 GitHub 产物后，从该包独立恢复并逐一核对了三个标签的目标提交。归档仅包含这三个版本及其历史。运行数据、密钥、部署配置和 V8.2 增量需要各自保全。

[下载源码历史包](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52736886031/artifacts/18235750135) · [恢复日志](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52736886031/job/163220117707)。压缩包 8,185,789 字节，SHA-256 为 `e2c976081b1bd1594615caeadd3882986e400fd463ad08978dad6bd3ab12d77b`。工作流保留包 30 天，此后仍可在有完整历史及三个标签的检出中重新运行 [verify-history.sh](../scripts/verify-history.sh)。重新打包的二进制摘要可随打包器变化，以固定标签对象和对应提交为准。

```sh
bash scripts/verify-history.sh "$HOME/yuond-history-new"
cd "$HOME/yuond-history-new"
sha256sum -c SHA256SUMS
git init -q recovered
git -C recovered fetch --no-tags "$PWD/history.bundle" 'refs/tags/*:refs/tags/*'
git -C recovered fsck --full
git -C recovered switch --detach refs/tags/v6.6.0
```

## 历史数据迁移和回滚

[迁移用例](../mail-stack/icloud-api/internal/httpserver/migration82_test.go)从固定 V6.6 提交提取旧 Go 存储实现和原 Python ReadStateStore。仅在临时目录内调用旧组件，未将 Python 服务或依赖带回生产镜像，也未启动 V6.6 全套服务。用旧实现创建管理员、加密凭据和状态数据，复用既有批量样本构造 6 个主号、240 个别名、60,000 条归档、60,001 份投递。测试覆盖一封多投，正文共享 4 个 MIME 样本，无法据此估算 6 万份不同附件的恢复速度。

1. 停写期间建立 PostgreSQL 逻辑备份、SQLite 在线快照和邮件文件副本。对所有 public 普通表按行排序计算摘要。序列单独核对 `last_value` 和 `is_called`，排除仅供 PostgreSQL 内部使用的 WAL 记账值。
2. 候选版使用原管理员登录，核对密文、V2 邮箱凭据、历史游标、旧短链、验证码、附件、网页和文本。确认预览没有改变已读状态，打开正文会产生预期的已读记录。
3. **保留增量回滚**。经真实同步写入路径新增第 60,001 封，确认 UID 和插入事件。停掉候选写入者，让 V6.6 组件重开同一套数据，检查新增邮件、已读、管理员和凭据。
4. **独立恢复**。另建数据库并在单个事务内恢复升级前的备份。比对所有受检表、序列、投递摘要、SQLite 完整性及 5 张状态表、4 个 MIME 文件字节。两条路径相互独立。恢复旧备份不会自动包含切换后的新信。

| 阶段 | 本地 PostgreSQL 17.12 | [托管机 PostgreSQL 16.16](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52736886027/job/163220118151) |
| --- | ---: | ---: |
| 停写快照 | 253.24 / 246.13 ms | 293.98 ms |
| 候选启动至旧管理员登录 | 281.28 / 274.73 ms | 294.31 ms |
| 旧组件重开并读到新增投递 | 435.93 / 346.98 ms | 372.69 ms |
| 新库恢复及一致性核对 | 1.560 / 1.621 s | 1.667 s |
| 用例总耗时 | 10.94 / 10.50 s | 13.10 s |

本地为连续两轮。最终代码复验在 PostgreSQL 17.12 上耗时 9.60 s，其中独立恢复和核对为 1.618 s。[托管机最终代码](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52737395145/job/163222923650)用例耗时 12.75 s，其中独立恢复和核对为 1.161 s。重复验收需要完整历史、Go 1.26、Python 3 标准库、PostgreSQL 工具与 citext。测试以普通用户创建临时 SCRAM 集群，不使用外部数据库连接串。

```sh
set -eu
npm ci
npm run build:reader
export PATH="$(pg_config --bindir):$PATH"
cd mail-stack/icloud-api
YUOND_MIGRATION_82=true go test -mod=readonly -count=2 -timeout=5m -v -run '^TestMigration82$' ./internal/httpserver
```

## 发布脚本和 CI 边界

[工作流](../.github/workflows/v8-isolated.yml)只对 V7 独立分支及以它为目标的拉取请求执行。拉取请求仅执行只读检查。Docker 宿主发布器限指定仓库的 V7 推送，使用临时 Linux 主机和隔离项目。工作流不连接生产环境，不自动合并或部署。运行使用固定版本的 Actions、不保留检出凭据，迁移和套接字测试必须实际 PASS。归档任务单独执行。

[mail-release](../mail-stack/icloud-api/cmd/mail-release/main_linux.go)原来会在预检、备份和切换之间重读配置。现将展开后的配置保存在当前进程内存，停写前回读核对，升级和自动回退使用同一配置。对多副本、特权模式、主机网络、非回环端口及不支持的凭据路径拒绝自动升级。切换后核对实际镜像、环境、挂载、原数据库容器标识及就绪状态。人工回滚仍需保存与旧镜像配套的 Compose 和环境文件。

此工具适用于同配置单实例镜像升级。V6.6 首次改为单写入者仍按[迁移步骤](../mail-stack/README.md)保全旧服务、配置、密钥、数据库、WAL、邮件档案和 Maddy 数据。先隔离重放，验收通过再决定是否切入。回退时先停止新写入者，再核对增量。恢复至空目录和新库，禁止用旧快照覆盖当前卷。

## 实际负载与恢复数据

**本地大数据集**。Go 1.26.6、PostgreSQL 17.12、Nginx 1.30.6、SQLite WAL。与 [V8.1 同一测试入口](../mail-stack/icloud-api/internal/httpserver/sustained81_test.go)，同一合成管理员使用 128 份独立登录会话。仅在测试端为登录分配不同来源。Go 进程还包括压测客户端。运行期间有短暂的其他回归检测，不能用来承诺生产吞吐量。

| 指标 | 本轮实测 |
| --- | ---: |
| 持续计时 / 总用时 | 180.118 / 217.76 s |
| 计时响应 / 含预热鉴权 | 778,240 / 790,400 |
| 含预热吞吐 | 4,388.24 次/秒 |
| P50 / P95 / P99 | 12 / 57 / 69 ms |
| 混合筛选 / 不同游标 P99 | 23 / 79 ms |
| 六个窗口的 P99 | 72、72、69、70、66、65 ms |
| 最慢响应 | 178.49 ms |
| GC 后存活堆 / RSS | 9.630–11.346 / 52.05–59.44 MiB |
| 主库等待 / 超额空闲关闭 | 0 / 0 次 |

核对 128 个不同 Cookie 和 CSRF、12 次轮换、逐次响应与鉴权、注销重放拒绝以及数据库零残留。窗口计数之和与计时请求一致。用例完整退出，主库池没有等待。短测不能排除慢性内存泄漏。

**本地独立进程收件**。真实 Maddy 0.9.8 经 STARTTLS 和 IMAPS 投递第一封耗时 114.47 ms。PostgreSQL 立即停库期间仍能接信，WAL 和就绪恢复 1.045 s，第二封含故障投递 1.159 s。小样本完整恢复集生成、校验、恢复分别为 84.71、3.66、114.91 ms。回退至 V7.9 后续收 61.94 ms。复核登录、验证码、UTF-8、HTML、已读与收藏。

**真实 Docker**。最终轮使用 Docker 28.0.4、Compose 2.38.2、PostgreSQL 17 和 Maddy 0.9.8。两次均使用 GitHub 临时 Linux 主机，容器仅接入内部网络。固定一个测试管理员、128 个独立 Cookie 和 CSRF，使用 128 个回环来源、8 种筛选，在 API 容器内直接访问一封已归档的邮件。该路径不经过 Nginx，和本地 6 万封数据集分开统计。负载结束且会话全部注销后才强制停库，另保留一个登录会话验证原会话恢复。没有模拟 128 人同时断线重连。

| 检查 | [第一轮 09a32f6](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52736886027/job/163220118510) | [最终轮 35a32db](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52737395145/job/163222923065) |
| --- | ---: | ---: |
| 压力段时长 | 120.015 s | 120.014 s |
| 计时响应 | 771,328 | 882,304 |
| 每秒请求 | 6,426.91 | 7,351.69 |
| P50 / P95 / P99 | 13 / 20 / 23 ms | 12 / 18 / 21 ms |
| 最慢响应 | 39.75 ms | 38.41 ms |
| API 负载窗口 RSS | 45.54–45.94 MiB | 45.24–46.13 MiB |
| 数据库重启至原会话恢复 | 0.859 s | 0.841 s |
| 强制停库至收信、核对、注销 | 1.330 s | 1.328 s |
| 七个持久卷冷复制后启动 | 8.289 s | 8.274 s |
| 回退至 V7.9 后启动 | 3.198 s | 3.197 s |
| 宿主发布器升级至候选版 | 3.857 s | 3.775 s |
| 不兼容候选自动退回 | 6.846 s | 6.690 s |
| 容器用例总时长 | 256.91 s | 247.61 s |

[最终轮指标包](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52737395145/artifacts/18235681737)保留 14 天。下载后已核对压缩包 SHA-256、内部六个文件的摘要、候选提交和退出码 0。压缩包 SHA-256 为 `53b5541896f16ede64ad51a10c49174532c69170d12f9f2e227df5e7359eb715`。四个窗口 P99 为 21、21、21、22 ms。8 次会话轮换，跨会话 CSRF 返回 403，已注销会话重放返回 401，数据库会话残留为 0。卸载后文件描述符从 158 降至 31，协程从 145 降至 18，RSS 为 42.95 MiB。主库等待次数为 0，超额空闲连接关闭 27 次。各轮宿主算力可能不同，数据只描述观察值。

停库时存活返回 200、就绪和健康返回 503。Maddy 继续接收第二封信。数据库重启后验证事件已处理且未重复。冷恢复覆盖 PostgreSQL 数据、配置、安装标识、API 数据、密钥、邮件归档和 viewer 状态。Maddy 邮件队列一直运行，没有演练 Maddy 存储本身损坏。旧镜像续收第三封，升级后收第四封。再主动切入缺少新版就绪接口的旧构建，验证发布命令返回失败、自动回退后实际运行镜像正确、投递与归档各四条、UID 和已读收藏保持一致。各项计时可能重叠。

## 回归范围

- 本机两个前端构建、Nginx 与 Node 90/90 通过。Chromium 实际执行了 1440×900、1024×1200、390×844、320×640、844×390，包含触屏模拟、深色及减少动画，还检查了旧读信入口、短链及令牌。没有改动 React 界面和交互。
- Go 24 个测试包、664 个顶层用例通过，`go vet` 通过。常规回归跳过的 Unix 套接字和 Docker 用例在 GitHub 验证，V8.0 兼容短测及 V8.1 负载入口另跑。托管端 Node 有 1 项依赖本机 Nginx 的跳过。
- 发布器模拟路径从 19 个增至 30 个。使用 Compose 2.38.2 和 5.8.1 校验合并模型、配置回读和发布边界。脚本按各自解释器做语法检查。对发布、迁移、Compose 计划、采样文件和窗口连续性等 6 项顶层测试开启 Go 竞态检测，全部通过。
- 用第一轮实测日志在本机重放全部 9 行记录。逐条移除和逐条追加额外字段，共 18 个反例均被拒绝。将 120 秒记录标为 24 小时也被拒绝。[2,880 窗口测试](../mail-stack/icloud-api/docker/soak82_test.go)只验证计数与时序规则，不作为运行时长。

## 全天验收仍待执行

[独立主机入口](../scripts/docker-qualification.sh)要求一台可连续在线至少 27 小时的独占 Linux Docker 测试机，使用非 root 账号，具备本机 Docker socket 访问权、Compose、Git、Node 24、Go 1.26 和 systemd 用户服务。该用户需要已经启用 lingering。脚本不会修改系统登录策略。主机须能拉取依赖和镜像，Docker 引擎应无其他容器或卷。禁止在生产机、共享引擎或承载实际邮件的机器上执行。

在全新完整检出中固定候选提交。长测使用独立的 systemd 用户服务，启动后会自行构建读信资源。整个运行期间保持这个检出不变。

```sh
set -eu
git clone --branch migration/yuond-v7-inbox https://github.com/TimYuhong/yuond-mail-web.git yuond-qualification
cd yuond-qualification
git switch --detach 35a32dbcc654ad3240479f42ed41eb4202405bf3
out="$HOME/yuond-day-$(date -u +%Y%m%dT%H%M%SZ)"
bash scripts/docker-qualification.sh start-day "$out"
printf '%s\n' "$out"
journalctl --user -u yuond-qualification --no-pager -n 30
```

- 每个常驻测试容器最多保留 3 份 8 MiB 日志。每约 30 秒写入一次独立采样文件并同步到磁盘，最后不足 30 秒的窗口同样入账。检查单调计时、宿主可见时间戳、API 启动时长、128 的整数倍请求、轮换数量和最低收尾条件。窗口间隔超过 45 秒、重复或漏计均判失败。
- 不自动重启，不拼接运行。主机重启、磁盘故障或超时仍可能中断。Go 测试上限 26 小时，服务上限 27 小时。服务启动成功仅表示任务被接受。当前环境只验证了启动前拒绝条件，尚未实际验证 systemd 跨登出运行。
- 完成后在输出目录运行 `sha256sum -c SHA256SUMS`。检查 `commit`、`start`、`end`、`exit-code`、`windows.log` 及仅留在本机的 `lab.log`。需要同一提交单次计时至少 86,400 秒，窗口闭合，128 个会话完成注销且数据库残留 0，停库恢复、冷恢复、旧镜像续收均成功，测试明确 PASS 且退出码为 0。宿主发布器另在 V7 推送任务中执行。
- 复核每小时 P99 和最差窗口、GC 后存活堆、RSS、连接池等待、文件描述符、协程数和可用磁盘。排查持续增长与周期性抖动后，单独作出上线决定。全天任务不会自动合并或发布。
