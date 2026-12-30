package httpserver

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// CheckReaderAssets checks the same files and allowlist served by publicAsset.
// A stale index, incorrect admin mount or HTML fallback must fail before listen.
func CheckReaderAssets() error {
	if dir := os.Getenv(publicLegacyDir); dir != "" {
		if !filepath.IsAbs(dir) {
			return errors.New("expected absolute legacy reader directory")
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			return err
		}
		defer root.Close()
		for _, name := range []string{"entry.html", "token.html", "short.html"} {
			raw, err := root.ReadFile(name)
			if err != nil || !validLegacyPage(string(raw)) {
				return fmt.Errorf("invalid legacy reader %s", name)
			}
		}
		return nil
	}
	root, err := openPublicRoot()
	if err != nil {
		return fmt.Errorf("open public reader: %w", err)
	}
	defer root.Close()
	doc, err := root.ReadFile("index.html")
	if err != nil || !bytes.Contains(doc, []byte(`data-yuond-reader="ready"`)) {
		return errors.New("invalid public reader index")
	}
	refs := regexp.MustCompile(`(?:src|href)=["']/viewer-assets/([^"']+)["']`).FindAllSubmatch(doc, -1)
	js := false
	for _, ref := range refs {
		name := string(ref[1])
		if !publicFile.MatchString(name) {
			return errors.New("invalid public reader asset name")
		}
		path := "viewer-assets/" + name
		info, err := root.Stat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return fmt.Errorf("missing public reader asset %s", name)
		}
		if strings.HasSuffix(name, ".js") || strings.HasSuffix(name, ".css") {
			f, err := root.Open(path)
			if err != nil {
				return err
			}
			head, err := io.ReadAll(io.LimitReader(f, 512))
			f.Close()
			header := bytes.TrimSpace(bytes.TrimPrefix(head, []byte{0xef, 0xbb, 0xbf}))
			if err != nil || len(header) == 0 || header[0] == '<' {
				return fmt.Errorf("invalid public reader asset %s", name)
			}
			if bytes.HasPrefix(ref[0], []byte("src=")) && strings.HasSuffix(name, ".js") {
				js = true
			}
		}
	}
	if !js {
		return errors.New("missing public reader script")
	}
	return nil
}

func validLegacyPage(page string) bool {
	return strings.Contains(page, `data-reader-legacy="v1"`) && strings.Count(page, "<script>") == 1 && strings.Count(page, "</script>") == 1
}
