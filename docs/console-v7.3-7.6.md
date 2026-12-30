# V7.3–V7.6 独立分支验收

2026-12-30 · 基于 V7.2 的 `0e644b7` · 仅用于独立环境。默认启动路径不接管写入，也不修改已部署的站点。原管理端 `src/` 保持不变。第一阶段到第二阶段的契约和性能基线见[接口清单](console-v7-contract.md)和[读信迁移](console-v7.2.md)。

| 阶段 | 实现和验收范围 |
| --- | --- |
| V7.3 | [状态接管](../mail-stack/icloud-api/internal/inbox/owner.go)、[读写与删除](../mail-stack/icloud-api/internal/httpserver/next.go)、[自用收藏](../mail-stack/icloud-api/internal/httpserver/next_vault.go)、[主号及别名隔离](../mail-stack/icloud-api/internal/httpserver/next_admin.go)、[短链与凭据](../mail-stack/icloud-api/internal/httpserver/next_links.go) |
| [V7.4](console-v7.4.md) | PostgreSQL 事务事件、IDLE、SSE、重连校准、慢客户端、撤销复核、监控及受保护文档 |
| [V7.5](console-v7.5.md) | 域名、MX、Go 管理助手、IMAPS 验证信、转发暂存和绑定恢复 |
| [V7.6](console-v7.6.md) | 独立 React 读信页、旧链接、旧入口回切、公开资源隔离和窄屏交互 |

## 本轮行为与保护边界

- PostgreSQL 保留账户、别名、投递和归档索引。SQLite 保留原读状态、自用收藏、短码和转发暂存。原只读池继续读 WAL，写入使用单独的单连接池。Linux 文件锁挡住第二个配合锁协议的写入进程。历史镜像不认识此锁，切换前须显式停止。
- 标记依据 `(alias_id,message_id)`。重复阅读保留首次已读时间。仅真实投递参与未读统计。批量标记在事务内锁定查到的投递，后续新信不进入本批。清空请求明确带上界时仅处理该上界以内的邮件。含重复地址、重复上限、无效编码或无效上限的请求会失败。沿用原接口时，省略上界仍表示清空当前邮箱。
- 仅删除所选收件人的投递。最后一份投递被删除才可删除归档行。提交后检查其他内容路径引用，再在归档根目录内删除普通文件。跨数据库和文件系统没有分布式事务。进程在 PG 提交后中断，可能留下无引用的 SQLite 标记或文件，需要核对和清理。旧状态不会授权不存在的邮箱，未读统计也会检查现存投递。
- 主号详情与外部列表在返回凭据及分页前过滤自用邮箱。自用邮箱拒绝从外部入口执行删除、修改与轮换，含自用邮箱的主号拒绝删除。自用区的永久删除复用原有本地或 Apple 删除逻辑与审计，批量返回分别删除、失败和跳过的 ID。管理员的普通移出操作只改变自用归属。
- **兼容性收紧**。公开查看页、短码、令牌查看 API、短码取码和对应 SSE 复核主号、别名与自用状态。旧版可能在转自用后继续接受已签发链接。现在自用期间拒绝公开访问，移出后在原凭据仍有效的条件下恢复，轮换后旧链接持续失效。不调整原生 IMAP、OAuth 或 API Key 的授权范围。公开读信不写管理员的已读状态。
- 邮箱写入沿用原有同源检查和逐请求会话校验。原管理接口及转发准备与绑定另验 CSRF。原生短码取码仍执行原 OTP 接口的凭据模式、限流和访问记录检查。仅在已授权后读取和清理最近候选验证码。
- 权限撤销、事件重入与故障恢复通过自动化样本和属性测试验证。它们无法穷尽所有线程交错或替代形式化证明。

## 隔离实测

测试使用 PostgreSQL 17.12、Go 1.26.6、Python 3.12、Uvicorn、Nginx、Node 并发客户端，均在同机回环链路上。6 个主号、240 个邮箱、60,000 封合成归档、60,001 条投递，含重复收件人、中文、附件和 HTML。两个实现使用同一 PG 和独立初始状态相同的 WAL。真实管理员登录获得 4 个临时会话，请求复用 Cookie，每次检查会话，Python 关闭鉴权缓存。登录密码计算不计入单次读信延迟。

| 并发 | 操作 | Python 请求/秒 | Go 请求/秒 | 吞吐比 | Python P99 毫秒 | Go P99 毫秒 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 32 | 混合读取 | 152.5 | 614.5 | 4.03× | 337.28 | 65.80 |
| 32 | 首次打开正文 | 386.6 | 686.7 | 1.78× | 318.50 | 95.93 |
| 32 | 首次打开 HTML | 464.8 | 732.4 | 1.58× | 111.33 | 99.66 |
| 128 | 混合读取 | 163.9 | 1553.8 | 9.48× | 889.78 | 87.65 |
| 128 | 首次打开正文 | 385.8 | 750.9 | 1.95× | 446.01 | 189.40 |
| 128 | 首次打开 HTML | 358.8 | 959.4 | 2.67× | 442.35 | 142.95 |

