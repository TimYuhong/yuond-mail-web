# V7.6 公开收件箱

公开网页独立构建为 React 入口，Go 继续提供短码、令牌和旧版非分页读信接口。管理端仍由原入口构建。公开页面没有登录入口，也不需要管理端会话。

## 路由和兼容性

| GET 路径 | 行为 |
| --- | --- |
| `/`、`/html`、无令牌的 `/api/v1/view` | 粘贴旧链接、邮箱与链接组合、短码或 `icm_` 令牌。仅提取凭据，始终在当前站点打开 |
| `/html/:code`、`/api/v1/view?token=…` | 校验后进入单个邮箱。浏览器访问失效链接时得到 HTTP 401 和重新输入页 |
| 上述两个前缀后接 `/messages` | 不传分页参数时最多 200 条且省略游标。传入 `limit` 或 `cursor` 时返回 `next_cursor`，到尾页为 null |
| `/messages/:id`、`/messages/:id/html` | 返回邮件元数据、验证码、附件信息及安全正文。详情支持 `preview=1` 一并获取网页 |
| `/events` | 单邮箱 SSE。接收新邮件时合并刷新，连接中断期间前台每 10 秒检查，权限撤销时清空阅读区 |
| `/viewer-assets/reader-<hash>.<ext>` | 只提供独立构建的静态文件。丢失文件返回 404，禁止用 HTML 兜底 |

令牌模式在每个接口的查询串中保留 `token`。原始 `/json/:code` 仍直接返回取码结果，粘贴到网页时会转到对应的看信入口。

## 交互与数据边界

- 直接复用 `InboxReader`、`HistoryDivider`、`MailCode`、`InlineCopyButton`、`SenderMark`、`ListHoverPill`、`MailActiveBackground`、`ScrollArea` 和原有动效。桌面阅读区可调整宽度，窄屏及手机横屏沿用收件箱的滑入动效与返回按钮。返回时保留列表滚动位置。
- 公开列表初次获取 20 封。复用 `appendMailPage` 去重、`MailContentCache` 合并并发读信和预取，切换时取消旧请求。阅读标记只存在于当前页面。列表、预览、详情和独立 HTML 均不写入管理员的已读表。
- Go 首次校验短码或令牌，读取后再核对邮箱 ID、地址及当前授权，拒绝停用、转自用、换密钥或读信过程中替换的邮箱。管理端 Cookie 不能代替公开凭据。旧令牌没有新增失效时钟，沿用既有撤销机制。
- 前端不把凭据写入打包文件、DOM 或浏览器存储。兼容接口的 `html_url` 可能包含令牌，前端丢弃它，只构造当前站点的固定请求路径。地址栏、浏览器历史和中间代理仍可能接触原有 URL，部署时应对公开路径和查询串做日志脱敏。入口与接口禁用缓存，页面和正文禁止发送来源地址。邮件正文由现有 Go 清洗器和沙箱 iframe 呈现，沿用旧版加载外部邮件图片的行为。
- 401、403、SSE 撤销和离开页面时清理正文、缓存及待完成请求，浏览器从前进后退缓存恢复时重新校验。公开页面不展示删除或写入按钮。

## 独立构建和本地回归

在仓库根目录安装现有锁文件对应的前端依赖后执行以下命令。

```sh
node_modules/.bin/tsc -p mail-reader/tsconfig.json
node_modules/.bin/vite build --config mail-reader/vite.config.ts
export TEST_PUBLIC_READER_DIR="$PWD/dist-reader"
cd mail-stack/icloud-api
go test -mod=readonly -count=1 -v ./internal/httpserver -run '^TestPublicReader'
```

浏览器测试需要 Node 可解析 Playwright。可通过 `CHROMIUM` 指定已安装的可执行文件。未设置 `TEST_PUBLIC_READER_DIR` 时仅运行接口和静态文件测试。测试在本地回环端口使用临时数据库、临时密钥和合成 MIME 邮件，不访问线上邮箱。

独立产物只有 `dist-reader/index.html` 与 `dist-reader/viewer-assets/`。Go 启用 V7 独占服务后，将 `ICLOUD_API_PUBLIC_DIR` 指向此目录的绝对路径。网页入口必须通过独立构建标记检查，误挂管理端产物会返回 503。升级时先发布静态文件，保留上一版的哈希文件，再原子替换入口。反向代理需完整转发页面、接口和资源路径，关闭 SSE 缓冲。

## 只回切网页入口

需要临时回到旧版网页时，在离线构建机上执行以下命令。导出器使用 Python 3.10 及以上版本，调用原来的 `public_view.py` 渲染入口、短码和令牌模板，不连接数据库，也不需要实际邮箱或密钥。

```sh
export TEST_PUBLIC_LEGACY_DIR="$(mktemp -d)"
sh mail-reader/export-legacy.sh "$TEST_PUBLIC_LEGACY_DIR"
```

将产物 `entry.html`、`short.html` 和 `token.html` 放在独立、可信的只读目录。将 `ICLOUD_API_PUBLIC_LEGACY_DIR` 设为该目录的绝对路径并重启 Go 进程，旧模板将优先于 React 入口。移除该变量并重启后恢复原来 `ICLOUD_API_PUBLIC_DIR` 中的 React 入口。运行时不依赖 Python，两种入口使用同一套 Go API、数据库与 SSE。相对路径、缺失模板或模板标记不符时返回 503。模板需要作为可执行代码保护，禁止从用户上传目录读取。

旧版入口只从当前 URL 读取凭据。Go 使用独立的 HTML 和 JSON 转义插入邮箱地址，并以脚本摘要限制内联脚本。若在运行前述测试时同时设置 `TEST_PUBLIC_LEGACY_DIR`，Chromium 会在同一测试进程切到旧入口，重新打开短码和令牌邮件。测试环境变量与实际服务变量相互独立。

## 验收范围

Go 测试覆盖 205 封合成归档、三类令牌、短码、别名隔离、游标、验证码、脚本清理、拒绝失效授权和静态资源响应类型。浏览器测试以 Go 本地测试服务和独立生产构建验证桌面 1440×900、1024×1200 及触控模拟 390×844、320×640、844×390，包含暗色、减少动画、连续点击、网页与纯文本、翻页、列表返回、复制和撤销。该组测试使用 SQLite 隔离数据，浏览器的剪贴板和撤销事件为测试替身。它不替代 PostgreSQL 并发压测或物理手机验收。

模板插值的属性测试要求任意合法 UTF-8 邮箱地址在 HTML 文本和 JavaScript 字符串中都能还原原值，且不会插入新的尖括号标签。可从 Go 模块目录重跑，独立环境首次运行 3 秒执行了 4,966 次，未发现反例。

```sh
go test -mod=readonly -parallel=1 -run '^$' -fuzz '^FuzzPublicReaderLegacyAddress$' -fuzztime=3s ./internal/httpserver
```
