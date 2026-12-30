# V7.9 读信接口与状态交接回归

[接口清单](console-v7-contract.md)保留 V7.0 的历史路由和作用域。当前 Go 服务的管理路径、会话和授权都由真实路由验证。下面两组测试接替原 `console-v7-contract.py` 与 `console-v73.py`。

| 入口 | 检查内容 |
| --- | --- |
| [TestContract79Snapshot](../mail-stack/icloud-api/internal/httpserver/contract79_test.go) | 从历史 SQL 重建 WAL。写入进程仍持有连接时复制，复制后继续写源库。检查副本完整性、已读、收藏、短码、暂存转发。经实际 Gin 路由读取四组收件箱查询，逐字段比较完整 JSON 与游标，核对 no-store 和已读状态未变 |
| [TestContract79Owner](../mail-stack/icloud-api/internal/httpserver/contract79_owner_test.go) | 在临时 PostgreSQL 中创建 6 个主号、240 个别名和 6 万封归档，复用授权、MIME、读状态与事件测试工具，经 HTTP 验证写入、撤销、归属和回切 |
| [前端与代理测试](../tests/console-v7-contract.mjs) | 将历史响应交给实际 React 查询和分页解析模块。校验 54 项方法、路径、依赖分类及副作用。Nginx 分别执行历史默认路由、两种历史分流和当前管理与短链模板，只监听回环端口，无线上上游 |

## 独立对照

[响应样本](../mail-stack/icloud-api/internal/httpserver/testdata/contract79.json)和[状态样本](../mail-stack/icloud-api/internal/httpserver/testdata/contract79.sql)由旧实现 `81f8040` 和迁移前测试输入导出，内容全部为合成数据。测试从仓库直接读取，禁止用待测实现重新生成预期。两组 Go 测试均从接口清单读取 54 项，检查实际路由注册及匿名状态码，缺令牌和错误令牌分别核对 422 与 401。轮换动作同时验证两个具体路由。

- 旧版签发的测试短码和令牌必须被当前实现识别。公开读信、网页访问不改变管理员的已读集合。预览、错误投递、跨站请求与撤销会话分别验证。12 个并发工作协程共读同一投递 24 次，要求只增加一个已读标记，另一收件地址保持原状态。
- 以真实 PostgreSQL 投递触发事件，核对新信、已读变化与短链权限撤销。收藏后验证外部列表、主号计数、分页、中文备注长度与批量跳过，尝试修改被保护地址的五种操作都必须返回 409。移出后能重新读取，轮换密钥后旧令牌和短码失效。
- 删除共享邮件时先解除一条投递，只有最后一条解除后才能删除正文。拒绝四种损坏或重复参数。按上界清理 249 条，保留更新的一条和其他地址共用的文件。
- 运行中拒绝第二个写入者。关闭服务后重新取得租约，以只读方式挂入原 WAL，在旧版五张表及索引约束下回放数据并双向执行集合差集核验，再检查种子标记、失效短码、原收藏与 250 条已读。此处验证旧版数据格式兼容性，不启动已退役的应用。

## 复现

从仓库根目录运行。完整集成测试需要非 root 的 Linux 环境、Go 1.26、PostgreSQL 17 工具和 citext。浏览器契约使用可直接加载 TypeScript 的 Node。旧分流模板通过本地 Git 读取固定提交，浅克隆须包含该提交。测试不下载历史依赖。

```sh
npm run build:reader
NGINX_BIN="$(command -v nginx)" node --test tests/console-v7-contract.mjs
cd mail-stack/icloud-api
go test -count=1 -run '^TestContract79Snapshot$' ./internal/httpserver
YUOND_LAB=true go test -race -count=1 -run '^TestContract79' ./internal/httpserver
```

未指定 `YUOND_LAB=true` 时仅执行本地 WAL 与路由契约。未提供可执行的 `NGINX_BIN` 时 Node 跳过代理部分。无需现有邮箱、外部数据库地址、部署凭据或 Python 运行时。
