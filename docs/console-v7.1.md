# V7.1 · 只读历史收件箱

基线为 `ui/yuond-v1-v4` 的 `15ccb578`。本次使用独立 worktree 和 `migration/yuond-v7-inbox` 分支。默认请求仍交给 Python。启用试点只切换一个 GET，无数据库结构迁移。前端源码、资源、包版本和 Vite 配置沿用基线。

- [V7.0 接口清单与恢复演练](console-v7-contract.md) 记录读信服务的 54 项接口、鉴权、写入副作用、公开链接和后台任务。
- [分轮数据](console-v7-pg.csv) 记录 9 组实验共 36 轮，每轮的请求、鉴权、页面读取、延迟、吞吐及最慢一波。
- [并发实验逐波 P99](console-v7-waves.csv) 保留所有并发大于 1 的波次。单并发使用分轮文件，原始样本可用下文的 `--samples` 重新采集。

## 迁移范围

| 入口或资源 | 本次实现 |
| --- | --- |
| 管理端历史收件箱 | [可选处理器](../mail-stack/icloud-api/internal/httpserver/inbox.go) 仅在显式配置时挂到当前管理前缀的 `GET /api/v1/mail-box/inbox`。无第二个公开或兼容入口。 |
| 会话 | 沿用管理员 Cookie、同源检查、令牌哈希及 `GetSessionByHash`。逐请求查会话有效期和密码版本，跨站、无会话、注销或撤销时不能读库取信。列表响应不缓存。 |
| PostgreSQL | [查询](../mail-stack/icloud-api/internal/inbox/archive.go) 复用 Go 现有连接池和索引，按归档纳秒、邮件 ID、别名 ID 三元组倒序。保留旧光标、向前探测、主号、来源、读状态、中文和字面量搜索。 |
| SQLite | [读取器](../mail-stack/icloud-api/internal/inbox/state.go) 只读同一份 WAL 实时状态，按别名和邮件联合键识别已读，核对收藏归属。缺少侧文件或表结构时初始化报错。归属冲突返回 409。 |
| 负载控制 | 鉴权和读取分别限制为 4 个并行任务。鉴权的 3 秒限时包括排队。仅同管理员、同密码版本、同条件的等待中请求可共享一次读取。读取开始即移出等待表，最后一名等待者取消时终止工作，单批读取最多 30 秒。 |
| 保留路径 | 正文、网页和纯文本、验证码、复制、已读写入、收藏写入、通知、SSE、公开链接和 IMAP 流程未迁移。没有双写。Go 列表不打开正文文件，也不产生已读写入。 |

## 实测结果

2026-12-30 独立回环环境。共 **90,368 个计时请求**，Go 与 Python 各 45,184 次，计时阶段全部通过响应校验与逐请求鉴权计数。预热、负例、登录、注销和对照断言另计。表内每对数据均按 **Python → Go** 排列。吞吐以请求/秒计，其余时间为毫秒。

| 场景 | 每端样本 | 吞吐 | P50 | P95 | P99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 单并发初测 | 320 | 183.6 → 256.5 | 4.99 → 2.99 | 9.32 → 6.57 | 12.53 → 13.70 |
| 单并发加长复测 | 1,600 | 218.1 → 362.8 | 3.76 → 2.22 | 6.39 → 4.25 | 11.34 → 6.41 |
| 16 并发混合 | 1,280 | 288.6 → 665.0 | 47.33 → 15.67 | 57.36 → 27.42 | 149.04 → 32.78 |
| 64 并发混合 | 5,120 | 648.0 → 2,829.5 | 71.84 → 14.59 | 108.96 → 30.22 | 139.19 → 42.13 |
| 128 并发混合 | 10,240 | 645.8 → 3,137.3 | 154.65 → 28.17 | 247.66 → 58.12 | 336.23 → 88.54 |
| 128 并发同一首页 | 3,072 | 886.7 → 4,889.9 | 101.42 → 18.53 | 156.69 → 32.38 | 225.99 → 35.75 |
| 128 并发不同游标 | 3,072 | 457.3 → 1,118.5 | 200.60 → 66.42 | 289.85 → 135.93 | 324.68 → 188.86 |
| 128 并发混合，两端均用 32 ms 等待窗口 | 10,240 | 668.4 → 2,348.0 | 149.78 → 45.96 | 232.76 → 59.52 | 292.35 → 71.24 |
| 128 并发混合，含 Nginx | 10,240 | 602.1 → 2,985.5 | 175.63 → 29.99 | 233.47 → 47.99 | 324.55 → 97.60 |

