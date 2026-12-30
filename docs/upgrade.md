# Yuond Mail V7.0.2 升级指南

[使用指南](usage.md) · [首次部署](deployment.md) · [数据迁移](migration.md) · [回滚](rollback.md)

适用于已经由一个 Go 服务提供管理 API 和公开读信的 V7 实例。V7.0.1 升至本版无需导入数据库。**镜像只包含后端，管理站和公开读信页也要同步更新。**

| 现有部署 | 选择 |
| --- | --- |
| 标准 Docker Compose，API 服务名为 `icloud-api` | 按下文原地升级，只重建 API |
| 独立的旧读信容器、旧数据库或更换主机 | 先看[数据迁移](migration.md) |
| 使用 `yuond-v7-api`、独立备用容器和私有切换记录 | 看[已有主机交接脚本](#已有主机交接脚本)。不要在另一个项目初始化新实例 |
| 全新服务器 | 使用[部署指南](deployment.md) |

## 升级前

先保留[可恢复的备份](migration.md#停写与冷备份)、旧镜像、原配置、两套站点文件和定时任务。确认旧版能恢复、原服务健康。重建 API 会短暂中断管理、读信和 IMAPS 会话，提前安排维护窗口。无需停止正常运行的 PostgreSQL、Maddy 或 Nginx 来替换 API。

以下在同一个 Bash 会话中操作，使用本机 Docker、Compose v2、curl 和 jq。先根据实际部署修改项目名、文件路径和端口。**保持原来的 `-p`、`--env-file` 和所有 `-f` 参数及顺序。** 下面以已安装到 `/opt/yuond/v7.0.1` 的标准项目为例，原来没有的覆盖文件不要添加。先确认 `/etc/yuond` 为本机管理账号专用。

```bash
set -euo pipefail
umask 077
OLD=/opt/yuond/v7.0.1
ROOT=/opt/yuond/v7.0.2
WEB=/var/www/html/yuond-mail-web
STATE=/etc/yuond/upgrade-7.0.2
PATCH_FILE=/etc/yuond/upgrade-7.0.2.yaml
SERVICE=icloud-api
API_BASE=http://127.0.0.1:20017
BASE_ARGS=(-p yuond7 --env-file /etc/yuond/yuond7.env -f "$OLD/mail-stack/icloud-api/compose.yaml")
for f in /etc/yuond/yuond7-images.yaml /etc/yuond/yuond7-maddy.yaml; do
  if [[ -f "$f" ]]; then BASE_ARGS+=(-f "$f"); fi
done
yuond_old() { docker compose "${BASE_ARGS[@]}" "$@"; }
yuond_new() { docker compose "${BASE_ARGS[@]}" -f "$PATCH_FILE" "$@"; }
yuond_old config -q
OLD_ID=$(yuond_old ps -q "$SERVICE")
test -n "$OLD_ID"
docker inspect -f '{{.Name}} {{.State.Health.Status}} {{range .Mounts}}{{println .Source .Destination}}{{end}}' "$OLD_ID"
curl --noproxy '*' -fsS "$API_BASE/healthz" | jq -e '.db and .mail_events'
```

核对上面的容器和卷。若挂载覆盖了 `/app/icloud-api`，先按[迁移指南](migration.md)处理。不要把展开后的环境配置发到工单或聊天。确保 `WEB` 指向实际管理站目录，不是整个 Nginx 站点根目录。

## 准备镜像和静态资源

下列命令不会切换运行中的服务。新版本路径、回滚目录或覆盖文件已存在时先核对上次操作进度，不覆盖原记录。

```bash
for p in "$ROOT" "$STATE" "$PATCH_FILE"; do test ! -e "$p"; done
test -s "$WEB/index.html"
test ! -L "$WEB/index.html"
test -d "$WEB/assets"
READER_OLD=$(docker inspect "$OLD_ID" | jq -er '
  .[0].Mounts | map(select(.Destination=="/app/reader" and .Type=="bind" and (.RW|not))) |
  select(length==1) | .[0].Source')
test -s "$READER_OLD/index.html"
test -d "$READER_OLD/viewer-assets"
install -d -m 0700 "$ROOT" "$STATE"
install -m 0600 "$WEB/index.html" "$STATE/index.before.html"
docker inspect -f '{{.Image}}' "$OLD_ID" > "$STATE/image.before.id"
docker inspect -f '{{.Config.Image}}' "$OLD_ID" > "$STATE/image.before.ref"
printf '%s\n' "$READER_OLD" > "$STATE/reader.before.path"
IMAGE=ghcr.io/timyuhong/yuond-mail-api@sha256:73b4d52f493121a5423805c4869f5c3017700969b434fb8a5aed54d460b2fd6d
docker pull "$IMAGE"
URL=https://github.com/TimYuhong/yuond-mail-web/releases/download/v7.0.2
curl -fsSL "$URL/yuond-mail-v7.0.2-web.tar.gz" -o "$ROOT/web.tar.gz"
echo "1f1f9656add32f189745f5e8f78b0aa37ba6a1ec3aa93d676920c4800183c05d  $ROOT/web.tar.gz" | sha256sum -c -
tar -xzf "$ROOT/web.tar.gz" --no-same-owner -C "$ROOT" dist dist-reader
test -s "$ROOT/dist/index.html"
test -s "$ROOT/dist-reader/index.html"
```

先放置带哈希的静态文件。保留旧文件供尚未刷新的浏览器访问，同名文件内容不同则中止。

```bash
yuond_assets() {
  local src target
  for src in "$1"/*; do
    test -f "$src" && test ! -L "$src" || return 1
    target="$2/${src##*/}"
    test ! -L "$target" || return 1
    if [[ ! -e "$target" ]]; then install -m 0644 "$src" "$target"; fi
    cmp "$src" "$target" || return 1
  done
}
yuond_assets "$READER_OLD/viewer-assets" "$ROOT/dist-reader/viewer-assets"
chmod -R a+rX "$ROOT/dist-reader"
yuond_assets "$ROOT/dist/assets" "$WEB/assets"
cat > "$PATCH_FILE" <<EOF
services:
  $SERVICE:
    image: $IMAGE
    environment:
      ICLOUD_API_INIT_EMPTY_STATE: "false"
    volumes:
      - type: bind
        source: $ROOT/dist-reader
        target: /app/reader
        read_only: true
        bind:
          create_host_path: false
EOF
yuond_new config -q
yuond_new config --format json | jq -e --arg s "$SERVICE" --arg img "$IMAGE" --arg dir "$ROOT/dist-reader" '
  .services[$s] | .image==$img and .environment.ICLOUD_API_INIT_EMPTY_STATE=="false" and
  ([.volumes[] | select(.target=="/app/reader")] | length==1 and .[0].source==$dir and .[0].read_only)'
```

旧部署使用自建域名时，保持原有 Maddy 主机、SNI、账号及归属策略。只有明确使用本机 `inbox@域名` 汇集收件时才使用 `ICLOUD_API_MADDY_CATCHALL=true`，不要为排查漏信全局放宽收件头匹配。

## 切换服务

**从这里开始会中断 API。** 暂停清理和自动更新，确认没有其他写入者。若任一步失败，停止操作并按[应用回滚](rollback.md#回滚应用)恢复旧配置和入口。

```bash
test "$(yuond_old ps -q "$SERVICE")" = "$OLD_ID"
cmp "$STATE/index.before.html" "$WEB/index.html"
yuond_new up -d --no-deps --no-build --pull never --wait --wait-timeout 180 "$SERVICE"
API=$(yuond_new ps -q "$SERVICE")
test "$(docker inspect -f '{{.Image}}' "$API")" = "$(docker image inspect -f '{{.Id}}' "$IMAGE")"
curl --noproxy '*' -fsS "$API_BASE/readyz" >/dev/null
curl --noproxy '*' -fsS "$API_BASE/healthz" | jq -e '.db and .mail_events'
docker exec "$API" /app/mail-check --timeout=30s
curl --noproxy '*' -fsS "$API_BASE/html" | cmp - "$ROOT/dist-reader/index.html"
entry=$(mktemp "$WEB/.index.XXXXXXXX")
install -m 0644 "$ROOT/dist/index.html" "$entry"
mv -Tf "$entry" "$WEB/index.html"
```

如需保留原站点特有的属主或安全上下文，切换入口前按原设置核对。登录管理端，确认原账号、历史来信、已读和收藏仍在，检查原短链和一封新邮件。Nginx 的静态目录和上游未变时无需重载。**将覆盖文件作为最后一个 `-f` 参数保留在日常运维配置中**，否则下一次使用旧命令重建会退回原版本。保留旧镜像、原目录和 `STATE` 供回滚。

## 三天清理

仅适用于原本使用本机 Maddy 清理的实例。升级本身不会启动定时删除。核对清理入口是否依赖旧项目、容器 ID 或状态文件，先做[只读预览](rollback.md#恢复三天清理)，无异常后再恢复原计划。不要把 `--dry-run` 直接追加到固定执行 `--apply` 的旧包装脚本后面。

## 已有主机交接脚本

如果已有独立应用项目、备用容器或 `/etc/yuond/v7-host` 下的私有状态，切换还需要更新清理任务校验的项目、容器和镜像身份。[V7.0.2 发布包](https://github.com/TimYuhong/yuond-mail-web/releases/tag/v7.0.2)提供 API 镜像、两套静态资源和计时工具，没有通用的主机切换脚本。

仅在主机已安装与当前部署配套的 `upgrade702.py` 时，使用该工具的 `status` 查看当前状态。若已处于 `active` 且 API 健康，无需重新升级。其他主机需按[数据迁移](migration.md)核对挂载和停写顺序，使用与本机配置匹配的切换方案，保留原容器和状态。`upgrade701.py` 不能切换或回退本版。
