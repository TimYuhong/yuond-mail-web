package viewer

import (
	"container/list"
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"

	"icloud-api/internal/domain"
	"icloud-api/internal/mail"
)

type Attachment = domain.Attachment

var errUnstableArchive = errors.New("archive revision changed")

// Body.HTML is untrusted MIME input. Only Document may cross the HTTP boundary.
type Body struct {
	Text        string
	HTML        string `json:"-"`
	OTP         string
	Attachments []Attachment
	rendered    *renderedHTML
}

type renderedHTML struct {
	source string
	once   sync.Once
	doc    string
}

func (r *renderedHTML) budget() int {
	return min(2*len(r.source)+512, 1<<20)
}

const largeArchiveBytes = 8 << 20

type cachedBody struct {
	path string
	info os.FileInfo
	body Body
	size int
}

// Archive coalesces concurrent parses. Its bounded LRU contains only the MIME
// payload. OTP, delivery membership and read state are never shared here.
type Archive struct {
	root    string
	slots   chan struct{}
	large   serialGate
	mu      sync.Mutex
	pending map[string]chan struct{}
	cache   map[string]*list.Element
	lru     list.List
	bytes   int
}

func NewArchive(root string) *Archive {
	return &Archive{root: root, slots: make(chan struct{}, 4), pending: make(map[string]chan struct{}), cache: make(map[string]*list.Element)}
}

func (a *Archive) IsReadable(path string) bool {
	if path == "" {
		return false
	}
	root, err := os.OpenRoot(a.root)
	if err != nil {
		return false
	}
	defer root.Close()
	info, err := root.Stat(strings.TrimLeft(path, "/"))
	return err == nil && info.Mode().IsRegular()
}

func (a *Archive) ListOTP(ctx context.Context, path, rawOTP, subject string, latest bool) (string, error) {
	if strings.TrimSpace(rawOTP) == "" && !latest && !traditionalHint.MatchString(subject) {
		return "", nil
	}
	body, err := a.Read(ctx, path, rawOTP, subject)
	return body.OTP, err
}

func (a *Archive) Read(ctx context.Context, path, rawOTP, subject string) (Body, error) {
	if err := ctx.Err(); err != nil {
		return Body{}, err
	}
	body, err := a.load(ctx, strings.TrimLeft(path, "/"))
	if err != nil {
		return Body{}, err
	}
	if body.Attachments == nil {
		body.Attachments = []Attachment{}
	} else {
		body.Attachments = slices.Clone(body.Attachments)
	}
	body.OTP = cleanOTP(rawOTP, subject, body.Text, body.HTML)
	return body, ctx.Err()
}

func (a *Archive) load(ctx context.Context, path string) (Body, error) {
	if path == "" || a.root == "" {
		return Body{}, nil
	}
	root, err := os.OpenRoot(a.root)
	if err != nil {
		return Body{}, nil
	}
	defer root.Close()
	for revisions := 0; revisions < 2; {
		if err := ctx.Err(); err != nil {
			return Body{}, err
		}
		info, err := root.Stat(path)
		if err != nil || !info.Mode().IsRegular() {
			return Body{}, nil
		}
		a.mu.Lock()
		if el := a.cache[path]; el != nil {
			hit := el.Value.(*cachedBody)
			if sameRevision(hit.info, info) {
				a.lru.MoveToFront(el)
				a.mu.Unlock()
				return hit.body, nil
			}
			a.remove(el)
		}
		if wait := a.pending[path]; wait != nil {
			a.mu.Unlock()
			select {
			case <-ctx.Done():
				return Body{}, ctx.Err()
			case <-wait:
				continue // Re-stat after waiting, including for replaced files.
			}
		}
		a.pending[path] = make(chan struct{})
		a.mu.Unlock()
		body, changed, err := a.parse(ctx, root, path, info)
		if !changed {
			return body, err
		}
		revisions++
	}
	// The file changed twice during parsing. Don't use bytes or OTPs from it.
	return Body{}, errUnstableArchive
}

func (a *Archive) parse(ctx context.Context, root *os.Root, path string, info os.FileInfo) (Body, bool, error) {
	defer func() {
		a.mu.Lock()
		close(a.pending[path])
		delete(a.pending, path)
		a.mu.Unlock()
	}()
	// The LRU only limits retained bytes. Serialize large MIME decodes
	// before taking a general slot so small mail can still pass through.
	if info.Size() >= largeArchiveBytes {
		if err := a.large.lock(ctx); err != nil {
			return Body{}, false, err
		}
		defer a.large.unlock()
	}
	select {
	case a.slots <- struct{}{}:
		defer func() { <-a.slots }()
	case <-ctx.Done():
		return Body{}, false, ctx.Err()
	}
	f, err := root.OpenFile(path, readFlags, 0)
	if err != nil {
		return Body{}, false, nil
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !opened.Mode().IsRegular() || !sameRevision(info, opened) {
		return Body{}, true, nil
	}
	text, html, attachments, parseErr := mail.ReadViewerMIME(f, opened.Size())
	now, err := root.Stat(path)
	if err != nil || !sameRevision(opened, now) {
		return Body{}, true, nil
	}
	if parseErr != nil {
		return Body{}, false, nil
	}
	body := Body{Text: text, HTML: html, Attachments: attachments}
	if allowFileCache {
		if html != "" && len(html) < 2<<20 {
			body.rendered = &renderedHTML{source: html}
		}
		a.put(path, now, body)
	}
	return body, false, nil
}

func (a *Archive) remove(el *list.Element) {
	old := a.lru.Remove(el).(*cachedBody)
	delete(a.cache, old.path)
	a.bytes -= old.size
}

func (a *Archive) put(path string, info os.FileInfo, body Body) {
	size := 512 + len(path) + len(body.Text) + len(body.HTML)
	if body.rendered != nil {
		size += body.rendered.budget()
	}
	for _, at := range body.Attachments {
		size += 64 + len(at.Filename) + len(at.ContentType)
	}
	if size > 2<<20 {
		return
	}
	entry := &cachedBody{path: path, info: info, body: body, size: size}
	a.mu.Lock()
	defer a.mu.Unlock()
	a.bytes += size
	a.cache[path] = a.lru.PushFront(entry)
	for a.bytes > 32<<20 || a.lru.Len() > 512 {
		a.remove(a.lru.Back())
	}
}
