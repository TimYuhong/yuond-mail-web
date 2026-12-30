# V7.0 读信服务迁移基线

V7.1 的切换边界是管理端历史收件箱列表 `GET M/inbox`。默认由 Python 提供，独立验证可选用 Go。React 的路由、按钮、动效、读信、已读写入和新信事件沿用已有实现。这个清单覆盖读信服务注册的 54 项方法与路径组合，包含未列入 OpenAPI 的页面、SSE、文档和性能采集。核心 Go 服务自行处理的登录、原生 OTP、主号列表等不计入这 54 项。

## 可执行接口清单

`A` 代表 `/__ADMIN_PATH__/admin/api/v1`，`M` 代表 `A/mail-box`。表格也供 [自动化检查](../tests/console-v7-contract.mjs) 读取。修改路由时需同步核查代理、客户端和回切条件。

| 标记 | 鉴权逻辑 |
| --- | --- |
| admin | 管理会话 Cookie，Python 的普通 GET 成功结果可复用 3 秒 |
| strict | 检查 Origin 和 Sec-Fetch-Site（存在时），每次向核心服务验证会话，包括收件箱和最近来信这两个 GET |
| csrf | 同源、实时会话、X-CSRF-Token 与会话匹配 |
| token | 别名令牌，核对当前别名和密钥 |
| short | 短码映射，核对当前别名、启用状态和密钥。失效映射可能被清理 |
| entry | 公开输入页，令牌入口在携带非空 token 时另行鉴权 |
| local | 读信服务自身探活，两个公开站点均未专门把此路径转到读信服务 |

性质列记录业务副作用。只读也可能产生观测数据和缓存。短码校验可能清理旧记录，流会占用连接并复核权限，外部调用可能影响限流或系统状态。任何含副作用的 GET 均不应直接复制流量到两个后端。

| 方法 | 路径 | 鉴权 | 性质 | 依赖或语义 |
| --- | --- | --- | --- | --- |
| GET | M/performance/clock | admin | 只读 | 性能时钟 |
| GET | M/performance | admin | 只读 | 性能摘要 |
| POST | M/performance | strict | 写入 | 客户端指标 |
| GET | /healthz | local | 探测 | PostgreSQL 和 IDLE 状态 |
| GET | M/openapi.json | admin | 只读 | 受保护的接口描述 |
| GET | M/docs-assets/{filename} | admin | 只读 | 文档资源 |
| GET | M/docs | admin | 只读 | 文档页 |
| GET | M/events | admin | 长连接 | 管理端 SSE，区分全局和单邮箱事件 |
| GET | M/arrival-trend | admin | 只读 | 来信趋势 |
| GET | M/unread | admin | 只读 | 未读汇总或指定地址 |
| GET | M/recent-arrivals | strict | 只读 | 最近来信，按投递标识定位 |
| GET | M/inbox | strict | 只读 | V7.1 单独切换，历史页和新信探测 |
| GET | M/messages | admin | 只读 | 单邮箱列表和旧版分页 |
| GET | M/messages/{msg_id} | admin | 条件写入 | preview=1 不标已读，正常打开标已读 |
| POST | M/messages/{msg_id}/read | strict | 写入 | 已读，返回 204 |
| POST | M/messages/{msg_id}/unread | strict | 写入 | 未读，返回 204 |
| GET | M/messages/{msg_id}/html | admin | 写入 | 网页正文并标已读 |
| POST | M/mark-all-read | strict | 写入 | 按邮箱标已读 |
| DELETE | M/messages | strict | 删除 | 按地址和 max_message_id 清理 |
| DELETE | M/messages/{msg_id} | strict | 删除 | 删除指定投递 |
| GET | M/domains | admin | 探测 | 读取 Maddy 和主号状态 |
| GET | M/domains/check-mx | admin | 探测 | DNS 查询 |
| POST | M/domains | strict | 外部写入 | Maddy、主号与监听器 |
| GET | /api/v1/view | entry | 只读 | 无令牌展示入口，有令牌校验后展示邮箱 |
| GET | /api/v1/view/messages | token | 只读 | 公开令牌列表 |
| GET | /api/v1/view/messages/{msg_id} | token | 只读 | 公开详情，不改变管理员已读状态 |
| GET | /api/v1/view/messages/{msg_id}/html | token | 只读 | 公开正文 |
| GET | /api/v1/view/events | token | 长连接 | 令牌复核 |
| GET | / | entry | 只读 | 短链站点入口 |
| GET | /html | entry | 只读 | 短码输入 |
| GET | /html/{code} | short | 短码 | 公开邮箱 |
| GET | /html/{code}/messages | short | 短码 | 列表 |
| GET | /html/{code}/messages/{msg_id} | short | 短码 | 详情 |
| GET | /html/{code}/messages/{msg_id}/html | short | 短码 | 正文 |
| GET | /html/{code}/events | short | 长连接 | 短码复核 |
| GET | /json/{code} | short | 外部调用 | 代理原生 OTP，过滤误报，透传 Retry-After |
| POST | M/short-links/batch | strict | 写入 | 批量签发或复用短码 |
| GET | M/view-link | admin | 条件写入 | 可生成短码，自用邮箱受保护 |
| GET | M/vault | admin | 条件写入 | 自用列表可补齐短码 |
| POST | M/vault | strict | 写入 | 加入自用收藏 |
| PATCH | M/vault/{alias_id} | strict | 写入 | 修改备注 |
| DELETE | M/vault/{alias_id} | strict | 删除 | 移出收藏，保留别名 |
| DELETE | M/vault/{alias_id}/alias | strict | 删除 | 删除自用别名 |
| POST | M/vault/batch-delete | strict | 删除 | 批量删除自用别名 |
| GET | A/aliases | admin | 只读 | 过滤自用，保持分页与计数 |
| DELETE | A/aliases/{alias_id} | strict | 删除 | 自用保护后代理 |
| PATCH | A/aliases/{alias_id} | strict | 外部写入 | 自用保护后代理 |
| POST | A/aliases/{alias_id}/{action} | strict | 外部写入 | 限 rotate-key 和 rotate-credentials |
| GET | A/accounts/{account_id} | admin | 只读 | 主号详情与自用数量 |
| PUT | A/accounts/{account_id} | strict | 外部写入 | 更新主号 |
| DELETE | A/accounts/{account_id} | strict | 删除 | 有自用邮箱时保护主号 |
| POST | M/accounts/{account_id}/maddy-relay/provision | csrf | 外部写入 | 创建转发地址，暂存凭据 |
| GET | M/accounts/{account_id}/maddy-relay/verification-code | admin | 外部调用 | 查询绑定验证码 |
| POST | M/accounts/{account_id}/maddy-relay/bind | csrf | 外部写入 | 绑定转发并处理暂存状态 |

