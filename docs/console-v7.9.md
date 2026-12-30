# Yuond Mail V7.9 验收记录

2026-12-30 · 独立分支 `migration/yuond-v7-inbox` · 对照提交 `f7f6a75`

本次将 11 个 Python 测试工具的职责迁到 Go。当前版本跟踪的 `.py` 文件为 0。React 管理端、读信端、交互、部署模板未变。读信对照还发现一处真实差异，导入的主号邮箱、登录名及类型携带空白或类型大小写不一致时，自建域名可能被归入 iCloud。已在 [ownerLabels](../mail-stack/icloud-api/internal/httpserver/next_vault.go) 修复并覆盖回归。

## 验收结论

真实 PostgreSQL、Maddy、Nginx 和应用进程通过了本机收件、停写备份、新库恢复、退回 V7.8 后继续收件的演练。程序使用仓库的容器入口脚本，数据目录、凭据、证书和端口均为一次性测试资源。所有投递只走回环地址。没有连接线上邮箱、修改 DNS 或发布服务。

**尚无容器启动结论。** Docker CLI 29.10.2 无法连接本机守护进程，环境没有提供可用的 Docker 套接字。Compose 5.8.1 实际解析了基础、生产叠加、Maddy 三组配置，核对了单写入者、端口、状态卷、只读挂载和 Cookie。容器构建、容器内 PostgreSQL 的 Unix 套接字、跨容器卷权限及整套容器回滚仍需在独立 Docker 主机复验。操作系统同时拒绝创建 Unix 套接字，`TestRelayHelperSocket` 跳过，协议及失败回退用例已执行。测试使用 Maddy 自身 CLI 初始化临时账户，收信走真实 SMTP 和 IMAPS。没有测试公网 MX、外部运营商或生产证书。

## 迁移对照

| 原测试工具 | 当前入口 | 判据 |
| --- | --- | --- |
| `console-auth.py` | [TestLab79Auth 与共享登录流程](../mail-stack/icloud-api/internal/httpserver/console_auth_test.go) | 真实 CSRF、登录、用户名、会话、注销、旧 Cookie 重放。另一会话保持有效 |
| `console-nginx.py` | [TestConsoleStatic](../mail-stack/icloud-api/internal/testedge/static_test.go) | 复用实际发布脚本和代理配置。检查响应字节、MIME、入口替换、缓存、缺失资源和补传。可通过 `YUOND_DIST` 指定构建目录 |
| `console-load.py` | [TestPerf79Memory](console-v7.9-load.md) | 12,000 封合成邮件，进程内与回环 HTTP、同页与混合请求 |
| `console-pg.py` | [TestPerf79Postgres](console-v7.9-load.md) 和 [TestRelayPostgres](../mail-stack/icloud-api/internal/relay/service_test.go) | 独立集群，Go 和 Node 驱动交错，逐项比对响应与实际鉴权次数 |
| `console-v7-restore.py` | [TestPerf79Restore](console-v7.9-load.md) | PostgreSQL 和 SQLite WAL 快照、源库变更、新库恢复和重新登录 |
| `console-v7-contract.py` | [TestContract79Snapshot](console-v7.9-contract.md) | 54 条路由、匿名和令牌要求、4 组历史页及 React 解析器 |
| `console-v72-content.py` | [TestLegacyViewerSamples、TestViewer79ConcurrentRead](console-v7.9-reader.md) | 121 组验证码、2 份网页、8 份 MIME、并发替换和取消 |
| `console-v72-shadow.py` | [TestShadowReadMarks](console-v7.9-reader.md) | 264 步操作，每步比对完整已读集合及首次已读时间 |
| `console-v72-alias.py` | [TestViewer79AliasFilters](console-v7.9-reader.md) | 双表结构、192 份列表、830 页，含 499、500、501 条边界 |
| `console-v72.py` | [TestViewer79Routes、ChangingTrend、Waves](console-v7.9-reader.md) | 6 万、24 万归档分别比对 46 个完整响应、41 次趋势，双实例隔离和首次读写 |
| `console-v73.py` | [TestContract79Owner](console-v7.9-contract.md) | 并发已读、预览、撤销权限、SSE、短码、收藏隔离、共享正文删除和单写入者交接 |

