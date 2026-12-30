#!/usr/bin/env python3
"""Preview V7.0.1 Maddy retention. Only --apply on the enabled release can remove mail."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys

import migrate as m
import upgrade701 as u


def run(days, apply):
    state = json.loads(u.regular(u.STATE))
    # The upgrader holds the lock through the read-only preflight in 'created'.
    m.require(state["phase"] in ("created", "active"), "升级或回滚尚未完成")
    if apply:
        m.require(state["phase"] == "active" and state["enable"] is True,
                  "升级时未通过 --enable-prune 启用清理，拒绝删除")
    old, new = u.inventory(state)
    m.require(new and m.healthy(new) and m.stopped(old), "V7.0.1 未就绪或旧版仍在运行")
    u.guard(old, new, state["dependencies"])
    api, reader, maddy = m.inspect(m.API, m.READER, m.MADDY)
    m.require(m.stopped(api) and m.stopped(reader) and m.healthy(maddy)
              and maddy["Id"] == state["dependencies"][1],
              "旧程序仍在运行或 Maddy 身份或状态异常")
    listing = m.docker("exec", maddy["Id"], "maddy", "imap-acct", "list")
    m.require(listing, "未取得邮箱清单")
    cmd = ["docker", "exec", "-i", new["Id"], "/app/mail-prune",
           "--inventory-stdin", "--days", str(days)]
    if not apply:
        cmd.append("--dry-run")
    check = subprocess.run(cmd, env=m.LOCAL_ENV, text=True, input=listing + "\n", capture_output=True)
    # Only emit numeric totals. Neither raw command output nor addresses belong
    # in a cron log, even on partial failures.
    summary = re.search(
        r"(?m)^protected: retained=(\d+) staged=(\d+) unmapped=(\d+) authenticated=(\d+)\n"
        r"total: matched=(\d+) deleted=(\d+) elapsed=[0-9.]+s skipped=(\d+) failed=(\d+) dry-run=(true|false)\n?\Z",
        check.stdout)
    m.require(summary, "未获得完整汇总，请检查 Maddy、容器权限及任务锁")
    print(summary.group().rstrip())
    _, staged, unmapped, authenticated, matched, deleted, skipped, failed, dry = summary.groups()
    m.require(staged == "0", "发现待复核的 YuondPrune- 临时邮箱，请暂停清理并检查原信")
    m.require(int(authenticated) > 0 and int(authenticated) + int(unmapped) == len(listing.splitlines()),
              "没有已认证的受管邮箱或邮箱清单不一致")
    m.require(check.returncode == 0 and skipped == failed == "0"
              and dry == str(not apply).lower() and deleted == (matched if apply else "0"),
              "清理存在跳过或失败，请核对任务和已处理数量")


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--days", type=int, default=3)
    parser.add_argument("--apply", action="store_true", help="仅在升级时已启用清理后执行实际删除")
    args = parser.parse_args()
    m.require(os.geteuid() == 0 and Path("/var/run/docker.sock").is_socket() and
              not os.environ.get("DOCKER_CONTEXT") and os.getenv("DOCKER_HOST", "") in ("", m.LOCAL_ENV["DOCKER_HOST"]),
              "需要本机默认 Docker 和 root")
    m.require(3 <= args.days <= 365000, "至少保留 3 天")
    if not args.apply:
        return run(args.days, False)
    fd = os.open(m.PRIVATE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        m.require(info.st_uid == 0 and not info.st_mode & 0o077, "需要 root 专用的配置目录")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        run(args.days, True)
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except (IndexError, KeyError, OSError, TypeError, ValueError):
        sys.exit("清理任务中断，请检查任务锁、切换状态及临时邮箱")