## 兼容条件

- [管理站点](../mail-stack/nginx/console.conf.example) 保留自用保护路由、管理事件流、公开令牌入口及原生 `/api/v1/otp` 分流。`A/auth/session` 仍归核心服务。只允许在独立验证站点选择 [收件箱专用 location](../mail-stack/nginx/inbox-go.location.example)，精确匹配路径，不能扩大到整个 `M/`。
- [短链站点](../mail-stack/nginx/links.conf.example) 仅提供入口、短链、令牌查看和相应事件流。管理 API 返回 404。公开 URL 含短码或令牌，保留关闭访问日志的配置。SSE 保持禁用响应缓冲和压缩。
- [请求封装](../src/lib/api.ts) 发送同源会话并处理失效和取消。[历史收件箱](../src/lib/inboxHistory.ts) 的查询参数为 `limit`（默认 30，1–100）、`cursor` 和 `after`（各最多 128 字符）、正整数 `account_id`、`scope`（all / external / vault）、`state`（all / read / unread）及 `q`（最多 200 字符）。保留中文、字面量搜索和空结果。
- 成功返回 JSON，`Cache-Control: no-store`。对象有 `items`、`first_cursor` 和 `next_cursor`。空页的两个游标均为 null。每条包含 `id`、`alias_id`、`account_id`、`address`、`from`、`subject`、`received_at`、`archived_ms`、`archived_ns`（十进制字符串）、`is_vaulted`、`unread`。列表不加载 MIME、验证码或正文。
- 按归档纳秒、邮件 ID、别名 ID 降序。一个归档投递多个别名时保留每份投递。首游标包含锚点，下页游标排除边界，`after` 仅接受首游标并排除锚点。两端须能相互读取游标。列表和新信探测都不标已读。
- 保留 400（游标或搜索无效）、401（会话无效）、403（来源不符）、409（自用归属变化）、422（参数约束）、502（鉴权服务故障）。禁止在鉴权错误、归属冲突或数据库故障时以空成功页代替错误。

## 状态归属和恢复演练

| 资产 | 继续负责的服务 | 独立恢复前要核对 |
| --- | --- | --- |
| PostgreSQL | 核心服务、现有读信服务 | accounts、aliases、archived_messages、alias_messages、事件表和迁移版本，归档时间精度、投递复合键以及会话状态 |
| SQLite READS_DB_PATH | Python 负责写入 | read_messages、meta.seeded、vault_aliases、short_links、staged_maddy_relays 及旧版可能存在的冲突表。使用 SQLite 在线备份接口，避免漏掉 WAL |
| 邮件与密钥 | 核心服务与读信服务 | 归档目录、安装状态、原主密钥、运行配置和凭据应独立加密保管。文件路径与归档行一致。禁止用新密钥代替旧密钥 |
| Maddy | 原服务与 helper | 邮件卷、配置、证书、域名、套接字权限以及尚未完成的绑定 |
| 后台任务 | 原有进程 | 保留 Python 的首次已读初始化、孤儿清理、邮件事件消费和监督、IDLE 回退、未读缓存失效及 SSE。保留核心服务的收信同步和归档。不可启动第二组写入者 |

