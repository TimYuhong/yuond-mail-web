package httpserver

import (
	"os"
	"strconv"
	"strings"
	"syscall"
)

func eventResources(r map[string]any) {
	if fds, err := os.ReadDir("/proc/self/fd"); err == nil {
		r["open_fds"] = len(fds)
	}
	if data, err := os.ReadFile("/proc/self/status"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			parts := strings.Fields(line)
			if len(parts) < 2 {
				continue
			}
			switch parts[0] {
			case "VmRSS:":
				if kb, err := strconv.Atoi(parts[1]); err == nil {
					r["rss_mb"] = float64(kb) / 1024
				}
			case "Threads:":
				if n, err := strconv.Atoi(parts[1]); err == nil {
					r["threads"] = n
				}
			}
		}
	}
	var usage syscall.Rusage
	if syscall.Getrusage(syscall.RUSAGE_SELF, &usage) == nil {
		r["process_cpu_s"] = float64(usage.Utime.Nano()+usage.Stime.Nano()) / 1e9
	}
	var st syscall.Statfs_t
	for _, dir := range []string{os.Getenv("ICLOUD_API_MAIL_CONTENT_DIR"), os.Getenv("MAIL_ARCHIVE_DIR"), "/app/mail-archive", "/app/data", "."} {
		if dir != "" && syscall.Statfs(dir, &st) == nil && st.Blocks > 0 {
			r["disk_free_mb"] = float64(st.Bavail) * float64(st.Bsize) / (1024 * 1024)
			r["disk_free_pct"] = 100 * float64(st.Bavail) / float64(st.Blocks)
			break
		}
	}
}
