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
| GET | M/sender-icon | strict | 只读 | 按发件域名取同源 PNG 或受限静态 SVG 图标，不接受完整地址或 URL |
| GET | M/inbox | strict | 只读 | 历史页和新信探测 |
| POST | M/inbox/mark-all-read | csrf | 写入 | 在首屏游标以内按筛选批量已读并排队同步主号 |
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