1. 在独立环境冻结测试写入并记录同一时间点。分别保留 PostgreSQL 一致性备份、SQLite 在线备份和文件卷快照，记录版本、校验值与恢复顺序。只备份数据库不能恢复正文或完整收藏状态。测试数据不含线上凭据和真实邮箱。
2. 在新的空目录和空数据库还原，禁用对外投递、IDLE、Maddy 调用和清理任务。先检查 PostgreSQL 投递归属和归档引用，再检查 SQLite 完整性、已读复合键、收藏地址、短码及转发暂存版本。最后以单实例启动必要服务。避免用空 SQLite 启动 Python 触发首次已读初始化。
3. 先检查 Python 默认路径，再选择 Go 的精确路径，使用相同样本核对响应、匿名拒绝、注销、分页、收藏隔离和更新后可见性。性能比较另用独立 PostgreSQL 和真实登录链路，不能把内存样本当作压测数据。
4. 出现越权、页界错漏、状态差异、持续错误或明显性能回退时，移除专用 location 的引用，校验测试站点 Nginx 配置后平滑重载。确认 `M/inbox` 回到 Python，复测旧游标、标记已读、收藏保护和 SSE。路由回切无需还原数据库，避免覆盖切换期间的新邮件。

## 本地检查

使用项目已有的 Node.js、[读信端依赖](../mail-stack/uapi-mail-viewer/requirements.txt) 和 Nginx。以下命令在仓库根目录运行。

```sh
NGINX_BIN=/path/to/nginx node --experimental-strip-types --test tests/console-v7-contract.mjs tests/inboxHistory.test.ts
(cd mail-stack/uapi-mail-viewer && python3 -B -m unittest discover -s tests)
```

第一项在进程内检查 FastAPI 注册、匿名响应、临时 SQLite 备份还原和 React 历史页解析。指定 NGINX_BIN 后另起回环 Nginx 验证默认、可选与短链三种路由，替换代理目标为固定标识，避免接触真实上游。未指定时跳过 Nginx 部分。这些检查不代表线上启用或完整文件卷灾备演练。

### PostgreSQL 与 SQLite 恢复检查

在非 root 的独立测试环境中，按 [console-pg.py](../tests/console-pg.py) 准备本地 PostgreSQL（含 citext）、离线可用的 Go 依赖及读信端依赖。运行 `python3 -B tests/console-v7-restore.py`。脚本仅使用自动创建并销毁的本机临时集群，不接收已有数据库、路径、地址或凭据。

[恢复脚本](../tests/console-v7-restore.py) 先走真实登录、会话校验、注销和撤销检查。关闭源库连接后，用 PostgreSQL TEMPLATE 克隆静止的测试库，同步备份 SQLite。再更改原始邮件顺序、已读与收藏，确认其与快照有差异。保留变更源，用快照创建新数据库，恢复 SQLite 到另一文件，核对全部投递排序摘要和五张 SQLite 表。最后对比恢复前的 Python 页、恢复后的 Python 页与新登录后读取的 Go 页，包括同一封邮件分发至两个别名时的跨页情况。

该演练验证同一临时集群内的可恢复性。它不覆盖异地恢复、独立物理备份、主密钥解密、真实正文、Maddy、故障时刻追溯或生产站点切换。PG 模板副本随测试集群一起销毁。

### 本次独立验证结果

| 检查 | 实测结果 |
| --- | --- |
| 路由基线 | 54 组方法、路径和鉴权依赖全部匹配。除探活以外 53 组请求在无有效凭据时返回预期状态 |
| 前后端及分流 | Node 的 6 项检查全部通过，含 4 项既有历史页测试。默认站点的历史列表仍进入 Python，单独选择后只将该路径转入 Go，短链站点仍拒绝管理请求 |
| 读信端原有回归 | 478 项单测全部通过 |
| PostgreSQL 17.12 | 6 个主号、240 个别名、60,000 个归档、60,001 条投递。变更源数据后，恢复库的投递顺序及内容摘要与备份前一致，登录退出后残留会话为 0 |
| SQLite | 5 张表逐行一致，含 153 条已读记录、48 个收藏、初始化标记、短码和暂存转发数据 |
| 恢复后读取 | Python 和 Go 各检查 5 个页面结果，与原始 Python 数据一致，含同一归档两个收件人分别已读和未读的跨页检查 |
