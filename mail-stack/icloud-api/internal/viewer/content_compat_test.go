package viewer

import (
	"bytes"
	"encoding/json"
	"os"
	"reflect"
	"testing"

	"icloud-api/internal/mail"
)

// Captured from the isolated V7.6 synthetic fixtures before retiring the
// legacy interpreter. Inputs and outputs now run in the default Go suite.
func TestLegacyViewerSamples(t *testing.T) {
	result, err := os.ReadFile("testdata/viewer79_content.json")
	if err != nil {
		t.Fatal(err)
	}
	var samples struct {
		OTP  [][5]string
		Docs [][3]string
		MIME []struct {
			Data        []byte
			Text, HTML  string
			Attachments []Attachment
		}
	}
	if err := json.Unmarshal(result, &samples); err != nil {
		t.Fatal(err)
	}
	if len(samples.OTP) != 121 || len(samples.Docs) != 2 || len(samples.MIME) != 8 {
		t.Fatal("missing captured parser samples")
	}
	for i, a := range samples.OTP {
		if got := cleanOTP(a[0], a[1], a[2], a[3]); got != a[4] {
			t.Errorf("OTP sample %d differs", i)
		}
	}
	for i, a := range samples.Docs {
		if got := (Body{Text: a[1], HTML: a[0]}).Document(); got != a[2] {
			t.Errorf("document sample %d differs", i)
		}
	}
	for i, a := range samples.MIME {
		plain, web, attachments, err := mail.ReadViewerMIME(bytes.NewReader(a.Data), int64(len(a.Data)))
		if err != nil || plain != a.Text || web != a.HTML || !reflect.DeepEqual(attachments, a.Attachments) {
			t.Errorf("MIME sample %d differs: %v", i, err)
		}
	}
	t.Logf("matched %d OTPs, %d HTML documents, %d MIME files", len(samples.OTP), len(samples.Docs), len(samples.MIME))
}
