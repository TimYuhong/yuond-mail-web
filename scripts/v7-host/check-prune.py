#!/usr/bin/env python3
"""Check the V7 retention job without deleting mail or printing addresses."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import sys

import migrate as m


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--days", type=int, default=3)
    args = parser.parse_args()
    m.require(os.geteuid() == 0 and Path("/var/run/docker.sock").is_socket() and
              not os.environ.get("DOCKER_CONTEXT") and not os.environ.get("DOCKER_HOST"),
              "需要本机默认 Docker 和 root")
    m.require(1 <= args.days <= 365000, "保留天数无效")
    c = m.candidate()
    m.require(c and m.healthy(c), "V7 未就绪")
    api, reader, maddy = m.inspect(m.API, m.READER, m.MADDY)
    m.require(m.stopped(api) and m.stopped(reader) and m.healthy(maddy),
              "旧程序仍在运行或 Maddy 尚未就绪")
    listing = m.docker("exec", maddy["Id"], "maddy", "imap-acct", "list")
    m.require(listing, "未取得邮箱清单")
    check = subprocess.run(["docker", "exec", "-i", c["Id"], "/app/mail-prune",
                            "--inventory-stdin", "--dry-run", "--require-uidplus",
                            "--days", str(args.days)], env=m.LOCAL_ENV, text=True,
                           input=listing + "\n", capture_output=True)
    summary = re.search(r"(?m)^total: matched=(\d+) deleted=0 elapsed=[0-9.]+s skipped=(\d+) failed=(\d+) dry-run=true$",
                        check.stdout)
    m.require(summary, "未获得完整只读汇总，请在本机复核 Maddy、权限或锁")
    print(summary.group())
    m.require(check.returncode == 0 and summary.groups()[1:] == ("0", "0"), "存在跳过或失败，请保持清理任务暂停")


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, TypeError, ValueError):
        sys.exit("只读检查中断，原清理任务应保持暂停")
