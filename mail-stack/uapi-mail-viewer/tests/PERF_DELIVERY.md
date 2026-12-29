# 投递计时隔离本地 A/B 手工工具说明

`tests/perf_delivery_ab.py` 是一个仅供将来手工执行的隔离本地合成 A/B 工具，用于比较 `MAIL_DELIVERY_TIMING=0` 与 `MAIL_DELIVERY_TIMING=1` 时投递计时埋点的隔离阶段开销和输出。它不是生产压测工具，也不是端到端投递时延或容量结论。

## 默认安全与显式 opt-in

- 默认运行（不传 `--run`）只打印拒绝说明和帮助信息，退出码为 `2`，不启动任何子进程、服务、测试或合成流程。
- 文件名不以 `test_` 开头，也没有 unittest 用例入口，`unittest discover` 不会自动发现或执行它。
- 只有显式传入 `--run` 才会运行。父进程按相同输入依次启动 8 个独立子进程：`MAIL_DELIVERY_TIMING` 取 `0`/`1` × 两种主号拓扑 × 两种流量模式。
- 子进程环境会清除网络、数据库、邮件服务、代理及凭据类环境变量，并显式设置本次 A/B 的 `MAIL_DELIVERY_TIMING`；同时关闭 IDLE 自适应同步开关以保持两组口径一致。
- 不连接真实 SMTP/IMAP、不访问网络、不连接生产数据库、不使用真实凭据；数据库与 HTTP 使用内存中的假实现，鉴权使用合成回调。
- 合成 `.eml` 只写入独立临时目录，退出时清理；默认不写结果文件，只有指定 `--json-out` 时才写入仅含聚合数据的 JSON。`--json-out` 目标已存在时拒绝写入，并使用独占创建避免覆盖原文件（包括脚本、文档或其他已有文件）。

## 用法与安全规模上限

在项目根目录的 Python 环境中手工执行。默认不运行：

```bash
python tests/perf_delivery_ab.py
```

显式运行完整 A/B：

```bash
python tests/perf_delivery_ab.py --run
```

常用参数示例：

```bash
python tests/perf_delivery_ab.py --run --events 1000 --seed 20261228 --window 300
python tests/perf_delivery_ab.py --run --sync-rounds 20 --sync-latency-ms 10 --sync-concurrency 1 --timeout-s 180
python tests/perf_delivery_ab.py --run --json-out ab-result-new.json
```

参数说明与上限：

| 参数 | 默认值 | 安全范围/说明 |
| --- | --- | --- |
| `--run` | 关闭 | 显式确认执行；不传则不运行 |
| `--events` | `1000` | `1..2000`；每个场景的合成事件数 |
| `--seed` | `20261228` | 合成输入种子；A/B 两边使用相同输入 |
| `--sync-rounds` | `20` | `1..100`；IDLE 同步轮数 |
| `--sync-latency-ms` | `10.0` | `0..1000`；合成同步 HTTP 响应延迟（毫秒） |
| `--sync-concurrency` | `1` | `1..16`；合成同步槽并发数 |
| `--window` | `300` | 可选 `300`、`3600`、`86400`（秒） |
| `--timeout-s` | `180` | `1..600`；单个子进程/阶段超时上限（秒） |
| `--json-out` | 空 | 可选，仅写入不存在的新文件；已存在则拒绝，不覆盖 |

父进程在启动前校验全部上限；每个子进程（包括内部 `--_worker` 入口）在运行前再次独立校验同一组上限，因此子进程参数不能绕过安全规模限制。合成目标地址数最多为固定地址池 1000；正常流量为每个目标地址建立真实 SSE 流，热点流量为每个热点地址建立真实 SSE 流。

退出码：全部子进程成功、无错误且无契约告警时为 `0`；存在运行失败、错误、未完整送达、超时或契约告警时为 `1`；未传 `--run` 或参数非法时为 `2`。

## 场景、拓扑与数据对应

固定地址池为 1000 个地址；场景标签和运行摘要中的 `target_accounts`/`target_aliases` 会明确实际目标数量：

