# V8.4 收件与同步可靠性验收

2026-12-30 · [受测代码 6557526](https://github.com/TimYuhong/yuond-mail-web/commit/6557526d136b89acf136ae640ab6c2771d479377) · [隔离检查](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52750615575)

仅适用于 `migration/yuond-v7-inbox`。未修改数据库结构、部署配置、React 页面结构、CSS、动画或操作入口。全部测试使用临时凭据、合成邮件和隔离数据。

## 浏览器收件

[测试服务](../mail-stack/icloud-api/cmd/icloud-api/browser84_test.go)启动 Maddy、Go 服务、PostgreSQL、SQLite WAL 和 Nginx。控制台及读信页使用正式构建产物。测试将账号发现间隔设为 2 秒，等初始 UID 和 IMAP IDLE 连接就绪后开始投递。测试期间不调用手动同步，不连接外部邮箱。

[Playwright 脚本](../tests/console-delivery84.mjs)在桌面窗口与 390 × 844 触屏视口分别登录同一临时管理员。每个会话有自己的 Cookie。桌面端通过浏览器的网络事件核对 SSE，通过页面实际命中测试核对验证码按钮，再点击并读取系统剪贴板。触屏操作通过 Chrome 设备模拟完成。

[GitHub 托管机的 Chrome 158.0.8127.88](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52750615575/job/163266464332) 在 Xvfb 中以有界面模式运行，实际切换标签页。10 封投递对应 10 封归档、10 个唯一已处理插入事件，末尾 UID 为 10，积压、事件重试和 IDLE 同步失败均为 0。剪贴板内容与第一封验证码一致。断网恢复至补信验证码可点击用时 281.28 ms。

下表记录该作业中单独计时的 4 封。单位为毫秒，各列都从开始投递计时。归档时间来自服务记录，SSE 来自浏览器原生事件，快照时间取自最新邮件请求的响应结束时刻。按钮必须显示正确验证码、可用、中心未被遮挡且达到可见阈值。样本只用于定位各阶段等待时间，无法据此推算分位数或公网延迟。

| 场景 | SMTP 完成 | 归档 | SSE | 快照接收完毕 | 按钮可点击 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 登录后首封 | 6.12 | 62.41 | 71.78 | 82.94 | 255.61 |
| 上一次复制仍在反馈中 | 5.82 | 61.37 | 69.91 | 162.09 | 1,462.87 |
| 普通单封 | 3.54 | 56.73 | 60.38 | 69.60 | 78.23 |
| 切回前台后再投递 | 3.43 | 56.11 | 60.28 | 71.03 | 84.21 |

另一次本地 Chromium 158 无界面测试使用原生页面生命周期切换可见性，同样完成 10 封验收。上述四种场景中，按钮可点击分别用时 350.60、1,483.46、161.19、102.43 ms。

优化前的本地诊断中，登录后首封的按钮在 206.90 ms 已渲染，中心点却命中“登录成功”提示，直到 2,629.80 ms 才可点击。现在新信抵达时仅提前收起该提示，沿用原退出动画。安静 500 ms 后的首个实时信号在下一轮事件循环读取，连续信号仍合并。复制中的 1.5 秒反馈、悬停和展开状态保留，新验证码排队等候。

## 同步及恢复

| 验收场景 | 核对内容 |
| --- | --- |
| 连续收件 | 连发 3 封后，前 6 封的通知各 1 条。断网和后台恢复后，两个会话的前 9 封均无重复 |
| 断网 | 断网事件关闭旧连接，重新联网后须看到新的 SSE 握手、补到的验证码及正确未读数。本地从恢复网络到补信按钮可用为 309.40 ms |
| 后台 | 页面隐藏 7.1 秒，超过原单条通知的 6.5 秒展示时间。回到前台后仍可操作，验证码绝对过期时间保持不变 |
| 已读回执丢失 | 真实已读请求成功后丢弃响应。仅提交 1 次，重新读取页面与统计，两个会话从 9 封变为 8 封。触屏端标回未读后两端恢复到 9 封 |
| 自用收藏 | 转入自用后外部未读清零，自用未读变为 9。再收 1 封，SSE 只含空对象。重复通知保留搜索词和原 9 行，手动查看新信后显示 10 行 |
| 读信抽屉 | 另做本地 3 封补测。开启抽屉、断网收件、重新联网，再投递 1 封。全局和单邮箱 SSE 均重新握手，显示次序正确，最后一封可打开 |

[前端同步测试](../tests/mailSync84.test.ts)另覆盖延迟提交、过期、重复事件、请求超时和切换会话。未读请求只允许一个在途读取，旧请求遇到新变更时丢弃旧结果并合并回查。读取失败最多追加两次短重试。最近来信的部分响应仍可在前台按退避间隔恢复。没有新增常驻轮询。

## 数据一致性与 IDLE

- [未读快照](../mail-stack/icloud-api/internal/viewer/unread84_test.go)复现了删除后移出收藏、删除后清理已读标记时的错误计数。现在用同一 SQLite 连接的两次版本检查包住 PostgreSQL 可重复读快照的建立，再汇总两侧数据。最多尝试 4 次，冲突持续则返回暂不可用，避免缓存错误值。另验聚合期间提交和写入稳定后恢复。
- [已读写入](../mail-stack/icloud-api/internal/httpserver/flags84_test.go)模拟 SQLite 已持久化、PostgreSQL 释放锁时提交被取消。调用方仍收到错误，其他会话收到无邮件内容的回查信号。无变化的重复操作和 SQLite 写入失败不会发送变更信号。
- [IDLE 轮换](../mail-stack/icloud-api/internal/events/idle_renewal_test.go)使用虚拟时间验证 27 分钟定时器和对端未回应的超时分支。正常轮换立即经过原握手并发限制并补同步，异常断线仍保留退避。另在临时副本将轮换间隔缩至 1.5 秒，连接真实 Maddy，各观测 3 次。相邻补同步间隔扣除定时周期后，额外等待从 1,113–1,241 ms 降至 65–68 ms。这个指标只反映轮换开销。

## 独立容器验证

- [轻载短测](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52750615575/job/163266464563)用 8 个登录会话运行 45.009 秒，计时内 2 封自动在 API 可见，分别耗时 121.118、110.091 ms。另有 1 封预热。3 封归档、UID 和事件一致，积压、重试、残留会话均为 0。
- API 在首尾 5.005 秒和 22.868 秒空闲窗口各占单核 0.2802% 和 0.1942%。RSS 采样从 29.29 MiB 至 31.67 MiB，数据库连接池等待为 0。已对照作业日志复算[指标包](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52750615575/artifacts/18240757216)中的时间与 CPU。短窗口不足以判断长期内存趋势。
- [故障恢复演练](https://github.com/TimYuhong/yuond-mail-web/actions/runs/52750615575/job/163266464418)中，PostgreSQL 停机时 Maddy 仍接受投递。数据库重启至服务就绪、事件和原登录会话恢复用时 1.101 秒。备份恢复、旧版续收、再升级及回退通过。两个容器作业均核验了指标包与内部文件的 SHA-256、提交和退出码。
- 本地 97 项 Node 测试全部通过，常规 Go 测试通过 645 项，另做实库竞态、切换回退及公开读信页面验证。托管机在安装 Nginx 前运行 Node 测试，96 项通过，跳过 1 项需要 `NGINX_BIN` 的路由检查。该项在本地已通过，后续托管 Chrome 测试实际经过 Nginx。

## 重跑方式

[工作流](../.github/workflows/v8-isolated.yml)在普通代码检查中运行前端测试和实库并发回归。可信 V7 分支推送的最后一条提交消息包含 `[browser-e2e]` 时，额外运行[有界面 Chrome 验收](../scripts/ci-browser84.sh)。只改文档且无标记时跳过构建与容器测试。30 分钟轻载保留为按需选项，历史数据见 [V8.3 实测](console-v8.3.md)。未恢复 24 小时压测或高并发定时任务。

本地复核需 Node.js 24、Go 1.26、PostgreSQL 工具、Maddy 0.9.8、Nginx、Chrome 和 Playwright 1.62.1。确保 Playwright 可由 Node 解析，`MADDY_BIN`、`NGINX_BIN`、`CHROMIUM` 指向本机测试程序。使用有图形会话的临时环境执行以下命令。

```sh
npm ci
npm run build
npm run build:reader
cd mail-stack/icloud-api
export PATH="$(pg_config --bindir):$PATH"
YUOND_LAB=true go test -mod=readonly -race -count=1 -run '^Test(UnreadSnapshots|FlagCommit)84$' ./internal/viewer ./internal/httpserver
go test -mod=readonly -race -count=1 -run '^TestIdleRenewal' ./internal/events
YUOND_BROWSER_84=true YUOND_HEADFUL=true go test -mod=readonly -count=1 -timeout=5m -v -run '^TestBrowserDelivery84$' ./cmd/icloud-api
```
