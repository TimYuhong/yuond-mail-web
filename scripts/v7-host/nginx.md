# 已有邮局的 Nginx 与 React 切换

适用范围为旧 API 和 Python 读信并存的同机部署。新机请用主教程。整个过程只涉及两个站点的配置、管理站的指纹资源和入口文件。执行时保持两个站点的外部入口处于维护状态，暂停面板自动生成配置和自动重载，其他站点继续提供服务。先在隔离副本演练。

| 宿主机 | 现有 nginx 容器 | 处理方式 |
| --- | --- | --- |
| `/home/web/conf.d` | `/etc/nginx/conf.d` | 自动识别两个含旧读信上游的站点，按原文件名更新 |
| `/home/web/html/yuond-mail-web` | `/var/www/html/yuond-mail-web` | 增加已校验的指纹资源，最后替换 index.html |
| `/home/web/certs`、`/home/web/stream.d` | 原证书与 TCP 转发 | 保持原样 |
| `127.0.0.1:20017` | host 网络上的 Go API | 接管原 20019 上的公开读信、短链、收件箱和部分账号接口 |
| V7 包内 `dist-reader/` | 由 Go 服务只读挂载 | 两站点的 /viewer-assets/ 请求均交给 Go |

脚本保留原主机名、证书、WAF、ACME、QUIC、共享升级变量和私有管理入口。短链站点向上游移除 Cookie 和 Authorization，并保留默认 404。事件流继续禁用代理缓冲和 gzip。管理 HTML 禁用缓存，指纹文件长期缓存，缺失的静态资源返回 404。切换不会重建 nginx 容器，不要求服务器安装 Node.js。

## 1. 在本机受控 root 终端生成候选文件

以下使用 Bash 和 Python 3.10 以上。先将 KIT 指向已验签或已核对 SHA256 的解压目录，目录应仅由管理员写入。PLAN 属于本次迁移，整个回滚期都要保留。配置内有私有管理路径，不要上传计划目录、命令输出或差异截图。

```bash
set -euo pipefail
umask 077
: "${KIT:?请先将 KIT 设为已验证的部署包绝对路径}"
SITE="$KIT/scripts/v7-host/nginx.py"
PLAN=/etc/yuond/v7-host/nginx
mkdir -p "$(dirname "$PLAN")"
KEYDIR=$(docker volume inspect -f '{{.Mountpoint}}' icloud-api_icloud_api_keys)
test -s "$KEYDIR/admin-path"
python3 "$SITE" stage --plan "$PLAN" --admin-file "$KEYDIR/admin-path"
```

这一步只写私有计划，不修改服务目录。检查 `before/` 和 `after/` 下的 console.conf、links.conf、index.html。以原站点为基准逐一确认 HTTPS 主机和证书、主机监听端口、上游地址、访问控制、根目录及 WAF 引用都正确。原文件名记录在私有 plan.json 中。若现场管理入口与密钥卷不同、站点曾大幅定制、站点文件是链接，或两个站点以外还有旧上游引用，先人工复核。不要以示例站点覆盖现网，也不要修改校验摘要来跳过检查。

在隔离恢复环境可追加 `--conf-dir /演练目录/conf.d --web-root /演练目录/html/yuond-mail-web`，每步给出同一组路径。程序识别分行书写的归档布局，管理静态路由只接受归档与 V6.6 两种形式。无法识别时，保留旧站点，依据部署包 `mail-stack/nginx/` 中两个模板，在隔离副本逐项合并上述差异。确认没有来自其他 include 文件的重复 location 或旧上游引用。

## 2. 维护窗口内切换

先完成全量备份，按主教程停写旧 API 和 Python，启动并验证 V7 API、数据库和已读状态。只有这些检查通过，才能执行以下操作。先检查当前共享 Nginx 自身，再安装新文件。请核对 Docker 使用本机上下文，容器名为 nginx。以下命令只应在相应演练机或获准的正式窗口执行。

```bash
docker exec nginx nginx -t
python3 "$SITE" install --plan "$PLAN"
if docker exec nginx nginx -t; then
    docker exec nginx nginx -s reload
else
    python3 "$SITE" rollback --plan "$PLAN"
    docker exec nginx nginx -t
    echo '新配置未生效，保持维护，按主教程回退后端。' >&2
    exit 1
fi
```

每个文件单独原子替换，跨文件切换期间不要并发编辑、发布或重载。摘要校验能阻止覆盖现场变化及同名不同内容的静态资源。若安装中断，保持维护并按下节回退。重载给同一容器内所有站点发送平滑重载信号，命令成功只表示已发送信号，仍要实测两个邮局站点和其他共享网站。不要执行 Compose 整栈重建。

在受控浏览器分别核对以下项目。

- 原管理入口可登录，首页与刷新正常，旧标签页的延迟加载资源仍可取到。不存在的 JS 资源返回 404，不能回退到登录 HTML。
- 核对收件箱、账号、别名、自用隔离与已读状态。观察两个站点的事件流保持连接并及时显示更新。
- 短链域名首页、受控样本短链和公开读信 JS 正常。短链域名无法访问管理路由，异常路径返回 404。不要在共享终端粘贴真实短链或令牌。
- 入口为 no-store，指纹 JS 的 MIME 为 application/javascript，其缓存包含 immutable。检查同一 Nginx 下其他网站的 HTTPS 访问。通过主教程所有验收后再结束维护。

## 3. 回退

保持入口受控。按主教程先停止 V7 写入、备份增量并验证旧 Go 和 Python 可读取当前数据。旧应用就绪后使用原计划恢复两个站点和原首页。

```bash
python3 "$SITE" rollback --plan "$PLAN"
docker exec nginx nginx -t && docker exec nginx nginx -s reload
```

再次确认 20017 和 20019 分别由旧服务提供，管理站、短链站及其他网站可用。新增的指纹文件会留在原目录，避免浏览器中已打开的页面断链。旧入口不会引用这些新文件。若现场文件被第三方修改，脚本会停止，请在私有终端手动比对差异，避免恢复整套共享网站或覆盖其他站点。