| 拓扑 | 流量 | 事件目标与同步提示地址 | 说明 |
| --- | --- | --- | --- |
| `1 主号（地址池 1000）` | 普通 | 事件分散到实际目标地址；该主号的同步提示从自身目标地址中选取 | 默认 1000 事件时 1000 个地址各有 1 个事件 |
| `1 主号（地址池 1000）` | 热点 | 所有事件集中到该主号的 1 个热点地址；同步提示也是该热点地址 | 仅 1 个热点地址活跃，地址池其余地址无事件；**不能解读为单主号 1000 地址全部活跃的负载** |
| `5 主号（每主号 200 地址，共 1000）` | 普通 | 事件分散到实际目标地址；每个主号的同步提示只从本主号目标地址中选取 | 默认 1000 事件时每主号 200 个地址各有 1 个事件 |
| `5 主号（每主号 200 地址，共 1000）` | 热点 | 每个主号各自 1 个热点地址（默认共 5 个），事件按主号轮转分布；每个主号的同步提示是其自己的热点地址 | 默认 1000 事件时每个热点地址约 200 个事件；目标数以运行摘要为准 |

热点场景不会把主号 1 的提示地址套用到其他主号；普通和热点场景的同步提示均来自该主号实际事件目标。工具用于比较隔离阶段的本地合成开销，不能把单地址热点结果当作 1000 地址全部活跃的负载结论。

## 实现方式与夹具复用

工具使用真实项目组件配合合成内存 fixture，而不是重新模拟 `app.perf` 的统计结果：

- 真实 `app.perf` 存储与进程内 ASGI `GET performance` 接口，返回并校验 `metrics`、`resources`（含可选 `oldest_pending_insert_ms`）及 `delivery`（启用时必填并验证）。
- 真实 `MaddyIdleWatcher` 入队、同步槽获取和同步请求路径；HTTP 客户端和 PostgreSQL 连接池为内存假实现，同步响应延迟可配置。
- 真实 `app.mail_events` 事件消费、`app.live_mail` 事件处理批处理、`mail_reader`/OTP 解析流程；邮件内容来自临时目录中的合成 `.eml`。
- 真实 `LiveMailHub` 发布与 `single_mailbox_stream` 帧生成/发送计时路径。
- 复用现有测试夹具：`tests/test_mail_events.py` 的 `EventsTable` 以及 `tests/test_live_mail.py` 的 `_BatchPool`（含 `_BatchCursor`）、`_FakeReads`、`_StreamRequest`；仅补充最小的事件表/账户/提交行查询适配（包括待处理事件计数与可选 `oldest_pending_insert_ms` 夹具响应）和聚合统计。
- 渠道分类使用真实分类函数和合成主号配置；无法确定的配置保持为 `unknown`，不猜测。

## 计量口径与指标契约

A/B 两边使用相同的种子、事件数、拓扑、流量、同步参数和窗口；唯一区别是子进程中的 `MAIL_DELIVERY_TIMING`。两组都安装并读取真实 `app.perf`，使用相同的窗口统计口径。

- **既有处理延迟指标在两组均采集**：`server.otp_ms`、`server.event_prepare_ms`、`server.sse_queue_ms`、`server.sse_auth_ms`、`server.sse_send_ms` 不受 `MAIL_DELIVERY_TIMING` 关闭影响，因此在 `TIMING=0` 时也能看到处理延迟分位数。工具将这几个基线指标在两组中的存在性（`count > 0`）纳入契约检查。
- **新增投递指标仅在 `TIMING=1` 采集**：包括 `server.mail_to_dispatch_ms` 等新增投递指标；`TIMING=0` 时缺失显示 `暂无样本`，不伪造数值。
- 不将不同指标或不同分位数相加；某指标没有样本时显示 `暂无样本`。
- **启用时验证 `delivery` 字段**：`MAIL_DELIVERY_TIMING=1` 时顶层 `delivery` 必须存在，`enabled` 必须为 `true`，且 `processed`/`failed`/`retried`/`sampled`/`slow` 结构合法；缺失或非法计入契约告警。启用时还校验 `failed=0`、`retried=0`、`processed>=events_total`，否则计入契约告警。`TIMING=0` 时若返回 `delivery`，则 `enabled` 必须为 `false` 且字段合法；缺失按可选处理。

服务端指标：