### 怎样理解差异

1. 128 并发混合直连的吞吐达到 4.86 倍，P99 下降 73.7%。Python 经内部 HTTP 调 Go 验证会话，Go 直接调用现有会话查询。进程边界、数据库驱动和调度均有变化，不能将全部差异归因于语言。
2. 混合直连每端连同预热共 10,496 个请求，实际执行整页读取 1,727 → 1,059 次。不同游标组每端含预热 3,328 个请求，均执行 3,328 次读取，吞吐仍达到 2.45 倍。这里的读取次数指页面生成次数，每页可能执行多条 SQL。
3. 正常流量不刻意等待。高压下鉴权待处理数达到 8，普通历史查询才开启短等待，搜索和新信探测不延迟。分支采用 4 ms，原 Python 使用 32 ms。仅在对照构建中用 Go 的 `-overlay` 将 4 ms 换为 32 ms，其余源码不变。延长等待后 Go 的吞吐和中位响应速度下降，P99 在该轮更低。两次测试独立运行，不能断定某个窗口对所有负载最优。
4. 短测单并发的 Go P99 略高。加长后 P99 下降，但最慢请求仍为 121.36 ms，Python 为 101.80 ms。含 Nginx 的 Go 两轮 P99 分别为 107.74、54.97 ms。仍有波动，不能用平均吞吐推断单次体验或线上峰值。

### 方法与边界

- PostgreSQL 17.12，UTF-8，临时 SCRAM 登录，32 个连接上限，64 MB 共享缓冲。每组启动新集群并通过既有 Go 迁移创建结构。6 个主号、240 个别名、60,000 条合成投递、48 个自用别名、152 条分散已读记录。两端使用同一份 PostgreSQL 和 SQLite WAL。计时结束后加入双收件人和归属冲突样本。
- Go 1.26.6，GOMAXPROCS 为 3。Python 3.12.16、FastAPI 0.115.6、Uvicorn 0.34.0、uvloop 与 httptools。数据库和两端共享 CPU 2–6，Node 24.24.0 驱动独用 CPU 1。沿用实际连接池配置。测试运行真实路由，未启动外部 IMAP、同步和清理任务。
- 登录先获取 CSRF，再校验 Origin 和密码，创建真实会话，随后检查会话、请求列表、注销并验证旧 Cookie 无效。单并发为 1 个会话，其余为 4 个。登录和密码哈希不计入列表延迟。读请求逐条验权，不使用伪造的鉴权成功响应。
- 每组按 Python、Go、Go、Python 交错运行，每轮每个连接预热 1 次。混合流量轮转首页、下一页、外部、自用、未读、已读、指定主号已读、自用已读。每轮 40 波，同条件和不同游标各 12 波，单并发初测 160 波、复测 800 波。
- 每波同步发起，等全部返回后再发下一波。延迟从发起该波到完整响应体收完，包含客户端排队。每次校验状态、禁止缓存头及该后端响应摘要。跨实现用 JSON 逐字段比较，保留数组顺序和类型。两轮样本合并后按最近秩计算分位，吞吐按总计时请求除以总耗时。
- Nginx 1.30.6 测试让两端的列表 HTTP 都经真实本机代理，使用模板的前缀与精确匹配段，测试管理前缀不同以便同进程分流。登录及 Python 内部会话验证直接走回环 HTTP。另测相同外部路径的路由选择与回切。全程未连接线上站点、线上数据库或真实邮箱，不包含公网、TLS、浏览器渲染和持续到达流量。未测整机 CPU 成本、生产容量或长时间稳定性。

