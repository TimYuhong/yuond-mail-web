# Yuond Mail V7.0.2 Docker 部署

[使用指南](usage.md) · [升级](upgrade.md) · [数据迁移](migration.md) · [回滚](rollback.md)

适用于全新 Linux 主机，支持 AMD64 和 ARM64。管理端、公开读信页、API 和数据库均可直接安装，无需在服务器上编译。

**已有邮箱、密钥或数据卷的主机请改读[升级](upgrade.md)或[数据迁移](migration.md)。** 本页包含空库初始化，仅供首次安装。

## 准备服务器

- 安装 Docker Engine、支持 `up --wait` 的 Compose v2、Git、curl、OpenSSL 和 Nginx。以下采用宿主机 Nginx 1.29.3 或更高版本，模板使用 `add_header_inherit merge`。主机使用 systemd。
- 将管理站和读信站的两个域名指向服务器，分别签发证书。示例从 `/etc/letsencrypt/live/<域名>/` 读取 `fullchain.pem` 和 `privkey.pem`。开放 TCP 80、443。API 的 20017 和只读 IMAPS 的 1993 保持回环绑定。PostgreSQL 只用 Unix 套接字。
- 接入已有邮箱需要能访问上游 IMAPS。只有在本机直接收取域名邮件时才需要 Maddy、邮件主机证书和入站 TCP 25。默认正文空间上限 10 GiB，另预留数据库、日志、备份和 Maddy 空间。

在同一个私密 Bash 会话中执行，先把示例域名换成实际域名。确认 Docker 上下文指向本机，没有同名容器、项目、数据卷或端口冲突。如果出现错误，请停下排查。

```bash
sudo -i
```

```bash
set -euo pipefail
umask 077
CONSOLE=console.example.org
LINKS=links.example.org
ROOT=/opt/yuond/v7.0.2
API="$ROOT/mail-stack/icloud-api"
WEB=/var/www/html/yuond-mail-web
CONF=/etc/yuond
DL=$(mktemp -d)
docker context show
docker compose version
docker ps -a --format '{{.Names}} {{.Ports}}'
docker volume ls --filter name=yuond7
ss -lnt
```

## 下载并校验