[每轮数据与分波 P99](console-v7.3-pg.csv)包括耗时、样本数、检查次数、P50、P95 和最大值。每组按 Python、Go、Go、Python 顺序。32 并发每端每组 1,024 次，128 并发每端每组 2,048 次，合计 18,432 次计时请求。预热不计时，鉴权次数含预热。逐请求校验返回值，首次打开每波使用不同投递，核对新增标记的完整集合后复位。首开表示首次置已读，文件和数据库可能命中缓存。

混合读取重复访问列表、预览、纯文本、正文、网页、未读、趋势和最近来信。Go 可合并重复只读请求，首次打开仍有写入成本。此次压测不包含真实外网、TLS、Apple 投递、IDLE 或事件后台负载。实时链路另测。最高吞吐比仅代表此负载。未达到全系统 100 倍提速，保留回退实现期间也没有削减一半代码。

### 回归证据

- [隔离集成测试](../tests/console-v73.py)用原 Python 类创建 SQLite 并签发短码，检查双方的令牌生成一致，真实登录后验证同源与 CSRF 拒绝、24 路并发打开、公开只读、撤销、真实 PG 插入到 SSE、共享归档、范围清除和自用保护。退出 Go 后重新用原 Python 类打开并核对状态。54 条原接口逐条检查匿名访问状态，业务流程按场景覆盖。
- Linux 子进程在事务未提交时退出，验证重新接管只看到已提交记录。读标记随机序列对照集合模型，24 个并发签发请求只得到一个有效短码。Go 全包测试、静态检查、重点包竞态检查、两个 Linux 二进制构建通过。
- 478 项原 Python 测试、75 项 Node 测试、两套前端构建和回环 Nginx 检查通过。Chromium 实测 React 与离线旧入口，覆盖 1440×900、1024×1200、390×844、320×640、844×390。移动端使用触控模拟，没有使用实体手机。
- PostgreSQL 触发器、掉线接管、绑定提交和 WAL 清理恢复使用真实临时数据库。IMAP、DNS 和主机命令使用隔离对端。沙箱拒绝创建 Unix socket，宿主机专项跳过，改用内存连接验证协议。未对真实 Maddy、Apple、DNS 或 Docker 重启做验收，也未访问线上邮箱。

### 复现

从仓库根目录运行。沿用 [V7.2 工具环境](console-v7.2.md)，需要非 root 用户、本地 PostgreSQL 工具、citext、Node、Go、原 viewer 测试依赖和可执行的 Nginx。测试自行启动临时实例。浏览器、事件、转发专项命令分别见上方三份分阶段说明。

```bash
npm run build:reader
npm run build
node --test tests/*.test.ts tests/*.test.mjs tests/console-v7-contract.mjs tests/console-v72-model.mjs
python tests/console-v73.py
python tests/console-v72.py --owner --nginx --concurrency 32 --bursts 16 --multipart --groups mixed first-detail first-html
python tests/console-v72.py --owner --nginx --concurrency 128 --bursts 8 --multipart --groups mixed first-detail first-html
(cd mail-stack/uapi-mail-viewer && python -m unittest discover -s tests)
(cd mail-stack/icloud-api && ICLOUD_API_EVENTS_PG_TEST=true go test -mod=readonly -count=1 ./... && go vet ./...)
(cd mail-stack/icloud-api && go test -race ./internal/httpserver ./internal/viewer ./internal/inbox ./internal/events ./internal/relay ./cmd/maddy-admin-helper)
```

## 切换和回退

1. 使用独立主机、独立卷和独立凭据，准备同一时间点的 PG、归档、主密钥及完整 SQLite 备份。先在隔离副本完成原 SQLite 的初始化和旧版暂存表迁移。务必保留 WAL 数据。确认原写入进程、事件消费者及 IDLE 已停止。使用原有 PG [事件迁移](../mail-stack/uapi-mail-viewer/migrations/001_mail_events.sql)和[分页索引](../mail-stack/uapi-mail-viewer/migrations/002_inbox_indexes.sql)。
2. 参考[独立覆盖配置](../mail-stack/icloud-api/compose.viewer-owner.example.yaml)，只和原 `compose.yaml` 组合。设置 `ICLOUD_API_INBOX_TEST_DIR` 为可写的独立状态目录，`MADDY_ADMIN_TEST_DIR` 为隔离助手的 socket 目录，未启用时可挂空目录。检查容器 UID 权限。明确注入相同主密钥，配置公开域名和 Maddy 测试端点。只运行一个写入实例。独立模板启用 PG 事件，IDLE 默认关闭。域名接入需要显式启用 IDLE 和助手。
3. `node scripts/console-viewer-owner.mjs <新目录>` 仅生成两份模板，不安装或重载。按独立站点替换域名、监听端口、证书及管理前缀。公开站点仅放行公开读信路径和资源。旧版页面回切时设置 `ICLOUD_API_PUBLIC_LEGACY_DIR` 并挂载离线导出的目录，保持同一套数据 API。
4. 回切写入时暂停新请求，等待在途绑定，核对已有地址和暂存状态。停止 Go 消费、IDLE、接管进程和助手，确认锁释放，再恢复同一组数据上的旧写入方与路由。切换程序不会回滚真实删除和已成功的转发。历史版本对自用短链的保护较弱，回退前须继续隔离这些公开入口。

V7.7 运维脚本与 V7.8 清退单列，不包含在本次变更中。
