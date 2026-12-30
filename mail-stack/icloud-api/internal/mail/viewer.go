package mail

import (
	"bytes"
	"errors"
	"io"
	stdmail "net/mail"
	"net/textproto"
	"strings"

	"icloud-api/internal/domain"
)

// ReadViewerMIME walks the same bounded MIME tree as the IMAP archive parser.
// Viewing needs both complete text variants, without the sync job's small
// metadata preview cap. The archive's hard limit also bounds decoded text.
func ReadViewerMIME(r io.Reader, size int64) (text, html string, attachments []domain.Attachment, err error) {
	if size < 0 || size > defaultMaxMessageBytes {
		return "", "", nil, errors.New("invalid mail archive size")
	}
	// Limit top-level header parsing separately. Bytes read ahead into
	// net/mail's buffered reader remain available when the limit is lifted.
	input := &io.LimitedReader{R: r, N: maxTopLevelHeaderBytes + 1}
	msg, err := stdmail.ReadMessage(input)
	if err != nil && input.N > 0 && size <= maxTopLevelHeaderBytes {
		// The legacy text reader accepts small, headerless messages. Never
		// reinterpret a damaged MIME header, an attachment or HTML as markup.
		if at, ok := r.(io.ReaderAt); ok {
			raw, readErr := io.ReadAll(io.NewSectionReader(at, 0, size))
			first, _, _ := bytes.Cut(raw, []byte("\n"))
			if readErr == nil && int64(len(raw)) == size && !bytes.ContainsAny(first, ":\x00") {
				var ascii strings.Builder
				for _, c := range raw {
					if c >= 128 {
						ascii.WriteRune('\uFFFD')
					} else {
						ascii.WriteByte(c)
					}
				}
				return strings.TrimSpace(ascii.String()), "", []domain.Attachment{}, nil
			}
		}
	}
	if err != nil || input.N == 0 {
		return "", "", nil, errors.New("invalid archive headers")
	}
	input.N += size - maxTopLevelHeaderBytes - 1
	limits := defaultMIMELimits(defaultMaxMessageBytes, defaultMaxMessageBytes)
	budget := &mimeBudget{
		viewer:         true,
		body:           bodyBudget{remaining: limits.maxBodyBytes},
		partsRemaining: maxMIMEParts, attachmentsRemaining: limits.maxAttachments, limits: limits,
	}
	parsed := parsedMessage{attachments: []domain.Attachment{}}
	err = walkMIME(textproto.MIMEHeader(msg.Header), msg.Body, &parsed, budget, size, 0)
	if err != nil && !errors.Is(err, errMIMEBudgetExhausted) && !isPartialMIMEError(err) {
		return "", "", nil, err
	}
	return viewerText(&budget.textBody), viewerText(&budget.htmlBody), parsed.attachments, nil
}

// A short trimmed body must not retain a potentially huge whitespace prefix
// or spare builder capacity in the viewer's byte-bounded cache.
func viewerText(buf *strings.Builder) string {
	s := strings.TrimSpace(buf.String())
	if buf.Cap() > len(s) {
		return strings.Clone(s)
	}
	return s
}

// Viewer lists historically estimate the decoded size directly from the
// encoded payload, including base64 padding. Never decode embedded messages.
func viewerAttachmentSize(r io.Reader, kind, encoding string, limit int64) (int64, error) {
	if kind == "message/rfc822" {
		return 0, nil
	}
	n, err := countLimited(r, limit)
	if strings.EqualFold(strings.TrimSpace(encoding), "base64") {
		n = n * 3 / 4
	}
	return n, err
}