## 复现与回切

按 [V7.0 本地检查](console-v7-contract.md) 安装既有读信端依赖，另需 Go 模块缓存、Node、PostgreSQL 的 initdb、pg_ctl 和 citext。以非 root 用户在仓库根目录运行。下列 CPU 编号仅适用于测试机，其他机器可按实际可用 CPU 调整或去掉绑核。

```sh
(cd mail-stack/icloud-api && go test -mod=readonly ./... && go vet ./...)
(cd mail-stack/icloud-api && go test -race ./internal/inbox ./internal/httpserver)
npm run build
export NGINX_BIN=/path/to/nginx
node --test tests/*.test.ts tests/*.test.mjs tests/console-v7-contract.mjs
python3 tests/console-nginx.py
python3 tests/console-v7-restore.py
yuond_compare_inbox() {
  taskset -c 2-6 python3 tests/console-pg.py --compare --driver node --runtime standard \
    --client-cpu 1 --samples "$@"
}
yuond_compare_inbox --sessions 4 --concurrency 128 --bursts 40
yuond_compare_inbox --sessions 4 --concurrency 128 --bursts 40 --nginx
yuond_compare_inbox --sessions 4 --concurrency 128 --bursts 12 --workload identical
yuond_compare_inbox --sessions 4 --concurrency 128 --bursts 12 --workload distinct
yuond_compare_inbox --sessions 4 --concurrency 64 --bursts 40
yuond_compare_inbox --sessions 4 --concurrency 16 --bursts 40
yuond_compare_inbox --sessions 1 --concurrency 1 --bursts 160
yuond_compare_inbox --sessions 1 --concurrency 1 --bursts 800
```

比较器只接受本机新建的临时集群。每次运行先核对正确性，输出分轮数据、样本和合并统计，再验证更新与冲突。混合组 37 组 HTTP 断言，不同游标组 165 组，各含额外 4 组 SQL 校验。身份验证失败、响应差异或丢失会话检查都会中止。不要用优化模式关闭 Python 断言。

### 独立环境试用

1. 保持默认配置时，Go 不注册历史列表路由。独立测试栈先启动 Python 读信服务并完成初始化，确认它持续持有 SQLite 实时连接。使用同一套测试数据库和测试管理前缀。
2. [可选 Compose 叠加文件](../mail-stack/icloud-api/compose.inbox-go.example.yaml) 只用于独立测试栈。将 `ICLOUD_API_INBOX_TEST_DIR` 指向该测试栈的读信数据目录。原生运行时用 `ICLOUD_API_INBOX_STATE_PATH` 指定目录内的 `mail-viewer-reads.db`。Go 需要能读取同目录的 `-wal` 和 `-shm`，使用支持 SQLite 文件锁的同机文件系统。禁止只挂主文件、使用过期快照或配置 immutable。文件检查无法验证一整套拷贝是否实时。测试过非特权只读目录和实时写入，本轮未启动 Docker Compose。
3. 在测试栈检查 Go 正常启动、登录可用、列表与 Python 一致。只在测试管理站点的 server 块包含[专用 location](../mail-stack/nginx/inbox-go.location.example)，按原模板替换管理路径占位符。先检查 Nginx 配置再加载。保留原 /mail-box/ 前缀和 events 路由。
4. 回切时先移除专用 location，确认旧游标和身份继续可用，再移除 Go 读取配置及挂载。状态始终由原服务写入，无需回写或覆盖数据库。若写入者停止、目录被替换或归属异常，应先回切并核查文件，再重启读取器。