独立样本取自迁移前的测试输入及固定提交 `81f8040` 的实现。保留原始预期或规范化摘要，另用独立模型判断趋势、筛选、分页及状态变化。内存与 PostgreSQL 两组共校验 175 个参考响应。旧解释器专属的事件循环、垃圾回收及鉴权缓存随旧服务退出，当前侧观察 Go 运行时、SQL 和每个请求的实际会话验证。Node 继续负责独立负载驱动和真实 React 解析。旧模板按需从 Git 读为数据。样本以外的输入不具备两版服务的实时差分结论。

## 部署、投递和恢复

[收件回滚测试](../mail-stack/icloud-api/cmd/icloud-api/maddy79_test.go)复用 [切换测试](../mail-stack/icloud-api/cmd/icloud-api/cutover_test.go)的实际程序、Nginx 和登录流程。Maddy 0.9.8 使用仓库的收件配置，仅替换临时目录、证书及监听地址。先同步空邮箱以固定起始 UID，再发信并显式触发同步。

| 步骤 | 本次观测 | 核对内容 |
| --- | ---: | --- |
| 第 1、2 封 SMTP STARTTLS 到 IMAPS 入库 | 121.59、119.52 ms | 中文正文、网页、验证码、两条独立投递与已处理事件 |
| `mail-backup` 备份 | 141.28 ms | 停写后保存 PostgreSQL、读状态、归档和密钥 |
| 单独校验清单 | 5.83 ms | 使用备份回执中的摘要 |
| 恢复到新库和新目录 | 152.83 ms | 复用原会话，打开前核对已读、未读、收藏和中文备注 |
| 换回 V7.8 二进制并投递第 3 封 | 69.18 ms | 从 Git 编译旧版，在恢复库中续收，游标 2 → 3，恰好 3 条投递，新验证码正确 |

以上为一次三信小样本，投递计时含显式同步和 50 ms 间隔的观察等待。回滚计时只含旧版启动后的第 3 封收件。备份和恢复时长仅含对应命令，不能推算大库耗时。另一次大样本逻辑快照核对了 60,001 条投递、153 条已读、48 个收藏、5 张状态表和重新登录后的 5 页结果。Maddy 自身邮箱在应用恢复期间保持运行，应用备份不含上游邮件服务器的数据卷。

## 测试数据

全量运行共 22 个 Go 包通过，647 个顶层测试及模糊测试种子入口通过，1 个顶层测试跳过，0 个失败。两套静态资源构建、`go vet`、重点竞态检测和 90 项 Node 测试通过。运行全量 Go 测试时，在 PATH 前放置拒绝执行并留痕的 `python` 和 `python3`，均未触发。Nginx 核对了管理端 74 个 JS/CSS 文件。Chromium 实测独立读信页 1440×900、1024×1200、390×844、320×640、844×390，含深色、减少动态效果、触摸模拟和历史模板切换。未使用实体手机。

### 覆盖率

从 V7.8 提交独立导出 Go 模块，按相同的默认选项运行 `go test -count=1 -coverprofile=coverage.out ./internal/httpserver ./internal/viewer ./internal/relay`。另在 V7.9 启用 `YUOND_LAB=true YUOND_VIEWER_LOAD=true YUOND_MULTIPART=true YUOND_BURSTS=1 YUOND_WIDTH=8`，用短程实库模式补测。

| Go 语句覆盖率 | V7.8 默认 | V7.9 默认 | V7.9 实库 |
| --- | ---: | ---: | ---: |
| HTTP 接口 | 59.1% | 60.2% | 75.1% |
| 读信 | 75.6% | 76.8% | 76.8% |
| 转发 | 71.8% | 71.8% | 71.8% |
| 三包按语句数合计 | 62.8% | 63.9% | 75.1% |
| 命中 / 总语句数 | 3,191 / 5,078 | 3,244 / 5,080 | 3,813 / 5,080 |

对齐每个文件内的覆盖块顺序，核对 3,221 个块。除主号分类修复所在文件的行号变化外，其余文件同时核对位置。两次 V7.9 运行都保留了 V7.8 默认测试命中的所有块。统计范围限上述三个包，未将历史 Python 工具本身或独立子进程计入 Go 覆盖率。

### 128 并发压力测试

真实 PostgreSQL，4 个登录会话，6 万封合成归档，8 轮，每次预热 1 轮不计时。每行各 2,048 次计时请求。列表两种客户端都访问同一 Go 服务。阅读组使用相同驱动分别请求直连和代理。下表延迟均为毫秒。