从 [V7.0.2](https://github.com/TimYuhong/yuond-mail-web/releases/tag/v7.0.2) 获取配置模板与两个站点。API 固定到本版镜像摘要。数据库使用项目配套的 PostgreSQL 17 镜像，保留专用初始化程序和健康检查。

```bash
test "$CONSOLE" != "$LINKS"
for path in "$ROOT" "$WEB" "$CONF/yuond7.env" "$CONF/yuond7-images.yaml" "$CONF/yuond7-maddy.yaml"; do
  test ! -e "$path"
done
git clone --depth 1 --branch v7.0.2 https://github.com/TimYuhong/yuond-mail-web.git "$DL/source"
test "$(git -C "$DL/source" rev-parse HEAD)" = 8cec5bffbe53ec8def54ee0858ff26bf140c66a6
install -d -m 0700 "$ROOT" "$CONF"
git -C "$DL/source" archive HEAD mail-stack | tar -xf - -C "$ROOT"
BASE=https://github.com/TimYuhong/yuond-mail-web/releases/download
curl -fsSL "$BASE/v7.0.2/yuond-mail-v7.0.2-web.tar.gz" -o "$DL/web.tar.gz"
echo "1f1f9656add32f189745f5e8f78b0aa37ba6a1ec3aa93d676920c4800183c05d  $DL/web.tar.gz" | sha256sum -c -
tar --no-same-owner -xzf "$DL/web.tar.gz" -C "$ROOT" dist dist-reader
test -s "$ROOT/dist-reader/index.html"
chmod -R a+rX "$ROOT/dist-reader"
install -d -m 0755 "$WEB"
cp -R "$ROOT/dist/assets" "$WEB/"
install -m 0644 "$ROOT/dist/index.html" "$WEB/index.html"
chmod -R a+rX "$WEB/assets"
```

解压后的 `mail-stack` 是服务配置模板。管理端由 Nginx 提供，读信页由 API 只读挂载。不要把密钥、环境文件或整个仓库复制进站点目录。

## 配置镜像和数据卷

[基础 Compose](../mail-stack/icloud-api/compose.yaml) 已声明命名卷。固定项目名为 `yuond7`，以下覆盖文件指定数据库镜像。首次启动会生成管理密码、访问路径和主密钥。

```bash
cat > "$CONF/yuond7-images.yaml" <<'YAML'
services:
  postgres:
    image: ghcr.io/timyuhong/yuond-mail-postgres@sha256:423a0fc6abc2c9bd06e0c131aab5fdd63e0614e9080570985e8031ba1cc02722
YAML
cat > "$CONF/yuond7.env" <<EOF
YUOND_API_IMAGE=ghcr.io/timyuhong/yuond-mail-api@sha256:73b4d52f493121a5423805c4869f5c3017700969b434fb8a5aed54d460b2fd6d
ICLOUD_API_ADMIN_USER=admin
ICLOUD_API_COOKIE_SECURE=true
ICLOUD_API_READER_DIR=$ROOT/dist-reader
PUBLIC_SHORT_ORIGIN=https://$LINKS
ICLOUD_API_INIT_EMPTY_STATE=true
ICLOUD_API_ALLOW_WEAK_RECIPIENT_HEADERS=false
EOF
```

## 可选 · 自建域名收件

只接入 iCloud 或已有 IMAP 邮箱时，直接跳到[启动服务](#启动服务)。以下使用独立的 [Maddy 容器](../mail-stack/maddy/compose.yaml)。把邮件主机的 A 记录直接指向本机，不经 Web 代理。准备该主机的 TLS 证书，保证本机和 Docker 网络可访问 993。先不切换 MX。

```bash
MAILHOST=mail.example.org
INBOUND=in.example.org
test ! -e /opt/maddy
test ! -e "$CONF/maddy-imap-password"
test ! -e "$CONF/maddy-admin.env"
install -d -m 0700 /opt/maddy/data/tls
M="$ROOT/mail-stack/maddy"
install -m 0600 "$M/compose.yaml" /opt/maddy/compose.yaml
install -m 0644 "/etc/letsencrypt/live/$MAILHOST/fullchain.pem" /opt/maddy/data/tls/
install -m 0600 "/etc/letsencrypt/live/$MAILHOST/privkey.pem" /opt/maddy/data/tls/
sed -e "s/mail\.example\.org/$MAILHOST/g" \
    -e '/destination hem45@yuond\.test {/,/^    }/d' \
    -e 's/ demo1\.test demo2\.test demo3\.test demo4\.test//' \
    -e "s/yuond\.test/$INBOUND/g" "$M/maddy.conf" > /opt/maddy/data/maddy.conf
grep -Fxq "\$(local_domains) = $INBOUND" /opt/maddy/data/maddy.conf
yuond_maddy() { docker compose -p yuond7mail -f /opt/maddy/compose.yaml "$@"; }
yuond_maddy pull
owner=$(yuond_maddy run --rm --no-deps -T --entrypoint /bin/sh maddy -c 'echo "$(id -u):$(id -g)"')
[[ "$owner" =~ ^[0-9]+:[0-9]+$ ]]
chown -R "$owner" /opt/maddy/data
yuond_maddy run --rm --no-deps -T --entrypoint /bin/maddy maddy \
  --config /data/maddy.conf verify-config
yuond_maddy up -d --wait --wait-timeout 150
```

主机助手负责建立域名收件箱。V7.0.2 沿用原版助手，以下仅从已校验的基础包中提取对应架构的助手，API 和前端仍用 V7.0.2。不要将 Docker 套接字挂载到 API。

```bash
case "$(uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) exit 1 ;;
esac
BUNDLE="yuond-mail-v7.0.0-compose-linux-$ARCH.tar.gz"
(
  cd "$DL"
  curl -fsSL "$BASE/v7.0.0/SHA256SUMS-docker" -o SHA256SUMS-docker
  echo "50c179ad9858dc5583695948d5ddb096e121d0e66aaecfaa97fa94ce5be4ee1c  SHA256SUMS-docker" | sha256sum -c -
  curl -fsSL "$BASE/v7.0.0/$BUNDLE" -o "$BUNDLE"
  grep -F "  $BUNDLE" SHA256SUMS-docker | sha256sum -c -
  tar -xzf "$BUNDLE" ./bin/maddy-admin-helper
  install -m 0700 bin/maddy-admin-helper /opt/maddy/
)
install -m 0700 "$M/add-domain.sh" "$M/sync-cert.sh" /opt/maddy/
install -m 0644 "$M/maddy-admin-helper.service" /etc/systemd/system/
openssl rand -hex 32 > "$CONF/maddy-imap-password"
printf 'MADDY_IMAP_SNI=%s\n' "$MAILHOST" > "$CONF/maddy-admin.env"
systemctl daemon-reload
systemctl enable --now maddy-admin-helper.service
MADDY_IMAP_SNI="$MAILHOST" /opt/maddy/add-domain.sh "$INBOUND"
sed "s/mail\.example\.org/$MAILHOST/g" "$API/compose.production.yaml" > "$CONF/yuond7-maddy.yaml"
cat >> "$CONF/yuond7.env" <<EOF
ICLOUD_API_MADDY_CATCHALL=true
MADDY_IMAP_HOST=$MAILHOST
MADDY_IMAP_SNI=$MAILHOST
MADDY_IMAP_PORT=993
MADDY_IMAP_USER=inbox@$INBOUND
MADDY_IMAP_PASSWORD=$(cat "$CONF/maddy-imap-password")
EOF
```

确认 `inbox@收信域名` 已建立，`/run/maddy-admin/admin.sock` 可供组 10001 访问。若失败，先检查证书、目录权限和助手日志，保留既有密码。邮件证书续期后执行 `MADDY_IMAP_SNI="$MAILHOST" /opt/maddy/sync-cert.sh`。

## 启动服务

始终使用同一项目名、配置和卷。即使 Compose 模板保留构建参数，以下命令也只拉取镜像。

```bash
yuond_compose() {
  local files=(-f "$API/compose.yaml" -f "$CONF/yuond7-images.yaml")
  if [[ -f "$CONF/yuond7-maddy.yaml" ]]; then
    files+=(-f "$CONF/yuond7-maddy.yaml")
  fi
  docker compose -p yuond7 --env-file "$CONF/yuond7.env" "${files[@]}" "$@"
}
yuond_compose config -q
yuond_compose config --images
yuond_compose pull
yuond_compose up -d --no-build --pull never --wait --wait-timeout 180
curl --noproxy '*' -fsS http://127.0.0.1:20017/healthz
yuond_compose exec -T icloud-api /app/mail-check
```

确认健康响应里的 `db` 和 `mail_events` 均为 `true`，且归档检查通过。随即关闭空状态初始化，避免以后挂错卷时创建新数据。

```bash
sed -i 's/^ICLOUD_API_INIT_EMPTY_STATE=true$/ICLOUD_API_INIT_EMPTY_STATE=false/' "$CONF/yuond7.env"
yuond_compose up -d --no-build --pull never --wait --wait-timeout 180
curl --noproxy '*' -fsS http://127.0.0.1:20017/readyz
ADMIN_PATH=$(yuond_compose exec -T icloud-api cat /app/keys/admin-path)
[[ $ADMIN_PATH =~ ^/([0-9a-f]{32})/admin/$ ]]
ADMIN_ID=${BASH_REMATCH[1]}
```

## 配置 HTTPS 入口

[管理站](../mail-stack/nginx/console.conf.example)和[读信站](../mail-stack/nginx/links.conf.example)模板共享上游，在同一个 Nginx `http` 配置中各加载一次。下例使用 TCP HTTPS，主配置需包含 `/etc/nginx/conf.d/*.conf`。若主机禁用了 IPv6，去掉对应的监听行。保留实时通知的 `proxy_buffering off` 和读信链接的日志保护。

```bash
for site in console links; do
  host=$CONSOLE
  if [[ $site == links ]]; then host=$LINKS; fi
  [[ $host =~ ^[a-z0-9.-]+$ ]]
  test -s "/etc/letsencrypt/live/$host/fullchain.pem"
  test -s "/etc/letsencrypt/live/$host/privkey.pem"
  target="/etc/nginx/conf.d/yuond7-$site.conf"
  test ! -e "$target"
  sed -e '/listen .*quic;/d' -e '/add_header Alt-Svc /d' \
      -e "s|/etc/nginx/certs/${site}\.example\.org_cert.pem|/etc/letsencrypt/live/$host/fullchain.pem|g" \
      -e "s|/etc/nginx/certs/${site}\.example\.org_key.pem|/etc/letsencrypt/live/$host/privkey.pem|g" \
      -e "s|console\.example\.org|$CONSOLE|g" -e "s|links\.example\.org|$LINKS|g" \
      -e "s|__ADMIN_PATH__|$ADMIN_ID|g" "$ROOT/mail-stack/nginx/$site.conf.example" > "$target"
done
nginx -t
if systemctl is-active --quiet nginx; then
  systemctl reload nginx
else
  systemctl enable --now nginx
fi
```

打开管理站首页，用 `admin` 和首次生成的密码登录。在私密终端通过 `yuond_compose exec -T icloud-api cat /app/keys/admin-password` 取回密码并妥善保管。确认读信站首页可访问，且不能访问管理 API。

## 接收第一封邮件

按照[使用指南](usage.md)接入主号或绑定收件域名。自建域名先确认 IMAPS 登录成功，再开放入站 TCP 25，将收件域名的 MX 指向邮件主机名。等待初次同步完成，向已登记地址发送一封测试信，检查新邮件通知、正文和读信链接。

若服务未就绪，先看 `yuond_compose ps` 和 `yuond_compose logs --tail 50 postgres icloud-api`，核对挂载与凭据。能打开网页但收不到邮件时，检查上游 IMAPS、收件地址归属和 MX。请按[数据迁移](migration.md)保存可恢复的数据与密钥，参阅[回滚指南](rollback.md)处理故障。不要通过删除数据卷来重置服务。
