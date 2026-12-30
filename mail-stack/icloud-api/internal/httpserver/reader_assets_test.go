package httpserver

import (
	"os"
	"testing"
)

func TestCheckReaderAssets(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("ICLOUD_API_PUBLIC_DIR", dir)
	t.Setenv(publicLegacyDir, "")
	if e := os.Mkdir(dir+"/viewer-assets", 0700); e != nil {
		t.Fatal(e)
	}
	const js = "/viewer-assets/reader-12345678.js"
	const css = "/viewer-assets/reader-CSS_1234.css"
	const index = `<html data-yuond-reader="ready"><link href="` + css + `"><script src="` + js + `"></script>`
	write := func(name, data string) {
		t.Helper()
		if e := os.WriteFile(dir+name, []byte(data), 0600); e != nil {
			t.Fatal(e)
		}
	}
	write("/index.html", index)
	for _, file := range []string{js, css} {
		for _, bad := range []string{"", " \n\r", "\ufeff\n<!DOCTYPE html>", index} {
			write(file, bad)
			if CheckReaderAssets() == nil {
				t.Fatalf("accepted bad %s", file)
			}
		}
		write(file, "/* bundle */")
	}
	if e := CheckReaderAssets(); e != nil {
		t.Fatal(e)
	}
	for _, bad := range []string{"", `<script src="` + js + `"></script>`, `<html data-yuond-reader="ready">`, index + `<link href="/viewer-assets/../admin.css">`, index + `<script src="/viewer-assets/reader-00000000.js"></script>`} {
		write("/index.html", bad)
		if CheckReaderAssets() == nil {
			t.Fatalf("accepted invalid index: %s", bad)
		}
	}
}