| 场景 | 入口 / 驱动 | 请求/秒 | P50 | P95 | P99 |
| --- | --- | ---: | ---: | ---: | ---: |
| 混合列表 | Nginx / Go | 4,093.6 | 22.00 | 31.25 | 32.89 |
| 混合列表 | Nginx / Node | 2,642.7 | 31.81 | 90.62 | 100.30 |
| 相同页 | Nginx / Go | 6,823.8 | 15.47 | 19.68 | 22.87 |
| 相同页 | Nginx / Node | 4,836.3 | 20.16 | 30.17 | 32.18 |
| 不同游标 | Nginx / Go | 1,422.5 | 52.86 | 87.73 | 92.49 |
| 不同游标 | Nginx / Node | 1,294.5 | 61.76 | 100.41 | 131.70 |
| 混合读信 | 直连 | 1,683.8 | 35.38 | 70.05 | 86.59 |
| 混合读信 | Nginx | 1,761.5 | 35.56 | 67.81 | 77.14 |
| 首次正文 | 直连 | 1,354.4 | 56.78 | 106.89 | 116.77 |
| 首次正文 | Nginx | 1,414.4 | 57.70 | 98.40 | 123.22 |
| 首次网页 | 直连 | 1,294.0 | 58.91 | 104.50 | 114.09 |
| 首次网页 | Nginx | 1,481.5 | 53.75 | 91.13 | 102.12 |

表内共 24,576 次计时请求，均通过响应校验。另有内存场景 6,144 次。共享主机上的服务、客户端和数据库共用资源，分位数会受调度、客户端实现和当时负载影响。这是一轮验收记录，不能由此推断语言加速比或线上服务承诺。

## 从仓库根目录复现

使用非 root Linux 环境，需能从本地 Git 读取 `81f8040` 和 `f7f6a75`。本轮使用 Go 1.26.6、Node 24、PostgreSQL 17.12 服务端及客户端和 citext、Nginx 1.30.6、Maddy 0.9.8、Docker Compose 5.8.1 和 Chromium。将 PostgreSQL 17 的 bin 目录放在 PATH 前面。回滚构建使用本地 Go 模块缓存。`DOCKER_COMPOSE_BIN` 指向真实 Compose 可执行文件，插件方式安装时可直接填插件的绝对路径。

```sh
set -eu
npm ci
npm run build:reader
npm run build
export NGINX_BIN="$(command -v nginx)"
export MADDY_BIN="$(command -v maddy)"
export DOCKER_COMPOSE_BIN="$(command -v docker-compose)"
export CHROMIUM="$(command -v chromium)"
: "${NGINX_BIN:?}" "${MADDY_BIN:?}" "${DOCKER_COMPOSE_BIN:?}" "${CHROMIUM:?}"
export TEST_PUBLIC_READER_DIR="$PWD/dist-reader"
export TEST_PUBLIC_LEGACY_DIR="$(mktemp -d)"
sh mail-reader/export-legacy.sh "$TEST_PUBLIC_LEGACY_DIR"
node --test tests/*.test.ts tests/*.test.mjs tests/console-v7-contract.mjs tests/console-v72-model.mjs
cd mail-stack/icloud-api
go mod download
go vet -mod=readonly ./...
export ICLOUD_API_BACKUP_PG_TEST=true ICLOUD_API_PRUNE_PG_TEST=true ICLOUD_API_EVENTS_PG_TEST=true
export ICLOUD_API_CUTOVER_TEST=true YUOND_LAB=true YUOND_NGINX=true YUOND_DIAGNOSTICS=true
export YUOND_VIEWER_LOAD=true YUOND_WIDTH=128 YUOND_BURSTS=8 YUOND_SESSIONS=4
export YUOND_MULTIPART=true YUOND_GROUPS=mixed,first-detail,first-html
go test -v -mod=readonly -p=2 -timeout 12m -count=1 ./...
YUOND_ARCHIVES=240000 go test -count=1 -v -run '^TestViewer79(Routes|ChangingTrend)$' ./internal/httpserver
YUOND_OWNERS=true YUOND_WIDTH=16 YUOND_BURSTS=2 go test -count=1 -v -run '^TestViewer79Waves$' ./internal/httpserver
```

[Compose 验证](../mail-stack/icloud-api/docker/compose79_test.go)只运行 `config`，不启动项目。检查日志中的 `SKIP` 后再判断哪些链路实际运行。独立的短程竞态测试命令及更多选项见[并发与恢复](console-v7.9-load.md)、[阅读与状态](console-v7.9-reader.md)、[契约与交接](console-v7.9-contract.md)。
