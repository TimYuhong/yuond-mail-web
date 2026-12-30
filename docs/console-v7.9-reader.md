# V7.9 阅读、验证码、已读与别名回归

| 历史工具 | 当前 Go 测试 | 独立判据 |
| --- | --- | --- |
| `console-v72-content.py` | [TestLegacyViewerSamples](../mail-stack/icloud-api/internal/viewer/content_compat_test.go)、[TestViewer79ConcurrentRead](../mail-stack/icloud-api/internal/viewer/viewer79_pipeline_test.go) | 121 组验证码、2 份安全网页、8 份 MIME 的预期结果。额外控制解析队列，依次检查同路径替换、发起方取消、等待方取消、历史列表限制和缺失文件重新出现 |
| `console-v72-shadow.py` | [TestShadowReadMarks](../mail-stack/icloud-api/internal/viewer/shadow_test.go) | 固定种子 72，回放 264 步预览、打开正文、网页和标记未读。每一步核对完整的别名、邮件和首次已读时间集合 |
| `console-v72-alias.py` | [TestViewer79AliasFilters](../mail-stack/icloud-api/internal/httpserver/viewer79_alias_test.go) | 旧表无 mailbox_type 且停用投递事件，新表增加该列并启用事件。两种表结构各覆盖 0、1、499、500、501、1003 个地址和 4 种范围、4 种筛选。逐页核对 830 页、192 份完整列表，并验证先分页会产生 208 个反例 |
| `console-v72.py` | [TestViewer79Routes、TestViewer79ChangingTrend](../mail-stack/icloud-api/internal/httpserver/viewer79_test.go)、[TestViewer79Waves](../mail-stack/icloud-api/internal/httpserver/viewer79_load_test.go) | 真登录后的 HTTP、匿名和已注销会话、过期投递归属、预览不写、详情与网页首次读、重复读、还原未读、分页游标、同路径替换。趋势由独立日历逐桶计算，负载逐个核对响应及鉴权 |

## 基线与回归

历史解析器来自 `81f8040a85e8633a63f3ceac5bcffec0416c5393`。在清退测试工具前，使用 `f7f6a75` 的脚本和合成邮件在独立集群完成采样。解析器和读状态的输入、预期结果都在 [viewer/testdata](../mail-stack/icloud-api/internal/viewer/testdata/)，默认测试不需要解释器、旧源码或外部服务。

[路由基线](../mail-stack/icloud-api/internal/httpserver/testdata/viewer79_routes.json)保留两种数据规模的独立响应摘要、状态码和 5 个网页响应头。[四份测试邮件](../mail-stack/icloud-api/internal/httpserver/testdata/viewer79_mime.json)只包含合成数据。邮件日期固定在 1800000000000000000 纳秒基准，归档时间保留相对秒差，最近来信先校验实际服务时钟，再归零时钟字段。按 UTF-8、键排序、紧凑 JSON 编码后计算 SHA-256，网页按完整字符串编码。36 个样本含匿名和注销后重放及重复打开，共对比 46 个完整响应。还要检查首次读和恢复前后所有地址的计数与完整投递标记。禁止用当前被测服务的输出刷新基线来消除失败。

趋势单独使用真实时间。以 UTC+8 重算 24 个小时、7 个自然日，按归档去重，同一邮件投给两个地址只计一次。首次请求加 40 次提交后请求，每次核对全部桶及服务时钟。旧 Python 鉴权缓存和双写代理已随旧服务退出，当前测试逐请求核验会话。可单独启动两套同样本、互不共享数据库和归档的 Go 服务，控制一侧写入时另一侧的已读标记不能改变。

别名对照发现旧数据的 ` CUSTOM@one.test ` 被误判为 iCloud。修正主号分类时清理邮箱、登录名和类型的首尾空白，忽略类型大小写。测试通过实际列表接口核对地址、顺序、分类、未读、分页和收藏隔离。

## 复现

使用非 root 账号，准备 Go 1.26、支持 citext 的 PostgreSQL 17 工具。集成测试自建本机临时集群，无需传入 DSN。代理和负载分别需要 Nginx 及 Node。在仓库根目录执行以下命令。

```sh
cd mail-stack/icloud-api
go test -race -count=1 ./internal/viewer
export YUOND_LAB=true
go test -count=1 -v ./internal/httpserver -run '^TestViewer79(AliasFilters|Routes|ChangingTrend)$'
export NGINX_BIN="$(command -v nginx)" YUOND_NGINX=true
YUOND_ARCHIVES=240000 go test -count=1 -v ./internal/httpserver -run '^TestViewer79(Routes|ChangingTrend)$'
export YUOND_VIEWER_LOAD=true YUOND_MULTIPART=true
YUOND_WIDTH=128 YUOND_BURSTS=8 YUOND_SESSIONS=4 go test -count=1 -v ./internal/httpserver -run '^TestViewer79Waves$'
YUOND_OWNERS=true YUOND_WIDTH=16 YUOND_BURSTS=2 go test -count=1 -v ./internal/httpserver -run '^TestViewer79Waves$'
```

默认 6 万封归档，另有一条共享投递。负载组 `YUOND_GROUPS` 可用逗号分隔，默认 `mixed,first-detail,first-html`，可单独指定 `list,preview,text,detail,html,unread,trend,recent`。每次首次读选取未读且互不重复的投递，含预热总数不得超过样本池。每轮检查新增已读集合，再经带 CSRF 的接口逐条恢复并比对完整集合。设置 `YUOND_NGINX=true` 时对照直连和代理，顺序为 ABBA。启用 `YUOND_OWNERS=true` 时改为两个独立实例各走同类入口。计时排除预热、回置和校准。吞吐量和分位数受共享主机负载影响，不作固定上线阈值。