| 指标 | 含义 |
| --- | --- |
| `server.idle_wait_ms` | 检测/入队到取得同步槽（批次级） |
| `server.sync_request_ms` | 同步请求发起到 HTTP 响应；不代表归档 |
| `server.archive_lag_ms` | 邮件内部时间到归档，估算值 |
| `server.event_wait_ms` | 归档时间到事件处理开始，估算值 |
| `server.event_dispatch_ms` | 事件处理开始到发布 |
| `server.mail_to_dispatch_ms` | 邮件内部时间到发布（`mail_age_ms + dispatch_ms`），估算值；慢样本阈值按契约允许长积压 |
| `server.archive_custom_ms` | 可确定为主号 custom 配置/渠道的归档延迟 |
| `server.archive_icloud_ms` | 可确定为主号 icloud 配置/渠道的归档延迟 |
| `server.archive_relay_ms` | 可确定为主号 relay 配置/渠道的归档延迟 |
| `server.archive_unknown_ms` | 渠道无法确定时的归档延迟；不猜测 |
| `server.otp_ms` | 既有 OTP 解析耗时（两组均采集） |
| `server.event_prepare_ms` | 既有事件准备耗时（两组均采集） |
| `server.sse_queue_ms` | 既有 SSE 排队耗时（两组均采集） |
| `server.sse_auth_ms` | 既有 SSE 鉴权耗时（两组均采集） |
| `server.sse_send_ms` | 既有 SSE 发送耗时（两组均采集） |

客户端指标（契约名称）：

| 指标 | 含义 |
| --- | --- |
| `client.island_fetch_ms` | 通知摘要请求 |
| `client.island_render_ms` | 新摘要到可见 |
| `client.island_ready_ms` | SSE 信号到首个对应可见且可操作的灵动岛；合并时按批次标注 |
| `client.mail_to_island_ms` | 邮件时间到灵动岛可用的估算；基于 `server_ms` 与 `received_ms` 的差值再加客户端后续单调时钟，避免跨机直接相减 |

可选资源字段 `resources.oldest_pending_insert_ms`（毫秒，估算值）：

- `MAIL_DELIVERY_TIMING=1` 且存在未处理 `insert` 事件、对应归档记录有有效 `created_at` 时，由 `GET performance` 返回最老待处理 `insert` 邮件的年龄。
- `TIMING=0`、无待处理事件或无有效时间戳时省略；工具在 `resources` 白名单中接受该可选字段，缺失不视为契约错误，不伪造数值。

可选顶层 `delivery` 对象字段：

```text
{
  enabled: boolean,
  processed: number,
  failed: number,
  retried: number,
  sampled: number,
  slow: Array<{at_ms: number, stage: string, ms: number, channel: string}>
}
```

- 计数器表示进程累计的事件消费尝试数、失败数、重试数和采样数；`slow` 为按窗口返回的最近慢样本。
- `stage` 只允许使用上表中的 `server.*` 固定全名（含 `server.mail_to_dispatch_ms`）；`channel` 只允许 `custom`、`icloud`、`relay`、`unknown`。
- 不新增私人字段，不传输或打印地址、邮箱、ID、邮件正文、验证码、主题或配置；不改变普通 SSE 行为和自用权限。

## 处理确认与逐帧送达校验

- `events_processed` 只是 `mail_events` 的入库确认计数（`processed=true`），**不等于通知已送达**。
- 每个目标地址都建立真实 `single_mailbox_stream` SSE 流；工具从实际发送的 SSE 帧中分别统计：
  - `sse_new_mail_frames`：实际 `event: new_mail` 帧数；
  - `sse_calibration_frames`：实际 `event: mailbox_changed` 校准帧数（例如队列背压合并）；
  - `sse_revoked_frames`：撤销帧数；
  - `sse_streams`：SSE 流数量。
