# V7.4　邮件事件、IDLE 和性能监控

此阶段只在 V7 独立实例使用。原有 React 订阅、验证码样式、读信和动画都沿用原接口。管理前缀下的 `/api/v1/mail-box` 以下简写为 M。

## 数据路径与边界

1. [IDLE 监听](../mail-stack/icloud-api/internal/events/idle.go) 按服务器、端口和登录邮箱合并账户。验证 IMAPS 证书，使用只读 EXAMINE。首次连接或重新连接触发一次补同步，接收 EXISTS 后复用现有 Go 同步队列。发现期间更换凭据、停用或移除账户会取消旧连接。IDLE 本身不解析、写入邮件。
2. 归档程序提交 `alias_messages` 时，原有 [001_mail_events.sql](../mail-stack/uapi-mail-viewer/migrations/001_mail_events.sql) 触发器在同一事务生成事件并发送空通知。一次回滚同时撤销两者。[消费者](../mail-stack/icloud-api/internal/events/consumer.go) 独占一个 pgx 会话，持有数据库会话锁并执行 LISTEN、查询和确认。缺少表、已启用的触发器或独占权时，开启事件的实例启动失败。
3. 每批最多 256 条，查所有已提交且到期的未处理行。每秒兜底检查一次。先分发再确认，按事件 ID 在进程内保留最近 4096 条去重。归档文件暂不可读会按 1、2、4 秒间隔推迟处理，连续失败后发校准提示，不阻塞后续邮件。每分钟最多清除 4096 条已确认的旧记录，保留最近 10 万条。
4. [订阅队列](../mail-stack/icloud-api/internal/events/hub.go) 只保留事件键和时间，不保存邮箱地址、验证码或正文。每条连接最多 32 个待发信号。慢连接满队列后丢弃本连接的积压并发送校准提示。全局流的 `resync_required` 和单邮箱的 `mailbox_changed` 让客户端重取数据库现状。
5. [SSE 处理器](../mail-stack/icloud-api/internal/httpserver/events.go) 只合并同一事件同一受众同时发生的读取。每条流在传输前独立复核权限。全局 `new_mail` 只带收件地址等定位信息，自用收藏只发 `vault_changed`。单邮箱事件复用现有 MIME 与验证码处理，不发送正文。公开流不携带后台计时。凭证失效或无法核实时发送 `revoked` 并关闭。HTTP 每次写入和刷新单独限时 8 秒，等待下一帧时释放该写入期限。
6. 监听中断后重新申请独占权，断开和恢复时通知校准。未开启事件或事件源持续不可用时，在心跳间隔上附加低频校准。最短间隔 30 秒，默认心跳下约 50 秒。数据始终以已提交的归档和已读状态为准。

**交付语义**　PostgreSQL 的确认点是服务内分发完成。进程重启、队列溢出或客户端断网时，浏览器可能重复收到提醒或只收到校准提示。此方案不提供浏览器逐条确认、断点回放或跨实例广播，适用于单个 V7 写入和推送实例。

## 开关与资源

使用 [独立 Compose 示例](../mail-stack/icloud-api/compose.viewer-owner.example.yaml)。启动前确认测试归档、PostgreSQL、可写 WAL 目录均独立，已经在测试库应用事件迁移，并且旧的 Python 消费者和 IDLE 已停止。数据库锁只能协调遵守同一锁协议的 Go 消费者。切回旧实例时先停 Go 写入和监听，保留测试库及 WAL 的最新状态。

| 配置 | 默认值及作用 |
| --- | --- |
| `ICLOUD_API_VIEWER_OWNER` | 必须启用 V7 独立所有者才注册这些路由 |
| `ICLOUD_API_EVENTS_ENABLED` | 二进制默认关闭，独立模板开启。占用已有 PostgreSQL 池的一个长连接，需直连或会话级连接池 |
| `ICLOUD_API_IDLE_ENABLED` | 默认关闭。启用后每个独立登录邮箱维持一条 IMAPS 连接 |
| `IDLE_DISCOVER_INTERVAL_S`、`IDLE_SYNC_CONCURRENCY` | 默认 60 秒发现一次，最多同时建立 8 个连接。实际收信并发仍由原同步管理器控制 |
| `IDLE_ADAPTIVE_SYNC`、`IDLE_SYNC_DEBOUNCE_MS` | 启用自适应时首条立即调度，连续到信延迟 50 至 150 毫秒，静默 150 毫秒后重置。关闭时默认固定 150 毫秒 |
| `MADDY_IMAP_HOST`、`MADDY_IMAP_SNI` | 同时配置且命中本地端点才替换拨号目标。优先解密账户凭据。共享密码回退必须同时匹配本地目标、端口、SNI 和显式配置的 `MADDY_IMAP_USER` |
| `SSE_MAX_CLIENTS`、`SSE_MAX_PER_ALIAS` | 默认总数 500、同一地址 20。超限返回 429 |
| `SSE_HEARTBEAT_S`、`SSE_AUTH_RECHECK_S` | 默认分别为 25、60 秒，另有每帧复核 |
| `MAIL_DELIVERY_TIMING` | 设为 0 关闭投递阶段采样 |
| `ICLOUD_API_SWAGGER_DIR` | 默认 `/app/swagger-ui`，只读挂载原有 Swagger UI 静态文件 |

## 接口与检查

- 管理员订阅 `M/events` 或带 `address` 参数的精确流。短码和令牌订阅沿用 `/html/{code}/events` 和 `/api/v1/view/events`。反向代理应关闭这些流的缓冲、压缩和敏感链接日志。
- `GET M/performance` 支持 300、3600 和 86400 秒窗口。每指标每桶最多保留 64 条采样，按桶计数加权估算分位数。保留最多 200 条脱敏诊断，优先保留慢样本。投递计数自进程启动起累积。PG 连接、积压事件、IDLE、SSE 和 Linux 进程资源按需采集。`/healthz` 仅公开汇总状态。
- `GET M/performance/clock` 用于校时。`POST M/performance` 要求同源管理员会话，限制 4096 字节、16 条样本和已有指标白名单。一次上报全部校验后才记录。`M/docs`、`M/docs-assets/*` 和 `M/openapi.json` 复用相同鉴权。接口定义是原读信服务 OpenAPI 的静态快照，使用当前管理前缀，后续变更需同步维护。
- 验收测试在独立 PostgreSQL 17.12 使用本地随机端口、随机 SCRAM 密码和真实触发器。覆盖低 ID 晚提交、回滚、缺迁移、禁用地址、延迟处理、监听连接中断、消费者重新接管及 993 条批量事件下的慢订阅者。HTTP 用独立临时 SQLite 和真实管理员会话、短链校验，验证 30 毫秒 HTTP 写期限下的 80 毫秒心跳与后续邮件、权限撤销、收藏脱敏和监控。IMAP 用内存双向连接模拟断线和连发，不接触真实邮箱。上述测试不代表公网延迟、真实供应商兼容性或长时间容量验证。

在 `mail-stack/icloud-api` 下，以非 root 用户执行。PostgreSQL 测试要求 PATH 上有 `initdb`、`pg_ctl`，只创建临时数据库，不接受外部 DSN。

```sh
ICLOUD_API_EVENTS_PG_TEST=true go test -race -mod=readonly -count=2 ./internal/events
go test -race -mod=readonly -count=2 ./internal/httpserver -run '^TestEvent'
CGO_ENABLED=0 GOOS=linux go build -mod=readonly -trimpath -ldflags='-s -w' -o /tmp/yuond-api-check ./cmd/icloud-api
```