- 正常流量要求每个目标流的 `new_mail` 帧数等于该目标事件数、总帧数等于 `events_total`、`sse_calibration_frames == 0`、所有流已发送 `ready`、队列清空，并在超时前完成；任一目标数量不全或其他条件不满足即报告 `DeliveryIncomplete` 或 `DeliveryTimeout` 并使该次运行失败。
- 热点流量允许 `LiveMailHub` 有界队列在背压时合并为校准帧，因此不要求 `new_mail` 帧数等于事件数；但必须满足：全部事件入库确认且无未处理事件、每个目标流至少收到一个 `new_mail` 或校准帧、每个目标流 `new_mail` 不超过其事件数且不足其事件数时必须至少有一个校准帧、队列清空且计数稳定、无撤销帧、在超时前完成。任一目标送达数量不全或其他条件不满足同样失败。
- 任何未处理事件、有重试记录、处理/送达超时、撤销帧或契约告警都会使 `ok=False`、退出码非零；父进程还会复核子进程的 `ok`、错误数和契约告警，不会忽略送达等待结果，也不会把普通或热点流量送达数量不全的单次运行视为成功。

## 输出解读

报告包含：

- 环境信息：Python 版本、平台、逻辑 CPU 数、事件数、随机种子、`GET performance` 窗口，以及同步模拟的轮数、延迟和并发。
- 每个场景（拓扑 × 流量）下 `MAIL_DELIVERY_TIMING=0` 与 `1` 的运行摘要：
  - 状态与失败信息（错误类型、错误数、契约告警数）。
  - 处理：事件总数、已入库确认（`events_processed`）、未处理、有重试记录、同步请求、同步批次。
  - 目标与 SSE：目标主号数、目标地址数、SSE 流数、逐帧 `new_mail` 帧数、校准 `mailbox_changed` 帧数、撤销帧数、送达校验结果及错误码。
  - 吞吐与耗时：事件吞吐（按已入库确认数/事件阶段耗时）、同步请求吞吐、总耗时、同步阶段耗时、事件阶段耗时。
  - 错误：错误数、错误类型、契约告警数。
  - CPU：基线、结束、变化（秒）。
  - 内存 RSS：基线、结束、变化（MB）；平台无法从 `perf` 读取时会使用本地进程 RSS 补充并标注。
  - `delivery` 摘要：`enabled`、`processed`、`failed`、`retried`、`sampled`、`slow` 数量，以及最多前 3 条慢样本的 `stage`、`channel`、`ms`、`at_ms`。
- 逐指标对照：`n=<count> P50=<...> P95=<...> P99=<...>`，时间单位为毫秒；无样本显示 `暂无样本`。
- 末尾固定输出覆盖范围、限制和环境说明。

## 覆盖范围、限制与不可行部分

本工具只代表其覆盖的本地合成阶段开销，不是生产环境容量或端到端投递时延结论：

- 已覆盖：真实 `app.perf` 窗口统计和 `GET performance` 契约、真实 IDLE 同步状态机路径（假 HTTP/内存假 PG）、真实事件消费与批处理、真实 OTP 解析管道、真实 SSE 帧生成与发送计时。
- 未覆盖/不可行：真实 SMTP/IMAP/Maddy、上游 HTTP/TLS/网络、真实 PostgreSQL、归档器/Go 服务、生产配置与凭据、真实归档存储延迟、多进程/多机并发及真实容量。
- `archive_lag_ms` 来自合成 fixture 的时间戳；`event_wait_ms` 为合成归档时间到处理开始的间隔（包含本地调度延迟）；`mail_to_dispatch_ms` 为邮件内部时间到发布（`mail_age_ms + dispatch_ms`）的估算；`oldest_pending_insert_ms` 为启用时基于待处理 `insert` 有效归档时间估算的可选资源字段；`sync_request_ms` 使用可配置的合成 HTTP 响应延迟，不代表真实归档耗时。
- 本工具不启动真实浏览器，也不包含真实灵动岛页面，因此无法测量或生成 `client.island_fetch_ms`、`client.island_render_ms`、`client.island_ready_ms`、`client.mail_to_island_ms`。工具不会伪造这些值，报告中会显示 `暂无样本`；这些指标需要真实客户端上报或另行设计的前端测试。
- 真实鉴权、自用权限与跨机时钟未覆盖；`delivery` 的 `slow` 和分位数来自 `app.perf` 有界采样，仅为本地近似。
- CPU/RSS 变化是同一子进程内基线到结束的差值，不是跨机器或长期内存泄漏结论。
- 单主号热点只覆盖 1 个热点地址；多主号热点默认每个主号 1 个热点地址。它们不能当作 1000 地址全部活跃的负载测试结果。
